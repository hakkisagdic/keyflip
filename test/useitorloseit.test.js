// The use-it-or-lose-it pick strategy (FAB-1801) and the weekly "burned unused" history. Fakes only:
// no account is read over the network, switched or run.
import { test } from 'node:test';
import assert from 'node:assert';
import { makeCtx } from './helpers.js';
import * as pace from '../src/pace.js';
import * as pools from '../src/pools.js';
import * as config from '../src/config.js';

// Wednesday 2 Dec 2026, noon UTC. The owner's case: one account resets on Friday, one on Monday.
const NOW = Date.parse('2026-12-02T12:00:00Z');
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const FRIDAY = Date.parse('2026-12-04T09:00:00Z');
const MONDAY = Date.parse('2026-12-07T09:00:00Z');

function reading(account, used, resetMs, extra) {
  return Object.assign(
    {
      account: account,
      runnable: true,
      status: 'ok',
      used: used,
      fiveHour: 10,
      resetsAt: resetMs ? new Date(resetMs).toISOString() : null,
      resetSource: 'live',
      pools: [],
    },
    extra || {},
  );
}

function rowsOf(readings, model) {
  return pace.compute(readings, { nowMs: NOW, model: model });
}

function pickOf(readings, o) {
  o = o || {};
  return pace.pick(rowsOf(readings, o.model), o.load || {}, {
    nowMs: NOW,
    strategy: 'use-it-or-lose-it',
    avoid: o.avoid || null,
  });
}

test('use-it-or-lose-it: the Friday-reset account goes before the Monday-reset one, even with less left', function () {
  const readings = [reading('monday', 10, MONDAY), reading('friday', 60, FRIDAY)];
  const p = pickOf(readings);
  assert.strictEqual(p.account, 'friday');
  assert.strictEqual(p.strategy, 'use-it-or-lose-it');
  assert.match(p.reason, /weekly resets in 45 h, 40% left/);
  // the default (pace) strategy ranks by safe rate and may choose otherwise: the strategies differ
  const def = pace.pick(rowsOf(readings), {}, { nowMs: NOW });
  assert.strictEqual(def.strategy, undefined);
});

test('use-it-or-lose-it: an exhausted 5-hour window skips the soonest reset', function () {
  const readings = [reading('monday', 10, MONDAY), reading('friday', 60, FRIDAY, { fiveHour: 99 })];
  const p = pickOf(readings);
  assert.strictEqual(p.account, 'monday');
});

test('use-it-or-lose-it: a spent weekly pool or reserve is never picked', function () {
  const readings = [reading('monday', 10, MONDAY), reading('friday', 97, FRIDAY)];
  assert.strictEqual(pickOf(readings).account, 'monday');
});

test('use-it-or-lose-it: model buckets (Opus, Sonnet, Fable) are respected', function () {
  const friday = reading('friday', 50, FRIDAY, {
    pools: [
      { pool: 'weekly:opus', used: 100, resetsAt: null },
      { pool: 'weekly:fable', used: 99, resetsAt: null },
      { pool: 'weekly:sonnet', used: 20, resetsAt: null },
    ],
  });
  const readings = [reading('monday', 10, MONDAY), friday];
  assert.strictEqual(pickOf(readings, { model: 'claude-opus-5-5' }).account, 'monday');
  assert.strictEqual(pickOf(readings, { model: 'claude-fable-1' }).account, 'monday');
  assert.strictEqual(pickOf(readings, { model: 'fable' }).account, 'monday');
  assert.strictEqual(pickOf(readings, { model: 'claude-sonnet-5' }).account, 'friday');
  assert.strictEqual(pickOf(readings).account, 'friday');
  // the default strategy honours the bucket by the same rule
  assert.strictEqual(pace.pick(rowsOf(readings, 'claude-opus-5-5'), {}, { nowMs: NOW }).account, 'monday');
});

test('use-it-or-lose-it: the desktop app account only when no other account fits', function () {
  const readings = [reading('monday', 10, MONDAY), reading('friday', 60, FRIDAY)];
  assert.strictEqual(pickOf(readings, { avoid: 'friday' }).account, 'monday');
  const tight = [reading('monday', 99, MONDAY), reading('friday', 60, FRIDAY)];
  const p = pickOf(tight, { avoid: 'friday' });
  assert.strictEqual(p.account, 'friday');
  assert.match(p.reason, /desktop app account/);
});

test('use-it-or-lose-it: parallel jobs fill the soonest reset up to its safe rate, then spill over', function () {
  // friday: 40 % left, 45 h -> safe rate (40-5)/45 = 0.78 %/h -> cap 1 job; monday: 90 % left, 117 h -> cap 1
  const readings = [reading('monday', 10, MONDAY), reading('friday', 60, FRIDAY), reading('later', 0, MONDAY + DAY)];
  const rows = rowsOf(readings);
  const up = pace.upcoming(rows, {}, { nowMs: NOW, strategy: 'use-it-or-lose-it' }, 3);
  assert.deepStrictEqual(
    up.map((u) => u.account),
    ['friday', 'monday', 'later'],
  );
  // a fourth finds no room
  const four = pace.upcoming(rows, {}, { nowMs: NOW, strategy: 'use-it-or-lose-it' }, 4);
  assert.strictEqual(four[3].account, null);
  assert.match(four[3].reason, /at its safe rate/);
});

test('use-it-or-lose-it: a near reset with plenty left carries several jobs', function () {
  // friday at 6 h with 70 % left -> safe rate 65/6 = 10.8 %/h -> cap 5
  const soon = NOW + 6 * HOUR;
  const readings = [reading('monday', 10, MONDAY), reading('friday', 30, soon)];
  const up = pace.upcoming(rowsOf(readings), {}, { nowMs: NOW, strategy: 'use-it-or-lose-it' }, 3);
  assert.deepStrictEqual(
    up.map((u) => u.account),
    ['friday', 'friday', 'friday'],
  );
});

