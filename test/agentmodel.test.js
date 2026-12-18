// FAB-5439: the keyflip agent reaches the keysmith gateway with the key that already sits in its
// owner's 0600 file (provider --key-file-ref), read at every call and never copied into keyflip.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as agentmodel from '../src/agentmodel.js';
import * as provider from '../src/provider.js';
import * as config from '../src/config.js';

const posix = process.platform !== 'win32';
const KEY1 = 'ks-FAKE-EXAMPLE-0001';
const KEY2 = 'ks-FAKE-EXAMPLE-0002';

function setup(content, mode) {
  const ctx = makeCtx();
  const f = path.join(ctx.home, 'keys', 'agent.key');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  fs.chmodSync(f, mode === undefined ? 0o600 : mode);
  provider.add(ctx, 'keysmith-agent', { baseUrl: 'http://127.0.0.1:8787', keyFileRef: f });
  config.set(ctx, 'agent.models', 'keysmith');
  return { ctx: ctx, file: f };
}

function recorder(answer) {
  const calls = [];
  const post = async function (url, body, headers) {
    calls.push({ url: url, headers: Object.assign({}, headers) });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { post: post, calls: calls };
}

const OK = { choices: [{ message: { content: 'all quiet' } }] };

test('the keysmith candidate reads its key from the file ref at every call', { skip: !posix }, async function () {
  const { ctx, file } = setup(KEY1 + '\n');
  const rec = recorder(OK);
  const r1 = await agentmodel.complete(ctx, 'sys', 'table', { post: rec.post });
  assert.deepStrictEqual([r1.ok, r1.via, r1.text], [true, 'keysmith', 'all quiet']);
  assert.strictEqual(rec.calls[0].headers.authorization, 'Bearer ' + KEY1);
  assert.strictEqual(rec.calls[0].url, 'http://127.0.0.1:8787/v1/chat/completions');
  fs.writeFileSync(file, KEY2);
  await agentmodel.complete(ctx, 'sys', 'table', { post: rec.post });
  assert.strictEqual(rec.calls[1].headers.authorization, 'Bearer ' + KEY2, 'a rotated key is picked up');
  assert.strictEqual(ctx.store.getProfile(provider.keyStoreName('keysmith-agent')), null, 'no copy in the store');
  assert.ok(!JSON.stringify(r1).includes('FAKE-EXAMPLE'), 'the result carries no key');
});

test('the file ref wins over a stored key of the same profile', { skip: !posix }, async function () {
  const { ctx } = setup(KEY1);
  ctx.store.setProfile(provider.keyStoreName('keysmith-agent'), 'ks-FAKE-STORED-0003');
  const rec = recorder(OK);
  await agentmodel.complete(ctx, 'sys', 'table', { post: rec.post });
  assert.strictEqual(rec.calls[0].headers.authorization, 'Bearer ' + KEY1);
});

test('a refused key file: no request, no fallback, no key in the reason', { skip: !posix }, async function () {
  const { ctx, file } = setup(KEY1, 0o644);
  ctx.store.setProfile(provider.keyStoreName('keysmith-agent'), 'ks-FAKE-STORED-0003');
  const rec = recorder(OK);
  const r = await agentmodel.complete(ctx, 'sys', 'table', { post: rec.post });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(rec.calls.length, 0, 'the stored key is not used as a fallback');
  assert.ok(r.reason.includes(file) && /0600/.test(r.reason), 'the reason names the path and why');
  assert.ok(!JSON.stringify(r).includes('FAKE'), 'no key value in the result');
  fs.rmSync(file);
  const list = await agentmodel.candidates(ctx);
  assert.match(list[0].reason, /does not exist/);
});

test('a subscription OAuth token in the key file is refused like a stored one', { skip: !posix }, async function () {
  const { ctx } = setup('sk-ant-oat01-FAKE-EXAMPLE');
  const list = await agentmodel.candidates(ctx);
  assert.strictEqual(list[0].ok, false);
  assert.match(list[0].reason, /subscription OAuth token/);
});

test('a failing endpoint: next source tried, no key in the reasons', { skip: !posix }, async function () {
  const { ctx } = setup(KEY1);
  const rec = recorder(new Error('timed out after 60000ms'));
  const r = await agentmodel.complete(ctx, 'sys', 'table', { post: rec.post });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /keysmith: timed out/);
  assert.ok(!JSON.stringify(r).includes('FAKE-EXAMPLE'));
  const empty = recorder({ choices: [] });
  const r2 = await agentmodel.complete(ctx, 'sys', 'table', { post: empty.post });
  assert.match(r2.reason, /empty answer/);
});
