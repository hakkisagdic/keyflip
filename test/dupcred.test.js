// Duplicate credentials (FAB-2435 follow-up): two saved accounts holding the SAME CLI token. A switch
// between them changes the label and nothing else, so keyflip compares token fingerprints (never the
// value), says "duplicate credential", refuses the switch to the copy, never makes a new copy when it
// preserves the outgoing login, and a fresh `login --long-lived` replaces a copied profile.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as core from '../src/core.js';
import * as dupcred from '../src/dupcred.js';
import * as pace from '../src/pace.js';
import * as login from '../src/login.js';
import * as profiles from '../src/profiles.js';
import * as ledger from '../src/ledger.js';
import { FileStore } from '../src/stores/index.js';
import { makeCtx, writeClaude, homeEnv } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

const NOW = Date.UTC(2026, 11, 4, 20, 0, 0);

function longLived(tok) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-' + tok + 'AbCdEf0123456789',
      refreshToken: null,
      expiresAt: Date.UTC(2027, 9, 18),
      scopes: ['user:inference'],
    },
  });
}

// yahoo owns token Y; freeskynet's saved login is a copy of Y (the state found on 4 Dec 2026).
function twinsCtx(opts) {
  const ctx = makeCtx();
  if (opts && opts.fileStore) {
    ctx.store = new FileStore({
      credsFilePath: ctx.credsFilePath,
      profileCredDir: path.join(ctx.configDir, 'creds'),
    });
  }
  ['yahoo', 'freeskynet', 'other'].forEach(function (n) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.com',
      oauthAccount: { emailAddress: n + '@example.com', accountUuid: 'u-' + n },
    });
  });
  ctx.store.setProfile('yahoo', longLived('Y'));
  ctx.store.setProfile('longlived__yahoo', longLived('Y')); // minted for yahoo
  ctx.store.setProfile('freeskynet', longLived('Y'));
  ctx.store.setProfile('other', longLived('O'));
  ctx.store.setLive(longLived('Y'));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'yahoo@example.com', accountUuid: 'u-yahoo' }, userID: 'x' });
  return ctx;
}

test('the copy is refused with "duplicate credential", the owner and an unrelated account are not', function () {
  const ctx = twinsCtx();
  const r = dupcred.refusals(ctx, { activeCli: 'yahoo' });
  assert.deepStrictEqual(Object.keys(r), ['freeskynet']);
  assert.strictEqual(r.freeskynet.owner, 'yahoo');
  assert.match(
    r.freeskynet.reason,
    /^duplicate credential: the saved CLI login of freeskynet is the same token as yahoo's/,
  );
  assert.match(r.freeskynet.reason, /keyflip login freeskynet --long-lived/);
  assert.strictEqual(dupcred.switchRefusal(ctx, 'yahoo', { activeCli: 'yahoo' }), null);
  assert.strictEqual(dupcred.switchRefusal(ctx, 'other', { activeCli: 'yahoo' }), null);
  assert.doesNotMatch(JSON.stringify(r), /sk-ant|AbCdEf/, 'no token value in the answer');
  assert.deepStrictEqual(dupcred.twinsOf(ctx, 'freeskynet'), ['yahoo']);
  assert.strictEqual(dupcred.fp('x').length, 16);
});

test('a CLI switch to the copy is refused before anything is written; to a real account it works', function () {
  const ctx = twinsCtx();
  ctx.store.setLive(longLived('O'));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'other@example.com', accountUuid: 'u-other' }, userID: 'x' });
  assert.throws(
    () => core.performSwitch(ctx, 'freeskynet'),
    (e) => e.code === 'EDUPCRED' && /duplicate credential/.test(e.message),
  );
  assert.strictEqual(ctx.store.getLive(), longLived('O'), 'live credential untouched');
  const ev = ledger.query(ctx).filter((e) => e.kind === 'switch.fail');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].result, 'refused-duplicate');
  assert.doesNotMatch(JSON.stringify(ev), /sk-ant/);
  core.performSwitch(ctx, 'yahoo');
  assert.strictEqual(ctx.store.getLive(), longLived('Y'));
});

