import { ledgerDigits } from "./ledger-bank.js";
import { createLedgerSigning } from "./ledger-webhook.js";
import { normalizeSearchText } from "./workspace-search.js";

export const ledgerUpdateKey = "easeLedgerUpdated";
export const ledgerPageSize = 20;
export const ledgerFastRefreshSeconds = 15;
export const ledgerRefreshIntervals = Object.freeze([ledgerFastRefreshSeconds, 60, 300, 600]);
export const ledgerScope = owner => owner ? `account:${owner}` : "device";
const profileStore = "profiles";
const rowStore = "transactions";
const cursorStore = "cursors";
let opening;

export function ledgerRefreshSeconds(value) {
  if (value === 30) return ledgerFastRefreshSeconds;
  return ledgerRefreshIntervals.includes(value) ? value : 60;
}

export function ledgerAlarmMinutes(value, userAgent = globalThis.navigator?.userAgent ?? "") {
  const seconds = ledgerRefreshSeconds(value);
  if (seconds !== ledgerFastRefreshSeconds) return seconds / 60;
  const chromeVersion = /(?:Chrome|Chromium)\/(\d+)/u.exec(userAgent)?.[1];
  return chromeVersion && Number(chromeVersion) < 120 ? 1 : 0.5;
}

function database() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const request = indexedDB.open("ease-bank-ledger", 3);
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      if (oldVersion < 1) {
        db.createObjectStore(profileStore, { keyPath: "scope" });
        db.createObjectStore(cursorStore, { keyPath: ["scope", "accountId"] });
        const records = db.createObjectStore(rowStore, { keyPath: ["scope", "accountId", "id"] });
        records.createIndex("byTime", ["scope", "accountId", "occurredAt", "id"]);
        records.createIndex("byDelivery", ["scope", "dueAt", "accountId", "id"]);
      }
      const records = request.transaction.objectStore(rowStore);
      if (oldVersion < 2) records.createIndex("byWebhook", ["scope", "delivery.target"]);
      if (records.indexNames.contains("byDirection")) records.deleteIndex("byDirection");
      records.createIndex("byArrival", ["scope", "accountId", "recordedAt", "occurredAt", "id"]);
      records.createIndex("byDirectionArrival", ["scope", "accountId", "direction", "recordedAt", "occurredAt", "id"]);
      const migrate = records.openCursor();
      migrate.onsuccess = () => {
        const cursor = migrate.result;
        if (!cursor) return;
        const row = cursor.value;
        const recordedAt = Number.isFinite(row.recordedAt) ? row.recordedAt : row.occurredAt;
        const sourceCardNumber = row.sourceCardNumber ?? row.delivery?.details?.source_card_number;
        const destination = row.destination ?? row.delivery?.details?.destination;
        if (recordedAt !== row.recordedAt || sourceCardNumber !== row.sourceCardNumber || destination !== row.destination) {
          cursor.update({ ...row, recordedAt, sourceCardNumber, destination });
        }
        cursor.continue();
      };
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = db.onclose = () => { db.close(); opening = undefined; };
      resolve(db);
    };
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

const valueOf = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function transaction(stores, mode, read) {
  const tx = (await database()).transaction(stores, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
  const finished = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("Ledger transaction aborted"));
  });
  finished.catch(() => {});
  try {
    const value = await read(tx);
    await finished;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* The browser may have already aborted the transaction. */ }
    await finished.catch(() => {});
    throw error;
  }
}

const rangeFor = parts => IDBKeyRange.bound(parts, [...parts, []]);
const defaults = scope => ({ scope, source: "bale", account: null, enabled: false, status: "ledgerPaused", checkedAt: null, webhook: null, test: null });

function baleProfile(saved, scope) {
  if (!saved) return defaults(scope);
  if (saved.source === "bale") return saved;
  const { refreshAttempt, refreshedAt, ...profile } = saved;
  return { ...profile, source: "bale", enabled: false, checkedAt: null, statementTabId: null, test: null,
    status: saved.account ? "ledgerBaleSetup" : "ledgerPaused" };
}

