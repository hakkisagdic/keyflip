// Tests for the `keyflip login` helpers (src/login.js) — the browser OAuth itself
// can't be unit-tested, so we cover credential-reading, the macOS Keychain service
// derivation, status parsing, and the non-interactive refusal.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as login from '../src/login.js';
import * as profiles from '../src/profiles.js';
import * as oauth from '../src/oauth.js';
import * as claudesources from '../src/claudesources.js';
import * as quotatable from '../src/quotatable.js';
import { homeEnv, makeCtx } from './helpers.js';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-login-'));
}

test('buildLoginArgs wires --sso / --console / --email into `claude auth login` (#7)', function () {
  assert.deepStrictEqual(login.buildLoginArgs({}), ['auth', 'login', '--claudeai']);
  assert.deepStrictEqual(login.buildLoginArgs({ sso: true }), ['auth', 'login', '--claudeai', '--sso']);
  assert.deepStrictEqual(login.buildLoginArgs({ useConsole: true }), ['auth', 'login', '--console']);
  assert.deepStrictEqual(login.buildLoginArgs({ sso: true, useConsole: true, email: 'you@corp.com' }), [
    'auth',
    'login',
    '--console',
    '--sso',
    '--email',
    'you@corp.com',
  ]);
  // no --sso unless asked — guards against the flag silently drifting off
  assert.strictEqual(login.buildLoginArgs({ email: 'a@b.c' }).indexOf('--sso'), -1);
});

test('isoKeychainService derives "Claude Code-credentials-<8 hex>" and is deterministic', function () {
  const a = login.isoKeychainService('/some/dir');
  assert.match(a, /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.strictEqual(a, login.isoKeychainService('/some/dir'));
  assert.notStrictEqual(a, login.isoKeychainService('/other/dir'));
});

test('validBlob accepts a real OAuth blob, rejects junk and empty tokens', function () {
  assert.ok(login.validBlob(JSON.stringify({ claudeAiOauth: { accessToken: 'x' } })));
  assert.strictEqual(login.validBlob('not json'), null);
  assert.strictEqual(login.validBlob(JSON.stringify({ claudeAiOauth: {} })), null);
  assert.strictEqual(login.validBlob(JSON.stringify({ claudeAiOauth: { accessToken: '   ' } })), null);
});

test('readIsolatedCredential reads the isolated .credentials.json; null when absent', function () {
  const d = tmp();
  fs.writeFileSync(
    path.join(d, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'tok123', refreshToken: 'r' } }),
  );
  const got = login.readIsolatedCredential(d, { platform: 'linux' });
  assert.ok(got && JSON.parse(got).claudeAiOauth.accessToken === 'tok123');
  assert.strictEqual(login.readIsolatedCredential(tmp(), { platform: 'linux' }), null);
});

test('readIsolatedCredential falls back to the hashed Keychain on macOS', function () {
  const d = tmp(); // no .credentials.json file
  const svc = login.isoKeychainService(d);
  let asked = null;
  const fakeRun = function (cmd, args) {
    asked = { cmd: cmd, args: args };
    return { code: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'kc-tok' } }) };
  };
  const got = login.readIsolatedCredential(d, { platform: 'darwin', run: fakeRun });
  assert.ok(got && JSON.parse(got).claudeAiOauth.accessToken === 'kc-tok');
  assert.strictEqual(asked.cmd, '/usr/bin/security');
  assert.ok(asked.args.indexOf(svc) !== -1, 'queried the hashed service');
});

test('parseAuthStatus extracts identity fields', function () {
  const st = login.parseAuthStatus(
    JSON.stringify({ loggedIn: true, email: 'a@x.com', orgId: 'o1', orgName: 'Org', subscriptionType: 'max' }),
  );
  assert.deepStrictEqual(st, { email: 'a@x.com', orgId: 'o1', orgName: 'Org', plan: 'max', loggedIn: true });
  assert.strictEqual(login.parseAuthStatus('garbage'), null);
});

