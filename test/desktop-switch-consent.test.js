// FAB-5204: on macOS the account of the desktop app can be checked only through the Keychain. A switch a person
// started asks for it once, for the check before and after the restart; a background pass never asks, so it does
// not quit Claude for a switch it cannot check, and says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx, writeClaude } from './helpers.js';
import * as profiles from '../src/profiles.js';
import * as appauth from '../src/appauth.js';
import * as dr from '../src/desktoprestart.js';
import * as autoswitch from '../src/autoswitch.js';
import * as journal from '../src/kfagent/journal.js';
import { TOOLS } from '../src/mcp.js';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ACC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T0 = Date.UTC(2026, 11, 22, 9, 0, 0);

function cacheBlob(org, acct, pw) {
  const key = crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const payload = {};
  payload[acct + ':' + org + ':user:profile'] = { token: crypto.randomBytes(8).toString('hex') };
  return Buffer.concat([Buffer.from('v10'), cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString(
    'base64',
  );
}

// The app is on acct-b. ctx has no safeStoragePassword: the key comes only from the (faked) Keychain.
function fixture(t, answer) {
  const pw = crypto.randomBytes(12).toString('hex');
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  const keep = {};
  ['KEYFLIP_SAFE_STORAGE_PW', 'KEYFLIP_ALLOW_KEYCHAIN_PROMPT'].forEach(function (k) {
    keep[k] = process.env[k];
    delete process.env[k];
  });
  t.after(function () {
    Object.keys(keep).forEach(function (k) {
      if (keep[k] === undefined) delete process.env[k];
      else process.env[k] = keep[k];
    });
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  const asked = [];
  ctx.run = function (cmd, args) {
    if (cmd === '/usr/bin/security') {
      asked.push(args.join(' '));
      return answer === 'deny' ? { code: 128, stdout: '', stderr: '' } : { code: 0, stdout: pw + '\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
  [
    ['acct-a', ORG_A, ACC_A],
    ['acct-b', ORG_B, ACC_B],
  ].forEach(function (r) {
    profiles.write(ctx.configDir, {
      name: r[0],
      oauthAccount: { emailAddress: r[0] + '@example.test', organizationUuid: r[1], accountUuid: r[2] },
    });
    ctx.store.setProfile(r[0], JSON.stringify({ claudeAiOauth: { accessToken: 'tok-' + r[0] } }));
  });
  writeClaude(ctx, {
    oauthAccount: { emailAddress: 'acct-b@example.test', organizationUuid: ORG_B, accountUuid: ACC_B },
    userID: 'u-b',
  });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'tok-acct-b' } }));
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', ACC_A, ORG_A), { recursive: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', ACC_B, ORG_B), { recursive: true });
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'sessionKey=FAKE');
  fs.writeFileSync(
    appauth.profilePath(ctx, 'acct-a'),
    JSON.stringify({ 'oauth:tokenCacheV2': cacheBlob(ORG_A, ACC_A, pw) }),
  );
  fs.writeFileSync(
    appauth.profilePath(ctx, 'acct-b'),
    JSON.stringify({ 'oauth:tokenCacheV2': cacheBlob(ORG_B, ACC_B, pw) }),
  );
  fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-a'), 'sessionKey=FAKE-A');
  fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-b'), 'sessionKey=FAKE-B');
  const live = { 'oauth:tokenCacheV2': cacheBlob(ORG_B, ACC_B, pw) };
  live['dxt:allowlistLastUpdated:' + ORG_A] = '2026-11-19T00:00:00.000Z';
  live['dxt:allowlistLastUpdated:' + ORG_B] = '2026-11-01T00:00:00.000Z';
  fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(live));

  const app = { running: true, events: [], notices: [] };
  const deps = {
    isRunning: () => app.running,
    quit: async () => {
      app.events.push('quit');
      app.running = false;
      return { result: 'closed', message: 'Claude closed.' };
    },
    open: () => {
      app.events.push('open');
      app.running = true;
    },
    notify: async (_ev, msg) => {
      app.notices.push(msg);
    },
    sessions: async () => [],
    gate: false,
    ui: null,
    waitMs: 20,
    pollMs: 2,
    tickMs: 1,
    sleep: async () => {},
  };
  return { ctx: ctx, asked: asked, app: app, deps: deps };
}

