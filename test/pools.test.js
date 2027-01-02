// Tests for src/pools.js: every pool in one reading, display rules, "will expire unused", the three exceptions.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as exceptions from '../src/exceptions.js';
import * as history from '../src/history.js';
import * as config from '../src/config.js';
import * as ledger from '../src/ledger.js';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, assertPrivateMode, homeEnv, slow } from './helpers.js';

const NOW = Date.parse('2026-12-02T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const H = 3600 * 1000;

function ctxFor(t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
const none = {
  claude: async () => [],
  agy: async () => [],
  kiro: async () => [],
  codex: async () => [],
  keysmith: async () => [],
  qoder: async () => [],
  copilot: async () => [],
  recorded: async () => [],
};
const P = (f) => pools.makePool(Object.assign({ source: 'x', account: 'a', pool: 'p' }, f), NOW);

test('used is shown first, then what is left, never full/empty words', () => {
  const snap = {
    pools: [P({ source: 'claude', account: 'acc', pool: 'weekly', used: 45, resetsAt: iso(NOW + 30 * H) })],
    willExpireUnused: [],
  };
  const text = pools.renderText(snap);
  assert.match(text, /45% used, 55% left/);
  assert.ok(text.indexOf('used') < text.indexOf('left'));
  assert.doesNotMatch(text, /\b(empty|full|boş|dolu)\b/i);
});

test('API credits are exact numbers with their expiry; Qoder shows no expiry', () => {
  const api = P({
    source: 'api',
    account: 'gmail',
    pool: 'promo',
    kind: 'balance',
    unit: 'usd',
    left: 68.24,
    used: 0,
    expiresAt: '2026-12-09T00:00:00Z',
    asOf: iso(NOW),
  });
  const q = P({
    source: 'qoder',
    account: 'Free',
    pool: 'credits',
    kind: 'balance',
    unit: 'credits',
    used: 1700,
    total: 2000,
    noExpiry: true,
    asOf: iso(NOW),
  });
  const text = pools.renderText({ pools: [api, q], willExpireUnused: [] });
  assert.match(text, /\$0\.00 used, \$68\.24 left/);
  assert.match(text, /expires 9 Dec 2026/);
  assert.match(text, /1700 used, 300 left of 2000/);
  assert.match(text, /no expiry/);
  assert.strictEqual(q.willExpireUnused, false);
});

test('will-expire-unused: soonest first, 5h windows and no-expiry pools are never flagged', async (t) => {
  const ctx = ctxFor(t);
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      recorded: async () => [
        P({
          pool: 'late',
          kind: 'balance',
          unit: 'usd',
          used: 0,
          left: 50,
          total: 50,
          expiresAt: iso(NOW + 5 * 24 * H),
          asOf: iso(NOW),
        }),
        P({
          pool: 'soon',
          kind: 'balance',
          unit: 'usd',
          used: 10,
          left: 40,
          total: 50,
          expiresAt: iso(NOW + 30 * H),
          asOf: iso(NOW),
        }),
        P({ pool: '5h', used: 1, resetsAt: iso(NOW + 2 * H), asOf: iso(NOW) }),
        P({ pool: 'free', kind: 'balance', unit: 'credits', used: 0, total: 10, noExpiry: true, asOf: iso(NOW) }),
        P({
          pool: 'spent',
          kind: 'balance',
          unit: 'usd',
          used: 49,
          left: 1,
          total: 50,
          expiresAt: iso(NOW + 30 * H),
          asOf: iso(NOW),
        }),
      ],
    }),
  });
  assert.deepStrictEqual(
    snap.willExpireUnused.map((e) => e.label.split(' ').pop()),
    ['soon', 'late'],
  );
});

test('one broken reader is one row with a reason, not an exception', async (t) => {
  const ctx = ctxFor(t);
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      kiro: async () => {
        throw new Error('boom');
      },
    }),
  });
  assert.strictEqual(snap.pools.length, 1);
  assert.match(snap.pools[0].reason, /reader failed: boom/);
});

test('record keeps exact cents and expiry, replaces the same pool, mode 0600', (t) => {
  const ctx = ctxFor(t);
  pools.recordPool(
    ctx,
    { source: 'api', account: 'gmail', pool: 'promo', unit: 'usd', left: '68.24', expires: '2026-12-09T00:00:00Z' },
    { nowMs: NOW },
  );
  pools.recordPool(
    ctx,
    { source: 'api', account: 'gmail', pool: 'promo', unit: 'usd', left: '60.10', expires: '2026-12-09T00:00:00Z' },
    { nowMs: NOW },
  );
  const d = JSON.parse(fs.readFileSync(pools.recordsPathForTest(ctx), 'utf8'));
  assert.strictEqual(d.records.length, 1);
  assert.strictEqual(d.records[0].left, 60.1);
  assert.strictEqual(fs.statSync(pools.recordsPathForTest(ctx)).mode & 0o777, 0o600);
  assert.throws(() => pools.recordPool(ctx, { source: 'api', account: 'x', pool: 'y' }), /--used or --left/);
});

test('watch raises the three exceptions, writes history, closes them when the condition clears', async (t) => {
  const ctx = ctxFor(t);
  let phase = 1;
  const deps = () => ({
    nowMs: NOW,
    notify: false,
    readers: Object.assign({}, none, {
      claude: async () =>
        phase === 1
          ? [
              P({
                source: 'claude',
                account: 'burn',
                pool: 'weekly',
                used: 85,
                resetsAt: iso(NOW + 5 * 24 * H),
                asOf: iso(NOW),
              }), // 2 of 7 days gone, 85 % used
              P({ source: 'claude', account: 'dead', pool: '5h', state: 'auth-error', reason: 'no-token' }),
            ]
          : [
              P({
                source: 'claude',
                account: 'burn',
                pool: 'weekly',
                used: 30,
                resetsAt: iso(NOW + 5 * 24 * H),
                asOf: iso(NOW),
              }),
            ],
      recorded: async () =>
        phase === 1
          ? [
              P({
                source: 'api',
                account: 'gmail',
                pool: 'promo',
                kind: 'balance',
                unit: 'usd',
                used: 10,
                left: 90,
                total: 100,
                expiresAt: iso(NOW + 40 * H),
                asOf: iso(NOW),
              }),
            ]
          : [],
    }),
  });
  const w = await pools.watch(ctx, deps());
  assert.deepStrictEqual(w.raised.map((e) => e.type).sort(), [
    'pool-burning-fast',
    'pool-expiring-unused',
    'reader-auth-error',
  ]);
  assert.strictEqual(history.readPoolsHistory(ctx).length, 1);
  assert.strictEqual(exceptions.list(ctx, { open: true }).length, 3);
  phase = 2;
  const w2 = await pools.watch(ctx, deps());
  assert.strictEqual(w2.closed.length, 3);
  assert.strictEqual(exceptions.list(ctx, { open: true }).length, 0);
});

test('a pool 80 % used late in its week, or expiring in 3 days, raises nothing', () => {
  const late = P({ pool: 'weekly', used: 90, resetsAt: iso(NOW + 1 * 24 * H), asOf: iso(NOW) }); // 6 of 7 days gone
  const far = P({
    pool: 'promo',
    kind: 'balance',
    unit: 'usd',
    used: 0,
    left: 5,
    total: 5,
    expiresAt: iso(NOW + 72 * H),
    asOf: iso(NOW),
  });
  assert.deepStrictEqual(pools.evaluate({ pools: [late, far] }, NOW), []);
});

test('watchIfDue runs at most once an hour', async (t) => {
  const ctx = ctxFor(t);
  const deps = { nowMs: NOW, notify: false, readers: none };
  assert.ok(await pools.watchIfDue(ctx, deps));
  assert.strictEqual(await pools.watchIfDue(ctx, Object.assign({}, deps, { nowMs: NOW + 20 * 60000 })), null);
  assert.ok(await pools.watchIfDue(ctx, Object.assign({}, deps, { nowMs: NOW + 61 * 60000 })));
});

test('keysmith reader measures a capped adapter from rotated and current logs', async (t) => {
  const ctx = ctxFor(t);
  const ks = path.join(ctx.home, 'ks');
  fs.mkdirSync(ks);
  fs.writeFileSync(
    path.join(ks, 'usage.jsonl.2026-11'),
    JSON.stringify({ ts: '2026-11-20T10:00:00Z', adapter: 'cap-a', cost: { usd: 7 } }) + '\n',
  );
  fs.writeFileSync(
    path.join(ks, 'usage.jsonl'),
    JSON.stringify({ ts: '2026-12-01T10:00:00Z', adapter: 'cap-a', cost: { usd: 0.34 } }) + '\n',
  );
  const cfg = path.join(ctx.home, 'ks.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({ limits: { spend: { 'cap-a': { usd: 8, since: '2026-11-12', until: '2026-12-09' } } } }),
  );
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    keysmithDir: ks,
    keysmithConfig: cfg,
    readers: {
      claude: none.claude,
      agy: none.agy,
      kiro: none.kiro,
      codex: none.codex,
      qoder: none.qoder,
      copilot: none.copilot,
      recorded: none.recorded,
    },
  });
  const cap = snap.pools.find((p) => p.account === 'cap-a');
  assert.strictEqual(cap.used, 7.34);
  assert.strictEqual(cap.left, 0.66);
  assert.match(cap.expiresAt, /^2026-12-09/);
});

test('keysmith caps: a window that is over and a source that is off show ended, a live one does not (FAB-4848)', async (t) => {
  const ctx = ctxFor(t);
  const ks = path.join(ctx.home, 'ks');
  fs.mkdirSync(ks);
  const line = (ts, adapter, usd) => JSON.stringify({ ts: ts, adapter: adapter, cost: { usd: usd } }) + '\n';
  fs.writeFileSync(
    path.join(ks, 'usage.jsonl'),
    line('2026-11-25T10:00:00Z', 'over', 3) +
      line('2026-12-01T10:00:00Z', 'over', 4) + // the first day after the window: not the cap's
      line('2026-12-01T10:00:00Z', 'nested', 1) +
      line('2026-12-01T10:00:00Z', 'off', 2) +
      line('2026-12-01T10:00:00Z', 'shut', 2) +
      line('2026-12-01T10:00:00Z', 'on', 2),
  );
  const open = { usd: 10, since: '2026-11-12', until: '2026-12-04' };
  const cfg = path.join(ctx.home, 'config.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      adapters: { off: { disabled: true }, on: { disabled: false }, shut: {} },
      limits: {
        spend: {
          over: { usd: 10, since: '2026-11-12', until: '2026-12-01' },
          off: open,
          on: open,
          adapters: { nested: { usd: 5, since: '2026-11-12', until: '2026-12-02' }, shut: 10 },
        },
      },
    }),
  );
  const closedFile = path.join(ctx.home, 'closed-sources.json');
  fs.writeFileSync(closedFile, JSON.stringify({ closed: { shut: { reason: 'test' } } }));
  const readers = Object.assign({}, none);
  delete readers.keysmith;
  const read = () => pools.readPools(ctx, { nowMs: NOW, keysmithDir: ks, keysmithConfig: cfg, readers: readers });
  const snap = await read();
  const cap = (n) => snap.pools.find((p) => p.account === n && p.pool === 'spend cap');

  assert.strictEqual(cap('over').state, 'ended');
  assert.strictEqual(cap('over').reason, 'its window ended 2026-12-01');
  assert.strictEqual(cap('over').used, 3);
  assert.strictEqual(cap('over').left, null);
  assert.strictEqual(cap('nested').state, 'ended'); // a windowed cap under limits.spend.adapters
  assert.strictEqual(cap('nested').total, 5);
  assert.strictEqual(cap('off').state, 'ended');
  assert.match(cap('off').reason, /disabled in keysmith/);
  assert.strictEqual(cap('shut').state, 'ended');
  assert.match(cap('shut').reason, /closed in keysmith/);
  assert.strictEqual(cap('on').state, 'live');
  assert.strictEqual(cap('on').left, 8);

  // only the live cap can expire unused, in the list and as an exception
  assert.deepStrictEqual(
    snap.willExpireUnused.map((e) => e.label),
    [cap('on').label],
  );
  const raised = pools.evaluate(snap, NOW + 24 * H).filter((e) => e.type === 'pool-expiring-unused');
  assert.deepStrictEqual(
    raised.map((e) => e.target),
    ['keysmith:on:spend cap'],
  );
  const row = pools
    .renderText(snap, ctx)
    .split('\n')
    .find((l) => /^keysmith +over /.test(l));
  assert.match(row, /\$3\.00 used of \$10\.00 \(30% used\), ended: its window ended 2026-12-01 {2}\(ended,/);
  assert.doesNotMatch(row, /left|expires/);

  // keysmith refuses paid sources when the shutoff file cannot be used, so no cap is live then
  fs.writeFileSync(closedFile, '{ not json');
  const broken = (await read()).pools.find((p) => p.account === 'on' && p.pool === 'spend cap');
  assert.strictEqual(broken.state, 'ended');
  assert.match(broken.reason, /closed-sources\.json cannot be read/);
});

