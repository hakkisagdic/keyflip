// A desktop switch saves the login it replaces under a confirmed account only, or does not switch.
// The setting of every test: the app is signed in to b, its config still names a as the latest org, the target
// is c. The Keychain is a fake runner on the context (ctx.run) and its key is random per run; no test reaches the
// real Keychain, quits or opens an app, or sends a notification.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { PassThrough } from 'stream';
import { makeCtx, withHalfSwitch } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as cli from '../src/cli.js';
import * as config from '../src/config.js';
import * as dr from '../src/desktoprestart.js';
import * as flow from '../src/kfagent/desktopflow.js';
import * as journal from '../src/kfagent/journal.js';
import * as rehearse from '../src/kfagent/rehearse.js';
import * as ledger from '../src/ledger.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as profiles from '../src/profiles.js';
import * as savedlogin from '../src/savedlogin.js';
import * as secretpaths from '../src/secretpaths.js';

const posix = { skip: process.platform === 'win32' && 'clones of Claude are for macOS' };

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

// What each profile holds. c's is a real token cache: the switch is checked by reading it back from the app.
const SAVED_TOKEN = {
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
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': SAVED_TOKEN[n] }));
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
      if (cfg['oauth:tokenCacheV2'] === SAVED_TOKEN.c) {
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

const untouched = (n) => ({ token: SAVED_TOKEN[n], cookies: 'sessionKey EXAMPLE-SAVED-' + n });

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
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
  assert.deepStrictEqual(s.log, ['quit', 'open']);
  assert.deepStrictEqual(s.asked, ['find-generic-password'], 'one dialog for the whole switch');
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
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
});

test('a signed-out app has no login to save: a background switch goes on and writes no profile', async function (t) {
  const s = setup(t, { signedOut: true, running: false });
  dr.request(s.ctx, { kind: 'account', target: 'c', reason: 'autoswitch' });
  const r = await dr.processPending(s.ctx, s.deps);
  assert.strictEqual(r.state, 'applied', r.reason);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n)));
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
});

test('a background switch puts right what a failed one left, and saves the files of two accounts nowhere', async function (t) {
  const s = setup(t, { key: true, running: false });
  assert.strictEqual(withHalfSwitch(s.ctx, () => appauth.applyFromProfile(s.ctx, 'c')).ok, false);
  assert.strictEqual(s.appToken(), s.liveToken);
  dr.request(s.ctx, { kind: 'account', target: 'c', reason: 'autoswitch' });
  const r = await dr.processPending(s.ctx, s.deps);
  assert.strictEqual(r.state, 'applied', r.reason);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n)));
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
});

test('desktopAccountNow names an account only from a full read', function (t) {
  assert.strictEqual(dr.desktopAccountNow(setup(t).ctx), null);
  assert.strictEqual(dr.desktopAccountNow(setup(t, { key: true }).ctx), 'b');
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
      // The check after the rollback reads the app with the key; the outgoing login above was read without it.
      detect: (c) => dr.detectDesktopLive(Object.assign({}, c, { safeStoragePassword: KEY })),
      openWaitMs: 20,
      pollMs: 2,
    },
  );
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(s.saved(n), untouched(n)));
  // A person may have signed in after the switch: this can be the only copy.
  assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }]);
  assert.match(r.aside, /\.unknown/);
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

// Run fn while nothing can write `file`.
function whileClosed(file, fn) {
  const own = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, copyFileSync: fs.copyFileSync };
  const closed = (name, at) =>
    function () {
      if (arguments[at] === file) throw Object.assign(new Error('made up'), { code: 'EBUSY' });
      return own[name].apply(fs, arguments);
    };
  fs.writeFileSync = closed('writeFileSync', 0);
  fs.renameSync = closed('renameSync', 1);
  fs.copyFileSync = closed('copyFileSync', 1);
  try {
    return fn();
  } finally {
    Object.assign(fs, own);
  }
}

// The app is on b already, with a sign-in made at `live`; b's saved one was made at `saved`.
function onTarget(t, live, saved) {
  const s = setup(t, { key: true, running: false });
  const own = s.ctx.run;
  s.ctx.run = function (cmd, args) {
    const file = cmd === 'sqlite3' && args[0] === '-separator' && /^file:(.*)\?mode=ro$/.exec(args[2]);
    if (!file) return own(cmd, args);
    const text = fs.readFileSync(file[1], 'utf8');
    const at = (word) => {
      const m = new RegExp(word + '=(\\d+)').exec(text);
      return m ? (Number(m[1]) + 11644473600000) * 1000 : 0;
    };
    return { code: 0, stdout: at('made') ? at('made') + '\t' + at('until') + '\n' : '', stderr: '' };
  };
  const jar = (ms) => 'sessionKey EXAMPLE made=' + ms;
  fs.writeFileSync(path.join(s.ctx.appDataDir, 'Cookies'), jar(live));
  fs.writeFileSync(appauth.profileCookiesPath(s.ctx, 'b'), jar(saved));
  return Object.assign(s, { jar: jar, cookies: () => fs.readFileSync(path.join(s.ctx.appDataDir, 'Cookies'), 'utf8') });
}
// Of the copies of b's saved login that newer ones took the place of: was it the same sign-in, renewed?
const renewals = (s) => savedlogin.list(s.ctx, 'b', 'app').map((k) => k.note.renewed);
const HOUR = 3600000;
const THEN = Date.UTC(2026, 11, 1);

