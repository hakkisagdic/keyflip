// FAB-4800. Before keyflip closes Claude or writes its login it asks once more, under the lock: did a person choose
// another account meanwhile, does Claude run, which sessions are in a turn (src/desktopguard.js). The first test reads
// src and fails on every quit and every write that is not behind that question; the others play the cases that went
// wrong. Made-up accounts; no real app, account or credential is touched.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { Linter } from 'eslint';
import * as appauth from '../src/appauth.js';
import * as backup from '../src/backup.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as desktophold from '../src/desktophold.js';
import * as dr from '../src/desktoprestart.js';
import * as guard from '../src/desktopguard.js';
import * as fleet from '../src/fleet.js';
import * as forceafter from '../src/forceafter.js';
import * as handover from '../src/handover.js';
import * as instances from '../src/instances.js';
import * as lock from '../src/lock.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as platform from '../src/platform.js';
import * as profiles from '../src/profiles.js';
import * as runner from '../src/runner.js';
import * as vcs from '../src/vcs.js';
import * as journal from '../src/kfagent/journal.js';
import * as rehearse from '../src/kfagent/rehearse.js';
import { main } from '../src/cli.js';
import { PassThrough } from 'stream';
import { roomThere, makeCtx, writeClaude } from './helpers.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// This file ends, whatever hangs: a command that still waits for a lock, a job or an answer after its test has failed
// would go on writing for up to half an hour. The children are killed with it.
const children = [];
process.once('exit', () => children.forEach((c) => c.kill('SIGKILL')));
const FILE_MS = 240000;
setTimeout(function () {
  console.error('test/desktop-guard.test.js still runs after ' + FILE_MS / 1000 + ' s: stopped');
  process.exit(1);
}, FILE_MS).unref();
// `p`, or a failure when it is not there after `ms`.
function within(p, ms, what) {
  let timer;
  const late = new Promise(function (_r, reject) {
    timer = setTimeout(() => reject(new Error('still not over after ' + ms / 1000 + ' s: ' + what)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
const COMMAND_MS = 60000;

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
// What asks the guard and then runs its last argument. instanceEnd (desktoprestart.js) has a test of its own below.
const GUARDS = ['guarded', 'instanceEnd'];
// Is it behind the guard: inside what guarded() is given to do, or in a function whose own calls are looked at here?
// `account` is the action of desktoprestart.KINDS; only applyActions and an `apply` may take it out of there.
function behind(node) {
  for (let n = node; n.parent; n = n.parent) {
    const p = n.parent;
    const args = p.type === 'CallExpression' && GUARDS.indexOf(nameOf(p.callee)) !== -1 ? p.arguments : [];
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
      menu: count('menu.js', 'quitClaude()') + count('menu.js', 'kinds.account'),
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
  assert.strictEqual(bad('function f() { return desktoprestart.KINDS.account(c, n, {}); }'), 1); // as the menu asks for it
  assert.strictEqual(bad('guard.guarded(c, {}, function () { return desktoprestart.KINDS.account(c, n, {}); })'), 0);
  assert.strictEqual(bad('function guarded(o, act) { return act(); }'), 1);
  assert.strictEqual(bad('guarded(quit(), act);'), 1, 'called before the question');
  assert.strictEqual(bad('_guard.guarded(c, o, function () { return quit(); });'), 0);
  assert.strictEqual(bad('const o = { quit: () => _claudequit.quitClaude(c) };'), 0);
});

// ---- every signal in src, and the lock around what the guard lets through ----

// What gives a function it is handed to run the lock, and what takes the lock for the rest of a function.
const UNDER = ['withLock', 'underLock'];
const TAKES = ['acquire', 'take'];
const isFn = (n) => /Function/.test(n.type);
function treeOf(code, file) {
  const linter = new Linter();
  const errors = linter.verify(code, { linterOptions: { reportUnusedDisableDirectives: 'off' } });
  const fatal = errors.find((e) => e.fatal);
  if (fatal) throw new Error(file + ': ' + fatal.message);
  const nodes = [];
  const walk = function (n, parent) {
    if (!n || typeof n.type !== 'string') return;
    n.parent = parent;
    nodes.push(n);
    for (const k of linter.getSourceCode().visitorKeys[n.type] || []) [].concat(n[k]).forEach((c) => walk(c, n));
  };
  walk(linter.getSourceCode().ast, null);
  return nodes;
}
// Does the code at `node` run while its flow holds the lock? Either it is in what withLock/underLock is given to run, or
// the lock was taken before it in a function around it, or every call of the function it is in runs under the lock.
function underLock(nodes, node, seen) {
  seen = seen || [];
  for (let n = node; n.parent; n = n.parent) {
    const p = n.parent;
    if (p.type === 'CallExpression' && p.arguments.indexOf(n) !== -1 && UNDER.indexOf(nameOf(p.callee)) !== -1)
      return true;
    if (!isFn(n)) continue;
    const taken = nodes.some(
      (c) =>
        c.type === 'CallExpression' &&
        TAKES.indexOf(nameOf(c.callee)) !== -1 &&
        c.range[0] > n.range[0] &&
        c.range[1] < node.range[0],
    );
    if (taken) return true;
    const name = functionName(n);
    if (!name) continue;
    if (seen.indexOf(name) !== -1) return true; // it calls itself: its other callers decide
    const calls = nodes.filter((c) => c.type === 'CallExpression' && nameOf(c.callee) === name);
    if (calls.length) return calls.every((c) => underLock(nodes, c, seen.concat(name)));
  }
  return false;
}
// The acts behind guarded(): a quit, a write of the login or a signal. A function named after an act is looked at where
// it is called.
function actsOf(code, file) {
  const nodes = treeOf(code, file);
  const acts = ACTS.concat('quitClaudeApp');
  return nodes
    .filter(function (n) {
      if (n.type !== 'CallExpression') return false;
      const what = nameOf(n.callee);
      const on = n.callee.type === 'MemberExpression' ? nameOf(n.callee.object) : null;
      if (what === 'apply' ? on : what === 'quit' && BROWSER.indexOf(on) !== -1) return false;
      if (acts.indexOf(what) === -1 && !(on === 'process' && what === 'kill' && behind(n))) return false;
      for (let p = n.parent; p; p = p.parent)
        if (isFn(p) && acts.concat('account').indexOf(functionName(p)) !== -1) return false;
      return true;
    })
    .map((n) => ({ at: file + ':' + n.loc.start.line, ok: underLock(nodes, n) }));
}
// Every call that signals a process; `kill(pid, 0)` only asks whether it lives.
function signalsOf(code, file) {
  return treeOf(code, file)
    .filter(function (n) {
      if (n.type !== 'CallExpression' || !/^(kill|signalPid$)/.test(nameOf(n.callee) || '')) return false;
      return !n.arguments.some((a, i) => i > 0 && a.type === 'Literal' && a.value === 0);
    })
    .map((n) => ({ at: file + ':' + n.loc.start.line, ok: behind(n) }));
}
const sources = () =>
  fs
    .readdirSync(SRC, { recursive: true })
    .map((f) => String(f).split(path.sep).join('/'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => ({ name: f, code: fs.readFileSync(path.join(SRC, f), 'utf8') }));

// Who may signal without the guard, and whom. A new signal has to be added here, with the process it ends.
const SIGNALS = {
  'agyusage.js': [3, 'the agy it started'],
  'appauth.js': [1, 'itself, after a Ctrl+C that came while it saved a login'],
  'autoswitch.js': [7, 'the command it runs and starts again'],
  'convindex.js': [2, 'the command it started'],
  'exec.js': [4, 'the command it started'],
  // stopSessions, which only cut() calls: the next test but one looks at every cut().
  'forceafter.js': [2, 'the sessions that --force-after may cut, and itself (Ctrl+C at its question)'],
  'fosurface.js': [2, 'the command it started'],
  // `keyflip instance launch` and `instance kill` end the clones the person named, also in a turn. Both callers, cli.js
  // and mcp.js, run them in instanceEnd().
  'instances.js': [4, 'instance launch and kill'],
  'keyflipd.js': [4, 'its own children'],
  'kiroexec.js': [1, 'the command it started'],
  'mcp.js': [4, 'its own children and itself'],
  'mcpstale.js': [6, 'the MCP server it started to ask it'],
  'pools.js': [1, 'the command it started'],
  'provusage.js': [1, 'the usage command it started'],
  'proxy.js': [1, "keyflip's own proxy"],
  'proxyroutes.js': [1, 'the command it started'],
  'runner.js': [2, 'the process group of a keyflip job'],
  'runnercli.js': [1, 'the command it started'],
};

test('a signal in src is behind the guard, or goes to a process that is no Claude session', function () {
  const found = {};
  let guarded = 0;
  sources()
    .filter((f) => /\bkill|signalPid/.test(f.code))
    .flatMap((f) => signalsOf(f.code, f.name))
    .forEach(function (s) {
      const file = s.at.split(':')[0];
      if (s.ok) guarded++;
      else found[file] = (found[file] || []).concat(s.at);
    });
  assert.strictEqual(guarded, 3, 'logout --close and reset --logout; instance kill in cli.js and in mcp.js');
  const expected = Object.fromEntries(Object.entries(SIGNALS).map(([f, [n]]) => [f, n]));
  assert.deepStrictEqual(
    Object.fromEntries(Object.entries(found).map(([f, list]) => [f, list.length])),
    expected,
    JSON.stringify(found),
  );
  // The pids of Claude's sessions are signalled in one place; the others only show or count them.
  const lists = sources().filter((f) => /\bclaudeInstances\(/.test(f.code) && f.name !== 'platform.js');
  assert.deepStrictEqual(lists.map((f) => f.name).sort(), ['cli.js', 'core.js']);
});

test('what the guard lets through runs under the lock', function () {
  const acts = sources()
    .filter((f) => /\b(quitClaude|applyFromProfile|signOutApp|applyActions)\b/.test(f.code))
    .filter((f) => f.name !== 'platform.js' && f.name !== 'claudequit.js' && f.name !== 'appauth.js')
    .flatMap((f) => actsOf(f.code, f.name));
  assert.deepStrictEqual(
    acts.filter((s) => !s.ok).map((s) => s.at),
    [],
    'the lock is not held there',
  );
  assert.ok(acts.length >= 15, 'the scan finds them: ' + acts.length);
});

// The places that may cut a working session: forceafter.cut(), and the functions that only pass on what it said. A call
// inside one of those is looked at where it is called. keptOpen() asks cut() without a permission: it signals nothing.
const CUTS = ['cutAgents', 'mayCut'];
function cutsOf(code, file) {
  const nodes = treeOf(code, file);
  return nodes
    .filter(function (n) {
      if (n.type !== 'CallExpression') return false;
      const on = n.callee.type === 'MemberExpression' ? nameOf(n.callee.object) : null;
      if (CUTS.indexOf(nameOf(n.callee)) === -1 && !(on === '_forceafter' && nameOf(n.callee) === 'cut')) return false;
      for (let p = n.parent; p; p = p.parent)
        if (isFn(p) && CUTS.concat('keptOpen').indexOf(functionName(p)) !== -1) return false;
      return true;
    })
    .map((n) => ({ at: file + ':' + n.loc.start.line, ok: behind(n) && underLock(nodes, n) }));
}

test('what --force-after cuts, and what an instance command ends, is behind the guard and under the lock', function () {
  const cuts = sources()
    .filter((f) => f.name !== 'forceafter.js' && /_forceafter\.cut\(/.test(f.code))
    .flatMap((f) => cutsOf(f.code, f.name));
  assert.deepStrictEqual(
    cuts.filter((s) => !s.ok).map((s) => s.at),
    [],
  );
  assert.deepStrictEqual(cuts.map((s) => s.at.split(':')[0]).sort(), [
    'cli.js',
    'kfagent/desktopflow.js',
    'kfagent/desktopflow.js',
    'kfagent/desktopflow.js',
  ]);
  const code = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
  const end = /async function instanceEnd\([\s\S]*?\n}\n/.exec(code('desktoprestart.js'))[0];
  assert.match(end, /_lock\.acquire\([\s\S]*_guard\.guarded\([\s\S]*keptOpen\([\s\S]*act\(\)[\s\S]*release\(\)/);
  for (const f of ['cli.js', 'mcp.js'])
    assert.match(code(f), /end: function \(act\) {\s*return _desktoprestart\.instanceEnd\(ctx, tool, act\);/, f);
  const free = (c) => cutsOf(c, 'x.js').filter((s) => !s.ok).length;
  const cut = '_forceafter.cut(c, f, s, r)';
  assert.strictEqual(free('async function f() { const l = await lock.acquire(d); await ' + cut + '; }'), 1);
  assert.strictEqual(free('function f() { _guard.guarded(c, o, () => ' + cut + '); }'), 1);
  assert.strictEqual(free('withLock(c, function () { _guard.guarded(c, o, () => ' + cut + '); });'), 0);
});

test('the scan sees a signal outside the guard and an act without the lock', function () {
  const signal = (code) => signalsOf(code, 'x.js').filter((s) => !s.ok).length;
  assert.strictEqual(signal('list.forEach(function (i) { process.kill(i.pid, "SIGTERM"); });'), 1);
  assert.strictEqual(signal('process.kill(pid, 0);'), 0, 'a question, no signal');
  assert.strictEqual(signal('_guard.guarded(c, o, function () { process.kill(p, "SIGTERM"); });'), 0);
  const free = (code) => actsOf(code, 'x.js').filter((s) => !s.ok).length;
  const act = '_guard.guarded(c, o, function () { return quitClaude(c); });';
  assert.strictEqual(free('async function f() { ' + act + ' }'), 1);
  assert.strictEqual(free('async function f() { ' + act + ' const l = await lock.acquire(d); }'), 1, 'taken too late');
  assert.strictEqual(free('async function f() { const l = await lock.acquire(d); ' + act + ' }'), 0);
  assert.strictEqual(free('function f() { ' + act + ' } withLock(c, function () { return f(); });'), 0);
  assert.strictEqual(free('function f() { ' + act + ' } withLock(c, function () { return f(); }); f();'), 1);
  assert.strictEqual(free('withLock(c, function () { _guard.guarded(c, o, () => process.kill(p, "SIGTERM")); });'), 0);
  assert.strictEqual(free('function f() { _guard.guarded(c, o, () => process.kill(p, "SIGTERM")); }'), 1);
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
    usageFor: roomThere,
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
    process.env.KEYFLIP_TEST_CLAUDE = 'running'; // a second call in one test: its first cleanup has taken it away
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
  return await within(running, COMMAND_MS, 'the command that waited for the lock');
}
async function lineMenu(ctx, answers) {
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => ((out += s), true) } });
  input.end(answers.join('\n') + '\n');
  await within(done, COMMAND_MS, 'the menu');
  return out;
}
// text: all it said; out: what went to stdout.
async function cli(ctx, argv, onText) {
  const said = [];
  const out = [];
  const was = [process.stdout.write, process.stderr.write, process.exitCode];
  const take = (stream, own, lists) =>
    function (c, enc, cb) {
      if (typeof c !== 'string') return own.call(stream, c, enc, cb); // the reports of the test runner
      lists.forEach((l) => l.push(c));
      if (onText) onText(c, said.join(''));
      const done = typeof enc === 'function' ? enc : cb;
      if (done) done();
      return true;
    };
  process.stdout.write = take(process.stdout, was[0], [said, out]);
  process.stderr.write = take(process.stderr, was[1], [said]);
  process.exitCode = undefined;
  try {
    // Also when it waits for an answer that nobody gives: person() types only after a question it knows.
    await within(main(argv, ctx), COMMAND_MS, 'keyflip ' + argv.join(' '));
    return { text: said.join(''), out: out.join(''), code: process.exitCode };
  } finally {
    process.stdout.write = was[0];
    process.stderr.write = was[1];
    process.exitCode = was[2];
  }
}
// The same with a person at the terminal, who answers each [y/N], or what `asks(text)` takes for a question, with what
// `answer` (all it said so far) returns.
async function person(ctx, argv, answer, asks) {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: function () {} });
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  let wrong = null;
  try {
    const r = await cli(ctx, argv, async function (s, all) {
      if (asks ? !asks(s) : !/\[y\/N\] $/.test(s)) return;
      let a = 'n';
      try {
        a = await answer(all);
      } catch (e) {
        wrong = e;
      }
      setImmediate(() => input.write(a + '\n'));
    });
    if (wrong) throw wrong;
    return r;
  } finally {
    Object.defineProperty(process, 'stdin', stdin);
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

test('no command closes Claude for a saved login without a session cookie', async function (t) {
  await claude(t, 'open');
  const clone = ['--only', 'app', '--instance', 'claude/x'];
  for (const only of [[], ['--only', 'cli,app'], ['--only', 'app'], clone]) {
    const ctx = accounts(t);
    ctx.instancesBase = path.join(ctx.home, 'instances');
    fs.mkdirSync(path.join(ctx.instancesBase, 'claude', 'x'), { recursive: true });
    fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-a'), 'no login here');
    const r = await cli(ctx, ['acct-a', '--no-verify', '--restart', '--no-browser'].concat(only));
    assert.match(r.text, /has no session cookie/, only.join(' '));
    assert.doesNotMatch(r.text, /Quitting Claude|Reopening/, only.join(' '));
    assert.deepStrictEqual([both(ctx), r.code], [['acct-b', 'acct-b'], 1], only.join(' '));
  }
});

test('the command tells where the copy of a login is that was saved to no account', async function (t) {
  await claude(t, 'closed');
  for (const only of ['cli,app', 'app']) {
    const ctx = accounts(t);
    // The app is on an organization that no saved account has.
    ctx.safeStoragePassword = 'made up';
    const key = crypto.pbkdf2Sync('made up', 'saltysalt', 1003, 16, 'sha1');
    const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    const org = 'dddddddd-4444-4444-8444-444444444444';
    const token = Buffer.concat([Buffer.from('v10'), c.update(JSON.stringify({ org: org })), c.final()]).toString(
      'base64',
    );
    fs.writeFileSync(
      appauth.configPath(ctx),
      JSON.stringify({ 'oauth:tokenCacheV2': token, ['dxt:allowlistLastUpdated:' + org]: '2026-07-03T00:00:00.000Z' }),
    );
    const r = await cli(ctx, ['acct-a', '--no-verify', '--only', only]);
    assert.match(r.text, /saved to no account. A copy of it is in .*\.unknown/, only);
    const dir = path.join(ctx.configDir, 'kept-logins', '.unknown', 'app');
    const kept = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0], 'app.json'), 'utf8');
    assert.deepStrictEqual([JSON.parse(kept)['oauth:tokenCacheV2'], both(ctx)[1]], [token, 'acct-a'], only);
  }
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

test('"already on this account" is no choice when an MCP agent asks, and the answer says so', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const tool = mcp.TOOLS.find((x) => x.name === 'keyflip_switch');
  const call = (surface, on) =>
    tool.run(ctx, { name: 'acct-b', surface: surface, confirm: true }, { desktopAccount: () => on });
  for (const [surface, on, said] of [
    ['cli', 'acct-b', undefined],
    ['all', null, /./],
    ['all', 'acct-b', /not recorded as the choice of the user/],
    ['app', 'acct-b', /not recorded as the choice of the user/],
  ]) {
    const r = await call(surface, on);
    assert.ok(r.alreadyActive, surface);
    if (said) assert.match(r.desktopApp, said);
    else assert.strictEqual(r.desktopApp, undefined);
    assert.strictEqual(desktophold.readManual(ctx), null, 'an agent that asks every hour would hold the app for ever');
  }
  // The token is there, the cookies are of another account: an app like that is on neither.
  fs.writeFileSync(path.join(ctx.configDir, 'app', '.unfinished-switch'), String(Date.now()));
  assert.strictEqual(dr.appSurface(ctx, 'acct-b', { desktopAccount: () => 'acct-b' }).on, false);
});

// ---- what ends a session: first the lock, then the guard, then the pids ----

// Harmless children of this test that stand for the sessions of the person, with the files Claude writes for them.
function sessions(t, ctx) {
  const dir = path.join(ctx.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return function (entrypoint, status) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    children.push(child);
    t.after(() => child.kill('SIGKILL'));
    const ended = new Promise((r) => child.once('exit', () => r(true)));
    const s = { pid: child.pid, entrypoint: entrypoint, status: status || 'idle', hostSessionId: 'made-up' };
    fs.writeFileSync(path.join(dir, child.pid + '.json'), JSON.stringify(s));
    return { pid: child.pid, ended: (ms) => Promise.race([ended, nap(ms || 5000).then(() => false)]) };
  };
}
const signedOut = (ctx) => [
  core.currentEmail(ctx) || null,
  JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'))['oauth:tokenCacheV2'] || null,
];

test('logout --close ends the sessions that run when it has the lock, and none of the desktop app', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const start = sessions(t, ctx);
  const app = start('claude-desktop', 'busy');
  let late;
  const r = await whileHeld(
    ctx,
    () => cli(ctx, ['logout', '--close', '-y']),
    () => (late = start('cli')),
  );
  assert.strictEqual(await late.ended(), true, 'its pid was not known before the lock');
  assert.strictEqual(await app.ended(300), false, 'the desktop app was not asked for');
  assert.match(r.out, /closed 1 running Claude Code/);
  assert.deepStrictEqual(signedOut(ctx), [null, 'app-login-acct-b']);
  assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
});

test('logout --close --desktop ends nothing when an account was chosen or a turn began meanwhile', async function (t) {
  const cases = [
    [['-y'], (c) => desktophold.recordManual(c, 'acct-b', { by: 'menu' }), /a person chose acct-b/],
    [[], (c, start) => void start('claude-desktop', 'busy'), /in the middle of a turn/],
  ];
  for (const [flags, meanwhile, said] of cases) {
    await claude(t, 'open');
    const ctx = accounts(t);
    const start = sessions(t, ctx);
    const own = start('cli');
    const command = () => person(ctx, ['logout', '--close', '--desktop'].concat(flags), () => 'y');
    const r = await whileHeld(ctx, command, () => meanwhile(ctx, start));
    assert.match(r.text, said);
    assert.match(r.text, /nothing was signed out/);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(await own.ended(300), false, 'no session is signalled');
    assert.deepStrictEqual(signedOut(ctx), ['acct-b@example.test', 'app-login-acct-b']);
    assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
  }
});

for (const how of ['--soft', '--force'])
  test(`reset --logout ${how} deletes nothing when the guard stops the sign-out`, async function (t) {
    await claude(t, 'open');
    const ctx = accounts(t);
    const own = sessions(t, ctx)('cli');
    const argv = ['reset', '--logout', '--force'].concat(how === '--soft' ? how : []);
    const saved = () => profiles.list(ctx.configDir).join();
    const r = await whileHeld(
      ctx,
      () => cli(ctx, argv),
      () => desktophold.recordManual(ctx, 'acct-b', { by: 'menu' }),
    );
    assert.match(r.text, /a person chose acct-b .*nothing was signed out/);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(saved(), 'acct-a,acct-b,acct-c');
    assert.strictEqual(desktophold.readManual(ctx).target, 'acct-b');
    assert.strictEqual(await own.ended(300), false);
    assert.deepStrictEqual(signedOut(ctx), ['acct-b@example.test', 'app-login-acct-b']);
    // Asked again it does all of it.
    const again = await cli(ctx, argv);
    assert.strictEqual(again.code || 0, 0, again.text);
    assert.strictEqual(await own.ended(), true);
    assert.deepStrictEqual(signedOut(ctx), [null, null]);
    assert.strictEqual(saved(), how === '--soft' ? 'acct-a,acct-b,acct-c' : '');
  });

// The copy 'acct-b' runs or not; the copy 'acct-a' is the one to start.
function copies(t, ctx) {
  const base = path.join(ctx.home, '.keyflip-instances');
  const dir = (n) => path.join(base, 'claude', n);
  ['acct-a', 'acct-b'].forEach((n) => fs.mkdirSync(dir(n), { recursive: true }));
  const s = { pids: [111], signals: [], started: 0 };
  const opts = {
    base: base,
    listProcesses: () =>
      s.pids.map((pid) => ({ pid: pid, command: path.join(dir('acct-b'), 'Claude.app/Contents/MacOS/Claude') })),
    signal: function (pid) {
      assert.ok(fs.existsSync(path.join(ctx.configDir, '.lock')), 'signalled without the lock');
      s.signals.push(pid);
    },
    start: () => (s.started++, { code: 0 }),
    sleep: async () => {},
    killDelayMs: 0,
    lookupTimeoutMs: 0,
  };
  const end = (act) => dr.instanceEnd(ctx, 'claude', act);
  // As cli.js and mcp.js call them.
  s.launch = () =>
    instances.launchInstance('claude', 'acct-a', Object.assign({ gate: async () => ({ ok: true }), end: end }, opts));
  s.kill = () => end(() => instances.killInstance('claude', 'acct-b', opts));
  return s;
}

test('instance launch and kill signal only the processes that are there when they have the lock', async function (t) {
  for (const how of ['launch', 'kill']) {
    const ctx = makeCtx({ platform: 'darwin' });
    t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
    const s = copies(t, ctx);
    // The person named the copy: a turn does not hold it back.
    sessions(t, ctx)('claude-desktop', 'busy');
    const r = await whileHeld(ctx, s[how], function () {
      assert.deepStrictEqual(s.signals, [], how + ' waits for the lock');
      s.pids = [222];
    });
    assert.deepStrictEqual(Array.from(new Set(s.signals)), [222], how);
    if (how === 'launch') assert.deepStrictEqual([r.started, r.closed, s.started], [true, [222], 1]);
    else assert.deepStrictEqual([r.ok, r.value.signalled], [true, [222]]);
    await free(ctx);
  }
});

test('a no said while instance launch or kill waits for the lock keeps every copy open', async function (t) {
  for (const how of ['launch', 'kill']) {
    const ctx = makeCtx({ platform: 'darwin' });
    t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
    const s = copies(t, ctx);
    sessions(t, ctx)('claude-desktop', 'busy');
    const r = await whileHeld(ctx, s[how], async function () {
      const force = forceafter.create(ctx, { seconds: 0, notify: async () => ({ sent: true }) });
      await forceafter.look(ctx, force, forceafter.newRun('acct-b'), dr.workingSessions(ctx), Date.now());
      assert.deepStrictEqual(forceafter.keepAgents(ctx).kept, ['acct-b']);
    });
    assert.match(r.message || r.reason, /a Claude session is still working, and you said no to cutting it/);
    assert.deepStrictEqual([s.signals, s.started], [[], 0], how);
    if (how === 'launch') assert.strictEqual(r.code, 'quit-gate-refused');
    else assert.strictEqual(r.ok, false);
    await free(ctx);
  }
});

// ---- no question and no long wait under the lock ----

const free = async function (ctx, resource) {
  const l = await lock.acquire(ctx.configDir, { timeoutMs: 0, resource: resource }); // throws while another one holds it
  l.release();
};

test('a question is asked without the lock; after a yes everything is read again, after a no nothing changed', async function (t) {
  const list = (ctx) => profiles.list(ctx.configDir).join();
  const cases = [
    [['acct-a'], (ctx) => both(ctx).join(), 'acct-b,acct-b', 'acct-a,acct-a'],
    [['remove', 'acct-c'], list, 'acct-a,acct-b,acct-c', 'acct-a,acct-b'],
    [['reset'], list, 'acct-a,acct-b,acct-c', ''],
  ];
  for (const [argv, read, before, after] of cases)
    for (const answer of ['n', 'y']) {
      await claude(t, 'open');
      const ctx = accounts(t);
      let asked = 0;
      const r = await person(ctx, argv.concat(argv[0] === 'acct-a' ? '--no-verify' : []), async function () {
        asked++;
        await free(ctx);
        assert.strictEqual(read(ctx), before, 'nothing is done before the answer');
        return answer;
      });
      assert.strictEqual(asked, 1, argv.join(' ') + ': ' + r.text);
      assert.strictEqual(read(ctx), answer === 'y' ? after : before, argv.join(' ') + ' ' + answer + ': ' + r.text);
      if (answer === 'n') assert.match(r.text, /nothing was changed/);
      // What the second run says again is shown once.
      const lines = r.out.split('\n').filter((l) => l.length > 20);
      assert.deepStrictEqual(lines, [...new Set(lines)]);
    }
});

test('a yes counts only for what the person saw', async function (t) {
  await claude(t, 'closed');
  const ctx = accounts(t);
  const seen = [];
  const r = await person(ctx, ['reset'], async function (text) {
    seen.push(/acct-d/.test(text));
    if (seen.length > 1) return 'n';
    const l = await lock.acquire(ctx.configDir, { timeoutMs: 0 });
    core.addCurrent(ctx, 'acct-d', { force: true });
    profiles.write(ctx.configDir, { name: 'acct-d', email: 'acct-d@example.test', oauthAccount: {} });
    l.release();
    return 'y';
  });
  assert.deepStrictEqual(seen, [false, true], 'asked again with the new account in the list');
  assert.match(r.text, /nothing was changed/);
  assert.strictEqual(profiles.exists(ctx.configDir, 'acct-d'), true);
});

test('an account chosen while the question was open is not undone by the yes', async function (t) {
  await claude(t, 'open');
  for (const argv of [
    ['acct-a', '--no-verify'],
    ['acct-a', '--only', 'app'],
  ]) {
    const ctx = accounts(t);
    const r = await person(ctx, argv, async function () {
      await free(ctx);
      desktophold.recordManual(ctx, 'acct-c', { by: 'menu' });
      return 'y';
    });
    assert.match(r.text, /a person chose acct-c/, argv.join(' '));
    assert.deepStrictEqual(both(ctx), ['acct-b', 'acct-b']);
    assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
    assert.strictEqual(dr.readPending(ctx), null);
  }
});

// The three accounts on a machine that another, paired machine sends commands to.
function fleetInbox(t) {
  const ctx = accounts(t);
  const peer = makeCtx();
  t.after(() => fs.rmSync(peer.home, { recursive: true, force: true }));
  const pass = { passphrase: 'made-up-passphrase' };
  const dir = path.join(ctx.home, 'fleet');
  fleet.setConfig(ctx, { dir: dir, name: 'machine-a' });
  fleet.setConfig(peer, { dir: dir, name: 'machine-b' });
  const own = fleet.bus(ctx, pass);
  const from = fleet.bus(peer, pass);
  fleet.publish(peer, from, {});
  fleet.trustKey(ctx, from.machineId, fleet.publicKey(peer));
  const file = path.join(ctx.home, 'fleet-pass');
  fs.writeFileSync(file, pass.passphrase);
  return {
    ctx: ctx,
    peer: from.machineId,
    push: ['fleet', 'push', '--passphrase-file', file],
    send: (type, payload) => fleet.queue(peer, from, own.machineId, { type: type, payload: payload }),
    left: () => fleet.readInbox(ctx, own).map((c) => c.type),
    another: (allowSwitch) => fleet.processInbox(ctx, own, { allowSwitch: allowSwitch }),
  };
}

test('fleet push: a no takes the command out of the inbox at once, and the next ones follow', async function (t) {
  await claude(t, 'closed');
  const f = fleetInbox(t);
  f.send('switch', { account: 'acct-a' });
  f.send('note', { text: 'made-up note' });
  f.send('switch', { account: 'acct-c' });
  const atQuestion = [];
  const r = await person(f.ctx, f.push, async function () {
    await free(f.ctx);
    atQuestion.push(f.left());
    return atQuestion.length === 1 ? 'n' : 'y';
  });
  assert.deepStrictEqual(atQuestion, [['switch', 'note', 'switch'], ['switch']], r.text);
  assert.match(r.text, /inbox: switch — skipped \(needs consent\)/);
  assert.match(r.text, /inbox: note — made-up note/);
  assert.match(r.text, /inbox: switch — switched to acct-c/);
  assert.doesNotMatch(r.text, /nothing was changed/i);
  assert.deepStrictEqual(f.left(), []);
  const later = await cli(f.ctx, f.push.concat('-y'));
  assert.doesNotMatch(later.text, /inbox:/);
  assert.strictEqual(both(f.ctx)[0], 'acct-c', 'the refused switch does not come back');
});

test('fleet push: a no after a switch that was made does not say that nothing was changed', async function (t) {
  await claude(t, 'closed');
  const f = fleetInbox(t);
  f.send('switch', { account: 'acct-a' });
  f.send('save-account', { account: { name: 'acct-d', cliCredentials: '{"made":"up"}' } });
  const before = [];
  const r = await person(f.ctx, f.push, async function (text) {
    await free(f.ctx);
    before.push(/switched to acct-a/.test(text));
    return before.length === 1 ? 'y' : 'n';
  });
  assert.deepStrictEqual(before, [false, true], 'what is done is said before the next question: ' + r.text);
  assert.match(r.text, /inbox: save-account — skipped \(needs consent\)/);
  assert.doesNotMatch(r.text, /nothing was changed/i);
  assert.strictEqual(both(f.ctx)[0], 'acct-a');
  assert.strictEqual(profiles.exists(f.ctx.configDir, 'acct-d'), false);
  assert.deepStrictEqual(f.left(), []);
});

test('fleet push: a note is shown before the next question, once', async function (t) {
  await claude(t, 'closed');
  const f = fleetInbox(t);
  f.send('note', { text: 'made-up note' });
  f.send('switch', { account: 'acct-a' });
  let shown = null;
  const r = await person(f.ctx, f.push, async function (text) {
    shown = /made-up note/.test(text);
    return 'y';
  });
  assert.strictEqual(shown, true, 'also when the person leaves at the question');
  assert.strictEqual(r.out.split('made-up note').length, 2, r.out);
  assert.doesNotMatch(r.text, /already applied/);
  assert.match(r.text, /switched to acct-a/);
  assert.deepStrictEqual(f.left(), []);
});

test('fleet push: what another keyflip decided while the question was open is not done again', async function (t) {
  await claude(t, 'closed');
  for (const [apply, said, account] of [
    [true, /skipped \(already applied\)/, 'acct-a'],
    [false, /skipped \(no longer in the inbox/, 'acct-b'],
  ]) {
    const f = fleetInbox(t);
    f.send('switch', { account: 'acct-a' });
    const r = await person(f.ctx, f.push, async function () {
      await f.another(apply);
      f.send('note', { text: 'came later' });
      return 'y';
    });
    assert.match(r.text, said);
    assert.doesNotMatch(r.text, /switched to/);
    assert.strictEqual(both(f.ctx)[0], account);
    assert.deepStrictEqual(f.left(), ['note'], 'what came meanwhile waits for the next push');
  }
});

test('fleet push: a number is asked about as the account it means, and again when it means another one', async function (t) {
  await claude(t, 'closed');
  for (const [second, account] of [
    ['y', 'acct-c'],
    ['n', 'acct-b'],
  ]) {
    const f = fleetInbox(t);
    f.send('switch', { account: '2' });
    const asked = [];
    const r = await person(f.ctx, f.push, async function (text) {
      asked.push(text.split('\n').pop());
      if (asked.length > 1) return second;
      const l = await lock.acquire(f.ctx.configDir, { timeoutMs: 0 });
      core.removeProfile(f.ctx, 'acct-a');
      l.release();
      return 'y';
    });
    assert.strictEqual(asked.length, 2, r.text);
    assert.match(asked[0], /to account "acct-b" \(number 2 in the list\)/);
    assert.match(asked[1], /to account "acct-c" \(number 2 in the list\)/);
    assert.strictEqual(both(f.ctx)[0], account, r.text);
    assert.deepStrictEqual(f.left(), []);
  }
});

// The history is on for this test (the test runner switches it off). -> false when there is no git
function withHistory(t) {
  const off = process.env.KEYFLIP_VCS;
  delete process.env.KEYFLIP_VCS;
  t.after(function () {
    if (off !== undefined) process.env.KEYFLIP_VCS = off;
  });
  if (vcs.gitAvailable()) return true;
  t.skip('git not installed');
  return false;
}

test('fleet push: what was carried out is in the history before the next question', async function (t) {
  if (!withHistory(t)) return;
  await claude(t, 'closed');
  const f = fleetInbox(t);
  vcs.ensureRepo(f.ctx);
  f.send('save-account', { account: { name: 'acct-d', cliCredentials: '{"made":"up"}' } });
  f.send('switch', { account: 'acct-a' });
  const saved = () => profiles.exists(f.ctx.configDir, 'acct-d');
  let asked = 0;
  await person(f.ctx, f.push, async function () {
    if (++asked === 1) return 'y';
    // The person leaves here with Ctrl+C and takes back what was done.
    assert.strictEqual(saved(), true);
    assert.ok(vcs.tracked(f.ctx).includes('acct-d.json'));
    const u = vcs.undo(f.ctx);
    assert.strictEqual(u.ok, true, u.detail);
    assert.strictEqual(saved(), false, 'undo takes back this very command');
    return 'n';
  });
  assert.strictEqual(asked, 2);
});

test('fleet push: a machine paired with --accept-join has its entry before the first question, and undo leaves it', async function (t) {
  if (!withHistory(t)) return;
  await claude(t, 'closed');
  const f = fleetInbox(t);
  const joiner = makeCtx();
  t.after(() => fs.rmSync(joiner.home, { recursive: true, force: true }));
  fleet.setConfig(joiner, { dir: path.join(f.ctx.home, 'fleet'), name: 'machine-c' });
  const pass = { passphrase: 'made-up-passphrase' };
  const code = path.join(f.ctx.home, 'code');
  fs.writeFileSync(code, 'MADEUPCODE');
  const host = fleet.invite(f.ctx, fleet.bus(f.ctx, pass), { code: 'MADEUPCODE' }).hostId;
  fleet.join(joiner, fleet.bus(joiner, pass), { hostId: host, code: 'MADEUPCODE' });
  const id = fleet.identity(joiner).machineId;
  await cli(f.ctx, ['list']); // the first command in a folder leaves a file of its own
  f.send('switch', { account: 'acct-a' });
  profiles.write(f.ctx.configDir, { name: 'acct-d', email: 'acct-d@example.test', oauthAccount: {} });
  vcs.autoCommit(f.ctx, 'the change before');
  let asked = 0;
  const r = await person(f.ctx, f.push.concat('--accept-join', host, '--code-file', code), async function () {
    asked++;
    // The person leaves here with Ctrl+C and takes back what was done.
    assert.strictEqual(fleet.isPinned(f.ctx, id), true);
    // Who is let in is in no history (FAB-728), but the pairing has its entry: without it, undo would take back the
    // change before.
    assert.match(vcs.log(f.ctx, 1)[0].subject, /fleet push/);
    assert.ok(!vcs.tracked(f.ctx).includes('fleet-known.json'));
    const u = vcs.undo(f.ctx);
    assert.strictEqual(u.ok, false);
    assert.match(u.reason, /left nothing that undo can take back/);
    assert.strictEqual(profiles.exists(f.ctx.configDir, 'acct-d'), true, 'the change before stays');
    assert.strictEqual(fleet.isPinned(f.ctx, id), true, 'undo leaves the pairing');
    return 'n';
  });
  assert.strictEqual(asked, 1, r.text);
  // This takes it back, and no other one.
  const keys = await cli(f.ctx, ['fleet', 'keys'].concat(f.push.slice(2)));
  assert.ok(keys.text.includes(id), 'the id to give, also of a machine that published nothing yet: ' + keys.text);
  const out = await cli(f.ctx, ['fleet', 'untrust', id].concat(f.push.slice(2)));
  assert.match(out.text, /no longer trusted/);
  assert.deepStrictEqual(
    [id, f.peer].map((m) => fleet.isPinned(f.ctx, m)),
    [false, true],
  );
});

test('fleet push: a note alone is an entry of the history, so undo leaves the change before it', async function (t) {
  if (!withHistory(t)) return;
  await claude(t, 'closed');
  const f = fleetInbox(t);
  const before = () => profiles.exists(f.ctx.configDir, 'acct-d');
  profiles.write(f.ctx.configDir, { name: 'acct-d', email: 'acct-d@example.test', oauthAccount: {} });
  await cli(f.ctx, f.push);
  vcs.autoCommit(f.ctx, 'the change before');
  const last = () => vcs.log(f.ctx, 1)[0];
  const undone = async function (what, entry) {
    assert.match(last().subject, entry || /fleet push/, what);
    const u = await cli(f.ctx, ['undo']);
    assert.strictEqual(u.code, 1, what + ': ' + u.text);
    assert.match(u.text, /the last change \(.*\) left nothing that undo can take back.*keyflip restore/);
    assert.strictEqual(before(), true, what);
  };
  // Left at the question after the note, and the whole push.
  f.send('note', { text: 'made-up note' });
  f.send('switch', { account: 'acct-a' });
  await person(f.ctx, f.push, async function () {
    await undone('at the question');
    return 'n';
  });
  f.send('note', { text: 'made-up note' });
  await cli(f.ctx, f.push);
  await undone('at the end');
  vcs.autoCommit(f.ctx, 'the log line of that undo');
  await undone('and with nothing but a log line after it', /the log line/);
  vcs.autoCommit(f.ctx, 'the log line of that undo');
  const ref = last().ref;
  await cli(f.ctx, f.push);
  assert.strictEqual(last().ref, ref, 'a push that carried out nothing is no entry');
});

test('undo, restore and a backup wait for the lock, and keep a fleet command carried out meanwhile', async function (t) {
  if (!withHistory(t)) return;
  const tool = (name) => mcp.TOOLS.find((x) => x.name === name);
  const file = (ctx) => path.join(ctx.configDir, 'made-up.json');
  const cases = {
    'keyflip undo': (ctx) => cli(ctx, ['undo']),
    'keyflip restore': (ctx, at) => cli(ctx, ['restore', at.ref]),
    keyflip_undo: (ctx) => tool('keyflip_undo').run(ctx, { confirm: true }),
    keyflip_restore: (ctx, at) => tool('keyflip_restore').run(ctx, { ref: at.ref, confirm: true }),
    keyflip_backup_restore: (ctx, at) => tool('keyflip_backup_restore').run(ctx, { which: at.backup, confirm: true }),
  };
  for (const what of Object.keys(cases)) {
    const ctx = makeCtx();
    t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
    fs.writeFileSync(file(ctx), 'ONE');
    vcs.ensureRepo(ctx);
    const at = { ref: vcs.log(ctx, 1)[0].ref, backup: backup.create(ctx).name };
    fs.writeFileSync(file(ctx), 'TWO');
    vcs.autoCommit(ctx, 'two');
    await whileHeld(
      ctx,
      () => cases[what](ctx, at),
      function () {
        assert.strictEqual(fs.readFileSync(file(ctx), 'utf8'), 'TWO', what + ' waits');
        fleet.markApplied(ctx, 'made-up-id');
      },
    );
    assert.strictEqual(fs.readFileSync(file(ctx), 'utf8'), 'ONE', what);
    assert.strictEqual(fleet.wasApplied(ctx, 'made-up-id'), true, what);
  }
});

// FAB-4800: an undo that got the lock before the entry was made took back the change before this one.
test('a command makes its entry in the history before it lets the lock go', async function (t) {
  if (!withHistory(t)) return;
  await claude(t, 'closed');
  const ctx = accounts(t);
  vcs.ensureRepo(ctx);
  const git = path.join(ctx.configDir, '.git');
  fs.mkdirSync(path.join(git, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(git, 'hooks', 'pre-commit'), '#!/bin/sh\nls -a >.git/seen\n', { mode: 0o755 });
  // A keyflip that waits for the lock has such a file for a moment.
  fs.writeFileSync(path.join(ctx.configDir, '.lock.made-up.tmp'), '');
  const r = await cli(ctx, ['disable', 'acct-a']);
  assert.strictEqual(r.code, undefined, r.text);
  assert.strictEqual(vcs.log(ctx, 1)[0].subject, 'keyflip: disable');
  assert.ok(fs.readFileSync(path.join(git, 'seen'), 'utf8').split('\n').includes('.lock'));
  assert.deepStrictEqual(
    vcs.tracked(ctx).filter((n) => n.startsWith('.lock')),
    [],
  );
  await free(ctx);
});

test('a dry run makes no entry in the history', async function (t) {
  if (!withHistory(t)) return;
  await claude(t, 'closed');
  const ctx = accounts(t);
  const token = path.join(ctx.home, 'token');
  fs.writeFileSync(token, '{"claudeAiOauth":{"accessToken":"made-up"}}');
  const env = path.join(ctx.home, 'made-up.env');
  fs.writeFileSync(env, 'ANTHROPIC_BASE_URL=https://example.test\nANTHROPIC_AUTH_TOKEN=made-up-token-0123456789\n');
  vcs.ensureRepo(ctx);
  const at = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(path.join(ctx.configDir, 'made-up.json'), 'not in the history yet');
  for (const argv of [
    ['add', '--dry-run'],
    ['add', '--plan'],
    ['add', 'acct-d', '--token', token, '--force', '--dry-run'],
    ['acct-a', '--dry-run'],
    ['import-env', env, '--dry-run'],
  ]) {
    const r = await cli(ctx, argv);
    assert.strictEqual(vcs.log(ctx, 1)[0].ref, at, argv.join(' ') + ': ' + r.text);
  }
  assert.strictEqual(profiles.exists(ctx.configDir, 'acct-d'), false);
  assert.strictEqual(ctx.store.getProfile('acct-d') || null, null);
});

test('keyflip_fleet_push waits for the lock', async function (t) {
  await claude(t, 'closed');
  const f = fleetInbox(t);
  f.send('switch', { account: 'acct-a' });
  const push = mcp.TOOLS.find((x) => x.name === 'keyflip_fleet_push');
  const r = await whileHeld(
    f.ctx,
    () => push.run(f.ctx, { passphrase_file: f.push[3], apply: true, confirm: true }),
    () => assert.strictEqual(both(f.ctx)[0], 'acct-b', 'nothing is switched under the lock of another one'),
  );
  assert.strictEqual(r.applied[0].ok, true);
  assert.strictEqual(both(f.ctx)[0], 'acct-a');
  await free(f.ctx);
});

test('fleet push -y --json: an inbox that cannot be written does not hide what was carried out', async function (t) {
  await claude(t, 'closed');
  const f = fleetInbox(t);
  f.send('switch', { account: 'acct-a' });
  f.send('exec', { command: 'true', args: [] });
  const write = fs.writeFileSync;
  t.after(() => (fs.writeFileSync = write));
  fs.writeFileSync = function (file) {
    if (!/\.inbox\.enc/.test(String(file))) return write.apply(fs, arguments);
    throw Object.assign(new Error('made up: no space left'), { code: 'ENOSPC' });
  };
  const r = await cli(f.ctx, f.push.concat('-y', '--json'));
  fs.writeFileSync = write;
  const said = JSON.parse(r.out).fleetPush;
  assert.ok(said, r.text);
  assert.deepStrictEqual(
    said.applied.map((x) => [x.applied, x.ok]),
    [
      ['switch', true],
      ['exec', false],
    ],
  );
  assert.match(said.inboxError, /could not be written \(ENOSPC\)/);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(both(f.ctx)[0], 'acct-a');
});

test('add --token reads its input once: a pipe is empty for the run after the yes', async function (t) {
  await claude(t, 'closed');
  const ctx = accounts(t);
  const file = path.join(ctx.home, 'token');
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'made-up-piped' } }));
  const r = await person(ctx, ['add', 'acct-d', '--token', file], async function () {
    await free(ctx);
    fs.writeFileSync(file, ''); // as a pipe is after its first reader
    return 'y';
  });
  assert.match(r.text, /imported 'acct-d'/);
  assert.match(ctx.store.getProfile('acct-d') || '', /made-up-piped/);
});

test('reset --logout says that the backup made at the sign-out is deleted too', async function (t) {
  await claude(t, 'open');
  for (const [flags, told] of [
    [['--logout'], true],
    [['--logout', '--no-desktop'], false],
    [[], false],
  ]) {
    const ctx = accounts(t);
    let before = '';
    await person(ctx, ['reset'].concat(flags), async function (text) {
      before = text;
      return 'n';
    });
    assert.match(before, /Factory reset/);
    assert.strictEqual(/backup of the desktop login/.test(before), told, flags.join(' '));
  }
});

test('reset says so when keyflip data could not be deleted', async function (t) {
  await claude(t, 'open');
  const ctx = accounts(t);
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', function (p, o) {
    if (p === ctx.configDir) throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    return rm.call(fs, p, o);
  });
  const r = await person(ctx, ['reset', '--force']);
  assert.match(r.text, /could not be deleted and may hold logins/);
  assert.doesNotMatch(r.text, /deleted all keyflip data|Factory reset complete/);
  assert.strictEqual(r.code, 1);
  t.mock.restoreAll();

  // The folder goes, but the Keychain keeps one login.
  await claude(t, 'open');
  const kept = accounts(t);
  const del = kept.store.delProfile;
  t.mock.method(kept.store, 'delProfile', function (name) {
    return name === 'acct-b' ? false : del.call(kept.store, name);
  });
  const j = await person(kept, ['reset', '--force', '--json']);
  const said = JSON.parse(j.out);
  assert.deepStrictEqual([said.wiped, j.code, fs.existsSync(kept.configDir)], [false, 1, false]);
  assert.match(j.text, /may hold logins: the saved login of acct-b \(keyflip:[^)]*acct-b\)\n/);
});

test('chat that may not close Claude gives one error, and one JSON', async function (t) {
  for (const argv of [['chat'], ['chat', '--json']]) {
    await claude(t, 'open');
    const ctx = accounts(t);
    ctx.safeStoragePassword = 'made-up';
    const start = sessions(t, ctx);
    const r = await person(ctx, argv, async function () {
      start('claude-desktop', 'busy');
      return 'y';
    });
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.text.split('❌').length, 2, r.text);
    assert.match(r.text, /in the middle of a turn.*Nothing was changed/);
    assert.strictEqual(platform.isDesktopAppRunning('darwin'), true);
    if (argv.length > 1) assert.match(JSON.parse(r.out).error.message, /Nothing was changed/);
  }
});

// The 5 s between two looks of the gate are made short.
function shortNaps(t) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 5000 ? 150 : ms, ...rest);
  t.after(() => (globalThis.setTimeout = real));
}
// Try for the lock as another keyflip would, until `done`, at most for `ms`. -> how often it was free
async function others(ctx, done, ms) {
  let got = 0;
  for (const until = Date.now() + ms; !done() && Date.now() < until;) {
    await free(ctx).then(
      () => got++,
      () => {},
    );
    await nap(20);
  }
  return got;
}

