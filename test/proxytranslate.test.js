// Protocol translation in the failover proxy (FAB-3374): OpenAI chat/completions and responses clients on an
// Anthropic-style provider, Claude Code on an OpenAI-style one; tool calls and streaming in every direction,
// on the proxy's one request path (guard, routing, virtual keys and failover included).
import test from 'node:test';
import assert from 'node:assert';
import http from 'http';
import * as proxy from '../src/proxy.js';
import * as translate from '../src/proxytranslate.js';
import * as virtualkeys from '../src/virtualkeys.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as provider from '../src/provider.js';
import { makeCtx, writeClaude } from './helpers.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const CREATED = T0 / 1000;

function setup(opts) {
  opts = opts || {};
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'a@x.com' }, userID: 'u1' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TA' } }));
  core.addCurrent(ctx);
  if (opts.provider !== false) {
    provider.add(
      ctx,
      'p',
      Object.assign({ baseUrl: 'http://127.0.0.1:9', key: 'FAKE-provider-key', compat: opts.compat }, opts.provider),
    );
    provider.use(ctx, 'p');
  }
  if (opts.on !== false) config.set(ctx, 'proxy.translate', true);
  return ctx;
}

function fakeRes() {
  return {
    text: '',
    writes: 0,
    writeHead: function (s, h) {
      assert.strictEqual(this.statusCode, undefined, 'one status line');
      this.statusCode = s;
      this.headers = h || {};
    },
    write: function (c) {
      assert.ok(this.statusCode, 'no body before the status line');
      this.writes++;
      this.text += c;
      return true;
    },
    end: function (c) {
      assert.ok(this.statusCode, 'no body before the status line');
      if (c != null) this.text += c;
    },
    on: function () {},
  };
}

// One request; `reply` is what the upstream answers. -> { res, sent (parsed), info, calls }
async function send(ctx, path, body, reply, opts) {
  opts = opts || {};
  const out = { res: fakeRes(), calls: 0, sent: null, info: null };
  await proxy.handleRequest(
    ctx,
    {
      method: opts.method || 'POST',
      path: path,
      headers: Object.assign({ 'content-type': 'application/json', 'accept-encoding': 'gzip' }, opts.headers),
      body: Buffer.from(JSON.stringify(body)),
    },
    out.res,
    {
      now: function () {
        return T0;
      },
      forward: async function (up, info) {
        out.calls++;
        out.info = info;
        out.sent = JSON.parse(info.body.toString() || 'null');
        return typeof reply === 'function' ? reply(out.calls) : reply;
      },
    },
  );
  out.json = out.res.text[0] === '{' ? JSON.parse(out.res.text) : null;
  return out;
}

function json(o, status) {
  return {
    status: status || 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(o)),
  };
}
function sse(list) {
  const text = list
    .map(function (d) {
      if (typeof d === 'string') return 'data: ' + d + '\n\n';
      return (d.type ? 'event: ' + d.type + '\n' : '') + 'data: ' + JSON.stringify(d) + '\n\n';
    })
    .join('');
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(text) };
}
// The `data:` values of an SSE text, parsed.
function events(text) {
  return text
    .split('\n')
    .filter(function (l) {
      return l.indexOf('data: ') === 0;
    })
    .map(function (l) {
      return l === 'data: [DONE]' ? '[DONE]' : JSON.parse(l.slice(6));
    });
}

const TOOL_SCHEMA = { type: 'object', properties: { city: { type: 'string' } } };
const ANSWER = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-x',
  content: [
    { type: 'thinking', thinking: 'private', signature: 'c2ln' },
    { type: 'text', text: 'Let me look.' },
    { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Izmir' } },
  ],
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 7 },
};
// The same answer as Anthropic streams it, the tool input in two pieces.
const ANSWER_EVENTS = [
  { type: 'message_start', message: Object.assign({}, ANSWER, { content: [], stop_reason: null }) },
  { type: 'ping' },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Let me ' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'look.' } },
  { type: 'content_block_stop', index: 1 },
  {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} },
  },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"Izmir"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];