const autoRequest = { kind: 'account', target: 'acct-a', email: null, reason: 'app quota', source: 'desktop-quota' };

test('a switch started by hand asks the Keychain once and ends verified', async function (t) {
  const f = fixture(t);
  const out = await dr.switchViaAgent(f.ctx, 'acct-a', f.deps);
  assert.strictEqual(out.state, 'restarted', JSON.stringify(out));
  const j = journal.listAll(f.ctx)[0];
  assert.strictEqual(j.result, 'completed');
  assert.strictEqual(j.previous, 'acct-b', 'the account before the switch is known, so a rollback is possible');
  assert.strictEqual(f.asked.length, 1, 'one window for the whole switch: ' + f.asked.join(' | '));
  assert.strictEqual(f.ctx.allowKeychainPrompt, undefined, 'the permission does not leak into the shared context');
});

// The app is signed out: there is no login to save first (desktop-outgoing-login.test.js covers a signed-in app),
// but without the key the result of the switch still could not be checked.
function signOut(f) {
  fs.writeFileSync(path.join(f.ctx.appDataDir, 'Cookies'), 'no login here');
}

test('a background pass does not restart a signed-out open app for a switch it cannot check', async function (t) {
  const f = fixture(t);
  signOut(f);
  const before = fs.readFileSync(appauth.configPath(f.ctx), 'utf8');
  dr.request(f.ctx, autoRequest);
  const out = await dr.processPending(f.ctx, f.deps);
  assert.strictEqual(out.state, 'apply-failed', JSON.stringify(out));
  assert.match(out.reason, /keyflip acct-a --only app/);
  assert.deepStrictEqual(f.app.events, [], 'Claude was neither quit nor opened');
  assert.deepStrictEqual(f.asked, [], 'no Keychain window from the background');
  assert.strictEqual(fs.readFileSync(appauth.configPath(f.ctx), 'utf8'), before, 'the login is untouched');
  assert.strictEqual(journal.listAll(f.ctx).length, 0, 'no flow was started');
  assert.strictEqual(dr.readPending(f.ctx), null, 'the request is dropped');
  assert.strictEqual(f.app.notices.length, 1);
  assert.match(f.app.notices[0], /was not switched to acct-a/);
});

test('with KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1 the background pass switches and verifies', async function (t) {
  const f = fixture(t);
  process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = '1';
  dr.request(f.ctx, autoRequest);
  const out = await dr.processPending(f.ctx, f.deps);
  assert.strictEqual(out.state, 'restarted', JSON.stringify(out));
  assert.strictEqual(journal.listAll(f.ctx)[0].result, 'completed');
});

// A switch started by hand that waits for a busy session when its terminal goes away: the request and the open flow
// stay behind. The clock jumps past every deadline, so switchViaAgent returns after its first tick.
async function leftWaiting(f) {
  let n = 0;
  const out = await dr.switchViaAgent(
    f.ctx,
    'acct-a',
    Object.assign({}, f.deps, {
      sessions: async () => [{ entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 's1', pid: process.pid }],
      turnWaitSeconds: 600,
      nowFn: () => (n++ === 0 ? 0 : 24 * 3600 * 1000),
    }),
  );
  assert.strictEqual(out.state, 'deferred', JSON.stringify(out));
  f.asked.length = 0;
  return journal.listOpen(f.ctx)[0];
}

test('a background pass leaves the flow of a terminal that is still at work alone', async function (t) {
  const f = fixture(t);
  const flow = await leftWaiting(f);
  const out = await dr.processPending(f.ctx, Object.assign({}, f.deps, { nowMs: flow.updatedAt + 30 * 1000 }));
  assert.strictEqual(out.state, 'deferred');
  assert.strictEqual(journal.listOpen(f.ctx)[0].id, flow.id);
  assert.ok(dr.readPending(f.ctx));
  assert.deepStrictEqual(f.app.events, []);
  assert.deepStrictEqual(f.app.notices, []);
});

