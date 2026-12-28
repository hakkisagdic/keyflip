// keyflip only writes down which Desktop sessions should go on. The message comes from a scheduled task of Claude, which
// keyflip cannot make. Where it is not set up that is said: when the setting is switched on and after a switch (FAB-4800).
// Made-up accounts and ids only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as cli from '../src/cli.js';
import * as config from '../src/config.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as mcp from '../src/mcp.js';
import * as profiles from '../src/profiles.js';
import { TASK, taskNote, taskState } from '../src/resumetask.js';

const NOW = Date.now();
const uuid = (c, n) => [c.repeat(8), c.repeat(4), '4' + c.repeat(3), '8' + c.repeat(3), String(n).repeat(12)].join('-');
const IDS = {
  'acct-a': { org: uuid('a', 1), account: uuid('a', 2) },
  'acct-b': { org: uuid('b', 1), account: uuid('b', 2) },
};

function mac(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true, run: () => ({ code: 1, stdout: '', stderr: '' }) });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  for (const n of Object.keys(IDS)) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.test',
      userID: 'u-' + n,
      oauthAccount: { organizationUuid: IDS[n].org, accountUuid: IDS[n].account },
    });
    fs.writeFileSync(appauth.profilePath(ctx, n), '{}');
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'x');
  }
  return {
    ctx: ctx,
    prompt: function () {
      const dir = path.join(ctx.claudeDir || path.join(ctx.home, '.claude'), 'scheduled-tasks', TASK);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: x\n---\n');
    },
    list: function (n, text) {
      const dir = path.join(ctx.appDataDir, 'claude-code-sessions', IDS[n].account, IDS[n].org);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'scheduled-tasks.json'), typeof text === 'string' ? text : JSON.stringify(text));
    },
  };
}
const entry = (more) => Object.assign({ id: TASK, cronExpression: '*/10 * * * *', enabled: true }, more);

test('the state of the task: what the files say, and unknown where they say nothing', function (t) {
  const m = mac(t);
  const is = (n) => taskState(m.ctx, n);
  assert.strictEqual(is('acct-a'), 'missing');
  m.list('acct-a', [entry()]);
  assert.strictEqual(is('acct-a'), 'missing', 'a task whose instructions are gone does nothing');
  m.prompt();
  assert.strictEqual(is('acct-a'), 'ready');
  assert.strictEqual(is('acct-b'), 'unknown', 'no list for this account');
  for (const list of [[entry()], { scheduledTasks: [entry()] }, { tasks: [{ id: 'other' }, entry()] }]) {
    m.list('acct-b', list);
    assert.strictEqual(is('acct-b'), 'ready', JSON.stringify(list));
  }
  m.list('acct-b', { scheduledTasks: [entry({ enabled: false })] });
  assert.strictEqual(is('acct-b'), 'paused');
  m.list('acct-b', { scheduledTasks: [{ id: 'other', enabled: true }] });
  assert.strictEqual(is('acct-b'), 'other-account');
  m.list('acct-b', { scheduledTasks: [] });
  assert.strictEqual(is('acct-b'), 'other-account');
  for (const odd of [
    '{',
    '7',
    'null',
    { version: 3 },
    { scheduledTasks: 'none' },
    { scheduledTasks: [{ name: TASK }] },
  ]) {
    m.list('acct-b', odd);
    assert.strictEqual(is('acct-b'), 'unknown', JSON.stringify(odd));
  }
});

test('the note: nothing when the task is ready everywhere, plain words otherwise', function (t) {
  const m = mac(t);
  assert.match(
    taskNote(m.ctx, ['acct-a', 'acct-b']),
    /will not go on by themselves.*no scheduled task "keyflip-desktop-resume"/s,
  );
  m.prompt();
  m.list('acct-a', [entry()]);
  m.list('acct-b', []);
  const one = taskNote(m.ctx, ['acct-a', 'acct-b']);
  assert.match(one, /acct-b/);
  assert.doesNotMatch(one, /acct-a/);
  m.list('acct-b', [entry({ enabled: false })]);
  assert.match(taskNote(m.ctx, ['acct-b']), /paused/);
  m.list('acct-b', '{');
  assert.match(taskNote(m.ctx, ['acct-b']), /cannot tell/);
  m.list('acct-b', [entry()]);
  assert.strictEqual(taskNote(m.ctx, ['acct-a', 'acct-b']), null);
});

async function run(ctx, argv) {
  const out = [];
  const was = [process.stdout.write, process.stderr.write, process.exitCode];
  const take = (stream, own) =>
    function (c, enc, cb) {
      if (typeof c !== 'string') return own.call(stream, c, enc, cb);
      out.push(c);
      const done = typeof enc === 'function' ? enc : cb;
      if (done) done();
      return true;
    };
  process.stdout.write = take(process.stdout, was[0]);
  process.stderr.write = take(process.stderr, was[1]);
  process.exitCode = 0;
  try {
    await cli.main(argv, ctx);
    return out.join('');
  } finally {
    process.stdout.write = was[0];
    process.stderr.write = was[1];
    process.exitCode = was[2];
  }
}