const CHAT = {
  model: 'claude-x',
  messages: [
    { role: 'system', content: 'Be brief.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Weather?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Izmir"}' } },
        { id: 'call_2', type: 'function', function: { name: 'weather', arguments: 'not json' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    { role: 'tool', tool_call_id: 'call_2', content: 'unknown' },
    { role: 'user', content: 'And now?' },
  ],
  tools: [{ type: 'function', function: { name: 'weather', description: 'd', parameters: TOOL_SCHEMA } }],
  tool_choice: 'required',
  parallel_tool_calls: false,
  max_completion_tokens: 100,
  temperature: 1.7,
  stop: 'END',
  user: 'u-9',
  seed: 5,
};

test('off by default: an OpenAI-style request is not translated', async function () {
  const ctx = setup({ on: false });
  const r = await send(ctx, '/v1/chat/completions', CHAT, json({ ok: 1 }));
  assert.strictEqual(r.info.path, '/v1/chat/completions');
  assert.deepStrictEqual(r.sent, CHAT);
  assert.deepStrictEqual(r.json, { ok: 1 });
});

test('chat/completions on an Anthropic provider: request and answer, tool calls included', async function () {
  const ctx = setup();
  const r = await send(ctx, '/v1/chat/completions', CHAT, json(ANSWER), { headers: { 'openai-beta': 'x' } });
  assert.strictEqual(r.info.path, '/v1/messages');
  assert.strictEqual(r.info.headers['anthropic-version'], '2023-06-01');
  assert.strictEqual(r.info.headers['openai-beta'], undefined);
  assert.strictEqual(r.info.headers['accept-encoding'], 'identity');
  assert.deepStrictEqual(r.sent, {
    model: 'claude-x',
    system: 'Be brief.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Weather?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Izmir' } },
          { type: 'tool_use', id: 'call_2', name: 'weather', input: { arguments: 'not json' } },
        ],
      },
      {
        role: 'user', // both results and the next question are one turn, results first
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'sunny' }] },
          { type: 'tool_result', tool_use_id: 'call_2', content: [{ type: 'text', text: 'unknown' }] },
          { type: 'text', text: 'And now?' },
        ],
      },
    ],
    max_tokens: 100,
    stop_sequences: ['END'],
    tools: [{ name: 'weather', input_schema: TOOL_SCHEMA, description: 'd' }],
    tool_choice: { type: 'any', disable_parallel_tool_use: true },
    temperature: 1,
    metadata: { user_id: 'u-9' },
  });
  assert.strictEqual(r.res.headers['x-keyflip-dropped'], 'seed');
  assert.deepStrictEqual(r.json, {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: CREATED,
    model: 'claude-x',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: 'Let me look.',
          refusal: null,
          tool_calls: [
            { id: 'toolu_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Izmir"}' } },
          ],
        },
        logprobs: null,
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22, prompt_tokens_details: { cached_tokens: 5 } },
  });
  const st = proxy.stats(ctx).byAccount.a;
  assert.deepStrictEqual([st.inputTokens, st.cacheReadTokens, st.outputTokens], [10, 5, 7]);
});

test('chat/completions streaming: text and tool-call chunks, one finish, usage when asked, [DONE] last', async function () {
  const ctx = setup();
  const body = Object.assign({}, CHAT, { stream: true, stream_options: { include_usage: true } });
  const r = await send(ctx, '/v1/chat/completions', body, sse(ANSWER_EVENTS));
  assert.strictEqual(r.sent.stream, true);
  assert.match(r.res.headers['content-type'], /^text\/event-stream/);
  const list = events(r.res.text);
  assert.strictEqual(list.pop(), '[DONE]');
  const last = list.pop();
  assert.deepStrictEqual(last.choices, []);
  assert.strictEqual(last.usage.total_tokens, 22);
  const deltas = list.map(function (c) {
    assert.strictEqual(c.object, 'chat.completion.chunk');
    return c.choices[0].delta;
  });
  assert.deepStrictEqual(deltas, [
    { role: 'assistant', content: '' },
    { content: 'Let me ' },
    { content: 'look.' },
    { tool_calls: [{ index: 0, id: 'toolu_1', type: 'function', function: { name: 'weather', arguments: '' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '"Izmir"}' } }] },
    {},
  ]);
  assert.strictEqual(list[list.length - 1].choices[0].finish_reason, 'tool_calls');
  assert.ok(r.res.text.indexOf('private') === -1, 'thinking is not part of an OpenAI answer');
});

