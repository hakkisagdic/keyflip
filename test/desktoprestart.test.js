// P5: Claude Desktop restarts to pick up a new account/gateway ONLY when idle, with a notification.
// Everything is injected: the idle/busy detector, the app's running state, quit/open, notify and
// the per-action apply. No test ever quits, opens or inspects the real app.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, writeClaude } from './helpers.js';
import * as dr from '../src/desktoprestart.js';
import * as core from '../src/core.js';
import * as failover from '../src/failover.js';
import * as _mcp from '../src/mcp.js';

function app(opts) {
  opts = opts || {};
  const log = [];
  let running = opts.running !== false;
  const quitWorks = opts.quitWorks !== false;
  return {
    log: log,
    deps: {
      isRunning: () => running,
      quit: () => {
        log.push('quit');
        if (quitWorks) running = false;
      },
      open: () => {
        log.push('open');
        running = true;
      },
      notify: async (event, msg) => {
        log.push('notify:' + msg);
      },
      detector: {
        name: 'fake',
        check: () => (opts.busy ? { busy: true, reason: opts.busy } : { busy: false, reason: 'idle' }),
      },
      kinds: {
        account: (ctx, target) => {
          log.push('apply:account:' + target + ':' + (running ? 'RUNNING' : 'closed'));
          return opts.applyFails ? { ok: false, reason: 'no saved desktop login' } : { ok: true };
        },
      },
      waitMs: 30,
      pollMs: 5,
    },
  };
}

test('nothing pending -> nothing happens', async function () {
  const a = app();
  const r = await dr.processPending(makeCtx(), a.deps);
  assert.strictEqual(r.state, 'none');
  assert.deepStrictEqual(a.log, []);
});

test('a CLOSED app is switched in place: no quit, no open, no restart', async function () {
  const ctx = makeCtx();
  const a = app({ running: false });
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'applied');
  assert.deepStrictEqual(a.log, ['apply:account:gmail:closed']);
  assert.strictEqual(dr.readPending(ctx), null);
});

test('BUSY (a streaming turn / a working session): deferred, notified ONCE, never quit', async function () {
  const ctx = makeCtx();
  const a = app({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const r1 = await dr.processPending(ctx, a.deps);
  const r2 = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r1.state, 'deferred');
  assert.strictEqual(r2.state, 'deferred');
  assert.ok(/working/.test(r1.reason));
  assert.strictEqual(a.log.filter((l) => l === 'quit').length, 0, 'never quit while busy');
  assert.strictEqual(a.log.filter((l) => l.indexOf('notify:') === 0).length, 1, 'one notification, not one per tick');
  assert.ok(/as soon as it is idle/.test(a.log[0]));
  assert.ok(dr.readPending(ctx), 'still pending');
});

test('below 100% a busy session defers without a time limit (unchanged)', async function () {
  const ctx = makeCtx();
  const a = app({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: 1000 });
  const T = 10 * 3600 * 1000;
  const r1 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, maxAgeMs: 0 }));
  const r2 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T + 5 * 24 * 3600 * 1000, maxAgeMs: 0 }));
  assert.strictEqual(r1.state, 'deferred');
  assert.strictEqual(r2.state, 'deferred', 'still waiting five days later');
  assert.strictEqual(a.log.filter((l) => l === 'quit').length, 0, 'never quit while busy');
});

test('the deferral log is throttled: one line per reason change, then at most every 10 minutes', async function () {
  const ctx = makeCtx();
  const a = app({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: 1000 });
  const T = 10 * 3600 * 1000;
  const r1 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, maxAgeMs: 0 }));
  const r2 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T + 1000, maxAgeMs: 0 }));
  const r3 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T + 11 * 60 * 1000, maxAgeMs: 0 }));
  assert.strictEqual(r1.logged, true, 'first deferral line');
  assert.strictEqual(r2.quiet, true, 'same reason one second later: no line');
  assert.strictEqual(r3.logged, true, 'same reason after 10 minutes: one line again');
  assert.deepStrictEqual(
    [r1.state, r2.state, r3.state],
    ['deferred', 'deferred', 'deferred'],
    'throttling changes only the log, not the wait',
  );
});

