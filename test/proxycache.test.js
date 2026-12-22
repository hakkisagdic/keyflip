// The proxy's answer cache (FAB-3372): off by default; only the same request matches; answers with personal data
// are not stored; age and size limits; a savings ledger in USD and TRY; entries kept in router.js's own cache.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as proxy from '../src/proxy.js';
import * as proxycache from '../src/proxycache.js';
import * as breaker from '../src/breaker.js';
import * as router from '../src/router.js';
import * as secretpaths from '../src/secretpaths.js';
import * as virtualkeys from '../src/virtualkeys.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as provider from '../src/provider.js';
import { makeCtx, writeClaude, homeEnv, tmpdir } from './helpers.js';
import { randomToken } from './fake-secret.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const HOUR = 3600 * 1000;
const MODEL = 'claude-sonnet-4-5'; // $3 in, $15 out per million tokens in the bundled table

function setup(opts) {
  opts = opts || {};
  const ctx = makeCtx({ home: opts.home });
  writeClaude(ctx, { oauthAccount: { emailAddress: 'a@x.com' }, userID: 'u1' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TA' } }));
  core.addCurrent(ctx);
  if (opts.provider !== false) {
    const base = { baseUrl: 'https://api.example.com', key: 'FAKE-provider-key' };
    provider.add(ctx, 'p', Object.assign(base, opts.provider));
    provider.use(ctx, 'p');
  }
  if (opts.on !== false) config.set(ctx, 'proxy.cache', true);
  return ctx;
}

function message(text, more) {
  return Object.assign(
    {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [{ type: 'text', text: text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 1000 },
    },
    more,
  );
}
function ask(text, more) {
  return Object.assign({ model: MODEL, max_tokens: 100, messages: [{ role: 'user', content: text }] }, more);
}

// Sends one request; the upstream answers `reply` (a message). -> { json, text, headers, paid }
async function send(ctx, body, opts) {
  opts = opts || {};
  const res = {
    text: '',
    writeHead: function (s, h) {
      this.statusCode = s;
      this.headers = h;
    },
    write: function (c) {
      this.text += c;
      return true;
    },
    end: function (c) {
      if (c != null) this.text += c;
    },
  };
  let paid = 0;
  await proxy.handleRequest(
    ctx,
    {
      method: 'POST',
      path: opts.path || '/v1/messages',
      headers: Object.assign({ 'accept-encoding': 'gzip' }, opts.headers),
      body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    },
    res,
    {
      now: function () {
        return opts.nowMs || T0;
      },
      forward: async function (up, info) {
        paid++;
        assert.strictEqual(info.headers['accept-encoding'], ctx.off ? 'gzip' : 'identity');
        if (opts.sse) return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: opts.sse };
        return {
          status: opts.status || 200,
          headers: {},
          body: Buffer.from(JSON.stringify(opts.reply || message('Hello.'))),
        };
      },
    },
  );
  return {
    paid: paid,
    text: res.text,
    headers: res.headers,
    json: res.text[0] === '{' ? JSON.parse(res.text) : null,
  };
}
function entries(ctx) {
  return router.cacheStatus(ctx).count;
}

test('off by default: every request is paid for and nothing is stored', async function () {
  const ctx = setup({ on: false });
  ctx.off = true;
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 1);
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 1);
  assert.strictEqual(entries(ctx), 0);
});

