// Virtual keys of the failover proxy (FAB-3370): shown once and stored as a hash; spend caps in USD or TRY, a
// request limit and a boost that ends; all of it enforced on the proxy's own request path.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import { EventEmitter } from 'events';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as proxy from '../src/proxy.js';
import * as proxystream from '../src/proxystream.js';
import * as budgetkeys from '../src/budgetkeys.js';
import * as virtualkeys from '../src/virtualkeys.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as provider from '../src/provider.js';
import * as proxyroutes from '../src/proxyroutes.js';
import * as secretpaths from '../src/secretpaths.js';
import { makeCtx, writeClaude, slow, homeEnv, assertPrivateMode, tmpdir } from './helpers.js';
import { randomToken } from './fake-secret.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const MODEL = 'claude-sonnet-4-5'; // $3 in, $15 out per million tokens in the bundled table

function account(ctx) {
  writeClaude(ctx, { oauthAccount: { emailAddress: 'a@x.com' }, userID: 'u1' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TA' } }));
  core.addCurrent(ctx);
  return ctx;
}

function withProvider(ctx, opts) {
  account(ctx);
  provider.add(ctx, 'local', Object.assign({ baseUrl: 'http://127.0.0.1:9', key: 'FAKE-provider-key' }, opts));
  provider.use(ctx, 'local');
  return ctx;
}

class FakeRes extends EventEmitter {
  constructor() {
    super();
    this.text = '';
    this.statusCode = 0;
    this.headers = {};
  }
  writeHead(s, h) {
    this.statusCode = s;
    this.headers = h || {};
  }
  write(c) {
    this.text += c;
    return true;
  }
  end(c) {
    if (c != null) this.text += c;
    this.ended = true;
  }
}

function answer(input, output) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: MODEL, usage: { input_tokens: input, output_tokens: output } })),
  };
}

async function send(ctx, secret, opts) {
  opts = opts || {};
  const res = new FakeRes();
  const calls = [];
  const ask = { model: MODEL, max_tokens: 500, messages: [{ role: 'user', content: opts.text || 'hi' }] };
  const headers = opts.headers || (secret ? { 'x-api-key': secret, 'accept-encoding': 'gzip' } : {});
  await proxy.handleRequest(
    ctx,
    {
      method: opts.method || 'POST',
      path: opts.path || '/v1/messages',
      headers: headers,
      body: Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(JSON.stringify(Object.assign(ask, opts.body))),
    },
    res,
    {
      now: function () {
        return opts.nowMs || T0;
      },
      forward: async function (up, info) {
        calls.push({ up: up, info: info });
        return opts.forward ? opts.forward() : answer(1000, 1000);
      },
    },
  );
  return { res: res, calls: calls, json: res.text && res.text[0] === '{' ? JSON.parse(res.text) : null };
}

test('create shows the key once and stores only its hash, in a private file no git copy or profile list holds', function () {
  const ctx = makeCtx();
  const made = virtualkeys.create(ctx, { label: 'agent one', usd: 10, rpm: 30 });
  assert.match(made.secret, /^vk_[A-Za-z0-9_-]{43}$/);
  const raw = fs.readFileSync(virtualkeys.keysPath(ctx), 'utf8');
  assert.ok(raw.indexOf(made.secret) === -1);
  assertPrivateMode(virtualkeys.keysPath(ctx));
  assert.ok(secretpaths.isSecretFile(path.basename(virtualkeys.keysPath(ctx))));
  const listed = virtualkeys.list(ctx);
  assert.ok(JSON.stringify([listed, made.key]).indexOf(made.secret) === -1);
  assert.strictEqual(listed[0].hash, undefined);
  assert.deepStrictEqual(listed[0].cap, { amount: 10, currency: 'USD' });
  assert.ok(core.listProfiles(ctx).every((p) => p.name !== 'virtual-keys'));
});

test('create, revoke and boost refuse bad input before anything is written', function () {
  const ctx = makeCtx();
  const bad = [
    [{ label: '' }, /label/],
    [{ label: 'vk_x' }, /vk_/],
    [{ label: 'a', usd: 0 }, /greater than 0/],
    [{ label: 'a', usd: NaN }, /greater than 0/],
    [{ label: 'a', usd: 1, try: 1 }, /not both/],
    [{ label: 'a', try: 5 }, /usdTryRate/],
    [{ label: 'a', rpm: 0 }, /rpm/],
    [{ label: 'a', rpm: 1.5 }, /rpm/],
  ];
  bad.forEach(function (c) {
    assert.throws(() => virtualkeys.create(ctx, c[0]), c[1]);
  });
  assert.ok(!fs.existsSync(virtualkeys.keysPath(ctx)));
  const made = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  assert.throws(() => virtualkeys.create(ctx, { label: 'a' }), /already/);
  assert.throws(() => virtualkeys.boost(ctx, 'a', { usd: 1 }), /how long/);
  assert.throws(() => virtualkeys.boost(ctx, 'a', { minutes: 5 }), /how much/);
  assert.throws(
    () => virtualkeys.revoke(ctx, made.secret),
    function (e) {
      return e.message.indexOf(made.secret) === -1;
    },
  );
  fs.writeFileSync(virtualkeys.keysPath(ctx), '{ broken');
  assert.throws(() => virtualkeys.create(ctx, { label: 'b' }), /not valid JSON/);
  assert.strictEqual(fs.readFileSync(virtualkeys.keysPath(ctx), 'utf8'), '{ broken');
});

