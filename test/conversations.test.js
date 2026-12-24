// The canonical conversation layer: one shape for every local AI tool, harness noise stripped,
// ids/prefixes resolvable. Fixtures are synthetic — no real transcripts, no credentials.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import v8 from 'v8';
import vm from 'vm';
import zlib from 'zlib';
import { randomToken } from './fake-secret.js';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as conversations from '../src/conversations.js';
import * as transcript from '../src/transcript.js';

function ctxFor() {
  const ctx = makeCtx();
  // Never read the real machine's CODEX_HOME while testing.
  ctx.env = {};
  return ctx;
}

function writeClaude(ctx, id, lines) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path.join(dir, id + '.jsonl');
}

function writeCodex(ctx, name, lines) {
  const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function loadAll(ctx) {
  return conversations.discover(ctx, { foreign: false }).map((s) => conversations.load(ctx, s, {}));
}

test('Claude transcript: harness wrappers are stripped, machine turns dropped, tools kept', function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'sess-1', [
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: '<system-reminder>secret context</system-reminder>Refactor the parser.' },
    },
    {
      type: 'assistant',
      timestamp: '2026-01-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading the file.' },
          { type: 'tool_use', name: 'Read', input: { path: 'x' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:02.000Z',
      message: { role: 'user', content: '<task-notification>background job finished</task-notification>' },
    },
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:03.000Z',
      message: { role: 'user', content: '<skill-format>true</skill-format>Now check the tests.' },
    },
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:04.000Z',
      // The host repeats the id on the CLOSING tag; the old regex left the whole block in place.
      message: { role: 'user', content: '<pasted_content id="c1">hello paste</pasted_content id="c1">' },
    },
  ]);
  const convs = loadAll(ctx);
  assert.strictEqual(convs.length, 1);
  const c = convs[0];
  assert.strictEqual(c.id, 'claude:local:sess-1');
  assert.strictEqual(c.app, 'claude');
  assert.strictEqual(c.cwd, '/work/proj');
  assert.strictEqual(c.title, 'Refactor the parser.');
  assert.strictEqual(c.counts.messages, 4);
  assert.strictEqual(c.counts.user, 3);
  assert.strictEqual(c.counts.assistant, 1);
  assert.strictEqual(c.messages[0].text, 'Refactor the parser.');
  assert.strictEqual(c.messages[1].tools[0], 'Read');
  assert.strictEqual(c.messages[2].text, 'Now check the tests.');
  assert.strictEqual(c.messages[3].text, 'hello paste');
  const joined = c.messages.map((m) => m.text).join('\n');
  assert.ok(!/<(pasted_content|skill-format|system-reminder|task-notification)/.test(joined), joined);
  // Hash is a pure function of the kept messages: a second load agrees.
  assert.strictEqual(conversations.load(ctx, conversations.discover(ctx, { foreign: false })[0], {}).hash, c.hash);
});

test('a title taken from the first message is masked before it is shortened', function () {
  const token = randomToken('ghp_', 36);
  const ctx = ctxFor();
  const say = 'Please check why the harbour lamp service refuses this key since Monday night: ' + token;
  writeClaude(ctx, 'cut-title', [
    {
      type: 'user',
      sessionId: 'cut-title',
      timestamp: '2026-01-01T10:00:00Z',
      message: { role: 'user', content: say },
    },
  ]);
  const c = loadAll(ctx)[0];
  assert.ok(c.title.startsWith('Please check why the harbour lamp'));
  assert.ok(c.title.length <= 100);
  assert.ok(!c.title.includes(token.slice(0, 12)), 'no part of the value is left in the title');
});

test('title falls back past a continuation preamble to the first human sentence', function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'sess-2', [
    {
      type: 'user',
      message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: 'Ready.' },
    },
    { type: 'user', message: { role: 'user', content: 'Fix the flaky CI job.' } },
  ]);
  const c = loadAll(ctx)[0];
  assert.strictEqual(c.title, 'Fix the flaky CI job.');
});

test('Codex rollout: session_meta names the id/cwd and consecutive echoes collapse', function () {
  const ctx = ctxFor();
  writeCodex(ctx, 'rollout-2026-01-01T10-00-00-abc12345.jsonl', [
    {
      type: 'session_meta',
      timestamp: '2026-01-01T10:00:00.000Z',
      payload: { session_id: 'abc12345', cwd: '/work/codex', originator: 'codex_cli' },
    },
    {
      type: 'response_item',
      timestamp: '2026-01-01T10:00:01.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Ship the release.' }] },
    },
    {
      type: 'response_item',
      // app event stream repeats the same turn: must not become two messages
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Ship the release.' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-01-01T10:00:02.000Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }],
      },
    },
  ]);
  const convs = loadAll(ctx);
  assert.strictEqual(convs.length, 1);
  const c = convs[0];
  assert.strictEqual(c.id, 'codex:abc12345');
  assert.strictEqual(c.surface, 'cli');
  assert.strictEqual(c.cwd, '/work/codex');
  assert.strictEqual(c.counts.messages, 2);
  assert.strictEqual(c.title, 'Ship the release.');
});