test('a repeated request is answered from disk, under a new id, and the ledger says what that saved', async function () {
  const ctx = setup();
  config.set(ctx, 'proxy.usdTryRate', 40);
  const first = await send(ctx, ask('hi'));
  assert.strictEqual(first.headers['x-keyflip-cache'], 'miss');
  const again = await send(ctx, ask('hi'), { nowMs: T0 + 60000 });
  assert.strictEqual(again.paid, 0);
  assert.strictEqual(again.headers['x-keyflip-cache'], 'hit; age=60');
  assert.notStrictEqual(again.json.id, first.json.id);
  assert.deepStrictEqual(Object.assign({}, again.json, { id: 'msg_1' }), first.json);
  const s = proxycache.savings(ctx);
  assert.deepStrictEqual([s.hits, s.inputTokens, s.outputTokens, s.withoutRate], [1, 1000, 1000, 0]);
  assert.ok(Math.abs(s.savedUsd - 0.018) < 1e-9);
  assert.ok(Math.abs(s.savedTry - 0.72) < 1e-9);
  config.unset(ctx, 'proxy.usdTryRate');
  await send(ctx, ask('hi'), { nowMs: T0 + 60000 });
  const later = proxycache.savings(ctx);
  assert.ok(Math.abs(later.savedTry - 0.72) < 1e-9, 'a hit without a rate gets no made-up TRY figure');
  assert.strictEqual(later.withoutRate, 1);
  assert.strictEqual(proxy.stats(ctx).total, 1, 'a hit is not a request to an account');
});

test('normalisation: form does not matter, content does', async function () {
  const ctx = setup();
  await send(ctx, ask('line one\nline two', { system: 'Be brief.' }));
  const same = [
    '{"messages":[{"content":"line one\\nline two","role":"user"}],"system":"Be brief.","max_tokens":100,"model":"' +
      MODEL +
      '"}',
    ask('  line one\r\nline two\n', { system: 'Be brief.' }),
    ask([{ type: 'text', text: 'line one\nline two', cache_control: { type: 'ephemeral' } }], { system: 'Be brief.' }),
    ask('line one\nline two', { system: [{ type: 'text', text: 'Be brief.' }], metadata: { user_id: 'someone' } }),
    ask('line one\nline two', { system: 'Be brief.', stream: true }),
  ];
  for (const b of same) assert.strictEqual((await send(ctx, b)).paid, 0, JSON.stringify(b));
  const other = [
    ask('line one\nline 2', { system: 'Be brief.' }),
    ask('Line one\nline two', { system: 'Be brief.' }),
    ask('line one\n  line two', { system: 'Be brief.' }),
    ask('line one\nline two?', { system: 'Be brief.' }),
    ask('line one\nline two', { system: 'Be long.' }),
    ask('line one\nline two', { system: 'Be brief.', temperature: 0 }),
    ask('line one\nline two', { system: 'Be brief.', max_tokens: 99 }),
    ask('line one\nline two', { system: 'Be brief.', model: 'claude-opus-4-1' }),
  ];
  for (const b of other) assert.strictEqual((await send(ctx, b, { status: 500 })).paid, 1, JSON.stringify(b));
  const beta = await send(ctx, ask('line one\nline two', { system: 'Be brief.' }), {
    headers: { 'anthropic-beta': 'x' },
  });
  assert.strictEqual(beta.paid, 1);
});

test('nearly the same is not the same: there is no similarity matching', async function () {
  const ctx = setup();
  const long = 'Please explain what happens when the user removes the file number ';
  await send(ctx, ask(long + '1 from the project folder and then runs the build again.'));
  const r = await send(ctx, ask(long + '2 from the project folder and then runs the build again.'));
  assert.strictEqual(r.paid, 1);
});

test('an answer with personal data or a secret is not stored, wherever in it the value sits', async function () {
  const ctx = setup();
  const secret = randomToken('sk-ant-api03-', 40);
  const tool = { type: 'tool_use', id: 't', name: 'f', input: { to: ['someone@example.com'] } };
  const answers = [
    message('Write to someone@example.com'),
    message('Your key is ' + secret),
    message('Call 0532 123 45 67'),
    message('x', { content: [tool], stop_reason: 'tool_use' }),
    message('address 2001:db8:1:2:3:4:5:6'),
  ];
  for (let i = 0; i < answers.length; i++) await send(ctx, ask('q' + i), { reply: answers[i] });
  assert.strictEqual(entries(ctx), 0);
  await send(ctx, ask('rust'), { reply: message('use std::io::Read; Vec::new()') });
  assert.strictEqual(entries(ctx), 1, '`::` in code is no address');
});

