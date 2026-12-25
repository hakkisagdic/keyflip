// P5: Claude Desktop restarts to pick up a new account/gateway ONLY when idle, with a notification.
// Everything is injected: the idle/busy detector, the app's running state, quit/open, notify and
// the per-action apply. No test ever quits, opens or inspects the real app.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, writeClaude, assertPrivateMode, slow } from './helpers.js';
import * as dr from '../src/desktoprestart.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as failover from '../src/failover.js';
import * as lock from '../src/lock.js';
import * as desktophold from '../src/desktophold.js';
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
  dr.writeDesktopAccountCache(ctx, 'yahoo');
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'applied');
  assert.strictEqual((dr.readDesktopAccountCache(ctx) || {}).account || null, null, 'the old answer is forgotten');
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

test('the deferral log is throttled across processes: the service is a new one every tick (FAB-4800)', async function () {
  const ctx = makeCtx();
  const again = makeCtx({ home: ctx.home });
  assert.strictEqual(again.configDir, ctx.configDir);
  const a = app({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: 1000 });
  const T = 10 * 3600 * 1000;
  const at = (c, min) => dr.processPending(c, Object.assign({}, a.deps, { nowMs: T + min * 60 * 1000, maxAgeMs: 0 }));
  assert.strictEqual((await at(ctx, 0)).logged, true);
  assert.strictEqual((await at(again, 5)).quiet, true, 'same reason 5 minutes later: no line');
  assert.strictEqual((await at(again, 11)).logged, true, 'after 10 minutes: one line again');
  const file = path.join(ctx.configDir, '.desktop-deferral.json');
  assertPrivateMode(file);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('proj'), 'no session name in the state folder');
});

test('a reading that moves every tick is no new reason, another cause is (FAB-4800)', async function () {
  const ctx = makeCtx();
  const T = 10 * 3600 * 1000;
  let sec = 0;
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: 1000 });
  const logged = async function (reason) {
    sec += 30;
    const a = app({ busy: reason });
    return (await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T + sec * 1000, maxAgeMs: 0 }))).logged;
  };
  assert.strictEqual(await logged('a Desktop agent session wrote 5s ago'), true);
  assert.strictEqual(await logged('a Desktop agent session wrote 35s ago'), false);
  assert.strictEqual(await logged('Claude Desktop is using 31% CPU (a reply is probably streaming)'), true);
  assert.strictEqual(await logged('Claude Desktop is using 58% CPU (a reply is probably streaming)'), false);
  assert.strictEqual(await logged('Desktop Claude Code session(s) working: session 41 (busy)'), true);
  assert.strictEqual(await logged('Desktop Claude Code session(s) working: session 42 (busy)'), true);
});

test('the quota line that says a switch still waits is written once in 10 minutes (FAB-4800)', function () {
  const ctx = makeCtx();
  const T = 10 * 3600 * 1000;
  const min = 60 * 1000;
  const waits = { state: 'cooldown', target: 'gmail', reason: 'minimum switch interval active' };
  assert.strictEqual(dr.quotaLineAllowed(ctx, waits, T), true);
  assert.strictEqual(dr.quotaLineAllowed(ctx, waits, T + 5 * min), false);
  assert.strictEqual(dr.quotaLineAllowed(ctx, waits, T + 11 * min), true);
  const other = Object.assign({}, waits, { reason: 'Claude Desktop did not quit last time; retrying later' });
  assert.strictEqual(dr.quotaLineAllowed(ctx, other, T + 12 * min), true, 'another reason');
  const asked = { state: 'requested', target: 'gmail' };
  assert.strictEqual(dr.quotaLineAllowed(ctx, asked, T + 13 * min), true);
  assert.strictEqual(dr.quotaLineAllowed(ctx, asked, T + 13 * min), true, 'a new request is always said');
  const still = Object.assign({ pending: true }, asked);
  assert.strictEqual(dr.quotaLineAllowed(ctx, still, T + 14 * min), true);
  assert.strictEqual(dr.quotaLineAllowed(ctx, still, T + 15 * min), false);
});

// ---- the general lock (FAB-4800) ----

const lockFile = (ctx) => path.join(ctx.configDir, '.lock');