test('Codex rollout: a UUID in a PARENT directory never becomes the conversation id', function () {
  // A home under a session-UUID scratch dir (or a worktree named after a session) used to give every
  // rollout below it that one directory UUID as its id, so they collided.
  const base = makeCtx().home;
  const ctx = makeCtx({ home: path.join(base, '33333333-3333-4333-8333-333333333333', 'home') });
  ctx.env = {};
  const meta = (sid) => ({
    type: 'session_meta',
    timestamp: '2026-01-01T10:00:00.000Z',
    payload: { session_id: sid, cwd: '/work/codex', originator: 'codex_cli' },
  });
  const turn = (text) => ({
    type: 'response_item',
    timestamp: '2026-01-01T10:00:01.000Z',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  });
  writeCodex(ctx, 'rollout-2026-01-01T10-00-00-aaaa0001.jsonl', [meta('aaaa0001'), turn('One.')]);
  writeCodex(ctx, 'rollout-2026-01-01T11-00-00-bbbb0002.jsonl', [meta('bbbb0002'), turn('Two.')]);
  const ids = loadAll(ctx)
    .map((c) => c.id)
    .sort();
  assert.deepStrictEqual(ids, ['codex:aaaa0001', 'codex:bbbb0002']);
});

test('Codex rollout: a resumed thread keeps its own id, not the parent session_id', function () {
  const ctx = ctxFor();
  const head = (own) => ({
    type: 'session_meta',
    timestamp: '2026-01-01T10:00:00.000Z',
    payload: { session_id: 'parent0001', id: own, cwd: '/work/codex', originator: 'codex_cli' },
  });
  const turn = (text) => ({
    type: 'response_item',
    timestamp: '2026-01-01T10:00:01.000Z',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  });
  writeCodex(ctx, 'rollout-2026-01-01T10-00-00-own00001.jsonl', [head('own00001'), turn('First segment.')]);
  writeCodex(ctx, 'rollout-2026-01-01T11-00-00-own00002.jsonl', [head('own00002'), turn('Second segment.')]);
  const ids = loadAll(ctx)
    .map((c) => c.id)
    .sort();
  assert.deepStrictEqual(ids, ['codex:own00001', 'codex:own00002']);
});

test('Codex Desktop: a fork and a parent echoed in a second session_meta keep their own id', function () {
  const ctx = ctxFor();
  const PARENT = '11111111-1111-4111-8111-111111111111';
  const FORK = '22222222-2222-4222-8222-222222222222';
  const OWN = '44444444-4444-4444-8444-444444444444';
  const RESUMED = '33333333-3333-4333-8333-333333333333';
  const meta = (id, sid) => ({
    type: 'session_meta',
    timestamp: '2026-10-01T10:00:00.000Z',
    payload: { id: id, session_id: sid, cwd: '/work/codex', originator: 'codex_desktop' },
  });
  const turn = (text) => ({
    type: 'response_item',
    timestamp: '2026-10-01T10:00:01.000Z',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }] },
  });
  // A fork: the file is named parent_own and its session_meta only knows the parent.
  writeCodex(ctx, 'rollout-2026-10-19T11-26-02-' + PARENT + '_' + FORK + '.jsonl', [
    meta(PARENT, PARENT),
    turn('Fork.'),
  ]);
  // A resumed rollout: two session_meta lines, the second repeats the parent thread.
  writeCodex(ctx, 'rollout-2026-10-16T09-40-34-' + RESUMED + '.jsonl', [
    meta(OWN, RESUMED),
    meta(RESUMED, RESUMED),
    turn('Resumed.'),
  ]);
  // The parent's own rollout: the only id it has is the parent thread.
  writeCodex(ctx, 'rollout-2026-10-16T08-38-34-' + RESUMED + '.jsonl', [meta(RESUMED, RESUMED), turn('Parent.')]);

  const ids = loadAll(ctx)
    .map((c) => c.id)
    .sort();
  assert.deepStrictEqual(ids, ['codex:' + FORK, 'codex:' + RESUMED, 'codex:' + OWN].sort());
  assert.strictEqual(new Set(ids).size, 3, 'three rollouts, three conversations');
});

