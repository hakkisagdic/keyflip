import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import * as antigravity from '../src/antigravity.js';
import { makeCtx, tmpdir } from './helpers.js';

function fakeKeychain(initialToken) {
  const state = { current: initialToken || null, writes: [], removes: 0 };
  return {
    state: state,
    adapter: {
      read: async function () {
        if (!state.current) return { found: false };
        return { found: true, token: state.current };
      },
      write: async function (tok) {
        state.writes.push(tok);
        state.current = tok;
        return true;
      },
      remove: async function () {
        state.removes += 1;
        state.current = null;
        return true;
      },
    },
  };
}

test('K6: capture and switchTo update active.json with slug and no secrets', async function () {
  const ctx = makeCtx();
  const tokA = JSON.stringify({ email: 'alpha@example.com', access_token: 'tok-' + 'alpha-secret' });
  const tokB = JSON.stringify({ email: 'beta@example.com', access_token: 'tok-' + 'beta-secret' });
  const kc = fakeKeychain(tokA);

  assert.strictEqual(antigravity.activeSlug(ctx), null);

  const capA = await antigravity.capture(ctx, 'alpha', { keychain: kc.adapter });
  assert.strictEqual(capA.slug, 'alpha');
  assert.strictEqual(antigravity.activeSlug(ctx), 'alpha');

  kc.state.current = tokB;
  const capB = await antigravity.capture(ctx, 'beta', { keychain: kc.adapter });
  assert.strictEqual(capB.slug, 'beta');
  assert.strictEqual(antigravity.activeSlug(ctx), 'beta');

  // Switch back to alpha via fake keychain
  const sw = await antigravity.switchTo(ctx, 'alpha', { keychain: kc.adapter });
  assert.strictEqual(sw.slug, 'alpha');
  assert.strictEqual(antigravity.activeSlug(ctx), 'alpha');
  assert.strictEqual(kc.state.current, tokA);

  const activeFile = path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json');
  const activeRaw = fs.readFileSync(activeFile, 'utf8');
  const activeObj = JSON.parse(activeRaw);
  assert.strictEqual(activeObj.activeSlug, 'alpha');
  assert.strictEqual(typeof activeObj.activeAt, 'string');
  assert.doesNotMatch(activeRaw, /alpha-secret|beta-secret/);
});

test('listCaptures ignores active.json/pending.json and returns lastUsage', async function () {
  const ctx = makeCtx();
  const tokA = JSON.stringify({ email: 'alpha@example.com', access_token: 'tok-' + 'a' });
  const kc = fakeKeychain(tokA);
  await antigravity.capture(ctx, 'alpha', { keychain: kc.adapter });

  // Write sibling files in surfaces/antigravity that are NOT capture directories
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'pending.json'), '{"to":"beta"}');

  const usageSample = {
    readAt: '2026-01-01T00:00:00.000Z',
    credits: 42,
    groups: {
      gemini: { windows: { '5h': { used: 15, left: 85, resetsAt: '2026-01-01T05:00:00.000Z', disabled: false } } },
    },
  };
  assert.strictEqual(antigravity.writeLastUsage(ctx, 'alpha', usageSample), true);
  assert.strictEqual(antigravity.writeLastUsage(ctx, 'missing-slug', usageSample), false);

  const list = antigravity.listCaptures(ctx);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].slug, 'alpha');
  assert.deepStrictEqual(list[0].lastUsage, usageSample);

  const st = await antigravity.status(ctx, { keychain: kc.adapter });
  assert.strictEqual(st.signedIn, true);
});

const BAD_SLUGS = ['../..', '..', '', 'a/b'];

function ctxWithSentinel() {
  const ctx = makeCtx();
  const sentinel = path.join(ctx.configDir, 'sentinel.txt');
  fs.mkdirSync(ctx.configDir, { recursive: true });
  fs.writeFileSync(sentinel, 'keep');
  return { ctx: ctx, sentinel: sentinel };
}

test('EBADSLUG: removeCapture refuses names that could leave the antigravity folder', function () {
  const w = ctxWithSentinel();
  for (const bad of BAD_SLUGS) {
    assert.throws(
      function () {
        antigravity.removeCapture(w.ctx, bad);
      },
      { code: 'EBADSLUG' },
      JSON.stringify(bad),
    );
  }
  assert.ok(fs.existsSync(w.sentinel), 'config dir must be untouched');
});

test('EBADSLUG: capture and switchTo refuse the same names and write nothing', async function () {
  const w = ctxWithSentinel();
  const kc = fakeKeychain(JSON.stringify({ email: 'x@example.com', access_token: 'tok-' + 'x' }));
  for (const bad of BAD_SLUGS) {
    await assert.rejects(antigravity.capture(w.ctx, bad, { keychain: kc.adapter }), { code: 'EBADSLUG' });
    await assert.rejects(antigravity.switchTo(w.ctx, bad, { keychain: kc.adapter }), { code: 'EBADSLUG' });
  }
  assert.strictEqual(kc.state.writes.length, 0);
  assert.ok(fs.existsSync(w.sentinel));
  assert.deepStrictEqual(fs.readdirSync(w.ctx.configDir), ['sentinel.txt']);
});

