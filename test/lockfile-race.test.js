// FAB-5248: every lock file of the conversation index, raced by real processes over a dead lock. Before
// src/lockfile.js a lock was created empty and filled afterwards, and a dead one was moved out of the way by
// whoever had seen it, so two processes held one lock, or nobody did.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as lockfile from '../src/lockfile.js';
import * as convindex from '../src/convindex.js';
import * as writeindex from '../src/writeindex.js';
import { tmpdir } from './helpers.js';
import { raceForLock, wrongRounds, deadPid } from './helpers-lockrace.js';

function plantDead(...parts) {
  const pid = deadPid();
  return function (configDir) {
    const file = path.join(configDir, 'conv-index', ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const now = Date.now();
    const at = new Date(now).toISOString();
    fs.writeFileSync(file, JSON.stringify({ pid: pid, at: now, updatedAt: now, startedAt: at, token: 'dead' }) + '\n');
  };
}

const DEAD_LOCK_RACES = [
  ['build.lock', 'convindex.js', '(m, ctx) => m._acquireBuildLock(ctx).acquired', ['build.lock']],
  [
    'embed.lock',
    'convindex.js',
    '(m, ctx) => m.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() }).acquired',
    ['embed.lock'],
  ],
  [
    'raw/build.lock',
    'convindex.js',
    '(m, ctx) => !!m._acquireRawLock({ convIndexDir: path.join(ctx.configDir, "conv-index", "raw") })',
    ['raw', 'build.lock'],
  ],
  [
    'raw/build.shard-1of2.lock',
    'convindex.js',
    '(m, ctx) => !!m._acquireRawShardSliceLock({ convIndexDir: path.join(ctx.configDir, "conv-index", "raw") }, "1/2")',
    ['raw', 'build.shard-1of2.lock'],
  ],
];

for (const [name, module, take, parts] of DEAD_LOCK_RACES) {
  test('FAB-5248: of many processes that meet a dead ' + name + ' exactly one takes it', async function () {
    const held = await raceForLock(tmpdir(), { module: module, take: take, plant: plantDead(...parts) });
    assert.deepStrictEqual(wrongRounds(held), []);
  });
}

// meta.lock and writes.lock are held by a function call, so two holders are seen as two calls that overlap: each
// call marks its own start and end in a shared folder and looks for a rival's open mark.
const INSIDE =
  '() => { const d = path.join(ctx.configDir, "in"); fs.mkdirSync(d, { recursive: true });' +
  ' const f = path.join(d, String(process.pid)); fs.writeFileSync(f, "");' +
  ' const alone = () => fs.readdirSync(d).length === 1; let ok = alone();' +
  ' for (const end = Date.now() + 2; Date.now() < end; ) ok = alone() && ok;' +
  ' ok = alone() && ok; fs.rmSync(f); return ok; }';
const CALL_RACES = [
  [
    'meta.lock',
    'convindex.js',
    'm._withLockFile(path.join(ctx.configDir, "conv-index", "meta.lock"), { timeoutMs: 20000 }, ',
  ],
  ['writes.lock', 'writeindex.js', 'm._withWriteLock(ctx, { lockTimeoutMs: 20000 }, '],
];

for (const [name, module, call] of CALL_RACES) {
  test('FAB-5248: two processes never work under ' + name + ' at the same time, dead lock or not', async function () {
    const parts = name === 'writes.lock' ? ['writes', name] : [name];
    const rounds = 40;
    const seen = await raceForLock(tmpdir(), {
      module: module,
      rounds: rounds,
      take: 'async (m, ctx) => { const fs = (await import("fs")).default; return ' + call + INSIDE + '); }',
      plant: plantDead(...parts),
    });
    const bad = seen.flatMap((all, r) => all.filter((x) => !x.acquired || !x.value).map((x) => [r, x]));
    assert.deepStrictEqual(bad, []);
    assert.strictEqual(seen.flat().length, rounds * 6, 'every process had its turn in every round');
  });
}

test('FAB-5248: a raw build and a raw embedding slice never hold their locks together', async function () {
  const held = await raceForLock(tmpdir(), {
    module: 'convindex.js',
    rounds: 100,
    take:
      '(m, ctx, rival) => { const c = { convIndexDir: path.join(ctx.configDir, "conv-index", "raw") };' +
      ' return rival % 2 ? m._acquireRawLock(c) && "build" : m._acquireRawShardSliceLock(c, "1/2") && "slice"; }',
    plant: (configDir) => fs.mkdirSync(path.join(configDir, 'conv-index', 'raw'), { recursive: true }),
  });
  assert.deepStrictEqual(
    held.filter((h) => h.length > 1),
    [],
  );
});

test('FAB-5248: an embedding run whose lock was taken over leaves the new holder alone', function () {
  const ctx = { configDir: tmpdir() };
  const info = { pid: process.pid, startedAt: new Date().toISOString() };
  const mine = convindex.acquireEmbedLock(ctx, info);
  assert.strictEqual(mine.acquired, true);
  const file = convindex.embedLockPath(ctx);
  // Our own heartbeat keeps the lock ours.
  convindex._writeEmbedLock(ctx, { ...info, token: mine.token, done: 3 });
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).done, 3);
  // The Mac slept for hours; another process took the lock before our next heartbeat.
  const theirs = JSON.stringify({ pid: process.ppid, updatedAt: Date.now(), token: 'theirs' }) + '\n';
  fs.writeFileSync(file, theirs);
  convindex._writeEmbedLock(ctx, { ...info, token: mine.token, done: 4 });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), theirs);
});

