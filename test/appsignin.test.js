// The desktop app's own sign-in after a switch and after a person signed in by hand (FAB-4800).
// Made-up accounts and values only. A stub stands for sqlite3: a cookie file here is one line of text that says when
// its sessionKey was made, so an "account" is known by that time, as in the real jar.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PassThrough } from 'stream';
import { spawnSync } from 'child_process';
import { makeCtx, writeClaude } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as appsignin from '../src/appsignin.js';
import * as cli from '../src/cli.js';
import * as desktophold from '../src/desktophold.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as journal from '../src/kfagent/journal.js';
import * as lock from '../src/lock.js';
import * as loginhealth from '../src/loginhealth.js';
import * as platform from '../src/platform.js';
import * as profiles from '../src/profiles.js';

delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;

// This file ends, whatever hangs: a command that still waits after its test has failed would go on writing.
const FILE_MS = 240000;
setTimeout(function () {
  console.error('test/appsignin.test.js still runs after ' + FILE_MS / 1000 + ' s: stopped');
  process.exit(1);
}, FILE_MS).unref();

const DAY = 86400e3;
const NOW = Date.now();
const KEY = crypto.randomUUID();
const IDS = {
  'acct-a': { org: 'aaaaaaaa-1111-4111-8111-111111111111', account: 'aaaaaaaa-2222-4222-8222-222222222222' },
  'acct-b': { org: 'bbbbbbbb-1111-4111-8111-111111111111', account: 'bbbbbbbb-2222-4222-8222-222222222222' },
};
const mail = (n) => n + '@example.test';
const jar = (madeAt) => 'sessionKey FAKE made=' + madeAt;
const SIGNED_OUT = 'no session here';

function tokenOf(name) {
  const key = crypto.pbkdf2Sync(KEY, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(JSON.stringify(IDS[name]), 'utf8'), c.final()]).toString('base64');
}
const cliBlob = (name) =>
  JSON.stringify({
    claudeAiOauth: { accessToken: 'FAKE-' + name, refreshToken: 'FAKE-R-' + name, expiresAt: NOW + DAY, scopes: [] },
  });

function sqlite(args) {
  const all = args.join(' ');
  const copy = /^(.*) \.backup "(.*)"$/.exec(all);
  if (copy) {
    fs.copyFileSync(copy[1], copy[2]);
    return { code: 0, stdout: '', stderr: '' };
  }
  const text = fs.readFileSync(/file:(.*?)\?mode=ro/.exec(all)[1], 'utf8');
  const made = /made=([\d.]+)/.exec(text);
  const us = (ms) => String((ms + 11644473600e3) * 1000);
  let out = '';
  if (/count\(\*\)/.test(all)) out = made ? '1' : '0';
  else if (made && /creation_utc/.test(all)) out = us(+made[1]) + '\t' + us(+made[1] + 28 * DAY);
  else if (made) out = 'sessionKey\t' + us(+made[1] + 28 * DAY);
  return { code: 0, stdout: out + '\n', stderr: '' };
}

// The app is on o.app; both accounts are saved, each with a sign-in of o.age[name] days ago. o.used: the app's dated
// list, days ago per account. o.allow: the person allows the Keychain window.
function mac(t, o) {
  const asked = [];
  const ctx = makeCtx({
    platform: 'darwin',
    appDataDir: true,
    run: function (cmd, args) {
      if (/security$/.test(cmd)) {
        asked.push(1);
        return o.allow ? { code: 0, stdout: KEY + '\n', stderr: '' } : { code: 128, stdout: '', stderr: 'denied' };
      }
      return cmd === 'sqlite3' ? sqlite(args) : { code: 1, stdout: '', stderr: '' };
    },
  });
  ctx.fetch = null;
  ctx.claudeLogPath = path.join(ctx.home, 'main.log');
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  writeClaude(ctx, {
    oauthAccount: { emailAddress: mail(o.cli), organizationUuid: IDS[o.cli].org },
    userID: 'u-' + o.cli,
  });
  ctx.store.setLive(cliBlob(o.cli));
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  const cfg = { 'oauth:tokenCacheV2': tokenOf(o.app) };
  for (const n of Object.keys(IDS)) {
    profiles.write(ctx.configDir, {
      name: n,
      email: mail(n),
      userID: 'u-' + n,
      oauthAccount: { emailAddress: mail(n), organizationUuid: IDS[n].org, accountUuid: IDS[n].account },
    });
    ctx.store.setProfile(n, cliBlob(n));
    const at = NOW - o.age[n] * DAY;
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': tokenOf(n) }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), jar(at));
    fs.utimesSync(appauth.profileCookiesPath(ctx, n), at / 1000, at / 1000);
    fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', IDS[n].account, IDS[n].org), { recursive: true });
    cfg['dxt:allowlistLastUpdated:' + IDS[n].org] = new Date(NOW - o.used[n] * DAY).toISOString();
  }
  fs.writeFileSync(path.join(ctx.appDataDir, 'config.json'), JSON.stringify(cfg));
  const live = path.join(ctx.appDataDir, 'Cookies');
  fs.writeFileSync(live, jar(o.live));
  return {
    ctx: ctx,
    asked: asked,
    live: live,
    saved: (n) => fs.readFileSync(appauth.profileCookiesPath(ctx, n), 'utf8'),
  };
}
const stamp = function (ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return (
    [d.getFullYear(), p(d.getMonth() + 1), p(d.getDate())].join('-') +
    ' ' +
    [p(d.getHours()), p(d.getMinutes()), p(d.getSeconds())].join(':')
  );
};

async function run(m, argv) {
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
    await cli.main(argv, m.ctx);
    return { text: out.join(''), code: process.exitCode || 0 };
  } finally {
    process.stdout.write = was[0];
    process.stderr.write = was[1];
    process.exitCode = was[2];
  }
}
const noSecrets = function (text) {
  assert.ok(!text.includes(KEY) && !/FAKE/.test(text), 'nothing of a sign-in is printed');
};

// ---- was the saved sign-in refused? ----

