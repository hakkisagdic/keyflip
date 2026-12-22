// A desktop switch saves the login it replaces under a confirmed account only, or does not switch.
// The setting of every test: the app is signed in to b, its config still names a as the latest org, the target
// is c. The Keychain is a fake runner on the context (ctx.run) and its key is random per run; no test reaches the
// real Keychain, quits or opens an app, or sends a notification.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as dr from '../src/desktoprestart.js';
import * as flow from '../src/kfagent/desktopflow.js';
import * as journal from '../src/kfagent/journal.js';
import * as ledger from '../src/ledger.js';
import * as mcp from '../src/mcp.js';
import * as profiles from '../src/profiles.js';

// Consent and a key from the developer's shell must not decide these tests.
delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;
delete process.env.KEYFLIP_TEST_CLAUDE;

const ORG = {
  a: 'aaaaaaaa-1111-4111-8111-111111111111',
  b: 'bbbbbbbb-2222-4222-8222-222222222222',
  c: 'cccccccc-3333-4333-8333-333333333333',
};
const KEY = crypto.randomUUID();
const LIVE_COOKIES = 'sessionKey EXAMPLE-LIVE-B';

function encryptV10(text) {
  const key = crypto.pbkdf2Sync(KEY, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]).toString('base64');
}

// What the saved profiles hold. The target's is a real cache of its org: a switch is confirmed only by reading it.
const SAVED = {
  a: 'EXAMPLE-SAVED-a',
  b: 'EXAMPLE-SAVED-b',
  c: encryptV10(JSON.stringify({ org: ORG.c })),
};

// opts.answers: does the fake Keychain give the key? opts.key: the key is readable without asking.
function setup(t, opts) {
  opts = opts || {};
  const asked = [];
  const ctx = makeCtx({
    platform: 'darwin',
    appDataDir: true,
    run: function (cmd, args) {
      if (path.basename(String(cmd)) !== 'security') return { code: 1, stdout: '', stderr: '' };
      asked.push(args[0]);
      return opts.answers ? { code: 0, stdout: KEY + '\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
    },
  });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  if (opts.key) ctx.safeStoragePassword = KEY;
  const configFile = path.join(ctx.appDataDir, 'config.json');
  const liveToken = encryptV10(JSON.stringify({ org: ORG.b }));
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      'oauth:tokenCacheV2': liveToken,
      ['dxt:allowlistLastUpdated:' + ORG.a]: '2026-07-03T00:00:00.000Z',
      ['dxt:allowlistLastUpdated:' + ORG.b]: '2026-07-02T00:00:00.000Z',
    }),
  );
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), opts.signedOut ? 'no login here' : LIVE_COOKIES);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  ['a', 'b', 'c'].forEach(function (n) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.test',
      oauthAccount: { organizationUuid: ORG[n], emailAddress: n + '@example.test' },
    });
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': SAVED[n] }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'sessionKey EXAMPLE-SAVED-' + n);
  });

  const log = [];
  const notices = [];
  let running = opts.running !== false;
  const deps = {
    isRunning: () => running,
    quit: async () => {
      log.push('quit');
      running = false;
      return { result: 'closed' };
    },
    open: () => {
      log.push('open');
      running = true;
      // The reopened app stamps the org it is signed in to.
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (cfg['oauth:tokenCacheV2'] === SAVED.c) {
        cfg['dxt:allowlistLastUpdated:' + ORG.c] = '2026-07-04T00:00:00.000Z';
        fs.writeFileSync(configFile, JSON.stringify(cfg));
      }
    },
    notify: async (_event, message) => {
      notices.push(message);
    },
    detector: { name: 'fake', check: () => ({ busy: false, reason: 'idle' }) },
    sessions: () => [],
    currentCli: () => null,
    gate: false,
    ui: null,
    waitMs: 20,
    pollMs: 2,
    tickMs: 1,
    turnWaitSeconds: 0,
    sleep: async () => {},
  };
  return {
    ctx: ctx,
    deps: deps,
    asked: asked,
    log: log,
    notices: notices,
    liveToken: liveToken,
    appToken: () => JSON.parse(fs.readFileSync(configFile, 'utf8'))['oauth:tokenCacheV2'],
    saved: (n) => ({
      token: JSON.parse(fs.readFileSync(appauth.profilePath(ctx, n), 'utf8'))['oauth:tokenCacheV2'],
      cookies: fs.readFileSync(appauth.profileCookiesPath(ctx, n), 'utf8'),
    }),
  };
}