test('a request with a virtual key goes out with the provider key, and its cost is booked to it', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  for (const headers of [{ 'X-Api-Key': made.secret }, { Authorization: 'Bearer ' + made.secret }]) {
    const r = await send(ctx, null, { headers: Object.assign({ 'accept-encoding': 'gzip' }, headers) });
    assert.strictEqual(r.res.statusCode, 200);
    assert.strictEqual(r.calls[0].up.authVal, 'Bearer FAKE-provider-key');
    assert.ok(JSON.stringify(r.calls[0].info.headers).indexOf('vk_') === -1);
    assert.strictEqual(r.calls[0].info.headers['accept-encoding'], 'identity', 'the answer must be readable');
    assert.strictEqual(r.res.headers['x-keyflip-key'], made.key.id);
  }
  const k = virtualkeys.list(ctx)[0];
  assert.ok(Math.abs(k.spentUsd - 0.036) < 1e-9, String(k.spentUsd)); // 2 x (1000 x $3 + 1000 x $15) / 1M
  assert.ok(Math.abs(k.leftUsd - 0.964) < 1e-9);
  assert.strictEqual(k.spentTry, null, 'no rate, no TRY figure');
  const log = fs.readFileSync(proxy.costFile(ctx), 'utf8').trim().split('\n');
  assert.strictEqual(JSON.parse(log[0]).vkey, made.key.id);
});

test('an unknown or revoked key is refused; an unreadable key or spend file refuses every key', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a' });
  assert.strictEqual((await send(ctx, 'vk_FAKE-unknown-key')).res.statusCode, 401);
  assert.strictEqual((await send(ctx, 'vk_x')).res.statusCode, 401);
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 200);
  fs.rmSync(virtualkeys.spendPath(ctx));
  fs.mkdirSync(virtualkeys.spendPath(ctx));
  fs.writeFileSync(path.join(virtualkeys.spendPath(ctx), 'x'), 'x');
  const blind = await send(ctx, made.secret);
  assert.strictEqual(blind.res.statusCode, 503);
  assert.strictEqual(blind.calls.length, 0);
  fs.rmSync(virtualkeys.spendPath(ctx), { recursive: true });
  virtualkeys.revoke(ctx, 'a');
  const gone = await send(ctx, made.secret);
  assert.strictEqual(gone.res.statusCode, 401);
  assert.strictEqual(gone.calls.length, 0);
  fs.writeFileSync(virtualkeys.keysPath(ctx), '{ broken');
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 503);
});

test('a USD cap stops the key once spent, a boost raises it until its end time and no longer', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.03 });
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 200);
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 200); // $0.018 spent, below the cap
  const over = await send(ctx, made.secret);
  assert.strictEqual(over.res.statusCode, 402);
  assert.strictEqual(over.json.error.type, 'billing_error');
  assert.strictEqual(over.calls.length, 0);
  assert.strictEqual(virtualkeys.list(ctx)[0].status, 'cap reached');
  virtualkeys.boost(ctx, 'a', { usd: 1, minutes: 10 });
  assert.strictEqual((await send(ctx, made.secret, { nowMs: T0 + 9 * 60000 })).res.statusCode, 200);
  assert.strictEqual((await send(ctx, made.secret, { nowMs: T0 + 10 * 60000 })).res.statusCode, 402);
  assert.strictEqual(virtualkeys.list(ctx, { nowMs: T0 + 10 * 60000 })[0].boost, null);
});

test('a TRY cap uses the configured rate only, and without a rate it refuses instead of lapsing', async function () {
  const ctx = withProvider(makeCtx());
  config.set(ctx, 'proxy.usdTryRate', 40);
  const made = virtualkeys.create(ctx, { label: 'a', try: 1 }); // = $0.025
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 200);
  assert.ok(Math.abs(virtualkeys.list(ctx)[0].spentTry - 0.72) < 1e-9);
  config.unset(ctx, 'proxy.usdTryRate');
  const blind = await send(ctx, made.secret);
  assert.strictEqual(blind.res.statusCode, 402);
  assert.match(blind.json.error.message, /usdTryRate/);
  config.set(ctx, 'proxy.usdTryRate', 400); // the lira cap is now worth $0.0025
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 402);
});

test('requests per minute: a sliding window with a Retry-After, separate for each key', async function () {
  const ctx = withProvider(makeCtx());
  const a = virtualkeys.create(ctx, { label: 'a', rpm: 2 });
  const b = virtualkeys.create(ctx, { label: 'b', rpm: 2 });
  assert.strictEqual((await send(ctx, a.secret, { nowMs: T0 })).res.statusCode, 200);
  assert.strictEqual((await send(ctx, a.secret, { nowMs: T0 + 20000 })).res.statusCode, 200);
  const over = await send(ctx, a.secret, { nowMs: T0 + 30000 });
  assert.strictEqual(over.res.statusCode, 429);
  assert.strictEqual(over.res.headers['retry-after'], '30');
  assert.strictEqual((await send(ctx, b.secret, { nowMs: T0 + 30000 })).res.statusCode, 200);
  assert.strictEqual((await send(ctx, a.secret, { nowMs: T0 + 60000 })).res.statusCode, 200);
});

test('requests under way count against the cap, and a failed one gives its share back', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.01 });
  const text = 'x'.repeat(8000); // about 2000 tokens in and 100 out = $0.0075 reserved
  const body = { max_tokens: 100 };
  let release = null;
  const first = send(ctx, made.secret, {
    text: text,
    body: body,
    forward: function () {
      return new Promise(function (resolve) {
        release = resolve;
      });
    },
  });
  assert.strictEqual((await send(ctx, made.secret, { text: text, body: body })).res.statusCode, 402);
  release({ status: 400, headers: {}, body: Buffer.from('{"error":{"message":"bad"}}') });
  assert.strictEqual((await first).res.statusCode, 400);
  assert.strictEqual(virtualkeys.list(ctx)[0].spentUsd, 0);
  assert.strictEqual((await send(ctx, made.secret, { text: text, body: body })).res.statusCode, 200);
});

