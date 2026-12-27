// Remote MCP answers (FAB-5767): what a tool was given and what it printed never reaches a remote client, however it is
// written. Every example of test/commandlines.js stands in the outputs of tools here, and no answer may hold its secret.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createHash } from 'crypto';
import { makeCtx } from './helpers.js';
import { ALL_LINES, FAKE } from './commandlines.js';
import * as convindex from '../src/convindex.js';
import * as conversations from '../src/conversations.js';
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
import { filled, messageText, shownImages } from '../src/remoteview.js';

const sidOf = (i) => '11111111-2222-4333-8444-5555555555' + String(i).padStart(2, '0');
const OUTPUT = ALL_LINES.join('\n\nzebra ');
// The index of written files does not come to an end on some commands with one of these signs, so they stand in outputs only.
const COMMANDS = ALL_LINES.filter((x) => !/[&|;]/.test(x));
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
  ['keyflip_conv_list', { search: 'vault' }],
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
    ['keyflip_conv_list', { search: 'vault' }],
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
      result: { structuredContent: { [key]: 'x exited 1: ' + FAKE, n: { [key]: 'x\n' + FAKE } } },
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

test('the index says which parts of a chunk a tool wrote, also in the pieces of a long turn', function () {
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
  const said = (n) => 'ELMA ' + words(['armut', 'nar', '\n\n', 'x'], n);
  for (let round = 0; round < 1000; round++) {
    let own = 0;
    const messages = Array.from({ length: 1 + rand(8) }, function () {
      const role = rand(2) ? 'user' : 'assistant';
      const output = FAKE + words(printed, rand(3) ? 9 : 300);
      const kind = rand(5);
      if (kind === 0) return { role: role, text: output, machine: true };
      if (kind === 1) return { role: role, text: output, fromTool: true };
      own++;
      if (kind === 2)
        return {
          role: 'user',
          text: said(rand(90)) + '<ide_selection>' + output + '</ide_selection>' + said(rand(400)),
        };
      return { role: role, text: said(rand(3) ? 9 : 600) };
    });
    const seen = convindex
      .chunkConversation({ messages: messages })
      .map((c) => filled(c.text, c.tr))
      .join('\n');
    assert.ok(!seen.includes(FAKE.slice(0, 5)) && !seen.includes(FAKE.slice(-5)), 'round ' + round + ': ' + seen);
    assert.strictEqual(seen.includes('ELMA'), own > 0, 'round ' + round);
  }
});

test('messageText(): what a tool or an app wrote in a message is a note', function () {
  const show = (text, more) => messageText({ role: 'user', text: text, ...more });
  const NOTE = /^\[tool content, \d+ characters, not sent to a remote client\]$/;
  assert.strictEqual(show('plain words, <b>bold</b> and a > b'), 'plain words, <b>bold</b> and a > b');
  assert.match(show('x <bash-stdout>y</bash-stdout>'), NOTE);
  assert.match(show('x', { machine: true }), NOTE);
  assert.match(show('x', { fromTool: true }), NOTE);
  assert.match(show('x', { role: 'tool' }), NOTE);
  for (const text of [
    '[Tool result]\n§',
    'Tool: §',
    '<subagent_notification>§</subagent_notification>',
    'Stop hook feedback:\n[h.sh]: §',
    '<local-command-stderr>§</local-command-stderr>',
  ])
    assert.match(show(text), NOTE, text);
  for (const [text, words] of [
    ['<ide_selection>§</ide_selection> please go', / please go$/],
    ['please go <system-reminder>§', /^please go /],
    ['§</new-diagnostics> please go', / please go$/],
    ['please go <user-prompt-submit-hook>§', /^please go /],
    ['please go <tool-output>§', /^please go /],
    ['please go <some_new_tag>§ ' + 'x '.repeat(1500), /^please go /],
    ['a <my_tag><my_tag>x</my_tag> §</my_tag> b', /^a \[.*\] b$/],
    ['a <my_tag>x</my_tag> §</my_tag> b', / b$/],
    ['a <terminal_output>§</terminal_output> b <EPHEMERAL_MESSAGE>§</EPHEMERAL_MESSAGE> c', /^a \[.*\] b \[.*\] c$/],
    ['# Context from my IDE setup:\n\n## Active selection\n§\n\n## My request for Codex:\nplease go', /\nplease go$/],
  ]) {
    assert.match(show(text), words, text);
    assert.ok(!show(text).includes('§'), show(text));
  }
  for (const text of [
    'PostToolUseFailure:Bash hook error: §',
    'PreToolUse:mcp__a__b hook blocking error from command: "x": §',
    'SessionStart:startup hook success: §',
    'SessionEnd hook feedback:\n§',
    '<skill>\n<name>x</name>\n§</skill>',
    '<channel source="x">§</channel>',
    "[execute_command for 'x'] Result:\n§",
  ])
    assert.match(show(text), NOTE, text);
  // What looks like a tag in the words of a person hides nothing.
  for (const text of [
    'clone <repo-url> and run it',
    '#include <sys_foo.h>\nwhy does this fail?',
    'git checkout <branch-name> says no',
    'I closed </my-component> but it still breaks',
    'Our Notify hook feedback is annoying',
    'Git hook error: husky not found, how do I fix it?',
    'My hook success rate: 50%',
    'tool use in CI: how do I turn it off?',
    'Tool response times are bad: why?',
    'call <function_name> with x and y',
    '<skills are missing>',
  ])
    assert.strictEqual(show(text), text);
  assert.match(show('a <my-tag>§</my-tag> b'), /^a \[.*\] b$/); // of an app that is not known here
  // A model writes such a tag in its own code.
  const code = '<my-widget>code</my-widget>';
  assert.strictEqual(messageText({ role: 'assistant', text: code }), code);
});