for (const mode of [
  { name: 'desktop.agent off, app open', running: true },
  { name: 'desktop.agent off, app closed', running: false },
  { name: 'desktop.agent on, app closed', running: false, agent: true },
  { name: 'desktop.agent on, app open', running: true, agent: true },
  { name: "the app's own quota, app open", running: true, source: dr.DESKTOP_QUOTA_SOURCE },
])
  test('while another keyflip holds the lock nothing is touched, and nothing waits: ' + mode.name, async function () {
    const ctx = makeCtx();
    if (mode.agent) config.set(ctx, 'desktop.agent', true);
    const a = app({ running: mode.running });
    const apply = a.deps.kinds.account;
    let locked = null;
    a.deps.kinds.account = function (c, target) {
      locked = fs.existsSync(lockFile(ctx));
      return apply(c, target);
    };
    dr.request(ctx, { kind: 'account', target: 'gmail', source: mode.source });
    const held = await lock.acquire(ctx.configDir);
    const started = Date.now();
    try {
      const r = await dr.processPending(ctx, a.deps);
      assert.strictEqual(r.state, 'deferred');
      assert.match(r.reason, /another keyflip is at work/);
    } finally {
      held.release();
    }
    // slow() is at most 8, so the bound stays below the 10 s a waiting acquire() takes.
    assert.ok(Date.now() - started < 1000 * slow(), 'it did not wait for the lock');
    assert.deepStrictEqual(a.log, []);
    assert.strictEqual(dr.readPending(ctx).actions[0].target, 'gmail', 'the request stays');

    const done = await dr.processPending(ctx, a.deps);
    assert.strictEqual(done.state, mode.running ? 'restarted' : 'applied');
    assert.strictEqual(locked, true, 'the login is swapped under the lock');
    assert.strictEqual(fs.existsSync(lockFile(ctx)), false, 'and the lock is free again');
  });

for (const source of [undefined, dr.DESKTOP_QUOTA_SOURCE])
  test('two ticks at once restart the app once (FAB-4800): ' + (source || 'follows the CLI'), async function () {
    const ctx = makeCtx();
    const a = app();
    dr.request(ctx, { kind: 'account', target: 'gmail', source: source });
    const both = await Promise.all([dr.processPending(ctx, a.deps), dr.processPending(ctx, a.deps)]);
    assert.deepStrictEqual(both.map((r) => r.state).sort(), ['deferred', 'restarted']);
    assert.strictEqual(a.log.filter((l) => l === 'quit').length, 1);
    assert.strictEqual((await dr.processPending(ctx, a.deps)).state, 'none');
  });

