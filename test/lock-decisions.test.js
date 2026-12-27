// FAB-4800. Two rules for every command that waits for keyflip's general lock:
// (a) what it decides on (is Claude open, which account is live) is read after it holds the lock, and a result other
//     than "switched" is said with its reason;
// (b) the pending desktop request is removed only by the flow that carried out exactly that request.
// The holder of the lock is played by the test itself. No real app, account or credential is touched.
import test from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { PassThrough } from 'stream';
import * as appauth from '../src/appauth.js';
import * as autoswitch from '../src/autoswitch.js';
import * as core from '../src/core.js';
import * as desktophold from '../src/desktophold.js';
import * as dr from '../src/desktoprestart.js';
import * as lock from '../src/lock.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as platform from '../src/platform.js';
import * as journal from '../src/kfagent/journal.js';
import { main } from '../src/cli.js';
import { makeCtx, writeClaude } from './helpers.js';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// Claude, as platform.js sees it in test mode: open or closed, until the test (or the code) changes it.
async function claude(t, state) {
  const before = process.env.KEYFLIP_TEST_CLAUDE;
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  platform.openClaude('darwin');
  t.after(function () {
    process.env.KEYFLIP_TEST_CLAUDE = 'running'; // a second call in one test: its first cleanup has taken it away
    platform.openClaude('darwin');
    if (before === undefined) delete process.env.KEYFLIP_TEST_CLAUDE;
    else process.env.KEYFLIP_TEST_CLAUDE = before;
  });
  if (state === 'closed') await platform.quitClaude('darwin');
}

function goLive(ctx, name) {
  writeClaude(ctx, { oauthAccount: { emailAddress: name + '@example.test' }, userID: 'u-' + name });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'made-up-' + name } }));
}

// acct-a, acct-b and acct-c are saved with a CLI and a desktop login; the CLI and the app are on acct-b.
function accounts(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  ctx.run = () => ({ code: 1, stdout: '', stderr: '' });
  for (const n of ['acct-a', 'acct-c', 'acct-b']) {
    goLive(ctx, n);
    core.addCurrent(ctx, n);
  }
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  for (const n of ['acct-a', 'acct-b', 'acct-c']) {
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': 'app-login-' + n }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'sessionKey=MADE-UP');
  }
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'sessionKey=MADE-UP');
  fs.writeFileSync(appauth.configPath(ctx), JSON.stringify({ 'oauth:tokenCacheV2': 'app-login-acct-b' }));
  return ctx;
}
const cli = (ctx) => core.currentEmail(ctx).replace('@example.test', '');
const app = (ctx) =>
  JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'))['oauth:tokenCacheV2'].replace('app-login-', '');

// Run `command` while another keyflip holds the lock; `meanwhile` is what that one does before it lets go.
async function whileHeld(ctx, command, meanwhile) {
  const held = await lock.acquire(ctx.configDir);
  let running;
  try {
    running = command();
    await nap(300);
    await meanwhile();
  } finally {
    held.release();
  }
  return await running;
}

// ---- (a) the menu ----

async function lineMenu(ctx, answers) {
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => ((out += s), true) } });
  input.end(answers.join('\n') + '\n');
  await done;
  return out;
}
async function keysMenu(ctx, keys) {
  const input = new EventEmitter();
  Object.assign(input, { isTTY: true, setRawMode: () => input, resume: () => {}, pause: () => {} });
  let out = '';
  const done = menu.runMenuKeys(ctx, { input: input, output: { write: (s) => ((out += s), true) } });
  let over = false;
  done.then(() => (over = true));
  for (const k of keys) {
    input.emit('keypress', k, { name: k });
    await nap(20);
  }
  // The menu is back at its list when a switch did not happen: leave it then.
  for (let i = 0; i < 400 && !over; i++) {
    if (!fs.existsSync(path.join(ctx.configDir, '.lock')) && /changed|NOT|Neither|❌/.test(out))
      input.emit('keypress', 'q', { name: 'q' });
    await nap(20);
  }
  await done;
  return out;
}
const lastScreen = (out) => out.split('\x1b[2J').pop();