// The lines the app writes, word for word, with made-up ids.
const REFUSED = [
  '[info] [signin] api call with no page named (account) was answered with 403',
  '[info] [signin] api call by the page (organizations) was answered with 403',
  '[info] [signin] window 1 at the logout page (involuntary=1: yes; allSessions: no)',
  '[info] [signin] cookie sessionKey removed: cause expired-overwrite; it had 149 h left; still in the cookie store: neither session cookie',
  '[info] [signin] window 1 at the login page (stepUp: no; reauth=1: yes; from=logout: yes)',
];
const lines = (ms, list) => list.map((l) => stamp(ms) + ' ' + l + '\n').join('');
const signedInLines = (from, to, org) => [
  '[info] [account] Login-state transition (loggedOut: true \u2192 false, uuid: ' +
    (from ? IDS[from].account : 'null') +
    ' \u2192 ' +
    (IDS[to] ? IDS[to].account : to) +
    '), clearing oauth cache',
  '[info] [LocalSessionManager] Initialization succeeded \u2014 accountId=' +
    (IDS[to] ? IDS[to].account : to) +
    ', orgId=' +
    (org || IDS[to].org) +
    ', existingSessions=0',
];
const appLog = (m, text) => fs.appendFileSync(m.ctx.claudeLogPath, text);
// config.json as the app writes it for this account.
const appConfig = (m, name) =>
  fs.writeFileSync(path.join(m.ctx.appDataDir, 'config.json'), JSON.stringify({ 'oauth:tokenCacheV2': tokenOf(name) }));

test('the log says refused when the app dropped its cookie or came to the login page after the start', function (t) {
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-b',
    age: { 'acct-a': 1, 'acct-b': 1 },
    used: { 'acct-a': 1, 'acct-b': 0 },
    live: NOW,
  });
  const said = (log) => appsignin.refusedInLog(m.ctx, NOW, { log: log });
  assert.strictEqual(said(lines(NOW + 2000, REFUSED)), true);
  assert.strictEqual(said(lines(NOW + 2000, [REFUSED[3]])), true);
  assert.strictEqual(said(lines(NOW + 2000, [REFUSED[4]])), true);
  assert.strictEqual(said(lines(NOW - 60000, REFUSED)), false, 'an earlier start');
  assert.strictEqual(said(lines(NOW + 2000, REFUSED.slice(0, 2))), false, 'refused requests alone can be a hiccup');
  assert.strictEqual(
    said(lines(NOW + 2000, [REFUSED[3].replace('expired-overwrite', 'overwrite'), REFUSED[4].replace('no', 'yes')])),
    false,
    'a renewed cookie, and the page that asks a signed-in person again',
  );
  assert.strictEqual(said(lines(NOW + 2000, signedInLines('acct-a', 'acct-b'))), false);
  assert.strictEqual(said(''), false);
});

test('watch: a cookie dropped late, or a refusal in the log, is not a clean switch', async function (t) {
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-b',
    age: { 'acct-a': 1, 'acct-b': 1 },
    used: { 'acct-a': 1, 'acct-b': 0 },
    live: NOW,
  });
  let n = 0;
  const o = { polls: 35, stepMs: 0, sleep: async () => void n++, since: NOW };
  const late = await appsignin.watch(m.ctx, Object.assign({ session: () => n < 30 }, o));
  assert.strictEqual(late, false);
  assert.strictEqual(n, 30, 'the jar is written up to 30 s later');
  // 23 Dec 2026: refused, and signed in by hand 24 seconds later. The jar on disk never showed it.
  appLog(m, lines(NOW + 2000, REFUSED) + lines(NOW + 26000, signedInLines('acct-a', 'acct-b')));
  assert.strictEqual(await appsignin.watch(m.ctx, Object.assign({ session: () => true }, o)), false);
});

// The reopened app drops the cookie it was given.
function dropsCookie(m) {
  const applied = m.ctx.run;
  m.ctx.run = function (cmd, args) {
    const all = args.join(' ');
    if (cmd === 'sqlite3' && /SELECT name, expires_utc/.test(all) && /keyflip-livesess/.test(all))
      fs.writeFileSync(/file:(.*?)\?mode=ro/.exec(all)[1], SIGNED_OUT);
    return applied(cmd, args);
  };
}

test('a switch whose saved sign-in is refused is no success, and says what to do', async function (t) {
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-b',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 23, 'acct-b': 0 },
    live: NOW - DAY,
    allow: true,
  });
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  dropsCookie(m);
  const r = await run(m, ['acct-a', '--restart']);
  assert.strictEqual(r.code, 1, r.text);
  assert.match(r.text, /22 day\(s\) old and may no longer be accepted/, 'said before the app is closed');
  assert.ok(r.text.indexOf('may no longer be accepted') < r.text.indexOf('Quitting Claude'));
  assert.match(r.text, /Sign-in needed: Claude opened on its SIGN-IN screen/);
  assert.match(r.text, /Switched the CLI to: acct-a@example\.test/);
  assert.doesNotMatch(r.text, /Switched to: /, 'only the CLI moved');
  assert.match(r.text, /keyflip add acct-a --app/);
  noSecrets(r.text);
  const j = JSON.parse((await run(m, ['acct-b', '--restart', '--json'])).text.match(/^\{.*\}$/m)[0]);
  assert.strictEqual(j.appSwitched, false);
  assert.strictEqual(j.signInNeeded, true);
  assert.strictEqual(j.cliSwitched, true);
});

test('--only app through the agent: a refused sign-in ends as sign-in-needed, and one is told', async function (t) {
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const base = {
    cli: 'acct-b',
    app: 'acct-b',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 23, 'acct-b': 0 },
    live: NOW - DAY,
    allow: true,
  };
  const m = mac(t, base);
  dropsCookie(m);
  const told = [];
  const out = await desktoprestart.switchViaAgent(m.ctx, 'acct-a', {
    notify: async (_event, message) => void told.push(message),
    gate: false,
    waitMs: 1,
    openWaitMs: 1,
    pollMs: 1,
    tickMs: 1,
    turnWaitSeconds: 0,
    isRunning: undefined,
    quit: async () => void (process.env.KEYFLIP_TEST_CLAUDE = 'stopped'),
    open: async () => void (process.env.KEYFLIP_TEST_CLAUDE = 'running'),
  });
  assert.strictEqual(out.state, 'sign-in-needed', JSON.stringify(out));
  assert.match(
    told.join('\n'),
    /Claude opened on its sign-in screen: the saved sign-in of acct-a is no longer accepted/,
  );
  assert.strictEqual(desktoprestart.readDesktopAccountCache(m.ctx).unknown, true, 'the app is not on acct-a');
});

