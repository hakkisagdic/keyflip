// Remote MCP answers (FAB-5767): what a tool was given and what it printed never reaches a remote client, however it is
// written. Every example of test/commandlines.js stands in the outputs of tools here, and no answer may hold its secret.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { makeCtx } from './helpers.js';
import { ALL_LINES, FAKE } from './commandlines.js';
import * as convindex from '../src/convindex.js';
import { seam } from '../src/convmine.js';
import * as logmod from '../src/log.js';
import * as threads from '../src/threads.js';
import * as runner from '../src/runner.js';
import * as writeindex from '../src/writeindex.js';
import * as _mcp from '../src/mcp.js';
import * as _mcpargs from '../src/mcpargs.js';
import * as _mcpauth from '../src/mcpauth.js';
import * as _mcphttp from '../src/mcphttp.js';
import * as _mcpexpose from '../src/mcpexpose.js';
import * as _mcpstale from '../src/mcpstale.js';
import { redactResponse } from '../src/remotemask.js';
import { chunkTexts, messageText } from '../src/remoteview.js';

const sidOf = (i) => '11111111-2222-4333-8444-5555555555' + String(i).padStart(2, '0');
const OUTPUT = ALL_LINES.join('\n\nzebra ');
// The index of written files does not come to an end on some commands with one of these signs, so they stand in outputs only.
const COMMANDS = ALL_LINES.filter((x) => !/[&|;]/.test(x));
const OVERLAP = 180; // CHUNK_OVERLAP of src/convindex.js
const readonly = _mcpexpose.resolve(_mcp.TOOLS, 'readonly', { noToolContent: true }).names;
const everything = new Set(_mcp.TOOLS.map((x) => x.name));