test('pools.allocations: rows say what the account is for, an account nobody reads has a row with the reason (FAB-4848)', async (t) => {
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.allocations', {
    'api:acc-a': 'tests of one project only',
    'api:acc-b': 'general use, ask me@example.com',
    'qoder:acc-c': 'reviews',
    'x:nobody': 'nothing reads this source',
    kiro: 'all writing work',
  });
  const readers = Object.assign({}, none, {
    kiro: async () => [P({ source: 'kiro', account: 'k1', pool: 'monthly', used: 10, asOf: iso(NOW) })],
    qoder: async () => {
      throw new Error('the reader found no login');
    },
    recorded: async () => [P({ source: 'api', account: 'acc-a', pool: 'promo', unit: 'usd', used: 0, left: 5 })],
  });
  const snap = await pools.readPools(ctx, { nowMs: NOW, readers: readers });
  const row = (s, a) => snap.pools.filter((p) => p.source === s && p.account === a);

  assert.strictEqual(row('api', 'acc-a').length, 1);
  assert.strictEqual(row('api', 'acc-a')[0].allocation, 'tests of one project only');
  assert.strictEqual(row('kiro', 'k1')[0].allocation, 'all writing work');
  assert.strictEqual(row('api', 'acc-b')[0].state, 'unknown');
  assert.match(row('api', 'acc-b')[0].reason, /not in the reader's account list/);
  assert.match(row('qoder', 'acc-c')[0].reason, /the reader found no login/); // the reader's own reason, not a guess
  assert.strictEqual(row('x', 'nobody').length, 1);
  const text = pools.renderText(snap, ctx);
  assert.match(text, /acc-a .* - for: tests of one project only/);
  assert.match(text, /acc-b .*not read: this account is not in the reader's account list/);
  assert.doesNotMatch(text, /me@example\.com/);

  // a source left out of this reading says nothing about its accounts
  const part = await pools.readPools(ctx, { nowMs: NOW, readers: readers, skip: ['qoder', 'recorded', 'api'] });
  assert.deepStrictEqual(
    part.pools.map((p) => p.source),
    ['kiro'],
  );
});

test('a reading older than its own reset is stale, and a balance with no total prints only what is left', () => {
  const old = P({ pool: 'weekly', used: 100, resetsAt: iso(NOW - 24 * H), asOf: iso(NOW) });
  assert.strictEqual(old.state, 'stale');
  const credits = P({
    source: 'agy',
    pool: 'credits',
    kind: 'balance',
    unit: 'credits',
    left: 0,
    noExpiry: true,
    asOf: iso(NOW),
  });
  assert.doesNotMatch(pools.renderText({ pools: [credits], willExpireUnused: [] }), /\? used/);
});

test('the running gateway figure replaces the log sum for the failover key', async (t) => {
  const ctx = ctxFor(t);
  const ks = path.join(ctx.home, 'ks2');
  fs.mkdirSync(ks);
  fs.writeFileSync(
    path.join(ks, 'usage.jsonl'),
    JSON.stringify({ ts: '2026-12-01T10:00:00Z', adapter: 'cap-a', cost: { usd: 7.59 } }) + '\n',
  );
  const cfg = path.join(ctx.home, 'ks2.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({ limits: { spend: { 'cap-a': { usd: 8, since: '2026-11-12', until: '2026-12-09' } } } }),
  );
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    keysmithDir: ks,
    keysmithConfig: cfg,
    gatewayCap: async () => ({ adapter: 'cap-a', spent: 7.34 }),
    readers: {
      claude: none.claude,
      agy: none.agy,
      kiro: none.kiro,
      codex: none.codex,
      qoder: none.qoder,
      copilot: none.copilot,
      recorded: none.recorded,
    },
  });
  assert.strictEqual(snap.pools.find((p) => p.account === 'cap-a').used, 7.34);
});

test('a Claude account whose saved login holds no OAuth token is a reader auth error', async (t) => {
  const ctx = ctxFor(t);
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      claude: async () => [
        P({
          source: 'claude',
          account: 'a',
          pool: '5h',
          state: 'auth-error',
          reason: 'the saved CLI login holds no OAuth access token',
        }),
      ],
    }),
  });
  assert.strictEqual(snap.pools[0].state, 'auth-error');
  assert.strictEqual(pools.evaluate(snap, NOW)[0].type, 'reader-auth-error');
});

// ---- Codex: the API reading in tool-usage.json beats the local session record (FAB-2682) ----
function codexLocal(ctx, rl) {
  const f = path.join(ctx.home, '.codex', 'sessions', '2026', '11', '25', 'rollout-2026-11-25T07-00-00-aaaa.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(
    f,
    JSON.stringify({
      timestamp: '2026-11-25T07:00:00Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: {}, rate_limits: rl },
    }) + '\n',
  );
}
function codexCache(ctx, entries) {
  fs.mkdirSync(ctx.configDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'tool-usage.json'), JSON.stringify({ codex: entries }) + '\n');
}
async function codexRows(ctx) {
  const snap = await pools.readPools(ctx, {
    now: () => NOW,
    skip: ['claude', 'agy', 'kiro', 'keysmith', 'qoder', 'copilot', 'recorded'],
    prov: { env: {} },
  });
  return snap.pools.filter((p) => p.source === 'codex');
}
const secs = (ms) => Math.floor(ms / 1000);
const WEEK = { window_minutes: 10080 };

test('codex: a fresh API reading replaces an old local snapshot that predates its reset', async (t) => {
  const ctx = ctxFor(t);
  codexLocal(ctx, { secondary: Object.assign({ used_percent: 100, resets_at: secs(NOW - 6 * 24 * H) }, WEEK) });
  codexCache(ctx, {
    acct1: {
      used: 0,
      left: 100,
      resetsAt: iso(NOW + 7 * 24 * H),
      readAt: NOW - 60 * 1000,
      source: 'codex-api',
      pool: 'weekly',
      live: true,
    },
  });
  const rows = await codexRows(ctx);
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  assert.strictEqual(rows[0].account, 'acct1');
  assert.strictEqual(rows[0].pool, 'weekly');
  assert.strictEqual(rows[0].used, 0);
  assert.strictEqual(rows[0].state, 'live');
  assert.ok(rows[0].ageSeconds < 7200 && rows[0].ageSeconds === 60, String(rows[0].ageSeconds));
  assert.strictEqual(rows[0].note, 'codex-api');
});

test('codex: only an old local snapshot (its window already reset) is unknown with no figure', async (t) => {
  const ctx = ctxFor(t);
  codexLocal(ctx, { secondary: Object.assign({ used_percent: 100, resets_at: secs(NOW - 6 * 24 * H) }, WEEK) });
  const rows = await codexRows(ctx);
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  assert.strictEqual(rows[0].state, 'unknown');
  assert.strictEqual(rows[0].used, null);
  assert.strictEqual(rows[0].usedPct, null);
  assert.match(rows[0].reason, /no Codex reading since its reset/);
});

test('codex: a local snapshot whose window is still open stays the fallback when the cache has no row', async (t) => {
  const ctx = ctxFor(t);
  codexLocal(ctx, { secondary: Object.assign({ used_percent: 42, resets_at: secs(NOW + 2 * 24 * H) }, WEEK) });
  const rows = await codexRows(ctx);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].account, 'default');
  assert.strictEqual(rows[0].used, 42);
  assert.strictEqual(rows[0].state, 'live');
});

test('codex: an API reading older than two hours is stale and its age is exact', async (t) => {
  const ctx = ctxFor(t);
  codexCache(ctx, {
    acct1: {
      used: 30,
      left: 70,
      resetsAt: iso(NOW + 3 * 24 * H),
      readAt: NOW - 3 * H,
      source: 'codex-api',
      pool: 'weekly',
    },
  });
  const rows = await codexRows(ctx);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'stale');
  assert.strictEqual(rows[0].ageSeconds, 3 * 3600);
  assert.strictEqual(rows[0].used, 30);
});

test('codex: an API reading whose window reset afterwards is stale with no figure; entries without a number are skipped', async (t) => {
  const ctx = ctxFor(t);
  codexCache(ctx, {
    acct1: {
      used: 88,
      left: 12,
      resetsAt: iso(NOW - 2 * H),
      readAt: NOW - 20 * H,
      source: 'codex-api',
      pool: 'weekly',
    },
    acct2: { reason: 'the usage call answered HTTP 401' },
  });
  const rows = await codexRows(ctx);
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  assert.strictEqual(rows[0].account, 'acct1');
  assert.strictEqual(rows[0].state, 'stale');
  assert.strictEqual(rows[0].used, null);
  assert.match(rows[0].reason, /window reset after this reading/);
});

test('codex: the API row wins only for its own pool; another local window is still shown', async (t) => {
  const ctx = ctxFor(t);
  codexLocal(ctx, {
    primary: { used_percent: 10, window_minutes: 300, resets_at: secs(NOW + 2 * H) },
    secondary: Object.assign({ used_percent: 100, resets_at: secs(NOW - 6 * 24 * H) }, WEEK),
  });
  codexCache(ctx, {
    acct1: {
      used: 5,
      left: 95,
      resetsAt: iso(NOW + 5 * 24 * H),
      readAt: NOW - 600 * 1000,
      source: 'codex-api',
      pool: 'weekly',
    },
  });
  const rows = await codexRows(ctx);
  assert.deepStrictEqual(rows.map((r) => r.account + '/' + r.pool).sort(), ['acct1/weekly', 'default/5h']);
});

test('codex: a 5h API reading keeps its pool and beats the local 5h snapshot', async (t) => {
  const ctx = ctxFor(t);
  codexLocal(ctx, {
    primary: { used_percent: 90, window_minutes: 300, resets_at: secs(NOW - 60 * 1000) },
  });
  codexCache(ctx, {
    acct1: {
      used: 20,
      left: 80,
      resetsAt: iso(NOW + 2 * H),
      readAt: NOW - 5 * 60 * 1000,
      source: 'codex-api',
      pool: '5h',
      live: true,
    },
  });
  const rows = await codexRows(ctx);
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  assert.strictEqual(rows[0].account, 'acct1');
  assert.strictEqual(rows[0].pool, '5h');
  assert.strictEqual(rows[0].used, 20);
  assert.strictEqual(rows[0].state, 'live');
});

// ---- Copilot monthly premium requests & parked pools (FAB-3871) ----
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

function runCliPools(ctx, args, stdinText) {
  return spawnSync(process.execPath, [BIN, 'pools'].concat(args), {
    encoding: 'utf8',
    input: stdinText,
    env: Object.assign({}, homeEnv(ctx.home), { KEYFLIP_VCS: 'off' }),
  });
}

test('copilot reader: gh missing or not logged in yields unknown with reason and next-month UTC reset', async (t) => {
  const ctx = ctxFor(t);
  const enoent = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const missingSnap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      copilot: (c, nowMs, deps) => pools.readCopilot(c, nowMs, deps),
    }),
    gh: async () => ({ code: 1, stdout: '', stderr: '', error: enoent, timedOut: false }),
  });
  assert.strictEqual(missingSnap.pools.length, 1);
  const row1 = missingSnap.pools[0];
  assert.strictEqual(row1.source, 'copilot');
  assert.strictEqual(row1.pool, 'monthly premium requests');
  assert.strictEqual(row1.state, 'unknown');
  assert.strictEqual(row1.used, null);
  assert.match(row1.reason, /gh CLI is not installed/);
  assert.strictEqual(row1.resetsAt, '2027-01-01T00:00:00.000Z');

  const unauthSnap = await pools.readPools(ctx, {
    nowMs: Date.parse('2026-11-15T12:00:00Z'),
    readers: Object.assign({}, none, {
      copilot: (c, nowMs, deps) => pools.readCopilot(c, nowMs, deps),
    }),
    gh: async () => ({
      code: 1,
      stdout: '',
      stderr: 'To get started with GitHub CLI, please run: gh auth login',
      error: null,
      timedOut: false,
    }),
  });
  assert.strictEqual(unauthSnap.pools[0].state, 'unknown');
  assert.match(unauthSnap.pools[0].reason, /not logged in/);
  assert.strictEqual(unauthSnap.pools[0].resetsAt, '2026-12-01T00:00:00.000Z');
});

