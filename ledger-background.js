import { baleChat, baleOrigin, balePermission, normalizeBaleReceipts, readBaleTab } from "./ledger-bale.js";
import { setToolbarBrand } from "./brand.js";
import { legacyBankHost } from "./ledger-bank.js";
import { ledgerAlarmMinutes, ledgerDeliveries, ledgerFastRefreshSeconds, ledgerRefreshIntervals, ledgerRefreshSeconds, ledgerScope,
  ledgerUpdateKey, queueLedgerRetry, queueLedgerSend, readLedgerProfile, recordLedgerScan, setLedgerDelivery, updateLedgerProfile,
  updateLedgerWebhook } from "./ledger-store.js";
import { createLedgerSigning, ledgerDirections, ledgerEndpoint, ledgerMessage, ledgerPayload, ledgerSigningKeyId, ledgerSigningSecret,
  ledgerTestPayload, postLedgerWebhook } from "./ledger-webhook.js";
import { readActiveWorkspace, workspaceOwnerKey } from "./workspace-accounts.js";
import { defaultWorkspace, storageKey } from "./workspace-data.js";
import { translate } from "./locales.js";

const ledgerAlarm = "ease-bank-ledger";
const deliveryAlarm = "ease-bank-ledger-deliveries";
const minute = 60_000;
const resumeGrace = 10_000;
const notifyView = () => chrome.storage.local.set({ [ledgerUpdateKey]: crypto.randomUUID() });
let pending = Promise.resolve();
const scheduledTicks = new Set();
let watchedTabId;
let lastScan;
let fastRefresh;

function enqueue(work) {
  const result = pending.then(work);
  pending = result.catch(() => {});
  return result;
}

async function ledgerContext() {
  const { owner, workspace } = await readActiveWorkspace();
  return { scope: ledgerScope(owner), locale: workspace?.locale ?? defaultWorkspace.locale,
    palette: workspace?.palette ?? defaultWorkspace.palette,
    available: (workspace?.tabs ?? defaultWorkspace.tabs).includes("ledger") };
}

async function findChat(windowId, preferredTabId, { restrict = false, moveToLatest = false, history = false, loadedSince = null } = {}) {
  const tabs = (await chrome.tabs.query({ url: balePermission.origins[0] }))
    .filter(tab => !tab.incognito && !tab.discarded && !tab.pendingUrl && Number.isInteger(tab.id))
    .sort((a, b) => Number(b.id === preferredTabId) - Number(a.id === preferredTabId)
      || Number(b.windowId === windowId) - Number(a.windowId === windowId) || Number(b.active) - Number(a.active));
  let awayFromLatest;
  let readIssue;
  let refreshing;
  for (const tab of tabs) {
    if (restrict && tab.id !== preferredTabId) continue;
    const chat = await readBaleTab(tab.id, { moveToLatest, history, loadedSince });
    if (chat.status === "ready") return { ...chat, tabId: tab.id, url: tab.url };
    if (chat.status === "ledgerBaleNoReceipts") return { ...chat, tabId: tab.id };
    if (chat.status === "ledgerBaleRefreshing") refreshing ??= { ...chat, tabId: tab.id };
    if (chat.status === "ledgerBaleLatest") awayFromLatest ??= { ...chat, tabId: tab.id };
    if (chat.status === "ledgerReadIssue") readIssue ??= { ...chat, tabId: tab.id };
  }
  return awayFromLatest ?? refreshing ?? readIssue ?? { status: "ledgerBaleNeedChat" };
}

async function readAccounts(windowId, tabId, options) {
  const chat = await findChat(windowId, tabId, { moveToLatest: true, ...options });
  if (chat.status !== "ready") return chat;
  const { accounts, rows } = await normalizeBaleReceipts(chat.receipts);
  return { status: accounts.length ? "ready" : "ledgerBaleNoReceipts", tabId: chat.tabId, confirmed: chat.confirmed, accounts, rows };
}

