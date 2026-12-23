// FAB-4800. Before keyflip closes Claude or writes its login it asks once more, under the lock: did a person choose
// another account meanwhile, does Claude run, which sessions are in a turn (src/desktopguard.js). The first test reads
// src and fails on every quit and every write that is not behind that question; the others play the cases that went
// wrong. Made-up accounts; no real app, account or credential is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Linter } from 'eslint';
import * as appauth from '../src/appauth.js';
import * as core from '../src/core.js';
import * as desktophold from '../src/desktophold.js';
import * as dr from '../src/desktoprestart.js';
import * as guard from '../src/desktopguard.js';
import * as handover from '../src/handover.js';
import * as lock from '../src/lock.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as platform from '../src/platform.js';
import * as journal from '../src/kfagent/journal.js';
import * as rehearse from '../src/kfagent/rehearse.js';
import { main } from '../src/cli.js';
import { PassThrough } from 'stream';
import { makeCtx, writeClaude } from './helpers.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- every quit and every write of the login in src ----

// What closes Claude or writes its login. The first three are the real ones, the others the names flows call them by.
const REAL = ['quitClaude', 'applyFromProfile', 'signOutApp'];
const ACTS = REAL.concat(['quit', 'apply', 'applyActions']);
// These close a browser, not Claude (browser.js).
const BROWSER = ['br', 'browser', '_browser'];

