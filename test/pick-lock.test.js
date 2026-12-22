// The pick lock (pace-pick) under concurrent starts: `keyflip run --account auto` started N times at once
// on a loaded machine. A start that cannot get the lock in time exits 75 (try again) and starts nothing;
// the wait is KEYFLIP_PICK_LOCK_WAIT_MS (default 60 s); the lock is held only for the state
// read-modify-write; two processes never hold it at once. Everything runs in temp homes with fake
// accounts and no network. No assertion depends on a short sleep: waits have generous bounds, and the
// moment "another process records a job while we wait" is made deterministic through deps.lock.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, slow } from './helpers.js';
import * as lock from '../src/lock.js';
import * as pace from '../src/pace.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as profiles from '../src/profiles.js';
import * as config from '../src/config.js';
import * as ledger from '../src/ledger.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'keyflip.js');
const LOCK_JS = path.join(HERE, '..', 'src', 'lock.js');
const DAY = 24 * 3600 * 1000;
const LONG = { timeout: 600000 };

// ---- fixtures ---------------------------------------------------------------------------------------

function blob(tag, nowMs) {
  return JSON.stringify({
    claudeAiOauth: { accessToken: 'at-' + tag, refreshToken: 'rt-' + tag, expiresAt: nowMs + DAY },
  });
}

// A temp home the CLI can run `run --account auto` in: a live credentials file (forces the file store, no
// Keychain), n saved accounts with distinct logins, and a fresh usage reading for each at 90 % weekly use
// with the reset 5 days out, so each account's safe-rate cap is exactly one job.
function seedHome(n) {
  const nowMs = Date.now();
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-picklock-'));
  const ctx = makeCtx({ home: home });
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.credsFilePath, blob('live', nowMs), { mode: 0o600 });
  fs.mkdirSync(path.join(ctx.configDir, 'creds'), { recursive: true });
  const names = [];
  const cache = {};
  for (let i = 0; i < n; i++) {
    const name = 'acct' + i;
    names.push(name);
    profiles.write(ctx.configDir, {
      name: name,
      oauthAccount: { emailAddress: name + '@example.test', accountUuid: 'uuid-' + name },
    });
    fs.writeFileSync(path.join(ctx.configDir, 'creds', name + '.cred'), blob(name, nowMs), { mode: 0o600 });
    cache[name] = {
      at: nowMs - 1000,
      status: 'ok',
      usage: {
        windows: [{ name: 'weekly', pct: 90, resetsAt: new Date(nowMs + 5 * DAY).toISOString(), limiting: true }],
      },
    };
  }
  // the readings stay fresh for the whole test, however slow the machine is
  config.set(ctx, 'usage.cacheTtlSeconds', '3600');
  fs.writeFileSync(path.join(ctx.configDir, '.usage-cache.json'), JSON.stringify(cache));
  return { home: home, ctx: ctx, names: names };
}

// The child's environment: the caller's, minus every KEYFLIP_* knob a factory shell may carry (the run
// helper allows only the test ones), pinned to the temp home.
function cliEnv(home, extra) {
  const env = {};
  Object.keys(process.env).forEach(function (k) {
    const u = k.toUpperCase();
    if (u === 'CLAUDE_CONFIG_DIR' || u.indexOf('ANTHROPIC_') === 0) return;
    if (u.indexOf('KEYFLIP_') === 0) {
      const keep =
        u === 'KEYFLIP_VCS' ||
        u.indexOf('KEYFLIP_TEST_') === 0 ||
        u === 'KEYFLIP_SPAWN_LOG' ||
        u === 'KEYFLIP_KEYCHAIN_FILE' ||
        u === 'KEYFLIP_VCS_GIT_TIMEOUT_MS' ||
        u === 'KEYFLIP_HOOK_TIMEOUT_MS';
      if (!keep) return;
    }
    env[k] = process.env[k];
  });
  return Object.assign(
    env,
    {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      KEYFLIP_TEST_OFFLINE: '1',
      KEYFLIP_VCS: 'off',
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
    },
    extra || {},
  );
}

// Run the CLI without blocking the event loop (the test process may hold a lock meanwhile).
function cli(home, args, extraEnv) {
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [BIN].concat(args), { cwd: home, env: cliEnv(home, extraEnv) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', function (d) {
      stdout += d;
    });
    child.stderr.on('data', function (d) {
      stderr += d;
    });
    child.on('exit', function (code, signal) {
      resolve({ status: code, signal: signal, stdout: stdout, stderr: stderr });
    });
  });
}

