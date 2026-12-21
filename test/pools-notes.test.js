// FAB-4848: a pool row says when its cap has ended, why it could not be read, and what it is set aside for.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as config from '../src/config.js';
import * as apicredits from '../src/apicredits.js';
import { makeCtx } from './helpers.js';

const NOW = Date.parse('2026-12-12T10:00:00Z');
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const none = {};
['claude', 'agy', 'kiro', 'codex', 'keysmith', 'qoder', 'copilot', 'kaggle', 'commandcode', 'recorded', 'api'].forEach(
  (n) => (none[n] = async () => []),
);

function ctxFor(t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
const without = (...names) => Object.fromEntries(Object.entries(none).filter(([k]) => names.indexOf(k) === -1));

async function keysmithSnap(t, cfg, lines) {
  const ctx = ctxFor(t);
  const dir = path.join(ctx.home, 'ks');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'usage.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  const file = path.join(ctx.home, 'ks.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  const deps = { nowMs: NOW, keysmithDir: dir, keysmithConfig: file, readers: without('keysmith') };
  return { ctx: ctx, snap: await pools.readPools(ctx, deps) };
}
const spent = (adapter, ts, usd) => ({ ts: ts, adapter: adapter, cost: { usd: usd } });

test('keysmith caps: an ended window and a disabled source show ended with nothing left; a live cap stays live', async (t) => {
  const { ctx, snap } = await keysmithSnap(
    t,
    {
      adapters: { 'cap-a': {}, 'cap-b': { disabled: true }, 'cap-c': { disabled: false } },
      limits: {
        spend: {
          'cap-a': { usd: 8, since: '2026-11-12', until: '2026-12-09' },
          'cap-b': { usd: 20, since: '2026-12-01', until: '2026-12-14' },
          'cap-c': { usd: 10, since: '2026-12-01', until: '2026-12-31' },
        },
      },
    },
    [
      spent('cap-a', '2026-12-08T10:00:00Z', 3),
      spent('cap-a', '2026-12-10T10:00:00Z', 4), // after its window: not the cap's
      spent('cap-b', '2026-12-02T10:00:00Z', 1),
      spent('cap-c', '2026-12-02T10:00:00Z', 2),
    ],
  );
  const row = (a) => snap.pools.find((p) => p.account === a);
  assert.deepStrictEqual([row('cap-a').state, row('cap-a').used, row('cap-a').left], ['ended', 3, null]);
  assert.match(row('cap-a').reason, /its window ended 2026-12-09/);
  assert.deepStrictEqual([row('cap-b').state, row('cap-b').left], ['ended', null]);
  assert.match(row('cap-b').reason, /the source is disabled in keysmith/);
  assert.deepStrictEqual([row('cap-c').state, row('cap-c').left], ['live', 8]);

  // 95 % of cap-b is unused and its window ends in 38 h, but a switched-off source is no reason to hurry
  assert.deepStrictEqual(snap.willExpireUnused, []);
  assert.deepStrictEqual(pools.evaluate(snap, NOW), []);
  const line = pools
    .renderText(snap, ctx)
    .split('\n')
    .find((l) => l.includes('cap-a'));
  assert.match(line, /\$3\.00 used of \$8\.00 .*window end 9 Dec 2026 {2}\(ended, .*its window ended 2026-12-09/);
  assert.doesNotMatch(line, /left|expires/);
});

test('keysmith caps: a config that lists its sources as an array marks the disabled one too', async (t) => {
  const { snap } = await keysmithSnap(
    t,
    { adapters: [{ id: 'cap-b', disabled: true }], limits: { spend: { adapters: { 'cap-b': 5, 'cap-c': 5 } } } },
    [],
  );
  const state = (a) => snap.pools.find((p) => p.account === a).state;
  assert.deepStrictEqual([state('cap-b'), state('cap-c')], ['ended', 'live']);
});

test('a Console API account outside the reader list has a row with the reason; a hand balance is its reading', async (t) => {
  const ctx = ctxFor(t);
  apicredits.writeConfig(ctx, {
    accounts: [
      { id: 'acct-a', plan: 'max20x' },
      { id: 'acct-b', plan: 'max20x' },
      { id: 'acct-c', plan: 'max20x', entries: [{ at: iso(NOW - 2 * H), usd: 50 }] },
      { id: 'acct-d', plan: 'max20x', entries: [{ at: '2026-11-20T10:00:00.000Z', usd: 90 }] },
    ],
  });
  const line = { account: 'acct-a', readAt: iso(NOW), purchased: { left: 12.5 }, promos: [] };
  pools.recordConsole(ctx, JSON.stringify(line), { nowMs: NOW });
  const snap = await pools.readPools(ctx, { nowMs: NOW, readers: without('recorded', 'api') });
  const of = (a) => snap.pools.filter((p) => p.account === a);
  assert.deepStrictEqual(
    of('acct-a').map((p) => p.pool),
    ['purchased'],
  );
  assert.strictEqual(of('acct-b')[0].state, 'unknown');
  assert.match(of('acct-b')[0].reason, /not in the Console reader's account list/);
  assert.match(pools.renderText(snap, ctx), /acct-b .*not read: not in the Console reader's account list/);
  assert.deepStrictEqual([of('acct-c')[0].state, of('acct-c')[0].used, of('acct-c')[0].left], ['live', 150, 50]);
  // a balance from before the cycle's own reset is not this cycle's figure
  assert.match(of('acct-d')[0].reason, /before its reset/);
});

test('the older figures of a Console account whose newest reading failed say so', async (t) => {
  const ctx = ctxFor(t);
  const promo = { left: 5, total: 200, expiresAt: iso(NOW + 9 * 24 * H) };
  const good = { account: 'acct-a', readAt: iso(NOW - 5 * H), purchased: null, promos: [promo] };
  const bad = { account: 'acct-a', readAt: iso(NOW - H), error: 'login page', needsSignIn: true };
  pools.recordConsole(ctx, JSON.stringify(good), { nowMs: NOW });
  pools.recordConsole(ctx, JSON.stringify(bad), { nowMs: NOW });
  const snap = await pools.readPools(ctx, { nowMs: NOW, readers: without('recorded') });
  const row = snap.pools.find((p) => p.pool.indexOf('promo-') === 0);
  assert.strictEqual(row.left, 5);
  assert.match(row.reason, /unread since 2026-12-12T09:00:00.000Z: login page/);
});

test('every row without a current reading carries a reason, also when its reader gave none', async (t) => {
  const ctx = ctxFor(t);
  const P = (f) => pools.makePool(Object.assign({ source: 'agy', account: 'a', pool: 'p' }, f), NOW);
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      agy: async () => [
        P({ pool: 'silent' }),
        P({ pool: 'old', used: 5, asOf: iso(NOW - 3 * H) }),
        P({ pool: 'own', reason: 'its own words' }),
        P({ pool: 'ok', used: 5, asOf: iso(NOW) }),
      ],
    }),
  });
  assert.deepStrictEqual(
    snap.pools.map((p) => p.reason),
    [
      'the agy reader gave no figure and no reason',
      'last read 3 h ago, nothing newer since',
      'its own words',
      undefined,
    ],
  );
});

test('pools.notes: the most exact entry names what a row is set aside for, scrubbed of an address', async (t) => {
  const ctx = ctxFor(t);
  config.set(ctx, 'pools.notes', [
    'agy=coding',
    'agy:b=reviews',
    'agy:b:weekly=only merges, ask who@example.com',
    'no text',
    '=no key',
  ]);
  const P = (account, pool) =>
    pools.makePool({ source: 'agy', account: account, pool: pool, used: 1, asOf: iso(NOW) }, NOW);
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    readers: Object.assign({}, none, {
      agy: async () => [P('a', '5h'), P('b', '5h'), P('b', 'weekly')],
      qoder: async () => [pools.makePool({ source: 'qoder', account: 'x', pool: 'credits', used: 1 }, NOW)],
    }),
  });
  assert.deepStrictEqual(
    snap.pools.map((p) => p.allocation),
    ['coding', 'reviews', 'only merges, ask [EMAIL]', undefined],
  );
  assert.match(pools.renderText(snap, ctx), /\[for: reviews\]/);
});