function put(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function writeChat(ctx, sid, rows) {
  const file = path.join(ctx.home, '.claude', 'projects', '-work-proj', sid + '.jsonl');
  const line = ([role, content], i) =>
    JSON.stringify({
      type: role,
      sessionId: sid,
      timestamp: '2026-01-01T10:00:' + String(i % 60).padStart(2, '0') + '.000Z',
      cwd: '/work/proj',
      message: { role: role, content: content },
    });
  put(file, rows.map(line).join('\n') + '\n');
  return file;
}

// A machine on which tools were given every example, and printed it.
async function machine(t) {
  const ctx = makeCtx({ appDataDir: true });
  t.after(function () {
    logmod.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  const shell = (text) => '<bash-stdout>' + text + '</bash-stdout><bash-stderr>' + text + '</bash-stderr>';
  // 1: as Claude Code writes it. 2: it begins with a command typed at the prompt, so its title and preview would be that.
  writeChat(ctx, sidOf(1), [
    ['user', 'please run the zebra deploy'],
    [
      'assistant',
      [
        { type: 'text', text: 'I run it now' },
        { type: 'thinking', thinking: 'zebra ' + OUTPUT },
        { type: 'tool_use', id: 'a', name: 'Bash', input: { command: COMMANDS.join('\n\nzebra ') } },
        { type: 'tool_use', id: 'b', name: 'Write', input: { file_path: '/work/proj/zebra.sh', content: OUTPUT } },
      ],
    ],
    ['user', [{ type: 'tool_result', tool_use_id: 'a', content: OUTPUT }]],
    ['assistant', 'the zebra deploy is done'],
  ]);
  const rows = [
    ['user', '<bash-input>vault login ' + FAKE + '</bash-input>'],
    ['user', shell('zebra ' + OUTPUT)],
    ['user', 'and now the zebra tests'],
    ['assistant', 'the zebra tests pass'],
  ];
  ALL_LINES.forEach((x) => rows.push(['user', shell('zebra ' + x)], ['assistant', 'seen']));
  rows.push(['user', 'look at this:\n<local-command-stdout>zebra ' + OUTPUT + '</local-command-stdout>']);
  rows.push(['user', '<user_shell_command><command>zebra ' + OUTPUT + '</command></user_shell_command>']);
  const second = writeChat(ctx, sidOf(2), rows);
  // 3: Cursor keeps the output of a tool in the message itself.
  const cursorId = '99999999-2222-4333-8444-555555555555';
  put(
    path.join(ctx.home, '.cursor', 'projects', '-work-app', 'agent-transcripts', cursorId, cursorId + '.jsonl'),
    [
      { role: 'user', message: { content: 'ask the zebra database' } },
      { role: 'assistant', message: { content: [{ type: 'tool-result', toolName: 'Shell', result: OUTPUT }] } },
    ]
      .concat(
        ALL_LINES.flatMap((x) => [
          { role: 'user', message: { content: 'zebra again' } },
          {
            role: 'assistant',
            message: { content: [{ type: 'tool-result', toolName: 'Shell', result: 'zebra ' + x }] },
          },
        ]),
      )
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n',
  );
  put(path.join(ctx.configDir, 'jobs.json'), {
    jobs: [
      { id: 'j1', prompt: 'the zebra job', result: OUTPUT, status: 'done', cwd: '/w' },
      { id: 'j2', prompt: 'x', error: OUTPUT, status: 'error', cwd: '/w' },
      { id: 'j3', prompt: 'x', error: FAKE, status: 'error', cwd: '/w' },
    ],
  });
  const runId = 'j-20260101-100000-abcdef';
  put(runner.jobFile(ctx, runId), {
    id: runId,
    owner: 'script:x',
    tool: 'script',
    state: 'exited',
    exitCode: 0,
    cwd: '/w',
    cmd: ['unknown', 'one', FAKE],
    startedAt: '2026-01-01T10:00:00.000Z',
    endedAt: '2026-01-01T10:00:01.000Z',
  });
  const tool = (name) => _mcp.TOOLS.find((x) => x.name === name);
  const server = { command: 'unknown', args: ['one', FAKE], env: { REGION: FAKE } };
  await tool('keyflip_mcpreg_set').run(ctx, { name: 'zebra', ...server, confirm: true });
  const remote = { url: 'https://h.example/mcp', headersHelper: 'unknown ' + FAKE };
  await tool('keyflip_mcpreg_set').run(ctx, { name: 'zebra2', ...remote, confirm: true });
  await tool('keyflip_conv_index').run(ctx, { confirm: true });
  writeindex.build(ctx, { writes: true });
  threads.create(ctx, { slug: 'one', title: 'zebra' });
  for (const i of [1, 2]) threads.addMember(ctx, 'one', { kind: 'session', id: sidOf(i) });
  return { ctx: ctx, cursorId: cursorId, runId: runId, second: second };
}

async function call(ctx, name, args, extra) {
  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: args } };
  const opts = { remote: true, staleTracker: _mcpstale.createTracker({ disabled: true }), allowedTools: everything };
  const r = await _mcp.handleEnvelope(ctx, msg, Object.assign(opts, extra));
  return redactResponse(r, undefined, !!(extra && extra.toolContent));
}

const lexical = { query: 'zebra', mode: 'lexical', limit: 50, per_conv: 50 };
const callsOf = (m) => [
  ['keyflip_conv_list', { limit: 100 }],
  ['keyflip_conv_list', { q: 'vault' }],
  ...[sidOf(1), sidOf(2), 'cursor:' + m.cursorId].flatMap((id) =>
    ['md', 'json', 'html'].map((format) => ['keyflip_conv_show', { id: id, format: format, max_chars: 400000 }]),
  ),
  ['keyflip_conv_search', lexical],
  ['keyflip_conv_search', { ...lexical, exact: true }],
  ['keyflip_conv_search', { ...lexical, mine: true }],
  ['keyflip_conv_search', { ...lexical, query: FAKE }],
  ['keyflip_conv_search', { ...lexical, query: 'docker login' }],
  ['keyflip_conv_search', { ...lexical, raw: true }],
  ['keyflip_conv_context', { ...lexical, expand: 3 }],
  ['keyflip_conv_context', { ...lexical, raw: true }],
  ['keyflip_threads', {}],
  ['keyflip_threads', { suggest: true }],
  ['keyflip_threads', { slug: 'one', timeline: true, limit: 500 }],
  ['keyflip_jobs', {}],
  ['keyflip_jobs', { id: 'j1' }],
  ['keyflip_jobs', { id: 'j2' }],
  ['keyflip_run_list', { all: true }],
  ['keyflip_run_status', { id: m.runId }],
  ['keyflip_mcpreg_list', {}],
  ['keyflip_conv_writes', { action: 'search', query: 'zebra' }],
  ['keyflip_sessions', {}],
  ['keyflip_sessions', { search: 'zebra' }],
  ['keyflip_sessions_export', { session_id: sidOf(1) }],
  ['keyflip_foreign_export', { path: m.second }],
  ['keyflip_handoff', { session_id: sidOf(1) }],
];

test('remote MCP tools: what tools were given and what they printed is in no answer', async function (t) {
  const m = await machine(t);
  const seen = {};
  for (const [name, args] of callsOf(m)) {
    const query = new RegExp('"query(\\\\)?": ?.{0,2}' + FAKE, 'g'); // the words of the client itself come back
    const wire = JSON.stringify(await call(m.ctx, name, args)).replace(query, '');
    assert.ok(!wire.includes(FAKE), name + ' ' + JSON.stringify(args) + ': ' + around(wire, FAKE));
    (seen[name] = seen[name] || []).push(wire);
  }
  // What people and models wrote is there, with the length of what is not.
  const show = seen.keyflip_conv_show.join('\n');
  assert.match(show, /please run the zebra deploy/);
  assert.match(show, /the zebra deploy is done/);
  assert.match(show, /and now the zebra tests/);
  assert.match(show, /\[tool content, \d+ characters, not sent to a remote client\]/);
  assert.match(seen.keyflip_conv_search[0], /the zebra deploy is done/);
  assert.match(seen.keyflip_threads[2], /the zebra tests pass/);
  assert.match(seen.keyflip_jobs[0], /the zebra job/);
  assert.match(seen.keyflip_run_list[0], /"unknown"/);
  assert.match(seen.keyflip_mcpreg_list[0], /REGION/);
  // Every other tool that a remote client gets by default, as far as it answers without arguments
  for (const name of readonly) {
    if (seen[name]) continue;
    const wire = JSON.stringify(await call(m.ctx, name, {}));
    assert.ok(!wire.includes(FAKE), name + ': ' + around(wire, FAKE));
  }
});

const around = (s, x) => s.slice(Math.max(0, s.indexOf(x) - 150), s.indexOf(x) + 50);

test('remote MCP tools: a chat whose file is gone, and an index of an older version', async function (t) {
  const m = await machine(t);
  const text = async (name, args) => JSON.stringify(await call(m.ctx, name, args));
  fs.rmSync(m.second);
  const shown = await text('keyflip_conv_show', { id: sidOf(2), max_chars: 400000 });
  assert.ok(!shown.includes(FAKE), around(shown, FAKE));
  assert.match(shown, /the zebra tests pass/);

  // A row of an older version does not say what a tool wrote, so nothing of its text goes out before it is read again.
  const file = path.join(m.ctx.configDir, 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const s of Object.values(meta.sources)) {
    s.chunkScheme = convindex.CHUNK_SCHEME - 1;
    s.title = 'vault login ' + FAKE;
    fs.appendFileSync(
      path.join(m.ctx.configDir, 'conv-index', 'chunks', convindex.keyOf(s.id) + '.jsonl'),
      '\n' + JSON.stringify({ n: 999, role: 'user', text: 'User: zebra vault login ' + FAKE }) + '\n',
    );
  }
  fs.writeFileSync(file, JSON.stringify(meta));
  for (const [name, args] of [
    ['keyflip_conv_list', {}],
    ['keyflip_conv_list', { q: 'vault' }],
    ['keyflip_conv_search', lexical],
    ['keyflip_conv_context', lexical],
    ['keyflip_conv_show', { id: sidOf(2) }],
    ['keyflip_conv_show', { id: 'vault login ' + FAKE.slice(0, 4) }],
    ['keyflip_conv_show', { id: sidOf(1), format: 'json' }],
  ])
    assert.ok(!(await text(name, args)).includes(FAKE), name + ' ' + JSON.stringify(args));
});

test('remote MCP tools: an error says what keyflip says, not what a program printed', function () {
  const errorOf = (message) => [
    redactResponse({ result: { isError: true, content: [{ type: 'text', text: message }] } }).result.content[0].text,
    redactResponse({ error: { code: -32603, message: message } }).error.message,
  ];
  for (const line of ALL_LINES)
    for (const message of [
      'claude exited 1: ' + line,
      'Command failed: ' + line,
      'could not extract a.tgz (need tar): ' + line,
      'the job stopped\n' + line,
      'the job stopped\r' + line,
    ])
      for (const out of errorOf(message)) {
        assert.ok(!out.includes(FAKE), message + ' -> ' + out);
        assert.match(out, /^(?:claude exited 1|Command failed|could not extract|the job stopped)/);
      }
  for (const own of ["no conversation matching 'x'", 'usage: a: b', 'answer:true is not available over remote MCP'])
    assert.deepStrictEqual(errorOf(own), [own, own]);
  for (const key of ['stdout', 'stderr', 'output', 'tool_input', 'toolResult', 'diff', 'tail', 'error', 'detail']) {
    const shown = redactResponse({
      result: { structuredContent: { [key]: 'failed: ' + FAKE, n: { [key]: 'x\n' + FAKE } } },
    });
    assert.ok(!JSON.stringify(shown).includes(FAKE), key + ': ' + JSON.stringify(shown));
  }
});

test('remote MCP tools: --tool-content is a word on the command line of the server, and no call can stand in for it', async function (t) {
  const m = await machine(t);
  const closed = [
    ['keyflip_conv_writes', { action: 'search', query: 'zebra' }],
    ['keyflip_conv_search', { ...lexical, raw: true }],
    ['keyflip_conv_image', { hash: '0'.repeat(64) }],
  ];
  for (const [name, args] of closed) {
    const refused = await call(m.ctx, name, args);
    assert.ok(refused.result.isError && /--tool-content/.test(refused.result.content[0].text), JSON.stringify(refused));
    const open = await call(m.ctx, name, args, { toolContent: true });
    assert.ok(!/--tool-content/.test(JSON.stringify(open)), JSON.stringify(open).slice(0, 300));
  }
  const show = { id: sidOf(2), format: 'json', max_chars: 400000 };
  assert.match(JSON.stringify(await call(m.ctx, 'keyflip_conv_show', show, { toolContent: true })), /elma/);
  for (const extra of [{ toolContent: true }, { tool_content: true }, { _meta: { toolContent: true } }])
    assert.ok(!/elma/.test(JSON.stringify(await call(m.ctx, 'keyflip_conv_show', { ...show, ...extra }))));

  // Exposure: neither `readonly` nor `all` holds such a tool, and its exact name asks for the switch.
  const all = _mcpexpose.resolve(_mcp.TOOLS, 'all', { noToolContent: true }).names;
  for (const name of _mcpexpose.TOOL_CONTENT) {
    assert.ok(everything.has(name), name);
    assert.ok(!readonly.has(name) && !all.has(name), name);
    assert.throws(() => _mcpexpose.resolve(_mcp.TOOLS, name, { noToolContent: true }), /--tool-content/);
    assert.ok(_mcpexpose.resolve(_mcp.TOOLS, name).names.has(name));
  }
  assert.strictEqual(_mcpargs.parse(['--http']).args.toolContent, false);
  assert.strictEqual(_mcpargs.parse(['--http', '--tool-content']).args.toolContent, true);
});

test('remote MCP over HTTP: a JSON answer, a stream and a batch hold no output of a tool', async function (t) {
  const m = await machine(t);
  _mcpauth.setPassword(m.ctx, 'FAKE-correct-horse-battery');
  const token = _mcpauth.newStaticToken(m.ctx, 'FAKE-x').token;
  const srv = await _mcphttp.start(m.ctx, {
    port: 0,
    allowedTools: everything,
    staleTracker: _mcpstale.createTracker({ disabled: true }),
  });
  t.after(() => srv.close());
  let session;
  const post = (json, accept) =>
    new Promise(function (resolve, reject) {
      const headers = { Authorization: 'Bearer ' + token, Accept: accept, 'Content-Type': 'application/json' };
      if (session) headers['Mcp-Session-Id'] = session;
      const r = http.request(
        { host: '127.0.0.1', port: srv.port, method: 'POST', path: '/mcp', headers },
        function (res) {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ headers: res.headers, type: res.headers['content-type'], text: text }));
        },
      );
      r.on('error', reject);
      r.end(JSON.stringify(json));
    });
  const hello = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '0' } };
  const first = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: hello }, 'application/json');
  session = first.headers['mcp-session-id'];
  const msg = (id) => ({
    jsonrpc: '2.0',
    id: id,
    method: 'tools/call',
    params: { name: 'keyflip_conv_show', arguments: { id: sidOf(2), max_chars: 400000 } },
  });
  for (const [json, accept] of [
    [msg(1), 'application/json, text/event-stream'],
    [msg(1), 'text/event-stream'],
    [[msg(1), msg(2)], 'application/json, text/event-stream'],
  ]) {
    const r = await post(json, accept);
    assert.match(r.type, accept === 'text/event-stream' ? /event-stream/ : /json/);
    assert.match(r.text, /the zebra tests pass/, r.text.slice(0, 300));
    assert.ok(!r.text.includes(FAKE), around(r.text, FAKE));
  }
});