const nameOf = (n) => (n && (n.type === 'Identifier' ? n.name : n.property && n.property.name)) || null;
// What a function is called: declared, assigned (`const quit = deps.quit || function`) or a property (`quit: function`).
function functionName(fn) {
  if (fn.id) return fn.id.name;
  let n = fn.parent;
  while (n && (n.type === 'LogicalExpression' || n.type === 'ConditionalExpression')) n = n.parent;
  if (!n) return null;
  if (n.type === 'VariableDeclarator') return nameOf(n.id);
  if (n.type === 'Property') return nameOf(n.key);
  return n.type === 'AssignmentExpression' ? nameOf(n.left) : null;
}
// Is it behind the guard: inside what guarded() is given to do, or in a function whose own calls are looked at here?
// `account` is the action of desktoprestart.KINDS; only applyActions and an `apply` may take it out of there.
function behind(node) {
  for (let n = node; n.parent; n = n.parent) {
    const p = n.parent;
    const args = p.type === 'CallExpression' && nameOf(p.callee) === 'guarded' ? p.arguments : [];
    if (args.length && args[args.length - 1] === n) return true;
    if (/Function/.test(n.type) && ACTS.concat('account').indexOf(functionName(n)) !== -1) return true;
  }
  return false;
}
function sitesOf(code, file) {
  const sites = [];
  const add = (node, what) => sites.push({ at: file + ':' + node.loc.start.line, what: what, ok: behind(node) });
  const rule = {
    create: () => ({
      CallExpression(node) {
        const what = nameOf(node.callee);
        const on = node.callee.type === 'MemberExpression' ? nameOf(node.callee.object) : null;
        if (ACTS.indexOf(what) === -1 || (what === 'quit' && BROWSER.indexOf(on) !== -1)) return;
        if (what === 'apply' && on) return; // share.apply and the like: no login of the app
        add(node, what + '()');
      },
      // A real one under another name would hide its calls.
      Identifier(node) {
        const p = node.parent;
        if (REAL.indexOf(node.name) === -1 || /Import|Export/.test(p.type) || p.type === 'FunctionDeclaration') return;
        const ref = p.type === 'MemberExpression' && p.property === node ? p : node;
        if (ref.parent.type === 'CallExpression' && ref.parent.callee === ref) return;
        sites.push({ at: file + ':' + node.loc.start.line, what: node.name + ' passed on', ok: false });
      },
      // An account action taken out of the table (desktoprestart.KINDS): it writes the login when it is called.
      MemberExpression(node) {
        if (!/desktoprestart/.test(file + code)) return; // another table of the same name
        if (!/^kinds$/i.test(nameOf(node.object) || '') || node.parent.type === 'BinaryExpression') return;
        if (node.computed || nameOf(node) === 'account') add(node, 'kinds.account');
      },
      // A function called guarded() has to ask the guard.
      FunctionDeclaration(node) {
        if (nameOf(node.id) !== 'guarded' || file === 'desktopguard.js') return;
        const text = code.slice(node.range[0], node.range[1]);
        sites.push({ at: file + ':' + node.loc.start.line, what: 'guarded', ok: /_guard\.guarded\(/.test(text) });
      },
      VariableDeclarator(node) {
        if (nameOf(node.id) !== 'guarded') return;
        const text = code.slice(node.range[0], node.range[1]);
        sites.push({ at: file + ':' + node.loc.start.line, what: 'guarded', ok: /_guard\.guarded\(/.test(text) });
      },
    }),
  };
  const errors = new Linter().verify(code, {
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { kf: { rules: { sites: rule } } },
    rules: { 'kf/sites': 'error' },
  });
  const fatal = errors.find((e) => e.fatal);
  if (fatal) throw new Error(file + ': ' + fatal.message);
  return sites;
}

test('every quit of Claude and every write of its login in src is behind the guard', function () {
  const files = fs
    .readdirSync(SRC, { recursive: true })
    .map((f) => String(f).split(path.sep).join('/'))
    .filter((f) => f.endsWith('.js'))
    // Only a file that names one of them has to be read closely.
    .map((f) => ({ name: f, code: fs.readFileSync(path.join(SRC, f), 'utf8') }))
    .filter(
      (f) =>
        /\b(quitClaude|applyFromProfile|signOutApp|applyActions)\b|\bquit(\?\.)?\(/.test(f.code) ||
        (/desktoprestart/.test(f.name + f.code) && /\bkinds\b/i.test(f.code)),
    );
  const sites = files.flatMap((f) => sitesOf(f.code, f.name));
  assert.deepStrictEqual(
    sites.filter((s) => !s.ok).map((s) => s.at + ' ' + s.what),
    [],
    'not behind desktopguard.guarded()',
  );
  // The list itself: a scan that finds nothing would be content with everything.
  const count = (file, what) => sites.filter((s) => s.at.startsWith(file + ':') && s.what === what).length;
  assert.deepStrictEqual(
    {
      flowQuits: count('kfagent/desktopflow.js', 'quit()'),
      flowWrites: count('kfagent/desktopflow.js', 'apply()'),
      followQuit: count('desktoprestart.js', 'quit()'),
      restartWrites: count('desktoprestart.js', 'applyActions()'),
      handover: count('handover.js', 'quit()') + count('handover.js', 'apply()'),
      menu: count('menu.js', 'quitClaude()') + count('menu.js', 'applyFromProfile()'),
      cli: ['quitClaude()', 'applyFromProfile()', 'signOutApp()'].map((w) => count('cli.js', w)).join(),
    },
    { flowQuits: 3, flowWrites: 2, followQuit: 1, restartWrites: 2, handover: 2, menu: 2, cli: '1,1,1' },
  );
});

test('the scan sees a quit and a write outside the guard', function () {
  const bad = (code) => sitesOf(code, 'desktoprestart.js').filter((s) => !s.ok).length;
  assert.strictEqual(bad('async function f() { if (await look()) await quit(); }'), 1);
  assert.strictEqual(bad('function f(o) { return o.quit(); }'), 1);
  assert.strictEqual(bad('const a = () => appauth.applyFromProfile(c, n);'), 1);
  assert.strictEqual(bad('const close = _claudequit.quitClaude; close(c);'), 1);
  assert.strictEqual(bad('function f() { const fn = kinds.account; return fn(c); }'), 1);
  assert.strictEqual(bad('function guarded(o, act) { return act(); }'), 1);
  assert.strictEqual(bad('guarded(quit(), act);'), 1, 'called before the question');
  assert.strictEqual(bad('_guard.guarded(c, o, function () { return quit(); });'), 0);
  assert.strictEqual(bad('const o = { quit: () => _claudequit.quitClaude(c) };'), 0);
});

// ---- the question itself ----

const busy = (id, status) => ({ entrypoint: 'claude-desktop', status: status || 'busy', hostSessionId: id, pid: 1 });

test('the guard answers go, stop or ask', async function (t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  let list = [];
  const ask = (o) =>
    guard.look(ctx, Object.assign({ target: 'acct-b', since: 1000, isRunning: () => true, sessions: () => list }, o));
  const answer = async (o) => (await ask(o)).answer;
  assert.strictEqual(await answer(), 'go');
  assert.strictEqual(await answer({ closed: true }), 'ask', 'Claude runs');
  for (const status of ['busy', 'waiting']) {
    list = [busy('s1', status)];
    assert.strictEqual(await answer(), 'ask', status);
    assert.strictEqual(await answer({ seen: { ids: ['s1'], skipped: 0 } }), 'go', status + ', known');
    assert.strictEqual(await answer({ seen: { ids: ['s2'], skipped: 1 } }), 'ask', status + ', another one is known');
    assert.strictEqual(await answer({ cut: true }), 'go');
    assert.strictEqual(await answer({ isIgnored: () => true }), 'go');
  }
  list = [busy('s1', 'idle'), busy(undefined, 'busy')];
  assert.match((await ask()).reason, /in the middle of a turn \(1 session/);
  const unreadable = { sessions: () => assert.fail('made up') };
  assert.strictEqual(await answer(unreadable), 'ask', 'sessions that cannot be read are not idle');

  list = [];
  desktophold.recordManual(ctx, 'acct-c', { nowMs: 1500, asked: 900 });
  const stop = await ask();
  assert.deepStrictEqual([stop.answer, stop.chosen], ['stop', 'acct-c']);
  assert.match(stop.reason, /a person chose acct-c/);
  assert.strictEqual(await answer({ target: 'acct-c' }), 'go');
  assert.strictEqual(await answer({ target: null }), 'go', 'the login stays: no choice is undone');
  assert.strictEqual(await answer({ target: guard.SIGNED_OUT }), 'stop');
  assert.strictEqual(await answer({ since: 1501 }), 'go', 'an older choice');
  assert.strictEqual(await answer({ since: 1501, automatic: true, nowMs: 2000, minHours: 1 }), 'stop', 'the hold');
  // Two commands of a person: the one given last wins, whenever the other one was done.
  assert.strictEqual(await answer({ asked: 1000 }), 'go');
  assert.strictEqual(await answer({ asked: 800 }), 'stop');
});

// ---- the desktop agent ----

// The agent moves the app from acct-a to acct-b, and it comes up on `lands`. `s.look` runs while the agent watches the
// open app without the lock; `s.work` are the sessions in a turn.
function agent(t, lands) {
  const ctx = makeCtx({ platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const s = { ctx: ctx, running: true, current: 'acct-a', work: [], log: [], look: null, min: 0 };
  const T = Date.now();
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
        s.current = target === 'acct-b' ? lands || target : target;
        return { ok: true };
      },
    },
    signedIn: async () => {
      if (s.look) await s.look();
      return true;
    },
    sessions: async () => s.work,
    ui: null,
    gate: false,
    turnWaitSeconds: 600,
    waitMs: 20,
    openWaitMs: 20,
    pollMs: 2,
  };
  s.ask = (source) =>
    dr.request(ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch', source: source || 'desktop-quota' });
  s.tick = (min) => dr.processPending(ctx, Object.assign(min ? { nowMs: T + min * 60000 } : {}, s.deps));
  s.flow = () => journal.listAll(ctx).pop();
  // As `keyflip agent abort` and `keyflip agent rehearse` call it.
  s.own = (o) =>
    Object.assign(
      {
        isRunning: s.deps.isRunning,
        quit: s.deps.quit,
        open: s.deps.open,
        apply: s.deps.kinds.account,
        detect: () => ({ profile: s.current }),
        sessions: s.deps.sessions,
        notify: s.deps.notify,
        ui: null,
        gate: false,
        waitMs: 20,
        openWaitMs: 20,
        pollMs: 2,
      },
      o,
    );
  // `keyflip <account>` of a person, done while the agent does not hold the lock.
  s.person = async function (name) {
    const l = await lock.acquire(ctx.configDir);
    s.current = name;
    desktophold.recordManual(ctx, name, { by: 'cli' });
    l.release();
  };
  return s;
}
// The flow stands at its verify step: the app is open on `lands`, and the process that looked at it is gone.
async function atVerify(t, lands) {
  const s = agent(t, lands);
  s.look = () => assert.fail('made-up crash');
  s.ask();
  await assert.rejects(s.tick(), /made-up crash/);
  s.look = null;
  assert.strictEqual(s.flow().status, 'open');
  s.log.length = 0;
  return s;
}
const resumeIds = (ctx) => (dr.readResume(ctx).record || { sessions: null }).sessions;

test('abort leaves the account a person chose since the flow began', async function (t) {
  const s = await atVerify(t);
  await nap(3);
  await s.person('acct-c');
  const r = await rehearse.abort(s.ctx, s.own());
  assert.deepStrictEqual([r.ok, r.aborted, r.restored, r.kept], [true, true, null, 'acct-c'], r.reason);
  assert.match(r.reason, /acct-c stays: a person chose it/);
  assert.deepStrictEqual([s.current, s.log], ['acct-c', []], 'Claude is not closed and nothing is written');
  assert.strictEqual(s.flow().result, 'aborted');
});

test('abort sees a choice that was made while it waited for the lock', async function (t) {
  const s = await atVerify(t);
  const held = await lock.acquire(s.ctx.configDir);
  const waiting = rehearse.abort(s.ctx, s.own());
  await nap(200);
  s.current = 'acct-c';
  desktophold.recordManual(s.ctx, 'acct-c', { by: 'cli' });
  held.release();
  assert.strictEqual((await waiting).kept, 'acct-c');
  assert.deepStrictEqual([s.current, s.log], ['acct-c', []]);
});

test('abort does not cut a turn unless the person says so', async function (t) {
  const s = await atVerify(t);
  s.work = [busy('s1', 'waiting')];
  const no = await rehearse.abort(s.ctx, s.own());
  assert.deepStrictEqual([no.ok, no.aborted, no.inTurn], [false, false, true]);
  assert.match(no.reason, /in the middle of a turn/);
  assert.deepStrictEqual([s.log, s.flow().status], [[], 'open']);
  const yes = await rehearse.abort(s.ctx, s.own({ cut: true }));
  assert.strictEqual(yes.restored, 'acct-a', yes.reason);
  assert.deepStrictEqual(s.log, ['quit', 'apply acct-a', 'open']);
  assert.deepStrictEqual(resumeIds(s.ctx), ['s1'], 'what it cut can be resumed');
});

test('rehearse does not cut a turn that began while it waited for the lock', async function (t) {
  const s = agent(t);
  const opts = s.own({
    target: 'acct-b',
    minSwitchIntervalHours: 0,
    hasProfile: () => true,
    readCliIdentity: async () => ({ profile: 'acct-a' }),
    wait: async () => {},
  });
  const held = await lock.acquire(s.ctx.configDir);
  const waiting = rehearse.rehearse(s.ctx, opts);
  await nap(200);
  s.work = [busy('s1')];
  held.release();
  const r = await waiting;
  assert.deepStrictEqual([r.ok, r.flowResult], [false, 'deferred']);
  assert.match(r.reason, /in the middle of a turn \(1 session/, 'the reason is shown');
  assert.deepStrictEqual(s.log, []);
  assert.strictEqual(s.flow().steps.turn_edge.status, 'waiting');
  s.work = [];
  assert.strictEqual((await rehearse.rehearse(s.ctx, opts)).ok, true);
  assert.deepStrictEqual(s.log, ['quit', 'apply acct-b', 'open']);
});

test('a session that asks the person something holds the turn edge like a working one', async function (t) {
  const s = agent(t);
  s.work = [busy('s1', 'waiting')];
  s.ask();
  const r = await s.tick(1);
  assert.deepStrictEqual([r.state, s.log], ['deferred', []]);
  assert.strictEqual((await s.tick(12)).state, 'restarted', 'and not longer');
  assert.deepStrictEqual(resumeIds(s.ctx), ['s1']);
});

test('a way back that had to wait for the lock does not cut a turn, and does not wait for ever', async function (t) {
  const s = agent(t, 'acct-x');
  let held = null;
  s.look = async () => (held = await lock.acquire(s.ctx.configDir, { timeoutMs: 0 }));
  s.ask();
  assert.strictEqual((await s.tick(1)).state, 'deferred');
  held.release();
  s.look = null;
  s.log.length = 0;
  s.work = [busy('s1')];
  const r = await s.tick(2);
  assert.strictEqual(r.state, 'deferred');
  assert.match(r.reason, /the way back waits at the turn edge/);
  assert.strictEqual((await s.tick(11)).state, 'deferred');
  assert.deepStrictEqual(s.log, []);
  assert.match((await s.tick(13)).reason, /rolled back to acct-a/);
  assert.deepStrictEqual(s.log, ['quit', 'apply acct-a', 'open']);
  assert.deepStrictEqual(resumeIds(s.ctx), ['s1']);
});

test('a flow that died after its turn edge looks at the sessions again', async function (t) {
  const s = agent(t);
  s.ask();
  const quit = s.deps.quit;
  s.deps.quit = () => assert.fail('made-up crash');
  await assert.rejects(s.tick(1), /made-up crash/);
  assert.strictEqual(s.flow().steps.turn_edge.status, 'done');
  s.deps.quit = quit;
  s.work = [busy('s1')];
  const r = await s.tick(2);
  assert.strictEqual(r.state, 'deferred');
  assert.match(r.reason, /in the middle of a turn/);
  assert.strictEqual((await s.tick(3)).state, 'deferred', 'it gets the usual wait');
  assert.deepStrictEqual(s.log, []);
  s.work = [];
  assert.strictEqual((await s.tick(4)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['quit', 'apply acct-b', 'open']);
  assert.strictEqual(resumeIds(s.ctx), null, 'nothing was cut');
});

test('a flow that died after the quit does not close a Claude the person opened again and works in', async function (t) {
  const s = agent(t);
  s.work = [busy('first')];
  s.ask();
  assert.strictEqual((await s.tick(1)).state, 'deferred');
  // It dies between the quit and the write.
  s.deps.isRunning = function () {
    const quit = s.flow().steps.quit;
    if (quit && quit.status === 'done') assert.fail('made-up crash');
    return s.running;
  };
  await assert.rejects(s.tick(12), /made-up crash/);
  assert.strictEqual(s.flow().steps.quit.status, 'done');
  s.deps.isRunning = () => s.running;
  s.running = true;
  s.work = [busy('first')]; // resumed by hand: it is in a turn again
  s.log.length = 0;
  const r = await s.tick(13);
  assert.strictEqual(r.state, 'deferred', JSON.stringify(r));
  assert.deepStrictEqual(s.log, []);
  assert.deepStrictEqual(resumeIds(s.ctx), ['first'], 'what the first quit cut is written down');
  s.work = [];
  assert.strictEqual((await s.tick(14)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['quit', 'apply acct-b', 'open']);
});

// ---- the app is closed ----

for (const source of ['desktop-quota', 'follows the CLI'])
  test(`a choice made just before the lock is not overwritten while Claude is closed: ${source}`, async function (t) {
    const s = agent(t);
    s.running = false;
    s.ask(source);
    s.deps.isRunning = function () {
      // The menu switches to acct-c while this pass runs `ps`.
      if (!desktophold.readManual(s.ctx)) {
        s.current = 'acct-c';
        desktophold.recordManual(s.ctx, 'acct-c', { by: 'menu' });
      }
      return false;
    };
    const r = await s.tick();
    assert.deepStrictEqual([r.state, r.dropped], ['none', true]);
    assert.match(r.reason, /a person chose acct-c/);
    assert.deepStrictEqual([s.current, s.log], ['acct-c', []]);
    assert.strictEqual(dr.readPending(s.ctx), null);
  });

test('the restart that follows the CLI looks at the sessions again right before the quit', async function (t) {
  const s = agent(t);
  delete s.deps.sessions;
  s.deps.detector = {
    check: () => (s.work.length ? { busy: true, reason: 'made up', sessions: ['s1'] } : { busy: false }),
  };
  s.deps.notify = async () => void (s.work = [busy('s1')]); // a turn begins while it says that it restarts
  s.ask('follows the CLI');
  const r = await s.tick();
  assert.strictEqual(r.state, 'deferred');
  assert.match(r.reason, /in the middle of a turn/);
  assert.deepStrictEqual(s.log, []);
  assert.strictEqual(dr.readPending(s.ctx).actions[0].target, 'acct-b', 'the request stays');
  assert.strictEqual(resumeIds(s.ctx), null);
});

// ---- the commands of a person ----

async function claude(t, state) {
  const before = process.env.KEYFLIP_TEST_CLAUDE;
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  platform.openClaude('darwin');
  t.after(function () {
    platform.openClaude('darwin');
    if (before === undefined) delete process.env.KEYFLIP_TEST_CLAUDE;
    else process.env.KEYFLIP_TEST_CLAUDE = before;
  });
  if (state === 'closed') await platform.quitClaude('darwin');
}
// Three accounts with a CLI and a desktop login; both are on acct-b.
function accounts(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  ctx.run = () => ({ code: 1, stdout: '', stderr: '' });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  for (const n of ['acct-a', 'acct-c', 'acct-b']) {
    writeClaude(ctx, { oauthAccount: { emailAddress: n + '@example.test' }, userID: 'u-' + n });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'made-up-' + n } }));
    core.addCurrent(ctx, n);
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': 'app-login-' + n }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'sessionKey=MADE-UP');
  }
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'sessionKey=MADE-UP');
  fs.writeFileSync(appauth.configPath(ctx), JSON.stringify({ 'oauth:tokenCacheV2': 'app-login-acct-b' }));
  return ctx;
}
const both = (ctx) => [
  core.currentEmail(ctx).replace('@example.test', ''),
  (JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'))['oauth:tokenCacheV2'] || '').replace('app-login-', ''),
];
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
async function lineMenu(ctx, answers) {
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => ((out += s), true) } });
  input.end(answers.join('\n') + '\n');
  await done;
  return out;
}
async function cli(ctx, argv) {
  const said = [];
  const was = [process.stdout.write, process.stderr.write, process.exitCode];
  process.stderr.write = (s) => said.push(String(s));
  try {
    await main(argv, ctx);
    return { text: said.join(''), code: process.exitCode };
  } finally {
    process.stderr.write = was[1];
    process.exitCode = was[2];
  }
}