// The agent moves the app from acct-a to acct-b, and the app comes up on `lands`. `log` says for each step whether
// the general lock was held; `look` runs while the agent watches the open app.
function agentApp(ctx, lands, look) {
  const s = { running: true, current: 'acct-a', busy: false, log: [] };
  const step = (name) => s.log.push(name + (fs.existsSync(lockFile(ctx)) ? ' locked' : ' free'));
  s.deps = {
    isRunning: () => s.running,
    quit: async () => {
      step('quit');
      s.running = false;
    },
    open: () => {
      step('open');
      s.running = true;
    },
    notify: async () => {},
    hasDesktopLogin: () => true,
    desktopAccount: () => s.current,
    kinds: {
      account: (c, target) => {
        step('apply ' + target);
        s.current = target === 'acct-b' ? lands : target;
        return { ok: true };
      },
    },
    signedIn: async () => {
      step('look');
      return look ? await look(s) : true;
    },
    sessions: async () =>
      s.busy ? [{ entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'made-up', pid: 1 }] : [],
    gate: false,
    waitMs: 20,
    openWaitMs: 20,
    pollMs: 2,
  };
  dr.request(ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch', source: dr.DESKTOP_QUOTA_SOURCE });
  s.tick = () => dr.processPending(ctx, s.deps);
  return s;
}
const SWITCHED = ['quit locked', 'apply acct-b locked', 'open locked', 'look free'];
const BACK = ['quit locked', 'apply acct-a locked', 'open locked'];

test('the agent quits, swaps, opens and rolls back under the lock, and looks at the open app without it (FAB-4800)', async function () {
  const good = makeCtx();
  const a = agentApp(good, 'acct-b');
  assert.strictEqual((await a.tick()).state, 'restarted');
  assert.deepStrictEqual(a.log, SWITCHED);
  assert.strictEqual(fs.existsSync(lockFile(good)), false);

  const wrong = makeCtx();
  const b = agentApp(wrong, 'acct-x');
  assert.match((await b.tick()).reason, /rolled back to acct-a/);
  assert.deepStrictEqual(b.log, SWITCHED.concat(BACK));
  assert.strictEqual(fs.existsSync(lockFile(wrong)), false);
});

test('a rollback that finds the lock busy is made by the next tick (FAB-4800)', async function () {
  const ctx = makeCtx();
  let held = null;
  const a = agentApp(ctx, 'acct-x', async function () {
    if (!held) held = await lock.acquire(ctx.configDir, { timeoutMs: 0 });
    return true;
  });
  const r = await a.tick();
  assert.deepStrictEqual([r.state, r.reason], ['deferred', 'another keyflip is at work']);
  assert.deepStrictEqual(a.log, SWITCHED);
  held.release();
  assert.match((await a.tick()).reason, /rolled back to acct-a/);
  assert.deepStrictEqual(a.log, SWITCHED.concat(['look free'], BACK));
});

test('an account chosen by hand during the agent flow stays (FAB-4800)', async function () {
  // While the agent looks at the open app: `keyflip acct-c` had waited for the lock and runs now.
  const ctx = makeCtx();
  const a = agentApp(ctx, 'acct-b', async function (s) {
    const l = await lock.acquire(ctx.configDir, { timeoutMs: 0 });
    s.current = 'acct-c';
    desktophold.recordManual(ctx, 'acct-c', { by: 'cli' });
    l.release();
    return false;
  });
  assert.match((await a.tick()).reason, /a person chose acct-c for the desktop/);
  assert.deepStrictEqual([a.current, a.log], ['acct-c', SWITCHED]);
  assert.strictEqual(dr.readPending(ctx), null);

  // While the flow still waits for a working session: Claude is not closed at all.
  const early = makeCtx();
  const b = agentApp(early, 'acct-b');
  b.busy = true;
  assert.strictEqual((await b.tick()).state, 'deferred');
  desktophold.recordManual(early, 'acct-c', { by: 'cli' });
  b.busy = false;
  assert.match((await b.tick()).reason, /a person chose acct-c for the desktop/);
  assert.deepStrictEqual(b.log, []);
});

test('the lock is free again after a restart that threw (FAB-4800)', async function () {
  const ctx = makeCtx();
  const a = app();
  a.deps.quit = () => {
    throw new Error('made up');
  };
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  await assert.rejects(dr.processPending(ctx, a.deps), /made up/);
  assert.strictEqual(fs.existsSync(lockFile(ctx)), false);
});

test('a switch by hand waits for the lock of another keyflip and lets its own go (FAB-4800)', async function () {
  const ctx = makeCtx();
  const a = app({ running: false });
  const held = await lock.acquire(ctx.configDir);
  const said = [];
  let naps = 0;
  const deps = Object.assign({}, a.deps, {
    turnWaitSeconds: 5,
    criticalWaitSeconds: 0,
    slackSeconds: 0,
    onDeferred: (why) => said.push(why),
    sleep: async function () {
      assert.deepStrictEqual(a.log, [], 'nothing is written meanwhile');
      if (++naps === 3) held.release();
    },
  });
  const r = await dr.switchViaAgent(ctx, 'gmail', deps);
  assert.strictEqual(r.state, 'applied');
  assert.deepStrictEqual([naps, said], [3, ['another keyflip is at work']]);
  assert.strictEqual(fs.existsSync(lockFile(ctx)), false);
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
  const other = makeCtx();
  dr.request(other, { kind: 'account', target: 'c', source: 'desktop-quota' });
  assert.strictEqual(dr.readPending(other).actions[0].source, 'desktop-quota');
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

  // After a switch that did not finish the token says b and the cookies do not: the request stays.
  const ctx3 = makeCtx();
  const a3 = app({ busy: 'session working' });
  fs.mkdirSync(path.join(ctx3.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx3.configDir, 'app', '.unfinished-switch'), String(Date.now()));
  dr.request(ctx3, { kind: 'account', target: 'b' });
  const r3 = await dr.processPending(
    ctx3,
    Object.assign({}, a3.deps, { currentCli: () => 'b', desktopAccount: () => 'b' }),
  );
  assert.strictEqual(r3.state, 'deferred');
  assert.ok(dr.readPending(ctx3));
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

  // "Already on it" holds the app there only when a person asked (FAB-4800).
  for (const person of [false, true]) {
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
        person: person,
      }),
    );
    assert.strictEqual(r4.state, 'restarted');
    assert.strictEqual(desktophold.activeHold(ctx4)?.target, person ? 'b' : undefined);
    assert.ok(!a4.log.includes('quit'));
  }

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

