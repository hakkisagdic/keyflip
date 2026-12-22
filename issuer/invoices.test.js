'use strict';
// The invoice ledger: append-only, idempotent, whole minor units, unknown stays unknown, and a tax report that
// says when it is not finished. Every number here is an example, not a price.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InvoiceLedger, parseStatement, periodOf, main } = require('./invoices');
const iyzico = require('./adapters/iyzico');
const paytr = require('./adapters/paytr');
const lemon = require('./adapters/lemonsqueezy');
const stripe = require('./adapters/stripe');

const TRY = { id: 'try', tier: 'pro', months: 1, currency: 'TRY', priceMinor: 12000, tax: 'domestic', vatRateBp: 2000 };
const MOR = { id: 'mor', tier: 'pro', months: 1, currency: 'USD', priceMinor: 1000, tax: 'mor', vatRateBp: 0 };
const EXPORT = Object.assign({}, MOR, { id: 'exp', tax: 'export' });
const NOW = '2026-12-10T09:00:00.000Z';

function tmp() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-inv-')), 'state', 'invoices.jsonl');
}
function ledger(file, now) {
  return new InvoiceLedger({ file: file || null, now: () => now || NOW });
}
const pay = (id, amount, over) => ({
  orderId: 'o-' + id,
  money: Object.assign({ kind: 'payment', paymentId: id, amount: amount, currency: 'TRY', signed: true }, over || {}),
});
const refund = (id, amount, over) => ({
  orderId: 'o-' + id,
  money: Object.assign(
    { kind: 'refund', paymentId: id, amount: amount, currency: 'TRY', cumulative: true },
    over || {},
  ),
});

test('a payment is split into net and VAT; a repeat, also after a restart, writes nothing', () => {
  const file = tmp();
  const a = ledger(file);
  const r = a.record('paytr', pay('p1', 12000), TRY);
  assert.strictEqual(r.recorded, true);
  assert.deepStrictEqual([r.line.gross, r.line.net, r.line.vat, r.line.vatRateBp], [12000, 10000, 2000, 2000]);
  assert.deepStrictEqual(r.line.flags, []);
  const bytes = fs.readFileSync(file, 'utf8');
  assert.strictEqual(a.record('paytr', pay('p1', 99999), TRY).duplicate, true);
  assert.strictEqual(ledger(file).record('paytr', pay('p1', 12000), TRY).duplicate, true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), bytes);
  assert.strictEqual(a.record('iyzico', pay('p1', 12000), TRY).recorded, true, 'another provider may use the same id');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
});

test('append-only: no operation changes a byte that is already there', () => {
  const file = tmp();
  const l = ledger(file);
  let before = '';
  const step = (fn) => {
    fn();
    const now = fs.readFileSync(file, 'utf8');
    assert.ok(now.startsWith(before) && now.length > before.length && now.endsWith('\n'));
    before = now;
  };
  step(() => l.record('paytr', pay('p1', 11000), TRY));
  step(() => l.record('paytr', refund('p1', 5000), null));
  step(() => l.record('iyzico', pay('p2', null), TRY));
  step(() => l.addAmount('iyzico', 'p2', 12000, 'TRY', TRY, 'statement'));
  step(() => l.accept('paytr:payment:p1', 'coupon'));
  ['update', 'delete', 'remove', 'set'].forEach((m) => assert.strictEqual(l[m], undefined));
});