const RESPONSES = {
  model: 'claude-x',
  instructions: 'Be brief.',
  input: [
    { role: 'user', content: [{ type: 'input_text', text: 'Weather?' }] },
    { type: 'reasoning', summary: [] },
    { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Izmir"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
  ],
  tools: [{ type: 'function', name: 'weather', parameters: TOOL_SCHEMA, strict: true }],
  tool_choice: { type: 'function', name: 'weather' },
  text: { format: { type: 'json_schema', name: 'n', schema: TOOL_SCHEMA } },
  store: false,
};

test('responses on an Anthropic provider: request and answer, tool calls included', async function () {
  const r = await send(setup(), '/v1/responses', RESPONSES, json(ANSWER));
  assert.deepStrictEqual(r.sent, {
    model: 'claude-x',
    system: 'Be brief.',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Weather?' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Izmir' } }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'sunny' }] }],
      },
    ],
    max_tokens: 8192,
    output_config: { format: { type: 'json_schema', schema: TOOL_SCHEMA } },
    tools: [{ name: 'weather', input_schema: TOOL_SCHEMA }],
    tool_choice: { type: 'tool', name: 'weather' },
  });
  assert.strictEqual(r.json.object, 'response');
  assert.strictEqual(r.json.status, 'completed');
  assert.deepStrictEqual(r.json.output, [
    {
      id: 'msg_1_0',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Let me look.', annotations: [] }],
    },
    {
      id: 'fc_1_1',
      type: 'function_call',
      status: 'completed',
      call_id: 'toolu_1',
      name: 'weather',
      arguments: '{"city":"Izmir"}',
    },
  ]);
  assert.strictEqual(r.json.usage.total_tokens, 22);
  const cut = Object.assign({}, ANSWER, { content: [{ type: 'text', text: 'x' }], stop_reason: 'max_tokens' });
  const short = await send(setup(), '/v1/responses', { model: 'm', input: 'hi' }, json(cut));
  assert.strictEqual(short.json.status, 'incomplete');
  assert.deepStrictEqual(short.json.incomplete_details, { reason: 'max_output_tokens' });
});

test('responses streaming: the event sequence, and its last event equals the whole answer', async function () {
  const ctx = setup();
  const r = await send(ctx, '/v1/responses', Object.assign({ stream: true }, RESPONSES), sse(ANSWER_EVENTS));
  const list = events(r.res.text);
  assert.deepStrictEqual(
    list.map((e) => e.type.replace('response.', '')),
    [
      'created',
      'in_progress',
      'output_item.added',
      'content_part.added',
      'output_text.delta',
      'output_text.delta',
      'output_text.done',
      'content_part.done',
      'output_item.done',
      'output_item.added',
      'function_call_arguments.delta',
      'function_call_arguments.delta',
      'function_call_arguments.done',
      'output_item.done',
      'completed',
    ],
  );
  list.forEach(function (e, i) {
    assert.strictEqual(e.sequence_number, i);
  });
  const whole = await send(ctx, '/v1/responses', RESPONSES, json(ANSWER));
  assert.deepStrictEqual(list[list.length - 1].response, whole.json);
  assert.deepStrictEqual(list[13].item, whole.json.output[1]);
});

const MESSAGES = {
  model: 'qwen3',
  system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
  max_tokens: 50,
  thinking: { type: 'adaptive' },
  metadata: { user_id: 'u' },
  messages: [
    { role: 'user', content: 'Weather?' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private', signature: 'c2ln' },
        { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Izmir' } },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          is_error: true,
          content: [
            { type: 'text', text: 'no map' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
        { type: 'text', text: 'Again' },
      ],
    },
  ],
  tools: [{ name: 'weather', description: 'd', input_schema: TOOL_SCHEMA }],
  tool_choice: { type: 'any' },
};
const CHAT_ANSWER = {
  id: 'chatcmpl-1',
  model: 'qwen3',
  choices: [
    {
      index: 0,
      finish_reason: 'stop', // what a local server says after a tool call
      message: {
        role: 'assistant',
        content: 'Let me look.',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Izmir"}' } }],
      },
    },
  ],
  usage: { prompt_tokens: 15, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 5 } },
};
const CHAT_CHUNKS = [
  { id: 'chatcmpl-1', model: 'qwen3', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
  { id: 'chatcmpl-1', model: 'qwen3', choices: [{ index: 0, delta: { content: 'Let me ' } }] },
  { id: 'chatcmpl-1', model: 'qwen3', choices: [{ index: 0, delta: { content: 'look.' } }] },
  {
    id: 'chatcmpl-1',
    model: 'qwen3',
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'weather', arguments: '{"city":' } }] },
      },
    ],
  },
  {
    id: 'chatcmpl-1',
    model: 'qwen3',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Izmir"}' } }] } }],
  },
  { id: 'chatcmpl-1', model: 'qwen3', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  { id: 'chatcmpl-1', model: 'qwen3', choices: [], usage: CHAT_ANSWER.usage },
  '[DONE]',
];
const AS_MESSAGE = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'qwen3',
  content: [
    { type: 'text', text: 'Let me look.' },
    { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Izmir' } },
  ],
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 7 },
};

