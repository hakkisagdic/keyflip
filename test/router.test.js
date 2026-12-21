import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import * as router from '../src/router.js';
import * as provider from '../src/provider.js';
import * as secretscan from '../src/secretscan.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

function addProv(ctx, name, baseUrl, models, extra) {
  provider.add(ctx, name, Object.assign({ baseUrl: baseUrl, models: models || {} }, extra || {}));
}

// provider.add persists only a fixed field set, so to exercise the per-provider
// costHint path we patch it onto the meta file directly (as a hand-config would).
function setCostHint(ctx, name, hint) {
  const p = provider.metaPath(ctx, name);
  const meta = JSON.parse(fs.readFileSync(p, 'utf8'));
  meta.costHint = hint;
  fs.writeFileSync(p, JSON.stringify(meta, null, 2));
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------
test('route picks the cheapest provider that serves the model (injected priceFor)', function () {
  const ctx = makeCtx();
  addProv(ctx, 'cheap', 'https://cheap/v1', { opus: 'claude-opus-4-8' });
  addProv(ctx, 'pricey', 'https://pricey/v1', { opus: 'claude-opus-4-8' });
  const priceFor = function (name) {
    return name === 'cheap' ? 1 : 9;
  };
  const r = router.route(ctx, { model: 'claude-opus-4-8' }, { priceFor: priceFor });
  assert.strictEqual(r.provider, 'cheap');
  assert.strictEqual(r.baseUrl, 'https://cheap/v1');
  assert.match(r.reason, /cheapest of 2/);
});

test('route uses per-provider costHint when no priceFor is injected', function () {
  const ctx = makeCtx();
  addProv(ctx, 'a', 'https://a/v1', { default: 'm1' });
  addProv(ctx, 'b', 'https://b/v1', { default: 'm1' });
  setCostHint(ctx, 'a', 5);
  setCostHint(ctx, 'b', 2);
  const r = router.route(ctx, { model: 'm1' });
  assert.strictEqual(r.provider, 'b');
});

test('route with a single serving provider says so', function () {
  const ctx = makeCtx();
  addProv(ctx, 'solo', 'https://solo/v1', { sonnet: 'claude-sonnet' });
  const r = router.route(ctx, { model: 'claude-sonnet' });
  assert.strictEqual(r.provider, 'solo');
  assert.match(r.reason, /only provider/);
});

test('route honors an explicit pin when arbitrage is off (even over a cheaper peer)', function () {
  const ctx = makeCtx();
  addProv(ctx, 'cheap', 'https://cheap/v1', { opus: 'M' });
  addProv(ctx, 'fav', 'https://fav/v1', { opus: 'M' });
  router.setRoute(ctx, 'M', 'fav');
  const priceFor = function (name) {
    return name === 'cheap' ? 1 : 100;
  };
  const r = router.route(ctx, { model: 'M' }, { priceFor: priceFor });
  assert.strictEqual(r.provider, 'fav');
  assert.match(r.reason, /pinned route/);
});

test('arbitrage mode ignores the pin and takes the cheapest', function () {
  const ctx = makeCtx();
  addProv(ctx, 'cheap', 'https://cheap/v1', { opus: 'M' });
  addProv(ctx, 'fav', 'https://fav/v1', { opus: 'M' });
  router.setRoute(ctx, 'M', 'fav');
  router.setArbitrage(ctx, true);
  const priceFor = function (name) {
    return name === 'cheap' ? 1 : 100;
  };
  const r = router.route(ctx, { model: 'M' }, { priceFor: priceFor });
  assert.strictEqual(r.provider, 'cheap');
  assert.match(r.reason, /^arbitrage:/);
});

test('a dangling pin (provider deleted) falls back to the cheapest with a note', function () {
  const ctx = makeCtx();
  addProv(ctx, 'keepme', 'https://keep/v1', { opus: 'M' });
  router.setRoute(ctx, 'M', 'keepme', { allowMissing: true }); // pin, then remove the provider
  provider.remove(ctx, 'keepme');
  addProv(ctx, 'other', 'https://other/v1', { opus: 'M' });
  const r = router.route(ctx, { model: 'M' });
  assert.strictEqual(r.provider, 'other');
  assert.match(r.reason, /pinned provider "keepme" missing/);
});

test('route returns provider:null when nothing serves the model', function () {
  const ctx = makeCtx();
  addProv(ctx, 'a', 'https://a/v1', { opus: 'claude-opus' });
  const r = router.route(ctx, { model: 'gpt-4o' });
  assert.strictEqual(r.provider, null);
  assert.strictEqual(r.baseUrl, null);
  assert.match(r.reason, /no configured provider serves/);
});

test('route throws on an invalid / hostile model name', function () {
  const ctx = makeCtx();
  assert.throws(function () {
    router.route(ctx, { model: '__proto__' });
  });
  assert.throws(function () {
    router.route(ctx, { model: '' });
  });
  assert.throws(function () {
    router.route(ctx, {});
  });
});

test('setRoute rejects a provider that is not configured', function () {
  const ctx = makeCtx();
  assert.throws(function () {
    router.setRoute(ctx, 'M', 'ghost');
  }, /no such provider/);
});

test('setRoute / clearRoute / get round-trip and persist to router.json', function () {
  const ctx = makeCtx();
  addProv(ctx, 'p', 'https://p/v1', { opus: 'M' });
  router.setRoute(ctx, 'M', 'p');
  assert.deepStrictEqual(router.get(ctx).routes, { M: 'p' });
  // persisted with 0600
  assertPrivateMode(router.routerPath(ctx));
  assert.strictEqual(router.clearRoute(ctx, 'M'), true);
  assert.deepStrictEqual(router.get(ctx).routes, {});
  assert.strictEqual(router.clearRoute(ctx, 'M'), false); // idempotent
});

test('a hand-tampered router.json (bad names / prototype keys) is normalized away', function () {
  const ctx = makeCtx();
  fs.writeFileSync(
    router.routerPath(ctx),
    JSON.stringify({
      routes: { __proto__: 'evil', 'good-model': 'p', 'bad model!': 'p', ok: 42 },
      arbitrage: 'yes',
    }),
  );
  addProv(ctx, 'p', 'https://p/v1', { default: 'good-model' });
  const g = router.get(ctx);
  assert.deepStrictEqual(g.routes, { 'good-model': 'p' }); // junk dropped
  assert.strictEqual(g.arbitrage, false); // non-true coerced to false
  assert.strictEqual(Object.getPrototypeOf(g.routes) === Object.prototype, true);
  assert.strictEqual({}.polluted, undefined); // no prototype pollution
});

test('a corrupt router.json throws on write (never silently clobbers)', function () {
  const ctx = makeCtx();
  addProv(ctx, 'p', 'https://p/v1', { opus: 'M' });
  fs.writeFileSync(router.routerPath(ctx), '{not json');
  assert.throws(function () {
    router.setRoute(ctx, 'M', 'p');
  }, /not valid JSON/);
  // but the read-only path stays quiet
  assert.deepStrictEqual(router.get(ctx).routes, {});
});

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------
test('cachePut then cacheGet returns the stored response', function () {
  const ctx = makeCtx();
  router.cachePut(ctx, { model: 'M', prompt: 'hello', response: 'world' });
  const hit = router.cacheGet(ctx, { model: 'M', prompt: 'hello' });
  assert.ok(hit);
  assert.strictEqual(hit.response, 'world');
  assert.strictEqual(hit.model, 'M');
  assert.strictEqual(hit.promptHash, router.cacheKey('M', 'hello'));
});

test('cacheGet misses for an unknown key and for a different model (hash space is model-scoped)', function () {
  const ctx = makeCtx();
  router.cachePut(ctx, { model: 'M', prompt: 'hello', response: 'world' });
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: 'goodbye' }), null);
  assert.strictEqual(router.cacheGet(ctx, { model: 'OTHER', prompt: 'hello' }), null);
});