test('twenty large requests at the same moment cannot spend past the cap', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  const all = [];
  for (let i = 0; i < 20; i++)
    all.push(
      send(ctx, made.secret, {
        body: { max_tokens: 20000 }, // $0.30 of output each
        forward: async function () {
          await new Promise((resolve) => setImmediate(resolve));
          return answer(10, 20000);
        },
      }),
    );
  const done = await Promise.all(all);
  const refused = done.filter((r) => r.res.statusCode === 402);
  assert.strictEqual(refused.length, 17);
  assert.ok(virtualkeys.list(ctx)[0].spentUsd <= 1);
  const why = refused[0].json.error.message;
  assert.match(why, /\$0\.0000 of \$1\.0000 spent, \$0\.90\d\d reserved for requests under way/);
  assert.match(why, /reserves the most it can cost, \$0\.30\d\d .* up to 20000 output tokens \(max_tokens\)/);
});

// ---- a request whose model is changed on its way (proxy-routes.json) ----
const DEAR = 'claude-fable-5'; // $10 in, $50 out: 1000 output tokens are $0.05, at MODEL $0.015
function routed(routes) {
  const ctx = withProvider(makeCtx());
  fs.writeFileSync(path.join(ctx.configDir, 'proxy-routes.json'), JSON.stringify(routes));
  proxyroutes.resetCache();
  return ctx;
}
const toDear = { rules: [{ when: { model: '*sonnet*' }, use: { model: DEAR } }] };
const answerOf = (model, output) => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ model: model, usage: { input_tokens: 0, output_tokens: output } })),
});
const sentModels = (r) => r.calls.map((c) => JSON.parse(c.info.body.toString('utf8')).model);

test('a routing rule or a model override reserves the price of the model that is sent', async function () {
  const body = { max_tokens: 1000 };
  const cases = [toDear, { transforms: { bodyModel: DEAR } }];
  for (const routes of cases) {
    const ctx = routed(routes);
    const small = virtualkeys.create(ctx, { label: 'small', usd: 0.04 });
    const no = await send(ctx, small.secret, { body: body });
    assert.strictEqual(no.res.statusCode, 402);
    assert.match(no.json.error.message, /\$0\.05\d\d .*claude-fable-5/);
    assert.strictEqual(no.calls.length, 0);
    assert.strictEqual(virtualkeys.list(ctx)[0].spentUsd, 0);

    const enough = virtualkeys.create(ctx, { label: 'enough', usd: 0.06 });
    const yes = await send(ctx, enough.secret, { body: body, forward: () => answerOf(DEAR, 1000) });
    assert.strictEqual(yes.res.statusCode, 200);
    assert.deepStrictEqual(sentModels(yes), [DEAR]);
    assert.ok(Math.abs(virtualkeys.list(ctx)[1].spentUsd - 0.05) < 1e-9);
  }
});

test('a rule to a model without a known price reserves the default price of such a model', async function () {
  const ctx = routed({ rules: [{ when: { model: '*sonnet*' }, use: { model: 'nobody-knows-1' } }] });
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.02 }); // $0.015 at MODEL, $0.025 at the default
  assert.strictEqual((await send(ctx, made.secret, { body: { max_tokens: 1000 } })).res.statusCode, 402);
  const direct = await send(ctx, made.secret, { body: { model: 'nobody-knows-1', max_tokens: 1000 } });
  assert.strictEqual(direct.res.statusCode, 402);
});

test('an output limit that a transform sets is reserved, and a rule to a cheaper model still passes', async function () {
  const ctx = routed({ transforms: { maxTokens: 100000 } });
  const made = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  const r = await send(ctx, made.secret, { body: { max_tokens: undefined } });
  assert.strictEqual(r.res.statusCode, 402); // 32000 tokens are $0.48, the 100000 that would be sent $1.50
  assert.match(r.json.error.message, /up to 100000 output tokens/);
  const cheap = routed({ rules: [{ when: { model: '*' }, use: { model: 'claude-haiku-4-5' } }] });
  const key = virtualkeys.create(cheap, { label: 'a', usd: 0.02 });
  const ok = await send(cheap, key.secret, { body: { max_tokens: 1000 } });
  assert.deepStrictEqual([ok.res.statusCode, sentModels(ok)], [200, ['claude-haiku-4-5']]);
});

test('parallel requests that a rule sends to a dearer model stay under the cap together', async function () {
  const ctx = routed(toDear);
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.5 });
  const one = () =>
    send(ctx, made.secret, {
      body: { max_tokens: 2700 }, // $0.135 at DEAR, $0.0405 at MODEL
      forward: async function () {
        await new Promise((resolve) => setImmediate(resolve));
        return answerOf(DEAR, 2700);
      },
    });
  const done = await Promise.all(Array.from({ length: 12 }, one));
  const sent = done.filter((r) => r.res.statusCode === 200).length;
  assert.strictEqual(sent, 3); // as many as fit, not none because each saw the others' share
  assert.strictEqual(done.filter((r) => r.res.statusCode === 402).length, 12 - sent);
  const spent = virtualkeys.list(ctx)[0].spentUsd;
  assert.ok(Math.abs(spent - sent * 0.135) < 1e-9, String(spent));
  // every reservation, raised or refused, was given back once: a request that needs all that is left goes out,
  // and one that needs a little more does not
  const left = Math.floor(((0.5 - spent) / 50) * 1e6);
  const last = (tokens) =>
    send(ctx, made.secret, { body: { max_tokens: tokens }, forward: () => answerOf(DEAR, tokens) });
  assert.strictEqual((await last(left + 1)).res.statusCode, 402);
  assert.strictEqual((await last(left - 20)).res.statusCode, 200);
});

