// FAB-5248: the two locks around account switching, raced by real processes over a dead lock. The autoswitch tick
// lock compared and deleted a dead lock in two steps, so a slower process deleted the lock the faster one had just
// taken, and both ran a tick. The switch lock of src/lock.js never had that race; its test here keeps it so.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as autosw from '../src/autoswitch.js';
import { tmpdir } from './helpers.js';
import { raceForLock, wrongRounds, deadPid } from './helpers-lockrace.js';

test('FAB-5248: of many ticks that meet a dead tick lock exactly one runs', async function () {
  const pid = deadPid();
  const held = await raceForLock(tmpdir(), {
    module: 'autoswitch.js',
    rounds: 150,
    // pidMatchesLock: the rivals here are not named keyflip, and asking ps would only slow the race down.
    take: '(m, ctx) => m.acquireTickLock(ctx, { pidMatchesLock: () => true }).acquired',
    plant: (configDir) =>
      fs.writeFileSync(
        path.join(configDir, autosw.TICK_LOCK_FILE),
        JSON.stringify({ pid: pid, startedAt: Date.now(), token: 'dead' }) + '\n',
      ),
  });
  assert.deepStrictEqual(wrongRounds(held), []);
});

test('FAB-5248: a tick that is about to delete a dead lock does not delete the live one that replaced it', function () {
  const ctx = { configDir: tmpdir() };
  const file = path.join(ctx.configDir, autosw.TICK_LOCK_FILE);
  const opts = { pidMatchesLock: () => true };
  fs.writeFileSync(file, JSON.stringify({ pid: deadPid(), startedAt: Date.now(), token: 'dead' }) + '\n');
  // Both ticks have read the dead lock; at the moment ours deletes it, the rival runs in full.
  const real = fs.rmSync;
  let rival = null;
  fs.rmSync = function (target, ...rest) {
    if (target === file && rival === null) {
      fs.rmSync = real;
      rival = autosw.acquireTickLock(ctx, opts);
    }
    return real.call(fs, target, ...rest);
  };
  let mine;
  try {
    mine = autosw.acquireTickLock(ctx, opts);
  } finally {
    fs.rmSync = real;
  }
  assert.ok(rival, 'the rival ran');
  assert.strictEqual([mine, rival].filter((x) => x.acquired).length, 1);
});

test('FAB-5248: a tick lock that cannot be created is an answer, and a running tick is still named', function () {
  const ctx = { configDir: tmpdir() };
  const file = path.join(ctx.configDir, autosw.TICK_LOCK_FILE);
  const opts = { pidMatchesLock: () => true };
  const real = fs.writeFileSync;
  const onFullDisk = function () {
    fs.writeFileSync = function (target, ...rest) {
      if (String(target).startsWith(file)) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      return real.call(fs, target, ...rest);
    };
    try {
      return autosw.acquireTickLock(ctx, opts);
    } finally {
      fs.writeFileSync = real;
    }
  };
  const none = onFullDisk();
  assert.deepStrictEqual([none.acquired, none.unknown, none.reason], [false, true, 'lock create error: ENOSPC']);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: 'running' }) + '\n');
  const running = onFullDisk();
  assert.deepStrictEqual([running.acquired, running.unknown, running.pid], [false, false, process.pid]);
});

test('FAB-5248: of many processes that meet a dead switch lock exactly one takes it', async function () {
  const pid = deadPid();
  const held = await raceForLock(tmpdir(), {
    module: 'lock.js',
    rounds: 150,
    take: '(m, ctx) => m.acquire(ctx.configDir, { resource: "claude-cli", timeoutMs: 0 }).then(() => true, (e) => { if (e.code !== "ELOCKED") throw e; })',
    plant: (configDir) =>
      fs.writeFileSync(
        path.join(configDir, '.lock-claude-cli'),
        JSON.stringify({ pid: pid, at: Date.now(), token: 'dead' }),
      ),
  });
  assert.deepStrictEqual(wrongRounds(held), []);
});