test('`keyflip login` refuses in --json mode (interactive/browser)', function () {
  const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
  // A temp HOME: the refusal must not depend on (or touch) the real config dir and its lock file.
  const r = _child_process.spawnSync(process.execPath, [BIN, '--json', 'login'], {
    encoding: 'utf8',
    input: '',
    env: homeEnv(tmp()),
  });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /interactive|browser/);
});

test('extractCode pulls the OAuth code from a bare code or a redirect URL', function () {
  assert.strictEqual(login.extractCode('ABC123'), 'ABC123');
  assert.strictEqual(login.extractCode('  spaced-code  '), 'spaced-code');
  assert.strictEqual(
    login.extractCode('https://platform.claude.com/oauth/code/callback?code=XYZ%2F789&state=s'),
    'XYZ/789',
  );
  assert.strictEqual(login.extractCode('https://x/cb?state=s&code=CODE9&foo=1'), 'CODE9');
});

test('extractCode survives a malformed percent-encoding instead of throwing', function () {
  assert.strictEqual(login.extractCode('https://x/cb?code=ab%zz&state=1'), 'ab%zz');
  assert.strictEqual(login.extractCode('https://x/cb?code=a%2Fb&state=1'), 'a/b');
  assert.strictEqual(login.extractCode('  plaincode  '), 'plaincode');
});

// ---- FAB-4861: a saved name takes only its own account ----

const blobOf = (who, expiresAt) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: 'FAKE-AT-' + who,
      refreshToken: 'FAKE-RT-' + who,
      expiresAt: expiresAt === undefined ? Date.now() + 8 * 3600e3 : expiresAt,
      scopes: ['user:profile'],
    },
  });

// 'work' and 'home' are saved with old logins; the browser signs in as `who` (null: `claude auth status` says nothing).
function savedTwo(who) {
  const ctx = makeCtx();
  for (const n of ['work', 'home']) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.test',
      oauthAccount: { emailAddress: n + '@example.test' },
    });
    ctx.store.setProfile(n, blobOf('old-' + n, 1000));
  }
  const iso = tmp();
  fs.writeFileSync(path.join(iso, '.credentials.json'), blobOf('new'));
  const run = () => ({ code: 0, stdout: who ? JSON.stringify({ loggedIn: true, email: who, orgId: 'org-1' }) : '' });
  const disk = () =>
    fs
      .readdirSync(ctx.configDir, { recursive: true })
      .map(String)
      .sort()
      .filter((f) => fs.statSync(path.join(ctx.configDir, f)).isFile())
      .map((f) => f + '\n' + fs.readFileSync(path.join(ctx.configDir, f), 'utf8'));
  const state = () => JSON.stringify([disk(), ctx.store.getProfile('work'), ctx.store.getProfile('home')]);
  const capture = (opts) => login.captureFromIso(ctx, iso, {}, Object.assign({ run: run }, opts));
  return { ctx, capture, state };
}

test('login <saved name> with another account in the browser: code mismatch, nothing is written', function () {
  // the other account is saved too (its profile was refreshed before), or is not known at all
  for (const who of ['home@example.test', 'stranger@example.test']) {
    const t = savedTwo(who);
    const before = t.state();
    assert.throws(
      () => t.capture({ name: 'work' }),
      function (e) {
        assert.strictEqual(e.code, 'mismatch');
        assert.strictEqual(e.actual, who);
        assert.match(e.message, /not work@example\.test; nothing was saved/);
        assert.match(e.help, /private window/);
        assert.ok(e.help.includes(login.SIGN_IN_URL) && e.help.includes('keyflip login work --manual'));
        assert.doesNotMatch(e.message + e.help, /--fresh|browser logout/);
        return true;
      },
    );
    assert.strictEqual(t.state(), before);
  }
});