test('a model chain takes a step only when the next model fits the cap; else the upstream answer stands', async function () {
  const chain = { fallback: 'model-chain', modelChain: [DEAR] };
  const busy = { status: 529, headers: {}, body: Buffer.from('{"type":"error","error":{"type":"overloaded_error"}}') };
  async function run(usd) {
    const ctx = routed(chain);
    const made = virtualkeys.create(ctx, { label: 'a', usd: usd });
    let n = 0;
    const r = await send(ctx, made.secret, {
      body: { max_tokens: 1000 },
      forward: () => (n++ ? answerOf(DEAR, 1000) : busy),
    });
    return { r: r, spent: virtualkeys.list(ctx)[0].spentUsd };
  }
  const no = await run(0.04);
  assert.strictEqual(no.r.res.statusCode, 529);
  assert.strictEqual(no.r.json.error.type, 'overloaded_error');
  assert.deepStrictEqual(sentModels(no.r), [MODEL]);
  assert.strictEqual(no.spent, 0);
  const yes = await run(0.06);
  assert.strictEqual(yes.r.res.statusCode, 200);
  assert.deepStrictEqual(sentModels(yes.r), [MODEL, DEAR]);
  assert.ok(Math.abs(yes.spent - 0.05) < 1e-9);
});

test('a model chain step counts the requests that are under way beside it', async function () {
  const ctx = routed({ fallback: 'model-chain', modelChain: [DEAR] });
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.12 }); // room for two at DEAR, for seven at MODEL
  const one = function () {
    let n = 0;
    return send(ctx, made.secret, {
      body: { max_tokens: 1000 },
      forward: async function () {
        await new Promise((resolve) => setImmediate(resolve));
        return n++ ? answerOf(DEAR, 1000) : { status: 529, headers: {}, body: Buffer.from('{}') };
      },
    });
  };
  const done = await Promise.all([one(), one(), one(), one()]);
  const spent = virtualkeys.list(ctx)[0].spentUsd;
  assert.ok(spent > 0 && spent <= 0.12, String(spent));
  assert.ok(done.every((r) => r.res.statusCode === 200 || r.res.statusCode === 529));
  assert.ok(done.some((r) => r.res.statusCode === 529));
});

test('each API names its output limit its own way; without one, 32000 tokens are reserved', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.1 }); // room for about 6600 output tokens
  const none = { max_tokens: undefined };
  const rows = [
    ['/v1/messages', { max_tokens: 6000 }, 200],
    ['/v1/messages', { max_tokens: 7000 }, 402, /7000 output tokens \(max_tokens\)/],
    ['/v1/messages', none, 402, /32000 output tokens \(the request sets no max_tokens\)/],
    ['/v1/messages', { max_tokens: -1 }, 402, /32000 output tokens/],
    ['/v1/messages', { max_tokens: 2000, speed: 'fast' }, 402, /\$0\.18/],
    ['/v1/chat/completions', { max_tokens: 6000 }, 200],
    ['/v1/chat/completions', { max_tokens: 1, max_completion_tokens: 7000 }, 402, /7000 output tokens/],
    ['/v1/chat/completions', { max_tokens: 3000, n: 3 }, 402, /9000 output tokens \(max_tokens, n=3\)/],
    ['/v1/responses', { max_tokens: undefined, max_output_tokens: 6000 }, 200],
    ['/v1/responses', { max_tokens: 1, max_output_tokens: 7000 }, 402, /7000 output tokens \(max_output_tokens\)/],
    ['/v1/responses', { max_tokens: 1 }, 402, /32000 output tokens/],
    ['/v1/messages', { tools: [{ name: 't', description: 'x'.repeat(200000) }] }, 402, /about 500\d\d input tokens/],
  ];
  for (const [where, body, status, why] of rows) {
    const r = await send(ctx, made.secret, { path: where, body: body, forward: () => answer(0, 0) });
    assert.strictEqual(r.res.statusCode, status, where + ' ' + JSON.stringify(body).slice(0, 80));
    if (why) assert.match(r.json.error.message, why);
    assert.strictEqual(r.calls.length, status === 200 ? 1 : 0);
  }
  const free = virtualkeys.create(ctx, { label: 'no cap' });
  assert.strictEqual((await send(ctx, free.secret, { body: none })).res.statusCode, 200);
});

const tagOf = (body, where) =>
  virtualkeys.priceTag({
    method: 'POST',
    path: where || '/v1/messages',
    headers: {},
    body: Buffer.from(JSON.stringify(Object.assign({ model: MODEL, max_tokens: 1 }, body))),
  });
const inputOf = (body, where) => tagOf(body, where).inputTokens;