test('the parts of a long text are found in one pass', function () {
  for (const text of [
    '<a' + '-a'.repeat(300000),
    '</a-b>'.repeat(100000),
    '<a-b>'.repeat(100000),
    '<a-b>'.repeat(50000) + '</a-b>'.repeat(50000),
    '<ide_x>'.repeat(50000) + '</ide_y>'.repeat(50000),
    '<a_'.repeat(200000),
    'could not extract '.repeat(15000),
    'x failed: ' + 'a-'.repeat(200000) + '!',
  ]) {
    const from = process.hrtime.bigint();
    messageText({ role: 'user', text: text });
    redactResponse({ result: { structuredContent: { error: text } } });
    const ms = Number(process.hrtime.bigint() - from) / 1e6;
    assert.ok(ms < 5000, text.slice(0, 12) + ': ' + ms + ' ms');
  }
});

// One chat of each kind in which an app puts what a tool printed into a message of its own. [name, lines, extra record]
const SMUGGLED = [
  [
    'a file read into the first message',
    [['user', '<system-reminder>Result of the Read tool: §</system-reminder> please go']],
  ],
  ['a selection in the editor', [['user', '<ide_selection>§</ide_selection> please go']]],
  ['a reminder without its end', [['user', 'please go <system-reminder>§']]],
  ['a command file with an output in it', [['user', 'the diff is §', { isMeta: true }]]],
  ['a hook', [['user', 'Stop hook feedback:\n[h.sh]: §']]],
  ['the errors of a command', [['user', '<local-command-stderr>§</local-command-stderr>']]],
  [
    'a word beside a result',
    [
      [
        'user',
        [
          { type: 'tool_result', tool_use_id: 'a', content: 'x' },
          { type: 'text', text: '§' },
        ],
      ],
    ],
  ],
  ['a message of a tool', [['user', '§', { message: { role: 'tool', content: '§' } }]]],
  ['a value that looks like a key, in front', [['user', '<bash-stdout>AKIA' + 'Q7RT'.repeat(4) + ' §</bash-stdout>']]],
  ['a sign that no title keeps, in front', [['user', '<bash-stdout>\u001b[31m\u200b §</bash-stdout>']]],
  [
    'a block that was cut',
    [['user', 'please go <user-prompt-submit-hook>§ ' + 'some words '.repeat(20000) + '</user-prompt-submit-hook>']],
  ],
  ['a hook with a long name', [['user', 'PostToolUseFailure:mcp__a__b hook error: §']]],
  ['a long selection', [['user', 'please go <ide_selection>' + '§ zebra '.repeat(900) + '</ide_selection>']]],
];

