// A desktop switch of the APP alone (`keyflip <acct> --only app`, keyflip_switch surface=app, the
// autoswitch app threshold) always runs through the journaled desktop agent, never through a bare quit.
// Everything is injected: the app's running state, quit/open, notify and the per-action apply. No test
// quits, opens or inspects the real app, and none touches a real credential.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { roomThere, makeCtx, writeClaude } from './helpers.js';
import * as dr from '../src/desktoprestart.js';
import * as core from '../src/core.js';
import * as _mcp from '../src/mcp.js';
import * as _desktopflow from '../src/kfagent/desktopflow.js';
import * as _journal from '../src/kfagent/journal.js';
import * as journal from '../src/kfagent/journal.js';
import * as _log from '../src/log.js';

function readKeyflipLog(ctx) {
  const p = path.join(ctx.configDir, 'logs', 'keyflip.log');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function fakeApp(opts) {
  opts = opts || {};
  const log = [];
  let running = opts.running !== false;
  const deps = {
    isRunning: () => running,
    quit: async () => {
      log.push('quit');
      if (opts.quitResult) return opts.quitResult; // the app stays open
      running = false;
      return { result: 'closed', message: 'Claude closed.' };
    },
    open: () => {
      log.push('open');
      running = true;
    },
    notify: async () => {},
    detector: {
      name: 'fake',
      check: () => (opts.busy ? { busy: true, reason: opts.busy } : { busy: false, reason: 'idle' }),
    },
    kinds: {
      account: (ctx, target) => {
        log.push('apply:' + target + ':' + (running ? 'RUNNING' : 'closed'));
        return { ok: true };
      },
    },
    waitMs: 20,
    pollMs: 2,
    tickMs: 1,
    sleep: async () => {},
    usageFor: roomThere,
  };
  return { log: log, deps: deps };
}

function twoAccounts() {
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
  // b is the active CLI account. Both have a saved desktop login.
  ['a', 'b'].forEach((n) => {
    fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.json'), '{}');
  });
  return ctx;
}

test('a manual app switch runs through the agent even with desktop.agent off, and never moves the CLI', async function () {
  const config = await import('../src/config.js');
  const ctx = twoAccounts();
  assert.strictEqual(config.get(ctx, 'desktop.agent'), false);
  const cliBefore = core.currentEmail(ctx);
  const a = fakeApp();
  const r = await dr.switchViaAgent(ctx, 'a', a.deps);
  assert.strictEqual(r.state, 'restarted');
  assert.deepStrictEqual(a.log, ['quit', 'apply:a:closed', 'open'], 'quit -> swap while closed -> open');
  assert.strictEqual(core.currentEmail(ctx), cliBefore, 'the CLI credential is untouched');
  assert.strictEqual(dr.readPending(ctx), null, 'a finished switch leaves no pending record');
  const jDir = path.join(ctx.configDir, 'agent', 'desktop');
  const files = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'));
  assert.strictEqual(files.length, 1, 'the journal proves the agent ran');
  const j = JSON.parse(fs.readFileSync(path.join(jDir, files[0]), 'utf8'));
  assert.strictEqual(j.result, 'completed');
});

test('the manual request is for the APP: revalidate does not retarget it to the CLI account', function () {
  const ctx = twoAccounts();
  dr.request(ctx, { kind: 'account', target: 'a', reason: 'manual', source: dr.DESKTOP_MANUAL_SOURCE }, { nowMs: 1 });
  const rec = dr.readPending(ctx);
  assert.strictEqual(rec.actions[0].source, 'desktop-manual');
  const kept = dr.revalidate(ctx, rec, { currentCli: () => 'b', hasDesktopLogin: () => true }, 2);
  assert.strictEqual(kept.actions[0].target, 'a');
  // an automatic request does not take the place of the person's (FAB-4800)
  dr.request(ctx, { kind: 'account', target: 'b', reason: 'autoswitch' }, { nowMs: 1 });
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'a');
  // a plain follow-the-CLI request is still retargeted (unchanged behaviour)
  const other = twoAccounts();
  dr.request(other, { kind: 'account', target: 'a', reason: 'autoswitch' }, { nowMs: 1 });
  const follow = dr.revalidate(other, dr.readPending(other), { currentCli: () => 'b', hasDesktopLogin: () => true }, 2);
  assert.strictEqual(follow.actions[0].target, 'b');
});

