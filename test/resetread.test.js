// resetread.js: where the weekly reset time comes from when the usage endpoint will not say.
// Offline: injected fetch / session finder, temp config dirs (makeCtx), no real browser or keychain.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import * as core from '../src/core.js';
import * as config from '../src/config.js';
import * as resetread from '../src/resetread.js';
import { makeCtx, writeClaude } from './helpers.js';

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-12-01T12:00:00Z'); // a Tuesday

function login(ctx, email, uid, tok) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
}
function throttledFetch() {
  return async function () {
    return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) };
  };
}
function writeCacheFile(ctx, accounts) {
  fs.mkdirSync(ctx.configDir, { recursive: true });
  fs.writeFileSync(resetread.cachePath(ctx), JSON.stringify({ version: 1, accounts: accounts }));
}

test('K3: live 429 with a cached reset in the past -> the cache value rolled +7 days, estimated', async function () {
  const ctx = makeCtx();
  login(ctx, 'one@example.test', 'u1', 'T' + 'K1');
  core.addCurrent(ctx);
  const past = '2026-11-27T10:00:00.000Z'; // last Friday
  writeCacheFile(ctx, { one: { resetsAt: past, source: 'live', readAt: '2026-11-25T09:00:00.000Z' } });
  const r = await resetread.readReset(ctx, 'one', { fetch: throttledFetch(), nowMs: NOW, cacheTtlMs: 0, web: false });
  assert.strictEqual(r.source, 'cache');
  assert.strictEqual(r.estimated, true);
  assert.strictEqual(r.resetsAt, new Date(Date.parse(past) + 7 * DAY).toISOString());
  assert.strictEqual(r.readAt, '2026-11-25T09:00:00.000Z', 'the time of the reading it came from');
  // a cached value still ahead is used as is (not estimated)
  writeCacheFile(ctx, { one: { resetsAt: '2026-12-04T10:00:00Z', source: 'live', readAt: null } });
  const ahead = await resetread.readReset(ctx, 'one', { info: { status: 'throttled' }, nowMs: NOW, web: false });
  assert.deepStrictEqual([ahead.source, ahead.estimated, ahead.resetsAt], ['cache', false, '2026-12-04T10:00:00.000Z']);
});

test('K3: a cached value weeks old rolls by whole weeks until it is ahead', function () {
  const from = Date.parse('2026-11-06T10:00:00Z');
  const rolled = resetread.rollForward(from, NOW);
  assert.strictEqual(new Date(rolled).toISOString(), '2026-12-04T10:00:00.000Z');
  assert.strictEqual(resetread.rollForward(NOW + 1000, NOW), NOW + 1000, 'a future value is left alone');
});

test('K3: no live reading and no cache -> the seed; the seed is ignored once any reading exists', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.resetSeed', 'one=2026-11-27T10:00:00Z,two=2026-12-05T10:00:00Z');
  const one = await resetread.readReset(ctx, 'one', { info: null, nowMs: NOW, web: false });
  assert.deepStrictEqual(
    [one.source, one.estimated, one.resetsAt, one.readAt],
    ['seed', true, '2026-12-04T10:00:00.000Z', null],
  );
  const two = await resetread.readReset(ctx, 'two', { info: null, nowMs: NOW, web: false });
  assert.strictEqual(two.resetsAt, '2026-12-05T10:00:00.000Z');
  assert.strictEqual(await resetread.readReset(ctx, 'three', { info: null, nowMs: NOW, web: false }), null);
  // one plain ISO date seeds every account
  config.set(ctx, 'autoswitch.resetSeed', '2026-12-06T10:00:00Z');
  assert.strictEqual((await resetread.readReset(ctx, 'three', { info: null, nowMs: NOW, web: false })).source, 'seed');
  // a live reading for 'one' is cached; afterwards the seed never applies to it, even when the live read fails
  const live = { status: 'ok', usage: { sevenDay: { pct: 30, resetsAt: '2026-12-03T08:00:00Z' } } };
  const r1 = await resetread.readReset(ctx, 'one', { info: live, nowMs: NOW, web: false });
  assert.deepStrictEqual([r1.source, r1.estimated, r1.resetsAt], ['live', false, '2026-12-03T08:00:00.000Z']);
  const r2 = await resetread.readReset(ctx, 'one', { info: { status: 'throttled' }, nowMs: NOW + DAY, web: false });
  assert.deepStrictEqual([r2.source, r2.resetsAt], ['cache', '2026-12-03T08:00:00.000Z']);
});

test('a last good reading whose reset is still ahead counts before the cache', async function () {
  const ctx = makeCtx();
  writeCacheFile(ctx, { one: { resetsAt: '2026-11-20T10:00:00Z', source: 'live', readAt: null } });
  const info = { status: 'throttled', lastGood: { sevenDay: { pct: 50, resetsAt: '2026-12-02T10:00:00Z' } } };
  const r = await resetread.readReset(ctx, 'one', { info: info, nowMs: NOW, web: false });
  assert.deepStrictEqual([r.source, r.estimated], ['last-good', false]);
  assert.strictEqual(resetread.readCache(ctx).one.resetsAt, '2026-12-02T10:00:00.000Z', 'cache updated');
});