const untouched = (n) => ({ token: SAVED[n], cookies: 'sessionKey EXAMPLE-SAVED-' + n });

function assertNotSwitched(s) {
  ['a', 'b', 'c'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n), 'profile ' + n + ' is unchanged'));
  assert.strictEqual(s.appToken(), s.liveToken, 'the app keeps its login');
  assert.deepStrictEqual(s.log, [], 'the app is neither quit nor opened');
  assert.strictEqual(dr.readPending(s.ctx), null, 'the request is dropped');
  assert.strictEqual(journal.listOpen(s.ctx).length, 0, 'no flow is left open');
}

test('a switch started by hand asks for the key once, saves the login under its own account and switches', async function (t) {
  const s = setup(t, { answers: true });
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.strictEqual(r.state, 'restarted', r.reason);
  assert.deepStrictEqual(s.saved('a'), untouched('a'), 'the profile the config names is unchanged');
  assert.deepStrictEqual(s.saved('b'), { token: s.liveToken, cookies: LIVE_COOKIES });
  assert.strictEqual(s.appToken(), SAVED.c);
  assert.deepStrictEqual(s.log, ['quit', 'open']);
  assert.deepStrictEqual(s.asked, ['find-generic-password'], 'one dialog for the whole switch');
  const j = journal.listAll(s.ctx)[0];
  assert.strictEqual(j.result, 'completed', 'the check after reopening reads the token with the same key');
  assert.strictEqual(j.previous, 'b');
  assert.strictEqual(dr.readDesktopAccountCache(s.ctx).account, 'c');
});

test('a refused Keychain dialog is not shown again: a signed-out app is switched but not reported as confirmed', async function (t) {
  const s = setup(t, { answers: false, signedOut: true });
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.strictEqual(r.state, 'unverified', r.reason);
  assert.strictEqual(s.asked.length, 1, 'one dialog for the whole switch');
  assert.strictEqual(s.appToken(), SAVED.c);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n)));
  assert.strictEqual(dr.readDesktopAccountCache(s.ctx).unknown, true);
});

test('a switch started by hand whose Keychain dialog is refused does not switch and says why', async function (t) {
  const s = setup(t, { answers: false });
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.strictEqual(r.state, 'apply-failed');
  assert.match(r.reason, /could not be identified \(keychain-locked\)/);
  assert.match(r.reason, /allow the Keychain prompt/);
  assert.strictEqual(s.asked.length, 1);
  assertNotSwitched(s);
});

[
  { name: 'the app quota (journaled agent)', action: { reason: 'app quota', source: dr.DESKTOP_QUOTA_SOURCE } },
  { name: 'a followed CLI switch', action: { reason: 'autoswitch' } },
  { name: 'a recorded keyflip_switch', action: { reason: 'keyflip_switch', source: dr.DESKTOP_MANUAL_SOURCE } },
].forEach(function (c) {
  [true, false].forEach(function (running) {
    const app = running ? 'open' : 'closed';
    test('background, ' + c.name + ', app ' + app + ': no dialog, no switch, one notification', async function (t) {
      const s = setup(t, { answers: true, running: running });
      const request = () => dr.request(s.ctx, Object.assign({ kind: 'account', target: 'c' }, c.action));
      request();
      const r = await dr.processPending(s.ctx, s.deps);
      assert.strictEqual(r.state, 'apply-failed');
      assert.match(r.reason, /keyflip c --only app/);
      assert.deepStrictEqual(s.asked, [], 'the Keychain is not asked');
      assertNotSwitched(s);
      assert.strictEqual(s.notices.length, 1);
      assert.match(s.notices[0], /was not switched to c: .*could not be identified/);
      const ev = ledger.query(s.ctx, { kind: 'switch.fail' })[0];
      assert.strictEqual(ev.result, 'refused');
      assert.match(ev.reason, /could not be identified/);

      request();
      assert.strictEqual((await dr.processPending(s.ctx, s.deps)).state, 'apply-failed');
      assert.strictEqual(s.notices.length, 1, 'the same refusal is not notified again at once');
    });
  });
});

