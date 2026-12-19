import { ledgerAccountKey, ledgerDigits, ledgerHash, ledgerSourceCardNumber, ledgerTransactionTime } from "./ledger-bank.js";

export const baleOrigin = "https://web.bale.ai";
export const baleChat = `${baleOrigin}/@bam_bmi`;
export const balePermission = { origins: [`${baleOrigin}/*`] };

// Serialized by Chrome and run in the isolated world on the user’s open chat.
export function inspectBaleChat(origin, moveToLatest = false, history = false, loadedSince = null) {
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

  if (moveToLatest === true) {
    const buttons = Array.from(pane.querySelectorAll('[role="button"]')).filter(button => {
      if (button.closest("[data-sid], #chat_footer, [aria-hidden=true]") || button.getAttribute("aria-disabled") === "true"
        || !button.querySelector('svg[aria-label="ArrowDown2-icon"] use[href="#bi-ArrowDown2"]')) return false;
      const style = getComputedStyle(button);
      if (style.visibility !== "visible" || style.opacity === "0") return false;
      const { left, top, width, height } = button.getBoundingClientRect();
      return width > 0 && height > 0 && button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    });
    if (buttons.length === 1) {
      buttons[0].click();
      return { status: "ledgerBaleMoving" };
    }
  }
  const reversed = getComputedStyle(list).flexDirection === "column-reverse" || list.scrollTop < 0;
  const distance = reversed ? Math.abs(list.scrollTop) : list.scrollHeight - list.clientHeight - list.scrollTop;
  // The jump control can remain visible after the list reaches the newest messages.
  if (!history && distance > 2) {
    if (!moveToLatest) return { status: "ledgerBaleLatest" };
    list.scrollTo({ top: reversed ? 0 : list.scrollHeight, behavior: "instant" });
    return { status: "ledgerBaleMoving" };
  }
  const receipts = [];
  for (const message of list.querySelectorAll("[data-sid][data-date]")) {
    const lines = Array.from(message.querySelectorAll(".message-block span.p[dir=rtl]"), span => span.textContent.trim());
    if (lines.some(line => line.startsWith("شماره حساب:")) && lines.some(line => line.startsWith("مبلغ:"))) {
      receipts.push({ lines, receivedAt: Number(message.dataset.date) });
    }
  }
  return { status: "ready", receipts };
}

export async function readBaleTab(tabId, { moveToLatest = false, history = false, loadedSince = null } = {}) {
  const inspect = async move => {
    let timer;
    try {
      const result = await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId }, world: "ISOLATED", func: inspectBaleChat, args: [baleOrigin, move, history, loadedSince]
        }).catch(() => []),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 6_000); })
      ]);
      if (result === null) return { status: "ledgerReadIssue" };
      return result[0]?.result ?? { status: "ledgerBaleNeedChat" };
    } finally { clearTimeout(timer); }
  };
  const settle = async chat => {
    if (chat.status !== "ledgerBaleMoving") return chat;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 350));
      chat = await inspect(false);
      if (chat.status !== "ledgerBaleLatest") break;
    }
    return chat;
  };
  const chat = await settle(await inspect(moveToLatest));
  if (!moveToLatest || chat.status !== "ledgerBaleLatest") return chat;
  return settle(await inspect("scroll"));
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
