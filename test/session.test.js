// Parallel session mode (`keyflip run`) + headless token import (`add --token`).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as session from '../src/session.js';
import * as core from '../src/core.js';
import * as profiles from '../src/profiles.js';
import * as accountdir from '../src/accountdir.js';
import * as capturekeep from '../src/capturekeep.js';
import * as orch from '../src/orchestrator.js';
import * as transfer from '../src/transfer.js';
import * as backup from '../src/backup.js';
import * as vcs from '../src/vcs.js';
import { makeCtx, writeClaude } from './helpers.js';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BLOB = JSON.stringify({ claudeAiOauth: { accessToken: 'AT', refreshToken: 'RT', expiresAt: 9999999999999 } });

function seeded() {
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'a@x.com' }, userID: 'u1' });
  ctx.store.setLive(BLOB);
  core.addCurrent(ctx); // -> 'a'
  return ctx;
}

test('prepareSession seeds credentials + minimal .claude.json in an isolated dir', function () {
  const ctx = seeded();
  const dir = session.prepareSession(ctx, 'a', { share: false });
  assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), BLOB);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  assert.strictEqual(cfg.hasCompletedOnboarding, true);
  assert.strictEqual(cfg.oauthAccount.emailAddress, 'a@x.com');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(path.join(dir, '.credentials.json')).mode & 0o777, 0o600);
  }
});

test('sharing mirrors ~/.claude items via manifest-tracked links and never clobbers', function (t) {
  if (process.platform === 'win32') return t.skip('symlink semantics differ on Windows');
  const ctx = seeded();
  const src = path.join(ctx.home, '.claude');
  fs.mkdirSync(path.join(src, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(src, 'settings.json'), '{"theme":"dark"}');
  fs.writeFileSync(path.join(src, 'CLAUDE.md'), 'my rules');

  const dir = session.prepareSession(ctx, 'a', { share: true });
  assert.ok(fs.lstatSync(path.join(dir, 'settings.json')).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), '{"theme":"dark"}');
  assert.ok(fs.lstatSync(path.join(dir, 'skills')).isSymbolicLink());

  // user's own file in the session dir must never be replaced
  fs.rmSync(path.join(dir, 'CLAUDE.md'), { force: true });
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'session-local rules');
  session.syncShared(ctx, dir, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'session-local rules');

  // --no-share removes ONLY manifest-created links, keeps user files
  session.syncShared(ctx, dir, false);
  assert.ok(!fs.existsSync(path.join(dir, 'settings.json')));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'session-local rules');
});

