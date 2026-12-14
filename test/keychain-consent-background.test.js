// FAB-3890 round 5: a background pass without Keychain consent on macOS neither switches the agy login nor
// deletes the Keychain copy of an account directory.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as surfacesteps from '../src/surfacesteps.js';
import * as accountdir from '../src/accountdir.js';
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