test('FAB-5036: open flow at turn_edge defers when a keyflip instance appears, rechecks turn_edge when it ends, and quits once idle', async function () {
  const config = await import('../src/config.js');
  const journal = await import('../src/kfagent/journal.js');

  const ctx = makeCtx();
  config.set(ctx, 'desktop.agent', true);
  const t0 = 1800000000000;
  let running = true;
  let busy = true;
  let instances = [];
  let sessionChecks = 0;
  let quitCalls = 0;
  let recordQuitCalls = 0;
  let appliedTarget = null;
  let currentAccount = 'gmail';

  const gate = {
    tick: async function (c, meta, state) {
      return {
        state: 'clear',
        check: { atRisk: [] },
        gate: Object.assign({ startedAt: null, seen: [], owners: [], blocking: [], waitedMs: 0 }, state || {}, {
          blocking: [],
        }),
      };
    },
    recordQuit: function () {
      recordQuitCalls++;
    },
    mergeOwners: function (a, b) {
      return (a || []).concat(b || []);
    },
    cutOwners: function () {
      return [];
    },
    wake: function () {},
  };

  const makeDeps = function (nowMs) {
    return {
      nowMs: nowMs,
      minSwitchIntervalHours: 0,
      turnWaitSeconds: 600,
      waitMs: 20,
      pollMs: 2,
      ui: null,
      notice: () => ({ status: 'done' }),
      isRunning: () => running,
      quit: () => {
        quitCalls++;
        running = false;
      },
      open: () => {
        running = true;
      },
      notify: async () => {},
      sessions: async () => {
        sessionChecks++;
        return busy ? [{ entrypoint: 'claude-desktop', status: 'busy', pid: process.pid }] : [];
      },
      detect: () => ({ org: null, profile: currentAccount }),
      hasDesktopLogin: () => true,
      kinds: {
        account: (c, target) => {
          appliedTarget = target;
          currentAccount = target;
          return { ok: true };
        },
      },
      gate: gate,
      runningInstances: () => instances,
    };
  };

  dr.request(ctx, { kind: 'account', target: 'work' }, { nowMs: t0 });

  // Tick 1: flow opens and waits at turn_edge while a session is busy.
  const r1 = await dr.processPending(ctx, makeDeps(t0));
  assert.strictEqual(r1.state, 'deferred');
  assert.strictEqual(journal.listOpen(ctx).length, 1);
  assert.strictEqual(journal.listOpen(ctx)[0].step, 'turn_edge');
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(recordQuitCalls, 0);

  // Tick 2: a keyflip instance appears and sessions go idle -> deferred, no quit, no recordQuit, flow stays open.
  instances = [4242];
  busy = false;
  const r2 = await dr.processPending(ctx, makeDeps(t0 + 1000));
  assert.strictEqual(r2.state, 'deferred');
  assert.match(r2.reason, /keyflip Claude instance is running.*4242/);
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(recordQuitCalls, 0);
  assert.strictEqual(journal.listOpen(ctx).length, 1);

  // Tick 3: instance ends while a session is busy -> still no quit, flow goes back to turn_edge.
  instances = [];
  busy = true;
  const checksBeforeRecheck = sessionChecks;
  const r3 = await dr.processPending(ctx, makeDeps(t0 + 2000));
  assert.strictEqual(r3.state, 'deferred');
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(recordQuitCalls, 0);
  assert.strictEqual(journal.listOpen(ctx)[0].step, 'turn_edge');

  // Tick 4: turn_edge is asked again and sees the busy session -> still no quit.
  const r4 = await dr.processPending(ctx, makeDeps(t0 + 3000));
  assert.strictEqual(r4.state, 'deferred');
  assert.ok(sessionChecks > checksBeforeRecheck, 'turn_edge must be queried again after instance ends');
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(recordQuitCalls, 0);

  // Tick 5: sessions go idle -> quit exactly once and switch finishes.
  busy = false;
  const r5 = await dr.processPending(ctx, makeDeps(t0 + 4000));
  assert.strictEqual(r5.state, 'restarted');
  assert.strictEqual(quitCalls, 1);
  assert.strictEqual(recordQuitCalls, 1);
  assert.strictEqual(appliedTarget, 'work');
  assert.strictEqual(journal.listOpen(ctx).length, 0);

  // Also verify gate: false defers identically when a keyflip instance appears on an open flow.
  const ctxNoGate = makeCtx();
  config.set(ctxNoGate, 'desktop.agent', true);
  let ngRunning = true;
  let ngBusy = true;
  let ngInstances = [];
  let ngQuitCalls = 0;
  let ngAccount = 'gmail';
  const ngDeps = function (nowMs) {
    return {
      nowMs: nowMs,
      minSwitchIntervalHours: 0,
      turnWaitSeconds: 600,
      waitMs: 20,
      pollMs: 2,
      ui: null,
      notice: () => ({ status: 'done' }),
      isRunning: () => ngRunning,
      quit: () => {
        ngQuitCalls++;
        ngRunning = false;
      },
      open: () => {
        ngRunning = true;
      },
      notify: async () => {},
      sessions: async () => (ngBusy ? [{ entrypoint: 'claude-desktop', status: 'busy', pid: process.pid }] : []),
      detect: () => ({ org: null, profile: ngAccount }),
      hasDesktopLogin: () => true,
      kinds: {
        account: (c, target) => {
          ngAccount = target;
          return { ok: true };
        },
      },
      gate: false,
      runningInstances: () => ngInstances,
    };
  };
  dr.request(ctxNoGate, { kind: 'account', target: 'work' }, { nowMs: t0 });
  assert.strictEqual((await dr.processPending(ctxNoGate, ngDeps(t0))).state, 'deferred');
  ngInstances = [4243];
  ngBusy = false;
  const ngWait = await dr.processPending(ctxNoGate, ngDeps(t0 + 1000));
  assert.strictEqual(ngWait.state, 'deferred');
  assert.match(ngWait.reason, /keyflip Claude instance is running.*4243/);
  assert.strictEqual(ngQuitCalls, 0);
  assert.strictEqual(journal.listOpen(ctxNoGate).length, 1);

  ngInstances = [];
  assert.strictEqual((await dr.processPending(ctxNoGate, ngDeps(t0 + 2000))).state, 'deferred');
  assert.strictEqual(ngQuitCalls, 0);
  assert.strictEqual((await dr.processPending(ctxNoGate, ngDeps(t0 + 3000))).state, 'restarted');
  assert.strictEqual(ngQuitCalls, 1);
});