test('copilot reader: sums current-month Copilot usageItems, applies config limit, and treats empty items as unknown', async (t) => {
  const ctx = ctxFor(t);
  const calls = [];
  const ghMock = async (args, opts) => {
    calls.push({ args, opts });
    if (args[1] === '/user') {
      return { code: 0, stdout: JSON.stringify({ login: 'octocat' }), stderr: '', error: null, timedOut: false };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        timePeriod: { year: 2026, month: 12 },
        usageItems: [
          { product: 'Copilot', sku: 'Copilot Premium Request', date: '2026-12-01', grossQuantity: 42.5 },
          { product: 'copilot', sku: 'copilot_premium', date: '2026-12-02', grossQuantity: 17.5 },
          { product: 'Actions', sku: 'Actions Linux', date: '2026-12-02', grossQuantity: 999 },
          { product: 'Copilot', sku: 'Copilot Premium Request', date: '2026-11-30', grossQuantity: 100 },
        ],
      }),
      stderr: '',
      error: null,
      timedOut: false,
    };
  };

  // Default limit = 0 -> left/total are null
  const snapNoLimit = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, { copilot: (c, nowMs, deps) => pools.readCopilot(c, nowMs, deps) }),
    gh: ghMock,
  });
  const r1 = snapNoLimit.pools[0];
  assert.strictEqual(r1.account, 'octocat');
  assert.strictEqual(r1.used, 60);
  assert.strictEqual(r1.left, null);
  assert.strictEqual(r1.total, null);
  assert.strictEqual(r1.state, 'live');
  assert.strictEqual(r1.resetsAt, '2027-01-01T00:00:00.000Z');
  assert.ok(calls[0].opts.timeoutMs > 0 && calls[0].opts.timeoutMs <= 15000);
  assert.deepStrictEqual(calls[1].args, ['api', '/users/octocat/settings/billing/premium_request/usage']);

  // Configured limit -> computes left and renders used before left
  config.set(ctx, 'pools.copilotMonthlyLimit', '300');
  const snapLimit = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, { copilot: (c, nowMs, deps) => pools.readCopilot(c, nowMs, deps) }),
    gh: ghMock,
  });
  const r2 = snapLimit.pools[0];
  assert.strictEqual(r2.used, 60);
  assert.strictEqual(r2.left, 240);
  assert.strictEqual(r2.total, 300);
  const text = pools.renderText(snapLimit);
  assert.match(text, /60 used, 240 left of 300/);

  // Empty usageItems -> unknown, never 0
  const emptySnap = await pools.readPools(ctx, {
    nowMs: NOW,
    fresh: true,
    readers: Object.assign({}, none, { copilot: (c, nowMs, deps) => pools.readCopilot(c, nowMs, deps) }),
    gh: async (args) =>
      args[1] === '/user'
        ? { code: 0, stdout: JSON.stringify({ login: 'octocat' }), stderr: '', error: null, timedOut: false }
        : { code: 0, stdout: JSON.stringify({ usageItems: [] }), stderr: '', error: null, timedOut: false },
  });
  assert.strictEqual(emptySnap.pools[0].state, 'unknown');
  assert.strictEqual(emptySnap.pools[0].used, null);
  assert.match(emptySnap.pools[0].reason, /no Copilot usage items/);
});

test('park, unpark, parked --json round trip and pools --json parked state', async (t) => {
  const ctx = ctxFor(t);
  // Non-copilot requires --until
  await assert.rejects(() => pools.parkPool(ctx, { key: 'kiro', by: 'script:pick' }, { nowMs: NOW }), /--until/);

  // Copilot defaults --until to next monthly reset
  const p1 = await pools.parkPool(
    ctx,
    { key: 'copilot', reason: 'monthly limit hit', by: 'script:pick' },
    { nowMs: NOW },
  );
  assert.strictEqual(p1.key, 'copilot');
  assert.strictEqual(p1.entry.until, '2027-01-01T00:00:00.000Z');
  assertPrivateMode(pools.parkedPathForTest(ctx));

  // parked --json reads only parked.json (no readers invoked, fast)
  const t0 = Date.now();
  const parkedRes = await pools.readParked(ctx, { nowMs: NOW });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 200 * slow(), 'readParked took ' + elapsedMs + 'ms');
  assert.strictEqual(parkedRes.now, '2026-12-02T10:00:00.000Z');
  assert.deepStrictEqual(parkedRes.parked.copilot, {
    since: '2026-12-02T10:00:00.000Z',
    until: '2027-01-01T00:00:00.000Z',
    reason: 'monthly limit hit',
    by: 'script:pick',
  });

  // The command reads the real clock, so its park is set from the real clock too
  const live = ctxFor(t);
  const inAnHour = new Date(Date.now() + 3600_000).toISOString();
  await pools.parkPool(live, { key: 'copilot', until: inAnHour, by: 'script:pick' }, { nowMs: Date.now() });
  const cliParked = runCliPools(live, ['parked', '--json']);
  assert.strictEqual(cliParked.status, 0, cliParked.stderr);
  const cliParkedDoc = JSON.parse(cliParked.stdout);
  assert.ok(cliParkedDoc.parked.copilot);
  assert.ok(cliParkedDoc.now);

  // pools --json and renderText show state parked + parked: { since, until, reason }
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      copilot: async () => [
        pools.makePool(
          {
            source: 'copilot',
            account: 'octocat',
            pool: 'monthly premium requests',
            kind: 'window',
            unit: 'req',
            used: 300,
            left: 0,
            total: 300,
            resetsAt: '2027-01-01T00:00:00.000Z',
            asOf: iso(NOW),
          },
          NOW,
        ),
      ],
    }),
  });
  assert.strictEqual(snap.pools[0].state, 'parked');
  assert.deepStrictEqual(snap.pools[0].parked, {
    since: '2026-12-02T10:00:00.000Z',
    until: '2027-01-01T00:00:00.000Z',
    reason: 'monthly limit hit',
  });
  assert.match(pools.renderText(snap), /parked.*\[parked until 1 Jan 2027: monthly limit hit\]/);

  // Park another key that has no live reader row -> still surfaced as parked
  await pools.parkPool(
    ctx,
    { key: 'claude:work', until: '2026-12-03T00:00:00Z', reason: '5h limit', by: 'script:pick' },
    { nowMs: NOW },
  );
  const snap2 = await pools.readPools(ctx, { nowMs: NOW, readers: none });
  const claudeRow = snap2.pools.find((p) => p.source === 'claude' && p.account === 'work');
  assert.ok(claudeRow);
  assert.strictEqual(claudeRow.state, 'parked');
  assert.strictEqual(claudeRow.parked.until, '2026-12-03T00:00:00.000Z');

  // Unpark removes entry and writes pool.reset manual
  const un = await pools.unparkPool(ctx, { key: 'copilot', by: 'cli:human' }, { nowMs: NOW + 1000 });
  assert.strictEqual(un.removed, true);
  const afterUnpark = await pools.readParked(ctx, { nowMs: NOW + 1000 });
  assert.strictEqual(afterUnpark.parked.copilot, undefined);
  assert.ok(afterUnpark.parked['claude:work']);

  const evs = ledger.query(ctx, { kind: 'pool' });
  assert.deepStrictEqual(
    evs.map((e) => [e.kind, e.tool, e.account, e.owner, e.result]),
    [
      ['pool.parked', 'copilot', null, 'script:pick', 'parked'],
      ['pool.parked', 'claude', 'work', 'script:pick', 'parked'],
      ['pool.reset', 'copilot', null, 'cli:human', 'manual'],
    ],
  );
});

test('park --detect: matches built-in and literal custom patterns, exits 1 on miss, never leaks stdin', async (t) => {
  const ctx = ctxFor(t);
  const stdinMarker = 'unique-stdin-marker-98765';

  // Unrelated text -> exits 1, no parked.json or ledger written
  const miss = runCliPools(ctx, ['park', 'copilot', '--detect', '--by', 'script:runner'], 'all ok\n' + stdinMarker);
  assert.strictEqual(miss.status, 1);
  assert.strictEqual(fs.existsSync(pools.parkedPathForTest(ctx)), false);
  assert.strictEqual(ledger.query(ctx, { kind: 'pool' }).length, 0);
  assert.strictEqual(miss.stdout.indexOf(stdinMarker), -1);
  assert.strictEqual(miss.stderr.indexOf(stdinMarker), -1);

  // Matching text -> parks copilot until next monthly reset, exits 0, never stores/prints stdin
  const hit = runCliPools(
    ctx,
    ['park', 'copilot', '--detect', '--by', 'script:runner'],
    stdinMarker + '\nError: You have exceeded your monthly quota for this month',
  );
  assert.strictEqual(hit.status, 0, hit.stderr);
  assert.strictEqual(hit.stdout.indexOf(stdinMarker), -1);
  assert.strictEqual(hit.stderr.indexOf(stdinMarker), -1);

  const parkedRaw = fs.readFileSync(pools.parkedPathForTest(ctx), 'utf8');
  assert.strictEqual(parkedRaw.indexOf(stdinMarker), -1);
  const parkedDoc = JSON.parse(parkedRaw);
  assert.ok(parkedDoc.copilot);
  assert.strictEqual(parkedDoc.copilot.reason, 'limit: Error: You have exceeded your monthly quota for this month');

  const ledgerFiles = fs.readdirSync(ledger.ledgerDir(ctx));
  const ledgerRaw = ledgerFiles.map((f) => fs.readFileSync(path.join(ledger.ledgerDir(ctx), f), 'utf8')).join('');
  assert.strictEqual(ledgerRaw.indexOf(stdinMarker), -1);
  const evs = ledger.query(ctx, { kind: 'pool.parked' });
  assert.strictEqual(evs.length, 1);
  assert.match(evs[0].reason, /cause=limit: Error: You have exceeded your monthly quota for this month$/);
  assert.match(hit.stdout, /\(limit: Error: You have exceeded/);
  assert.doesNotMatch(hit.stdout, /pattern \d/);

  // Calling --detect again while already parked -> exits 0, no duplicate ledger entry
  const hitAgain = await pools.detectAndPark(
    ctx,
    { key: 'copilot', by: 'script:runner', input: 'Monthly premium request allowance reached' },
    { nowMs: NOW + 1000 },
  );
  assert.strictEqual(hitAgain.matched, true);
  assert.strictEqual(hitAgain.alreadyParked, true);
  assert.strictEqual(ledger.query(ctx, { kind: 'pool.parked' }).length, 1);

  // Custom literal pattern with regex metacharacters from pools.parkPatterns.<source>
  config.set(ctx, 'pools.parkPatterns.kiro', ['[Quota](Limit)']);
  const regexBaitMiss = await pools.detectAndPark(
    ctx,
    { key: 'kiro', until: '2027-01-01T00:00:00Z', by: 'script:runner', input: 'q' },
    { nowMs: NOW },
  );
  assert.strictEqual(regexBaitMiss.matched, false);
  const literalHit = await pools.detectAndPark(
    ctx,
    { key: 'kiro', until: '2027-01-01T00:00:00Z', by: 'script:runner', input: 'hit [quota](limit) now' },
    { nowMs: NOW },
  );
  assert.strictEqual(literalHit.matched, true);
  assert.strictEqual(literalHit.patternIndex, 0);

  // 1 MB cap keeps the END of the output, where a coder prints its quota refusal.
  const tailHit = 'x'.repeat(1024 * 1024 + 32) + 'You have exceeded your monthly quota';
  const atEnd = await pools.detectAndPark(ctx, { key: 'copilot', by: 'script:runner', input: tailHit }, { nowMs: NOW });
  assert.strictEqual(atEnd.matched, true);
  // ...and a match only before the last 1 MiB is outside the window.
  const headOnly = 'You have exceeded your monthly quota' + 'x'.repeat(1024 * 1024 + 32);
  const capped = await pools.detectAndPark(
    ctx,
    { key: 'copilot', by: 'script:runner', input: headOnly },
    { nowMs: NOW },
  );
  assert.strictEqual(capped.matched, false);
});

test('park keys: a model park stops that model only; an account park stops every model of it (FAB-5396)', async (t) => {
  const ctx = ctxFor(t);
  const until = '2099-01-01T00:00:00Z'; // the CLI runs on the real clock
  const by = 'kit:drive-job';
  const modelA = 'deepseek:tokenrouter-2:deepseek/deepseek-chat';
  const modelB = 'deepseek:tokenrouter-2:deepseek/deepseek-reasoner';
  // The model id may carry "/", "." and ":".
  const parsed = pools.validatePoolKey('deepseek:tokenrouter-2:openrouter/qwen-2.5:free');
  assert.deepStrictEqual(
    [parsed.source, parsed.account, parsed.model],
    ['deepseek', 'tokenrouter-2', 'openrouter/qwen-2.5:free'],
  );
  assert.throws(() => pools.validatePoolKey('deepseek::deepseek-chat'), /<source>:<account>:<model>/);
  assert.throws(() => pools.validatePoolKey('deepseek:tokenrouter-2:'), /invalid pool key/);

  await pools.parkPool(ctx, { key: modelA, until: until, reason: 'limit', by: by }, { nowMs: NOW });
  let parked = (await pools.readParked(ctx, { nowMs: NOW })).parked;
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-2', 'deepseek/deepseek-chat').key, modelA);
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-2', 'deepseek/deepseek-reasoner'), null);
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-1', 'deepseek/deepseek-chat'), null);
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-2', null), null);
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', null, null), null);

  // A reader row of the account is not parked by one model's park; the model shows as its own parked row.
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      keysmith: async () => [P({ source: 'deepseek', account: 'tokenrouter-2', pool: 'daily', used: 1, left: 9 })],
    }),
  });
  const acctRow = snap.pools.find((p) => p.source === 'deepseek' && p.pool === 'daily');
  assert.notStrictEqual(acctRow.state, 'parked');
  const modelRow = snap.pools.find((p) => p.pool === 'model deepseek/deepseek-chat');
  assert.ok(modelRow);
  assert.strictEqual(modelRow.state, 'parked');

  // CLI query: the other model is free (exit 1), the parked one names its park (exit 0).
  const free = runCliPools(ctx, ['parked', modelB, '--json']);
  assert.strictEqual(free.status, 1, free.stderr);
  const freeDoc = JSON.parse(free.stdout);
  assert.deepStrictEqual([freeDoc.key, freeDoc.parked, freeDoc.by, freeDoc.entry], [modelB, false, null, null]);
  const stopped = runCliPools(ctx, ['parked', modelA, '--json']);
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(JSON.parse(stopped.stdout).by, modelA);

  // The ledger keeps the model in the reason (it has no model field).
  const ev = ledger.query(ctx, { kind: 'pool.parked' });
  assert.match(ev[0].reason, /^model=deepseek\/deepseek-chat until=/);

  // A whole-account park stops every model of that account, and not another account's.
  await pools.parkPool(ctx, { key: 'deepseek:tokenrouter-2', until: until, reason: 'limit', by: by }, { nowMs: NOW });
  await pools.parkPool(ctx, { key: modelB, until: until, reason: 'limit', by: by }, { nowMs: NOW });
  parked = (await pools.readParked(ctx, { nowMs: NOW })).parked;
  assert.strictEqual(
    pools.parkedHit(parked, 'deepseek', 'tokenrouter-2', 'any/other-model').key,
    'deepseek:tokenrouter-2',
  );
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-1', 'deepseek/deepseek-chat'), null);
  const viaAcct = runCliPools(ctx, ['parked', 'deepseek:tokenrouter-2:any/other-model', '--json']);
  assert.strictEqual(viaAcct.status, 0, viaAcct.stderr);
  assert.strictEqual(JSON.parse(viaAcct.stdout).by, 'deepseek:tokenrouter-2');

  // Unparking one model leaves the account park and the other model's park in place.
  const un = await pools.unparkPool(ctx, { key: modelA, by: 'cli:human' }, { nowMs: NOW + 1000 });
  assert.strictEqual(un.removed, true);
  parked = (await pools.readParked(ctx, { nowMs: NOW + 1000 })).parked;
  assert.deepStrictEqual(Object.keys(parked).sort(), ['deepseek:tokenrouter-2', modelB]);
  const unAcct = await pools.unparkPool(ctx, { key: 'deepseek:tokenrouter-2', by: 'cli:human' }, { nowMs: NOW + 2000 });
  assert.strictEqual(unAcct.removed, true);
  parked = (await pools.readParked(ctx, { nowMs: NOW + 2000 })).parked;
  assert.deepStrictEqual(Object.keys(parked), [modelB]);
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-2', 'deepseek/deepseek-chat'), null);
});