test('the prompt is never written to disk, and the cache folder stays out of git and backups', async function () {
  const ctx = setup();
  await send(ctx, ask('a very particular question'));
  const dir = router.cacheDir(ctx);
  const all = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  assert.strictEqual(all.length, 1);
  assert.ok(all[0].indexOf('particular') === -1);
  assert.ok(secretpaths.SECRET_DIRS.indexOf(path.basename(dir)) !== -1);
});

test('only finished, repeatable answers are stored', async function () {
  const ctx = setup();
  const thinking = { type: 'thinking', thinking: 'x', signature: 'c2ln' };
  await send(ctx, ask('cut'), { reply: message('x', { stop_reason: 'max_tokens' }) });
  await send(ctx, ask('think'), { reply: message('x', { content: [thinking, { type: 'text', text: 'y' }] }) });
  await send(ctx, ask('big'), { reply: message('y '.repeat(proxycache.MAX_ANSWER)) });
  await send(ctx, ask('error'), { status: 400, reply: { type: 'error', error: { message: 'bad' } } });
  await send(ctx, ask('web', { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }));
  await send(ctx, ask('no'), { headers: { 'Cache-Control': 'no-cache' } });
  await send(ctx, ask('count'), { path: '/v1/messages/count_tokens' });
  assert.strictEqual(entries(ctx), 0);
});

function sseOf(m) {
  const events = [
    { type: 'message_start', message: Object.assign({}, m, { content: [], stop_reason: null }) },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1000 } },
    { type: 'message_stop' },
  ];
  return events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n');
}

test('a streamed answer is stored whole, passes unchanged, and serves both kinds of client; a cut one is not', async function () {
  const ctx = setup();
  const list = sseOf(message(''));
  const cut = await send(ctx, ask('hi', { stream: true }), { sse: Buffer.from(list.slice(0, 5).join('')) });
  assert.strictEqual(cut.text, list.slice(0, 5).join(''));
  assert.strictEqual(entries(ctx), 0);
  const full = await send(ctx, ask('hi', { stream: true }), { sse: Buffer.from(list.join('')) });
  assert.strictEqual(full.text, list.join(''), 'byte for byte');
  const plain = await send(ctx, ask('hi'));
  assert.strictEqual(plain.paid, 0);
  assert.strictEqual(plain.json.content[0].text, 'Hello.');
  assert.strictEqual(plain.json.usage.output_tokens, 1000);
  const streamed = await send(ctx, ask('hi', { stream: true }));
  assert.strictEqual(streamed.paid, 0);
  assert.match(streamed.headers['content-type'], /^text\/event-stream/);
  assert.match(streamed.text, /"text_delta","text":"Hello\."[^]*event: message_stop/);
});

test('an OpenAI-style client shares the entry and gets it in its own format', async function () {
  const ctx = setup();
  config.set(ctx, 'proxy.translate', true);
  const chat = { model: MODEL, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] };
  await send(ctx, ask('hi'));
  const r = await send(ctx, chat, { path: '/v1/chat/completions' });
  assert.strictEqual(r.paid, 0);
  assert.strictEqual(r.json.object, 'chat.completion');
  assert.strictEqual(r.json.choices[0].message.content, 'Hello.');
});

test('entries are not shared between providers or virtual keys, and a hit costs a key nothing', async function () {
  const ctx = setup();
  const a = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  const b = virtualkeys.create(ctx, { label: 'b', usd: 1 });
  assert.strictEqual((await send(ctx, ask('hi'), { headers: { 'x-api-key': a.secret } })).paid, 1);
  assert.strictEqual((await send(ctx, ask('hi'), { headers: { 'x-api-key': b.secret } })).paid, 1);
  const spent = virtualkeys.list(ctx)[0].spentUsd;
  assert.strictEqual((await send(ctx, ask('hi'), { headers: { 'x-api-key': a.secret } })).paid, 0);
  assert.strictEqual(virtualkeys.list(ctx)[0].spentUsd, spent);
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 1);
  provider.add(ctx, 'q', { baseUrl: 'http://127.0.0.1:9', key: 'FAKE-provider-key' });
  provider.use(ctx, 'q');
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 1);
  const before = proxycache.savings(ctx);
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 0);
  const after = proxycache.savings(ctx);
  assert.strictEqual(after.hits, before.hits + 1);
  assert.strictEqual(after.savedUsd, before.savedUsd, 'a local server saves tokens, not money');
});