test('switching the setting on says it, on the command line, as JSON and over MCP', async function (t) {
  const m = mac(t);
  const set = ['config', 'set', 'desktop.resumeAtLimit'];
  assert.match(await run(m.ctx, set.concat('true')), /will not go on by themselves/);
  assert.strictEqual(config.get(m.ctx, 'desktop.resumeAtLimit'), true, 'it is set all the same');
  const json = JSON.parse((await run(m.ctx, set.concat('true', '--json'))).trim());
  assert.match(json.set.note, /will not go on by themselves/);
  assert.doesNotMatch(await run(m.ctx, set.concat('false')), /go on/);
  assert.doesNotMatch(await run(m.ctx, ['config', 'set', 'desktop.idleQuietSeconds', '60']), /go on/);
  const tool = mcp.TOOLS.find((x) => x.name === 'keyflip_config_set');
  const r = await tool.run(m.ctx, { key: 'desktop.resumeAtLimit', value: 'true', confirm: true });
  assert.match(r.set.note, /will not go on by themselves/);
  m.prompt();
  Object.keys(IDS).forEach((n) => m.list(n, [entry()]));
  assert.doesNotMatch(await run(m.ctx, set.concat('true')), /go on/);
});

test('the setting does nothing while desktop.resumeAfterSwitch is off, and that is said, whichever comes last', async function (t) {
  const m = mac(t);
  m.prompt();
  ['acct-a', 'acct-b'].forEach((n) => m.list(n, [entry()]));
  const set = async function (key, value) {
    const params = { name: 'keyflip_config_set', arguments: { key: key, value: value, confirm: true } };
    const r = await mcp.handle(m.ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: params }, {});
    return r.result.structuredContent.set.note;
  };
  assert.strictEqual(await set('desktop.resumeAfterSwitch', 'false'), undefined);
  assert.match(await set('desktop.resumeAtLimit', 'true'), /desktop\.resumeAfterSwitch is off/);
  assert.strictEqual(await set('desktop.resumeAfterSwitch', 'true'), undefined);
  assert.strictEqual(await set('desktop.resumeAtLimit', 'true'), undefined);
  assert.match(await set('desktop.resumeAfterSwitch', 'false'), /desktop\.resumeAfterSwitch is off/);
});

test('switching the record on last says that the scheduled task is missing, too', async function (t) {
  const m = mac(t);
  const set = (key, value) => run(m.ctx, ['config', 'set', key, value]);
  await set('desktop.resumeAfterSwitch', 'false');
  assert.match(await set('desktop.resumeAtLimit', 'true'), /desktop\.resumeAfterSwitch is off/);
  assert.match(await set('desktop.resumeAfterSwitch', 'true'), /will not go on by themselves/);
  await set('desktop.resumeAtLimit', 'false');
  assert.doesNotMatch(await set('desktop.resumeAfterSwitch', 'true'), /go on/);
});

test('after a switch one line says how many sessions wait, and nothing when the task is there or nobody waits', async function (t) {
  for (const source of ['desktop-quota', undefined]) {
    for (const [ready, waits] of [
      [false, true],
      [true, true],
      [false, false],
    ]) {
      const m = mac(t);
      config.set(m.ctx, 'desktop.resumeAtLimit', true);
      if (ready) {
        m.prompt();
        m.list('acct-b', [entry()]);
      }
      const claude = m.ctx.claudeDir || path.join(m.ctx.home, '.claude');
      const line = {
        type: 'assistant',
        isApiErrorMessage: true,
        timestamp: new Date(NOW - 60e3).toISOString(),
        quotaLimits: { status: waits ? 'rejected' : 'allowed' },
        message: { content: 'x' },
      };
      fs.mkdirSync(path.join(claude, 'projects', '-w'), { recursive: true });
      fs.writeFileSync(path.join(claude, 'projects', '-w', 'sess-1.jsonl'), JSON.stringify(line) + '\n');
      fs.mkdirSync(path.join(m.ctx.home, '.claude', 'sessions'), { recursive: true });
      fs.writeFileSync(
        path.join(m.ctx.home, '.claude', 'sessions', process.pid + '.json'),
        JSON.stringify({
          pid: process.pid,
          entrypoint: 'claude-desktop',
          status: 'idle',
          sessionId: 'sess-1',
          cwd: '/w',
          hostSessionId: 'local_1',
        }),
      );
      const told = [];
      let running = true;
      desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch', source: source });
      const r = await desktoprestart.processPending(m.ctx, {
        notify: async (_event, message) => void told.push(message),
        gate: false,
        ui: null,
        resume: null,
        notice: null,
        waitMs: 1,
        openWaitMs: 1,
        pollMs: 1,
        turnWaitSeconds: 0,
        detector: { check: () => ({ busy: false, reason: 'idle' }) },
        desktopAccount: source ? undefined : () => 'acct-a',
        isRunning: () => running,
        quit: async () => void (running = false),
        open: async () => void (running = true),
        kinds: { account: async () => ({ ok: true }) },
        signedIn: async () => true,
      });
      const what = JSON.stringify([source, ready, waits, r, told]);
      assert.strictEqual(r.state, 'restarted', what);
      const said = told.filter((x) => /will not go on by themselves/.test(x));
      assert.strictEqual(said.length, !ready && waits ? 1 : 0, what);
      if (said.length) assert.match(said[0], /^1 Desktop session/);
    }
  }
});