test('park --detect: 429 only as a status token; timeouts, connection errors and 502/503 never park (FAB-5396)', async (t) => {
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.parkPatterns.deepseek', ['429', 'Too many requests', 'timed out', '503']);
  const key = 'deepseek:tokenrouter-2:deepseek/deepseek-chat';
  const until = '2099-01-01T00:00:00Z'; // the CLI runs on the real clock
  const detect = (input, k) =>
    pools.detectAndPark(ctx, { key: k || key, until: until, by: 'kit:drive-job', input: input }, { nowMs: NOW });
  const misses = [
    'listening on port 14290',
    '2026-12-15T18:14:29.429Z stream started',
    '2026-12-15 18:14:29,429 INFO stream started',
    'request id req-429 ok',
    'GET /v1/429/models 200',
    'took 429ms',
    'error: stream timeout after 300s',
    'Error: operation timed out',
    'TypeError: fetch failed',
    'Error: read ECONNRESET',
    'connection reset by peer',
    'HTTP 502 Bad gateway',
    'status 503 Service temporarily unavailable',
    'upstream answered 503',
    '',
  ];
  for (const input of misses) {
    const r = await detect(input);
    assert.strictEqual(r.matched, false, 'parked on: ' + JSON.stringify(input));
  }
  // A log of nothing but transport failures exits 1 and writes nothing.
  const cliMiss = runCliPools(
    ctx,
    ['park', key, '--detect', '--until', until, '--by', 'kit:drive-job'],
    'error: stream timeout\nError: operation timed out\nHTTP 502 Bad gateway\n503 Service temporarily unavailable\n',
  );
  assert.strictEqual(cliMiss.status, 1, cliMiss.stderr);
  assert.strictEqual(cliMiss.stderr, '');
  assert.strictEqual(fs.existsSync(pools.parkedPathForTest(ctx)), false);

  for (const input of ['HTTP 429', 'status 429', 'status=429 rate limited', 'Error 429: slow down', '(429)']) {
    const r = await detect(input);
    assert.strictEqual(r.matched, true, 'did not park on: ' + input);
    await pools.unparkPool(ctx, { key: r.key, by: 'test' }, { nowMs: NOW });
  }

  // A timeout and a real limit in one log: the limit counts, and the reason is readable.
  const both = await detect('error: stream timeout after 300s, retrying\ntokenrouter-2 429: too many requests\n');
  assert.strictEqual(both.matched, true);
  assert.strictEqual(both.alreadyParked, false);
  assert.strictEqual(both.entry.reason, 'limit: tokenrouter-2 429: too many requests');
  const ev = ledger.query(ctx, { kind: 'pool.parked' }).pop();
  assert.match(ev.reason, /cause=limit: tokenrouter-2 429: too many requests$/);
});

test('park --detect: the reason is at most 60 characters of evidence, scrubbed before the cut (FAB-5396)', async (t) => {
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.parkPatterns.kiro', ['quota exceeded']);
  const fakeKey = 'sk-FAKE' + crypto.randomUUID().replace(/-/g, '');
  const r = await pools.detectAndPark(
    ctx,
    {
      key: 'kiro:work',
      until: '2027-01-01T00:00:00Z',
      by: 'test',
      input: 'quota exceeded for dev@example.com key ' + fakeKey + ' ' + 'x'.repeat(200),
    },
    { nowMs: NOW },
  );
  assert.strictEqual(r.matched, true);
  const reason = r.entry.reason;
  assert.match(reason, /^limit: quota exceeded for \[email\] key \[REDACTED\] x+…$/i);
  assert.ok(reason.length <= 'limit: '.length + 60, reason);
  assert.strictEqual(reason.indexOf('dev@example.com'), -1);
  assert.strictEqual(reason.indexOf(fakeKey.slice(0, 12)), -1);
  assert.doesNotMatch(reason, /pattern \d/);
});

test('park: an old "pattern N" record still reads, still parks and still unparks (FAB-5396)', async (t) => {
  const ctx = ctxFor(t);
  const p = pools.parkedPathForTest(ctx);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    JSON.stringify({
      deepseek: {
        since: '2026-12-02T09:00:00.000Z',
        until: '2026-12-03T00:00:00.000Z',
        reason: 'pattern 0',
        by: 'kit:drive-job',
      },
    }),
    { mode: 0o600 },
  );
  const parked = (await pools.readParked(ctx, { nowMs: NOW })).parked;
  assert.strictEqual(parked.deepseek.reason, 'pattern 0');
  assert.strictEqual(pools.parkedHit(parked, 'deepseek', 'tokenrouter-2', 'deepseek/deepseek-chat').key, 'deepseek');
  const un = await pools.unparkPool(ctx, { key: 'deepseek', by: 'cli:human' }, { nowMs: NOW });
  assert.strictEqual(un.removed, true);
  assert.deepStrictEqual((await pools.readParked(ctx, { nowMs: NOW })).parked, {});
});

test('auto-reset: expired park is removed on read and writes exactly one pool.reset even when two readers race', async (t) => {
  const ctx = ctxFor(t);
  await pools.parkPool(
    ctx,
    { key: 'copilot', until: '2026-12-02T10:05:00.000Z', reason: 'exhausted', by: 'script:runner' },
    { nowMs: NOW },
  );

  // Two readers race past the expiry timestamp
  const laterMs = NOW + 10 * 60 * 1000;
  const [r1, r2] = await Promise.all([
    pools.readParked(ctx, { nowMs: laterMs }),
    pools.readParked(ctx, { nowMs: laterMs }),
  ]);
  assert.deepStrictEqual(r1.parked, {});
  assert.deepStrictEqual(r2.parked, {});

  const resets = ledger.query(ctx, { kind: 'pool.reset' });
  assert.strictEqual(resets.length, 1);
  assert.strictEqual(resets[0].result, 'expired');
  assert.strictEqual(resets[0].tool, 'copilot');
});

test('MCP: keyflip_pools shows copilot + parked state, keyflip_pools_park parks and unparks with confirm', async (t) => {
  const ctx = ctxFor(t);
  const parkTool = pools.mcpTools.find((m) => m.name === 'keyflip_pools_park');
  const readTool = pools.mcpTools.find((m) => m.name === 'keyflip_pools');
  assert.ok(parkTool && readTool);
  assert.match(readTool.description, /Copilot/i);
  assert.match(readTool.description, /parked/i);

  await assert.rejects(() => parkTool.run(ctx, { key: 'copilot' }), /confirmation required/);

  const parked = await parkTool.run(ctx, {
    key: 'copilot',
    reason: 'exhausted',
    by: 'agent:test',
    confirm: true,
  });
  assert.strictEqual(parked.key, 'copilot');
  assert.strictEqual((await pools.readParked(ctx)).parked.copilot.reason, 'exhausted');

  const unparked = await parkTool.run(ctx, {
    key: 'copilot',
    unpark: true,
    by: 'agent:test',
    confirm: true,
  });
  assert.strictEqual(unparked.removed, true);
  assert.deepStrictEqual(
    ledger.query(ctx, { kind: 'pool' }).map((e) => e.kind + ':' + e.result),
    ['pool.parked:parked', 'pool.reset:manual'],
  );
});

// ------------------------------------------------------------------------------------------ pace / burn risk (FAB-4808)
const D = (s) => Date.parse(s);
const kaggleDoc = (used) =>
  JSON.stringify({
    gpu: { usedHours: used, totalHours: 30 },
    tpu: { usedHours: 0, totalHours: 20 },
    quotaRefreshTime: '2026-12-12T00:00:00.000Z',
  });
async function kaggleSnap(t, nowMs, used, extra) {
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.kaggleCommand', ['python3', 'kaggle-quota.py']);
  const deps = Object.assign(
    { nowMs: nowMs, notify: false, readers: Object.assign({}, none, { kaggle: pools.readKaggle }) },
    { kaggleRun: async () => ({ code: 0, out: kaggleDoc(used) + '\n' }) },
    extra || {},
  );
  const snap = await pools.readPools(ctx, deps);
  return { ctx: ctx, snap: snap, deps: deps };
}

test('kaggle reader: two hour rows from one JSON line; empty command = no rows; failures are rows with a reason', async (t) => {
  const { snap } = await kaggleSnap(t, D('2026-12-11T19:41:00Z'), 5.81);
  const gpu = snap.pools.find((p) => p.label === 'kaggle gpu weekly');
  assert.strictEqual(gpu.unit, 'hours');
  assert.strictEqual(gpu.used, 5.81);
  assert.strictEqual(gpu.left, 24.19);
  assert.strictEqual(gpu.total, 30);
  assert.strictEqual(gpu.resetsAt, '2026-12-12T00:00:00.000Z');
  assert.strictEqual(gpu.state, 'live');
  assert.ok(snap.pools.find((p) => p.label === 'kaggle tpu weekly'));

  const ctx = ctxFor(t);
  assert.deepStrictEqual(await pools.readKaggle(ctx, NOW, {}), []);
  config.set(ctx, 'pools.kaggleCommand', ['x']);
  for (const run of [
    async () => ({ code: 1, out: '' }),
    async () => ({ code: 0, out: 'not json' }),
    async () => ({ code: null, out: '', timedOut: true }),
  ]) {
    const rows = await pools.readKaggle(ctx, NOW, { kaggleRun: run });
    assert.strictEqual(rows.length, 2);
    rows.forEach((r) => {
      assert.strictEqual(r.state, 'unknown');
      assert.ok(r.reason);
      assert.strictEqual(r.pace, undefined);
    });
  }
});