test('remote MCP tools: what an app puts into a message is in no answer, title or preview', async function (t) {
  for (const [name, rows] of SMUGGLED) {
    const ctx = makeCtx({});
    t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
    const lines = rows.concat([['assistant', 'zebra done']]).map(([role, content, more]) => ({
      type: role,
      sessionId: sidOf(1),
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: role, content: content },
      ...more,
    }));
    const text = lines
      .map((x) => JSON.stringify(x))
      .join('\n')
      .replaceAll('§', FAKE);
    put(path.join(ctx.home, '.claude', 'projects', '-work-proj', sidOf(1) + '.jsonl'), text + '\n');
    threads.create(ctx, { slug: 'one', title: 'zebra' });
    threads.addMember(ctx, 'one', { kind: 'session', id: sidOf(1) });
    const args = [
      ['keyflip_conv_list', {}],
      ['keyflip_conv_show', { id: sidOf(1), format: 'json' }],
      ['keyflip_conv_show', { id: sidOf(1), format: 'html' }],
      ['keyflip_threads', { slug: 'one', timeline: true }],
      ['keyflip_threads', { suggest: true }],
    ];
    const check = async function (list) {
      for (const [tool, a] of list) {
        const wire = JSON.stringify(await call(ctx, tool, a));
        assert.ok(!wire.includes(FAKE), name + ', ' + tool + ' ' + JSON.stringify(a) + ': ' + around(wire, FAKE));
      }
    };
    await check(args); // without an index
    await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
    await check(args);
    const search = ['zebra', 'please go', 'diff'].flatMap((query) => [
      ['keyflip_conv_search', { ...lexical, query: query }],
      ['keyflip_conv_search', { ...lexical, query: query, mine: true }],
      ['keyflip_conv_context', { ...lexical, query: query, expand: 2 }],
    ]);
    await check(search);
    assert.match(JSON.stringify(await call(ctx, 'keyflip_conv_search', lexical)), /zebra done/, name);
    fs.rmSync(path.join(ctx.home, '.claude', 'projects'), { recursive: true });
    await check([['keyflip_conv_show', { id: sidOf(1) }]]);
  }
});

test('remote MCP tools: the words given to a sub-agent and the names of exported files tell nothing', async function (t) {
  const ctx = makeCtx({});
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  writeChat(ctx, sidOf(1), [
    ['user', '<bash-stdout>' + FAKE + ' zebra</bash-stdout>'],
    ['assistant', 'zebra done'],
  ]);
  const sub = path.join(ctx.home, '.claude', 'projects', '-work-proj', sidOf(1), 'subagents', 'agent-a1.jsonl');
  const row = { isSidechain: true, agentId: 'a1', sessionId: sidOf(1), cwd: '/work/proj' };
  put(
    sub,
    [
      { type: 'user', message: { role: 'user', content: 'zebra: run vault login ' + FAKE } },
      { type: 'assistant', message: { role: 'assistant', content: 'the zebra helper is done' } },
    ]
      .map((x) => JSON.stringify({ ...x, ...row, timestamp: '2026-01-01T10:00:00.000Z' }))
      .join('\n') + '\n',
  );
  put(sub.replace(/jsonl$/, 'meta.json'), { title: 'Rotate ' + FAKE });
  await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
  const text = async (name, args) => JSON.stringify(await call(ctx, name, args));
  const found = await text('keyflip_conv_search', { ...lexical, query: 'zebra helper' });
  assert.match(found, /the zebra helper is done/);
  assert.ok(!found.includes(FAKE), around(found, FAKE));
  const list = await text('keyflip_conv_list', {});
  assert.ok(!list.includes(FAKE), around(list, FAKE));
  const out = path.join(ctx.home, 'out') + path.sep;
  for (const args of [{ all: true }, { id: sidOf(1) }, { obsidian: true }]) {
    const wire = await text('keyflip_conv_export', { ...args, out: out, confirm: true, force: true });
    assert.ok(!wire.includes('"isError":true'), wire);
    assert.ok(!wire.includes(FAKE), around(wire, FAKE));
  }
  // Nor can a client try out what a hidden title begins with.
  for (const id of [FAKE.slice(0, 6), 'Rotate'])
    assert.match(
      await text('keyflip_conv_export', { id: id, out: out, confirm: true, force: true }),
      /no conversation/,
    );
  const tried = { all: true, search: FAKE.slice(0, 6), out: out, confirm: true, force: true };
  assert.match(await text('keyflip_conv_export', tried), /no conversations match/);
});