test('a switch to the account the app is on keeps the newer sign-in, and an older one replaces no saved one', function (t) {
  const s = onTarget(t, THEN + HOUR, THEN);
  assert.strictEqual(dr.KINDS.account(s.ctx, 'b').ok, true);
  assert.deepStrictEqual(s.saved('b'), { token: s.liveToken, cookies: s.jar(THEN + HOUR) });
  assert.strictEqual(s.cookies(), s.jar(THEN + HOUR));
  assert.deepStrictEqual(renewals(s), [false], 'the one before may be the only copy of its session');

  // `keyflip restore-capture b --surface app` put another one back: that is the one to go into the app.
  const back = onTarget(t, THEN, THEN + HOUR);
  assert.strictEqual(dr.KINDS.account(back.ctx, 'b').ok, true);
  assert.deepStrictEqual(back.saved('b'), { token: SAVED_TOKEN.b, cookies: back.jar(THEN + HOUR) });
  assert.strictEqual(back.cookies(), back.jar(THEN + HOUR));
});

test('a switch to the account the app is on keeps what the app renewed of the same sign-in', function (t) {
  const s = onTarget(t, THEN, THEN);
  const renewed = s.jar(THEN) + ' RENEWED';
  fs.writeFileSync(path.join(s.ctx.appDataDir, 'Cookies'), renewed);
  assert.strictEqual(dr.KINDS.account(s.ctx, 'b').ok, true);
  assert.deepStrictEqual(s.saved('b'), { token: s.liveToken, cookies: renewed });
  assert.deepStrictEqual([s.cookies(), s.appToken()], [renewed, s.liveToken]);
  assert.deepStrictEqual(renewals(s), [true]);
});

['app.json', 'cookies'].forEach(function (half) {
  test('a newer sign-in to the target whose ' + half + ' cannot be saved stops the switch', function (t) {
    const s = onTarget(t, THEN + HOUR, THEN);
    const file = (half === 'cookies' ? appauth.profileCookiesPath : appauth.profilePath)(s.ctx, 'b');
    const r = whileClosed(file, () => dr.KINDS.account(s.ctx, 'b'));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.outgoingUnsaved, true);
    assert.match(r.reason, /could not be saved to 'b' \(.*so the app was not switched/);
    assert.strictEqual(s.cookies(), s.jar(THEN + HOUR), 'the app keeps the only copy');
    assert.strictEqual(s.appToken(), s.liveToken);
    assert.deepStrictEqual(s.saved('b'), { token: SAVED_TOKEN.b, cookies: s.jar(THEN) }, 'no half of the new one');
  });
});

test('a first save without the session cookie does not count as kept', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t, { key: true, running: false });
  fs.rmSync(appauth.profilePath(s.ctx, 'b'));
  fs.rmSync(appauth.profileCookiesPath(s.ctx, 'b'));
  const copy = fs.copyFileSync;
  t.after(() => (fs.copyFileSync = copy));
  // The app's cookies cannot be read for the copy.
  fs.copyFileSync = function (from) {
    if (from === path.join(s.ctx.appDataDir, 'Cookies')) throw Object.assign(new Error('made up'), { code: 'EBUSY' });
    return copy.apply(fs, arguments);
  };
  assert.strictEqual(cli.preserveOutgoingAppLogin(s.ctx), null);
  fs.rmSync(appauth.profilePath(s.ctx, 'b'));
  const r = dr.KINDS.account(s.ctx, 'c');
  assert.deepStrictEqual([r.ok, r.outgoingUnsaved], [false, true]);
  assert.match(r.reason, /could not be saved to 'b' \(its session cookie could not be read\)/);
  assert.strictEqual((await cli.switchDesktopLogin(s.ctx, 'c')).ok, false);
  assert.strictEqual(s.appToken(), s.liveToken);
});

test('the command leaves a saved login that is newer than the one of the app, to the same account or to another', async function (t) {
  claudeIs(t, 'stopped');
  for (const target of ['b', 'c']) {
    const s = onTarget(t, THEN, THEN + HOUR);
    const kept = cli.preserveOutgoingAppLogin(s.ctx);
    assert.ok(kept);
    assert.strictEqual((await cli.switchDesktopLogin(s.ctx, target, { kept: true })).ok, true);
    assert.deepStrictEqual(s.saved('b'), { token: SAVED_TOKEN.b, cookies: s.jar(THEN + HOUR) }, target);

    const other = onTarget(t, THEN, THEN + HOUR);
    assert.strictEqual(dr.KINDS.account(other.ctx, target).ok, true);
    assert.deepStrictEqual(other.saved('b'), { token: SAVED_TOKEN.b, cookies: other.jar(THEN + HOUR) }, target);
  }
});

test('the command copies a login aside that it could not save to its account', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t, { key: true, running: false });
  const file = appauth.profileCookiesPath(s.ctx, 'b');
  assert.strictEqual(
    whileClosed(file, () => cli.preserveOutgoingAppLogin(s.ctx)),
    null,
  );
  assert.deepStrictEqual(s.saved('b'), untouched('b'));
  const r = await cli.switchDesktopLogin(s.ctx, 'c');
  assert.deepStrictEqual([r.ok, !!r.aside], [true, true]);
  assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }]);
});

[true, false].forEach(function (agent) {
  test(
    'Claude is not closed for a saved login without a session cookie, ' + (agent ? 'agent' : 'restart'),
    async function (t) {
      const s = setup(t, { key: true });
      fs.writeFileSync(appauth.profileCookiesPath(s.ctx, 'c'), 'no login here');
      dr.request(s.ctx, {
        kind: 'account',
        target: 'c',
        reason: agent ? 'app quota' : 'autoswitch',
        source: agent ? dr.DESKTOP_QUOTA_SOURCE : undefined,
      });
      const r = await dr.processPending(s.ctx, s.deps);
      assert.strictEqual(r.state, 'apply-failed');
      assert.match(r.reason, /has no session cookie/);
      assert.deepStrictEqual(s.log, [], 'neither closed nor opened');
      assert.strictEqual(s.appToken(), s.liveToken);
      assert.strictEqual(dr.readPending(s.ctx), null);
    },
  );
});

