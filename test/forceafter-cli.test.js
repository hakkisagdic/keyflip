// `keyflip <account> --force-after`: the switch of all surfaces, as a whole command. The rules are in forceafter.test.js.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { makeCtx, writeClaude } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as cli from '../src/cli.js';
import * as config from '../src/config.js';
import * as desktophold from '../src/desktophold.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as exec from '../src/exec.js';
import * as fa from '../src/forceafter.js';
import * as lock from '../src/lock.js';
import * as notify from '../src/notify.js';
import * as profiles from '../src/profiles.js';
import * as runner from '../src/runner.js';

// This file ends, whatever hangs: a command that still waits after its test has failed would go on writing.
const FILE_MS = 240000;
setTimeout(function () {
  console.error('test/forceafter-cli.test.js still runs after ' + FILE_MS / 1000 + ' s: stopped');
  process.exit(1);
}, FILE_MS).unref();

const posix = { skip: process.platform === 'win32' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const idOf = (name) => 'local_' + name;
const alive = (p) => p.exitCode === null && p.signalCode === null;

const CHANNEL = path.resolve('/made-up/notice-channel');
function machine(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ctx.home, '.claude', 'sessions'), { recursive: true });
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(function () {
    delete process.env.KEYFLIP_TEST_CLAUDE;
    delete process.env.KEYFLIP_TEST_CLAUDE_QUIT;
    process.exitCode = 0;
  });
  ctx.fetch = null;
  // The tests have no terminal: without a channel that takes the notice nobody would be asked, and nothing cut. This one
  // takes it at once: a real process can start later than the time limit of the channel allows, on a busy machine or
  // when shortNaps() cuts that limit too, and then the notice counts as not sent.
  notify.setConfig(ctx, { command: [CHANNEL] });
  ctx.run = (bin, ...more) => (bin === CHANNEL ? { code: 0, stdout: '', stderr: '' } : exec.run(bin, ...more));
  ctx.forceAnswerMs = 30;
  for (const n of ['home', 'work']) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.test',
      userID: 'u-' + n,
      oauthAccount: { emailAddress: n + '@example.test' },
    });
    ctx.store.setProfile(n, JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-' + n } }));
  }
  writeClaude(ctx, { oauthAccount: { emailAddress: 'home@example.test' }, userID: 'u-home' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-home' } }));
  return ctx;
}
const userOf = (ctx) =>
  JSON.parse(fs.readFileSync(ctx.claudeJsonPath || path.join(ctx.home, '.claude.json'), 'utf8')).userID;

// A session of the app: a process, and its file. set(status) is what Claude writes.
async function session(t, ctx, name) {
  // It ends by itself after two minutes, should this process be killed before its t.after() runs.
  const p = spawn(process.execPath, ['-e', "setTimeout(() => {}, 120000); console.log('up')"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => p.kill('SIGKILL'));
  await once(p.stdout, 'data');
  const file = path.join(ctx.home, '.claude', 'sessions', p.pid + '.json');
  const set = (status) =>
    fs.writeFileSync(
      file,
      JSON.stringify({
        pid: p.pid,
        entrypoint: 'claude-desktop',
        status: status,
        name: name,
        hostSessionId: idOf(name),
      }),
    );
  return { process: p, set: set };
}

// Runs the command. -> { text(): both outputs so far, done }
function command(t, ctx, args) {
  const out = [];
  const put = [process.stdout, process.stderr].map(function (stream) {
    const was = stream.write;
    stream.write = function (c, ...more) {
      if (typeof c !== 'string') return was.call(stream, c, ...more);
      out.push(c);
      return true;
    };
    return () => void (stream.write = was);
  });
  const restore = () => put.forEach((f) => f());
  t.after(restore);
  return { text: () => out.join(''), done: cli.main(args, ctx).finally(restore) };
}
// Which of the standard streams are a terminal.
function terminals(t, is) {
  for (const name of Object.keys(is)) {
    const was = Object.getOwnPropertyDescriptor(process[name], 'isTTY');
    Object.defineProperty(process[name], 'isTTY', { value: is[name], configurable: true });
    t.after(function () {
      if (was) Object.defineProperty(process[name], 'isTTY', was);
      else delete process[name].isTTY;
    });
  }
}
// said(): what the command printed so far, for the report of a failure.
async function until(what, pred, said) {
  for (let i = 0; i < 2000; i++) {
    if (pred()) return;
    await sleep(5);
  }
  assert.fail('did not happen: ' + what + (said ? '; the command said:\n' + said() : ''));
}
const question = (ctx) => {
  const dir = path.join(ctx.configDir, 'agent', 'cut');
  const f = fs.existsSync(dir) && fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  return f ? path.join(dir, f) : null;
};

test('the switch of every surface asks too, and records what it cut', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  // While the question is up another keyflip can work: the switch waits without the general lock.
  let lockedWhileAsked = null;
  const seen = setInterval(function () {
    const f = question(ctx);
    if (f && !JSON.parse(fs.readFileSync(f, 'utf8')).answer)
      lockedWhileAsked = lockedWhileAsked || fs.existsSync(path.join(ctx.configDir, '.lock'));
  }, 2);
  t.after(() => clearInterval(seen));
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await until('the cut', () => !alive(a.process));
  clearInterval(seen);
  await c.done;
  assert.match(c.text(), /1 Claude session is still working: report/);
  assert.match(c.text(), /cut 1 working session\(s\)/);
  assert.strictEqual(lockedWhileAsked, false);
  assert.ok(c.text().indexOf('cut 1') < c.text().indexOf('Quitting Claude'), c.text());
  assert.strictEqual(userOf(ctx), 'u-work');
  assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, [idOf('report')]);
  assert.strictEqual(question(ctx), null);
});

