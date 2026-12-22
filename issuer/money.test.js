'use strict';
// Every rounding rule of issuer/money.js, by number.
const test = require('node:test');
const assert = require('node:assert');
const money = require('./money');

test('rule 1: an amount is exact or it is not taken', () => {
  const ok = [
    ['12.50', 1250],
    ['12.5', 1250],
    ['12', 1200],
    ['0.01', 1],
    ['0', 0],
    ['1250.00000000', 125000],
    [12.5, 1250],
    [0.1, 10],
    [1.15, 115], // 1.15 * 100 is 114.99999999999999
    [8.2, 820],
    ['90071992547409.91', 9007199254740991],
  ];
  ok.forEach(([v, want]) => assert.strictEqual(money.parseMajor(v, 'TRY'), want, String(v)));
  [
    '12.345',
    '12,50',
    '1.250,00',
    '-1',
    '+1',
    '',
    ' ',
    '1e3',
    'NaN',
    '0x10',
    '90071992547409.92',
    NaN,
    Infinity,
    1e21,
    null,
    undefined,
    {},
    [],
    true,
  ].forEach((v) => assert.strictEqual(money.parseMajor(v, 'TRY'), null, String(v)));
  assert.strictEqual(money.parseMajor('12.50', 'JPY'), null, 'a currency with unknown decimals is never guessed');
  assert.strictEqual(money.parseMinor('1250', 'USD'), 1250);
  assert.strictEqual(money.parseMinor(1250, 'USD'), 1250);
  [12.5, '12.5', -1, '', null, '99999999999999999', 9007199254740992].forEach((v) =>
    assert.strictEqual(money.parseMinor(v, 'USD'), null, String(v)),
  );
});

test('currency names: ISO codes in any case, and the TL of PayTR', () => {
  assert.deepStrictEqual(['TL', 'try', 'usd', 'EUR', '', null, 'DOLLAR'].map(money.currencyOf), [
    'TRY',
    'TRY',
    'USD',
    'EUR',
    null,
    null,
    null,
  ]);
});

test('rule 2: the tax inside a price is rounded half up once, and net + tax is always the gross', () => {
  assert.deepStrictEqual(money.splitIncluded(12000, 2000), { net: 10000, tax: 2000 });
  assert.deepStrictEqual(money.splitIncluded(100, 2000), { net: 83, tax: 17 }); // 16.67
  assert.deepStrictEqual(money.splitIncluded(1, 2000), { net: 1, tax: 0 }); // 0.17
  assert.deepStrictEqual(money.splitIncluded(3, 2000), { net: 2, tax: 1 }); // exactly 0.5 goes up
  assert.deepStrictEqual(money.splitIncluded(9, 2000), { net: 7, tax: 2 }); // exactly 1.5 goes up
  assert.deepStrictEqual(money.splitIncluded(999, 0), { net: 999, tax: 0 });
  assert.deepStrictEqual(money.splitIncluded(0, 2000), { net: 0, tax: 0 });
  for (let g = 0; g < 3000; g++) {
    const s = money.splitIncluded(g, 1800);
    assert.strictEqual(s.net + s.tax, g);
    assert.ok(Math.abs(s.tax - (g * 1800) / 11800) <= 0.5000001, String(g));
  }
  // past 2^53 in the product: a float would lose the last digit
  const big = 9007199254740991;
  const s = money.splitIncluded(big, 2000);
  assert.strictEqual(s.net + s.tax, big);
  assert.strictEqual(s.tax, 1501199875790165);
  [
    [1.5, 2000],
    [-1, 2000],
    [100, 0.2],
    [100, -1],
    [100, 10001],
  ].forEach(([g, r]) => assert.throws(() => money.splitIncluded(g, r)));
});

test('rule 3: refunds in any number of parts give back exactly the tax of the payment', () => {
  assert.strictEqual(money.refundTax(12000, 2000, 0, 12000), 2000);
  assert.strictEqual(money.refundTax(100, 17, 0, 50), 9); // 8.5 goes up
  assert.strictEqual(money.refundTax(100, 17, 50, 50), 8); // the rest, not 9 again
  assert.strictEqual(money.refundTax(100, 17, 100, 20), 0, 'above the payment there is no tax left');
  assert.strictEqual(money.refundTax(0, 0, 0, 0), 0);
  for (const parts of [
    [1, 1, 1, 97],
    [33, 33, 34],
    [99, 1],
    [7, 13, 29, 51],
  ]) {
    let before = 0;
    let tax = 0;
    parts.forEach((p) => {
      const t = money.refundTax(100, 17, before, p);
      assert.ok(t >= 0);
      tax += t;
      before += p;
    });
    assert.strictEqual(tax, 17, parts.join('+'));
  }
  assert.throws(() => money.refundTax(100, 101, 0, 1));
  assert.throws(() => money.refundTax(100, 17, 0, 1.5));
});

test('format writes the amount back, sign included', () => {
  assert.strictEqual(money.format(125000, 'TRY'), '1250.00 TRY');
  assert.strictEqual(money.format(5, 'USD'), '0.05 USD');
  assert.strictEqual(money.format(-1999, 'USD'), '-19.99 USD');
});