test('web: the saved session is read over HTTP; then Chrome; the screenshot step says unavailable', async function () {
  const ctx = makeCtx();
  const calls = [];
  const webFetch = async function (url) {
    calls.push(url);
    if (/\/api\/organizations\/org-1\/usage$/.test(url))
      return { ok: true, json: async () => ({ seven_day: { utilization: 12, resets_at: '2026-12-05T10:00:00Z' } }) };
    return { ok: false, status: 404 };
  };
  const findSession = function () {
    return { cookie: 'sessionKey=' + 'x', org: 'org-1' };
  };
  const r = await resetread.readReset(ctx, 'one', {
    info: null,
    nowMs: NOW,
    findSession: findSession,
    webFetch: webFetch,
  });
  assert.deepStrictEqual([r.source, r.estimated, r.resetsAt], ['web', false, '2026-12-05T10:00:00.000Z']);
  assert.ok(calls.every((u) => u.indexOf('https://claude.ai/api/') === 0));

  const ctx2 = makeCtx();
  const ui = { readUsageReset: async () => ({ resetsAt: '2026-12-06T10:00:00Z' }) };
  const r2 = await resetread.readReset(ctx2, 'one', {
    info: null,
    nowMs: NOW,
    findSession: () => null,
    webFetch: webFetch,
    ui: ui,
  });
  assert.deepStrictEqual([r2.source, r2.resetsAt], ['chrome', '2026-12-06T10:00:00.000Z']);

  const ctx3 = makeCtx();
  const trace = [];
  const r3 = await resetread.readReset(ctx3, 'one', {
    info: null,
    nowMs: NOW,
    findSession: () => null,
    webFetch: webFetch,
    ui: null,
    seed: '',
    trace: trace,
  });
  assert.strictEqual(r3, null, 'nothing is invented');
  assert.ok(trace.indexOf('screenshot: unavailable') !== -1, trace.join(' | '));
  // a failed web read is not retried on the next tick
  const trace2 = [];
  await resetread.readReset(ctx3, 'one', {
    info: null,
    nowMs: NOW + 60000,
    findSession: () => null,
    ui: null,
    trace: trace2,
  });
  assert.ok(/web: retried after/.test(trace2.join(' | ')), trace2.join(' | '));
});

test('web: an account without a saved browser session is not read (no keychain, no live browser)', async function () {
  const ctx = makeCtx();
  let fetched = false;
  const r = await resetread.readReset(ctx, 'one', {
    info: null,
    nowMs: NOW,
    seed: '',
    webFetch: async function () {
      fetched = true;
      return { ok: false };
    },
    ui: null,
  });
  assert.strictEqual(r, null);
  assert.strictEqual(fetched, false);
});

test('K4: reset-cache.json never holds a cookie or a token from its input', async function () {
  const ctx = makeCtx();
  const token = 'sk-ant-' + 'oat01-' + 'FAKEtokenFAKEtoken';
  const cookie = 'sessionKey=' + 'sk-ant-sid01-' + 'FAKEcookieFAKE';
  const info = {
    status: 'ok',
    accessToken: token,
    usage: { sevenDay: { pct: 10, resetsAt: '2026-12-04T10:00:00Z', token: token } },
    headers: { cookie: cookie },
  };
  await resetread.readReset(ctx, 'one', { info: info, nowMs: NOW, web: false });
  await resetread.readReset(ctx, 'two', {
    info: null,
    nowMs: NOW,
    findSession: () => ({ cookie: cookie, org: 'org-1' }),
    webFetch: async () => ({
      ok: true,
      json: async () => ({ seven_day: { utilization: 1, resets_at: '2026-12-05T10:00:00Z' }, token: token }),
    }),
  });
  // remember() refuses junk outright
  assert.strictEqual(resetread.remember(ctx, 'three', cookie, 'live', NOW), null);
  assert.strictEqual(resetread.remember(ctx, 'three', '2026-12-04T10:00:00Z', token, NOW), null);
  const text = fs.readFileSync(resetread.cachePath(ctx), 'utf8');
  assert.strictEqual(text.indexOf('FAKEtoken'), -1);
  assert.strictEqual(text.indexOf('FAKEcookie'), -1);
  assert.strictEqual(text.indexOf('sessionKey'), -1);
  const j = JSON.parse(text);
  assert.deepStrictEqual(Object.keys(j.accounts).sort(), ['one', 'two']);
  Object.keys(j.accounts).forEach(function (n) {
    assert.deepStrictEqual(Object.keys(j.accounts[n]).sort(), ['readAt', 'resetsAt', 'source']);
  });
  assert.strictEqual((fs.statSync(resetread.cachePath(ctx)).mode & 0o777).toString(8), '600');
});
