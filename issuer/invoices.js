'use strict';
// ISSUER / invoices.js — the invoice ledger: every payment and refund a provider reported, in whole minor
// units, with the tax that was in it. It is the base for the bookkeeping, NOT the legal document: e-Arşiv /
// e-Fatura is issued elsewhere (for a merchant-of-record sale the MoR invoices the buyer).
//
// APPEND-ONLY. One JSON object per line in issuer/state/invoices.jsonl (0600), each append flushed to disk. No
// line is ever changed or removed: a refund is a line of its own, and an amount a provider did not send is
// added later by an `amount` line. There is no update or delete function on purpose.
//
// IDEMPOTENT. A provider repeats its webhooks, and Stripe reports one payment as two events. Each line has a
// `key` (provider + kind + the provider's own payment or refund id); a key that is already there is not
// written again. A refund without an id of its own cannot be told from its repeat: the second one is written and
// flagged `maybe-repeat`, and the operator says which it was (accept or ignore).
//
// A line never holds an e-mail address, a license token or a provider secret; orderId joins it to the license.
//
//   payment  { at, key, kind, provider, orderId, paymentId, plan, tax: 'domestic'|'export'|'mor'|'unknown',
//              currency, gross, net, vat, vatRateBp, morTax, flags, recordedAt }
//   refund   { at, key, kind, provider, orderId, paymentId, currency, gross, vat, flags, recordedAt }
//   amount   what a payment lacked, added by the operator: plan, tax, currency, gross, net, vat, note
//   accept   the operator looked at a flagged line and it is right: { of: <key>, note }
//   ignore   the operator looked at a flagged refund and it never happened (a repeat, a forged notice): { of, note }
//
// `at` is when the money moved (the provider's time when it sends one), `recordedAt` when the line was written.
// Unknown stays unknown: a missing amount or tax is null and a flag, never 0, and a report lists it.
const fs = require('fs');
const path = require('path');
const money = require('./money');
const plans = require('./plans');

// Turkish tax periods are calendar months in Turkish time, UTC+3 all year.
const PERIOD_OFFSET_MS = 3 * 60 * 60 * 1000;

function periodOf(iso) {
  return new Date(Date.parse(iso) + PERIOD_OFFSET_MS).toISOString().slice(0, 7);
}

// The provider's own time of the event, unless it is unreadable or in the future.
function timeOf(claimed, nowIso) {
  const t = typeof claimed === 'string' || typeof claimed === 'number' ? new Date(claimed).getTime() : NaN;
  return isNaN(t) || t > Date.parse(nowIso) ? nowIso : new Date(t).toISOString();
}

// The tax inside a payment of `gross` under `plan` -> { net, vat, flags }.
function taxOf(gross, plan) {
  if (!plan) return { net: null, vat: null, flags: ['no-plan'] };
  if (gross === null) return { net: null, vat: null, flags: [] };
  if (plan.tax !== 'domestic') return { net: gross, vat: 0, flags: [] };
  if (plan.vatRateBp === null) return { net: null, vat: null, flags: ['no-vat-rate'] };
  const s = money.splitIncluded(gross, plan.vatRateBp);
  return { net: s.net, vat: s.tax, flags: [] };
}

// Did the buyer pay the catalogue price? (plans.js) Only a flag here; whether the license waits is decided in
// server.js.
function priceFlags(plan, currency, gross, morTax) {
  const c = plans.comparePrice(plan, currency, gross, morTax);
  if (c === 'currency') return ['currency-differs'];
  return c === 'lower' || c === 'higher' ? ['price-differs'] : [];
}

class InvoiceLedger {
  constructor(opts) {
    opts = opts || {};
    this.file = opts.file || null;
    this.now =
      opts.now ||
      function () {
        return new Date().toISOString();
      };
    this.lines = [];
    this.keys = new Map(); // key -> line
    this.payments = new Map(); // provider|paymentId -> payment line
    this.orders = new Map(); // provider|orderId -> payment line
    this.damaged = 0; // lines that could not be read
    this.tornTail = false;
    this._load();
  }