test('a job that holds the switch back does not hold the lock: CLI, menu and consolidate', async function (t) {
  shortNaps(t);
  for (const [what, command, end] of [
    ['cli', (c) => cli(c, ['acct-a', '--no-verify', '--restart']), /Switched to/],
    ['menu', async (c) => ({ text: await lineMenu(c, ['1', 'y', 'q']) }), /Switched to: acct-a/],
    ['consolidate', (c) => cli(c, ['consolidate', '--yes']), /Reopening Claude/],
  ]) {
    await claude(t, 'open');
    const ctx = accounts(t);
    const id = 'j-20261201-130000-abcdef';
    const dir = path.join(runner.runnerDir(ctx), 'jobs');
    const job = { version: 1, id: id, owner: 'script:made-up', ownerName: 'made-up', tool: 'claude-desktop' };
    Object.assign(job, { cmd: ['true'], cwd: ctx.home, criticalSelf: true, state: 'running', pid: process.pid });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(Object.assign(job, { startedAtMs: Date.now() })));
    // The job is this process, so it never ends by itself: without an end of its own the command would look at it, and
    // write down that it waits, for half an hour.
    config.set(ctx, 'desktop.criticalWaitSeconds', '30');
    let over = false;
    const running = command(ctx).finally(() => (over = true));
    let r;
    try {
      assert.ok((await others(ctx, () => over, 1500)) > 0, what + ': the lock is free while it waits');
      assert.strictEqual(over, false, what + ' waits: ' + (over ? (await running).text : ''));
      assert.strictEqual(platform.isDesktopAppRunning('darwin'), true, what + ' has not closed Claude');
    } finally {
      // Also when one of these failed: the command goes on, and this test ends after it.
      runner.critical(ctx, id, false);
      r = await running;
    }
    assert.match(r.text + (r.out || ''), end, what);
    await free(ctx); // and it lets go of the lock it took again
  }
});

