// FAB-5439: llm.key_file — the endpoint key stays in its owner's 0600 file and is read at every
// request (src/llm.js through src/keyfile.js). Moved out of test/llm-provider.test.js unchanged
// in logic; the poster below is the same helper that file uses.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as llm from '../src/llm.js';
import * as config from '../src/config.js';

// A poster that records the request and answers like the endpoint under test.
function poster(responder) {
  const calls = [];
  const fn = function (url, body, headers, timeoutMs) {
    calls.push({ url: url, body: body, headers: headers || {}, timeoutMs: timeoutMs });
    const r = responder(url, body, headers);
    return r && r.then ? r : Promise.resolve(r);
  };
  return { fn: fn, calls: calls };
}

// ---- FAB-5439: llm.key_file — the key stays in its owner's 0600 file, read at every request ----
const posix = process.platform !== 'win32';
const FILE_KEY = 'FAKE-EXAMPLE-KEY-0001';
const FILE_KEY2 = 'FAKE-EXAMPLE-KEY-0002';

function keyFileIn(ctx, content, mode) {
  const f = path.join(ctx.home, 'keys', 'gateway.key');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  fs.chmodSync(f, mode === undefined ? 0o600 : mode);
  return f;
}

function fileCtx(mode) {
  const ctx = makeCtx();
  config.set(ctx, 'llm.provider', 'openai');
  config.set(ctx, 'llm.base_url', 'https://gateway.example.com/v1');
  const f = keyFileIn(ctx, FILE_KEY + '\n', mode);
  config.set(ctx, 'llm.key_file', f);
  return { ctx: ctx, file: f };
}

// Every file keyflip owns under its state dir, as one string: the key must be in none of them.
function stateText(ctx) {
  let out = '';
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out += fs.readFileSync(p, 'latin1');
    });
  })(ctx.configDir);
  return out;
}

test('llm.key_file: read at every request, sent as a header, kept nowhere', { skip: !posix }, async function () {
  const { ctx, file } = fileCtx();
  assert.strictEqual(llm.resolve(ctx).keyFile, file, 'resolve carries the PATH');
  assert.ok(llm.availability(ctx).ok);
  const post = poster(() => ({ choices: [{ message: { content: 'ok' } }] }));
  const r1 = await llm.complete(ctx, 'S', 'B', { post: post.fn, env: {} });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(post.calls[0].headers.authorization, 'Bearer ' + FILE_KEY);
  // The owner rotates the key: the next request sends the new one (no cache anywhere).
  fs.writeFileSync(file, FILE_KEY2);
  const r2 = await llm.complete(ctx, 'S', 'B', { post: post.fn, env: {} });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(post.calls[1].headers.authorization, 'Bearer ' + FILE_KEY2);
  const out = JSON.stringify([r1, r2, llm.resolve(ctx), llm.availability(ctx)]);
  assert.ok(!out.includes('FAKE-EXAMPLE'), 'no result or resolution carries the key');
  assert.ok(!stateText(ctx).includes('FAKE-EXAMPLE'), 'nothing under the state dir holds the key');
  assert.match(fs.readFileSync(path.join(ctx.configDir, 'config.json'), 'utf8'), /gateway\.key/, 'only the PATH');
});

