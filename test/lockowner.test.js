// FAB-5248: the locks of the conversation index are judged by whether their owner runs, not by their age. A Mac that
// slept for hours makes a live run's lock look old; taken over, two writers would append to the same raw files.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import * as convindex from '../src/convindex.js';
import * as writeindex from '../src/writeindex.js';
import { ownerState, processStartMs } from '../src/lockowner.js';
import { tmpdir } from './helpers.js';
import { deadPid } from './helpers-lockrace.js';

const HOUR = 60 * 60 * 1000;

// `run` with every clock three hours on, as after a sleep.
function threeHoursLater(run) {
  const RealDate = Date;
  const uptime = os.uptime;
  class LaterDate extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(RealDate.now() + 3 * HOUR);
    }
    static now() {
      return RealDate.now() + 3 * HOUR;
    }
  }
  globalThis.Date = LaterDate;
  os.uptime = () => uptime() + (3 * HOUR) / 1000;
  try {
    return run();
  } finally {
    globalThis.Date = RealDate;
    os.uptime = uptime;
  }
}

function rawCtx(ctx) {
  return { convIndexDir: path.join(ctx.configDir, 'conv-index', 'raw') };
}

// Every lock that had the two-hour limit. `take` says whether another process gets it.
const LOCKS = [
  ['raw/build.lock', ['raw', 'build.lock'], (ctx) => !!convindex._acquireRawLock(rawCtx(ctx))],
  [
    'raw/build.shard-1of2.lock',
    ['raw', 'build.shard-1of2.lock'],
    (ctx) => !!convindex._acquireRawShardSliceLock(rawCtx(ctx), '1/2'),
  ],
  [
    'a raw slice lock in the way of a raw build',
    ['raw', 'build.shard-1of2.lock'],
    (ctx) => !!convindex._acquireRawLock(rawCtx(ctx)),
  ],
  [
    'embed.lock',
    ['embed.lock'],
    (ctx) => convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() }).acquired,
  ],
  [
    'a shard lock in the way of an unsharded run',
    ['embed-1of2.lock'],
    (ctx) => convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() }).acquired,
  ],
  [
    'meta.lock',
    ['meta.lock'],
    (ctx) => convindex._withLockFile(lockAt(ctx, ['meta.lock']), { timeoutMs: 0 }, () => 1).acquired,
  ],
  [
    'vec.lock',
    ['spaces', 'abc', 'vec.lock'],
    (ctx) => convindex._withLockFile(lockAt(ctx, ['spaces', 'abc', 'vec.lock']), { timeoutMs: 0 }, () => 1).acquired,
  ],
  [
    'writes.lock',
    ['writes', 'writes.lock'],
    (ctx) => writeindex._withWriteLock(ctx, { lockTimeoutMs: 0 }, () => 1).acquired,
  ],
];

function lockAt(ctx, parts) {
  return path.join(ctx.configDir, 'conv-index', ...parts);
}

// The fields every version wrote: an update of keyflip meets the locks of the version before it.
function plant(ctx, parts, pid, atMs) {
  const file = lockAt(ctx, parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = new Date(atMs).toISOString();
  const text = JSON.stringify({ pid: pid, at: atMs, updatedAt: atMs, startedAt: at, token: 'theirs' }) + '\n';
  fs.writeFileSync(file, text);
  return () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null) === text;
}

const canTell = processStartMs(process.ppid) !== null; // not on Windows

for (const [name, parts, take] of LOCKS) {
  test('FAB-5248: ' + name + ' of a live owner is kept after three hours of sleep', function () {
    const ctx = { configDir: tmpdir() };
    const kept = plant(ctx, parts, process.ppid, Date.now());
    assert.strictEqual(
      threeHoursLater(() => take(ctx)),
      false,
    );
    assert.ok(kept(), 'the lock is untouched');
  });

  test('FAB-5248: ' + name + ' of a dead owner is taken', function () {
    const ctx = { configDir: tmpdir() };
    const kept = plant(ctx, parts, deadPid(), Date.now());
    assert.strictEqual(take(ctx), true);
    assert.strictEqual(kept(), false);
  });

  test('FAB-5248: ' + name + ' from before a restart is taken though its pid runs again', { skip: !canTell }, () => {
    const ctx = { configDir: tmpdir() };
    // The process that has the number now started after the lock was written; the lock is under two hours old.
    const kept = plant(ctx, parts, process.ppid, processStartMs(process.ppid) - 60 * 1000);
    assert.strictEqual(take(ctx), true);
    assert.strictEqual(kept(), false);
  });
}

