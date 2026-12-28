// Whose login the desktop app holds is told by the login itself: two people of one organization are told apart,
// and neither the dated list in the app's config nor an e-mail copied between accounts decides.
// Made-up accounts; the key of the fake token cache is random per run and no test reaches a real Keychain.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { roomThere, makeCtx } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as config from '../src/config.js';
import * as cli from '../src/cli.js';
import * as dr from '../src/desktoprestart.js';
import * as ledger from '../src/ledger.js';
import * as journal from '../src/kfagent/journal.js';
import * as profiles from '../src/profiles.js';
import * as switchfacts from '../src/switchfacts.js';

delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;
delete process.env.KEYFLIP_TEST_CLAUDE;

const TEAM = 'dddddddd-1111-4111-8111-111111111111';
// a1 and a2 are two people of one organization; b and c each have their own.
const PEOPLE = {
  a1: { org: TEAM, account: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  a2: { org: TEAM, account: '22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  b: { org: 'bbbbbbbb-2222-4222-8222-222222222222', account: '33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  c: { org: 'cccccccc-3333-4333-8333-333333333333', account: '44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
};
const KEY = crypto.randomUUID();
const mail = (n) => n + '@example.test';

function encryptV10(text) {
  const key = crypto.pbkdf2Sync(KEY, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]).toString('base64');
}
// A token cache as the app writes it. claims: what it says besides the organization ('account', 'email').
function tokenOf(name, claims) {
  const p = PEOPLE[name];
  const body = { org: p.org };
  if (claims.includes('account')) body.account = p.account;
  if (claims.includes('email')) body.email = mail(name);
  return encryptV10(JSON.stringify(body));
}

// opts.live: who the app is signed in to. opts.listed: the newest account of the app's dated list.
// opts.claims: what the tokens say. opts.saved: the saved accounts. opts.locked: the key cannot be read.
function setup(t, opts) {
  const claims = opts.claims || ['account'];
  const saved = opts.saved || ['a1', 'a2', 'b', 'c'];
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  ctx.safeStoragePassword = opts.locked ? null : KEY;
  const configFile = path.join(ctx.appDataDir, 'config.json');
  const live = tokenOf(opts.live, claims);
  const cookies = 'sessionKey EXAMPLE-LIVE-' + opts.live;
  const cfg = { 'oauth:tokenCacheV2': live };
  Object.keys(PEOPLE).forEach(function (n) {
    cfg['dxt:allowlistLastUpdated:' + PEOPLE[n].org] = '2026-07-01T00:00:00.000Z';
    fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', PEOPLE[n].account, PEOPLE[n].org), {
      recursive: true,
    });
  });
  cfg['dxt:allowlistLastUpdated:' + PEOPLE[opts.listed || opts.live].org] = '2026-07-02T00:00:00.000Z';
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), cookies);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  const tokens = {};
  saved.forEach(function (n) {
    const oauthAccount = { organizationUuid: PEOPLE[n].org, emailAddress: mail(n) };
    if (!opts.noIds) oauthAccount.accountUuid = PEOPLE[n].account;
    profiles.write(ctx.configDir, { name: n, email: mail(n), oauthAccount: oauthAccount });
    tokens[n] = tokenOf(n, claims);
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': tokens[n] }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'sessionKey EXAMPLE-SAVED-' + n);
  });
  const log = [];
  let running = true;
  return {
    ctx: ctx,
    log: log,
    live: live,
    deps: {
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
      notify: async () => {},
      sessions: () => [],
      gate: false,
      ui: null,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
      tickMs: 1,
      turnWaitSeconds: 0,
      slackSeconds: 0,
      sleep: async () => {},
    },
    // Which token the app holds now: 'live' (the first one) or the name of the saved account it came from.
    appOn: function () {
      const now = JSON.parse(fs.readFileSync(configFile, 'utf8'))['oauth:tokenCacheV2'];
      return now === live ? 'live' : Object.keys(tokens).find((n) => tokens[n] === now) || null;
    },
    // The saved accounts whose stored desktop login changed.
    changed: () =>
      saved.filter(function (n) {
        const jar = fs.readFileSync(appauth.profileCookiesPath(ctx, n), 'utf8');
        return jar !== 'sessionKey EXAMPLE-SAVED-' + n;
      }),
  };
}

