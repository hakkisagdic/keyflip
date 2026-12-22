import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import net from 'net';
import path from 'path';
import * as proxy from '../src/proxy.js';
import * as proxyroutes from '../src/proxyroutes.js';
import * as breaker from '../src/breaker.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as provider from '../src/provider.js';
import * as profiles from '../src/profiles.js';
import * as ledger from '../src/ledger.js';
import { makeCtx, writeClaude } from './helpers.js';
import _http from 'http';

function twoAccounts() {
  const ctx = makeCtx();
  function login(email, uid, tok) {
    writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
  }
  login('a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login('b@x.com', 'u2', 'TB');
  core.addCurrent(ctx); // b active
  return ctx;
}

// Minimal fake ServerResponse capturing what the client received.
function fakeRes() {
  return {
    statusCode: null,
    headers: null,
    chunks: [],
    writeHead: function (s, h) {
      this.statusCode = s;
      this.headers = h;
    },
    write: function (c) {
      this.chunks.push(Buffer.from(c));
    },
    end: function (c) {
      if (c != null) this.chunks.push(Buffer.from(c));
      this.ended = true;
    },
    body: function () {
      return Buffer.concat(this.chunks).toString('utf8');
    },
  };
}

test('candidates put the active account first, then healthy others', function () {
  const ctx = twoAccounts();
  const names = proxy.candidates(ctx).map(function (e) {
    return e.name;
  });
  assert.strictEqual(names[0], 'b'); // active first
  assert.ok(names.indexOf('a') !== -1);
});

test('a 429 on the active account fails over to the next before any client byte', async function () {
  const ctx = twoAccounts();
  const seen = [];
  const forward = async function (up) {
    seen.push(up.authVal);
    if (up.authVal === 'Bearer TB') return { status: 429, headers: {}, body: Buffer.from('rate limited') };
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"usage":{"input_tokens":5,"output_tokens":7},"model":"claude-x"}'),
    };
  };
  const res = fakeRes();
  const r = await proxy.handleRequest(
    ctx,
    { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') },
    res,
    { forward: forward },
  );
  assert.strictEqual(res.statusCode, 200); // client got the SUCCESS, not the 429
  assert.strictEqual(r.account, 'a'); // failed over to a
  assert.deepStrictEqual(seen, ['Bearer TB', 'Bearer TA']); // tried active then next
  // breaker: b recorded a failure (one 429 is below the open threshold, but counted)
  assert.ok((breaker.readAll(ctx).b || {}).failures >= 1);
});

test('usage tokens are recorded for stats', async function () {
  const ctx = twoAccounts();
  const forward = async function () {
    return {
      status: 200,
      headers: {},
      body: Buffer.from('{"usage":{"input_tokens":10,"output_tokens":20},"model":"m"}'),
    };
  };
  await proxy.handleRequest(
    ctx,
    { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') },
    fakeRes(),
    { forward: forward },
  );
  const st = proxy.stats(ctx);
  assert.strictEqual(st.total, 1);
  const acct = Object.keys(st.byAccount)[0];
  assert.strictEqual(st.byAccount[acct].inputTokens, 10);
  assert.strictEqual(st.byAccount[acct].outputTokens, 20);
  // unknown model "m" prices at the fallback 5/25 list rate
  assert.ok(Math.abs(st.byAccount[acct].costUSD - (10 * 5 + 20 * 25) / 1e6) < 1e-12);
  assert.strictEqual(st.byAccount[acct].estimated, true);
});

test('proxy stats sums recorded cost, cache tokens, and prices legacy lines without costUSD', function () {
  const ctx = makeCtx();
  fs.appendFileSync(
    proxy.costFile(ctx),
    JSON.stringify({
      at: 't',
      account: 'a',
      model: 'claude-opus-4-8',
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 100,
      costUSD: 0.01,
    }) + '\n',
  );
  // written before per-request costing existed -> priced on read
  fs.appendFileSync(
    proxy.costFile(ctx),
    JSON.stringify({ at: 't', account: 'a', model: 'claude-opus-4-8', inputTokens: 1000, outputTokens: 1000 }) + '\n',
  );
  const st = proxy.stats(ctx);
  assert.strictEqual(st.total, 2);
  const a = st.byAccount.a;
  assert.strictEqual(a.requests, 2);
  assert.strictEqual(a.cacheReadTokens, 100);
  assert.ok(Math.abs(a.costUSD - (0.01 + 0.005 + 0.025)) < 1e-12, 'got ' + a.costUSD);
  assert.ok(Math.abs(st.costUSD - a.costUSD) < 1e-12);
  assert.strictEqual(a.estimated, false);
});

test('a 4xx that is not auth is committed (not retried)', async function () {
  const ctx = twoAccounts();
  let calls = 0;
  const forward = async function () {
    calls++;
    return { status: 400, headers: {}, body: Buffer.from('bad request') };
  };
  const res = fakeRes();
  await proxy.handleRequest(ctx, { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') }, res, {
    forward: forward,
  });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(calls, 1); // NOT retried
});

test('all-accounts-failing yields 502', async function () {
  const ctx = twoAccounts();
  const forward = async function () {
    return { status: 500, headers: {}, body: Buffer.from('boom') };
  };
  const res = fakeRes();
  const r = await proxy.handleRequest(
    ctx,
    { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') },
    res,
    { forward: forward },
  );
  // last candidate's 500 is committed (nothing left to fail over to) OR 502; either way not a 200
  assert.notStrictEqual(res.statusCode, 200);
  assert.ok(r.status === 500 || r.status === 502);
});

test('a retryable status committed as a last resort records a FAILURE, not a success', async function () {
  const ctx = twoAccounts();
  // both accounts 429 -> the last one is committed; that must count as a failure
  const forward = async function () {
    return { status: 429, headers: {}, body: Buffer.from('busy') };
  };
  const res = fakeRes();
  await proxy.handleRequest(ctx, { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') }, res, {
    forward: forward,
  });
  const all = breaker.readAll(ctx);
  // both accounts should have recorded failures (never a phantom success)
  assert.ok((all.a || {}).failures >= 1);
  assert.ok((all.b || {}).failures >= 1);
});

test('a persistently-429 single account eventually trips its breaker open', async function () {
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'solo@x.com' }, userID: 'u' });
  ctx.store.setLive('{"claudeAiOauth":{"accessToken":"T"}}');
  core.addCurrent(ctx);
  const forward = async function () {
    return { status: 429, headers: {}, body: Buffer.from('busy') };
  };
  for (let i = 0; i < 4; i++)
    await proxy.handleRequest(
      ctx,
      { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') },
      fakeRes(),
      { forward: forward },
    );
  assert.strictEqual(breaker.state(ctx, 'solo'), 'open'); // no longer force-closed by its own 429s
});