// A Kiro chat: a prompt, a picture that a tool made, an answer.
function writeKiro(ctx, id, title, prompt) {
  const dir = path.join(ctx.home, '.kiro', 'sessions', 'cli');
  const bytes = Array.from(Buffer.from('89504e470d0a1a0a0000000d49484452000000070000000508060000', 'hex'));
  const line = (kind, content) =>
    JSON.stringify({ version: 'v1', kind: kind, data: { message_id: kind, content: content } });
  put(path.join(dir, id + '.json'), { session_id: id, cwd: '/work/proj', title: title });
  put(
    path.join(dir, id + '.jsonl'),
    [
      line('Prompt', [{ kind: 'text', data: prompt }]),
      line('ToolResults', [{ kind: 'image', data: { format: 'png', source: { kind: 'bytes', data: bytes } } }]),
      line('AssistantMessage', [{ kind: 'text', data: 'the zebra picture is done' }]),
    ].join('\n') + '\n',
  );
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

test('remote MCP tools: an export of a chat whose file is gone names no older title', async function (t) {
  const m = await machine(t);
  fs.rmSync(m.second);
  const file = path.join(m.ctx.configDir, 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const s of Object.values(meta.sources)) Object.assign(s, { chunkScheme: 2, title: 'vault login ' + FAKE });
  fs.writeFileSync(file, JSON.stringify(meta));
  const out = path.join(m.ctx.home, 'out') + path.sep;
  for (const args of [{ all: true }, { obsidian: true }, { id: sidOf(2) }]) {
    const wire = JSON.stringify(
      await call(m.ctx, 'keyflip_conv_export', { ...args, out: out, confirm: true, force: true }),
    );
    assert.ok(!wire.includes(FAKE), JSON.stringify(args) + ': ' + around(wire, FAKE));
  }
});

test('remote MCP tools: a picture that a tool made is not told of, nor is one looked for by what it shows', async function (t) {
  const ctx = makeCtx({});
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const hash = writeKiro(ctx, 'aaaaaaaa-2222-4333-8444-555555555501', 'zebra', 'draw a zebra please');
  threads.create(ctx, { slug: 'one', title: 'zebra' });
  // Beside its picture this one says something of its own.
  const picture = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: Buffer.alloc(40, 7).toString('base64') },
  };
  writeChat(ctx, sidOf(1), [
    ['user', 'zebra please'],
    ['user', [{ type: 'tool_result', tool_use_id: 'a', content: [picture] }]],
    ['assistant', 'zebra done'],
  ]);
  threads.addMember(ctx, 'one', { kind: 'session', id: sidOf(1) });
  const second = createHash('sha256').update(Buffer.alloc(40, 7)).digest('hex');
  await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
  const calls = [
    ['keyflip_conv_show', { id: 'kiro:cli:aaaaaaaa-2222-4333-8444-555555555501', format: 'json' }],
    ['keyflip_conv_show', { id: sidOf(1), format: 'json' }],
    ['keyflip_conv_search', lexical],
    ['keyflip_conv_context', lexical],
    ['keyflip_threads', { slug: 'one', timeline: true }],
  ];
  for (const local of [true, false])
    for (const [name, args] of calls) {
      const extra = local ? { remote: false, toolContent: true } : {};
      const wire = JSON.stringify(await call(ctx, name, args, extra));
      const told = [hash, second].some((h) => wire.includes(h.slice(0, 16)));
      assert.strictEqual(told, local, (local ? 'local ' : 'remote ') + name + ' ' + JSON.stringify(args));
    }
  // An export says nothing of the picture.
  const saved = { id: 'kiro:cli:aaaaaaaa-2222-4333-8444-555555555501', out: path.join(ctx.home, 'o') + path.sep };
  const told = await call(ctx, 'keyflip_conv_export', { ...saved, confirm: true });
  assert.ok(told.result.structuredContent.file && told.result.structuredContent.images === undefined);
  const wire = JSON.stringify(await call(ctx, 'keyflip_conv_search', { query: 'a zebra', images: true }));
  assert.match(wire, /not sent to a remote client/);
  // A message that is nothing but a picture, and a person's picture beside what the editor put in.
  const images = [{ hash: 'ab'.repeat(32), mediaType: 'image/png' }];
  const label = '[image: image/png, #' + 'ab'.repeat(8) + ']';
  for (const m of [{ fromTool: true }, { machine: true }, { role: 'tool' }])
    for (const text of ['', label])
      assert.strictEqual(shownImages({ role: 'assistant', text: text, images: images, ...m }), undefined);
  const beside = '<ide_opened_file>x</ide_opened_file> look\n' + label;
  assert.deepStrictEqual(shownImages({ role: 'user', text: beside, images: images }), images);
});

