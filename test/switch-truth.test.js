// What a switch, its dry run and `keyflip list` SAY about each surface has to be what happened or what was read:
// a surface --only left out is no failed switch, an app login nobody read is never "already on" an account, and a
// browser nobody looked at is not signed out (FAB-5204).
// Made-up accounts; a stub answers for the Keychain, and it counts how often it was asked.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx, writeClaude } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as browser from '../src/browser.js';
import * as bs from '../src/browserswitch.js';
import * as cli from '../src/cli.js';
import * as profiles from '../src/profiles.js';
import * as switchplan from '../src/switchplan.js';

delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;
process.env.KEYFLIP_TEST_CLAUDE = 'stopped';

const KEY = crypto.randomUUID();
const IDS = {
  'acct-a': { org: 'aaaaaaaa-1111-4111-8111-111111111111', account: 'aaaaaaaa-2222-4222-8222-222222222222' },
  'acct-b': { org: 'bbbbbbbb-1111-4111-8111-111111111111', account: 'bbbbbbbb-2222-4222-8222-222222222222' },
};
const mail = (n) => n + '@example.test';

function tokenOf(name) {
  const key = crypto.pbkdf2Sync(KEY, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(JSON.stringify(IDS[name]), 'utf8'), c.final()]).toString('base64');
}
const cliBlob = (name) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: 'FAKE-' + name,
      refreshToken: 'FAKE-R-' + name,
      expiresAt: Date.now() + 3600e3 * 24,
      scopes: ['user:inference'],
    },
  });

// A Mac with two saved accounts. o.cli: the CLI's account; o.app: whose login the app holds; o.listed: the newest
// account of the app's dated list (what a read without the key falls back to); o.allow: the Keychain dialog is allowed.
function mac(t, o) {
  const asked = [];
  const ctx = makeCtx({
    platform: 'darwin',
    appDataDir: true,
    run: function (cmd, args) {
      if (/security$/.test(cmd)) {
        asked.push(args.join(' '));
        return o.allow ? { code: 0, stdout: KEY + '\n', stderr: '' } : { code: 128, stdout: '', stderr: 'denied' };
      }
      // The saved app sign-in's age: its cookie's creation and end (Chromium time, 28 days).
      if (cmd === 'sqlite3' && o.signInDays !== undefined && /creation_utc/.test(args.join(' '))) {
        const us = (days) => (Date.now() + days * 86400e3 + 11644473600e3) * 1000;
        return { code: 0, stdout: us(-o.signInDays) + '\t' + us(28 - o.signInDays) + '\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    },
  });
  ctx.fetch = null;
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  writeClaude(ctx, {
    oauthAccount: { emailAddress: mail(o.cli), organizationUuid: IDS[o.cli].org },
    userID: 'u-' + o.cli,
  });
  ctx.store.setLive(cliBlob(o.cli));
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  const cfg = { 'oauth:tokenCacheV2': tokenOf(o.app) };
  Object.keys(IDS).forEach(function (n) {
    profiles.write(ctx.configDir, {
      name: n,
      email: mail(n),
      userID: 'u-' + n,
      oauthAccount: { emailAddress: mail(n), organizationUuid: IDS[n].org, accountUuid: IDS[n].account },
    });
    if (!(o.noCli || []).includes(n)) ctx.store.setProfile(n, cliBlob(n));
    if (!(o.noApp || []).includes(n)) {
      fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': tokenOf(n) }));
      fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'sessionKey FAKE-SAVED-' + n);
    }
    fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', IDS[n].account, IDS[n].org), { recursive: true });
    cfg['dxt:allowlistLastUpdated:' + IDS[n].org] = '2026-07-01T00:00:00.000Z';
  });
  cfg['dxt:allowlistLastUpdated:' + IDS[o.listed || o.app].org] = '2026-07-02T00:00:00.000Z';
  fs.writeFileSync(path.join(ctx.appDataDir, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'sessionKey FAKE-LIVE-' + o.app);
  return {
    ctx: ctx,
    asked: asked,
    appToken: () => JSON.parse(fs.readFileSync(path.join(ctx.appDataDir, 'config.json'), 'utf8'))['oauth:tokenCacheV2'],
    cliEmail: () => JSON.parse(fs.readFileSync(ctx.claudeConfigPath, 'utf8')).oauthAccount.emailAddress,
  };
}

async function run(m, argv) {
  const out = [];
  const wasOut = process.stdout.write;
  const wasErr = process.stderr.write;
  const wasExit = process.exitCode;
  const take = (was, stream) =>
    function (c, enc, cb) {
      if (typeof c !== 'string') return was.call(stream, c, enc, cb);
      out.push(c);
      const done = typeof enc === 'function' ? enc : cb;
      if (done) done();
      return true;
    };
  process.stdout.write = take(wasOut, process.stdout);
  process.stderr.write = take(wasErr, process.stderr);
  process.exitCode = 0;
  try {
    await cli.main(argv, m.ctx);
    return { text: out.join(''), code: process.exitCode || 0 };
  } finally {
    process.stdout.write = wasOut;
    process.stderr.write = wasErr;
    process.exitCode = wasExit;
  }
}
const json = async (m, argv) => JSON.parse((await run(m, argv.concat('--json'))).text.match(/^\{.*\}$/m)[0]);

// ---- A: a switch that left the CLI out ----

test('--only app: the CLI on another account is where it was left, not a switch that did not land', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true });
  const r = await run(m, ['acct-a', '--only', 'app']);
  assert.strictEqual(r.code, 0, r.text);
  assert.match(r.text, /Switched the desktop app to: acct-a@example\.test \(the CLI stays on acct-b@example\.test\)/);
  assert.doesNotMatch(r.text, /did not land/);
  assert.strictEqual(m.appToken(), tokenOf('acct-a'));
  assert.strictEqual(m.cliEmail(), mail('acct-b'));
  assert.strictEqual(m.asked.length, 1, 'one switch asks for the Keychain once');
});

