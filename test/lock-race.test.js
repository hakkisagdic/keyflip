// The lock's mutual exclusion at the exact moments two processes race, made deterministic: the moment
// "another process acts between our read of the lock file and what we do next" is forced by running a
// real second (or third) acquire/release inside a one-shot wrapper around fs.readFileSync for the lock
// file. lock.js reads the same `fs` object, so the wrapper sees its reads; every other read passes through.
// Each test fails on the lock as it was before the fix (two holders, or a holder's lock file deleted) and
// passes with it. Seen in the gate as `199 !== 200` in the 8 x 25 stress test (pick-lock.test.js).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import * as lock from '../src/lock.js';
import { tmpdir } from './helpers.js';

// Run hooks around the FIRST read of `file` only: `before` just ahead of it, `after` right after it
// (also when the read throws). The hooks run with the wrapper already spent, so their own reads are real.
function aroundFirstRead(file, hooks) {
  const orig = fs.readFileSync;
  let spent = false;
  fs.readFileSync = function (p) {
    if (spent || String(p) !== file) return orig.apply(fs, arguments);
    spent = true;
    if (hooks.before) hooks.before();
    try {
      return orig.apply(fs, arguments);
    } finally {
      if (hooks.after) hooks.after();
    }
  };
  return function restore() {
    fs.readFileSync = orig;
  };
}

function tokenIn(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).token;
}

// A pid that surely belongs to no process: a child that has already exited.
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

function isLocked(e) {
  return e && e.code === 'ELOCKED';
}

test('race: the holder lets go between our EEXIST and our read, a third takes it; we never remove its lock', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock-r');
  const a = await lock.acquire(dir, { resource: 'r' });
  let c = null;
  let cToken = null;
  const restore = aroundFirstRead(file, {
    before: function () {
      a.release(); // the holder lets go: our read finds no file (ENOENT)
    },
    after: function () {
      // a third process takes the lock before we act on that read (its first create is synchronous)
      c = lock.acquire(dir, { resource: 'r' });
      cToken = tokenIn(file);
    },
  });
  try {
    // we must see the third holder and wait for it, never remove its lock and take ours too
    await assert.rejects(lock.acquire(dir, { resource: 'r', timeoutMs: 400 }), isLocked);
  } finally {
    restore();
  }
  assert.ok(c, 'the third process ran');
  assert.ok(fs.existsSync(file), "the third holder's lock file is still there");
  assert.strictEqual(tokenIn(file), cToken, 'and it is still the third holder');
  (await c).release();
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'nothing left behind');
});

test('race: two waiters reclaim the same dead lock; the slower one never removes the winner', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock-r');
  fs.writeFileSync(file, JSON.stringify({ pid: deadPid(), at: Date.now(), token: 'dead-holder' }));
  let d = null;
  let dToken = null;
  const restore = aroundFirstRead(file, {
    after: function () {
      // we have read the dead lock; before we remove it, the other waiter reclaims it and takes the lock
      d = lock.acquire(dir, { resource: 'r', timeoutMs: 2000 });
      dToken = tokenIn(file);
    },
  });
  try {
    await assert.rejects(lock.acquire(dir, { resource: 'r', timeoutMs: 400 }), isLocked);
  } finally {
    restore();
  }
  assert.notStrictEqual(dToken, 'dead-holder', 'the other waiter took the lock');
  assert.ok(fs.existsSync(file), "the winner's lock file is still there");
  assert.strictEqual(tokenIn(file), dToken, 'and it is still the winner');
  (await d).release();
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'nothing left behind');
});

test('race: release() reads its own lock, a reclaimer takes it over before the delete; release never removes the new lock', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock-r');
  const a = await lock.acquire(dir, { resource: 'r' });
  const aToken = tokenIn(file);
  let c = null;
  const restore = aroundFirstRead(file, {
    after: function () {
      // release() has read its token; now another process that took the lock for stale reclaims it (as judge() would
      // let it for a dead owner) and takes the lock
      lock.removeIfSame(file, fs.readFileSync(file, 'utf8'), 1000, { linkable: true }, 0);
      c = lock.acquire(dir, { resource: 'r', timeoutMs: 5000 });
    },
  });
  try {
    a.release();
  } finally {
    restore();
  }
  const ch = await c;
  assert.ok(fs.existsSync(file), "the new holder's lock file is still there after the old holder's release");
  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.notStrictEqual(now.token, aToken, 'the lock now carries the new holder');
  assert.strictEqual(now.pid, process.pid);
  ch.release();
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'nothing left behind');
});

// ---- what the compare-and-remove keeps working -------------------------------------------------------

test('a remover that died holding the guard does not wedge the lock: the dead lock is still reclaimed', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock-r');
  const raw = JSON.stringify({ pid: deadPid(), at: Date.now(), token: 'dead-holder' });
  fs.writeFileSync(file, raw);
  // a reclaimer of that lock crashed between taking the guard and removing the lock
  fs.writeFileSync(
    lock._guardFor(file, raw),
    JSON.stringify({ pid: deadPid(), at: Date.now(), token: 'dead-remover' }),
  );
  const h = await lock.acquire(dir, { resource: 'r', timeoutMs: 1000 });
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  h.release();
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'the lock and both guards are gone');
});

test('a live remover holding the guard is waited for, never overridden', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock-r');
  const raw = JSON.stringify({ pid: deadPid(), at: Date.now(), token: 'dead-holder' });
  fs.writeFileSync(file, raw);
  const guard = lock._guardFor(file, raw);
  fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live-remover' }));
  await assert.rejects(lock.acquire(dir, { resource: 'r', timeoutMs: 300 }), isLocked);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), raw, 'the lock was left to the live remover');
  assert.ok(fs.existsSync(guard));
});

function withoutHardLinks(fn) {
  const orig = fs.linkSync;
  fs.linkSync = function () {
    const e = new Error('operation not permitted');
    e.code = 'EPERM';
    throw e;
  };
  return Promise.resolve()
    .then(fn)
    .finally(function () {
      fs.linkSync = orig;
    });
}

test('without hard links: the exclusive-create fallback locks, excludes and cleans up', async function () {
  await withoutHardLinks(async function () {
    const dir = tmpdir();
    const file = path.join(dir, '.lock-r');
    const h = await lock.acquire(dir, { resource: 'r' });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
    await assert.rejects(lock.acquire(dir, { resource: 'r', timeoutMs: 300 }), isLocked);
    h.release();
    assert.deepStrictEqual(fs.readdirSync(dir), [], 'lock, guard and temp files all gone');
    const h2 = await lock.acquire(dir, { resource: 'r', timeoutMs: 1000 });
    h2.release();
  });
});

test('an empty lock file (a holder between its exclusive create and its write) is not reclaimed until staleMs', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock-r');
  fs.writeFileSync(file, '');
  await assert.rejects(lock.acquire(dir, { resource: 'r', timeoutMs: 300 }), isLocked);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '', 'the fresh empty lock was honored');
  // one left behind by a crash long ago is reclaimed
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(file, old, old);
  const h = await lock.acquire(dir, { resource: 'r', timeoutMs: 1000 });
  h.release();
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});