test('a restart without the agent says so too, and the automatic switch leaves that account alone', async function (t) {
  const m = mac(t, {
    cli: 'acct-a',
    app: 'acct-b',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 23, 'acct-b': 0 },
    live: NOW - DAY,
    allow: true,
  });
  const told = [];
  const asked = [];
  let running = true;
  const deps = (kept) => ({
    notify: async (_event, message) => void told.push(message),
    gate: false,
    pollMs: 1,
    detector: { check: () => ({ busy: false, reason: 'idle' }) },
    desktopAccount: () => 'acct-b',
    isRunning: () => running,
    quit: async () => void (running = false),
    open: () => void (running = true),
    kinds: { account: async () => ({ ok: true }) },
    signedIn: async (_ctx, o) => {
      asked.push(o);
      // It can take most of a minute: no lock is held.
      (await lock.acquire(m.ctx.configDir, { timeoutMs: 0 })).release();
      return kept;
    },
  });
  const ask = () => desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-a', reason: 'autoswitch' });
  ask();
  const from = Date.now();
  const out = await desktoprestart.processPending(m.ctx, deps(false));
  assert.strictEqual(out.state, 'sign-in-needed', JSON.stringify(out));
  assert.match(told.join('\n'), /the saved sign-in of acct-a is no longer accepted/);
  assert.strictEqual(asked[0].target, 'acct-a');
  assert.ok(asked[0].since >= from && asked[0].since <= Date.now());
  assert.ok(appsignin.refusedAt(m.ctx, 'acct-a'));
  assert.strictEqual(desktoprestart.readPending(m.ctx), null, 'not tried again and again');

  fs.writeFileSync(appauth.profileCookiesPath(m.ctx, 'acct-a'), jar(NOW)); // a new sign-in is saved
  ask();
  assert.strictEqual((await desktoprestart.processPending(m.ctx, deps(true))).state, 'restarted');
});

test('a switch taken up after a crash looks for a refusal from the moment before the app was opened', async function (t) {
  const m = mac(t, {
    cli: 'acct-a',
    app: 'acct-b',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 23, 'acct-b': 0 },
    live: NOW - DAY,
  });
  const flow = journal.open(m.ctx, { target: 'acct-a' });
  for (const step of ['prepare', 'notice', 'turn_edge', 'quit', 'swap']) journal.advance(m.ctx, flow.id, step, {});
  const since = [];
  let running = false;
  const opts = {
    isRunning: () => running,
    quit: async () => {},
    notify: async () => {},
    openWaitMs: 1,
    pollMs: 1,
    signedIn: async (_ctx, o) => {
      since.push(o.since);
      return false;
    },
  };
  const before = Date.now();
  await assert.rejects(
    desktopflow.runTick(
      m.ctx,
      Object.assign({}, opts, {
        open: async () => {
          running = true;
          throw new Error('the process ends here');
        },
      }),
    ),
  );
  const crashed = Date.now();
  await new Promise((r) => setTimeout(r, 20));
  const out = await desktopflow.runTick(m.ctx, Object.assign({}, opts, { open: async () => {} }));
  assert.strictEqual(out.result, 'sign-in-needed', JSON.stringify(out));
  assert.ok(since[0] >= before && since[0] <= crashed, 'not the later moment the switch was taken up');
});

// ---- the sign-in a person makes afterwards ----

test('after a refusal the sign-in made by hand is saved to its account, and the Keychain is not asked again', async function (t) {
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-a',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 23, 'acct-b': 0 },
    live: NOW - 22 * DAY,
    allow: true,
  });
  let n = 0;
  const steps = (memo) => ({
    keyMemo: memo,
    since: NOW,
    stepMs: 1,
    timeoutMs: 50,
    sleep: async function () {
      n++;
      if (n === 1) fs.writeFileSync(m.live, SIGNED_OUT);
      // The cookie is there first; config.json holds the login before it for a while.
      if (n === 3) {
        appConfig(m, 'acct-b');
        fs.writeFileSync(m.live, jar(NOW + 5000));
        appLog(m, lines(NOW + 5000, signedInLines('acct-b', 'acct-a')));
      }
      if (n === 6) assert.strictEqual(m.saved('acct-b'), jar(NOW - DAY), 'not saved to the account before it');
      if (n === 6) assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY), 'nor with the login before it');
      if (n === 7) appConfig(m, 'acct-a');
    },
  });
  // The person refused the Keychain window of this switch: it is not opened again while waiting.
  const refused = await appsignin.waitAndSave(m.ctx, steps({}));
  assert.strictEqual(refused.reason, 'settling');
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  n = 0;
  fs.rmSync(m.ctx.claudeLogPath);
  const got = await appsignin.waitAndSave(m.ctx, steps({ key: KEY }));
  assert.deepStrictEqual(got, { result: 'refreshed', account: 'acct-a' });
  assert.strictEqual(m.saved('acct-a'), jar(NOW + 5000));
  assert.strictEqual(m.saved('acct-b'), jar(NOW - DAY), 'the other account is left alone');
  assert.strictEqual(m.asked.length, 0);
  assert.strictEqual(appsignin.saveNew(m.ctx).result, 'unchanged');
});

const made = NOW - 3600e3;
const byHand = {
  cli: 'acct-b',
  app: 'acct-a',
  age: { 'acct-a': 22, 'acct-b': 1 },
  used: { 'acct-a': 0, 'acct-b': 0.5 },
  live: made,
};