test('FAB-5036: instance appearing while switch gate waits holds quit without calling recordQuit', async function () {
  const config = await import('../src/config.js');
  const journal = await import('../src/kfagent/journal.js');

  const ctx = makeCtx();
  config.set(ctx, 'desktop.agent', true);
  const t0 = 1800000000000;
  let running = true;
  let gateBlocking = true;
  let instances = [];
  let quitCalls = 0;
  let recordQuitCalls = 0;
  let wokenOwners = null;
  let currentAccount = 'gmail';
  const order = [];

  const gate = {
    tick: async function (c, meta, state, opts) {
      order.push('gate.tick');
      const nowMs = opts && typeof opts.nowMs === 'number' ? opts.nowMs : t0;
      const prev = state || {};
      const startedAt = typeof prev.startedAt === 'number' ? prev.startedAt : nowMs;
      const owners = [{ owner: 'claude:work', tool: 'claude', jobs: ['j-1'], why: 'waited' }];
      if (gateBlocking) {
        return {
          state: 'wait',
          reason: 'waiting for j-1 (critical: flag)',
          gate: { startedAt: startedAt, seen: ['j-1'], owners: owners, blocking: [{ id: 'j-1' }], waitedMs: 0 },
          check: { atRisk: [] },
        };
      }
      return {
        state: 'clear',
        gate: {
          startedAt: prev.startedAt || null,
          seen: prev.seen || ['j-1'],
          owners: prev.owners && prev.owners.length ? prev.owners : owners,
          blocking: [],
          waitedMs: prev.startedAt ? nowMs - prev.startedAt : 0,
        },
        check: { atRisk: [] },
      };
    },
    recordQuit: function () {
      order.push('gate.recordQuit');
      recordQuitCalls++;
    },
    mergeOwners: function (a, b) {
      return (a || []).concat(b || []);
    },
    cutOwners: function () {
      return [];
    },
    wake: function (c, meta, owners) {
      wokenOwners = owners;
    },
  };

  const makeDeps = function (nowMs) {
    return {
      nowMs: nowMs,
      minSwitchIntervalHours: 0,
      turnWaitSeconds: 600,
      criticalWaitSeconds: 1800,
      waitMs: 20,
      pollMs: 2,
      ui: null,
      notice: () => ({ status: 'done' }),
      isRunning: () => running,
      quit: () => {
        order.push('quit');
        quitCalls++;
        running = false;
      },
      open: () => {
        running = true;
      },
      notify: async () => {},
      sessions: async () => [],
      detect: () => ({ org: null, profile: currentAccount }),
      hasDesktopLogin: () => true,
      kinds: {
        account: (c, target) => {
          currentAccount = target;
          return { ok: true };
        },
      },
      gate: gate,
      runningInstances: () => {
        order.push('runningInstances');
        return instances;
      },
    };
  };

  dr.request(ctx, { kind: 'account', target: 'work' }, { nowMs: t0 });

  // Tick 1: pre-open check sees no instance; gate waits on critical job -> runningInstances not called inside gate wait.
  const r1 = await dr.processPending(ctx, makeDeps(t0));
  assert.strictEqual(r1.state, 'deferred');
  assert.match(r1.reason, /j-1/);
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(recordQuitCalls, 0);
  assert.strictEqual(journal.listOpen(ctx).length, 1);

  // Tick 2: instance appears while gate clears -> check runs AFTER gate.tick and BEFORE recordQuit/quit.
  order.length = 0;
  gateBlocking = false;
  instances = [5151];
  const r2 = await dr.processPending(ctx, makeDeps(t0 + 5000));
  assert.strictEqual(r2.state, 'deferred');
  assert.match(r2.reason, /keyflip Claude instance is running.*5151/);
  assert.deepStrictEqual(order, ['gate.tick', 'runningInstances']);
  assert.strictEqual(recordQuitCalls, 0);
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(journal.listOpen(ctx).length, 1);

  // Tick 3: instance ends -> turn_edge rechecked before quitting, still no recordQuit or quit.
  instances = [];
  const r3 = await dr.processPending(ctx, makeDeps(t0 + 10000));
  assert.strictEqual(r3.state, 'deferred');
  assert.strictEqual(recordQuitCalls, 0);
  assert.strictEqual(quitCalls, 0);

  // Tick 4: sessions still idle -> records quit once, quits once, wakes owners from earlier gate wait.
  const r4 = await dr.processPending(ctx, makeDeps(t0 + 11000));
  assert.strictEqual(r4.state, 'restarted');
  assert.strictEqual(recordQuitCalls, 1);
  assert.strictEqual(quitCalls, 1);
  assert.ok(Array.isArray(wokenOwners) && wokenOwners.some((o) => o.owner === 'claude:work'));
});

