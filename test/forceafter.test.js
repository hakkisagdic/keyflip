// --force-after: a switch waits for a working agent only so long, asks, and cuts it on a yes or on no answer.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { createInterface } from 'readline';
import { PassThrough } from 'stream';
import { spawn } from 'child_process';
import { once } from 'events';
import { makeCtx, writeClaude } from './helpers.js';
import * as cli from '../src/cli.js';
import { emitNotice } from '../src/desktopnotice.js';
import * as config from '../src/config.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as fa from '../src/forceafter.js';
import * as journal from '../src/kfagent/journal.js';
import * as profiles from '../src/profiles.js';

const MIN = 60000;
const T = Date.now();
const ID = 'local_11111111-1111-4111-8111-111111111111';

function machine(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ctx.home, '.claude', 'sessions'), { recursive: true });
  return ctx;
}
function session(ctx, o) {
  const s = Object.assign(
    { pid: process.pid, entrypoint: 'claude-desktop', status: 'busy', name: 'report', hostSessionId: ID },
    o,
  );
  fs.writeFileSync(path.join(ctx.home, '.claude', 'sessions', s.pid + '.json'), JSON.stringify(s));
  return s;
}

// A desktop switch through the agent on a clock of its own. said: { at: answer } in minutes since the start.
function switching(ctx, o) {
  const log = [];
  let running = true;
  let now = T;
  let busy = true;
  let asked = 0;
  let answer = null;
  const force = o.force && {
    afterMs: MIN,
    answerMs: MIN,
    asker: {
      pid: process.pid,
      answer: () => answer,
      ask: (text) => {
        asked++;
        log.push('ask ' + (now - T) / MIN);
        assert.match(text, /^1 Claude session is still working: report/);
      },
      close: () => {},
    },
    stop: async (list) => void log.push('cut ' + list.map((s) => s.name)),
  };
  const deps = {
    isRunning: () => running,
    quit: async () => {
      log.push('quit ' + (now - T) / MIN);
      running = false;
    },
    open: () => void (running = true),
    notify: async (_e, m) => void log.push('told ' + m),
    kinds: { account: async () => ({ ok: true }) },
    detector: {
      check: () => (busy ? { busy: true, reason: 'busy', sessions: [{ hostSessionId: ID }] } : { busy: false }),
    },
    sessions: () => (busy ? [{ entrypoint: 'claude-desktop', status: 'busy', name: 'report', hostSessionId: ID }] : []),
    gate: false,
    pollMs: 1,
    waitMs: 1,
    openWaitMs: 1,
    desktopAccount: undefined,
    force: force,
  };
  return {
    log: log,
    asked: () => asked,
    idle: () => void (busy = false),
    run: async function (minutes) {
      const n = Math.round(minutes * 6); // every 10 s
      for (let i = 0; i <= n; i++) {
        now = T + (i * MIN) / 6;
        answer = o.said && now - T >= o.said[0] * MIN ? o.said[1] : null;
        if (o.idleAt !== undefined && now - T >= o.idleAt * MIN) busy = false;
        const out = await desktoprestart.processPending(ctx, Object.assign({}, deps, { nowMs: now }));
        if (out.state !== 'deferred') return out;
      }
      return { state: 'deferred' };
    },
  };
}
const byHand = (ctx) =>
  desktoprestart.request(ctx, {
    kind: 'account',
    target: 'work',
    reason: 'manual',
    source: desktoprestart.DESKTOP_MANUAL_SOURCE,
  });

test('the flag: 60 seconds unless it says otherwise', function () {
  assert.deepStrictEqual(fa.parse(['work', '--restart']), { seconds: null, rest: ['work', '--restart'] });
  assert.deepStrictEqual(fa.parse(['work', '--force-after']), { seconds: 60, rest: ['work'] });
  assert.deepStrictEqual(fa.parse(['work', '--force-after=5', '-y']), { seconds: 5, rest: ['work', '-y'] });
  assert.deepStrictEqual(fa.parse(['work', '--force-after', '90']), { seconds: 90, rest: ['work'] });
  for (const bad of ['--force-after=', '--force-after=soon', '--force-after=-1', '--force-after=999999'])
    assert.match(fa.parse(['work', bad]).error, /takes a number of seconds/);
});

test('without the flag nothing changes: ten minutes at the turn edge, no question', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, {});
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['quit 10']);
});

test('no answer: asked after a minute, cut after one more, and the session is recorded for the resume', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'cut report', 'quit 2']);
  assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, [ID]);
  assert.strictEqual(desktoprestart.readResume(ctx).record.to, 'work');
});

test('yes: cut at once', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, said: [1.5, true] });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'cut report', 'quit 1.5']);
});