test('an explicit manual switch is not blocked by the minimum switch interval of a recent one', async function () {
  const ctx = twoAccounts();
  const a1 = fakeApp();
  assert.strictEqual((await dr.switchViaAgent(ctx, 'a', a1.deps)).state, 'restarted');
  await new Promise((r) => setTimeout(r, 3)); // no person gives two commands in one millisecond
  const a2 = fakeApp();
  const again = await dr.switchViaAgent(ctx, 'b', a2.deps);
  assert.strictEqual(again.state, 'restarted', 'urgent manual switch right after another: ' + again.reason);
  assert.ok(a2.log.includes('apply:b:closed'));
});

test('a busy session is waited for, bounded: the request stays pending and nothing is quit', async function () {
  const ctx = twoAccounts();
  const a = fakeApp({ busy: 'a session is working' });
  let clock = 1000;
  const r = await dr.switchViaAgent(
    ctx,
    'a',
    Object.assign({}, a.deps, {
      turnWaitSeconds: 30,
      slackSeconds: 0,
      tickMs: 10000,
      nowMs: Date.now(), // frozen: the bound is the virtual clock below, not a loaded machine's real one
      nowFn: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
  );
  assert.strictEqual(r.state, 'deferred');
  assert.ok(r.waitedMs >= 30000, 'waited up to the bound: ' + r.waitedMs);
  assert.deepStrictEqual(a.log, [], 'nothing was quit or applied while waiting');
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'a', 'the request stays recorded');
});

test('an exhausted app (100% used) gives busy sessions only the short grace, then restarts', async function () {
  const ctx = twoAccounts();
  const T = 10 * 3600 * 1000;
  dr.request(
    ctx,
    {
      kind: 'account',
      target: 'a',
      email: null,
      reason: 'app quota',
      source: dr.DESKTOP_QUOTA_SOURCE,
      from: 'b',
      exhausted: true,
    },
    { nowMs: T },
  );
  const a = fakeApp({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  const deps = Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 600, gate: false });
  const first = await dr.processPending(ctx, deps);
  assert.strictEqual(first.state, 'deferred');
  assert.match(first.reason, /exhausted busy-session grace/);
  assert.deepStrictEqual(a.log, [], 'nothing was quit inside the grace');

  const after = await dr.processPending(
    ctx,
    Object.assign({}, deps, { nowMs: T + 3 * 60 * 1000 + 1000 }), // default grace is 3 minutes
  );
  assert.strictEqual(after.state, 'restarted', 'the grace expired and the restart proceeded');
  assert.ok(a.log.includes('quit'));
  assert.ok(a.log.some((l) => l.startsWith('apply:a:')));
  assert.ok(a.log.includes('open'));
});

test('a session with no status is idle for the resume record, as the detector treats it (FAB-4800)', async function () {
  const ctx = twoAccounts();
  const a = fakeApp();
  const r = await dr.switchViaAgent(
    ctx,
    'a',
    Object.assign({}, a.deps, {
      turnWaitSeconds: 0,
      sessions: async () => [
        { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'busy-1', pid: 1 },
        { entrypoint: 'claude-desktop', hostSessionId: 'nostatus-1', pid: 2 },
        { entrypoint: 'claude-desktop', status: 'idle', hostSessionId: 'idle-1', pid: 3 },
      ],
    }),
  );
  assert.strictEqual(r.state, 'restarted');
  const jDir = path.join(ctx.configDir, 'agent', 'desktop');
  const file = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'))[0];
  const j = JSON.parse(fs.readFileSync(path.join(jDir, file), 'utf8'));
  assert.deepStrictEqual(j.busySessions, ['busy-1'], 'only a set status that is not idle is working');
});

test('a critical-section gate still holds the restart at 100% when the grace has run out', async function () {
  const ctx = twoAccounts();
  const T = 10 * 3600 * 1000;
  dr.request(
    ctx,
    {
      kind: 'account',
      target: 'a',
      email: null,
      reason: 'app quota',
      source: dr.DESKTOP_QUOTA_SOURCE,
      from: 'b',
      exhausted: true,
    },
    { nowMs: T },
  );
  const a = fakeApp();
  const gate = {
    tick: async function () {
      return { state: 'wait', reason: 'a keyflip run job of claude-desktop is in a critical section' };
    },
  };
  const r = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 0, gate: gate }));
  assert.strictEqual(r.state, 'deferred');
  assert.match(r.reason, /critical section/);
  assert.deepStrictEqual(a.log, [], 'the gate stopped the quit even though the account is exhausted');
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'a', 'the request stays pending for the gate');
});