test('a refund in parts gives back exactly the VAT, whichever way the provider counts', () => {
  const total = ledger();
  total.record('stripe', pay('p1', 100), Object.assign({}, TRY, { priceMinor: 100 }));
  const vats = [33, 66, 66, 40, 100].map((sum) => {
    const r = total.record('stripe', refund('p1', sum), null);
    return r.recorded ? [r.line.gross, r.line.vat] : 'duplicate';
  });
  assert.deepStrictEqual(vats, [[33, 6], [33, 5], 'duplicate', 'duplicate', [34, 6]]);

  const single = ledger();
  single.record('iyzico', pay('p1', 100), Object.assign({}, TRY, { priceMinor: 100 }));
  const part = (id, n) => single.record('iyzico', refund('p1', n, { cumulative: false, refundId: id }), null);
  assert.strictEqual(part('r1', 50).line.vat, 9);
  assert.strictEqual(part('r1', 50).duplicate, true);
  assert.strictEqual(part('r2', 50).line.vat, 8, 'an equal second refund is a refund of its own');
  assert.deepStrictEqual(part('r3', 1).line.flags, ['more-than-paid']);
});

test('unknown stays unknown: no amount, no plan, no rate and another currency are flags, never zeros', () => {
  const l = ledger();
  const flags = (e, plan) => l.record('x', e, plan).line;
  const none = flags(pay('a', null), TRY);
  assert.deepStrictEqual([none.gross, none.net, none.vat, none.flags], [null, null, null, ['no-amount']]);
  const lost = flags(pay('b', 500), null);
  assert.deepStrictEqual([lost.tax, lost.vat, lost.flags], ['unknown', null, ['no-plan']]);
  assert.deepStrictEqual(flags(pay('c', 12000), Object.assign({}, TRY, { vatRateBp: null })).flags, ['no-vat-rate']);
  assert.deepStrictEqual(flags(pay('d', 12000, { currency: 'USD' }), TRY).flags, ['currency-differs']);
  assert.deepStrictEqual(flags(pay('e', 11999), TRY).flags, ['price-differs']);
  assert.deepStrictEqual(flags(pay('f', 12000, { signed: false }), TRY).flags, ['amount-not-signed']);
  assert.deepStrictEqual(flags(refund('zz', 10), null).flags, ['no-payment']);
  assert.throws(() => l.record('x', { orderId: null, money: { kind: 'payment', amount: 1, currency: 'TRY' } }, TRY));
  assert.strictEqual(l.record('x', { orderId: 'o', money: null }, TRY), null);
});

test('merchant of record: the buyer tax is noted, is not ours, and does not make the price wrong', () => {
  const l = ledger();
  const r = l.record('lemonsqueezy', pay('1', 1190, { currency: 'USD', tax: 190 }), MOR).line;
  assert.deepStrictEqual([r.vat, r.net, r.morTax, r.flags], [0, 1190, 190, []]);
  const g = l.taxReport('2026-12').groups[0];
  assert.deepStrictEqual([g.tax, g.vat, g.morTax, g.revenue], ['mor', 0, 190, 1190]);
  assert.deepStrictEqual(l.record('stripe', pay('2', 1190, { currency: 'USD', tax: 190 }), EXPORT).line.flags, [
    'price-differs',
  ]);
});

test('the tax report: per currency and treatment, in Turkish months, and open until every flag is settled', () => {
  const l = ledger();
  l.record('paytr', pay('p1', 12000, { at: '2026-11-30T20:59:59.000Z' }), TRY); // 23:59:59 in Türkiye
  l.record('paytr', pay('p2', 12000, { at: '2026-11-30T21:00:00.000Z' }), TRY); // 1 December
  l.record('paytr', pay('p3', 6000), TRY);
  l.record('stripe', pay('s1', 1000, { currency: 'USD' }), EXPORT);
  l.record('paytr', refund('p1', 6000), null); // paid in November, refunded in December
  const nov = l.taxReport('2026-11');
  assert.deepStrictEqual([nov.groups[0].gross, nov.groups[0].netVat, nov.complete], [12000, 2000, true]);

  const dec = l.taxReport('2026-12');
  assert.strictEqual(dec.groups.length, 2, 'currencies are never added up');
  const t = dec.groups.find((g) => g.currency === 'TRY');
  assert.deepStrictEqual(
    [t.payments, t.gross, t.vat, t.refunds, t.refundedGross, t.refundedVat, t.netGross, t.netVat, t.revenue],
    [2, 18000, 3000, 1, 6000, 1000, 12000, 2000, 10000],
  );
  assert.deepStrictEqual(dec.open, [{ key: 'paytr:payment:p3', orderId: 'o-p3', flags: ['price-differs'] }]);
  assert.strictEqual(dec.complete, false);
  assert.throws(() => l.accept('paytr:payment:p3', ' '), /say why/);
  l.accept('paytr:payment:p3', 'half price coupon');
  assert.strictEqual(l.taxReport('2026-12').complete, true);
  assert.throws(() => l.taxReport('2026-13'));
  assert.strictEqual(periodOf('2026-12-31T21:00:00.000Z'), '2027-01');
});