test('a flow asks for the saved login before it closes Claude', async function (t) {
  const s = setup(t, { key: true });
  const r = await flow.runTick(s.ctx, {
    target: 'c',
    isRunning: s.deps.isRunning,
    quit: s.deps.quit,
    open: s.deps.open,
    savedProblem: () => 'made up',
    sessions: () => [],
  });
  assert.deepStrictEqual([r.result, r.reason], ['apply-failed', 'made up']);
  assert.deepStrictEqual(s.log, []);
});

test('a flow to the account the app is on goes on while a failed switch is unfinished', async function (t) {
  const run = async function (mark) {
    const s = setup(t, { key: true });
    if (mark) fs.writeFileSync(path.join(s.ctx.configDir, 'app', '.unfinished-switch'), String(Date.now()));
    const applied = [];
    const r = await flow.runTick(s.ctx, {
      target: 'b',
      isRunning: s.deps.isRunning,
      quit: s.deps.quit,
      open: s.deps.open,
      detect: () => ({ org: ORG.b, profile: 'b' }),
      apply: (c, target) => (applied.push(target), { ok: true }),
      sessions: () => [],
      consolidate: () => {},
      turnWaitSeconds: 0,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
    });
    return { r: r, applied: applied };
  };
  const done = await run(false);
  assert.match(done.r.reason, /already on b/);
  assert.deepStrictEqual(done.applied, []);
  const half = await run(true);
  assert.doesNotMatch(String(half.r.reason), /already on/);
  assert.deepStrictEqual(half.applied, ['b']);
});

// The copies of logins that no saved account is known to own: [{ token, cookies }].
function asides(ctx) {
  const dir = path.join(ctx.configDir, 'kept-logins', '.unknown', 'app');
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map(function (stamp) {
    const read = (n) => fs.readFileSync(path.join(dir, stamp, n), 'utf8');
    assert.strictEqual(JSON.parse(read('kept.json')).account, null);
    return { token: JSON.parse(read('app.json'))['oauth:tokenCacheV2'], cookies: read('cookies') };
  });
}
function claudeIs(t, state) {
  process.env.KEYFLIP_TEST_CLAUDE = state;
  t.after(() => delete process.env.KEYFLIP_TEST_CLAUDE);
}
// Choose c in the menu. -> what it printed
async function pick(s, answers) {
  const at = profiles.list(s.ctx.configDir).indexOf('c') + 1;
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(s.ctx, { input: input, out: { write: (x) => ((out += x), true) } });
  input.end(at + '\n' + (answers || '') + 'q\n');
  await done;
  return out;
}
const forget = (s, n) => fs.rmSync(path.join(s.ctx.configDir, n + '.json'));

test('the menu saves the login the app holds before it puts another in its place', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t, { key: true, running: false });
  const out = await pick(s);
  assert.match(out, /switched the Claude desktop-app login/);
  assert.doesNotMatch(out, /NOT switched|saved to no account/);
  assert.deepStrictEqual(asides(s.ctx), []);
  assert.deepStrictEqual(s.saved('b'), { token: s.liveToken, cookies: LIVE_COOKIES });
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);

  const locked = setup(t, { running: false });
  assert.match(await pick(locked), /saved to no account. A copy of it is in .*\.unknown/);
  assert.deepStrictEqual(asides(locked.ctx), [{ token: locked.liveToken, cookies: LIVE_COOKIES }]);
  ['a', 'b'].forEach((n) => assert.deepStrictEqual(locked.saved(n), untouched(n)));
  assert.strictEqual(locked.appToken(), SAVED_TOKEN.c, 'the person picked it');
});

test('a mark that a power cut emptied keeps its time when a later switch fails and is taken back', function (t) {
  const s = setup(t, { key: true, running: false });
  const mark = path.join(s.ctx.configDir, 'app', '.unfinished-switch');
  fs.writeFileSync(mark, '');
  fs.utimesSync(mark, THEN / 1000, THEN / 1000);
  const r = whileClosed(path.join(s.ctx.appDataDir, 'config.json'), () => appauth.applyFromProfile(s.ctx, 'c'));
  assert.strictEqual(r.ok, false, r.reason);
  assert.strictEqual(Number(fs.readFileSync(mark, 'utf8')), THEN);
});

test('a login that keyflip never saved is copied aside and told of, in the menu and in both ways of the command', async function (t) {
  claudeIs(t, 'stopped');
  const ways = {
    menu: async (s) => await pick(s),
    'keyflip c --only app': async function (s) {
      let dir = '';
      const r = await dr.switchViaAgent(s.ctx, 'c', Object.assign({ onAside: (d) => (dir = d) }, s.deps));
      assert.strictEqual(r.state, 'restarted', r.reason);
      return dr.asideText(dir);
    },
    'keyflip c': async function (s) {
      assert.strictEqual(cli.preserveOutgoingAppLogin(s.ctx), null);
      let printed = '';
      const out = t.mock.method(process.stdout, 'write', (x) => ((printed += x), true));
      const r = await cli.switchDesktopLogin(s.ctx, 'c').finally(() => out.mock.restore());
      assert.strictEqual(r.ok, true, r.reason);
      return printed;
    },
  };
  for (const way of Object.keys(ways)) {
    const s = setup(t, { key: true, running: way === 'keyflip c --only app' });
    forget(s, 'b');
    const said = await ways[way](s);
    assert.match(said, /saved to no account. A copy of it is in .*\.unknown.*keyflip add <new name> --app/, way);
    assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }], way);
    assert.strictEqual(s.appToken(), SAVED_TOKEN.c, way);
  }
});