test('sessionEnv sets CLAUDE_CONFIG_DIR and scrubs auth-override vars', function () {
  const ctx = seeded();
  const base = { PATH: '/bin', ANTHROPIC_API_KEY: 'sk-x', CLAUDE_CODE_OAUTH_TOKEN: 't' };
  const se = session.sessionEnv(ctx, '/tmp/sess', base);
  assert.strictEqual(se.env.CLAUDE_CONFIG_DIR, '/tmp/sess');
  assert.strictEqual(se.env.ANTHROPIC_API_KEY, undefined);
  assert.strictEqual(se.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.deepStrictEqual(se.scrubbed.sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);
  assert.strictEqual(se.env.PATH, '/bin');
});

test('launchCommand builds isolated POSIX and PowerShell launch commands across surfaces', function () {
  const ctx = seeded();
  const claudeCmd = session.launchCommand(ctx, 'a', {
    surface: 'claude',
    args: ['--model', 'claude-sonnet-4-6'],
    envOverrides: { CUSTOM_FLAG: '1', EXTRA_SECRET: null },
  });
  assert.strictEqual(claudeCmd.configEnv, 'CLAUDE_CONFIG_DIR');
  assert.match(claudeCmd.posix, /unset ANTHROPIC_API_KEY.*EXTRA_SECRET;/);
  assert.match(claudeCmd.posix, /CLAUDE_CONFIG_DIR=/);
  assert.match(claudeCmd.posix, /CUSTOM_FLAG='1'/);
  assert.match(claudeCmd.posix, /claude$/);
  assert.match(claudeCmd.powershell, /Remove-Item Env:ANTHROPIC_API_KEY/);
  assert.match(claudeCmd.powershell, /\$env:CLAUDE_CONFIG_DIR=/);

  const codexCmd = session.launchCommand(ctx, 'work', { surface: 'codex' });
  assert.strictEqual(codexCmd.configEnv, 'CODEX_HOME');
  assert.match(codexCmd.posix, /unset OPENAI_API_KEY OPENAI_BASE_URL; CODEX_HOME=.*codex$/);

  const qwenCmd = session.launchCommand(ctx, 'work', { surface: 'qwen' });
  assert.strictEqual(qwenCmd.configEnv, 'QWEN_HOME');
  assert.match(qwenCmd.posix, /QWEN_HOME=.*qwen$/);

  const kimiCmd = session.launchCommand(ctx, 'work', { surface: 'kimi' });
  assert.strictEqual(kimiCmd.configEnv, 'KIMI_HOME');
  assert.match(kimiCmd.posix, /KIMI_HOME=.*kimi$/);

  const hermesCmd = session.launchCommand(ctx, 'work', { surface: 'hermes' });
  assert.strictEqual(hermesCmd.configEnv, 'HERMES_HOME');
  assert.match(hermesCmd.posix, /HERMES_HOME=.*hermes$/);

  const droidCmd = session.launchCommand(ctx, 'work', { surface: 'droid' });
  assert.strictEqual(droidCmd.configEnv, 'FACTORY_HOME');
  assert.match(droidCmd.posix, /FACTORY_HOME=.*droid$/);

  const ampCmd = session.launchCommand(ctx, 'work', { surface: 'amp' });
  assert.strictEqual(ampCmd.configEnv, 'AMP_HOME');
  assert.match(ampCmd.posix, /AMP_HOME=.*amp$/);

  const kiloCmd = session.launchCommand(ctx, 'work', { surface: 'kilocode' });
  assert.strictEqual(kiloCmd.configEnv, 'KILOCODE_HOME');
  assert.match(kiloCmd.posix, /KILOCODE_HOME=.*kilocode$/);
});

test('syncBack persists a rotated in-session token to the profile (and only then)', function () {
  const ctx = seeded();
  const dir = session.prepareSession(ctx, 'a', { share: false });
  assert.strictEqual(session.syncBack(ctx, 'a'), false); // unchanged
  const rotated = JSON.stringify({
    claudeAiOauth: { accessToken: 'AT2', refreshToken: 'RT2', expiresAt: 9999999999999 + 1 },
  });
  fs.writeFileSync(path.join(dir, '.credentials.json'), rotated);
  assert.strictEqual(session.syncBack(ctx, 'a'), true);
  assert.strictEqual(ctx.store.getProfile('a'), rotated);
  fs.writeFileSync(path.join(dir, '.credentials.json'), 'garbage');
  assert.strictEqual(session.syncBack(ctx, 'a'), false); // corrupt never persisted
  assert.strictEqual(ctx.store.getProfile('a'), rotated);
});

// ---- whose login a session holds when it ends ----
const HOUR = 3600 * 1000;
const NOW = Date.now();
const login = (n, hours) =>
  JSON.stringify({
    claudeAiOauth: { accessToken: 'AT-' + n, refreshToken: 'RT-' + n, expiresAt: NOW + (hours || 8) * HOUR },
  });
const oneYear = (n) =>
  JSON.stringify({
    claudeAiOauth: { accessToken: 'AT-' + n, expiresAt: NOW + 8760 * HOUR, scopes: ['user:inference'] },
  });
const who = (n) => ({ accountUuid: 'uuid-' + n, emailAddress: n + '@example.com' });
function withAccounts(names, overrides) {
  const ctx = makeCtx(overrides);
  names.forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, email: n + '@example.com', oauthAccount: who(n), tier: 'max' });
    ctx.store.setProfile(n, login(n));
  });
  return ctx;
}
// What `/login` or a renewal leaves in the session folder. `config`: the .claude.json (null: as it is).
function leave(dir, blob, config) {
  if (blob !== null) fs.writeFileSync(path.join(dir, '.credentials.json'), blob);
  if (config) fs.writeFileSync(path.join(dir, '.claude.json'), config);
}
const signedInAs = (n) => JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: who(n) });
const inFolder = (dir) => fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8');
const keptLogins = (ctx, n) =>
  capturekeep.list(ctx, n, 'cli').map((b) => ({
    blob: fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8'),
    unconfirmed: b.files.includes('unconfirmed.txt'),
  }));

test('a session signed in to another account does not become the saved login; the note says how to save it', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('other', 9), signedInAs('other'));
  const r = session.endSession(ctx, 'work');
  assert.strictEqual(ctx.store.getProfile('work'), login('work'));
  assert.strictEqual(inFolder(dir), login('other', 9), 'it stays where it is');
  assert.strictEqual(r.result, 'wrong-account');
  assert.match(r.note, /signed in to other@example\.com, not to 'work'/);
  assert.match(r.note, /keyflip add other --token '[^']+cli\.json' --email other@example\.com$/);
  assert.ok(!profiles.exists(ctx.configDir, 'other'), 'nothing is saved unasked');
  // The next session of `work` runs on its own login, and the other one is still there.
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(inFolder(dir), login('work'));
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: login('other', 9), unconfirmed: true }]);
});

test('a session signed in to another saved account leaves both saved logins and names that account', function () {
  const ctx = withAccounts(['work', 'home', 'other']);
  // Same e-mail in other letters, and no account id: still that account.
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('new', 9), JSON.stringify({ oauthAccount: { emailAddress: 'Home@Example.com' } }));
  const r = session.endSession(ctx, 'work');
  assert.strictEqual(r.result, 'wrong-account');
  assert.match(r.note, /'home' is saved already/);
  assert.match(r.note, /keyflip add home --token .* --force$/);
  ['work', 'home', 'other'].forEach((n) => assert.strictEqual(ctx.store.getProfile(n), login(n)));
});

test('a name that is taken by another account is not proposed, and an odd e-mail makes no command', function () {
  const ctx = withAccounts(['work', 'other']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('new', 9), JSON.stringify({ oauthAccount: { emailAddress: 'other@example.org' } }));
  assert.match(session.endSession(ctx, 'work').note, /keyflip add other-2 --token/);
  leave(dir, null, JSON.stringify({ oauthAccount: { emailAddress: "x'; echo@example.org" } }));
  const note = session.endSession(ctx, 'work').note;
  assert.match(note, /signed in to another account/);
  assert.doesNotMatch(note, /keyflip add|echo/);
});

