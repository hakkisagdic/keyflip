'use strict';
// ISSUER / server.js — the PSP webhook receiver that MINTS keyflip licenses.
//
// Role: a tiny zero-dependency node:http server that a payment provider (Stripe,
// Paddle, LemonSqueezy, Gumroad, …) calls when a purchase completes. For each
// webhook it:
//   1. captures the EXACT raw request bytes (never JSON.parse before verifying),
//   2. resolves the provider's adapter (issuer/adapters/<provider>.js),
//   3. verifies the signature with the provider secret from process.env,
//   4. parses the business event, maps product -> tier (config.js),
//   5. MINTS an Ed25519-signed license (sign.js -> loadPrivateKey) exactly once
//      per order and per payment (idempotency ledger), and
//   6. answers 200 {issued:true, tier} without ever leaking the token.
// An order whose money is not what the plan asks for (another currency, less than the price, already given back)
// mints nothing: it is HELD, answered with 200 {issued:false, held:true} and left to the operator.
//
// SECURITY NOTES (load-bearing — read before editing):
//   * The issuer PRIVATE key never appears here: signing is delegated to sign.js,
//     which reads issuer/private/issuer.key (0600). This module never reads,
//     logs, or serialises the key or any minted token. The token is handed to an
//     out-of-band delivery stub (deliverLicense) and is otherwise discarded.
//     An order is recorded only after its delivery succeeded; a failed delivery
//     answers 502 so the provider retries.
//   * Provider webhook secrets come ONLY from process.env (never argv, never
//     disk, never logs). We resolve them by a fixed env-var name per provider.
//   * The RAW body is verified BEFORE parsing so a forged/tampered payload can
//     never reach the minting path. verifyWebhook returning ok=false => 401 and
//     absolutely no side effects.
//   * :provider is validated against a strict allowlist charset so it can never
//     traverse the filesystem when resolving the adapter module.
//   * The persisted ledger (issuer/state/ledger.json, 0600) stores only
//     non-secret metadata (orderId, payment ids, tier, email, timestamps) — NEVER the token —
//     so a leaked ledger file can't unlock anything.
//   * Binds 127.0.0.1 by default (put a TLS-terminating reverse proxy in front);
//     PORT comes from env.
//
// Everything is dependency-injectable (createIssuer(deps)) so tests exercise the
// router/idempotency/verification wiring with stub adapters + a throwaway signer,
// with no real provider crypto and no real private key on disk.

const http = require('http');
const path = require('path');
const fs = require('fs');

const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1 << 20; // 1 MiB — webhooks are small; reject anything larger.
const MAX_TIMER_MS = 2147483647; // Max 32-bit signed int delay accepted by Node's setTimeout.

// Strict provider-name charset: lowercase letters, digits, dash, underscore. This
// is what stops `/webhook/..%2f..%2fetc` from ever resolving to an arbitrary file.
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Env-var name that holds a given provider's webhook signing secret, e.g.
// 'stripe' -> 'STRIPE_WEBHOOK_SECRET'. Kept deterministic so ops can wire it once.
// (Fallback only — config.js secretEnvFor is authoritative in production.)
function secretEnvName(provider) {
  return (
    String(provider)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '_') + '_WEBHOOK_SECRET'
  );
}

// Add N calendar months to an ISO timestamp, returning an ISO string. Used to
// turn a plan's `months` into a concrete license expiry. Clamps overflow days
// (e.g. Jan 31 + 1mo -> Feb 28/29) the way Date arithmetic naturally would after
// normalising, so we never produce a surprising next-month date.
function addMonths(iso, months) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  // If the day rolled over into the following month, clamp back to month-end.
  if (d.getUTCDate() < day) d.setUTCDate(0);
  return d.toISOString();
}

// ---- default (production) dependency implementations -------------------------
// All of these are LAZY: required only when actually invoked, so this module
// loads (and its tests run) with stub injections even if a sibling module is
// momentarily absent. They are wired to the REAL sign.js / config.js APIs.

// Module + parsed-config caches (built once, on first use).
let _cfgMod = null; // the config.js module
let _cfgData = null; // the loaded/validated config object
let _signMod = null; // the sign.js module
let _privKey = null; // the issuer Ed25519 private KeyObject (never logged/serialised)