test('an amount that came later settles the payment and the refund before it; a known amount cannot be changed', () => {
  const l = ledger();
  l.record('iyzico', pay('p1', null), null);
  l.record('iyzico', refund('p1', 6000, { cumulative: false, refundId: 'r1' }), null);
  l.accept('iyzico:payment:p1', 'looks fine');
  let r = l.taxReport('2026-12');
  assert.deepStrictEqual(
    r.open.map((o) => o.key),
    ['iyzico:payment:p1', 'iyzico:refund:p1:r1'],
    'accepting does not make an unknown tax known',
  );
  l.addAmount('iyzico', 'p1', 12000, 'TRY', null, 'statement');
  assert.deepStrictEqual(l.taxReport('2026-12').open[0].flags, ['no-plan']);
  assert.throws(() => l.addAmount('iyzico', 'p1', 12001, 'TRY', TRY), /already has the amount 120\.00 TRY/);
  assert.strictEqual(l.addAmount('iyzico', 'p1', 12000, 'TRY', TRY, 'the plan').recorded, true);
  assert.strictEqual(l.addAmount('iyzico', 'p1', 12000, 'TRY', TRY).duplicate, true);
  r = l.taxReport('2026-12');
  assert.strictEqual(r.complete, true, JSON.stringify(r.open));
  assert.deepStrictEqual([r.groups[0].vat, r.groups[0].refundedVat, r.groups[0].netVat], [2000, 1000, 1000]);
  assert.throws(() => l.addAmount('iyzico', 'nope', 1, 'TRY', TRY), /no payment nope/);
  assert.throws(() => l.addAmount('iyzico', 'p1', 1.5, 'TRY', TRY), /whole minor units/);
});

test('a refund that arrives before its payment is settled once the payment is there', () => {
  const l = ledger();
  assert.deepStrictEqual(l.record('stripe', refund('p1', 12000), null).line.flags, ['no-payment']);
  assert.strictEqual(l.taxReport('2026-12').complete, false);
  l.record('stripe', pay('p1', 12000), TRY);
  const r = l.taxReport('2026-12');
  assert.deepStrictEqual([r.complete, r.groups.length, r.groups[0].netVat], [true, 1, 0]);
});

test('a crash in the middle of a line loses only that line, and the damage is reported', () => {
  const file = tmp();
  ledger(file).record('paytr', pay('p1', 12000), TRY);
  fs.appendFileSync(file, '{"at":"2026-12-10T09:00:00.000Z","key":"paytr:pay');
  const l = ledger(file);
  assert.strictEqual(l.record('paytr', pay('p2', 12000), TRY).recorded, true);
  const again = ledger(file);
  assert.deepStrictEqual([again.lines.length, again.damaged], [2, 1]);
  assert.strictEqual(again.taxReport('2026-12').complete, false);
});

test('a ledger that cannot be read or written stops the work instead of starting empty', () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true }); // a folder where the file should be
  assert.throws(() => ledger(dir));
  const file = tmp();
  const l = ledger(file);
  fs.mkdirSync(file, { recursive: true });
  assert.throws(() => l.record('paytr', pay('p1', 12000), TRY));
  assert.strictEqual(l.lines.length, 0, 'a line that is not on the disk was not recorded');
  fs.rmdirSync(file);
  assert.strictEqual(l.record('paytr', pay('p1', 12000), TRY).recorded, true);
});