test('on macOS the note asks for a sign-in: the file can be older than the login in the Keychain', function () {
  const ctx = withAccounts(['work'], { platform: 'darwin' });
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, null, signedInAs('other'));
  const note = session.endSession(ctx, 'work').note;
  assert.match(note, /keyflip login other --email other@example\.com$/);
  assert.doesNotMatch(note, /--token/);
});

test('a session that does not say who it is signed in to is not saved, and its login can be restored', function () {
  for (const config of ['{"hasCompletedOnboarding":true}', '{"oauthAccount":', '{"oauthAccount":{}}']) {
    const ctx = withAccounts(['work']);
    const dir = session.prepareSession(ctx, 'work', { share: false });
    leave(dir, null, config);
    assert.strictEqual(session.endSession(ctx, 'work').note, null, 'nothing changed: nothing to say');
    leave(dir, login('renewed', 9), config);
    const r = session.endSession(ctx, 'work');
    assert.strictEqual(r.result, 'unverified', config);
    assert.strictEqual(ctx.store.getProfile('work'), login('work'));
    assert.strictEqual(inFolder(dir), login('renewed', 9));
    const from = r.note.match(/keyflip restore-capture work --surface cli --from (\S+)$/);
    assert.ok(from, r.note);
    assert.strictEqual(capturekeep.restore(ctx, 'work', 'cli', { from: from[1] }).ok, true);
    assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
  }
});

test('a renewed login of the same account is saved back; an older one, or over an unreadable one, is not', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('renewed', 9), signedInAs('work'));
  assert.deepStrictEqual(session.endSession(ctx, 'work'), { result: 'saved', note: null, keepFailed: false });
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
  // `keyflip login work` in another terminal while the session ran.
  ctx.store.setProfile('work', login('newer', 20));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'known');
  leave(dir, login('older', 10), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved-is-newer');
  assert.strictEqual(ctx.store.getProfile('work'), login('newer', 20));
  leave(dir, login('renewed again', 30), null);
  const getProfile = ctx.store.getProfile;
  ctx.store.getProfile = () => {
    throw new Error('locked');
  };
  assert.strictEqual(session.endSession(ctx, 'work').result, 'error');
  ctx.store.getProfile = getProfile;
  assert.strictEqual(ctx.store.getProfile('work'), login('newer', 20));
});

test('a one-year token: a full sign-in to the same account replaces it, another account or an old login does not', function () {
  const ctx = withAccounts(['work']);
  ctx.store.setProfile('work', login('dead', -9));
  const dir = session.prepareSession(ctx, 'work', { share: false });
  ctx.store.setProfile('work', oneYear('work'));
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(ctx.store.getProfile('work'), oneYear('work'), 'the login left in the folder is the older one');
  assert.strictEqual(inFolder(dir), oneYear('work'));
  leave(dir, login('other'), signedInAs('other'));
  assert.strictEqual(session.syncBack(ctx, 'work'), false);
  assert.strictEqual(ctx.store.getProfile('work'), oneYear('work'));
  leave(dir, login('full'), signedInAs('work'));
  assert.strictEqual(session.syncBack(ctx, 'work'), true);
  assert.strictEqual(ctx.store.getProfile('work'), login('full'));
});

test('what a killed session left is taken care of before the next one writes over the folder', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('renewed', 9), null);
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9), 'the renewed login of the same account');
  assert.strictEqual(inFolder(dir), login('renewed', 9));

  leave(dir, login('other', 20), signedInAs('other'));
  fs.rmSync(path.join(ctx.configDir, 'capture-backups'), { recursive: true, force: true });
  fs.writeFileSync(path.join(ctx.configDir, 'capture-backups'), 'no folder'); // no copy can be made
  assert.throws(() => session.prepareSession(ctx, 'work', { share: false }), /could not be saved, so it was left/);
  assert.strictEqual(inFolder(dir), login('other', 20));
  fs.rmSync(path.join(ctx.configDir, 'capture-backups'));

  // The session that signed in to the other account still runs: its folder is not relabelled under it.
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => session.prepareSession(ctx, 'work', { share: false }), /signed in to another account; end that/);
  assert.strictEqual(inFolder(dir), login('other', 20));
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
});

test('an account saved without an identity does not take over the one that was signed in to its folder', function () {
  const ctx = withAccounts(['work']);
  profiles.write(ctx.configDir, { name: 'work', email: '' });
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('other', 9), signedInAs('other'));
  session.prepareSession(ctx, 'work', { share: false });
  assert.ok(!fs.readFileSync(path.join(dir, '.claude.json'), 'utf8').includes('other@example.com'));
  // Nobody can tell a renewal of `work` from a sign-in to an account that is not saved: it is used, and `work`'s is kept.
  assert.strictEqual(ctx.store.getProfile('work'), login('other', 9));
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: login('work'), unconfirmed: false }]);
});

