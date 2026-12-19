import { dayLength } from "./calendar-dates.js";

export const legacyBankHost = "baambank.ir";

export function ledgerDigits(value) {
  return value.replace(/[۰-۹٠-٩]/gu, digit => String(digit.charCodeAt(0) & 15));
}

export function ledgerSourceCardNumber(destination) {
  return /^(\d{16})\s/u.exec(ledgerDigits(destination ?? ""))?.[1];
}

export async function ledgerHash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Keep the existing account key so these receipts can share the saved ledger.
export const ledgerAccountKey = number => ledgerHash(`https://${legacyBankHost}/${number}`);

const persianDate = new Intl.DateTimeFormat("en-u-ca-persian-nu-latn", {
  year: "numeric", month: "numeric", day: "numeric", timeZone: "UTC"
});
const iranOffset = new Intl.DateTimeFormat("en", { timeZone: "Asia/Tehran", timeZoneName: "longOffset" });

export function ledgerTransactionTime(text) {
  const fields = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s*،?\s*ساعت\s*(\d{1,2}):(\d{2})$/u.exec(text);
  if (!fields) return null;
  const [year, month, day, hour, minute] = fields.slice(1).map(Number);
  if (year < 1300 || year > 1600 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const target = year * 10000 + month * 100 + day;
  let low = Date.UTC(year + 621, 2, 17) / dayLength;
  let high = Date.UTC(year + 622, 2, 24) / dayLength;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const date = Object.fromEntries(persianDate.formatToParts(middle * dayLength).map(({ type, value }) => [type, Number(value)]));
    const key = date.year * 10000 + date.month * 100 + date.day;
    if (key === target) {
      const wall = middle * dayLength + (hour * 60 + minute) * 60000;
      const offset = iranOffset.formatToParts(wall).find(({ type }) => type === "timeZoneName")?.value;
      const match = /^GMT([+-])(\d{2}):(\d{2})$/u.exec(offset ?? "");
      if (!match) return null;
      return wall - (match[1] === "+" ? 1 : -1) * (Number(match[2]) * 60 + Number(match[3])) * 60000;
    }
    if (key < target) low = middle + 1;
    else high = middle - 1;
  }
  return null;
}