test('IDLE: notify, quit, apply while CLOSED, reopen, clear', async function () {
  const ctx = makeCtx();
  const a = app();
  dr.request(ctx, { kind: 'account', target: 'gmail', email: 'me@gmail.com' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'restarted');
  assert.deepStrictEqual(
    a.log.map((l) => l.replace(/^notify:.*$/, 'notify')),
    ['notify', 'quit', 'apply:account:gmail:closed', 'open'],
  );
  assert.ok(/Restarting Claude Desktop to switch to me@gmail\.com/.test(a.log[0]));
  assert.strictEqual(dr.readPending(ctx), null);
});

test('newest wins for account; gateway-on and gateway-off kinds are rejected', function () {
  const ctx = makeCtx();
  dr.request(ctx, { kind: 'account', target: 'a' });
  dr.request(ctx, { kind: 'account', target: 'b' });
  assert.deepStrictEqual(dr.readPending(ctx).actions, [{ kind: 'account', target: 'b' }]);
  assert.throws(function () {
    dr.request(ctx, { kind: 'gateway-on', target: 'keysmith-failover' });
  }, /unsupported desktop restart kind/);
  assert.throws(function () {
    dr.request(ctx, { kind: 'gateway-off' });
  }, /unsupported desktop restart kind/);
  assert.deepStrictEqual(dr.readPending(ctx).actions, [{ kind: 'account', target: 'b' }]);
});

test('an app that will not quit is left alone: nothing applied, not reopened, still pending', async function () {
  const ctx = makeCtx();
  const a = app({ quitWorks: false });
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'quit-failed');
  assert.ok(!a.log.some((l) => l.indexOf('apply:') === 0), 'never applied under a running app');
  assert.ok(!a.log.includes('open'));
  assert.ok(dr.readPending(ctx));
});

test('REGRESSION: an app that will not quit is asked again only after a while, and the user told ONCE', async function () {
  const ctx = makeCtx();
  const a = app({ quitWorks: false });
  const t0 = 1800000000000;
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: t0 });
  const r1 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 }));
  const r2 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 + 120000 }));
  const r3 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 + 240000 }));
  assert.strictEqual(r1.state, 'quit-failed');
  assert.strictEqual(r2.state, 'deferred');
  assert.strictEqual(r3.state, 'deferred');
  assert.strictEqual(a.log.filter((l) => l === 'quit').length, 1, 'one quit attempt, not one per tick');
  assert.strictEqual(a.log.filter((l) => /^notify:/.test(l)).length, 2, '"restarting" + "did not quit", once');
  const r4 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 + 31 * 60 * 1000 }));
  assert.strictEqual(r4.state, 'quit-failed', 'tried again after the back-off');
});

test('REGRESSION: helpers and keyflip clones are not "the app" — only the main executable is', function () {
  const ps = [
    ' 101 /Applications/Claude.app/Contents/MacOS/Claude',
    ' 102 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer',
    ' 103 /Users/x/.keyflip-instances/claude/work/Claude.app/Contents/MacOS/Claude --user-data-dir=/Users/x/.keyflip-instances/claude/work/data',
    ' 104 /Applications/Claude.app/Contents/Resources/app.asar.unpacked/claude-code/claude --resume',
  ].join('\n');
  const run = () => ({ code: 0, stdout: ps });
  const ctx = { platform: 'darwin', instancesBase: '/Users/x/.keyflip-instances' };
  assert.deepStrictEqual(dr.desktopProcesses(ctx, run), { main: [101], instances: [103] });
  const quitDone = () => ({ code: 0, stdout: ps.split('\n').slice(1).join('\n') });
  assert.deepStrictEqual(dr.desktopProcesses(ctx, quitDone).main, [], 'a lingering helper is not a running app');
});