test('exhausted desktop-quota request overrides minimum switch interval in desktop flow and logs override once (FAB-5033)', async function () {
  const ctx = twoAccounts();
  _log.init(ctx.configDir, false);
  try {
    const T = 10 * 3600 * 1000;
    const j = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j.id, 'completed', { nowMs: T - 3600 * 1000 });
    dr.request(
      ctx,
      {
        kind: 'account',
        target: 'a',
        email: null,
        reason: 'app quota',
        source: dr.DESKTOP_QUOTA_SOURCE,
        from: 'b',
        exhausted: true,
      },
      { nowMs: T },
    );
    const a = fakeApp();
    const r = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 0, gate: false }));
    assert.strictEqual(r.state, 'restarted');
    assert.deepStrictEqual(a.log, ['quit', 'apply:a:closed', 'open']);
    assert.strictEqual(dr.readPending(ctx), null);
    const matches =
      readKeyflipLog(ctx).match(/desktop: exhausted account — minimum switch interval overridden for a/g) || [];
    assert.strictEqual(matches.length, 1);
  } finally {
    _log.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('non-exhausted desktop-quota request is still held by minimum switch interval (FAB-5033)', async function () {
  const ctx = twoAccounts();
  _log.init(ctx.configDir, false);
  try {
    const T = 10 * 3600 * 1000;
    const j = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j.id, 'completed', { nowMs: T - 3600 * 1000 });
    dr.request(
      ctx,
      { kind: 'account', target: 'a', email: null, reason: 'app quota', source: dr.DESKTOP_QUOTA_SOURCE, from: 'b' },
      { nowMs: T },
    );
    const a = fakeApp();
    const r = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 0, gate: false }));
    assert.strictEqual(r.state, 'deferred');
    assert.strictEqual(r.reason, 'minimum switch interval active');
    assert.deepStrictEqual(a.log, []);
    assert.ok(dr.readPending(ctx), 'deferred request stays pending on disk');
    assert.ok(!readKeyflipLog(ctx).includes('minimum switch interval overridden'));
  } finally {
    _log.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('exhausted request is still held by a stopped switch hidden behind a newer completed flow (FAB-5033)', async function () {
  const ctx = twoAccounts();
  _log.init(ctx.configDir, false);
  try {
    const T = 10 * 3600 * 1000;
    const j1 = journal.open(ctx, { target: 'a', nowMs: T - 2 * 3600 * 1000 });
    journal.close(ctx, j1.id, 'stopped', { nowMs: T - 2 * 3600 * 1000 });
    const j2 = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j2.id, 'completed', { nowMs: T - 3600 * 1000 });
    dr.request(
      ctx,
      {
        kind: 'account',
        target: 'a',
        email: null,
        reason: 'app quota',
        source: dr.DESKTOP_QUOTA_SOURCE,
        from: 'b',
        exhausted: true,
      },
      { nowMs: T },
    );
    const a = fakeApp();
    const r = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 0, gate: false }));
    assert.strictEqual(r.state, 'deferred');
    assert.strictEqual(r.reason, 'cooldown active after stopped switch for a');
    assert.deepStrictEqual(a.log, []);
    assert.ok(dr.readPending(ctx), 'deferred request stays pending on disk');
    assert.ok(!readKeyflipLog(ctx).includes('minimum switch interval overridden'));
  } finally {
    _log.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('exhausted request is still held by a quit-failed flow hidden behind a newer completed flow (FAB-5033)', async function () {
  const ctx = twoAccounts();
  _log.init(ctx.configDir, false);
  try {
    const T = 10 * 3600 * 1000;
    const j1 = journal.open(ctx, { target: 'a', nowMs: T - 10 * 60 * 1000 });
    journal.close(ctx, j1.id, 'quit-failed', { nowMs: T - 10 * 60 * 1000 });
    const j2 = journal.open(ctx, { target: 'b', nowMs: T - 5 * 60 * 1000 });
    journal.close(ctx, j2.id, 'completed', { nowMs: T - 5 * 60 * 1000 });
    dr.request(
      ctx,
      {
        kind: 'account',
        target: 'a',
        email: null,
        reason: 'app quota',
        source: dr.DESKTOP_QUOTA_SOURCE,
        from: 'b',
        exhausted: true,
      },
      { nowMs: T },
    );
    const a = fakeApp();
    const r = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 0, gate: false }));
    assert.strictEqual(r.state, 'deferred');
    assert.strictEqual(r.reason, 'Claude Desktop did not quit last time; retrying later');
    assert.deepStrictEqual(a.log, []);
    assert.ok(dr.readPending(ctx), 'deferred request stays pending on disk');
    assert.ok(!readKeyflipLog(ctx).includes('minimum switch interval overridden'));
  } finally {
    _log.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('two sequential processPending ticks for an exhausted override restart once and return none on the second (FAB-5033)', async function () {
  const ctx = twoAccounts();
  try {
    const T = 10 * 3600 * 1000;
    const j = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j.id, 'completed', { nowMs: T - 3600 * 1000 });
    dr.request(
      ctx,
      {
        kind: 'account',
        target: 'a',
        email: null,
        reason: 'app quota',
        source: dr.DESKTOP_QUOTA_SOURCE,
        from: 'b',
        exhausted: true,
      },
      { nowMs: T },
    );
    const a = fakeApp();
    const deps = Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 0, gate: false });
    const r1 = await dr.processPending(ctx, deps);
    const r2 = await dr.processPending(ctx, deps);
    assert.strictEqual(r1.state, 'restarted');
    assert.strictEqual(r2.state, 'none');
    assert.deepStrictEqual(a.log, ['quit', 'apply:a:closed', 'open']);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('exhausted interval override logs only once when a busy session defers before completing (FAB-5033)', async function () {
  const ctx = twoAccounts();
  _log.init(ctx.configDir, false);
  try {
    const T = 10 * 3600 * 1000;
    const j = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j.id, 'completed', { nowMs: T - 3600 * 1000 });
    dr.request(
      ctx,
      {
        kind: 'account',
        target: 'a',
        email: null,
        reason: 'app quota',
        source: dr.DESKTOP_QUOTA_SOURCE,
        from: 'b',
        exhausted: true,
      },
      { nowMs: T },
    );
    const a = fakeApp({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
    const r1 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: T, turnWaitSeconds: 600, gate: false }));
    assert.strictEqual(r1.state, 'deferred');
    assert.match(r1.reason, /exhausted busy-session grace/);
    const r2 = await dr.processPending(
      ctx,
      Object.assign({}, a.deps, { nowMs: T + 4 * 60 * 1000, turnWaitSeconds: 600, gate: false }),
    );
    assert.strictEqual(r2.state, 'restarted');
    const matches =
      readKeyflipLog(ctx).match(/desktop: exhausted account — minimum switch interval overridden for a/g) || [];
    assert.strictEqual(matches.length, 1);
  } finally {
    _log.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('Claude stays open (accessibility missing): the reason is the exact message, desktop login untouched', async function () {
  const ctx = twoAccounts();
  const msg =
    'macOS has not given the app the Accessibility permission: System Settings > Privacy & Security > Accessibility';
  const a = fakeApp({ quitResult: { result: 'needs-accessibility', message: msg } });
  const r = await dr.switchViaAgent(ctx, 'a', Object.assign({}, a.deps, { turnWaitSeconds: 0, slackSeconds: 0 }));
  assert.strictEqual(r.state, 'quit-failed');
  assert.match(r.reason, /System Settings > Privacy & Security > Accessibility/);
  assert.ok(!a.log.some((l) => l.startsWith('apply')), 'the desktop login was not touched');
  assert.ok(!a.log.includes('open'));
  // The person was told it failed: the request is dropped, not carried out later behind their back,
  // and no flow is left open to resume straight into another quit.
  assert.strictEqual(dr.readPending(ctx), null, 'the failed manual request is not left pending');
  const journal = await import('../src/kfagent/journal.js');
  assert.strictEqual(journal.listOpen(ctx).length, 0, 'the failed flow is closed');
  assert.strictEqual(journal.listAll(ctx).pop().result, 'quit-failed');
});

test('an automatic switch whose quit failed starts over later: back-off, then a fresh turn-edge check', async function () {
  const ctx = twoAccounts();
  const journal = await import('../src/kfagent/journal.js');
  const flow = await import('../src/kfagent/desktopflow.js');
  dr.request(
    ctx,
    { kind: 'account', target: 'a', reason: 'autoswitch', source: dr.DESKTOP_QUOTA_SOURCE },
    { nowMs: 1 },
  );
  const T = 10 * 3600 * 1000;
  const stuck = fakeApp({ quitResult: { result: 'timeout', message: 'Claude Desktop did not close within 20 s' } });
  const r1 = await dr.processPending(ctx, Object.assign({}, stuck.deps, { nowMs: T, turnWaitSeconds: 0 }));
  assert.strictEqual(r1.state, 'quit-failed');
  assert.strictEqual(journal.listOpen(ctx).length, 0, 'the flow is closed, not left open at quit');
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'a', 'the automatic request stays pending');

  // Within the back-off: no new quit.
  const r2 = await dr.processPending(ctx, Object.assign({}, stuck.deps, { nowMs: T + 60 * 1000, turnWaitSeconds: 0 }));
  assert.strictEqual(r2.state, 'deferred');
  assert.match(r2.reason, /did not quit last time/);
  assert.strictEqual(stuck.log.filter((l) => l === 'quit').length, 1, 'one quit, not one per tick');

  // After the back-off a session has become busy: the new flow waits at the turn edge, it does not quit.
  const busy = fakeApp({ busy: 'a session is working' });
  const later = T + flow.QUIT_RETRY_MS + 1000;
  const r3 = await dr.processPending(ctx, Object.assign({}, busy.deps, { nowMs: later, turnWaitSeconds: 600 }));
  assert.strictEqual(r3.state, 'deferred');
  assert.deepStrictEqual(busy.log, [], 'no quit while the fresh turn-edge check sees a busy session');
});

test('a flow left open at a failed quit (older keyflip) is closed, never resumed straight into a quit', async function () {
  const ctx = twoAccounts();
  const journal = await import('../src/kfagent/journal.js');
  let rec = journal.open(ctx, { target: 'a', nowMs: 1000 });
  ['prepare', 'notice', 'turn_edge'].forEach((s, i) => {
    rec = journal.advance(ctx, rec.id, s, {
      status: 'done',
      nextStep: ['notice', 'turn_edge', 'quit'][i],
      nowMs: 1000,
    });
  });
  journal.advance(ctx, rec.id, 'quit', { status: 'failed', nextStep: 'quit', nowMs: 1000, reason: 'did not quit' });
  const busy = fakeApp({ busy: 'a session is working' });
  const out = await dr.processPending(ctx, Object.assign({}, busy.deps, { nowMs: 5000, turnWaitSeconds: 600 }));
  assert.notStrictEqual(out.state, 'restarted');
  assert.deepStrictEqual(busy.log, [], 'the stale flow did not press on with a quit');
  assert.strictEqual(journal.read(ctx, rec.id).result, 'quit-failed');
});

test('a manual switch never runs under another open flow: it is refused and nothing is quit', async function () {
  const ctx = twoAccounts();
  const journal = await import('../src/kfagent/journal.js');
  journal.open(ctx, { target: 'b', nowMs: Date.now() });
  const a = fakeApp();
  const r = await dr.switchViaAgent(ctx, 'a', a.deps);
  assert.strictEqual(r.state, 'busy');
  assert.match(r.reason, /another desktop switch \(to b\)/);
  assert.match(r.reason, /keyflip agent abort/);
  assert.deepStrictEqual(a.log, []);
  assert.strictEqual(dr.readPending(ctx), null, 'no request was recorded in its name');
});

// ---- MCP keyflip_switch, per surface ------------------------------------------------------------
const sw = () => _mcp.TOOLS.find((x) => x.name === 'keyflip_switch');

test('MCP surface=app with the CLI already on the account is NOT alreadyActive: a manual switch is recorded', async function () {
  const ctx = twoAccounts(); // the CLI is on b
  const r = await sw().run(ctx, { name: 'b', surface: 'app', confirm: true }, { desktopAccount: () => 'a' });
  assert.strictEqual(r.alreadyActive, undefined);
  assert.strictEqual(r.cliSwitched, false);
  assert.match(r.desktopRestart, /pending/);
  const pend = dr.readPending(ctx);
  assert.deepStrictEqual(
    pend.actions.map((x) => [x.target, x.source]),
    [['b', 'desktop-manual']],
  );
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
});

test('MCP: alreadyActive is decided per surface', async function () {
  const ctx = twoAccounts(); // CLI on b
  const onB = { desktopAccount: () => 'b' };
  const onA = { desktopAccount: () => 'a' };
  assert.ok((await sw().run(ctx, { name: 'b', surface: 'app', confirm: true }, onB)).alreadyActive, 'app is on b');
  assert.ok((await sw().run(ctx, { name: 'b', surface: 'cli', confirm: true }, onA)).alreadyActive, 'cli is on b');
  assert.ok((await sw().run(ctx, { name: 'b', confirm: true }, onB)).alreadyActive, 'both on b');
  const split = await sw().run(ctx, { name: 'b', confirm: true }, onA); // default surface: all
  assert.strictEqual(split.alreadyActive, undefined, 'the app is on a, so b is not active everywhere');
  assert.strictEqual(split.cliSwitched, false);
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'b');
  assert.strictEqual(dr.readPending(ctx).actions[0].source, undefined, 'all: follows the CLI as before');
});

