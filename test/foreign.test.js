// Epic F: normalize other agents' session logs into keyflip's unified shape (src/foreign.js).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import * as foreign from '../src/foreign.js';

const AIDER = [
  '# aider chat started at 2026-07-07 09:00:00',
  '',
  '> Aider v0.50',
  '> Added foo.py to the chat',
  '',
  '#### add a hello function to foo.py',
  '',
  'Sure — here is a hello():',
  '',
  '```python',
  'def hello(): return "hi"',
  '```',
  '',
  '> Applied edit to foo.py',
  '> Commit abc123 add hello',
  '',
  '#### now add a test',
  '',
  'Added a test in test_foo.py.',
].join('\n');

const JSONL = [
  '{"type":"user","cwd":"/p","message":{"role":"user","content":"explain closures"}}',
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"A closure captures its scope."}]}}',
].join('\n');

test('detect: recognizes aider md, jsonl by extension and by content sniff', function () {
  assert.strictEqual(foreign.detect('.aider.chat.history.md', ''), 'aider');
  assert.strictEqual(foreign.detect('x.md', '# aider chat started at ...'), 'aider');
  assert.strictEqual(foreign.detect('gemini.jsonl', ''), 'jsonl');
  assert.strictEqual(foreign.detect('nohint', '{"type":"user","message":{"role":"user","content":"hi"}}'), 'jsonl');
  assert.strictEqual(foreign.detect('random.txt', 'just prose'), null);
});

test('parseAider: #### = user turns, > = summarized tool lines, other text = assistant', function () {
  const p = foreign.parseAider(AIDER);
  assert.strictEqual(p.counts.messages, 4);
  assert.strictEqual(p.counts.user, 2);
  assert.strictEqual(p.counts.assistant, 2);
  assert.strictEqual(p.messages[0].role, 'user');
  assert.strictEqual(p.messages[0].text, 'add a hello function to foo.py');
  assert.ok(p.messages[1].text.indexOf('def hello()') !== -1, 'code block preserved in the assistant turn');
  assert.deepStrictEqual(p.messages[1].tools, ['edit', 'commit'], 'aider status lines summarized as clean tool labels');
  assert.strictEqual(p.messages[1].text.indexOf('Applied edit'), -1, 'raw > status lines are NOT dumped into the text');
});

test('normalize: jsonl routes through the tested transcript parser', function () {
  const n = foreign.normalize('gemini.jsonl', JSONL);
  assert.strictEqual(n.tool, 'jsonl');
  assert.strictEqual(n.counts.messages, 2);
  assert.strictEqual(n.cwd, '/p');
  assert.strictEqual(n.messages[1].text, 'A closure captures its scope.');
});

test('normalize: aider file yields the unified shape tagged aider', function () {
  const n = foreign.normalize('.aider.chat.history.md', AIDER);
  assert.strictEqual(n.tool, 'aider');
  assert.ok(n.counts.messages === 4 && Array.isArray(n.messages));
});

test('normalize: an unrecognized format throws a clear error', function () {
  assert.throws(function () {
    foreign.normalize('notes.txt', 'just prose, not a session');
  }, /unrecognized session format/);
});

test('the normalized shape feeds straight into the transcript exporter', function () {
  const transcript = _transcript;
  const n = foreign.normalize('.aider.chat.history.md', AIDER);
  const md = transcript.toMarkdown(n, { id: n.tool });
  assert.ok(md.indexOf('### You') !== -1 && md.indexOf('### Claude') !== -1);
  const html = transcript.toHtml(n, { id: n.tool });
  assert.ok(/^<!doctype html>/i.test(html) && html.indexOf('class="msg u"') !== -1);
});

// --- Cursor SQLite + generic JSON (epic F extensions) ---
import cp from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as _transcript from '../src/transcript.js';
import * as cursor from '../src/cursor.js';
let HAS_SQLITE = false;
try {
  cp.execFileSync('sqlite3', ['--version'], { stdio: 'ignore' });
  HAS_SQLITE = true;
} catch {
  HAS_SQLITE = false;
}
function mkdb(sql) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-fdb-')), 'x.db');
  cp.execFileSync('sqlite3', [f], { input: sql });
  return fs.readFileSync(f);
}
function hasSqlite3() {
  const probe = cp.spawnSync('sqlite3', ['-version']);
  return !probe.error && probe.status === 0;
}