test('llm.key_file wins over llm.key_env', { skip: !posix }, async function () {
  const { ctx } = fileCtx();
  config.set(ctx, 'llm.key_env', 'GATEWAY_KEY');
  const post = poster(() => ({ choices: [{ message: { content: 'ok' } }] }));
  const r = await llm.complete(ctx, 'S', 'B', { post: post.fn, env: { GATEWAY_KEY: 'FAKE-EXAMPLE-ENV-0009' } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(post.calls[0].headers.authorization, 'Bearer ' + FILE_KEY);
});

test('a key file failing its checks refuses the call: no request, no fallback', { skip: !posix }, async function () {
  const { ctx, file } = fileCtx(0o644);
  config.set(ctx, 'llm.key_env', 'GATEWAY_KEY');
  const a = llm.availability(ctx, { env: { GATEWAY_KEY: 'FAKE-EXAMPLE-ENV-0009' } });
  assert.strictEqual(a.ok, false);
  assert.strictEqual(a.reason, 'key-file-unusable');
  assert.ok(a.fix.includes(file) && /0600/.test(a.fix), 'the fix names the path and the reason');
  const post = poster(() => ({ choices: [{ message: { content: 'ok' } }] }));
  const r = await llm.complete(ctx, 'S', 'B', { post: post.fn, env: { GATEWAY_KEY: 'FAKE-EXAMPLE-ENV-0009' } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'key-file-unusable');
  assert.strictEqual(post.calls.length, 0, 'the env key is NOT used as a fallback');
  assert.ok(!JSON.stringify([a, r]).includes('FAKE-EXAMPLE'));
  assert.strictEqual(llm.available(ctx, { env: {} }), false);
  // A missing file is refused the same way.
  fs.rmSync(file);
  assert.strictEqual(llm.availability(ctx).reason, 'key-file-unusable');
});

test('a key file swapped for a symlink is refused at the next call', { skip: !posix }, async function () {
  const { ctx, file } = fileCtx();
  const post = poster(() => ({ choices: [{ message: { content: 'ok' } }] }));
  const r1 = await llm.complete(ctx, 'S', 'B', { post: post.fn, env: {} });
  assert.strictEqual(r1.ok, true);
  const other = path.join(path.dirname(file), 'other.key');
  fs.writeFileSync(other, FILE_KEY2);
  fs.chmodSync(other, 0o600);
  fs.rmSync(file);
  fs.symlinkSync(other, file);
  const r2 = await llm.complete(ctx, 'S', 'B', { post: post.fn, env: {} });
  assert.strictEqual(r2.ok, false, 'a symlink in the key file place is refused');
  assert.strictEqual(r2.reason, 'key-file-unusable');
  assert.strictEqual(post.calls.length, 1, 'no request went out with the other file');
});

test('a failing endpoint: clean reason, no key; the next call reads again', { skip: !posix }, async function () {
  const { ctx, file } = fileCtx();
  const bad = poster(() => Promise.reject(new Error('timed out after 5ms')));
  const r = await llm.complete(ctx, 'S', 'B', { post: bad.fn, env: {} });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'endpoint-failed');
  assert.ok(!JSON.stringify(r).includes('FAKE-EXAMPLE'));
  fs.writeFileSync(file, FILE_KEY2);
  const empty = poster(() => ({}));
  const r2 = await llm.complete(ctx, 'S', 'B', { post: empty.fn, env: {} });
  assert.strictEqual(r2.reason, 'empty-output');
  assert.strictEqual(empty.calls[0].headers.authorization, 'Bearer ' + FILE_KEY2);
});

test('llm.key_file refuses a value that is not a path — a pasted key is never stored', function () {
  const ctx = makeCtx();
  ['FAKE-EXAMPLE-KEY-0001', 'keys/gateway.key', 'gateway.key'].forEach(function (v) {
    assert.throws(
      () => config.set(ctx, 'llm.key_file', v),
      (e) => /absolute path/.test(e.message) && !e.message.includes(v),
    );
  });
  const cfgFile = path.join(ctx.configDir, 'config.json');
  assert.ok(!fs.existsSync(cfgFile) || !fs.readFileSync(cfgFile, 'utf8').includes('FAKE-EXAMPLE'));
  // A hand-edited config.json holding a non-path value is ignored on read.
  fs.writeFileSync(cfgFile, JSON.stringify({ 'llm.key_file': 'FAKE-EXAMPLE-KEY-0001' }));
  assert.strictEqual(config.get(ctx, 'llm.key_file'), '');
  assert.strictEqual(config.set(ctx, 'llm.key_file', '~/keys/gateway.key'), '~/keys/gateway.key');
});