// Runs `run` while another live process holds `lock`. At its first pause the Mac sleeps for three hours, and the
// holder is gone when it wakes. `run` returns the text of the lock it then got. -> that lock's age at birth (ms)
function ageAfterSleep(lock, holder, run) {
  const RealDate = Date;
  const wait = Atomics.wait;
  let slept = 0;
  class SleptDate extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(RealDate.now() + slept);
    }
    static now() {
      return RealDate.now() + slept;
    }
  }
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const now = new Date();
  fs.writeFileSync(
    lock,
    JSON.stringify({
      pid: process.ppid,
      at: now.getTime(),
      updatedAt: now.getTime(),
      startedAt: now.toISOString(),
      ...holder,
    }),
  );
  globalThis.Date = SleptDate;
  Atomics.wait = function (...args) {
    if (!slept) {
      slept = 3 * 60 * 60 * 1000;
      fs.rmSync(lock, { force: true });
    }
    return wait.apply(Atomics, args);
  };
  try {
    const cur = JSON.parse(run());
    assert.ok(slept, 'it had to wait');
    return SleptDate.now() - (cur.updatedAt || RealDate.parse(cur.startedAt));
  } finally {
    globalThis.Date = RealDate;
    Atomics.wait = wait;
  }
}

test('FAB-5248: a lock taken after a long wait carries the time it was taken, not the time the wait began', function () {
  const ctx = { configDir: tmpdir() };
  const read = (file) => fs.readFileSync(file, 'utf8');
  const writes = writeindex.lockPath(ctx);
  const embed = convindex.embedLockPath(ctx);
  const rctx = { convIndexDir: path.join(ctx.configDir, 'conv-index', 'raw') };
  const raw = path.join(rctx.convIndexDir, 'build.lock');
  const ages = {
    writes: ageAfterSleep(
      writes,
      {},
      () => writeindex._withWriteLock(ctx, { lockTimeoutMs: 2000 }, () => read(writes)).value,
    ),
    embed: ageAfterSleep(path.join(path.dirname(embed), 'meta.lock'), {}, function () {
      const res = convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() });
      assert.strictEqual(res.acquired, true);
      return read(embed);
    }),
    raw: ageAfterSleep(raw, { purpose: 'embed-raw' }, function () {
      assert.ok(convindex._acquireRawLock(rctx, { waitEmbedMs: 2000 }));
      return read(raw);
    }),
  };
  assert.deepStrictEqual(
    Object.entries(ages).filter((x) => x[1] > 60 * 1000),
    [],
    'born stale',
  );
});

test('FAB-5248: the heartbeat of a run does not bring back a lock that is gone', function () {
  const ctx = { configDir: tmpdir() };
  const info = { pid: process.pid, startedAt: new Date().toISOString() };
  const mine = convindex.acquireEmbedLock(ctx, info);
  const file = convindex.embedLockPath(ctx);
  fs.rmSync(file); // a shard run cleared it as dead while this process slept, and now holds its own
  const shard = convindex.acquireEmbedLock(ctx, info, '1/2');
  assert.strictEqual(shard.acquired, true);
  convindex._writeEmbedLock(ctx, { ...info, token: mine.token, done: 5 });
  assert.strictEqual(fs.existsSync(file), false, 'two conflicting runs would both hold a live lock');
});

test('FAB-5248: a conflicting lock that is refreshed at the last moment stays and keeps the other run out', function () {
  const ctx = { configDir: tmpdir() };
  const file = convindex.embedLockPath(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = (pid, at) => JSON.stringify({ pid: pid, updatedAt: at, token: 'theirs' }) + '\n';
  fs.writeFileSync(file, text(process.ppid, 1)); // its heartbeat is ages old: judged dead
  const fresh = text(process.ppid, Date.now());
  const link = fs.linkSync;
  let met = 0;
  fs.linkSync = function (from, to) {
    // The remover takes its guard: the look is behind it, the compare still ahead.
    if (String(to).startsWith(file + '.rm-') && met++ === 0) fs.writeFileSync(file, fresh);
    return link(from, to);
  };
  let res;
  try {
    res = convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() }, '1/2');
  } finally {
    fs.linkSync = link;
  }
  assert.strictEqual(met, 1, 'the heartbeat came in between');
  assert.strictEqual(res.acquired, false);
  assert.strictEqual(res.holder.pid, process.ppid);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), fresh);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)], 'no lock of the refused run stays');
});

test('FAB-5248: a conflicting lock an older keyflip has just created empty keeps the other run out', function () {
  const ctx = { configDir: tmpdir() };
  const file = convindex.embedLockPath(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const take = () => convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() }, '1/2');
  assert.strictEqual(take().acquired, false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '');
  const old = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(file, old, old);
  assert.strictEqual(take().acquired, true, 'a crash left it: it does not block for ever');
  assert.strictEqual(fs.existsSync(file), false);
});

test('FAB-5248: a lock an older keyflip has just created empty is not taken for a dead one', function () {
  const file = path.join(tmpdir(), 'x.lock');
  fs.writeFileSync(file, '');
  const isLive = () => true;
  assert.deepStrictEqual(lockfile.claimLockFile(file, '{}', isLive), { acquired: false, holder: null });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '');
  const old = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(file, old, old);
  assert.deepStrictEqual(lockfile.claimLockFile(file, '{}', isLive), { acquired: true });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['x.lock'], 'no guard or draft stays behind');
});