test('isValidSlug: plain names only', function () {
  for (const ok of ['alpha', 'a.b-c_d', 'A1', 'x'.repeat(64)])
    assert.strictEqual(antigravity.isValidSlug(ok), true, ok);
  for (const bad of ['', '.', '..', '...', '.hidden', 'a/b', 'a\\b', '../x', 'x'.repeat(65), null, 5]) {
    assert.strictEqual(antigravity.isValidSlug(bad), false, String(bad));
  }
});

test('resolveCapture: exact slug or 1-based number; unknown is null', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain(JSON.stringify({ email: 'a@example.com', access_token: 'tok-' + 'a' }));
  await antigravity.capture(ctx, 'alpha', { keychain: kc.adapter });
  kc.state.current = JSON.stringify({ email: 'b@example.com', access_token: 'tok-' + 'b' });
  await antigravity.capture(ctx, 'beta', { keychain: kc.adapter });
  const slugs = antigravity.listCaptures(ctx).map(function (c) {
    return c.slug;
  });
  assert.strictEqual(antigravity.resolveCapture(ctx, 'beta'), 'beta');
  assert.strictEqual(antigravity.resolveCapture(ctx, '1'), slugs[0]);
  assert.strictEqual(antigravity.resolveCapture(ctx, '2'), slugs[1]);
  assert.strictEqual(antigravity.resolveCapture(ctx, '3'), null);
  assert.strictEqual(antigravity.resolveCapture(ctx, '0'), null);
  assert.strictEqual(antigravity.resolveCapture(ctx, '../..'), null);
  assert.strictEqual(antigravity.resolveCapture(ctx, undefined), null);
});

// ---- CLI: remove by number, needs --force -------------------------------------------------

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
function runCli(home, args) {
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    timeout: 120000,
    env: Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      KEYFLIP_CONFIG_DIR: path.join(home, 'kfcfg'),
      KEYFLIP_VCS: 'off',
    }),
  });
}

test(
  'antigravity remove <number>: no --force prints the plan and removes nothing; --force removes only that one',
  {
    skip: process.platform !== 'darwin' && 'macOS-only: Antigravity keychain CLI',
  },
  function () {
    const home = tmpdir();
    const base = path.join(home, 'kfcfg', 'surfaces', 'antigravity');
    for (const slug of ['alpha', 'beta']) {
      fs.mkdirSync(path.join(base, slug), { recursive: true });
      fs.writeFileSync(
        path.join(base, slug, 'meta.json'),
        JSON.stringify({ email: slug + '@example.com', capturedAt: '2026-12-01T00:00:00Z' }),
      );
    }
    const first = antigravity.listCaptures({ configDir: path.join(home, 'kfcfg') })[0].slug;

    const dry = runCli(home, ['antigravity', 'remove', '1']);
    assert.strictEqual(dry.status, 1, dry.stderr);
    assert.match(dry.stdout + dry.stderr, /--force/);
    assert.match(dry.stdout + dry.stderr, /Would remove Antigravity account/);
    assert.ok(fs.existsSync(path.join(base, 'alpha')) && fs.existsSync(path.join(base, 'beta')));

    const bad = runCli(home, ['antigravity', 'remove', '../..', '--force']);
    assert.strictEqual(bad.status, 1, bad.stderr);
    assert.ok(fs.existsSync(path.join(base, 'alpha')));

    const real = runCli(home, ['antigravity', 'remove', '1', '--force']);
    assert.strictEqual(real.status, 0, real.stderr);
    const left = ['alpha', 'beta'].filter(function (s) {
      return fs.existsSync(path.join(base, s));
    });
    assert.strictEqual(left.length, 1);
    assert.notStrictEqual(left[0], first);
  },
);