function j(o) {
  return JSON.stringify(o).replace(/'/g, "''");
}

test('detect: a SQLite file is recognized as cursor from its magic header', function (t) {
  if (!HAS_SQLITE) return t.skip('sqlite3 CLI not installed');
  const buf = mkdb('CREATE TABLE cursorDiskKV(key TEXT, value TEXT);\n');
  assert.strictEqual(foreign.detect('state.vscdb', buf), 'cursor');
});

test('parseCursor: bubbles ordered by the composer header list; roles from type', function (t) {
  if (!HAS_SQLITE) return t.skip('sqlite3 CLI not installed');
  const sql =
    'CREATE TABLE cursorDiskKV(key TEXT, value TEXT);\n' +
    "INSERT INTO cursorDiskKV VALUES('composerData:C1','" +
    j({ fullConversationHeadersOnly: [{ bubbleId: 'b1' }, { bubbleId: 'b2' }, { bubbleId: 'b3' }] }) +
    "');\n" +
    "INSERT INTO cursorDiskKV VALUES('bubbleId:C1:b2','" +
    j({ type: 2, text: 'the fix' }) +
    "');\n" +
    "INSERT INTO cursorDiskKV VALUES('bubbleId:C1:b1','" +
    j({ type: 1, text: 'my bug' }) +
    "');\n" +
    "INSERT INTO cursorDiskKV VALUES('bubbleId:C1:b3','" +
    j({ type: 1, text: 'thanks' }) +
    "');\n";
  const n = foreign.normalize('state.vscdb', mkdb(sql));
  assert.strictEqual(n.tool, 'cursor');
  assert.deepStrictEqual(
    n.messages.map(function (m) {
      return m.role + ':' + m.text;
    }),
    ['user:my bug', 'assistant:the fix', 'user:thanks'],
    'order + roles honored',
  );
});

test('parseJson: finds the largest array of message-like objects (opencode/generic)', function () {
  const doc = JSON.stringify({
    session: 'ses_x',
    meta: { model: 'x' },
    parts: [
      { role: 'user', text: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi back' }] },
      { role: 'user', text: '' },
    ],
  });
  const n = foreign.normalize('storage.json', doc);
  assert.strictEqual(n.tool, 'json');
  assert.strictEqual(n.counts.messages, 2, 'empty-text message dropped');
  assert.strictEqual(n.messages[0].text, 'hello');
  assert.strictEqual(n.messages[1].text, 'hi back');
});

test('discover: finds foreign sessions at the known locations, existence-gated', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-disc-'));
  // empty machine -> nothing
  assert.deepStrictEqual(foreign.discover({ home: home }), []);
  // seed the known locations
  const cur = path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage');
  const oc = path.join(home, '.local', 'share', 'opencode', 'project', 'p', 'storage');
  const gm = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'U1');
  [cur, oc, gm].forEach(function (d) {
    fs.mkdirSync(d, { recursive: true });
  });
  fs.writeFileSync(path.join(cur, 'state.vscdb'), 'SQLite format 3\0');
  fs.writeFileSync(path.join(oc, 'ses_1.json'), '{}');
  fs.writeFileSync(path.join(gm, 'transcript.jsonl'), '{}');
  const found = foreign.discover({ home: home });
  const tools = found
    .map(function (f) {
      return f.tool;
    })
    .sort();
  assert.deepStrictEqual(tools, ['gemini', 'opencode']);
  assert.ok(
    found.every(function (f) {
      return f.path && f.mtime;
    }),
  );
  // Cursor left this list on purpose: one `state.vscdb` is MANY chats, and treating the file as a
  // single source both hid all but the biggest composer and double-counted whatever src/cursor.js
  // reports. It must appear in exactly one family, and that family is now the dedicated one.
  assert.ok(!tools.includes('cursor'), 'foreign discovery does not claim a Cursor store any more');
  assert.strictEqual(
    cursor.storePaths({ home: home, env: {} }).length,
    1,
    'and the Cursor adapter finds the same file through its own default paths',
  );
});