test('an account saved without an identity keeps its renewals, and never takes the login of a saved account', function () {
  const ctx = withAccounts(['work', 'other']);
  profiles.write(ctx.configDir, { name: 'work', email: '' });
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('other', 9), signedInAs('other'));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'wrong-account');
  assert.strictEqual(ctx.store.getProfile('work'), login('work'));
  leave(dir, login('renewed', 9), '{}');
  assert.strictEqual(session.syncBack(ctx, 'work'), true);
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
  // With its e-mail only (an import, a shared account), that decides.
  profiles.write(ctx.configDir, { name: 'work', email: 'work@example.com', oauthAccount: {} });
  leave(dir, login('again', 10), signedInAs('work'));
  assert.strictEqual(session.syncBack(ctx, 'work'), true);
  leave(dir, login('third', 11), signedInAs('third'));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'wrong-account');
  assert.strictEqual(ctx.store.getProfile('work'), login('again', 10));
});

test('a login that is put back after a session stays: what the folder holds was dealt with once', function () {
  const cases = [
    // [what the account is known by, the login the session left]
    [{ name: 'work', email: '' }, signedInAs('other')],
    [{ name: 'work', email: 'work@example.com', oauthAccount: who('work') }, signedInAs('work')],
  ];
  for (const [meta, left] of cases)
    for (const ended of [true, false]) {
      const ctx = withAccounts(['work']);
      profiles.write(ctx.configDir, meta);
      const dir = session.prepareSession(ctx, 'work', { share: false });
      leave(dir, login('newer', 9), left);
      if (ended) assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
      else session.prepareSession(ctx, 'work', { share: false }); // the session was killed: the next start saves it
      assert.strictEqual(ctx.store.getProfile('work'), login('newer', 9));
      ctx.store.setProfile('work', login('work')); // the person puts the earlier one back
      session.prepareSession(ctx, 'work', { share: false });
      assert.strictEqual(ctx.store.getProfile('work'), login('work'));
      assert.strictEqual(inFolder(dir), login('work'));
      assert.strictEqual(session.endSession(ctx, 'work').result, 'same');
      // A login the session renews after that is saved again.
      leave(dir, login('renewed', 10), left);
      assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
      assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 10));
    }
});

test('a login that is put back while a session runs is not replaced by the one the session began with', function () {
  const ctx = withAccounts(['work']);
  ctx.store.setProfile('work', login('newer', 9));
  session.prepareSession(ctx, 'work', { share: false });
  ctx.store.setProfile('work', login('work'));
  session.endSession(ctx, 'work');
  assert.strictEqual(ctx.store.getProfile('work'), login('work'));
});

test('a killed session: a login it made from the saved one is saved, whatever is known of how long that one lasts', function () {
  const imported = JSON.stringify({ claudeAiOauth: { accessToken: 'AT-imported', refreshToken: 'RT-imported' } });
  for (const saved of [imported, oneYear('work')]) {
    const ctx = withAccounts(['work']);
    ctx.store.setProfile('work', saved);
    const dir = session.prepareSession(ctx, 'work', { share: false });
    leave(dir, login('renewed', 9), null);
    session.prepareSession(ctx, 'work', { share: false });
    assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
  }
});

test('a one-year token that is imported while a session runs is not replaced by that session', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  ctx.store.setProfile('work', oneYear('work'));
  leave(dir, login('renewed', 9), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved-is-newer');
  assert.strictEqual(ctx.store.getProfile('work'), oneYear('work'));
});

test('a login that is gone from the store is saved again from the folder', function () {
  const ctx = withAccounts(['work']);
  session.prepareSession(ctx, 'work', { share: false });
  ctx.store.delProfile('work');
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  assert.strictEqual(ctx.store.getProfile('work'), login('work'));
});

test('an account without an identity: no second session starts over one that is signed in to a saved account', function () {
  const ctx = withAccounts(['work', 'other']);
  profiles.write(ctx.configDir, { name: 'work', email: '' });
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('other', 9), signedInAs('other'));
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => session.prepareSession(ctx, 'work', { share: false }), /signed in to another account; end that/);
});

test('a killed session: what somebody saved since it began stays, and both logins are kept', function () {
  for (const back of [login('earlier', 5), login('work', 6)]) {
    const ctx = withAccounts(['work']);
    const dir = session.prepareSession(ctx, 'work', { share: false });
    leave(dir, login('renewed', 9), null);
    ctx.store.setProfile('work', back);
    session.prepareSession(ctx, 'work', { share: false });
    assert.strictEqual(ctx.store.getProfile('work'), back);
    assert.strictEqual(inFolder(dir), back);
    assert.ok(keptLogins(ctx, 'work').some((b) => b.blob === login('renewed', 9)));
  }
  // The same one-year token put back cannot be told from the one the session began with: it is kept.
  const ctx = withAccounts(['work']);
  ctx.store.setProfile('work', oneYear('work'));
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('full', 9), null);
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(ctx.store.getProfile('work'), login('full', 9));
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: oneYear('work'), unconfirmed: false }]);
});

test('a renewal is saved also when it ends no later, and when the end before it could not tell whose it was', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('renewed', 7), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  leave(dir, login('again', 6), '{"oauthAccount":');
  assert.strictEqual(session.endSession(ctx, 'work').result, 'unverified');
  leave(dir, null, signedInAs('work'));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  assert.strictEqual(ctx.store.getProfile('work'), login('again', 6));
});

test('a full login made over a one-year token is saved also when its access token has run out by the end', function () {
  const ctx = withAccounts(['work']);
  ctx.store.setProfile('work', oneYear('work'));
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('full', -1), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: oneYear('work'), unconfirmed: false }]);
});