  _load() {
    if (!this.file) return;
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return;
      // Never start empty over a ledger that is there: every payment would be written a second time.
      throw e;
    }
    this.tornTail = raw !== '' && !raw.endsWith('\n');
    raw.split('\n').forEach((line) => {
      if (!line.trim()) return;
      let o = null;
      try {
        o = JSON.parse(line);
      } catch {
        o = null;
      }
      if (!o || typeof o.key !== 'string' || typeof o.at !== 'string') this.damaged++;
      else this._index(o);
    });
  }

  _index(line) {
    this.lines.push(line);
    this.keys.set(line.key, line);
    if (line.kind !== 'payment') return;
    this.payments.set(line.provider + '|' + line.paymentId, line);
    if (line.orderId) this.orders.set(line.provider + '|' + line.orderId, line);
  }

  // Write first, then remember: a line that did not reach the disk was not recorded, and the error goes up so
  // the webhook is answered with a failure and the provider sends it again.
  _append(line) {
    if (this.keys.has(line.key)) return { recorded: false, duplicate: true, line: this.keys.get(line.key) };
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(this.file, 'a', 0o600);
      try {
        // a crash in the middle of the last append left half a line: close it, so this one stays readable
        const text = (this.tornTail ? '\n' : '') + JSON.stringify(line) + '\n';
        this.tornTail = true; // until the whole line is there
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
        this.tornTail = false;
      } finally {
        fs.closeSync(fd);
      }
    }
    this._index(line);
    return { recorded: true, duplicate: false, line: line };
  }

  _of(provider, paymentId, kind) {
    return this.lines.filter((l) => l.kind === kind && l.provider === provider && l.paymentId === paymentId);
  }

  // event = what an adapter's parseEvent returned, with its `money` part. Returns { recorded, duplicate, line }
  // or null when the event moved no money.
  record(provider, event, plan) {
    const m = event && event.money;
    if (!m || (m.kind !== 'payment' && m.kind !== 'refund')) return null;
    return m.kind === 'payment' ? this._payment(provider, event, m, plan || null) : this._refund(provider, event, m);
  }

  _payment(provider, event, m, plan) {
    const orderId = event.orderId == null ? null : String(event.orderId);
    const paymentId = m.paymentId || orderId;
    if (!paymentId) throw new Error('a payment without any id cannot be recorded');
    const now = this.now();
    const gross = m.amount == null ? null : m.amount;
    const morTax = m.tax == null ? null : m.tax;
    const t = taxOf(gross, plan);
    return this._append({
      at: timeOf(m.at, now),
      key: provider + ':payment:' + paymentId,
      kind: 'payment',
      provider: provider,
      orderId: orderId,
      paymentId: paymentId,
      plan: plan ? plan.id : null,
      tax: plan ? plan.tax : 'unknown',
      currency: m.currency || null,
      gross: gross,
      net: t.net,
      vat: t.vat,
      vatRateBp: plan ? plan.vatRateBp : null,
      morTax: plan && plan.tax === 'mor' ? morTax : null,
      flags: (gross === null ? ['no-amount'] : [])
        .concat(t.flags)
        .concat(priceFlags(plan, m.currency, gross, morTax))
        // the provider's signature does not cover the amount it sent (iyzico)
        .concat(gross !== null && m.signed === false ? ['amount-not-signed'] : []),
      recordedAt: now,
    });
  }

  // Some providers send the total refunded so far, others the amount of this refund.
  _refund(provider, event, m) {
    const orderId = event.orderId == null ? null : String(event.orderId);
    const paid = this._paymentOf(provider, m.paymentId, orderId);
    const paymentId = paid ? paid.paymentId : m.paymentId || orderId;
    if (!paymentId) throw new Error('a refund without any id cannot be recorded');
    const before = this._refunded(provider, paymentId);
    let gross = m.amount == null ? null : m.amount;
    if (gross !== null && m.cumulative) {
      if (gross <= before) return { recorded: false, duplicate: true, line: null };
      gross -= before;
    }
    const now = this.now();
    const at = timeOf(m.at, now);
    const id = m.refundId || (gross === null ? 'unknown' : m.cumulative ? 'total-' + (before + gross) : String(gross));
    let key = provider + ':refund:' + paymentId + ':' + id;
    const flags = [];
    if (!m.refundId && !m.cumulative && this.keys.has(key)) {
      const like = this._of(provider, paymentId, 'refund').filter((l) => l.key === key || l.key.startsWith(key + '#'));
      // the provider's own time of the event is the same: the same notice, sent again
      if (m.at != null && like.some((l) => l.at === at)) return { recorded: false, duplicate: true, line: like[0] };
      key += '#' + (like.length + 1);
      flags.push('maybe-repeat');
    }
    if (gross === null) flags.push('no-amount');
    if (!paid) flags.push('no-payment');
    // the provider's signature covers neither the amount nor the refund's own id (iyzico): one signed notice can
    // be sent again as another refund, so each such line waits for the statement
    if (gross !== null && m.signed === false) flags.push('amount-not-signed');
    let vat = null;
    if (paid && gross !== null) {
      if (m.currency !== paid.currency) flags.push('currency-differs');
      else {
        const p = this.resolved(paid);
        if (p.gross !== null && before + gross > p.gross) flags.push('more-than-paid');
        if (p.vat !== null) vat = money.refundTax(p.gross, p.vat, before, gross);
      }
    }
    return this._append({
      at: at,
      key: key,
      kind: 'refund',
      provider: provider,
      orderId: orderId,
      paymentId: paymentId,
      currency: m.currency || null,
      gross: gross,
      vat: vat,
      flags: flags,
      recordedAt: now,
    });
  }

  _ignored(line) {
    return this.keys.has('ignore:' + line.key);
  }

  _refunded(provider, paymentId) {
    return this._of(provider, paymentId, 'refund').reduce((n, l) => n + (this._ignored(l) ? 0 : l.gross || 0), 0);
  }

  // Was money given back for this payment or its order? A refund that came before its payment is stored under
  // whichever of the two ids its notice carried.
  hasRefund(provider, paymentId, orderId) {
    return this.lines.some(
      (l) =>
        l.kind === 'refund' &&
        l.provider === provider &&
        ((paymentId != null && l.paymentId === paymentId) || (orderId != null && l.orderId === orderId)) &&
        !this._ignored(l),
    );
  }

  // By the payment's own id, else by the order: a refund notice may carry only one of them.
  _paymentOf(provider, paymentId, orderId) {
    return this.payments.get(provider + '|' + paymentId) || this.orders.get(provider + '|' + orderId) || null;
  }

  // What a payment lacks, from the provider's own statement: its amount (some webhooks carry none) or the plan
  // that decides its tax. A known amount is never changed here; a wrong one is settled by a refund line.
  addAmount(provider, paymentId, amount, currency, plan, note) {
    const paid = this.payments.get(provider + '|' + paymentId);
    if (!paid) throw new Error('no payment ' + paymentId + ' of ' + provider + ' in the ledger');
    if (!money.isMinor(amount) || money.CURRENCIES.indexOf(currency) === -1)
      throw new Error('the amount must be whole minor units of ' + money.CURRENCIES.join(' or '));
    const known = this.resolved(paid);
    if (known.gross !== null && (known.gross !== amount || known.currency !== currency))
      throw new Error('this payment already has the amount ' + money.format(known.gross, known.currency));
    if (known.gross !== null && known.vat !== null) return { recorded: false, duplicate: true, line: known };
    const t = taxOf(amount, plan || null);
    if (known.gross !== null && t.vat === null) return { recorded: false, duplicate: true, line: known };
    const now = this.now();
    return this._append({
      at: now,
      key: provider + ':amount:' + paid.paymentId + ':' + (this._of(provider, paid.paymentId, 'amount').length + 1),
      kind: 'amount',
      provider: provider,
      paymentId: paid.paymentId,
      plan: plan ? plan.id : null,
      tax: plan ? plan.tax : 'unknown',
      currency: currency,
      gross: amount,
      net: t.net,
      vat: t.vat,
      vatRateBp: plan ? plan.vatRateBp : null,
      note: String(note == null ? '' : note).slice(0, 200),
      flags: t.flags.concat(priceFlags(plan || null, currency, amount, null)),
      recordedAt: now,
    });
  }

  // The operator checked a flagged line (a coupon explains the price) and it stands as it is.
  accept(key, note) {
    if (!this.keys.has(key)) throw new Error('no line ' + key + ' in the ledger');
    if (!note || !String(note).trim()) throw new Error('say why the line is right');
    const now = this.now();
    return this._append({
      at: now,
      key: 'accept:' + key,
      kind: 'accept',
      of: key,
      note: String(note).slice(0, 200),
      recordedAt: now,
    });
  }

  // The operator checked a flagged refund line and no money went back: it stays in the file and counts nowhere.
  // Only a refund: a payment that is not there is a question for the provider, not a line to skip.
  ignore(key, note) {
    const line = this.keys.get(key);
    if (!line) throw new Error('no line ' + key + ' in the ledger');
    if (line.kind !== 'refund' || !line.flags.length) throw new Error('only a flagged refund can be ignored');
    if (!note || !String(note).trim()) throw new Error('say why the line is not a refund');
    const now = this.now();
    return this._append({
      at: now,
      key: 'ignore:' + key,
      kind: 'ignore',
      of: key,
      note: String(note).slice(0, 200),
      recordedAt: now,
    });
  }

  // A payment line with what was added later. The date stays the date of the payment.
  resolved(payment) {
    const added = this._of(payment.provider, payment.paymentId, 'amount');
    if (!added.length) return payment;
    const a = added[added.length - 1];
    const settled = ['no-amount', 'no-plan', 'no-vat-rate'];
    return Object.assign({}, payment, {
      plan: a.plan,
      tax: a.tax,
      currency: a.currency,
      gross: a.gross,
      net: a.net,
      vat: a.vat,
      vatRateBp: a.vatRateBp,
      flags: Array.from(new Set(payment.flags.filter((f) => settled.indexOf(f) === -1).concat(a.flags))),
    });
  }

  // taxReport('2026-12') -> one group per currency and tax treatment, never a sum across currencies. A refund
  // counts in the month it happened in, under the treatment of its payment. `open` lists every line that has a
  // flag and was not accepted, or whose tax is not known: a report with open lines is not finished.
  taxReport(period) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(period))) throw new Error('a period is YYYY-MM');
    const groups = new Map();
    const open = [];
    const groupOf = function (currency, tax, rate) {
      const key = [currency, tax, rate].join('|');
      if (!groups.has(key))
        groups.set(key, {
          currency: currency,
          tax: tax,
          vatRateBp: rate,
          payments: 0,
          gross: 0,
          vat: 0,
          refunds: 0,
          refundedGross: 0,
          refundedVat: 0,
          morTax: 0,
        });
      return groups.get(key);
    };
    this.lines.forEach((raw) => {
      if ((raw.kind !== 'payment' && raw.kind !== 'refund') || periodOf(raw.at) !== period) return;
      if (this._ignored(raw)) return;
      const link = raw.kind === 'payment' ? raw : this._paymentOf(raw.provider, raw.paymentId, raw.orderId);
      const paid = link && this.resolved(link);
      const l = raw.kind === 'payment' ? paid : raw;
      let vat = l.vat;
      let flags = l.flags;
      if (l.kind === 'refund' && paid) {
        // the payment, or its amount, may have been recorded after the refund; and a refund that turned out not
        // to be one had taken its share of the tax from the refunds after it
        const others = this._of(l.provider, l.paymentId, 'refund');
        if (vat === null || others.some((o) => this._ignored(o))) vat = this._lateRefundTax(l, paid);
        flags = flags.filter((f) => f !== 'no-payment');
      }
      const unknown = l.gross === null || vat === null;
      const accepted = this.keys.has('accept:' + l.key);
      if (unknown && !flags.length) flags = ['no-tax'];
      if (unknown || (flags.length && !accepted)) open.push({ key: l.key, orderId: l.orderId, flags: flags });
      if (l.gross === null || money.CURRENCIES.indexOf(l.currency) === -1) return;
      const g = groupOf(l.currency, paid ? paid.tax : 'unknown', paid ? paid.vatRateBp : null);
      if (l.kind === 'payment') {
        g.payments++;
        g.gross += l.gross;
        g.vat += l.vat || 0;
        g.morTax += l.morTax || 0;
      } else {
        g.refunds++;
        g.refundedGross += l.gross;
        g.refundedVat += vat || 0;
      }
    });
    const rows = Array.from(groups.values()).map(function (g) {
      const gross = g.gross - g.refundedGross;
      const vat = g.vat - g.refundedVat;
      return Object.assign(g, { netGross: gross, netVat: vat, revenue: gross - vat });
    });
    rows.sort((a, b) => (a.currency + a.tax + a.vatRateBp < b.currency + b.tax + b.vatRateBp ? -1 : 1));
    return {
      period: period,
      groups: rows,
      open: open,
      damagedLines: this.damaged,
      complete: !open.length && !this.damaged,
    };
  }

  _lateRefundTax(refund, paid) {
    if (refund.gross === null || paid.gross === null || paid.vat === null) return null;
    if (paid.currency !== refund.currency) return null;
    let before = 0;
    for (const l of this._of(refund.provider, refund.paymentId, 'refund')) {
      if (l === refund) break;
      if (!this._ignored(l)) before += l.gross || 0;
    }
    return money.refundTax(paid.gross, paid.vat, before, refund.gross);
  }

  // Compare with a provider's own statement: rows [{ paymentId, currency, gross, refunded? }] in minor units.
  //   matched     both sides agree
  //   differs     the payment is on both sides with another amount
  //   onlyLedger  a webhook came, the statement does not have it
  //   onlyStatement  the money moved and no webhook reached us: a customer may be waiting for a license
  // `period` limits the ledger side; the statement is taken as it is.
  reconcile(provider, rows, period) {
    const out = { matched: 0, differs: [], onlyLedger: [], onlyStatement: [] };
    const seen = new Set();
    rows.forEach((row) => {
      const id = String(row.paymentId);
      if (seen.has(id)) throw new Error('payment ' + id + ' is in the statement twice');
      seen.add(id);
      const paid = this.payments.get(provider + '|' + id);
      if (!paid) {
        out.onlyStatement.push(id);
        return;
      }
      const p = this.resolved(paid);
      const refunded = this._refunded(provider, id);
      const same = p.currency === row.currency && p.gross === row.gross && refunded === (row.refunded || 0);
      if (same) out.matched++;
      else
        out.differs.push({
          paymentId: id,
          ledger: { currency: p.currency, gross: p.gross, refunded: refunded },
          statement: { currency: row.currency, gross: row.gross, refunded: row.refunded || 0 },
        });
    });
    this.lines.forEach((l) => {
      if (l.kind !== 'payment' || l.provider !== provider || seen.has(l.paymentId)) return;
      if (!period || periodOf(l.at) === period) out.onlyLedger.push(l.paymentId);
    });
    out.ok = !out.differs.length && !out.onlyLedger.length && !out.onlyStatement.length;
    return out;
  }
}

