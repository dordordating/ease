import { ledgerSourceCardNumber, legacyBankHost } from "./ledger-bank.js";

export const ledgerMessage = "ease-bank-ledger";
export const ledgerDirections = ["all", "deposit", "withdrawal"];

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export function ledgerSigningSecret(value) {
  if (typeof value !== "string") return null;
  const secret = value.trim().toLowerCase();
  return /^[\da-f]{64}$/u.test(secret) ? secret : null;
}

export function ledgerSigningKeyId(value) {
  if (typeof value !== "string") return null;
  const identifier = value.trim();
  return /^[a-zA-Z0-9._-]{1,128}$/u.test(identifier) ? identifier : null;
}

export function createLedgerSigning(secret = hex(crypto.getRandomValues(new Uint8Array(32))), keyId = crypto.randomUUID()) {
  return { keyId, secret };
}

export function ledgerEndpoint(input) {
  if (typeof input !== "string" || input.length > 2048) return null;
  try {
    const url = new URL(input.trim());
    const hostname = url.hostname.replace(/\.$/u, "");
    if (url.protocol !== "https:" || url.username || url.password || url.hash
      || [legacyBankHost, "bale.ai"].some(host => hostname === host || hostname.endsWith(`.${host}`))) return null;
    return { url: url.href, permission: { origins: [`https://${url.hostname}/*`] } };
  } catch {
    return null;
  }
}

export function ledgerPayload(row) {
  const details = row.delivery?.details;
  const source = row.source ?? "bmi_baam";
  return {
    ...details,
    ...(details && source === "bmi_baam" ? { bank_status: row.bankStatus } : {}),
    id: row.id,
    source,
    type: row.direction,
    amount: row.amount,
    currency: "IRR",
    occurred_at: new Date(row.occurredAt).toISOString(),
    account_last4: row.accountLast4
  };
}

export function ledgerTestPayload() {
  const destination = "0000000000000042 00000001   00";
  const details = {
    account_number: "0000000000042",
    statement_balance_irr: 8500000,
    operation: "انتقال به کارت",
    receipt_title: "رسید بانک ملی ایران",
    operation_tag: "#انتقال_به_کارت",
    bank_reference: "00001234",
    description: "انتقال آزمایشی",
    branch_code: "0042",
    destination,
    source_card_number: ledgerSourceCardNumber(destination),
    bank_time: "15:20 1405/09/20"
  };
  return ledgerPayload({ id: crypto.randomUUID(), source: "bmi_bale", direction: "test", amount: 2500000, accountLast4: "0042",
    occurredAt: Date.parse("2026-12-11T11:50:00.000Z"), delivery: { details } });
}

function validationDetail(issue) {
  if (typeof issue === "string") return issue;
  const field = Array.isArray(issue?.loc)
    ? issue.loc.filter(part => typeof part === "number" || (typeof part === "string" && /^[\w.-]{1,48}$/u.test(part))).slice(0, 4).join(".")
    : "";
  const message = issue?.msg ?? issue?.message ?? issue?.type;
  return [field, typeof message === "string" ? message : ""].filter(Boolean).join(" · ");
}

async function readWebhookError(response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let bytes = 0;
  let raw = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) return;
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let detail;
  try {
    const data = JSON.parse(raw);
    detail = data?.detail ?? data?.message ?? data?.error;
  } catch {
    if (/^text\/plain\b/iu.test(response.headers.get("Content-Type") ?? "")) detail = raw;
  }
  const description = Array.isArray(detail) ? detail.slice(0, 3).map(validationDetail).filter(Boolean).join(" · ")
    : validationDetail(detail) || (typeof detail?.code === "string" ? detail.code : "");
  return description.replace(/https?:\/\/\S+|\b[\da-f]{32,}\b|\b\d{12,}\b/giu, "[…]")
    .replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/gu, " ").trim().slice(0, 220);
}

export async function postLedgerWebhook(webhook, event, { inspectError = false } = {}) {
  const endpoint = ledgerEndpoint(webhook.url);
  const keyId = ledgerSigningKeyId(webhook.signing?.keyId);
  const signingSecret = ledgerSigningSecret(webhook.signing?.secret);
  if (!endpoint || !keyId || !signingSecret || !await chrome.permissions.contains(endpoint.permission)) {
    return { ok: false, code: null, retry: false };
  }
  try {
    const body = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const keyBytes = Uint8Array.from(signingSecret.match(/../gu), byte => parseInt(byte, 16));
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
    const response = await fetch(endpoint.url, {
      method: "POST", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(6000),
      headers: {
        "Content-Type": "application/json", "Idempotency-Key": event.id,
        "X-Ease-Webhook-Key-Id": keyId, "X-Ease-Webhook-Timestamp": timestamp,
        "X-Ease-Webhook-Signature": `v1=${hex(new Uint8Array(signature))}`
      },
      body
    });
    const retryAfter = response.headers.get("Retry-After");
    const delay = /^\d+$/u.test(retryAfter ?? "") ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    const result = { ok: response.ok, code: response.status, retry: response.status >= 500 || [408, 429].includes(response.status),
      delay: Number.isFinite(delay) ? Math.min(86400000, Math.max(0, delay)) : 0 };
    if (inspectError && !response.ok) {
      const detail = await readWebhookError(response).catch(() => "");
      if (detail) result.detail = detail;
    } else response.body?.cancel().catch(() => {});
    return result;
  } catch {
    return { ok: false, code: null, retry: true, delay: 0 };
  }
}
