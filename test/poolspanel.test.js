// FAB-5087: one command (`keyflip quota --all`) has every row, and names what cannot be read. The second Kiro account and
// DeepSeek's request count are rows in `keyflip pools` as well.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as panel from '../src/usagepanel.js';
import * as quotatable from '../src/quotatable.js';
import * as kiroapikey from '../src/kiroapikey.js';
import * as compute from '../src/compute.js';
import * as config from '../src/config.js';
import { makeCtx } from './helpers.js';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const MIN = 60 * 1000;
const H = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

function ctxFor(t, platform) {
  const ctx = makeCtx({ platform: platform || 'linux' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
function put(ctx, rel, doc) {
  const f = path.join(ctx.home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof doc === 'string' ? doc : JSON.stringify(doc));
}
function kiroKey(ctx, name) {
  fs.mkdirSync(kiroapikey.metaDir(ctx), { recursive: true });
  fs.writeFileSync(
    kiroapikey.metaFile(ctx, name),
    JSON.stringify({ account: name, owned: true, service: 'keyflip:kiro-apikey:' + name }),
  );
}
const guard = (at, used) => ({
  logins: { 'a#1': { at: at, reading: { used: used, limit: 1000, resetsOn: '2027-01-01' } } },
});
const GUARD = '.local/share/keysmith/credit-guard.json';
const LOG = '.local/share/keysmith/usage.jsonl';
const KS_CONFIG = '.config/keysmith/config.json';
const requests = (list) =>
  list
    .map(([adapter, ms, usd]) => JSON.stringify({ ts: iso(ms), adapter: adapter, cost: { usd: usd || 0 } }) + '\n')
    .join('');
const collect = (ctx, extra) =>
  panel.collect(
    ctx,
    Object.assign(
      { nowMs: NOW, quotaRows: [], codexbarPath: null, kiro: { accounts: [], keys: [] }, env: { PATH: '' } },
      extra,
    ),
  );

test('kiro: one row per API key entry, read without a Keychain call; a recorded figure takes its place', async (t) => {
  const ctx = ctxFor(t);
  ctx.run = () => assert.fail('no command may run');
  put(ctx, GUARD, guard(NOW - H, 940));
  kiroKey(ctx, 'second');
  kiroKey(ctx, 'third');
  pools.recordPool(
    ctx,
    { source: 'kiro', account: 'third', pool: 'monthly', unit: 'credits', used: 10, total: 1000, left: 990 },
    { nowMs: NOW },
  );
  const only = pools.READER_NAMES.filter((n) => ['kiro', 'recorded'].indexOf(n) === -1);
  const snap = await pools.readPools(ctx, { nowMs: NOW, skip: only });
  assert.deepStrictEqual(
    snap.pools.map((p) => [p.source, p.account, p.state, p.used]),
    [
      ['kiro', 'kiro-cli', 'live', 940],
      ['kiro', 'second', 'unknown', null],
      ['kiro', 'third', 'live', 10],
    ],
  );
  assert.match(snap.pools[1].reason, /^its usage needs the API key.*--source kiro --account second/);
});

test('kiro: a newer answer of the usage endpoint replaces a day-old guard figure, never a newer one', async (t) => {
  const ctx = ctxFor(t);
  const usage = (at) =>
    fs.writeFileSync(
      path.join(ctx.configDir, 'tool-usage.json'),
      JSON.stringify({
        kiro: { used: 95.5, left: 4.5, readAt: at, resetsAt: '2027-01-01T00:00:00Z', detail: '955 / 1000 CREDIT' },
      }),
    );
  const read = async () =>
    (await pools.readKiro(ctx, NOW, {})).map((p) => [p.account, p.state, p.used, p.left, p.unit]);
  put(ctx, GUARD, guard(NOW - 24 * H, 700));
  assert.deepStrictEqual(await read(), [['kiro-cli', 'stale', 700, 300, 'credits']]);
  usage(NOW - 5 * MIN);
  assert.deepStrictEqual(await read(), [['kiro-cli', 'live', 955, 45, 'credits']]);
  put(ctx, GUARD, guard(NOW - MIN, 960));
  assert.deepStrictEqual(await read(), [['kiro-cli', 'live', 960, 40, 'credits']]);
  fs.unlinkSync(path.join(ctx.home, GUARD));
  assert.deepStrictEqual(await read(), [['kiro-cli', 'live', 955, 45, 'credits']]);
});

test('deepseek: the request count of the keysmith log, per source, also for a capped source', async (t) => {
  const ctx = ctxFor(t);
  put(ctx, KS_CONFIG, { limits: { spend: { adapters: { 'deepseek-2': 5 } } } });
  put(
    ctx,
    LOG,
    requests([
      ['deepseek-1', NOW - H],
      ['deepseek-1', NOW - 30 * H],
      ['deepseek-2', NOW - 2 * H, 0.5],
      ['deepseek-1', NOW - 8 * 24 * H], // older than the week
      ['groq', NOW - H],
    ]),
  );
  const skip = pools.READER_NAMES.filter((n) => n !== 'keysmith');
  const snap = await pools.readPools(ctx, { nowMs: NOW, noGateway: true, skip: skip });
  const row = snap.pools.find((p) => p.account === 'deepseek*');
  assert.deepStrictEqual([row.used, row.left], [3, null]);
  assert.match(row.note, /2 in the last 24 h; DeepSeek reports no remaining quota/);
  assert.deepStrictEqual(row.requests, [
    { adapter: 'deepseek-1', day: 1, week: 2 },
    { adapter: 'deepseek-2', day: 1, week: 1 },
  ]);
});

test('keysmith: without a usage log nothing is shown as 0', async (t) => {
  const ctx = ctxFor(t);
  put(ctx, KS_CONFIG, { limits: { spend: { adapters: { 'cap-a': 5 } } } });
  const skip = pools.READER_NAMES.filter((n) => n !== 'keysmith');
  const snap = await pools.readPools(ctx, { nowMs: NOW, noGateway: true, skip: skip });
  assert.deepStrictEqual(
    snap.pools.map((p) => [p.account, p.state, p.used, p.reason]),
    [
      ['cap-a', 'unknown', null, 'no keysmith usage log on this machine'],
      ['default', 'unknown', null, 'no keysmith usage log on this machine'],
    ],
  );
});

test('quota --all: every pool has its row, with a figure or a reason', async (t) => {
  const ctx = ctxFor(t, 'darwin');
  put(ctx, KS_CONFIG, {
    adapters: { 'deepseek-1': { apiKeyEnv: 'X' }, 'deepseek-2': { apiKeyEnv: 'X' }, 'cap-b': { disabled: true } },
    limits: { spend: { adapters: { 'cap-a': 10, 'cap-b': 10 } } },
  });
  put(
    ctx,
    LOG,
    requests([
      ['deepseek-1', NOW - H],
      ['cap-a', NOW - H, 4],
      ['cap-b', NOW - H, 10],
    ]),
  );
  const credit = { account: 'acct-a', readAt: iso(NOW), purchased: { left: 12.5 }, promos: [] };
  credit.promos.push({ left: 5, total: 200, expiresAt: iso(NOW + 48 * H) });
  pools.recordConsole(ctx, JSON.stringify(credit), { nowMs: NOW });
  pools.recordPool(
    ctx,
    { source: 'kiro', account: 'second', pool: 'monthly', unit: 'credits', used: 10, left: 990 },
    { nowMs: NOW },
  );
  pools.recordPool(
    ctx,
    { source: 'colab', account: 'credit', pool: 'units', unit: 'credits', left: 142 },
    { nowMs: NOW },
  );
  config.set(ctx, 'pools.kaggleCommand', ['FAKE-kaggle']);
  config.set(ctx, 'pools.allocations', '{"kaggle": "training"}');
  await compute.sample(ctx, { nowMs: NOW, run: () => ({ code: 0, stdout: '"Device Utilization %"=97' }) });
  const kiro = {
    accounts: [],
    keys: [
      { account: 'second', present: true },
      { account: 'third', present: true },
    ],
  };
  const noApi = {
    tool: 'api',
    account: '-',
    pool: '-',
    used: null,
    left: null,
    unit: 'credits',
    reason: 'none set up',
  };
  const deps = { kiro: kiro, quotaRows: [noApi] };
  const out = JSON.stringify({ gpu: { usedHours: 6, totalHours: 30 }, quotaRefreshTime: '2026-12-19T00:00:00Z' });

  // a cached read starts no command: Kaggle says that it has no reading yet
  const kaggleRun = async () => assert.fail('a cached read runs nothing');
  const cached = await collect(ctx, Object.assign({ kaggleRun: kaggleRun }, deps));
  assert.match(cached.rows.find((r) => r.provider === 'kaggle').reason, /no reading yet/);

  const p = await collect(ctx, Object.assign({ live: true, kaggleRun: async () => ({ code: 0, out: out }) }, deps));
  const find = (provider, account, pool) =>
    p.rows.filter((r) => r.provider === provider && r.account === account && (!pool || r.pool === pool));
  const figures = (r) => r.map((x) => [x.used, x.left, x.unit, x.state]);
  assert.deepStrictEqual(figures(find('deepseek', 'deepseek-1')), [[1, null, 'requests', 'ok']]);
  assert.deepStrictEqual(figures(find('deepseek', 'deepseek-2')), [[0, null, 'requests', 'ok']]);
  assert.match(find('deepseek', 'deepseek-1')[0].note, /DeepSeek reports no remaining quota/);
  assert.deepStrictEqual(figures(find('keysmith', 'cap-a')), [[4, 6, 'usd', 'ok']]);
  assert.deepStrictEqual(figures(find('keysmith', 'cap-b')), [[10, null, 'usd', 'ok']], 'an ended cap is no alarm');
  assert.match(find('keysmith', 'cap-b')[0].note, /^ended: its source is disabled/);
  assert.deepStrictEqual(figures(find('api', 'acct-a', 'purchased')), [[0, 12.5, 'usd', 'ok']]);
  assert.strictEqual(p.rows.filter((r) => r.provider === 'api').length, 2, 'no "none set up" row beside the readings');
  assert.deepStrictEqual(figures(find('kiro', 'api-key:second')), [[10, 990, 'credits', 'ok']]);
  assert.match(find('kiro', 'api-key:third')[0].reason, /^its usage needs the API key/);
  assert.deepStrictEqual(figures(find('colab', 'credit')), [[0, 142, 'credits', 'ok']]);
  assert.deepStrictEqual(figures(find('kaggle', 'default', 'gpu weekly')), [[6, 24, 'hours', 'ok']]);
  assert.strictEqual(find('kaggle', 'default', 'gpu weekly')[0].note, 'for: training');
  assert.match(find('kaggle', 'default', 'tpu weekly')[0].reason, /no tpu quota/);
  assert.deepStrictEqual(
    figures(find('mac-gpu', 'local')),
    [[97, 3, 'pct', 'ok']],
    'a busy GPU is no quota running out',
  );
  assert.match(find('mac-ane', 'default')[0].reason, /no program has written its busy time yet/);
  p.rows.forEach((r) =>
    assert.ok(r.used !== null || r.reason, 'a row without a figure says why: ' + JSON.stringify(r)),
  );
  assert.match(panel.renderText(p), /deepseek {2}deepseek-1 {2}requests, 7 days {2}1 requests .*- 1 in the last 24 h/);

  // the cached read after it has the Kaggle hours, still without the command
  const later = await collect(ctx, Object.assign({ kaggleRun: kaggleRun, snapshot: false }, deps, { nowMs: NOW + H }));
  const gpu = later.rows.find((r) => r.provider === 'kaggle' && r.pool === 'gpu weekly');
  assert.deepStrictEqual([gpu.used, gpu.source, gpu.ageSeconds], [6, 'last-known', 3600]);
  // and once the week is over, no figure
  const over = await collect(ctx, Object.assign({ snapshot: false }, deps, { nowMs: NOW + 6 * 24 * H }));
  const old = over.rows.find((r) => r.provider === 'kaggle' && r.pool === 'gpu weekly');
  assert.deepStrictEqual([old.used, old.reason], [null, 'the window reset after the last reading']);
});

test('quota --all: a pools reader that throws is one row with the reason, and the panel stands', async (t) => {
  const ctx = ctxFor(t);
  fs.writeFileSync(path.join(ctx.configDir, 'compute'), 'a file where the folder should be');
  config.set(ctx, 'pools.kaggleCommand', ['FAKE-kaggle']);
  const p = await collect(ctx, { live: true, kaggleRun: async () => Promise.reject(new Error('boom')) });
  assert.match(p.rows.find((r) => r.provider === 'kaggle').reason, /reader failed: boom/);
  assert.ok(p.rows.some((r) => r.provider === 'claude'));
});

test('quota --all: a page that asks every few seconds does not read the log again within the memo time', async (t) => {
  const ctx = ctxFor(t);
  put(ctx, KS_CONFIG, { adapters: { 'deepseek-1': { apiKeyEnv: 'X' } } });
  put(ctx, LOG, requests([['deepseek-1', NOW - H]]));
  const count = async (ms, memo) =>
    (await collect(ctx, { nowMs: ms, poolsMemoMs: memo })).rows.find((r) => r.provider === 'deepseek').used;
  assert.strictEqual(await count(NOW, 60000), 1);
  fs.appendFileSync(path.join(ctx.home, LOG), requests([['deepseek-1', NOW - H]]));
  assert.strictEqual(await count(NOW + 30000, 60000), 1);
  assert.strictEqual(await count(NOW + 30000), 2);
});

test('quota --all from the command line prints those rows', async (t) => {
  const ctx = ctxFor(t);
  put(ctx, LOG, requests([['deepseek-1', Date.now() - H]]));
  kiroKey(ctx, 'second');
  ctx.run = () => ({ code: 44, stdout: '', stderr: '' });
  const out = [];
  await quotatable.runCli(ctx, ['--all'], { print: (s) => out.push(s) });
  assert.match(out[0], /^deepseek {2}deepseek-1 {2}requests, 7 days {2}1 requests/m);
  assert.match(out[0], /^kiro {2}api-key:second {2}/m);
  assert.match(out[0], /^kaggle {2}default .*not set up: set pools\.kaggleCommand/m);
  assert.match(out[0], /^colab {2}default .*not set up/m);
});