test('add asks about closing Claude after its lock, and saves only the login it had captured', async function (t) {
  for (const [answer, other, quits] of [
    ['n', false, false],
    ['y', false, true],
    ['y', true, false],
  ]) {
    await claude(t, 'open');
    const ctx = accounts(t);
    fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'the app has not written its session yet');
    let asked = 0;
    const r = await person(ctx, ['add', 'acct-e', '--app'], async function () {
      asked++;
      await free(ctx);
      assert.ok(appauth.hasProfile(ctx, 'acct-e'), 'the capture itself is done');
      if (other) desktophold.recordManual(ctx, 'acct-a', { by: 'menu' });
      return answer;
    });
    const label = JSON.stringify([answer, other]) + ': ' + r.text;
    assert.strictEqual(asked, 1, label);
    assert.strictEqual(/Quitting Claude/.test(r.text), quits, label);
    assert.match(r.text, /isn't captured for 'acct-e' yet/);
    if (other) assert.match(r.text, /no longer the one saved as 'acct-e'/);
    assert.strictEqual(platform.isDesktopAppRunning('darwin'), true, 'open again');
  }
});

test('the wizards wait for the person without the lock', async function (t) {
  await claude(t, 'closed');
  for (const [argv, steps] of [
    [['setup'], [[/when done\./, 'd']]],
    [
      ['onboard'],
      [
        [/d = done\] /, 'p'],
        [/Provider name/, 'made-up'],
        [/Base URL/, 'https://relay.example.test'],
        [/Auth header/, ''],
        [/API key \(input hidden/, 'FAKE-key'],
        [/Route Claude Code to it now/, 'n'],
        [/d = done\] /, 'd'],
      ],
    ],
  ]) {
    const ctx = accounts(t);
    let at = 0;
    const r = await person(
      ctx,
      argv,
      async function () {
        // The line of `setup` is printed just before it lets the lock go.
        const l = await lock.acquire(ctx.configDir, { timeoutMs: 3000 });
        await nap(50);
        l.release();
        return steps[at++][1];
      },
      (s) => at < steps.length && steps[at][0].test(s),
    );
    assert.strictEqual(at, steps.length, argv[0] + ': ' + r.text);
    assert.strictEqual(r.code || 0, 0, r.text);
    assert.ok(!/FAKE-key/.test(r.text), 'the key is not shown');
  }
});