test('MCP surface=app needs a saved desktop login and a known surface name', async function () {
  const ctx = twoAccounts();
  fs.rmSync(path.join(ctx.configDir, 'app', 'a.json'));
  await assert.rejects(sw().run(ctx, { name: 'a', surface: 'app', confirm: true }, {}), /no saved desktop-app login/);
  await assert.rejects(sw().run(ctx, { name: 'a', surface: 'browser', confirm: true }, {}), /surface must be/);
  assert.strictEqual(dr.readPending(ctx), null);
});

// ---- the CLI: `--only app` calls the agent, not a bare quit -------------------------------------
function cliHome() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-onlyapp-'));
  const cfg = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(cfg, 'creds'), { recursive: true });
  fs.mkdirSync(path.join(cfg, 'app'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"TB"}}');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'b@x.com' }, userID: 'u2' }),
  );
  ['a', 'b'].forEach((n) => {
    fs.writeFileSync(
      path.join(cfg, n + '.json'),
      JSON.stringify({ name: n, email: n + '@x.com', userID: 'u-' + n, oauthAccount: { emailAddress: n + '@x.com' } }),
    );
    fs.writeFileSync(path.join(cfg, 'creds', n + '.cred'), '{"claudeAiOauth":{"accessToken":"T' + n + '"}}');
  });
  fs.writeFileSync(path.join(cfg, 'app', 'a.json'), '{"oauth:tokenCacheV2":"x"}');
  fs.writeFileSync(path.join(cfg, 'app', 'a.cookies'), 'sessionKey');
  return { home: home, cfg: cfg };
}

