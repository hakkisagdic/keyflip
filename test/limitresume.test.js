// FAB-4800: a session that stopped at a usage limit goes on after the switch. Everything on fakes: no account is
// switched, Claude Code does not run, and the clock is this file's own.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, assertPrivateMode } from './helpers.js';
import * as config from '../src/config.js';
import * as ledger from '../src/ledger.js';
import * as lr from '../src/limitresume.js';
import * as pace from '../src/pace.js';
import * as pacecli from '../src/pacecli.js';
import * as profiles from '../src/profiles.js';
import { writeLiveSince } from '../src/livesince.js';

const T0 = Date.parse('2026-12-28T09:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const ID = '1184228e-0440-415c-9450-b9327f077db0';
const LIMIT = JSON.stringify({ hook_event_name: 'StopFailure', error: "You've hit your session limit · resets 2pm" });
const LINES = {
  stopped: { type: 'assistant', isApiErrorMessage: true, message: { content: 'limit' } },
  waits: { type: 'system', content: 'Usage limit reached · set to continue automatically at 2pm' },
  loginChanged: { type: 'system', content: 'Automatic continue stopped · your login changed or ended' },
  cancelled: { type: 'system', content: 'Automatic continue cancelled · /rate-limit-options to wait again' },
  prompt: { type: 'user', message: { content: 'go on' } },
  answer: { type: 'assistant', message: { content: 'done' } },
  feedback: { type: 'user', isMeta: true, message: { content: 'hook' } },
  helper: { type: 'assistant', isSidechain: true, message: { content: 'x' } },
};

// One stopped session on the account `spent`. `at` maps a minute to what happens then.
function world(at, over) {
  const ctx = makeCtx(over && over.ctx);
  ['spent', 'fresh', 'third'].forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
  });
  config.set(ctx, 'pace.resumeAfterSwitch', true);
  writeLiveSince(ctx, { nowMs: T0 - HOUR });
  const file = path.join(ctx.home, 't.jsonl');
  // When the request that failed was sent: right after the last line before the error.
  const sent = over && over.sent !== undefined ? over.sent : T0 - MIN;
  const prompt = Object.assign({}, LINES.prompt, sent === null ? null : { timestamp: new Date(sent).toISOString() });
  fs.writeFileSync(file, JSON.stringify(prompt) + '\n' + JSON.stringify(LINES.stopped) + '\n');
  ctx.managedSettingsDir = path.join(ctx.home, 'managed');
  const w = { ctx, file, live: 'spent', nowMs: T0, told: [], alive: true, asked: 0, args: ['claude', ''] };
  // What Claude Code writes about itself: the conversation on the screen, and when a turn or a dialog changed last.
  w.shows = function (sessionId, touched) {
    const dir = path.join(ctx.claudeDir, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '77.json'), JSON.stringify({ sessionId: sessionId, statusUpdatedAt: touched }));
  };
  w.shows(ID, T0 - 1000);
  w.say = function (name) {
    fs.appendFileSync(file, JSON.stringify(LINES[name]) + '\n');
  };
  w.switchTo = function (name) {
    w.live = name;
    writeLiveSince(ctx, { nowMs: w.nowMs });
  };
  const todo = Object.keys(at || {}).map(function (m) {
    return { ms: Number(m) * MIN, act: at[m] };
  });
  w.go = function (o) {
    const start = w.nowMs;
    return lr.run(
      ctx,
      Object.assign(
        {
          sessionId: ID,
          transcript: file,
          text: LIMIT,
          entrypoint: 'cli',
          pid: 77,
          account: w.live,
          untilMs: start + 5 * HOUR,
        },
        o,
      ),
      {
        platform: (over && over.platform) || 'linux',
        now: function () {
          return w.nowMs;
        },
        sleep: async function (ms) {
          w.nowMs += ms;
          todo.forEach(function (t) {
            if (t.done || w.nowMs - start < t.ms) return;
            t.done = true;
            t.act(w);
          });
        },
        accountNow: async function () {
          w.asked += 1;
          return w.live;
        },
        pidAlive: function () {
          return w.alive;
        },
        argsOf: function () {
          return w.args;
        },
        hasRoom: async function (name) {
          return !!(over && over.room) && over.room === name;
        },
        ownLogin: over && over.ownLogin,
        notify: async function (_c, event, payload) {
          w.told.push([event, payload]);
        },
      },
    );
  };
  return w;
}
const toFresh = function (w) {
  w.switchTo('fresh');
};