for (const mode of [
  { name: 'line mode', run: (ctx) => lineMenu(ctx, ['1', 'q']), screen: (s) => s },
  { name: 'keys mode', run: (ctx) => keysMenu(ctx, ['1']), screen: lastScreen },
])
  test(
    'menu, ' + mode.name + ': Claude was opened while the switch waited: nothing is called switched',
    async function (t) {
      await claude(t, 'closed');
      const ctx = accounts(t);
      const out = await whileHeld(
        ctx,
        () => mode.run(ctx),
        () => platform.openClaude('darwin'),
      );
      assert.doesNotMatch(out, /Switched/);
      assert.match(mode.screen(out), /Claude was opened meanwhile, so nothing was changed/);
      assert.deepStrictEqual([cli(ctx), app(ctx)], ['acct-b', 'acct-b']);
      assert.strictEqual(desktophold.activeHold(ctx), null, 'no choice is recorded for a switch that was not made');
    },
  );

for (const mode of [
  { name: 'line mode', run: (ctx, keys) => lineMenu(ctx, keys) },
  { name: 'keys mode', run: (ctx, keys) => keysMenu(ctx, keys) },
]) {
  test('menu, ' + mode.name + ': the switch moves both logins and records the choice', async function (t) {
    await claude(t, 'closed');
    const ctx = accounts(t);
    const out = await mode.run(ctx, ['1']);
    assert.match(out, /✅ Switched to: acct-a@example\.test/);
    assert.deepStrictEqual([cli(ctx), app(ctx)], ['acct-a', 'acct-a']);
    assert.strictEqual(desktophold.activeHold(ctx).target, 'acct-a');
  });

  test('menu, ' + mode.name + ': an open Claude is closed, switched and opened again', async function (t) {
    await claude(t, 'open');
    const ctx = accounts(t);
    const out = await mode.run(ctx, ['1', 'y']);
    assert.match(out, /Quitting Claude[\s\S]*Reopening Claude[\s\S]*✅ Switched to: acct-a/);
    assert.deepStrictEqual([cli(ctx), app(ctx)], ['acct-a', 'acct-a']);
    assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
  });

  test(
    'menu, ' + mode.name + ': an app login that cannot be put in place is said, with its reason',
    async function (t) {
      await claude(t, 'closed');
      const ctx = accounts(t);
      fs.rmSync(appauth.profileCookiesPath(ctx, 'acct-a'));
      const out = await mode.run(ctx, ['1']);
      assert.match(out, /desktop app NOT switched: .*no session cookie/);
      assert.match(out, /✅ Switched the CLI to: acct-a/);
      assert.doesNotMatch(out, /Switched to/);
      assert.deepStrictEqual([cli(ctx), app(ctx)], ['acct-a', 'acct-b']);
    },
  );
}

test('menu: [a] does not save another account than the one it showed', async function (t) {
  const ctx = accounts(t);
  await claude(t, 'closed');
  const out = await whileHeld(
    ctx,
    () => lineMenu(ctx, ['a', 'new-name', 'q']),
    () => goLive(ctx, 'acct-c'),
  );
  assert.match(out, /on acct-c@example\.test now, so nothing was saved/);
  assert.strictEqual(core.resolveProfile(ctx, 'new-name'), null);
});

test('a switch that stops before it moves a login opens the Claude it has closed', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const live = JSON.stringify({ claudeAiOauth: { accessToken: 'made-up-EXAMPLE', refreshToken: 'made-up-EXAMPLE' } });
  ctx.store.setLive(live);
  fs.writeFileSync(path.join(ctx.configDir, 'capture-backups'), 'no folder can be made here');
  t.after(() => (process.exitCode = 0));
  await main(['acct-a', '--restart', '--no-verify'], ctx);
  assert.strictEqual(process.exitCode, 1);
  assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
  assert.deepStrictEqual([cli(ctx), app(ctx), ctx.store.getLive()], ['acct-b', 'acct-b', live]);
});

// ---- (a) MCP ----

const tool = (name) => mcp.TOOLS.find((x) => x.name === name);

test('MCP keyflip_switch looks which account is live after it got the lock', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const r = await whileHeld(
    ctx,
    () => tool('keyflip_switch').run(ctx, { name: 'acct-a', surface: 'cli', confirm: true }, {}),
    () => core.performSwitch(ctx, 'acct-a'),
  );
  assert.deepStrictEqual(r.alreadyActive && r.alreadyActive.name, 'acct-a', JSON.stringify(r));
});

test('MCP keyflip_next goes on from the account that is live after it got the lock', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t); // on acct-b, so the next one is acct-c
  const r = await whileHeld(
    ctx,
    () => tool('keyflip_next').run(ctx, { confirm: true }),
    () => core.performSwitch(ctx, 'acct-c'),
  );
  assert.strictEqual(r.switched.name, 'acct-a');
  assert.strictEqual(cli(ctx), 'acct-a');
});