test('a folder of an older keyflip: the saved login stays, and the one in the folder is kept', function () {
  for (const [saved, old] of [
    [login('work', 5), login('old', 9)],
    [login('work', 5), oneYear('old')],
  ]) {
    const ctx = withAccounts(['work']);
    const dir = session.prepareSession(ctx, 'work', { share: false });
    fs.rmSync(path.join(dir, '.keyflip-login'));
    leave(dir, old, null);
    ctx.store.setProfile('work', saved);
    session.prepareSession(ctx, 'work', { share: false });
    assert.strictEqual(ctx.store.getProfile('work'), saved);
    assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: old, unconfirmed: true }]);
  }
});

test('a renewal that loses to a login saved meanwhile is kept, and one that cannot be kept stops nothing but the next start', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  ctx.store.setProfile('work', login('elsewhere', 20));
  leave(dir, login('renewed', 9), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved-is-newer');
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: login('renewed', 9), unconfirmed: true }]);
  leave(dir, login('longer', 30), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  assert.ok(
    keptLogins(ctx, 'work').some((b) => b.blob === login('elsewhere', 20)),
    'the one it replaces is kept',
  );
  fs.rmSync(path.join(ctx.configDir, 'capture-backups'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'capture-backups'), 'no folder');
  ctx.store.setProfile('work', login('elsewhere again', 40));
  leave(dir, login('again', 10), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'error');
  assert.throws(() => session.prepareSession(ctx, 'work', { share: false }), /could not be saved, so it was left/);
  assert.strictEqual(inFolder(dir), login('again', 10));
});

test('a login that could not be saved is tried again', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('renewed', 9), null);
  const setProfile = ctx.store.setProfile;
  ctx.store.setProfile = () => {
    throw new Error('locked');
  };
  assert.strictEqual(session.endSession(ctx, 'work').result, 'error');
  ctx.store.setProfile = setProfile;
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
});

test('an old login in the folder does not replace an imported one that does not say how long it lasts', function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  const imported = JSON.stringify({ claudeAiOauth: { accessToken: 'AT-imported', refreshToken: 'RT-imported' } });
  ctx.store.setProfile('work', imported);
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(ctx.store.getProfile('work'), imported);
  assert.strictEqual(inFolder(dir), imported);
});

test('the note always ends, whatever the e-mail begins with, and is told also at the next start', function () {
  const ctx = withAccounts(['work', 'ali']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('new', 9), JSON.stringify({ oauthAccount: { emailAddress: '_ali@example.org' } }));
  assert.match(session.endSession(ctx, 'work').note, /keyflip add ali-2 --token/);
  leave(dir, null, JSON.stringify({ oauthAccount: { emailAddress: '___@example.org' } }));
  assert.match(session.endSession(ctx, 'work').note, /keyflip add account --token/);
  const told = [];
  leave(dir, login('newer', 10), null);
  session.prepareSession(ctx, 'work', { share: false, onNote: (n) => told.push(n) });
  assert.strictEqual(told.length, 1);
  leave(dir, login('newer', 10), JSON.stringify({ oauthAccount: { emailAddress: '___@example.org' } }));
  session.prepareSession(ctx, 'work', { share: false, onNote: (n) => told.push(n) });
  assert.strictEqual(told.length, 1, 'once');
});

test('a job does not run on a parallel session that was signed in to another account', async function () {
  const ctx = withAccounts(['work']);
  const dir = session.prepareSession(ctx, 'work', { share: false });
  const inUse = { inUseAccounts: () => ({ why: { work: 'a parallel session (keyflip run) is using it' } }) };
  assert.strictEqual((await accountdir.homeFor(ctx, 'work', inUse)).mode, 'session');
  leave(dir, login('other', 9), signedInAs('other'));
  const home = await accountdir.homeFor(ctx, 'work', inUse);
  assert.deepStrictEqual([home.mode, home.dir], ['own', accountdir.dirOf(ctx, 'work')]);
});

test('a queued job and a fan-out say it too when their session was signed in to another account', async function () {
  const ctx = withAccounts(['work']);
  const run = function (_bin, _args, _input, o) {
    leave(o.env.CLAUDE_CONFIG_DIR, login('other', 9), signedInAs('other'));
    return { code: 0, stdout: 'x' };
  };
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10 } }) });
  const done = await orch.runJob(ctx, orch.enqueue(ctx, { prompt: 'hi', cwd: ctx.home }), { run: run, fetch: fetch });
  assert.strictEqual(done.status, 'done', done.error);
  assert.match(done.note, /signed in to other@example\.com, not to 'work'/);
  const all = await orch.fanOut(ctx, 'hi', ['work'], { run: run, cwd: ctx.home });
  assert.match(all[0].note, /signed in to other@example\.com/);
  assert.strictEqual(ctx.store.getProfile('work'), login('work'));
});

// ---- spawned CLI: run + add --token guards ----
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
function mkhome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-run-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), BLOB);
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'a@x.com' }, userID: 'u1' }),
  );
  return home;
}
function run(home, args, extraEnv, input) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    input: input,
    env: Object.assign(
      {},
      process.env,
      {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'), // deterministic across OSes (Windows uses APPDATA otherwise)
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
      },
      extraEnv || {},
    ),
  });
}