test('Kiro CLI: Prompt/AssistantMessage blocks become user/assistant turns', function () {
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.kiro', 'sessions', 'cli');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'k1.json'),
    JSON.stringify({ session_id: 'k1', title: 'Kiro task', cwd: '/work/kiro', created_at: '2026-01-01T09:00:00Z' }),
  );
  fs.writeFileSync(
    path.join(dir, 'k1.jsonl'),
    [
      { kind: 'Prompt', data: { timestamp: '2026-01-01T09:00:01Z', content: [{ kind: 'text', data: 'Add a test.' }] } },
      {
        kind: 'AssistantMessage',
        data: {
          timestamp: '2026-01-01T09:00:02Z',
          content: [
            { kind: 'text', data: 'Writing it.' },
            { kind: 'toolUse', data: { name: 'fs_write' } },
          ],
        },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  const c = loadAll(ctx)[0];
  assert.strictEqual(c.id, 'kiro:cli:k1');
  assert.strictEqual(c.app, 'kiro');
  assert.strictEqual(c.title, 'Kiro task');
  assert.strictEqual(c.cwd, '/work/kiro');
  assert.deepStrictEqual(
    c.messages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.deepStrictEqual(c.messages[1].tools, ['fs_write']);
});

test('Command Code: title comes from the .meta.json sidecar and the surface is cli', function () {
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.commandcode', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'sess-cc-1';
  const lines = [
    { sessionId: id, role: 'user', content: [{ type: 'text', text: 'Refactor the parser.' }] },
    {
      sessionId: id,
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading the file.' },
        { type: 'tool-call', toolCallId: 't1', toolName: 'Read', input: { path: 'x' } },
      ],
    },
    { sessionId: id, role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', output: 'body' }] },
  ];
  fs.writeFileSync(path.join(dir, id + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, id + '.meta.json'), JSON.stringify({ title: 'Command Code task' }));
  // Must never be listed as a session of its own.
  fs.writeFileSync(path.join(dir, id + '.checkpoints.jsonl'), JSON.stringify(lines[0]) + '\n');

  const convs = conversations.discover(ctx, { foreign: true }).map((s) => conversations.load(ctx, s, {}));
  assert.strictEqual(convs.length, 1);
  const c = convs[0];
  assert.ok(c.id.indexOf('foreign:command-code:') === 0, c.id);
  assert.strictEqual(c.app, 'command-code');
  assert.strictEqual(c.surface, 'cli');
  assert.strictEqual(c.title, 'Command Code task');
  assert.deepStrictEqual(
    c.messages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.deepStrictEqual(c.messages[1].tools, ['Read']);
});

test('Command Code v3: the session header supplies cwd for the conversation', function () {
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.commandcode', 'projects', '-work-cc');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'session', version: 3, id: 'v3-1', timestamp: '2026-10-19T12:00:00.000Z', cwd: '/work/cc' },
    {
      type: 'message',
      timestamp: '2026-10-19T12:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Ship it.' }] },
    },
    {
      type: 'message',
      timestamp: '2026-10-19T12:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    },
  ];
  fs.writeFileSync(path.join(dir, 'v3-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const c = conversations.discover(ctx, { foreign: true }).map((s) => conversations.load(ctx, s, {}))[0];
  assert.strictEqual(c.app, 'command-code');
  assert.strictEqual(c.surface, 'cli');
  assert.strictEqual(c.cwd, '/work/cc');
  assert.strictEqual(c.title, 'Ship it.');
  assert.strictEqual(c.counts.messages, 2);
});

test('matchRef accepts a full id, a unique prefix, and a unique title; ambiguity is refused', function () {
  const rows = [
    { id: 'claude:local:aaaa1111', title: 'Fix CI' },
    { id: 'claude:local:aaaa2222', title: 'Write docs' },
    { id: 'codex:bbbb3333', title: 'Fix CI too' },
  ];
  assert.strictEqual(conversations.matchRef(rows, 'claude:local:aaaa1111').match.id, 'claude:local:aaaa1111');
  assert.strictEqual(conversations.matchRef(rows, 'aaaa2').match.id, 'claude:local:aaaa2222');
  assert.strictEqual(conversations.matchRef(rows, 'Write docs').match.id, 'claude:local:aaaa2222');
  const amb = conversations.matchRef(rows, 'aaaa');
  assert.strictEqual(amb.match, null);
  assert.strictEqual(amb.reason, 'ambiguous');
  assert.strictEqual(amb.candidates.length, 2);
  assert.strictEqual(conversations.matchRef(rows, 'nope').reason, 'not-found');
});

test('a missing source is a CONV_SOURCE_GONE error, not an empty conversation', function () {
  const ctx = ctxFor();
  const gone = path.join(ctx.home, 'gone.jsonl');
  assert.throws(
    () => conversations.loadPath(ctx, gone, {}),
    (e) => e && e.code === 'CONV_SOURCE_GONE',
  );
});

test('transcript.parse and streaming parsers bound per-message text, message count, and total text bytes while convHash streams without full-array JSON.stringify', function () {
  // MEDIUM 1: transcript.parse must clamp message text at MAX_MESSAGE_CHARS (200k) during feedLine
  // rather than holding unbounded strings in memory.
  const hugeText = 'x'.repeat(350000);
  const parsed = transcript.parse(
    JSON.stringify({
      type: 'user',
      timestamp: '2026-10-01T10:00:00.000Z',
      message: { role: 'user', content: hugeText },
    }) + '\n',
  );
  assert.strictEqual(parsed.messages.length, 1);
  assert.strictEqual(parsed.messages[0].text.length, 200000, 'transcript.parse must clamp message text to 200k chars');

  // Streaming parser must also stop accumulating messages past maxMessages / maxTextBytes.
  const p = transcript.createParser({ maxMessages: 3, maxTextBytes: 500 });
  for (let i = 0; i < 10; i++) {
    p.feedLine(
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'turn-' + i + '-' + 'a'.repeat(200) },
      }),
    );
  }
  const bounded = p.finish();
  assert.ok(bounded.messages.length <= 3, 'createParser must respect maxMessages during streaming');

  // convHash must match SHA-1(JSON.stringify(messages)) without calling JSON.stringify on the whole array.
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'hash-check', [
    { type: 'user', message: { role: 'user', content: 'First message' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Second message' } },
  ]);
  const conv = conversations.loadPath(ctx, file, {});
  const expected = crypto.createHash('sha1').update(JSON.stringify(conv.messages)).digest('hex');
  assert.strictEqual(conv.hash, expected);
});

test('streamed foreign .md fallback enforces the 160 MB MAX_FILE_BYTES cap instead of reading the whole file into memory', function () {
  // MEDIUM 2: A foreign .md or .jsonl file whose header is not aider/jsonl/commandcode must NOT bypass
  // the 160 MB whole-file cap via fs.readFileSync(filePath).
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.aider');
  fs.mkdirSync(dir, { recursive: true });
  const bigMd = path.join(dir, 'non-aider.md');
  const fd = fs.openSync(bigMd, 'w');
  try {
    // Write a non-Aider header followed by >160 MB (161 MB total)
    fs.writeSync(fd, Buffer.from('# Plain markdown file that is not an aider header\n\n'));
    const chunk = Buffer.alloc(16 * 1024 * 1024, 0x61); // 16 MB of 'a'
    chunk[chunk.length - 1] = 0x0a;
    for (let i = 0; i < 10; i++) fs.writeSync(fd, chunk);
    fs.writeSync(fd, Buffer.alloc(2 * 1024 * 1024, 0x61));
  } finally {
    fs.closeSync(fd);
  }
  try {
    const size = fs.statSync(bigMd).size;
    assert.ok(size > 160 * 1024 * 1024);
    assert.throws(
      () =>
        conversations.load(
          ctx,
          { kind: 'foreign', app: 'aider', tool: 'aider', surface: 'cli', path: bigMd, size: size, mtimeMs: 0 },
          {},
        ),
      /larger than 160 MB/,
      'non-streaming foreign fallback must reject files >160 MB',
    );
  } finally {
    fs.rmSync(bigMd, { force: true });
  }
});

test('forEachLine records a warning when a line exceeds MAX_LINE_CHARS instead of dropping it silently', function () {
  // LOW 1: Oversized lines dropped by forEachLine must be surfaced in conv.warnings.
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'oversized-line', [
    { type: 'user', message: { role: 'user', content: 'Normal first turn.' } },
    { type: 'assistant', message: { role: 'assistant', content: 'X'.repeat(5000) } },
    { type: 'user', message: { role: 'user', content: 'Normal third turn.' } },
  ]);
  const conv = conversations.loadPath(ctx, file, { maxLineChars: 1000 });
  assert.strictEqual(conv.counts.messages, 2, 'the oversized middle line was skipped');
  assert.ok(Array.isArray(conv.warnings) && conv.warnings.length === 1, 'warning recorded on conversation');
  assert.match(conv.warnings[0].error, /oversized line|exceeded/i);
});

