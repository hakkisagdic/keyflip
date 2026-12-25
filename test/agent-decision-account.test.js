// FAB-3189: the agent's decisions (agent.decisionModel, K1-K4) run on an account the owner chooses: the key of the
// provider profile in agent.decisionProvider, else agent.provider's key at agent.endpoint. They used to go out
// without a key, so a gateway answered 401 and the rule decided every time, also with agent.shadow off.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as agentmodel from '../src/agentmodel.js';
import * as config from '../src/config.js';
import * as provider from '../src/provider.js';
import * as judge from '../src/kfagent/judge.js';
import * as rules from '../src/kfagent/rules.js';

const K2 = { busyCount: 1, elapsedMs: 1000, turnWaitMs: 600000 };
const KS_KEY = 'ks-FAKE-EXAMPLE-0001';
const API_KEY = 'sk-FAKE-EXAMPLE-0002';

function setup(t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  provider.add(ctx, 'keysmith-agent', { baseUrl: 'http://127.0.0.1:8787', key: KS_KEY });
  provider.add(ctx, 'second-api', { baseUrl: 'https://api.example.com', key: API_KEY });
  config.set(ctx, 'agent.decisionModel', 'small-model');
  config.set(ctx, 'agent.shadow', false);
  return ctx;
}

// A gateway that answers 'now' (the rule says 'wait') only to the key it knows.
function gateway(key, answer) {
  const calls = [];
  const fetch = async function (url, init) {
    calls.push({ url: url, auth: init.headers.Authorization || null });
    const ok = init.headers.Authorization === 'Bearer ' + key;
    const text = JSON.stringify({ choices: [{ message: { content: answer || '{"choice":"now"}' } }] });
    return { ok: ok, status: ok ? 200 : 401, text: async () => text };
  };
  return { fetch: fetch, calls: calls };
}

test('the decision goes out with the key of agent.provider when it is at agent.endpoint', async function (t) {
  const ctx = setup(t);
  const gw = gateway(KS_KEY);
  const r = await rules.decide('K2', K2, { ctx: ctx, fetch: gw.fetch });
  assert.deepStrictEqual(gw.calls, [{ url: 'http://127.0.0.1:8787/v1/chat/completions', auth: 'Bearer ' + KS_KEY }]);
  assert.deepStrictEqual([r.choice, r.source, r.provider], ['now', 'model', 'keysmith-agent']);
});

test("a key never goes to another address than its profile's", async function (t) {
  const ctx = setup(t);
  config.set(ctx, 'agent.endpoint', 'http://127.0.0.1:9999');
  const gw = gateway(KS_KEY);
  const r = await rules.decide('K2', K2, { ctx: ctx, fetch: gw.fetch });
  assert.deepStrictEqual(gw.calls, [{ url: 'http://127.0.0.1:9999/v1/chat/completions', auth: null }]);
  assert.deepStrictEqual([r.choice, r.source, r.reason], ['wait', 'rule', 'HTTP 401']);
  // and an endpoint the caller names gets no key of ours either
  const own = gateway(KS_KEY);
  await rules.decide('K2', K2, { ctx: ctx, fetch: own.fetch, endpoint: 'http://127.0.0.1:8787' });
  assert.strictEqual(own.calls[0].auth, null);
});

test('agent.decisionProvider chooses the account: its address and its key', async function (t) {
  const ctx = setup(t);
  config.set(ctx, 'agent.decisionProvider', 'second-api');
  const gw = gateway(API_KEY, '```json\n{"choice":"now"}\n```');
  const r = await rules.decide('K2', K2, { ctx: ctx, fetch: gw.fetch });
  assert.deepStrictEqual(gw.calls, [{ url: 'https://api.example.com/v1/chat/completions', auth: 'Bearer ' + API_KEY }]);
  assert.deepStrictEqual([r.choice, r.source, r.provider], ['now', 'model', 'second-api']);
  assert.ok(!JSON.stringify(r).includes('FAKE-EXAMPLE'), 'the result carries no key');
});

test('a chosen profile that cannot be used asks nobody and says why', async function (t) {
  const ctx = setup(t);
  const gw = gateway(KS_KEY);
  const ask = () => rules.decide('K2', K2, { ctx: ctx, fetch: gw.fetch });
  config.set(ctx, 'agent.decisionProvider', 'missing');
  assert.match((await ask()).reason, /no provider profile 'missing'/);
  provider.add(ctx, 'login', { baseUrl: 'https://api.example.com', key: 'sk-ant-oat01-FAKE' });
  config.set(ctx, 'agent.decisionProvider', 'login');
  const r = await ask();
  assert.match(r.reason, /subscription OAuth token/);
  assert.deepStrictEqual([r.choice, r.source, r.provider], ['wait', 'rule', 'login']);
  assert.deepStrictEqual(gw.calls, []);
});

test('the shadow log names the profile that paid and why there was no answer, never the key', function (t) {
  const ctx = setup(t);
  judge.recordShadow(ctx, { point: 'K2', rule: 'wait', provider: 'second-api', reason: 'HTTP 401', ms: 1 });
  const rec = JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'agent', 'shadow.jsonl'), 'utf8'));
  assert.deepStrictEqual([rec.provider, rec.reason, rec.outcome], ['second-api', 'HTTP 401', 'fallback']);
});

test('the hint for a missing profile gives a command that stores the key', async function (t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const hints = (await agentmodel.candidates(ctx)).filter((c) => /provider add/.test(c.reason)).map((c) => c.reason);
  assert.strictEqual(hints.length, 2);
  hints.forEach((h) => assert.match(h, /--base-url http\S+ --key-file -/)); // --key-stdin was no option: no key was saved
});

test('the advice says which profile answered', async function (t) {
  const ctx = setup(t);
  config.set(ctx, 'agent.models', 'claude-api');
  config.set(ctx, 'agent.apiProvider', 'second-api');
  const post = async () => ({ choices: [{ message: { content: 'all quiet' } }] });
  const r = await agentmodel.complete(ctx, 'sys', 'table', { post: post });
  assert.deepStrictEqual([r.via, r.provider], ['claude-api', 'second-api']);
});