test('MCP keyflip_consolidate writes nothing when Claude was opened while it waited', async function (t) {
  await claude(t, 'closed');
  const ctx = accounts(t);
  const r = await whileHeld(
    ctx,
    () => tool('keyflip_consolidate').run(ctx, { confirm: true }),
    () => platform.openClaude('darwin'),
  );
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /Claude still running/);
});

test('MCP keyflip_switch records the choice of the person, like the CLI', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const r = await tool('keyflip_switch').run(
    ctx,
    { name: 'acct-c', confirm: true },
    { desktopAccount: () => 'acct-b' },
  );
  assert.match(r.desktopRestart, /^pending/);
  assert.strictEqual(desktophold.activeHold(ctx).target, 'acct-c');
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'acct-c');
});

test('MCP keyflip_switch says it when the desktop switch could not be recorded', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  fs.mkdirSync(path.join(ctx.configDir, dr.PENDING_FILE)); // nothing can be written there
  const r = await tool('keyflip_switch').run(
    ctx,
    { name: 'acct-c', surface: 'app', confirm: true },
    { desktopAccount: () => 'acct-b' },
  );
  assert.match(r.desktopRestart, /^failed: .*the desktop app stays where it is/);
  assert.strictEqual(r.switched, null);
  assert.strictEqual(desktophold.activeHold(ctx), null);
});

// ---- (a) the CLI and autoswitch ----

test('keyflip consolidate syncs nothing, and says so, when Claude was opened while it waited', async function (t) {
  await claude(t, 'closed');
  const ctx = accounts(t);
  const said = [];
  const write = process.stderr.write;
  const exit = process.exitCode;
  process.stderr.write = (s) => said.push(String(s));
  let code;
  try {
    await whileHeld(
      ctx,
      () => main(['consolidate'], ctx),
      () => platform.openClaude('darwin'),
    );
    code = process.exitCode;
  } finally {
    process.stderr.write = write;
    process.exitCode = exit;
  }
  assert.match(said.join(''), /was opened meanwhile, so nothing was synced/);
  assert.strictEqual(code, 1);
});

test('autoswitch does not undo an account chosen while its switch waited for the lock', async function (t) {
  const ctx = accounts(t);
  core.performSwitch(ctx, 'acct-c');
  assert.deepStrictEqual(autoswitch.switchFrom(ctx, 'acct-a', 'acct-b'), { cli: false, overtaken: 'acct-c' });
  assert.strictEqual(cli(ctx), 'acct-c');
  assert.strictEqual(autoswitch.switchFrom(ctx, 'acct-a', 'acct-c').cli, true);
  assert.strictEqual(cli(ctx), 'acct-a');
});

// ---- (b) the pending request ----

// The agent moves the app from acct-a to acct-b; `look` runs while it watches the open app, without the lock.
function agent(ctx, look) {
  const s = { running: true, current: 'acct-a', busy: false, log: [] };
  s.deps = {
    isRunning: () => s.running,
    quit: async () => {
      s.log.push('quit');
      s.running = false;
    },
    open: () => {
      s.log.push('open');
      s.running = true;
    },
    notify: async () => {},
    hasDesktopLogin: () => true,
    desktopAccount: () => s.current,
    kinds: {
      account: (_c, target) => {
        s.log.push('apply ' + target);
        s.current = target;
        return { ok: true };
      },
    },
    signedIn: async () => {
      const l = look;
      look = null; // only the first look
      if (l) await l(s);
      return true;
    },
    sessions: async () =>
      s.busy ? [{ entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'made-up', pid: 1 }] : [],
    ui: null,
    gate: false,
    waitMs: 20,
    openWaitMs: 20,
    pollMs: 2,
    tickMs: 1,
    sleep: async () => {},
  };
  s.tick = () => dr.processPending(ctx, s.deps);
  return s;
}
const toB = { kind: 'account', target: 'acct-b', reason: 'app quota', source: dr.DESKTOP_QUOTA_SOURCE };
const asked = (ctx) => (dr.readPending(ctx) ? dr.readPending(ctx).actions[0].target : null);

for (const surface of ['all', 'app'])
  test('a switch asked by MCP during the agent flow stays and is made: surface ' + surface, async function (t) {
    await claude(t, 'open');
    const ctx = accounts(t);
    let r = null;
    const a = agent(ctx, async function (s) {
      r = await tool('keyflip_switch').run(
        ctx,
        { name: 'acct-c', surface: surface, confirm: true },
        { desktopAccount: () => s.current },
      );
    });
    dr.request(ctx, toB);
    await a.tick();
    assert.match(r.desktopRestart, /^pending/);
    assert.strictEqual(asked(ctx), 'acct-c', 'the flow to acct-b did not remove it');
    const next = await a.tick(); // no waiting for the switch interval: a person asked
    assert.strictEqual(next.state, 'restarted', JSON.stringify(next));
    assert.strictEqual(a.current, 'acct-c');
    assert.strictEqual(asked(ctx), null);
  });