test('of two commands that wait for the lock the one given last wins', async function (t) {
  await claude(t, 'closed');
  const later = (ctx) => () => desktophold.recordManual(ctx, 'acct-c', { by: 'menu' });
  const earlier = (ctx) => () => desktophold.recordManual(ctx, 'acct-c', { by: 'menu', asked: Date.now() - 60000 });

  const a = accounts(t);
  const said = await whileHeld(a, () => lineMenu(a, ['1', 'q']), later(a));
  assert.match(said, /a person chose acct-c .*nothing was changed/);
  assert.deepStrictEqual(both(a), ['acct-b', 'acct-b']);
  const b = accounts(t);
  assert.match(await whileHeld(b, () => lineMenu(b, ['1', 'q']), earlier(b)), /Switched to: acct-a/);
  assert.deepStrictEqual(both(b), ['acct-a', 'acct-a']);

  const c = accounts(t);
  const r = await whileHeld(c, () => cli(c, ['acct-a', '--no-verify', '--only', 'cli,app']), later(c));
  assert.match(r.text, /a person chose acct-c .*nothing was changed/);
  assert.deepStrictEqual([both(c), r.code], [['acct-b', 'acct-b'], 1]);

  const d = accounts(t);
  const tool = mcp.TOOLS.find((x) => x.name === 'keyflip_switch');
  const call = () => tool.run(d, { name: 'acct-a', confirm: true }, { desktopAccount: () => 'acct-b' });
  await assert.rejects(whileHeld(d, call, later(d)), /a person chose acct-c .*nothing was changed/);
  assert.deepStrictEqual([both(d), dr.readPending(d)], [['acct-b', 'acct-b'], null]);
});