function cfgMod() {
  return _cfgMod || (_cfgMod = require('./config'));
}
function cfgData() {
  if (!_cfgData) _cfgData = cfgMod().loadConfig();
  return _cfgData;
}
function signMod() {
  return _signMod || (_signMod = require('./sign'));
}
function privKey() {
  if (!_privKey) _privKey = signMod().loadPrivateKey();
  return _privKey;
}

// Resolve issuer/adapters/<provider>.js after validating the provider name.
function defaultResolveAdapter(provider) {
  if (!PROVIDER_RE.test(provider)) return null;
  const file = path.join(__dirname, 'adapters', provider + '.js');
  // Defence in depth: the resolved path must stay inside the adapters dir.
  const adaptersDir = path.join(__dirname, 'adapters') + path.sep;
  if (!file.startsWith(adaptersDir)) return null;
  let mod;
  try {
    mod = require(file);
  } catch (e) {
    return null;
  }
  if (!mod || typeof mod.verifyWebhook !== 'function' || typeof mod.parseEvent !== 'function') return null;
  return mod;
}

// The signing secret for a provider, read from the environment ONLY. config.js
// owns the provider->env-var-NAME mapping (never the value). Some providers
// (PayTR) declare several env vars; the FIRST is the HMAC key we hand to the
// adapter as `secret`, and the adapter reads any companion secret (e.g. salt)
// from process.env itself.
function defaultSecretForProvider(provider) {
  let name;
  try {
    name = cfgMod().secretEnvFor(provider);
  } catch (e) {
    name = secretEnvName(provider);
  } // fall back to the deterministic name
  if (!name) return undefined;
  const primary = Array.isArray(name) ? name[0] : name;
  return process.env[primary];
}

// product -> { tier, months } via issuer/config.js (null for an unknown product,
// so an unrecognised purchase is rejected rather than granted an arbitrary tier).
function defaultProductToTier(product) {
  const r = cfgMod().tierForProduct(cfgData(), product);
  return r && r.tier ? r : null;
}

// The catalogue plan of a product, whether or not it can be sold: money that arrived is recorded either way.
function defaultPlanForProduct(product) {
  return require('./plans').planForProduct(cfgData(), product);
}

// billing.onPriceDiffers in issuer.config.json (plans.js says what each value does).
function defaultPriceRule() {
  return require('./plans').priceRule(cfgData());
}

// Mint a license token via issuer/sign.js using the issuer private key, which is
// loaded once from issuer/private/issuer.key (0600) and kept only as an in-memory
// KeyObject — never logged, serialised, or handed out.
function defaultSignLicense(payload) {
  return signMod().signLicense(payload, privKey());
}

// Out-of-band delivery of the freshly minted token (email/store). Deliberately a
// stub: NEVER log the token; a real implementation queues an email or persists to
// a secrets store the buyer can pull from.
function defaultDeliverLicense(/* record, token */) {
  // TODO(delivery): email the token to record.email / drop into a secure outbox.
  // Intentionally a no-op that ignores the token so it never reaches a log sink.
  return;
}

// ---- ledger (idempotency) ----------------------------------------------------
// In-memory Map keyed by orderId, optionally mirrored to a 0600 JSON file so a
// restart still refuses to double-issue. The file holds NO token — metadata only.
// A record also keeps the ids of its payment: a provider may report one payment as
// several objects, each with an orderId of its own (Stripe: a checkout session and
// an invoice), and a payment gets one license. Older records have no payment ids.
// An order is recorded only after its delivery succeeded; a failed delivery
// answers 502 so the provider retries.

function loadLedgerFile(file, ledger) {
  if (!file) return;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return;
  } // absent => empty
  let arr;
  try {
    arr = JSON.parse(raw);
  } catch (e) {
    return;
  } // corrupt => start fresh (fail closed to empty)
  if (!Array.isArray(arr)) return;
  for (const rec of arr) {
    if (rec && typeof rec.orderId === 'string') ledger.set(rec.orderId, rec);
  }
}

