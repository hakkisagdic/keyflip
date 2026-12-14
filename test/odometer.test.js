// Tests for src/odometer.js: a total that survives resets, and the trip of the current window.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as odometer from '../src/odometer.js';
import * as pools from '../src/pools.js';
import { makeCtx } from './helpers.js';

const T0 = Date.parse('2026-12-02T10:00:00Z');
const DAY = 24 * 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const R1 = T0 + 3 * DAY;

function ctxFor(t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
const row = (f, now) =>
  pools.makePool(
    Object.assign({ source: 'claude', account: 'acct-a', pool: 'weekly', resetsAt: iso(R1) }, f),
    now || T0,
  );
const file = (ctx) => path.join(ctx.configDir, 'pools', 'odometer.json');
const view = (ctx, r) => odometer.annotate(ctx, [r])[0];

test('trip and odometer grow inside one window', (t) => {
  const ctx = ctxFor(t);
  odometer.update(ctx, [row({ used: 40 })], T0);
  odometer.update(ctx, [row({ used: 55 })], T0 + 3600000);
  const r = view(ctx, row({ used: 55 }));
  assert.strictEqual(r.trip, 55);
  assert.strictEqual(r.odometer, 55);
  assert.strictEqual(fs.statSync(file(ctx)).mode & 0o777, 0o600);
  assert.ok(JSON.parse(fs.readFileSync(file(ctx), 'utf8')).since);
});

test('a later resetsAt closes the window and the total keeps the old trip', (t) => {
  const ctx = ctxFor(t);
  odometer.update(ctx, [row({ used: 40 })], T0);
  odometer.update(ctx, [row({ used: 55 })], T0 + 1000);
  const t2 = T0 + 4 * DAY;
  odometer.update(ctx, [row({ used: 5, resetsAt: iso(R1 + 7 * DAY) }, t2)], t2);
  let r = view(ctx, row({ used: 5, resetsAt: iso(R1 + 7 * DAY) }, t2));
  assert.strictEqual(r.odometer, 60);
  assert.strictEqual(r.trip, 5);
  assert.strictEqual(r.tripSince, iso(t2));
  odometer.update(ctx, [row({ used: 8, resetsAt: iso(R1 + 7 * DAY) }, t2)], t2 + 1000);
  r = view(ctx, row({ used: 8, resetsAt: iso(R1 + 7 * DAY) }, t2));
  assert.strictEqual(r.odometer, 63);
});

test('a one-second resetsAt jitter does not close a window; an early reset does', (t) => {
  const ctx = ctxFor(t);
  odometer.update(ctx, [row({ used: 40 })], T0);
  odometer.update(ctx, [row({ used: 50, resetsAt: iso(R1 + 1000) })], T0 + 1000);
  let r = view(ctx, row({ used: 50 }));
  assert.strictEqual(r.odometer, 50);
  assert.strictEqual(r.trip, 50);
  odometer.update(ctx, [row({ used: 10, resetsAt: iso(R1 + 1000) })], T0 + 2000);
  r = view(ctx, row({ used: 10 }));
  assert.strictEqual(r.odometer, 60);
  assert.strictEqual(r.trip, 10);
  assert.strictEqual(r.tripSince, iso(T0 + 2000));
});

test('rows that are not live windows leave the file and the row alone', (t) => {
  const ctx = ctxFor(t);
  odometer.update(ctx, [row({ used: 40 })], T0);
  const before = fs.readFileSync(file(ctx));
  const rows = [
    row({ used: 70, state: 'stale' }),
    row({ used: 70, state: 'unknown' }),
    row({ used: 70, kind: 'balance', unit: 'usd', total: 100, expiresAt: iso(R1) }),
    row({ used: 70, kind: 'spend', unit: 'usd', total: 100 }),
    row({ used: null, left: null, pool: 'other' }),
  ];
  odometer.update(ctx, rows, T0 + 5000);
  assert.ok(before.equals(fs.readFileSync(file(ctx))));
  odometer.annotate(ctx, rows).forEach((r) => {
    assert.ok(!('odometer' in r) && !('trip' in r) && !('tripSince' in r));
  });
});

test('watch keeps the total across a rolled window; readPools only reads', async (t) => {
  const ctx = ctxFor(t);
  let now = T0;
  let reading = () => row({ used: 40 });
  const deps = () => ({
    nowMs: now,
    readers: {
      claude: async () => [reading()],
      agy: async () => [],
      kiro: async () => [],
      codex: async () => [],
      keysmith: async () => [],
      qoder: async () => [],
      copilot: async () => [],
      recorded: async () => [],
    },
  });
  await pools.watch(ctx, deps());
  now = T0 + 4 * DAY;
  const next = iso(R1 + 7 * DAY);
  reading = () => row({ used: 5, resetsAt: next }, now);
  const w = await pools.watch(ctx, deps());
  const r = w.snapshot.pools.find((p) => p.account === 'acct-a');
  assert.strictEqual(r.odometer, 45);
  assert.strictEqual(r.trip, 5);
  const m = fs.statSync(file(ctx)).mtimeMs;
  const snap = await pools.readPools(ctx, deps());
  const r2 = snap.pools.find((p) => p.account === 'acct-a');
  assert.deepStrictEqual([r2.odometer, r2.trip, r2.tripSince], [45, 5, iso(now)]);
  assert.strictEqual(fs.statSync(file(ctx)).mtimeMs, m);
});

test('a corrupt file is set aside once and watch still returns', async (t) => {
  const ctx = ctxFor(t);
  fs.mkdirSync(path.dirname(file(ctx)), { recursive: true });
  fs.writeFileSync(file(ctx), '{not json');
  const none = async () => [];
  const w = await pools.watch(ctx, {
    nowMs: T0,
    readers: {
      claude: async () => [row({ used: 40 })],
      agy: none,
      kiro: none,
      codex: none,
      keysmith: none,
      qoder: none,
      copilot: none,
      recorded: none,
    },
  });
  assert.ok(w.snapshot);
  assert.strictEqual(fs.readFileSync(file(ctx) + '.bad', 'utf8'), '{not json');
  assert.strictEqual(JSON.parse(fs.readFileSync(file(ctx), 'utf8')).schemaVersion, 1);
});