test(
  '`keyflip a --only app --restart` runs the desktop agent (journal + step log), not a bare quit',
  { skip: process.platform !== 'darwin' },
  function () {
    const h = cliHome();
    try {
      const r = spawnSync(process.execPath, [BIN, 'a', '--only', 'app', '--restart'], {
        encoding: 'utf8',
        timeout: 180000,
        env: Object.assign({}, process.env, {
          HOME: h.home,
          USERPROFILE: h.home,
          XDG_CONFIG_HOME: path.join(h.home, '.config'),
          KEYFLIP_CONFIG_DIR: h.cfg,
          KEYFLIP_TEST_CLAUDE: 'running', // the app is "open"; quit/open are no-ops that only flip a flag
          KEYFLIP_TEST_OFFLINE: '1',
        }),
      });
      const out = r.stdout + r.stderr;
      assert.ok(!/Quitting Claude\.\.\./.test(out), 'the bare-quit path was not taken: ' + out);
      const jDir = path.join(h.cfg, 'agent', 'desktop');
      const files = fs.existsSync(jDir) ? fs.readdirSync(jDir).filter((f) => f.endsWith('.json')) : [];
      assert.strictEqual(files.length, 1, 'the agent opened a journal: ' + out);
      const j = JSON.parse(fs.readFileSync(path.join(jDir, files[0]), 'utf8'));
      assert.strictEqual(j.target, 'a');
      assert.strictEqual(j.steps.quit.status, 'done', 'the agent quit step ran');
      // The fixture has no desktop config.json, so the swap itself fails: nothing claims success.
      assert.notStrictEqual(r.status, 0);
      assert.ok(!/Switched .*to/.test(out), out);
      const logDir = path.join(h.cfg, 'logs');
      const logText = fs
        .readdirSync(logDir)
        .map((f) => fs.readFileSync(path.join(logDir, f), 'utf8'))
        .join('\n');
      assert.match(logText, /desktop agent: .*prepare/);
      assert.match(logText, /desktop agent: .*quit/);
    } finally {
      fs.rmSync(h.home, { recursive: true, force: true });
    }
  },
);

