import test from 'node:test';
import assert from 'node:assert';
import * as cs from '../src/claudesources.js';
import * as usage from '../src/usage.js';
import * as profiles from '../src/profiles.js';
import * as needshuman from '../src/needshuman.js';
import { makeCtx } from './helpers.js';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const OAUTH = ['user:inference', 'user:profile'];
function blobOf(tok, scopes) {
  return JSON.stringify({
    claudeAiOauth: { accessToken: tok, refreshToken: 'r-' + tok, expiresAt: NOW + 3600e3, scopes: scopes },
  });
}
function addAccount(ctx, name, tok, scopes) {
  profiles.write(ctx.configDir, { name: name, email: name + '@example.test' });
  ctx.store.setProfile(name, blobOf(tok, scopes || ['user:inference']));
}
// a fetch answer carrying headers
function answer(status, headers) {
  const m = new Map(Object.entries(headers || {}));
  return { ok: status < 400, status: status, headers: m, json: async () => ({}), text: async () => '' };
}
const UNIFIED = {
  'anthropic-ratelimit-unified-7d-utilization': '0.17',
  'anthropic-ratelimit-unified-7d-reset': '1796605200',
  'anthropic-ratelimit-unified-5h-utilization': '0.4',
  'anthropic-ratelimit-unified-5h-reset': '1796400000',
  'anthropic-ratelimit-unified-status': 'allowed',
};
const noSession = { findSession: () => null };
const refuse403 = async () => ({
  ok: false,
  status: 403,
  headers: { get: () => null },
  json: async () => ({ error: { type: 'permission_error', message: 'scope' } }),
});

test('usageFromHeaders turns the unified headers into 5h and weekly windows (percent, ISO reset)', function () {
  const u = cs.usageFromHeaders(answer(200, UNIFIED));
  const w = Object.fromEntries(u.windows.map((x) => [x.name, x]));
  assert.strictEqual(w['5h'].pct, 40);
  assert.strictEqual(w.weekly.pct, 17);
  assert.strictEqual(w.weekly.resetsAt, new Date(1796605200 * 1000).toISOString());
});

test('a rejected answer puts the binding window at 100 percent, with the unified reset', function () {
  const u = cs.usageFromHeaders(
    answer(429, {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-reset': '1796400000',
    }),
  );
  assert.strictEqual(u.windows[0].name, '5h');
  assert.strictEqual(u.windows[0].pct, 100);
  assert.strictEqual(u.headroomPct, 0);
});

test('an answer with no rate-limit headers is no reading', function () {
  assert.strictEqual(cs.usageFromHeaders(answer(500, {})), null);
});

test('readFallback: the saved session first, then the headers; each reading keeps its source', async function () {
  const ctx = makeCtx();
  addAccount(ctx, 'solo', 'tok-solo');
  let probes = 0;
  const probeFetch = async () => (probes++, answer(200, UNIFIED));
  const r = await cs.readFallback(ctx, 'solo', ctx.store.getProfile('solo'), { nowMs: NOW, probeFetch, ...noSession });
  assert.strictEqual(r.source, 'headers');
  assert.strictEqual(r.readAt, NOW);
  assert.strictEqual(probes, 1);
  // inside the interval it is served from the cache, not asked again
  const again = await cs.readFallback(ctx, 'solo', ctx.store.getProfile('solo'), {
    nowMs: NOW + 60e3,
    probeFetch,
    ...noSession,
  });
  assert.strictEqual(again.cached, true);
  assert.strictEqual(probes, 1);
  // a working session wins over the headers
  const ctx2 = makeCtx();
  addAccount(ctx2, 'web1', 'tok-web1');
  const webBody = { seven_day: { utilization: 100, resets_at: '2026-12-04T10:00:00+00:00' } };
  const webFetch = async (url) =>
    url.indexOf('/usage') !== -1
      ? { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => webBody }
      : { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [{ uuid: 'org-1' }] };
  const w = await cs.readFallback(ctx2, 'web1', ctx2.store.getProfile('web1'), {
    nowMs: NOW,
    webFetch,
    findSession: () => ({ cookie: 'c=1', org: 'org-1' }),
    probeFetch: async () => assert.fail('the headers are not needed'),
  });
  assert.strictEqual(w.source, 'web');
});

