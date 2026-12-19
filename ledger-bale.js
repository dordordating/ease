import { ledgerAccountKey, ledgerDigits, ledgerHash, ledgerSourceCardNumber, ledgerTransactionTime } from "./ledger-bank.js";

export const baleOrigin = "https://web.bale.ai";
export const baleChat = `${baleOrigin}/@bam_bmi`;
export const balePermission = { origins: [`${baleOrigin}/*`] };

// Serialized by Chrome and run in the isolated world on the user’s open chat.
export function inspectBaleChat(origin, moveToLatest = false, history = false, loadedSince = null, scan, deadline) {
  if (Date.now() > deadline) return { status: "ledgerReadIssue" };
  if (location.origin !== origin || window.top !== window) return { status: "ledgerBaleNeedChat" };
  // Chrome can still expose the previous document after accepting a reload request.
  if (loadedSince !== null && (performance.timeOrigin < loadedSince || document.readyState !== "complete")) {
    return { status: "ledgerBaleRefreshing" };
  }
  const list = document.getElementById("message_list_scroller_id");
  const pane = list?.closest(".main-section-container");
  if (!pane || !list.getClientRects().length) return { status: "ledgerBaleNeedChat" };
  const officialTitle = Array.from(pane.querySelectorAll("p")).some(label =>
    !list.contains(label) && !label.closest("#chat_footer") &&
    label.textContent.replace(/[\u064b-\u065f]/gu, "").replace(/\u200c/gu, " ").trim() === "اطلاع رسانی بانک ملی ایران");
  const bankComponent = list.querySelector('[data-sentry-component="SaptaEmptyState"]');
  if (!officialTitle || !bankComponent) {
    return { status: "ledgerBaleNeedChat" };
  }

  const messages = Array.from(list.querySelectorAll("[data-sid][data-date]"));
  if (!history) {
    // Bale keeps a translated, offscreen control mounted when at the end.
    // In a hidden tab elementFromPoint can miss even the active control.
    const viewport = list.getBoundingClientRect();
    const controls = Array.from(pane.querySelectorAll('[role="button"], button')).filter(button => {
      if (button.closest("[data-sid], #chat_footer, [aria-hidden=true]") || button.disabled
        || button.getAttribute("aria-disabled") === "true"
        || !button.querySelector('svg[aria-label="ArrowDown2-icon"] use[href="#bi-ArrowDown2"]')) return false;
      const style = getComputedStyle(button);
      return style.visibility === "visible" && style.opacity !== "0" && button.getClientRects().length;
    });
    const buttons = controls.filter(button => {
      const { left, top, width, height } = button.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height / 2;
      return width > 0 && height > 0 && x >= viewport.left && x <= viewport.right
        && y >= viewport.top && y <= viewport.bottom;
    });
    const reversed = getComputedStyle(list).flexDirection === "column-reverse" || list.scrollTop < 0;
    const distance = reversed ? Math.abs(list.scrollTop) : list.scrollHeight - list.clientHeight - list.scrollTop;
    let newest;
    for (const message of messages) {
      if (!newest || Number(message.dataset.date) > Number(newest.dataset.date)
        || (!reversed && message.dataset.date === newest.dataset.date)) newest = message;
    }
    const tail = newest?.dataset.sid;
    const date = Number(newest?.dataset.date);
    const box = newest?.getBoundingClientRect();
    const inView = box?.height > 0 && box.bottom > viewport.top && box.top < viewport.bottom;
    // Keep an unresolved jump in this document's isolated world across checks.
    // A vanished button plus an unchanged virtual window is still pending.
    const state = globalThis.easeLedgerBale ??= {};
    const moving = { status: "ledgerBaleMoving" };
    const jump = state.jump;
    const unchanged = jump?.needsRender && tail === jump.tail && date === jump.date;
    // A previous attempt can leave the same control collapsed without ever
    // rendering its target. Allow the next check to retry that specific jump.
    const retry = unchanged && jump.scan !== scan && document.hidden && controls.length === 1;
    if (buttons.length || distance > 2 || retry) {
      if (!moveToLatest) return { status: "ledgerBaleLatest" };
      state.stable = null;
      const button = retry ? controls[0] : buttons.length === 1 ? buttons[0] : null;
      if (button && (!jump || jump.scan !== scan || Date.now() - jump.at >= 2000)) {
        const rect = button.getBoundingClientRect();
        if (document.hidden || button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) {
          state.jump = { tail, date, scan, at: Date.now(), needsRender: distance <= 2 || inView };
          button.click();
        }
      }
      if (distance > 2) {
        list.scrollTo({ top: reversed ? 0 : list.scrollHeight, behavior: "instant" });
        // The native scroll handler can be held until the next visible frame.
        list.dispatchEvent(new Event("scroll"));
      }
      return moving;
    }
    if (!messages.length && !state.jump) return { status: "ledgerBaleNoReceipts" };
    if (!tail || !Number.isFinite(date) || !inView || unchanged || date < jump?.date
      || list.closest('[aria-busy="true"]') || list.querySelector('[aria-busy="true"]')) {
      state.stable = null;
      return moving;
    }
    if (moveToLatest) {
      // The jump may first render the unread boundary, then the actual tail.
      const signature = JSON.stringify([tail, date, messages.length, newest.textContent]);
      const now = Date.now();
      const prev = state.stable;
      if (prev?.scan !== scan || prev.signature !== signature || now - prev.last > 1200) {
        state.stable = { scan, signature, since: now, last: now };
        return moving;
      }
      prev.last = now;
      if (now - prev.since < 1500) return moving;
      delete globalThis.easeLedgerBale;
    }
  }
  const receipts = [];
  for (const message of messages) {
    const lines = Array.from(message.querySelectorAll(".message-block span.p[dir=rtl]"), span => span.textContent.trim());
    if (lines.some(line => line.startsWith("شماره حساب:")) && lines.some(line => line.startsWith("مبلغ:"))) {
      receipts.push({ lines, receivedAt: Number(message.dataset.date) });
    }
  }
  return { status: "ready", receipts, confirmed: moveToLatest && !history };
}