test('REGRESSION: a pending account restart follows the CLI NOW (retargeted, or dropped), and expires', async function () {
  const ctx = makeCtx();
  const a = app();
  dr.request(ctx, { kind: 'account', target: 'b' }, { nowMs: Date.now() });
  // the user switched the CLI to "a" by hand since; a has a desktop login -> Desktop follows a
  const r = await dr.processPending(
    ctx,
    Object.assign({}, a.deps, { currentCli: () => 'a', hasDesktopLogin: () => true, desktopAccount: () => null }),
  );
  assert.strictEqual(r.state, 'restarted');
  assert.ok(a.log.includes('apply:account:a:closed'), a.log.join(' | '));
  assert.ok(!a.log.some((l) => l.indexOf('apply:account:b') === 0), 'the stale target is never applied');
  // CLI moved to an account with no desktop login: the record is dropped, nothing restarts
  const b = app();
  dr.request(ctx, { kind: 'account', target: 'b' }, { nowMs: Date.now() });
  const r2 = await dr.processPending(
    ctx,
    Object.assign({}, b.deps, { currentCli: () => 'c', hasDesktopLogin: () => false }),
  );
  assert.strictEqual(r2.state, 'none');
  assert.ok(!b.log.includes('quit'));
  assert.strictEqual(dr.readPending(ctx), null);
  // Desktop is already on the target (a manual switch moved it): no restart
  const c = app();
  dr.request(ctx, { kind: 'account', target: 'b' }, { nowMs: Date.now() });
  const r3 = await dr.processPending(
    ctx,
    Object.assign({}, c.deps, { currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r3.state, 'none');
  assert.ok(!c.log.includes('quit'));
  // and an old record is dropped, not replayed
  const d = app();
  dr.request(ctx, { kind: 'account', target: 'b' }, { nowMs: 1000 });
  const r4 = await dr.processPending(ctx, Object.assign({}, d.deps, { nowMs: 1000 + 13 * 3600 * 1000 }));
  assert.strictEqual(r4.state, 'none');
  assert.ok(!d.log.includes('quit'));
});

test('a running keyflip Claude clone defers the restart (quit-by-name could hit the clone)', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.instancesBase = '/Users/x/.keyflip-instances';
  const a = app();
  delete a.deps.isRunning;
  const ps = [
    ' 101 /Applications/Claude.app/Contents/MacOS/Claude',
    ' 103 /Users/x/.keyflip-instances/claude/w/Claude.app/Contents/MacOS/Claude',
  ].join('\n');
  a.deps.run = () => ({ code: 0, stdout: ps });
  a.deps.desktopAccount = () => null;
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const saved = process.env.KEYFLIP_TEST_CLAUDE;
  delete process.env.KEYFLIP_TEST_CLAUDE;
  try {
    const r = await dr.processPending(ctx, a.deps);
    assert.strictEqual(r.state, 'deferred');
    assert.ok(/keyflip Claude instance is running/.test(r.reason));
    assert.ok(!a.log.includes('quit'));
  } finally {
    if (saved !== undefined) process.env.KEYFLIP_TEST_CLAUDE = saved;
  }
});

test('an exhausted account never restarts over a keyflip clone, at any grace age (FAB-4800)', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.instancesBase = '/Users/x/.keyflip-instances';
  const T = 10 * 3600 * 1000;
  const log = [];
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: T });
  dr.markPendingExhausted(ctx, 'gmail');
  const ps = [
    ' 101 /Applications/Claude.app/Contents/MacOS/Claude',
    ' 103 /Users/x/.keyflip-instances/claude/w/Claude.app/Contents/MacOS/Claude',
  ].join('\n');
  const deps = {
    quit: () => {
      log.push('quit');
    },
    open: () => {
      log.push('open');
    },
    notify: async () => {},
    kinds: {
      account: (c, target) => {
        log.push('apply:' + target);
        return { ok: true };
      },
    },
    run: () => ({ code: 0, stdout: ps }),
    desktopAccount: () => null,
    waitMs: 20,
    pollMs: 2,
  };
  const saved = process.env.KEYFLIP_TEST_CLAUDE;
  delete process.env.KEYFLIP_TEST_CLAUDE;
  try {
    for (const mins of [0, 1, 4, 60]) {
      const r = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: T + mins * 60 * 1000 }));
      assert.strictEqual(r.state, 'deferred', mins + ' min: the clone still holds the restart');
      assert.match(r.reason, /keyflip Claude instance is running/);
    }
    assert.ok(!log.includes('quit'), 'quit is never called while a clone runs');
  } finally {
    if (saved !== undefined) process.env.KEYFLIP_TEST_CLAUDE = saved;
  }
});

test('the exhausted grace starts at the first busy tick, not at the request (FAB-4800)', async function () {
  const ctx = makeCtx();
  const T = 20 * 3600 * 1000;
  dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
  const a = app({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  const at10 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T + 10 * 60 * 1000 }));
  assert.strictEqual(at10.state, 'deferred', 'the first tick starts the grace, not the request');
  assert.match(at10.reason, /exhausted busy-session grace/);
  assert.strictEqual(a.log.filter((l) => l === 'quit').length, 0, 'nothing is quit inside the grace');
  const at14 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T + 14 * 60 * 1000 }));
  assert.strictEqual(at14.state, 'restarted', 'four minutes after the first busy tick the grace is over');
  assert.ok(a.log.includes('quit'));
});

test('a failed apply still reopens the app, says so, and is not retried every tick', async function () {
  const ctx = makeCtx();
  const a = app({ applyFails: true });
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'apply-failed');
  assert.ok(a.log.includes('open'));
  assert.ok(a.log.some((l) => /could not switch to gmail/.test(l)));
  assert.strictEqual(dr.readPending(ctx), null);
});

test('auto-restart off: the user is told once, the app is never quit', async function () {
  const ctx = makeCtx();
  const a = app();
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const deps = Object.assign({}, a.deps, { enabled: false });
  assert.strictEqual((await dr.processPending(ctx, deps)).state, 'disabled');
  assert.strictEqual((await dr.processPending(ctx, deps)).state, 'disabled');
  assert.ok(!a.log.includes('quit'));
  assert.strictEqual(a.log.filter((l) => l.indexOf('notify:') === 0).length, 1);
});

// ---- the detectors (the interface's default implementation) ----

function sessionFile(ctx, pid, body) {
  const dir = path.join(ctx.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, pid + '.json'), JSON.stringify(Object.assign({ pid: pid }, body)));
}