test('cacheGet respects the TTL (default 24h) using the injectable clock', function () {
  const ctx = makeCtx();
  router.cachePut(ctx, { model: 'M', prompt: 'p', response: 'r' }, { now: '2026-01-01T00:00:00.000Z' });
  // 12h later: fresh under the default 24h TTL
  assert.ok(router.cacheGet(ctx, { model: 'M', prompt: 'p' }, { now: '2026-01-01T12:00:00.000Z' }));
  // 25h later: expired under default TTL
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: 'p' }, { now: '2026-01-02T01:00:00.000Z' }), null);
  // a tiny custom TTL expires almost immediately
  assert.strictEqual(
    router.cacheGet(ctx, { model: 'M', prompt: 'p' }, { now: '2026-01-01T00:00:01.000Z', ttlMs: 100 }),
    null,
  );
});

test('secrets in the response are stripped before they touch disk', function () {
  const ctx = makeCtx();
  const tok = 'sk-ant-' + 'api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const leaky = 'here is your key ' + tok + ' keep it safe';
  router.cachePut(ctx, { model: 'M', prompt: 'p', response: leaky });
  const raw = fs.readFileSync(router.cacheFile(ctx, 'M', 'p'), 'utf8');
  assert.strictEqual(raw.includes(tok), false); // the token is gone from disk
  assert.match(raw, new RegExp(secretscan.REDACTED)); // replaced with the redaction marker
  const hit = router.cacheGet(ctx, { model: 'M', prompt: 'p' });
  assert.strictEqual(hit.response.includes(tok), false);
});

