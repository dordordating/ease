import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBaleReceipts } from "../ledger-bale.js";
import { canRetryLedgerDelivery, canSendLedgerManually, ledgerScope } from "../ledger-store.js";
import { ledgerPayload } from "../ledger-webhook.js";

// Fixed 0.4.86 keys tie an existing selection and its delivery history to this synthetic receipt.
const accountId = "5599e2d5c962d3aa7382f331018687fdeef1486da686d8e2fc9dc02a7f1c7c49";
const receiptId = "81141ea6199e1f061db23fff7c97bd6a51a2308d78c627947033281582ee205b-1";
const occurredAt = Date.parse("2026-12-11T11:50:00Z");
function receipt({ account = "۰۱۰۱۲۳۴۵۶۷۸۹۰", amount = "+۲٬۵۰۰٬۰۰۰", balance = "۸٬۵۰۰٬۰۰۰",
  reference = "٠٠٠٠١٢٣٤", time = "۱۵:۲۰ ۱۴۰۵/۰۹/۲۰", receivedAt = occurredAt + 1000 } = {}) {
  const lines = [
    "رسید بانک ملی ایران", "#انتقال_به_کارت", `شماره حساب: #${account}`, `مبلغ: ${amount} ریال`,
    `مانده: ${balance} ریال`, `زمان: ${time}`, "توضیحات: آزمایشی", "مقصد تراکنش: 0000000000000042 00000001   00"
  ];
  if (reference) lines.push(`شماره پیگیری: ${reference}`);
  return { lines, receivedAt };
}

test("Bale deposits and withdrawals use bank time in Iran and sort by message arrival", async () => {
  const { rows } = await normalizeBaleReceipts([
    receipt({ receivedAt: occurredAt + 5000 }),
    receipt({ amount: "۳۰۰,۰۰۰−", time: "15:21 1405/09/20" })
  ]);
  assert.deepEqual(rows.map(row => [row.direction, row.amount, row.occurredAt, row.receivedAt]), [
    ["deposit", 2_500_000, occurredAt, occurredAt + 5000],
    ["withdrawal", 300_000, occurredAt + 60_000, occurredAt + 1000]
  ]);
});

test("incomplete and invalid notices cannot contribute an account or a receipt", async () => {
  const invalid = [
    receipt({ account: "1234" }), receipt({ amount: "۱۰۰" }), receipt({ amount: "+۰" }),
    receipt({ amount: "+۲۰۰-" }), receipt({ time: "16:00 1405/09/31" }),
    { lines: receipt().lines.filter(line => !line.startsWith("مانده:")) }
  ];
  assert.deepEqual(await normalizeBaleReceipts(invalid), { accounts: [], rows: [] });
});

test("history and repeated renders keep the same account key and transaction ID", async () => {
  const rerender = receipt({ account: "0101234567890", amount: "2,500,000+", time: "15:20 1405/9/20",
    reference: "00001234", receivedAt: occurredAt + 5000 });
  for (const snapshot of [[receipt()], [rerender], [rerender, receipt(), receipt()]]) {
    const { accounts, rows } = await normalizeBaleReceipts(snapshot);
    assert.deepEqual(accounts, [{ id: accountId, last4: "7890" }]);
    assert.deepEqual(rows.map(row => [row.id, row.accountId]), [[receiptId, accountId]]);
  }
});

test("profiles and bank accounts with the same last four digits remain distinct", async () => {
  assert.equal(ledgerScope(null), "device");
  assert.equal(ledgerScope("alice"), "account:alice");
  assert.notEqual(ledgerScope("bob"), ledgerScope("alice"));
  const { accounts, rows } = await normalizeBaleReceipts([receipt(), receipt({ account: "0201234567890" })]);
  assert.deepEqual(accounts.map(entry => entry.last4), ["7890", "7890"]);
  assert.equal(new Set(accounts.map(entry => entry.id)).size, 2);
  assert.equal(new Set(rows.map(row => row.id)).size, 2);
  assert.deepEqual(rows.filter(row => row.accountId === accountId).map(row => row.id), [receiptId]);
});

test("same-minute receipts without a bank reference use distinct balances to separate transactions", async () => {
  const first = receipt({ reference: "" });
  const second = receipt({ reference: "", balance: "11,000,000", receivedAt: occurredAt + 2000 });
  const { rows } = await normalizeBaleReceipts([second, first, second]);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.equal(rows[0].id, (await normalizeBaleReceipts([second])).rows[0].id);
});

test("Bale webhook preserves the full reference, leading zeros and original bank time", async () => {
  const { rows: [row] } = await normalizeBaleReceipts([receipt()]);
  assert.equal(row.reference, "001234");
  const payload = ledgerPayload({ ...row, accountLast4: "7890", source: "bmi_bale",
    bankStatus: "posted", delivery: { details: row.webhookFields } });
  assert.deepEqual(payload, {
    id: receiptId, source: "bmi_bale", type: "deposit", amount: 2_500_000, currency: "IRR",
    occurred_at: "2026-12-11T11:50:00.000Z", account_last4: "7890", account_number: "0101234567890",
    statement_balance_irr: 8_500_000, operation: "انتقال به کارت", operation_tag: "#انتقال_به_کارت",
    receipt_title: "رسید بانک ملی ایران", bank_reference: "00001234", description: "آزمایشی",
    destination: "0000000000000042 00000001   00", source_card_number: "0000000000000042",
    bank_time: "۱۵:۲۰ ۱۴۰۵/۰۹/۲۰"
  });
});

test("delivered history stays ineligible for manual sending or retry", () => {
  const row = { source: "bmi_bale", bankStatus: "posted" };
  assert.equal(canSendLedgerManually(row, "hook"), true);
  for (const state of ["queued", "failed", "delivered", "cancelled"]) {
    const saved = { ...row, delivery: { state, target: "hook" } };
    assert.equal(canSendLedgerManually(saved, "hook"), false);
    assert.equal(canRetryLedgerDelivery(saved, "hook"), state === "queued" || state === "failed");
    assert.equal(canRetryLedgerDelivery(saved, "other"), false);
  }
});