test('sessions detector: a Desktop session that is busy/waiting blocks; idle, CLI or dead ones do not', function () {
  const ctx = makeCtx();
  const alive = (pid) => pid !== 999;
  const d = dr.sessionsDetector({ pidAlive: alive });
  assert.strictEqual(d.check(ctx).busy, false, 'no sessions dir');
  sessionFile(ctx, 101, { entrypoint: 'claude-desktop', status: 'idle', name: 'a' });
  sessionFile(ctx, 102, { entrypoint: 'cli', status: 'busy', name: 'terminal' });
  sessionFile(ctx, 999, { entrypoint: 'claude-desktop', status: 'busy', name: 'dead' });
  assert.strictEqual(d.check(ctx).busy, false);
  sessionFile(ctx, 103, { entrypoint: 'claude-desktop', status: 'waiting', name: 'asks' });
  const r = d.check(ctx);
  assert.strictEqual(r.busy, true);
  assert.ok(/asks \(waiting\)/.test(r.reason));
});

test('activity detector: a Desktop agent-session file written within the quiet window blocks', function () {
  const ctx = makeCtx();
  ctx.appDataDir = path.join(ctx.home, 'AppData');
  const f = path.join(ctx.appDataDir, 'local-agent-mode-sessions', 's1', 'events.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{}');
  const now = Date.now();
  fs.utimesSync(f, new Date(now - 10000), new Date(now - 10000));
  fs.utimesSync(path.dirname(f), new Date(now - 10000), new Date(now - 10000));
  fs.utimesSync(path.dirname(path.dirname(f)), new Date(now - 10000), new Date(now - 10000));
  assert.strictEqual(dr.activityDetector({ quietMs: 60000, nowMs: now }).check(ctx).busy, true);
  assert.strictEqual(dr.activityDetector({ quietMs: 5000, nowMs: now }).check(ctx).busy, false);
});

test('cpu detector: sums the Desktop app tree (not Claude Code CLIs) against the threshold', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const ps = [
    ' 12.0 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)',
    ' 14.5 /Applications/Claude.app/Contents/MacOS/Claude',
    ' 90.0 /Users/x/.local/bin/claude --resume',
    ' 80.0 /Applications/Claude.app/Contents/Resources/claude-code/2.1/claude',
  ].join('\n');
  const run = () => ({ code: 0, stdout: ps });
  assert.strictEqual(dr.cpuDetector({ run: run, cpuBusyPct: 20 }).check(ctx).busy, true);
  assert.strictEqual(dr.cpuDetector({ run: run, cpuBusyPct: 40 }).check(ctx).busy, false);
});

test('composite: a detector that cannot read its signal counts as BUSY (never green-lights a restart)', function () {
  const c = dr.composite([
    { name: 'ok', check: () => ({ busy: false, reason: 'idle' }) },
    {
      name: 'broken',
      check: () => {
        throw new Error('EACCES');
      },
    },
  ]);
  const r = c.check(makeCtx());
  assert.strictEqual(r.busy, true);
  assert.ok(/broken check failed/.test(r.reason));
});

// ---- wiring: who asks for a restart, and who takes it ----

test('the DEFAULT detector defers on a busy Desktop session (no injected detector, app never touched)', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'AppData');
  sessionFile(ctx, process.pid, { entrypoint: 'claude-desktop', status: 'busy', name: 'this-test' });
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const log = [];
  const r = await dr.processPending(ctx, {
    isRunning: () => true,
    quit: () => log.push('quit'),
    open: () => log.push('open'),
    notify: async (e, m) => log.push(m),
  });
  assert.strictEqual(r.state, 'deferred');
  assert.ok(/this-test \(busy\)/.test(r.reason), r.reason);
  assert.ok(!log.includes('quit'));
});

test('MCP autoswitch tick only RECORDS the Desktop follow-up (it may run inside Desktop)', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'AppData');
  const login = (email, uid, tok) => {
    writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
  };
  login('a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login('b@x.com', 'u2', 'TB');
  core.addCurrent(ctx);
  // a has a saved desktop login
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'a.json'), '{}');
  ctx.fetch = async (url, o) => {
    const tok = o.headers.Authorization.replace('Bearer ', '');
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ five_hour: { utilization: tok === 'TB' ? 97 : 10 } }),
    };
  };
  const t = _mcp.TOOLS.find((x) => x.name === 'keyflip_autoswitch_tick');
  const r = await t.run(ctx, { confirm: true });
  assert.strictEqual(r.state, 'switched');
  assert.ok(/pending/.test(r.desktopRestart));
  assert.deepStrictEqual(
    dr.readPending(ctx).actions.map((a) => a.kind + ':' + a.target),
    ['account:a'],
  );
});