test('forEachLine streams an actual >160 MB JSONL session and UTF-8 across chunk boundaries', function () {
  // LOW 2: Prove that a session >160 MB (which the old whole-file readText rejected) is streamed
  // and indexed cleanly with bounded memory.
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'over-160mb.jsonl');
  const fd = fs.openSync(file, 'w');
  try {
    const firstLine =
      JSON.stringify({
        type: 'user',
        timestamp: '2026-10-01T10:00:00.000Z',
        cwd: '/work/large',
        message: { role: 'user', content: 'Turn #0: ğüşıöçĞÜŞİÖÇ start of >160MB session' },
      }) + '\n';
    fs.writeSync(fd, Buffer.from(firstLine, 'utf8'));
    // Write 161 MB of valid JSONL tool/progress lines (ignored by transcript parser) so the file
    // genuinely exceeds the 160 MB MAX_FILE_BYTES limit while keeping test execution fast.
    const fillerLine =
      JSON.stringify({
        type: 'progress',
        data: 'ğüşıöçĞÜŞİÖÇ'.repeat(4000),
      }) + '\n';
    const fillerBuf = Buffer.from(fillerLine.repeat(180), 'utf8'); // ~16.5 MB per write
    for (let i = 0; i < 10; i++) fs.writeSync(fd, fillerBuf);
    const lastLine =
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-10-01T10:05:00.000Z',
        cwd: '/work/large',
        message: { role: 'assistant', content: 'Turn #last: ğüşıöçĞÜŞİÖÇ end of >160MB session' },
      }) + '\n';
    fs.writeSync(fd, Buffer.from(lastLine, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
  try {
    const size = fs.statSync(file).size;
    assert.ok(size > 160 * 1024 * 1024, 'fixture must be >160 MB, got ' + size);
    const conv = conversations.loadPath(ctx, file, {});
    assert.strictEqual(conv.id, 'claude:local:over-160mb');
    assert.strictEqual(conv.counts.messages, 2);
    assert.match(conv.messages[0].text, /^Turn #0: ğüşıöçĞÜŞİÖÇ/);
    assert.match(conv.messages[1].text, /^Turn #last: ğüşıöçĞÜŞİÖÇ/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('a JSONL session above 2 GB is read to its last line', { skip: process.platform === 'win32' }, function () {
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'over-2gb', [{ type: 'user', message: { role: 'user', content: 'before the gap' } }]);
  // A sparse hole of 2 GB takes no disk and counts as one oversized line.
  fs.truncateSync(file, 2 ** 31);
  const last = { type: 'assistant', message: { role: 'assistant', content: 'after the gap' } };
  fs.appendFileSync(file, '\n' + JSON.stringify(last) + '\n');
  try {
    const conv = conversations.loadPath(ctx, file, {});
    assert.deepStrictEqual(
      conv.messages.map((m) => m.text),
      ['before the gap', 'after the gap'],
    );
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('a message cut at the length cap does not keep the line it came from in memory', function () {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const ctx = ctxFor();
  // 30 messages of 6 MB each: 180 MB in the file, 6 MB kept.
  const turn = (role, i) => ({ type: role, message: { role: role, content: i + 'x'.repeat(6 * 1048576) } });
  const claude = writeClaude(ctx, 'long-messages', []);
  const kiroDir = path.join(ctx.home, '.kiro', 'sessions', 'cli');
  fs.mkdirSync(kiroDir, { recursive: true });
  const kiro = path.join(kiroDir, 'long-messages.jsonl');
  for (let i = 0; i < 30; i++) {
    fs.appendFileSync(claude, JSON.stringify(turn(i % 2 ? 'assistant' : 'user', i)) + '\n');
    const data = { content: [{ kind: 'text', data: i + 'y'.repeat(6 * 1048576) }] };
    fs.appendFileSync(kiro, JSON.stringify({ kind: 'Prompt', data: data }) + '\n');
  }
  for (const file of [claude, kiro]) {
    gc();
    const before = process.memoryUsage().heapUsed;
    const conv = conversations.loadPath(ctx, file, {});
    gc();
    const kept = (process.memoryUsage().heapUsed - before) / 1048576;
    assert.strictEqual(conv.counts.messages, 30);
    assert.ok(kept < 60, path.basename(path.dirname(file)) + ' keeps ' + Math.round(kept) + ' MB');
    fs.rmSync(file, { force: true });
  }
});

test('the size limit of a streamed source comes from the option, then conv.maxSourceMb, and counts an archive unpacked', function () {
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'limited', [{ type: 'user', message: { role: 'user', content: 'a'.repeat(5000) } }]);
  const over = { code: 'CONV_TOO_LARGE' };
  assert.throws(() => conversations.loadPath(ctx, file, { maxStreamBytes: 4096 }), over);
  assert.strictEqual(conversations.loadPath(ctx, file, {}).counts.messages, 1);
  assert.strictEqual(conversations.streamLimit(ctx), conversations.MAX_STREAM_BYTES);
  config.set(ctx, 'conv.maxSourceMb', '3');
  assert.strictEqual(conversations.streamLimit(ctx), 3 * 1048576);
  config.set(ctx, 'conv.maxSourceMb', '0');
  assert.strictEqual(conversations.streamLimit(ctx), Infinity);
  const gz = file + '.gz';
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(file)));
  assert.throws(() => conversations.forEachLine(gz, () => {}, { gzMemoryBytes: 1024, maxStreamBytes: 4096 }), over);
});

test('a gz source over the size limit once unpacked is too large on both ways, and is not unpacked past the limit', function (t) {
  const ctx = ctxFor();
  // Its own temp dir: another test file counts the gz temp dirs in the shared one.
  for (const k of ['TMPDIR', 'TEMP', 'TMP']) {
    const was = process.env[k];
    process.env[k] = ctx.home;
    t.after(() => (was === undefined ? delete process.env[k] : (process.env[k] = was)));
  }
  const file = writeClaude(ctx, 'gzlimit', [{ data: crypto.randomBytes(300000).toString('hex') }]);
  const size = fs.statSync(file).size;
  const gz = file + '.gz';
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(file)));
  const torn = file + '.torn.gz'; // its end is missing: unpacking all of it gives another error
  fs.writeFileSync(torn, fs.readFileSync(gz).subarray(0, -1000));
  const limit = 450000;
  assert.ok(fs.statSync(gz).size < limit && size > limit);
  let got = 0;
  const read = (f, max, mem) => () =>
    conversations.forEachLine(f, () => got++, { maxStreamBytes: max, gzMemoryBytes: mem });
  let plain = null;
  try {
    read(file, limit)();
  } catch (e) {
    plain = { code: e.code, message: e.message };
  }
  assert.strictEqual(plain && plain.code, 'CONV_TOO_LARGE');
  // In memory (the limit below and at the memory size), then through a temp file.
  for (const mem of [undefined, limit, 1024]) {
    assert.throws(read(gz, limit, mem), plain);
    assert.throws(read(torn, limit, mem), plain);
    assert.throws(read(torn, Infinity, mem), /could not decompress/);
    assert.strictEqual(got, 0);
    read(gz, size, mem)(); // exactly the limit is fine
    assert.strictEqual(got, 1);
    got = 0;
  }
  assert.ok(!fs.readdirSync(ctx.home).some((n) => n.startsWith('keyflip-gz-')), 'no temp dir is left');
});

