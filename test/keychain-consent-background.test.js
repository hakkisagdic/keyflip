// FAB-3890 round 5: a background pass without Keychain consent on macOS neither switches the agy login nor
// deletes the Keychain copy of an account directory.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as surfacesteps from '../src/surfacesteps.js';
import * as accountdir from '../src/accountdir.js';
import * as capturekeep from '../src/capturekeep.js';
import * as antigravity from '../src/antigravity.js';
import * as config from '../src/config.js';
import * as profiles from '../src/profiles.js';
import { makeCtx } from './helpers.js';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function withoutConsentEnv(fn) {
  return async function () {
    const prev = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    try {
      await fn();
    } finally {
      if (prev !== undefined) process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prev;
    }
  };
}

function ledgerText(ctx) {
  return fs
    .readdirSync(ctx.configDir, { recursive: true })
    .map((f) => path.join(ctx.configDir, String(f)))
    .filter((f) => /ledger/.test(f) && fs.statSync(f).isFile())
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('');
}

function agyCtx() {
  const ctx = makeCtx({ platform: 'darwin' });
  config.set(ctx, 'autoswitch.surfaces', 'antigravity');
  for (const slug of ['a', 'b']) {
    const dir = path.join(ctx.configDir, 'surfaces', 'antigravity', slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ slug: slug, email: slug + '@example.test' }));
  }
  const pending = path.join(ctx.configDir, 'surfaces', 'antigravity', 'pending.json');
  fs.writeFileSync(
    pending,
    JSON.stringify({ from: 'a', to: 'b', pool: 'gemini', requestedAt: '2026-01-01T11:00:00Z' }),
  );
  return { ctx: ctx, pending: pending };
}

test(
  'surface tick on darwin without consent: no security call, a keychain-skipped step, one notice, pending kept',
  withoutConsentEnv(async function () {
    const { ctx, pending } = agyCtx();
    assert.deepStrictEqual(
      antigravity
        .listCaptures(ctx)
        .map((c) => c.slug)
        .sort(),
      ['a', 'b'],
    );
    const before = fs.readFileSync(pending, 'utf8');
    const calls = [];
    const run = function (cmd, args) {
      calls.push(path.basename(String(cmd)) + ' ' + (args || []).join(' '));
      return { code: 1, stdout: '', stderr: '' };
    };
    ctx.run = run;
    const opts = { nowMs: NOW, run: run, runner: async (cmd, args) => run(cmd, args) };
    const out = await surfacesteps.onTick(ctx, opts);
    assert.strictEqual(out.event, 'keychain-skipped');
    assert.strictEqual(out.antigravity.to, 'b');
    assert.deepStrictEqual(
      calls.filter((c) => /^(security|kfkc)\b/.test(c)),
      [],
    );
    assert.strictEqual(fs.readFileSync(pending, 'utf8'), before);
    await surfacesteps.onTick(ctx, Object.assign({}, opts, { nowMs: NOW + 300e3 }));
    assert.strictEqual(ledgerText(ctx).split('keychain-skipped').length - 1, 1, 'one notice, not one per tick');
  }),
);

const blob = (tok, exp) => JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-' + tok, expiresAt: exp } });

function accountCtx() {
  const ctx = makeCtx({ platform: 'darwin' });
  profiles.write(ctx.configDir, { name: 'a', oauthAccount: { accountUuid: 'uuid-a', emailAddress: 'a@example.test' } });
  ctx.store.setProfile('a', blob('stored', NOW + 3600e3));
  return ctx;
}
// The directory's Keychain copy: expiry of the copy, or 'late' (no answer), or null (no item).
function copyRun(copy) {
  const calls = [];
  const run = function (_cmd, args) {
    calls.push(args[0]);
    if (args[0] !== 'find-generic-password') return { code: 0, stdout: '', stderr: '' };
    if (copy === null) return { code: 44, stdout: '', stderr: '' };
    if (!args.includes('-w')) return { code: 0, stdout: 'attributes\n', stderr: '' };
    return copy === 'late' ? { code: 1, stdout: '', timedOut: true } : { code: 0, stdout: blob('kc', copy) + '\n' };
  };
  return { run: run, deletes: () => calls.filter((c) => c === 'delete-generic-password').length };
}