test('a stopped session goes on once the login moved, with one notice and one ledger line', async function () {
  const w = world({
    10: function (x) {
      ['waits', 'loginChanged', 'feedback', 'helper'].forEach(x.say);
      toFresh(x);
    },
  });
  const r = await w.go();
  assert.deepStrictEqual(r, { resume: true, reason: 'switched', account: 'fresh' });
  assert.ok(w.nowMs >= T0 + 10 * MIN + lr.SETTLE_MS.other && w.nowMs < T0 + 11 * MIN, String(w.nowMs - T0));
  assert.strictEqual(w.told.length, 1);
  assert.strictEqual(w.told[0][0], 'switch');
  assert.ok(!/\n|@|fresh|spent/.test(w.told[0][1].message));
  const ev = ledger.query(w.ctx, { kind: 'limit.resume' });
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].account, 'fresh');
  assertPrivateMode(lr.statePath(w.ctx, ID));
  assert.ok(!fs.readFileSync(lr.statePath(w.ctx, ID), 'utf8').includes('@'));
});

test('on macOS it waits until Claude Code has forgotten the old Keychain reading', async function () {
  const w = world({ 10: toFresh }, { platform: 'darwin' });
  assert.strictEqual((await w.go()).resume, true);
  assert.ok(w.nowMs - (T0 + 10 * MIN) >= 30000);
});

test('off by default, and off means that nothing is read or written', async function () {
  assert.strictEqual(config.get(makeCtx(), 'pace.resumeAfterSwitch'), false);
  const w = world({ 1: toFresh });
  config.set(w.ctx, 'pace.resumeAfterSwitch', false);
  assert.strictEqual((await w.go()).reason, 'off');
  assert.strictEqual(w.nowMs, T0);
  assert.ok(!fs.existsSync(path.join(w.ctx.configDir, lr.LIMIT_RESUME_DIR)));
});

test('no wake without a switch: the limit ends, or the hook comes to its own end', async function () {
  const w = world();
  assert.strictEqual((await w.go({ untilMs: T0 + 2 * HOUR })).resume, false);
  assert.ok(Math.abs(w.nowMs - (T0 + 2 * HOUR)) <= lr.POLL_MS);
  const x = world();
  assert.strictEqual((await x.go({ untilMs: T0 + 100 * HOUR })).resume, false);
  assert.ok(x.nowMs - T0 < 6 * HOUR);
});

test('a session that is not known to stand still is left alone', async function () {
  for (const what of ['prompt', 'answer', 'cancelled']) {
    const w = world({
      5: function (x) {
        x.say(what);
      },
      10: toFresh,
    });
    assert.strictEqual((await w.go()).resume, false, what);
    assert.strictEqual(w.told.length, 0, what);
  }
  const cut = world({
    10: function (x) {
      fs.writeFileSync(x.file, '');
      toFresh(x);
    },
  });
  assert.strictEqual((await cut.go()).resume, false);
  const gone = world({
    10: function (x) {
      fs.rmSync(x.file);
      toFresh(x);
    },
  });
  assert.strictEqual((await gone.go()).resume, false);
});

test('another conversation on the screen is never the one that goes on', async function () {
  const acts = {
    '/clear or /resume': (x) => x.shows(ID.replace(/^1/, '2'), T0 + 5 * MIN),
    '/rewind, or any dialog': (x) => x.shows(ID, T0 + 5 * MIN),
    'no record': (x) => fs.rmSync(path.join(x.ctx.claudeDir, 'sessions', '77.json')),
  };
  for (const [what, act] of Object.entries(acts)) {
    const w = world({ 5: act, 10: toFresh });
    const r = await w.go();
    assert.strictEqual(r.resume, false, what);
    assert.match(r.reason, /another conversation|used the session/, what);
    assert.strictEqual(w.told.length, 0, what);
    assert.strictEqual(ledger.query(w.ctx, { kind: 'limit.resume' }).length, 0, what);
  }
  const w = world({ 10: toFresh });
  assert.match((await w.go({ pid: undefined })).reason, /which process/);
});