test('the background pass saves it without the Keychain only when the log says whose it is', async function (t) {
  const told = [];
  let recaptured = 0;
  const pass = (m) =>
    loginhealth.renewTick(m.ctx, {
      now: NOW,
      refreshDue: async () => ({ results: [] }),
      recaptureApp: async () => (recaptured++, { result: 'skipped' }),
      collect: { sessionReport: null },
      notify: async (_c, ev, p) => void (ev === 'login-unsaved' && told.push(p.message)),
    });
  const untouched = function (m, why) {
    assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY), why);
    assert.strictEqual(m.saved('acct-b'), jar(NOW - DAY), why);
  };
  const sure = mac(t, byHand);
  // While the account before it was signed out, the app wrote its id next to the new organization.
  appLog(sure, lines(made - 1000, [signedInLines(null, 'acct-b', IDS['acct-a'].org)[1]]));
  appLog(sure, lines(made, signedInLines('acct-b', 'acct-a')));
  await pass(sure);
  assert.strictEqual(sure.saved('acct-a'), jar(made));
  assert.strictEqual(sure.saved('acct-b'), jar(NOW - DAY));
  assert.strictEqual(told.length, 0);

  // No line: the dated list alone (it names acct-a) is no proof. Said once.
  const quiet = mac(t, byHand);
  await pass(quiet);
  await pass(quiet);
  untouched(quiet, 'nothing is written');
  assert.strictEqual(told.length, 1);
  assert.match(told[0], /keyflip add --app/);

  // Another person of the same organization, whom keyflip has not saved.
  const other = mac(t, byHand);
  const stranger = 'cccccccc-2222-4222-8222-222222222222';
  appLog(other, lines(made, signedInLines('acct-b', stranger, IDS['acct-a'].org)));
  recaptured = 0;
  await pass(other);
  untouched(other, 'the saved account of that organization is not overwritten');
  assert.strictEqual(appsignin.saveNew(other.ctx).result, 'not-saved');
  assert.strictEqual(recaptured, 0, 'and config.json is not asked either');

  // Two sign-ins since then.
  const two = mac(t, byHand);
  appLog(two, lines(made, signedInLines('acct-b', 'acct-a')) + lines(made + 9000, signedInLines('acct-a', 'acct-b')));
  await pass(two);
  untouched(two, 'two answers are none');

  // The known account in an organization it is not saved with.
  const elsewhere = mac(t, byHand);
  appLog(elsewhere, lines(made, signedInLines('acct-b', 'acct-a', stranger)));
  await pass(elsewhere);
  untouched(elsewhere, 'the ids must fit the saved account');
  const all = [sure, quiet, other, two, elsewhere];
  assert.strictEqual(all.map((m) => m.asked.length).join(''), '00000', 'no Keychain window');
});

// The app writes its cookies up to 30 s late: right after a change of account the file still holds the sign-in before.
for (const signOutLogged of [true, false])
  test(
    'the cookie of the account before is not saved to the new one (sign-out line: ' + signOutLogged + ')',
    async function (t) {
      const old = NOW - 2 * DAY; // acct-a, signed in two days ago and not saved
      const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: old }));
      const at = NOW - 90e3;
      if (signOutLogged)
        appLog(
          m,
          lines(at - 20e3, [
            '[info] [account] Login-state transition (loggedOut: false \u2192 true, uuid: ' +
              IDS['acct-a'].account +
              ' \u2192 null), clearing oauth cache',
          ]),
        );
      appLog(m, lines(at, signedInLines('acct-a', 'acct-b')));
      const before = [m.saved('acct-a'), m.saved('acct-b')];
      let recaptured = 0;
      const pass = () =>
        loginhealth.renewTick(m.ctx, {
          now: NOW,
          refreshDue: async () => ({ results: [] }),
          recaptureApp: async () => (recaptured++, { result: 'skipped' }),
          collect: { sessionReport: null },
          notify: async () => {},
        });
      await pass();
      assert.deepStrictEqual([m.saved('acct-a'), m.saved('acct-b')], before, 'nothing is written');
      assert.strictEqual(recaptured, 0);
      fs.writeFileSync(m.live, jar(at + 300)); // now the file is written
      await pass();
      assert.strictEqual(m.saved('acct-b'), jar(at + 300));
      assert.strictEqual(m.saved('acct-a'), before[0]);
    },
  );

test('a saved cookie that is behind the log is not copied to the account the app is on by now', async function (t) {
  const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: NOW - 22 * DAY }));
  assert.strictEqual(appsignin.saveNew(m.ctx).result, 'unchanged');
  appLog(m, lines(NOW - 90e3, signedInLines('acct-a', 'acct-a')));
  assert.strictEqual(appsignin.saveNew(m.ctx).result, 'unchanged', 'still the same account');
  appLog(m, lines(NOW - 90e3, signedInLines('acct-a', 'acct-b')));
  assert.strictEqual(appsignin.saveNew(m.ctx).reason, 'settling');
});

test('the wait counts from the line in the log, and a file that stays behind is told', function (t) {
  const m = mac(t, byHand);
  const at = made + 5000;
  appLog(m, lines(at, signedInLines('acct-b', 'acct-a')));
  assert.strictEqual(appsignin.saveNew(m.ctx, { now: made + 62e3 }).reason, 'settling');
  assert.strictEqual(
    appsignin.loggedAccount(m.ctx, made - 60e3).stale,
    true,
    'a line a minute away is another sign-in',
  );
  appLog(m, lines(at + 60e3, signedInLines('acct-a', 'acct-b')));
  assert.strictEqual(appsignin.saveNew(m.ctx, { now: at + 120e3 }).reason, 'settling');
  assert.strictEqual(appsignin.saveNew(m.ctx, { now: at + 3600e3 }).reason, 'conflict');
});

test('a login in config.json for another organization of the same person is not saved', function (t) {
  const m = mac(t, Object.assign({}, byHand, { allow: true }));
  appLog(m, lines(made, signedInLines('acct-b', 'acct-a')));
  const own = IDS['acct-a'];
  IDS['acct-a'] = { org: 'dddddddd-1111-4111-8111-111111111111', account: own.account };
  try {
    appConfig(m, 'acct-a');
  } finally {
    IDS['acct-a'] = own;
  }
  const read = Object.assign({}, m.ctx, { safeStoragePassword: KEY });
  assert.strictEqual(appsignin.saveNew(read).reason, 'other-login');
  appConfig(m, 'acct-a');
  assert.strictEqual(appsignin.saveNew(read).result, 'refreshed');
});

test('the background pass leaves the files alone while another keyflip is at work', async function (t) {
  const m = mac(t, byHand);
  appLog(m, lines(made, signedInLines('acct-b', 'acct-a')));
  const pass = () =>
    loginhealth.renewTick(m.ctx, {
      now: NOW,
      refreshDue: async () => ({ results: [] }),
      recaptureApp: async () => assert.fail('not now'),
      collect: { sessionReport: null },
      notify: async () => {},
    });
  const held = await lock.acquire(m.ctx.configDir);
  await pass();
  held.release();
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  const flow = journal.open(m.ctx, { target: 'acct-b' });
  await pass();
  journal.close(m.ctx, flow.id, 'completed', {});
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  await pass();
  assert.strictEqual(m.saved('acct-a'), jar(made));
});

test('a sign-in that changes while it is being copied is not saved', function (t) {
  const m = mac(t, byHand);
  appLog(m, lines(made, signedInLines('acct-b', 'acct-a')));
  const own = m.ctx.run;
  m.ctx.run = function (cmd, args) {
    if (cmd === 'sqlite3' && /\.new-\d+/.test(args.join(' '))) fs.writeFileSync(m.live, jar(NOW));
    return own(cmd, args);
  };
  assert.strictEqual(appsignin.saveNew(m.ctx).result, 'unknown');
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  assert.deepStrictEqual(
    fs.readdirSync(path.join(m.ctx.configDir, 'app')).filter((f) => /new-/.test(f)),
    [],
  );
});

