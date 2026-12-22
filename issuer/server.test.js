'use strict';
// ISSUER / server.test.js — zero-dep (node:test + node:assert) coverage for the
// webhook->mint router in server.js.
//
// What it proves:
//   * GET /health -> 200 {ok:true}.
//   * POST /webhook/:provider with a BAD signature -> 401 and NO license minted.
//   * POST with a GOOD signature (a real HMAC computed here) -> 200 {issued:true}
//     and exactly one mint.
//   * A REPLAY of the same orderId -> 200 but NOT minted a second time.
//   * CRYPTO ROUND-TRIP: the token our injected signer produces (built to the
//     license.js contract byte-for-byte) verifies GREEN in src/license.js when
//     that module's public key is set to our throwaway keypair's public key.
//
// Isolation: the router is driven with STUB dependencies (a fake HMAC adapter, a
// tiny product->tier map, and a throwaway Ed25519 signer). No real provider
// crypto, no real issuer private key, no disk secrets.

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { createIssuer, configReadiness } = require('./server');
const { EventLog } = require('./store');
const license = require('../src/license');
const stripeAdapter = require('./adapters/stripe');

// ---- crypto contract helpers (mirror src/license.js EXACTLY) -----------------
function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

// canonicalPayload — same fixed key order + coercion as license.js.
function canonicalPayload(p) {
  return JSON.stringify({
    email: p.email == null ? '' : String(p.email),
    expiry: p.expiry == null ? null : String(p.expiry),
    issued: p.issued == null ? '' : String(p.issued),
    tier: p.tier == null ? '' : String(p.tier),
  });
}

// Mint a token independently of license.js (crypto.sign(null,...) = Ed25519 pure)
// so the round-trip is a genuine cross-check, not license.js verifying its own
// helper.
function signToContract(privKey, payload) {
  const canonical = canonicalPayload(payload);
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), privKey);
  return b64u(Buffer.from(canonical, 'utf8')) + '.' + b64u(sig);
}

// A throwaway keypair. Public key is the single-line base64 SPKI DER that a
// maintainer would paste into license.js PUBKEY_B64.
function makeKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { publicKey, privateKey, spkiB64 };
}

// ---- a stub provider adapter (HMAC-SHA256 over the raw body) ------------------
// Matches the shared adapter interface: verifyWebhook + parseEvent, timing-safe.
function makeHmacAdapter() {
  return {
    id: 'stub',
    verifyWebhook: function (rawBody, headers, secret) {
      const sig = headers['x-stub-signature'];
      if (typeof sig !== 'string') return { ok: false, reason: 'missing-sig' };
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      const a = Buffer.from(sig, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length !== b.length) return { ok: false, reason: 'bad-sig' };
      if (!crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad-sig' };
      return { ok: true };
    },
    parseEvent: function (rawBody /*, headers */) {
      const o = JSON.parse(rawBody.toString('utf8'));
      return { type: o.type, email: o.email, product: o.product, orderId: o.orderId, raw: o };
    },
  };
}

// ---- harness: build an issuer with injected stubs + a live server ------------
function buildHarness(overrides) {
  overrides = overrides || {};
  const kp = overrides.kp || makeKeypair();
  const secret = overrides.secret || 'whsec_test_' + crypto.randomBytes(6).toString('hex');
  const state = { mintCount: 0, lastToken: null, lastPayload: null };

  const issuer = createIssuer(
    Object.assign(
      {
        resolveAdapter: function () {
          return makeHmacAdapter();
        },
        secretForProvider: function () {
          return secret;
        },
        productToTier: function (product) {
          return { 'plan-pro': 'pro', 'plan-team': 'team' }[product] || null;
        },
        signLicense: function (payload) {
          state.mintCount++;
          state.lastPayload = payload;
          const token = signToContract(kp.privateKey, payload);
          state.lastToken = token;
          return token;
        },
        log: function () {
          /* silence */
        },
        ledgerFile: overrides.ledgerFile || null,
      },
      overrides.deps || {},
    ),
  );

  return { issuer: issuer, secret: secret, state: state, kp: kp };
}

function listen(server) {
  return new Promise(function (resolve) {
    server.listen(0, '127.0.0.1', function () {
      resolve(server.address().port);
    });
  });
}

function request(port, method, urlPath, body, headers) {
  return new Promise(function (resolve, reject) {
    const data = body == null ? null : Buffer.from(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: port,
        method: method,
        path: urlPath,
        headers: Object.assign(data ? { 'content-length': data.length } : {}, headers || {}),
      },
      function (res) {
        const chunks = [];
        res.on('data', function (c) {
          chunks.push(c);
        });
        res.on('end', function () {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch (e) {
            /* leave null */
          }
          resolve({ status: res.statusCode, json: json, raw: raw });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function hmacHex(secret, raw) {
  return crypto.createHmac('sha256', secret).update(Buffer.from(raw)).digest('hex');
}

// Stripe-Signature over the raw body, timestamped at "now" so the adapter's
// default 300s replay window accepts it (the server does not inject opts.now).
function stripeSignature(secret, raw) {
  const t = String(Math.floor(Date.now() / 1000));
  const signedPayload = Buffer.concat([Buffer.from(t + '.', 'utf8'), Buffer.from(raw)]);
  const v1 = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  return 't=' + t + ',v1=' + v1;
}

// -----------------------------------------------------------------------------

test('GET /health -> 200 {ok:true}', async function (t) {
  const h = buildHarness();
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const res = await request(port, 'GET', '/health');
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json, { ok: true });
});

test('POST with a BAD signature -> 401 and nothing minted', async function (t) {
  const h = buildHarness();
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const body = JSON.stringify({ type: 'purchase', email: 'a@b.co', product: 'plan-pro', orderId: 'ord_bad_1' });
  const res = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': 'deadbeef' });

  assert.strictEqual(res.status, 401);
  assert.strictEqual(h.state.mintCount, 0, 'a bad signature must never mint');
  assert.ok(!h.issuer.ledger.has('ord_bad_1'), 'ledger must not record a rejected webhook');
});

test('POST with a GOOD signature -> 200 {issued:true, tier} and minted once', async function (t) {
  const h = buildHarness();
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const body = JSON.stringify({ type: 'purchase', email: 'buyer@x.io', product: 'plan-pro', orderId: 'ord_good_1' });
  const sig = hmacHex(h.secret, body);
  const res = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });

  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json, { issued: true, tier: 'pro' });
  assert.strictEqual(h.state.mintCount, 1);
  assert.strictEqual(res.raw.indexOf(h.state.lastToken), -1, 'the HTTP response must NOT leak the token');
});

test('REPLAY of the same orderId -> 200 but not minted twice', async function (t) {
  const h = buildHarness();
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const body = JSON.stringify({ type: 'purchase', email: 'buyer@x.io', product: 'plan-team', orderId: 'ord_replay_1' });
  const sig = hmacHex(h.secret, body);

  const first = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.json.issued, true);
  assert.strictEqual(first.json.tier, 'team');

  const second = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(second.status, 200);
  assert.strictEqual(second.json.issued, true, 'a replay still reports issued (already have a license)');
  assert.strictEqual(second.json.idempotent, true);

  assert.strictEqual(h.state.mintCount, 1, 'a replayed webhook must not double-issue');
});

test('CRYPTO ROUND-TRIP: a minted token verifies green in src/license.js', async function (t) {
  const h = buildHarness();
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    license.setPublicKey(license.PUBKEY_B64); // restore the shipped release key for other tests
  });

  const body = JSON.stringify({ type: 'purchase', email: 'roundtrip@x.io', product: 'plan-pro', orderId: 'ord_rt_1' });
  const sig = hmacHex(h.secret, body);
  const res = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(res.status, 200);

  // Point license.js at OUR throwaway public key, then verify the token the
  // issuer just minted (captured via the injected signer).
  license.setPublicKey(h.kp.spkiB64);
  const token = h.state.lastToken;
  assert.ok(token, 'signer should have produced a token');

  const v = license.verify(token);
  assert.strictEqual(v.valid, true, 'issuer-minted token must verify valid in license.js: ' + v.reason);
  assert.strictEqual(v.tier, 'pro');
  assert.strictEqual(v.email, 'roundtrip@x.io');
});

