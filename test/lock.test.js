import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as lock from '../src/lock.js';
import * as profiles from '../src/profiles.js';
import { pidAlive } from '../src/pid.js';
import { processStartMs } from '../src/lockowner.js';
import { LOCK_USE } from '../src/kfagent/desktopflow.js';
import { tmpdir, makeCtx, homeEnv } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const canTell = processStartMs(process.ppid) !== null; // not on Windows

test('acquire creates the lock and release removes it', async function () {
  const dir = tmpdir();
  const l = await lock.acquire(dir);
  assert.ok(fs.existsSync(path.join(dir, '.lock')));
  l.release();
  assert.ok(!fs.existsSync(path.join(dir, '.lock')));
});

test('a held lock blocks a second acquire (ELOCKED after timeout)', async function () {
  const dir = tmpdir();
  const l = await lock.acquire(dir);
  await assert.rejects(
    function () {
      return lock.acquire(dir, { timeoutMs: 300 });
    },
    function (e) {
      return e.code === 'ELOCKED';
    },
  );
  l.release();
});

test('a stale lock (dead pid) is reclaimed', async function () {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: 999999, at: Date.now() }));
  const l = await lock.acquire(dir, { timeoutMs: 1000 });
  l.release();
});

test('a stale lock (older than the process that has its pid now) is reclaimed', async function () {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: process.pid, at: Date.now() - 120000 }));
  const l = await lock.acquire(dir, { timeoutMs: 1000, staleMs: 60000 });
  l.release();
});

test('an unreadable lock file is treated as stale', async function () {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, '.lock'), 'not json');
  const l = await lock.acquire(dir, { timeoutMs: 1000 });
  l.release();
});

test('a lock held by a LIVE process within staleMs is honored (not reclaimed)', async function () {
  const dir = tmpdir();
  // our own (alive) pid, recent timestamp -> must be honored
  fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: process.pid, at: Date.now(), token: 'x' }));
  await assert.rejects(
    function () {
      return lock.acquire(dir, { timeoutMs: 200, staleMs: 5 * 60 * 1000 });
    },
    function (e) {
      return e.code === 'ELOCKED';
    },
  );
});

test('a lock whose owner is alive is never stale, however old it is (FAB-4800)', { skip: !canTell }, async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock');
  // The oldest lock our parent, a process that runs, can have written.
  const raw = JSON.stringify({ pid: process.ppid, at: processStartMs(process.ppid) + 1000, token: 'x' });
  fs.writeFileSync(file, raw);
  await assert.rejects(lock.acquire(dir, { timeoutMs: 200, staleMs: -1 }), { code: 'ELOCKED' });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), raw, 'the lock is untouched');
});

test('a lock past staleMs whose pid was used again is reclaimed as a deadlock safety net', async function () {
  const dir = tmpdir();
  // our pid is alive, but this process started after the lock was written
  fs.writeFileSync(
    path.join(dir, '.lock'),
    JSON.stringify({ pid: process.pid, at: Date.now() - 10 * 60 * 1000, token: 'x' }),
  );
  const l = await lock.acquire(dir, { timeoutMs: 500, staleMs: 5 * 60 * 1000 });
  l.release();
});

test('release() only deletes the lock if it still carries our token (no cross-delete)', async function () {
  const dir = tmpdir();
  const a = await lock.acquire(dir);
  // Simulate a reclaim: a different owner overwrites the lock file.
  fs.writeFileSync(
    path.join(dir, '.lock'),
    JSON.stringify({ pid: process.pid, at: Date.now(), token: 'someone-else' }),
  );
  a.release(); // must NOT delete the new owner's lock
  assert.ok(fs.existsSync(path.join(dir, '.lock')), "another owner's lock survives our release");
  const info = JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8'));
  assert.strictEqual(info.token, 'someone-else');
});

// ---- pidAlive ------------------------------------------------------------------------------

test('pidAlive: pid 0, negative, non-integer and missing values are dead', function () {
  [0, -1, NaN, 1.5, null, undefined, ''].forEach(function (v) {
    assert.strictEqual(pidAlive(v), false, String(v));
  });
});

test('pidAlive: a live pid, as number or decimal string, is alive', function () {
  assert.strictEqual(pidAlive(process.pid), true);
  assert.strictEqual(pidAlive(String(process.pid)), true);
});