test('only an image counts as an image; every other big field counts by its length', function () {
  const big = 'word '.repeat(160000); // 800 KB = 200,000 tokens
  const turn = (...blocks) => ({ messages: [{ role: 'user', content: blocks }] });
  const asImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } };
  const image = 'data:image/png;base64,' + big;
  const asInput = (...blocks) => ({ input: [{ role: 'user', content: blocks }] });
  const large = {
    'a text document': turn({ type: 'document', source: { type: 'text', media_type: 'text/plain', data: big } }),
    'a base64 document': turn({ type: 'document', source: { type: 'base64', media_type: 'image/png', data: big } }),
    'an image that is no image': turn({ type: 'image', source: { type: 'text', media_type: 'image/png', data: big } }),
    'an image of another type': turn({
      type: 'image',
      source: { type: 'base64', media_type: 'text/plain', data: big },
    }),
    'an image inside a tool input': turn({ type: 'tool_use', id: 't', name: 'n', input: { content: [asImage] } }),
    'an image inside a tool schema': { tools: [{ name: 't', input_schema: { default: asImage } }] },
    'an image inside system': { system: [asImage] },
    'a data: URL written as text': turn({ type: 'text', text: image }),
    'a field called data': { metadata: { data: big } },
    'a search result': turn({ type: 'search_result', content: [{ type: 'text', text: big }] }),
    'a nested text': turn({
      type: 'tool_result',
      content: [{ type: 'document', source: { type: 'text', data: big } }],
    }),
    audio: turn({ type: 'input_audio', input_audio: { format: 'mp3', data: big } }),
    'responses: text': asInput({ type: 'input_text', text: big }),
    'responses: a tool answer': { input: [{ type: 'function_call_output', call_id: 'c', output: big }] },
    'responses: a PDF': asInput({ type: 'input_file', file_data: 'data:application/pdf;base64,' + big }),
    'responses: a text file': asInput({ type: 'input_file', file_data: 'data:text/plain;base64,' + big }),
    'chat: a PDF': turn({ type: 'file', file: { file_data: 'data:application/pdf;base64,' + big } }),
  };
  for (const [what, body] of Object.entries(large)) assert.ok(inputOf(body) >= 200000, what + ': ' + inputOf(body));
  const small = {
    'an image': turn(asImage),
    'an image in a tool result': turn({ type: 'tool_result', content: [asImage] }),
    'an image in a document': turn({ type: 'document', source: { type: 'content', content: [asImage] } }),
    'an image by link': turn({ type: 'image', source: { type: 'url', url: 'https://h.example/a.png' } }),
    'chat: an image': turn({ type: 'image_url', image_url: { url: image } }),
    'responses: an image': asInput({ type: 'input_image', image_url: image }),
    'responses: a screenshot': {
      input: [{ type: 'computer_call_output', output: { type: 'computer_screenshot', image_url: image } }],
    },
  };
  for (const [what, body] of Object.entries(small)) {
    const n = inputOf(body);
    assert.ok(n >= 1600 && n < 1800, what + ': ' + n);
  }
  const three = inputOf(turn(asImage, asImage, asImage));
  assert.ok(three >= 4800 && three < 5000, String(three));
});

test('text that is not Latin, a PDF, and what the provider fetches itself are not counted small', function () {
  const turn = (block) => ({ messages: [{ role: 'user', content: [block] }] });
  assert.ok(inputOf(turn({ type: 'text', text: '\u6f22'.repeat(10000) })) >= 10000);
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(40000) } };
  const n = inputOf(turn(pdf));
  assert.ok(n >= 40000 && n < 40200, String(n));
  pdf.source.data = 'A'.repeat(5e6);
  assert.ok(inputOf(turn(pdf)) < 1.001e6, 'no more than the largest context window');
  const unseen = [
    turn({ type: 'document', source: { type: 'url', url: 'https://h.example/a.pdf' } }),
    turn({ type: 'document', source: { type: 'file', file_id: 'file_1' } }),
    turn({ type: 'container_upload', file_id: 'file_1' }),
    turn({ type: 'file', file: { file_id: 'file_1' } }),
    { input: [{ role: 'user', content: [{ type: 'input_file', file_url: 'https://h.example/a.pdf' }] }] },
    { input: [{ type: 'item_reference', id: 'msg_1' }] },
    { input: [{ id: 'msg_1' }] },
    { input: 'go on', previous_response_id: 'resp_1' },
    { input: 'go on', conversation: 'conv_1' },
    { prompt: { id: 'pmpt_1' } },
  ];
  unseen.forEach((body) => assert.strictEqual(inputOf(body), 1e6, JSON.stringify(body)));
});

test('a large text document cannot pass the cap, and a prompt cache write reserves its higher price', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.5 });
  const doc = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'word '.repeat(160000) } };
  const over = await send(ctx, made.secret, { body: { max_tokens: 1, messages: [{ role: 'user', content: [doc] }] } });
  assert.strictEqual(over.res.statusCode, 402);
  assert.strictEqual(over.calls.length, 0);
  const chained = await send(ctx, made.secret, {
    path: '/v1/responses',
    body: { previous_response_id: 'resp_1', max_output_tokens: 1 },
  });
  assert.match(chained.json.error.message, /1000000 input tokens \(it names a file or an earlier answer whose size/);
  const text = 'x'.repeat(480000); // 120,000 tokens: $0.36 as plain input, $0.45 and $0.72 as a cache write
  const block = (cache) => ({
    body: {
      max_tokens: 1,
      messages: [{ role: 'user', content: [{ type: 'text', text: text, cache_control: cache }] }],
    },
    forward: () => answer(0, 0),
  });
  assert.strictEqual((await send(ctx, made.secret, block(undefined))).res.statusCode, 200);
  assert.strictEqual((await send(ctx, made.secret, block({ type: 'ephemeral' }))).res.statusCode, 200);
  const hour = await send(ctx, made.secret, block({ type: 'ephemeral', ttl: '1h' }));
  assert.match(hour.json.error.message, /the most it can cost, \$0\.72/);
});