test('unknown provider -> 404 and no mint', async function (t) {
  const h = buildHarness({
    deps: {
      resolveAdapter: function () {
        return null;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const body = JSON.stringify({ type: 'purchase', product: 'plan-pro', orderId: 'ord_x' });
  const res = await request(port, 'POST', '/webhook/nope', body, { 'x-stub-signature': 'x' });
  assert.strictEqual(res.status, 404);
  assert.strictEqual(h.state.mintCount, 0);
});

test('a path-traversal provider name is rejected (400) before any adapter load', async function (t) {
  // resolveAdapter throws if reached — proves the router rejects on charset first.
  const h = buildHarness({
    deps: {
      resolveAdapter: function () {
        throw new Error('resolveAdapter must not be called');
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const res = await request(port, 'POST', '/webhook/..%2F..%2Fetc', '{}', { 'x-stub-signature': 'x' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(h.state.mintCount, 0);
});

test('non-purchase event is acknowledged without minting', async function (t) {
  const h = buildHarness();
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const body = JSON.stringify({ type: 'refund', product: 'plan-pro', orderId: 'ord_refund_1' });
  const sig = hmacHex(h.secret, body);
  const res = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.issued, false);
  assert.strictEqual(h.state.mintCount, 0);
});

test('an unmapped product is refused, and the event log NAMES the product id', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-unmapped-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const h = buildHarness({ deps: { events: events } });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const body = JSON.stringify({
    type: 'purchase',
    email: 'p@x.io',
    product: 'plan-mystery',
    orderId: 'ord_unmapped_1',
  });
  const sig = hmacHex(h.secret, body);
  const res = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(res.status, 422);
  assert.strictEqual(h.state.mintCount, 0, 'an unmapped product must never mint');

  // The note must NAME the product: that is what lets the operator paste the
  // right id into issuer.config.json instead of guessing.
  const ev = events.recent(10).filter(function (e) {
    return e.event === 'webhook.unmapped';
  })[0];
  assert.ok(ev, 'an unmapped event must be recorded');
  assert.ok(ev.note.indexOf('plan-mystery') !== -1, 'the note must name the product id: ' + ev.note);
});

test('configReadiness: the shipped config reports the unfilled product slots', function () {
  const r = configReadiness();
  assert.strictEqual(r.ready, false, 'the shipped config still has REPLACE_ slots');
  assert.ok(Array.isArray(r.pendingProducts));
  assert.ok(r.pendingProducts.length > 0);
  r.pendingProducts.forEach(function (id) {
    assert.ok(id.indexOf('REPLACE_') === 0, id + ' should be a placeholder');
  });
});

test('ledger.json persists metadata (not the token) and dedups across restart', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-ledger-'));
  const ledgerFile = path.join(dir, 'ledger.json');
  t.after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const kp = makeKeypair();
  const sharedSecret = 'whsec_persist_' + crypto.randomBytes(6).toString('hex');
  const h1 = buildHarness({ kp: kp, secret: sharedSecret, ledgerFile: ledgerFile });
  const port1 = await listen(h1.issuer.server);

  const body = JSON.stringify({ type: 'purchase', email: 'p@x.io', product: 'plan-pro', orderId: 'ord_persist_1' });
  const sig = hmacHex(h1.secret, body);
  const r1 = await request(port1, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(h1.state.mintCount, 1);
  h1.issuer.server.close();

  // The persisted file must exist and must NOT contain the minted token.
  const onDisk = fs.readFileSync(ledgerFile, 'utf8');
  assert.ok(onDisk.indexOf('ord_persist_1') !== -1, 'orderId should be persisted');
  assert.strictEqual(onDisk.indexOf(h1.state.lastToken), -1, 'ledger file must never contain the token');

  // A fresh issuer sharing the same file must refuse to re-mint the same order.
  const h2 = buildHarness({ kp: kp, secret: sharedSecret, ledgerFile: ledgerFile });
  const port2 = await listen(h2.issuer.server);
  t.after(function () {
    h2.issuer.server.close();
  });
  const r2 = await request(port2, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
  assert.strictEqual(r2.status, 200);
  assert.strictEqual(r2.json.idempotent, true);
  assert.strictEqual(h2.state.mintCount, 0, 'a restart must not re-mint a persisted order');
});

test('unpaid Stripe checkout.session.completed answers 200, leaves the ledger empty, and does not deliver', async function (t) {
  const delivered = { n: 0 };
  const h = buildHarness({
    deps: {
      resolveAdapter: function () {
        return stripeAdapter;
      },
      deliverLicense: function () {
        delivered.n++;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const body = JSON.stringify({
    id: 'evt_unpaid',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_unpaid_1',
        payment_status: 'unpaid',
        customer_details: { email: 'buyer@x.io' },
        metadata: { product: 'plan-pro' },
      },
    },
  });
  const res = await request(port, 'POST', '/webhook/stripe', body, {
    'stripe-signature': stripeSignature(h.secret, body),
  });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.issued, false);
  assert.strictEqual(res.json.type, 'other');
  assert.strictEqual(h.state.mintCount, 0, 'an unpaid session must not mint');
  assert.strictEqual(h.issuer.ledger.size, 0);
  assert.ok(!h.issuer.ledger.has('cs_unpaid_1'), 'an unpaid session must not enter the ledger');
  assert.strictEqual(delivered.n, 0, 'delivery must not be called for an unpaid session');
});

test('paid checkout.session.completed then async_payment_succeeded for the same session issues once', async function (t) {
  const delivered = { n: 0 };
  const h = buildHarness({
    deps: {
      resolveAdapter: function () {
        return stripeAdapter;
      },
      deliverLicense: function () {
        delivered.n++;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const session = {
    id: 'cs_once_1',
    payment_status: 'paid',
    customer_details: { email: 'buyer@x.io' },
    metadata: { product: 'plan-pro' },
  };
  const completed = JSON.stringify({
    id: 'evt_completed_paid',
    type: 'checkout.session.completed',
    data: { object: session },
  });
  const asyncPaid = JSON.stringify({
    id: 'evt_async_paid',
    type: 'checkout.session.async_payment_succeeded',
    data: { object: session },
  });

  const first = await request(port, 'POST', '/webhook/stripe', completed, {
    'stripe-signature': stripeSignature(h.secret, completed),
  });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.json.issued, true);
  assert.strictEqual(first.json.tier, 'pro');

  const second = await request(port, 'POST', '/webhook/stripe', asyncPaid, {
    'stripe-signature': stripeSignature(h.secret, asyncPaid),
  });
  assert.strictEqual(second.status, 200);
  assert.strictEqual(second.json.issued, true);
  assert.strictEqual(second.json.idempotent, true);

  assert.strictEqual(h.state.mintCount, 1, 'a paid session that also sends async success must mint once');
  assert.strictEqual(h.issuer.ledger.size, 1);
  assert.ok(h.issuer.ledger.has('cs_once_1'));
  assert.strictEqual(delivered.n, 1, 'delivery runs on the first issue only');
});

// ---- delivery must succeed before an order is recorded (FAB-943) -------------

function purchaseBody(orderId) {
  return JSON.stringify({ type: 'purchase', email: 'buyer@x.io', product: 'plan-pro', orderId: orderId });
}

function purchase(h, port, orderId) {
  const body = purchaseBody(orderId);
  return request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': hmacHex(h.secret, body) });
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

test('a delivery that throws answers 502 and the retry issues', async function (t) {
  const calls = { n: 0 };
  const h = buildHarness({
    deps: {
      deliverLicense: function () {
        calls.n++;
        if (calls.n === 1) throw new Error('FAKE delivery down');
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const first = await purchase(h, port, 'ord_deliv_throw');
  assert.strictEqual(first.status, 502);
  assert.deepStrictEqual(first.json, { error: 'delivery failed' });
  assert.strictEqual(h.issuer.ledger.has('ord_deliv_throw'), false, 'a failed delivery must not enter the ledger');

  const second = await purchase(h, port, 'ord_deliv_throw');
  assert.strictEqual(second.status, 200);
  assert.deepStrictEqual(second.json, { issued: true, tier: 'pro' });
  assert.strictEqual(calls.n, 2);
  assert.strictEqual(h.state.mintCount, 2);

  const third = await purchase(h, port, 'ord_deliv_throw');
  assert.strictEqual(third.status, 200);
  assert.strictEqual(third.json.idempotent, true);
  assert.strictEqual(calls.n, 2, 'a delivered order is not delivered again');
});

test('a delivery that rejects behaves like a throw', async function (t) {
  const h = buildHarness({
    deps: {
      deliverLicense: function () {
        return Promise.reject(new Error('FAKE smtp down'));
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const res = await purchase(h, port, 'ord_deliv_reject');
  assert.strictEqual(res.status, 502);
  assert.deepStrictEqual(res.json, { error: 'delivery failed' });
  assert.strictEqual(h.issuer.ledger.has('ord_deliv_reject'), false);
});

test('a delivery that never finishes times out to 502', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-deliv-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const logs = [];
  const tokens = [];
  const state = { mode: 'hang' };
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 50,
      deliveryAbandonMs: 150,
      events: events,
      log: function (obj) {
        logs.push(obj);
      },
      deliverLicense: function (record, token) {
        tokens.push(token);
        if (state.mode === 'hang') return new Promise(function () {});
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_deliv_hang');
  assert.strictEqual(first.status, 502);
  assert.deepStrictEqual(first.json, { error: 'delivery failed' });
  assert.strictEqual(h.issuer.ledger.size, 0);

  const second = await purchase(h, port, 'ord_deliv_hang');
  assert.strictEqual(second.status, 503);
  assert.deepStrictEqual(second.json, { error: 'delivery in progress' });
  assert.strictEqual(h.state.mintCount, 1);

  await sleep(200);
  state.mode = 'ok';
  const third = await purchase(h, port, 'ord_deliv_hang');
  assert.strictEqual(third.status, 200);
  assert.deepStrictEqual(third.json, { issued: true, tier: 'pro' });
  assert.strictEqual(h.state.mintCount, 2);

  const recent = events.recent(20);
  const abandoned = recent.filter(function (e) {
    return e.event === 'license.delivery_abandoned' && e.orderId === 'ord_deliv_hang';
  });
  assert.strictEqual(abandoned.length, 1, 'one license.delivery_abandoned event');
  assert.strictEqual(abandoned[0].note, 'delivery did not finish in time; the next retry delivers again');

  const surfaces = [JSON.stringify(logs), JSON.stringify(recent)];
  assert.ok(tokens.length >= 1, 'at least one token was minted');
  tokens.forEach(function (tok) {
    surfaces.forEach(function (text) {
      assert.strictEqual(text.indexOf(tok), -1, 'no log or event may hold a token');
      assert.strictEqual(text.indexOf('FAKE'), -1, 'no log or event may hold FAKE error text');
    });
  });
});

test('a late rejection after the timeout is silent', async function (t) {
  const logs = [];
  const unhandled = [];
  const onUnhandled = function (reason) {
    unhandled.push(reason);
  };
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 20,
      log: function (obj) {
        logs.push(obj);
      },
      deliverLicense: function (record, token) {
        return new Promise(function (resolve, reject) {
          setTimeout(function () {
            reject(new Error('FAKE ' + token));
          }, 100);
        });
      },
    },
  });
  process.on('unhandledRejection', onUnhandled);
  const port = await listen(h.issuer.server);
  t.after(function () {
    process.removeListener('unhandledRejection', onUnhandled);
    h.issuer.server.close();
  });

  const res = await purchase(h, port, 'ord_deliv_late');
  assert.strictEqual(res.status, 502);
  await sleep(250);
  assert.strictEqual(unhandled.length, 0, 'a late rejection must be handled');
  const logText = JSON.stringify(logs);
  assert.ok(h.state.lastToken, 'a token was minted');
  assert.strictEqual(logText.indexOf(h.state.lastToken), -1, 'the log must not hold the token');
  assert.strictEqual(logText.indexOf('FAKE '), -1, 'the log must not hold the delivery error');
});

test('the ledger file never holds a failed order', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-deliv-'));
  const ledgerFile = path.join(dir, 'ledger.json');
  t.after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const h1 = buildHarness({
    ledgerFile: ledgerFile,
    deps: {
      deliverLicense: function () {
        throw new Error('FAKE delivery down');
      },
    },
  });
  const port1 = await listen(h1.issuer.server);
  t.after(function () {
    h1.issuer.server.close();
  });

  const r1 = await purchase(h1, port1, 'ord_deliv_file');
  assert.strictEqual(r1.status, 502);
  if (fs.existsSync(ledgerFile)) {
    const rows = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    assert.ok(
      !rows.some(function (r) {
        return r.orderId === 'ord_deliv_file';
      }),
      'a failed order must not be persisted',
    );
  }

  const h2 = buildHarness({ ledgerFile: ledgerFile });
  const port2 = await listen(h2.issuer.server);
  t.after(function () {
    h2.issuer.server.close();
  });
  const r2 = await purchase(h2, port2, 'ord_deliv_file');
  assert.strictEqual(r2.status, 200);
  assert.deepStrictEqual(r2.json, { issued: true, tier: 'pro' });
});

test('the failed delivery is named without the token', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-deliv-'));
  const ledgerFile = path.join(dir, 'ledger.json');
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const logs = [];
  const h = buildHarness({
    ledgerFile: ledgerFile,
    deps: {
      events: events,
      log: function (obj) {
        logs.push(obj);
      },
      deliverLicense: function (record, token) {
        throw new Error('FAKE ' + token);
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const res = await purchase(h, port, 'ord_deliv_named');
  assert.strictEqual(res.status, 502);

  const recent = events.recent(10);
  const failed = recent.filter(function (e) {
    return e.event === 'license.delivery_failed' && e.orderId === 'ord_deliv_named';
  });
  assert.strictEqual(failed.length, 1, 'one license.delivery_failed row');
  assert.strictEqual(
    recent.filter(function (e) {
      return e.event === 'license.issued';
    }).length,
    0,
    'no license.issued row for a failed delivery',
  );

  assert.ok(h.state.lastToken, 'a token was minted');
  const ledgerText = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8') : '';
  const surfaces = [JSON.stringify(recent), res.raw, JSON.stringify(logs), ledgerText];
  surfaces.forEach(function (text) {
    assert.strictEqual(text.indexOf(h.state.lastToken), -1, 'no surface may hold the token');
    assert.strictEqual(text.indexOf('FAKE '), -1, 'no surface may hold the delivery error');
  });
});

test('a second webhook while delivery runs answers 503', async function (t) {
  const calls = { n: 0 };
  let release;
  const gate = new Promise(function (resolve) {
    release = resolve;
  });
  let signalCalled;
  const called = new Promise(function (resolve) {
    signalCalled = resolve;
  });
  const h = buildHarness({
    deps: {
      deliverLicense: function () {
        calls.n++;
        signalCalled();
        return gate;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const p1 = purchase(h, port, 'ord_deliv_busy');
  await called;
  const second = await purchase(h, port, 'ord_deliv_busy');
  assert.strictEqual(second.status, 503);
  assert.deepStrictEqual(second.json, { error: 'delivery in progress' });
  assert.strictEqual(h.state.mintCount, 1);

  release();
  const first = await p1;
  assert.strictEqual(first.status, 200);
  assert.deepStrictEqual(first.json, { issued: true, tier: 'pro' });

  const third = await purchase(h, port, 'ord_deliv_busy');
  assert.strictEqual(third.status, 200);
  assert.strictEqual(third.json.idempotent, true);
  assert.strictEqual(calls.n, 1);
});

test('the provider hangs up mid-delivery', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-deliv-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  let release;
  const gate = new Promise(function (resolve) {
    release = resolve;
  });
  let signalCalled;
  const called = new Promise(function (resolve) {
    signalCalled = resolve;
  });
  const h = buildHarness({
    deps: {
      events: events,
      deliverLicense: function () {
        signalCalled();
        return gate;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const body = Buffer.from(purchaseBody('ord_deliv_hangup'));
  const req = http.request({
    host: '127.0.0.1',
    port: port,
    method: 'POST',
    path: '/webhook/stub',
    headers: { 'content-length': body.length, 'x-stub-signature': hmacHex(h.secret, body) },
  });
  req.on('error', function () {});
  req.write(body);
  req.end();

  await called;
  req.destroy();
  await sleep(20);
  release();

  let seen = false;
  for (let i = 0; i < 50 && !seen; i++) {
    seen =
      h.issuer.ledger.has('ord_deliv_hangup') &&
      events.recent(10).some(function (e) {
        return e.event === 'license.issued' && e.orderId === 'ord_deliv_hangup';
      });
    if (!seen) await sleep(20);
  }
  assert.ok(seen, 'the delivered order is recorded although the provider hung up');
});

test('a ledger write error after a good delivery still answers 200', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-deliv-'));
  const plainFile = path.join(dir, 'not-a-dir');
  fs.writeFileSync(plainFile, 'x');
  const ledgerFile = path.join(plainFile, 'sub', 'ledger.json');
  const logs = [];
  const h = buildHarness({
    ledgerFile: ledgerFile,
    deps: {
      log: function (obj) {
        logs.push(obj);
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_deliv_nowrite');
  assert.strictEqual(first.status, 200);
  assert.deepStrictEqual(first.json, { issued: true, tier: 'pro' });
  assert.ok(
    logs.some(function (l) {
      return l.reason === 'ledger-not-persisted';
    }),
    'the failed ledger write is logged',
  );

  const replay = await purchase(h, port, 'ord_deliv_nowrite');
  assert.strictEqual(replay.status, 200);
  assert.strictEqual(replay.json.idempotent, true);
});

// ---- late delivery after timeout (FAB-5221) ----------------------------------

test('late delivery success after timeout records order and retry gets idempotent', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-late-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const logs = [];
  const tokens = [];
  let deliveries = 0;
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      events: events,
      log: function (obj) {
        logs.push(obj);
      },
      deliverLicense: function (record, token) {
        deliveries++;
        tokens.push(token);
        return sleep(80);
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_late_ok');
  assert.strictEqual(first.status, 502);
  assert.deepStrictEqual(first.json, { error: 'delivery failed' });

  await sleep(150);
  const retry = await purchase(h, port, 'ord_late_ok');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro', idempotent: true });
  assert.strictEqual(h.state.mintCount, 1);
  assert.strictEqual(deliveries, 1);
  assert.strictEqual(h.issuer.ledger.size, 1);

  const recent = events.recent(20);
  const late = recent.filter(function (e) {
    return e.event === 'license.delivery_late' && e.orderId === 'ord_late_ok';
  });
  const issued = recent.filter(function (e) {
    return e.event === 'license.issued' && e.orderId === 'ord_late_ok';
  });
  assert.strictEqual(late.length, 1);
  assert.strictEqual(late[0].note, 'delivery timed out; order held until the delivery finishes');
  assert.strictEqual(issued.length, 1);
  assert.strictEqual(issued[0].note, 'issued from stub after a delivery timeout');

  const surfaces = [JSON.stringify(logs), JSON.stringify(recent)];
  tokens.forEach(function (tok) {
    surfaces.forEach(function (text) {
      assert.strictEqual(text.indexOf(tok), -1, 'no log or event may hold a token');
      assert.strictEqual(text.indexOf('FAKE'), -1, 'no log or event may hold FAKE error text');
    });
  });
});

test('retry while late delivery still runs answers 503, then idempotent after completion', async function (t) {
  let deliveries = 0;
  let finishDelivery;
  const gate = new Promise(function (resolve) {
    finishDelivery = resolve;
  });
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      deliverLicense: function () {
        deliveries++;
        return gate;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    finishDelivery();
    h.issuer.server.close();
  });

  const first = await purchase(h, port, 'ord_late_hold');
  assert.strictEqual(first.status, 502);

  const held = await purchase(h, port, 'ord_late_hold');
  assert.strictEqual(held.status, 503);
  assert.deepStrictEqual(held.json, { error: 'delivery in progress' });
  assert.strictEqual(h.state.mintCount, 1);
  assert.strictEqual(deliveries, 1);

  finishDelivery();
  await sleep(30);

  const after = await purchase(h, port, 'ord_late_hold');
  assert.strictEqual(after.status, 200);
  assert.deepStrictEqual(after.json, { issued: true, tier: 'pro', idempotent: true });
  assert.strictEqual(h.state.mintCount, 1);
  assert.strictEqual(deliveries, 1);
});

test('late delivery success persists metadata-only ledgerFile and survives restart', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-late-file-'));
  const ledgerFile = path.join(dir, 'ledger.json');
  t.after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const kp = makeKeypair();
  const secret = 'whsec_late_' + crypto.randomBytes(6).toString('hex');
  const h1 = buildHarness({
    kp: kp,
    secret: secret,
    ledgerFile: ledgerFile,
    deps: {
      deliveryTimeoutMs: 30,
      deliverLicense: function () {
        return sleep(80);
      },
    },
  });
  const port1 = await listen(h1.issuer.server);
  t.after(function () {
    h1.issuer.server.close();
  });

  const first = await purchase(h1, port1, 'ord_late_file');
  assert.strictEqual(first.status, 502);
  await sleep(150);

  const raw = fs.readFileSync(ledgerFile, 'utf8');
  const rows = JSON.parse(raw);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['email', 'issuedAt', 'orderId', 'provider', 'tier']);
  assert.strictEqual(rows[0].orderId, 'ord_late_file');
  assert.strictEqual(raw.indexOf(h1.state.lastToken), -1, 'ledgerFile must never hold the token');

  const h2 = buildHarness({ kp: kp, secret: secret, ledgerFile: ledgerFile });
  const port2 = await listen(h2.issuer.server);
  t.after(function () {
    h2.issuer.server.close();
  });
  const retry = await purchase(h2, port2, 'ord_late_file');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro', idempotent: true });
  assert.strictEqual(h2.state.mintCount, 0);
});

test('late delivery rejection frees order for retry and records failure without leaking token', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-late-fail-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const logs = [];
  const tokens = [];
  const unhandled = [];
  const onUnhandled = function (reason) {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  let deliveries = 0;
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      events: events,
      log: function (obj) {
        logs.push(obj);
      },
      deliverLicense: function (record, token) {
        deliveries++;
        tokens.push(token);
        if (deliveries === 1) {
          return sleep(80).then(function () {
            throw new Error('FAKE ' + token);
          });
        }
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    process.removeListener('unhandledRejection', onUnhandled);
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_late_reject');
  assert.strictEqual(first.status, 502);

  await sleep(140);
  assert.strictEqual(unhandled.length, 0);

  const retry = await purchase(h, port, 'ord_late_reject');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro' });
  assert.strictEqual(h.state.mintCount, 2);
  assert.strictEqual(deliveries, 2);

  const recent = events.recent(20);
  const failed = recent.filter(function (e) {
    return (
      e.event === 'license.delivery_failed' &&
      e.orderId === 'ord_late_reject' &&
      e.note === 'delivery failed after a timeout; provider should retry'
    );
  });
  assert.strictEqual(failed.length, 1);

  const surfaces = [JSON.stringify(logs), JSON.stringify(recent)];
  tokens.forEach(function (tok) {
    surfaces.forEach(function (text) {
      assert.strictEqual(text.indexOf(tok), -1, 'no log or event may hold a token');
      assert.strictEqual(text.indexOf('FAKE'), -1, 'no log or event may hold FAKE error text');
    });
  });
});

test('abandon timer subtracts deliveryTimeoutMs from deliveryAbandonMs', async function (t) {
  const state = { mode: 'hang' };
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 100,
      deliveryAbandonMs: 160,
      deliverLicense: function () {
        if (state.mode === 'hang') return new Promise(function () {});
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    h.issuer.server.close();
  });

  const first = await purchase(h, port, 'ord_abandon_sub');
  assert.strictEqual(first.status, 502);

  // Immediately after timeout the order must still be held (proves hold is active, fails on old code).
  const whileHeld = await purchase(h, port, 'ord_abandon_sub');
  assert.strictEqual(whileHeld.status, 503);

  // Remaining hold is 160 - 100 = 60 ms. Sleeping 110 ms is strictly between 60 ms and 160 ms.
  await sleep(110);
  state.mode = 'ok';
  const retry = await purchase(h, port, 'ord_abandon_sub');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro' });
});

test('abandoned delivery that succeeds before any retry enters ledger', async function (t) {
  let deliveries = 0;
  let finishFirst;
  const gate = new Promise(function (resolve) {
    finishFirst = resolve;
  });
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      deliveryAbandonMs: 80,
      deliverLicense: function () {
        deliveries++;
        return gate;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    finishFirst();
    h.issuer.server.close();
  });

  const first = await purchase(h, port, 'ord_abandoned_then_ok');
  assert.strictEqual(first.status, 502);

  await sleep(105);
  assert.strictEqual(h.issuer.ledger.has('ord_abandoned_then_ok'), false);

  finishFirst();
  await sleep(30);
  assert.strictEqual(h.issuer.ledger.has('ord_abandoned_then_ok'), true);

  const retry = await purchase(h, port, 'ord_abandoned_then_ok');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro', idempotent: true });
  assert.strictEqual(h.state.mintCount, 1);
  assert.strictEqual(deliveries, 1);
});

test('abandoned delivery finishing after retry succeeded keeps retry row and logs duplicate', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-late-dup-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const logs = [];
  const tokens = [];
  const unhandled = [];
  const onUnhandled = function (reason) {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  let tick = 0;
  const stamps = ['2026-12-15T10:00:01.000Z', '2026-12-15T10:00:02.000Z'];
  let deliveries = 0;
  let finishFirst;
  const gate = new Promise(function (resolve) {
    finishFirst = resolve;
  });
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      deliveryAbandonMs: 80,
      events: events,
      log: function (obj) {
        logs.push(obj);
      },
      now: function () {
        return stamps[tick++] || '2026-12-15T10:00:99.000Z';
      },
      deliverLicense: function (record, token) {
        deliveries++;
        tokens.push(token);
        if (deliveries === 1) return gate;
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    finishFirst();
    process.removeListener('unhandledRejection', onUnhandled);
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_dup_after_retry');
  assert.strictEqual(first.status, 502);

  await sleep(105);
  const retry = await purchase(h, port, 'ord_dup_after_retry');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro' });

  finishFirst();
  await sleep(30);

  assert.strictEqual(unhandled.length, 0);
  assert.strictEqual(h.issuer.ledger.size, 1);
  assert.strictEqual(h.issuer.ledger.get('ord_dup_after_retry').issuedAt, stamps[1]);

  const recent = events.recent(20);
  const dup = recent.filter(function (e) {
    return e.event === 'license.delivery_duplicate' && e.orderId === 'ord_dup_after_retry';
  });
  const issued = recent.filter(function (e) {
    return e.event === 'license.issued' && e.orderId === 'ord_dup_after_retry';
  });
  assert.strictEqual(dup.length, 1);
  assert.strictEqual(dup[0].note, 'a late delivery finished after the order was delivered again');
  assert.strictEqual(issued.length, 1);

  const surfaces = [JSON.stringify(logs), JSON.stringify(recent)];
  tokens.forEach(function (tok) {
    surfaces.forEach(function (text) {
      assert.strictEqual(text.indexOf(tok), -1, 'no log or event may hold a token');
      assert.strictEqual(text.indexOf('FAKE'), -1, 'no log or event may hold FAKE error text');
    });
  });
});

test('deliveryAbandonMs <= deliveryTimeoutMs disables post-timeout hold', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-nohold-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  let deliveries = 0;
  let finishFirst;
  const gate = new Promise(function (resolve) {
    finishFirst = resolve;
  });
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 50,
      deliveryAbandonMs: 10,
      events: events,
      deliverLicense: function () {
        deliveries++;
        if (deliveries === 1) return gate;
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    finishFirst();
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_no_hold');
  assert.strictEqual(first.status, 502);

  const immediate = await purchase(h, port, 'ord_no_hold');
  assert.strictEqual(immediate.status, 200);
  assert.deepStrictEqual(immediate.json, { issued: true, tier: 'pro' });
  assert.strictEqual(h.state.mintCount, 2);
  assert.strictEqual(deliveries, 2);

  finishFirst();
  await sleep(30);

  const recent = events.recent(20);
  const late = recent.filter(function (e) {
    return e.event === 'license.delivery_late' && e.orderId === 'ord_no_hold';
  });
  const abandoned = recent.filter(function (e) {
    return e.event === 'license.delivery_abandoned' && e.orderId === 'ord_no_hold';
  });
  const dup = recent.filter(function (e) {
    return e.event === 'license.delivery_duplicate' && e.orderId === 'ord_no_hold';
  });
  assert.strictEqual(late.length, 1);
  assert.strictEqual(late[0].note, 'delivery timed out; order released at timeout');
  assert.strictEqual(abandoned.length, 0);
  assert.strictEqual(dup.length, 1);
  assert.strictEqual(h.issuer.ledger.size, 1);
});

test('abandoned first attempt rejecting while retry is in flight does not release retry lock', async function (t) {
  let deliveries = 0;
  let rejectFirst;
  let finishSecond;
  let signalSecondCalled;
  const secondCalled = new Promise(function (resolve) {
    signalSecondCalled = resolve;
  });
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 200,
      deliveryAbandonMs: 240,
      deliverLicense: function () {
        deliveries++;
        if (deliveries === 1) {
          return new Promise(function (resolve, reject) {
            rejectFirst = reject;
          });
        }
        signalSecondCalled();
        return new Promise(function (resolve) {
          finishSecond = resolve;
        });
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    if (finishSecond) finishSecond();
    h.issuer.server.close();
  });

  const first = await purchase(h, port, 'ord_overlap_lock');
  assert.strictEqual(first.status, 502);

  await sleep(80);
  const secondPromise = purchase(h, port, 'ord_overlap_lock');
  await secondCalled;

  // Attempt 1 settles while Attempt 2 is still in flight; Attempt 2 must remain held.
  rejectFirst(new Error('FAKE late reject'));
  await sleep(10);

  const third = await purchase(h, port, 'ord_overlap_lock');
  assert.strictEqual(third.status, 503);
  assert.deepStrictEqual(third.json, { error: 'delivery in progress' });
  assert.strictEqual(h.state.mintCount, 2);

  finishSecond();
  const second = await secondPromise;
  assert.strictEqual(second.status, 200);
  assert.deepStrictEqual(second.json, { issued: true, tier: 'pro' });

  const fourth = await purchase(h, port, 'ord_overlap_lock');
  assert.strictEqual(fourth.status, 200);
  assert.strictEqual(fourth.json.idempotent, true);
  assert.strictEqual(h.state.mintCount, 2);
});

test('abandoned first attempt succeeding while retry is in flight is not overwritten by retry', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-overlap-ok-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  let tick = 0;
  const stamps = ['2026-12-15T11:00:01.000Z', '2026-12-15T11:00:02.000Z'];
  let deliveries = 0;
  let finishFirst;
  let finishSecond;
  let signalSecondCalled;
  const secondCalled = new Promise(function (resolve) {
    signalSecondCalled = resolve;
  });
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 200,
      deliveryAbandonMs: 240,
      events: events,
      now: function () {
        return stamps[tick++] || '2026-12-15T11:00:99.000Z';
      },
      deliverLicense: function () {
        deliveries++;
        if (deliveries === 1) {
          return new Promise(function (resolve) {
            finishFirst = resolve;
          });
        }
        signalSecondCalled();
        return new Promise(function (resolve) {
          finishSecond = resolve;
        });
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    if (finishFirst) finishFirst();
    if (finishSecond) finishSecond();
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_overlap_ok');
  assert.strictEqual(first.status, 502);

  await sleep(80);
  const secondPromise = purchase(h, port, 'ord_overlap_ok');
  await secondCalled;

  finishFirst();
  await sleep(10);
  finishSecond();
  const second = await secondPromise;
  assert.strictEqual(second.status, 200);
  assert.deepStrictEqual(second.json, { issued: true, tier: 'pro' });

  assert.strictEqual(h.issuer.ledger.get('ord_overlap_ok').issuedAt, stamps[0]);
  const recent = events.recent(20);
  const issued = recent.filter(function (e) {
    return e.event === 'license.issued' && e.orderId === 'ord_overlap_ok';
  });
  const dup = recent.filter(function (e) {
    return e.event === 'license.delivery_duplicate' && e.orderId === 'ord_overlap_ok';
  });
  assert.strictEqual(issued.length, 1);
  assert.strictEqual(dup.length, 1);
});

test('abandoned first attempt rejecting after retry already issued emits no delivery_failed event', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-late-fail-issued-'));
  const events = new EventLog({ file: path.join(dir, 'events.jsonl') });
  const unhandled = [];
  const onUnhandled = function (reason) {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  let deliveries = 0;
  let rejectFirst;
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      deliveryAbandonMs: 80,
      events: events,
      deliverLicense: function () {
        deliveries++;
        if (deliveries === 1) {
          return new Promise(function (resolve, reject) {
            rejectFirst = reject;
          });
        }
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    process.removeListener('unhandledRejection', onUnhandled);
    h.issuer.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = await purchase(h, port, 'ord_reject_after_issued');
  assert.strictEqual(first.status, 502);

  await sleep(105);
  const retry = await purchase(h, port, 'ord_reject_after_issued');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro' });

  rejectFirst(new Error('FAKE late reject after issued'));
  await sleep(30);

  assert.strictEqual(unhandled.length, 0);
  assert.strictEqual(h.issuer.ledger.has('ord_reject_after_issued'), true);
  const recent = events.recent(20);
  const failed = recent.filter(function (e) {
    return e.event === 'license.delivery_failed' && e.orderId === 'ord_reject_after_issued';
  });
  assert.strictEqual(failed.length, 0, 'must not tell provider to retry an already-issued order');
});

test('throwing logger during timeout and late settlement still releases order', async function (t) {
  const unhandled = [];
  const onUnhandled = function (reason) {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  let deliveries = 0;
  let rejectFirst;
  const h = buildHarness({
    deps: {
      deliveryTimeoutMs: 30,
      deliveryAbandonMs: 200,
      log: function () {
        throw new Error('log sink down');
      },
      deliverLicense: function () {
        deliveries++;
        if (deliveries === 1) {
          return new Promise(function (resolve, reject) {
            rejectFirst = reject;
          });
        }
        return undefined;
      },
    },
  });
  const port = await listen(h.issuer.server);
  t.after(function () {
    process.removeListener('unhandledRejection', onUnhandled);
    h.issuer.server.close();
  });

  const first = await purchase(h, port, 'ord_throw_log');
  assert.strictEqual(first.status, 502);

  rejectFirst(new Error('FAKE late reject'));
  await sleep(30);
  assert.strictEqual(unhandled.length, 0);

  const retry = await purchase(h, port, 'ord_throw_log');
  assert.strictEqual(retry.status, 200);
  assert.deepStrictEqual(retry.json, { issued: true, tier: 'pro' });
});

test('invalid deliveryAbandonMs values fall back to default 600000 hold', async function (t) {
  const invalidValues = [0, -5, NaN, Infinity, '10'];
  for (let i = 0; i < invalidValues.length; i++) {
    let finish;
    const gate = new Promise(function (resolve) {
      finish = resolve;
    });
    const h = buildHarness({
      deps: {
        deliveryTimeoutMs: 25,
        deliveryAbandonMs: invalidValues[i],
        deliverLicense: function () {
          return gate;
        },
      },
    });
    const port = await listen(h.issuer.server);
    t.after(function () {
      finish();
      h.issuer.server.close();
    });

    const first = await purchase(h, port, 'ord_bad_abandon_' + i);
    assert.strictEqual(first.status, 502);

    const retry = await purchase(h, port, 'ord_bad_abandon_' + i);
    assert.strictEqual(retry.status, 503, 'invalid deliveryAbandonMs must fall back to default hold');
    finish();
  }
});

test('a product that states seats mints a license with them; one that does not mints none', async function () {
  const h = buildHarness({
    deps: {
      productToTier: function (product) {
        return product === 'five' ? { tier: 'team', months: 1, seats: 5 } : { tier: 'team', months: 1 };
      },
    },
  });
  const port = await listen(h.issuer.server);
  try {
    for (const product of ['five', 'plain']) {
      const body = JSON.stringify({ type: 'purchase', email: 'a@b.co', product: product, orderId: 'o-' + product });
      const sig = crypto.createHmac('sha256', h.secret).update(Buffer.from(body)).digest('hex');
      const r = await request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(h.state.lastPayload.seats, product === 'five' ? 5 : undefined);
    }
  } finally {
    h.issuer.server.close();
  }
});

// ---- the invoice ledger behind the webhook (FAB-3369) ----
function moneyHarness(invoices, extra) {
  return buildHarness({
    deps: Object.assign(
      {
        invoices: invoices,
        planForProduct: function () {
          return { id: 'p', tier: 'pro', months: 1, currency: 'USD', priceMinor: 1000, tax: 'export', vatRateBp: 0 };
        },
        resolveAdapter: function () {
          const a = makeHmacAdapter();
          return Object.assign({}, a, {
            parseEvent: function (raw) {
              return Object.assign(a.parseEvent(raw), { money: JSON.parse(raw.toString('utf8')).money });
            },
          });
        },
      },
      extra || {},
    ),
  });
}
async function send(h, port, event) {
  const body = JSON.stringify(event);
  const sig = crypto.createHmac('sha256', h.secret).update(Buffer.from(body)).digest('hex');
  return request(port, 'POST', '/webhook/stub', body, { 'x-stub-signature': sig });
}
const PAID = { kind: 'payment', paymentId: 'pay1', amount: 1000, currency: 'USD', signed: true };

test('a webhook writes one invoice line however often it is repeated, also for an unmapped product', async function () {
  const { InvoiceLedger } = require('./invoices');
  const invoices = new InvoiceLedger({});
  const h = moneyHarness(invoices);
  const port = await listen(h.issuer.server);
  try {
    const buy = { type: 'purchase', email: 'a@b.co', product: 'plan-pro', orderId: 'o1', money: PAID };
    assert.strictEqual((await send(h, port, buy)).status, 200);
    assert.strictEqual((await send(h, port, buy)).status, 200);
    assert.strictEqual(h.state.mintCount, 1);
    assert.strictEqual(invoices.lines.length, 1);
    const odd = {
      type: 'purchase',
      product: 'nope',
      orderId: 'o2',
      money: Object.assign({}, PAID, { paymentId: 'pay2' }),
    };
    assert.strictEqual((await send(h, port, odd)).status, 422);
    assert.strictEqual(invoices.lines.length, 2, 'the money arrived, so it is in the ledger');
    const back = {
      type: 'refund',
      orderId: 'o1',
      money: { kind: 'refund', paymentId: 'pay1', amount: 400, currency: 'USD', cumulative: true },
    };
    assert.strictEqual((await send(h, port, back)).status, 200);
    assert.strictEqual((await send(h, port, back)).status, 200);
    assert.deepStrictEqual(
      invoices.lines.map((l) => [l.kind, l.gross]),
      [
        ['payment', 1000],
        ['payment', 1000],
        ['refund', 400],
      ],
    );
    assert.strictEqual(JSON.stringify(invoices.lines).indexOf('a@b.co'), -1, 'no address in the ledger');
  } finally {
    h.issuer.server.close();
  }
});

test('no license is minted for money that could not be recorded; the provider is asked to retry', async function () {
  const broken = {
    record: function () {
      throw new Error('disk full');
    },
  };
  const h = moneyHarness(broken);
  const port = await listen(h.issuer.server);
  try {
    const r = await send(h, port, { type: 'purchase', product: 'plan-pro', orderId: 'o1', money: PAID });
    assert.strictEqual(r.status, 500);
    assert.strictEqual(h.state.mintCount, 0);
    assert.strictEqual(h.issuer.ledger.size, 0);
  } finally {
    h.issuer.server.close();
  }
});

// ---- held licenses: the money is not what the plan asks for ----
async function heldRun(t, extra) {
  const { InvoiceLedger } = require('./invoices');
  const invoices = new InvoiceLedger({});
  const events = new EventLog({});
  let mailed = 0;
  const h = moneyHarness(
    invoices,
    Object.assign({ events: events, deliverLicense: () => void mailed++, priceRule: () => 'hold-lower' }, extra || {}),
  );
  const port = await listen(h.issuer.server);
  t.after(() => h.issuer.server.close());
  return {
    invoices: invoices,
    h: h,
    held: () => events.recent(50).filter((e) => e.event === 'license.held'),
    mailed: () => mailed,
    buy: (id, over) =>
      send(h, port, {
        type: 'purchase',
        email: 'a@b.co',
        product: 'plan-pro',
        orderId: 'o-' + id,
        money: Object.assign({}, PAID, { paymentId: id }, over),
      }),
    refund: (id, over) =>
      send(h, port, {
        type: 'refund',
        orderId: 'o-' + id,
        money: Object.assign({ kind: 'refund', paymentId: id, amount: 1000, currency: 'USD', cumulative: true }, over),
      }),
  };
}
const HELD = { issued: false, held: true };

test('another currency holds the license: 200, nothing minted or mailed, the operator sees it', async function (t) {
  const r = await heldRun(t, { priceRule: () => 'issue' });
  const res = await r.buy('1', { currency: 'TRY', amount: 1000 });
  assert.deepStrictEqual([res.status, res.json], [200, HELD]);
  assert.deepStrictEqual([r.h.state.mintCount, r.mailed(), r.h.issuer.ledger.size], [0, 0, 0]);
  const e = r.held()[0];
  assert.deepStrictEqual(
    [e.orderId, e.email, e.tier, e.note.split(':')[0]],
    ['o-1', 'a@b.co', 'pro', 'currency-differs'],
  );
  assert.deepStrictEqual(r.invoices.lines[0].flags, ['currency-differs']);
  // a currency whose amounts keyflip does not read
  assert.deepStrictEqual((await r.buy('2', { currency: 'JPY', amount: null })).json, HELD);
  assert.deepStrictEqual(r.invoices.lines[1].flags, ['no-amount', 'currency-differs']);
});

test('a refund that came before its purchase holds the license, by payment id or by order id', async function (t) {
  const r = await heldRun(t);
  await r.refund('1');
  assert.deepStrictEqual((await r.buy('1')).json, HELD);
  await r.refund('2', { paymentId: null, amount: 1 }); // the notice names the order only
  assert.deepStrictEqual((await r.buy('2')).json, HELD);
  assert.strictEqual(r.held()[0].note.split(':')[0], 'refunded-before-license');
  assert.deepStrictEqual([r.h.state.mintCount, r.mailed()], [0, 0]);
  assert.strictEqual((await r.buy('3')).json.issued, true, 'another order is not touched');
  await r.refund('3');
  assert.strictEqual((await r.buy('3')).json.idempotent, true, 'issued first, refunded later: as before');
});

test('less than the price is held by default; the setting decides', async function (t) {
  const r = await heldRun(t);
  assert.deepStrictEqual((await r.buy('1', { amount: 999 })).json, HELD);
  assert.deepStrictEqual((await r.buy('1', { amount: 1000 })).json, HELD, 'the first notice counts, not a changed one');
  assert.strictEqual(r.held()[0].note.split(':')[0], 'paid-less');
  assert.strictEqual((await r.buy('2', { amount: 1001 })).json.issued, true, 'more than the price is only flagged');
  assert.deepStrictEqual(r.invoices.lines[1].flags, ['price-differs']);
  assert.strictEqual((await r.buy('3', { amount: null })).json.issued, true, 'an amount nobody sent is not "less"');

  const issue = await heldRun(t, { priceRule: () => 'issue' });
  assert.strictEqual((await issue.buy('1', { amount: 1 })).json.issued, true);
  assert.deepStrictEqual(issue.invoices.lines[0].flags, ['price-differs']);
  const hold = await heldRun(t, { priceRule: () => 'hold' });
  assert.deepStrictEqual((await hold.buy('1', { amount: 1001 })).json, HELD);
  assert.strictEqual((await hold.buy('2')).json.issued, true);
  const bare = await heldRun(t, { invoices: null, priceRule: undefined }); // no ledger, the shipped setting
  assert.deepStrictEqual((await bare.buy('1', { amount: 999 })).json, HELD);
});

// ---- one payment, one license: a provider may report it as several objects with ids of their own ----
const EMAIL = { customer_details: { email: 'buyer@x.io' }, metadata: { product: 'plan-pro' } };
const checkoutOf = (id, over) => ({
  id: 'evt_' + id,
  type: 'checkout.session.completed',
  data: { object: Object.assign({ id: id, payment_status: 'paid', currency: 'usd', amount_total: 1000 }, EMAIL, over) },
});
const invoiceOf = (id, over) => ({
  id: 'evt_' + id,
  type: 'invoice.paid',
  data: {
    object: Object.assign(
      { id: id, customer_email: 'buyer@x.io', currency: 'usd', amount_paid: 1000, metadata: { product: 'plan-pro' } },
      over,
    ),
  },
});
async function stripeRun(t, deps, ledgerFile) {
  let mailed = 0;
  const all = Object.assign(
    { resolveAdapter: () => stripeAdapter, planForProduct: () => null, deliverLicense: () => void mailed++ },
    deps || {},
  );
  const h = buildHarness({ ledgerFile: ledgerFile, deps: all });
  const port = await listen(h.issuer.server);
  t.after(() => h.issuer.server.close());
  return {
    h: h,
    mailed: () => mailed,
    post: function (event) {
      const body = JSON.stringify(event);
      return request(port, 'POST', '/webhook/stripe', body, { 'stripe-signature': stripeSignature(h.secret, body) });
    },
  };
}
function tmpLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issuer-payment-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.json');
}
async function until(done) {
  for (let i = 0; i < 2000 && !done(); i++) await sleep(5);
  assert.ok(done(), 'it never happened');
}
const AGAIN = { issued: true, tier: 'pro', idempotent: true };

test('a checkout session and the invoice of the same payment issue one license, whichever comes first', async function (t) {
  const pairs = [
    [checkoutOf('cs_1', { invoice: 'in_1' }), invoiceOf('in_1')],
    // the session was completed before its invoice existed: the payment intent joins them
    [checkoutOf('cs_2', { invoice: null, payment_intent: 'pi_2' }), invoiceOf('in_2', { payment_intent: 'pi_2' })],
  ];
  for (const pair of pairs.concat(pairs.map((p) => p.slice().reverse()))) {
    const r = await stripeRun(t);
    assert.deepStrictEqual((await r.post(pair[0])).json, { issued: true, tier: 'pro' });
    for (const event of [pair[1], pair[0], pair[1]]) {
      const res = await r.post(event);
      assert.deepStrictEqual([res.status, res.json], [200, AGAIN]);
    }
    assert.deepStrictEqual([r.h.state.mintCount, r.mailed(), r.h.issuer.ledger.size], [1, 1, 1]);
  }
});

test('the next invoice of a subscription gets its own license', async function (t) {
  const r = await stripeRun(t);
  await r.post(checkoutOf('cs_1', { invoice: 'in_1', subscription: 'sub_1' }));
  await r.post(invoiceOf('in_1', { subscription: 'sub_1' }));
  const next = await r.post(invoiceOf('in_2', { subscription: 'sub_1' }));
  assert.deepStrictEqual(next.json, { issued: true, tier: 'pro' });
  assert.strictEqual(r.h.state.mintCount, 2);
});

test('both events of a payment at the same time issue once: the second is told to come again, then it is known', async function (t) {
  let finish = null;
  const r = await stripeRun(t, { deliverLicense: () => new Promise((resolve) => (finish = resolve)) });
  const first = r.post(checkoutOf('cs_1', { invoice: 'in_1' }));
  await until(() => finish);
  assert.strictEqual((await r.post(invoiceOf('in_1'))).status, 503);
  finish();
  assert.strictEqual((await first).json.issued, true);
  assert.deepStrictEqual((await r.post(invoiceOf('in_1'))).json, AGAIN);
  assert.strictEqual(r.h.state.mintCount, 1);
});

test('a failed delivery leaves the payment free for its other event', async function (t) {
  let n = 0;
  const r = await stripeRun(t, {
    deliverLicense: function () {
      if (!n++) throw new Error('mail server away');
    },
  });
  assert.strictEqual((await r.post(checkoutOf('cs_1', { invoice: 'in_1' }))).status, 502);
  assert.deepStrictEqual((await r.post(invoiceOf('in_1'))).json, { issued: true, tier: 'pro' });
  assert.deepStrictEqual((await r.post(checkoutOf('cs_1', { invoice: 'in_1' }))).json, AGAIN);
  assert.strictEqual(r.h.issuer.ledger.size, 1);
});

test('a delivery that ends after its payment was issued through the other event adds no second row', async function (t) {
  const ends = [];
  const events = new EventLog({});
  const r = await stripeRun(t, {
    events: events,
    deliveryTimeoutMs: 20,
    deliveryAbandonMs: 40,
    deliverLicense: () => (ends.length ? undefined : new Promise((resolve) => ends.push(resolve))),
  });
  assert.strictEqual((await r.post(checkoutOf('cs_1', { invoice: 'in_1' }))).status, 502);
  await until(() => events.recent(50).some((e) => e.event === 'license.delivery_abandoned'));
  assert.strictEqual((await r.post(invoiceOf('in_1'))).json.issued, true);
  ends[0]();
  await until(() => events.recent(50).some((e) => e.event === 'license.delivery_duplicate'));
  assert.deepStrictEqual(Array.from(r.h.issuer.ledger.keys()), ['in_1']);
});

test('the payment ids survive a restart, and records without them keep working', async function (t) {
  const file = tmpLedger(t);
  const old = { orderId: 'cs_old', provider: 'stripe', tier: 'pro', email: 'buyer@x.io', issuedAt: '2026-01-01' };
  fs.writeFileSync(file, JSON.stringify([old]));
  const before = await stripeRun(t, null, file);
  assert.deepStrictEqual((await before.post(checkoutOf('cs_old', { invoice: 'in_old' }))).json, AGAIN);
  await before.post(checkoutOf('cs_1', { invoice: 'in_1', payment_intent: 'pi_1' }));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(saved[0], old);
  assert.deepStrictEqual(saved[1].paymentIds, ['in_1', 'pi_1']);
  const after = await stripeRun(t, null, file);
  assert.deepStrictEqual((await after.post(invoiceOf('in_1'))).json, AGAIN);
  assert.deepStrictEqual((await after.post(checkoutOf('cs_old'))).json, AGAIN);
  assert.strictEqual(after.h.state.mintCount, 0);
});

test('the other providers issue one license per payment too', async function (t) {
  const iyzico = (over) =>
    Object.assign({ status: 'SUCCESS', product: 'plan-pro', email: 'a@b.co', paymentConversationId: 'c1' }, over);
  const lemon = (name, id, attrs) => ({
    meta: { event_name: name },
    data: { id: id, attributes: Object.assign({ variant_id: 'plan-pro', total: 1000, currency: 'USD' }, attrs) },
  });
  const paytr = { merchant_oid: 'm1', status: 'success', total_amount: '1000', product: 'plan-pro' };
  const runs = {
    iyzico: [
      iyzico({ iyziEventType: 'CHECKOUT_FORM_AUTH', token: 'tok', iyziPaymentId: 77 }),
      iyzico({ iyziEventType: 'PAYMENT_API', paymentId: 77 }),
      iyzico({ iyziEventType: 'PAYMENT_API', paymentId: 77, paymentConversationId: null, conversationId: 'c2' }),
    ],
    lemonsqueezy: [lemon('order_created', '1'), lemon('subscription_created', '9', { order_id: 1 })],
    paytr: [paytr, paytr],
  };
  for (const name of Object.keys(runs)) {
    const adapter = { verifyWebhook: () => ({ ok: true }), parseEvent: require('./adapters/' + name).parseEvent };
    const r = await stripeRun(t, { resolveAdapter: () => adapter });
    for (const event of runs[name]) assert.strictEqual((await r.post(event)).status, 200, name);
    assert.strictEqual(r.h.state.mintCount, 1, name);
  }
});

test('a payment id counts for its own provider only, and a purchase without one goes by its order', async function (t) {
  const h = moneyHarness(null);
  const port = await listen(h.issuer.server);
  t.after(() => h.issuer.server.close());
  const buy = { type: 'purchase', product: 'plan-pro', money: PAID };
  h.issuer.ledger.set('x1', { orderId: 'x1', provider: 'other', tier: 'pro', paymentIds: ['pay1'] });
  assert.strictEqual((await send(h, port, Object.assign({ orderId: 'o1' }, buy))).json.idempotent, undefined);
  assert.strictEqual((await send(h, port, Object.assign({ orderId: 'o2' }, buy))).json.idempotent, true);
  for (const id of ['o3', 'o4'])
    assert.strictEqual((await send(h, port, { type: 'purchase', product: 'plan-pro', orderId: id })).json.issued, true);
  assert.strictEqual(h.state.mintCount, 3);
});

test('configReadiness names the undecided prices and the VAT rate', function () {
  const r = configReadiness();
  assert.ok(r.pendingPlans.indexOf('billing.domesticVatRateBp') !== -1);
  assert.ok(r.pendingPlans.indexOf('plans.pro-monthly-try.priceMinor') !== -1);
});