test('a background switch with a full read saves the login under its own account and switches', async function (t) {
  const s = setup(t, { key: true });
  dr.request(s.ctx, { kind: 'account', target: 'c', reason: 'app quota', source: dr.DESKTOP_QUOTA_SOURCE });
  const r = await dr.processPending(s.ctx, s.deps);
  assert.strictEqual(r.state, 'restarted', r.reason);
  assert.deepStrictEqual(s.saved('a'), untouched('a'));
  assert.deepStrictEqual(s.saved('b'), { token: s.liveToken, cookies: LIVE_COOKIES });
  assert.strictEqual(s.appToken(), SAVED.c);
});

test('a signed-out app has no login to save: a background switch goes on and writes no profile', async function (t) {
  const s = setup(t, { signedOut: true, running: false });
  dr.request(s.ctx, { kind: 'account', target: 'c', reason: 'autoswitch' });
  const r = await dr.processPending(s.ctx, s.deps);
  assert.strictEqual(r.state, 'applied', r.reason);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n)));
  assert.strictEqual(s.appToken(), SAVED.c);
});

test('desktopAccountNow names an account only from a full read', function (t) {
  assert.strictEqual(dr.desktopAccountNow(setup(t).ctx), null);
  assert.strictEqual(dr.desktopAccountNow(setup(t, { key: true }).ctx), 'b');
});

test('a read that already has the key reads the login once and does not ask again', function (t) {
  const s = setup(t, { answers: true });
  const opts = { allowKeychainPrompt: true, keyMemo: {} };
  const configFile = path.join(s.ctx.appDataDir, 'config.json');
  const readFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (file, ...rest) {
    if (file === configFile) reads++;
    return readFileSync.call(fs, file, ...rest);
  };
  t.after(() => {
    fs.readFileSync = readFileSync;
  });
  assert.strictEqual(dr.detectDesktopLive(s.ctx, opts).profile, 'b');
  const first = reads;
  reads = 0;
  assert.strictEqual(dr.detectDesktopLive(s.ctx, opts).profile, 'b');
  assert.ok(reads > 0 && reads < first, reads + ' reads after ' + first);
  assert.strictEqual(s.asked.length, 1);
});

test('a rollback puts the previous login back without writing the unidentified one into a profile', async function (t) {
  const s = setup(t, { running: false });
  const r = await flow.rollbackToPrevious(
    s.ctx,
    { previous: 'c' },
    {
      isRunning: s.deps.isRunning,
      quit: s.deps.quit,
      open: s.deps.open,
      apply: (c, target, o) => dr.KINDS.account(c, target, o),
      // Only a full read confirms the restored login; the outgoing one above stays unidentified (no key on s.ctx).
      detect: (c) => dr.detectDesktopLive(Object.assign({}, c, { safeStoragePassword: KEY })),
      openWaitMs: 20,
      pollMs: 2,
    },
  );
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(s.appToken(), SAVED.c);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n)));
});

test('keyflip_switch for all surfaces says so when the app account could not be confirmed', async function (t) {
  const s = setup(t);
  s.ctx.fetch = async () => {
    throw new Error('no network in this test');
  };
  fs.writeFileSync(
    s.ctx.claudeConfigPath,
    JSON.stringify({ oauthAccount: { emailAddress: 'c@example.test' }, userID: 'u-c' }),
  );
  s.ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'EXAMPLE-CLI-C' } }));
  s.ctx.store.setProfile('c', JSON.stringify({ claudeAiOauth: { accessToken: 'EXAMPLE-CLI-C' } }));
  const tool = mcp.TOOLS.find((x) => x.name === 'keyflip_switch');
  const r = await tool.run(s.ctx, { name: 'c', confirm: true }, {});
  assert.ok(r.alreadyActive);
  assert.match(r.desktopApp, /could not be confirmed/);
  assert.deepStrictEqual(s.asked, []);
});