// Only Linux tells a start time without starting a program, which conv status never does.
const onLinux = { skip: process.platform !== 'linux' };
test('FAB-5248: conv status keeps showing a run that slept, not a lock from before a restart', onLinux, function () {
  const ctx = { configDir: tmpdir() };
  plant(ctx, ['embed.lock'], process.ppid, Date.now());
  assert.strictEqual(threeHoursLater(() => convindex.backgroundStatus(ctx)).running, true);
  plant(ctx, ['embed.lock'], process.ppid, processStartMs(process.ppid) - 60 * 1000);
  assert.strictEqual(convindex.backgroundStatus(ctx).running, false);
});

test('FAB-5248: the owner of a lock is told by its start, and by the last boot where that is not known', function () {
  const now = 1_800_000_000_000;
  const at = now - 5 * HOUR;
  const o = (over) => Object.assign({ nowMs: now, uptimeSec: 9 * 3600, pidAlive: () => true }, over);
  assert.strictEqual(ownerState(77, at, o({ startMs: () => at - 1000 })), 'alive');
  assert.strictEqual(ownerState(77, at, o({ startMs: () => at + 4000 })), 'alive', 'start times are rounded');
  assert.strictEqual(ownerState(77, at, o({ startMs: () => at + 6000 })), 'dead', 'another program has its number');
  assert.strictEqual(ownerState(77, at, o({ startMs: () => at - 1000, pidAlive: () => false })), 'dead');
  const blind = { startMs: () => null };
  assert.strictEqual(ownerState(77, at, o(blind)), 'unknown', 'no proof: it is not taken');
  assert.strictEqual(ownerState(77, at, o({ ...blind, uptimeSec: 4 * 3600 })), 'dead', 'the machine started since');
  assert.strictEqual(ownerState(77, at, o({ ...blind, uptimeSec: 5 * 3600 - 30 })), 'unknown', 'a clock moves a bit');
  // A clock that was set forward moves the boot time with it; a known start is stronger than that.
  assert.strictEqual(ownerState(77, at, o({ startMs: () => at - 1000, uptimeSec: 60 })), 'alive');
  assert.strictEqual(ownerState(77, 0, o({ startMs: () => now })), 'unknown', 'a lock without a time');
  const asked = [];
  assert.strictEqual(ownerState(77, now - 4000, o({ startMs: (p) => asked.push(p) })), 'alive');
  assert.deepStrictEqual(asked, [], 'a lock this young needs no look');
});

test('FAB-5248: the macOS start time comes from ps in UTC, once per process, and never when no look is allowed', function () {
  const calls = [];
  const run = (cmd, args, input, opts) => {
    calls.push([cmd, args.join(' '), opts.env.TZ, opts.env.LC_ALL]);
    return { code: 0, stdout: 'S+   Mon Dec 21 03:04:05 2026    \n' };
  };
  const mac = { platform: 'darwin', run: run };
  assert.strictEqual(processStartMs(4000001, { ...mac, look: false }), null);
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(processStartMs(4000001, mac), Date.UTC(2026, 11, 21, 3, 4, 5));
  assert.strictEqual(processStartMs(4000001, { ...mac, look: false }), Date.UTC(2026, 11, 21, 3, 4, 5));
  assert.deepStrictEqual(calls, [['ps', '-o stat=,lstart= -p 4000001', 'UTC', 'C']]);
  const ended = { platform: 'darwin', run: () => ({ code: 0, stdout: 'Z+   Mon Dec 21 03:04:05 2026\n' }) };
  assert.strictEqual(processStartMs(4000003, ended), Infinity, 'ended, its parent has not looked yet');
  assert.strictEqual(processStartMs(4000003, { ...mac, look: false }), null, 'an end is not remembered');
  assert.strictEqual(processStartMs(4000003, mac), Date.UTC(2026, 11, 21, 3, 4, 5), 'another program has the number');
  // A process that ends while someone waits for its lock is seen soon.
  const real = performance.now;
  const from = real.call(performance);
  try {
    performance.now = () => from + 6000;
    assert.strictEqual(processStartMs(4000003, ended), Infinity);
  } finally {
    performance.now = real;
  }
  const failing = { platform: 'darwin', run: () => ({ code: 1, stdout: '' }) };
  assert.strictEqual(processStartMs(4000002, failing), null);
  assert.strictEqual(processStartMs(4, { platform: 'win32' }), null);
});

test('FAB-5248: the start of a real process is read right on this system', { skip: !canTell }, async function () {
  const before = Date.now();
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    const start = processStartMs(child.pid);
    assert.ok(Math.abs(start - before) < 5000 + (Date.now() - before), 'off by ' + (start - before) + ' ms');
    assert.ok(Math.abs(processStartMs(process.pid) - (before - process.uptime() * 1000)) < 5000);
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => child.once('close', r));
  }
});
