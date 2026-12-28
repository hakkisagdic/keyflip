// Switch-time preservation of the account you are LEAVING: its desktop-app login and
// freshly-flushed session cookie are re-snapshotted into its own profile, which is what
// later lets `keyflip chat --as <that account>` read its cloud history. Two invariants
// are tested here: it only fires on a CONFIRMED token decrypt (a mislabelled snapshot
// would overwrite a good capture with the wrong account's blob), and never while the
// app is open (its files are locked).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as cli from '../src/cli.js';
import * as appauth from '../src/appauth.js';
import * as profiles from '../src/profiles.js';
import { execFileSync } from 'child_process';
import { makeCtx, withHalfSwitch } from './helpers.js';
import { SQLITE_SKIP } from './sqlite.js';

const PW = 'unit-test-safe-storage';
const ORG = '11111111-2222-3333-4444-555555555555';

// An Electron safeStorage blob: base64("v10" + AES-128-CBC(json)), IV = 16 spaces.
function tokenBlob(text) {
  const key = crypto.pbkdf2Sync(PW, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text), c.final()]).toString('base64');
}

function darwinCtx(token) {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.safeStoragePassword = PW; // never touch the real Keychain in tests
  const ad = path.join(ctx.home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(ad, { recursive: true });
  const cfg = { 'oauth:tokenCacheV2': token };
  cfg['dxt:allowlistLastUpdated:' + ORG] = '2026-07-05T00:00:00.000Z';
  fs.writeFileSync(path.join(ad, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(ad, 'Cookies'), 'sessionKey YAHOO-COOKIE');
  ctx.appDataDir = ad;
  profiles.write(ctx.configDir, {
    name: 'yahoo',
    email: 'y@example.com',
    oauthAccount: { organizationUuid: ORG },
    savedAt: ctx.now(),
  });
  return ctx;
}
const appJson = function (ctx) {
  return path.join(ctx.configDir, 'app', 'yahoo.json');
};
const appCookies = function (ctx) {
  return path.join(ctx.configDir, 'app', 'yahoo.cookies');
};

test('a switch keeps the outgoing account readable: token + session cookie refreshed', function () {
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  const ctx = darwinCtx(tokenBlob(JSON.stringify({ subscriptionUUID: ORG })));
  fs.mkdirSync(path.dirname(appJson(ctx)), { recursive: true });
  fs.writeFileSync(appJson(ctx), JSON.stringify({ 'oauth:tokenCacheV2': 'OLD-STALE-BLOB' }));

  const r = cli.preserveOutgoingAppLogin(ctx);
  assert.ok(r && r.ok, 'a confirmed decrypt identifies the outgoing account');
  const live = JSON.parse(fs.readFileSync(path.join(ctx.appDataDir, 'config.json'), 'utf8'));
  assert.strictEqual(
    JSON.parse(fs.readFileSync(appJson(ctx), 'utf8'))['oauth:tokenCacheV2'],
    live['oauth:tokenCacheV2'],
    'the live token replaced the stale capture',
  );
  assert.match(
    fs.readFileSync(appCookies(ctx), 'utf8'),
    /sessionKey YAHOO-COOKIE/,
    'the flushed cookie came along too',
  );
});

test('an inferred (undecryptable) app account never overwrites a saved capture', function () {
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  const ctx = darwinCtx('not-a-v10-blob'); // detectAppAccount falls back to the allowlist guess
  fs.mkdirSync(path.dirname(appJson(ctx)), { recursive: true });
  fs.writeFileSync(appJson(ctx), JSON.stringify({ 'oauth:tokenCacheV2': 'GOOD-CAPTURE' }));

  assert.strictEqual(cli.preserveOutgoingAppLogin(ctx), null);
  assert.match(
    fs.readFileSync(appJson(ctx), 'utf8'),
    /GOOD-CAPTURE/,
    'left alone — a guess is not worth a clobbered capture',
  );
});

test('nothing is preserved while the app is open (its login files are locked)', function () {
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  const ctx = darwinCtx(tokenBlob(JSON.stringify({ subscriptionUUID: ORG })));
  assert.strictEqual(cli.preserveOutgoingAppLogin(ctx), null);
  assert.strictEqual(fs.existsSync(appJson(ctx)), false);
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
});

test('an app login keyflip has never saved is skipped, not guessed into a profile', function () {
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  const ctx = darwinCtx(tokenBlob(JSON.stringify({ subscriptionUUID: ORG })));
  fs.rmSync(path.join(ctx.configDir, 'yahoo.json'), { force: true }); // no profile owns this org
  profiles.write(ctx.configDir, { name: 'other', email: 'o@example.com', oauthAccount: {}, savedAt: ctx.now() });
  assert.strictEqual(cli.appActiveProfile(ctx), ''); // org resolves to no profile
  assert.strictEqual(cli.preserveOutgoingAppLogin(ctx), null);
  assert.strictEqual(
    fs.existsSync(appJson(ctx)),
    false,
    'nothing was captured into a profile that is not this account',
  );
});

// The app is on yahoo; a switch to `other` replaced the cookies, could not write the token and could not go back.
function halfSwitched() {
  process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  const ctx = darwinCtx(tokenBlob(JSON.stringify({ subscriptionUUID: ORG })));
  fs.mkdirSync(path.dirname(appJson(ctx)), { recursive: true });
  fs.writeFileSync(appJson(ctx), JSON.stringify({ 'oauth:tokenCacheV2': 'SAVED-YAHOO' }));
  fs.writeFileSync(appCookies(ctx), 'sessionKey SAVED-YAHOO');
  fs.writeFileSync(appauth.profilePath(ctx, 'other'), JSON.stringify({ 'oauth:tokenCacheV2': 'SAVED-OTHER' }));
  fs.writeFileSync(appauth.profileCookiesPath(ctx, 'other'), 'sessionKey SAVED-OTHER');
  const live = () => ['config.json', 'Cookies'].map((n) => fs.readFileSync(path.join(ctx.appDataDir, n), 'utf8'));
  const before = live();
  const r = withHalfSwitch(ctx, () => appauth.applyFromProfile(ctx, 'other'));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /Cookies could not be put back either/);
  assert.deepStrictEqual(live(), [before[0], 'sessionKey SAVED-OTHER'], 'the token of one, the cookies of the other');
  return ctx;
}
const savedYahoo = (ctx) => [appJson(ctx), appCookies(ctx)].map((f) => fs.readFileSync(f, 'utf8'));
const SAVED_YAHOO = [JSON.stringify({ 'oauth:tokenCacheV2': 'SAVED-YAHOO' }), 'sessionKey SAVED-YAHOO'];

test('the files of two accounts that a failed switch left are not saved, until a switch succeeds', function () {
  const ctx = halfSwitched();
  const said = [];
  const write = process.stdout.write;
  let r;
  process.stdout.write = (s) => said.push(String(s)) > 0;
  try {
    r = cli.preserveOutgoingAppLogin(ctx);
  } finally {
    process.stdout.write = write;
  }
  assert.strictEqual(r, null);
  assert.deepStrictEqual(savedYahoo(ctx), SAVED_YAHOO, 'the saved login is left alone');
  assert.strictEqual(said.length, 1, said.join(''));
  assert.match(said[0], /not saved to 'yahoo': a switch of the desktop app did not finish/);

  // One that fails and leaves the files as they were changes nothing about that.
  const token = path.join(ctx.appDataDir, 'config.json');
  const rename = fs.renameSync;
  const writeFile = fs.writeFileSync;
  const busy = (own, at) =>
    function () {
      if (arguments[at] === token) throw Object.assign(new Error('made up'), { code: 'EBUSY' });
      return own.apply(fs, arguments);
    };
  fs.renameSync = busy(rename, 1);
  fs.writeFileSync = busy(writeFile, 0);
  try {
    assert.match(appauth.applyFromProfile(ctx, 'other').reason, /the app keeps the login it had$/);
  } finally {
    fs.renameSync = rename;
    fs.writeFileSync = writeFile;
  }
  assert.strictEqual(appauth.snapshotToProfile(ctx, 'yahoo', { preserve: true }).unfinished, true);

  assert.strictEqual(appauth.applyFromProfile(ctx, 'other').ok, true);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(appJson(ctx))).sort(), [
    '.last-put',
    'other.cookies',
    'other.json',
    'yahoo.cookies',
    'yahoo.json',
  ]);
  assert.strictEqual(appauth.snapshotToProfile(ctx, 'other', { preserve: true }).ok, true);
});