test('no: never cut and not asked again; the switch comes when the agent is done, also from another process', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, said: [1.5, false] });
  assert.strictEqual((await s.run(30)).state, 'deferred');
  assert.deepStrictEqual(s.log, ['ask 1']);
  assert.match(journal.listOpen(ctx)[0].reason, /until the 1 busy session\(s\) are done, as you chose/);
  assert.strictEqual(emitNotice(ctx, { sessionId: 's1' }).reason, 'agents-kept');
  const service = switching(ctx, { idleAt: 45 });
  assert.strictEqual((await service.run(60)).state, 'restarted');
  assert.deepStrictEqual(service.log, ['quit 45']);
});

test('an account at 100%: asked as well, and a no outlasts its short grace', async function (t) {
  for (const no of [false, true]) {
    const ctx = machine(t);
    desktoprestart.request(ctx, {
      kind: 'account',
      target: 'work',
      reason: 'manual',
      source: desktoprestart.DESKTOP_MANUAL_SOURCE,
      exhausted: true,
    });
    const s = switching(ctx, { force: true, said: no ? [1.5, false] : undefined });
    assert.strictEqual((await s.run(10)).state, no ? 'deferred' : 'restarted');
    assert.deepStrictEqual(s.log, no ? ['ask 1'] : ['ask 1', 'cut report', 'quit 2']);
  }
});

test('a no that an earlier switch left behind does not count', async function (t) {
  const ctx = machine(t);
  const force = fa.create(ctx, { seconds: 60, notify: async () => {} });
  await force.asker.ask('x', MIN, 'work');
  assert.strictEqual(fa.keepAgents(ctx), 'work');
  const state = { startedAt: T };
  const sessions = [{ name: 'report' }];
  assert.strictEqual(await fa.look(ctx, force, state, sessions, 'work', T + 1), 'wait');
  assert.strictEqual(await fa.look(ctx, force, state, sessions, 'work', T + MIN), 'wait');
  assert.strictEqual(await fa.look(ctx, force, state, sessions, 'work', T + 2 * MIN), 'cut');
  assert.strictEqual(fa.keepAgents(ctx), null, 'nothing asks any more');
});

test('an agent that finishes while the question is up is not cut', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, idleAt: 1.5 });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'quit 1.5']);
});

test('a question whose terminal is gone was not answered: it is asked again', function () {
  const o = { now: T + 5 * MIN, afterMs: MIN, answerMs: MIN, answer: null };
  assert.strictEqual(fa.decide({ startedAt: T, askedAt: T + MIN, asker: 2 ** 22 + 7 }, o), 'ask');
  assert.strictEqual(fa.decide({ startedAt: T, askedAt: T + MIN, asker: process.pid }, o), 'cut');
  assert.strictEqual(fa.decide({ startedAt: T, askedAt: T + MIN, asker: null }, o), 'cut', 'a notification');
});

test('the background service never hangs: a notification, a minute, then the cut; `keyflip agent wait` keeps the agent', async function (t) {
  for (const keep of [false, true]) {
    const ctx = machine(t);
    config.set(ctx, 'desktop.forceAfterSeconds', '60');
    // The restart that follows a CLI switch: without the setting it waits for a busy agent for ever.
    desktoprestart.request(ctx, { kind: 'account', target: 'work', reason: 'autoswitch' });
    const s = switching(ctx, {});
    assert.strictEqual((await s.run(1)).state, 'deferred');
    assert.strictEqual(s.log.length, 1);
    assert.match(
      s.log[0],
      /^told 1 Claude session is still working: report\. Claude is closed in 60 s to switch to work/,
    );
    assert.match(s.log[0], /keyflip agent wait/);
    if (keep) await cli.main(['agent', 'wait'], ctx);
    const flow = journal.listOpen(ctx)[0];
    assert.strictEqual(flow.force.asker, null);
    const later = await s.run(8);
    assert.strictEqual(later.state, keep ? 'deferred' : 'restarted');
    assert.strictEqual(s.log.filter((l) => /^quit/.test(l)).length, keep ? 0 : 1);
  }
});

test('the setting off: the restart that follows a CLI switch waits as before', async function (t) {
  const ctx = machine(t);
  desktoprestart.request(ctx, { kind: 'account', target: 'work', reason: 'autoswitch' });
  const s = switching(ctx, {});
  assert.strictEqual((await s.run(60)).state, 'deferred');
  assert.ok(!s.log.some((l) => /^quit|still working/.test(l)));
  assert.strictEqual(journal.listOpen(ctx).length, 0);
});

test('the question on a terminal: yes, no, Enter, and a slip of the pen', async function (t) {
  const ctx = machine(t);
  for (const [typed, want] of [
    ['y\n', true],
    ['evet\n', true],
    ['\n', true],
    ['n\n', false],
    ['HAYIR\n', false],
    ['x\nhayır\n', false],
    ['', null],
  ]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const force = fa.create(ctx, {
      seconds: 60,
      terminal: { input: input, output: output, createInterface: createInterface },
    });
    force.asker.ask('1 Claude session is still working: report', 60000, 'work');
    assert.strictEqual(force.asker.answer(), null);
    input.write(typed);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(force.asker.answer(), want, JSON.stringify(typed));
    force.asker.close();
    assert.match(
      String(output.read()),
      /still working: report\.\nCut it and switch\? \[Y\/n\] \(no answer in 60 s means yes\)/,
    );
  }
});

