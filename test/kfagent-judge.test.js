import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import { makeCtx, assertPrivateMode } from './helpers.js';
import * as config from '../src/config.js';
import * as rules from '../src/kfagent/rules.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as judgeMod from '../src/kfagent/judge.js';

function withTempCtx(fn, overrides) {
  const ctx = makeCtx(overrides);
  return Promise.resolve()
    .then(function () {
      return fn(ctx);
    })
    .finally(function () {
      fs.rmSync(ctx.home, { recursive: true, force: true });
    });
}

function makeOkResponse(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    text: async function () {
      return text;
    },
    json: async function () {
      return typeof payload === 'string' ? JSON.parse(payload) : payload;
    },
  };
}

function makeStatusResponse(status, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  return {
    ok: status >= 200 && status < 300,
    status: status,
    text: async function () {
      return text;
    },
    json: async function () {
      return JSON.parse(text);
    },
  };
}

test('optionsFor builds allowed options per point and isOllayaModel detects laya/clef', function () {
  assert.deepStrictEqual(
    judgeMod.optionsFor('K1', {
      candidates: [
        { name: 'acct-1', available: true },
        { name: 'acct-2', available: false },
        { name: 'acct-3', available: true },
        { name: 'acct-1', available: true },
      ],
    }),
    ['acct-1', 'acct-3'],
  );
  assert.deepStrictEqual(judgeMod.optionsFor('K1', { candidates: [] }), []);
  assert.deepStrictEqual(judgeMod.optionsFor('K2', {}), ['now', 'wait', 'notify']);
  assert.deepStrictEqual(judgeMod.optionsFor('K3', {}), ['normal', 'anomaly']);
  assert.deepStrictEqual(judgeMod.optionsFor('K4', {}), ['safe-confirm', 'sso', 'needs-person', 'unknown']);
  assert.deepStrictEqual(judgeMod.optionsFor('K9', {}), []);

  assert.strictEqual(judgeMod.isOllayaModel('laya:multilingual'), true);
  assert.strictEqual(judgeMod.isOllayaModel('laya'), true);
  assert.strictEqual(judgeMod.isOllayaModel('clef'), true);
  assert.strictEqual(judgeMod.isOllayaModel('clef:latest'), true);
  assert.strictEqual(judgeMod.isOllayaModel('qwen2.5:0.5b'), false);
});

test('arm routing: B uses /v1/chat/completions with JSON schema; C/D use /v1/systemone', async function () {
  const calls = [];
  const fakeFetch = async function (url, init) {
    const body = JSON.parse(init.body);
    calls.push({ url: url, body: body, method: init.method });
    if (url.endsWith('/v1/chat/completions')) {
      return makeOkResponse({
        choices: [{ message: { content: JSON.stringify({ choice: 'wait' }) } }],
      });
    }
    if (url.endsWith('/v1/systemone')) {
      if (body.model === 'laya:multilingual') {
        return makeOkResponse({ answers: ['now'] });
      }
      return makeOkResponse({ decisions: [{ option: 'notify' }] });
    }
    return makeStatusResponse(404);
  };

  const bChoice = await judgeMod.judge(
    'K2',
    { busyCount: 2, elapsedMs: 1000, turnWaitMs: 600000 },
    { model: 'qwen2.5:0.5b', endpoint: 'http://127.0.0.1:8787/', timeoutMs: 500, fetch: fakeFetch },
  );
  assert.strictEqual(bChoice, 'wait');
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:8787/v1/chat/completions');
  assert.strictEqual(calls[0].body.temperature, 0);
  assert.strictEqual(calls[0].body.response_format.type, 'json_schema');
  assert.deepStrictEqual(calls[0].body.response_format.json_schema.schema.properties.choice.enum, [
    'now',
    'wait',
    'notify',
  ]);

  const cChoice = await judgeMod.judge(
    'K2',
    { busyCount: 0, elapsedMs: 0, turnWaitMs: 600000 },
    { model: 'laya:multilingual', endpoint: 'http://127.0.0.1:8787', timeoutMs: 500, fetch: fakeFetch },
  );
  assert.strictEqual(cChoice, 'now');
  assert.strictEqual(calls[1].url, 'http://127.0.0.1:8787/v1/systemone');
  assert.strictEqual(calls[1].body.model, 'laya:multilingual');
  assert.deepStrictEqual(calls[1].body.questions[0].options, ['now', 'wait', 'notify']);

  const dChoice = await judgeMod.judge(
    'K2',
    { busyCount: 1, elapsedMs: 10, turnWaitMs: 600000 },
    { model: 'clef', endpoint: 'http://127.0.0.1:8787', timeoutMs: 500, fetch: fakeFetch },
  );
  assert.strictEqual(dChoice, 'notify');
  assert.strictEqual(calls[2].url, 'http://127.0.0.1:8787/v1/systemone');
  assert.strictEqual(calls[2].body.model, 'clef');
});

