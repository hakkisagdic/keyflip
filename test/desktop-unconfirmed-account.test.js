// The desktop app's config keeps a dated list of organizations. When the app's own login cannot be read (no
// Keychain consent on macOS, a locked keychain), that list is all there is, and it can still name the account that
// was signed in before. Nothing may be saved, or moved, on that answer (FAB-3890).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as appauth from '../src/appauth.js';
import * as cli from '../src/cli.js';
import * as config from '../src/config.js';
import * as dr from '../src/desktoprestart.js';
import * as profiles from '../src/profiles.js';
import { makeCtx } from './helpers.js';

const PW = 'FAKE-safe-storage';
const ORGS = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222',
  c: '33333333-3333-4333-8333-333333333333',
};

// An Electron safeStorage blob: base64("v10" + AES-128-CBC(text)), IV = 16 spaces.
function blob(text) {
  const key = crypto.pbkdf2Sync(PW, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text), c.final()]).toString('base64');
}
const tokenOf = (name, email) => blob(JSON.stringify({ org: ORGS[name], email: email || name + '@example.test' }));

// Accounts a, b and c are saved with a desktop login. The app is signed in to b; its dated list still names a last.
function machine() {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.safeStoragePassword = null; // the Keychain is not read
  ctx.appDataDir = path.join(ctx.home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  for (const name of ['a', 'b', 'c']) {
    profiles.write(ctx.configDir, {
      name: name,
      email: name + '@example.test',
      oauthAccount: { organizationUuid: ORGS[name] },
      savedAt: ctx.now(),
    });
    fs.writeFileSync(appauth.profilePath(ctx, name), JSON.stringify({ 'oauth:tokenCacheV2': 'saved-token-' + name }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, name), 'sessionKey saved-cookie-' + name);
  }
  signIn(ctx, tokenOf('b'));
  return ctx;
}
function signIn(ctx, token) {
  const cfg = { 'oauth:tokenCacheV2': token };
  cfg['dxt:allowlistLastUpdated:' + ORGS.a] = '2026-12-02T00:00:00.000Z';
  cfg['dxt:allowlistLastUpdated:' + ORGS.b] = '2026-12-01T00:00:00.000Z';
  fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(cfg));
  fs.writeFileSync(appauth.cookiesPath(ctx), 'sessionKey live-cookie-b');
}
const saved = (ctx, name) => [
  JSON.parse(fs.readFileSync(appauth.profilePath(ctx, name), 'utf8'))['oauth:tokenCacheV2'],
  fs.readFileSync(appauth.profileCookiesPath(ctx, name), 'utf8'),
];
const untouched = (name) => ['saved-token-' + name, 'sessionKey saved-cookie-' + name];

// The live app: on b, both halves of its login.
const live = (ctx) => [
  JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'))['oauth:tokenCacheV2'],
  fs.readFileSync(appauth.cookiesPath(ctx), 'utf8'),
];

test('while the app’s own login cannot be read, a background switch changes nothing and one by hand saves it nowhere', function () {
  const ctx = machine();
  assert.deepStrictEqual(
    [appauth.detectAppAccount(ctx).org, appauth.detectAppAccount(ctx).reason],
    [ORGS.a, 'keychain-locked'],
    'the dated list names the account that was signed in before',
  );
  const before = live(ctx);
  const r = dr.KINDS.account(ctx, 'c');
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /was not saved.*keychain-locked/);
  assert.deepStrictEqual(live(ctx), before, 'the app keeps its login');
  for (const name of ['a', 'b', 'c']) assert.deepStrictEqual(saved(ctx, name), untouched(name), name);

  assert.strictEqual(dr.KINDS.account(ctx, 'c', { byHand: true }).ok, true);
  for (const name of ['a', 'b', 'c']) assert.deepStrictEqual(saved(ctx, name), untouched(name), name);
  assert.strictEqual(live(ctx)[1], 'sessionKey saved-cookie-c', 'the app is on c');
});

// One pass of the daemon, with the app open. -> { out, log }
async function pass(ctx, agent, over) {
  dr.request(ctx, { kind: 'account', target: 'c', reason: 'autoswitch' }, { nowMs: 1000 });
  if (agent) config.set(ctx, 'desktop.agent', true);
  const log = [];
  let running = true;
  const deps = {
    nowMs: 2000,
    enabled: true,
    isRunning: () => running,
    quit: async () => {
      log.push('quit');
      running = false;
      return { result: 'closed' };
    },
    open: () => {
      log.push('open');
      running = true;
    },
    notify: async (_event, text) => log.push(text) && { ok: true },
    detector: { name: 'fake', check: () => ({ busy: false, reason: 'idle' }) },
    currentCli: () => 'c',
    runningInstances: () => [],
    gate: false,
    ui: null,
    waitMs: 20,
    openWaitMs: 20,
    pollMs: 1,
  };
  return { out: await dr.processPending(ctx, Object.assign(deps, over)), log: log };
}

