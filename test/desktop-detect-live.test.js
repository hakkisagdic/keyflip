// Regression tests for FAB-5204: live desktop account detection (status/token path first,
// allowlist only as a marked fallback), verify-on-live, open-failed, and non-success CLI exit.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, writeClaude, assertPrivateMode } from './helpers.js';
import * as profiles from '../src/profiles.js';
import * as appauth from '../src/appauth.js';
import * as dr from '../src/desktoprestart.js';
import * as journal from '../src/kfagent/journal.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ACC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function randVal() {
  return crypto.randomBytes(12).toString('hex');
}

function encryptV10(plaintext, pw) {
  const keyBuf = crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
}

function cacheBlob(orgUuid, acctUuid, pw) {
  const tok = randVal();
  const payload = {};
  payload[acctUuid + ':' + orgUuid + ':user:profile'] = { token: tok, expiresAt: Date.now() + 3600 * 1000 };
  return encryptV10(JSON.stringify(payload), pw);
}

function seedFixture(opts) {
  opts = opts || {};
  const pw = randVal();
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  ctx.safeStoragePassword = opts.withPw === false ? null : pw;

  const tokA = randVal();
  const tokB = randVal();
  profiles.write(ctx.configDir, {
    name: 'acct-a',
    oauthAccount: { emailAddress: 'acct-a@example.test', organizationUuid: ORG_A, accountUuid: ACC_A },
  });
  profiles.write(ctx.configDir, {
    name: 'acct-b',
    oauthAccount: { emailAddress: 'acct-b@example.test', organizationUuid: ORG_B, accountUuid: ACC_B },
  });
  ctx.store.setProfile('acct-a', JSON.stringify({ claudeAiOauth: { accessToken: tokA } }));
  ctx.store.setProfile('acct-b', JSON.stringify({ claudeAiOauth: { accessToken: tokB } }));
  writeClaude(ctx, {
    oauthAccount: { emailAddress: 'acct-b@example.test', organizationUuid: ORG_B, accountUuid: ACC_B },
    userID: 'u-b',
  });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tokB } }));

  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', ACC_A, ORG_A), { recursive: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', ACC_B, ORG_B), { recursive: true });

  // Fake Cookies file with sessionKey marker so cookiesLookLoggedIn() sees a signed-in app.
  // opts.signedOut: no marker, so a switch has no login to save and goes on without a readable token.
  fs.writeFileSync(
    path.join(ctx.appDataDir, 'Cookies'),
    opts.signedOut ? 'FAKE signed-out jar' : 'sessionKey=FAKE-SESSION',
  );

  // Saved desktop captures for both accounts (each holds its own encrypted org token cache).
  const snapA = { 'oauth:tokenCacheV2': cacheBlob(ORG_A, ACC_A, pw) };
  const snapB = { 'oauth:tokenCacheV2': cacheBlob(ORG_B, ACC_B, pw) };
  fs.writeFileSync(appauth.profilePath(ctx, 'acct-a'), JSON.stringify(snapA, null, 2));
  fs.writeFileSync(appauth.profilePath(ctx, 'acct-b'), JSON.stringify(snapB, null, 2));
  fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-a'), 'sessionKey=FAKE-COOKIE-A');
  fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-b'), 'sessionKey=FAKE-COOKIE-B');

  // Live config.json: stale allowlist timestamp always says acct-a (ORG_A),
  // while live encrypted token cache holds the chosen active org (default: ORG_B / acct-b).
  const liveOrg = opts.liveOrg || ORG_B;
  const liveAcct = opts.liveAcct || ACC_B;
  const liveCfg = {
    ['dxt:allowlistLastUpdated:' + ORG_A]: '2026-11-19T00:00:00.000Z',
    ['dxt:allowlistLastUpdated:' + ORG_B]: '2026-11-01T00:00:00.000Z',
    'oauth:tokenCacheV2': cacheBlob(liveOrg, liveAcct, pw),
  };
  fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(liveCfg, null, 2));

  return { ctx: ctx, pw: pw };
}