function persistLedgerFile(file, ledger) {
  if (!file) return;
  const arr = [];
  for (const rec of ledger.values()) {
    // Whitelist non-secret fields only — never persist a token.
    const row = {
      orderId: rec.orderId,
      provider: rec.provider,
      tier: rec.tier,
      email: rec.email,
      issuedAt: rec.issuedAt,
    };
    if (Array.isArray(rec.paymentIds) && rec.paymentIds.length) row.paymentIds = rec.paymentIds;
    arr.push(row);
  }
  const tmp = file + '.tmp.' + process.pid;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (e) {
    /* best effort */
  }
  fs.writeFileSync(tmp, JSON.stringify(arr, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The ids by which this purchase's payment is known at its provider; [] when the event names none.
function paymentIdsOf(event) {
  const ids = Array.isArray(event.paymentIds) ? event.paymentIds : [event.money && event.money.paymentId];
  return ids.filter((id) => typeof id === 'string' && id !== '');
}

// Are two records ({ orderId, provider, paymentIds }) about the same sale?
function sameSale(a, b) {
  if (a.orderId === b.orderId) return true;
  if (a.provider !== b.provider || !Array.isArray(a.paymentIds) || !Array.isArray(b.paymentIds)) return false;
  return a.paymentIds.some((id) => b.paymentIds.indexOf(id) !== -1);
}

// ---- small http helpers ------------------------------------------------------
function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
  res.end(body);
}

// Collect the raw request body as a Buffer, enforcing a hard size cap. Resolves
// with the exact bytes — no decoding, no parsing.
function readRawBody(req, limit) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', function (c) {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(Object.assign(new Error('payload too large'), { code: 'TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', function (e) {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

// ---- issuer factory ----------------------------------------------------------
// createIssuer(deps) -> { server, handler, ledger }. Inject any of:
//   resolveAdapter(provider) -> adapter | null
//   secretForProvider(provider) -> secret | undefined
//   productToTier(product) -> tier | null
//   signLicense(payload) -> token string
//   deliverLicense(record, token) -> void | Promise   (out-of-band; must not log token; throw, reject or time out to make the provider retry)
//   deliveryTimeoutMs -> number (default 15000)
//   deliveryAbandonMs -> number (default 600000; <= deliveryTimeoutMs disables the post-timeout hold)
//   expiryFor(tier) -> ISO expiry string | null
//   now() -> ISO string     ledgerFile -> path | null     ledger -> Map     log -> fn
//   invoices -> an InvoiceLedger (issuer/invoices.js); planForProduct(product) -> its catalogue plan | null
//   priceRule() -> 'hold-lower' | 'hold' | 'issue' (default: billing.onPriceDiffers of the config)
//   admin -> an admin handler (issuer/admin.js) mounted at /admin
//   events -> an EventLog (issuer/store.js) that records what each webhook did
function createIssuer(deps) {
  deps = deps || {};
  const resolveAdapter = deps.resolveAdapter || defaultResolveAdapter;
  const secretForProvider = deps.secretForProvider || defaultSecretForProvider;
  const productToTier = deps.productToTier || defaultProductToTier;
  const signLicense = deps.signLicense || defaultSignLicense;
  const deliverLicense = deps.deliverLicense || defaultDeliverLicense;
  const expiryFor =
    deps.expiryFor ||
    function () {
      return null;
    }; // perpetual by default
  const now =
    deps.now ||
    function () {
      return new Date().toISOString();
    };
  const ledgerFile = deps.ledgerFile || null;
  const ledger = deps.ledger || new Map();
  // orderId -> { sale } whose delivery runs (or is held after a timeout); memory only, never persisted.
  const delivering = new Map();
  const isDelivering = (sale) => Array.from(delivering.values()).some((attempt) => sameSale(attempt.sale, sale));
  // The record of the license this order, or its payment under another order id, already has; else undefined.
  const issuedFor = (sale) =>
    ledger.get(sale.orderId) || Array.from(ledger.values()).find((record) => sameSale(record, sale));
  function release(orderId, attempt) {
    if (delivering.get(orderId) === attempt) delivering.delete(orderId);
  }
  const deliveryTimeoutMs =
    typeof deps.deliveryTimeoutMs === 'number' && Number.isFinite(deps.deliveryTimeoutMs) && deps.deliveryTimeoutMs > 0
      ? deps.deliveryTimeoutMs
      : 15000;
  const deliveryAbandonMs =
    typeof deps.deliveryAbandonMs === 'number' && Number.isFinite(deps.deliveryAbandonMs) && deps.deliveryAbandonMs > 0
      ? deps.deliveryAbandonMs
      : 600000;
  // Optional admin panel (issuer/admin.js) and event log (issuer/store.js).
  // Both are absent by default so the webhook router keeps working standalone.
  const admin = deps.admin || null;
  const events = deps.events || null;
  const invoices = deps.invoices || null;
  const planForProduct = deps.planForProduct || defaultPlanForProduct;
  const priceRule = deps.priceRule || defaultPriceRule;

  // Why this purchase must not mint by itself, or null. `line` is the payment as the invoice ledger first wrote it:
  // it decides, not the body of this request, so a notice sent again with another unsigned amount changes nothing.
  function holdReason(provider, event, plan, line) {
    const m = event.money;
    if (!m) return null; // this provider event says nothing about money
    if (line && invoices.hasRefund(provider, line.paymentId, event.orderId)) return 'refunded-before-license';
    const paid = line
      ? invoices.resolved(line)
      : {
          currency: m.currency || null,
          gross: m.amount == null ? null : m.amount,
          morTax: m.tax == null ? null : m.tax,
        };
    return plan ? require('./plans').holdForPrice(plan, paid, priceRule()) : null;
  }

  // Record what a webhook did — never the token, never the raw body.
  function recordEvent(evt) {
    if (!events || typeof events.append !== 'function') return;
    try {
      events.append(evt);
    } catch (e) {
      /* the log is for humans; the ledger is for correctness */
    }
  }
  // Structured, secret-free logger. Only ever receives non-sensitive fields.
  const rawLog =
    deps.log ||
    function (obj) {
      process.stdout.write(JSON.stringify(obj) + '\n');
    };
  function log(obj) {
    try {
      rawLog(obj);
    } catch {
      /* ignore */
    }
  }

  loadLedgerFile(ledgerFile, ledger);

  function commitIssued(record, note) {
    ledger.set(record.orderId, record);
    try {
      persistLedgerFile(ledgerFile, ledger);
    } catch {
      log({ evt: 'webhook', provider: record.provider, orderId: record.orderId, reason: 'ledger-not-persisted' });
    }
    recordEvent({
      event: 'license.issued',
      source: 'webhook',
      provider: record.provider,
      orderId: record.orderId,
      email: record.email,
      tier: record.tier,
      note: note,
    });
  }

  // Start deliverLicense once and return two non-rejecting promises:
  //   result  -> 'ok' | 'failed' | 'timeout' (at deliveryTimeoutMs)
  //   settled -> 'ok' | 'failed' (when deliverLicense itself finishes)
  // The delivery error is never kept, logged, or rethrown.
  function startDelivery(record, token) {
    let resolveResult;
    let resolveSettled;
    const result = new Promise(function (resolve) {
      resolveResult = resolve;
    });
    const settled = new Promise(function (resolve) {
      resolveSettled = resolve;
    });
    let resultDone = false;
    let settledDone = false;
    const timer = setTimeout(function () {
      if (!resultDone) {
        resultDone = true;
        resolveResult('timeout');
      }
    }, Math.min(deliveryTimeoutMs, MAX_TIMER_MS));
    timer.unref();

    function onOutcome(outcome) {
      clearTimeout(timer);
      if (!resultDone) {
        resultDone = true;
        resolveResult(outcome);
      }
      if (!settledDone) {
        settledDone = true;
        resolveSettled(outcome);
      }
    }

    Promise.resolve()
      .then(function () {
        const tok = token;
        token = null;
        return deliverLicense(record, tok);
      })
      .then(
        function () {
          onOutcome('ok');
        },
        function () {
          onOutcome('failed');
        },
      );

    return { result: result, settled: settled };
  }

  function armTimeoutHold(orderId, attempt, record, d, hasHold) {
    let abandonTimer = null;
    if (hasHold) {
      abandonTimer = setTimeout(
        function () {
          if (delivering.get(orderId) !== attempt) return;
          release(orderId, attempt);
          log({ evt: 'webhook', provider: record.provider, orderId: record.orderId, reason: 'delivery-abandoned' });
          recordEvent({
            event: 'license.delivery_abandoned',
            provider: record.provider,
            orderId: record.orderId,
            tier: record.tier,
            note: 'delivery did not finish in time; the next retry delivers again',
          });
        },
        Math.min(deliveryAbandonMs - deliveryTimeoutMs, MAX_TIMER_MS),
      );
      abandonTimer.unref();
    } else {
      release(orderId, attempt);
    }

    d.settled.then(function (lateOutcome) {
      if (abandonTimer) clearTimeout(abandonTimer);
      try {
        if (lateOutcome === 'ok') {
          if (!issuedFor(record)) {
            commitIssued(record, 'issued from ' + record.provider + ' after a delivery timeout');
            log({
              evt: 'webhook',
              provider: record.provider,
              orderId: record.orderId,
              tier: record.tier,
              issued: true,
              reason: 'late-delivery-succeeded',
            });
          } else {
            log({ evt: 'webhook', provider: record.provider, orderId: record.orderId, reason: 'late-delivery-duplicate' });
            recordEvent({
              event: 'license.delivery_duplicate',
              provider: record.provider,
              orderId: record.orderId,
              tier: record.tier,
              note: 'a late delivery finished after the order was delivered again',
            });
          }
        } else {
          if (issuedFor(record)) {
            log({
              evt: 'webhook',
              provider: record.provider,
              orderId: record.orderId,
              reason: 'late-delivery-failed-already-issued',
            });
          } else {
            log({ evt: 'webhook', provider: record.provider, orderId: record.orderId, reason: 'late-delivery-failed' });
            recordEvent({
              event: 'license.delivery_failed',
              provider: record.provider,
              orderId: record.orderId,
              tier: record.tier,
              note: 'delivery failed after a timeout; provider should retry',
            });
          }
        }
      } catch {
        /* never surface an unhandled rejection from late delivery bookkeeping */
      } finally {
        release(orderId, attempt);
      }
    });
  }

  async function handleWebhook(provider, req, res) {
    if (!PROVIDER_RE.test(provider)) {
      sendJson(res, 400, { error: 'bad provider' });
      return;
    }

    const adapter = resolveAdapter(provider);
    if (!adapter) {
      sendJson(res, 404, { error: 'unknown provider' });
      return;
    }

    const secret = secretForProvider(provider);
    if (!secret) {
      // Misconfiguration, not the caller's fault — but never mint without a secret.
      log({ evt: 'webhook', provider: provider, status: 500, reason: 'no-secret-configured' });
      sendJson(res, 500, { error: 'issuer misconfigured' });
      return;
    }

    // 1) EXACT raw bytes — verified before anything parses them.
    let rawBody;
    try {
      rawBody = await readRawBody(req, MAX_BODY_BYTES);
    } catch (e) {
      if (e && e.code === 'TOO_LARGE') {
        sendJson(res, 413, { error: 'payload too large' });
        return;
      }
      sendJson(res, 400, { error: 'bad request' });
      return;
    }

    // 2) Authenticity check. node lowercases header keys already.
    let v;
    try {
      v = adapter.verifyWebhook(rawBody, req.headers, secret);
    } catch (e) {
      v = { ok: false, reason: 'verify-threw' };
    }
    if (!v || v.ok !== true) {
      // Do NOT log the reason at info if it might echo secret material; adapters
      // return only coarse reasons, so this is safe and useful.
      log({ evt: 'webhook', provider: provider, status: 401, reason: (v && v.reason) || 'unverified' });
      recordEvent({ event: 'webhook.rejected', provider: provider, note: (v && v.reason) || 'unverified' });
      sendJson(res, 401, { error: 'signature verification failed' });
      return; // 401 and absolutely nothing else.
    }

    // 3) Parse the business event (only now that it's authentic).
    let event;
    try {
      event = adapter.parseEvent(rawBody, req.headers);
    } catch (e) {
      event = null;
    }
    if (!event || typeof event !== 'object') {
      sendJson(res, 400, { error: 'unparseable event' });
      return;
    }

    // 3b) The money first: a payment or refund goes into the invoice ledger before anything else can fail,
    // also when its product maps to nothing. The ledger ignores a repeat. If the line cannot be written the
    // provider gets an error and sends the event again; no license is minted for money nobody recorded.
    let paymentLine = null;
    if (invoices) {
      try {
        const inv = invoices.record(provider, event, planForProduct(event.product));
        if (inv && inv.line && inv.line.kind === 'payment') paymentLine = inv.line;
        if (inv && inv.recorded && inv.line.flags.length) {
          log({ evt: 'invoice', provider: provider, orderId: inv.line.orderId, flags: inv.line.flags });
          recordEvent({
            event: 'invoice.flagged',
            provider: provider,
            orderId: inv.line.orderId,
            note: inv.line.kind + ': ' + inv.line.flags.join(', '),
          });
        }
      } catch (e) {
        log({ evt: 'webhook', provider: provider, status: 500, reason: 'invoice-not-recorded' });
        recordEvent({ event: 'invoice.failed', provider: provider, note: 'the invoice line was not written' });
        sendJson(res, 500, { error: 'invoice ledger unavailable' });
        return;
      }
    }

    if (event.type !== 'purchase') {
      // Refunds/other are acknowledged but mint nothing here (refund handling is
      // a separate concern). Ack so the PSP stops retrying.
      log({ evt: 'webhook', provider: provider, status: 200, type: event.type, issued: false });
      recordEvent({ event: 'webhook.other', provider: provider, note: event.type || 'other' });
      sendJson(res, 200, { issued: false, type: event.type || 'other' });
      return;
    }

    const orderId = event.orderId;
    if (!orderId || typeof orderId !== 'string') {
      sendJson(res, 400, { error: 'missing orderId' });
      return;
    }

    // 4) Idempotency: a replay of the same orderId, or another event of the same payment, must NOT mint again.
    // A webhook for an order whose delivery runs now answers 503 (retryable).
    // No await may sit between this check and delivering.set() below.
    const sale = { orderId: orderId, provider: provider, paymentIds: paymentIdsOf(event) };
    if (isDelivering(sale)) {
      log({ evt: 'webhook', provider: provider, status: 503, orderId: orderId, reason: 'delivery-in-progress' });
      sendJson(res, 503, { error: 'delivery in progress' });
      return;
    }
    const existing = issuedFor(sale);
    if (existing) {
      log({
        evt: 'webhook',
        provider: provider,
        status: 200,
        orderId: orderId,
        tier: existing.tier,
        issued: true,
        idempotent: true,
      });
      recordEvent({
        event: 'webhook.duplicate',
        provider: provider,
        orderId: orderId,
        tier: existing.tier,
        note: existing.orderId === orderId ? 'already issued' : 'already issued as order ' + existing.orderId,
      });
      sendJson(res, 200, { issued: true, tier: existing.tier, idempotent: true });
      return;
    }

    // 5) product -> tier. The mapper may return a bare tier string (test stubs)
    // or a { tier, months } record (config.js). months (when a positive number)
    // drives the expiry; otherwise expiryFor(tier) decides (perpetual by default).
    const mapped = productToTier(event.product);
    const tier = mapped && typeof mapped === 'object' ? mapped.tier : mapped;
    if (!tier) {
      // The product id is NOT a secret (it is a public catalogue id), and naming
      // it is what makes this actionable: the operator can paste it straight
      // into issuer.config.json. Bounded so a hostile id cannot bloat the log.
      const product = String(event.product == null ? '' : event.product).slice(0, 200);
      log({ evt: 'webhook', provider: provider, status: 422, orderId: orderId, reason: 'unmapped-product' });
      recordEvent({
        event: 'webhook.unmapped',
        provider: provider,
        orderId: orderId,
        note: 'product not mapped to a tier: ' + product,
      });
      sendJson(res, 422, { error: 'product not mapped to a tier' });
      return;
    }
    const months = mapped && typeof mapped === 'object' ? mapped.months : undefined;

    // 5b) The money decides whether the license goes out by itself. A held order is not an error of the provider,
    // so it gets 200 and does not retry; the operator finds it as license.held and settles it by hand. Nothing
    // enters the dedupe ledger: a notice sent again is judged again.
    const held = holdReason(provider, event, event.money ? planForProduct(event.product) : null, paymentLine);
    if (held) {
      log({ evt: 'webhook', provider: provider, status: 200, orderId: orderId, issued: false, held: held });
      recordEvent({
        event: 'license.held',
        provider: provider,
        orderId: orderId,
        email: event.email == null ? '' : String(event.email),
        tier: tier,
        note: held + ': no license was sent; refund the buyer or issue one from the admin panel',
      });
      sendJson(res, 200, { issued: false, held: true });
      return;
    }

    // 6) MINT exactly once. The token is handed straight to delivery and never
    // stored in the ledger or logged.
    const issuedAt = now();
    const expiry = typeof months === 'number' && months > 0 ? addMonths(issuedAt, months) : expiryFor(tier);
    const payload = {
      tier: tier,
      email: event.email == null ? '' : String(event.email),
      issued: issuedAt,
      expiry: expiry,
    };
    if (mapped && typeof mapped === 'object' && mapped.seats != null) payload.seats = mapped.seats;

    let token;
    try {
      token = signLicense(payload);
    } catch (e) {
      // Never include the payload/secret in the error surface.
      log({ evt: 'webhook', provider: provider, status: 500, orderId: orderId, reason: 'sign-failed' });
      sendJson(res, 500, { error: 'minting failed' });
      return;
    }

    const record = Object.assign({ tier: tier, email: payload.email, issuedAt: issuedAt }, sale);
    const attempt = { sale: sale };
    delivering.set(orderId, attempt);
    const hasHold = deliveryAbandonMs > deliveryTimeoutMs;
    let outcome;
    let holdArmed = false;
    try {
      const d = startDelivery(record, token);
      token = null; // drop the reference promptly.
      outcome = await d.result;
      if (outcome === 'timeout') {
        armTimeoutHold(orderId, attempt, record, d, hasHold);
        holdArmed = hasHold;
      }
    } finally {
      token = null;
      if (!holdArmed) {
        release(orderId, attempt);
      }
    }

    if (outcome === 'timeout') {
      log({ evt: 'webhook', provider: provider, status: 502, orderId: orderId, reason: 'delivery-timeout' });
      recordEvent({
        event: 'license.delivery_late',
        provider: provider,
        orderId: orderId,
        tier: tier,
        note: hasHold
          ? 'delivery timed out; order held until the delivery finishes'
          : 'delivery timed out; order released at timeout',
      });
      sendJson(res, 502, { error: 'delivery failed' });
      return;
    }

    if (outcome !== 'ok') {
      const alreadyIssued = issuedFor(sale);
      if (alreadyIssued) {
        log({
          evt: 'webhook',
          provider: provider,
          status: 200,
          orderId: orderId,
          tier: alreadyIssued.tier,
          issued: true,
          idempotent: true,
          reason: 'delivery-failed-already-issued',
        });
        sendJson(res, 200, { issued: true, tier: alreadyIssued.tier, idempotent: true });
        return;
      }
      log({ evt: 'webhook', provider: provider, status: 502, orderId: orderId, reason: 'delivery-failed' });
      recordEvent({
        event: 'license.delivery_failed',
        provider: provider,
        orderId: orderId,
        tier: tier,
        note: 'delivery failed; provider should retry',
      });
      sendJson(res, 502, { error: 'delivery failed' });
      return;
    }

    if (issuedFor(sale)) {
      log({
        evt: 'webhook',
        provider: provider,
        status: 200,
        orderId: orderId,
        tier: tier,
        issued: true,
        reason: 'late-delivery-duplicate',
      });
      recordEvent({
        event: 'license.delivery_duplicate',
        provider: provider,
        orderId: orderId,
        tier: tier,
        note: 'a late delivery finished after the order was delivered again',
      });
    } else {
      commitIssued(record, 'issued from ' + provider);
      log({ evt: 'webhook', provider: provider, status: 200, orderId: orderId, tier: tier, issued: true });
    }
    sendJson(res, 200, { issued: true, tier: tier });
  }

  const handler = function (req, res) {
    let parsed;
    try {
      parsed = new URL(req.url, 'http://localhost');
    } catch (e) {
      sendJson(res, 400, { error: 'bad url' });
      return;
    }
    const pathname = parsed.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // The admin panel (issuer/admin.js) owns everything under /admin.
    if (admin && (pathname === '/admin' || pathname.startsWith('/admin/'))) {
      admin(req, res);
      return;
    }

    const m = /^\/webhook\/([^/]+)\/?$/.exec(pathname);
    if (m) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      // decodeURIComponent so an encoded provider still validates against the RE
      // (and traversal attempts fail the strict charset check).
      let provider;
      try {
        provider = decodeURIComponent(m[1]);
      } catch (e) {
        sendJson(res, 400, { error: 'bad provider' });
        return;
      }
      handleWebhook(provider, req, res).catch(function () {
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      });
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  };

  const server = http.createServer(handler);
  return { server: server, handler: handler, ledger: ledger, secretEnvName: secretEnvName };
}

// configReadiness() -> { ready, pendingProducts } for the config in effect.
// "ready" means every product slot carries a REAL provider product id, so a
// purchase can actually be mapped to a tier. While slots are still the
// REPLACE_ placeholders the issuer is not ready to sell, and it says so.
function configReadiness() {
  try {
    const pending = cfgMod().pendingProducts(cfgData());
    const plans = cfgMod().pendingPlans(cfgData());
    return { ready: cfgMod().configIsReady(cfgData()), pendingProducts: pending, pendingPlans: plans };
  } catch (e) {
    // A broken config surfaces loudly on first use (validateConfig throws) —
    // here we just report "not ready" rather than crashing the boot.
    return { ready: false, pendingProducts: [], pendingPlans: [] };
  }
}

// ---- production bootstrap ----------------------------------------------------
function start(deps) {
  deps = deps || {};
  const port = Number(deps.port || process.env.PORT || 8787);
  const host = deps.host || process.env.HOST || DEFAULT_HOST;
  const ledgerFile = deps.ledgerFile || path.join(__dirname, 'state', 'ledger.json');
  // The event log and the admin panel are part of the default runtime: the log
  // records what each webhook did (never a token), and the panel is the
  // operator's view of it. The panel fails CLOSED — with no
  // KEYFLIP_ISSUER_ADMIN_TOKEN set it answers 503 and does nothing.
  const events =
    deps.events ||
    new (require('./store').EventLog)({
      file: deps.eventLogFile || path.join(__dirname, 'state', 'events.jsonl'),
    });
  const admin =
    deps.admin ||
    require('./admin').createAdmin({
      events: events,
      storeFile: deps.storeFile || path.join(__dirname, 'state', 'licenses.json'),
      eventLogFile: deps.eventLogFile || path.join(__dirname, 'state', 'events.jsonl'),
    }).handler;
  const invoices =
    deps.invoices ||
    new (require('./invoices').InvoiceLedger)({
      file: deps.invoiceFile || path.join(__dirname, 'state', 'invoices.jsonl'),
    });
  const issuer = createIssuer(
    Object.assign({}, deps, {
      invoices: invoices,
      ledgerFile: ledgerFile,
      events: events,
      admin: admin,
    }),
  );
  issuer.server.listen(port, host, function () {
    // No secrets here — just where we're listening.
    process.stdout.write(JSON.stringify({ evt: 'listen', host: host, port: port }) + '\n');
    // If the config still carries REPLACE_ product slots, the owner has not
    // pasted the real PSP product ids yet: a real purchase would NOT map to a
    // tier and no license would be minted. Say so at boot rather than letting
    // a paying customer hit a silent no-op.
    const readiness = configReadiness();
    if (!readiness.ready) {
      process.stdout.write(
        JSON.stringify({
          evt: 'config',
          ready: false,
          pendingProducts: readiness.pendingProducts,
          pendingPlans: readiness.pendingPlans,
          note: 'replace every REPLACE_ product id in issuer.config.json with the real PSP product id, and every null price and rate with a decided number, before selling',
        }) + '\n',
      );
    }
  });
  return issuer;
}

module.exports = {
  createIssuer: createIssuer,
  start: start,
  secretEnvName: secretEnvName,
  configReadiness: configReadiness,
  MAX_BODY_BYTES: MAX_BODY_BYTES,
};

// Run directly: `node issuer/server.js`.
if (require.main === module) {
  start();
}