test('a login that cannot be copied aside is not replaced', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t, { key: true, running: false });
  forget(s, 'b');
  // A file where the folder of the copies belongs: the write fails as it does on a full disk.
  fs.writeFileSync(path.join(s.ctx.configDir, 'kept-logins'), '');
  assert.match(await pick(s), /NOT switched: .*could not be copied aside \(.*E\w+\)/);
  assert.strictEqual((await cli.switchDesktopLogin(s.ctx, 'c')).ok, false);
  assert.strictEqual(s.appToken(), s.liveToken);
});

test('the copy of a login of no account outlives a switch that fails, and is told of when the app lost that login', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t, { key: true, running: false });
  forget(s, 'b');
  const copy = [{ token: s.liveToken, cookies: LIVE_COOKIES }];
  const apply = () => dr.KINDS.account(s.ctx, 'c', { allowKeychainPrompt: true });
  const undone = whileClosed(path.join(s.ctx.appDataDir, 'config.json'), apply);
  assert.deepStrictEqual([undone.ok, undone.aside, s.appToken()], [false, undefined, s.liveToken]);

  // The cookies of c are in, and those of the app cannot be put back.
  let told = null;
  const half = withHalfSwitch(s.ctx, () =>
    dr.KINDS.account(s.ctx, 'c', { allowKeychainPrompt: true, onAside: (d) => (told = d) }),
  );
  assert.strictEqual(half.ok, false);
  assert.match(half.reason, /could not be put back either/);
  assert.ok(half.aside && told === half.aside);
  assert.deepStrictEqual(asides(s.ctx), copy, 'one copy of the same login');

  assert.strictEqual(apply().ok, true);
  assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
  assert.deepStrictEqual(asides(s.ctx), copy, 'the switch that went through leaves it');
});

test('the menu does not close Claude for a saved login without a session cookie', async function (t) {
  claudeIs(t, 'running');
  const s = setup(t, { key: true });
  fs.writeFileSync(appauth.profileCookiesPath(s.ctx, 'c'), 'no login here');
  const out = await pick(s, 'y\n');
  assert.match(out, /Switch stopped, nothing was changed: .*has no session cookie/);
  assert.doesNotMatch(out, /Quitting|Reopening/);
  assert.strictEqual(s.appToken(), s.liveToken);
});

test('a saved login without a token is no login to switch to', function (t) {
  const s = setup(t);
  assert.strictEqual(appauth.savedLoginProblem(s.ctx, 'c'), null);
  fs.writeFileSync(appauth.profilePath(s.ctx, 'c'), '{}');
  assert.match(appauth.savedLoginProblem(s.ctx, 'c'), /was empty/);
});

test('the command copies the login that a rollback replaces, unless an account has it', async function (t) {
  claudeIs(t, 'stopped');
  const back = async function (s) {
    let printed = '';
    const out = t.mock.method(process.stdout, 'write', (x) => ((printed += x), true));
    const r = await cli.switchDesktopLogin(s.ctx, 'c', { rollback: true }).finally(() => out.mock.restore());
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
    return printed;
  };
  const s = setup(t, { running: false });
  assert.match(await back(s), /saved to no account. A copy of it is in .*\.unknown/);
  assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }]);

  // What the failed switch put there, as it was saved.
  const same = setup(t, { running: false });
  assert.strictEqual(appauth.applyFromProfile(same.ctx, 'a').ok, true);
  assert.doesNotMatch(await back(same), /saved to no account/);
  assert.deepStrictEqual(asides(same.ctx), []);

  // A saved login of another account that cannot be read stands in nobody's way.
  const odd = setup(t, { running: false });
  fs.rmSync(appauth.profileCookiesPath(odd.ctx, 'a'));
  fs.mkdirSync(appauth.profileCookiesPath(odd.ctx, 'a'));
  assert.match(await back(odd), /saved to no account/);

  // The same sign-in, gone on since: kept, and nothing to tell a person.
  const later = onTarget(t, THEN, THEN);
  assert.doesNotMatch(await back(later), /saved to no account/);
  assert.deepStrictEqual(asides(later.ctx), [{ token: later.liveToken, cookies: later.jar(THEN) }]);
});

test('a rollback copies aside a login that cannot be written to its account', function (t) {
  const s = setup(t, { key: true, running: false });
  const saved = appauth.profilePath(s.ctx, 'b');
  fs.rmSync(saved);
  fs.mkdirSync(path.join(saved, 'x'), { recursive: true });
  const r = dr.KINDS.account(s.ctx, 'c', { rollback: true });
  assert.strictEqual(r.ok, true, r.reason);
  assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }]);
});