test('run without -y refuses in a non-interactive shell (risk confirmation)', function () {
  const home = mkhome();
  run(home, ['add']);
  const r = run(home, ['run', 'a']);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /PARALLEL session/);
});

test('run -y launches with CLAUDE_CONFIG_DIR and syncs a rotated token back', function () {
  const home = mkhome();
  run(home, ['add']);
  // fake `claude`: prints its config dir and rotates the session credential
  const probe = path.join(home, 'probe.js');
  fs.writeFileSync(
    probe,
    [
      "const fs=require('fs'),path=require('path');",
      'const d=process.env.CLAUDE_CONFIG_DIR;',
      "console.log('CFGDIR='+d);",
      "fs.writeFileSync(path.join(d,'.credentials.json'), JSON.stringify({claudeAiOauth:{accessToken:'ROTATED',refreshToken:'R2',expiresAt:9999999999999+1}}));",
    ].join('\n'),
  );
  const r = run(home, ['run', 'a', '-y', '--', probe], { KEYFLIP_CLAUDE_BIN: process.execPath });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /CFGDIR=.*sessions/);
  assert.match(r.stdout, /token rotated — saved back/);
  // stored profile updated (file backend)
  const cred = fs.readFileSync(path.join(home, '.config', 'keyflip', 'creds', 'a.cred'), 'utf8');
  assert.match(cred, /ROTATED/);
});

// A login that `/login` made in the session, and then what brings older files back: `back` of an entry or a backup made
// before it (`older`: by a keyflip that still kept these files there).
const GOING_BACK = {
  backup: (ctx) => {
    const made = backup.create(ctx).name;
    return () => backup.restore(ctx, made);
  },
  'backup of an older keyflip': (ctx, dir) => {
    const made = backup.create(ctx).path;
    const into = path.join(made, path.relative(ctx.configDir, dir));
    fs.mkdirSync(into, { recursive: true });
    NOTES.forEach((n) => fs.existsSync(path.join(dir, n)) && fs.copyFileSync(path.join(dir, n), path.join(into, n)));
    return () => backup.restore(ctx, path.basename(made));
  },
  history: (ctx) => {
    vcs.autoCommit(ctx, 'before');
    const ref = vcs.log(ctx, 1)[0].ref;
    return () => assert.deepStrictEqual(vcs.restore(ctx, ref), { ok: true });
  },
  'history of an older keyflip': (ctx, dir) => {
    vcs.autoCommit(ctx, 'before');
    const git = (...args) =>
      _child_process.execFileSync('git', ['-C', ctx.configDir].concat(args), { encoding: 'utf8' });
    git('add', '-f', '--', ...NOTES.map((n) => path.join(dir, n)).filter((f) => fs.existsSync(f)));
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--no-gpg-sign', '-m', 'older');
    const ref = git('rev-parse', 'HEAD').trim();
    return () => assert.deepStrictEqual(vcs.restore(ctx, ref), { ok: true });
  },
  undo: (ctx, dir) => {
    vcs.autoCommit(ctx, 'before');
    return () => {
      fs.writeFileSync(path.join(ctx.configDir, 'something.json'), '{}');
      vcs.autoCommit(ctx, 'one more');
      const now = fs.readFileSync(path.join(dir, '.claude.json'), 'utf8');
      assert.strictEqual(vcs.undo(ctx).ok, true);
      assert.strictEqual(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'), now);
    };
  },
};
const NOTES = ['.claude.json', '.keyflip-login'];
for (const [what, how] of Object.entries(GOING_BACK))
  test('a session folder never gets the name of an older login back beside a newer one: ' + what, function (t) {
    const was = process.env.KEYFLIP_VCS;
    delete process.env.KEYFLIP_VCS;
    t.after(() => (was === undefined ? delete process.env.KEYFLIP_VCS : (process.env.KEYFLIP_VCS = was)));
    for (const ended of [true, false]) {
      const ctx = withAccounts(['work']);
      const saved = ctx.store.getProfile('work');
      const dir = session.prepareSession(ctx, 'work', { share: false });
      session.endSession(ctx, 'work');
      const back = how(ctx, dir);
      session.prepareSession(ctx, 'work', { share: false });
      leave(dir, login('other', 90), signedInAs('other'));
      if (ended) assert.strictEqual(session.endSession(ctx, 'work').result, 'wrong-account');
      back();
      assert.strictEqual(session.identityOf(dir).emailAddress, who('other').emailAddress);
      session.prepareSession(ctx, 'work', { share: false });
      assert.strictEqual(ctx.store.getProfile('work'), saved);
      assert.strictEqual(inFolder(dir), saved);
      assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: login('other', 90), unconfirmed: true }]);
    }
  });

test('a job folder never gets the name of an older login back beside a newer one', function () {
  const ctx = withAccounts(['work']);
  const dir = path.join(ctx.configDir, 'accounts', 'work', 'claude');
  fs.mkdirSync(dir, { recursive: true });
  leave(dir, login('work', 5), signedInAs('work'));
  const made = backup.create(ctx).name;
  leave(dir, login('other', 90), signedInAs('other'));
  backup.restore(ctx, made);
  assert.strictEqual(session.identityOf(dir).emailAddress, who('other').emailAddress);
});