export async function readBaleTab(tabId, { moveToLatest = false, history = false, loadedSince = null } = {}) {
  // Pace probes in the worker, independent of hidden-tab animation frames and timer throttling.
  const scan = crypto.randomUUID();
  const deadline = Date.now() + 9000;
  do {
    let timer;
    try {
      const result = await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId }, world: "ISOLATED", func: inspectBaleChat,
          args: [baleOrigin, moveToLatest, history, loadedSince, scan, deadline]
        }).catch(() => []),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.min(6000, deadline - Date.now())); })
      ]);
      if (!result?.[0]?.result || Date.now() > deadline) return { status: "ledgerReadIssue" };
      const chat = result[0].result;
      if (chat.status !== "ledgerBaleMoving") return chat;
      if (!moveToLatest) return { status: "ledgerBaleLatest" };
    } finally { clearTimeout(timer); }
    await new Promise(resolve => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  return { status: "ledgerBaleLatest" };
}

const clean = value => String(value ?? "").replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
const numeric = value => ledgerDigits(clean(value)).replace(/−/gu, "-");
const knownFields = new Set(["مبلغ", "مانده", "شماره حساب", "توضیحات", "شعبه", "شماره پیگیری", "مقصد تراکنش", "زمان"]);

function parseReceipt(notice) {
  const lines = notice.lines.map(clean).filter(Boolean);
  const fields = Object.fromEntries(lines.filter(line => line.includes(":")).map(line => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  }));
  const number = /^#?\s*(\d{13})$/u.exec(numeric(fields["شماره حساب"]))?.[1];
  const signed = /^([+-])?\s*(\d[\d,٬ ]*)\s*([+-])?\s*ریال$/u.exec(numeric(fields["مبلغ"]));
  const balanceMatch = /^([+-]?\d[\d,٬ ]*)\s*ریال$/u.exec(numeric(fields["مانده"]));
  const date = /^(\d{2}:\d{2})\s+(\d{4})\/(\d{1,2})\/(\d{1,2})$/u.exec(numeric(fields["زمان"]));
  const sign = signed?.[1] ?? signed?.[3];
  if (!number || !sign || (signed[1] && signed[3]) || !balanceMatch || !date) return null;
  const amount = Number(signed[2].replace(/[,٬ ]/gu, ""));
  const balance = Number(balanceMatch[1].replace(/[,٬ ]/gu, ""));
  const time = `${date[2]}/${Number(date[3])}/${Number(date[4])}، ساعت ${date[1]}`;
  const occurredAt = ledgerTransactionTime(time);
  if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(balance) || occurredAt === null) return null;
  const direction = sign === "+" ? "deposit" : "withdrawal";
  const tag = lines.find(line => /^#[^\d۰-۹٠-٩]/u.test(line));
  const operation = tag?.slice(1).replace(/_+/gu, " ").replace(/[يى]/gu, "ی").replace(/ك/gu, "ک").trim() || "";
  const reference = numeric(fields["شماره پیگیری"]);
  const additional = Object.fromEntries(Object.entries(fields).filter(([label]) => label && !knownFields.has(label)));
  const destination = fields["مقصد تراکنش"];
  const webhookFields = {
    account_number: number,
    statement_balance_irr: balance,
    operation: operation || undefined,
    receipt_title: lines.find(line => !line.startsWith("#") && !line.includes(":")),
    operation_tag: tag,
    bank_reference: Object.hasOwn(fields, "شماره پیگیری") ? reference : undefined,
    description: fields["توضیحات"],
    branch_code: fields["شعبه"],
    destination,
    source_card_number: ledgerSourceCardNumber(destination),
    bank_time: fields["زمان"],
    ...(Object.keys(additional).length ? { receipt_fields: additional } : {})
  };
  const receivedAt = Number.isSafeInteger(notice.receivedAt) && notice.receivedAt > 0 ? notice.receivedAt : occurredAt;
  return { number, direction, amount, balance, occurredAt, receivedAt, reference, time, operation,
    webhookFields: Object.fromEntries(Object.entries(webhookFields).filter(([, value]) => value !== undefined)) };
}