const lastFlow = (s) => journal.listAll(s.ctx).slice(-1)[0];

for (const claims of [['account'], ['email'], ['account', 'email']])
  test(
    'two people of one organization: the login is saved to the one who holds it (' + claims + ')',
    async function (t) {
      const s = setup(t, { live: 'a2', claims: claims, noIds: !claims.includes('account') });
      const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
      assert.strictEqual(r.state, 'restarted', r.reason);
      assert.deepStrictEqual(s.changed(), ['a2']);
      assert.strictEqual(s.appOn(), 'c');
    },
  );

test('two people of one organization, and the login names neither: the app is not switched', async function (t) {
  const s = setup(t, { live: 'a2', claims: [], noIds: true });
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.strictEqual(r.state, 'apply-failed');
  assert.match(r.reason, /several saved accounts/);
  assert.deepStrictEqual([s.changed(), s.log, s.appOn()], [[], [], 'live']);
});

test('a login of an unsaved colleague is not written over the saved one', async function (t) {
  for (const claims of [['account'], ['email']]) {
    const s = setup(t, { live: 'a2', claims: claims, saved: ['a1', 'c'], noIds: claims[0] === 'email' });
    const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
    assert.strictEqual(r.state, 'restarted', r.reason);
    assert.deepStrictEqual(s.changed(), [], claims[0]);
  }
});

test('an e-mail found in a copied record does not choose between two people', function (t) {
  const s = setup(t, { live: 'a2', claims: ['account'] });
  // Session sharing copies records between account folders: a2's folder holds one with a1's address.
  fs.writeFileSync(
    path.join(s.ctx.appDataDir, 'claude-code-sessions', PEOPLE.a2.account, TEAM, 'local_x.json'),
    JSON.stringify({ emailAddress: mail('a1') }),
  );
  assert.strictEqual(appauth.detectAppAccount(s.ctx).email, mail('a1'), 'the setting: the hint names the other one');
  assert.strictEqual(dr.desktopAccountNow(s.ctx), 'a2');
});

test('a switch between two people of one organization goes through and is confirmed', async function (t) {
  const s = setup(t, { live: 'a1' });
  const r = await dr.switchViaAgent(s.ctx, 'a2', s.deps);
  assert.strictEqual(r.state, 'restarted', r.reason);
  assert.deepStrictEqual(s.log, ['quit', 'open'], 'no second restart back');
  assert.strictEqual(s.appOn(), 'a2');
  assert.strictEqual(lastFlow(s).result, 'completed');
  assert.deepStrictEqual(s.changed(), ['a1']);
});

test('the list says a while the app is on b: a switch to a is really made', async function (t) {
  const s = setup(t, { live: 'b', listed: 'a1', saved: ['a1', 'b', 'c'] });
  const r = await dr.switchViaAgent(s.ctx, 'a1', s.deps);
  assert.strictEqual(r.state, 'restarted', r.reason);
  assert.deepStrictEqual(s.log, ['quit', 'open']);
  assert.strictEqual(s.appOn(), 'a1');
  assert.deepStrictEqual(s.changed(), ['b']);
});

test('the list is late after the switch: the app stays on the target', async function (t) {
  const s = setup(t, { live: 'b', listed: 'a1', saved: ['a1', 'b', 'c'] });
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.strictEqual(r.state, 'restarted', r.reason);
  assert.strictEqual(s.appOn(), 'c');
  assert.deepStrictEqual(s.log, ['quit', 'open'], 'no rollback');
  assert.strictEqual(lastFlow(s).previous, 'b');
});

test('a login that opens on another account goes back to the one before it, not to the listed one', async function (t) {
  const s = setup(t, { live: 'b', listed: 'a1', saved: ['a1', 'b', 'c'] });
  // The saved login of c is in fact a1's.
  fs.writeFileSync(
    appauth.profilePath(s.ctx, 'c'),
    JSON.stringify({ 'oauth:tokenCacheV2': tokenOf('a1', ['account']) }),
  );
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.notStrictEqual(r.state, 'restarted');
  assert.strictEqual(lastFlow(s).result, 'rolled-back');
  assert.strictEqual(dr.desktopAccountNow(s.ctx), 'b');
});