test('router cache redaction honours SECRET_PATTERNS validate', function () {
  const ctx = makeCtx();
  const hiEntropy = 'Q9xK' + '7mZpL2vR8nW4cB6y';
  const lowTok = 'token: ' + 'a'.repeat(20);
  const envRef = 'api_' + 'key=${OPENAI_API_KEY}';
  const realAssign = 'api_' + 'key=' + hiEntropy;
  router.cachePut(ctx, { model: 'M', prompt: 'val', response: lowTok + ' ' + envRef + ' ' + realAssign });
  const raw = fs.readFileSync(router.cacheFile(ctx, 'M', 'val'), 'utf8');
  assert.ok(raw.includes(lowTok), 'low-entropy token must stay unmasked');
  assert.ok(raw.includes(envRef), 'env-ref assignment must stay unmasked');
  assert.strictEqual(raw.includes(hiEntropy), false, 'high-entropy assignment must be masked');
  const hit = router.cacheGet(ctx, { model: 'M', prompt: 'val' });
  assert.ok(hit.response.includes(lowTok));
  assert.ok(hit.response.includes(envRef));
  assert.strictEqual(hit.response.includes(hiEntropy), false);
  assert.ok(hit.response.includes(secretscan.REDACTED));
});

test('the raw prompt is NEVER written to disk (only its hash)', function () {
  const ctx = makeCtx();
  const secretPrompt = 'my password is hunter2-super-secret-prompt-text';
  router.cachePut(ctx, { model: 'M', prompt: secretPrompt, response: 'ok' });
  const raw = fs.readFileSync(router.cacheFile(ctx, 'M', secretPrompt), 'utf8');
  assert.doesNotMatch(raw, /hunter2-super-secret-prompt-text/);
});

test('the cache dir is bounded — oldest entries are evicted past the cap', function () {
  const ctx = makeCtx();
  // write 5 entries with increasing timestamps, cap of 3
  for (let i = 0; i < 5; i++) {
    router.cachePut(
      ctx,
      { model: 'M', prompt: 'p' + i, response: 'r' + i },
      { now: '2026-01-01T00:00:0' + i + '.000Z', maxFiles: 3 },
    );
  }
  assert.strictEqual(router.cacheStatus(ctx).count, 3);
  // the two oldest (p0, p1) were evicted; the three newest survive
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: 'p0' }), null);
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: 'p1' }), null);
  assert.ok(router.cacheGet(ctx, { model: 'M', prompt: 'p4' }));
});

test('a byte limit evicts the oldest entries, and a large full cache makes room in one go', function () {
  const ctx = makeCtx();
  function put(i, opts) {
    const now = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
    return router.cachePut(
      ctx,
      { model: 'M', prompt: 'p' + i, response: 'r'.repeat(1000) },
      Object.assign({ now: now }, opts),
    );
  }
  for (let i = 0; i < 5; i++) put(i, { maxBytes: 4000 });
  const s = router.cacheStatus(ctx);
  assert.ok(s.bytes <= 4000 && s.count >= 2, s.count + ' entries, ' + s.bytes + ' bytes');
  const now = { now: '2026-01-01T00:01:00.000Z' };
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: 'p0' }, now), null);
  assert.ok(router.cacheGet(ctx, { model: 'M', prompt: 'p4' }, now));
  router.cachePurge(ctx, {});
  for (let i = 0; i < 20; i++) put(i, { maxFiles: 20 });
  assert.strictEqual(put(20, { maxFiles: 20 }).evicted, 3);
  assert.strictEqual(put(21, { maxFiles: 20 }).evicted, 0, 'no scan of the whole folder at every write');
});