test('pace retro: the real Kaggle week 5-12 Dec is a burn risk on 9 Dec 06:00Z even with all use bounded at 5.81 h', async (t) => {
  const worst = await kaggleSnap(t, D('2026-12-09T06:00:00Z'), 5.81);
  const row = worst.snap.pools.find((p) => p.label === 'kaggle gpu weekly');
  assert.strictEqual(row.pace.burnRisk, true);
  assert.ok(Math.abs(row.pace.elapsedPct - 60.71) < 0.05);
  assert.ok(Math.abs(row.pace.projectedUnusedPct - 68) < 0.5);
  assert.strictEqual(worst.snap.burnRisk.length, 2); // tpu with 0 h used is a risk too
  const early = await kaggleSnap(t, D('2026-12-08T12:00:00Z'), 1.0);
  assert.strictEqual(early.snap.pools.find((p) => p.label === 'kaggle gpu weekly').pace.burnRisk, true);
});

test('pace: on pace, too early, stale, 5h, no-expiry and unread rows are not alarms; unread rows say why', () => {
  const cfg = { minElapsed: 0.25, alarmUnusedPct: 20 };
  const now = D('2026-12-09T12:00:00Z');
  const weekly = (f) => P(Object.assign({ pool: 'weekly', asOf: iso(now), resetsAt: iso(now + 3.5 * 24 * H) }, f));
  const onPace = pools.paceOf(weekly({ used: 55 }), now, cfg);
  assert.strictEqual(onPace.pace.elapsedPct, 50);
  assert.strictEqual(onPace.pace.burnRisk, false);
  const early = pools.paceOf(weekly({ used: 1, resetsAt: iso(now + 6.3 * 24 * H) }), now, cfg);
  assert.strictEqual(early.pace.burnRisk, false);
  const stale = pools.paceOf(weekly({ used: 10, asOf: iso(now - 13 * H) }), now, cfg);
  assert.strictEqual(stale.pace, null);
  assert.match(stale.reason, /12 h/);
  assert.strictEqual(pools.paceOf(weekly({ pool: '5h', used: 1, resetsAt: iso(now + H) }), now, cfg).pace, null);
  assert.strictEqual(pools.paceOf(weekly({ used: 1, noExpiry: true }), now, cfg).pace, null);
  const unread = pools.paceOf(weekly({ state: 'unknown', used: undefined }), now, cfg);
  assert.strictEqual(unread.pace, null);
  assert.match(unread.reason, /no reading/);
  const capped = pools.paceOf(weekly({ used: 0 }), now, cfg);
  assert.strictEqual(capped.pace.burnRisk, true);
  assert.strictEqual(capped.pace.projectedUnusedPct, 100);
});

test('pace: a monthly pool uses the calendar month that ends at its reset', () => {
  const cfg = { minElapsed: 0.25, alarmUnusedPct: 20 };
  const reset = D('2026-12-01T00:00:00Z'); // November has 30 days
  const now = reset - 15 * 24 * H;
  const r = pools.paceOf(P({ pool: 'monthly', used: 10, asOf: iso(now), resetsAt: iso(reset) }), now, cfg);
  assert.strictEqual(r.pace.elapsedPct, 50);
  assert.strictEqual(r.pace.burnRisk, true);
});

test('pools --burn-risk: lists only risk rows, soonest reset first, one readable line each; snapshot has burnRisk', async (t) => {
  const { snap } = await kaggleSnap(t, D('2026-12-11T19:41:00Z'), 5.81);
  assert.strictEqual(snap.burnRisk.length, 2);
  const line = pools.burnRiskLine(snap.burnRisk[0]);
  assert.match(
    line,
    /^kaggle gpu weekly: 5\.8\/30 h used, 24\.2 left, resets 12 Dec 00:00 UTC \u2014 at this pace \d+ % would reset unused$/,
  );
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.kaggleCommand', ['x']);
  const out = [];
  await pools.runCli(
    ctx,
    ['--burn-risk', '--json'],
    { JSON_MODE: false, jsonOut: (o) => out.push(o), print: () => {}, fail: (m) => assert.fail(m) },
    {
      nowMs: D('2026-12-11T19:41:00Z'),
      notify: false,
      readers: Object.assign({}, none, { kaggle: pools.readKaggle }),
      kaggleRun: async () => ({ code: 0, out: kaggleDoc(5.81) }),
    },
  );
  assert.strictEqual(out[0].burnRisk.length, 2);
  assert.ok(out[0].burnRisk[0].line.startsWith('kaggle gpu weekly'));
});

test('burn-risk alarm: one ledger event and one notify per pool per UTC day, no repeats the same day', async (t) => {
  const nowMs = D('2026-12-09T06:00:00Z');
  const { ctx, snap, deps } = await kaggleSnap(t, nowMs, 5.81);
  const sent = [];
  const d = Object.assign({}, deps, { notify: async (c, ev, payload) => sent.push([ev, payload.message]) });
  assert.strictEqual((await pools.alarmBurnRisk(ctx, snap, d)).length, 2);
  assert.strictEqual((await pools.alarmBurnRisk(ctx, snap, d)).length, 0);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0][0], 'quota');
  assert.match(sent[0][1], /kaggle gpu weekly/);
  const evs = ledger.query(ctx, { kind: 'pool.burn-risk', nowMs: nowMs });
  assert.strictEqual(evs.length, 2);
  assert.match(evs[0].reason, /^pool=gpu weekly usedPct=19\.37 projectedUnusedPct=\d+/);
  // next UTC day: the alarm speaks again
  const next = Object.assign({}, d, { nowMs: nowMs + 24 * H });
  assert.strictEqual((await pools.alarmBurnRisk(ctx, snap, next)).length, 2);
});

// ---- FAB-4915 slice 2: a slow source may not hold the whole table -------------------------------------

test('pools: a slow source answers from its last recorded reading, marked stale with its age', async (t) => {
  const ctx = ctxFor(t);
  nameAgy(ctx);
  const good = (c, n) => [pools.makePool({ source: 'agy', account: 'default', pool: 'usage', used: 12 }, n)];
  const first = await pools.readPools(ctx, { nowMs: NOW, readers: Object.assign({}, none, { agy: good }) });
  assert.strictEqual(first.pools.length, 1);

  let started = false;
  const never = () => {
    started = true;
    return new Promise(function () {});
  };
  const at = NOW + 20 * 60000;
  const began = Date.now();
  const snap = await pools.readPools(ctx, {
    nowMs: at,
    now: () => at,
    maxAgeS: 300,
    budgetMs: 120,
    readers: Object.assign({}, none, { agy: never }),
  });
  assert.ok(Date.now() - began < 2000 * slow(), 'a stuck source must not hold the reading');
  assert.strictEqual(started, true);
  const row = snap.pools[0];
  assert.strictEqual(row.stale, true);
  assert.strictEqual(row.state, 'stale');
  assert.strictEqual(row.used, 12);
  assert.ok(row.ageSeconds >= 1199 && row.ageSeconds <= 1201, 'ageSeconds ' + row.ageSeconds);
  assert.match(pools.renderText(snap), /\(stale, 20m\)/);
});

test('pools: a recording newer than the reuse window starts no reader at all', async (t) => {
  const ctx = ctxFor(t);
  nameAgy(ctx);
  const good = (c, n) => [pools.makePool({ source: 'agy', account: 'default', pool: 'usage', used: 7 }, n)];
  await pools.readPools(ctx, { nowMs: NOW, readers: Object.assign({}, none, { agy: good }) });

  let started = false;
  const snap = await pools.readPools(ctx, {
    nowMs: NOW + 100000,
    now: () => NOW + 100000,
    maxAgeS: 300,
    budgetMs: 50,
    readers: Object.assign({}, none, {
      agy: () => {
        started = true;
        return [];
      },
    }),
  });
  assert.strictEqual(started, false, 'a fresh record must answer without the command');
  assert.strictEqual(snap.pools[0].state, 'live', 'a reading of a minute ago is still a live one');
  assert.strictEqual(snap.pools[0].stale, undefined);
  assert.strictEqual(snap.pools[0].used, 7);
  assert.strictEqual(snap.pools[0].ageSeconds, 100);
});

test('pools: offline test mode runs no agy, gh, qoder or kaggle command', async (t) => {
  const ctx = ctxFor(t);
  const bin = path.join(ctx.home, 'stubbin');
  fs.mkdirSync(bin, { recursive: true });
  const marker = path.join(ctx.home, 'invoked');
  for (const name of ['agy', 'gh', 'python3', 'kaggle']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\ntouch "' + marker + '"\nexit 7\n', { mode: 0o755 });
  }
  config.set(ctx, 'pools.kaggleCommand', ['kaggle']);
  const oldPath = process.env.PATH;
  const oldOffline = process.env.KEYFLIP_TEST_OFFLINE;
  process.env.PATH = bin + path.delimiter + (oldPath || '');
  process.env.KEYFLIP_TEST_OFFLINE = '1';
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldOffline === undefined) delete process.env.KEYFLIP_TEST_OFFLINE;
    else process.env.KEYFLIP_TEST_OFFLINE = oldOffline;
  });

  await pools.readAgy(ctx, NOW, {});
  await pools.readCopilot(ctx, NOW, {});
  const q = await pools.readQoder(ctx, NOW, {});
  assert.strictEqual(q[0].state, 'unknown');
  const snap = await pools.readKaggle(ctx, NOW, {});
  assert.ok(Array.isArray(snap));
  assert.strictEqual(fs.existsSync(marker), false, 'offline mode must call none of the stubs');
});

const agyRow = (over) => (c, n) => [
  pools.makePool(Object.assign({ source: 'agy', account: 'default', pool: 'usage', used: 12 }, over), n),
];
// Give the fake Antigravity login a name: an unnamed one has no record (FAB-4915).
function nameAgy(ctx, slug) {
  const file = path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ activeSlug: slug || 'alice' }));
}
// One good reading at NOW, then a second one `laterMs` later with `reader` in its place.
async function readTwice(ctx, laterMs, reader, over, firstRow) {
  nameAgy(ctx);
  await pools.readPools(ctx, { nowMs: NOW, readers: Object.assign({}, none, { agy: agyRow(firstRow) }) });
  const at = NOW + laterMs;
  const snap = await pools.readPools(
    ctx,
    Object.assign(
      { nowMs: at, now: () => at, maxAgeS: 300, budgetMs: 2000, readers: Object.assign({}, none, { agy: reader }) },
      over,
    ),
  );
  return snap.pools.filter((p) => p.source === 'agy');
}

test('pools: a failed source answers from its record, but a signed-out one is never covered by an old figure', async (t) => {
  const broken = await readTwice(ctxFor(t), 20 * 60000, () => {
    throw new Error('bad answer');
  });
  assert.strictEqual(broken[0].used, 12);
  assert.strictEqual(broken[0].state, 'stale');
  assert.match(broken[0].reason, /reader failed: bad answer/);

  const signedOut = await readTwice(ctxFor(t), 20 * 60000, () => {
    throw new Error('not logged in');
  });
  assert.strictEqual(signedOut.length, 1);
  assert.strictEqual(signedOut[0].state, 'auth-error');
  assert.strictEqual(signedOut[0].used, null);
});

test('pools: a source that is gone shows no rows, and an unread answer does not replace the last good one', async (t) => {
  assert.deepStrictEqual(await readTwice(ctxFor(t), 20 * 60000, () => []), []);

  const ctx = ctxFor(t);
  const unread = await readTwice(ctx, 20 * 60000, agyRow({ used: null, state: 'unknown', reason: 'not readable' }));
  assert.strictEqual(unread[0].state, 'stale', 'a command that failed at once is covered like one that threw');
  assert.strictEqual(unread[0].used, 12);
  assert.strictEqual(unread[0].ageSeconds, 1200);
  assert.strictEqual(unread[0].reason, 'not readable');
  const last = JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), 'utf8'));
  assert.strictEqual(last.rows[0].used, 12);
  assert.strictEqual(Date.parse(last.at), NOW);

  const signIn = agyRow({ used: null, state: 'unknown', reason: 'gh is not logged in' });
  assert.strictEqual((await readTwice(ctxFor(t), 20 * 60000, signIn))[0].state, 'unknown', 'a needed sign-in is shown');
});