test('a sign-in made in the app after a failed switch is saved again', function () {
  const ctx = halfSwitched();
  // A made-up sqlite3 that knows when the sign-in was made (Chromium: microseconds since 1601).
  const madeAt = (ms) => (cmd, args) =>
    args[0] === '-separator'
      ? { code: 0, stdout: (ms + 11644473600000) * 1000 + '\t0\n', stderr: '' }
      : { code: 1, stdout: '', stderr: '' };
  const save = (ms) => appauth.snapshotToProfile(ctx, 'yahoo', { preserve: true, run: madeAt(ms) });
  assert.strictEqual(save(Date.now() - 86400000).unfinished, true, 'the sign-in the switch put there');
  assert.deepStrictEqual(savedYahoo(ctx), SAVED_YAHOO);
  assert.strictEqual(save(Date.now() + 60000).ok, true);
});

test(
  'without the sqlite3 program a new sign-in after a failed switch is seen as well',
  { skip: SQLITE_SKIP },
  function () {
    const ctx = halfSwitched();
    const jar = path.join(ctx.appDataDir, 'Cookies');
    const noProgram = () => ({ code: 1, stdout: '', stderr: '' }); // as exec.js answers for a missing program
    const save = (ms) => {
      fs.rmSync(jar, { force: true });
      const at = (ms + 11644473600000) * 1000;
      execFileSync('sqlite3', [
        jar,
        'CREATE TABLE cookies(creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL, name TEXT NOT NULL, expires_utc INTEGER);' +
          `INSERT INTO cookies VALUES(${at}, '.claude.ai', 'sessionKey', 0);` +
          `INSERT INTO cookies VALUES(${at + 9e15}, '.example.com', 'sessionKey', 0);`,
      ]);
      return appauth.snapshotToProfile(ctx, 'yahoo', { preserve: true, run: noProgram });
    };
    assert.strictEqual(save(Date.now() - 86400000).unfinished, true, 'the sign-in the switch put there');
    assert.deepStrictEqual(savedYahoo(ctx), SAVED_YAHOO);
    assert.strictEqual(save(Date.now() + 60000).ok, true);
  },
);