test('a login that only a clone had is copied aside before a switch into the clone', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t, { key: true });
  const clone = path.join(s.ctx.home, 'clone');
  fs.mkdirSync(clone);
  const put = (cookies) => {
    fs.writeFileSync(path.join(clone, 'config.json'), JSON.stringify({ 'oauth:tokenCacheV2': 'EXAMPLE-CLONE' }));
    fs.writeFileSync(path.join(clone, 'Cookies'), cookies);
  };
  const into = async function (kept) {
    let printed = '';
    const out = t.mock.method(process.stdout, 'write', (x) => ((printed += x), true));
    const opts = { instanceUserDataDir: clone, kept: kept };
    const r = await cli.switchDesktopLogin(s.ctx, 'c', opts).finally(() => out.mock.restore());
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(fs.readFileSync(path.join(clone, 'Cookies'), 'utf8'), 'sessionKey EXAMPLE-SAVED-c');
    return printed;
  };
  put('sessionKey EXAMPLE-CLONE');
  assert.match(await into(true), /this clone had was saved to no account. A copy of it is in .*\.unknown/);
  const copy = [{ token: 'EXAMPLE-CLONE', cookies: 'sessionKey EXAMPLE-CLONE' }];
  assert.deepStrictEqual(asides(s.ctx), copy);
  assert.doesNotMatch(await into(true), /no account/, 'it holds the saved login of c now');
  put('signed out');
  assert.doesNotMatch(await into(false), /no account/);
  assert.deepStrictEqual(asides(s.ctx), copy);
  assert.strictEqual(s.appToken(), s.liveToken, 'the main app keeps its login');
});

test('a cookie file that another program holds for a moment may hold a login', function (t) {
  const s = setup(t);
  const jar = appauth.cookiesPath(s.ctx);
  const own = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file) {
    if (file === jar) throw Object.assign(new Error('made up'), { code: 'EBUSY' });
    return own.apply(fs, arguments);
  });
  assert.strictEqual(appauth.mayHoldLogin(s.ctx), true);
  assert.strictEqual(appauth.jarHasSession(jar), false);
  fs.readFileSync.mock.restore();
  fs.writeFileSync(jar, 'signed out');
  assert.strictEqual(appauth.mayHoldLogin(s.ctx), false);
});

test('copies of a sign-in that ran out, and all but the last few of one sign-in, are cleared away', function (t) {
  const s = onTarget(t, THEN, THEN);
  const DAY = 24 * HOUR;
  s.ctx.now = () => new Date(THEN + 100 * DAY).toISOString();
  const jars = [
    s.jar(THEN + 1) + ' until=' + (THEN + 60 * DAY),
    s.jar(THEN + 2) + ' until=' + (THEN + 80 * DAY), // only just: the clock may be off
    s.jar(THEN + 3), // says nothing about its end
  ].concat([1, 2, 3, 4, 5].map((n) => s.jar(THEN + 4) + ' n=' + n));
  jars.forEach((j) => assert.ok(savedlogin.keep(s.ctx, null, 'app', { 'app.json': '{}', cookies: j }).ok));
  fs.writeFileSync(path.join(s.ctx.appDataDir, 'Cookies'), s.jar(THEN + 9));
  assert.ok(appauth.setAside(s.ctx).dir);
  const left = asides(s.ctx).map((a) => a.cookies);
  assert.deepStrictEqual(
    left.sort(),
    jars
      .slice(1, 3)
      .concat(jars.slice(5), s.jar(THEN + 9))
      .sort(),
  );
});

test('the kept copies of logins stay out of the history of keyflip and of what it hands out', function () {
  assert.ok(secretpaths.SECRET_DIRS.includes(savedlogin.ROOT));
  assert.ok(secretpaths.gitignoreLines().some((l) => l.includes(savedlogin.ROOT)));
});

// ---- `keyflip agent rehearse` and `keyflip agent abort`, as a person gives them ----

// Runs the command. Its waits (up to half an hour) are over at once. -> { out, err }: what it printed
async function command(t, s, args) {
  const wait = globalThis.setTimeout;
  const mocks = [t.mock.method(globalThis, 'setTimeout', (fn, _ms, ...more) => wait(fn, 0, ...more))];
  const said = { out: '', err: '' };
  Object.entries({ out: process.stdout, err: process.stderr }).forEach(function ([to, stream]) {
    const write = stream.write; // what is no text is the test runner's own
    mocks.push(
      t.mock.method(stream, 'write', (x, ...more) =>
        typeof x === 'string' ? ((said[to] += x), true) : write.call(stream, x, ...more),
      ),
    );
  });
  const code = process.exitCode;
  try {
    await cli.main(args, s.ctx);
  } finally {
    mocks.forEach((m) => m.mock.restore());
    process.exitCode = code;
  }
  return said;
}
const TOLD = /saved to no account[\s,;.]+a copy of it is in \S*\.unknown/i;
// From here on every write of the app's login stops halfway: the cookies are in, the token is not, and they cannot be put
// back.
function halfSwitches(t, ctx, dir) {
  const at = (name) => path.join(dir || ctx.appDataDir, name);
  const own = { renameSync: fs.renameSync, writeFileSync: fs.writeFileSync };
  let cookies = 0;
  const no = (file) => file === at('config.json') || (file === at('Cookies') && cookies++ > 0);
  const guard = (name, n) =>
    function () {
      if (no(arguments[n])) throw Object.assign(new Error('made up'), { code: 'EBUSY' });
      return own[name].apply(fs, arguments);
    };
  fs.renameSync = guard('renameSync', 1);
  fs.writeFileSync = guard('writeFileSync', 0);
  t.after(() => Object.assign(fs, own));
  return () => Object.assign(fs, own);
}
// A flow that put b in the place of c and was cut before it could look at the app.
function cutFlow(s) {
  const flow = journal.open(s.ctx, { target: 'b', nowMs: Date.now() });
  ['prepare', 'notice', 'turn_edge', 'quit', 'swap', 'open'].forEach((step, i, all) =>
    journal.advance(s.ctx, flow.id, step, { status: 'done', nextStep: all[i + 1] || 'verify', previous: 'c' }),
  );
}