for (const agent of [false, true])
  test(
    'a background switch is held before Desktop is closed while the login it leaves cannot be saved' +
      (agent ? ' (desktop.agent on)' : ''),
    async function () {
      const ctx = machine();
      const before = live(ctx);
      const first = await pass(ctx, agent);
      assert.strictEqual(first.out.state, 'deferred', JSON.stringify(first.out));
      assert.match(first.out.reason, /cannot be saved.*keychain-locked/);
      assert.strictEqual(first.log.length, 1, 'told once, and nothing was quit');
      assert.match(first.log[0], /keyflip c --only app/);
      assert.deepStrictEqual((await pass(ctx, agent)).log, [], 'not told again in the next pass');
      assert.ok(dr.readPending(ctx), 'the request waits');
      // an account that is not saved would be lost too
      ctx.safeStoragePassword = PW;
      signIn(ctx, blob(JSON.stringify({ org: '44444444-4444-4444-8444-444444444444', email: 'x@example.test' })));
      const cfg = JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'));
      cfg['dxt:allowlistLastUpdated:44444444-4444-4444-8444-444444444444'] = '2026-12-03T00:00:00.000Z';
      fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(cfg));
      assert.match((await pass(ctx, agent)).out.reason, /an account that is not saved/);
      // b is saved and its login can be read: the switch runs and keeps it
      signIn(ctx, before[0]);
      const run = await pass(ctx, agent);
      assert.ok(run.log.includes('quit'), JSON.stringify(run));
      assert.deepStrictEqual(saved(ctx, 'b'), before);
      assert.deepStrictEqual(saved(ctx, 'a'), untouched('a'));
    },
  );

test('an app that is signed out has nothing to save, so a background switch goes on', function () {
  const ctx = machine();
  fs.writeFileSync(appauth.cookiesPath(ctx), 'no session here');
  assert.strictEqual(dr.KINDS.account(ctx, 'c').ok, true);
  for (const name of ['a', 'b', 'c']) assert.deepStrictEqual(saved(ctx, name), untouched(name), name);
});

test('the account id in the token decides before an e-mail found in the app’s records', function () {
  const ctx = machine();
  ctx.safeStoragePassword = PW;
  const id = '55555555-5555-4555-8555-555555555555';
  const b = profiles.read(ctx.configDir, 'b');
  b.oauthAccount.accountUuid = id;
  profiles.write(ctx.configDir, b);
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', id, ORGS.b), { recursive: true });
  const records = path.join(ctx.appDataDir, 'local-agent-mode-sessions', id);
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(records, 'x.json'), JSON.stringify({ emailAddress: 'a@example.test' })); // a shared copy
  signIn(ctx, blob(JSON.stringify({ org: ORGS.b, account: id })));
  assert.strictEqual(dr.KINDS.account(ctx, 'c').ok, true);
  assert.strictEqual(saved(ctx, 'b')[1], 'sessionKey live-cookie-b');
  assert.deepStrictEqual(saved(ctx, 'a'), untouched('a'));
});

test('a desktop switch saves the outgoing login under its own account when the app’s login was read', function () {
  const ctx = machine();
  ctx.safeStoragePassword = PW;
  const before = live(ctx);
  assert.strictEqual(dr.KINDS.account(ctx, 'c').ok, true);
  assert.deepStrictEqual(saved(ctx, 'a'), untouched('a'));
  assert.deepStrictEqual(saved(ctx, 'b'), before);
});

test('a desktop switch does not save one person’s login under a colleague of the same organization', function () {
  const ctx = machine();
  ctx.safeStoragePassword = PW;
  // d is on b's organization; the list of saved accounts gives b first
  profiles.write(ctx.configDir, {
    name: 'd',
    email: 'd@example.test',
    oauthAccount: { organizationUuid: ORGS.b },
    savedAt: ctx.now(),
  });
  signIn(ctx, tokenOf('b', 'd@example.test'));
  assert.strictEqual(dr.KINDS.account(ctx, 'c').ok, true);
  assert.deepStrictEqual(saved(ctx, 'b'), untouched('b'));
  assert.strictEqual(saved(ctx, 'd')[1], 'sessionKey live-cookie-b', 'it is saved under the person it belongs to');
});

test('the app’s account is "cannot tell" for automatic decisions while its own login cannot be read', async function () {
  const ctx = machine();
  assert.strictEqual(dr.desktopAccountNow(ctx), null);
  assert.deepStrictEqual(dr.appSurface(ctx, 'a'), { hasLogin: true, current: null, on: false });
  ctx.safeStoragePassword = PW;
  assert.strictEqual(dr.desktopAccountNow(ctx), 'b');
  assert.strictEqual(dr.appSurface(ctx, 'b').on, true);
});

test('add <new name> --app writes no identity from the dated list into the new account', function () {
  const ctx = machine();
  // the app's folders give the dated list's organization an account and an e-mail
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', 'account-a', ORGS.a), { recursive: true });
  const records = path.join(ctx.appDataDir, 'local-agent-mode-sessions', 'account-a');
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(records, 'x.json'), JSON.stringify({ emailAddress: 'old@example.test' }));
  assert.strictEqual(appauth.detectAppAccount(ctx).email, 'old@example.test');
  const r = cli.captureApp(ctx, 'fresh1');
  assert.deepStrictEqual([r.ok, r.name, r.email], [true, 'fresh1', null], r.reason);
  assert.deepStrictEqual(profiles.read(ctx.configDir, 'fresh1').oauthAccount, {});
  assert.strictEqual(saved(ctx, 'fresh1')[1], 'sessionKey live-cookie-b');
  for (const name of ['a', 'b', 'c']) assert.deepStrictEqual(saved(ctx, name), untouched(name), name);
  // read with the key, the identity is written
  ctx.safeStoragePassword = PW;
  signIn(ctx, blob(JSON.stringify({ org: ORGS.b, email: 'new@example.test' })));
  assert.strictEqual(cli.captureApp(ctx, 'fresh2').email, 'new@example.test');
  assert.strictEqual(profiles.read(ctx.configDir, 'fresh2').oauthAccount.organizationUuid, ORGS.b);
});
