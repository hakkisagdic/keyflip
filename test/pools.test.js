// Tests for src/pools.js: every pool in one reading, display rules, "will expire unused", the three exceptions.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as exceptions from '../src/exceptions.js';
import * as history from '../src/history.js';
import * as config from '../src/config.js';
import * as ledger from '../src/ledger.js';
import { spawnSync } from 'child_process';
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
  assert.strictEqual(calls[0].opts.timeoutMs, 15000);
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

  const cliParked = runCliPools(ctx, ['parked', '--json']);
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
  const secretSentinel = 'UNIQUE-SECRET-STDIN-SENTINEL-98765';

  // Unrelated text -> exits 1, no parked.json or ledger written
  const miss = runCliPools(ctx, ['park', 'copilot', '--detect', '--by', 'script:runner'], 'all ok\n' + secretSentinel);
  assert.strictEqual(miss.status, 1);
  assert.strictEqual(fs.existsSync(pools.parkedPathForTest(ctx)), false);
  assert.strictEqual(ledger.query(ctx, { kind: 'pool' }).length, 0);
  assert.strictEqual(miss.stdout.indexOf(secretSentinel), -1);
  assert.strictEqual(miss.stderr.indexOf(secretSentinel), -1);

  // Matching text -> parks copilot until next monthly reset, exits 0, never stores/prints stdin
  const hit = runCliPools(
    ctx,
    ['park', 'copilot', '--detect', '--by', 'script:runner'],
    'Error: You have exceeded your monthly quota for ' + secretSentinel,
  );
  assert.strictEqual(hit.status, 0, hit.stderr);
  assert.strictEqual(hit.stdout.indexOf(secretSentinel), -1);
  assert.strictEqual(hit.stderr.indexOf(secretSentinel), -1);

  const parkedRaw = fs.readFileSync(pools.parkedPathForTest(ctx), 'utf8');
  assert.strictEqual(parkedRaw.indexOf(secretSentinel), -1);
  const parkedDoc = JSON.parse(parkedRaw);
  assert.ok(parkedDoc.copilot);
  assert.strictEqual(parkedDoc.copilot.reason, 'pattern 0');

  const ledgerFiles = fs.readdirSync(ledger.ledgerDir(ctx));
  const ledgerRaw = ledgerFiles.map((f) => fs.readFileSync(path.join(ledger.ledgerDir(ctx), f), 'utf8')).join('');
  assert.strictEqual(ledgerRaw.indexOf(secretSentinel), -1);
  const evs = ledger.query(ctx, { kind: 'pool.parked' });
  assert.strictEqual(evs.length, 1);
  assert.match(evs[0].reason, /cause=pattern 0$/);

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