test('a session that waits for its person is asked about and recorded too', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  a.set('waiting');
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await c.done;
  assert.match(c.text(), /1 Claude session is still working: report/);
  assert.ok(!alive(a.process));
  assert.strictEqual(userOf(ctx), 'u-work');
  assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, [idOf('report')]);
});

test('while a no stands, another switch to that account does not close Claude either', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  const asked = fa.newRun('work');
  const force = fa.create(ctx, { seconds: 0, notify: async () => ({ sent: true }) });
  await fa.look(ctx, force, asked, [{ name: 'x' }], asked.startedAt);
  assert.deepStrictEqual(fa.keepAgents(ctx).kept, ['work']);
  const c = command(t, ctx, ['work', '--restart', '--no-verify']);
  await c.done;
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /the switch was stopped, nothing was changed: a Claude session is still working/);
  assert.doesNotMatch(c.text(), /Quitting Claude/);
  assert.ok(alive(a.process));
  assert.strictEqual(userOf(ctx), 'u-home');
});

test('a session that begins after the wait is asked about before it is cut', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  const b = await session(t, ctx, 'later');
  a.set('busy');
  ctx.forceAnswerMs = 60000;
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await until('the question', () => question(ctx), c.text);
  // The first one finishes by itself. Before the switch goes on (here it waits for the lock) another one begins.
  const l = await lock.acquire(ctx.configDir);
  a.set('idle');
  await until('the end of the wait', () => !question(ctx));
  b.set('busy');
  await sleep(300);
  l.release();
  await until('the question about the other one', () => /still working: later/.test(c.text()));
  assert.ok(alive(b.process));
  assert.doesNotMatch(c.text(), /cut 1|Quitting Claude/);
  b.set('idle');
  await c.done;
  assert.ok(alive(a.process) && alive(b.process), 'both finished by themselves');
  assert.strictEqual(userOf(ctx), 'u-work');
});

test('after a no nothing is cut, not even a session that begins later', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  const b = await session(t, ctx, 'later');
  a.set('busy');
  ctx.forceAnswerMs = 500;
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await until('the question', () => question(ctx), c.text);
  assert.strictEqual(fa.keepAgents(ctx).kept.length, 1);
  await until('the no is seen', () => /waiting until they are done/.test(c.text()));
  const l = await lock.acquire(ctx.configDir);
  a.set('idle');
  await until('the end of the wait', () => !question(ctx));
  b.set('busy');
  await sleep(300);
  l.release();
  await sleep(2000); // four times as long as an unanswered question lasts here
  assert.ok(alive(b.process));
  assert.doesNotMatch(c.text(), /cut 1|Quitting Claude/);
  b.set('idle');
  await c.done;
  assert.ok(alive(b.process));
  assert.strictEqual(userOf(ctx), 'u-work');
  assert.deepStrictEqual(fs.readdirSync(path.join(ctx.configDir, 'agent', 'cut')), [], 'the switch is done');
});