test('cachePurge removes everything, or only entries older than a cutoff', function () {
  const ctx = makeCtx();
  router.cachePut(ctx, { model: 'M', prompt: 'old', response: 'r' }, { now: '2026-01-01T00:00:00.000Z' });
  router.cachePut(ctx, { model: 'M', prompt: 'new', response: 'r' }, { now: '2026-01-03T00:00:00.000Z' });
  // purge entries older than 24h as of 2026-01-02 -> only 'old' goes
  let res = router.cachePurge(ctx, { olderThanMs: router.DAY_MS }, { now: '2026-01-02T00:00:01.000Z' });
  assert.strictEqual(res.removed, 1);
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: 'old' }), null);
  assert.ok(router.cacheGet(ctx, { model: 'M', prompt: 'new' }));
  // purge-all
  res = router.cachePurge(ctx, {});
  assert.strictEqual(res.removed, 1);
  assert.strictEqual(router.cacheStatus(ctx).count, 0);
});

test('cacheGet is null-safe on a missing / hostile model and empty prompt', function () {
  const ctx = makeCtx();
  assert.strictEqual(router.cacheGet(ctx, { model: '__proto__', prompt: 'x' }), null);
  assert.strictEqual(router.cacheGet(ctx, { model: 'M', prompt: '' }), null);
  assert.throws(function () {
    router.cachePut(ctx, { model: 'M', prompt: '', response: 'r' });
  });
});

test('cacheStatus reports count, cap and the timestamp range', function () {
  const ctx = makeCtx();
  router.cachePut(ctx, { model: 'M', prompt: 'a', response: 'r' }, { now: '2026-01-01T00:00:00.000Z' });
  router.cachePut(ctx, { model: 'M', prompt: 'b', response: 'r' }, { now: '2026-01-05T00:00:00.000Z' });
  const s = router.cacheStatus(ctx);
  assert.strictEqual(s.count, 2);
  assert.strictEqual(s.cap, router.MAX_CACHE_FILES);
  assert.strictEqual(s.oldest, '2026-01-01T00:00:00.000Z');
  assert.strictEqual(s.newest, '2026-01-05T00:00:00.000Z');
  assert.ok(s.bytes > 0);
});

// ---------------------------------------------------------------------------
// Composite score (FAB-3373)
// ---------------------------------------------------------------------------
function threeProviders(ctx) {
  ['cheap', 'fast', 'pricey'].forEach(function (n) {
    addProv(ctx, n, 'https://' + n + '/v1', { default: 'M' });
  });
}
function table(values) {
  return function (name) {
    return values[name];
  };
}

test('composite prefers a slightly dearer provider that is fast and does not fail', function () {
  const ctx = makeCtx();
  threeProviders(ctx);
  const signals = {
    priceFor: table({ cheap: 2, fast: 3, pricey: 10 }),
    latencyFor: table({ cheap: 1800, fast: 200, pricey: 2500 }),
    errorRateFor: table({ cheap: 0.6, fast: 0.01, pricey: 0.1 }),
    quotaLeftFor: table({ cheap: 0.3, fast: 0.9, pricey: 0.9 }),
  };
  assert.strictEqual(router.route(ctx, { model: 'M' }, signals).provider, 'cheap', 'the default is still the price');
  assert.strictEqual(router.route(ctx, { model: 'M', strategy: 'latency' }, signals).provider, 'fast');
  const r = router.route(ctx, { model: 'M', strategy: 'composite' }, signals);
  assert.strictEqual(r.provider, 'fast');
  // 0.45*3/10 + 0.25*200/2500 + 0.2*0.01 + 0.1*(1-0.9)
  assert.strictEqual(r.score, 0.167);
  assert.deepStrictEqual(
    r.ranked.map(function (x) {
      return x.name;
    }),
    ['fast', 'cheap', 'pricey'],
  );
  assert.match(r.reason, /best score of 3 \(0\.167: cost 0\.3, latency 0\.08, errors 0\.01, quota 0\.1\)/);
});