test('`keyflip agent rehearse` keeps the login it replaces and says where', async function (t) {
  claudeIs(t, 'stopped');
  const locked = setup(t);
  const said = await command(t, locked, ['agent', 'rehearse', '--to', 'c']);
  assert.strictEqual(locked.appToken(), SAVED_TOKEN.c, said.err);
  assert.deepStrictEqual(asides(locked.ctx), [{ token: locked.liveToken, cookies: LIVE_COOKIES }]);
  assert.match(said.out, TOLD);
  assert.deepStrictEqual(locked.asked, [], 'no Keychain dialog');

  const json = setup(t);
  const r = JSON.parse((await command(t, json, ['agent', 'rehearse', '--to', 'c', '--json'])).out);
  assert.match(r.asides.join(), /^\S*\.unknown\S*$/);

  const known = setup(t, { key: true });
  assert.doesNotMatch((await command(t, known, ['agent', 'rehearse', '--to', 'c'])).out, TOLD);
  assert.strictEqual(known.appToken(), SAVED_TOKEN.c);
  assert.deepStrictEqual(known.saved('b'), { token: known.liveToken, cookies: LIVE_COOKIES });
  assert.deepStrictEqual(asides(known.ctx), []);
});

test('`keyflip agent rehearse` replaces no login that cannot be copied', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t);
  fs.writeFileSync(path.join(s.ctx.configDir, 'kept-logins'), '');
  const said = await command(t, s, ['agent', 'rehearse', '--to', 'c']);
  assert.match(said.out + said.err, /could not be copied aside/);
  assert.strictEqual(s.appToken(), s.liveToken);
});

test('`keyflip agent abort` keeps the login it replaces and says where', async function (t) {
  claudeIs(t, 'stopped');
  for (const args of [[], ['--json']]) {
    const s = setup(t);
    cutFlow(s);
    const said = await command(t, s, ['agent', 'abort'].concat(args));
    assert.strictEqual(s.appToken(), SAVED_TOKEN.c, said.err);
    assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }]);
    if (args.length) assert.match(JSON.parse(said.out).asides.join(), /\.unknown/);
    else assert.match(said.out + said.err, TOLD);
  }
});

test('a flow whose caller names no way to write the login leaves one that nobody can name', async function (t) {
  const s = setup(t);
  const r = await flow.runTick(s.ctx, Object.assign({ target: 'c' }, s.deps));
  assert.deepStrictEqual([r.result, r.outgoingUnsaved, s.appToken()], ['apply-failed', true, s.liveToken]);
});

test('a way back that fails after it replaced the login names the copy too', async function (t) {
  const apply = {
    'apply-failed': (c, n, o) => withHalfSwitch(c, () => dr.KINDS.account(c, n, o)),
    'verify-failed': undefined,
  };
  for (const code of Object.keys(apply)) {
    const s = setup(t, { running: false });
    const opts = Object.assign({}, s.deps, { apply: apply[code], detect: () => null });
    const r = await flow.rollbackToPrevious(s.ctx, { previous: 'c' }, opts);
    assert.deepStrictEqual([r.ok, r.code], [false, code], r.reason);
    assert.match(String(r.aside), /\.unknown/, code);
    assert.deepStrictEqual(asides(s.ctx), [{ token: s.liveToken, cookies: LIVE_COOKIES }], code);

    // The same way back at the end of a switch that came up on another account: a person signed in there meanwhile.
    const own = setup(t);
    let looks = 0;
    const out = await flow.runTick(
      own.ctx,
      Object.assign({}, own.deps, {
        target: 'c',
        apply: (c, n, o) => (o ? (apply[code] || dr.KINDS.account)(c, n, o) : { ok: true }),
        detect: () => [{ profile: 'a' }, { profile: 'b' }][looks++] || null,
      }),
    );
    assert.strictEqual(out.result, 'stopped', out.reason);
    assert.match(own.notices.join('\n'), TOLD, code);
    assert.match(rehearse.status(own.ctx).lastError.reason, TOLD, code + ', as `keyflip agent status` shows it');
  }
});

test('every ending of a flow that copied a login aside names the copy, in its notice and in its record', async function (t) {
  const a = { profile: 'a' };
  const b = { profile: 'b' };
  const ends = {
    'open-failed': { open: () => {} },
    'sign-in-needed': { signedIn: async () => false },
    unverified: { detect: () => null },
    'rolled-back': { looks: [a, b, a] },
    'stopped, nothing to go back to': { looks: [null, b] },
    'stopped at a question of the sign-in screen': {
      looks: [a, { profile: 'c' }],
      ui: { checkLoginScreen: async () => ({ isChallenge: true }) },
      decide: async (point) => (point === 'K4' ? 'needs-person' : 'now'),
    },
    'apply-failed': { apply: (c, n) => withHalfSwitch(c, () => dr.KINDS.account(c, n, { leaveUnknown: true })) },
  };
  for (const end of Object.keys(ends)) {
    const s = setup(t);
    const looks = ends[end].looks || [];
    const opts = { target: 'c', leaveUnknown: true, openWaitMs: 20, detect: () => looks.shift() || null };
    const r = await flow.runTick(s.ctx, Object.assign({}, s.deps, opts, ends[end]));
    assert.strictEqual(r.result, end.split(',')[0].split(' ')[0], r.reason);
    assert.match(s.notices.join('\n'), TOLD, end);
    assert.match(rehearse.status(s.ctx).lastError ? rehearse.status(s.ctx).lastError.reason : r.reason, TOLD, end);
  }
});