test('a quit that fails after the cut does not say that nothing was changed', posix, async function (t) {
  const ctx = machine(t);
  process.env.KEYFLIP_TEST_CLAUDE_QUIT = 'timeout';
  const a = await session(t, ctx, 'report');
  a.set('busy');
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await c.done;
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /did not close, so no login was changed, but 1 working session\(s\) had been cut/);
  assert.doesNotMatch(c.text(), /nothing was changed/);
  assert.strictEqual(userOf(ctx), 'u-home');
  const rec = desktoprestart.readResume(ctx).record;
  assert.deepStrictEqual(rec.sessions, [idOf('report')]);
  assert.notStrictEqual(rec.to, 'work');
});

test('stderr is no terminal: the question comes as a notice and not where nobody sees it', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  terminals(t, { stdin: true, stdout: false, stderr: false });
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await c.done;
  assert.match(c.text(), /To wait until it is done: keyflip agent wait/);
  assert.doesNotMatch(c.text(), /Cut it and switch\?/);
});

test('output that nobody sees and no notification: nothing is cut, and the command ends', posix, async function (t) {
  const ctx = machine(t);
  notify.setConfig(ctx, { command: null });
  shortNaps(t, 1000);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  ctx.forceAnswerMs = 1500;
  terminals(t, { stdin: true, stdout: false, stderr: false }); // keyflip work --force-after >log 2>&1
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await c.done;
  assert.ok(alive(a.process), c.text());
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /the switch was stopped, nothing was changed: nobody could be told/);
  assert.doesNotMatch(c.text(), /Quitting Claude/);
  assert.strictEqual(c.text().match(/To wait until it is done/g).length, 2, 'tried once more, not all the time');
  assert.strictEqual(userOf(ctx), 'u-home');
  assert.deepStrictEqual(fs.readdirSync(path.join(ctx.configDir, 'agent', 'cut')), []);
});

test('no notification, but the notice stands on a terminal: the minute counts', posix, async function (t) {
  const ctx = machine(t);
  notify.setConfig(ctx, { command: null });
  const a = await session(t, ctx, 'report');
  a.set('busy');
  terminals(t, { stdin: false, stdout: true, stderr: false });
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await c.done;
  assert.ok(!alive(a.process), c.text());
  assert.strictEqual(userOf(ctx), 'u-work');
});

// ---- the wait, the lock and the guard together (FAB-4800) ----

// Can another keyflip have this lock? It is held for moments only, so try for a while.
async function free(ctx, resource) {
  for (const end = Date.now() + 5000; ; await sleep(10)) {
    const l = await lock.acquire(ctx.configDir, { timeoutMs: 0, resource: resource }).catch(() => null);
    if (l) return l.release();
    assert.ok(Date.now() < end, (resource || 'the general lock') + ' is held all the time');
  }
}
const chooseHome = (ctx) => void desktophold.recordManual(ctx, 'home', { by: 'menu' });
// The pauses of `ms` between two looks are made short.
function shortNaps(t, ms) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, n, ...rest) => real(fn, n === ms ? 50 : n, ...rest);
  t.after(() => (globalThis.setTimeout = real));
}

test('an account chosen while the question is up stops the switch, though nobody answered', posix, async function (t) {
  const ctx = machine(t);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  ctx.forceAnswerMs = 1000;
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await until('the question', () => question(ctx), c.text);
  await free(ctx);
  chooseHome(ctx);
  await c.done;
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /a person chose home for the desktop meanwhile, so nothing was changed/);
  assert.doesNotMatch(c.text(), /cut 1|Quitting Claude/);
  assert.ok(alive(a.process), 'the minute was over, but the switch was not wanted any more');
  assert.strictEqual(userOf(ctx), 'u-home');
  assert.strictEqual(question(ctx), null);
});