function makeStubs() {
  let running = true;
  const events = [];
  const notices = [];
  return {
    events: events,
    notices: notices,
    deps: {
      isRunning: () => running,
      quit: async () => {
        events.push('quit');
        running = false;
        return { result: 'closed', message: 'Claude closed.' };
      },
      open: () => {
        events.push('open');
        running = true;
      },
      notify: async (_ev, msg) => {
        notices.push(msg);
      },
      sessions: async () => [],
      gate: false,
      ui: null,
      waitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    },
  };
}

function cleanup(ctx) {
  fs.rmSync(ctx.home, { recursive: true, force: true });
}

test('(a) stale allowlist says acct-a while live token says acct-b: switch to acct-a does not say already on', async function () {
  const { ctx } = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B });
  try {
    // Sanity check: stale allowlist alone points at acct-a, while live status path points at acct-b.
    assert.strictEqual(appauth.detectActiveOrg(ctx), ORG_A);
    assert.strictEqual(dr.desktopAccountNow(ctx), 'acct-b');

    const stub = makeStubs();
    const out = await dr.switchViaAgent(ctx, 'acct-a', stub.deps);
    assert.strictEqual(out.state, 'restarted', 'expected restarted, got: ' + JSON.stringify(out));
    assert.ok(stub.events.includes('quit'), 'must go through quit, not already-on');
    assert.ok(stub.events.includes('open'), 'must reopen after swap');

    const all = journal.listAll(ctx);
    assert.strictEqual(all.length, 1);
    assert.strictEqual(all[0].result, 'completed');
    assert.doesNotMatch(String(all[0].reason || ''), /already on/i);
    assert.strictEqual(all[0].steps.quit.status, 'done');
    assert.strictEqual(all[0].steps.swap.status, 'done');
    assert.strictEqual(all[0].steps.open.status, 'done');
    assert.strictEqual(all[0].steps.verify.status, 'done');
    assert.strictEqual(dr.desktopAccountNow(ctx), 'acct-a');
  } finally {
    cleanup(ctx);
  }
});

test('(b) verification uses live token path: acct-b -> acct-a and acct-a -> acct-b both verify accurately', async function () {
  // First: acct-b -> acct-a (stale allowlist already says acct-a)
  const f1 = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B });
  try {
    const s1 = makeStubs();
    const r1 = await dr.switchViaAgent(f1.ctx, 'acct-a', s1.deps);
    assert.strictEqual(r1.state, 'restarted');
    const j1 = journal.listAll(f1.ctx)[0];
    assert.strictEqual(j1.result, 'completed');
    assert.strictEqual(j1.previous, 'acct-b');
    assert.strictEqual(j1.steps.verify.status, 'done');
  } finally {
    cleanup(f1.ctx);
  }

  // Second: acct-a -> acct-b (stale allowlist stays stuck on acct-a the whole time)
  const f2 = seedFixture({ liveOrg: ORG_A, liveAcct: ACC_A });
  try {
    const s2 = makeStubs();
    const r2 = await dr.switchViaAgent(f2.ctx, 'acct-b', s2.deps);
    assert.strictEqual(r2.state, 'restarted');
    const j2 = journal.listAll(f2.ctx)[0];
    assert.strictEqual(j2.result, 'completed');
    assert.strictEqual(j2.previous, 'acct-a');
    assert.strictEqual(j2.steps.verify.status, 'done');
    assert.strictEqual(appauth.detectActiveOrg(f2.ctx), ORG_A, 'allowlist remained stale');
    assert.strictEqual(dr.desktopAccountNow(f2.ctx), 'acct-b');
  } finally {
    cleanup(f2.ctx);
  }
});

const LIVE_READS = [
  ['desktopAccountNow', (ctx) => dr.desktopAccountNow(ctx)],
  ['detectDesktopLive', (ctx) => (dr.detectDesktopLive(ctx) || {}).profile],
];

