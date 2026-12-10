import test from "node:test";
import assert from "node:assert/strict";
import { registerTranslatorSiteHandlers } from "../translator-site-access.js";
import { defaultWorkspace, storageKey } from "../workspace-data.js";
import { accountStorageKey } from "../workspace-accounts.js";
import { translationHistoryKey } from "../translation-history-store.js";

test("inline choices are remembered and validated before the selected model receives the text", async t => {
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const page = "https://example.test/article";
  const account = { id: "fixture-account", email: "fixture@example.test" };
  const translator = { ...defaultWorkspace.translator, inlineEnabled: true, source: "en", target: "fr", engine: "economy" };
  const stored = {
    [storageKey]: { ...defaultWorkspace, translator, locale: "fa" },
    [accountStorageKey]: account,
    [translationHistoryKey]: { enabled: true, entries: [] }
  };
  const savedSession = {
    accountId: account.id, email: account.email, token: "fixture.token.signature", expiresAt: Date.now() + 60_000
  };
  const previous = globalThis.chrome;
  const tab = { id: 7, active: true, url: page };
  const sender = { id, tab, frameId: 0, url: page, origin: "https://example.test", documentId: "test-document" };
  const calls = [];
  let listener;
  let permitted = true;
  let queue = Promise.resolve();
  globalThis.chrome = {
    runtime: { id, onMessage: { addListener: value => { listener = value; } } },
    tabs: { get: async () => ({ ...tab }) },
    permissions: { contains: async () => permitted },
    storage: {
      onChanged: { addListener() {} },
      session: { get: async key => ({ [key]: savedSession }) },
      local: {
        get: async keys => Object.fromEntries([keys].flat().map(key => [key, structuredClone(stored[key])])),
        set: async patch => { Object.assign(stored, structuredClone(patch)); }
      }
    }
  };
  t.after(() => { globalThis.chrome = previous; });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /\/v1\/translate$/u);
    const body = JSON.parse(options.body);
    calls.push(body);
    return Response.json({ text: "ترجمهٔ آزمایشی", tier: body.tier });
  });
  registerTranslatorSiteHandlers(operation => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  });

  function send(type, payload = {}, from = sender) {
    return new Promise(resolve => {
      if (!listener({ type: "ease-translator-inline-" + type, ...payload }, from, resolve)) resolve();
    });
  }

  const initial = (await send("settings")).settings;
  assert.equal(initial.engine, "economy");
  assert.equal(initial.target, "fr");
  assert.deepEqual(initial.engines, ["chrome", "economy", "standard", "premium"]);
  assert.ok(initial.targets.some(([code, label]) => code === "fa" && label));
  assert.deepEqual(await Promise.all([
    send("preferences", { choices: { engine: "premium" } }),
    send("preferences", { choices: { target: "de" } })
  ]), [{ ok: true }, { ok: true }]);
  assert.equal((await send("settings")).settings.target, "de");
  assert.equal((await send("settings")).settings.engine, "premium");
  assert.deepEqual(calls, []);

  const result = await send("online", {
    requestId: crypto.randomUUID(), text: "Good morning", choices: { engine: "standard", target: "fa" }
  });
  assert.equal(result.ok, true);
  assert.equal(result.target, "fa");
  assert.deepEqual(calls, [{ text: "Good morning", tier: "standard", target: "fa", source: "en" }]);
  assert.equal(stored[translationHistoryKey].entries[0].engine, "standard");
  assert.equal(stored[translationHistoryKey].entries[0].target, "fa");

  assert.deepEqual(await send("preferences", { choices: { target: "bad-language" } }), { ok: false });
  assert.equal((await send("settings")).settings.target, "de");
  assert.deepEqual(await send("preferences", { choices: { target: "en" } }), { ok: true });
  assert.equal(stored[storageKey].translator.source, "auto");

  stored[storageKey].translator.inlineEnabled = false;
  stored[storageKey].translator.inlineSites = [sender.origin];
  assert.deepEqual((await send("settings")).settings.engines, ["chrome"]);
  assert.deepEqual(await send("preferences", { choices: { engine: "premium" } }), { ok: false });
  assert.equal((await send("online", {
    requestId: crypto.randomUUID(), text: "This stays local", choices: { engine: "premium", target: "fa" }
  })).ok, false);
  assert.equal(calls.length, 1);
  permitted = false;
  assert.equal((await send("settings")).settings, null);
  assert.deepEqual(await send("preferences", { choices: { target: "fr" } }), { ok: false });
});