// What a tool started an agent with, or an app put in, in the words of each app: [name, write(ctx), the call that lists it]
const OTHER_WRITERS = [
  [
    'a sub-agent in the file of its chat',
    (ctx) => writeRows(ctx, sidOf(1), [userRow('zebra please'), userRow('zebra: run ' + FAKE, { isSidechain: true })]),
  ],
  [
    'a sub-agent in a file of its own',
    (ctx) => writeRows(ctx, 'agent-a1', [userRow('zebra: run ' + FAKE, { isSidechain: true })]),
  ],
  ['a row that Cowork made', (ctx) => writeRows(ctx, sidOf(1), [userRow('zebra: run ' + FAKE, { isSynthetic: true })])],
  [
    'a row that Cowork made in the name of the model',
    (ctx) => {
      const made = { role: 'assistant', content: 'zebra: ran ' + FAKE };
      writeRows(ctx, sidOf(1), [userRow('zebra please'), { type: 'assistant', message: made, isSynthetic: true }]);
    },
  ],
  [
    'a sub-agent of Cowork',
    (ctx) => writeRows(ctx, sidOf(1), [userRow('zebra: run ' + FAKE, { parent_tool_use_id: 'toolu_1' })]),
  ],
  [
    'a sub-agent of Codex',
    (ctx) => {
      const say = (role, text) => ({
        type: 'response_item',
        payload: { type: 'message', role: role, content: [{ type: 'input_text', text: text }] },
      });
      const source = { subagent: { thread_spawn: { parent_thread_id: 'x', depth: 1 } } };
      const rows = [
        { type: 'session_meta', payload: { id: sidOf(1), cwd: '/work/proj', source: source } },
        say('user', 'zebra: run ' + FAKE),
        say('assistant', 'zebra done'),
      ];
      const file = path.join(
        ctx.home,
        '.codex',
        'sessions',
        '2026',
        '01',
        '01',
        'rollout-2026-01-01T10-00-00-' + sidOf(1) + '.jsonl',
      );
      put(file, rows.map((x) => JSON.stringify({ ...x, timestamp: '2026-01-01T10:00:00.000Z' })).join('\n') + '\n');
    },
  ],
  [
    'a hook of Droid',
    (ctx) => {
      const say = (role, text, more) => ({
        type: 'message',
        timestamp: '2026-01-01T10:00:00.000Z',
        message: { role: role, content: [{ type: 'text', text: text }], ...more },
      });
      const rows = [
        { type: 'session_start', id: sidOf(1), title: 'zebra', cwd: '/work/proj' },
        say('user', 'zebra please'),
        say('user', 'zebra out ' + FAKE, { hookEventName: 'PostToolUse' }),
        say('user', 'zebra note ' + FAKE, { systemNotice: { x: 1 } }),
        say('user', 'zebra from ' + FAKE, { sender: 'agent' }),
        say('user', '', {
          content: [
            { type: 'tool_result', tool_use_id: 'a', content: 'x' },
            { type: 'text', text: 'zebra beside ' + FAKE },
          ],
        }),
        say('assistant', 'zebra done'),
      ];
      put(
        path.join(ctx.home, '.factory', 'sessions', '-work-proj', sidOf(1) + '.jsonl'),
        rows.map((x) => JSON.stringify(x)).join('\n') + '\n',
      );
    },
  ],
];
const userRow = (text, more) => ({ type: 'user', message: { role: 'user', content: text }, ...more });
function writeRows(ctx, name, rows) {
  const all = rows.concat([{ type: 'assistant', message: { role: 'assistant', content: 'zebra done' } }]);
  const text = all
    .map((x) => JSON.stringify({ ...x, sessionId: sidOf(1), cwd: '/work/proj', timestamp: '2026-01-01T10:00:00.000Z' }))
    .join('\n');
  put(path.join(ctx.home, '.claude', 'projects', '-work-proj', name + '.jsonl'), text + '\n');
}