test(
  '`keyflip a --force` next to an open app: only the CLI is called switched, and why (FAB-4800)',
  { skip: process.platform !== 'darwin' },
  function () {
    const h = cliHome();
    try {
      const r = spawnSync(process.execPath, [BIN, 'a', '--force'], {
        encoding: 'utf8',
        timeout: 180000,
        env: Object.assign({}, process.env, {
          HOME: h.home,
          USERPROFILE: h.home,
          XDG_CONFIG_HOME: path.join(h.home, '.config'),
          KEYFLIP_CONFIG_DIR: h.cfg,
          KEYFLIP_TEST_CLAUDE: 'running',
          KEYFLIP_TEST_OFFLINE: '1',
        }),
      });
      const out = r.stdout + r.stderr;
      assert.match(out, /Switched the CLI to: a@x\.com/, out);
      assert.match(out, /the desktop app was not switched: Claude is open/);
      assert.doesNotMatch(out, /Switched to/);
    } finally {
      fs.rmSync(h.home, { recursive: true, force: true });
    }
  },
);

test(
  '`keyflip a --restart` (both surfaces): a failed quit stops before the CLI moves, no success line',
  { skip: process.platform !== 'darwin' },
  function () {
    const h = cliHome();
    try {
      const before = fs.readFileSync(path.join(h.home, '.claude.json'), 'utf8');
      const r = spawnSync(process.execPath, [BIN, 'a', '--restart'], {
        encoding: 'utf8',
        timeout: 180000,
        env: Object.assign({}, process.env, {
          HOME: h.home,
          USERPROFILE: h.home,
          XDG_CONFIG_HOME: path.join(h.home, '.config'),
          KEYFLIP_CONFIG_DIR: h.cfg,
          KEYFLIP_TEST_CLAUDE: 'running',
          KEYFLIP_TEST_CLAUDE_QUIT: 'needs-accessibility',
          KEYFLIP_TEST_OFFLINE: '1',
        }),
      });
      const out = r.stdout + r.stderr;
      assert.notStrictEqual(r.status, 0, out);
      assert.match(out, /did not close, so nothing was changed/);
      assert.ok(!/Switched .*to/.test(out), out);
      assert.strictEqual(
        fs.readFileSync(path.join(h.home, '.claude.json'), 'utf8'),
        before,
        'the CLI login is unchanged',
      );
    } finally {
      fs.rmSync(h.home, { recursive: true, force: true });
    }
  },
);