test('the re-capture of a closed app does not save a sign-in that changed while it was copied either', async function (t) {
  const m = mac(t, byHand);
  const own = m.ctx.run;
  let change = true;
  m.ctx.run = function (cmd, args) {
    if (change && cmd === 'sqlite3' && /\.new-\d+/.test(args.join(' '))) {
      change = false;
      fs.writeFileSync(m.live, jar(NOW));
      fs.utimesSync(m.live, NOW / 1000 + 60, NOW / 1000 + 60);
    }
    return own(cmd, args);
  };
  const pass = () =>
    loginhealth.recaptureApp(m.ctx, { isAppRunning: () => false, now: NOW, readSafeStorage: async () => KEY });
  const r = await pass();
  assert.strictEqual(change, false, 'it was being copied');
  assert.strictEqual(r.result, 'skipped', JSON.stringify(r));
  assert.match(r.reason, /changed while it was being saved/);
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  assert.deepStrictEqual(await pass(), { result: 'refreshed', account: 'acct-a' }, 'the next pass saves the new file');
  assert.strictEqual(m.saved('acct-a'), jar(NOW));
});

test('the copy made while the app is closed is dropped when a switch changed the files meanwhile', async function (t) {
  const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: NOW - 3600e3 }));
  m.ctx.safeStoragePassword = KEY;
  const own = m.ctx.run;
  const at = NOW - DAY;
  const saved = () => [m.saved('acct-a'), m.saved('acct-b')];
  const was = saved();
  const pass = () => loginhealth.recaptureApp(m.ctx, { isAppRunning: () => false, now: NOW });
  for (const what of ['cookie', 'login']) {
    appConfig(m, 'acct-b');
    fs.writeFileSync(m.live, jar(NOW - 3600e3));
    m.ctx.run = function (cmd, args) {
      if (cmd === 'sqlite3' && /\.new-\d+/.test(args.join(' '))) {
        if (what === 'cookie') fs.writeFileSync(m.live, jar(at - 5000));
        else appConfig(m, 'acct-a');
      }
      return own(cmd, args);
    };
    const r = await pass();
    assert.strictEqual(r.result, 'skipped', what + ' ' + JSON.stringify(r));
    assert.match(r.reason, /changed while it was being saved/);
    assert.deepStrictEqual(saved(), was, what);
  }
  m.ctx.run = own;
  appConfig(m, 'acct-b');
  fs.writeFileSync(m.live, jar(NOW - 3600e3));
  assert.strictEqual((await pass()).result, 'refreshed', 'the next pass saves it');
  assert.strictEqual(m.saved('acct-b'), jar(NOW - 3600e3));
});

test('the re-capture of a closed app leaves a saved sign-in that is newer than the one of the app', async function (t) {
  const m = mac(t, Object.assign({}, byHand, { live: NOW - 23 * DAY }));
  fs.utimesSync(m.live, NOW / 1000, NOW / 1000); // the app renewed its file; the person put the newer sign-in back
  const pass = () =>
    loginhealth.recaptureApp(m.ctx, { isAppRunning: () => false, now: NOW, readSafeStorage: async () => KEY });
  const r = await pass();
  assert.deepStrictEqual([r.result, r.account], ['skipped', 'acct-a'], JSON.stringify(r));
  assert.match(r.reason, /later sign-in/);
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
});

test('Ctrl+C does not cut a saved desktop login in half', { skip: process.platform === 'win32' }, function (t) {
  const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: NOW }));
  const file = path.join(m.ctx.home, 'save.mjs');
  const src = (f) => JSON.stringify(new URL('../src/' + f, import.meta.url).href);
  // The rename of the cookies is the second half: the signal comes just before it, and is given time to arrive.
  fs.writeFileSync(
    file,
    `import fs from 'fs';
import * as appauth from ${src('appauth.js')};
const rename = fs.renameSync;
fs.renameSync = function (a, b) {
  if (String(b).endsWith('acct-b.cookies')) {
    process.kill(process.pid, 'SIGINT');
    const t = Date.now();
    while (Date.now() - t < 200);
  }
  return rename(a, b);
};
const ctx = ${JSON.stringify({ platform: 'darwin', home: m.ctx.home, configDir: m.ctx.configDir, appDataDir: m.ctx.appDataDir })};
ctx.run = (cmd, args) => ({ code: /count/.test(args.join(' ')) ? 0 : 1, stdout: '1\\n', stderr: '' });
const r = appauth.snapshotToProfile(ctx, 'acct-b');
console.log(r.ok, r.cookies);
setTimeout(() => console.log('still running'), 3000);
`,
  );
  fs.writeFileSync(appauth.profilePath(m.ctx, 'acct-b'), '{}');
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
  assert.strictEqual(r.signal, 'SIGINT', r.stderr);
  assert.strictEqual(r.stdout, 'true ok\n');
  assert.strictEqual(m.saved('acct-b'), jar(NOW));
  assert.match(fs.readFileSync(appauth.profilePath(m.ctx, 'acct-b'), 'utf8'), /oauth:tokenCacheV2/);
});

test('the wait for a sign-in by hand holds no lock and ends the switch well', async function (t) {
  const m = mac(
    t,
    Object.assign({}, byHand, { app: 'acct-b', used: { 'acct-a': 23, 'acct-b': 0 }, live: NOW - DAY, allow: true }),
  );
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  dropsCookie(m);
  m.ctx.signInWaitMs = 20000;
  m.ctx.signInStepMs = 10;
  let free = null;
  const logFile = path.join(m.ctx.configDir, 'logs', 'keyflip.log');
  const person = setInterval(function () {
    if (!fs.existsSync(logFile) || !/sign-in refused/.test(fs.readFileSync(logFile, 'utf8'))) return;
    if (fs.existsSync(path.join(m.ctx.configDir, '.lock'))) return;
    free = true;
    clearInterval(person);
    const at = Date.now() + 1000;
    appConfig(m, 'acct-a');
    appLog(m, lines(at, signedInLines('acct-b', 'acct-a')));
    fs.writeFileSync(m.live, jar(at));
  }, 5);
  t.after(() => clearInterval(person));
  const r = await run(m, ['acct-a', '--restart', '--no-verify']);
  assert.strictEqual(free, true, 'the lock was free while it waited');
  assert.match(r.text, /Signed in, and saved: the desktop app is on /);
  assert.strictEqual(r.code, 0, r.text);
  assert.match(m.saved('acct-a'), /made=/);
  assert.notStrictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  const log = fs.readFileSync(logFile, 'utf8');
  assert.match(log, /switched -> acct-a \(cli=true, app=false, sign-in refused\)/);
  noSecrets(r.text + log);
});