test('Claude Code on an OpenAI-style provider: request and answer, tool calls included', async function () {
  const ctx = setup({ compat: 'openai', provider: { baseUrl: 'http://127.0.0.1:9/v1' } });
  const r = await send(ctx, '/v1/messages?beta=true', MESSAGES, json(CHAT_ANSWER), {
    headers: { 'anthropic-beta': 'x', 'anthropic-version': '2023-06-01' },
  });
  assert.strictEqual(r.info.path, '/chat/completions', 'the base URL already ends in /v1');
  assert.strictEqual(r.info.headers['anthropic-beta'], undefined);
  assert.deepStrictEqual(r.sent, {
    model: 'qwen3',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Izmir"}' } }],
      },
      { role: 'tool', tool_call_id: 'toolu_1', content: 'Error: no map' },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'text', text: 'Again' },
        ],
      },
    ],
    max_tokens: 50,
    tools: [{ type: 'function', function: { name: 'weather', parameters: TOOL_SCHEMA, description: 'd' } }],
    tool_choice: 'required',
  });
  assert.strictEqual(r.res.headers['x-keyflip-dropped'], 'thinking');
  assert.deepStrictEqual(r.json, AS_MESSAGE);
  const st = proxy.stats(ctx).byAccount.a;
  assert.deepStrictEqual([st.inputTokens, st.cacheReadTokens, st.outputTokens], [10, 5, 7]);
  const root = await send(setup({ compat: 'openai' }), '/v1/messages', MESSAGES, json(CHAT_ANSWER));
  assert.strictEqual(root.info.path, '/v1/chat/completions');
});

test('Claude Code on an OpenAI-style provider, streaming: the events rebuild the same message', async function () {
  const ctx = setup({ compat: 'openai' });
  const r = await send(ctx, '/v1/messages', Object.assign({ stream: true }, MESSAGES), sse(CHAT_CHUNKS));
  assert.deepStrictEqual(r.sent.stream_options, { include_usage: true });
  const list = events(r.res.text);
  assert.match(r.res.text, /^event: message_start\n/);
  const acc = translate.createAccumulator();
  list.forEach(acc.push);
  assert.deepStrictEqual(acc.message(), AS_MESSAGE);
  assert.deepStrictEqual(
    list.filter((e) => e.type === 'content_block_stop').map((e) => e.index),
    [0, 1],
  );
});

test('an OpenAI-style client on an OpenAI-style provider passes through unchanged', async function () {
  const ctx = setup({ compat: 'openai', provider: { baseUrl: 'http://127.0.0.1:9/v1' } });
  const r = await send(ctx, '/v1/chat/completions', CHAT, json(CHAT_ANSWER));
  assert.strictEqual(r.info.path, '/chat/completions');
  assert.deepStrictEqual(r.sent, CHAT);
  assert.deepStrictEqual(r.json, CHAT_ANSWER);
});

test('a server that ignores `stream`, or streams unasked, still serves the client what it asked for', async function () {
  const ctx = setup();
  const wanted = await send(ctx, '/v1/chat/completions', Object.assign({}, CHAT, { stream: true }), json(ANSWER));
  const list = events(wanted.res.text);
  assert.strictEqual(list[list.length - 1], '[DONE]');
  assert.strictEqual(list[list.length - 2].choices[0].finish_reason, 'tool_calls');
  const unasked = await send(ctx, '/v1/chat/completions', CHAT, sse(ANSWER_EVENTS));
  assert.strictEqual(unasked.json.choices[0].message.content, 'Let me look.');
  assert.match(unasked.res.headers['content-type'], /json/);
});