test('a failing source backs off with doubling waits and is not asked inside them', async function () {
  const ctx = makeCtx();
  addAccount(ctx, 'solo', 'tok-solo');
  let probes = 0;
  const probeFetch = async () => (probes++, answer(500, {}));
  const blob = ctx.store.getProfile('solo');
  const r1 = await cs.readFallback(ctx, 'solo', blob, { nowMs: NOW, probeFetch, ...noSession });
  assert.strictEqual(r1.usage, null);
  await cs.readFallback(ctx, 'solo', blob, { nowMs: NOW + 60e3, probeFetch, ...noSession });
  assert.strictEqual(probes, 1, 'inside the first wait: no new call');
  await cs.readFallback(ctx, 'solo', blob, { nowMs: NOW + 6 * 60e3, probeFetch, ...noSession });
  assert.strictEqual(probes, 2);
  await cs.readFallback(ctx, 'solo', blob, { nowMs: NOW + 12 * 60e3, probeFetch, ...noSession });
  assert.strictEqual(probes, 2, 'the second wait is twice as long');
});

test('a 401 from the probe marks the login dead', async function () {
  const ctx = makeCtx();
  addAccount(ctx, 'solo', 'tok-solo');
  const r = await cs.readFallback(ctx, 'solo', ctx.store.getProfile('solo'), {
    nowMs: NOW,
    probeFetch: async () => answer(401, {}),
    ...noSession,
  });
  assert.strictEqual(r.usage, null);
  assert.strictEqual(r.dead, true);
});

test('two logins holding the same token: only one gets the headers, the other is told what to do', async function () {
  const ctx = makeCtx();
  addAccount(ctx, 'alpha', 'tok-same');
  addAccount(ctx, 'beta', 'tok-same');
  let probes = 0;
  const probeFetch = async () => (probes++, answer(200, UNIFIED));
  const opts = { nowMs: NOW, probeFetch, activeCli: 'beta', ...noSession };
  const a = await cs.readFallback(ctx, 'alpha', ctx.store.getProfile('alpha'), opts);
  assert.strictEqual(a.usage, null);
  assert.strictEqual(a.duplicateOf, 'beta');
  assert.match(a.reason, /keyflip login alpha/);
  const b = await cs.readFallback(ctx, 'beta', ctx.store.getProfile('beta'), opts);
  assert.strictEqual(b.source, 'headers');
  assert.strictEqual(probes, 1);
});

test('ownerSteps lists a duplicated login with the exact action and raises it once', async function () {
  const ctx = makeCtx();
  addAccount(ctx, 'alpha', 'tok-same');
  addAccount(ctx, 'beta', 'tok-same');
  addAccount(ctx, 'gamma', 'tok-own');
  const steps = await cs.ownerSteps(ctx, { nowMs: NOW, activeCli: 'beta' });
  assert.deepStrictEqual(
    steps.map((s) => [s.name, s.kind, s.fix]),
    [['alpha', 'login-duplicate', 'keyflip login alpha']],
  );
  assert.strictEqual(needshuman.list(ctx).length, 1);
  await cs.ownerSteps(ctx, { nowMs: NOW + 1000, activeCli: 'beta' });
  assert.strictEqual(needshuman.list(ctx).length, 1, 'the same step is one notice');
  // after a proper sign-in the notice closes
  ctx.store.setProfile('alpha', blobOf('tok-alpha-own', ['user:inference']));
  assert.deepStrictEqual(await cs.ownerSteps(ctx, { nowMs: NOW + 2000, activeCli: 'beta' }), []);
  assert.strictEqual(needshuman.list(ctx).length, 0);
});

test('usageForProfiles: an inference-only login the endpoint refuses is read from the headers, with its source', async function () {
  const ctx = makeCtx();
  addAccount(ctx, 'solo', 'tok-solo');
  const out = await usage.usageForProfiles(ctx, ['solo'], {
    fetch: refuse403,
    probeFetch: async () => answer(200, UNIFIED),
    findSession: () => null,
    lock: false,
    nowMs: NOW,
  });
  assert.strictEqual(out.solo.status, 'ok');
  assert.strictEqual(out.solo.source, 'headers');
  assert.strictEqual(out.solo.usage.sevenDay.pct, 17);
  // the shared cache carries the source, so every caller sees it
  const cached = await usage.usageForProfiles(ctx, ['solo'], { fetch: refuse403, lock: false, nowMs: NOW + 120e3 });
  assert.strictEqual(cached.solo.source, 'headers');
  assert.strictEqual(cached.solo.cached, true);
});

test('state files of keyflip itself are never accounts', function () {
  const ctx = makeCtx();
  addAccount(ctx, 'solo', 'tok-solo');
  ['codexbar-usage', 'usage-panel', 'limit-watch', 'usage-sources'].forEach((n) =>
    profiles.write(ctx.configDir, { name: n }),
  );
  assert.deepStrictEqual(profiles.list(ctx.configDir), ['solo']);
});