test('a key with a cap is taken only where the answer says what it cost', async function () {
  const ctx = withProvider(makeCtx());
  const capped = virtualkeys.create(ctx, { label: 'a', usd: 5 });
  const free = virtualkeys.create(ctx, { label: 'b' });
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ model: MODEL, input: 'x', background: true })));
  const zipped = { headers: { 'x-api-key': capped.secret, 'content-encoding': 'gzip' }, body: gz };
  const rows = [
    ['POST', '/v1/messages/batches', 403],
    ['POST', '/v1/messages%2Fbatches', 403],
    ['POST', '/v1/batches', 403],
    ['POST', '/v1/completions', 403],
    ['PUT', '/v1/messages', 403],
    ['GET', '/v1/responses/resp_1', 403],
    ['GET', '/v1/messages/batches/b/results', 403],
    ['POST', '/v1/responses', 403, { body: { background: true } }],
    ['POST', '/v1/responses/', 403, zipped],
    ['POST', '/v1/messages', 400, { body: Buffer.from('not json') }],
    ['POST', '/v1/messages', 400, { headers: { 'x-api-key': capped.secret, 'content-encoding': 'x' } }],
    ['POST', '/v1/responses', 200, { body: { background: false } }],
    ['POST', '/v1/messages?beta=true', 200],
    ['POST', '/chat/completions', 200],
    ['POST', '/v1/messages/count_tokens', 200],
    ['GET', '/v1/models', 200],
    ['GET', '/v1/models/org/name', 200],
  ];
  for (const [method, where, status, more] of rows) {
    const r = await send(ctx, capped.secret, Object.assign({ method: method, path: where }, more));
    assert.strictEqual(r.res.statusCode, status, method + ' ' + where);
    assert.strictEqual(r.calls.length, status === 200 ? 1 : 0, method + ' ' + where);
    if (status !== 200) assert.match(r.json.error.message, /virtual key 'a' has a spend cap/);
  }
  assert.strictEqual((await send(ctx, free.secret, { path: '/v1/messages/batches' })).res.statusCode, 200);
});

test('no virtual key and no OpenAI-style request ever goes through a Claude subscription login', async function () {
  const login = account(makeCtx());
  const viaLogin = await send(login, virtualkeys.create(login, { label: 'a' }).secret);
  assert.strictEqual(viaLogin.res.statusCode, 403);
  assert.strictEqual(viaLogin.calls.length, 0);
  assert.match(viaLogin.json.error.message, /subscription/);
  for (const p of ['/v1/chat/completions', '/v1/responses?x=1']) {
    const openai = await send(login, null, { path: p });
    assert.strictEqual(openai.res.statusCode, 403, p);
    assert.strictEqual(openai.calls.length, 0);
  }
  assert.strictEqual((await send(login, null)).res.statusCode, 200, 'Claude Code itself is untouched');
  // the same login's token, saved as if it were a provider key
  const dressed = withProvider(makeCtx(), { key: randomToken('sk-ant-oat01-', 40) });
  const r = await send(dressed, virtualkeys.create(dressed, { label: 'a' }).secret);
  assert.strictEqual(r.res.statusCode, 403);
  assert.strictEqual(r.calls.length, 0);
});

test('counting tokens and reading a model list cost a key nothing', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.001 });
  const forward = function () {
    return { status: 200, headers: {}, body: Buffer.from('{"input_tokens":5000}') };
  };
  const big = 'x'.repeat(8000);
  const r = await send(ctx, made.secret, { path: '/v1/messages/count_tokens?beta=true', text: big, forward: forward });
  assert.strictEqual(r.res.statusCode, 200);
  assert.strictEqual(virtualkeys.list(ctx)[0].spentUsd, 0);
});

test('requireVirtualKey refuses a request without one', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a' });
  assert.strictEqual((await send(ctx, null)).res.statusCode, 200);
  config.set(ctx, 'proxy.requireVirtualKey', true);
  assert.strictEqual((await send(ctx, null)).res.statusCode, 401);
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 200);
});

// A streamed upstream answer the test drives by hand.
class FakeStream extends EventEmitter {
  pause() {}
  resume() {}
  destroy() {
    this.destroyed = true;
  }
}
function event(o) {
  return Buffer.from('event: ' + o.type + '\ndata: ' + JSON.stringify(o) + '\n\n');
}

test('a stream is metered to its last event, and hanging up early is not free', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a' });
  function open() {
    const stream = new FakeStream();
    return {
      stream: stream,
      done: send(ctx, made.secret, {
        forward: async function () {
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, res: stream };
        },
      }),
    };
  }
  const start = event({
    type: 'message_start',
    message: { model: MODEL, usage: { input_tokens: 1000, output_tokens: 1 } },
  });
  const delta = event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } });
  const long = open();
  const r = await long.done;
  long.stream.emit('data', start.subarray(0, 40));
  long.stream.emit('data', start.subarray(40));
  for (let i = 0; i < 5000; i++) long.stream.emit('data', delta);
  long.stream.emit('data', event({ type: 'message_delta', delta: {}, usage: { output_tokens: 5000 } }));
  long.stream.emit('end');
  assert.ok(r.res.ended);
  const full = virtualkeys.list(ctx)[0].spentUsd;
  assert.ok(Math.abs(full - (1000 * 3 + 5000 * 15) / 1e6) < 1e-9, String(full));

  const cut = open();
  const c = await cut.done;
  cut.stream.emit('data', start);
  for (let i = 0; i < 99; i++) cut.stream.emit('data', delta);
  c.res.emit('close');
  const after = virtualkeys.list(ctx)[0].spentUsd - full;
  assert.ok(Math.abs(after - (1000 * 3 + 100 * 15) / 1e6) < 1e-9, String(after));
  assert.ok(cut.stream.destroyed);
});