test('--only app --rollback-on-fail keeps a good switch, though the CLI is on another account', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true });
  const j = await json(m, ['acct-a', '--only', 'app', '--rollback-on-fail']);
  assert.strictEqual(j.appSwitched, true);
  assert.strictEqual(j.cliSwitched, false);
  assert.strictEqual(j.rolledBackTo, undefined);
  assert.strictEqual(m.appToken(), tokenOf('acct-a'));
});

test('an account without a saved CLI login moves the app alone, and the line says so', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true, noCli: ['acct-a'] });
  const r = await run(m, ['acct-a']);
  assert.strictEqual(r.code, 0, r.text);
  assert.match(r.text, /Switched the desktop app to: acct-a@example\.test/);
  assert.doesNotMatch(r.text, /did not land/);
});

test('an account with no saved login at all is not "switched"', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true, noCli: ['acct-a'], noApp: ['acct-a'] });
  const r = await run(m, ['acct-a']);
  assert.strictEqual(r.code, 1, r.text);
  assert.doesNotMatch(r.text, /Switched/);
  assert.match(r.text, /Neither the CLI nor the desktop app was switched/);
  assert.strictEqual((await json(m, ['acct-a'])).switched, null);
});

test('an old saved app sign-in is told before anything moves, whichever way the app is switched (FAB-4800)', async function (t) {
  const old = /the saved app sign-in for 'acct-a' is 11 day\(s\) old and may no longer be accepted/;
  for (const argv of [['acct-a'], ['acct-a', '--only', 'app']]) {
    const m = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true, signInDays: 11 });
    const r = await run(m, argv);
    assert.strictEqual(r.code, 0, r.text);
    assert.match(r.text, old);
    assert.match(r.text, /`keyflip add acct-a --app`/);
    assert.ok(r.text.search(old) < r.text.indexOf('Switched'), 'the warning comes first');
  }
  const cliOnly = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true, signInDays: 11 });
  assert.doesNotMatch((await run(cliOnly, ['acct-a', '--only', 'cli'])).text, /saved app sign-in/);
  const fresh = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true, signInDays: 3 });
  assert.doesNotMatch((await run(fresh, ['acct-a'])).text, /saved app sign-in/);
});

// ---- B: the plan ----