test('a job: a login that somebody saved stays, and one that is replaced is kept', function () {
  const start = (saved) => {
    const ctx = withAccounts(['work']);
    ctx.store.setProfile('work', saved);
    return { ctx: ctx, dir: accountdir.prepare(ctx, 'work', {}).dir };
  };
  // a one-year token never goes back over a full login that somebody saved since, also in a folder without notes
  for (const notes of [true, false]) {
    const { ctx, dir } = start(oneYear('work'));
    if (!notes) fs.rmSync(path.join(dir, '.keyflip-login'));
    ctx.store.setProfile('work', login('fresh', 8));
    accountdir.syncBackAll(ctx, {});
    assert.strictEqual(ctx.store.getProfile('work'), login('fresh', 8));
    assert.strictEqual(keptLogins(ctx, 'work').length, notes ? 0 : 1);
  }
  // the login in the folder is the newest one: a spent or a damaged one that came back over it is replaced again
  for (const [back, copies] of [
    [login('spent', -1), [{ blob: login('spent', -1), unconfirmed: false }]],
    ['{"claudeAiOauth":{"acc', []],
  ]) {
    const { ctx } = start(login('work', 8));
    ctx.store.setProfile('work', back);
    accountdir.syncBackAll(ctx, {});
    assert.strictEqual(ctx.store.getProfile('work'), login('work', 8));
    assert.deepStrictEqual(keptLogins(ctx, 'work'), copies);
  }
  // a renewal is saved without a copy of the spent login; one that takes the place of another login is not
  const { ctx, dir } = start(login('work', 4));
  leave(dir, login('renewed', 8), null);
  accountdir.syncBackAll(ctx, {});
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 8));
  assert.deepStrictEqual(keptLogins(ctx, 'work'), []);
  ctx.store.setProfile('work', login('typed', 5));
  leave(dir, login('renewed again', 12), null);
  accountdir.syncBackAll(ctx, {});
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed again', 12));
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: login('typed', 5), unconfirmed: false }]);
});

test('an import over an account keeps the login it replaces, also while a session runs', function () {
  const ctx = withAccounts(['work']);
  const had = ctx.store.getProfile('work');
  session.prepareSession(ctx, 'work', { share: false });
  const older = {
    name: 'work',
    email: who('work').emailAddress,
    oauthAccount: who('work'),
    cliCredentials: login('o', 1),
  };
  transfer.applyImport(ctx, { format: transfer.FORMAT, version: transfer.VERSION, accounts: [older] }, { force: true });
  session.endSession(ctx, 'work');
  assert.strictEqual(ctx.store.getProfile('work'), login('o', 1));
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: had, unconfirmed: false }]);
});

test('an account saved with its e-mail only: a renewed login is saved', function () {
  const ctx = withAccounts(['work']);
  profiles.write(ctx.configDir, { name: 'work', email: who('work').emailAddress, oauthAccount: {} });
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('renewed', 9), null);
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
  // a label in the place of the e-mail names nobody
  profiles.write(ctx.configDir, { name: 'work', email: 'my work account', oauthAccount: {} });
  session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('once more', 12), signedInAs('work'));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
});

test('the same person in another organization: the login it takes the place of is kept', function () {
  const ctx = withAccounts(['work']);
  const meta = profiles.read(ctx.configDir, 'work');
  profiles.write(ctx.configDir, { ...meta, oauthAccount: { ...who('work'), organizationUuid: 'org-1' } });
  const had = ctx.store.getProfile('work');
  const dir = session.prepareSession(ctx, 'work', { share: false });
  leave(dir, login('two', 9), JSON.stringify({ oauthAccount: { ...who('work'), organizationUuid: 'org-2' } }));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  assert.deepStrictEqual(keptLogins(ctx, 'work'), [{ blob: had, unconfirmed: false }]);
});

test('a removed account keeps its record when another name of the same person is removed: its login goes', function () {
  const ctx = withAccounts(['work', 'job']);
  profiles.write(ctx.configDir, {
    ...profiles.read(ctx.configDir, 'job'),
    ...{ email: who('work').emailAddress, oauthAccount: who('work') },
  });
  const dir = session.prepareSession(ctx, 'work', { share: false });
  core.removeProfile(ctx, 'work');
  core.removeProfile(ctx, 'job');
  leave(dir, login('late', 9), signedInAs('work'));
  session.endSession(ctx, 'work');
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')));
});

test('an account that was taken away without being removed: the login in its folders stays', function () {
  const ctx = withAccounts(['work']);
  const ses = session.prepareSession(ctx, 'work', { share: false });
  const job = accountdir.prepare(ctx, 'work', {}).dir;
  fs.rmSync(path.join(ctx.configDir, 'work.json')); // as `undo` of the `add` does
  assert.ok(!profiles.exists(ctx.configDir, 'work'));
  leave(ses, login('renewed', 9), null);
  session.endSession(ctx, 'work');
  accountdir.syncBackAll(ctx, {});
  assert.strictEqual(inFolder(ses), login('renewed', 9));
  assert.ok(fs.existsSync(path.join(job, '.credentials.json')));
});