function previousScanAt(scope, profile) {
  return lastScan?.scope === scope && lastScan.accountId === profile.account?.id ? lastScan.at : profile.checkedAt;
}

function isBankAddress(url) {
  return url?.split(/[?#]/u, 1)[0].replace(/\/$/u, "") === baleChat;
}

async function reloadWatchedChat(scope, tabId) {
  const getTab = id => Number.isInteger(id) ? chrome.tabs.get(id).catch(() => null) : null;
  const reloadable = tab => tab?.url?.startsWith(`${baleOrigin}/`) && !tab.incognito && !tab.pendingUrl;
  let tab = await getTab(tabId);
  const suspendedHome = tab?.url === `${baleOrigin}/` && (tab.discarded || tab.frozen);
  if (!reloadable(tab) || (!isBankAddress(tab.url) && !suspendedHome)) {
    const chat = await findChat(undefined, tabId, { history: true });
    if (chat.status !== "ready") return chat;
    tab = await getTab(chat.tabId);
    if (!reloadable(tab) || tab.url !== chat.url) return { status: "ledgerBaleNeedChat" };
  }
  const current = await ledgerContext();
  if (!current.available || current.scope !== scope) return { status: "ledgerUnavailable" };
  const loadedSince = Date.now();
  await updateLedgerProfile(scope, { baleReloadAt: loadedSince, status: "ledgerBaleRefreshing", statementTabId: tab.id });
  await notifyView();
  if (isBankAddress(tab.url)) await chrome.tabs.reload(tab.id, { bypassCache: true });
  else await chrome.tabs.update(tab.id, { url: baleChat });

  // The browser can finish navigation before Bale renders the conversation.
  const deadline = Date.now() + 10_000;
  let reading;
  do {
    reading = await readAccounts(undefined, tab.id, { restrict: true, loadedSince });
    if (!["ledgerBaleRefreshing", "ledgerBaleNeedChat", "ledgerBaleNoReceipts"].includes(reading.status)) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  return { ...reading, tabId: tab.id };
}

async function scanLedger(scope, profile, scheduledAt) {
  if (!profile.enabled || !profile.account) return;
  const startedAt = Date.now();
  const previous = previousScanAt(scope, profile);
  const nativePeriod = ledgerAlarmMinutes(profile.refreshSeconds) * minute;
  // A normal Chrome alarm can be further apart than the 15-second worker timer.
  const late = Number.isFinite(previous) && (startedAt - previous > nativePeriod + resumeGrace
    || scheduledAt > previous && startedAt - scheduledAt > resumeGrace);
  const { baleReloadAt, statementTabId } = profile;
  const retryReload = profile.status === "ledgerBaleRefreshing" && startedAt - baleReloadAt >= minute;
  lastScan = { scope, accountId: profile.account.id, at: startedAt };
  if (!await chrome.permissions.contains(balePermission)) {
    await updateLedgerProfile(scope, { status: "ledgerBankPermission", statementTabId: null });
    return;
  }
  await updateLedgerProfile(scope, { status: "ledgerWorking" });
  await notifyView();
  let reading;
  if ((late && !baleReloadAt) || retryReload) reading = await reloadWatchedChat(scope, statementTabId);
  else {
    reading = await readAccounts(undefined, statementTabId, { loadedSince: baleReloadAt ?? null });
    if (!baleReloadAt && (Date.now() - startedAt > nativePeriod + resumeGrace
      || (reading.status === "ledgerBaleNeedChat" && Number.isInteger(statementTabId)
        && (await chrome.tabs.get(statementTabId).catch(() => null))?.discarded))) {
      reading = await reloadWatchedChat(scope, statementTabId);
    }
  }
  const latest = await ledgerContext();
  if (!latest.available || latest.scope !== scope) return;
  if (reading.status !== "ready") {
    await updateLedgerProfile(scope, { status: reading.status, statementTabId: reading.tabId ?? statementTabId ?? null });
    return;
  }
  if (await recordLedgerScan(scope, profile.account.id, reading)) await notifyView();
}

async function dispatch(scope, selectedRow) {
  const jobs = selectedRow ? [selectedRow] : await ledgerDeliveries(scope, Date.now(), 4);
  for (const row of jobs) {
    const current = await ledgerContext();
    if (!current.available || current.scope !== scope) return;
    const { webhook } = await readLedgerProfile(scope);
    if (!webhook || webhook.id !== row.delivery.target) {
      await setLedgerDelivery(row, { ...row.delivery, state: "cancelled" });
      continue;
    }
    if (row.bankStatus !== "posted") {
      await setLedgerDelivery(row, { ...row.delivery, state: "awaiting" });
      continue;
    }
    const result = await postLedgerWebhook(webhook, ledgerPayload(row));
    const attempt = { at: Date.now(), code: result.code, ok: result.ok };
    const attempts = [...row.delivery.attempts, attempt].slice(-10);
    const count = (row.delivery.count ?? 0) + 1;
    const retry = !result.ok && result.retry && count < 5;
    await setLedgerDelivery(row, { ...row.delivery, attempts, count, state: result.ok ? "delivered" : retry ? "queued" : "failed" },
      retry ? attempt.at + Math.max((2 ** (count - 1)) * minute, result.delay ?? 0) : undefined);
  }
}

async function setLedgerAlarm(name, periodInMinutes) {
  const active = await chrome.alarms.get(name);
  if (!periodInMinutes) {
    if (active) await chrome.alarms.clear(name);
  } else if (active?.periodInMinutes !== periodInMinutes) await chrome.alarms.create(name, { periodInMinutes });
}

function nextScanDueAt(scope, profile) {
  const startedAt = previousScanAt(scope, profile);
  return Number.isFinite(startedAt) && startedAt <= Date.now()
    ? startedAt + ledgerRefreshSeconds(profile.refreshSeconds) * 1000 : 0;
}

function setFastRefresh(scope, dueAt = null) {
  if (fastRefresh?.scope === scope && fastRefresh.dueAt === dueAt) return;
  if (fastRefresh) clearTimeout(fastRefresh.timer);
  fastRefresh = undefined;
  if (dueAt === null) return;
  const timer = setTimeout(() => {
    fastRefresh = undefined;
    queueTick(ledgerAlarm, { expectedFastScope: scope, scheduledAt: dueAt });
  }, Math.max(0, dueAt - Date.now()));
  fastRefresh = { scope, dueAt, timer };
}

async function schedule() {
  const { scope, available, locale, palette } = await ledgerContext();
  const profile = available ? await readLedgerProfile(scope) : null;
  const enabled = profile?.enabled;
  const refreshSeconds = ledgerRefreshSeconds(profile?.refreshSeconds);
  watchedTabId = enabled ? profile.statementTabId : undefined;
  if (chrome.action?.setBadgeText) {
    const tab = Number.isInteger(watchedTabId) ? await chrome.tabs.get(watchedTabId).catch(() => null) : null;
    const live = enabled && profile.status === "ledgerWatching" && Date.now() - profile.checkedAt < refreshSeconds * 1000 + minute
      && tab?.url?.startsWith(`${baleOrigin}/`) && !tab.discarded && !tab.pendingUrl
      && await chrome.permissions.contains(balePermission);
    const status = live ? "ledgerBadgeLive" : profile?.status === "ledgerWatching" ? "ledgerBaleNeedChat" : profile?.status;
    const marker = enabled && profile.showBadge !== false ? (live ? "ON" : "!") : "";
    const drawn = await setToolbarBrand(palette, marker).then(() => true, () => false);
    await Promise.allSettled([
      chrome.action.setBadgeText({ text: drawn ? "" : marker }),
      chrome.action.setBadgeBackgroundColor({ color: live ? "#157248" : "#985714" }),
      chrome.action.setTitle({ title: enabled ? `Ease · ${translate(locale, status)}` : "Ease" })
    ]);
  }
  const waiting = available && (await ledgerDeliveries(scope, Number.MAX_SAFE_INTEGER, 1)).length > 0;
  await Promise.all([
    setLedgerAlarm(ledgerAlarm, enabled ? ledgerAlarmMinutes(refreshSeconds) : 0),
    setLedgerAlarm(deliveryAlarm, waiting ? 1 : 0)
  ]);
  // The native alarm wakes a suspended worker. The timer fills the intervals between wakeups.
  const fast = enabled && profile.account && refreshSeconds === ledgerFastRefreshSeconds;
  setFastRefresh(scope, fast ? nextScanDueAt(scope, profile) : null);
}

async function checkLedger(scope, profile, scheduledAt) {
  await scanLedger(scope, profile, scheduledAt).catch(() => updateLedgerProfile(scope, { status: "ledgerReadIssue" }));
  await dispatch(scope);
}

async function tick(name, { expectedFastScope, overdueScope, scheduledAt } = {}) {
  try {
    const { scope, available } = await ledgerContext();
    if (!available) return;
    if (name === ledgerAlarm) {
      const profile = await readLedgerProfile(scope);
      const fast = profile.enabled && profile.account && ledgerRefreshSeconds(profile.refreshSeconds) === ledgerFastRefreshSeconds;
      if (expectedFastScope !== undefined && (!fast || scope !== expectedFastScope)) return;
      if (overdueScope !== undefined && (!profile.enabled || !profile.account || scope !== overdueScope)) return;
      if ((fast || overdueScope !== undefined) && nextScanDueAt(scope, profile) > Date.now()) return;
      await checkLedger(scope, profile, scheduledAt);
    } else await dispatch(scope);
    await notifyView();
  } finally { await schedule(); }
}

function queueTick(name, options) {
  if (scheduledTicks.has(name)) return;
  scheduledTicks.add(name);
  enqueue(() => tick(name, options)).catch(() => {}).finally(() => scheduledTicks.delete(name));
}

async function openChat(windowId, tabId) {
  if (await chrome.permissions.contains(balePermission)) {
    const match = await findChat(windowId, tabId);
    if (Number.isInteger(match.tabId)) {
      const tab = await chrome.tabs.update(match.tabId, { active: true, pinned: true });
      if (Number.isInteger(tab?.windowId)) await chrome.windows.update(tab.windowId, { focused: true });
      return;
    }
  }
  await chrome.tabs.create({ url: baleChat, pinned: true });
}

function visibleLedgerProfile(profile) {
  if (!profile.webhook) return profile;
  const { signing, ...webhook } = profile.webhook;
  return { ...profile, webhook: { ...webhook, keyId: signing?.keyId } };
}

function preferencesFrom(request) {
  const preferences = {};
  if (typeof request.showBadge === "boolean") preferences.showBadge = request.showBadge;
  if (ledgerRefreshIntervals.includes(request.refreshSeconds)) preferences.refreshSeconds = ledgerRefreshSeconds(request.refreshSeconds);
  return preferences;
}

async function handleLedger(request) {
  const { scope, available } = await ledgerContext();
  const fail = error => ({ error });
  if (!available || (request.scope !== undefined && request.scope !== scope)) return fail("ledgerUnavailable");
  const profile = await readLedgerProfile(scope);
  const { action, windowId, tabId } = request;
  if (action === "view") return { profile: visibleLedgerProfile(profile) };
  if (["accounts", "select", "start"].includes(action) && !await chrome.permissions.contains(balePermission)) {
    return fail("ledgerBankPermission");
  }
  switch (action) {
    case "open":
      await openChat(windowId, profile.statementTabId);
      return { profile: visibleLedgerProfile(profile) };
    case "accounts": {
      const chat = await readAccounts(windowId, profile.statementTabId);
      return chat.status === "ready" ? { accounts: chat.accounts, tabId: chat.tabId } : fail(chat.status);
    }
    case "select": {
      if (!Number.isInteger(tabId)) return fail("ledgerBaleNeedChat");
      const chat = await readAccounts(windowId, tabId, { restrict: true });
      const account = chat.accounts?.find(entry => entry.id === request.id);
      if (!account) return fail(chat.status === "ready" ? "ledgerAccountUnavailable" : chat.status);
      if (account.id !== profile.account?.id) {
        await updateLedgerProfile(scope, { account, enabled: false, checkedAt: null, baleReloadAt: null, statementTabId: tabId, status: "ledgerPaused" });
      }
      break;
    }
    case "start": {
      if (!profile.account) return fail("ledgerSelectAccount");
      const startedAt = Date.now();
      const chat = await readAccounts(windowId, tabId ?? profile.statementTabId);
      if (chat.status !== "ready") return fail(chat.status);
      if (!chat.confirmed) return fail("ledgerBaleLatest");
      if (!chat.rows.some(row => row.accountId === profile.account.id)) return fail("ledgerAccountUnavailable");
      lastScan = { scope, accountId: profile.account.id, at: startedAt };
      await updateLedgerProfile(scope, { enabled: true, statementTabId: chat.tabId });
      if (await recordLedgerScan(scope, profile.account.id, chat)) await notifyView();
      await schedule();
      await dispatch(scope);
      break;
    }
    case "stop":
      await updateLedgerProfile(scope, { enabled: false, status: "ledgerPaused", baleReloadAt: null, statementTabId: null });
      break;
    case "check":
      await checkLedger(scope, profile);
      break;
    case "preferences":
      await updateLedgerProfile(scope, preferencesFrom(request));
      break;
    case "webhook-signing": {
      const signing = profile.webhook?.signing;
      return signing && signing.keyId === request.keyId ? { secret: signing.secret } : fail("ledgerWebhookInvalid");
    }
    case "webhook": {
      const endpoint = request.url ? ledgerEndpoint(request.url) : null;
      if (request.url && (!endpoint || !ledgerDirections.includes(request.filter))) return fail("ledgerWebhookInvalid");
      const secret = ledgerSigningSecret(request.signingSecret);
      const keyId = ledgerSigningKeyId(request.signingKeyId);
      if (endpoint && request.signingSecret && !secret) return fail("ledgerSigningKeyInvalid");
      if (endpoint && request.signingKeyId && !keyId) return fail("ledgerSigningKeyIdInvalid");
      if (endpoint && !await chrome.permissions.contains(endpoint.permission)) return fail("ledgerWebhookPermission");
      if (!endpoint) {
        await updateLedgerWebhook(scope, null, preferencesFrom(request));
        break;
      }
      const previous = profile.webhook;
      const sameEndpoint = endpoint.url === previous?.url;
      const sameFilter = request.filter === previous?.filter;
      const saved = sameEndpoint ? previous.signing : null;
      if (keyId && !secret && !saved) return fail("ledgerSigningKeyRequired");
      const sameSigning = saved && (!secret || secret === saved.secret) && (!keyId || keyId === saved.keyId);
      const signing = sameSigning ? saved : createLedgerSigning(secret ?? saved?.secret, keyId ?? undefined);
      await updateLedgerWebhook(scope, { url: endpoint.url, filter: request.filter, signing,
        id: sameEndpoint && sameFilter ? previous.id : crypto.randomUUID() }, preferencesFrom(request));
      break;
    }
    case "test": {
      if (!profile.webhook) return fail("ledgerWebhookInvalid");
      const { ok, code, detail } = await postLedgerWebhook(profile.webhook, ledgerTestPayload(), { inspectError: true });
      await updateLedgerProfile(scope, { test: { ok, code, detail, at: Date.now() } });
      break;
    }
    case "send": {
      if (!profile.account) return fail("ledgerSelectAccount");
      const endpoint = ledgerEndpoint(profile.webhook?.url);
      if (!endpoint || typeof request.id !== "string") return fail("ledgerSendUnavailable");
      if (!await chrome.permissions.contains(endpoint.permission)) return fail("ledgerWebhookPermission");
      const { id } = request;
      const accountId = profile.account.id;
      const target = profile.webhook.id;
      let queued = await queueLedgerSend(scope, accountId, id, target, Date.now());
      if (queued.error === "ledgerReceiptUnavailable" && await chrome.permissions.contains(balePermission)) {
        const chat = await readAccounts(windowId, profile.statementTabId, { moveToLatest: false, history: true });
        const receipt = chat.rows?.find(row => row.accountId === accountId && row.id === id);
        const current = await ledgerContext();
        if (receipt && current.available && current.scope === scope) {
          queued = await queueLedgerSend(scope, accountId, id, target, Date.now(), receipt.webhookFields);
        }
      }
      if (!queued.row) return fail(queued.error);
      await dispatch(scope, queued.row);
      break;
    }
    case "retry": {
      if (!profile.account) return fail("ledgerSelectAccount");
      if (typeof request.id !== "string") return fail("ledgerWebhookInvalid");
      const row = await queueLedgerRetry(scope, profile.account.id, request.id, profile.webhook?.id, Date.now());
      if (row) await dispatch(scope, row);
      break;
    }
    default: return fail("ledgerUnavailable");
  }
  await notifyView();
  await schedule();
  return { profile: visibleLedgerProfile(await readLedgerProfile(scope)) };
}

export function registerLedgerHandlers(fromWorkspacePage) {
  chrome.runtime.onMessage.addListener((request, sender, respond) => {
    if (request?.type !== ledgerMessage || !fromWorkspacePage(sender)) return;
    if (request.action === "wake") {
      if (typeof request.scope === "string") queueTick(ledgerAlarm, { overdueScope: request.scope });
      respond({ ok: true });
      return false;
    }
    const permission = request.action === "webhook" ? ledgerEndpoint(request.url)?.permission
      : ["accounts", "start"].includes(request.action) ? balePermission : null;
    // The permission dialog can close the toolbar popup before the user answers.
    const granted = permission && chrome.permissions.request(permission).catch(() => false);
    const work = async () => {
      if (granted && !await granted) return { error: request.action === "webhook" ? "ledgerWebhookPermission" : "ledgerBankPermission" };
      return handleLedger(request);
    };
    (request.action === "view" ? work() : enqueue(work)).then(respond, () => respond({ error: "ledgerUnavailable" }));
    return true;
  });
  const restore = () => enqueue(schedule).catch(() => {});
  chrome.runtime.onInstalled?.addListener(async () => {
    const origin = `https://${legacyBankHost}/*`;
    const granted = await chrome.permissions.getAll().catch(() => null);
    if (granted?.origins?.includes(origin)) await chrome.permissions.remove({ origins: [origin] }).catch(() => {});
    restore();
  });
  chrome.runtime.onStartup?.addListener(restore);
  chrome.storage.onChanged.addListener((changes, area) => {
    const workspace = changes[storageKey];
    if (area === "local" && (changes[workspaceOwnerKey] || workspace?.oldValue?.tabs?.includes("ledger")
      !== workspace?.newValue?.tabs?.includes("ledger") || workspace?.oldValue?.locale !== workspace?.newValue?.locale
      || workspace?.oldValue?.palette !== workspace?.newValue?.palette)) restore();
  });
  chrome.tabs.onUpdated?.addListener((tabId, change) => {
    if (tabId === watchedTabId && (change.url || change.status === "complete" || change.discarded !== undefined)) restore();
  });
  chrome.tabs.onRemoved?.addListener(tabId => { if (tabId === watchedTabId) restore(); });
  chrome.permissions.onRemoved?.addListener(({ origins }) => { if (origins?.includes(balePermission.origins[0])) restore(); });
  chrome.alarms.onAlarm.addListener(({ name, scheduledTime }) => {
    if (name === ledgerAlarm || name === deliveryAlarm) queueTick(name, { scheduledAt: scheduledTime });
  });
  restore();
}