// FAB-3513: the hold on a saved login that gave no agy reading after a switch.
test('FAB-3513: markLoginFailed / loginFailed hold a capture for 24 hours or until it is captured again', async function () {
  const ctx = makeCtx();
  const T = Date.UTC(2026, 0, 1, 12, 0, 0);
  const tokB = JSON.stringify({ email: 'b@example.com', access_token: 'tok-FAKE-b' });
  const kc = fakeKeychain(tokB);
  await antigravity.capture(ctx, 'acct-b', { keychain: kc.adapter });
  const dir = path.join(ctx.configDir, 'surfaces', 'antigravity', 'acct-b');
  const holdFile = path.join(dir, 'login-failed.json');

  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T), null);
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', T), true);
  assert.strictEqual(fs.statSync(holdFile).mode & 0o777, 0o600);
  const raw = fs.readFileSync(holdFile, 'utf8');
  assert.ok(raw.indexOf('tok-FAKE') === -1, 'no token text in the hold file');
  assert.ok(raw.indexOf('b@example.com') === -1, 'no e-mail in the hold file');

  const lf = antigravity.loginFailed(ctx, 'acct-b', T + 1000);
  assert.ok(lf);
  assert.strictEqual(lf.at, new Date(T).toISOString());
  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T + antigravity.LOGIN_FAILED_HOLD_MS), null);
  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T - 1000), null, 'a hold from the future is not trusted');

  // a capture of another token ends it
  kc.state.current = JSON.stringify({ email: 'b@example.com', access_token: 'tok-FAKE-b2' });
  await antigravity.capture(ctx, 'acct-b', { keychain: kc.adapter });
  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T + 1000), null);

  // a capture of the SAME token ends it too: the person said this login works
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', T), true);
  assert.ok(antigravity.loginFailed(ctx, 'acct-b', T + 1000));
  await antigravity.capture(ctx, 'acct-b', { keychain: kc.adapter });
  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T + 1000), null);
  assert.strictEqual(fs.existsSync(holdFile), false);

  // a token changed by a save-back ends it
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', T), true);
  fs.writeFileSync(
    path.join(dir, 'token.json'),
    JSON.stringify({ email: 'b@example.com', access_token: 'tok-FAKE-b3' }),
  );
  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T + 1000), null);

  // corrupt or partial hold files, a missing token: null, never a throw
  for (const bad of ['{', '', 'null', '[]', '{"at":"x","tokenSha256":"y"}', '{"at":"2026-01-01T12:00:00.000Z"}']) {
    fs.writeFileSync(holdFile, bad);
    assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T + 1000), null, 'hold ' + JSON.stringify(bad));
  }
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', T), true);
  fs.unlinkSync(path.join(dir, 'token.json'));
  assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', T + 1000), null);
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', T), false);

  // an empty token: nothing to hold
  fs.writeFileSync(path.join(dir, 'token.json'), '  \n');
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', T), false);

  // an invalid name never throws from the reader
  assert.strictEqual(antigravity.loginFailed(ctx, '../x', T), null);
  assert.strictEqual(antigravity.loginFailed(ctx, '.old', T), null);
});

test('status() on darwin with no keychain adapter threads opts.run for attribute probe and returns keychainSkipped: true', async function () {
  const ctx = makeCtx();
  const base = path.join(ctx.configDir, 'surfaces', 'antigravity');
  fs.mkdirSync(path.join(base, 'alpha'), { recursive: true });
  fs.writeFileSync(
    path.join(base, 'alpha', 'meta.json'),
    JSON.stringify({ email: 'alpha@example.com', capturedAt: '2026-12-01T00:00:00Z' }),
  );
  fs.writeFileSync(path.join(base, 'active.json'), JSON.stringify({ activeSlug: 'alpha' }));

  const seen = [];
  const presentRun = function (cmd, args) {
    seen.push({ cmd, args: args || [] });
    if (Array.isArray(args) && (args.includes('-w') || args.includes('-g'))) {
      throw new Error('unexpected -w/-g call in antigravity.status default path');
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  const stPresent = await antigravity.status(ctx, { platform: 'darwin', env: {}, run: presentRun });
  assert.strictEqual(stPresent.keychainSkipped, true);
  assert.strictEqual(stPresent.signedIn, true);
  assert.strictEqual(stPresent.slug, 'alpha');
  assert.strictEqual(stPresent.email, 'alpha@example.com');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].cmd, '/usr/bin/security');
  assert.ok(!seen[0].args.includes('-w'));

  const missingRun = function () {
    return { code: 44, stdout: '', stderr: 'not found' };
  };
  const stMissing = await antigravity.status(ctx, { platform: 'darwin', env: {}, run: missingRun });
  assert.strictEqual(stMissing.keychainSkipped, true);
  assert.strictEqual(stMissing.signedIn, false);
  assert.deepStrictEqual(
    [stMissing.email, stMissing.slug, stMissing.saved],
    [null, null, false],
    'signed out: on nobody',
  );

  // A runner that answers later is waited for, and what the context carries counts as if the call said it.
  const later = async (cmd, args) => missingRun(cmd, args);
  assert.strictEqual((await antigravity.status(ctx, { platform: 'darwin', env: {}, run: later })).signedIn, false);
  const asked = [];
  const reading = async (cmd, args) => {
    asked.push(args.includes('-w'));
    return { code: 0, stdout: JSON.stringify({ email: 'alpha@example.com', access_token: 'FAKE-tok' }), stderr: '' };
  };
  const own = Object.assign({}, ctx, { platform: 'darwin', env: {}, run: reading, allowKeychainPrompt: true });
  const read = await antigravity.status(own);
  assert.strictEqual(read.keychainSkipped, undefined, 'the consent of the context counts');
  assert.deepStrictEqual([read.slug, asked], ['alpha', [true]]);
});

test('FAB-3513: a write to the Keychain has an end, and one without an answer is a failure', async function () {
  const seen = [];
  const late = function (cmd, args, input, opts) {
    seen.push([args[0], opts && opts.timeoutMs]);
    return { code: 1, stdout: '', stderr: '', timedOut: true };
  };
  const opts = { platform: 'darwin', run: late };
  await assert.rejects(antigravity.writeKeychainToken('FAKE-token', opts), /failed to write keychain token/);
  await assert.rejects(antigravity.deleteKeychainToken(opts), /failed to delete keychain token/);
  assert.deepStrictEqual(seen, [
    ['-i', 60000],
    ['delete-generic-password', 60000],
  ]);
});