test('discover sorts newest-first before capping and distributes a tight budget across apps without starvation', function () {
  const ctx = ctxFor();
  const kiroDir = path.join(ctx.home, '.kiro', 'sessions', 'cli');
  const qoderDir = path.join(ctx.home, '.qoder', 'projects', '-work-q');
  fs.mkdirSync(kiroDir, { recursive: true });
  fs.mkdirSync(qoderDir, { recursive: true });
  const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
  for (let i = 0; i < 20; i++) {
    const file = path.join(kiroDir, 'k-' + String(i).padStart(2, '0') + '.jsonl');
    fs.writeFileSync(
      file,
      JSON.stringify({ kind: 'Prompt', data: { content: [{ kind: 'text', data: 'k ' + i }] } }) + '\n',
    );
    const t = new Date(baseMs - i * 1000);
    fs.utimesSync(file, t, t);
  }
  for (let i = 0; i < 2; i++) {
    const file = path.join(qoderDir, 'q-' + i + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'q ' + i } }) + '\n');
    const t = new Date(baseMs - (100 + i) * 1000);
    fs.utimesSync(file, t, t);
  }

  const all = conversations.discover(ctx, {});
  assert.strictEqual(all.length, 22);
  assert.strictEqual(all.totalCandidates, 22);
  assert.strictEqual(all.truncated, 0);
  assert.strictEqual(
    all.filter((s) => s.app === 'qoder').length,
    2,
    'older qoder sessions must not be starved by newer kiro sessions',
  );
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i - 1].mtimeMs >= all[i].mtimeMs, 'discover output stays newest-first');
  }

  const capped = conversations.discover(ctx, { limitSources: 10 });
  assert.strictEqual(capped.length, 10);
  assert.strictEqual(capped.totalCandidates, 22);
  assert.strictEqual(capped.truncated, 12);
  assert.ok(
    capped.some((s) => s.app === 'qoder'),
    'tight total budget still reserves slots for smaller apps',
  );

  const perApp = conversations.discover(ctx, { perAppBudget: 5 });
  assert.strictEqual(perApp.length, 7);
  assert.strictEqual(perApp.totalCandidates, 22);
  assert.strictEqual(perApp.truncated, 15);
  assert.strictEqual(perApp.filter((s) => s.app === 'kiro').length, 5);
  assert.strictEqual(perApp.filter((s) => s.app === 'qoder').length, 2);
});