test('parseModelResponse tolerates varied systemone shapes and rejects garbage', function () {
  assert.strictEqual(judgeMod.parseModelResponse('normal', true), 'normal');
  assert.strictEqual(judgeMod.parseModelResponse({ choice: 'anomaly' }, true), 'anomaly');
  assert.strictEqual(judgeMod.parseModelResponse({ answer: 'wait' }, true), 'wait');
  assert.strictEqual(judgeMod.parseModelResponse({ decision: 'now' }, true), 'now');
  assert.strictEqual(judgeMod.parseModelResponse({ result: 'sso' }, true), 'sso');
  assert.strictEqual(judgeMod.parseModelResponse({ output: 'unknown' }, true), 'unknown');
  assert.strictEqual(judgeMod.parseModelResponse({ answers: [{ value: 'acct-2' }] }, true), 'acct-2');
  assert.strictEqual(judgeMod.parseModelResponse({ results: [{ label: 'safe-confirm' }] }, true), 'safe-confirm');
  assert.strictEqual(judgeMod.parseModelResponse({ choices: [{ text: 'needs-person' }] }, true), 'needs-person');
  assert.strictEqual(judgeMod.parseModelResponse({ unexpected: 42 }, true), null);
  assert.strictEqual(judgeMod.parseModelResponse(null, true), null);
});

test('outbound question masks sensitive email, token, and user path in K4/K1 state', async function () {
  const secretTok = 'sk-ant-' + 'oat01-FAKE_OUTBOUND_TOK_123';
  const fakeEmail = 'person' + '@example.test';
  const fakePath = '/Users/fakeuser/private/project';
  let sentPayload = '';

  const fakeFetch = async function (_url, init) {
    sentPayload = init.body;
    return makeOkResponse({ choices: [{ message: { content: JSON.stringify({ choice: 'needs-person' }) } }] });
  };

  await judgeMod.judge(
    'K4',
    {
      context: 'quit',
      title: 'Verify ' + fakeEmail + ' at ' + fakePath,
      text: 'Token ' + secretTok,
      buttons: ['Quit', 'Cancel'],
      hasSecureField: true,
    },
    { model: 'qwen2.5:0.5b', endpoint: 'http://127.0.0.1:8787', timeoutMs: 500, fetch: fakeFetch },
  );

  assert.strictEqual(sentPayload.includes(secretTok), false);
  assert.strictEqual(sentPayload.includes(fakeEmail), false);
  assert.strictEqual(sentPayload.includes(fakePath), false);
  assert.strictEqual(sentPayload.includes('/Users/'), false);
});

test('K1: off-enum answer, timeout, and refused connection each fall back to rule choice with source=rule', async function () {
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'agent.decisionModel', 'qwen2.5:0.5b');
    config.set(ctx, 'agent.endpoint', 'http://127.0.0.1:8787');
    config.set(ctx, 'agent.shadow', false);

    // 1. Off-enum answer
    const offEnumRes = await rules.decide(
      'K2',
      { busyCount: 2, elapsedMs: 1000, turnWaitMs: 600000 },
      {
        ctx: ctx,
        fetch: async function () {
          return makeOkResponse({
            choices: [{ message: { content: JSON.stringify({ choice: 'bogus-option' }) } }],
          });
        },
      },
    );
    assert.strictEqual(offEnumRes.choice, 'wait');
    assert.strictEqual(offEnumRes.rule, 'wait');
    assert.strictEqual(offEnumRes.source, 'rule');
    assert.strictEqual(offEnumRes.model, null);

    // 2. Timeout (fake fetch never resolves, timeoutMs = 50)
    let timeoutFetchCalls = 0;
    const timeoutRes = await rules.decide(
      'K2',
      { busyCount: 2, elapsedMs: 1000, turnWaitMs: 600000 },
      {
        ctx: ctx,
        timeoutMs: 50,
        fetch: function () {
          timeoutFetchCalls += 1;
          return new Promise(function () {});
        },
      },
    );
    assert.strictEqual(timeoutFetchCalls, 1, 'timeout path actually invoked fetch once before abandoning it');
    assert.strictEqual(timeoutRes.choice, 'wait');
    assert.strictEqual(timeoutRes.source, 'rule');
    assert.strictEqual(timeoutRes.model, null);

    // 3. Refused connection
    const refusedRes = await rules.decide(
      'K2',
      { busyCount: 2, elapsedMs: 1000, turnWaitMs: 600000 },
      {
        ctx: ctx,
        fetch: async function () {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:8787');
          err.code = 'ECONNREFUSED';
          throw err;
        },
      },
    );
    assert.strictEqual(refusedRes.choice, 'wait');
    assert.strictEqual(refusedRes.source, 'rule');
    assert.strictEqual(refusedRes.model, null);
  });
});