test('pidAlive: a pid that just exited is dead', async function () {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise(function (resolve) {
    child.on('close', resolve);
  });
  assert.strictEqual(pidAlive(child.pid), false);
});

test('pidAlive: EPERM means alive but not ours', function () {
  const real = process.kill;
  process.kill = function () {
    const e = new Error('nope');
    e.code = 'EPERM';
    throw e;
  };
  try {
    assert.strictEqual(pidAlive(12345), true);
  } finally {
    process.kill = real;
  }
});

test('isBusy and busyMessage format ELOCKED cleanly', function () {
  assert.strictEqual(lock.EXIT_TEMPFAIL, 75);
  assert.strictEqual(lock.isBusy(null), false);
  assert.strictEqual(lock.isBusy(new Error('boom')), false);
  const err = new Error('locked');
  // @ts-ignore
  err.code = 'ELOCKED';
  // @ts-ignore
  err.waitedMs = 60000;
  assert.strictEqual(lock.isBusy(err), true);
  const msg = lock.busyMessage('pace note', err);
  assert.strictEqual(msg, 'pace note is busy (another keyflip held the lock for 60 s); nothing was changed, try again');
  assert.ok(!/\n/.test(msg));
  assert.strictEqual(
    lock.busyMessage('parallel session', err, { waitedMs: 200 }),
    'parallel session is busy (another keyflip held the lock for 0.2 s); nothing was changed, try again',
  );
  // @ts-ignore
  delete err.waitedMs;
  assert.strictEqual(
    lock.busyMessage('pace clear', err),
    'pace clear is busy (another keyflip held the lock); nothing was changed, try again',
  );
});

test('keyflip run <account> with the general lock held exits 75 and starts nothing', async function () {
  const home = tmpdir();
  const ctx = makeCtx({ home: home });
  const cred = JSON.stringify({
    claudeAiOauth: { accessToken: 'at-alice', refreshToken: 'rt-alice', expiresAt: Date.now() + 86400000 },
  });
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.credsFilePath, cred, { mode: 0o600 });
  fs.mkdirSync(path.join(ctx.configDir, 'creds'), { recursive: true });
  profiles.write(ctx.configDir, { name: 'alice', oauthAccount: { emailAddress: 'alice@example.test' } });
  fs.writeFileSync(path.join(ctx.configDir, 'creds', 'alice.cred'), cred, { mode: 0o600 });

  const marker = path.join(home, 'claude-ran');
  const fakeBin = path.join(home, 'fake-claude.sh');
  fs.writeFileSync(fakeBin, '#!/bin/sh\ntouch ' + JSON.stringify(marker) + '\n', { mode: 0o755 });

  const held = await lock.acquire(ctx.configDir);
  let res;
  try {
    res = await new Promise(function (resolve) {
      const env = Object.assign(homeEnv(home), {
        KEYFLIP_VCS: 'off',
        KEYFLIP_TEST_OFFLINE: '1',
        KEYFLIP_RUN_LOCK_WAIT_MS: '200',
        KEYFLIP_CLAUDE_BIN: fakeBin,
      });
      const child = spawn(process.execPath, [BIN, 'run', 'alice', '-y', '--', '--version'], {
        cwd: home,
        env: env,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('exit', (status) => resolve({ status: status, stdout: stdout, stderr: stderr }));
    });
  } finally {
    held.release();
  }

  assert.strictEqual(res.status, 75, 'expected exit 75, got ' + res.status + ' / ' + res.stderr);
  const lines = res.stderr.trim().split('\n');
  assert.strictEqual(lines.length, 1, 'one stderr line: ' + JSON.stringify(res.stderr));
  assert.match(
    lines[0],
    /parallel session is busy \(another keyflip held the lock for .* s\); nothing was changed, try again/,
  );
  assert.ok(!fs.existsSync(marker), 'claude binary was never started');
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'sessions', 'alice')), 'session dir was never created');
});