test('an empty mark of a failed switch still counts', function () {
  const ctx = halfSwitched();
  fs.writeFileSync(path.join(path.dirname(appJson(ctx)), '.unfinished-switch'), '');
  const made = (cmd, args) =>
    args[0] === '-separator' ? { code: 0, stdout: '13400000000000000\t0\n' } : { code: 1, stdout: '' };
  assert.strictEqual(appauth.switchUnfinished(ctx), true);
  assert.strictEqual(appauth.snapshotToProfile(ctx, 'yahoo', { preserve: true, run: made }).unfinished, true);
  assert.deepStrictEqual(savedYahoo(ctx), SAVED_YAHOO);
});

// ---- browser-session capture: the other thing that makes an account's cloud Chat
// readable later (`keyflip chat --as <name>` reads these snapshots).

const CHROME = { id: 'chrome', name: 'Chrome' };
const OTHER_ORG = '99999999-8888-7777-6666-555555555555';

function captureCtx() {
  const ctx = darwinCtx(tokenBlob(JSON.stringify({ subscriptionUUID: ORG })));
  profiles.write(ctx.configDir, {
    name: 'elsewhere',
    email: 'elsewhere@example.com',
    oauthAccount: { organizationUuid: OTHER_ORG },
    savedAt: ctx.now(),
  });
  return ctx;
}