test('a rollback leaves a sign-in made by hand meanwhile where it is', async function (t) {
  const m = mac(
    t,
    Object.assign({}, byHand, { app: 'acct-b', used: { 'acct-a': 23, 'acct-b': 0 }, live: NOW - DAY, allow: true }),
  );
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const at = Date.now() + 1000;
  fs.writeFileSync(m.live, jar(at));
  const back = await cli.rollbackToPrevious(m.ctx, { cli: null, app: 'acct-b' }, 'acct-a', at - 500);
  assert.strictEqual(back.app, null);
  assert.match(back.notes.join(' '), /you signed in in Claude meanwhile/);
  assert.strictEqual(fs.readFileSync(m.live, 'utf8'), jar(at));
});

const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
// A person sits at the terminal.
function atTerminal(t) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: function () {} });
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  t.after(() => Object.defineProperty(process, 'stdin', stdin));
}

test('"already on this account" is the choice of a person: a switch under way gives way to it', async function (t) {
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const there = { app: 'acct-b', used: { 'acct-a': 23, 'acct-b': 0 }, live: NOW - DAY, allow: true };
  for (const [argv, said] of [
    [['acct-b', '--only', 'app'], /desktop app is already on/],
    [['acct-b', '--only', 'cli,app'], /is already active \(CLI \+ desktop app\)/],
  ]) {
    const m = mac(t, Object.assign({}, byHand, there));
    const flow = journal.open(m.ctx, { target: 'acct-a' });
    // A script that asks for it every hour would hold the app there for ever.
    assert.match((await run(m, argv)).text, said);
    assert.strictEqual(desktophold.readManual(m.ctx), null, 'a script: ' + argv.join(' '));
    atTerminal(t);
    assert.match((await run(m, argv.concat('--json'))).text, /alreadyActive/);
    assert.strictEqual(desktophold.readManual(m.ctx), null, 'a program that reads the answer: ' + argv.join(' '));
    assert.match((await run(m, argv)).text, said);
    assert.strictEqual(desktophold.movedSince(m.ctx, 'acct-a', flow.createdAt), 'acct-b', argv.join(' '));
    Object.defineProperty(process, 'stdin', stdin);
  }
});

test('an app whose last switch did not finish is not "already" on the account of its token', async function (t) {
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const there = { app: 'acct-b', used: { 'acct-a': 23, 'acct-b': 0 }, live: made, allow: true };
  for (const argv of [['acct-b', '--only', 'app'], ['acct-b']]) {
    const m = mac(t, Object.assign({}, byHand, there));
    const mark = path.join(m.ctx.configDir, 'app', '.unfinished-switch');
    fs.writeFileSync(mark, String(Date.now()));
    const said = (await run(m, argv.concat('--dry-run'))).text;
    assert.doesNotMatch(said, /already active —/, said);
    assert.match(said, /desktop app login would move|login is switched again/, argv.join(' '));
    assert.doesNotMatch((await run(m, argv)).text, /already active \(|app is already on/, argv.join(' '));
    assert.strictEqual(
      fs.readFileSync(m.live, 'utf8'),
      m.saved('acct-b'),
      'the cookies are those of the account again',
    );
    assert.strictEqual(fs.existsSync(mark), false);
  }
});

test('add does not close Claude for a login that changed while it asked', async function (t) {
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const m = mac(t, Object.assign({}, byHand, { live: NOW, allow: true }));
  fs.writeFileSync(m.live, SIGNED_OUT); // the app has not written its session yet
  fs.rmSync(appauth.profilePath(m.ctx, 'acct-a')); // and there is no older capture
  fs.rmSync(appauth.profileCookiesPath(m.ctx, 'acct-a'));
  atTerminal(t);
  const write = process.stderr.write;
  const running = run(m, ['add', '--app']);
  const shown = process.stderr.write;
  process.stderr.write = function (c, ...rest) {
    if (/\[y\/N\] $/.test(String(c))) {
      appConfig(m, 'acct-b'); // the person signs in to the other account
      setImmediate(() => process.stdin.write('y\n'));
    }
    return shown.call(process.stderr, c, ...rest);
  };
  const r = await running;
  assert.strictEqual(process.stderr.write, write);
  assert.match(r.text, /captured as 'acct-a'/);
  assert.match(r.text, /Claude was not closed: its login is no longer the one saved as 'acct-a'/);
  assert.doesNotMatch(r.text, /Quitting Claude/);
  assert.strictEqual(
    JSON.parse(fs.readFileSync(appauth.profilePath(m.ctx, 'acct-a'), 'utf8'))['oauth:tokenCacheV2'],
    tokenOf('acct-a'),
  );
});

test('--only app waits for a quiet moment without the lock, and gives way to a choice made meanwhile', async function (t) {
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const real = globalThis.setTimeout; // the 2 s between two looks are made short
  globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 2000 ? 100 : ms, ...rest);
  t.after(() => (globalThis.setTimeout = real));
  const m = mac(
    t,
    Object.assign({}, byHand, { app: 'acct-b', used: { 'acct-a': 23, 'acct-b': 0 }, live: NOW - DAY, allow: true }),
  );
  const dir = path.join(m.ctx.home, '.claude', 'sessions');
  const turn = (status) =>
    fs.writeFileSync(
      path.join(dir, process.pid + '.json'),
      JSON.stringify({ entrypoint: 'claude-desktop', status: status, hostSessionId: 'made-up', pid: process.pid }),
    );
  fs.mkdirSync(dir, { recursive: true });
  turn('busy');
  let over = false;
  const running = run(m, ['acct-a', '--only', 'app', '--restart']).finally(() => (over = true));
  let free = 0;
  let r;
  try {
    for (const until = Date.now() + 1500; !over && Date.now() < until; await new Promise((r) => real(r, 20))) {
      const l = await lock.acquire(m.ctx.configDir, { timeoutMs: 0 }).catch(() => null);
      if (l) free++;
      if (l) l.release();
    }
    assert.strictEqual(over, false, 'it waits: ' + (over ? (await running).text : ''));
    assert.ok(free > 10, 'another keyflip gets the lock: ' + free);
  } finally {
    // Also when one of these failed: the turn is this process, so the command would wait for it for ten minutes.
    desktophold.recordManual(m.ctx, 'acct-b', { by: 'menu' });
    turn('idle');
    r = await running;
  }
  assert.match(r.text, /a person chose acct-b/);
  assert.strictEqual(fs.readFileSync(m.live, 'utf8'), jar(NOW - DAY), 'the login stays');
  assert.strictEqual(desktoprestart.readPending(m.ctx), null);
});