test('composite: an unmeasured candidate gets the middle, and a signal nobody has drops out', function () {
  const rows = [
    { name: 'a', cost: 10, latencyMs: null, errorRate: null, quotaLeft: null },
    { name: 'b', cost: null, latencyMs: null, errorRate: null, quotaLeft: null },
    { name: 'c', cost: 1, latencyMs: null, errorRate: null, quotaLeft: null },
  ];
  const s = router.compositeScores(rows);
  assert.deepStrictEqual(
    s.map(function (r) {
      return r.score;
    }),
    [1, 0.5, 0.1],
    'only the price counts, with its whole weight',
  );
  assert.deepStrictEqual(Object.keys(s[0].penalties), ['cost']);
  const none = router.compositeScores([{ name: 'a', cost: null, latencyMs: null, errorRate: null, quotaLeft: null }]);
  assert.strictEqual(none[0].score, null);
});

test('composite puts a provider with no quota left behind every provider that can answer', function () {
  const ctx = makeCtx();
  threeProviders(ctx);
  const r = router.route(
    ctx,
    { model: 'M', strategy: 'composite' },
    { priceFor: table({ cheap: 0.1, fast: 9, pricey: 10 }), quotaLeftFor: table({ cheap: 0, fast: 0.2, pricey: 0.1 }) },
  );
  assert.strictEqual(r.provider, 'fast');
  assert.strictEqual(r.ranked[2].name, 'cheap');
});

test('composite: a broken hint is unknown, weights can be set, a pin and arbitrage keep their meaning', function () {
  const ctx = makeCtx();
  threeProviders(ctx);
  assert.strictEqual(router.errorRateHintOf({ errorRate: 7 }), null);
  assert.strictEqual(router.latencyHintOf({ latencyMs: -5 }), null);
  assert.strictEqual(router.quotaLeftHintOf({ quotaLeft: 0 }), 0);
  const signals = {
    priceFor: table({ cheap: 1, fast: 5, pricey: 10 }),
    latencyFor: table({ cheap: 300, fast: 100, pricey: 900 }),
  };
  const composite = { model: 'M', strategy: 'composite' };
  assert.strictEqual(router.route(ctx, composite, signals).provider, 'cheap');
  const byTime = Object.assign({ weights: { cost: 0, latency: 1 } }, signals);
  assert.strictEqual(router.route(ctx, composite, byTime).provider, 'fast');
  router.setRoute(ctx, 'M', 'pricey');
  assert.strictEqual(router.route(ctx, composite, signals).provider, 'pricey');
  router.setArbitrage(ctx, true);
  assert.match(router.route(ctx, composite, byTime).reason, /^arbitrage: cheapest of 3/);
  assert.throws(function () {
    router.route(ctx, { model: 'M', strategy: 'fastest' });
  }, /unknown route strategy/);
});

test('speedtest stores the latency it measured, and the latency strategy reads it', async function () {
  const ctx = makeCtx();
  addProv(ctx, 'a', 'https://a/v1', { default: 'M' });
  addProv(ctx, 'b', 'https://b/v1', { default: 'M' });
  let t = 0;
  const clock = function () {
    return t;
  };
  const reply = function (ms) {
    return async function () {
      t += ms;
      return { status: 200 };
    };
  };
  await provider.speedtest(ctx, 'a', { fetch: reply(700), clock: clock, noPersist: true });
  assert.strictEqual(provider.read(ctx, 'a').latencyMs, undefined, 'the read-only ranking writes nothing');
  await provider.speedtest(ctx, 'a', { fetch: reply(700), clock: clock });
  await provider.speedtest(ctx, 'b', { fetch: reply(90), clock: clock });
  const r = router.route(ctx, { model: 'M', strategy: 'latency' });
  assert.strictEqual(r.provider, 'b');
  assert.match(r.reason, /fastest of 2 \(90 ms\)/);
});