test('browser capture saves the claude.ai session under the account it belongs to', function () {
  const ctx = captureCtx();
  const saved = [];
  const r = cli.browserCapture(ctx, 'yahoo', {
    installed: [CHROME],
    readClaudeCookies: function () {
      return { cookie: 'sessionKey=S; lastActiveOrg=' + ORG, org: ORG };
    },
    saveSession: function (name, b) {
      saved.push(name + '/' + b.id);
      return true;
    },
  });
  assert.deepStrictEqual(saved, ['yahoo/chrome']);
  assert.deepStrictEqual(r.saved, ['Chrome']);
  assert.strictEqual(r.skipped.length, 0);
});

test('browser capture refuses to file a session under the WRONG account', function () {
  // The whole point of a saved session is that it is read back as that account later;
  // mislabelled cookies would silently poison every `chat --as` read.
  const ctx = captureCtx();
  let savedCalls = 0;
  const r = cli.browserCapture(ctx, 'yahoo', {
    installed: [CHROME],
    readClaudeCookies: function () {
      return { cookie: 'sessionKey=S', org: OTHER_ORG };
    },
    saveSession: function () {
      savedCalls++;
      return true;
    },
  });
  assert.strictEqual(savedCalls, 0, 'nothing was written');
  assert.deepStrictEqual(r.saved, []);
  assert.strictEqual(r.skipped[0].reason, 'other-account');
  assert.strictEqual(r.skipped[0].signedInAs, 'elsewhere@example.com', 'says who is actually in there');
});

test('a browser with no readable claude.ai session is reported, not guessed', function () {
  const ctx = captureCtx();
  const r = cli.browserCapture(ctx, 'yahoo', {
    installed: [CHROME],
    readClaudeCookies: function () {
      return null; // app-bound cookie encryption, or simply not signed in
    },
    saveSession: function () {
      assert.fail('must not save when nothing could be read');
    },
  });
  assert.deepStrictEqual(r.saved, []);
  assert.strictEqual(r.skipped[0].reason, 'no-readable-session');
});

// ---- did the app actually come back signed in after the switch reopened it? ----
// A restored jar is only half the story: the app trades its session cookie for a fresh
// token cache at launch, and if claude.ai has since rotated that session the app deletes
// the cookie and shows its sign-in screen. verifyAppRelogin is what stops keyflip from
// calling that a clean switch.
function reloginOpts(probe, calls) {
  return {
    polls: 4,
    stepMs: 1,
    sleep: async function (ms) {
      calls.push(ms);
    },
    session: probe,
  };
}

test('verifyAppRelogin: a cookie the app cleared is reported at once, not as a clean switch', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'Library', 'Application Support', 'Claude');
  const calls = [];
  const r = await cli.verifyAppRelogin(
    ctx,
    reloginOpts(() => false, calls),
  );
  assert.strictEqual(r, false);
  assert.strictEqual(calls.length, 1, 'stops polling on the first cleared reading');
});

test('verifyAppRelogin: a session that survives the app boot passes', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'Library', 'Application Support', 'Claude');
  const calls = [];
  assert.strictEqual(
    await cli.verifyAppRelogin(
      ctx,
      reloginOpts(() => true, calls),
    ),
    true,
  );
  assert.strictEqual(calls.length, 4, 'waits out the settle window on success');
});

test('verifyAppRelogin: an unreadable jar is retried instead of guessed at', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.appDataDir = path.join(ctx.home, 'Library', 'Application Support', 'Claude');
  let n = 0;
  const calls = [];
  const r = await cli.verifyAppRelogin(
    ctx,
    reloginOpts(function () {
      n++;
      return n < 3 ? null : true; // locked/being-written, then readable
    }, calls),
  );
  assert.strictEqual(r, true);
  assert.strictEqual(n, 4, 'the two unreadable readings did not end the poll');
});

test('verifyAppRelogin: nothing to check where there is no desktop app', async function () {
  const calls = [];
  assert.strictEqual(
    await cli.verifyAppRelogin(
      makeCtx({ platform: 'linux' }),
      reloginOpts(() => true, calls),
    ),
    null,
  );
  assert.strictEqual(calls.length, 0);
});