test('engaging the failover never asks Desktop for a gateway-* restart', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'AppData');
  ctx.store.setProfile('provider__keysmith-failover', 'ks_FAKE_DR_KEY');
  const provider = await import('../src/provider.js');
  const config = await import('../src/config.js');
  config.set(ctx, 'failover.probeEnabled', false);
  provider.add(ctx, 'keysmith-failover', { baseUrl: 'http://127.0.0.1:8787', models: { default: 'claude-failover' } });
  const ksc = path.join(ctx.home, 'keysmith.json');
  fs.writeFileSync(ksc, JSON.stringify({ aliases: { 'claude-failover': ['claude-failover-api/m', 'agy/m'] } }));
  const fetch = async (url) =>
    /\/v1\/keysmith\/usage/.test(url)
      ? {
          ok: true,
          status: 200,
          json: async () => ({ spend: [{ kind: 'adapter', target: 'claude-failover-api', cap: 25 }] }),
        }
      : { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-failover' }] }) };
  const e = await failover.engage(ctx, { from: 'b' }, { fetch: fetch, keysmithConfig: ksc });
  assert.strictEqual(e.ok, true);
  assert.strictEqual(dr.readPending(ctx), null);
});

test(
  'CLI `autoswitch --once` takes a pending restart: a closed app is switched in place (macOS layout)',
  { skip: process.platform !== 'darwin' },
  function () {
    const home = makeCtx().home;
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}');
    const cfgDir = path.join(home, '.config', 'keyflip');
    fs.mkdirSync(cfgDir, { recursive: true });
    // pending: switch Desktop to an account that has NO saved desktop login -> apply fails, reported
    fs.writeFileSync(
      path.join(cfgDir, dr.PENDING_FILE),
      JSON.stringify({ actions: [{ kind: 'account', target: 'ghost' }], since: Date.now() }),
    );
    const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
    const r = spawnSync(process.execPath, [BIN, 'autoswitch', '--once', '-y'], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: cfgDir,
        KEYFLIP_TEST_CLAUDE: 'stopped', // the app is "closed": nothing is quit or opened
        KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
      }),
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/desktop: apply-failed — switch to ghost: no saved desktop login/.test(r.stdout), r.stdout);
    assert.strictEqual(
      fs.existsSync(path.join(cfgDir, dr.PENDING_FILE)),
      false,
      'a failing apply is not retried forever',
    );
  },
);

test('MCP keyflip_switch records the Desktop follow-up for an account with a saved desktop login', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'AppData');
  const login = (email, uid, tok) => {
    writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
  };
  login('a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login('b@x.com', 'u2', 'TB');
  core.addCurrent(ctx);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'a.json'), '{}');
  const t = _mcp.TOOLS.find((x) => x.name === 'keyflip_switch');
  const r = await t.run(ctx, { name: 'a', confirm: true });
  assert.ok(/pending/.test(r.desktopRestart));
  assert.deepStrictEqual(
    dr.readPending(ctx).actions.map((x) => x.target),
    ['a'],
  );
});

test('K6: desktop.agent=true routes processPending through desktopflow and returns known states', async function () {
  const config = await import('../src/config.js');
  const ctx = makeCtx();
  try {
    config.set(ctx, 'desktop.agent', true);
    const a = app();
    dr.request(ctx, { kind: 'account', target: 'gmail', email: 'me@' + 'example.test' });
    const r = await dr.processPending(ctx, a.deps);
    assert.strictEqual(r.state, 'restarted');
    assert.ok(a.log.includes('quit'));
    assert.ok(a.log.includes('apply:account:gmail:closed'));
    assert.ok(a.log.includes('open'));
    assert.strictEqual(dr.readPending(ctx), null);

    const jDir = path.join(ctx.configDir, 'agent', 'desktop');
    const files = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'));
    assert.strictEqual(files.length, 1);
    const j = JSON.parse(fs.readFileSync(path.join(jDir, files[0]), 'utf8'));
    assert.strictEqual(j.status, 'closed');
    assert.strictEqual(j.result, 'completed');

    // Empty deps shape used by cli.js followDesktop
    const noneRes = await dr.processPending(ctx, {});
    assert.strictEqual(noneRes.state, 'none');
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('a pending account action from the desktop app quota is NOT retargeted to the CLI account', function () {
  const ctx = makeCtx();
  const now = Date.now();
  const deps = { currentCli: () => 'a', hasDesktopLogin: () => true };
  dr.request(
    ctx,
    { kind: 'account', target: 'c', email: null, reason: 'app quota', source: dr.DESKTOP_QUOTA_SOURCE, from: 'b' },
    { nowMs: now },
  );
  const kept = dr.revalidate(ctx, dr.readPending(ctx), deps, now);
  assert.strictEqual(kept.actions[0].target, 'c', 'the CLI is on a, the app still goes to c');
  assert.strictEqual(kept.actions[0].source, 'desktop-quota');
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'c');
  // an old-style record (no marker) still follows the CLI
  dr.request(ctx, { kind: 'account', target: 'c', reason: 'autoswitch' }, { nowMs: now });
  const moved = dr.revalidate(ctx, dr.readPending(ctx), deps, now);
  assert.strictEqual(moved.actions[0].target, 'a');
});

test('request() keeps only the known source marker on an action', function () {
  const ctx = makeCtx();
  dr.request(ctx, { kind: 'account', target: 'c', source: 'something-else' });
  assert.strictEqual('source' in dr.readPending(ctx).actions[0], false);
  dr.request(ctx, { kind: 'account', target: 'c', source: 'desktop-quota' });
  assert.strictEqual(dr.readPending(ctx).actions[0].source, 'desktop-quota');
});

test('legacy quit-failed returns structured detail and episode-deduped owner notice', async function () {
  const ctx = makeCtx();
  const a = app({ quitWorks: false });
  const t0 = 1800000000000;
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: t0 });
  const r1 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 }));
  assert.strictEqual(r1.state, 'quit-failed');
  assert.strictEqual(r1.ownerNotified, true);
  assert.match(r1.reason, /method=.*dialog=.*K4=.*busy=/);
  const r2 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 + 31 * 60 * 1000 }));
  assert.strictEqual(r2.state, 'quit-failed');
  assert.strictEqual(r2.ownerNotified, false, 'within 60 min episode cooldown');
  const r3 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 + 62 * 60 * 1000 }));
  assert.strictEqual(r3.state, 'quit-failed');
  assert.strictEqual(r3.ownerNotified, true, 'after 60 min episode cooldown');
});