test('FAB-5036: flow whose quit step is already done finishes even while a keyflip instance runs', async function () {
  const config = await import('../src/config.js');
  const journal = await import('../src/kfagent/journal.js');
  const t0 = 1800000000000;

  // Before quit: an open flow with a running instance is deferred.
  const ctxBefore = makeCtx();
  config.set(ctxBefore, 'desktop.agent', true);
  const openBefore = journal.open(ctxBefore, { target: 'work', nowMs: t0 });
  journal.advance(ctxBefore, openBefore.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: t0 });
  journal.advance(ctxBefore, openBefore.id, 'notice', { status: 'done', nextStep: 'turn_edge', nowMs: t0 });
  journal.advance(ctxBefore, openBefore.id, 'turn_edge', { status: 'waiting', nextStep: 'turn_edge', nowMs: t0 });
  let beforeQuitCalls = 0;
  const rBefore = await dr.processPending(ctxBefore, {
    nowMs: t0 + 1000,
    minSwitchIntervalHours: 0,
    turnWaitSeconds: 600,
    waitMs: 20,
    pollMs: 2,
    ui: null,
    isRunning: () => true,
    quit: () => {
      beforeQuitCalls++;
    },
    open: () => {},
    notify: async () => {},
    sessions: async () => [],
    detect: () => ({ org: null, profile: 'gmail' }),
    hasDesktopLogin: () => true,
    kinds: { account: () => ({ ok: true }) },
    gate: false,
    runningInstances: () => [6161],
  });
  assert.strictEqual(rBefore.state, 'deferred');
  assert.strictEqual(beforeQuitCalls, 0);

  // After quit is already done (at swap): the same running instance does NOT hold the flow; apply and verify finish.
  const ctxAfter = makeCtx();
  config.set(ctxAfter, 'desktop.agent', true);
  const openAfter = journal.open(ctxAfter, { target: 'work', nowMs: t0 });
  journal.advance(ctxAfter, openAfter.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: t0 });
  journal.advance(ctxAfter, openAfter.id, 'notice', { status: 'done', nextStep: 'turn_edge', nowMs: t0 });
  journal.advance(ctxAfter, openAfter.id, 'turn_edge', { status: 'done', nextStep: 'quit', nowMs: t0 });
  journal.advance(ctxAfter, openAfter.id, 'quit', { status: 'done', nextStep: 'swap', nowMs: t0 });

  let running = false;
  let quitCalls = 0;
  let applyCalls = 0;
  let verifyCalls = 0;
  let currentAccount = 'gmail';
  const rAfter = await dr.processPending(ctxAfter, {
    nowMs: t0 + 1000,
    minSwitchIntervalHours: 0,
    waitMs: 20,
    pollMs: 2,
    ui: null,
    isRunning: () => running,
    quit: () => {
      quitCalls++;
      running = false;
    },
    open: () => {
      running = true;
    },
    notify: async () => {},
    sessions: async () => [],
    detect: () => {
      verifyCalls++;
      return { org: null, profile: currentAccount };
    },
    hasDesktopLogin: () => true,
    kinds: {
      account: (c, target) => {
        applyCalls++;
        currentAccount = target;
        return { ok: true };
      },
    },
    gate: false,
    runningInstances: () => [6161],
  });
  assert.strictEqual(rAfter.state, 'restarted');
  assert.strictEqual(quitCalls, 0);
  assert.strictEqual(applyCalls, 1);
  assert.strictEqual(verifyCalls, 1);
  assert.strictEqual(journal.listOpen(ctxAfter).length, 0);
});