test('an automatic request, or a repeated one, made during the agent flow is not removed by it', async function (t) {
  for (const later of [
    { kind: 'account', target: 'acct-c', reason: 'app quota', source: dr.DESKTOP_QUOTA_SOURCE },
    { kind: 'account', target: 'acct-b', reason: 'manual', source: dr.DESKTOP_MANUAL_SOURCE },
  ]) {
    const ctx = accounts(t);
    const a = agent(ctx, () => dr.request(ctx, later, { nowMs: Date.now() + 5 }));
    dr.request(ctx, toB);
    assert.strictEqual((await a.tick()).state, 'restarted');
    assert.strictEqual(asked(ctx), later.target);
  }
});

test('clearPending compares under the lock: a request that comes in at the last moment stays', function (t) {
  const ctx = accounts(t);
  dr.request(ctx, toB, { nowMs: 1000 });
  const mine = dr.readPending(ctx);
  const file = path.join(ctx.configDir, dr.PENDING_FILE);
  const read = fs.readFileSync;
  let spent = false;
  fs.readFileSync = function (p) {
    const got = read.apply(fs, arguments);
    if (!spent && String(p) === file) {
      spent = true;
      dr.request(ctx, { kind: 'account', target: 'acct-c', reason: 'keyflip_switch' }, { nowMs: 2000 });
    }
    return got;
  };
  try {
    dr.clearPending(ctx, mine);
  } finally {
    fs.readFileSync = read;
  }
  assert.strictEqual(spent, true);
  assert.strictEqual(asked(ctx), 'acct-c');
  assert.strictEqual(dr.clearPending(ctx, dr.readPending(ctx)), true);
  assert.strictEqual(asked(ctx), null);
});

test('an aborted flow takes only its own request with it', function (t) {
  const ctx = accounts(t);
  dr.request(ctx, { kind: 'account', target: 'acct-c', reason: 'keyflip_switch' }, { nowMs: 1000 });
  assert.strictEqual(dr.dropAborted(ctx, 'acct-b', 5000), 'acct-c');
  assert.strictEqual(asked(ctx), 'acct-c');
  assert.strictEqual(dr.dropAborted(ctx, 'acct-c', 500), 'acct-c', 'asked again since the abort began');
  assert.strictEqual(dr.dropAborted(ctx, 'acct-c', 5000), null);
  assert.strictEqual(asked(ctx), null);
});

// ---- `keyflip <account> --only app` next to another flow ----

test('--only app waits while another keyflip looks at the reopened app, then switches', async function (t) {
  const ctx = accounts(t);
  const a = agent(ctx);
  a.current = 'acct-b';
  const flow = journal.open(ctx, { target: 'acct-b' });
  const file = path.join(ctx.configDir, 'agent', 'desktop', flow.id + '.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.watch = { pid: process.ppid, until: Date.now() + 60000 }; // a living process that is not this one
  fs.writeFileSync(file, JSON.stringify(rec));
  const said = [];
  let naps = 0;
  a.deps.sleep = async function () {
    if (++naps === 3) journal.close(ctx, flow.id, 'completed', {});
  };
  a.deps.onDeferred = (why) => said.push(why);
  const r = await dr.switchViaAgent(ctx, 'acct-c', a.deps);
  assert.strictEqual(r.state, 'restarted', JSON.stringify(r));
  assert.strictEqual(a.current, 'acct-c');
  assert.deepStrictEqual(said, ['another keyflip is finishing a switch of the desktop app to acct-b']);
});

test('--only app is not stopped by an older choice: flow to B, then a switch to C, then B again', async function (t) {
  const ctx = accounts(t);
  const a = agent(ctx);
  dr.request(ctx, toB);
  a.busy = true;
  assert.strictEqual((await a.tick()).state, 'deferred');
  a.busy = false;
  await nap(5);
  desktophold.recordManual(ctx, 'acct-c', { by: 'cli' });
  a.current = 'acct-c';
  await nap(5);
  const r = await dr.switchViaAgent(ctx, 'acct-b', a.deps);
  assert.strictEqual(r.state, 'restarted', JSON.stringify(r));
  assert.deepStrictEqual([a.current, a.log], ['acct-b', ['quit', 'apply acct-b', 'open']]);
});