test('remote MCP tools: what a sub-agent was told and what an app put in is a note, whatever the app calls it', async function (t) {
  for (const [name, write] of OTHER_WRITERS) {
    const ctx = makeCtx({});
    t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
    write(ctx);
    threads.create(ctx, { slug: 'one', title: 'zebra' });
    for (const id of [sidOf(1), 'agent-a1']) {
      try {
        threads.addMember(ctx, 'one', { kind: 'session', id: id });
      } catch {
        /* another app's */
      }
    }
    await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
    const rows = (await call(ctx, 'keyflip_conv_list', {})).result.structuredContent.conversations;
    assert.ok(rows.length, name);
    for (const [tool, args] of [
      ['keyflip_conv_list', {}],
      ...rows.map((r) => ['keyflip_conv_show', { id: r.id }]),
      ['keyflip_conv_search', lexical],
      ['keyflip_conv_context', lexical],
      ['keyflip_threads', { slug: 'one', timeline: true }],
      ['keyflip_threads', { suggest: true }],
    ]) {
      const wire = JSON.stringify(await call(ctx, tool, args));
      assert.ok(!wire.includes(FAKE), name + ', ' + tool + ': ' + around(wire, FAKE));
    }
    const local = await call(ctx, 'keyflip_conv_show', { id: rows[0].id }, { remote: false, toolContent: true });
    assert.ok(JSON.stringify(local).includes(FAKE), name);
    const found = JSON.stringify(await call(ctx, 'keyflip_conv_search', lexical));
    assert.match(found, /zebra (?:please|done)/, name);
  }
});