test('reconcile finds what only one side knows, and amounts that differ', () => {
  const l = ledger();
  ['ok', 'less', 'mine'].forEach((id) => l.record('iyzico', pay(id, 12000), TRY));
  l.record('iyzico', refund('ok', 2000), null);
  l.record('paytr', pay('other', 12000), TRY);
  const rows = parseStatement(
    '\uFEFFpaymentId,currency,gross,refunded\r\nok,TRY,120.00,20\r\nless,TL,119.99,\r\ntheirs,TRY,120.00,0\r\n',
  );
  const r = l.reconcile('iyzico', rows, '2026-12');
  assert.deepStrictEqual([r.matched, r.onlyLedger, r.onlyStatement, r.ok], [1, ['mine'], ['theirs'], false]);
  assert.deepStrictEqual(r.differs[0].statement, { currency: 'TRY', gross: 11999, refunded: 0 });
  assert.deepStrictEqual(l.reconcile('iyzico', rows, '2026-11').onlyLedger, []);
  assert.throws(() => l.reconcile('iyzico', [rows[0], rows[0]]), /twice/);
  assert.throws(() => parseStatement('id,amount\n1,2'), /header/);
  assert.throws(() => parseStatement('paymentId,currency,gross\n1,TRY,1,250.00'), /line 2/);
  assert.throws(() => parseStatement('paymentId,currency,gross\n1,TRY,"1250"'), /line 2/);
});

test('the CLI: amount, accept, report and reconcile; exit 2 while something is open', () => {
  const file = tmp();
  ledger(file).record('iyzico', pay('p1', null), TRY);
  const out = [];
  const config = {
    plans: { try: { tier: 'pro', months: 1, currency: 'TRY', priceMinor: 10000, tax: 'domestic' } },
    billing: { domesticVatRateBp: 2000 },
  };
  const cli = (...args) => main(args, { file: file, print: (s) => out.push(s), now: () => NOW, config: config });
  assert.strictEqual(cli('report', '2026-12'), 2);
  assert.throws(() => cli('amount', 'iyzico', 'p1', '1.250,00', 'TRY'), /not an amount/);
  assert.strictEqual(cli('amount', 'iyzico', 'p1', '120.00', 'TL'), 0);
  assert.strictEqual(cli('report', '2026-12'), 2, 'the price differs');
  assert.strictEqual(cli('accept', 'iyzico:payment:p1', 'old', 'price'), 0);
  assert.strictEqual(cli('report', '2026-12'), 0);
  assert.strictEqual(JSON.parse(out[out.length - 1]).groups[0].vat, 2000);
  const csv = path.join(path.dirname(file), 's.csv');
  fs.writeFileSync(csv, 'paymentId,currency,gross\np1,TRY,120.00\n');
  assert.strictEqual(cli('reconcile', 'iyzico', csv), 0);
  assert.strictEqual(cli(), 1);
});

// ---- what each provider's event says about money ----
const moneyOf = (adapter, body) =>
  adapter.parseEvent(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))).money;

test('iyzico: decimals become kuruş, a missing amount stays missing, and the amount is marked unsigned', () => {
  const body = { iyziEventType: 'PAYMENT_API', status: 'SUCCESS', paymentId: 22, paymentConversationId: 'o1' };
  const m = moneyOf(iyzico, Object.assign({ paidPrice: '1250.50', price: 9, currency: 'TRY' }, body));
  assert.deepStrictEqual(
    [m.kind, m.paymentId, m.amount, m.currency, m.signed],
    ['payment', '22', 125050, 'TRY', false],
  );
  assert.strictEqual(moneyOf(iyzico, body).amount, null);
  assert.strictEqual(moneyOf(iyzico, Object.assign({ paidPrice: 12.5 }, body)).amount, null, 'no currency, no amount');
  assert.strictEqual(moneyOf(iyzico, Object.assign({}, body, { status: 'FAILURE' })), null);
  const back = Object.assign({}, body, {
    iyziEventType: 'REFUND',
    iyziReferenceCode: 'ref9',
    price: '10',
    currency: 'TRY',
  });
  assert.deepStrictEqual([moneyOf(iyzico, back).kind, moneyOf(iyzico, back).refundId], ['refund', 'ref9']);
});