test('a conversation whose own last turn ended well is not woken by the limit of a helper', async function () {
  const w = world({ 10: toFresh });
  const done = Object.assign({}, LINES.answer, { message: { content: 'done', stop_reason: 'end_turn' } });
  fs.writeFileSync(w.file, JSON.stringify(LINES.prompt) + '\n' + JSON.stringify(done) + '\n');
  assert.match((await w.go()).reason, /did not end at the limit/);
  assert.strictEqual((await world({ 10: toFresh }).go({ agentId: 'a1b2' })).reason, 'the limit of a subagent');
});

test('automatic continue that is off anywhere Claude Code reads it is off here', async function () {
  const OFF = '{"autoContinueAtUsageLimit":false}';
  const ON = '{"autoContinueAtUsageLimit":true}';
  const put = function (w, rel, text) {
    const f = path.join(w.ctx.home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  const cases = [
    [false, (w) => (w.args = ['claude', '--settings', OFF, ''])],
    [false, (w) => (w.args = ['claude', '--settings=' + OFF, ''])],
    [false, (w) => (w.args = ['claude', '--settings', put(w, 'my own.json', OFF), ''])],
    [false, (w) => (w.args = ['claude', '--settings', '/no/such/file', ''])],
    // macOS: one line, so where a value ends has to be found
    [false, (w) => (w.args = 'claude --settings {"autoContinueAtUsageLimit": false} --model opus')],
    [false, (w) => (w.args = 'claude --settings ' + put(w, 'my own.json', OFF) + ' --model opus')],
    [false, (w) => (w.args = 'claude --settings /no/such/file --model opus')],
    [false, (w) => (w.args = null)],
    [false, (w) => put(w, 'managed/managed-settings.json', OFF)],
    [false, (w) => put(w, 'managed/managed-settings.d/10-team.json', OFF)],
    [false, (w) => put(w, '.claude/remote-settings.json', OFF)],
    [false, (w) => put(w, 'work/.claude/settings.json', OFF)],
    [false, (w) => put(w, 'work/.claude/settings.local.json', ON)], // a project cannot turn it on: this turns it off
    [true, (w) => (w.args = 'claude --settings {"model": "a b"} --model opus')],
    [true, (w) => (w.args = ['claude', '--settings', put(w, 'my own.json', '{}'), ''])],
    [true, (w) => (w.args = 'claude --model opus')],
    [true, (w) => put(w, 'work/.claude/settings.json', '{"model":"opus"}')],
    [true, (w) => (put(w, '.claude/settings.json', ON), put(w, 'work/.claude/settings.json', OFF))],
  ];
  for (const [on, prepare] of cases) {
    const w = world({ 1: toFresh });
    prepare(w);
    const r = await w.go({ projectDir: path.join(w.ctx.home, 'work'), cwd: w.ctx.home });
    assert.strictEqual(r.resume, on, String(prepare));
    if (!on) assert.strictEqual(r.reason, 'autoContinueAtUsageLimit is off');
  }
  // the program is asked again before the session goes on
  const late = world({ 1: (x) => (toFresh(x), put(x, '.claude/settings.json', OFF)) });
  assert.strictEqual((await late.go()).reason, 'switched off meanwhile');
});

test('an ended session, and a wait that a later stop replaced', async function () {
  const w = world({
    5: function (x) {
      x.alive = false;
    },
    10: toFresh,
  });
  assert.strictEqual((await w.go()).reason, 'the session has ended');
  const x = world({
    5: function (y) {
      const st = lr.readState(y.ctx, ID);
      st.waiter = 'another';
      fs.writeFileSync(lr.statePath(y.ctx, ID), JSON.stringify(st));
    },
    10: toFresh,
  });
  assert.match((await x.go()).reason, /later stop/);
});

test('it never goes back on an account at whose limit the session stopped', async function () {
  const w = world({ 10: toFresh });
  assert.strictEqual((await w.go()).resume, true);
  // fresh is at its limit too, half an hour later; the switch goes back, and only then on to a third account
  w.nowMs += 30 * MIN;
  const back = w.nowMs;
  const at = {
    10: function (x) {
      x.switchTo('spent');
    },
    40: function (x) {
      x.switchTo('third');
    },
  };
  const w2 = Object.assign(world(at, { ctx: { home: w.ctx.home, configDir: w.ctx.configDir } }), { live: 'fresh' });
  w2.nowMs = back;
  const r = await w2.go();
  assert.deepStrictEqual([r.resume, r.account], [true, 'third']);
  assert.ok(w2.nowMs >= back + 40 * MIN);
});

test('renewing the login of the same account is no switch', async function () {
  const w = world({
    10: function (x) {
      x.switchTo('spent');
    },
  });
  assert.strictEqual((await w.go({ untilMs: T0 + HOUR })).resume, false);
  assert.strictEqual(w.asked, 1);
});

test('an account that pace has marked spent is waited out', async function () {
  const w = world({ 10: toFresh });
  await pace.noteLimit(w.ctx, 'fresh', 'quota', { nowMs: T0, untilMs: T0 + 3 * HOUR });
  assert.strictEqual((await w.go({ untilMs: T0 + HOUR })).resume, false);
});

test('at most two wakes in five hours, and none right after one that did not help', async function () {
  const w = world({ 1: toFresh });
  assert.strictEqual((await w.go()).resume, true);

  const x = world({ 1: toFresh });
  fs.mkdirSync(path.join(x.ctx.configDir, lr.LIMIT_RESUME_DIR), { recursive: true });
  const put = function (wakes) {
    fs.writeFileSync(lr.statePath(x.ctx, ID), JSON.stringify({ wakes: wakes }));
  };
  put([T0 - 2 * HOUR, T0 - HOUR]);
  assert.match((await x.go()).reason, /2 times/);
  put([T0 - 6 * HOUR, T0 - HOUR]);
  assert.strictEqual((await x.go()).resume, true);
});

test('a limit that arrives right after the switch belongs to the old account', async function () {
  const w = world();
  w.switchTo('fresh');
  w.nowMs += 10000;
  await pace.noteLimit(w.ctx, 'fresh', 'quota', { nowMs: w.nowMs, untilMs: T0 + 3 * HOUR }); // what the other hook does
  const r = await w.go();
  assert.deepStrictEqual([r.resume, r.account], [true, 'fresh']);
  assert.deepStrictEqual(lr.readState(w.ctx, ID).hits, {});
});

test('another switch before the first look: the mark on that account counts again', async function () {
  const w = world({ 0.05: (x) => x.switchTo('third') });
  w.switchTo('fresh');
  w.nowMs += 10000;
  await pace.noteLimit(w.ctx, 'third', 'quota', { nowMs: w.nowMs, untilMs: T0 + 3 * HOUR });
  assert.strictEqual((await w.go({ untilMs: T0 + HOUR })).resume, false);
});

test('a limit of the new account, right after the switch, is waited out like any other', async function () {
  const at = {
    20: function (x) {
      x.switchTo('third');
    },
  };
  for (const [what, over, wakes] of [
    ['sent after the switch', { sent: T0 - 9000 }, false],
    ['sent before it', { sent: T0 - 11000 }, true],
    // macOS: Claude Code may still have used the login it had read before.
    ['macOS, sent after it, no reading of the new account', { sent: T0 - 9000, platform: 'darwin' }, false],
    ['macOS, sent after it, the new account has room', { sent: T0 - 9000, platform: 'darwin', room: 'fresh' }, true],
    ['not known when it was sent', { sent: null }, false],
    ['not known when, the new account has room', { sent: null, room: 'fresh' }, true],
  ]) {
    const w = world(at, over);
    writeLiveSince(w.ctx, { nowMs: T0 - 10000 });
    w.live = 'fresh';
    const r = await w.go();
    assert.deepStrictEqual([r.resume, r.account], [true, wakes ? 'fresh' : 'third'], what);
    assert.strictEqual(w.nowMs < T0 + 5 * MIN, wakes, what);
  }
});

test('stopped again right after it was woken: that is written down, and the next switch wakes it once more', async function () {
  const w = world({ 1: toFresh });
  assert.strictEqual((await w.go()).resume, true);
  w.nowMs += 5000;
  const next = world(
    {
      10: function (x) {
        x.switchTo('spent');
      },
      20: function (x) {
        x.switchTo('third');
      },
    },
    { ctx: { home: w.ctx.home, configDir: w.ctx.configDir }, sent: null, room: 'fresh' },
  );
  writeLiveSince(w.ctx, { nowMs: w.nowMs - 9000 });
  next.live = 'fresh';
  const start = (next.nowMs = w.nowMs);
  const r = await next.go();
  assert.deepStrictEqual([r.resume, r.account], [true, 'third']);
  assert.ok(next.nowMs >= start + 20 * MIN);
  assert.deepStrictEqual(Object.keys(lr.readState(w.ctx, ID).hits).sort(), ['fresh', 'spent']);
});

test('a second saved copy of the same account is no other account', async function () {
  const w = world({
    10: function (x) {
      x.switchTo('copy');
    },
    20: toFresh,
  });
  const who = (org) => ({ emailAddress: 'spent@example.test', accountUuid: 'u-1', organizationUuid: org });
  profiles.write(w.ctx.configDir, { name: 'spent', oauthAccount: who('o-1') });
  profiles.write(w.ctx.configDir, { name: 'copy', oauthAccount: who('o-1') });
  assert.strictEqual((await w.go()).account, 'fresh');

  // The limit came in right after that switch: the ledger still knows what was live before.
  const x = world({ 20: toFresh });
  ['spent', 'copy'].forEach(function (n, i) {
    profiles.write(x.ctx.configDir, { name: n, oauthAccount: who('o-1') });
    const swap = { kind: 'switch.swap', tool: 'claude', surface: 'cli', account: n, result: 'ok' };
    ledger.append(x.ctx, swap, { nowMs: T0 - (i ? 10000 : HOUR) });
  });
  writeLiveSince(x.ctx, { nowMs: T0 - 10000 });
  x.live = 'copy';
  assert.strictEqual((await x.go()).account, 'fresh');

  // another organization has limits of its own
  const y = world({
    10: function (z) {
      z.switchTo('copy');
    },
  });
  profiles.write(y.ctx.configDir, { name: 'spent', oauthAccount: who('o-1') });
  profiles.write(y.ctx.configDir, { name: 'copy', oauthAccount: who('o-2') });
  assert.strictEqual((await y.go()).account, 'copy');
});

test('a clock that was set back is no switch', async function () {
  const w = world();
  writeLiveSince(w.ctx, { nowMs: T0 + HOUR });
  assert.strictEqual((await w.go({ untilMs: T0 + 3 * HOUR })).resume, false);
  const x = world({ 20: toFresh });
  writeLiveSince(x.ctx, { nowMs: T0 + HOUR });
  assert.strictEqual((await x.go()).account, 'fresh');
  assert.ok(x.nowMs < T0 + 21 * MIN);
});

test('a session with a login of its own is left alone: no switch reaches it', async function () {
  const w = world({ 1: toFresh }, { ownLogin: () => true });
  assert.match((await w.go()).reason, /login of its own/);
  assert.strictEqual(w.nowMs, T0);

  // Claude Code keeps the token from its hooks, so the process itself is asked, and the settings.
  const ctx = makeCtx({ platform: 'linux' });
  const with_ = (env) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: env, stdio: 'ignore' });
  const own = with_({ CLAUDE_CODE_OAUTH_TOKEN: 'FAKE' });
  const none = with_({ PATH: '/usr/bin' });
  try {
    if (process.platform === 'linux') {
      assert.strictEqual(lr.ownLogin(ctx, own.pid, {}), true);
      assert.strictEqual(lr.ownLogin(ctx, none.pid, {}), false);
    }
  } finally {
    own.kill();
    none.kill();
  }
  assert.strictEqual(lr.ownLogin(ctx, 1 << 30, { ANTHROPIC_AUTH_TOKEN: 'FAKE' }), true);
  const mac = (out) => makeCtx({ platform: 'darwin', run: () => ({ code: 0, stdout: out, stderr: '' }) });
  assert.strictEqual(lr.ownLogin(mac('claude TERM=x CLAUDE_CODE_OAUTH_TOKEN=FAKE HOME=/h\n'), 77, {}), true);
  assert.strictEqual(lr.ownLogin(mac('claude TERM=x HOME=/h\n'), 77, {}), false);
  assert.strictEqual(lr.ownLogin(mac('claude TERM=x CLAUDE_CODE_OAUTH_TOKEN= HOME=/h\n'), 77, {}), false);

  const s = world({ 1: toFresh });
  fs.mkdirSync(path.dirname(s.ctx.claudeSettingsPath), { recursive: true });
  fs.writeFileSync(s.ctx.claudeSettingsPath, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'FAKE' } }));
  assert.match((await s.go()).reason, /login of its own/);
});