test('K2: shadow=true applies rule, surfaces model, writes 0600 shadow.jsonl; shadow=false applies model except K4 hard boundary', async function () {
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'agent.decisionModel', 'qwen2.5:0.5b');
    config.set(ctx, 'agent.endpoint', 'http://127.0.0.1:8787');
    config.set(ctx, 'agent.shadow', true);

    const k2State = { busyCount: 1, elapsedMs: 1000, turnWaitMs: 600000 };
    const shadowDecide = await rules.decide('K2', k2State, {
      ctx: ctx,
      fetch: async function () {
        return makeOkResponse({
          choices: [{ message: { content: JSON.stringify({ choice: 'now' }) } }],
        });
      },
    });
    assert.strictEqual(shadowDecide.shadow, true);
    assert.strictEqual(shadowDecide.choice, 'wait');
    assert.strictEqual(shadowDecide.rule, 'wait');
    assert.strictEqual(shadowDecide.model, 'now');
    assert.strictEqual(shadowDecide.source, 'rule');

    // Run desktopflow tick with model enabled in shadow mode -> writes one line to shadow.jsonl
    let running = true;
    let currentProfile = 'alpha';
    const flowRes = await desktopflow.runTick(ctx, {
      target: 'beta',
      now: function () {
        return 1800000000000;
      },
      isRunning: function () {
        return running;
      },
      hasProfile: function () {
        return true;
      },
      consolidate: function () {
        return { ok: true };
      },
      sessions: function () {
        return [{ sessionId: 's1', cliSessionId: 'c1', pid: 4242, entrypoint: 'claude-desktop', status: 'busy' }];
      },
      quit: function () {
        running = false;
      },
      open: function () {
        running = true;
      },
      apply: function (_c, target) {
        currentProfile = target;
        return { ok: true };
      },
      detect: function () {
        return { org: 'org-' + currentProfile, profile: currentProfile };
      },
      fetch: async function () {
        return makeOkResponse({
          choices: [{ message: { content: JSON.stringify({ choice: 'now' }) } }],
        });
      },
    });
    assert.strictEqual(flowRes.result, 'deferred');

    const sFile = judgeMod.shadowPath(ctx);
    assert.ok(fs.existsSync(sFile), 'shadow.jsonl must exist');
    assertPrivateMode(sFile);
    const lines = fs.readFileSync(sFile, 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.strictEqual(entry.point, 'K2');
    assert.strictEqual(entry.rule, 'wait');
    assert.strictEqual(entry.modelId, 'qwen2.5:0.5b');
    assert.strictEqual(entry.choice, 'now');
    assert.strictEqual(typeof entry.ms, 'number');
    assert.strictEqual(entry.outcome, 'disagree');

    // shadow=false: valid non-boundary answer wins
    config.set(ctx, 'agent.shadow', false);
    const liveDecide = await rules.decide('K2', k2State, {
      ctx: ctx,
      fetch: async function () {
        return makeOkResponse({
          choices: [{ message: { content: JSON.stringify({ choice: 'now' }) } }],
        });
      },
    });
    assert.strictEqual(liveDecide.shadow, false);
    assert.strictEqual(liveDecide.choice, 'now');
    assert.strictEqual(liveDecide.source, 'model');

    // shadow=false on K4 hard boundary (password window): model 'safe-confirm' stays rule-owned
    const hardRes = await rules.decide(
      'K4',
      { context: 'quit', hasPasswordField: true, buttons: ['Quit'] },
      {
        ctx: ctx,
        fetch: async function () {
          return makeOkResponse({
            choices: [{ message: { content: JSON.stringify({ choice: 'safe-confirm' }) } }],
          });
        },
      },
    );
    assert.strictEqual(hardRes.choice, 'needs-person');
    assert.strictEqual(hardRes.rule, 'needs-person');
    assert.strictEqual(hardRes.model, 'safe-confirm');
    assert.strictEqual(hardRes.source, 'rule');
  });
});

test('K5: empty agent.decisionModel makes zero fetch calls and creates no shadow.jsonl', async function () {
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'agent.decisionModel', '');
    let fetchCalls = 0;
    const spyFetch = async function () {
      fetchCalls++;
      return makeOkResponse({});
    };

    const res = await rules.decide(
      'K2',
      { busyCount: 1, elapsedMs: 100, turnWaitMs: 600000 },
      { ctx: ctx, fetch: spyFetch },
    );
    assert.strictEqual(res.choice, 'wait');
    assert.strictEqual(res.source, 'rule');
    assert.strictEqual(fetchCalls, 0);

    let running = true;
    let currentProfile = 'alpha';
    const flowRes = await desktopflow.runTick(ctx, {
      target: 'beta',
      now: function () {
        return 1800000000000;
      },
      isRunning: function () {
        return running;
      },
      hasProfile: function () {
        return true;
      },
      consolidate: function () {
        return { ok: true };
      },
      sessions: function () {
        return [{ sessionId: 's1', cliSessionId: 'c1', pid: 4242, entrypoint: 'claude-desktop', status: 'busy' }];
      },
      quit: function () {
        running = false;
      },
      open: function () {
        running = true;
      },
      apply: function (_c, target) {
        currentProfile = target;
        return { ok: true };
      },
      detect: function () {
        return { org: 'org-' + currentProfile, profile: currentProfile };
      },
      fetch: spyFetch,
    });

    assert.strictEqual(flowRes.result, 'deferred');
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(fs.existsSync(judgeMod.shadowPath(ctx)), false);
  });
});