test('the answer of a switch in --json names the copy, also when the switch failed', async function (t) {
  claudeIs(t, 'stopped');
  for (const args of [['c'], ['c', '--only', 'app']]) {
    const s = setup(t, { key: true });
    forget(s, 'b');
    const r = JSON.parse((await command(t, s, args.concat('--json'))).out);
    assert.match(String(r.asides), /\.unknown/, args.join(' '));
    const half = setup(t, { key: true });
    forget(half, 'b');
    const cut = halfSwitches(t, half.ctx);
    const failed = JSON.parse((await command(t, half, args.concat('--json'))).out);
    cut();
    assert.match(String(failed.asides), /\.unknown/, args.join(' ') + ', half');
  }
});

// The app's login can be read, and no account has it.
function unsaved(s) {
  s.ctx.safeStoragePassword = KEY;
  forget(s, 'b');
}
// Every command that can replace a login, where the login is that it replaces, and what else can fail after that.
const WORK = 'claude/work';
const REPLACING = [
  { args: ['c'] },
  { args: ['c', '--only', 'app'], before: unsaved }, // it replaces no login that it cannot read
  { args: ['c', '--instance', WORK], clone: 'work' },
  { args: ['c', '--only', 'app', '--instance', WORK], clone: 'work' },
  { args: ['agent', 'rehearse', '--to', 'c'] },
  { args: ['agent', 'abort'], before: cutFlow },
  { args: ['handover', 'c'], clone: 'c', fails: { 'the window does not open': (s) => (s.opens = false) } },
];
for (const row of REPLACING) {
  test('`keyflip ' + row.args.join(' ') + '` names the copy of the login it replaced', posix, async function (t) {
    claudeIs(t, 'stopped');
    const ends = Object.assign({ 'all goes well': () => {}, 'the write stops halfway': null }, row.fails);
    for (const end of Object.keys(ends))
      for (const json of [true, false]) {
        const s = setup(t);
        s.opens = true;
        s.ctx.run = (cmd, args) => ({
          code: (cmd === 'open' && s.opens) || (cmd === 'sqlite3' && args[0] === '-separator') ? 0 : 1,
          stdout: '',
          stderr: '',
        });
        s.ctx.instancesBase = path.join(s.ctx.home, 'clones');
        const clone = row.clone && path.join(s.ctx.instancesBase, 'claude', row.clone, 'User Data');
        if (clone) {
          fs.mkdirSync(clone, { recursive: true });
          fs.writeFileSync(path.join(clone, 'config.json'), '{}');
          fs.writeFileSync(path.join(clone, 'Cookies'), 'sessionKey EXAMPLE-CLONE');
        }
        if (row.before) row.before(s);
        const stop = ends[end] ? ends[end](s) : halfSwitches(t, s.ctx, clone);
        const said = await command(t, s, row.args.concat(json ? '--json' : []));
        if (!ends[end]) stop();
        const where = end + (json ? ', --json' : '') + ': ' + said.out + said.err;
        const base = path.join(s.ctx.configDir, 'kept-logins', '.unknown', 'app');
        const copies = fs.readdirSync(base).map((n) => path.join(base, n));
        assert.strictEqual(copies.length, 1, where);
        assert.strictEqual(asides(s.ctx)[0].cookies, clone ? 'sessionKey EXAMPLE-CLONE' : LIVE_COOKIES);
        if (json) assert.deepStrictEqual(JSON.parse(said.out).asides, copies, where);
        // A reason that comes from the record of a flow writes the home folder as ~.
        else assert.ok((said.out + said.err).includes(path.relative(s.ctx.home, copies[0])), where);
      }
  });
}

test('an abort after a swap whose account before is not known says so, and names the copy another keyflip made', async function (t) {
  claudeIs(t, 'stopped');
  for (const args of [[], ['--json']]) {
    const s = setup(t);
    const cut = { afterStep: (step) => (step === 'swap' ? Promise.reject(new Error('made up')) : null) };
    const opts = { target: 'c', leaveUnknown: true, detect: () => null };
    await assert.rejects(flow.runTick(s.ctx, Object.assign({}, s.deps, opts, cut)), /made up/);
    const status = await command(t, s, ['agent', 'status']);
    assert.match(status.out, TOLD, 'while it is open');
    const said = await command(t, s, ['agent', 'abort'].concat(args));
    if (args.length) {
      const r = JSON.parse(said.out);
      assert.match(r.reason, /^aborted after the swap; the account before it is not known, so nothing was put back/);
      assert.match(r.reason, TOLD);
      assert.ok(fs.existsSync(path.join(r.asides[0], 'cookies')), String(r.asides));
    } else {
      assert.match(said.out, TOLD);
      assert.match(said.out, /nothing was put back/);
    }
    assert.match(rehearse.status(s.ctx).lastError.reason, TOLD);
    assert.strictEqual(s.appToken(), SAVED_TOKEN.c);
  }
});

test('the copy of an abort that failed is named by the status and by the next abort', async function (t) {
  claudeIs(t, 'stopped');
  const s = setup(t);
  cutFlow(s);
  await command(t, s, ['agent', 'abort']);
  assert.strictEqual(journal.listOpen(s.ctx).length, 1);
  assert.match((await command(t, s, ['agent', 'status'])).out, TOLD);
  assert.doesNotMatch(
    fs.readFileSync(path.join(journal.journalDir(s.ctx), journal.listOpen(s.ctx)[0].id + '.json'), 'utf8'),
    new RegExp(s.ctx.home),
  );
  const again = JSON.parse((await command(t, s, ['agent', 'abort', '--json'])).out);
  assert.strictEqual(again.asides.length, 1);
  assert.match(again.reason, TOLD);
});