export async function normalizeBaleReceipts(receipts) {
  const accountKeys = new Map();
  const accounts = new Map();
  const rows = [];
  const seen = new Set();
  const counts = new Map();
  const parsed = receipts.map(parseReceipt).filter(Boolean).sort((a, b) => a.receivedAt - b.receivedAt);
  for (const item of parsed) {
    const { number, direction, amount, balance, occurredAt, receivedAt, reference, time, operation, webhookFields } = item;
    if (!accountKeys.has(number)) accountKeys.set(number, await ledgerAccountKey(number));
    const accountId = accountKeys.get(number);
    accounts.set(accountId, { id: accountId, last4: number.slice(-4) });
    const bankId = /^[A-Z\d-]{3,24}$/iu.test(reference)
      ? [accountId, direction, time, amount, reference]
      : ["bale", accountId, direction, time, amount, balance, reference, webhookFields.description, webhookFields.destination];
    const fingerprint = await ledgerHash(JSON.stringify(bankId));
    // Repeated notices with the same bank fields and balance describe the same entry.
    const key = `${fingerprint}:${balance}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const occurrence = (counts.get(fingerprint) ?? 0) + 1;
    counts.set(fingerprint, occurrence);
    rows.push({ id: `${fingerprint}-${occurrence}`, accountId, direction, amount, occurredAt, receivedAt,
      reference: reference.slice(-6), operation, webhookFields });
  }
  return { accounts: [...accounts.values()], rows: rows.reverse() };
}