test('the job picker never takes the copy: a job "on" it would spend the owner', async function () {
  const ctx = twinsCtx();
  const rows = await pace.readAccounts(ctx, {
    infos: {},
    nowMs: NOW,
    deadReason: () => null,
    duplicates: () => dupcred.refusals(ctx, { activeCli: 'yahoo' }),
  });
  const f = rows.find((r) => r.account === 'freeskynet');
  assert.strictEqual(f.runnable, false);
  assert.match(f.duplicate, /^freeskynet: duplicate credential/);
  assert.strictEqual(rows.find((r) => r.account === 'yahoo').runnable, true);
  const p = pace.pick(pace.compute(rows, { nowMs: NOW }), {}, { nowMs: NOW });
  assert.notStrictEqual(p.account, 'freeskynet');
});

test('preserving the outgoing login never copies a token another account already holds', function () {
  const ctx = makeCtx();
  ['yahoo', 'freeskynet'].forEach(function (n) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.com',
      oauthAccount: { emailAddress: n + '@example.com', accountUuid: 'u-' + n },
    });
  });
  ctx.store.setProfile('yahoo', longLived('Y'));
  ctx.store.setProfile('freeskynet', longLived('F'));
  // A mixed state: the label says freeskynet, the live token is yahoo's.
  ctx.store.setLive(longLived('Y'));
  writeClaude(ctx, {
    oauthAccount: { emailAddress: 'freeskynet@example.com', accountUuid: 'u-freeskynet' },
    userID: 'x',
  });
  core.saveAs(ctx, 'freeskynet', 'preserve');
  assert.strictEqual(ctx.store.getProfile('freeskynet'), longLived('F'), "freeskynet's own token is kept");
});

test('login --long-lived replaces a saved profile that is a copy of another account', async function () {
  const ctx = twinsCtx();
  const r = await login.performLongLived(ctx, {
    name: 'freeskynet',
    now: NOW,
    open: function () {},
    print: function () {},
    mint: async function () {
      return { blob: longLived('F'), email: 'freeskynet@example.com', expiresAt: Date.UTC(2027, 11, 4) };
    },
  });
  assert.strictEqual(r.replacedProfile, true);
  assert.strictEqual(ctx.store.getProfile('freeskynet'), longLived('F'));
  assert.deepStrictEqual(dupcred.refusals(ctx, { activeCli: 'yahoo' }), {});
});

test('the switch dry run is BLOCKED for a duplicate credential, and the desktop alone may still move', async function () {
  const switchplan = await import('../src/switchplan.js');
  const dup = "duplicate credential: the saved CLI login of freeskynet is the same token as yahoo's";
  const p = switchplan.build({ target: 'freeskynet', duplicate: dup }, {});
  assert.strictEqual(p.mode, 'refuse');
  assert.deepStrictEqual(p.writes, []);
  assert.match(p.blockers[0], /^duplicate credential/);
  assert.match(p.blockers[0], /keyflip freeskynet --only app/);
  const app = switchplan.build(
    { target: 'freeskynet', duplicate: dup, appCaptured: true },
    { surfaces: { cli: false, app: true, browser: false, only: true } },
  );
  assert.notStrictEqual(app.mode, 'refuse');
});

test('list --json names the credential owner in duplicateOf without overwriting profile-level duplicates', function () {
  const ctx = twinsCtx({ fileStore: true });
  profiles.write(ctx.configDir, {
    name: 'other-copy',
    email: 'other@example.com',
    oauthAccount: { emailAddress: 'other@example.com', accountUuid: 'u-other-copy' },
  });
  ctx.store.setProfile('other-copy', longLived('Y'));

  const r = spawnSync(process.execPath, [BIN, 'list', '--json'], {
    encoding: 'utf8',
    env: homeEnv(ctx.home),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const byName = Object.fromEntries(out.accounts.map((a) => [a.name, a]));
  assert.strictEqual(byName.freeskynet.duplicateOf, 'yahoo');
  assert.strictEqual(byName.yahoo.duplicateOf, null);
  assert.strictEqual(byName.other.duplicateOf, null);
  assert.strictEqual(byName['other-copy'].duplicateOf, 'other');
  assert.doesNotMatch(r.stdout, /sk-ant|AbCdEf/, 'no token value in list --json output');
});