test('PayTR: total_amount is already kuruş, and TL is the default currency', () => {
  const m = moneyOf(paytr, 'merchant_oid=o1&status=success&total_amount=125050');
  assert.deepStrictEqual([m.amount, m.currency, m.paymentId, m.signed], [125050, 'TRY', 'o1', true]);
  assert.strictEqual(moneyOf(paytr, 'merchant_oid=o1&status=success&total_amount=1250.50').amount, null);
  assert.strictEqual(moneyOf(paytr, 'merchant_oid=o1&status=failed&total_amount=1'), null);
});

test('Lemon Squeezy: orders carry the money once, a subscription notice does not repeat it', () => {
  const ev = (name, attributes) => ({ meta: { event_name: name }, data: { id: '7', attributes: attributes } });
  const m = moneyOf(
    lemon,
    ev('order_created', { total: 1190, tax: 190, currency: 'USD', created_at: '2026-12-01T00:00:00Z' }),
  );
  assert.deepStrictEqual([m.amount, m.tax, m.paymentId, m.at], [1190, 190, '7', '2026-12-01T00:00:00Z']);
  assert.strictEqual(moneyOf(lemon, ev('subscription_created', { variant_id: 1 })), null);
  const part = moneyOf(lemon, ev('order_refunded', { total: 1190, refunded_amount: 500, currency: 'USD' }));
  assert.deepStrictEqual([part.kind, part.amount, part.cumulative], ['refund', 500, true]);
  assert.strictEqual(
    moneyOf(lemon, ev('order_refunded', { total: 1190, status: 'refunded', currency: 'USD' })).amount,
    1190,
  );
  assert.strictEqual(moneyOf(lemon, ev('order_refunded', { total: 1190, currency: 'USD' })).amount, null);
});

test('Stripe: a checkout session and the invoice of the same payment are one line; the refund finds it', () => {
  const ev = (type, object) => ({ type: type, created: 1796000000, data: { object: object } });
  const l = ledger();
  const send = (body) => l.record('stripe', stripe.parseEvent(Buffer.from(JSON.stringify(body))), EXPORT);
  const session = { id: 'cs_1', invoice: 'in_1', payment_status: 'paid', amount_total: 1000, currency: 'usd' };
  assert.strictEqual(send(ev('checkout.session.completed', session)).recorded, true);
  assert.strictEqual(send(ev('invoice.paid', { id: 'in_1', amount_paid: 1000, currency: 'usd' })).duplicate, true);
  const r = send(ev('charge.refunded', { id: 'ch_1', invoice: 'in_1', amount_refunded: 1000, currency: 'usd' }));
  assert.deepStrictEqual([r.line.paymentId, r.line.gross, r.line.flags], ['in_1', 1000, []]);
  const one = moneyOf(
    stripe,
    ev('checkout.session.completed', {
      id: 'cs_2',
      payment_intent: 'pi_2',
      payment_status: 'paid',
      amount_total: 5,
      currency: 'usd',
    }),
  );
  assert.strictEqual(one.paymentId, 'pi_2');
  assert.strictEqual(moneyOf(stripe, ev('checkout.session.completed', { id: 'cs_3', payment_status: 'unpaid' })), null);
  assert.strictEqual(
    moneyOf(stripe, ev('invoice.paid', { id: 'in_9', amount_paid: 1000, currency: 'jpy' })).amount,
    null,
  );
});