test('a broken-off or failing stream ends in an error the client can see, never in a clean finish', async function () {
  const ctx = setup();
  const streamed = Object.assign({}, CHAT, { stream: true });
  const cut = events((await send(ctx, '/v1/chat/completions', streamed, sse(ANSWER_EVENTS.slice(0, 8)))).res.text);
  assert.match(cut[cut.length - 1].error.message, /early/);
  const failing = ANSWER_EVENTS.slice(0, 8).concat([
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
  ]);
  const said = events(
    (await send(ctx, '/v1/responses', { model: 'm', input: 'x', stream: true }, sse(failing))).res.text,
  );
  assert.strictEqual(said[said.length - 1].type, 'response.failed');
  assert.strictEqual(said[said.length - 1].response.error.message, 'Overloaded');
  const whole = await send(ctx, '/v1/chat/completions', CHAT, sse(ANSWER_EVENTS.slice(0, 8)));
  assert.strictEqual(whole.res.statusCode, 502, 'not streamed: the status can still say so');
  const local = setup({ compat: 'openai' });
  const half = await send(
    local,
    '/v1/messages',
    Object.assign({ stream: true }, MESSAGES),
    sse(CHAT_CHUNKS.slice(0, 3)),
  );
  assert.strictEqual(events(half.res.text).pop().type, 'error');
});

test('an upstream error keeps its status and reaches the client in its own shape', async function () {
  const bad = json({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: too large' } }, 400);
  const r = await send(setup(), '/v1/chat/completions', CHAT, bad);
  assert.strictEqual(r.res.statusCode, 400);
  assert.deepStrictEqual(r.json, {
    error: { message: 'max_tokens: too large', type: 'invalid_request_error', param: null, code: null },
  });
  const local = setup({ compat: 'openai' });
  const html = await send(local, '/v1/messages', MESSAGES, { status: 400, headers: {}, body: Buffer.from('<html>') });
  assert.deepStrictEqual(html.json, {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'the provider answered with status 400' },
  });
});

test('what the other side cannot do is refused by name and never sent', async function () {
  const user = [{ role: 'user', content: 'x' }];
  const cases = [
    ['/v1/chat/completions', { model: 'm', messages: user, n: 2 }, /\bn\b/],
    ['/v1/chat/completions', { model: 'm', messages: user, response_format: { type: 'json_object' } }, /json_object/],
    [
      '/v1/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: [{ type: 'input_audio' }] }] },
      /input_audio/,
    ],
    ['/v1/chat/completions', { messages: user }, /model/],
    ['/v1/chat/completions', { model: 'm', messages: [] }, /no message/],
    ['/v1/responses', { model: 'm', input: 'x', previous_response_id: 'r' }, /previous_response_id/],
    ['/v1/responses', { model: 'm', input: 'x', tools: [{ type: 'web_search' }] }, /web_search/],
  ];
  const ctx = setup();
  for (const c of cases) {
    const r = await send(ctx, c[0], c[1], json(ANSWER));
    assert.strictEqual(r.res.statusCode, 400);
    assert.match(r.json.error.message, c[2]);
    assert.strictEqual(r.calls, 0);
  }
  const local = setup({ compat: 'openai' });
  const search = Object.assign({}, MESSAGES, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] });
  assert.strictEqual((await send(local, '/v1/messages', search, json(CHAT_ANSWER))).res.statusCode, 400);
  assert.strictEqual((await send(local, '/v1/messages/count_tokens', MESSAGES, json({}))).res.statusCode, 404);
  assert.strictEqual((await send(ctx, '/v1/responses/r1', {}, json({}), { method: 'GET' })).res.statusCode, 404);
});

test('a Claude subscription login never gets a translated request, however the path is written', async function () {
  const ctx = setup({ provider: false });
  for (const p of ['/v1/chat/completions', '/v1/responses', '/v1/./chat//completions', '/v1/%63hat/completions/']) {
    const r = await send(ctx, p, CHAT, json(ANSWER));
    assert.strictEqual(r.res.statusCode, 403, p);
    assert.strictEqual(r.calls, 0);
    assert.match(r.json.error.message, /subscription/);
    assert.strictEqual(r.json.type, undefined, 'in the shape an OpenAI client reads');
  }
});

