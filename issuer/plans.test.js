'use strict';
// The plan catalogue: what a config may say, and that nothing sells before a person decided the numbers.
const test = require('node:test');
const assert = require('node:assert');
const cfg = require('./config');
const plans = require('./plans');

const real = cfg.loadConfig();
const TRY = { tier: 'pro', months: 1, currency: 'TRY', priceMinor: 12000, tax: 'domestic' };
function config(over) {
  return Object.assign(
    {
      activeProviders: ['iyzico'],
      regionRouting: { default: 'iyzico' },
      products: { iyz1: { tier: 'pro', months: 1, plan: 'a' } },
      plans: { a: TRY },
      billing: { domesticVatRateBp: 2000 },
      licenseTtlDaysDefault: 400,
    },
    over || {},
  );
}

test('the shipped catalogue has TRY and USD plans and not one invented number', () => {
  const list = Object.values(real.plans);
  assert.ok(list.some((p) => p.currency === 'TRY') && list.some((p) => p.currency === 'USD'));
  list.forEach((p) => assert.strictEqual(p.priceMinor, null));
  assert.strictEqual(real.billing.domesticVatRateBp, null);
  Object.values(real.products).forEach((p) => assert.ok(real.plans[p.plan], 'every product names a plan'));
  assert.strictEqual(cfg.pendingPlans(real).length, list.length + 1);
});

test('a product sells only when its plan has a price and, for a domestic sale, the VAT rate', () => {
  const sells = (c) => cfg.tierForProduct(cfg.validateConfig(c), 'iyz1');
  assert.deepStrictEqual(sells(config()), { tier: 'pro', months: 1 });
  assert.strictEqual(sells(config({ plans: { a: Object.assign({}, TRY, { priceMinor: null }) } })), null);
  assert.strictEqual(sells(config({ billing: { domesticVatRateBp: null } })), null);
  assert.strictEqual(sells(config({ billing: undefined })), null);
  const mor = config({ billing: undefined, plans: { a: Object.assign({}, TRY, { tax: 'mor' }) } });
  assert.deepStrictEqual(sells(mor), { tier: 'pro', months: 1 }, 'the merchant of record owes the tax');
  assert.deepStrictEqual(sells(config({ products: { iyz1: { tier: 'pro', months: 1 } } })), { tier: 'pro', months: 1 });
});

test('a config that contradicts itself is refused, with the place', () => {
  const plan = (over) => config({ plans: { a: Object.assign({}, TRY, over) } });
  const cases = [
    [plan({ priceMinor: 120.5 }), /plans\.a.*priceMinor/],
    [plan({ priceMinor: 0 }), /priceMinor/],
    [plan({ priceMinor: '12000' }), /priceMinor/],
    [plan({ priceMinor: undefined }), /priceMinor/],
    [plan({ currency: 'EUR' }), /currency/],
    [plan({ tax: 'none' }), /tax/],
    [plan({ tier: 'enterprise' }), /tier/],
    [plan({ months: 12 }), /products\.iyz1\.months.*differs from its plan/],
    [plan({ seats: 3 }), /products\.iyz1\.seats/],
    [config({ products: { iyz1: { tier: 'pro', months: 1, plan: 'zzz' } } }), /not in "plans"/],
    [config({ products: { iyz1: { tier: 'pro', months: 1, plan: '__proto__' } } }), /not in "plans"/],
    [config({ billing: { domesticVatRateBp: 0.2 } }), /domesticVatRateBp/],
    [config({ billing: { onPriceDiffers: 'maybe' } }), /onPriceDiffers.*hold-lower, hold, issue/],
    [config({ plans: [] }), /"plans"/],
  ];
  cases.forEach(([c, re]) => assert.throws(() => cfg.validateConfig(c), re));
});

test('planForProduct answers for money that arrived, also when the plan cannot be sold', () => {
  const p = plans.planForProduct(config({ billing: {} }), 'iyz1');
  assert.deepStrictEqual([p.id, p.vatRateBp, plans.isSellable(p)], ['a', null, false]);
  assert.strictEqual(plans.planForProduct(config(), 'other'), null);
  assert.strictEqual(plans.planForProduct(config(), '__proto__'), null);
  assert.strictEqual(plans.planForProduct(config(), null), null);
});

test('onPriceDiffers: less than the price is held unless the owner says otherwise, another currency always', () => {
  assert.strictEqual(plans.priceRule(real), 'hold-lower');
  assert.strictEqual(plans.priceRule(config({ billing: undefined })), 'hold-lower');
  assert.strictEqual(plans.priceRule(cfg.validateConfig(config({ billing: { onPriceDiffers: 'issue' } }))), 'issue');
  const hold = (plan, gross, morTax, currency) =>
    plans.PRICE_RULES.map((r) =>
      plans.holdForPrice(plan, { currency: currency || plan.currency, gross: gross, morTax: morTax }, r),
    );
  assert.deepStrictEqual(hold(TRY, 11999, null), ['paid-less', 'paid-less', null]);
  assert.deepStrictEqual(hold(TRY, 12001, null), [null, 'price-differs', null]);
  assert.deepStrictEqual(hold(TRY, 12000, null), [null, null, null]);
  assert.deepStrictEqual(hold(TRY, null, null), [null, null, null]);
  assert.deepStrictEqual(hold(TRY, 12000, null, 'USD'), ['currency-differs', 'currency-differs', 'currency-differs']);
  assert.deepStrictEqual(hold(Object.assign({}, TRY, { priceMinor: null }), 1, null), [null, null, null]);
  const mor = Object.assign({}, TRY, { currency: 'USD', priceMinor: 1000, tax: 'mor' });
  assert.deepStrictEqual(hold(mor, 1190, 190), [null, null, null], 'the buyer tax on top');
  assert.deepStrictEqual(hold(mor, 1000, 160), [null, null, null], 'the buyer tax inside');
  assert.deepStrictEqual(hold(mor, 1071, 171), ['paid-less', 'paid-less', null], 'a coupon hidden by the tax');
});