// A process that looks like a Claude session of the app.
async function agent(t, ctx, name, code) {
  const file = path.join(ctx.home, name + '.mjs');
  fs.writeFileSync(file, code + "\nsetInterval(() => {}, 1000);\nconsole.log('up');\n");
  const p = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => p.kill('SIGKILL'));
  await once(p.stdout, 'data');
  return p;
}
const posix = { skip: process.platform === 'win32' };

test(
  'cutting: an interrupt first, a kill only for one that ignores it, and never a process that is no Claude',
  posix,
  async function (t) {
    const ctx = machine(t);
    const said = path.join(ctx.home, 'said');
    const nice = await agent(
      t,
      ctx,
      'claude-nice',
      `import fs from 'fs'; process.on('SIGINT', () => { fs.writeFileSync(${JSON.stringify(said)}, 'transcript saved'); process.exit(0); });`,
    );
    const stuck = await agent(
      t,
      ctx,
      'claude-stuck',
      "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});",
    );
    const other = await agent(t, ctx, 'editor', '');
    const list = [nice, stuck, other].map((p) => session(ctx, { pid: p.pid }));
    list.push(session(ctx, { pid: process.pid }));
    const ends = Promise.all([once(nice, 'exit'), once(stuck, 'exit')]);
    const r = await fa.create(ctx, { seconds: 1, notify: async () => {} }).stop(list, {
      steps: [
        ['SIGINT', 1000],
        ['SIGTERM', 300],
        ['SIGKILL', 2000],
      ],
    });
    const [[code], [, signal]] = await ends;
    assert.deepStrictEqual(r, { stopped: 2, left: 2 });
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.readFileSync(said, 'utf8'), 'transcript saved');
    assert.strictEqual(signal, 'SIGKILL');
    assert.strictEqual(other.exitCode, null);
  },
);

test('a session that ends its turn on the interrupt is left running', posix, async function (t) {
  const ctx = machine(t);
  const p = await agent(
    t,
    ctx,
    'claude-turn',
    `import fs from 'fs'; process.on('SIGINT', () => fs.writeFileSync(${JSON.stringify(
      path.join(ctx.home, '.claude', 'sessions'),
    )} + '/' + process.pid + '.json', JSON.stringify({ status: 'idle' })));`,
  );
  const r = await fa.create(ctx, { seconds: 1 }).stop([session(ctx, { pid: p.pid })]);
  assert.deepStrictEqual(r, { stopped: 1, left: 0 });
  assert.strictEqual(p.exitCode, null);
});

test('the switch of every surface asks too, and records what it cut', posix, async function (t) {
  const ctx = machine(t);
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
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
  const p = await agent(t, ctx, 'claude-busy', '');
  session(ctx, { pid: p.pid });
  const out = [];
  const was = process.stdout.write;
  process.stdout.write = function (c, ...more) {
    if (typeof c !== 'string') return was.call(process.stdout, c, ...more);
    out.push(c);
    return true;
  };
  // While the question is up another keyflip can work: the switch waits without the general lock.
  const lockFile = path.join(ctx.configDir, '.lock');
  let lockedWhileAsked = null;
  const seen = setInterval(function () {
    if (fs.existsSync(path.join(ctx.configDir, 'agent', 'cut-asked.json')))
      lockedWhileAsked = lockedWhileAsked || fs.existsSync(lockFile);
  }, 2);
  t.after(() => clearInterval(seen));
  const ended = once(p, 'exit');
  try {
    await cli.main(['work', '--force-after=0', '--no-verify'], ctx);
  } finally {
    process.stdout.write = was;
  }
  const text = out.join('');
  await ended;
  assert.match(text, /1 Claude session is still working: report/);
  assert.match(text, /cut 1 working session\(s\)/);
  assert.strictEqual(lockedWhileAsked, false);
  assert.ok(text.indexOf('cut 1') < text.indexOf('Quitting Claude'), text);
  assert.strictEqual(
    JSON.parse(fs.readFileSync(ctx.claudeJsonPath || path.join(ctx.home, '.claude.json'), 'utf8')).userID,
    'u-work',
  );
  assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, [ID]);
  process.exitCode = 0;
});

test('--force and --force-after exclude each other', async function (t) {
  const ctx = machine(t);
  profiles.write(ctx.configDir, { name: 'work', email: 'work@example.test', userID: 'u', oauthAccount: {} });
  await cli.main(['work', '--force', '--force-after'], ctx).catch(() => {});
  assert.strictEqual(process.exitCode, 1);
  process.exitCode = 0;
});