export async function readLedgerProfile(scope) {
  const profile = await transaction([profileStore], "readonly", async tx =>
    baleProfile(await valueOf(tx.objectStore(profileStore).get(scope)), scope));
  if (!profile.webhook || profile.webhook.signing) return profile;
  return transaction([profileStore], "readwrite", async tx => {
    const profiles = tx.objectStore(profileStore);
    const current = baleProfile(await valueOf(profiles.get(scope)), scope);
    if (!current.webhook || current.webhook.signing) return current;
    const signed = { ...current, test: null, webhook: { ...current.webhook, signing: createLedgerSigning() } };
    profiles.put(signed);
    return signed;
  });
}

export function updateLedgerProfile(scope, changes) {
  return transaction([profileStore], "readwrite", async tx => {
    const profiles = tx.objectStore(profileStore);
    const profile = { ...baleProfile(await valueOf(profiles.get(scope)), scope), ...changes };
    profiles.put(profile);
    return profile;
  });
}

export function updateLedgerWebhook(scope, webhook, preferences = {}) {
  return transaction([profileStore, rowStore], "readwrite", async tx => {
    const profiles = tx.objectStore(profileStore);
    const profile = baleProfile(await valueOf(profiles.get(scope)), scope);
    const previous = profile.webhook;
    if (previous && previous.id !== webhook?.id) {
      await new Promise((resolve, reject) => {
        const request = tx.objectStore(rowStore).index("byWebhook").openCursor(IDBKeyRange.only([scope, previous.id]));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve();
          if (["queued", "awaiting", "failed"].includes(cursor.value.delivery.state)) {
            const { details, ...receipt } = cursor.value.delivery;
            cursor.update({ ...cursor.value, dueAt: undefined, delivery: { ...receipt, state: "cancelled" } });
          }
          cursor.continue();
        };
      });
    }
    const sameTest = webhook?.id === previous?.id && webhook?.signing?.keyId === previous?.signing?.keyId
      && webhook?.signing?.secret === previous?.signing?.secret;
    profiles.put({ ...profile, ...preferences, webhook, test: sameTest ? profile.test : null });
  });
}