test(
  'prepare and forget on darwin without consent never delete the Keychain copy',
  withoutConsentEnv(async function () {
    const ctx = accountCtx();
    const k = copyRun(NOW + 7200e3); // claude moved a NEWER login into the Keychain
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run }).wrote, true);
    accountdir.forget(ctx, 'a', { run: k.run });
    assert.strictEqual(k.deletes(), 0);
  }),
);

// Every file of the directory with its content, to show that nothing was written.
function filesOf(dir) {
  return fs
    .readdirSync(dir)
    .sort()
    .filter((f) => fs.statSync(path.join(dir, f)).isFile())
    .map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);
}
const identity = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')).oauthAccount;

test(
  'prepare on darwin stops at a directory of another account without consent, and replaces its login with consent',
  withoutConsentEnv(async function () {
    const ctx = accountCtx();
    const k = copyRun(NOW + 7200e3);
    const dir = accountdir.prepare(ctx, 'a', { run: k.run }).dir;
    const other = { accountUuid: 'uuid-b', emailAddress: 'b@example.test' };
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: other }));
    fs.writeFileSync(path.join(dir, '.credentials.json'), blob('other', NOW + 7200e3));
    const before = filesOf(dir);
    assert.throws(
      () => accountdir.prepare(ctx, 'a', { run: k.run }),
      (e) => e.code === 'KEYCHAIN_FOREIGN_LOGIN' && /KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1/.test(e.message),
    );
    assert.deepStrictEqual(filesOf(dir), before, 'nothing was written');
    assert.strictEqual(k.deletes(), 0);

    const refused = (_cmd, args) => ({ code: args[0] === 'delete-generic-password' ? 36 : 44, stdout: '' });
    assert.throws(
      () => accountdir.prepare(ctx, 'a', { run: refused, allowKeychainPrompt: true }),
      (e) => e.code === 'KEYCHAIN_FOREIGN_LOGIN',
      'a removal that is not confirmed stops it too',
    );
    assert.deepStrictEqual(filesOf(dir), before);

    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run, allowKeychainPrompt: true }).wrote, true);
    assert.strictEqual(k.deletes(), 1);
    assert.strictEqual(identity(dir).accountUuid, 'uuid-a');
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run }).dir, dir, 'the same account needs no consent');
  }),
);

test(
  'forget without consent marks the directory, and the next prepare needs consent once',
  withoutConsentEnv(async function () {
    const ctx = accountCtx();
    const k = copyRun(NOW + 7200e3);
    const dir = accountdir.prepare(ctx, 'a', { run: k.run }).dir;
    const stays = accountdir.forget(ctx, 'a', { run: k.run });
    assert.deepStrictEqual(
      stays.map((s) => s.path),
      [dir],
      'the copy that stays is named',
    );
    assert.strictEqual(k.deletes(), 0);
    assert.ok(!identity(dir));
    // the name now belongs to another account
    profiles.write(ctx.configDir, {
      name: 'a',
      oauthAccount: { accountUuid: 'uuid-c', emailAddress: 'c@example.test' },
    });
    const stops = () =>
      assert.throws(
        () => accountdir.prepare(ctx, 'a', { run: k.run }),
        (e) => e.code === 'KEYCHAIN_FOREIGN_LOGIN',
      );
    stops();
    stops(); // the mark outlives a refused prepare
    // the later expiry of the old copy does not count: the saved login is written
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run, allowKeychainPrompt: true }).wrote, true);
    assert.strictEqual(k.deletes(), 1);
    assert.strictEqual(identity(dir).accountUuid, 'uuid-c');
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run }).dir, dir, 'the mark is gone');
  }),
);