test('a holder that asked for more time is waited for, by whoever has no limit of its own or can say so (FAB-4800)', async function () {
  const dir = tmpdir();
  const long = { what: 'doing made-up work', forMs: 60000 };
  const held = await lock.acquire(dir, long);
  const told = [];
  const waiting = lock.acquire(dir, { timeoutMs: 100, onWait: (what) => told.push(what) });
  await assert.rejects(lock.acquire(dir, { timeoutMs: 0 }), { code: 'ELOCKED' }, 'a tick does not wait');
  await assert.rejects(lock.acquire(dir, { timeoutMs: 300 }), { code: 'ELOCKED' }, 'nor does a silent limit');
  held.release();
  (await waiting).release();
  assert.deepStrictEqual(told, ['doing made-up work'], 'said once');

  // A holder that takes longer than it said is not waited for any further.
  const slowOne = await lock.acquire(dir, { what: 'doing made-up work', forMs: 200 });
  await assert.rejects(lock.acquire(dir, { timeoutMs: 100, onWait: () => {} }), { code: 'ELOCKED' });
  slowOne.release();
});

test('a command of the user waits for a desktop switch with a clear line instead of failing (FAB-4800)', async function () {
  const home = tmpdir();
  const ctx = makeCtx({ home: home });
  const held = await lock.acquire(ctx.configDir, LOCK_USE);
  try {
    const res = await new Promise(function (resolve) {
      const child = spawn(process.execPath, [BIN, 'remove', 'no-such-account'], {
        cwd: home,
        env: Object.assign(homeEnv(home), { KEYFLIP_VCS: 'off', KEYFLIP_TEST_OFFLINE: '1' }),
      });
      let stderr = '';
      child.stderr.on('data', function (d) {
        stderr += d;
        if (/waits until/.test(stderr)) held.release();
      });
      child.on('close', () => resolve(stderr));
    });
    assert.match(
      res,
      /^⏳ another keyflip is switching the desktop app; this command waits until that is done\n.*no such account/,
    );
  } finally {
    held.release();
  }
});

test('tryAcquire takes a free lock or one of a dead owner, and does not wait for a held one', async function () {
  const dir = tmpdir();
  const file = path.join(dir, '.lock');
  const l = await lock.acquire(dir);
  assert.strictEqual(lock.tryAcquire(dir), null);
  assert.ok(fs.existsSync(file), 'the other one keeps it');
  l.release();
  const mine = lock.tryAcquire(dir);
  assert.ok(mine);
  await assert.rejects(lock.acquire(dir, { timeoutMs: 0 }), { code: 'ELOCKED' });
  mine.release();
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, JSON.stringify({ pid: 999999999, at: Date.now() - 60000, token: 'x' }));
  const after = lock.tryAcquire(dir);
  assert.ok(after);
  after.release();
  assert.ok(!fs.existsSync(file));
});

test('a lock that could not be let go is tried again: its owner runs, so nobody else may take it', async function (t) {
  const dir = tmpdir();
  const file = path.join(dir, '.lock');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const full = function () {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  };
  for (const l of [lock.tryAcquire(dir), await lock.acquire(dir + '-2')]) {
    const at = fs.existsSync(file) ? file : path.join(dir + '-2', '.lock');
    const mocks = ['writeFileSync', 'openSync', 'linkSync'].map((m) => t.mock.method(fs, m, full));
    l.release();
    assert.ok(fs.existsSync(at));
    t.mock.timers.tick(5000);
    assert.ok(fs.existsSync(at), 'the disk is still full');
    mocks.forEach((m) => m.mock.restore());
    t.mock.timers.tick(5000);
    assert.ok(!fs.existsSync(at));
  }
});

test('a guard of ours that stayed behind does not hold the lock for the rest of the run', async function (t) {
  const dir = tmpdir();
  const file = path.join(dir, '.lock');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const l = lock.tryAcquire(dir);
  // The guard is made, and from then on no file can be opened: neither the lock nor the guard can be read.
  const read = t.mock.method(fs, 'readFileSync', function () {
    throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
  });
  l.release();
  read.mock.restore();
  assert.strictEqual(fs.readdirSync(dir).length, 2, 'the lock and its guard are still there');
  t.mock.timers.tick(5000);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.ok(!fs.existsSync(file));
});

test(
  'a lock whose process number belongs to another program now is taken at once',
  { skip: !canTell },
  async function () {
    const dir = tmpdir();
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      const written = { pid: child.pid, at: Date.now() - 60000, token: 'x' };
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify(written));
      const l = await lock.acquire(dir, { timeoutMs: 500 }); // five minutes old would be stale by age, one is not
      l.release();
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify(Object.assign(written, { at: Date.now() })));
      await assert.rejects(lock.acquire(dir, { timeoutMs: 200 }), { code: 'ELOCKED' });
    } finally {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('close', r));
    }
  },
);