test('a login that cannot be read after the restart is reported as unverified', async function (t) {
  const s = setup(t, { live: 'b', listed: 'a1', saved: ['a1', 'b', 'c'] });
  const open = s.deps.open;
  s.deps.open = function () {
    open();
    s.ctx.safeStoragePassword = null; // the keychain locks meanwhile
  };
  const r = await dr.switchViaAgent(s.ctx, 'c', s.deps);
  assert.strictEqual(r.state, 'unverified');
  assert.deepStrictEqual([s.appOn(), s.log], ['c', ['quit', 'open']], 'nothing is put back on a guess');
});

test('a new account saved from a login that could not be read gets no identity from the list', function (t) {
  const s = setup(t, { live: 'b', listed: 'a1', saved: [], locked: true });
  fs.writeFileSync(
    path.join(s.ctx.appDataDir, 'claude-code-sessions', PEOPLE.a1.account, TEAM, 'local_x.json'),
    JSON.stringify({ emailAddress: mail('a1') }),
  );
  assert.strictEqual(appauth.detectAppAccount(s.ctx).email, mail('a1'), 'the setting: the list leads to a1');
  const r = cli.captureApp(s.ctx, 'fresh', {});
  assert.deepStrictEqual([r.ok, r.email], [true, null]);
  const saved = profiles.read(s.ctx.configDir, 'fresh');
  assert.strictEqual(saved.email, '');
  assert.deepStrictEqual(saved.oauthAccount, {});
});

test('a login that carries two saved accounts of one organization belongs to neither; two profiles of one do', function (t) {
  const w = setup(t, { live: 'a1' });
  const det = (names, email) => ({
    org: TEAM,
    tokenUuids: names.map((n) => PEOPLE[n].account),
    accountSource: 'token',
    email: email || null,
    emailSource: email ? 'token' : null,
  });
  assert.strictEqual(appauth.ownerOfLogin(w.ctx, det(['a2'])), 'a2');
  assert.strictEqual(appauth.ownerOfLogin(w.ctx, det(['a1', 'a2'])), null);
  profiles.write(w.ctx.configDir, {
    name: 'a0',
    email: 'other@example.test',
    oauthAccount: { organizationUuid: TEAM, accountUuid: PEOPLE.a1.account },
  });
  assert.strictEqual(appauth.ownerOfLogin(w.ctx, det(['a1'], mail('a1'))), 'a1', 'the e-mail of the token decides');
  assert.strictEqual(appauth.ownerOfLogin(w.ctx, det(['a1'])), 'a0', 'one person under two names');
});

test('a login that could not be read is named by its organization only when one saved account has it', async function (t) {
  const team = setup(t, { live: 'a1', locked: true });
  assert.strictEqual(appauth.activeProfileName(team.ctx), null);
  assert.strictEqual(switchfacts.appActiveProfile(team.ctx), null, 'several fit: nobody may act on it');
  const alone = setup(t, { live: 'b', locked: true });
  assert.strictEqual(appauth.activeProfileName(alone.ctx), 'b');
  assert.strictEqual(switchfacts.appActiveProfile(alone.ctx), 'b');
  const unsaved = setup(t, { live: 'b', saved: ['a1', 'c'], locked: true });
  assert.strictEqual(switchfacts.appActiveProfile(unsaved.ctx), '');
  const read = setup(t, { live: 'a2' });
  assert.strictEqual(switchfacts.appActiveProfile(read.ctx), 'a2', 'a login that was read says whose it is');
});

test('canReadSafeStorage: a key set on the context is the whole answer, also when it is null', function () {
  const env = process.env;
  process.env = Object.assign({}, env, { KEYFLIP_SAFE_STORAGE_PW: 'FAKE-' + KEY });
  try {
    assert.strictEqual(appauth.canReadSafeStorage({ platform: 'darwin' }), true);
    assert.strictEqual(appauth.canReadSafeStorage({ platform: 'darwin', safeStoragePassword: null }), false);
    assert.strictEqual(appauth.canReadSafeStorage({ platform: 'darwin', safeStoragePassword: KEY }), true);
  } finally {
    process.env = env;
  }
});

// One background pass that wants the app on c, with the app open or closed.
async function backgroundPass(s, over) {
  dr.request(s.ctx, { kind: 'account', target: 'c', reason: 'autoswitch' }, { nowMs: 1000 });
  return await dr.processPending(
    s.ctx,
    Object.assign({}, s.deps, { nowMs: 2000, enabled: true, usageFor: roomThere }, over),
  );
}