test('pools: a recent record keeps its own age, and a window that reset since then is stale', async (t) => {
  const notCalled = () => assert.fail('a recent record answers alone');
  const old = await readTwice(ctxFor(t), 60000, notCalled, {}, { asOf: new Date(NOW - 10 * 60000).toISOString() });
  assert.strictEqual(old[0].ageSeconds, 11 * 60, 'the source read its figure ten minutes before our record');
  assert.strictEqual(old[0].state, 'live');

  const soon = new Date(NOW + 30000).toISOString();
  const before = await readTwice(ctxFor(t), 10000, notCalled, {}, { resetsAt: soon });
  assert.strictEqual(before[0].state, 'live');
  assert.strictEqual(before[0].willExpireUnused, true);
  const after = await readTwice(ctxFor(t), 60000, notCalled, {}, { resetsAt: soon });
  assert.strictEqual(after[0].state, 'stale');
  assert.strictEqual(after[0].willExpireUnused, false);
  assert.match(after[0].reason, /before its reset/);
});

test('pools: a record from the future is not used', async (t) => {
  const rows = await readTwice(ctxFor(t), -3600000, agyRow({ used: 40 }));
  assert.strictEqual(rows[0].used, 40);
});

test('pools: fresh waits for a source past the budget and ignores a recent record', async (t) => {
  let budget = 'not called';
  const late = async (c, n, deps) => {
    budget = deps.budget;
    await new Promise((resolve) => setTimeout(resolve, 600));
    return agyRow({ used: 55 })(c, n);
  };
  const rows = await readTwice(ctxFor(t), 1000, late, { fresh: true, budgetMs: 50 });
  assert.strictEqual(rows[0].used, 55);
  assert.strictEqual(rows[0].stale, undefined);
  assert.strictEqual(budget, undefined);
});

// The table must be printed by a process that has nothing else to wait for. In this file the test runner keeps the event
// loop alive, so a timer that lets the process end is invisible here: these two run in a `node` of their own.
function ownProcess(code, args) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code].concat(args), {
    cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
    encoding: 'utf8',
    timeout: 60000,
  });
}

test('pools: a process with nothing but a stuck source still prints the table', (t) => {
  const ctx = ctxFor(t);
  const r = ownProcess(
    "import * as pools from './src/pools.js';" +
      'const [home, configDir, names] = process.argv.slice(1);' +
      'const readers = Object.fromEntries(JSON.parse(names).map((n) => [n, () => []]));' +
      'readers.agy = () => new Promise(() => {});' +
      "const s = await pools.readPools({ home, configDir, platform: 'linux' }, { budgetMs: 120, readers });" +
      "console.log(JSON.stringify(s.pools.filter((p) => p.source === 'agy')));",
    [ctx.home, ctx.configDir, JSON.stringify(Object.keys(none))],
  );
  assert.strictEqual(r.status, 0, 'exit ' + r.status + ' ' + r.stderr);
  const rows = JSON.parse(r.stdout);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'unknown');
  assert.match(rows[0].reason, /no answer within/);
});

test('agy reader: a command ended at its limit still gets an answer', { skip: process.platform === 'win32' }, (t) => {
  const ctx = ctxFor(t);
  const bin = path.join(ctx.home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // closes its output and ignores SIGTERM: no pipe keeps the event loop alive, at the end only the timers do
  const ran = path.join(ctx.home, 'ran');
  fs.writeFileSync(
    path.join(bin, 'agy'),
    '#!/bin/sh\n[ "$1" = warm ] && exit 0\ntrap "" TERM\n: > "' +
      ran +
      '"\nexec >/dev/null 2>&1\nwhile :; do sleep 1; done\n',
    { mode: 0o755 },
  );
  // macOS may hold a program file it has never seen for seconds at its first start
  assert.strictEqual(spawnSync(path.join(bin, 'agy'), ['warm']).status, 0);
  const r = ownProcess(
    "import { readUsage } from './src/agyusage.js';" +
      'process.env.PATH = process.argv[1] + process.argv[2] + process.env.PATH;' +
      'delete process.env.KEYFLIP_TEST_OFFLINE;' + // only the fake agy of this test is on PATH first
      'const r = await readUsage(null, { writeMeta: false, includeCredits: false, timeoutMs: 1000 });' +
      'console.log(JSON.stringify([r.status, r.reason]));',
    [bin, path.delimiter],
  );
  assert.strictEqual(r.status, 0, 'exit ' + r.status + ' ' + r.stderr);
  assert.ok(fs.existsSync(ran), 'the fake agy was running when its time ended');
  assert.deepStrictEqual(JSON.parse(r.stdout), ['unknown', 'agy did not answer within 1s']);
});

test('pools: a sign-in error that comes after the deadline is still shown', async (t) => {
  const rows = await readTwice(
    ctxFor(t),
    20 * 60000,
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      throw new Error('not logged in');
    },
    { budgetMs: 50 },
  );
  assert.strictEqual(rows[0].state, 'auth-error');
  assert.strictEqual(rows[0].used, null);
});

test("pools: what Claude's own reader says now is never replaced by an older record", async (t) => {
  const ctx = ctxFor(t);
  const row = (state, used) => () => [
    pools.makePool({ source: 'claude', account: 'a', pool: 'weekly', used, state, reason: 'no reading yet' }, NOW),
  ];
  const ask = async (reader, more) => {
    const deps = { nowMs: NOW + 20 * 60000, readers: Object.assign({}, none, { claude: reader }) };
    return (await pools.readPools(ctx, Object.assign(deps, more))).pools[0];
  };
  assert.strictEqual((await ask(row('live', 12), { nowMs: NOW })).used, 12);
  const now = await ask(row('unknown', null));
  assert.strictEqual(now.state, 'unknown');
  assert.strictEqual(now.used, null);
});

test('pools: a broken record is no record', async (t) => {
  const whole = agyRow()(null, NOW)[0];
  const broken = [[null], [], ['x'], [{}], [Object.assign({}, whole, { used: '12' })], 'x', null];
  for (const rows of broken) {
    const ctx = ctxFor(t);
    await readTwice(ctx, 0, agyRow());
    const file = path.join(ctx.configDir, 'pools', 'last', 'agy.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(Object.assign(doc, { rows })));
    const ask = (reader) =>
      pools.readPools(ctx, { nowMs: NOW + 1000, maxAgeS: 300, readers: Object.assign({}, none, { agy: reader }) });
    const failed = await ask(() => {
      throw new Error('bad answer');
    });
    assert.strictEqual(failed.pools.length, 1, JSON.stringify(rows));
    assert.strictEqual(failed.pools[0].state, 'unknown', JSON.stringify(rows));
    assert.strictEqual((await ask(agyRow({ used: 33 }))).pools[0].used, 33, 'the source is asked');
  }
});

test('pools: a balance that expired since it was read is not live', async (t) => {
  const notCalled = () => assert.fail('a recent record answers alone');
  const balance = { kind: 'balance', unit: 'credits', used: 10, total: 100, expiresAt: iso(NOW + 30000) };
  const before = await readTwice(ctxFor(t), 10000, notCalled, {}, balance);
  assert.strictEqual(before[0].state, 'live');
  const after = await readTwice(ctxFor(t), 60000, notCalled, {}, balance);
  assert.strictEqual(after[0].state, 'stale');
  assert.match(after[0].reason, /expired since/);
});

test('pools: reuseSeconds 0 always reads, and a given nowMs decides the age of a record', async (t) => {
  const always = await readTwice(ctxFor(t), -10000, agyRow({ used: 40 }), { maxAgeS: 0 });
  assert.strictEqual(always[0].used, 40, 'also when the clock went back a little');

  // only nowMs, no clock function: NOW lies in the past of this machine
  const notCalled = () => assert.fail('a recent record answers alone');
  const reused = await readTwice(ctxFor(t), 60000, notCalled, { now: undefined });
  assert.strictEqual(reused[0].ageSeconds, 60);
});

test('pools: a record answers only for the account it was read from', async (t) => {
  const saved = {};
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'KAGGLE_KEY', 'KAGGLE_API_TOKEN']) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  t.after(() => {
    for (const k of Object.keys(saved)) if (saved[k] !== undefined) process.env[k] = saved[k];
  });
  const ctx = ctxFor(t);
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const row = (source, used) => () => [pools.makePool({ source, account: 'a', pool: 'p', used }, NOW)];
  const never = () => new Promise(() => {});
  const ask = async (source, reader, more) => {
    const deps = {
      nowMs: NOW + 1000,
      maxAgeS: 300,
      budgetMs: 60,
      readers: Object.assign({}, none, { [source]: reader }),
    };
    return (await pools.readPools(ctx, Object.assign(deps, more))).pools.find((p) => p.source === source);
  };
  // -> what a second command sees: the record alone, then after `change` a source that answers, and one that does not
  const after = async (source, change) => {
    await ask(source, row(source, 1), { fresh: true });
    assert.strictEqual((await ask(source, row(source, 2))).used, 1, source + ': nothing changed');
    change();
    const silent = await ask(source, never);
    return [(await ask(source, row(source, 3))).used, silent.state];
  };

  const hosts = path.join(ctx.home, '.config', 'gh', 'hosts.yml');
  put(hosts, 'github.com:\n    user: alice\n');
  assert.deepStrictEqual(await after('copilot', () => put(hosts, 'github.com:\n    user: robert\n')), [3, 'unknown']);
  assert.deepStrictEqual(await after('copilot', () => fs.unlinkSync(hosts)), [3, 'unknown']);

  const active = path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json');
  put(active, JSON.stringify({ activeSlug: 'alice' }));
  assert.deepStrictEqual(await after('agy', () => put(active, JSON.stringify({ activeSlug: 'robert' }))), [
    3,
    'unknown',
  ]);

  put(path.join(ctx.home, '.qoder', '.auth', 'user'), 'FAKE');
  const signIn = () => put(path.join(ctx.home, '.qoder', '.auth', 'user'), 'FAKE, another one');
  assert.deepStrictEqual(await after('qoder', signIn), [3, 'unknown']);

  config.set(ctx, 'pools.kaggleCommand', ['x']);
  const other = () => config.set(ctx, 'pools.kaggleCommand', ['y']);
  assert.deepStrictEqual(await after('kaggle', other), [3, 'unknown']);

  // Claude: newer data of keyflip's own is read at once, but the old figures may still cover a source that is stuck
  const cache = path.join(ctx.configDir, '.usage-cache.json');
  put(cache, '{}');
  assert.deepStrictEqual(await after('claude', () => put(cache, '{"a":{}}')), [3, 'stale']);
  put(path.join(ctx.configDir, 'bob.json'), '{}');
  assert.deepStrictEqual(await after('claude', () => fs.unlinkSync(path.join(ctx.configDir, 'bob.json'))), [
    3,
    'unknown',
  ]);

  // a token in the environment: keyflip cannot tell whose it is, so the source is always asked
  process.env.GH_TOKEN = 'FAKE';
  await ask('copilot', row('copilot', 1), { fresh: true });
  assert.strictEqual((await ask('copilot', row('copilot', 2))).used, 2);
  delete process.env.GH_TOKEN;
});

// FAB-4915: when keyflip cannot name the account a reading belongs to, it keeps no record at all.
const REC_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'KAGGLE_KEY', 'KAGGLE_API_TOKEN'];
function withoutRecordEnv(t) {
  const saved = {};
  for (const k of REC_ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  t.after(() => {
    for (const k of REC_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}
function recordFile(ctx, source) {
  return path.join(ctx.configDir, 'pools', 'last', source + '.json');
}
function seedRecord(ctx, source, who, used) {
  const file = recordFile(ctx, source);
  const row = pools.makePool({ source, account: 'a', pool: 'p', used }, NOW);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ at: new Date(NOW).toISOString(), who, stamp: null, rows: [row] }, null, 2) + '\n',
  );
  return file;
}
function askRecord(ctx, source, reader) {
  const deps = {
    nowMs: NOW + 1000,
    maxAgeS: 300,
    budgetMs: 60,
    readers: Object.assign({}, none, { [source]: reader }),
  };
  return pools.readPools(ctx, deps).then((s) => s.pools.find((p) => p.source === source));
}
const recordRow = (source, used) => () => [pools.makePool({ source, account: 'a', pool: 'p', used }, NOW)];
const noAnswer = () => new Promise(() => {});

test('pools: a Copilot record written under an environment token is never used or kept (FAB-4915)', async (t) => {
  withoutRecordEnv(t);
  const ctx = ctxFor(t);
  const file = seedRecord(ctx, 'copilot', 'env', 42);
  const seeded = fs.readFileSync(file, 'utf8');
  process.env.GH_TOKEN = 'FAKE-copilot-token-b';

  const silent = await askRecord(ctx, 'copilot', noAnswer);
  assert.strictEqual(silent.used, null, 'the record of token A is not shown under token B');
  assert.strictEqual(silent.state, 'unknown');
  assert.match(silent.reason, /no answer within/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded, 'the record on disk is unchanged');

  const good = await askRecord(ctx, 'copilot', recordRow('copilot', 7));
  assert.strictEqual(good.used, 7, 'the source is asked and its own answer is shown');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded, 'a token in the environment writes no record');
});