test('only a terminal session, a spent limit, a real session id, and with automatic continue on', async function () {
  const reasons = [];
  for (const o of [
    { entrypoint: 'claude-desktop' },
    { entrypoint: 'sdk-cli' },
    { entrypoint: undefined },
    { text: '{"error":"API Error: 429 Too Many Requests"}' },
    { text: '{"error":"overloaded"}' },
    { sessionId: '../../x' },
    { sessionId: null },
    { transcript: null },
    { transcript: '/no/such/file' },
  ]) {
    const w = world({ 1: toFresh });
    const r = await w.go(o);
    assert.strictEqual(r.resume, false, JSON.stringify(o));
    assert.strictEqual(w.nowMs, T0, JSON.stringify(o));
    reasons.push(r.reason);
  }
  assert.strictEqual(new Set(reasons).size, 4);
  for (const text of ['{"autoContinueAtUsageLimit":false}', '{ broken']) {
    const w = world({ 1: toFresh });
    fs.mkdirSync(path.dirname(w.ctx.claudeSettingsPath), { recursive: true });
    fs.writeFileSync(w.ctx.claudeSettingsPath, text);
    assert.strictEqual((await w.go()).resume, false, text);
    assert.strictEqual(w.nowMs, T0, text);
  }
  // the setting is asked again before the session goes on
  const late = world({
    1: function (x) {
      config.set(x.ctx, 'pace.resumeAfterSwitch', false);
      toFresh(x);
    },
  });
  assert.strictEqual((await late.go()).reason, 'switched off meanwhile');
});

