// `keyflip <account> --force-after`: the switch of all surfaces, as a whole command. The rules are in forceafter.test.js.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { makeCtx, writeClaude } from './helpers.js';
import * as cli from '../src/cli.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as fa from '../src/forceafter.js';
import * as lock from '../src/lock.js';
import * as profiles from '../src/profiles.js';

const posix = { skip: process.platform === 'win32' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const idOf = (name) => 'local_' + name;
const alive = (p) => p.exitCode === null && p.signalCode === null;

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
  const p = spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); console.log('up')"], {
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
async function until(what, pred) {
  for (let i = 0; i < 2000; i++) {
    if (pred()) return;
    await sleep(5);
  }
  assert.fail('did not happen: ' + what);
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
  await until('the question', () => question(ctx));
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
  await until('the question', () => question(ctx));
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
  const was = [process.stdin, process.stderr].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY')]);
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
  t.after(() =>
    was.forEach(function ([s, d]) {
      if (d) Object.defineProperty(s, 'isTTY', d);
      else delete s.isTTY;
    }),
  );
  const c = command(t, ctx, ['work', '--force-after=0', '--no-verify']);
  await c.done;
  assert.match(c.text(), /To wait until it is done: keyflip agent wait/);
  assert.doesNotMatch(c.text(), /Cut it and switch\?/);
});

test('--force and --force-after exclude each other', async function (t) {
  const ctx = machine(t);
  const c = command(t, ctx, ['work', '--force', '--force-after']);
  await c.done;
  assert.strictEqual(process.exitCode, 1);
  assert.match(c.text(), /--force leaves Claude open and --force-after closes it: give only one of them/);
  assert.strictEqual(userOf(ctx), 'u-home');
});