test('--only app --dry-run names the account the CLI stays on', async function (t) {
  process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = '1';
  t.after(() => delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT);
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', allow: true });
  const r = await run(m, ['acct-a', '--only', 'app', '--dry-run']);
  assert.match(r.text, /desktop app login would move; the CLI stays on acct-b@example\.test \(left out by --only\)/);
  assert.doesNotMatch(r.text, /the CLI is already on this account/);

  // The app is on the target, the CLI is not: only the app is "already" there.
  const there = await run(m, ['acct-b', '--only', 'app', '--dry-run']);
  assert.match(there.text, /the desktop app is on this account; nothing to move there; the CLI is already/);
  const app = mac(t, { cli: 'acct-b', app: 'acct-a', allow: true });
  const half = await run(app, ['acct-a', '--only', 'app', '--dry-run']);
  assert.match(half.text, /the desktop app is on this account; nothing to move there; the CLI stays on acct-b@/);
  assert.doesNotMatch(half.text, /the CLI and desktop app are on this account/);
});

test('--only cli --dry-run does not speak of --force or of the desktop app', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b' });
  const r = await run(m, ['acct-a', '--only', 'cli', '--dry-run']);
  assert.match(r.text, /the CLI login would move in place; the desktop app is not touched/);
  assert.doesNotMatch(r.text, /WITHOUT closing Claude/);
  const on = await run(m, ['acct-b', '--only', 'cli', '--dry-run']);
  assert.match(on.text, /already active — the CLI is on this account/);
  assert.doesNotMatch(on.text, /CLI and desktop app are/);
});

test('--dry-run without Keychain access: a guessed app account is not "already on", and nothing is asked', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', listed: 'acct-a' });
  const r = await run(m, ['acct-a', '--only', 'app', '--dry-run']);
  assert.doesNotMatch(r.text, /already/);
  assert.match(r.text, /warn: +the desktop app's account is not confirmed: needs Keychain access/);
  const all = await run(mac(t, { cli: 'acct-a', app: 'acct-b', listed: 'acct-a' }), ['acct-a', '--dry-run']);
  assert.match(all.text, /the CLI is on this account; the desktop app was not checked/);
  assert.doesNotMatch(all.text, /already on it too/);
  assert.deepStrictEqual(m.asked, []);
});

test('switchplan: an unconfirmed app account never settles the plan', function () {
  const facts = {
    target: 'acct-a',
    email: mail('acct-a'),
    activeCliEmail: mail('acct-a'),
    appActiveProfile: 'acct-a',
    appCaptured: true,
    cliCaptured: true,
    targetState: 'ok',
  };
  const only = { surfaces: { cli: false, app: true, browser: false, only: true } };
  assert.strictEqual(switchplan.build(facts, only).mode, 'already-active');
  const guess = Object.assign({ appUnconfirmed: 'not confirmed: x' }, facts);
  assert.strictEqual(switchplan.build(guess, only).mode, 'app-only');
  assert.match(switchplan.build(guess, only).warns.join(' '), /not confirmed: x/);
  assert.doesNotMatch(switchplan.build(guess, {}).skips.join(' '), /desktop app is already/);
});

// ---- C: the app's login could not be read ----

test('--only app: a refused Keychain is never "already on" the account the stale list names', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', listed: 'acct-a' });
  const r = await run(m, ['acct-a', '--only', 'app']);
  assert.strictEqual(r.code, 1, r.text);
  assert.doesNotMatch(r.text, /already on|Switched/);
  assert.match(r.text, /could not be identified \(keychain-locked\)/);
  assert.match(r.text, /allow the Keychain prompt/);
  assert.strictEqual(m.appToken(), tokenOf('acct-b'), 'nothing was written');
});

test('--only app: a login that was read as the target is still a no-op', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-a', listed: 'acct-b', allow: true });
  const r = await run(m, ['acct-a', '--only', 'app']);
  assert.strictEqual(r.code, 0, r.text);
  assert.match(r.text, /The desktop app is already on 'acct-a@example\.test'/);
  assert.strictEqual(m.asked.length, 1);
});

test('--only app: a dialog allowed on the second try finds the app on the target and does not claim a switch', async function (t) {
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(() => (process.env.KEYFLIP_TEST_CLAUDE = 'stopped'));
  const m = mac(t, { cli: 'acct-b', app: 'acct-a', allow: true });
  const real = m.ctx.run;
  let n = 0;
  m.ctx.run = function (cmd, args) {
    if (/security$/.test(cmd) && n++ === 0) return { code: 128, stdout: '', stderr: 'denied' };
    return real(cmd, args);
  };
  const r = await run(m, ['acct-a', '--only', 'app', '--restart']);
  assert.strictEqual(r.code, 0, r.text);
  assert.match(r.text, /already on 'acct-a@example\.test'/);
  assert.doesNotMatch(r.text, /Switched|switched the Claude desktop-app login/);
});