// ---- the statement file ----
// CSV with the header `paymentId,currency,gross,refunded` (refunded optional), amounts written like 1250.00.
// Every provider exports its own columns; the operator maps them to this once, in a sheet.
function parseStatement(text) {
  const lines = String(text)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const head = (lines.shift() || '').split(',').map((h) => h.trim());
  if (head.slice(0, 3).join(',') !== 'paymentId,currency,gross' || (head.length > 3 && head[3] !== 'refunded'))
    throw new Error('the statement needs the header paymentId,currency,gross[,refunded]');
  return lines.map(function (line, i) {
    const c = line.split(',').map((x) => x.trim());
    const currency = money.currencyOf(c[1]);
    const gross = money.parseMajor(c[2], currency);
    const refunded = c[3] ? money.parseMajor(c[3], currency) : 0;
    // a comma as the decimal sign would shift the columns: refused, not read as another amount
    if (!c[0] || c.length > head.length || gross === null || refunded === null)
      throw new Error('statement line ' + (i + 2) + ' is not readable: write amounts like 1250.00');
    return { paymentId: c[0], currency: currency, gross: gross, refunded: refunded };
  });
}

// ---- CLI ----
const USAGE = [
  'usage: node issuer/invoices.js report <YYYY-MM>',
  '       node issuer/invoices.js reconcile <provider> <statement.csv> [YYYY-MM]',
  '       node issuer/invoices.js amount <provider> <paymentId> <1250.00> <TRY|USD> [plan]',
  '       node issuer/invoices.js accept <key> <why>',
  '       node issuer/invoices.js ignore <key> <why>   (a flagged refund that never happened)',
].join('\n');