for (const answer of ['another account', 'a no'])
  test('after the wait everything is asked again before the first signal: ' + answer, posix, async function (t) {
    const ctx = machine(t);
    shortNaps(t, 5000);
    const a = await session(t, ctx, 'report');
    a.set('busy');
    ctx.forceAnswerMs = 200;
    // A job holds the switch back when the question is answered already: here the cut is allowed and has not begun.
    config.set(ctx, 'desktop.criticalWaitSeconds', '30');
    const id = 'j-20261224-130000-abcdef';
    const dir = path.join(runner.runnerDir(ctx), 'jobs');
    const job = { version: 1, id: id, owner: 'script:made-up', ownerName: 'made-up', tool: 'claude-desktop' };
    Object.assign(job, { cmd: ['true'], cwd: ctx.home, criticalSelf: true, state: 'running', pid: process.pid });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(Object.assign(job, { startedAtMs: Date.now() })));
    const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
    try {
      await until('the switch gate', () => /the switch waits/.test(c.text()));
      assert.strictEqual(JSON.parse(fs.readFileSync(question(ctx), 'utf8')).answer, true, 'the cut is allowed');
      await free(ctx);
      assert.ok(alive(a.process));
      if (answer === 'a no') assert.deepStrictEqual(fa.keepAgents(ctx), { kept: ['work'], late: [] });
      else chooseHome(ctx);
    } finally {
      runner.critical(ctx, id, false);
    }
    if (answer === 'a no') {
      await until('the switch waits for the agent', () => /waiting until they are done/.test(c.text()));
      assert.ok(alive(a.process));
      await free(ctx);
      a.set('idle');
    }
    await c.done;
    assert.ok(alive(a.process), c.text());
    assert.doesNotMatch(c.text(), /cut 1/);
    if (answer === 'a no') return assert.strictEqual(userOf(ctx), 'u-work', 'the agent was done');
    assert.strictEqual(process.exitCode, 1);
    assert.match(c.text(), /Claude was not closed: a person chose home .*nothing was changed/);
    assert.doesNotMatch(c.text(), /Quitting Claude/);
    assert.strictEqual(userOf(ctx), 'u-home');
  });

// Saved logins of the app, and the one it has now. -> the text of the latter
function appLogins(ctx) {
  ctx.run = (bin) => ({ code: bin === CHANNEL ? 0 : 1, stdout: '', stderr: '' });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  for (const n of ['home', 'work']) {
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': 'app-login-' + n }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'sessionKey=MADE-UP');
  }
  // The app is signed out: a login that cannot be told from a saved one would stop the switch before any question.
  const live = JSON.stringify({ 'oauth:tokenCacheV2': 'app-login-home' });
  fs.writeFileSync(appauth.configPath(ctx), live);
  return live;
}

test('--only app: no lock is held while the question is up, and a choice made then ends it', posix, async function (t) {
  const ctx = machine(t);
  shortNaps(t, 2000);
  const live = appLogins(ctx);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  ctx.forceAnswerMs = 1500;
  const c = command(t, ctx, ['work', '--only', 'app', '--force-after=0']);
  await until('the question', () => question(ctx), c.text);
  await free(ctx);
  await free(ctx, 'claude-desktop');
  assert.ok(alive(a.process));
  chooseHome(ctx);
  await c.done;
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /a person chose home/);
  assert.ok(alive(a.process), c.text());
  assert.strictEqual(fs.readFileSync(appauth.configPath(ctx), 'utf8'), live);
  assert.strictEqual(desktoprestart.readPending(ctx), null);
});

test('--only app: a switch that fails after the cut says that sessions were cut', posix, async function (t) {
  const ctx = machine(t);
  shortNaps(t, 2000);
  appLogins(ctx);
  const a = await session(t, ctx, 'report');
  a.set('busy');
  ctx.forceAnswerMs = 1000;
  const c = command(t, ctx, ['work', '--only', 'app', '--force-after=0']);
  await until('the question', () => question(ctx), c.text);
  fs.rmSync(appauth.profilePath(ctx, 'work')); // the login cannot be put in place any more
  await c.done;
  assert.ok(!alive(a.process), c.text());
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /The desktop app was not switched \(apply-failed: .*1 working session\(s\) had been cut\./);
});

test('--force and --force-after exclude each other', async function (t) {
  const ctx = machine(t);
  const c = command(t, ctx, ['work', '--force', '--force-after']);
  await c.done;
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /--force leaves Claude open and --force-after closes it: give only one of them/);
  assert.strictEqual(userOf(ctx), 'u-home');
});
