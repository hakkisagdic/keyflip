import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as profiles from '../src/profiles.js';
import * as core from '../src/core.js';
import * as schedule from '../src/schedule.js';
import * as secretpolicy from '../src/secretpolicy.js';
import * as proxyroutes from '../src/proxyroutes.js';
import * as profanity from '../src/profanity.js';
import { tmpdir, makeCtx, writeClaude } from './helpers.js';

test('write/read/exists/email round-trip', function () {
  const dir = tmpdir();
  assert.strictEqual(profiles.exists(dir, 'alice'), false);
  profiles.write(dir, {
    name: 'alice',
    email: 'alice@example.com',
    userID: 'u1',
    oauthAccount: { emailAddress: 'alice@example.com' },
    savedAt: 't',
  });
  assert.strictEqual(profiles.exists(dir, 'alice'), true);
  const m = profiles.read(dir, 'alice');
  assert.strictEqual(m.email, 'alice@example.com');
  assert.strictEqual(profiles.email(dir, 'alice'), 'alice@example.com');
});

test('list returns sorted names and ignores non-json files', function () {
  const dir = tmpdir();
  profiles.write(dir, { name: 'bravo', email: 'b@x.com' });
  profiles.write(dir, { name: 'alpha', email: 'a@x.com' });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me');
  assert.deepStrictEqual(profiles.list(dir), ['alpha', 'bravo']);
});

test('remove deletes the metadata file', function () {
  const dir = tmpdir();
  profiles.write(dir, { name: 'gone', email: 'g@x.com' });
  profiles.remove(dir, 'gone');
  assert.strictEqual(profiles.exists(dir, 'gone'), false);
});

test('read/list are safe on a missing directory', function () {
  const dir = path.join(tmpdir(), 'does-not-exist');
  assert.deepStrictEqual(profiles.list(dir), []);
  assert.strictEqual(profiles.read(dir, 'x'), null);
});

test('metadata files are written with 0600 permissions (non-Windows)', function (t) {
  if (process.platform === 'win32') return t.skip('POSIX permissions not applicable on Windows');
  const dir = tmpdir();
  profiles.write(dir, { name: 'secret', email: 's@x.com' });
  const mode = fs.statSync(profiles.metaPath(dir, 'secret')).mode & 0o777;
  assert.strictEqual(mode, 0o600);
});

test('isValidName rejects reserved, traversal, and flag-like names', function () {
  ['alice', 'a.b_c-1', 'Bob2'].forEach(function (n) {
    assert.strictEqual(profiles.isValidName(n), true, n);
  });
  ['__proto__', 'prototype', 'constructor', '..', '.hidden', '-y', '--force', '', 'a/b', 'a b'].forEach(function (n) {
    assert.strictEqual(profiles.isValidName(n), false, n);
  });
});

test('isValidName matches reserved names and files case-insensitively', function () {
  [
    'Config',
    'FLEET',
    'Vault',
    'Constructor',
    '__PROTO__',
    '__Proto__',
    'Prototype',
    'PROTOTYPE',
    'CONSTRUCTOR',
  ].forEach(function (n) {
    assert.strictEqual(profiles.isValidName(n), false, n);
  });
  ['config', 'vault'].forEach(function (n) {
    assert.strictEqual(profiles.isValidName(n), false, n);
  });
  ['alice', 'Bob2', 'a.b_c-1'].forEach(function (n) {
    assert.strictEqual(profiles.isValidName(n), true, n);
  });
  profiles.RESERVED_FILES.forEach(function (n) {
    assert.strictEqual(profiles.isValidName(n.toUpperCase()), false, n.toUpperCase());
    const mixed = n[0].toUpperCase() + n.slice(1);
    assert.strictEqual(profiles.isValidName(mixed), false, mixed);
  });
});

