// The desktop app's own sign-in after a switch and after a person signed in by hand (FAB-4800).
// Made-up accounts and values only. A stub stands for sqlite3: a cookie file here is one line of text that says when
// its sessionKey was made, so an "account" is known by that time, as in the real jar.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx, writeClaude } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as appsignin from '../src/appsignin.js';
import * as cli from '../src/cli.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as loginhealth from '../src/loginhealth.js';
import * as profiles from '../src/profiles.js';

delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;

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

test('the log says refused only when the account and its organizations were both refused after the start', function (t) {
  const m = mac(t, {
    cli: 'acct-b',
    app: 'acct-b',
    age: { 'acct-a': 1, 'acct-b': 1 },
    used: { 'acct-a': 1, 'acct-b': 0 },
    live: NOW,
  });
  const at = (ms, text) => stamp(ms) + ' [error] ' + text;
  const both = (ms) => at(ms, 'GET /api/account 403') + '\n' + at(ms, 'GET /api/organizations status=403');
  const said = (log) => appsignin.refusedInLog(m.ctx, NOW, { log: log });
  assert.strictEqual(said(both(NOW + 2000)), true);
  assert.strictEqual(said(both(NOW - 60000)), false, 'an earlier start');
  assert.strictEqual(said(at(NOW + 2000, 'GET /api/account 403')), false, 'one refusal can be a hiccup');
  assert.strictEqual(
    said(at(NOW + 2000, 'GET /api/account 200') + '\n' + at(NOW, 'GET /api/organizations 200')),
    false,
  );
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
  const o = { polls: 35, stepMs: 0, sleep: async () => void n++ };
  const late = await appsignin.watch(m.ctx, Object.assign({ session: () => n < 30 }, o));
  assert.strictEqual(late, false);
  assert.strictEqual(n, 30, 'the jar is written up to 30 s later');
  fs.writeFileSync(
    m.ctx.claudeLogPath,
    stamp(NOW + 1000) + ' x /api/account 403\n' + stamp(NOW + 1000) + ' x /api/organizations 403\n',
  );
  assert.strictEqual(await appsignin.watch(m.ctx, Object.assign({ since: NOW }, o)), false);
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
      if (++n === 1) fs.writeFileSync(m.live, SIGNED_OUT);
      if (n === 3) fs.writeFileSync(m.live, jar(NOW + 5000));
    },
  });
  // The person refused the Keychain window of this switch: it is not opened again while waiting.
  assert.strictEqual((await appsignin.waitAndSave(m.ctx, steps({}))).result, 'unknown');
  assert.strictEqual(m.saved('acct-a'), jar(NOW - 22 * DAY));
  n = 0;
  const got = await appsignin.waitAndSave(m.ctx, steps({ key: KEY }));
  assert.deepStrictEqual(got, { result: 'refreshed', account: 'acct-a' });
  assert.strictEqual(m.saved('acct-a'), jar(NOW + 5000));
  assert.strictEqual(m.saved('acct-b'), jar(NOW - DAY), 'the other account is left alone');
  assert.strictEqual(m.asked.length, 0);
  assert.strictEqual(appsignin.saveNew(m.ctx).result, 'unchanged');
});

test('the background pass saves it without the Keychain only when it is certain whose it is', async function (t) {
  const made = NOW - 3600e3;
  const told = [];
  const pass = (m) =>
    loginhealth.renewTick(m.ctx, {
      now: NOW,
      refreshDue: async () => ({ results: [] }),
      recaptureApp: async () => ({ result: 'skipped' }),
      collect: { sessionReport: null },
      notify: async (_c, ev, p) => void (ev === 'login-unsaved' && told.push(p.message)),
    });
  // The dated list was touched for acct-a after the sign-in, and for nobody else.
  const sure = mac(t, {
    cli: 'acct-b',
    app: 'acct-a',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 0, 'acct-b': 0.5 },
    live: made,
  });
  await pass(sure);
  assert.strictEqual(sure.saved('acct-a'), jar(made));
  assert.strictEqual(told.length, 0);

  // The list still names the account before this one (23 Dec 2026): nothing is written, and it is said once.
  const stale = mac(t, {
    cli: 'acct-b',
    app: 'acct-a',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 22, 'acct-b': 0.1 },
    live: made,
  });
  await pass(stale);
  await pass(stale);
  assert.strictEqual(stale.saved('acct-a'), jar(NOW - 22 * DAY));
  assert.strictEqual(stale.saved('acct-b'), jar(NOW - DAY));
  assert.strictEqual(told.length, 1);
  assert.match(told[0], /keyflip add --app/);

  // Two organizations since then: not certain either. The app's log counts too.
  const two = mac(t, {
    cli: 'acct-b',
    app: 'acct-a',
    age: { 'acct-a': 22, 'acct-b': 1 },
    used: { 'acct-a': 0, 'acct-b': 0.5 },
    live: made,
  });
  fs.writeFileSync(two.ctx.claudeLogPath, stamp(NOW) + ' x orgId=' + IDS['acct-b'].org + '\n');
  assert.strictEqual(appsignin.saveNew(two.ctx).result, 'unknown');
  assert.strictEqual(sure.asked.length + stale.asked.length + two.asked.length, 0, 'no Keychain window');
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