test('login <saved name>: an account that cannot be checked, or an --email of another one, writes nothing', async function () {
  const t = savedTwo(null);
  const before = t.state();
  assert.throws(
    () => t.capture({ name: 'work' }),
    (e) => e.code === 'unverified',
  );
  assert.throws(
    () => t.capture({ name: 'work', email: 'home@example.test' }),
    (e) => e.code === 'name-taken',
  );
  await assert.rejects(
    login.performLogin(t.ctx, {
      name: 'work',
      email: 'home@example.test',
      waitForPerson: () => assert.fail('a browser opens'),
    }),
    (e) => e.code === 'name-taken',
    'said before a browser opens',
  );
  assert.strictEqual(t.state(), before);
});

test('login: the caller can let its lock go while the person signs in, and only then (FAB-4800)', async function () {
  const t = savedTwo(null);
  const before = t.state();
  for (const how of ['performLogin', 'performLoginManual']) {
    const steps = [];
    // The sign-in itself is not started: the wait ends without one, as when the person closes the browser.
    const waitForPerson = async function (signIn) {
      steps.push(typeof signIn);
      return { status: 1 };
    };
    await assert.rejects(login[how](t.ctx, { name: 'work', waitForPerson: waitForPerson }));
    assert.deepStrictEqual(steps, ['function'], how);
  }
  assert.strictEqual(t.state(), before, 'nothing is saved');
});

test('login --email: an account that cannot be checked is saved under no name; without an expected e-mail it is', function () {
  const t = savedTwo(null);
  const before = t.state();
  for (const opts of [
    { email: 'new@example.test' },
    { email: 'new@example.test', name: 'fresh1' },
    { email: 'work@example.test' },
  ])
    assert.throws(
      () => t.capture(opts),
      (e) => e.code === 'unverified' && e.message.includes(opts.email),
      JSON.stringify(opts),
    );
  assert.strictEqual(t.state(), before);
  const r = t.capture({ name: 'fresh1' });
  assert.deepStrictEqual([r.status, r.name, r.email], ['captured', 'fresh1', null]);
});

test('login <saved name>: the same account (any letter case) is refreshed in its own slot', function () {
  const t = savedTwo('Work@Example.test');
  // a second name for the same account must not take the login the person gave to `work`
  profiles.write(t.ctx.configDir, { name: 'again', email: 'work@example.test', oauthAccount: {} });
  const home = t.ctx.store.getProfile('home');
  const r = t.capture({ name: 'work' });
  assert.deepStrictEqual([r.status, r.name, r.email], ['refreshed', 'work', 'Work@Example.test']);
  assert.match(t.ctx.store.getProfile('work'), /FAKE-AT-new/);
  assert.strictEqual(t.ctx.store.getProfile('again'), null);
  assert.strictEqual(t.ctx.store.getProfile('home'), home);
  const n = savedTwo('new@example.test').capture({ name: 'fresh1' });
  assert.deepStrictEqual([n.status, n.name], ['captured', 'fresh1']);
});