export function recordLedgerScan(scope, accountId, reading) {
  const { tabId, confirmed } = reading;
  const rows = reading.rows.filter(row => row.accountId === accountId);
  return transaction([profileStore, rowStore, cursorStore], "readwrite", async tx => {
    const profiles = tx.objectStore(profileStore);
    const profile = await valueOf(profiles.get(scope));
    if (profile?.source !== "bale" || !profile.enabled || profile.account?.id !== accountId) return;
    // Only a confirmed latest-window read may move the clock or enqueue a delivery.
    // History reads (including manual webhook recovery) never carry that confirmation.
    if (!confirmed || !rows.length) {
      profiles.put({ ...profile, statementTabId: tabId, status: confirmed ? "ledgerAccountUnavailable" : "ledgerBaleLatest" });
      return;
    }
    const records = tx.objectStore(rowStore);
    const cursors = tx.objectStore(cursorStore);
    const cursorId = `bale:${accountId}`;
    const cursor = await valueOf(cursors.get([scope, cursorId]));
    const boundary = cursor?.gap ?? (cursor?.head.length ? { ids: cursor.head, newestAt: cursor.newestAt } : null);
    const overlap = boundary ? rows.findIndex(row => boundary.ids.includes(row.id)) : -1;
    const newestAt = rows[0].receivedAt;
    if (newestAt < cursor?.newestAt) {
      profiles.put({ ...profile, statementTabId: tabId, status: "ledgerBaleLatest" });
      return;
    }
    const checkedAt = Date.now();
    const gap = boundary && overlap < 0 && newestAt >= boundary.newestAt ? boundary : null;
    const prior = await Promise.all(rows.map(row => valueOf(records.get([scope, accountId, row.id]))));
    const existing = new Map(prior.filter(Boolean).map(row => [row.id, row]));
    const hasArrivals = existing.size < rows.length;
    let recordedAt = checkedAt;
    if (hasArrivals) {
      const [latest] = await readRows(records.index("byArrival"), rangeFor([scope, accountId]), 1);
      recordedAt = Math.max(checkedAt, (latest?.recordedAt ?? 0) + 1);
    }
    for (const [index, row] of rows.entries()) {
      const { id, direction, amount, operation, reference, occurredAt, webhookFields } = row;
      const sourceCardNumber = webhookFields?.source_card_number;
      const destination = webhookFields?.destination;
      const saved = existing.get(id);
      if (saved) {
        const addSourceCard = saved.source === "bmi_bale" && !saved.sourceCardNumber && sourceCardNumber;
        const addDestination = saved.source === "bmi_bale" && !saved.destination && destination;
        const addReceipt = saved.source === "bmi_bale" && !saved.delivery && !saved.receiptFields && webhookFields;
        if (saved.bankStatus !== "posted" || addSourceCard || addDestination || addReceipt) {
          const verified = { ...saved, bankStatus: "posted" };
          if (addSourceCard) verified.sourceCardNumber = sourceCardNumber;
          if (addDestination) verified.destination = destination;
          if (addReceipt) verified.receiptFields = webhookFields;
          if (saved.bankStatus !== "posted" && saved.delivery?.state === "awaiting") {
            verified.delivery = { ...saved.delivery, state: "queued" };
            verified.dueAt = checkedAt;
          }
          records.put(verified);
        }
        continue;
      }
      const webhook = profile.webhook;
      const recentTie = index < ledgerPageSize && row.receivedAt === boundary?.newestAt;
      const afterBaseline = cursor && (!boundary || (overlap >= 0 ? index < overlap || recentTie : row.receivedAt > boundary.newestAt));
      const notify = afterBaseline && webhook && (webhook.filter === "all" || webhook.filter === row.direction);
      records.add({ id, direction, amount, operation, reference, occurredAt, scope, accountId, accountLast4: profile.account.last4,
        source: "bmi_bale", currency: "IRR", recordedAt, bankStatus: "posted", sourceCardNumber, destination,
        ...(cursor ? { highlightPending: true } : {}), ...(notify ? {
          dueAt: checkedAt, delivery: { state: "queued", target: webhook.id, attempts: [], details: webhookFields }
        } : { receiptFields: webhookFields }) });
    }
    if (!cursor || newestAt >= cursor.newestAt) {
      cursors.put({ scope, accountId: cursorId, head: rows.slice(0, ledgerPageSize).map(row => row.id), newestAt: newestAt ?? 0, gap });
    }
    const status = gap || (cursor?.gap && overlap < 0) ? "ledgerCoverageGap" : "ledgerWatching";
    profiles.put({ ...profile, checkedAt, status, statementTabId: tabId, baleReloadAt: null });
    return hasArrivals;
  });
}

function displayRow(row) {
  if (!row) return row;
  const { receiptFields, ...record } = row;
  if (!record.delivery?.details) return record;
  const { details, ...receipt } = record.delivery;
  return { ...record, delivery: receipt };
}

function readRows(index, range, limit, skip = 0, matches = () => true) {
  return new Promise((resolve, reject) => {
    const rows = [];
    const request = index.openCursor(range, "prev");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve(rows);
      if (skip) {
        cursor.advance(skip);
        skip = 0;
        return;
      }
      if (matches(cursor.value)) rows.push(cursor.value);
      if (rows.length === limit) resolve(rows);
      else cursor.continue();
    };
  });
}

export function readLedgerPage(scope, accountId, direction = "all", page = 1, rowId) {
  return transaction([rowStore], "readonly", async tx => {
    const records = tx.objectStore(rowStore);
    const index = records.index(direction === "all" ? "byArrival" : "byDirectionArrival");
    const prefix = direction === "all" ? [scope, accountId] : [scope, accountId, direction];
    const range = rangeFor(prefix);
    if (rowId) {
      const row = await valueOf(records.get([scope, accountId, rowId]));
      if (row && (direction === "all" || direction === row.direction)) {
        const key = [...prefix, row.recordedAt, row.occurredAt, row.id];
        const newer = await valueOf(index.count(IDBKeyRange.bound(key, range.upper, true)));
        page = Math.floor(newer / ledgerPageSize) + 1;
      }
    }
    const total = await valueOf(index.count(range));
    const latestPage = Math.max(1, Math.ceil(total / ledgerPageSize));
    const currentPage = Math.min(latestPage, page);
    const rows = await readRows(index, range, ledgerPageSize, (currentPage - 1) * ledgerPageSize);
    return { rows: rows.map(displayRow), total, page: currentPage };
  });
}