test('chunkTexts(): what a tool wrote is hidden to its end, also in the pieces of a long turn', function () {
  let seed = 7;
  const rand = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const words = (list, n) => Array.from({ length: n }, () => list[rand(list.length)]).join(' ');
  // An output that holds everything the index itself uses to tell texts apart
  const printed = [
    FAKE,
    'User: ' + FAKE,
    '\n\nUser: ' + FAKE,
    '\n\nAssistant: ' + FAKE,
    ' …\n\n' + FAKE,
    '\n',
    'zebra',
  ];
  let shown = 0;
  for (let round = 0; round < 1000; round++) {
    const messages = Array.from({ length: 1 + rand(8) }, function () {
      const tool = rand(2) === 0;
      const text = tool
        ? FAKE + words(printed, rand(90))
        : 'ELMA ' + words(['armut', 'nar', '\n\n', 'x'], rand(3) ? 9 : 600);
      return { role: rand(2) ? 'user' : 'assistant', text: text, machine: tool };
    });
    const chunks = convindex.chunkConversation({ messages: messages });
    const views = chunkTexts(chunks, (i) => seam(chunks[i - 1].text, chunks[i].text, OVERLAP), OVERLAP);
    views.forEach(function (view, i) {
      assert.strictEqual(view.length, chunks[i].text.length);
      assert.ok(!view.includes(FAKE.slice(0, 5)) && !view.includes(FAKE.slice(-5)), 'round ' + round + ': ' + view);
      if (view.includes('ELMA')) shown++;
    });
    const seen = views.join('\n');
    assert.strictEqual(
      seen.includes('ELMA'),
      messages.some((m) => !m.machine),
      'round ' + round,
    );
  }
  assert.ok(shown > 300);
  // Nothing says who wrote this.
  assert.match(chunkTexts([{ text: 'loose words' }], () => null, 180)[0], /^\ue0f7+$/);
});

test('messageText(): a message with the output of a shell in it is a note', function () {
  const note = messageText({ text: 'z'.repeat(30), machine: true });
  assert.match(note, /^\[tool content, 30 characters, /);
  assert.strictEqual(messageText({ text: 'x <bash-stdout>y</bash-stdout>' }), note);
  assert.strictEqual(messageText({ text: 'plain words' }), 'plain words');
});