// ---- a refused sign-in is not tried again by itself ----

test('the automatic switch leaves a refused account alone until a new sign-in is saved', async function (t) {
  const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: NOW - DAY }));
  assert.strictEqual(desktophold.refuseAuto(m.ctx, 'acct-a', { nowMs: NOW }), null);
  appsignin.noteVerdict(m.ctx, 'acct-a', null);
  assert.strictEqual(appsignin.refusedAt(m.ctx, 'acct-a'), null, 'not checked says nothing');
  appsignin.noteVerdict(m.ctx, 'acct-a', false);
  assert.match(desktophold.refuseAuto(m.ctx, 'acct-a', { nowMs: NOW }), /refused the saved desktop sign-in of acct-a/);
  assert.strictEqual(desktophold.refuseAuto(m.ctx, 'acct-b', { nowMs: NOW }), null);
  assert.ok(appsignin.savedAge(m.ctx, 'acct-a').refusedAt, 'a switch by hand is only warned');

  // A request recorded before: dropped, and Claude stays open.
  const quits = [];
  const deps = {
    isRunning: () => true,
    quit: async () => void quits.push(1),
    notify: async () => {},
    desktopAccount: () => 'acct-b',
    gate: false,
  };
  desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-a', reason: 'app quota', source: 'desktop-quota' });
  assert.strictEqual((await desktoprestart.processPending(m.ctx, deps)).state, 'none');
  assert.strictEqual(quits.length, 0);

  fs.writeFileSync(appauth.profileCookiesPath(m.ctx, 'acct-a'), jar(NOW));
  assert.strictEqual(desktophold.refuseAuto(m.ctx, 'acct-a', { nowMs: NOW }), null, 'a new one is saved');
});

test('a switch another process is watching is not taken up', async function (t) {
  const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: NOW - DAY }));
  const flow = journal.open(m.ctx, { target: 'acct-a' });
  for (const step of ['prepare', 'quit', 'swap', 'open']) journal.advance(m.ctx, flow.id, step, {});
  const watching = function (pid) {
    journal.watching(m.ctx, flow.id, 60000);
    const f = path.join(journal.journalDir(m.ctx), flow.id + '.json');
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    rec.watch.pid = pid;
    fs.writeFileSync(f, JSON.stringify(rec));
    return journal.watchedElsewhere(journal.read(m.ctx, flow.id));
  };
  assert.strictEqual(watching(process.pid), false, 'its own');
  assert.strictEqual(watching(2 ** 22 + 5), false, 'that process is gone');
  assert.strictEqual(watching(process.ppid), true);
  const out = await desktoprestart.processPending(m.ctx, { isRunning: () => true, notify: async () => {} });
  assert.strictEqual(out.state, 'deferred', JSON.stringify(out));
  assert.strictEqual(journal.read(m.ctx, flow.id).status, 'open');
});

// ---- before the switch ----

test('an account used in the app after it was saved is warned about, whatever its age', function (t) {
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-b',
    age: { 'acct-a': 5, 'acct-b': 1 },
    used: { 'acct-a': 2, 'acct-b': 0 },
    live: NOW - DAY,
  });
  assert.ok(appsignin.savedAge(m.ctx, 'acct-a').usedSince);
  assert.strictEqual(appsignin.savedAge(m.ctx, 'acct-b').usedSince, undefined, 'the app is on that very sign-in');
});

// ---- the status line, and the next switch ----

test('after add --app the status names the right account without the Keychain, and the next switch keeps it apart', async function (t) {
  // The app is on acct-a since a sign-in by hand; its dated list still says acct-b.
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-a',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 22, 'acct-b': 0 },
    live: NOW - 1000,
    allow: true,
  });
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  assert.strictEqual(appauth.loginOf(m.ctx, appauth.detectAppAccount(m.ctx)).profile, 'acct-b', 'only a guess before');
  const add = await run(m, ['add', 'acct-a', '--app']);
  assert.strictEqual(add.code, 0, add.text);
  noSecrets(add.text);
  const asked = m.asked.length;
  assert.deepStrictEqual(appauth.loginOf(m.ctx, appauth.detectAppAccount(m.ctx)), {
    profile: 'acct-a',
    confirmed: true,
    why: null,
  });
  assert.strictEqual(m.asked.length, asked, 'reading the status asks for nothing');
  assert.strictEqual(desktoprestart.readDesktopAccountCache(m.ctx).account, 'acct-a');

  fs.writeFileSync(m.live, jar(NOW)); // the app renewed its cookie since
  const sw = await run(m, ['acct-b', '--only', 'app']);
  assert.strictEqual(sw.code, 0, sw.text);
  assert.strictEqual(m.saved('acct-a'), jar(NOW), 'the outgoing sign-in is kept under its own account');
  assert.strictEqual(m.saved('acct-b'), jar(NOW - DAY), 'and never under the guessed one');
  const tokenIn = (n) => JSON.parse(fs.readFileSync(appauth.profilePath(m.ctx, n), 'utf8'))['oauth:tokenCacheV2'];
  assert.strictEqual(tokenIn('acct-a'), tokenOf('acct-a'));
  assert.strictEqual(tokenIn('acct-b'), tokenOf('acct-b'));
});

// ---- what the readings of FAB-4800 left ----