test('a plain switch with the CLI on the target does not vouch for an app it could not read', async function (t) {
  const m = mac(t, { cli: 'acct-a', app: 'acct-b', listed: 'acct-a' });
  const r = await run(m, ['acct-a']);
  assert.strictEqual(r.code, 1, r.text);
  assert.match(r.text, /'acct-a@example\.test' is already active \(CLI\)/);
  assert.match(r.text, /the desktop app was left alone: .*not confirmed: the Keychain did not give its key/);
  assert.doesNotMatch(r.text, /CLI \+ desktop app/);
  assert.match((await json(m, ['acct-a'])).desktopApp, /^unknown/);

  const read = await run(mac(t, { cli: 'acct-a', app: 'acct-a', allow: true }), ['acct-a']);
  assert.strictEqual(read.code, 0, read.text);
  assert.match(read.text, /is already active \(CLI \+ desktop app\)/);
});

// ---- D: list ----

function addChrome(m) {
  const dir = path.join(m.ctx.home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Cookies'), '');
}

test('list without Keychain access: the browser was not checked, the app is not confirmed, nothing is asked', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b', listed: 'acct-a' });
  addChrome(m);
  const r = await run(m, ['list']);
  assert.strictEqual(r.code, 0, r.text);
  assert.doesNotMatch(r.text, /signed out of claude\.ai/);
  assert.match(r.text, /Browser \(Claude extension\): not checked \(Chrome[^)]*\): needs Keychain access/);
  assert.match(
    r.text,
    /desktop app: acct-a@example\.test {3}\(not confirmed: needs Keychain access, run `keyflip status/,
  );
  assert.match(r.text, /active: app \(not confirmed\)/);
  const j = await json(m, ['list']);
  assert.strictEqual(j.activeApp, mail('acct-a'), 'the field keeps its meaning');
  assert.match(j.activeAppUnconfirmed, /^not confirmed/);
  assert.strictEqual(j.browsersUnread.length, 1);
  assert.strictEqual(j.accounts[0].browserSignedIn, false);
  assert.match((await run(m, ['status'])).text, /Desktop app: acct-a@example\.test {2}\(not confirmed/);
  assert.deepStrictEqual(m.asked, []);

  // The command the note names does confirm it.
  m.ctx.safeStoragePassword = KEY;
  const st = await run(m, ['status']);
  assert.match(st.text, /Desktop app: acct-b@example\.test/);
  assert.doesNotMatch(st.text, /not confirmed/);
  const l = await run(m, ['list']);
  assert.match(l.text, /desktop app: acct-b@example\.test/);
  assert.doesNotMatch(l.text, /not confirmed/);
});

test('list on an app that is signed out has nothing to confirm', async function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b' });
  fs.writeFileSync(path.join(m.ctx.appDataDir, 'Cookies'), 'lastActiveOrg');
  const r = await run(m, ['list']);
  assert.match(r.text, /desktop app: unknown {2}\(signed out on disk/);
  assert.doesNotMatch(r.text, /not confirmed/);
});

test('a browser jar that could not be read is unknown; one without a login is signed out', function (t) {
  const m = mac(t, { cli: 'acct-b', app: 'acct-b' });
  const jar = path.join(m.ctx.home, 'Cookies');
  fs.writeFileSync(jar, '');
  const b = { id: 'chrome', name: 'Chrome', cookies: jar, platform: 'darwin' };
  const look = function (stdout, key) {
    const br = Object.assign({}, browser, {
      readClaudeCookies: (x, o) =>
        browser.readClaudeCookies(
          x,
          Object.assign({}, o, {
            key: key,
            run: (cmd) => (cmd === 'sqlite3' ? { code: 0, stdout: stdout } : { code: 1, stdout: '' }),
          }),
        ),
    });
    return bs.status(m.ctx, { browser: br, installed: [b], readKeychain: true }).chrome;
  };
  assert.strictEqual(look('', Buffer.alloc(16)).label, 'not signed in');
  const locked = look('', null);
  assert.strictEqual(locked.signedIn, null);
  assert.strictEqual(locked.label, 'unknown (could not be read)');
  assert.strictEqual(look("sessionKey\x01X'763230FFFF'", Buffer.alloc(16)).signedIn, null, 'rows nobody could decrypt');
});