test('the menu does not close Claude for a turn that began after the yes', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const dir = path.join(ctx.home, '.claude', 'sessions');
  const out = await whileHeld(
    ctx,
    () => lineMenu(ctx, ['1', 'y', 'q']),
    function () {
      fs.mkdirSync(dir, { recursive: true });
      const s = { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'local_made-up', pid: process.pid };
      fs.writeFileSync(path.join(dir, process.pid + '.json'), JSON.stringify(s));
    },
  );
  assert.match(out, /in the middle of a turn \(1 session\(s\)\), so nothing was changed/);
  assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
  assert.deepStrictEqual(both(ctx), ['acct-b', 'acct-b']);
  // Asked again, the yes is for this turn too.
  assert.match(await lineMenu(ctx, ['1', 'y', 'q']), /Switched to: acct-a/);
});

test('a sign-out does not take away the account chosen after it was asked for', async function (t) {
  await claude(t, 'closed');
  const ctx = accounts(t);
  await whileHeld(
    ctx,
    () => cli(ctx, ['logout', '--desktop', '-y']),
    () => desktophold.recordManual(ctx, 'acct-b', { by: 'menu' }),
  );
  assert.ok(JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'))['oauth:tokenCacheV2'], 'still signed in');
  await cli(ctx, ['logout', '--desktop', '-y']);
  assert.strictEqual(
    JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'))['oauth:tokenCacheV2'],
    undefined,
    'asked again it is signed out',
  );
});

test('"already on this account" is a choice: a flow to another account gives way', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const tool = mcp.TOOLS.find((x) => x.name === 'keyflip_switch');
  const call = (surface, on) =>
    tool.run(ctx, { name: 'acct-b', surface: surface, confirm: true }, { desktopAccount: () => on });
  const already = async (surface, on) => !!(await call(surface, on)).alreadyActive;
  assert.strictEqual(await already('cli', 'acct-b'), true);
  assert.strictEqual(await already('all', null), true);
  assert.strictEqual(desktophold.readManual(ctx), null, 'the app was not asked for, or nobody knows where it is');
  for (const surface of ['all', 'app']) {
    fs.rmSync(desktophold.holdPath(ctx), { force: true });
    const flow = journal.open(ctx, { target: 'acct-a' });
    assert.strictEqual(await already(surface, 'acct-b'), true);
    assert.strictEqual(desktophold.movedSince(ctx, 'acct-a', flow.createdAt), 'acct-b', surface);
    journal.close(ctx, flow.id, 'stopped', {});
  }
});

test('handover --close-old leaves the main app open when a turn begins at the last moment', async function (t) {
  const ctx = makeCtx({ platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  let checks = 0;
  const quits = [];
  const r = await handover.handover(
    ctx,
    'acct-b',
    { closeOld: true, waitSeconds: 0 },
    {
      hasLogin: () => true,
      signedIn: () => true,
      instances: { getInstance: () => ({ slug: 'acct-b', running: false }), listInstances: () => [] },
      run: () => ({ code: 0 }),
      mainPids: () => [1],
      detector: { check: () => (++checks > 1 ? { busy: true, reason: 'made up' } : { busy: false }) },
      quit: async () => void quits.push(1),
    },
  );
  assert.strictEqual(r.closeOld.closed, false);
  assert.match(r.closeOld.reason, /in the middle of a turn.*left open/);
  assert.deepStrictEqual(quits, []);
});