test('discover: lists Qoder sessions, never login material, newest first', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-disc-'));
  const oc = path.join(home, '.local', 'share', 'opencode');
  const qd = path.join(home, '.qoder', 'projects', '-Users-me-proj');
  [path.join(oc, 'log'), path.join(oc, 'project', 'p', 'storage'), path.join(qd, 'sid-1', 'subagents')].forEach(
    function (d) {
      fs.mkdirSync(d, { recursive: true });
    },
  );
  // opencode keeps its login beside the session store — it must never be offered as a session.
  fs.writeFileSync(path.join(oc, 'auth.json'), '{"token":"secret"}');
  fs.writeFileSync(path.join(oc, 'account.json'), '{}');
  fs.writeFileSync(path.join(oc, 'log', 'run.json'), '{}');
  fs.writeFileSync(path.join(oc, 'project', 'p', 'storage', 'ses_1.json'), '{}');
  fs.writeFileSync(path.join(qd, 'sid-1.jsonl'), '{}');
  fs.writeFileSync(path.join(qd, 'sid-1', 'subagents', 'agent-a.jsonl'), '{}');
  const old = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(path.join(oc, 'project', 'p', 'storage', 'ses_1.json'), old, old);
  const found = foreign.discover({ home: home });
  assert.deepStrictEqual(
    found.map(function (f) {
      return f.tool + ':' + path.basename(f.path);
    }),
    ['qoder:sid-1.jsonl', 'opencode:ses_1.json'],
  );
});

test('parseYaml (Copilot/generic): extracts the conversation array from YAML', function () {
  const y = [
    'session: abc',
    'model: gpt-4o',
    'history:',
    '  - role: user',
    '    text: reverse a list?',
    '  - role: assistant',
    '    text: "use [::-1]"',
    '  - role: user',
    '    text: thanks',
  ].join('\n');
  const n = foreign.normalize('workspace.yaml', y);
  assert.strictEqual(n.tool, 'copilot');
  assert.strictEqual(n.counts.messages, 3);
  assert.deepStrictEqual(
    n.messages.map(function (m) {
      return m.role;
    }),
    ['user', 'assistant', 'user'],
  );
  assert.strictEqual(n.messages[1].text, 'use [::-1]');
});

test('detect: .yaml / workspace.yaml -> yaml (copilot)', function () {
  assert.strictEqual(foreign.detect('workspace.yaml', 'session: x\n'), 'yaml');
  assert.strictEqual(foreign.detect('x.yml', 'a: 1\n'), 'yaml');
});

test('resumeCommand: documented per-tool resume commands (best-effort)', function () {
  assert.strictEqual(foreign.resumeCommand('cursor', 'C1'), 'cursor agent --resume C1');
  assert.strictEqual(foreign.resumeCommand('copilot', 'abc'), 'copilot --resume=abc');
  assert.strictEqual(foreign.resumeCommand('opencode', 'ses_1'), 'opencode --session ses_1');
  assert.strictEqual(foreign.resumeCommand('command-code', 'sess-cc-1'), 'cmd --resume sess-cc-1');
  assert.strictEqual(foreign.resumeCommand('jsonl', 'x'), 'claude --resume x');
  assert.strictEqual(foreign.resumeCommand('aider', 'x'), null, 'aider has no resume id');
  assert.strictEqual(foreign.resumeCommand('cursor', null), null, 'no id -> null');
});

// --- Command Code (`cmd`) message-event JSONL ---------------------------------------------

const COMMANDCODE = [
  {
    id: 'e0',
    timestamp: '2026-10-19T12:00:00.000Z',
    sessionId: 'sess-cc-1',
    parentId: null,
    role: 'user',
    content: [{ type: 'text', text: 'Fix the parser.' }],
  },
  {
    id: 'e1',
    timestamp: '2026-10-19T12:00:01.000Z',
    sessionId: 'sess-cc-1',
    parentId: 'e0',
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'internal chain of thought' },
      { type: 'text', text: 'Reading the file.' },
      { type: 'tool-call', toolCallId: 't1', toolName: 'Read', input: { path: 'x' } },
    ],
  },
  {
    id: 'e2',
    timestamp: '2026-10-19T12:00:02.000Z',
    sessionId: 'sess-cc-1',
    parentId: 'e1',
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: 't1', toolName: 'Read', output: 'file body' }],
  },
  {
    id: 'e3',
    timestamp: '2026-10-19T12:00:03.000Z',
    sessionId: 'sess-cc-1',
    parentId: 'e2',
    role: 'user',
    content: [{ type: 'text', text: 'Now run the tests.' }],
  },
]
  .map((l) => JSON.stringify(l))
  .join('\n');