['closed', 'open, without the agent', 'open, and it does not come back'].forEach(function (app) {
  test('a request whose login was replaced and then failed names the copy, app ' + app, async function (t) {
    const s = setup(t, { running: app !== 'closed' });
    const half = !/come back/.test(app);
    const aside = path.join(s.ctx.configDir, 'kept-logins', '.unknown', 'app', 'made-up');
    const account = () => ({ ok: !half, half: half, reason: 'made up', aside: aside });
    if (!half) s.deps.open = () => {};
    dr.request(s.ctx, {
      kind: 'account',
      target: 'c',
      reason: 'autoswitch',
      source: half && app === 'closed' ? dr.DESKTOP_QUOTA_SOURCE : undefined,
    });
    const r = await dr.processPending(s.ctx, Object.assign({}, s.deps, { kinds: { account: account }, openWaitMs: 4 }));
    assert.strictEqual(r.state, half ? 'apply-failed' : 'open-failed');
    assert.match(r.reason, TOLD);
    if (app !== 'closed') assert.match(s.notices.join(), TOLD);
  });
});

test('a write of the login that throws leaves the copy named', function (t) {
  const s = setup(t);
  const r = dr.withAside(s.ctx, 'c', function () {
    throw new Error('made up');
  });
  assert.deepStrictEqual([r.ok, r.reason, dr.asidesOfRun.includes(r.aside)], [false, 'made up', true]);
});

test('a clone whose login cannot be copied aside is named in the refusal', function (t) {
  const s = setup(t);
  const clone = path.join(s.ctx.home, 'clone');
  fs.mkdirSync(clone);
  fs.writeFileSync(path.join(clone, 'Cookies'), 'sessionKey EXAMPLE-CLONE');
  fs.writeFileSync(path.join(s.ctx.configDir, 'kept-logins'), '');
  const r = dr.withAside(s.ctx, 'c', () => assert.fail('nothing is written'), { instanceUserDataDir: clone });
  assert.match(r.reason, /^the login this clone has .*so the clone was not switched$/);
});

test('whether the app may hold a login is asked with the runner of the context', function (t) {
  const s = setup(t);
  s.ctx.run = () => ({ code: 0, stdout: '0\n', stderr: '' });
  assert.strictEqual(appauth.mayHoldLogin(s.ctx), false);
});

['kfagent/desktopflow.js', 'desktoprestart.js'].forEach(function (first) {
  test('src/' + first + ' can be the first module that is loaded', function () {
    const url = new URL('../src/' + first, import.meta.url).href;
    const code = 'import(' + JSON.stringify(url) + ').then((m) => m.formatQuitDetailFields({}))';
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  });
});

test('an automatic switch closes Claude again once another login is in the app', async function (t) {
  claudeIs(t, 'stopped');
  const ways = {
    'keyflip c --only app': (s) => dr.switchViaAgent(s.ctx, 'c', s.deps),
    'keyflip c': async (s) => void (await cli.switchDesktopLogin(s.ctx, 'c', { kept: true })),
    menu: (s) => pick(s),
  };
  for (const way of Object.keys(ways)) {
    const s = setup(t, { key: true });
    config.set(s.ctx, 'desktop.minSwitchIntervalHours', '0');
    const automatic = function (target) {
      dr.request(s.ctx, { kind: 'account', target: target, reason: 'autoswitch' });
      return dr.processPending(s.ctx, s.deps);
    };
    // b's login cannot be saved, which only shows when Claude is closed.
    const saved = appauth.profilePath(s.ctx, 'b');
    const before = fs.readFileSync(saved);
    fs.rmSync(saved);
    fs.mkdirSync(path.join(saved, 'x'), { recursive: true });
    assert.match((await automatic('c')).reason, /could not be saved to 'b'/);
    assert.deepStrictEqual(s.log.splice(0), ['quit', 'open']);
    fs.rmSync(saved, { recursive: true });
    fs.writeFileSync(saved, before);
    assert.match((await automatic('c')).reason, /not closed for one again within 6 hours/);
    assert.deepStrictEqual(s.log, []);

    const write = process.stdout.write;
    const out = t.mock.method(process.stdout, 'write', (x, ...more) =>
      typeof x === 'string' ? true : write.call(process.stdout, x, ...more),
    );
    await ways[way](s).finally(() => out.mock.restore());
    assert.strictEqual(s.appToken(), SAVED_TOKEN.c, way);
    s.deps.open();
    s.log.length = 0;
    await new Promise((done) => setTimeout(done, 5)); // the request comes after the choice of the person
    const r = await automatic('a');
    assert.strictEqual(r.state, 'restarted', way + ': ' + r.reason);
    assert.deepStrictEqual(s.log, ['quit', 'open'], way);
  }
});

test('a copy that ran out takes the place of no copy that still works', function (t) {
  const s = onTarget(t, THEN, THEN);
  const DAY = 24 * HOUR;
  const end = (n) => ' until=' + (THEN + n * DAY);
  // One sign-in: two copies whose cookie still works, then two newer ones whose cookie does not, as after a change of the clock.
  const jars = [200, 201, 60, 61].map((n) => s.jar(THEN + 1) + end(n));
  let at = THEN + 50 * DAY;
  s.ctx.now = () => new Date((at += 1000)).toISOString();
  jars.forEach((j) => assert.ok(savedlogin.keep(s.ctx, null, 'app', { 'app.json': '{}', cookies: j }).ok));
  at = THEN + 100 * DAY;
  const now = s.jar(THEN + 1) + end(202);
  fs.writeFileSync(path.join(s.ctx.appDataDir, 'Cookies'), now);
  assert.ok(appauth.setAside(s.ctx).dir);
  assert.deepStrictEqual(
    asides(s.ctx)
      .map((a) => a.cookies)
      .sort(),
    jars.slice(0, 2).concat(now).sort(),
  );
});