test('extractUsage parses both plain JSON and SSE output_tokens', function () {
  const j = proxy.extractUsage(Buffer.from('{"usage":{"input_tokens":3,"output_tokens":9}}'));
  assert.strictEqual(j.inputTokens, 3);
  assert.strictEqual(j.outputTokens, 9);
  const sse = proxy.extractUsage(
    Buffer.from(
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":4,"output_tokens":1}}}\n\nevent: message_delta\ndata: {"usage":{"output_tokens":50}}\n\n',
    ),
  );
  assert.strictEqual(sse.inputTokens, 4);
  assert.strictEqual(sse.outputTokens, 50); // last output_tokens wins
});

test('extractUsage reads cache reads/writes, splits 1h writes, and detects fast', function () {
  const u = proxy.extractUsage(
    Buffer.from(
      JSON.stringify({
        model: 'claude-opus-4-8',
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
          speed: 'fast',
        },
      }),
    ),
  );
  assert.strictEqual(u.cacheReadTokens, 5000);
  assert.strictEqual(u.cacheCreationTokens, 100); // 5-minute share only
  assert.strictEqual(u.cacheCreation1hTokens, 200);
  assert.strictEqual(u.fast, true);
  // a -fast model id implies fast mode even without a speed field
  assert.strictEqual(proxy.extractUsage(Buffer.from('{"model":"claude-opus-4-8-fast"}')).fast, true);
});