test('quit-failed detail carries method, exit/result, dialog/K4 decision, and busy session count across all 3 branches', async function () {
  // Branch 1: quit refused (needs-accessibility)
  const ctx1 = twoAccounts();
  const a1 = fakeApp({
    quitResult: {
      result: 'needs-accessibility',
      method: 'osascript',
      exitCode: 1,
      dialogInspected: true,
      dialogDecision: 'permission:accessibility',
      message: 'macOS Accessibility permission missing',
    },
  });
  const r1 = await dr.switchViaAgent(
    ctx1,
    'a',
    Object.assign({}, a1.deps, {
      turnWaitSeconds: 0,
      slackSeconds: 0,
      sessions: () => [{ entrypoint: 'claude-desktop', status: 'idle', pid: process.pid }],
    }),
  );
  assert.strictEqual(r1.state, 'quit-failed');
  assert.match(r1.reason, /method=osascript, exit=1, dialog=inspected, K4=permission:accessibility, busy=0/);

  // Branch 2: quit timed out with a dialog inspected (K4 decides abort, 2 busy sessions)
  const ctx2 = twoAccounts();
  const a2 = fakeApp({
    quitResult: {
      result: 'timeout',
      method: 'osascript',
      exitCode: 0,
      message: 'Claude Desktop did not close within 20 s',
    },
  });
  const r2 = await dr.switchViaAgent(
    ctx2,
    'a',
    Object.assign({}, a2.deps, {
      turnWaitSeconds: 0,
      slackSeconds: 0,
      sessions: () => [
        { entrypoint: 'claude-desktop', status: 'busy', pid: process.pid },
        { entrypoint: 'claude-desktop', status: 'waiting', pid: process.pid },
      ],
      ui: {
        inspectDialog: async () => ({ window: 1, kind: 'sheet', textFields: 0, buttons: ['Cancel'] }),
        clickButton: async () => {},
      },
      decide: async (point) => (point === 'K4' ? { choice: 'abort', rule: 'test' } : { choice: 'now', rule: 'test' }),
    }),
  );
  assert.strictEqual(r2.state, 'quit-failed');
  assert.match(r2.reason, /method=osascript, exit=0, dialog=inspected, K4=abort, busy=2/);

  // Branch 3: quit timed out without a dialog (inspectDialog -> null, sessions throws -> busy=unknown)
  const ctx3 = twoAccounts();
  const a3 = fakeApp({
    quitResult: { result: 'timeout', method: 'osascript-by-path', exitCode: 0, message: 'timed out' },
  });
  let sessionCall = 0;
  const r3 = await dr.switchViaAgent(
    ctx3,
    'a',
    Object.assign({}, a3.deps, {
      turnWaitSeconds: 0,
      slackSeconds: 0,
      sessions: () => {
        sessionCall++;
        if (sessionCall >= 3) throw new Error('sessions unreadable');
        return [];
      },
      ui: {
        inspectDialog: async () => null,
      },
    }),
  );
  assert.strictEqual(r3.state, 'quit-failed');
  assert.match(r3.reason, /method=osascript-by-path, exit=0, dialog=inspected, K4=no-dialog, busy=unknown/);
});