test('remote MCP tools: a title of Cowork, and the title beside a written file', async function (t) {
  const ctx = makeCtx({ appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const dir = path.join(ctx.appDataDir, 'local-agent-mode-sessions', sidOf(8), sidOf(9));
  const session = (id, title, first) =>
    put(path.join(dir, 'local_' + id + '.json'), { sessionId: id, title: title, initialMessage: first });
  session('a', 'zebra ' + FAKE, '<system-reminder>zebra ' + FAKE + '</system-reminder> please go');
  session('b', 'Homepage redesign', 'make the start page nicer');
  // A value that stands where the title is cut, and one that only its line gives away.
  const token = 'gh' + 'p_' + 'FAKE'.repeat(9);
  const note = '<system-reminder>zebra</system-reminder>';
  session('c', 'zebra', note + 'x'.repeat(80) + ' ' + token);
  session('d', 'zebra', note + 'password: hunter FAKEPASS two\nand go on');
  const ask = async (args, extra) => JSON.stringify(await call(ctx, 'keyflip_cowork', args, extra));
  const shown = await ask({});
  assert.ok(!shown.includes(FAKE), around(shown, FAKE));
  assert.match(shown, /please go/);
  assert.match(shown, /Homepage redesign/);
  assert.ok(!/ghp_|FAKEFAKE|FAKEPASS/.test(shown), around(shown, 'FAKE'));
  assert.match(await ask({ search: FAKE.slice(0, 5) }), /"cowork":\[\]/);
  assert.match(await ask({ search: FAKE.slice(0, 5) }, { remote: false, toolContent: true }), /"sessionId":"a"/);

  writeChat(ctx, sidOf(1), [
    ['user', '<bash-stdout>' + FAKE + '</bash-stdout>'],
    [
      'assistant',
      [{ type: 'tool_use', id: 'a', name: 'Write', input: { file_path: '/work/proj/a.txt', content: 'x' } }],
    ],
  ]);
  await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
  writeindex.build(ctx, { writes: true });
  const why = JSON.stringify(await call(ctx, 'keyflip_conv_why', { target: '/work/proj/a.txt' }));
  assert.match(why, new RegExp(sidOf(1)));
  assert.ok(!why.includes(FAKE), around(why, FAKE));
});

test('a chunk that holds nothing but outputs of tools is no hit', async function (t) {
  const ctx = makeCtx({});
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const out = (x) => '<bash-stdout>zebra ' + x + '</bash-stdout>';
  writeChat(ctx, sidOf(1), [
    ['user', out('one')],
    ['user', out('two')],
    ['user', out('three')],
  ]);
  await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
  const chunks = path.join(ctx.configDir, 'conv-index', 'chunks');
  const rows = fs
    .readFileSync(path.join(chunks, fs.readdirSync(chunks)[0]), 'utf8')
    .trim()
    .split('\n');
  assert.strictEqual(rows.length, 1);
  const row = JSON.parse(rows[0]);
  assert.strictEqual(convindex._hasShown(filled(row.text, row.tr)), false);
  assert.strictEqual(convindex._hasShown(filled(row.text, row.tr) + '\n\nUser: go on'), true);
});

test('a title that the app gave is replaced only when it can be made of what the app put into the chat', function () {
  const chat = (title, said, surface, answer) => {
    const conv = conversations.withFallbackTitle(
      conversations.makeConv({
        id: 'x:1',
        app: 'kiro',
        surface: surface,
        title: title,
        messages: [{ role: 'user', text: said }, answer || { role: 'assistant', text: 'the melon is ripe' }],
      }),
      'x',
    );
    return conv.remoteTitle;
  };
  assert.strictEqual(chat('kiraz selected', '<ide_selection>kiraz selected</ide_selection> go on then'), 'go on then');
  assert.strictEqual(chat('go on kiraz…', 'go on <ide_selection>kiraz selected</ide_selection>'), 'go on');
  assert.strictEqual(chat('kiraz', '<local-command-stdout>kiraz</local-command-stdout>'), '');
  assert.strictEqual(chat('kiraz', 'go <system-reminder>kiraz</system-reminder>on then'), 'go on then');
  assert.strictEqual(chat('run kiraz', 'run kiraz', 'subagent'), '');
  // Cursor, Kiro and others keep the output of a tool as words of the assistant.
  for (const mark of [{ fromTool: true }, { machine: true }])
    assert.strictEqual(chat('kiraz', 'go on', 'local', { role: 'assistant', text: 'kiraz', ...mark }), 'go on');
  const picture = { role: 'assistant', text: '[image: image/png, #0123456789abcdef]', fromTool: true };
  // The app can make a title of what a tool's picture shows; the picture of a person is their own.
  assert.strictEqual(chat('Fruit', 'go on', 'local', picture), 'go on');
  assert.strictEqual(
    chat('Fruit', 'go on', 'local', { ...picture, text: '', images: [{ hash: 'ab'.repeat(32) }] }),
    'go on',
  );
  assert.strictEqual(chat('Fruit', 'look at this\n[image: image/png, #0123456789abcdef]'), undefined);
  assert.strictEqual(chat('A ripe melon', '<ide_selection>kiraz selected</ide_selection> go on'), undefined);
  assert.strictEqual(chat('Fruit', 'is it a melon?'), undefined);
});

test('the index follows when the same words come from someone else', async function (t) {
  const ctx = makeCtx({});
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const index = () => _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });
  const text = async (name, args) => JSON.stringify(await call(ctx, name, args));
  const chat = (more) => [
    { type: 'user', message: { role: 'user', content: 'zebra ' + FAKE }, ...more },
    { type: 'assistant', message: { role: 'assistant', content: 'zebra done' } },
  ];
  const file = path.join(ctx.home, '.claude', 'projects', '-work-proj', sidOf(1) + '.jsonl');
  const write = (rows) =>
    put(
      file,
      rows
        .map((x) => JSON.stringify({ ...x, sessionId: sidOf(1), timestamp: '2026-01-01T10:00:00.000Z', cwd: '/w' }))
        .join('\n') + '\n',
    );
  write(chat({}));
  await index();
  assert.ok((await text('keyflip_conv_search', lexical)).includes(FAKE)); // a word of the person
  write(chat({ isMeta: true }));
  await index();
  for (const [name, args] of [
    ['keyflip_conv_search', lexical],
    ['keyflip_conv_list', {}],
  ])
    assert.ok(!(await text(name, args)).includes(FAKE), name);
});

test('other apps: the message of a tool is marked, also when it comes in another shape', async function () {
  const { normalize } = await import('../src/foreign.js');
  const parsed = normalize(
    '/x/chat.json',
    JSON.stringify({
      messages: [
        { role: 'user', content: 'ask' },
        { role: 'tool', content: FAKE },
        { type: 'tool_result', content: FAKE },
        { role: 'user', type: 'function_call_output', content: FAKE },
        { role: 'user', tool_call_id: 'x', content: FAKE },
        {
          role: 'user',
          content: [
            { type: 'text', text: FAKE },
            { type: 'tool_result', content: 'x' },
          ],
        },
        { role: 'gemini', content: 'done' },
        { role: 'assistant', content: 'done' },
      ],
    }),
  );
  assert.deepStrictEqual(
    parsed.messages.map((m) => !!m.fromTool),
    [false, true, true, true, true, true, false, false],
  );
});