// A request whose client the test can hang up, and whose upstream answers when the test says so.
function hangable(ctx, secret, opts) {
  const res = new FakeRes();
  const t = { res: res, calls: 0, signal: null, answer: null, asked: null, done: null };
  let asked = null;
  t.asked = new Promise((resolve) => (asked = () => resolve(undefined)));
  t.done = proxy.handleRequest(
    ctx,
    {
      method: 'POST',
      path: '/v1/messages',
      headers: secret ? { 'x-api-key': secret } : {},
      body: Buffer.from(JSON.stringify({ model: MODEL, max_tokens: 10000, messages: [] })),
    },
    res,
    Object.assign(
      {
        forward: function (up, info, how) {
          t.calls++;
          t.signal = how && how.signal;
          return new Promise(function (resolve) {
            t.answer = resolve;
            asked();
          });
        },
      },
      opts,
    ),
  );
  t.hangUp = function () {
    res.emit('close');
  };
  return t;
}
const spentOf = (ctx) => virtualkeys.list(ctx)[0].spentUsd;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' is not ' + b);
const WHOLE = Buffer.from(JSON.stringify({ model: MODEL, usage: { input_tokens: 1000, output_tokens: 9000 } }));
const WHOLE_USD = (1000 * 3 + 9000 * 15) / 1e6;

test('a client that hangs up before or during a whole answer pays what the answer says', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 5 });
  for (const early of [true, false]) {
    const before = spentOf(ctx);
    const stream = new FakeStream();
    const t = hangable(ctx, made.secret);
    await t.asked;
    if (early) t.hangUp();
    t.answer({ status: 200, headers: { 'content-type': 'application/json' }, res: stream });
    await t.done;
    stream.emit('data', WHOLE.subarray(0, 20));
    if (!early) t.hangUp();
    assert.ok(!stream.destroyed, 'read on to the usage');
    stream.emit('data', WHOLE.subarray(20));
    stream.emit('end');
    near(spentOf(ctx) - before, WHOLE_USD);
  }
});

test(
  'an answer that never comes, or never ends, costs a client that hung up its reservation',
  { timeout: 10000 * slow() },
  async function () {
    const ctx = withProvider(makeCtx());
    const made = virtualkeys.create(ctx, { label: 'a', usd: 5 });
    const silent = hangable(ctx, made.secret, { goneMs: 5 });
    await silent.asked;
    silent.hangUp();
    assert.strictEqual((await silent.done).status, 499);
    assert.ok(silent.signal.aborted, 'the upstream request is given up');
    const each = spentOf(ctx);
    assert.ok(each >= 0.15 && each < 0.151, String(each)); // 10000 output tokens and a tiny prompt
    const late = new FakeStream();
    silent.answer({ status: 200, headers: {}, res: late });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(late.destroyed, 'an answer after that is not left open');

    const stream = new FakeStream();
    const stuck = hangable(ctx, made.secret, { goneMs: 5 });
    await stuck.asked;
    stuck.answer({ status: 200, headers: { 'content-type': 'application/json' }, res: stream });
    await stuck.done;
    stuck.hangUp();
    while (!stream.destroyed) await new Promise((resolve) => setTimeout(resolve, 2));
    near(spentOf(ctx), 2 * each);
    // nothing stays reserved: what is left can be used whole
    const left = virtualkeys.list(ctx)[0].leftUsd;
    const max = Math.floor((left * 1e6) / 15) - 100;
    assert.strictEqual((await send(ctx, made.secret, { body: { max_tokens: max } })).res.statusCode, 200);
  },
);

test('a stream whose client left before it began is counted at its first event and closed', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 5 });
  const stream = new FakeStream();
  const t = hangable(ctx, made.secret);
  await t.asked;
  t.hangUp();
  t.answer({ status: 200, headers: { 'content-type': 'text/event-stream' }, res: stream });
  await t.done;
  assert.ok(!stream.destroyed);
  stream.emit(
    'data',
    event({ type: 'message_start', message: { model: MODEL, usage: { input_tokens: 1000, output_tokens: 1 } } }),
  );
  assert.ok(stream.destroyed);
  near(spentOf(ctx), (1000 * 3 + 15) / 1e6);
});

test('nothing more is sent for a virtual key once its client is gone', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 5 });
  config.set(ctx, 'proxy.maxWaitSeconds', 10);
  const t = hangable(ctx, made.secret, { sleep: async function () {} });
  await t.asked;
  t.hangUp();
  t.answer({ status: 429, headers: { 'retry-after': '1' }, body: Buffer.from('slow down') });
  assert.strictEqual((await t.done).status, 499);
  assert.strictEqual(t.calls, 1);
  const quick = hangable(ctx, made.secret);
  quick.hangUp();
  assert.strictEqual((await quick.done).status, 499);
  assert.strictEqual(quick.calls, 0);
  assert.strictEqual(spentOf(ctx), 0);
});

test('without a virtual key an answer nobody waits for is closed at once', async function () {
  const ctx = withProvider(makeCtx());
  const stream = new FakeStream();
  const t = hangable(ctx, null);
  await t.asked;
  t.hangUp();
  t.answer({ status: 200, headers: { 'content-type': 'application/json' }, res: stream });
  await t.done;
  assert.ok(stream.destroyed);
});