test('answers of a Claude subscription login are neither stored nor served', async function () {
  const ctx = setup({ provider: false });
  ctx.off = true;
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 1);
  assert.strictEqual((await send(ctx, ask('hi'))).paid, 1);
  assert.strictEqual(entries(ctx), 0);
});

test('a provider switched off while a request waits: the answer of the login is not kept', async function () {
  const ctx = setup();
  breaker.markCooldown(ctx, 'a', 5000, 'throttled', { nowMs: Date.now() }); // so that the request has to wait
  const subscription = [];
  await proxy.handleRequest(
    ctx,
    { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from(JSON.stringify(ask('hi'))) },
    { writeHead: function () {}, end: function () {} },
    {
      forward: async function (up) {
        subscription.push(up.subscription);
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(message('Hello.'))) };
      },
      sleep: async function () {
        provider.useOfficial(ctx);
      },
    },
  );
  assert.deepStrictEqual(subscription, [true]);
  assert.strictEqual(entries(ctx), 0);
});

test('the guard runs first: a blocked request gets no cached answer', async function () {
  const ctx = setup();
  await send(ctx, ask('mail someone@example.com'));
  assert.strictEqual(entries(ctx), 1);
  config.set(ctx, 'proxy.guard', 'block');
  const r = await send(ctx, ask('mail someone@example.com'));
  assert.strictEqual(r.json.type, 'error');
  assert.strictEqual(proxycache.savings(ctx).hits, 0);
});

test('age limit: an old answer is not used, and is deleted', async function () {
  const ctx = setup();
  config.set(ctx, 'proxy.cacheTtlSeconds', 3600);
  await send(ctx, ask('one'));
  await send(ctx, ask('two'));
  assert.strictEqual((await send(ctx, ask('one'), { nowMs: T0 + HOUR })).paid, 0);
  assert.strictEqual(entries(ctx), 2);
  assert.strictEqual((await send(ctx, ask('one'), { nowMs: T0 + 2 * HOUR })).paid, 1);
  assert.strictEqual(entries(ctx), 1, 'only the new answer is left');
});

test('size limit: the oldest answers go first', async function () {
  const ctx = setup();
  config.set(ctx, 'proxy.cacheMaxMegabytes', 1);
  for (let i = 0; i < 6; i++) await send(ctx, ask('q' + i), { nowMs: T0 + i, reply: message('w '.repeat(110000)) });
  const s = router.cacheStatus(ctx);
  assert.ok(s.bytes <= 1024 * 1024 && s.count >= 3, s.count + ' entries, ' + s.bytes + ' bytes');
  assert.strictEqual((await send(ctx, ask('q5'), { nowMs: T0 + 9 })).paid, 0);
  assert.strictEqual((await send(ctx, ask('q0'), { nowMs: T0 + 9 })).paid, 1);
});

test('`cache status` shows the ledger', async function () {
  const home = tmpdir();
  const ctx = setup({ home: home });
  config.set(ctx, 'proxy.usdTryRate', 40);
  await send(ctx, ask('hi'));
  await send(ctx, ask('hi'));
  const run = function (...args) {
    const r = spawnSync(process.execPath, [BIN, 'cache', 'status'].concat(args), {
      encoding: 'utf8',
      env: homeEnv(home),
    });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.match(run(), /saved: 1 request\(s\), 2000 tokens, .*\(0\.72 TRY\) list price/);
  assert.strictEqual(JSON.parse(run('--json')).savings.hits, 1);
});