test('pools: a Kaggle record is not used once an environment key is the login (FAB-4915)', async (t) => {
  withoutRecordEnv(t);
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.kaggleCommand', ['python3', 'FAKE-kaggle-quota.py']);
  await askRecord(ctx, 'kaggle', recordRow('kaggle', 42));
  const file = recordFile(ctx, 'kaggle');
  const seeded = fs.readFileSync(file, 'utf8');
  process.env.KAGGLE_KEY = 'FAKE-kaggle-key-b';

  const silent = await askRecord(ctx, 'kaggle', noAnswer);
  assert.strictEqual(silent.used, null, 'a record of the files is not shown under an environment key');
  assert.strictEqual(silent.state, 'unknown');
  assert.match(silent.reason, /no answer within/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded, 'the record on disk is unchanged');

  const good = await askRecord(ctx, 'kaggle', recordRow('kaggle', 7));
  assert.strictEqual(good.used, 7);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded, 'an environment key writes no record');
});

test('pools: when the record mark fails, nothing is used and nothing is written (FAB-4915)', async (t) => {
  withoutRecordEnv(t);
  const ctx = ctxFor(t);
  const file = seedRecord(ctx, 'qoder', '?', 42);
  const seeded = fs.readFileSync(file, 'utf8');
  const realHome = ctx.home;
  ctx.home = {};
  let silent;
  let good;
  try {
    silent = await askRecord(ctx, 'qoder', noAnswer);
    good = await askRecord(ctx, 'qoder', recordRow('qoder', 7));
  } finally {
    ctx.home = realHome;
  }
  assert.strictEqual(silent.used, null, 'a failed mark is no account name');
  assert.strictEqual(silent.state, 'unknown');
  assert.strictEqual(good.used, 7, 'the source is asked');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded, 'a failed mark writes no record');
});

test('pools: an Antigravity login keyflip never switched has no record (FAB-4915)', async (t) => {
  withoutRecordEnv(t);
  const ctx = ctxFor(t);
  const file = seedRecord(ctx, 'agy', '', 42);
  const seeded = fs.readFileSync(file, 'utf8');

  const silent = await askRecord(ctx, 'agy', noAnswer);
  assert.strictEqual(silent.used, null, 'an empty account name is no account name');
  assert.strictEqual(silent.state, 'unknown');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded);

  const good = await askRecord(ctx, 'agy', recordRow('agy', 7));
  assert.strictEqual(good.used, 7);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), seeded, 'no record is kept without an active login');
});

test('pools: a sign-in while the command runs leaves no record', async (t) => {
  const ctx = ctxFor(t);
  const active = path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json');
  fs.mkdirSync(path.dirname(active), { recursive: true });
  const rows = await readTwice(ctx, 0, agyRow(), {}, {});
  assert.strictEqual(rows[0].used, 12);
  const file = path.join(ctx.configDir, 'pools', 'last', 'agy.json');
  fs.unlinkSync(file);
  await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      agy: (c, n) => {
        fs.writeFileSync(active, JSON.stringify({ activeSlug: 'robert' }));
        return agyRow()(c, n);
      },
    }),
  });
  assert.strictEqual(fs.existsSync(file), false);
});

test('pools: two processes never undo each other, and an older reading never replaces a newer one', async (t) => {
  const ctx = ctxFor(t);
  nameAgy(ctx);
  const code =
    "import * as pools from './src/pools.js';" +
    'const [home, configDir, names, source] = process.argv.slice(1);' +
    'const readers = Object.fromEntries(JSON.parse(names).map((n) => [n, () => []]));' +
    'let used = 0;' +
    "readers[source] = (c, n) => [pools.makePool({ source, account: 'a', pool: 'p', used }, n)];" +
    'const file = configDir + "/pools/last/" + source + ".json";' +
    'const fs = await import("fs");' +
    'for (used = 1; used <= 60; used++) {' +
    "  await pools.readPools({ home, configDir, platform: 'linux' }, { fresh: true, readers });" +
    '  if (JSON.parse(fs.readFileSync(file, "utf8")).rows[0].used !== used) throw new Error("lost " + used);' +
    '}';
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ends = ['agy', 'qoder'].map((source) => {
    const args = [
      '--input-type=module',
      '-e',
      code,
      ctx.home,
      ctx.configDir,
      JSON.stringify(Object.keys(none)),
      source,
    ];
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    return new Promise((resolve) => child.on('close', (status) => resolve([status, err])));
  });
  for (const [status, err] of await Promise.all(ends)) assert.strictEqual(status, 0, err);

  const ctx2 = ctxFor(t);
  nameAgy(ctx2);
  const one = (at, used) =>
    pools.readPools(ctx2, { nowMs: at, fresh: true, readers: Object.assign({}, none, { agy: agyRow({ used }) }) });
  const kept = () =>
    JSON.parse(fs.readFileSync(path.join(ctx2.configDir, 'pools', 'last', 'agy.json'), 'utf8')).rows[0].used;
  await one(NOW, 20);
  await one(NOW - 5000, 19);
  assert.strictEqual(kept(), 20, 'the reading that started first finished last');
  await one(NOW - 3 * H, 5);
  assert.strictEqual(kept(), 5, 'a record of a clock that ran ahead does not block new ones');
});

test(
  'pools: commands that ignore the request to end are gone, and the process too, when the table is printed',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const ctx = ctxFor(t);
    const bin = path.join(ctx.home, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    // agy answers /usage and hangs on /credits; the two others hang at once
    const stuck = '[ "$1" = warm ] && exit 0\ntrap "" TERM\necho $$ >> "' + path.join(ctx.home, 'pids') + '"\n';
    const loop = 'i=0\nwhile [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done\n';
    const usage = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.4 }],
            },
          ],
        },
      },
    });
    fs.writeFileSync(path.join(ctx.home, 'usage.json'), usage);
    const answer = '[ "$2" = /usage ] && { cat "' + path.join(ctx.home, 'usage.json') + '"; exit 0; }\n';
    for (const [name, body] of [
      ['agy', answer + stuck + loop],
      ['python3', stuck + loop],
      ['kaggle', stuck + loop],
    ]) {
      fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body, { mode: 0o755 });
      assert.strictEqual(spawnSync(path.join(bin, name), ['warm']).status, 0);
    }
    config.set(ctx, 'pools.kaggleCommand', [path.join(bin, 'kaggle')]);
    const budgetMs = 2500 * slow();
    const r = ownProcess(
      "import * as pools from './src/pools.js';" +
        'const [home, configDir, names, bin, budget] = process.argv.slice(1);' +
        'process.env.PATH = bin + process.env.PATH; delete process.env.KEYFLIP_TEST_OFFLINE;' +
        'const readers = Object.fromEntries(JSON.parse(names).map((n) => [n, () => []]));' +
        'Object.assign(readers, { agy: pools.readAgy, qoder: pools.readQoder, kaggle: pools.readKaggle });' +
        "const s = await pools.readPools({ home, configDir, platform: 'linux' }, { budgetMs: Number(budget), readers });" +
        'const printed = Date.now();' +
        "process.on('exit', () => console.log(JSON.stringify([s.pools, Date.now() - printed])));",
      [ctx.home, ctx.configDir, JSON.stringify(Object.keys(none)), bin + path.delimiter, String(budgetMs)],
    );
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ' ' + r.signal + ' ' + r.stderr);
    const [rows, lingered] = JSON.parse(r.stdout);
    assert.ok(lingered < budgetMs / 4, 'the process stayed ' + lingered + ' ms after the table');
    const pids = fs.readFileSync(path.join(ctx.home, 'pids'), 'utf8').trim().split('\n').map(Number);
    assert.strictEqual(pids.length, 3, 'all three were running');
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/, 'pid ' + pid + ' is still there');
    const agy = rows.find((p) => p.source === 'agy');
    assert.strictEqual(agy.state, 'live', 'the /usage answer is kept although /credits hangs: ' + agy.reason);
    for (const name of ['qoder', 'kaggle']) {
      assert.match(rows.find((p) => p.source === name).reason, /no answer within/);
    }
  },
);

// ---- FAB-5243: Console credit readings, promo/purchased warnings, reader errors ----
function consoleReaders() {
  const r = Object.assign({}, none, { kaggle: async () => [] });
  delete r.recorded;
  return r;
}
function consoleLine(obj) {
  return JSON.stringify(obj);
}
function consoleSnap(ctx, nowMs) {
  return pools.readPools(ctx, { nowMs: nowMs, fresh: true, readers: consoleReaders() });
}
function promoDay(isoStr) {
  return isoStr.slice(0, 10).replace(/-/g, '');
}

test('console import: promo and purchased rows at exact cents, 0600, unknown fields dropped', async (t) => {
  const ctx = ctxFor(t);
  const aExp = iso(NOW + 40 * H);
  const bExp = iso(NOW + 20 * 24 * H);
  const lines = [
    consoleLine({
      account: 'acct-a',
      readAt: iso(NOW),
      purchased: null,
      promos: [{ left: 12.34, total: 200, expiresAt: aExp, grantedAt: iso(NOW - H), scope: 'API usage' }],
    }),
    consoleLine({
      account: 'acct-b',
      readAt: iso(NOW),
      purchased: null,
      promos: [{ left: 150, total: 200, expiresAt: bExp }],
    }),
    consoleLine({
      account: 'acct-c',
      readAt: iso(NOW),
      purchased: { left: 80.5 },
      promos: [{ left: 200, total: 200, expiresAt: bExp }],
    }),
  ];
  const r = pools.recordConsole(ctx, lines.join('\n'), { nowMs: NOW });
  assert.deepStrictEqual(r.applied, ['acct-a', 'acct-b', 'acct-c']);
  assert.deepStrictEqual(r.invalid, []);
  assertPrivateMode(pools.recordsPathForTest(ctx));

  const snap = await consoleSnap(ctx, NOW);
  const rows = snap.pools.filter((p) => p.source === 'console');
  const a = rows.find((p) => p.account === 'acct-a');
  assert.strictEqual(a.pool, 'promo-' + promoDay(aExp));
  assert.strictEqual(a.left, 12.34);
  assert.strictEqual(a.total, 200);
  assert.strictEqual(a.used, 187.66);
  assert.strictEqual(a.scope, 'API usage');
  assert.strictEqual(a.label, 'console acct-a promo (ends ' + aExp.slice(0, 10) + ')');
  const b = rows.find((p) => p.account === 'acct-b');
  assert.deepStrictEqual([b.left, b.total], [150, 200]);
  const cPromo = rows.find((p) => p.account === 'acct-c' && p.pool.indexOf('promo-') === 0);
  assert.deepStrictEqual([cPromo.left, cPromo.total, cPromo.used], [200, 200, 0]);
  const cPurch = rows.find((p) => p.account === 'acct-c' && p.pool === 'purchased');
  assert.strictEqual(cPurch.left, 80.5);
  assert.strictEqual(cPurch.noExpiry, true);
  assert.strictEqual(cPurch.label, 'console acct-c purchased');

  const withCookie = consoleLine({
    account: 'acct-d',
    readAt: iso(NOW),
    purchased: null,
    promos: [{ left: 1, total: 2, expiresAt: iso(NOW + 10 * H) }],
    cookie: 'FAKE-cookie-value',
  });
  pools.recordConsole(ctx, withCookie, { nowMs: NOW });
  const raw = fs.readFileSync(pools.recordsPathForTest(ctx), 'utf8');
  assert.doesNotMatch(raw, /cookie/i);
  assert.doesNotMatch(raw, /FAKE-cookie-value/);
});