test('use-it-or-lose-it: an account without a reading only after the known ones', function () {
  const dark = reading('dark', null, null);
  dark.used = null;
  const readings = [dark, reading('monday', 99, MONDAY)];
  const p = pickOf(readings);
  assert.strictEqual(p.account, 'dark');
  assert.match(p.reason, /no reading/);
});

test('strategyOf: config pace.strategy, a flag over it, an unknown name refused', function () {
  const ctx = makeCtx();
  assert.strictEqual(pace.strategyOf(ctx), 'pace');
  config.set(ctx, 'pace.strategy', 'use-it-or-lose-it');
  assert.strictEqual(pace.strategyOf(ctx), 'use-it-or-lose-it');
  assert.strictEqual(pace.strategyOf(ctx, 'pace'), 'pace');
  assert.throws(() => pace.strategyOf(ctx, 'random'), /unknown strategy/);
  assert.throws(() => config.set(ctx, 'pace.strategy', 'random'));
});

test('pace(): the strategy, the desktop account and the next three picks', async function () {
  const ctx = makeCtx();
  const iso = (ms) => new Date(ms).toISOString();
  const p = await pace.pace(ctx, {
    nowMs: NOW,
    accounts: ['monday', 'friday', 'desk'],
    runnable: () => true,
    infos: {
      monday: { status: 'ok', usage: { sevenDay: { pct: 10, resetsAt: iso(MONDAY) } } },
      friday: { status: 'ok', usage: { sevenDay: { pct: 60, resetsAt: iso(FRIDAY) } } },
      desk: { status: 'ok', usage: { sevenDay: { pct: 0, resetsAt: iso(NOW + DAY) } } },
    },
    resets: {},
    history: [],
    jobs: [],
    desktopAccount: 'desk',
    strategy: 'use-it-or-lose-it',
    upcoming: 3,
  });
  assert.strictEqual(p.strategy, 'use-it-or-lose-it');
  assert.strictEqual(p.next.account, 'friday');
  assert.deepStrictEqual(
    p.upcoming.map((u) => u.account),
    ['friday', 'monday', 'desk'],
  );
  assert.match(pace.renderText(p), /next job \(use-it-or-lose-it\): friday/);
});

// ---- burned unused ------------------------------------------------------------------------------

function s(at, account, used) {
  return { at: new Date(at).toISOString(), account: account, used: used };
}

test('burnedUnused: with a known reset time, the share left at the last reading before each reset', function () {
  const reset1 = Date.parse('2026-11-27T09:00:00Z');
  const samples = [
    s(reset1 - 3 * DAY, 'friday', 50),
    s(reset1 - 2 * HOUR, 'friday', 88),
    s(reset1 + HOUR, 'friday', 0),
    s(reset1 + 2 * DAY, 'friday', 30),
  ];
  const rows = pools.burnedUnused(samples, { friday: new Date(FRIDAY).toISOString() }, { nowMs: NOW });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].account, 'friday');
  assert.strictEqual(rows[0].resetAt, '2026-11-27T09:00:00.000Z');
  assert.strictEqual(rows[0].used, 88);
  assert.strictEqual(rows[0].unused, 12);
  assert.strictEqual(rows[0].lastReadHoursBefore, 2);
  assert.strictEqual(rows[0].resetFrom, 'reset time');
  // a low-use week is caught too (a fall from 10 % to 0 is no "fall in use")
  const low = pools.burnedUnused(
    [s(reset1 - HOUR, 'quiet', 10), s(reset1 + HOUR, 'quiet', 0)],
    { quiet: new Date(FRIDAY).toISOString() },
    { nowMs: NOW },
  );
  assert.strictEqual(low[0].unused, 90);
});

test('burnedUnused: without a reset time, a fall in use marks the reset', function () {
  const t = Date.parse('2026-11-25T00:00:00Z');
  const rows = pools.burnedUnused(
    [s(t, 'monday', 70), s(t + HOUR, 'monday', 93), s(t + 2 * HOUR, 'monday', 1), s(t + 3 * HOUR, 'monday', 5)],
    {},
    { nowMs: NOW },
  );
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].unused, 7);
  assert.strictEqual(rows[0].resetFrom, 'fall in use');
  assert.match(pools.renderBurned(rows), /monday\s+7% burned unused/);
  assert.match(pools.renderBurned(rows), /1 week\(s\), on average 7% burned unused/);
  assert.strictEqual(pools.renderBurned([]), 'No weekly reset seen in the history yet.');
});

test('burnedInputs: usage history and pools history, saved accounts only', async function () {
  const ctx = makeCtx();
  const inp = await pools.burnedInputs(ctx, {
    accounts: ['friday'],
    usage: [
      { at: '2026-11-26T00:00:00Z', account: 'friday', sevenDay: 80 },
      { at: '2026-11-26T00:00:00Z', account: 'usage-panel', sevenDay: 5 },
    ],
    poolsHistory: [
      {
        at: '2026-11-27T00:00:00Z',
        pools: [
          { s: 'claude', a: 'friday', p: 'weekly', u: 91, end: '2026-11-27T09:00:00.000Z' },
          { s: 'claude', a: 'friday', p: '5h', u: 50 },
          { s: 'kiro', a: 'friday', p: 'weekly', u: 1 },
        ],
      },
    ],
    resets: {},
  });
  assert.strictEqual(inp.samples.length, 2);
  assert.strictEqual(inp.resets.friday, '2026-11-27T09:00:00.000Z');
  const rows = pools.burnedUnused(inp.samples, inp.resets, { nowMs: NOW });
  assert.strictEqual(rows[0].unused, 9);
});