test('quit-failed sends one owner notice per target per 60-minute episode, and retries if notifier fails', async function () {
  const ctx = twoAccounts();
  const notices = [];
  let failNotify = false;
  const stuck = fakeApp({
    quitResult: {
      result: 'timeout',
      method: 'osascript',
      exitCode: 0,
      message: 'Claude Desktop did not close within 20 s',
    },
  });
  const deps = Object.assign({}, stuck.deps, {
    turnWaitSeconds: 0,
    notify: async (event, msg) => {
      if (failNotify) throw new Error('notify down');
      notices.push({ event, msg });
      return { sent: true };
    },
  });

  const t0 = 1800000000000;
  dr.request(
    ctx,
    { kind: 'account', target: 'a', reason: 'autoswitch', source: dr.DESKTOP_QUOTA_SOURCE },
    { nowMs: t0 },
  );

  // First failure: notifier fails -> cooldown NOT recorded
  failNotify = true;
  const f1 = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: t0 }));
  assert.strictEqual(f1.state, 'quit-failed');
  assert.strictEqual(f1.ownerNotified, false);
  assert.strictEqual(notices.length, 0);

  // Next retry after 31m: notifier succeeds -> 1st owner notice sent
  failNotify = false;
  const t1 = t0 + 31 * 60 * 1000;
  const f2 = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: t1 }));
  assert.strictEqual(f2.state, 'quit-failed');
  assert.strictEqual(f2.ownerNotified, true);
  assert.strictEqual(notices.length, 1);
  assert.match(notices[0].msg, /\ba\b/);
  assert.match(notices[0].msg, /Cmd\+Q/);

  // Two more quit failures inside 60m from t1 -> throttled (still 1 notice total)
  const f3 = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: t1 + 31 * 60 * 1000 }));
  assert.strictEqual(f3.state, 'quit-failed');
  assert.strictEqual(f3.ownerNotified, false);
  assert.strictEqual(notices.length, 1);

  // Past 60m from t1 (+62m) -> 2nd notice sent
  const f4 = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: t1 + 62 * 60 * 1000 }));
  assert.strictEqual(f4.state, 'quit-failed');
  assert.strictEqual(f4.ownerNotified, true);
  assert.strictEqual(notices.length, 2);
});

test('busy session wait (desktopTurnWaitSeconds) returns deferred immediately per tick without blocking watchdog', async function () {
  const ctx = twoAccounts();
  const busy = fakeApp({ busy: 'session working' });
  const t0 = 1800000000000;
  dr.request(
    ctx,
    { kind: 'account', target: 'a', reason: 'autoswitch', source: dr.DESKTOP_QUOTA_SOURCE },
    { nowMs: t0 },
  );
  const r = await dr.processPending(
    ctx,
    Object.assign({}, busy.deps, {
      nowMs: t0,
      turnWaitSeconds: 1200,
    }),
  );
  assert.strictEqual(r.state, 'deferred');
  assert.match(r.reason, /waiting at turn edge/);
});

test('swap-step quit retry failure returns structured quitDetail while keeping journal open and resumable', async function () {
  const ctx = twoAccounts();
  let running = true;
  let quitCalls = 0;
  let nowMs = 1800000000000;
  const res = await _desktopflow.runTick(ctx, {
    target: 'a',
    trigger: 'autoswitch',
    now: () => nowMs,
    turnWaitSeconds: 0,
    waitMs: 10,
    pollMs: 2,
    isRunning: () => running,
    quit: async () => {
      quitCalls += 1;
      if (quitCalls === 1) {
        running = false; // first quit succeeds, so quit step becomes 'done'
        return { result: 'closed', method: 'osascript', exitCode: 0 };
      }
      // Desktop reappeared before swap; retry quit fails
      return { result: 'refused', method: 'osascript', exitCode: 1, message: 'busy' };
    },
    open: async () => ({ ok: true }),
    notify: async () => ({ sent: true }),
    sessions: async () => [],
    detect: () => ({ org: null, profile: 'b' }),
    hasProfile: () => true,
    gate: false,
    apply: async () => ({ ok: true }),
    afterStep: async (stepName) => {
      if (stepName === 'quit') running = true; // simulate app still/again running right before swap
    },
  });
  assert.strictEqual(res.result, 'quit-failed');
  assert.strictEqual(res.step, 'quit');
  assert.match(
    res.reason,
    /^Desktop running before swap \[method=osascript, exit=1, dialog=not-inspected, K4=none, busy=0\]$/,
  );
  assert.ok(res.quitDetail && res.quitDetail.method === 'osascript' && res.quitDetail.exitCode === 1);
  assert.notStrictEqual(res.journal.status, 'closed', 'journal must remain open at swap-step retry');
  assert.strictEqual(res.journal.steps.quit.status, 'done');
  assert.strictEqual(_journal.listOpen(ctx).length, 1);
});