test('detect: Command Code is sniffed by its event shape, before the .jsonl shorthand', function () {
  // A .jsonl name alone would route it to the Claude/Gemini message-event parser.
  assert.strictEqual(foreign.detect('session.jsonl', COMMANDCODE), 'commandcode');
  assert.strictEqual(
    foreign.detect('notes.txt', '  \n' + COMMANDCODE),
    'commandcode',
    'leading blank lines do not hide the shape',
  );
  // Gemini/Claude JSONL keeps its own route.
  assert.strictEqual(
    foreign.detect('gemini.jsonl', '{"type":"user","message":{"role":"user","content":"hi"}}'),
    'jsonl',
  );
});

test('parseCommandCode: real turns only — reasoning and tool-result payloads are dropped', function () {
  const p = foreign.parseCommandCode(COMMANDCODE);
  assert.strictEqual(p.sessionId, 'sess-cc-1');
  assert.strictEqual(p.cwd, null, 'the log carries no cwd');
  assert.strictEqual(p.counts.messages, 3);
  assert.strictEqual(p.counts.user, 2);
  assert.strictEqual(p.counts.assistant, 1);
  assert.deepStrictEqual(
    p.messages.map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.strictEqual(p.messages[0].text, 'Fix the parser.');
  assert.strictEqual(p.messages[1].text, 'Reading the file.');
  assert.deepStrictEqual(p.messages[1].tools, ['Read']);
  assert.strictEqual(p.messages[1].text.indexOf('internal chain of thought'), -1);
  assert.strictEqual(p.messages[1].text.indexOf('file body'), -1, 'tool output is not a chat turn');
  assert.strictEqual(p.messages[1].ts, '2026-10-19T12:00:01.000Z');
});

test('normalize: Command Code tags the unified shape command-code', function () {
  const n = foreign.normalize('session.jsonl', COMMANDCODE);
  assert.strictEqual(n.tool, 'command-code');
  assert.strictEqual(n.counts.messages, 3);
  assert.strictEqual(n.messages[1].tools[0], 'Read');
});

// The v3 event log (live on 2026-10 installs): a `session` header record, then `message` records
// whose roles/blocks live under `message`, with thinking/tool_result payloads and a compaction row.
const COMMANDCODE_V3 = [
  { type: 'session', version: 3, id: 'sess-v3', timestamp: '2026-10-19T12:00:00.000Z', cwd: '/work/cc' },
  {
    type: 'message',
    timestamp: '2026-10-19T12:00:01.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'Fix the parser.' }] },
  },
  {
    type: 'message',
    timestamp: '2026-10-19T12:00:02.000Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'internal chain of thought', signature: 'sig' },
        { type: 'text', text: 'Reading the file.' },
        { type: 'tool_use', id: 't1', name: 'shell_command', input: { cmd: 'cat x' } },
      ],
    },
  },
  {
    type: 'message',
    timestamp: '2026-10-19T12:00:03.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] },
  },
  { type: 'compaction', timestamp: '2026-10-19T12:00:04.000Z' },
]
  .map((l) => JSON.stringify(l))
  .join('\n');

test('Command Code v3: session header gives id/cwd; message records keep only real turns', function () {
  assert.strictEqual(foreign.detect('session.jsonl', COMMANDCODE_V3), 'commandcode');
  const p = foreign.parseCommandCode(COMMANDCODE_V3);
  assert.strictEqual(p.sessionId, 'sess-v3');
  assert.strictEqual(p.cwd, '/work/cc');
  assert.strictEqual(p.counts.messages, 2);
  assert.strictEqual(p.messages[0].text, 'Fix the parser.');
  assert.strictEqual(p.messages[1].text, 'Reading the file.');
  assert.deepStrictEqual(p.messages[1].tools, ['shell_command']);
  assert.strictEqual(p.messages[1].text.indexOf('internal chain'), -1);
  assert.strictEqual(p.messages[1].text.indexOf('file body'), -1);
  assert.strictEqual(p.messages[1].ts, '2026-10-19T12:00:02.000Z');

  const n = foreign.normalize('session.jsonl', COMMANDCODE_V3);
  assert.strictEqual(n.tool, 'command-code');
  assert.strictEqual(n.cwd, '/work/cc');
});

test('discover: Command Code sessions, with checkpoints sidecars skipped', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-cc-disc-'));
  const proj = path.join(home, '.commandcode', 'projects', '-work-proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess-cc-1.jsonl'), COMMANDCODE);
  fs.writeFileSync(path.join(proj, 'sess-cc-1.meta.json'), '{"title":"Command Code task"}');
  fs.writeFileSync(path.join(proj, 'sess-cc-1.checkpoints.jsonl'), COMMANDCODE);
  fs.writeFileSync(path.join(proj, 'auth.json'), '{"apiKey":"secret"}');
  const found = foreign.discover({ home: home });
  assert.deepStrictEqual(
    found.map(function (f) {
      return f.tool + ':' + path.basename(f.path);
    }),
    ['command-code:sess-cc-1.jsonl'],
    'one session: no checkpoints, no meta file, no credential',
  );
});