test('launch-cmd --prepare waits for the lock, saves what the last session left and says so', function () {
  const home = mkhome();
  run(home, ['add']);
  const cfg = path.join(home, '.config', 'keyflip');
  assert.strictEqual(run(home, ['launch-cmd', 'a', '--prepare']).status, 0);
  const dir = path.join(cfg, 'sessions', 'a');
  leave(dir, login('b', 9), JSON.stringify({ oauthAccount: { emailAddress: 'b@x.com' } }));
  const r = run(home, ['launch-cmd', 'a', '--prepare']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /CLAUDE_CONFIG_DIR=/);
  assert.doesNotMatch(r.stdout, /signed in to/, 'only the command goes to stdout');
  assert.match(r.stderr, /signed in to b@x\.com, not to 'a'/);
  // `keyflip undo` brings back what is versioned: whose login is in the folder, and what is known of it, stays as it is.
  assert.strictEqual(run(home, ['disable', 'a'], { KEYFLIP_VCS: '' }).status, 0);
  const kept = _child_process.spawnSync('git', ['-C', cfg, 'ls-files'], { encoding: 'utf8' }).stdout;
  assert.match(kept, /sessions\/a\/\.keyflip-shared\.json/);
  assert.doesNotMatch(kept, /\.keyflip-login|\.claude\.json/);
  assert.strictEqual(fs.readFileSync(path.join(cfg, 'creds', 'a.cred'), 'utf8'), BLOB);
});

test('run: `/login` to another account inside the session is told, and the command it names saves that login', function (t) {
  if (process.platform === 'darwin') return t.skip('on macOS the note names `keyflip login`');
  const home = mkhome();
  run(home, ['add']);
  const probe = path.join(home, 'probe.js');
  fs.writeFileSync(
    probe,
    [
      "const fs=require('fs'),path=require('path');",
      'const d=process.env.CLAUDE_CONFIG_DIR;',
      "fs.writeFileSync(path.join(d,'.credentials.json'), process.env.PROBE_BLOB);",
      "fs.writeFileSync(path.join(d,'.claude.json'), JSON.stringify({oauthAccount:{emailAddress:'b@x.com'}}));",
    ].join('\n'),
  );
  const cred = (n) => fs.readFileSync(path.join(home, '.config', 'keyflip', 'creds', n + '.cred'), 'utf8');
  const signIn = (n) =>
    run(home, ['run', 'a', '-y', '--', probe], { KEYFLIP_CLAUDE_BIN: process.execPath, PROBE_BLOB: login(n) });
  const command = (r) => {
    const m = r.stderr.match(/keyflip (add b --token) '([^']+)' (--email b@x\.com(?: --force)?)$/m);
    assert.ok(m, r.stderr);
    return m[1].split(' ').concat(m[2], m[3].split(' '));
  };
  const first = signIn('b1');
  assert.strictEqual(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /saved back/);
  assert.strictEqual(cred('a'), BLOB);
  assert.strictEqual(run(home, command(first).concat('--force')).status, 0);
  assert.strictEqual(cred('b'), login('b1'));

  // Again, now that `b` is saved: what is known of it stays, and so does a copy of the login that is replaced.
  const meta = path.join(home, '.config', 'keyflip', 'b.json');
  const b = { accountUuid: 'uuid-b', emailAddress: 'b@x.com' };
  const known = JSON.parse(fs.readFileSync(meta, 'utf8'));
  fs.writeFileSync(meta, JSON.stringify(Object.assign(known, { tier: 'max', oauthAccount: b })));
  const second = command(signIn('b2'));
  assert.strictEqual(second[second.length - 1], '--force');
  assert.strictEqual(cred('b'), login('b1'), 'not before the command');
  assert.strictEqual(run(home, second).status, 0);
  assert.strictEqual(cred('b'), login('b2'));
  const now = JSON.parse(fs.readFileSync(meta, 'utf8'));
  assert.deepStrictEqual([now.tier, now.oauthAccount], ['max', b]);
  const copies = path.join(home, '.config', 'keyflip', 'capture-backups', 'b', 'cli');
  assert.strictEqual(fs.readFileSync(path.join(copies, fs.readdirSync(copies)[0], 'cli.json'), 'utf8'), login('b1'));
});

test('add --token imports from a file with --force, refuses piped stdin without it', function () {
  const home = mkhome();
  const tokFile = path.join(home, 'tok.json');
  fs.writeFileSync(tokFile, JSON.stringify({ claudeAiOauth: { accessToken: 'IMPORTED' } }));
  const ok = run(home, ['add', 'imported', '--token', tokFile, '--force', '--email', 'imp@x.com']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(run(home, ['list']).stdout, /imp@x\.com/);

  const piped = run(
    home,
    ['add', 'other', '--token', '-'],
    {},
    JSON.stringify({ claudeAiOauth: { accessToken: 'X' } }),
  );
  assert.notStrictEqual(piped.status, 0);
  assert.match(piped.stderr, /--force/);

  const bad = run(home, ['add', 'bad', '--token', tokFile]); // no --force, non-TTY
  assert.notStrictEqual(bad.status, 0);

  const invalid = path.join(home, 'bad.json');
  fs.writeFileSync(invalid, '{"nope":1}');
  const inv = run(home, ['add', 'x', '--token', invalid, '--force']);
  assert.notStrictEqual(inv.status, 0);
  assert.match(inv.stderr, /claudeAiOauth\.accessToken/);
});