test('a sign-in made by hand after the refusal is no refusal when the look comes late', async function (t) {
  const m = mac(t, Object.assign({}, byHand, { app: 'acct-b', live: NOW + 26000 }));
  const watch = (target) =>
    appsignin.watch(m.ctx, { polls: 2, stepMs: 0, sleep: async () => {}, session: () => true, since: NOW, target });
  const by = (from, to, ms) => appLog(m, lines(NOW + ms, signedInLines(from, to)));
  // The switch to acct-a: keyflip ended after it had opened the app, and a person signed in there.
  appLog(m, lines(NOW + 1000, signedInLines('acct-b', 'acct-a')) + lines(NOW + 2000, REFUSED));
  assert.strictEqual(await watch('acct-a'), false, 'the account named before the refusal is no new sign-in');
  by('acct-a', 'acct-a', 26000);
  assert.strictEqual(await watch('acct-a'), true);
  assert.strictEqual(await watch('acct-b'), false, 'another account than the one switched to');
  // The copy the app was opened with is the refused one; one that was saved since is not.
  appsignin.noteVerdict(m.ctx, 'acct-a', true, NOW);
  assert.ok(appsignin.refusedAt(m.ctx, 'acct-a'), 'the old copy stays out of automatic switches');
  fs.writeFileSync(appauth.profileCookiesPath(m.ctx, 'acct-a'), jar(NOW + 26000));
  for (const ok of [true, false]) {
    appsignin.noteVerdict(m.ctx, 'acct-a', ok, NOW);
    assert.strictEqual(appsignin.refusedAt(m.ctx, 'acct-a'), null, 'the new copy is good: ' + ok);
  }
  by('acct-a', 'acct-b', 40000);
  assert.strictEqual(await watch('acct-a'), false, 'the person went on to another account');
});

// The restart that follows the CLI, without the agent, from acct-b to acct-a.
function follow(t, more) {
  const m = mac(t, Object.assign({}, byHand, { cli: 'acct-a', app: 'acct-b', live: NOW - DAY }));
  const s = { m: m, told: [], running: true };
  const deps = Object.assign(
    {
      notify: async (_event, message) => void s.told.push(message),
      gate: false,
      pollMs: 1,
      openWaitMs: 5,
      detector: { check: () => ({ busy: false, reason: 'idle' }) },
      desktopAccount: () => 'acct-b',
      isRunning: () => s.running,
      quit: async () => void (s.running = false),
      open: () => void (s.running = true),
      kinds: { account: async () => ({ ok: true }) },
      signedIn: async () => true,
    },
    more(s),
  );
  desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-a', reason: 'keyflip_switch' });
  s.pass = () => desktoprestart.processPending(m.ctx, deps);
  return s;
}

test('what the app shows after another switch by hand is not told of the account before', async function (t) {
  for (const kept of [false, true]) {
    const s = follow(t, (own) => ({
      signedIn: async function () {
        desktophold.recordManual(own.m.ctx, 'acct-b', { by: 'cli' }); // `keyflip acct-b --restart` meanwhile
        return kept;
      },
    }));
    assert.strictEqual((await s.pass()).state, 'restarted');
    assert.doesNotMatch(s.told.join('\n'), /no longer accepted/);
    assert.strictEqual(appsignin.refusedAt(s.m.ctx, 'acct-a'), null);
    assert.strictEqual(desktophold.readManual(s.m.ctx).target, 'acct-b', 'the choice of the person stays');
  }
});

test('a Claude that does not open again is no finished restart, and says nothing about the sign-in', async function (t) {
  const s = follow(t, () => ({ open: () => {}, signedIn: async () => assert.fail('nothing to look at') }));
  appsignin.noteVerdict(s.m.ctx, 'acct-a', false);
  const out = await s.pass();
  assert.strictEqual(out.state, 'open-failed', JSON.stringify(out));
  assert.match(s.told.join('\n'), /Claude Desktop did not reopen .*Open it yourself/);
  assert.ok(appsignin.refusedAt(s.m.ctx, 'acct-a'), 'an earlier refusal stands');
  assert.strictEqual(desktoprestart.readPending(s.m.ctx), null);
});

test('a switch at the terminal says that Claude did not open again', async function (t) {
  const m = mac(
    t,
    Object.assign({}, byHand, { app: 'acct-b', used: { 'acct-a': 1, 'acct-b': 0 }, live: NOW - DAY, allow: true }),
  );
  m.ctx.openWaitMs = 0;
  appsignin.noteVerdict(m.ctx, 'acct-a', false);
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  const now = m.ctx.now;
  m.ctx.now = function () {
    // Asked for the backup of its login, once the app is closed: from there on it does not come up.
    if (!platform.isDesktopAppRunning('darwin')) process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
    return now();
  };
  const r = await run(m, ['acct-a', '--only', 'app,cli', '--restart', '--no-verify']);
  assert.match(r.text, /Claude did not open again\. Open it yourself/);
  assert.doesNotMatch(r.text, /checking that Claude accepts/);
  assert.ok(appsignin.refusedAt(m.ctx, 'acct-a'), 'an earlier refusal stands: nothing was seen');
});

test('one answered Keychain window is enough for a switch that asks a question', async function (t) {
  const m = mac(
    t,
    Object.assign({}, byHand, { app: 'acct-b', used: { 'acct-a': 1, 'acct-b': 0 }, live: NOW - DAY, allow: true }),
  );
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
  atTerminal(t);
  process.stdin.write('y\n');
  const r = await run(m, ['acct-a', '--only', 'cli,app', '--no-verify']);
  assert.match(r.text, /Continue\? \[y\/N\]/);
  assert.match(r.text, /Switched to: acct-a@example\.test/);
  assert.strictEqual(m.asked.length, 1, r.text);
  noSecrets(r.text);
});

test('add --dry-run opens no Keychain window, unless the person asks for the read', async function (t) {
  const there = { app: 'acct-b', used: { 'acct-a': 23, 'acct-b': 0 }, live: NOW, allow: true };
  for (const argv of [
    ['add', '--app', '--dry-run'],
    ['add', 'acct-b', '--app', '--dry-run'],
    ['add', '--dry-run'],
  ]) {
    const m = mac(t, Object.assign({}, byHand, there));
    const r = await run(m, argv);
    assert.strictEqual(m.asked.length, 0, argv.join(' '));
    assert.strictEqual(r.code, 0, r.text);
    assert.match(r.text, /Desktop app: signed in\. Which account that is was not read.*--read-keychain/);
    assert.doesNotMatch(r.text, /would save 'acct|signed in as/, 'no guess is printed as the account');
    const j = JSON.parse((await run(m, argv.concat('--json'))).text.match(/^\{.*\}$/m)[0]);
    const app = argv.includes('--app') ? j : j.app;
    assert.strictEqual(app.account, null);
    assert.match(app.note, /was not read/);
    const read = await run(m, argv.concat('--read-keychain'));
    assert.strictEqual(m.asked.length, 1);
    assert.match(read.text, /'?acct-b/);
    assert.doesNotMatch(read.text, /was not read/);
    noSecrets(r.text + read.text);
  }
});