// Post-audit reliability: a WAL-mode Cursor DB keeps recent writes in a sibling -wal file this
// zero-dep reader can't replay — normalize() must WARN rather than silently drop the newest chats.
test(
  'foreign: a non-empty -wal sibling triggers a stale-data warning',
  { skip: hasSqlite3() ? false : 'the sqlite3 CLI is not on PATH' },
  function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-wal-'));
    const db = path.join(dir, 'state.vscdb');
    cp.execFileSync('sqlite3', [db], {
      input:
        "CREATE TABLE cursorDiskKV(key TEXT, value BLOB); INSERT INTO cursorDiskKV VALUES('composerData:x', '" +
        j({ conversation: [{ type: 1, text: 'hi' }] }) +
        "');",
    });
    const buf = fs.readFileSync(db);
    assert.strictEqual(foreign.normalize(db, buf).warning, undefined, 'no warning when fully checkpointed');
    fs.writeFileSync(db + '-wal', Buffer.alloc(5000, 1)); // simulate an unflushed WAL
    const w = foreign.normalize(db, buf).warning;
    assert.ok(w && /wal/i.test(w), 'warns about the unflushed WAL');
    assert.ok(/quit cursor/i.test(w), 'tells the user how to checkpoint it');
  },
);

test('Copilot CLI events.jsonl: keeps user/assistant prose & tool names, excludes K9 reasoning/tool output/telemetry', function () {
  const events = [
    {
      type: 'session.start',
      id: 'e1',
      timestamp: '2026-11-10T10:00:00.000Z',
      data: { sessionId: 'cp-123', startTime: '2026-11-10T10:00:00.000Z', context: { cwd: '/work/cp' } },
    },
    { type: 'system.message', id: 'e2', timestamp: '2026-11-10T10:00:01.000Z', data: { content: 'PLANTED_SYSTEM' } },
    {
      type: 'user.message',
      id: 'e3',
      timestamp: '2026-11-10T10:00:02.000Z',
      data: { content: 'Explain webhook retries', transformedContent: 'PLANTED_TRANSFORMED_WRAPPER' },
    },
    { type: 'assistant.turn_start', id: 'e4', timestamp: '2026-11-10T10:00:03.000Z', data: { turnId: '0' } },
    {
      type: 'assistant.message',
      id: 'e5',
      timestamp: '2026-11-10T10:00:04.000Z',
      data: {
        content: 'Use exponential backoff.',
        reasoningBlocks: [{ text: 'PLANTED_REASONING_BLOCK' }],
        reasoningOpaque: 'PLANTED_OPAQUE',
        encryptedContent: 'PLANTED_ENCRYPTED',
        toolRequests: [{ toolCallId: 'tc1', name: 'bash' }],
      },
    },
    {
      type: 'tool.execution_complete',
      id: 'e6',
      timestamp: '2026-11-10T10:00:05.000Z',
      data: { toolCallId: 'tc1', result: { content: 'PLANTED_TOOL_OUTPUT' } },
    },
    { type: 'session.usage_record', id: 'e7', timestamp: '2026-11-10T10:00:06.000Z', data: { tokens: 99 } },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n');

  assert.strictEqual(foreign.detect('/tmp/.copilot/session-state/cp-123/events.jsonl', events), 'copilot-events');
  assert.strictEqual(foreign.detect('unnamed.log', events), 'copilot-events');

  const p = foreign.parseCopilotEvents(events);
  assert.strictEqual(p.sessionId, 'cp-123');
  assert.strictEqual(p.cwd, '/work/cp');
  assert.strictEqual(p.counts.messages, 2);
  assert.strictEqual(p.messages[0].role, 'user');
  assert.strictEqual(p.messages[0].text, 'Explain webhook retries');
  assert.strictEqual(p.messages[1].role, 'assistant');
  assert.strictEqual(p.messages[1].text, 'Use exponential backoff.');
  assert.deepStrictEqual(p.messages[1].tools, ['bash']);

  const joined = p.messages.map((m) => m.text).join('\n');
  for (const planted of [
    'PLANTED_SYSTEM',
    'PLANTED_TRANSFORMED_WRAPPER',
    'PLANTED_REASONING_BLOCK',
    'PLANTED_OPAQUE',
    'PLANTED_ENCRYPTED',
    'PLANTED_TOOL_OUTPUT',
  ]) {
    assert.strictEqual(joined.indexOf(planted), -1, planted + ' must not enter parsed messages');
  }

  const norm = foreign.normalize('events.jsonl', events);
  assert.strictEqual(norm.tool, 'copilot');
  assert.strictEqual(norm.counts.messages, 2);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-cp-disc-'));
  try {
    const s1 = path.join(home, '.copilot', 'session-state', 'cp-123');
    const s2 = path.join(home, '.copilot', 'session-state', 'cp-yaml-only');
    fs.mkdirSync(s1, { recursive: true });
    fs.mkdirSync(s2, { recursive: true });
    fs.writeFileSync(path.join(s1, 'events.jsonl'), events + '\n');
    fs.writeFileSync(path.join(s1, 'workspace.yaml'), 'id: cp-123\ncwd: /work/cp\n');
    fs.writeFileSync(path.join(s2, 'workspace.yaml'), 'id: cp-yaml-only\n');
    const found = foreign.discover({ home: home });
    assert.deepStrictEqual(
      found.map((f) => f.tool + ':' + path.basename(f.path)),
      ['copilot:events.jsonl'],
      'only events.jsonl is discovered; workspace.yaml alone yields no session',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Grok chat_history.jsonl: skips synthetic_reason, reasoning, tool_result, and telemetry siblings', function () {
  const chat = [
    { type: 'system', content: 'PLANTED_GROK_SYSTEM' },
    { type: 'user', content: [{ type: 'text', text: 'PLANTED_REMINDER' }], synthetic_reason: 'system_reminder' },
    {
      type: 'user',
      timestamp: '2026-11-11T09:00:00.000Z',
      content: [{ type: 'text', text: 'How do I shard workers?' }],
    },
    { type: 'reasoning', content: 'PLANTED_GROK_REASONING' },
    {
      type: 'assistant',
      timestamp: '2026-11-11T09:00:02.000Z',
      content: 'Use a hash ring.',
      tool_calls: [{ id: 'tc1', name: 'Read', arguments: '{}' }],
    },
    { type: 'tool_result', content: 'PLANTED_GROK_TOOL_RESULT' },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n');

  assert.strictEqual(foreign.detect('/tmp/.grok/sessions/p/s1/chat_history.jsonl', chat), 'grok');
  assert.strictEqual(foreign.detect('unnamed.log', chat), 'grok');

  const p = foreign.parseGrokChat(chat);
  assert.strictEqual(p.counts.messages, 2);
  assert.strictEqual(p.messages[0].role, 'user');
  assert.strictEqual(p.messages[0].text, 'How do I shard workers?');
  assert.strictEqual(p.messages[1].role, 'assistant');
  assert.strictEqual(p.messages[1].text, 'Use a hash ring.');
  assert.deepStrictEqual(p.messages[1].tools, ['Read']);

  const joined = p.messages.map((m) => m.text).join('\n');
  for (const planted of [
    'PLANTED_GROK_SYSTEM',
    'PLANTED_REMINDER',
    'PLANTED_GROK_REASONING',
    'PLANTED_GROK_TOOL_RESULT',
  ]) {
    assert.strictEqual(joined.indexOf(planted), -1, planted + ' must be excluded');
  }

  const norm = foreign.normalize('chat_history.jsonl', chat);
  assert.strictEqual(norm.tool, 'grok');
  assert.strictEqual(norm.counts.messages, 2);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-grok-disc-'));
  try {
    const sdir = path.join(home, '.grok', 'sessions', '%2Fwork%2Fproj', 'sess-1');
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, 'chat_history.jsonl'), chat + '\n');
    fs.writeFileSync(path.join(sdir, 'events.jsonl'), '{"event":"telemetry"}\n');
    fs.writeFileSync(path.join(sdir, 'prompt_history.jsonl'), '{"prompt":"old"}\n');
    const found = foreign.discover({ home: home });
    assert.deepStrictEqual(
      found.map((f) => f.tool + ':' + path.basename(f.path)),
      ['grok:chat_history.jsonl'],
      'telemetry events.jsonl and prompt_history.jsonl under .grok/sessions are skipped',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
