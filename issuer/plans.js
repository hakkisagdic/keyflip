'use strict';
// ISSUER / plans.js — the plan catalogue: what is sold, in which currency, for how much, and who owes the tax.
// It lives in issuer.config.json under "plans" and "billing"; this module validates it and answers from it.
//
//   "billing": { "domesticVatRateBp": null }              // the VAT rate of a domestic sale, 2000 = 20 %
//   "plans": {
//     "pro-monthly-try": { "tier": "pro", "months": 1, "currency": "TRY", "priceMinor": null, "tax": "domestic" }
//   }
//   "products": { "<provider id>": { "tier": "pro", "months": 1, "plan": "pro-monthly-try" } }
//
// `null` is the owner's FILL-IN SLOT for a price and for the rate, exactly like a REPLACE_ product id: no number
// ships that nobody decided, and a product whose plan has no price is not sold (tierForProduct answers null).
//
// tax says who owes it, decided per plan with an accountant, never derived from a currency or a country:
//   domestic   keyflip sells; the price includes VAT at billing.domesticVatRateBp
//   export     keyflip sells abroad; no VAT in the price
//   mor        a merchant of record (Lemon Squeezy) sells; it collects and pays the buyer's tax itself
const money = require('./money');
const { isSeatCount } = require('./sign');

// billing.onPriceDiffers: what happens to the license when the buyer did not pay the plan's price.
//   hold-lower  (default) less than the price: the license is held; more: it is issued and flagged
//   hold        any difference: held
//   issue       issued and flagged, whatever was paid (a shop that gives coupons)
const PRICE_RULES = ['hold-lower', 'hold', 'issue'];
const TAX_MODES = ['domestic', 'export', 'mor'];
const PLAN_TIERS = ['pro', 'team'];

function own(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}
function isObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// Throws through `fail` (config.js prefixes the file name). Everything is optional: a config without plans works
// as before.
function validate(raw, fail) {
  const billing = raw.billing;
  if (billing !== undefined) {
    if (!isObject(billing)) throw fail('"billing" must be an object');
    const r = billing.domesticVatRateBp;
    if (r !== undefined && r !== null && (!Number.isInteger(r) || r < 0 || r > 10000))
      throw fail('"billing.domesticVatRateBp" must be null or 0..10000 basis points (2000 = 20 %)');
    if (billing.onPriceDiffers !== undefined && PRICE_RULES.indexOf(billing.onPriceDiffers) === -1)
      throw fail('"billing.onPriceDiffers" must be one of ' + PRICE_RULES.join(', '));
  }
  const plans = raw.plans;
  if (plans !== undefined && !isObject(plans)) throw fail('"plans" must be an object');
  Object.keys(plans || {}).forEach(function (id) {
    const p = plans[id];
    const at = '"plans.' + id + '"';
    if (!isObject(p)) throw fail(at + ' must be an object');
    if (PLAN_TIERS.indexOf(p.tier) === -1) throw fail(at + ' needs a tier of ' + PLAN_TIERS.join(', '));
    if (!Number.isInteger(p.months) || p.months <= 0) throw fail(at + ' needs months as a positive integer');
    if (money.CURRENCIES.indexOf(p.currency) === -1)
      throw fail(at + ' needs a currency of ' + money.CURRENCIES.join(', '));
    if (TAX_MODES.indexOf(p.tax) === -1) throw fail(at + ' needs tax as one of ' + TAX_MODES.join(', '));
    if (p.priceMinor !== null && !(money.isMinor(p.priceMinor) && p.priceMinor > 0))
      throw fail(at + ' needs priceMinor as null or a positive whole number of kuruş or cents');
    if (p.seats !== undefined && !isSeatCount(p.seats)) throw fail(at + ' needs seats as a positive integer');
  });
  Object.keys(raw.products || {}).forEach(function (id) {
    const entry = raw.products[id];
    if (entry.plan === undefined) return;
    const p = own(plans, entry.plan);
    if (!p) throw fail('"products.' + id + '.plan" names ' + JSON.stringify(entry.plan) + ', which is not in "plans"');
    ['tier', 'months', 'seats'].forEach(function (k) {
      if (entry[k] !== p[k]) throw fail('"products.' + id + '.' + k + '" differs from its plan ' + entry.plan);
    });
  });
}

// plan id -> { id, ...plan, vatRateBp } | null. vatRateBp is null while the rate is not filled in.
function planById(cfg, id) {
  const p = own(cfg && cfg.plans, id == null ? '' : String(id));
  if (!p) return null;
  const rate = cfg.billing && cfg.billing.domesticVatRateBp;
  return Object.assign({ id: String(id) }, p, {
    vatRateBp: p.tax === 'domestic' ? (Number.isInteger(rate) ? rate : null) : 0,
  });
}
function planForProduct(cfg, productId) {
  const entry = own(cfg && cfg.products, productId == null ? '' : String(productId));
  return entry && entry.plan !== undefined ? planById(cfg, entry.plan) : null;
}

// A plan can be sold once its price is decided and, for a domestic sale, the VAT rate.
function isSellable(plan) {
  return !!plan && plan.priceMinor !== null && plan.vatRateBp !== null;
}

// What was paid against the catalogue: 'same' | 'lower' | 'higher' | 'currency', or null when one side is unknown.
// An MoR may add the buyer's tax on top of the price, so the amount without that tax counts too; when neither
// is the price, the smaller of the two decides.
function comparePrice(plan, currency, gross, morTax) {
  if (!plan) return null;
  if (currency !== plan.currency && (currency || gross !== null)) return 'currency';
  if (gross === null || plan.priceMinor === null) return null;
  const net = plan.tax === 'mor' && morTax !== null ? gross - morTax : gross;
  if (gross === plan.priceMinor || net === plan.priceMinor) return 'same';
  return net < plan.priceMinor ? 'lower' : 'higher';
}

function priceRule(cfg) {
  return (cfg && cfg.billing && cfg.billing.onPriceDiffers) || PRICE_RULES[0];
}

// Why a payment does not get its license by itself, or null. Another currency is always held: 100 TRY is not
// 100 USD, and no setting makes it so.
function holdForPrice(plan, paid, rule) {
  const c = comparePrice(plan, paid.currency, paid.gross, paid.morTax);
  if (c === 'currency') return 'currency-differs';
  if (c === 'lower' && rule !== 'issue') return 'paid-less';
  if (c === 'higher' && rule === 'hold') return 'price-differs';
  return null;
}

// The slots still to fill in, by name: plan ids without a price, and the VAT rate when a domestic plan needs it.
function pending(cfg) {
  const plans = (cfg && cfg.plans) || {};
  const ids = Object.keys(plans).sort();
  const out = ids
    .filter(function (id) {
      return plans[id].priceMinor === null;
    })
    .map(function (id) {
      return 'plans.' + id + '.priceMinor';
    });
  const domestic = ids.some(function (id) {
    return plans[id].tax === 'domestic';
  });
  if (domestic && !Number.isInteger(cfg.billing && cfg.billing.domesticVatRateBp))
    out.push('billing.domesticVatRateBp');
  return out;
}

module.exports = {
  TAX_MODES: TAX_MODES,
  PRICE_RULES: PRICE_RULES,
  comparePrice: comparePrice,
  priceRule: priceRule,
  holdForPrice: holdForPrice,
  validate: validate,
  planById: planById,
  planForProduct: planForProduct,
  isSellable: isSellable,
  pending: pending,
};
