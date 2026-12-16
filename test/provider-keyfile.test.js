// FAB-5439: provider --key-file-ref — the profile stores the PATH of a 0600 key file and the key
// is read at every call (src/provider.js through src/keyfile.js). Moved out of
// test/provider.test.js unchanged in logic.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as provider from '../src/provider.js';
import { makeCtx } from './helpers.js';

function ctxWithSettings() {
  const ctx = makeCtx();
  ctx.claudeSettingsPath = path.join(ctx.home, '.claude', 'settings.json');
  return ctx;
}

// ---- FAB-5439: --key-file-ref — the profile stores the PATH, the key is read at every call ----
const FREF_KEY = 'FAKE-EXAMPLE-KEY-0001';
const FREF_KEY2 = 'FAKE-EXAMPLE-KEY-0002';
const posixRef = process.platform !== 'win32';

function refKeyFile(ctx, content, mode) {
  const f = path.join(ctx.home, 'keys', 'ks.key');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  fs.chmodSync(f, mode === undefined ? 0o600 : mode);
  return f;
}

test('--key-file-ref stores the path; the key is read at every call', { skip: !posixRef }, function () {
  const ctx = ctxWithSettings();
  const f = refKeyFile(ctx, FREF_KEY + '\n');
  const meta = provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: f });
  assert.strictEqual(meta.keyFileRef, f);
  assert.strictEqual(ctx.store.getProfile(provider.keyStoreName('ks')), null, 'nothing went to the credential store');
  const onDisk = fs.readFileSync(provider.metaPath(ctx, 'ks'), 'utf8');
  assert.ok(!onDisk.includes('FAKE-EXAMPLE') && onDisk.includes('ks.key'), 'the metadata holds the PATH only');
  assert.deepStrictEqual(provider.profileKey(ctx, 'ks'), { key: FREF_KEY, source: 'file' });
  assert.strictEqual(provider.envFor(ctx, provider.read(ctx, 'ks')).ANTHROPIC_AUTH_TOKEN, FREF_KEY);
  fs.writeFileSync(f, FREF_KEY2);
  assert.strictEqual(provider.profileKey(ctx, 'ks').key, FREF_KEY2, 'a rotated key is read, nothing cached');
  assert.strictEqual(provider.envFor(ctx, provider.read(ctx, 'ks')).ANTHROPIC_AUTH_TOKEN, FREF_KEY2);
});

test('a file ref wins over a stored key and never falls back', { skip: !posixRef }, function () {
  const ctx = ctxWithSettings();
  provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', key: 'FAKE-EXAMPLE-STORED-0003' });
  const f = refKeyFile(ctx, FREF_KEY);
  provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: f });
  const stored = ctx.store.getProfile(provider.keyStoreName('ks'));
  assert.strictEqual(stored, 'FAKE-EXAMPLE-STORED-0003', 'the stored key is kept');
  assert.deepStrictEqual(provider.profileKey(ctx, 'ks'), { key: FREF_KEY, source: 'file' });
  fs.chmodSync(f, 0o644);
  assert.throws(
    () => provider.profileKey(ctx, 'ks'),
    (e) => e.name === 'KeyFileError' && e.message.includes(f) && !e.message.includes('FAKE'),
  );
  assert.throws(() => provider.envFor(ctx, provider.read(ctx, 'ks')), /must be 0600/);
});

test('use refuses a key-file-ref profile (settings.json copy)', { skip: !posixRef }, function () {
  const ctx = ctxWithSettings();
  const f = refKeyFile(ctx, FREF_KEY);
  provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: f });
  assert.throws(() => provider.use(ctx, 'ks'), /would write a copy of that key/);
  const sp = ctx.claudeSettingsPath;
  assert.ok(!fs.existsSync(sp) || !fs.readFileSync(sp, 'utf8').includes('FAKE'));
  assert.strictEqual(provider.readActive(ctx), null);
});

test('--key-file-ref refusals: non-path, key plus ref, active profile', function () {
  const ctx = ctxWithSettings();
  ['FAKE-EXAMPLE-KEY-0001', 'keys/ks.key'].forEach(function (v) {
    assert.throws(
      () => provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: v }),
      (e) => /absolute path/.test(e.message) && !e.message.includes(v),
    );
  });
  assert.strictEqual(provider.exists(ctx, 'ks'), false, 'nothing was saved');
  assert.throws(
    () =>
      provider.add(ctx, 'ks', {
        baseUrl: 'http://127.0.0.1:8787',
        key: 'FAKE-EXAMPLE-KEY-0004',
        keyFileRef: '/x/ks.key',
      }),
    /not both/,
  );
  provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', key: 'FAKE-EXAMPLE-KEY-0004' });
  provider.use(ctx, 'ks');
  assert.throws(
    () => provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: '/x/ks.key' }),
    /is active; run `keyflip provider off`/,
  );
  assert.strictEqual(provider.read(ctx, 'ks').keyFileRef, undefined);
});

test('remove forgets the path and leaves the key file untouched', { skip: !posixRef }, function () {
  const ctx = ctxWithSettings();
  const f = refKeyFile(ctx, FREF_KEY);
  provider.add(ctx, 'ks', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: f });
  provider.remove(ctx, 'ks');
  assert.strictEqual(provider.exists(ctx, 'ks'), false);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), FREF_KEY);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
});
