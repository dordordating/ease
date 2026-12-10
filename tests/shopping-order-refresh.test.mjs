import test from "node:test";
import assert from "node:assert/strict";
import { registerShoppingHandlers, shoppingMessage } from "../shopping-background.js";
import { isDigikalaPage } from "../shopping-digikala-session.js";
import { shoppingPurchaseKey } from "../shopping-purchase-store.js";
import { storageKey } from "../workspace-data.js";

function event() {
  const listeners = new Set();
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    dispatch: (...args) => Promise.all([...listeners].map(listener => listener(...args)))
  };
}

test("order tracking reuses open storefronts and reserves tab creation for manual refresh", async t => {
  const key = shoppingPurchaseKey(null);
  const interval = 6 * 60 * 60_000;
  let now = Date.UTC(2026, 11, 3, 10);
  t.mock.method(Date, "now", () => now);
  const stalled = { orderId: "12345", orderAccountId: "owner", paidAt: now - 8 * 86_400_000,
    trackingAttemptAt: now - 2 * interval };
  const snapp = { store: "snappshop", orderId: "54321", paidAt: stalled.paidAt };
  const stored = {
    [storageKey]: { tabs: ["shopping"], locale: "fa", shopping: [] },
    [key]: { jobs: {}, history: { [stalled.orderId]: stalled, [snapp.orderId]: snapp } }
  };
  const startup = event();
  const alarm = event();
  const updated = event();
  const messages = event();
  const tabs = new Map();
  const calls = [];
  const opened = [];
  const removed = [];
  const scheduled = new Map();
  const clears = [];
  const oldChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: { local: {
      get: async keys => Object.fromEntries([keys].flat().map(key => [key, structuredClone(stored[key])])),
      set: async patch => { Object.assign(stored, structuredClone(patch)); }
    }, onChanged: event() },
    runtime: { id: "ease-test", onStartup: startup, onMessage: messages },
    permissions: { contains: async () => true },
    alarms: { onAlarm: alarm, create: async (name, { when }) => scheduled.set(name, when),
      clear: async name => { clears.push(name); scheduled.delete(name); } },
    tabs: { onUpdated: updated, onRemoved: event(),
      query: async () => [...tabs.values()].filter(tab => isDigikalaPage(tab.url)),
      get: async id => tabs.get(id),
      create: async ({ url, active }) => {
        const tab = { id: 21, url, active, status: "complete" };
        opened.push(tab);
        tabs.set(tab.id, tab);
        return tab;
      },
      remove: async id => { removed.push(id); tabs.delete(id); } },
    scripting: { executeScript: async ({ target, args: [kind, id] }) => {
      calls.push({ kind, tabId: target.tabId, id });
      const data = kind === "profile" ? { id: "owner" }
        : { progress: [{ title: "In transit", next: "Delivered", finished: false }], state: "confirmed" };
      return [{ result: { status: 200, data } }];
    } }
  };
  t.after(() => { globalThis.chrome = oldChrome; });
  registerShoppingHandlers(operation => operation(), () => true);

  await startup.dispatch();
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, []);
  assert.equal(stored[key].history[stalled.orderId].trackingAttemptAt, stalled.trackingAttemptAt);
  assert.deepEqual(clears, ["ease-shopping-check"]);

  const snappTab = { id: 18, url: "https://snappshop.ir/checkout/payment", status: "complete" };
  tabs.set(snappTab.id, snappTab);
  await updated.dispatch(snappTab.id, { status: "complete" }, snappTab);
  const digikalaTab = { id: 19, url: "https://www.digikala.com/", status: "complete" };
  tabs.set(digikalaTab.id, digikalaTab);
  await updated.dispatch(digikalaTab.id, { status: "complete" }, digikalaTab);
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, [{ kind: "profile", tabId: 19, id: null }, { kind: "order-status", tabId: 19, id: stalled.orderId }]);
  assert.equal(stored[key].history[stalled.orderId].tracking.shipments[0].title, "In transit");
  assert.deepEqual(stored[key].history[snapp.orderId], snapp);
  assert.equal(scheduled.get("ease-shopping-check"), now + interval);

  tabs.delete(digikalaTab.id);
  now += interval;
  await alarm.dispatch({ name: "ease-shopping-check" });
  assert.deepEqual(opened, []);
  assert.equal(calls.length, 2);
  assert.equal(scheduled.size, 0);

  const refreshed = await new Promise((resolve, reject) => {
    messages.dispatch({ type: shoppingMessage, action: "refresh-orders" }, {}, resolve).catch(reject);
  });
  assert.deepEqual(refreshed, { ok: true });
  assert.deepEqual(opened.map(tab => tab.url), ["https://www.digikala.com/"]);
  assert.deepEqual(removed, [opened[0].id]);
  assert.equal(stored[key].history[stalled.orderId].trackingAttemptAt, now);
  assert.equal(calls.filter(call => call.kind === "order-status").length, 2);
});