function main(argv, deps) {
  deps = deps || {};
  const print = deps.print || ((s) => process.stdout.write(s + '\n'));
  const file = deps.file || path.join(__dirname, 'state', 'invoices.jsonl');
  const [cmd, a, b, c, d, e] = argv;
  if (cmd === 'report' && a) {
    const r = new InvoiceLedger({ file: file, now: deps.now }).taxReport(a);
    print(JSON.stringify(r, null, 2));
    return r.complete ? 0 : 2;
  }
  if (cmd === 'reconcile' && a && b) {
    const rows = parseStatement(fs.readFileSync(b, 'utf8'));
    const r = new InvoiceLedger({ file: file, now: deps.now }).reconcile(a, rows, c);
    print(JSON.stringify(r, null, 2));
    return r.ok ? 0 : 2;
  }
  if (cmd === 'amount' && a && b && c && d) {
    const currency = money.currencyOf(d);
    const minor = money.parseMajor(c, currency);
    if (minor === null) throw new Error('not an amount: ' + c + ' ' + d);
    const ledger = new InvoiceLedger({ file: file, now: deps.now });
    const paid = ledger.payments.get(a + '|' + b);
    const cfg = deps.config || require('./config').loadConfig();
    const plan = plans.planById(cfg, e || (paid && paid.plan));
    const r = ledger.addAmount(a, b, minor, currency, plan, 'entered by hand');
    print(JSON.stringify(r, null, 2));
    return 0;
  }
  if ((cmd === 'accept' || cmd === 'ignore') && a && b) {
    const r = new InvoiceLedger({ file: file, now: deps.now })[cmd](a, argv.slice(2).join(' '));
    print(JSON.stringify(r, null, 2));
    return 0;
  }
  print(USAGE);
  return 1;
}

module.exports = {
  InvoiceLedger: InvoiceLedger,
  parseStatement: parseStatement,
  periodOf: periodOf,
  main: main,
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write('invoices: ' + ((e && e.message) || e) + '\n');
    process.exitCode = 1;
  }
}