// The phantom-account bug. `list()` decides "is this an account?" by looking at every top-level
// <configDir>/*.json and subtracting RESERVED_FILES — so any NEW state file written straight into
// configDir is an account until someone remembers to add its name here. Found live: `refresh-schedule`
// (the #36 receipt) appeared as an account in `keyflip list`, the interactive menu and every count.
// The fix is not the three entries, it is this test: the names come from the modules that WRITE them,
// so the drift is caught in the same commit that would have introduced it.
test('a top-level state file is never listed as an account', function () {
  const dir = tmpdir();
  profiles.write(dir, { name: 'alice', email: 'a@x.com' });
  const stateFiles = Object.keys(schedule.JOBS)
    .map(function (k) {
      return schedule.JOBS[k].record;
    })
    .concat([
      secretpolicy.FILE_NAME,
      'refresh-metrics.json',
      'expired-captures.json',
      // proxy-routes.json is user-authored routing config; it lives at the top
      // level so it must be reserved or it shows up as an account (#4).
      proxyroutes.FILE_NAME,
      profanity.FILE_NAME,
      // the panel cache/snapshot, the run-to-limit state and the usage-source cache once showed as accounts
      'codexbar-usage.json',
      'usage-panel.json',
      'limit-watch.json',
      'usage-sources.json',
      'toolswitch-state.json',
      'tool-usage.json',
    ]);
  stateFiles.forEach(function (n) {
    fs.writeFileSync(path.join(dir, n), JSON.stringify({ installedAt: 'now', job: 'nightly' }), { mode: 0o600 });
  });
  assert.deepStrictEqual(profiles.list(dir), ['alice'], 'the receipts exist on disk but are not accounts');
  assert.strictEqual(fs.existsSync(path.join(dir, schedule.REFRESH_RECORD_NAME)), true, 'and nothing was deleted');

  // Every reserved name, dressed up as an account, stays invisible — and a name that is reserved but
  // missing from the list is what would put a fake account in front of a user.
  profiles.RESERVED_FILES.forEach(function (n) {
    fs.writeFileSync(path.join(dir, n + '.json'), JSON.stringify({ email: 'ghost@x.com', userID: 'x' }), {
      mode: 0o600,
    });
  });
  assert.deepStrictEqual(profiles.list(dir), ['alice'], profiles.list(dir).join(','));
  assert.ok(profiles.RESERVED_FILES.indexOf('secrets-policy') !== -1, 'the #44 policy is reserved');
  assert.ok(profiles.RESERVED_FILES.indexOf('refresh-schedule') !== -1, 'and so is the #36 receipt');

  // An account may not be NAMED after state, either: import/switch paths use isValidName.
  assert.strictEqual(profiles.isValidName('vault'), false, 'a reserved name is not a legal account name');
});

test('isEnabled and setEnabled toggle profile enabled state without deleting credentials', function () {
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'alice@example.com', accountUuid: 'uuid-1' }, userID: 'u1' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TOK-1' } }));
  core.addCurrent(ctx, 'alice');

  assert.strictEqual(profiles.isEnabled(ctx.configDir, 'alice'), true);
  core.setProfileEnabled(ctx, 'alice', false);
  assert.strictEqual(profiles.isEnabled(ctx.configDir, 'alice'), false);
  const listed = core.listProfiles(ctx);
  assert.strictEqual(listed[0].enabled, false);
  assert.ok(ctx.store.getProfile('alice'), 'stored credential remains intact when disabled');

  // Refreshing the profile preserves enabled:false
  core.saveAs(ctx, 'alice');
  assert.strictEqual(profiles.isEnabled(ctx.configDir, 'alice'), false);

  core.setProfileEnabled(ctx, 'alice', true);
  assert.strictEqual(profiles.isEnabled(ctx.configDir, 'alice'), true);
});

test('duplicateOf detects profiles sharing the same accountUuid or email', function () {
  const dir = tmpdir();
  profiles.write(dir, {
    name: 'primary',
    email: 'same@example.com',
    oauthAccount: { emailAddress: 'same@example.com', accountUuid: 'acc-123' },
  });
  profiles.write(dir, {
    name: 'secondary',
    email: 'alias@example.com',
    oauthAccount: { emailAddress: 'alias@example.com', accountUuid: 'acc-123' },
  });
  profiles.write(dir, {
    name: 'tertiary',
    email: 'same@example.com',
    oauthAccount: { emailAddress: 'same@example.com', accountUuid: 'acc-999' },
  });

  assert.strictEqual(profiles.duplicateOf(dir, 'primary'), null);
  assert.strictEqual(profiles.duplicateOf(dir, 'secondary'), 'primary');
  assert.strictEqual(profiles.duplicateOf(dir, 'tertiary'), 'primary');
});

test('removeProfile records a non-secret tombstone and addCurrent reuses name + tier on re-add', function () {
  const ctx = makeCtx();
  writeClaude(ctx, {
    oauthAccount: { emailAddress: 'returning@example.com', accountUuid: 'uuid-ret', organizationUuid: 'org-1' },
    userID: 'u-ret',
  });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'SECRET-TOK-RET' } }));
  core.addCurrent(ctx, 'custom-work-name');
  const m = profiles.read(ctx.configDir, 'custom-work-name');
  m.tier = 'max20x';
  profiles.write(ctx.configDir, m);

  core.removeProfile(ctx, 'custom-work-name');
  assert.strictEqual(profiles.exists(ctx.configDir, 'custom-work-name'), false);
  assert.deepStrictEqual(profiles.list(ctx.configDir), [], 'tombstone file is hidden from profiles.list');

  const tombs = profiles.listTombstones(ctx.configDir);
  assert.strictEqual(tombs.length, 1);
  assert.strictEqual(tombs[0].name, 'custom-work-name');
  assert.strictEqual(tombs[0].tier, 'max20x');
  assert.doesNotMatch(JSON.stringify(tombs), /SECRET-TOK-RET/, 'no secret in tombstones');

  // Re-adding the same account without specifying a name reuses 'custom-work-name' and restores tier
  const readded = core.addCurrent(ctx);
  assert.strictEqual(readded.name, 'custom-work-name');
  assert.strictEqual(readded.reusedTombstone, true);
  assert.strictEqual(profiles.read(ctx.configDir, 'custom-work-name').tier, 'max20x');
});