test('FAB-5036: unreadable process list does not hold an open flow', async function () {
  const config = await import('../src/config.js');
  const journal = await import('../src/kfagent/journal.js');
  const t0 = 1800000000000;

  // Contrast: a readable instance list holds an open flow.
  const ctxHeld = makeCtx();
  config.set(ctxHeld, 'desktop.agent', true);
  const openHeld = journal.open(ctxHeld, { target: 'work', nowMs: t0 });
  journal.advance(ctxHeld, openHeld.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: t0 });
  journal.advance(ctxHeld, openHeld.id, 'notice', { status: 'done', nextStep: 'turn_edge', nowMs: t0 });
  journal.advance(ctxHeld, openHeld.id, 'turn_edge', { status: 'waiting', nextStep: 'turn_edge', nowMs: t0 });
  const rHeld = await dr.processPending(ctxHeld, {
    nowMs: t0 + 1000,
    minSwitchIntervalHours: 0,
    waitMs: 20,
    pollMs: 2,
    ui: null,
    isRunning: () => true,
    quit: () => {},
    open: () => {},
    notify: async () => {},
    sessions: async () => [],
    detect: () => ({ org: null, profile: 'gmail' }),
    hasDesktopLogin: () => true,
    kinds: { account: () => ({ ok: true }) },
    gate: false,
    runningInstances: () => [7171],
  });
  assert.strictEqual(rHeld.state, 'deferred');

  // Unreadable via injected runningInstances returning null -> proceeds to restarted.
  const ctxNull = makeCtx();
  config.set(ctxNull, 'desktop.agent', true);
  const openNull = journal.open(ctxNull, { target: 'work', nowMs: t0 });
  journal.advance(ctxNull, openNull.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: t0 });
  journal.advance(ctxNull, openNull.id, 'notice', { status: 'done', nextStep: 'turn_edge', nowMs: t0 });
  journal.advance(ctxNull, openNull.id, 'turn_edge', { status: 'waiting', nextStep: 'turn_edge', nowMs: t0 });
  let nullRunning = true;
  let nullQuitCalls = 0;
  let nullAccount = 'gmail';
  const rNull = await dr.processPending(ctxNull, {
    nowMs: t0 + 1000,
    minSwitchIntervalHours: 0,
    waitMs: 20,
    pollMs: 2,
    ui: null,
    isRunning: () => nullRunning,
    quit: () => {
      nullQuitCalls++;
      nullRunning = false;
    },
    open: () => {
      nullRunning = true;
    },
    notify: async () => {},
    sessions: async () => [],
    detect: () => ({ org: null, profile: nullAccount }),
    hasDesktopLogin: () => true,
    kinds: {
      account: (c, target) => {
        nullAccount = target;
        return { ok: true };
      },
    },
    gate: false,
    runningInstances: () => null,
  });
  assert.strictEqual(rNull.state, 'restarted');
  assert.strictEqual(nullQuitCalls, 1);

  // Unreadable via ps exit 1 on darwin -> desktopProcesses returns null and does not hold the open flow.
  const ctxPs = makeCtx({ platform: 'darwin' });
  ctxPs.instancesBase = '/tmp/fake-keyflip-instances';
  config.set(ctxPs, 'desktop.agent', true);
  const openPs = journal.open(ctxPs, { target: 'work', nowMs: t0 });
  journal.advance(ctxPs, openPs.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: t0 });
  journal.advance(ctxPs, openPs.id, 'notice', { status: 'done', nextStep: 'turn_edge', nowMs: t0 });
  journal.advance(ctxPs, openPs.id, 'turn_edge', { status: 'waiting', nextStep: 'turn_edge', nowMs: t0 });
  let psQuitCalls = 0;
  let psOpened = false;
  let psAccount = 'gmail';
  const saved = process.env.KEYFLIP_TEST_CLAUDE;
  delete process.env.KEYFLIP_TEST_CLAUDE;
  try {
    const rPs = await dr.processPending(ctxPs, {
      nowMs: t0 + 1000,
      minSwitchIntervalHours: 0,
      waitMs: 20,
      pollMs: 2,
      ui: null,
      run: () => {
        if (psOpened) return { code: 0, stdout: ' 101 /Applications/Claude.app/Contents/MacOS/Claude\n' };
        if (psQuitCalls > 0) return { code: 0, stdout: '' };
        return { code: 1, stdout: '' };
      },
      quit: () => {
        psQuitCalls++;
      },
      open: () => {
        psOpened = true;
      },
      notify: async () => {},
      sessions: async () => [],
      detect: () => ({ org: null, profile: psAccount }),
      hasDesktopLogin: () => true,
      kinds: {
        account: (c, target) => {
          psAccount = target;
          return { ok: true };
        },
      },
      gate: false,
    });
    assert.strictEqual(rPs.state, 'restarted');
    assert.strictEqual(psQuitCalls, 1);
  } finally {
    if (saved !== undefined) process.env.KEYFLIP_TEST_CLAUDE = saved;
  }
});

test('a CLOSED app switched by the agent path forgets which account the app was on, too', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'desktop.agent', true);
  const a = app({ running: false });
  dr.writeDesktopAccountCache(ctx, 'yahoo');
  dr.request(ctx, { kind: 'account', target: 'gmail' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'applied');
  assert.strictEqual((dr.readDesktopAccountCache(ctx) || {}).account || null, null);
});