test('a flow whose terminal is gone is closed with a notice, not carried out unchecked', async function (t) {
  const f = fixture(t);
  const flow = await leftWaiting(f);
  const out = await dr.processPending(f.ctx, Object.assign({}, f.deps, { nowMs: flow.updatedAt + 10 * 60 * 1000 }));
  assert.strictEqual(out.state, 'apply-failed', JSON.stringify(out));
  assert.strictEqual(journal.listOpen(f.ctx).length, 0, 'it does not block a later switch');
  assert.strictEqual(journal.read(f.ctx, flow.id).result, 'not-checked');
  assert.strictEqual(dr.readPending(f.ctx), null);
  assert.deepStrictEqual(f.app.events, []);
  assert.deepStrictEqual(f.asked, []);
  assert.strictEqual(f.app.notices.length, 1);

  const again = await dr.switchViaAgent(f.ctx, 'acct-a', f.deps);
  assert.strictEqual(again.state, 'restarted', JSON.stringify(again));
});

test('a flow that ended in the middle of the quit keeps the sessions it cut, also when it is given up (FAB-4800)', async function (t) {
  const f = fixture(t);
  const flow = await leftWaiting(f);
  // Its process was killed after Claude had closed and before it could write that down.
  const at = journal.advance(f.ctx, flow.id, 'turn_edge', {
    status: 'done',
    nextStep: 'quit',
    busySessions: ['s1'],
  }).updatedAt;
  f.app.running = false;
  await dr.processPending(f.ctx, Object.assign({}, f.deps, { nowMs: at + 10 * 60 * 1000 }));
  assert.strictEqual(journal.read(f.ctx, flow.id).result, 'not-checked');
  assert.deepStrictEqual(dr.resumePending(f.ctx, { nowMs: at + 11 * 60 * 1000 }).sessions, ['s1']);
});

test('a flow that already quit Claude is finished by the background: the app comes back', async function (t) {
  const f = fixture(t);
  const flow = await leftWaiting(f);
  journal.advance(f.ctx, flow.id, 'turn_edge', { status: 'done', nextStep: 'quit' });
  journal.advance(f.ctx, flow.id, 'quit', { status: 'done', nextStep: 'swap' });
  f.app.running = false;
  await dr.processPending(f.ctx, f.deps);
  assert.ok(f.app.running);
  assert.strictEqual(journal.listOpen(f.ctx).length, 0);
  assert.deepStrictEqual(f.asked, []);
});

test('autoswitch says that the desktop app is not switched automatically instead of going quiet', async function (t) {
  const f = fixture(t);
  // The tick is off under test. This one starts no program: no Keychain consent, and the notice goes to the stub.
  const keep = {};
  ['KEYFLIP_TEST_OFFLINE', 'NODE_TEST_CONTEXT'].forEach(function (k) {
    keep[k] = process.env[k];
    delete process.env[k];
  });
  t.after(function () {
    Object.keys(keep).forEach(function (k) {
      if (keep[k] !== undefined) process.env[k] = keep[k];
    });
  });
  const surface = (h) =>
    autoswitch.desktopSurfaceTick(f.ctx, { nowMs: T0 + h * 3600 * 1000, notify: f.deps.notify }, null);
  const r = await surface(0);
  assert.strictEqual(r.state, 'unchecked');
  assert.match(r.line, /not switched automatically/);
  assert.strictEqual(f.app.notices.length, 1);
  assert.match(f.app.notices[0], /keyflip <account> --only app/);
  await surface(1);
  assert.strictEqual(f.app.notices.length, 1);
  assert.deepStrictEqual(f.asked, []);

  fs.rmSync(appauth.profilePath(f.ctx, 'acct-a'));
  f.app.notices.length = 0;
  const one = await surface(48);
  assert.strictEqual(one.state, 'unchecked');
  assert.strictEqual(f.app.notices.length, 0, 'one desktop login: there was nothing to switch to');
});

test('keyflip_switch for the app alone tells the agent that the user has to run it', async function (t) {
  const f = fixture(t);
  const tool = TOOLS.find((x) => x.name === 'keyflip_switch');
  const out = await tool.run(f.ctx, { name: 'acct-a', surface: 'app', confirm: true }, {});
  assert.match(String(out.desktopRestart), /waiting for the user/);
  assert.match(String(out.desktopRestart), /keyflip acct-a --only app/);
});