// The directory of 'a' after it lost its identity, with a newer login of somebody else in it.
function lostIdentity(ctx, k, damage) {
  const dir = accountdir.prepare(ctx, 'a', { run: k.run }).dir;
  damage(path.join(dir, '.claude.json'));
  fs.writeFileSync(path.join(dir, '.credentials.json'), blob('other', NOW + 7200e3));
  return dir;
}
const DAMAGES = {
  missing: (file) => fs.rmSync(file),
  damaged: (file) => fs.writeFileSync(file, '{"oauthAccount": {'),
  'without an account': (file) => fs.writeFileSync(file, '{"hasCompletedOnboarding":true}'),
  'with another kind of identity': (file) => fs.writeFileSync(file, '{"oauthAccount":{"displayName":"x"}}'),
};

test(
  'a job directory that does not say whose login it holds gives that login to no saved account',
  withoutConsentEnv(async function () {
    for (const [how, damage] of Object.entries(DAMAGES))
      for (const platform of ['linux', 'darwin']) {
        const ctx = accountCtx();
        ctx.platform = platform;
        const k = copyRun(null); // no Keychain copy, so no consent is needed
        const dir = lostIdentity(ctx, k, damage);
        const label = how + ', ' + platform;
        assert.strictEqual(accountdir.syncBack(ctx, 'a', { run: k.run }).result, 'unverified', label);
        assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run }).wrote, true, label);
        assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('stored', NOW + 3600e3));
        assert.strictEqual(identity(dir).accountUuid, 'uuid-a', label);
        accountdir.syncAll(ctx, { run: k.run });
        assert.strictEqual(ctx.store.getProfile('a'), blob('stored', NOW + 3600e3), label + ': the saved login stays');
      }
  }),
);

test(
  'with a Keychain copy, a job directory that does not say whose login it holds needs consent once',
  withoutConsentEnv(async function () {
    const ctx = accountCtx();
    const k = copyRun(NOW + 9000e3);
    const dir = lostIdentity(ctx, k, DAMAGES.missing);
    // also when the file is the saved login: the Keychain copy can still be somebody else's
    for (const file of [blob('other', NOW + 7200e3), blob('stored', NOW + 3600e3)]) {
      fs.writeFileSync(path.join(dir, '.credentials.json'), file);
      const before = filesOf(dir);
      assert.throws(
        () => accountdir.prepare(ctx, 'a', { run: k.run }),
        (e) => e.code === 'KEYCHAIN_FOREIGN_LOGIN' && /does not say which account/.test(e.message),
      );
      assert.deepStrictEqual(filesOf(dir), before, 'nothing was written');
    }
    assert.strictEqual(k.deletes(), 0);
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run, allowKeychainPrompt: true }).wrote, true);
    assert.strictEqual(k.deletes(), 1);
    assert.strictEqual(identity(dir).accountUuid, 'uuid-a');
  }),
);

