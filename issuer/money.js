'use strict';
// ISSUER / money.js — amounts of money as whole minor units (kuruş, cent), and every rounding rule in one
// place. No float ever holds an amount: 0.1 + 0.2 is not 0.3, and a ledger that is a cent off is wrong.
//
// THE ROUNDING RULES
//   1. An amount is exact or it is not taken. "12.5" is 1250; "12.345" is not an amount and gives null.
//   2. Tax inside a price: tax = gross * rate / (100 % + rate), rounded half up to a whole minor unit, once per
//      payment. net = gross - tax, so net + tax is always exactly the gross.
//   3. Tax of a partial refund: the share of the payment's own tax for everything refunded so far, rounded half
//      up, minus what earlier refunds already took. Refunding the whole payment in any number of parts gives
//      back exactly its tax.
//   4. Sums are sums of already rounded entries; nothing is rounded again in a report.

// The currencies keyflip sells in. Both have two decimals; a currency that is not here is recorded by name
// with an unknown amount, never guessed at two decimals (JPY has none, KWD has three).
const DECIMALS = Object.assign(Object.create(null), { TRY: 2, USD: 2 });
const BP = 10000n; // rates are in basis points: 2000 = 20 %

function isMinor(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

// Provider spellings -> ISO code. PayTR says TL.
function currencyOf(v) {
  const s = String(v == null ? '' : v)
    .trim()
    .toUpperCase();
  if (s === 'TL') return 'TRY';
  return /^[A-Z]{3}$/.test(s) ? s : null;
}

// "12.50" | 12.5 -> 1250; null for anything that is not an exact, non-negative amount of that currency.
function parseMajor(v, currency) {
  const digits = DECIMALS[currency];
  if (digits === undefined || (typeof v !== 'string' && typeof v !== 'number')) return null;
  // String(12.5) is "12.5", the shortest text that reads back as the same number: what the sender wrote.
  const m = /^(\d{1,14})(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) return null;
  const frac = (m[2] || '').replace(/0+$/, '');
  if (frac.length > digits) return null;
  const n = Number(m[1] + frac.padEnd(digits, '0'));
  return isMinor(n) ? n : null;
}

// An amount a provider already sends in minor units: 1250 | "1250" -> 1250.
function parseMinor(v, currency) {
  if (DECIMALS[currency] === undefined) return null;
  if (typeof v === 'string' && /^\d{1,16}$/.test(v)) v = Number(v);
  return typeof v === 'number' && isMinor(v) ? v : null;
}

// n / d rounded half up, for n >= 0 and d > 0.
function divHalfUp(n, d) {
  return (2n * n + d) / (2n * d);
}

// Rule 2 -> { net, tax }.
function splitIncluded(gross, rateBp) {
  if (!isMinor(gross) || !Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10000)
    throw new Error('splitIncluded needs a minor-unit amount and a rate of 0..10000 basis points');
  const tax = Number(divHalfUp(BigInt(gross) * BigInt(rateBp), BP + BigInt(rateBp)));
  return { net: gross - tax, tax: tax };
}

// Rule 3: the tax that goes back with `amount`, when `before` was refunded earlier of a payment of `gross`
// that carried `tax`. Anything refunded above the gross carries no tax.
function refundTax(gross, tax, before, amount) {
  if (![gross, tax, before, amount].every(isMinor) || tax > gross) throw new Error('refundTax needs minor units');
  if (gross === 0) return 0;
  const upTo = function (x) {
    return Number(divHalfUp(BigInt(tax) * BigInt(Math.min(x, gross)), BigInt(gross)));
  };
  return upTo(before + amount) - upTo(before);
}

// 125000 TRY -> "1250.00 TRY". Negative allowed: a report line can be a net refund.
function format(minor, currency) {
  const digits = DECIMALS[currency];
  const s = String(Math.abs(minor)).padStart(digits + 1, '0');
  return (minor < 0 ? '-' : '') + s.slice(0, -digits) + '.' + s.slice(-digits) + ' ' + currency;
}

module.exports = {
  CURRENCIES: Object.keys(DECIMALS),
  isMinor: isMinor,
  currencyOf: currencyOf,
  parseMajor: parseMajor,
  parseMinor: parseMinor,
  splitIncluded: splitIncluded,
  refundTax: refundTax,
  format: format,
};