test('the guard, routing transforms and virtual keys work on a translated request', async function () {
  const ctx = setup({ compat: 'openai' });
  config.set(ctx, 'proxy.guard', 'mask');
  const made = virtualkeys.create(ctx, { label: 'a', usd: 1 });
  const body = Object.assign({}, MESSAGES, { messages: [{ role: 'user', content: 'mail someone@example.com' }] });
  const r = await send(ctx, '/v1/messages', body, json(CHAT_ANSWER), { headers: { 'x-api-key': made.secret } });
  assert.strictEqual(r.sent.messages[1].content, 'mail [REDACTED:email]');
  assert.ok(virtualkeys.list(ctx)[0].spentUsd > 0);
  const other = setup();
  config.set(other, 'proxy.guard', 'block');
  const chat = { model: 'm', messages: [{ role: 'user', content: 'someone@example.com' }] };
  const blocked = await send(other, '/v1/chat/completions', chat, json(ANSWER));
  assert.strictEqual(blocked.res.statusCode, 400);
  assert.strictEqual(blocked.calls, 0);
  assert.match(blocked.json.error.message, /guard/);
});

test('tool calls without arguments and servers that number every call 0', function () {
  const chat = translate.createAnswer({
    from: 'anthropic',
    client: 'chat',
    inStream: true,
    outStream: true,
    created: 1,
  });
  const none = ANSWER_EVENTS.filter((e) => !(e.delta && e.delta.type === 'input_json_delta'));
  const args = events(chat.push(sse(none).body) + chat.end())
    .filter((e) => e !== '[DONE]' && e.choices[0].delta.tool_calls)
    .map((e) => e.choices[0].delta.tool_calls[0].function.arguments)
    .join('');
  assert.strictEqual(args, '{}');
  let message = null;
  const zero = translate.createAnswer({
    from: 'openai',
    client: null,
    inStream: true,
    outStream: true,
    created: 1,
    onMessage: function (m) {
      message = m;
    },
  });
  const call = function (id, a) {
    const c = { index: 0, id: id, function: { name: 'f', arguments: a } };
    return { model: 'g', choices: [{ index: 0, delta: { tool_calls: [c] } }] };
  };
  zero.push(
    sse([call('a', '{"n":1}'), call('b', '{"n":2}'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]).body,
  );
  zero.end();
  assert.deepStrictEqual(
    message.content.map((b) => [b.id, b.input.n]),
    [
      ['a', 1],
      ['b', 2],
    ],
  );
  assert.strictEqual(message.stop_reason, 'tool_use');
});

test('over real sockets the stream arrives piece by piece, cut anywhere, UTF-8 included', async function () {
  const ctx = setup({ provider: false });
  const list = ANSWER_EVENTS.map(function (e) {
    return e.delta && e.delta.type === 'text_delta'
      ? Object.assign({}, e, { delta: { type: 'text_delta', text: 'şğ€😀' } })
      : e;
  });
  const raw = sse(list).body;
  let resume = null;
  const upstream = http.createServer(function (req, res) {
    req.resume();
    req.on('end', function () {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const half = raw.indexOf(Buffer.from('😀')) + 2; // inside a character
      for (let i = 0; i < half; i += 7) res.write(raw.subarray(i, Math.min(half, i + 7)));
      resume = function () {
        res.end(raw.subarray(half));
      };
    });
  });
  await new Promise(function (resolve) {
    upstream.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  provider.add(ctx, 'p', { baseUrl: 'http://127.0.0.1:' + upstream.address().port, key: 'FAKE-provider-key' });
  provider.use(ctx, 'p');
  const s = await proxy.serve(ctx, { port: 0 });
  try {
    const r = await fetch('http://127.0.0.1:' + s.port + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(Object.assign({}, CHAT, { stream: true })),
    });
    let text = '';
    const decoder = new TextDecoder();
    for await (const c of r.body) {
      text += decoder.decode(c, { stream: true });
      if (resume && text) {
        resume(); // the first chunk came before the upstream had finished
        resume = null;
      }
    }
    const said = events(text)
      .filter((e) => e !== '[DONE]' && e.choices[0].delta.content)
      .map((e) => e.choices[0].delta.content);
    assert.deepStrictEqual(said, ['şğ€😀', 'şğ€😀']);
  } finally {
    s.server.close();
    s.server.closeAllConnections();
    upstream.close();
    upstream.closeAllConnections();
  }
});