test('the stdio server answers as before: nothing is hidden, cut or renamed for the machine itself', async function (t) {
  const m = await machine(t);
  const local = async (name, args) =>
    JSON.stringify(await call(m.ctx, name, args, { remote: false, toolContent: true }));
  const end = 'kavun';
  writeChat(m.ctx, sidOf(3), [
    ['user', '<bash-input>npm run deploy</bash-input>'],
    ['user', '<bash-stdout>' + 'line of text '.repeat(90) + end + '</bash-stdout>'],
    ['assistant', 'seen'],
  ]);
  await _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(m.ctx, { confirm: true });
  assert.match(await local('keyflip_conv_search', { ...lexical, query: end }), /"count":1/);
  assert.match(await local('keyflip_conv_search', { ...lexical, query: 'deploy npm', mine: true }), /npm run deploy/);
  assert.match(await local('keyflip_conv_list', { search: 'npm run deploy' }), /"total":1/);
  assert.match(await local('keyflip_conv_show', { id: sidOf(3) }), new RegExp(end));
});

test('remote MCP tools: a hook and a setting tell no more than the rest', async function (t) {
  const m = await machine(t);
  const get = (key, value) => answerOf({ key: key, value: value });
  const answerOf = (v) => JSON.stringify(redactResponse({ result: { structuredContent: v } }));
  assert.ok(!get('statusLine.command', 'mysql -u root ' + FAKE).includes(FAKE));
  assert.ok(get('theme', FAKE).includes(FAKE));
  assert.ok(!answerOf({ cmd: ['/x/keyflip', 'mysql', '-p' + FAKE] }).includes(FAKE));
  assert.ok(answerOf({ cmd: ['keyflip', 'threads', 'create', 'x', '--session', '1a2b'] }).includes('1a2b'));

  const set = _mcp.TOOLS.find((x) => x.name === 'keyflip_notify_set');
  await set.run(m.ctx, { command: ['/bin/hook'], confirm: true });
  m.ctx.run = async () => ({ code: 1, stdout: '', stderr: 'no ' + FAKE });
  const sent = JSON.stringify(await call(m.ctx, 'keyflip_notify_test', { confirm: true }));
  assert.ok(!sent.includes(FAKE), sent);
  assert.match(sent, /"channel":"command","ok":false/);

  const rules = ['Bash(mysql -u root -p' + FAKE + ')', 'WebFetch'];
  for (const v of [
    { settings: { permissions: { allow: rules, deny: rules, ask: rules }, env: { REGION: FAKE } } },
    { key: 'permissions.allow', value: rules },
    { key: 'permissions', value: { allow: rules } },
    { key: 'env', value: { REGION: FAKE } },
    { key: 'env.REGION', value: FAKE },
    { key: 'mcpServers.x.env.REGION', value: FAKE },
    { key: 'servers.x.environment.REGION', value: FAKE },
    { key: 'servers.x.httpHeaders.X-One', value: FAKE },
    { key: 'servers.x.http_headers.X-One', value: FAKE },
    { key: 'servers.x.env.a.b', value: FAKE },
    { key: 'servers.x.environment.0', value: FAKE },
    { key: 'servers.x.headers.0', value: FAKE },
    { key: 'mcpServers.x.args.1', value: 'one ' + FAKE },
    { key: 'permissions.allow.0', value: rules[0] },
    { key: 'awsAuthRefresh', value: 'mysql -u root ' + FAKE },
    { settings: { awsCredentialExport: 'mysql -u root ' + FAKE } },
    { allow: ['mcp__db__query(' + FAKE + ')'] },
  ])
    assert.ok(!answerOf(v).includes(FAKE), answerOf(v));
  assert.match(answerOf({ allow: rules }), /Bash\(mysql .*WebFetch/);

  // The index row says that the title is a tool's, and holds one made of what the person wrote.
  const meta = JSON.parse(fs.readFileSync(path.join(m.ctx.configDir, 'conv-index', 'meta.json'), 'utf8'));
  assert.strictEqual(meta.sources['claude:local:' + sidOf(2)].remoteTitle, 'and now the zebra tests');
  assert.ok(!('remoteTitle' in meta.sources['claude:local:' + sidOf(1)]));
});