function startsLeft(ctx) {
  return pace.readState(ctx).starts;
}

function jobFiles(ctx) {
  try {
    return fs.readdirSync(path.join(runner.runnerDir(ctx), 'jobs'));
  } catch {
    return [];
  }
}

function queueFiles(ctx) {
  try {
    return fs.readdirSync(path.join(runner.runnerDir(ctx), 'queue'));
  } catch {
    return [];
  }
}

async function until(fn, maxMs, what) {
  const end = Date.now() + maxMs;
  for (;;) {
    if (fn()) return;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---- the lock itself: one holder at a time across processes ------------------------------------------

test('lock: 8 processes x 25 turns never hold the lock at once (no lost update)', LONG, async function () {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-lockstress-'));
  const worker = path.join(dir, 'worker.mjs');
  fs.writeFileSync(
    worker,
    [
      "import fs from 'fs';",
      "import path from 'path';",
      'const [lockJs, dir, n] = process.argv.slice(2);',
      'const lock = await import(lockJs);',
      "const counter = path.join(dir, 'counter');",
      'for (let i = 0; i < Number(n); i++) {',
      "  const h = await lock.acquire(dir, { resource: 'stress', timeoutMs: 300000 });",
      "  const v = Number(fs.readFileSync(counter, 'utf8'));",
      '  await new Promise((r) => setImmediate(r));',
      '  fs.writeFileSync(counter, String(v + 1));',
      '  h.release();',
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'counter'), '0');
  const P = 8;
  const N = 25;
  const codes = await Promise.all(
    Array.from({ length: P }, function () {
      return new Promise(function (resolve) {
        const c = spawn(process.execPath, [worker, LOCK_JS, dir, String(N)], { stdio: 'inherit' });
        c.on('exit', resolve);
      });
    }),
  );
  assert.deepStrictEqual(codes, Array(P).fill(0));
  assert.strictEqual(Number(fs.readFileSync(path.join(dir, 'counter'), 'utf8')), P * N, 'every turn counted once');
  const left = fs.readdirSync(dir).filter((f) => f.indexOf('.lock') === 0);
  assert.deepStrictEqual(left, [], 'no lock file and no temp file left behind');
});

test('lock: an acquired lock file always carries its holder (never an empty file)', async function () {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-lockfile-'));
  const h = await lock.acquire(dir, { resource: 'x' });
  const info = JSON.parse(fs.readFileSync(path.join(dir, '.lock-x'), 'utf8'));
  assert.strictEqual(info.pid, process.pid);
  assert.ok(info.token);
  assert.deepStrictEqual(
    fs.readdirSync(dir).filter((f) => f !== '.lock-x'),
    [],
    'the temp file is gone once the lock is in place',
  );
  h.release();
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

// ---- (c) the wait: KEYFLIP_PICK_LOCK_WAIT_MS ---------------------------------------------------------

test('pick lock wait: default 60 s; a whole number of ms is clamped to 1000..300000; anything else is the default', function () {
  assert.strictEqual(pace.PICK_LOCK_WAIT_DEFAULT_MS, 60000);
  const at = (v) => pace.pickLockWaitMs(v === undefined ? {} : { KEYFLIP_PICK_LOCK_WAIT_MS: v });
  assert.strictEqual(at(undefined), 60000);
  assert.strictEqual(at(''), 60000);
  assert.strictEqual(at('   '), 60000);
  assert.strictEqual(at('abc'), 60000);
  assert.strictEqual(at('-5'), 60000);
  assert.strictEqual(at('1.5'), 60000);
  assert.strictEqual(at('1e4'), 60000);
  assert.strictEqual(at('1000'), 1000);
  assert.strictEqual(at(' 2500 '), 2500);
  assert.strictEqual(at('300000'), 300000);
  assert.strictEqual(at('999'), 1000, 'below the floor -> 1000');
  assert.strictEqual(at('0'), 1000);
  assert.strictEqual(at('300001'), 300000, 'above the ceiling -> 300000');
  assert.strictEqual(at('99999999999999999999'), 300000);
});

test('pick lock wait: withStateLock asks the lock for that wait (fake lock records it)', async function () {
  const ctx = makeCtx();
  const seen = [];
  const fake = {
    acquire: async function (dir, opts) {
      seen.push(opts);
      return { release: function () {} };
    },
  };
  await pace.withStateLock(ctx, async () => 1, { lock: fake, env: {} });
  await pace.withStateLock(ctx, async () => 1, { lock: fake, env: { KEYFLIP_PICK_LOCK_WAIT_MS: '1000' } });
  await pace.withStateLock(ctx, async () => 1, { lock: fake, env: { KEYFLIP_PICK_LOCK_WAIT_MS: 'soon' } });
  assert.deepStrictEqual(
    seen.map((o) => [o.resource, o.timeoutMs]),
    [
      ['pace-pick', 60000],
      ['pace-pick', 1000],
      ['pace-pick', 60000],
    ],
  );
});

test(
  'pick lock wait: KEYFLIP_PICK_LOCK_WAIT_MS=1000 gives up after about a second with a tagged ELOCKED',
  LONG,
  async function () {
    const ctx = makeCtx();
    const held = await lock.acquire(ctx.configDir, { resource: 'pace-pick' });
    try {
      const t0 = Date.now();
      let err = null;
      try {
        await pace.withStateLock(ctx, async () => 'ran', { env: { KEYFLIP_PICK_LOCK_WAIT_MS: '1000' } });
      } catch (e) {
        err = e;
      }
      const took = Date.now() - t0;
      assert.ok(err, 'the wait ran out');
      assert.strictEqual(err.code, 'ELOCKED');
      assert.strictEqual(err.resource, 'pace-pick');
      assert.strictEqual(err.waitedMs, 1000);
      assert.ok(took >= 900, 'waited the second (' + took + ' ms)');
      // generous: a loaded machine may be slow, but nowhere near the 60 s default
      assert.ok(took < Math.min(30000 * slow(), 55000), 'did not wait the default (' + took + ' ms)');
    } finally {
      held.release();
    }
  },
);

// ---- task 3: only the state read-modify-write happens under the lock ---------------------------------

function seedCtx(names, usedPct) {
  const nowMs = Date.now();
  const ctx = makeCtx();
  const infos = {};
  names.forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
    ctx.store.setProfile(n, blob(n, nowMs));
    infos[n] = {
      status: 'ok',
      usage: { sevenDay: { pct: usedPct, resetsAt: new Date(nowMs + 5 * DAY).toISOString() } },
    };
  });
  return { ctx: ctx, infos: infos, nowMs: nowMs };
}

function writeJobRecord(ctx, id, account) {
  const dir = path.join(runner.runnerDir(ctx), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, id + '.json'),
    JSON.stringify({ id: id, state: 'running', account: account, owner: 'claude:other', pid: process.pid, cmd: [] }),
  );
}

function backdate(dir) {
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(dir, old, old);
}

test('reserve: a job recorded while this start waits for the lock still counts (the jobs are read again)', async function () {
  const s = seedCtx(['solo'], 90); // cap 1
  const base = { infos: s.infos, history: [], desktopAccount: null, nowMs: s.nowMs };
  fs.mkdirSync(path.join(runner.runnerDir(s.ctx), 'jobs'), { recursive: true });
  backdate(path.join(runner.runnerDir(s.ctx), 'jobs'));
  // another process records a running job on 'solo' between our snapshot and our lock
  const racing = {
    acquire: async function (dir, opts) {
      writeJobRecord(s.ctx, 'j-20261205-073400-abcdef', 'solo');
      return lock.acquire(dir, opts);
    },
  };
  const r = await pace.reserve(s.ctx, Object.assign({ lock: racing }, base));
  assert.strictEqual(r.account, null, 'the job recorded during the wait fills the only slot');
  assert.match(r.reason, /solo: 1 job\(s\) already at its safe rate/);
  assert.deepStrictEqual(startsLeft(s.ctx), [], 'nothing reserved');
});

test('reserve: clock is taken again after waiting for the pick lock (start atMs reflects the wait)', async function () {
  const s = seedCtx(['solo'], 5);
  const delayed = {
    acquire: async function (dir, opts) {
      const target = Date.now() + 150;
      while (Date.now() < target) await new Promise((r) => setTimeout(r, Math.max(1, target - Date.now())));
      return lock.acquire(dir, opts);
    },
  };
  const t0 = Date.now();
  const r = await pace.reserve(s.ctx, { infos: s.infos, history: [], desktopAccount: null, lock: delayed });
  assert.strictEqual(r.account, 'solo');
  const starts = startsLeft(s.ctx);
  assert.strictEqual(starts.length, 1);
  assert.ok(
    starts[0].atMs >= t0 + 150,
    'start atMs (' + starts[0].atMs + ') must be at least t0 + 150 (' + (t0 + 150) + ')',
  );
  assert.strictEqual(Date.parse(r.pace.at), starts[0].atMs);
  await pace.release(s.ctx, r.token, null);
});

test('reserve: with no job record written since the snapshot, the snapshot is used and still counts its jobs', async function () {
  const s = seedCtx(['solo', 'spare'], 90);
  const base = { infos: s.infos, history: [], desktopAccount: null, nowMs: s.nowMs };
  writeJobRecord(s.ctx, 'j-20261205-073000-0a0b0c', 'solo');
  const jobsDir = path.join(runner.runnerDir(s.ctx), 'jobs');
  backdate(jobsDir);
  const snap = await pace.jobsSnapshot(s.ctx);
  assert.strictEqual(snap.jobs.length, 1);
  assert.strictEqual(pace.snapshotCurrent(snap), true, 'an old, unchanged jobs directory keeps the snapshot');
  const r = await pace.reserve(s.ctx, base);
  assert.strictEqual(r.account, 'spare', 'the running job on solo is counted');
  // a record written after the snapshot invalidates it
  writeJobRecord(s.ctx, 'j-20261205-073100-0d0e0f', 'spare');
  assert.strictEqual(pace.snapshotCurrent(snap), false);
  // a write in the same second as the snapshot is never trusted (coarse timestamps)
  const fresh = await pace.jobsSnapshot(s.ctx);
  assert.strictEqual(pace.snapshotCurrent(fresh), false);
  await pace.release(s.ctx, r.token, null);
});

test('reserve: the lock is held only for the state read-modify-write (no job list read inside)', async function () {
  const s = seedCtx(['a', 'b'], 5);
  const base = { infos: s.infos, history: [], desktopAccount: null, nowMs: s.nowMs };
  const jobsDir = path.join(runner.runnerDir(s.ctx), 'jobs');
  for (let i = 0; i < 300; i++) {
    writeJobRecord(
      s.ctx,
      'j-20261204-1200' + String(i % 60).padStart(2, '0') + '-' + i.toString(16).padStart(6, '0'),
      'a',
    );
  }
  // the records are finished jobs: they cost a read but count for nothing
  fs.readdirSync(jobsDir).forEach(function (f) {
    const p = path.join(jobsDir, f);
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.state = 'done';
    fs.writeFileSync(p, JSON.stringify(j));
  });
  backdate(jobsDir);
  // count directory reads of the jobs dir that happen while the lock is held
  const origReaddir = fs.readdirSync;
  let inside = false;
  let readsInside = 0;
  fs.readdirSync = function (p) {
    if (inside && String(p) === jobsDir) readsInside++;
    return origReaddir.apply(fs, arguments);
  };
  const watching = {
    acquire: async function (dir, opts) {
      const h = await lock.acquire(dir, opts);
      inside = true;
      return {
        release: function () {
          inside = false;
          h.release();
        },
      };
    },
  };
  try {
    const r = await pace.reserve(s.ctx, Object.assign({ lock: watching }, base));
    assert.ok(r.account);
    await pace.release(s.ctx, r.token, null);
  } finally {
    fs.readdirSync = origReaddir;
  }
  assert.strictEqual(readsInside, 0, 'the job records were read before the lock');
});

// ---- task 1: exit 75, nothing started ----------------------------------------------------------------

test('run --account: a pick-lock timeout becomes PICK_BUSY (exit 75); other errors pass unchanged', function () {
  const e = new Error('another keyflip is running (lock held by pid 1) — try again in a moment');
  e.code = 'ELOCKED';
  e.resource = 'pace-pick';
  e.waitedMs = 60000;
  const b = runnercli.pickBusy(e);
  assert.strictEqual(b.code, 'PICK_BUSY');
  assert.match(b.message, /pick queue is full right now .*60 s.*nothing was started, try again/);
  assert.ok(!/\n/.test(b.message), 'one line');
  assert.strictEqual(runnercli.startFailCode(b), 75);
  const other = new Error('x');
  other.code = 'ELOCKED'; // another resource's lock: not the pick queue
  assert.strictEqual(runnercli.pickBusy(other), other);
  assert.strictEqual(runnercli.startFailCode(other), 1);
  const none = new Error('no account');
  none.code = 'NO_ACCOUNT';
  assert.strictEqual(runnercli.startFailCode(none), 75);
  assert.strictEqual(runnercli.startFailCode(new Error('boom')), 1);
});

test(
  '(a) run --account auto while the pick lock is held: exit 75, one stderr line, nothing started',
  LONG,
  async function () {
    const h = seedHome(2);
    const marker = path.join(h.home, 'ran');
    const held = await lock.acquire(h.ctx.configDir, { resource: 'pace-pick' });
    let attached;
    let queued;
    try {
      const env = { KEYFLIP_PICK_LOCK_WAIT_MS: '1000' };
      attached = await cli(h.home, ['run', '--account', 'auto', '--attach', '--', 'touch', marker], env);
      queued = await cli(h.home, ['run', '--account', 'auto', '--', 'touch', marker], env);
    } finally {
      held.release();
    }
    [attached, queued].forEach(function (r, i) {
      const which = i === 0 ? '--attach' : 'runner';
      assert.strictEqual(r.status, 75, which + ': exit 75, got ' + r.status + ' / ' + r.stderr);
      const lines = r.stderr.trim().split('\n');
      assert.strictEqual(lines.length, 1, which + ': one stderr line: ' + JSON.stringify(r.stderr));
      assert.match(lines[0], /pick queue is full right now/);
      assert.match(lines[0], /nothing was started, try again/);
    });
    assert.ok(!fs.existsSync(marker), 'the command never ran');
    assert.deepStrictEqual(startsLeft(h.ctx), [], 'no reservation was made');
    assert.deepStrictEqual(jobFiles(h.ctx), [], 'no job record');
    assert.deepStrictEqual(queueFiles(h.ctx), [], 'nothing queued for the runner');
  },
);

// ---- (b) 8 starts at once ----------------------------------------------------------------------------

test('(b) 8 concurrent run --account auto --attach -- true all exit 0', LONG, async function () {
  const h = seedHome(8);
  const rs = await Promise.all(
    Array.from({ length: 8 }, function () {
      return cli(h.home, ['run', '--account', 'auto', '--attach', '--', 'true']);
    }),
  );
  rs.forEach(function (r, i) {
    assert.strictEqual(r.status, 0, 'start ' + i + ' exited ' + r.status + ': ' + r.stderr);
  });
  const picks = ledger.query(h.ctx, { since: '1h', kind: 'pace.pick' });
  assert.strictEqual(picks.length, 8, 'one pick per start');
  assert.deepStrictEqual(startsLeft(h.ctx), [], 'every reservation was released');
});

test('(b) 8 concurrent starts that stay alive land on 8 different accounts (cap 1 each)', LONG, async function () {
  const h = seedHome(8);
  const gate = path.join(h.home, 'gate');
  fs.mkdirSync(gate);
  const job = path.join(h.home, 'job.mjs');
  // the job writes the account it got, then waits for the go file (it gives up by itself after 5 min)
  fs.writeFileSync(
    job,
    [
      "import fs from 'fs';",
      "import path from 'path';",
      'const dir = process.argv[2];',
      "fs.writeFileSync(path.join(dir, 'started-' + process.pid), process.env.KEYFLIP_ACCOUNT || '');",
      'const end = Date.now() + 300000;',
      '(function poll() {',
      "  if (fs.existsSync(path.join(dir, 'go')) || Date.now() > end) process.exit(0);",
      '  setTimeout(poll, 100);',
      '})();',
    ].join('\n'),
  );
  const runs = Array.from({ length: 8 }, function () {
    return cli(h.home, ['run', '--account', 'auto', '--attach', '--', process.execPath, job, gate]);
  });
  let rs;
  try {
    await until(
      () => fs.readdirSync(gate).filter((f) => f.indexOf('started-') === 0).length >= 8,
      300000,
      'all 8 jobs to start',
    );
  } finally {
    fs.writeFileSync(path.join(gate, 'go'), '');
    rs = await Promise.all(runs);
  }
  rs.forEach(function (r, i) {
    assert.strictEqual(r.status, 0, 'start ' + i + ' exited ' + r.status + ': ' + r.stderr);
  });
  const accounts = fs
    .readdirSync(gate)
    .filter((f) => f.indexOf('started-') === 0)
    .map((f) => fs.readFileSync(path.join(gate, f), 'utf8'))
    .sort();
  assert.deepStrictEqual(accounts, h.names.slice().sort(), 'one job per account: no two picks raced');
  assert.deepStrictEqual(startsLeft(h.ctx), []);
});