test('a background switch does not take away a login keyflip has not saved; one by hand may', async function (t) {
  for (const agent of [false, true])
    for (const open of [true, false]) {
      const s = setup(t, { live: 'b', saved: ['a1', 'c'] });
      if (agent) config.set(s.ctx, 'desktop.agent', true);
      const told = [];
      const over = { notify: async (_event, text) => told.push(text) };
      if (!open) over.isRunning = () => false;
      const r = await backgroundPass(s, over);
      const at = 'agent ' + agent + ', open ' + open;
      assert.strictEqual(r.state, 'apply-failed', at);
      assert.match(r.reason, /has not saved.*keyflip add <new name> --app.*keyflip c --only app/, at);
      assert.deepStrictEqual([s.log, s.appOn(), s.changed(), told.length], [[], 'live', [], 1], at);
      assert.strictEqual((await dr.switchViaAgent(s.ctx, 'c', s.deps)).state, 'restarted', at);
      assert.strictEqual(s.appOn(), 'c', at);
    }
});

test('a signed-out app has no login to keep, so a background switch goes on', async function (t) {
  const s = setup(t, { live: 'b', saved: ['a1', 'c'] });
  fs.writeFileSync(appauth.cookiesPath(s.ctx), 'no session here');
  assert.strictEqual((await backgroundPass(s, { isRunning: () => false })).state, 'applied');
  assert.strictEqual(s.appOn(), 'c');
});

test('a login that cannot be written to its account is not replaced', function (t) {
  const s = setup(t, { live: 'b' });
  // A folder where the saved copy belongs: the write fails as it does on a full disk.
  const saved = appauth.profilePath(s.ctx, 'b');
  fs.rmSync(saved);
  fs.mkdirSync(path.join(saved, 'x'), { recursive: true });
  for (const opts of [{}, { allowKeychainPrompt: true }]) {
    const r = dr.KINDS.account(s.ctx, 'c', opts);
    assert.deepStrictEqual([r.ok, r.outgoingUnsaved], [false, true]);
    assert.match(r.reason, /could not be saved to 'b' \(.*E\w+\)/);
    assert.strictEqual(s.appOn(), 'live');
  }
  assert.strictEqual(dr.KINDS.account(s.ctx, 'c', { rollback: true }).ok, true, 'putting a login back goes on');
});

test('a login that cannot be written after the app was quit: reopened, recorded as refused, told once', async function (t) {
  for (const agent of [false, true]) {
    const s = setup(t, { live: 'b' });
    if (agent) config.set(s.ctx, 'desktop.agent', true);
    const file = appauth.profilePath(s.ctx, 'b');
    fs.rmSync(file);
    fs.mkdirSync(path.join(file, 'x'), { recursive: true });
    const told = [];
    const over = {
      notify: async (_event, text) => told.push(text) && { ok: true },
      detector: { name: 'fake', check: () => ({ busy: false, reason: 'idle' }) },
    };
    for (let i = 0; i < 2; i++) {
      const r = await backgroundPass(s, over);
      assert.strictEqual(r.state, 'apply-failed', 'agent ' + agent);
      assert.match(r.reason, i ? /could not be saved when Claude was closed.*--only app/ : /could not be saved to 'b'/);
    }
    // The second pass does not close Claude for the same answer; hours later one tries again.
    assert.deepStrictEqual([s.log, s.appOn()], [['quit', 'open'], 'live'], 'agent ' + agent);
    assert.strictEqual(told.filter((x) => /could not be saved to 'b'/.test(x)).length, 1, 'agent ' + agent);
    const fails = ledger.query(s.ctx, {}).filter((e) => e.kind === 'switch.fail');
    assert.deepStrictEqual(
      fails.map((e) => e.result),
      ['refused', 'refused'],
      'agent ' + agent,
    );
    assert.strictEqual(dr.readPending(s.ctx), null);
    s.log.length = 0;
    await backgroundPass(s, Object.assign({}, over, { nowMs: 2000 + 6 * 3600000 }));
    assert.ok(s.log.includes('quit'), 'agent ' + agent);
  }
});