test('Copilot CLI: reads events.jsonl with sibling workspace.yaml metadata and excludes reasoning/tool output', function () {
  const ctx = ctxFor();
  try {
    const dir = path.join(ctx.home, '.copilot', 'session-state', 'cp-sess-9');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'workspace.yaml'),
      [
        'id: cp-sess-9',
        'name: Fix OAuth callback loop',
        'cwd: /work/copilot-app',
        'created_at: 2026-11-12T08:00:00.000Z',
        'updated_at: 2026-11-12T08:05:00.000Z',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'events.jsonl'),
      [
        {
          type: 'session.start',
          timestamp: '2026-11-12T08:00:00.000Z',
          data: { sessionId: 'cp-sess-9', context: { cwd: '/work/copilot-app' } },
        },
        {
          type: 'user.message',
          timestamp: '2026-11-12T08:01:00.000Z',
          data: { content: 'Why does the callback loop?', transformedContent: 'PLANTED_TRANSFORMED' },
        },
        {
          type: 'assistant.message',
          timestamp: '2026-11-12T08:02:00.000Z',
          data: {
            content: 'Check the state cookie path.',
            reasoningBlocks: [{ text: 'PLANTED_REASONING' }],
            toolRequests: [{ name: 'view_file' }],
          },
        },
        {
          type: 'tool.execution_complete',
          timestamp: '2026-11-12T08:03:00.000Z',
          data: { result: { content: 'PLANTED_TOOL_STDOUT' } },
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n',
    );
    const convs = conversations.discover(ctx, {}).map((s) => conversations.load(ctx, s, {}));
    assert.strictEqual(convs.length, 1);
    const c = convs[0];
    assert.strictEqual(c.id, 'copilot:cp-sess-9');
    assert.strictEqual(c.app, 'copilot');
    assert.strictEqual(c.surface, 'cli');
    assert.strictEqual(c.title, 'Fix OAuth callback loop');
    assert.strictEqual(c.cwd, '/work/copilot-app');
    assert.deepStrictEqual(
      c.messages.map((m) => m.role),
      ['user', 'assistant'],
    );
    assert.deepStrictEqual(c.messages[1].tools, ['view_file']);
    const text = c.messages.map((m) => m.text).join('\n');
    assert.strictEqual(text.indexOf('PLANTED_'), -1);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('Grok CLI: reads chat_history.jsonl, uses summary.json or decoded parent cwd, excludes synthetic reminders & telemetry', function () {
  const ctx = ctxFor();
  try {
    const withSummary = path.join(ctx.home, '.grok', 'sessions', '%2Fwork%2Falpha', 'g-1');
    const withoutSummary = path.join(ctx.home, '.grok', 'sessions', '%2Fwork%2Fbeta-dir', 'g-2');
    fs.mkdirSync(withSummary, { recursive: true });
    fs.mkdirSync(withoutSummary, { recursive: true });
    fs.writeFileSync(
      path.join(withSummary, 'summary.json'),
      JSON.stringify({
        info: { id: 'g-1', cwd: '/work/alpha-meta' },
        session_summary: 'Tune SQLite page cache',
        created_at: '2026-11-13T10:00:00.000Z',
        updated_at: '2026-11-13T10:05:00.000Z',
      }),
    );
    fs.writeFileSync(
      path.join(withSummary, 'chat_history.jsonl'),
      [
        { type: 'system', content: 'PLANTED_SYS' },
        { type: 'user', content: [{ type: 'text', text: 'PLANTED_SYNTHETIC' }], synthetic_reason: 'system_reminder' },
        { type: 'user', content: [{ type: 'text', text: 'Increase mmap size safely.' }] },
        { type: 'reasoning', content: 'PLANTED_THOUGHT' },
        { type: 'assistant', content: 'Use PRAGMA cache_size.', tool_calls: [{ name: 'grep_search' }] },
        { type: 'tool_result', content: 'PLANTED_RESULT' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n',
    );
    fs.writeFileSync(path.join(withSummary, 'events.jsonl'), '{"type":"metric"}\n');
    fs.writeFileSync(
      path.join(withoutSummary, 'chat_history.jsonl'),
      [
        { type: 'user', content: 'Fallback cwd check for Grok' },
        { type: 'assistant', content: 'Decoded from parent dir.' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n',
    );

    const convs = conversations.discover(ctx, {}).map((s) => conversations.load(ctx, s, {}));
    assert.strictEqual(convs.length, 2);
    const c1 = convs.find((c) => c.id === 'grok:g-1');
    const c2 = convs.find((c) => c.id === 'grok:g-2');
    assert.ok(c1 && c2);
    assert.strictEqual(c1.app, 'grok');
    assert.strictEqual(c1.surface, 'cli');
    assert.strictEqual(c1.title, 'Tune SQLite page cache');
    assert.strictEqual(c1.cwd, '/work/alpha-meta');
    assert.deepStrictEqual(c1.messages[1].tools, ['grep_search']);
    assert.strictEqual(
      c1.messages
        .map((m) => m.text)
        .join('\n')
        .indexOf('PLANTED_'),
      -1,
    );

    assert.strictEqual(c2.app, 'grok');
    assert.strictEqual(c2.cwd, '/work/beta-dir');
    assert.strictEqual(c2.title, 'Fallback cwd check for Grok');
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('forEachLine with endByte reads only the prefix and skips a torn trailing line when the file grew', function () {
  const ctx = ctxFor();
  try {
    fs.mkdirSync(ctx.home, { recursive: true });
    const file = path.join(ctx.home, 'lines.jsonl');
    const l1 = JSON.stringify({ n: 1, text: 'alpha' });
    const l2 = JSON.stringify({ n: 2, text: 'beta' });
    const l3 = JSON.stringify({ n: 3, text: 'gamma' });
    const torn = '{"n":4,"text":"partial';
    // File has l1\nl2\nl3\ntorn (no trailing newline)
    const prefix = l1 + '\n' + l2 + '\n';
    const tornEnd = Buffer.byteLength(prefix + 'half', 'utf8');
    const fullBody = prefix + l3 + '\n' + torn;
    fs.writeFileSync(file, fullBody);
    const fullSize = fs.statSync(file).size;

    const readLines = (opts) => {
      const got = [];
      conversations.forEachLine(file, (line) => got.push(line), opts);
      return got;
    };

    // No endByte: emits all lines including trailing non-empty line without \n
    assert.deepStrictEqual(readLines(), [l1, l2, l3, torn]);

    // endByte at exact newline boundary (file is longer than endByte): emits l1 and l2 only
    assert.deepStrictEqual(readLines({ endByte: Buffer.byteLength(prefix, 'utf8') }), [l1, l2]);

    // endByte inside a line while file is longer than endByte: torn bytes after last \n are NOT emitted
    assert.deepStrictEqual(readLines({ endByte: tornEnd }), [l1, l2]);

    // endByte === file size: trailing bytes without \n ARE emitted
    assert.deepStrictEqual(readLines({ endByte: fullSize }), [l1, l2, l3, torn]);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('conversations.load on a Claude local transcript with 20050 messages keeps all messages including the newest', function () {
  const ctx = ctxFor();
  try {
    const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'long-20050.jsonl');
    const fd = fs.openSync(file, 'w');
    const total = 20050;
    for (let i = 0; i < total; i++) {
      const role = i % 2 === 0 ? 'user' : 'assistant';
      fs.writeSync(
        fd,
        JSON.stringify({
          type: role,
          timestamp: '2026-12-01T10:00:00.000Z',
          message: { role: role, content: 'turn ' + i },
        }) + '\n',
      );
    }
    fs.closeSync(fd);
    const src = conversations.discover(ctx, { apps: ['claude'], foreign: false })[0];
    const conv = conversations.load(ctx, src, {});
    assert.strictEqual(conv.counts.messages, total);
    assert.strictEqual(conv.messages.length, total);
    assert.strictEqual(conv.messages[0].text, 'turn 0');
    assert.strictEqual(conv.messages[total - 1].text, 'turn ' + (total - 1));
    assert.strictEqual(conv.capped, undefined);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('conversations.load and makeConv set capped: true when stopped by maxTextBytes', function () {
  const ctx = ctxFor();
  try {
    const file = writeClaude(ctx, 'capped-text', [
      { type: 'user', message: { role: 'user', content: 'First message over fifty bytes of text content here.' } },
      {
        type: 'assistant',
        message: { role: 'assistant', content: 'Second message over fifty bytes of text content here.' },
      },
      { type: 'user', message: { role: 'user', content: 'Third message that must be cut by the text cap.' } },
    ]);
    const src = conversations.discover(ctx, { apps: ['claude'], foreign: false })[0];
    const conv = conversations.load(ctx, src, { maxTextBytes: 110 });
    assert.strictEqual(conv.capped, true);
    assert.strictEqual(conv.counts.messages, 2);
    assert.strictEqual(conv.source.path, file);

    const direct = conversations.makeConv({
      id: 'test:capped',
      app: 'claude',
      messages: [
        { role: 'user', text: 'First message over fifty bytes of text content here.', ts: null, tools: [] },
        { role: 'assistant', text: 'Second message over fifty bytes of text content here.', ts: null, tools: [] },
      ],
      maxTextBytes: 60,
      mtimeMs: Date.now(),
      size: 100,
    });
    assert.strictEqual(direct.capped, true);
    assert.strictEqual(direct.counts.messages, 1);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-3522: conv.sourceBudget 0 keeps all 60 sources; 50 caps with per-app fairness', async function () {
  const config = await import('../src/config.js');
  const ctx = ctxFor();
  try {
    const kiroDir = path.join(ctx.home, '.kiro', 'sessions', 'cli');
    fs.mkdirSync(kiroDir, { recursive: true });
    const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
    for (let i = 0; i < 50; i++) {
      const file = writeClaude(ctx, 'c-' + String(i).padStart(2, '0'), [
        { type: 'user', message: { role: 'user', content: 'claude ' + i } },
      ]);
      const t = new Date(baseMs - i * 1000);
      fs.utimesSync(file, t, t);
    }
    for (let i = 0; i < 10; i++) {
      const file = path.join(kiroDir, 'k-' + String(i).padStart(2, '0') + '.jsonl');
      fs.writeFileSync(
        file,
        JSON.stringify({ kind: 'Prompt', data: { content: [{ kind: 'text', data: 'kiro ' + i }] } }) + '\n',
      );
      const t = new Date(baseMs - (100 + i) * 1000);
      fs.utimesSync(file, t, t);
    }

    assert.strictEqual(conversations.SOURCE_BUDGET, undefined);
    assert.strictEqual(config.get(ctx, 'conv.sourceBudget'), 0);

    const uncapped = conversations.discover(ctx, {});
    assert.strictEqual(uncapped.length, 60);
    assert.strictEqual(uncapped.totalCandidates, 60);
    assert.strictEqual(uncapped.truncated, 0);

    config.set(ctx, 'conv.sourceBudget', '50');
    const capped = conversations.discover(ctx, {});
    assert.strictEqual(capped.length, 50);
    assert.strictEqual(capped.totalCandidates, 60);
    assert.strictEqual(capped.truncated, 10);
    assert.ok(
      capped.some((s) => s.app === 'kiro'),
      'per-app fairness reserves slots for kiro',
    );
    assert.ok(capped.some((s) => s.app === 'claude'));
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});