// ---- an iyzico notice proves less than it says (its signature covers no amount and no refund id) ----
const REFUND = { iyziEventType: 'REFUND', paymentId: 'p1', paymentConversationId: 'o-p1', status: 'SUCCESS' };
function iyzicoLedger(file) {
  const l = ledger(file);
  l.record('iyzico', pay('p1', 12000), TRY);
  const send = (over) =>
    l.record(
      'iyzico',
      iyzico.parseEvent(Buffer.from(JSON.stringify(Object.assign({ currency: 'TRY' }, REFUND, over)))),
    );
  return { l: l, send: send };
}

test('iyzico: a refund amount is flagged as unsigned, and one signature sent again as another refund stays open', () => {
  const { l, send } = iyzicoLedger();
  const first = send({ iyziReferenceCode: 'r1', price: '10.00' }).line;
  assert.deepStrictEqual([first.gross, first.flags], [1000, ['amount-not-signed']]);
  l.accept(first.key, 'on the statement');
  assert.strictEqual(l.taxReport('2026-12').complete, true);
  assert.strictEqual(send({ iyziReferenceCode: 'r1', price: '50.00' }).duplicate, true, 'the same reference');
  const again = send({ iyziReferenceCode: 'zz', price: '50.00' }).line; // same signed fields, so same signature
  let r = l.taxReport('2026-12');
  assert.deepStrictEqual([r.complete, r.open.map((o) => o.key)], [false, [again.key]]);

  // the forged line took 50.00 of the tax base from the next refund: once it is ignored, the numbers are as if it never came
  const rest = send({ iyziReferenceCode: 'r2', price: '110.00' }).line;
  assert.ok(rest.flags.includes('more-than-paid'));
  l.ignore(again.key, 'not on the statement');
  l.accept(rest.key, 'on the statement');
  r = l.taxReport('2026-12');
  const g = r.groups[0];
  assert.deepStrictEqual([r.complete, g.refunds, g.refundedGross, g.refundedVat, g.netVat], [true, 2, 12000, 2000, 0]);
  assert.strictEqual(
    l.reconcile('iyzico', [{ paymentId: 'p1', currency: 'TRY', gross: 12000, refunded: 12000 }]).ok,
    true,
  );
});

test('iyzico: a second equal refund without a reference is written and flagged; the same notice again is not', () => {
  const file = tmp();
  const { l, send } = iyzicoLedger(file);
  assert.deepStrictEqual(send({ price: '10.00' }).line.flags, ['amount-not-signed']);
  const second = send({ price: '10.00' });
  assert.strictEqual(second.recorded, true);
  assert.deepStrictEqual(second.line.flags, ['maybe-repeat', 'amount-not-signed']);
  assert.strictEqual(send({ price: '10.00' }).line.key, 'iyzico:refund:p1:1000#3');
  assert.strictEqual(l.taxReport('2026-12').groups[0].refundedGross, 3000);

  const timed = { price: '20.00', iyziEventTime: Date.parse('2026-12-09T10:00:00.000Z') };
  assert.strictEqual(send(timed).recorded, true);
  assert.strictEqual(send(timed).duplicate, true, 'the same time: the provider sent it again');
  const later = send(Object.assign({}, timed, { iyziEventTime: timed.iyziEventTime + 1000 }));
  assert.ok(later.line.flags.includes('maybe-repeat'));

  assert.throws(() => l.ignore('iyzico:payment:p1', 'x'), /only a flagged refund/);
  assert.throws(() => l.ignore('nope', 'x'), /no line nope/);
  assert.throws(() => l.ignore(second.line.key, ' '), /say why/);
  assert.strictEqual(main(['ignore', second.line.key, 'sent', 'twice'], { file: file, print: () => {} }), 0);
  assert.strictEqual(ledger(file).taxReport('2026-12').groups[0].refundedGross, 6000, 'also after a restart');
});