test('login lets the lock go while the browser is open', async function (t) {
  if (process.platform === 'win32') return t.skip('the stand-in is a shell script');
  const ctx = accounts(t);
  ctx.platform = 'linux'; // a login on a Mac looks into the Keychain too, which is not what this test is about
  const bin = path.join(ctx.home, 'bin');
  const seen = path.join(ctx.home, 'seen');
  fs.mkdirSync(bin);
  // A made-up `claude`: it says whether the lock was held while the person signed in, and the sign-in fails.
  const script = `#!/bin/sh\nif [ -e "${path.join(ctx.configDir, '.lock')}" ]; then echo held; else echo free; fi >> "${seen}"\nexit 1\n`;
  fs.writeFileSync(path.join(bin, 'claude'), script, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  t.after(() => (process.env.PATH = before));
  assert.match((await cli(ctx, ['login', 'acct-a'])).text, /did not complete/);
  await person(ctx, ['login', 'acct-a', '--manual'], () => '');
  assert.strictEqual(fs.readFileSync(seen, 'utf8'), 'free\nfree\n');
  await free(ctx);
});

test('a rehearsal lets the lock go after the flow, and at once when the flow was put off', async function (t) {
  const s = agent(t);
  const waits = [];
  const underLock = async function (flow) {
    const l = await lock.acquire(s.ctx.configDir, { timeoutMs: 0, resource: 'claude-desktop' });
    try {
      return await flow();
    } finally {
      l.release();
    }
  };
  const opts = s.own({
    target: 'acct-b',
    minSwitchIntervalHours: 0,
    hasProfile: () => true,
    readCliIdentity: async () => ({ profile: 'acct-a' }),
    underLock: underLock,
    wait: async function (ms) {
      waits.push(ms);
      await free(s.ctx, 'claude-desktop');
      await free(s.ctx);
    },
  });
  s.work = [busy('s1')];
  const put = await rehearse.rehearse(s.ctx, opts);
  assert.deepStrictEqual([put.ok, put.flowResult, waits], [false, 'deferred', []]);
  assert.strictEqual(put.hypothesis2 ? put.hypothesis2.cliUnchanged : null, null, 'nothing was checked');
  // A scheduled task the person does not wait for holds no switch back, so no rehearsal either.
  config.set(s.ctx, 'desktop.ignoreBusyTaskNames', ['made-up task']);
  s.work = [Object.assign(busy('s1'), { name: 'made-up task' })];
  const r = await rehearse.rehearse(s.ctx, opts);
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(waits.length, 2);
  assert.deepStrictEqual(s.log, ['quit', 'apply acct-b', 'open']);
});

test('a lock that was let go in the middle of the work is taken again before the work goes on', async function (t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const l = await lock.acquire(ctx.configDir);
  await assert.rejects(free(ctx), 'held');
  const order = [];
  let other;
  await l.pause(async function () {
    other = await lock.acquire(ctx.configDir, { timeoutMs: 0 });
    setTimeout(function () {
      order.push('the other one is done');
      other.release();
    }, 200);
  });
  order.push('back');
  assert.deepStrictEqual(order, ['the other one is done', 'back']);
  await assert.rejects(free(ctx), 'held again');
  const breaks = l.pause(() => assert.fail('made up'));
  await assert.rejects(breaks, /made up/);
  await assert.rejects(free(ctx), 'also after an error');
  l.release();
  await free(ctx);
});

// ---- the record of the last choice ----

test('a record from the future does not beat a command of now', function (t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const day = 86400e3;
  const now = Date.now();
  desktophold.recordManual(ctx, 'acct-c', { nowMs: now + day });
  assert.strictEqual(desktophold.askedAfter(ctx, 'acct-a', now), null);
  assert.strictEqual(desktophold.movedSince(ctx, 'acct-a', now), null);
  assert.strictEqual(desktophold.activeHold(ctx, { nowMs: now, minHours: 8 }), null);
  // Only the time it was asked for is from before the clock was set back.
  desktophold.recordManual(ctx, 'acct-c', { nowMs: now - 1000, asked: now + day });
  assert.strictEqual(desktophold.askedAfter(ctx, 'acct-a', now), null);
  assert.strictEqual(desktophold.askedAfter(ctx, 'acct-a', now - 2000), 'acct-c');
});

// ---- handover ----

test('handover writes the login of the clone under the lock and takes the pids of the old app after it', async function (t) {
  const ctx = makeCtx({ platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const log = [];
  let pids = [1];
  let looked = 0;
  const command = () =>
    handover.handover(
      ctx,
      'acct-b',
      { closeOld: true, waitSeconds: 0 },
      {
        hasLogin: () => true,
        signedIn: () => log.indexOf('apply') !== -1,
        instances: {
          getInstance: () => ({ slug: 'acct-b', running: false, userDataDir: path.join(ctx.home, 'clone') }),
          listInstances: () => [],
        },
        applyLogin: function () {
          log.push('apply');
          assert.ok(fs.existsSync(path.join(ctx.configDir, '.lock')));
          return { ok: true };
        },
        run: () => ({ code: 0 }),
        mainPids: function () {
          looked++;
          return pids;
        },
        detector: { check: () => ({ busy: false }) },
        quit: async (_p, o) => void log.push(o.pids ? o.pids() : 'quit'),
      },
    );
  const r = await whileHeld(ctx, command, function () {
    assert.deepStrictEqual([log, looked], [[], 0], 'it waits for the lock');
    pids = []; // Claude is closed by the other keyflip
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(log, ['apply'], 'no quit goes to a pid from before');
  assert.deepStrictEqual([r.closeOld.closed, r.closeOld.reason], [true, 'the main app was not running.']);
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