test('a real server starts on localhost and forwards via injected forward', async function () {
  const ctx = twoAccounts();
  const forward = async function () {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
  };
  const s = await proxy.serve(ctx, { port: 0, forward: forward });
  try {
    const http = _http;
    const body = await new Promise(function (resolve, reject) {
      const req = http.request(
        { hostname: '127.0.0.1', port: s.port, path: '/v1/messages', method: 'POST' },
        function (res) {
          let d = '';
          res.on('data', function (c) {
            d += c;
          });
          res.on('end', function () {
            resolve(d);
          });
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.match(body, /"ok":true/);
    assert.notStrictEqual(s.port, proxy.DEFAULT_PORT); // port 0 = OS-assigned, never the default
  } finally {
    s.server.close();
  }
});

test('serve rejects (not crashes) when the port is already taken', async function () {
  const ctx = twoAccounts();
  const first = await proxy.serve(ctx, { port: 0 });
  try {
    await assert.rejects(proxy.serve(ctx, { port: first.port }), { code: 'EADDRINUSE' });
  } finally {
    first.server.close();
  }
});

// ---- routing substrate: Retry-After, triage, priority/LRU, cooldowns, headers ----

function threeAccounts() {
  const ctx = makeCtx();
  function login(email, uid, tok) {
    writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
  }
  login('a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login('b@x.com', 'u2', 'TB');
  core.addCurrent(ctx);
  login('c@x.com', 'u3', 'TC');
  core.addCurrent(ctx); // c active
  return ctx;
}

function names(list) {
  return list.map(function (e) {
    return e.name;
  });
}

function ok(body) {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(body || '{}') };
}

function send(ctx, forward, extra) {
  const res = fakeRes();
  const sleeps = [];
  return proxy
    .handleRequest(ctx, { method: 'POST', path: '/v1/messages', headers: {}, body: Buffer.from('{}') }, res, {
      forward: forward,
      sleep: function (ms) {
        sleeps.push(ms);
        return Promise.resolve();
      },
      ...(extra || {}),
    })
    .then(function (r) {
      return { r: r, res: res, sleeps: sleeps };
    });
}

test('retryAfterMs parses delta-seconds, HTTP-date, junk and caps at 24h', function () {
  assert.strictEqual(proxy.retryAfterMs({ 'Retry-After': '3' }, 0), 3000);
  assert.strictEqual(proxy.retryAfterMs({ 'retry-after': '1.5' }, 0), 1500);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.strictEqual(proxy.retryAfterMs({ 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' }, now), 5000);
  assert.strictEqual(proxy.retryAfterMs({ 'retry-after': 'soon' }, now), null);
  assert.strictEqual(proxy.retryAfterMs({}, now), null);
  assert.strictEqual(proxy.retryAfterMs({ 'retry-after': '999999999' }, now), 24 * 60 * 60 * 1000);
});

test('classify separates billing from throttling, and auth/overload/server', function () {
  const billing = Buffer.from('{"error":{"type":"invalid_request_error","message":"Your credit balance is too low"}}');
  assert.strictEqual(proxy.classify(429, {}, billing), 'billing');
  assert.strictEqual(proxy.classify(429, {}, Buffer.from('{"error":{"message":"organization disabled"}}')), 'billing');
  assert.strictEqual(proxy.classify(429, {}, Buffer.from('{"error":{"message":"rate limit exceeded"}}')), 'throttled');
  assert.strictEqual(proxy.classify(429, {}, null), 'throttled');
  assert.strictEqual(proxy.classify(401, {}, null), 'auth');
  assert.strictEqual(proxy.classify(403, {}, null), 'auth');
  assert.strictEqual(proxy.classify(529, {}, null), 'overloaded');
  assert.strictEqual(proxy.classify(500, {}, null), 'server');
  assert.strictEqual(proxy.classify(400, {}, null), 'none');
});

test('a short Retry-After is waited out and the SAME account retried', async function () {
  const ctx = twoAccounts(); // active b
  const seen = [];
  let n = 0;
  const out = await send(ctx, async function (up) {
    seen.push(up.authVal);
    n++;
    if (n === 1)
      return { status: 429, headers: { 'retry-after': '2' }, body: Buffer.from('{"error":{"message":"rate limit"}}') };
    return ok('{"ok":true}');
  });
  assert.deepStrictEqual(seen, ['Bearer TB', 'Bearer TB']); // no failover
  assert.deepStrictEqual(out.sleeps, [2000]);
  assert.strictEqual(out.res.statusCode, 200);
  assert.strictEqual(out.r.account, 'b');
  assert.strictEqual(out.res.headers['x-keyflip-attempts'], '2');
  assert.strictEqual(out.res.headers['x-keyflip-account'], 'b');
  assert.ok(!out.res.headers['x-keyflip-failover']);
});

test('a Retry-After longer than the wait budget fails over immediately and parks the account', async function () {
  const ctx = twoAccounts();
  const seen = [];
  const out = await send(ctx, async function (up) {
    seen.push(up.authVal);
    if (up.authVal === 'Bearer TB')
      return { status: 429, headers: { 'retry-after': '120' }, body: Buffer.from('busy') };
    return ok('{"ok":true}');
  });
  assert.deepStrictEqual(seen, ['Bearer TB', 'Bearer TA']);
  assert.deepStrictEqual(out.sleeps, []); // never waited
  assert.strictEqual(out.res.headers['x-keyflip-failover'], 'b');
  const cd = breaker.cooldownOf(ctx, 'b');
  assert.strictEqual(cd.active, true);
  assert.strictEqual(cd.kind, 'throttled');
  assert.ok(cd.remainingMs >= 119000, 'cooldown honors the authoritative Retry-After');
});

test('a billing 429 is surfaced, never masked by failing over (#3)', async function () {
  const ctx = twoAccounts();
  let calls = 0;
  const out = await send(ctx, async function () {
    calls++;
    return {
      status: 429,
      headers: {},
      body: Buffer.from('{"error":{"type":"billing_error","message":"Your credit balance is too low"}}'),
    };
  });
  assert.strictEqual(calls, 1); // did NOT try the other account
  assert.strictEqual(out.res.statusCode, 429);
  assert.strictEqual(out.res.headers['x-keyflip-error-class'], 'billing');
  assert.ok(breaker.cooldownOf(ctx, 'b').active); // parked under the quota TTL
  assert.strictEqual(breaker.cooldownOf(ctx, 'b').kind, 'billing');
});

test('priority list defines the order; otherwise active first then least-recently-used', function () {
  const ctx = threeAccounts(); // c active
  assert.deepStrictEqual(names(proxy.candidates(ctx)), ['c', 'a', 'b']); // unordered tie -> name
  config.set(ctx, 'proxy.priority', 'a');
  assert.deepStrictEqual(names(proxy.candidates(ctx)), ['a', 'c', 'b']);
  config.unset(ctx, 'proxy.priority');
  breaker.recordSuccess(ctx, 'a', { nowMs: 1000 });
  breaker.recordSuccess(ctx, 'b', { nowMs: 2000 });
  assert.deepStrictEqual(names(proxy.candidates(ctx)), ['c', 'a', 'b']); // a used less recently
  breaker.recordSuccess(ctx, 'a', { nowMs: 3000 });
  assert.deepStrictEqual(names(proxy.candidates(ctx)), ['c', 'b', 'a']); // LRU flips
});

test('a cooling account is skipped; if all are cooling the soonest comes back with a wait hint', function () {
  const ctx = twoAccounts();
  breaker.markCooldown(ctx, 'b', 60000, 'throttled');
  assert.deepStrictEqual(names(proxy.candidates(ctx)), ['a']);
  breaker.markCooldown(ctx, 'a', 30000, 'server');
  const all = proxy.candidates(ctx);
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].name, 'a'); // frees up first
  assert.ok(all[0].waitMs > 20000 && all[0].waitMs <= 30000);
});

test('routeState reports the order, cooldowns and policy; clearCooldowns resets them', function () {
  const ctx = twoAccounts();
  breaker.markCooldown(ctx, 'a', 30000, 'throttled');
  const st = proxy.routeState(ctx);
  assert.deepStrictEqual(st.order, ['b']);
  const a = st.accounts.filter(function (x) {
    return x.name === 'a';
  })[0];
  assert.strictEqual(a.coolingSeconds, 30);
  assert.strictEqual(a.cooldownKind, 'throttled');
  assert.deepStrictEqual(st.policy.priority, []);
  assert.strictEqual(st.policy.cooldownSeconds.throttled, 60);
  assert.deepStrictEqual(proxy.clearCooldowns(ctx), ['a']);
  assert.strictEqual(breaker.cooldownOf(ctx, 'a').active, false);
});

test('debug headers can be turned off in config', async function () {
  const ctx = twoAccounts();
  config.set(ctx, 'proxy.debugHeaders', false);
  const out = await send(ctx, async function () {
    return ok('{}');
  });
  assert.strictEqual(out.res.headers['x-keyflip-account'], undefined);
});

// ---- declarative routing (proxy-routes.json): rules, sticky, fallback, transforms ----

function routesFile(ctx, obj) {
  fs.writeFileSync(path.join(ctx.configDir, 'proxy-routes.json'), JSON.stringify(obj));
  proxyroutes.resetCache();
}

// Like send(), but the request body is JSON so a model/token rule can match.
function sendBody(ctx, forward, reqBody, extra) {
  extra = extra || {};
  const opts = Object.assign({}, extra);
  delete opts.reqHeaders;
  const res = fakeRes();
  const sleeps = [];
  return proxy
    .handleRequest(
      ctx,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: extra.reqHeaders || {},
        body: Buffer.from(JSON.stringify(reqBody)),
      },
      res,
      Object.assign(
        {
          forward: forward,
          sleep: function (ms) {
            sleeps.push(ms);
            return Promise.resolve();
          },
        },
        opts,
      ),
    )
    .then(function (r) {
      return { r: r, res: res, sleeps: sleeps };
    });
}

test('fallback:off commits the first retryable response instead of failing over', async function () {
  const ctx = twoAccounts();
  routesFile(ctx, { fallback: 'off' });
  const seen = [];
  const out = await sendBody(
    ctx,
    async function (up) {
      seen.push(up.authVal);
      return { status: 429, headers: {}, body: Buffer.from('busy') };
    },
    { model: 'm' },
  );
  assert.deepStrictEqual(seen, ['Bearer TB']);
  assert.strictEqual(out.res.statusCode, 429);
  assert.strictEqual(out.res.headers['x-keyflip-attempts'], '1');
  assert.strictEqual(out.res.headers['x-keyflip-failover'], undefined);
});

test('fallback:model-chain degrades the model on the same account before failing over', async function () {
  const ctx = twoAccounts();
  routesFile(ctx, { fallback: 'model-chain', modelChain: ['claude-haiku-4-5'] });
  const models = [];
  const out = await sendBody(
    ctx,
    async function (up, req) {
      const j = JSON.parse(req.body.toString());
      models.push(j.model);
      if (j.model === 'claude-sonnet-4-5') return { status: 429, headers: {}, body: Buffer.from('busy') };
      return ok('{"ok":true}');
    },
    { model: 'claude-sonnet-4-5', max_tokens: 100 },
  );
  assert.deepStrictEqual(models, ['claude-sonnet-4-5', 'claude-haiku-4-5']);
  assert.strictEqual(out.res.statusCode, 200);
  assert.strictEqual(out.res.headers['x-keyflip-model'], 'claude-haiku-4-5');
  assert.strictEqual(out.res.headers['x-keyflip-account'], 'b', 'same account, not another one');
  assert.strictEqual(out.r.account, 'b');
  assert.strictEqual(breaker.cooldownOf(ctx, 'b').active, false, 'a model problem is not an account failure');
});

test('a rule sends a matching request to its account before the active one', async function () {
  const ctx = threeAccounts(); // c active
  routesFile(ctx, { rules: [{ name: 'sonnet-to-a', when: { model: '*sonnet*' }, use: { account: 'a' } }] });
  const seen = [];
  const out = await sendBody(
    ctx,
    async function (up) {
      seen.push(up.authVal);
      return ok('{}');
    },
    { model: 'claude-sonnet-4-5' },
  );
  assert.deepStrictEqual(seen, ['Bearer TA']);
  assert.strictEqual(out.r.account, 'a');
  assert.strictEqual(out.res.headers['x-keyflip-route'], 'rule #1 (sonnet-to-a)');
});

test('transforms rewrite outgoing headers and only lower max_tokens', async function () {
  const ctx = twoAccounts();
  routesFile(ctx, {
    transforms: {
      setHeaders: { 'x-team': 'pay' },
      removeHeaders: ['x-drop'],
      bodyModel: 'claude-haiku-4-5',
      maxTokens: 50,
    },
  });
  let got = null;
  const out = await sendBody(
    ctx,
    async function (up, req) {
      got = req;
      return ok('{}');
    },
    { model: 'claude-sonnet-4-5', max_tokens: 500 },
    { reqHeaders: { 'x-drop': '1' } },
  );
  assert.strictEqual(got.headers['x-team'], 'pay');
  assert.strictEqual(got.headers['x-drop'], undefined);
  const j = JSON.parse(got.body.toString());
  assert.strictEqual(j.model, 'claude-haiku-4-5');
  assert.strictEqual(j.max_tokens, 50);
  assert.strictEqual(out.r.model, 'claude-haiku-4-5');
});

test('a successful request pins its conversation (sticky) for the TTL', async function () {
  const ctx = twoAccounts();
  proxyroutes.resetCache();
  const out = await sendBody(
    ctx,
    async function () {
      return ok('{}');
    },
    { model: 'm', metadata: { user_id: 'conv-1' } },
  );
  assert.strictEqual(out.r.account, 'b');
  const ex = await proxy.explain(ctx, { model: 'm', user: 'conv-1' });
  assert.strictEqual(ex.decision.reason, 'sticky conversation -> b');
  assert.deepStrictEqual(ex.order, ['b', 'a']);
  proxyroutes.stickyReset();
});

test('explain reports the rule decision, the resulting order, and never sends anything', async function () {
  const ctx = threeAccounts();
  routesFile(ctx, { rules: [{ when: { tokensGt: 1000 }, use: { account: 'a' } }] });
  const ex = await proxy.explain(ctx, { model: 'claude-x', tokens: 2000 });
  assert.strictEqual(ex.decision.account, 'a');
  assert.strictEqual(ex.decision.reason, 'rule #1');
  assert.deepStrictEqual(ex.order, ['a', 'c', 'b']);
  assert.deepStrictEqual(ex.defaultOrder, ['c', 'a', 'b']);
  assert.strictEqual(ex.routes.exists, true);
  assert.strictEqual(ex.routes.rules.length, 1);
});

test('routeState carries the routing file, its errors included', async function () {
  const ctx = twoAccounts();
  routesFile(ctx, { rules: [{ when: { model: '*' }, use: { account: 'a' } }] });
  let st = proxy.routeState(ctx);
  assert.strictEqual(st.routes.exists, true);
  assert.strictEqual(st.routes.rules.length, 1);
  assert.deepStrictEqual(st.routes.errors, []);
  fs.writeFileSync(path.join(ctx.configDir, 'proxy-routes.json'), '{ oops');
  proxyroutes.resetCache();
  st = proxy.routeState(ctx);
  assert.match(st.routes.errors[0], /cannot read proxy-routes\.json/);
  assert.strictEqual(st.routes.fallback, 'retry', 'an invalid file falls back to the defaults');
});

// ---- subscription tiers (#12) ---------------------------------------------

function setTier(ctx, name, subscriptionType, rateLimitTier) {
  const oauth = { accessToken: name === 'a' ? 'TA' : 'TB' };
  if (subscriptionType) oauth.subscriptionType = subscriptionType;
  if (rateLimitTier) oauth.rateLimitTier = rateLimitTier;
  ctx.store.setProfile(name, JSON.stringify({ claudeAiOauth: oauth }));
}

test('a Free plan is skipped for an Opus request, and explain says why', async function () {
  const ctx = twoAccounts();
  setTier(ctx, 'b', 'free');
  setTier(ctx, 'a', 'max', 'default_claude_max_5x');

  assert.deepStrictEqual(
    proxy.candidates(ctx).map(function (r) {
      return r.name;
    }),
    ['b', 'a'],
    'no model named -> the tier does not filter anything',
  );
  const names = proxy.candidates(ctx, { model: 'claude-opus-4-8' }).map(function (r) {
    return r.name;
  });
  assert.deepStrictEqual(names, ['a']);

  const ex = await proxy.explain(ctx, { model: 'claude-opus-4-8' });
  assert.deepStrictEqual(ex.order, ['a']);
  assert.deepStrictEqual(
    ex.skipped.map(function (s) {
      return s.name + ':' + s.tier;
    }),
    ['b:free'],
  );
});

test('when every plan refuses the model the proxy answers 503 before sending a byte', async function () {
  const ctx = twoAccounts();
  setTier(ctx, 'a', 'free');
  setTier(ctx, 'b', 'free');
  let calls = 0;
  const forward = async function () {
    calls++;
    return { status: 200, headers: {}, body: Buffer.from('{}') };
  };
  const res = fakeRes();
  const r = await proxy.handleRequest(
    ctx,
    {
      method: 'POST',
      path: '/v1/messages',
      headers: {},
      body: Buffer.from(JSON.stringify({ model: 'claude-opus-4-8' })),
    },
    res,
    { forward: forward },
  );
  assert.strictEqual(calls, 0);
  assert.strictEqual(res.statusCode, 503);
  assert.match(res.body(), /tier:/);
  assert.match(r.route, /claude-opus-4-8/);
});

test('a pinned tier override allows a Free-captured account through', function () {
  const ctx = twoAccounts();
  setTier(ctx, 'a', 'free');
  setTier(ctx, 'b', 'free');
  const meta = profiles.read(ctx.configDir, 'a');
  meta.tier = 'max';
  profiles.write(ctx.configDir, meta);

  const names = proxy.candidates(ctx, { model: 'claude-opus-4-8' }).map(function (r) {
    return r.name;
  });
  assert.deepStrictEqual(names, ['a']);
  const row = proxy.candidateRows(ctx, {}).filter(function (r) {
    return r.name === 'a';
  })[0];
  assert.strictEqual(row.tier.source, 'override');
});

test('proxy.tierFilter=false disables tier filtering; a non-Claude model is never filtered', function () {
  const ctx = twoAccounts();
  setTier(ctx, 'a', 'free');
  setTier(ctx, 'b', 'free');

  const names = function (model) {
    return proxy.candidates(ctx, { model: model }).map(function (r) {
      return r.name;
    });
  };
  assert.deepStrictEqual(names('gpt-5'), ['b', 'a']);
  config.set(ctx, 'proxy.tierFilter', false);
  assert.deepStrictEqual(names('claude-opus-4-8'), ['b', 'a']);
});

test('routeState and tierState report each account tier and where it came from', function () {
  const ctx = twoAccounts();
  setTier(ctx, 'a', 'max', 'default_claude_max_5x');
  setTier(ctx, 'b', 'free');
  const st = proxy.routeState(ctx);
  const a = st.accounts.filter(function (x) {
    return x.name === 'a';
  })[0];
  const b = st.accounts.filter(function (x) {
    return x.name === 'b';
  })[0];
  assert.strictEqual(a.tier, 'max5x');
  assert.strictEqual(a.tierLabel, 'Max 5x');
  assert.strictEqual(a.tierSource, 'credentials');
  assert.strictEqual(b.tier, 'free');
  assert.strictEqual(st.policy.tierFilter, true);

  const ts = proxy.tierState(ctx);
  assert.strictEqual(ts.filter, true);
  assert.deepStrictEqual(
    ts.accounts.map(function (x) {
      return x.tier;
    }),
    ['max5x', 'free'],
  );
});

test('candidates skips disabled accounts and honors per-model-family cooldowns', function () {
  const ctx = twoAccounts(); // b active, then a
  core.setProfileEnabled(ctx, 'b', false);
  const afterDisable = proxy.candidates(ctx, { model: 'claude-opus-4-6' }).map(function (r) {
    return r.name;
  });
  assert.deepStrictEqual(afterDisable, ['a'], 'disabled account b is excluded from proxy candidates');

  core.setProfileEnabled(ctx, 'b', true);
  breaker.markModelCooldown(ctx, 'b', 'opus', 60000, 'rate_limit', { nowMs: 1000 });
  const opusCandidates = proxy.candidates(ctx, { model: 'claude-opus-4-6', nowMs: 2000 }).map(function (r) {
    return r.name;
  });
  assert.deepStrictEqual(opusCandidates, ['a'], 'account b is on opus cooldown');

  const sonnetCandidates = proxy.candidates(ctx, { model: 'claude-sonnet-4-6', nowMs: 2000 }).map(function (r) {
    return r.name;
  });
  assert.deepStrictEqual(sonnetCandidates, ['b', 'a'], 'account b is still eligible for sonnet while on opus cooldown');
});

test('classify detects model_unavailable on 400/404 model not found errors', function () {
  assert.strictEqual(
    proxy.classify(
      404,
      {},
      JSON.stringify({ error: { type: 'not_found_error', message: 'model: claude-opus-4-6 not found' } }),
    ),
    'model_unavailable',
  );
  assert.strictEqual(
    proxy.classify(400, {}, 'The model does not exist or you do not have access to it'),
    'model_unavailable',
  );
  assert.strictEqual(
    proxy.classify(
      400,
      {},
      JSON.stringify({ error: { type: 'invalid_request_error', message: 'max_tokens is required' } }),
    ),
    'none',
  );
});

// ---- proxy park cap (FAB-2529) and early release on fresh reading (FAB-2528) ----

const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test('proxy.maxParkSeconds and proxy.parkProbeMinutes config keys have expected defaults and bounds', function () {
  const ctx = makeCtx();
  const desc = config.describe();
  assert.strictEqual(desc['proxy.maxParkSeconds'].type, 'int');
  assert.strictEqual(desc['proxy.maxParkSeconds'].default, 1800);
  assert.strictEqual(desc['proxy.maxParkSeconds'].min, 0);
  assert.strictEqual(desc['proxy.maxParkSeconds'].max, 86400);
  assert.ok(desc['proxy.maxParkSeconds'].help.length > 0);
  assert.strictEqual(config.get(ctx, 'proxy.maxParkSeconds'), 1800);

  assert.strictEqual(desc['proxy.parkProbeMinutes'].type, 'int');
  assert.strictEqual(desc['proxy.parkProbeMinutes'].default, 15);
  assert.strictEqual(desc['proxy.parkProbeMinutes'].min, 1);
  assert.strictEqual(desc['proxy.parkProbeMinutes'].max, 1440);
  assert.ok(desc['proxy.parkProbeMinutes'].help.length > 0);
  assert.strictEqual(config.get(ctx, 'proxy.parkProbeMinutes'), 15);
});

test('a 429 with a 6 h Retry-After parks for 30 min (default cap), keeps retryAfterMs, and logs proxy.park capped', async function () {
  const ctx = twoAccounts(); // b active, then a
  const secretToken = 'sk-ant-oat01-SecretToken1234567890';
  const out = await send(
    ctx,
    async function (up) {
      if (up.authVal === 'Bearer TB') {
        return {
          status: 429,
          headers: { 'retry-after': '21600', 'x-secret': 'topsecret' },
          body: Buffer.from('rate limited ' + secretToken),
        };
      }
      return ok('{"ok":true}');
    },
    {
      now: function () {
        return T0;
      },
    },
  );
  assert.strictEqual(out.res.statusCode, 200);
  assert.strictEqual(out.r.account, 'a');

  const raw = breaker.readAll(ctx).b;
  assert.strictEqual(raw.cooldownAt, T0);
  assert.strictEqual(raw.cooldownUntil, T0 + 30 * MIN);
  assert.strictEqual(raw.retryAfterMs, 6 * HOUR);

  const cd = breaker.cooldownOf(ctx, 'b', { nowMs: T0 });
  assert.strictEqual(cd.active, true);
  assert.strictEqual(cd.remainingMs, 30 * MIN);
  assert.strictEqual(cd.at, T0);
  assert.strictEqual(cd.retryAfterMs, 6 * HOUR);

  const evs = ledger.query(ctx, { kind: 'proxy.park', nowMs: T0 });
  assert.strictEqual(evs.length, 1);
  assert.strictEqual(evs[0].account, 'b');
  assert.strictEqual(evs[0].surface, 'proxy');
  assert.strictEqual(evs[0].result, 'capped');
  assert.match(evs[0].reason, /kind=throttled/);
  assert.match(evs[0].reason, /action=capped/);
  assert.match(evs[0].reason, /retryAfterMs=21600000/);
  assert.match(evs[0].reason, /parkedMs=1800000/);
  const serialized = JSON.stringify(evs[0]);
  assert.ok(serialized.indexOf(secretToken) === -1);
  assert.ok(serialized.indexOf('topsecret') === -1);
  assert.ok(serialized.indexOf('rate limited') === -1);
});

test('proxy.maxParkSeconds 0 keeps the 6 h park, and auth/billing cooldowns stay uncapped', async function () {
  const ctx = twoAccounts();
  config.set(ctx, 'proxy.maxParkSeconds', 0);
  const out = await send(
    ctx,
    async function (up) {
      if (up.authVal === 'Bearer TB') {
        return { status: 429, headers: { 'retry-after': '21600' }, body: Buffer.from('busy') };
      }
      return ok('{"ok":true}');
    },
    {
      now: function () {
        return T0;
      },
    },
  );
  assert.strictEqual(out.res.statusCode, 200);
  const cd = breaker.cooldownOf(ctx, 'b', { nowMs: T0 });
  assert.strictEqual(cd.remainingMs, 6 * HOUR);
  assert.strictEqual(cd.retryAfterMs, 6 * HOUR);
  assert.strictEqual(ledger.query(ctx, { kind: 'proxy.park', nowMs: T0 }).length, 0);

  config.set(ctx, 'proxy.maxParkSeconds', 60);
  assert.strictEqual(proxy.cooldownMsFor(ctx, 'auth', null), 900 * 1000);
  assert.strictEqual(proxy.cooldownMsFor(ctx, 'billing', 6 * HOUR), 6 * HOUR);
  assert.strictEqual(proxy.cooldownMsFor(ctx, 'overloaded', 6 * HOUR), 60 * 1000);
});

test('quota and throttled parks release after 15 min on a newer reading with room; auth/billing do not', async function () {
  const ctx = twoAccounts(); // b active, then a
  breaker.markCooldown(ctx, 'b', 4 * HOUR, 'quota', { nowMs: T0 });
  const readUsage = function () {
    return { status: 'ok', usage: { sevenDay: { pct: 20 }, fiveHour: { pct: 15 } }, readAt: T0 + 5 * MIN };
  };

  // Before 15 min: b stays parked and no event is written.
  const before = proxy.candidates(ctx, { nowMs: T0 + 10 * MIN, readUsage: readUsage, env: {} });
  assert.deepStrictEqual(names(before), ['a']);
  assert.strictEqual(breaker.cooldownOf(ctx, 'b', { nowMs: T0 + 10 * MIN }).active, true);
  assert.strictEqual(ledger.query(ctx, { kind: 'proxy.park', nowMs: T0 + 10 * MIN }).length, 0);

  // After 15 min: next pick releases b and routes to b.
  const seen = [];
  const out = await send(
    ctx,
    async function (up) {
      seen.push(up.authVal);
      return ok('{"ok":true}');
    },
    {
      now: function () {
        return T0 + 16 * MIN;
      },
      readUsage: readUsage,
      env: {},
    },
  );
  assert.deepStrictEqual(seen, ['Bearer TB']);
  assert.strictEqual(out.r.account, 'b');
  assert.strictEqual(breaker.cooldownOf(ctx, 'b', { nowMs: T0 + 16 * MIN }).active, false);

  const evs = ledger.query(ctx, { kind: 'proxy.park', nowMs: T0 + 16 * MIN });
  assert.strictEqual(evs.length, 1);
  assert.strictEqual(evs[0].account, 'b');
  assert.strictEqual(evs[0].result, 'released');
  assert.match(evs[0].reason, /kind=quota/);
  assert.match(evs[0].reason, /action=released/);
  assert.match(evs[0].reason, /parkedMs=960000/);

  // Throttled park with retryAfterMs is also released after 15 min.
  const t2 = T0 + HOUR;
  breaker.markCooldown(ctx, 'b', 30 * MIN, 'throttled', { nowMs: t2, retryAfterMs: 6 * HOUR });
  const releasedThrottled = proxy.candidates(ctx, {
    nowMs: t2 + 16 * MIN,
    readUsage: function () {
      return { status: 'ok', usage: { sevenDay: { pct: 20 }, fiveHour: { pct: 15 } }, readAt: t2 + 5 * MIN };
    },
    env: {},
  });
  assert.deepStrictEqual(names(releasedThrottled), ['b', 'a']);
  const evs2 = ledger.query(ctx, { kind: 'proxy.park', nowMs: t2 + 16 * MIN });
  assert.strictEqual(evs2.length, 2);
  assert.match(evs2[1].reason, /kind=throttled/);
  assert.match(evs2[1].reason, /retryAfterMs=21600000/);

  // auth and billing parks are never released early by a fresh reading.
  const t3 = T0 + 2 * HOUR;
  breaker.markCooldown(ctx, 'b', 2 * HOUR, 'auth', { nowMs: t3 });
  assert.deepStrictEqual(
    names(
      proxy.candidates(ctx, {
        nowMs: t3 + 20 * MIN,
        readUsage: function () {
          return { status: 'ok', usage: { sevenDay: { pct: 5 } }, readAt: t3 + 5 * MIN };
        },
        env: {},
      }),
    ),
    ['a'],
  );
  breaker.markCooldown(ctx, 'b', 0, null, { nowMs: t3 + 20 * MIN });
  breaker.markCooldown(ctx, 'b', 2 * HOUR, 'billing', { nowMs: t3 });
  assert.deepStrictEqual(
    names(
      proxy.candidates(ctx, {
        nowMs: t3 + 20 * MIN,
        readUsage: function () {
          return { status: 'ok', usage: { sevenDay: { pct: 5 } }, readAt: t3 + 5 * MIN };
        },
        env: {},
      }),
    ),
    ['a'],
  );
});

test('default .usage-cache.json reader releases a quota park when readUsage is omitted', function () {
  const ctx = twoAccounts();
  breaker.markCooldown(ctx, 'b', 4 * HOUR, 'quota', { nowMs: T0 });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      b: {
        status: 'ok',
        at: T0 + 5 * MIN,
        usage: { sevenDay: { pct: 10 }, fiveHour: { pct: 10 } },
      },
    }),
  );
  const cands = proxy.candidates(ctx, { nowMs: T0 + 16 * MIN, env: {} });
  assert.deepStrictEqual(names(cands), ['b', 'a']);
  assert.strictEqual(breaker.cooldownOf(ctx, 'b', { nowMs: T0 + 16 * MIN }).active, false);
});

test('a reading before the park, at the stop line, or missing never releases the park', function () {
  const ctx = twoAccounts();
  breaker.markCooldown(ctx, 'b', 4 * HOUR, 'quota', { nowMs: T0 });

  // Reading taken BEFORE the park (or AT the exact park timestamp) never releases.
  for (const readAt of [T0 - 5 * MIN, T0]) {
    const cands = proxy.candidates(ctx, {
      nowMs: T0 + 20 * MIN,
      readUsage: function () {
        return { status: 'ok', usage: { sevenDay: { pct: 10 }, fiveHour: { pct: 10 } }, readAt: readAt };
      },
      env: {},
    });
    assert.deepStrictEqual(names(cands), ['a']);
  }

  // Reading AFTER the park at weekly stop line (98), 5h stop line (100), or gated model pool (weekly:opus 100).
  for (const usageObj of [
    { sevenDay: { pct: 98 }, fiveHour: { pct: 10 } },
    { sevenDay: { pct: 10 }, fiveHour: { pct: 100 } },
    { sevenDay: { pct: 10 }, fiveHour: { pct: 10 }, sevenDayOpus: { pct: 100 } },
  ]) {
    const cands = proxy.candidates(ctx, {
      nowMs: T0 + 20 * MIN,
      model: 'claude-opus-4-6',
      readUsage: function () {
        return { status: 'ok', usage: usageObj, readAt: T0 + 5 * MIN };
      },
      env: {},
    });
    assert.deepStrictEqual(names(cands), ['a']);
  }

  // Missing / unreadable / throwing usage reader keeps the park until its end.
  for (const badReader of [
    function () {
      return null;
    },
    function () {
      return { status: 'unsupported', usage: null };
    },
    function () {
      throw new Error('cache unreadable');
    },
  ]) {
    const cands = proxy.candidates(ctx, { nowMs: T0 + 20 * MIN, readUsage: badReader, env: {} });
    assert.deepStrictEqual(names(cands), ['a']);
  }

  assert.strictEqual(breaker.cooldownOf(ctx, 'b', { nowMs: T0 + 20 * MIN }).active, true);
  assert.strictEqual(ledger.query(ctx, { kind: 'proxy.park', nowMs: T0 + 20 * MIN }).length, 0);
  // Once the park's own end passes, it expires naturally.
  assert.deepStrictEqual(names(proxy.candidates(ctx, { nowMs: T0 + 4 * HOUR + 1, env: {} })), ['b', 'a']);
});

test('markCooldown never shortens an existing cooldown on a new 429', function () {
  const ctx = twoAccounts();
  breaker.markCooldown(ctx, 'b', 30 * MIN, 'throttled', { nowMs: T0, retryAfterMs: 6 * HOUR });
  breaker.markCooldown(ctx, 'b', 60 * 1000, 'throttled', { nowMs: T0 + 1000 });
  const cd = breaker.cooldownOf(ctx, 'b', { nowMs: T0 + 1000 });
  assert.strictEqual(cd.until, T0 + 30 * MIN);
  assert.strictEqual(cd.retryAfterMs, 6 * HOUR);
});

test('a request target cannot send the provider key to another host or out of its base path', async function () {
  const ctx = twoAccounts();
  provider.add(ctx, 'p', { baseUrl: 'https://api.example.com/api', key: 'FAKE-provider-key' });
  provider.use(ctx, 'p');
  const calls = [];
  async function ask(target) {
    const res = fakeRes();
    await proxy.handleRequest(ctx, { method: 'POST', path: target, headers: {}, body: Buffer.from('{}') }, res, {
      forward: async function (up, info) {
        calls.push(info.path);
        return { status: 200, headers: {}, body: Buffer.from('{}') };
      },
    });
    return res;
  }
  const bad = [
    'munity://v1/messages',
    '.evil.example/v1/messages',
    ':80@evil.example/v1/messages',
    'http://evil.example/v1/messages',
    '//evil.example/v1/messages',
    '/\\evil.example/v1/messages',
    '/v1/../../admin',
    '/v1/%2e%2e/%2E./admin',
    '/v1/..%2fadmin',
    '/v1\\..\\..\\admin',
    '/%/%2e%2e/%2e%2e/%2e%2e/attacker/v1/messages',
    '/%/..%2fadmin',
    '/v1/%c3/%2e%2e/%2e%2e/admin',
    '/v1/models/100%',
    '*',
    '',
  ];
  for (const target of bad) {
    const res = await ask(target);
    assert.strictEqual(res.statusCode, 400, target);
    assert.strictEqual(JSON.parse(res.body()).error.type, 'invalid_request_error');
  }
  assert.deepStrictEqual(calls, []);
  for (const target of ['/v1/messages?beta=true', '/v1/models/org%2Fm..1', '/v1/models/100%25?q=%'])
    assert.strictEqual((await ask(target)).statusCode, 200, target);
  assert.strictEqual(calls.length, 3);
});

test('an upstream URL keeps the origin of the configured base, whatever is joined to it', function () {
  assert.strictEqual(proxy.upstreamUrl('https://a.example/api', '/v1/x?y=1').href, 'https://a.example/api/v1/x?y=1');
  for (const rest of ['.evil.example/x', ':81/x', '@evil.example/x', 'x/v1'])
    assert.throws(() => proxy.upstreamUrl('https://a.example', rest), /configured provider/, rest);
});

test('an upstream URL stays below the path of the configured base', function () {
  const base = 'https://a.example/tenantA/anthropic';
  for (const b of [base, base + '/'])
    assert.ok(proxy.upstreamUrl(b, '/v1/messages?x=%2e%2e').pathname.startsWith('/tenantA/anthropic/'));
  assert.strictEqual(proxy.upstreamUrl(base, '?x=1').pathname, '/tenantA/anthropic');
  for (const rest of [
    '/%/%2e%2e/%2e%2e/%2e%2e/attacker/v1/messages',
    '/../../attacker/v1/messages',
    '/v1/../../anthropic-other/x',
    '-other/v1/messages',
    '/..%2f..%2fattacker',
    '/%/x',
  ])
    assert.throws(() => proxy.upstreamUrl(base, rest), /out of the configured base URL/, rest);
});

test('over a real socket: a raw request target that would extend the host name is refused', async function () {
  const ctx = twoAccounts();
  const calls = [];
  const s = await proxy.serve(ctx, {
    port: 0,
    forward: async function (up, info) {
      calls.push(info.path);
      return { status: 200, headers: {}, body: Buffer.from('{}') };
    },
  });
  try {
    const answer = await new Promise(function (resolve, reject) {
      let text = '';
      const c = net.connect(s.port, '127.0.0.1', function () {
        c.write('POST munity://v1/messages HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}');
      });
      c.on('data', (d) => (text += d));
      c.on('end', () => resolve(text));
      c.on('error', reject);
    });
    assert.match(answer, /^HTTP\/1\.1 400 /);
    assert.deepStrictEqual(calls, []);
  } finally {
    s.server.close();
    s.server.closeAllConnections();
  }
});