test(
  'over real sockets: hanging up before the first byte is paid for and leaves no connection open',
  { timeout: 10000 * slow() },
  async function () {
    const ctx = account(makeCtx());
    const waiting = [];
    let closed = 0;
    const upstream = http.createServer(function (req, res) {
      req.resume();
      res.on('close', () => closed++);
      waiting.push(res);
    });
    await new Promise(function (resolve) {
      upstream.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    provider.add(ctx, 'local', { baseUrl: 'http://127.0.0.1:' + upstream.address().port, key: 'FAKE-provider-key' });
    provider.use(ctx, 'local');
    const made = virtualkeys.create(ctx, { label: 'a', usd: 5 });
    const s = await proxy.serve(ctx, { port: 0 });
    async function until(ok) {
      while (!ok()) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    try {
      const headers = [{ 'x-api-key': made.secret }, { 'x-api-key': made.secret }, {}];
      for (let i = 0; i < headers.length; i++) {
        const req = http.request({
          port: s.port,
          host: '127.0.0.1',
          path: '/v1/messages',
          method: 'POST',
          headers: headers[i],
        });
        req.on('error', function () {});
        req.end(JSON.stringify({ model: MODEL, max_tokens: 10000, messages: [] }));
        await until(() => waiting.length === i + 1);
        const gone = new Promise((resolve) => req.on('close', resolve));
        req.destroy();
        await gone;
      }
      await new Promise((resolve) => setTimeout(resolve, 50)); // the proxy hears of it a moment later
      const big = Buffer.concat([WHOLE, Buffer.alloc(4 * 1024 * 1024, ' ')]); // more than the sockets hold
      waiting.forEach(function (res) {
        res.setHeader('content-type', 'application/json');
        res.end(big);
      });
      await until(() => closed === 3);
      await until(() => spentOf(ctx) > WHOLE_USD * 1.5);
      near(spentOf(ctx), 2 * WHOLE_USD);
    } finally {
      s.server.close();
      s.server.closeAllConnections();
      upstream.close();
      upstream.closeAllConnections();
    }
  },
);

test('an answer without usage is estimated, and OpenAI usage is read with its cached tokens apart', function () {
  const none = proxystream.createMeter({ stream: false, inputEstimate: 50, model: 'm' });
  none.push(Buffer.from('{"text":"' + 'x'.repeat(389) + '"}'));
  assert.deepStrictEqual(none.usage(true), {
    model: 'm',
    fast: false,
    inputTokens: 50,
    outputTokens: 100,
    estimated: true,
  });
  const openai = proxystream.createMeter({ stream: true, inputEstimate: 0 });
  openai.push(
    Buffer.from(
      'data: {"model":"g","choices":[]}\r\n\r\ndata: {"model":"g","usage":{"prompt_tokens":100,' +
        '"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":60}}}\r\n\r\ndata: [DONE]\r\n\r\n',
    ),
  );
  const u = openai.usage(true);
  assert.deepStrictEqual([u.model, u.inputTokens, u.cacheReadTokens, u.outputTokens], ['g', 40, 60, 7]);
});

test('what a full disk kept off the spend file still counts in the running proxy', async function () {
  const ctx = withProvider(makeCtx());
  const made = virtualkeys.create(ctx, { label: 'a', usd: 0.01 });
  const append = fs.appendFileSync;
  fs.appendFileSync = function () {
    throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
  };
  try {
    assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 200);
  } finally {
    fs.appendFileSync = append;
  }
  assert.strictEqual((await send(ctx, made.secret)).res.statusCode, 402);
});

test('the CLI creates, lists, boosts and revokes; the key is printed by create alone', function () {
  const home = tmpdir();
  function run(...args) {
    const r = spawnSync(process.execPath, [BIN, 'budget', 'key'].concat(args), {
      encoding: 'utf8',
      env: homeEnv(home),
    });
    return { code: r.status, out: r.stdout + r.stderr };
  }
  const made = run('create', 'agent', '--usd', '5', '--rpm', '10');
  assert.strictEqual(made.code, 0, made.out);
  const secret = /vk_[A-Za-z0-9_-]{43}/.exec(made.out)[0];
  const boosted = run('boost', 'agent', '--usd', '2', '--hours', '1');
  assert.match(boosted.out, /\+\$2\.00 until/);
  const listed = run('list');
  assert.match(listed.out, /agent.*cap \$5\.00.*10 requests\/min/);
  assert.ok(listed.out.indexOf(secret) === -1);
  assert.notStrictEqual(run('create', 'other', '--usd').code, 0, 'a cap without a number is an error');
  assert.notStrictEqual(run('create', 'other', '--cap', '5').code, 0);
  assert.match(run('revoke', 'agent').out, /revoked/);
  const json = JSON.parse(run('list', '--json').out);
  assert.strictEqual(json.keys.length, 1);
  assert.strictEqual(json.keys[0].status, 'revoked');
});

test('create says that leaving the key out skips the cap, unless a key is required', function () {
  const ctx = makeCtx();
  function create(label) {
    const lines = [];
    const same = (s) => s;
    budgetkeys.run(ctx, ['create', label, '--usd', '5'], {
      print: (l) => lines.push(l),
      fail: assert.fail,
      style: { ok: same, warn: same, bold: same },
    });
    return lines.join('\n');
  }
  const hint = /leaves the key out also skips its cap[^]*config set proxy\.requireVirtualKey true/;
  assert.match(create('a'), hint);
  config.set(ctx, 'proxy.requireVirtualKey', true);
  assert.doesNotMatch(create('b'), /requireVirtualKey/);
});

test('over real sockets: a client that sends its virtual key as a bearer token gets the answer', async function () {
  const ctx = account(makeCtx());
  let auth = null;
  const upstream = http.createServer(function (req, res) {
    auth = req.headers.authorization || req.headers['x-api-key'];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ model: MODEL, usage: { input_tokens: 10, output_tokens: 10 } }));
  });
  await new Promise(function (resolve) {
    upstream.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  provider.add(ctx, 'local', {
    baseUrl: 'http://127.0.0.1:' + upstream.address().port,
    key: 'FAKE-provider-key',
    authScheme: 'api-key',
  });
  provider.use(ctx, 'local');
  const made = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  const s = await proxy.serve(ctx, { port: 0 });
  try {
    const r = await fetch('http://127.0.0.1:' + s.port + '/v1/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + made.secret },
      body: JSON.stringify({ model: MODEL, messages: [] }),
    });
    assert.strictEqual(r.status, 200);
    await r.text();
    assert.strictEqual(auth, 'FAKE-provider-key');
    assert.ok(virtualkeys.list(ctx)[0].spentUsd > 0);
  } finally {
    s.server.close();
    s.server.closeAllConnections();
    upstream.close();
  }
});