test('the state files of old sessions go', async function () {
  const w = world({ 1: toFresh });
  const dir = path.join(w.ctx.configDir, lr.LIMIT_RESUME_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, ID.replace(/^1/, '2') + '.json');
  const other = path.join(dir, 'notes.json');
  [old, other].forEach(function (f) {
    fs.writeFileSync(f, '{}');
    fs.utimesSync(f, new Date(T0 - 72 * HOUR), new Date(T0 - 72 * HOUR));
  });
  await w.go();
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(other));
});

test('the hook: exit code 2 and a text without a name wake the session; anything else ends with 0', async function () {
  const w = world();
  const before = process.exitCode;
  const call = async function (deps) {
    let err = '';
    process.exitCode = 0;
    await pacecli.paceCli(
      w.ctx,
      ['hook', 'resume-wait'],
      { fail: assert.fail, print: assert.fail },
      Object.assign(
        {
          env: { CLAUDE_CODE_ENTRYPOINT: 'cli', KEYFLIP_ACCOUNT: 'spent', CLAUDE_PID: '77' },
          stdin: JSON.stringify(Object.assign(JSON.parse(LIMIT), { session_id: ID, transcript_path: w.file })),
          stderr: { write: (s) => (err += s) },
          resume: {
            platform: 'linux',
            now: () => w.nowMs,
            sleep: async (ms) => {
              w.nowMs += ms;
              if (w.live === 'spent' && w.nowMs > T0 + MIN) w.switchTo('fresh');
            },
            accountNow: async () => w.live,
            pidAlive: () => true,
            argsOf: () => w.args,
            notify: async () => {},
          },
        },
        deps,
      ),
    );
    const code = process.exitCode;
    process.exitCode = before;
    return { code, err };
  };
  assert.deepStrictEqual(await call({ env: { CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: '/x/own' } }), {
    code: 0,
    err: '',
  });
  const r = await call();
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.err, lr.WAKE_TEXT + '\n');
  assert.deepStrictEqual(await call({ stdin: 'no json' }), { code: 0, err: '' });

  // The limit of a helper in the background: the hook names it, and the conversation itself had ended well.
  w.live = 'spent';
  w.nowMs += 6 * HOUR;
  const helper = { session_id: ID, transcript_path: w.file, agent_id: 'a1b2', agent_type: 'general-purpose' };
  const stdin = JSON.stringify(Object.assign(JSON.parse(LIMIT), helper));
  assert.deepStrictEqual(await call({ stdin: stdin }), { code: 0, err: '' });
});

test('the plugin starts the wait in the background, and only its exit code 2 comes through', function () {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'plugin/keyflip/hooks/hooks.json'), 'utf8')).hooks;
  const h = hooks.StopFailure[0].hooks.filter((x) => /resume-wait/.test(x.command));
  assert.strictEqual(h.length, 1);
  assert.strictEqual(h[0].asyncRewake, true);
  assert.strictEqual(h[0].timeout, 6 * 3600);
  assert.match(h[0].command, /\|\| exit 0;.*\$\? -eq 2 \] && exit 2; exit 0$/);
});