export function searchLedger(scope, accountId, query, { locale, amounts, dates, types }) {
  const normalize = value => ledgerDigits(normalizeSearchText(value, locale));
  const words = normalize(query).split(/\s+/u).filter(Boolean);
  if (!words.length) return Promise.resolve([]);
  return transaction([rowStore], "readonly", tx => readRows(tx.objectStore(rowStore).index("byTime"), rangeFor([scope, accountId]), 20, 0, row => {
    const fields = [row.operation, row.reference, row.accountLast4, row.currency, row.destination,
      row.receiptFields?.destination, row.delivery?.details?.destination, String(row.amount), amounts.format(row.amount),
      dates.format(row.occurredAt), types[row.direction]].map(normalize);
    return words.every(word => fields.some(field => field.includes(word)));
  }).then(rows => rows.map(displayRow)));
}

export const readLedgerRow = (scope, accountId, id) => transaction([rowStore], "readonly", tx =>
  valueOf(tx.objectStore(rowStore).get([scope, accountId, id])).then(displayRow));

export function markLedgerArrivalsSeen(scope, accountId, ids) {
  return transaction([rowStore], "readwrite", async tx => {
    const records = tx.objectStore(rowStore);
    const rows = await Promise.all(ids.map(id => valueOf(records.get([scope, accountId, id]))));
    for (const row of rows) {
      if (!row?.highlightPending) continue;
      const { highlightPending, ...seen } = row;
      records.put(seen);
    }
  });
}

export const ledgerDeliveries = (scope, now, limit = 5) => transaction([rowStore], "readonly", tx =>
  valueOf(tx.objectStore(rowStore).index("byDelivery").getAll(IDBKeyRange.bound([scope], [scope, now, []]), limit)));

export function canRetryLedgerDelivery(row, webhookId) {
  return Boolean(webhookId && row?.bankStatus === "posted" && row.delivery?.target === webhookId
    && ["failed", "queued"].includes(row.delivery.state));
}

export function canSendLedgerManually(row, webhookId) {
  return Boolean(webhookId && row?.source === "bmi_bale" && row.bankStatus === "posted" && !row.delivery);
}

export function queueLedgerSend(scope, accountId, id, webhookId, now, recoveredFields) {
  return transaction([rowStore], "readwrite", async tx => {
    const store = tx.objectStore(rowStore);
    const saved = await valueOf(store.get([scope, accountId, id]));
    if (!canSendLedgerManually(saved, webhookId)) return { error: "ledgerSendUnavailable" };
    const { receiptFields, ...row } = saved;
    const details = receiptFields ?? recoveredFields;
    if (!details) return { error: "ledgerReceiptUnavailable" };
    const queued = { ...row, dueAt: now, delivery: { state: "queued", target: webhookId, attempts: [], details } };
    store.put(queued);
    return { row: queued };
  });
}

export function queueLedgerRetry(scope, accountId, id, webhookId, now) {
  return transaction([rowStore], "readwrite", async tx => {
    const store = tx.objectStore(rowStore);
    const row = await valueOf(store.get([scope, accountId, id]));
    if (!canRetryLedgerDelivery(row, webhookId)) return null;
    const queued = { ...row, dueAt: now, delivery: { ...row.delivery, state: "queued", count: 0 } };
    store.put(queued);
    return queued;
  });
}

export function setLedgerDelivery(row, delivery, dueAt) {
  return transaction([rowStore], "readwrite", async tx => {
    const store = tx.objectStore(rowStore);
    const stored = await valueOf(store.get([row.scope, row.accountId, row.id]));
    if (!stored?.delivery) return;
    const { details, ...receipt } = delivery;
    const payload = details ?? stored.delivery.details;
    const keepPayload = payload && ["queued", "awaiting", "failed"].includes(receipt.state);
    store.put({ ...stored, dueAt, delivery: keepPayload ? { ...receipt, details: payload } : receipt });
  });
}