LIVE_READS.forEach(function ([name, read]) {
  test(name + ': a full read of an org that is not saved makes the cached account unknown', function () {
    const org = '33333333-3333-4333-8333-333333333333';
    const acct = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const { ctx } = seedFixture({ liveOrg: org, liveAcct: acct });
    try {
      fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', acct, org), { recursive: true });
      dr.writeDesktopAccountCache(ctx, 'acct-b');
      assert.strictEqual(read(ctx), null);
      assert.strictEqual(dr.readDesktopAccountCache(ctx).unknown, true);
    } finally {
      cleanup(ctx);
    }
  });

  test(name + ': an app that holds no login makes the cached account unknown', function () {
    const { ctx } = seedFixture({ withPw: false, signedOut: true });
    try {
      dr.writeDesktopAccountCache(ctx, 'acct-b');
      read(ctx);
      assert.strictEqual(dr.readDesktopAccountCache(ctx).unknown, true);
    } finally {
      cleanup(ctx);
    }
  });

  test(name + ': a partial read of a signed-in app leaves the cached account', function () {
    const { ctx } = seedFixture({ withPw: false });
    try {
      dr.writeDesktopAccountCache(ctx, 'acct-b');
      read(ctx);
      assert.strictEqual(dr.readDesktopAccountCache(ctx).account, 'acct-b');
    } finally {
      cleanup(ctx);
    }
  });
});

test('(c) fallback-only pre-detection never ends with already on and returns unverified, not restarted', async function () {
  const { ctx } = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B, withPw: false });
  try {
    // The whole switch: the login it would replace cannot be identified, so nothing is quit or swapped.
    const refused = makeStubs();
    const r = await dr.switchViaAgent(ctx, 'acct-a', refused.deps);
    assert.strictEqual(r.state, 'apply-failed');
    assert.match(r.reason, /could not be identified/);
    assert.deepStrictEqual(refused.events, []);
    assert.strictEqual(journal.listAll(ctx).length, 0);

    // The flow itself, with the same live detection.
    const stub = makeStubs();
    const out = await desktopflow.runTick(
      ctx,
      Object.assign({}, stub.deps, {
        target: 'acct-a',
        apply: () => ({ ok: true }),
        detect: (c) => dr.detectDesktopLive(c),
        openWaitMs: 20,
      }),
    );
    assert.ok(stub.events.includes('quit'), 'fallback allowlist must not skip quit with already on');
    assert.ok(stub.events.includes('open'));
    assert.strictEqual(out.result, 'unverified', 'must never report completed from fallback verify');
    const j = journal.listAll(ctx)[0];
    assert.strictEqual(j.result, 'unverified');
    assert.strictEqual(j.previous, null, 'fallback allowlist must not be recorded as previous');
    assert.doesNotMatch(String(j.reason || ''), /already on/i);
  } finally {
    cleanup(ctx);
  }
});

test('(d) when app fails to reopen after swap, flow closes open-failed and never reports restarted', async function () {
  const { ctx } = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B });
  try {
    let running = true;
    const out = await dr.switchViaAgent(ctx, 'acct-a', {
      isRunning: () => running,
      quit: async () => {
        running = false;
        return { result: 'closed', message: 'Claude closed.' };
      },
      open: () => {
        // Simulates failed launch: app stays closed.
      },
      notify: async () => {},
      sessions: async () => [],
      gate: false,
      ui: null,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    });
    assert.strictEqual(out.state, 'open-failed');
    assert.notStrictEqual(out.state, 'restarted');
    assert.strictEqual(journal.listAll(ctx)[0].result, 'open-failed');
    assert.strictEqual(journal.listAll(ctx)[0].steps.open.status, 'failed');
  } finally {
    cleanup(ctx);
  }
});