test('console promo warning: any amount left within 72 h, never the generic expiring-unused rule', async (t) => {
  const ctx = ctxFor(t);
  const aExp = iso(NOW + 40 * H);
  pools.recordConsole(
    ctx,
    [
      consoleLine({
        account: 'acct-a',
        readAt: iso(NOW),
        purchased: null,
        promos: [{ left: 12.34, total: 200, expiresAt: aExp }],
      }),
      consoleLine({
        account: 'acct-b',
        readAt: iso(NOW),
        purchased: null,
        promos: [{ left: 150, total: 200, expiresAt: iso(NOW + 20 * 24 * H) }],
      }),
      consoleLine({
        account: 'acct-c',
        readAt: iso(NOW),
        purchased: { left: 80.5 },
        promos: [{ left: 200, total: 200, expiresAt: iso(NOW + 20 * 24 * H) }],
      }),
      consoleLine({
        account: 'acct-d',
        readAt: iso(NOW),
        purchased: null,
        promos: [{ left: 0, total: 200, expiresAt: iso(NOW + 10 * H) }],
      }),
      consoleLine({
        account: 'acct-e',
        readAt: iso(NOW),
        purchased: null,
        promos: [{ left: 5, total: 200, expiresAt: iso(NOW + 73 * H) }],
      }),
    ].join('\n'),
    { nowMs: NOW },
  );
  const w = await pools.watch(ctx, { nowMs: NOW, notify: false, readers: consoleReaders() });
  const promo = w.raised.filter((e) => e.type === 'api-promo-expiring');
  assert.strictEqual(promo.length, 1);
  const day = promoDay(aExp);
  assert.strictEqual(promo[0].target, 'console:acct-a:promo-' + day);
  assert.match(promo[0].detail, /\$12\.34 left of \$200\.00/);
  assert.strictEqual(w.raised.filter((e) => e.type === 'pool-expiring-unused').length, 0);
});

test('console purchased drop: fall is warned once, a repeat reading closes it, same line twice changes nothing', async (t) => {
  const ctx = ctxFor(t);
  pools.recordConsole(
    ctx,
    consoleLine({ account: 'acct-c', readAt: iso(NOW - 12 * H), purchased: { left: 80.5 }, promos: [] }),
    { nowMs: NOW - 12 * H },
  );
  pools.recordConsole(
    ctx,
    consoleLine({ account: 'acct-c', readAt: iso(NOW - 6 * H), purchased: { left: 75.25 }, promos: [] }),
    { nowMs: NOW - 6 * H },
  );
  const w = await pools.watch(ctx, { nowMs: NOW, notify: false, readers: consoleReaders() });
  const drop = w.raised.filter((e) => e.type === 'api-purchased-dropped');
  assert.strictEqual(drop.length, 1);
  assert.strictEqual(drop[0].target, 'console:acct-c:purchased');
  assert.match(drop[0].detail, /\$80\.50/);
  assert.match(drop[0].detail, /\$75\.25/);

  const before = fs.readFileSync(pools.recordsPathForTest(ctx), 'utf8');
  const same = consoleLine({ account: 'acct-c', readAt: iso(NOW - 6 * H), purchased: { left: 75.25 }, promos: [] });
  const again = pools.recordConsole(ctx, same, { nowMs: NOW });
  assert.deepStrictEqual(again.applied, []);
  assert.deepStrictEqual(again.skipped, ['acct-c']);
  assert.strictEqual(fs.readFileSync(pools.recordsPathForTest(ctx), 'utf8'), before);

  const nextAt = NOW + 60000;
  pools.recordConsole(
    ctx,
    consoleLine({ account: 'acct-c', readAt: iso(nextAt), purchased: { left: 75.25 }, promos: [] }),
    { nowMs: nextAt },
  );
  const w2 = await pools.watch(ctx, { nowMs: nextAt, notify: false, readers: consoleReaders() });
  assert.strictEqual(w2.raised.filter((e) => e.type === 'api-purchased-dropped').length, 0);
  assert.strictEqual(exceptions.list(ctx, { open: true }).filter((e) => e.type === 'api-purchased-dropped').length, 0);
});

test('console purchased gone: a figure that turns into none is warned once and closed when a figure is back', async (t) => {
  const ctx = ctxFor(t);
  const sent = [];
  const notify = async (_c, _kind, payload) => (sent.push(payload.type), { sent: true });
  const pass = async function (hours, purchased) {
    const at = NOW + hours * H;
    pools.recordConsole(ctx, consoleLine({ account: 'acct-c', readAt: iso(at), purchased: purchased, promos: [] }), {
      nowMs: at,
    });
    await pools.watch(ctx, { nowMs: at, notify: notify, readers: consoleReaders() });
    return exceptions.list(ctx, { open: true }).filter((e) => e.type === 'api-purchased-dropped');
  };
  assert.deepStrictEqual(await pass(0, null), [], 'an account that never had one');
  assert.deepStrictEqual(await pass(1, { left: 95.79 }), []);
  const open = await pass(2, null);
  assert.strictEqual(open.length, 1);
  assert.strictEqual(open[0].target, 'console:acct-c:purchased');
  assert.match(open[0].detail, /spent or gone.*\$95\.79/);
  assert.strictEqual((await pass(3, null)).length, 1, 'still open while there is no figure');
  const row = (await consoleSnap(ctx, NOW + 3 * H)).pools.find((p) => p.pool === 'purchased');
  assert.deepStrictEqual([row.left, row.state], [null, 'unknown']);
  assert.match(row.reason, /since 2\S+; it was \$95\.79/);
  assert.deepStrictEqual(await pass(4, { left: 90 }), []);
  assert.deepStrictEqual(sent, ['api-purchased-dropped']);
  // an empty balance that leaves the page is no loss
  await pass(5, { left: 0 });
  await pass(6, { left: 0 });
  assert.deepStrictEqual(await pass(7, null), []);
});

test('console reader error: promo figures keep their age, a reader row names the unread time, next good line closes it', async (t) => {
  const ctx = ctxFor(t);
  const goodAt = NOW - H;
  const errAt = NOW;
  const exp = iso(goodAt + 40 * H);
  pools.recordConsole(
    ctx,
    consoleLine({
      account: 'acct-a',
      readAt: iso(goodAt),
      purchased: null,
      promos: [{ left: 12.34, total: 200, expiresAt: exp }],
    }),
    { nowMs: goodAt },
  );
  pools.recordConsole(
    ctx,
    consoleLine({ account: 'acct-a', readAt: iso(errAt), error: 'console session expired', needsSignIn: true }),
    { nowMs: errAt },
  );
  const snap = await consoleSnap(ctx, errAt);
  const promo = snap.pools.find((p) => p.source === 'console' && p.pool.indexOf('promo-') === 0);
  assert.strictEqual(promo.left, 12.34);
  assert.strictEqual(promo.asOf, iso(goodAt));
  const reader = snap.pools.find((p) => p.source === 'console' && p.pool === 'reader');
  assert.strictEqual(reader.state, 'auth-error');
  assert.match(reader.reason, /unread since /);
  assert.ok(reader.reason.indexOf(iso(errAt)) !== -1);
  assert.ok(reader.reason.indexOf(iso(goodAt)) !== -1);
  assert.strictEqual(reader.label, 'console acct-a reader');

  const w = await pools.watch(ctx, { nowMs: errAt, notify: false, readers: consoleReaders() });
  const auth = w.raised.filter((e) => e.type === 'reader-auth-error');
  assert.strictEqual(auth.length, 1);
  assert.strictEqual(auth[0].target, 'console:acct-a:reader');

  const nextAt = errAt + 4 * 60 * 1000;
  pools.recordConsole(
    ctx,
    consoleLine({
      account: 'acct-a',
      readAt: iso(nextAt),
      purchased: null,
      promos: [{ left: 12.34, total: 200, expiresAt: exp }],
    }),
    { nowMs: nextAt },
  );
  const snap2 = await consoleSnap(ctx, nextAt);
  assert.strictEqual(snap2.pools.filter((p) => p.source === 'console' && p.pool === 'reader').length, 0);
  const w2 = await pools.watch(ctx, { nowMs: nextAt, notify: false, readers: consoleReaders() });
  assert.strictEqual(w2.raised.filter((e) => e.type === 'reader-auth-error').length, 0);
  assert.strictEqual(exceptions.list(ctx, { open: true }).filter((e) => e.type === 'reader-auth-error').length, 0);
});

test('console reader error without a sign-in need is unknown, not an exception', async (t) => {
  const ctx = ctxFor(t);
  pools.recordConsole(
    ctx,
    consoleLine({
      account: 'acct-b',
      readAt: iso(NOW - H),
      purchased: null,
      promos: [{ left: 150, total: 200, expiresAt: iso(NOW + 20 * 24 * H) }],
    }),
    { nowMs: NOW - H },
  );
  pools.recordConsole(
    ctx,
    consoleLine({ account: 'acct-b', readAt: iso(NOW), error: 'layout changed', needsSignIn: false }),
    { nowMs: NOW },
  );
  const snap = await consoleSnap(ctx, NOW);
  const reader = snap.pools.find((p) => p.source === 'console' && p.pool === 'reader');
  assert.strictEqual(reader.state, 'unknown');
  const w = await pools.watch(ctx, { nowMs: NOW, notify: false, readers: consoleReaders() });
  assert.strictEqual(w.raised.filter((e) => e.type === 'reader-auth-error').length, 0);
});

test('console import refuses bad, empty, late and oversized input and leaves records.json byte for byte unchanged', async (t) => {
  const ctx = ctxFor(t);
  pools.recordConsole(
    ctx,
    consoleLine({
      account: 'acct-a',
      readAt: iso(NOW - H),
      purchased: null,
      promos: [{ left: 12.34, total: 200, expiresAt: iso(NOW + 40 * H) }],
    }),
    { nowMs: NOW - H },
  );
  const before = fs.readFileSync(pools.recordsPathForTest(ctx), 'utf8');
  const unchanged = () => assert.strictEqual(fs.readFileSync(pools.recordsPathForTest(ctx), 'utf8'), before);

  assert.throws(() => pools.recordConsole(ctx, '', { nowMs: NOW }), /no console reading in the input/);
  assert.throws(() => pools.recordConsole(ctx, '   \n\t\n', { nowMs: NOW }), /no console reading in the input/);
  assert.throws(() => pools.recordConsole(ctx, 'x'.repeat(1024 * 1024 + 1), { nowMs: NOW }), /larger than 1 MiB/);
  unchanged();

  const cases = [
    ['not json', 'not json', /not a JSON object/],
    ['no purchased', consoleLine({ account: 'acct-z', readAt: iso(NOW), promos: [] }), /needs purchased/],
    [
      'e-mail account',
      consoleLine({ account: 'someone@example.com', readAt: iso(NOW), purchased: null, promos: [] }),
      /short label/,
    ],
    [
      'left over total',
      consoleLine({
        account: 'acct-z',
        readAt: iso(NOW),
        purchased: null,
        promos: [{ left: 210, total: 200, expiresAt: iso(NOW + 10 * H) }],
      }),
      /more than its total/,
    ],
    [
      'no expiresAt',
      consoleLine({ account: 'acct-z', readAt: iso(NOW), purchased: null, promos: [{ left: 1, total: 2 }] }),
      /no valid expiresAt/,
    ],
    [
      'future readAt',
      consoleLine({ account: 'acct-z', readAt: iso(NOW + H), purchased: null, promos: [] }),
      /in the future/,
    ],
  ];
  for (const c of cases) {
    const r = pools.recordConsole(ctx, c[1], { nowMs: NOW });
    assert.deepStrictEqual(r.applied, [], c[0]);
    assert.strictEqual(r.invalid.length, 1, c[0]);
    assert.match(r.invalid[0].reason, c[2], c[0]);
    unchanged();
  }

  const old = pools.recordConsole(
    ctx,
    consoleLine({
      account: 'acct-a',
      readAt: iso(NOW - 2 * H),
      purchased: null,
      promos: [{ left: 1, total: 200, expiresAt: iso(NOW + 40 * H) }],
    }),
    { nowMs: NOW },
  );
  assert.deepStrictEqual(old.applied, []);
  assert.deepStrictEqual(old.skipped, ['acct-a']);
  unchanged();
});

test('recordPool refuses the console source; runCli import exits 1 on a bad line but applies the good ones', async (t) => {
  const ctx = ctxFor(t);
  assert.throws(
    () => pools.recordPool(ctx, { source: 'console', account: 'acct-a', pool: 'promo-20261204', left: '1' }),
    /written only by pools record --console/,
  );
  const good = consoleLine({ account: 'acct-good', readAt: iso(NOW), purchased: { left: 5 }, promos: [] });
  const out = [];
  let code = 0;
  await pools.runCli(
    ctx,
    ['record', '--console', '-'],
    {
      JSON_MODE: false,
      jsonOut: () => {},
      print: (s) => out.push(s),
      fail: (m) => assert.fail(m),
      setExitCode: (c) => {
        code = c;
      },
    },
    { stdinText: 'not json\n' + good + '\n', nowMs: NOW },
  );
  assert.strictEqual(code, 1);
  assert.ok(out.some((l) => /invalid: line 1: not a JSON object/.test(l)));
  const snap = await consoleSnap(ctx, NOW);
  const goodRow = snap.pools.find((p) => p.source === 'console' && p.account === 'acct-good' && p.pool === 'purchased');
  assert.strictEqual(goodRow.left, 5);
});