test('FAB-5063 K1/K2: busy app already on target drops pending without notice; busy app on another account still defers with one notice', async function () {
  const ctx1 = makeCtx();
  const a1 = app({ busy: 'session working' });
  dr.request(ctx1, { kind: 'account', target: 'b' });
  const deps1 = Object.assign({}, a1.deps, { currentCli: () => 'b', desktopAccount: () => 'a' });
  const d1 = await dr.processPending(ctx1, deps1);
  const d2 = await dr.processPending(ctx1, deps1);
  assert.strictEqual(d1.state, 'deferred');
  assert.strictEqual(d2.state, 'deferred');
  const notices1 = a1.log.filter((l) => l.startsWith('notify:'));
  assert.strictEqual(notices1.length, 1);
  assert.match(notices1[0], /as soon as it is idle/);
  assert.ok(!a1.log.includes('quit'));
  assert.ok(dr.readPending(ctx1));

  const ctx2 = makeCtx();
  const a2 = app({ busy: 'session working' });
  dr.request(ctx2, { kind: 'account', target: 'b' });
  const r = await dr.processPending(
    ctx2,
    Object.assign({}, a2.deps, { currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r.state, 'none');
  assert.strictEqual(r.dropped, true);
  assert.strictEqual(a2.log.filter((l) => l.startsWith('notify:')).length, 0);
  assert.ok(!a2.log.includes('quit'));
  assert.strictEqual(dr.readPending(ctx2), null);
});

test('FAB-5063 K3: busy app already on target with mixed actions drops only the matching account and notifies once for the rest', async function () {
  const ctx = makeCtx();
  const a = app({ busy: 'session working' });
  a.deps.kinds.other = () => ({ ok: true });
  fs.writeFileSync(
    path.join(ctx.configDir, dr.PENDING_FILE),
    JSON.stringify({
      actions: [
        { kind: 'account', target: 'b' },
        { kind: 'other', target: 'x' },
      ],
      since: Date.now(),
      notified: false,
    }),
  );
  const deps = Object.assign({}, a.deps, { currentCli: () => 'b', desktopAccount: () => 'b' });
  const r1 = await dr.processPending(ctx, deps);
  assert.strictEqual(r1.state, 'deferred');
  assert.deepStrictEqual(dr.readPending(ctx).actions, [{ kind: 'other', target: 'x' }]);
  const notices = a.log.filter((l) => l.startsWith('notify:'));
  assert.strictEqual(notices.length, 1);
  assert.ok(notices[0].includes('other'), notices[0]);
  assert.ok(!/switch to b/.test(notices[0]), notices[0]);

  const r2 = await dr.processPending(ctx, deps);
  assert.strictEqual(r2.state, 'deferred');
  assert.strictEqual(a.log.filter((l) => l.startsWith('notify:')).length, 1);
});

test('FAB-5063 K4/K8: auto-restart off drops pending without notice when running on target, while a closed app still applies in place', async function () {
  const ctx1 = makeCtx();
  const a1 = app();
  dr.request(ctx1, { kind: 'account', target: 'b' });
  const r1 = await dr.processPending(
    ctx1,
    Object.assign({}, a1.deps, { enabled: false, currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r1.state, 'none');
  assert.strictEqual(r1.dropped, true);
  assert.strictEqual(a1.log.filter((l) => l.startsWith('notify:')).length, 0);
  assert.ok(!a1.log.includes('quit'));
  assert.strictEqual(dr.readPending(ctx1), null);

  const ctx2 = makeCtx();
  const a2 = app({ running: false });
  dr.request(ctx2, { kind: 'account', target: 'b' });
  const r2 = await dr.processPending(
    ctx2,
    Object.assign({}, a2.deps, { currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r2.state, 'applied');
  assert.deepStrictEqual(a2.log, ['apply:account:b:closed']);
  assert.strictEqual(dr.readPending(ctx2), null);
});

test('FAB-5063 K5: agent path with auto-restart off drops already-on target without notice, trims mixed actions, keeps open flows, and leaves switchViaAgent intact', async function () {
  const config = await import('../src/config.js');
  const journal = await import('../src/kfagent/journal.js');
  const desktophold = await import('../src/desktophold.js');

  const ctx1 = makeCtx();
  config.set(ctx1, 'desktop.agent', true);
  const a1 = app();
  dr.request(ctx1, { kind: 'account', target: 'b' });
  const r1 = await dr.processPending(
    ctx1,
    Object.assign({}, a1.deps, { ui: null, enabled: false, currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r1.state, 'none');
  assert.strictEqual(r1.dropped, true);
  assert.strictEqual(a1.log.filter((l) => l.startsWith('notify:')).length, 0);
  assert.ok(!a1.log.includes('quit'));
  assert.strictEqual(dr.readPending(ctx1), null);

  const ctx2 = makeCtx();
  config.set(ctx2, 'desktop.agent', true);
  const a2 = app();
  a2.deps.kinds.other = () => ({ ok: true });
  fs.writeFileSync(
    path.join(ctx2.configDir, dr.PENDING_FILE),
    JSON.stringify({
      actions: [
        { kind: 'account', target: 'b' },
        { kind: 'other', target: 'x' },
      ],
      since: Date.now(),
      notified: false,
    }),
  );
  const r2 = await dr.processPending(
    ctx2,
    Object.assign({}, a2.deps, { ui: null, enabled: false, currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r2.state, 'disabled');
  assert.deepStrictEqual(dr.readPending(ctx2).actions, [{ kind: 'other', target: 'x' }]);
  const notices2 = a2.log.filter((l) => l.startsWith('notify:'));
  assert.strictEqual(notices2.length, 1);
  assert.ok(notices2[0].includes('other'), notices2[0]);
  assert.ok(!/switch to b/.test(notices2[0]), notices2[0]);

  const ctx3 = makeCtx();
  config.set(ctx3, 'desktop.agent', true);
  const a3 = app({ busy: 'session working' });
  const open = journal.open(ctx3, { target: 'b', nowMs: Date.now() });
  journal.advance(ctx3, open.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: Date.now() });
  dr.request(ctx3, { kind: 'account', target: 'b' });
  const r3 = await dr.processPending(
    ctx3,
    Object.assign({}, a3.deps, {
      ui: null,
      enabled: false,
      currentCli: () => 'b',
      desktopAccount: () => 'b',
      gate: false,
      notice: () => ({ status: 'done' }),
    }),
  );
  assert.strictEqual(r3.state, 'deferred');
  assert.strictEqual(journal.listOpen(ctx3).length, 1);
  assert.ok(dr.readPending(ctx3));

  const ctx4 = makeCtx();
  const a4 = app();
  const r4 = await dr.switchViaAgent(
    ctx4,
    'b',
    Object.assign({}, a4.deps, {
      ui: null,
      gate: false,
      desktopAccount: () => 'b',
      sleep: async () => {},
      tickMs: 1,
    }),
  );
  assert.strictEqual(r4.state, 'restarted');
  assert.strictEqual(desktophold.activeHold(ctx4)?.target, 'b');
  assert.ok(!a4.log.includes('quit'));

  const ctx5 = makeCtx();
  config.set(ctx5, 'desktop.agent', true);
  const a5 = app({ running: false });
  dr.request(ctx5, { kind: 'account', target: 'b' });
  const r5 = await dr.processPending(
    ctx5,
    Object.assign({}, a5.deps, { ui: null, enabled: false, currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r5.state, 'applied');
  assert.deepStrictEqual(a5.log, ['apply:account:b:closed']);
});

test('FAB-5063 K6: unknown or throwing desktopAccount keeps deferral, never throws, and is called at most once per tick', async function () {
  const ctx1 = makeCtx();
  const a1 = app({ busy: 'session working' });
  dr.request(ctx1, { kind: 'account', target: 'b', reason: 'autoswitch' });
  let calls1 = 0;
  const r1 = await dr.processPending(
    ctx1,
    Object.assign({}, a1.deps, {
      desktopAccount: () => {
        calls1++;
        return null;
      },
      usedPct: () => 0,
      gate: false,
      currentCli: () => 'b',
    }),
  );
  assert.strictEqual(r1.state, 'deferred');
  assert.strictEqual(a1.log.filter((l) => l.startsWith('notify:')).length, 1);
  assert.ok(dr.readPending(ctx1));
  assert.strictEqual(calls1, 1);

  const ctx2 = makeCtx();
  const a2 = app({ busy: 'session working' });
  dr.request(ctx2, { kind: 'account', target: 'b', reason: 'autoswitch' });
  let calls2 = 0;
  const r2 = await dr.processPending(
    ctx2,
    Object.assign({}, a2.deps, {
      desktopAccount: () => {
        calls2++;
        throw new Error('keychain locked');
      },
      usedPct: () => 0,
      gate: false,
      currentCli: () => 'b',
    }),
  );
  assert.strictEqual(r2.state, 'deferred');
  assert.strictEqual(a2.log.filter((l) => l.startsWith('notify:')).length, 1);
  assert.ok(dr.readPending(ctx2));
  assert.strictEqual(calls2, 1);

  const ctx3 = makeCtx();
  const a3 = app();
  dr.request(ctx3, { kind: 'account', target: 'b' });
  let calls3 = 0;
  const r3 = await dr.processPending(
    ctx3,
    Object.assign({}, a3.deps, {
      desktopAccount: () => {
        calls3++;
        throw new Error('keychain locked');
      },
      gate: false,
      currentCli: () => 'b',
    }),
  );
  assert.strictEqual(r3.state, 'restarted');
  assert.strictEqual(calls3, 1);

  const ctx4 = makeCtx();
  const a4 = app();
  dr.request(ctx4, { kind: 'account', target: 'b', reason: 'autoswitch' });
  let calls4 = 0;
  const r4 = await dr.processPending(
    ctx4,
    Object.assign({}, a4.deps, {
      desktopAccount: () => {
        calls4++;
        return null;
      },
      usedPct: () => 0,
      gate: false,
      currentCli: () => 'b',
    }),
  );
  assert.strictEqual(r4.state, 'restarted');
  assert.strictEqual(calls4, 1);
});

test('FAB-5063 K7: idle automatic request on target calls desktopAccount exactly once and drops without restart', async function () {
  const ctx = makeCtx();
  const a = app();
  dr.request(ctx, { kind: 'account', target: 'b', reason: 'autoswitch' });
  let calls = 0;
  const r = await dr.processPending(
    ctx,
    Object.assign({}, a.deps, {
      currentCli: () => 'b',
      desktopAccount: () => {
        calls++;
        return 'b';
      },
      usedPct: () => 0,
      gate: false,
    }),
  );
  assert.strictEqual(r.state, 'none');
  assert.strictEqual(r.dropped, true);
  assert.strictEqual(calls, 1);
  assert.ok(!a.log.includes('quit'));
  assert.strictEqual(a.log.filter((l) => l.startsWith('notify:')).length, 0);
  assert.strictEqual(dr.readPending(ctx), null);
});

test('FAB-5063 race: concurrent pending replacement during desktopAccount read is not erased', async function () {
  const config = await import('../src/config.js');

  const ctx1 = makeCtx();
  const a1 = app({ busy: 'session working' });
  dr.request(ctx1, { kind: 'account', target: 'b' });
  const r1 = await dr.processPending(
    ctx1,
    Object.assign({}, a1.deps, {
      currentCli: () => 'b',
      desktopAccount: (c) => {
        dr.request(c, { kind: 'account', target: 'c' });
        return 'b';
      },
    }),
  );
  assert.strictEqual(r1.state, 'none');
  assert.ok(!r1.dropped);
  assert.strictEqual(a1.log.filter((l) => l.startsWith('notify:')).length, 0);
  assert.ok(!a1.log.includes('quit'));
  assert.deepStrictEqual(dr.readPending(ctx1).actions, [{ kind: 'account', target: 'c' }]);

  const ctx2 = makeCtx();
  config.set(ctx2, 'desktop.agent', true);
  const a2 = app();
  dr.request(ctx2, { kind: 'account', target: 'b' });
  const r2 = await dr.processPending(
    ctx2,
    Object.assign({}, a2.deps, {
      ui: null,
      enabled: false,
      currentCli: () => 'b',
      desktopAccount: (c) => {
        dr.request(c, { kind: 'account', target: 'c' });
        return 'b';
      },
    }),
  );
  assert.strictEqual(r2.state, 'none');
  assert.ok(!r2.dropped);
  assert.strictEqual(a2.log.filter((l) => l.startsWith('notify:')).length, 0);
  assert.deepStrictEqual(dr.readPending(ctx2).actions, [{ kind: 'account', target: 'c' }]);
});