test('a successful login clears the stored refresh failure and the "login dead" mark, of that account only', function () {
  const t = savedTwo('work@example.test');
  const failed = {
    lastAttemptAt: '2026-01-01T22:52:00.000Z',
    lastResult: 'dead',
    lastError: 'invalid_grant',
    expiresAt: 1000,
    deadForExpiresAt: 1000,
  };
  oauth.writeRefreshState(t.ctx, { _meta: { lastRunAt: '2026-01-01T22:52:00.000Z' }, work: failed, home: failed });
  const src = path.join(t.ctx.configDir, claudesources.FILE);
  const mark = {
    dead: true,
    lastReason: 'headers: refused',
    usage: { five_hour: 1 },
    at: 5,
    tries: { headers: { until: 9e15 }, web: { until: 7 } },
  };
  fs.writeFileSync(src, JSON.stringify({ work: mark, home: mark }));
  const cache = path.join(t.ctx.configDir, '.usage-cache.json');
  fs.writeFileSync(cache, JSON.stringify({ work: { at: 1, status: 'expired' }, home: { at: 1, status: 'expired' } }));
  const line = (n) => oauth.formatTokenStatusLine(oauth.tokenStatusForAccount(t.ctx, n));
  assert.match(line('work'), /refresh failed .* run: keyflip login work/);

  t.capture({ name: 'work' });

  assert.doesNotMatch(line('work'), /refresh failed|EXPIRED|keyflip login/);
  assert.match(line('home'), /refresh failed/, 'another account keeps its own failure');
  assert.ok(oauth.readRefreshState(t.ctx)._meta.lastRunAt);
  const st = JSON.parse(fs.readFileSync(src, 'utf8'));
  assert.deepStrictEqual(st.work, { usage: { five_hour: 1 }, at: 5, tries: { web: { until: 7 } } });
  assert.strictEqual(st.home.dead, true);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(cache, 'utf8'))), ['home']);
});

test('after a login the quota row of the account no longer says "login dead"', async function () {
  const t = savedTwo('work@example.test');
  fs.writeFileSync(
    path.join(t.ctx.configDir, claudesources.FILE),
    JSON.stringify({ work: { dead: true }, home: { dead: true } }),
  );
  const says = async (n) => {
    const rows = await quotatable.buildRows(t.ctx, { nowMs: Date.now() });
    return JSON.stringify(rows.filter((r) => r.tool === 'claude' && r.account === n));
  };
  assert.match(await says('work'), /login dead/);
  t.capture({ name: 'work' });
  assert.doesNotMatch(await says('work'), /login dead/);
  assert.match(await says('home'), /login dead/);
});

test(
  'CLI: keyflip login <saved name> prints the mismatch with the way out, and names the account on success',
  { skip: process.platform === 'win32' },
  function () {
    const home = tmp();
    const env = homeEnv(home);
    const configDir = env.KEYFLIP_CONFIG_DIR;
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '');
    profiles.write(configDir, {
      name: 'work',
      email: 'work@example.test',
      oauthAccount: { emailAddress: 'work@example.test' },
    });
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    // a stand-in `claude`: it signs in as $FAKE_WHO, with no browser and no network
    fs.writeFileSync(
      path.join(bin, 'claude'),
      '#!/bin/sh\necho "$@" >> "$FAKE_LOG"\ncase "$2" in\nlogin) printf %s "$FAKE_BLOB" > "$CLAUDE_CONFIG_DIR/.credentials.json";;\n' +
        'status) echo "{\\"loggedIn\\":true,\\"email\\":\\"$FAKE_WHO\\"}";;\nesac\n',
      { mode: 0o755 },
    );
    Object.assign(env, {
      PATH: bin + path.delimiter + process.env.PATH,
      FAKE_BLOB: blobOf('new'),
      FAKE_LOG: path.join(home, 'log'),
    });
    const go = (who) =>
      _child_process.spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'keyflip.js'), 'login', 'work'], {
        encoding: 'utf8',
        input: '',
        env: Object.assign({}, env, { FAKE_WHO: who }),
      });
    const bad = go('home@example.test');
    const said = bad.stdout + bad.stderr;
    assert.notStrictEqual(bad.status, 0);
    assert.match(
      said,
      /mismatch: the browser is signed in as home@example\.test, not work@example\.test; nothing was saved/,
    );
    assert.ok(said.includes(login.SIGN_IN_URL) && /private window/.test(said), said);
    assert.doesNotMatch(said, /--fresh|browser logout/);
    assert.ok(!fs.readdirSync(configDir).some((f) => /home/.test(f)));
    assert.match(fs.readFileSync(env.FAKE_LOG, 'utf8'), /auth login --claudeai --email work@example\.test/);
    const ok = go('work@example.test');
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /refreshed the saved login of 'work' \(work@example\.test\)/);
  },
);