const keptLogins = (ctx) =>
  capturekeep.list(ctx, 'a', 'cli').map((b) => fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8'));

test(
  'the login a job directory loses is kept as a backup that is not restored by default',
  withoutConsentEnv(async function () {
    const file = blob('other', NOW + 7200e3);
    for (const [platform, keychain] of [
      ['linux', null],
      ['darwin', null],
      ['darwin', NOW + 9000e3],
    ]) {
      const ctx = accountCtx();
      ctx.platform = platform;
      const k = copyRun(keychain);
      const dir = lostIdentity(ctx, k, DAMAGES.missing);
      if (keychain) {
        assert.throws(() => accountdir.prepare(ctx, 'a', { run: k.run }));
        assert.deepStrictEqual(keptLogins(ctx), [], 'a refused run keeps nothing');
      }
      accountdir.prepare(ctx, 'a', { run: k.run, allowKeychainPrompt: !!keychain });
      const kept = keptLogins(ctx);
      assert.ok(kept.includes(file), platform);
      assert.strictEqual(kept.length, keychain ? 2 : 1, platform);
      assert.strictEqual(capturekeep.restore(ctx, 'a', 'cli', {}).ok, false, 'not without naming it');
      const stamp = capturekeep.list(ctx, 'a', 'cli').find(function (b) {
        return fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8') === file;
      }).stamp;
      const r = capturekeep.restore(ctx, 'a', 'cli', { from: stamp });
      assert.ok(r.ok && /not known/.test(r.warning));
      assert.ok(fs.existsSync(dir));
    }
  }),
);

test(
  'an identity, a login or a Keychain copy that cannot be read stops the job and changes nothing',
  { skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0) },
  withoutConsentEnv(async function () {
    for (const name of ['.claude.json', '.credentials.json']) {
      const ctx = accountCtx();
      const k = copyRun(null);
      const dir = lostIdentity(ctx, k, name === '.claude.json' ? () => {} : DAMAGES.missing);
      const before = filesOf(dir);
      fs.chmodSync(path.join(dir, name), 0);
      assert.throws(
        () => accountdir.prepare(ctx, 'a', { run: k.run }),
        (e) => e.code === 'JOB_LOGIN_UNREADABLE',
        name,
      );
      fs.chmodSync(path.join(dir, name), 0o600);
      assert.deepStrictEqual(filesOf(dir), before, name);
    }
    const ctx = accountCtx();
    const k = copyRun(NOW + 9000e3);
    const dir = lostIdentity(ctx, k, DAMAGES.missing);
    const before = filesOf(dir);
    const locked = (cmd, args, ...rest) =>
      args.includes('-w') ? { code: 36, stdout: '', stderr: '' } : k.run(cmd, args, ...rest);
    assert.throws(
      () => accountdir.prepare(ctx, 'a', { run: locked, allowKeychainPrompt: true }),
      (e) => e.code === 'JOB_LOGIN_UNREADABLE',
    );
    assert.deepStrictEqual([filesOf(dir), k.deletes()], [before, 0]);
  }),
);

test(
  'the login of a removed account is not kept',
  withoutConsentEnv(async function () {
    const ctx = accountCtx();
    const k = copyRun(NOW + 7200e3);
    accountdir.prepare(ctx, 'a', { run: k.run });
    accountdir.forget(ctx, 'a', { run: k.run });
    accountdir.prepare(ctx, 'a', { run: k.run, allowKeychainPrompt: true });
    assert.deepStrictEqual(keptLogins(ctx), []);
  }),
);

test(
  'a first run that was cut before the identity was written goes on without consent',
  withoutConsentEnv(async function () {
    const ctx = accountCtx();
    const k = copyRun(null);
    const dir = accountdir.prepare(ctx, 'a', { run: k.run }).dir;
    fs.rmSync(path.join(dir, '.claude.json'));
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run }).dir, dir);
    assert.strictEqual(identity(dir).accountUuid, 'uuid-a');
    assert.strictEqual(k.deletes(), 0);
  }),
);

test(
  'forget with consent, or off macOS, leaves no mark',
  withoutConsentEnv(async function () {
    for (const [platform, consent] of [
      ['darwin', true],
      ['linux', false],
    ]) {
      const ctx = accountCtx();
      ctx.platform = platform;
      const k = copyRun(null);
      accountdir.prepare(ctx, 'a', { run: k.run });
      accountdir.forget(ctx, 'a', { run: k.run, allowKeychainPrompt: consent });
      assert.strictEqual(accountdir.prepare(ctx, 'a', { run: k.run }).wrote, true, platform);
    }
  }),
);

test(
  'prepare with consent deletes only a copy it has read and found older',
  withoutConsentEnv(async function () {
    const yes = (k) => ({ run: k.run, allowKeychainPrompt: true });
    const older = copyRun(NOW + 60e3);
    assert.strictEqual(accountdir.prepare(accountCtx(), 'a', yes(older)).wrote, true);
    assert.strictEqual(older.deletes(), 1, 'an older copy is still removed');
    const late = copyRun('late');
    assert.strictEqual(accountdir.prepare(accountCtx(), 'a', yes(late)).wrote, true);
    assert.strictEqual(late.deletes(), 0, 'a copy that gave no answer stays');
    const newer = copyRun(NOW + 7200e3);
    assert.strictEqual(accountdir.prepare(accountCtx(), 'a', yes(newer)).wrote, false);
    assert.strictEqual(newer.deletes(), 0, 'a newer copy stays');
  }),
);