test('(e) throwing or empty detect is handled safely: never already on, never restarted', async function () {
  const { ctx } = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B });
  try {
    const stubThrow = makeStubs();
    const rThrow = await desktopflow.runTick(
      ctx,
      Object.assign({}, stubThrow.deps, {
        target: 'acct-a',
        hasProfile: () => true,
        apply: () => ({ ok: true }),
        detect: () => {
          throw new Error('decrypt boom');
        },
        openWaitMs: 20,
      }),
    );
    assert.strictEqual(rThrow.result, 'unverified');
    assert.ok(stubThrow.events.includes('quit'));
    assert.ok(stubThrow.events.includes('open'));

    const stubNull = makeStubs();
    const rNull = await desktopflow.runTick(
      ctx,
      Object.assign({}, stubNull.deps, {
        target: 'acct-b',
        hasProfile: () => true,
        apply: () => ({ ok: true }),
        detect: () => null,
        openWaitMs: 20,
      }),
    );
    assert.strictEqual(rNull.result, 'unverified');
    assert.ok(stubNull.events.includes('quit'));
    assert.ok(stubNull.events.includes('open'));
  } finally {
    cleanup(ctx);
  }
});

test(
  '(f) CLI --only app exits non-zero and prints no Switched to when live verify cannot confirm target',
  { skip: process.platform !== 'darwin' },
  function () {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-5204-cli-'));
    const cfg = path.join(home, '.config', 'keyflip');
    const appDir = path.join(home, 'Library', 'Application Support', 'Claude');
    const pw = randVal();
    try {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(cfg, 'creds'), { recursive: true });
      fs.mkdirSync(path.join(cfg, 'app'), { recursive: true });
      fs.mkdirSync(appDir, { recursive: true });

      const tokA = randVal();
      const tokB = randVal();
      fs.writeFileSync(
        path.join(home, '.claude', '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: tokB } }),
      );
      fs.writeFileSync(
        path.join(home, '.claude.json'),
        JSON.stringify({
          oauthAccount: { emailAddress: 'acct-b@example.test', organizationUuid: ORG_B },
          userID: 'u-b',
        }),
      );
      fs.writeFileSync(
        path.join(cfg, 'acct-a.json'),
        JSON.stringify({
          name: 'acct-a',
          email: 'acct-a@example.test',
          userID: 'u-a',
          oauthAccount: { emailAddress: 'acct-a@example.test', organizationUuid: ORG_A },
        }),
      );
      fs.writeFileSync(
        path.join(cfg, 'acct-b.json'),
        JSON.stringify({
          name: 'acct-b',
          email: 'acct-b@example.test',
          userID: 'u-b',
          oauthAccount: { emailAddress: 'acct-b@example.test', organizationUuid: ORG_B },
        }),
      );
      fs.writeFileSync(path.join(cfg, 'creds', 'acct-a.cred'), JSON.stringify({ claudeAiOauth: { accessToken: tokA } }));
      fs.writeFileSync(path.join(cfg, 'creds', 'acct-b.cred'), JSON.stringify({ claudeAiOauth: { accessToken: tokB } }));
      fs.writeFileSync(path.join(cfg, 'app', 'acct-a.json'), JSON.stringify({ 'oauth:tokenCacheV2': cacheBlob(ORG_A, ACC_A, pw) }));
      fs.writeFileSync(path.join(cfg, 'app', 'acct-b.json'), JSON.stringify({ 'oauth:tokenCacheV2': cacheBlob(ORG_B, ACC_B, pw) }));
      fs.writeFileSync(path.join(cfg, 'app', 'acct-a.cookies'), 'sessionKey=FAKE-COOKIE-A');
      fs.writeFileSync(path.join(cfg, 'app', 'acct-b.cookies'), 'sessionKey=FAKE-COOKIE-B');
      // Signed out: there is no login to save, so the switch reaches the check after reopening.
      fs.writeFileSync(path.join(appDir, 'Cookies'), 'FAKE signed-out jar');
      fs.writeFileSync(
        path.join(appDir, 'config.json'),
        JSON.stringify({
          ['dxt:allowlistLastUpdated:' + ORG_A]: '2026-11-19T00:00:00.000Z',
          'oauth:tokenCacheV2': cacheBlob(ORG_B, ACC_B, pw),
        }),
      );

      // Another key than the one the caches were made with: they cannot be decrypted -> verify falls back ->
      // unverified. A key is given because a switch by hand would ask the Keychain for a missing one.
      // Target acct-b (stale allowlist says acct-a) so cli.js enters switchAppViaAgent.
      const env = Object.assign({}, process.env, {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: cfg,
        KEYFLIP_TEST_CLAUDE: 'running',
        KEYFLIP_TEST_OFFLINE: '1',
        KEYFLIP_SAFE_STORAGE_PW: randVal(),
      });

      const r = spawnSync(process.execPath, [BIN, 'acct-b', '--only', 'app', '--restart'], {
        encoding: 'utf8',
        timeout: 180000,
        env: env,
      });
      const out = r.stdout + r.stderr;
      assert.notStrictEqual(r.status, 0, 'unverified switch must exit non-zero: ' + out);
      assert.doesNotMatch(out, /Switched to/, 'must not print success line: ' + out);
      assert.match(out, /unverified/, 'must explain why: ' + out);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test('(g) unverified flow with a busy session writes desktop-resume.json and keeps state unverified', async function () {
  const { ctx } = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B, withPw: false, signedOut: true });
  try {
    const stub = makeStubs();
    const out = await dr.switchViaAgent(
      ctx,
      'acct-a',
      Object.assign({}, stub.deps, {
        turnWaitSeconds: 0,
        slackSeconds: 0,
        sessions: async () => [
          { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'busy-unv-1', pid: process.pid },
        ],
      }),
    );
    assert.strictEqual(out.state, 'unverified');
    assert.strictEqual(journal.listAll(ctx)[0].result, 'unverified');
    const resumeFile = path.join(ctx.configDir, 'desktop-resume.json');
    assert.ok(fs.existsSync(resumeFile), 'desktop-resume.json must be written when app was quit');
    assertPrivateMode(resumeFile, 'desktop resume record');
    const rec = JSON.parse(fs.readFileSync(resumeFile, 'utf8'));
    assert.deepStrictEqual(rec.sessions, ['busy-unv-1']);
    assert.strictEqual(rec.to, 'acct-a');
  } finally {
    cleanup(ctx);
  }
});

test('(h) open-failed flow with a busy session writes desktop-resume.json and keeps state open-failed', async function () {
  const { ctx } = seedFixture({ liveOrg: ORG_B, liveAcct: ACC_B });
  try {
    let running = true;
    const out = await dr.switchViaAgent(ctx, 'acct-a', {
      isRunning: () => running,
      quit: async () => {
        running = false;
        return { result: 'closed', message: 'Claude closed.' };
      },
      open: () => {
        // Simulates failed launch: app stays closed.
      },
      notify: async () => {},
      sessions: async () => [
        { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'busy-open-1', pid: process.pid },
      ],
      gate: false,
      ui: null,
      turnWaitSeconds: 0,
      slackSeconds: 0,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    });
    assert.strictEqual(out.state, 'open-failed');
    assert.strictEqual(journal.listAll(ctx)[0].result, 'open-failed');
    const resumeFile = path.join(ctx.configDir, 'desktop-resume.json');
    assert.ok(fs.existsSync(resumeFile), 'desktop-resume.json must be written when app was quit');
    assertPrivateMode(resumeFile, 'desktop resume record');
    const rec = JSON.parse(fs.readFileSync(resumeFile, 'utf8'));
    assert.deepStrictEqual(rec.sessions, ['busy-open-1']);
    assert.strictEqual(rec.from, 'acct-b');
    assert.strictEqual(rec.to, 'acct-a');
  } finally {
    cleanup(ctx);
  }
});
