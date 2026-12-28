// FAB-4800: a session that stopped at a usage limit goes on after the switch. Everything on fakes: no account is
// switched, Claude Code does not run, and the clock is this file's own.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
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
  fs.writeFileSync(file, JSON.stringify(LINES.prompt) + '\n' + JSON.stringify(LINES.stopped) + '\n');
  const w = { ctx, file, live: 'spent', nowMs: T0, told: [], alive: true, asked: 0 };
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
  w.nowMs += 20000;
  assert.match((await w.go({ account: 'third' })).reason, /did not follow/);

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
          env: { CLAUDE_CODE_ENTRYPOINT: 'cli', KEYFLIP_ACCOUNT: 'spent' },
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
