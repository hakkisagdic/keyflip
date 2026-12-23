// FAB-2914 D2: the raw layer. What the conversation index leaves out (tool inputs and outputs, thinking text,
// the cut tail of an over-long message, messages past the message cap, a session's `tool-results/` files, Kiro
// tool results, Codex/Gemini tool steps) is kept in `conv-index/raw/`: its own chunks and token sidecars, each
// item stored once by its sha256 and referenced by every conversation that holds it, secrets and personal data
// scrubbed and the word-list profanity mask applied. Search uses the main layer unless asked for `raw`.
// Synthetic transcripts only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as conversations from '../src/conversations.js';
import * as transcript from '../src/transcript.js';
import * as convraw from '../src/convraw.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const SID_A = 'aaaaaaaa-0000-4000-8000-00000000d201';
const SID_B = 'bbbbbbbb-0000-4000-8000-00000000d202';
const KIRO = 'cccccccc-0000-4000-8000-00000000d203';
const CODEX = 'dddddddd-0000-4000-8000-00000000d204';
// Shaped like an OpenAI key, so secretscan redacts it. Built at run time so no key shape sits in the source.
const FAKE_KEY = 'sk-proj-' + 'Zq9'.repeat(10) + 'X1';
const SHARED_OUT = 'listing for quokkatrellis: 3 files\nconfig token ok; key ' + FAKE_KEY + ' loaded';
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function claudeRows(sid, extra) {
  return [
    {
      type: 'user',
      timestamp: '2026-03-01T10:00:00.000Z',
      cwd: '/work/raw',
      sessionId: sid,
      message: { role: 'user', content: 'find the lighthouse config please' },
    },
    {
      type: 'assistant',
      timestamp: '2026-03-01T10:00:01.000Z',
      sessionId: sid,
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'the zephyrquartz plan needs the config first', signature: 'sig' },
          { type: 'text', text: 'Looking for the lighthouse config.' },
          {
            type: 'tool_use',
            id: 'toolu_' + sid.slice(0, 4),
            name: 'Bash',
            input: { command: 'grep -r marmaladeorbit /srv' },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-03-01T10:00:02.000Z',
      sessionId: sid,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_' + sid.slice(0, 4), content: SHARED_OUT }],
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-03-01T10:00:03.000Z',
      sessionId: sid,
      message: { role: 'assistant', content: [{ type: 'text', text: 'The lighthouse config is in place.' }] },
    },
  ].concat(extra || []);
}

function projDir(home) {
  const dir = path.join(home, '.claude', 'projects', '-work-raw');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function seedHome(ctx, opts) {
  opts = opts || {};
  const dir = projDir(ctx.home);
  const longTail = 'x'.repeat(200000) + ' tailwhisper ends here';
  fs.writeFileSync(
    path.join(dir, SID_A + '.jsonl'),
    lines(
      claudeRows(SID_A, [
        {
          type: 'user',
          timestamp: '2026-03-01T10:00:04.000Z',
          sessionId: SID_A,
          message: { role: 'user', content: longTail },
        },
      ]),
    ),
  );
  // The same tool output in a second conversation: stored once.
  fs.writeFileSync(path.join(dir, SID_B + '.jsonl'), lines(claudeRows(SID_B)));
  // A session's tool-results file (Claude keeps big outputs beside the transcript).
  const tr = path.join(dir, SID_A, 'tool-results');
  fs.mkdirSync(tr, { recursive: true });
  fs.writeFileSync(path.join(tr, 'toolu_big.txt'), 'pangolinvortex appears only in this saved output\n');
  if (opts.others) {
    const k = path.join(ctx.home, '.kiro', 'sessions', 'cli');
    fs.mkdirSync(k, { recursive: true });
    fs.writeFileSync(
      path.join(k, KIRO + '.jsonl'),
      lines([
        { version: 'v1', kind: 'Prompt', data: { content: [{ kind: 'text', data: 'check the kiro build' }] } },
        {
          version: 'v1',
          kind: 'AssistantMessage',
          data: {
            content: [
              { kind: 'text', data: 'Reading it.' },
              { kind: 'toolUse', data: { toolUseId: 'k1', name: 'fs_read', input: { path: '/srv/kiroinputword' } } },
            ],
          },
        },
        {
          version: 'v1',
          kind: 'ToolResults',
          data: {
            content: [
              {
                kind: 'toolResult',
                data: { toolUseId: 'k1', content: [{ kind: 'json', data: { stdout: 'kiroquasar compiled' } }] },
              },
            ],
          },
        },
        { version: 'v1', kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'Kiro build is fine.' }] } },
      ]),
    );
    fs.writeFileSync(path.join(k, KIRO + '.json'), JSON.stringify({ session_id: KIRO, title: 'kiro build' }));
    const c = path.join(ctx.home, '.codex', 'sessions', '2026', '03', '01');
    fs.mkdirSync(c, { recursive: true });
    fs.writeFileSync(
      path.join(c, 'rollout-2026-03-01T10-00-00-' + CODEX + '.jsonl'),
      lines([
        { type: 'session_meta', timestamp: '2026-03-01T10:00:00Z', payload: { id: CODEX, cwd: '/work/raw' } },
        {
          type: 'response_item',
          timestamp: '2026-03-01T10:00:01Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the codex check' }] },
        },
        {
          type: 'response_item',
          timestamp: '2026-03-01T10:00:02Z',
          payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'codexreason weighs the options' }] },
        },
        {
          type: 'response_item',
          timestamp: '2026-03-01T10:00:03Z',
          payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"cmd":"ls codexinputword"}' },
        },
        {
          type: 'response_item',
          timestamp: '2026-03-01T10:00:04Z',
          payload: { type: 'function_call_output', call_id: 'c1', output: 'codexnebula found' },
        },
        {
          type: 'response_item',
          timestamp: '2026-03-01T10:00:05Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Codex check passed.' }],
          },
        },
      ]),
    );
  }
}

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

const rawDir = (ctx) => path.join(ctx.configDir, 'conv-index', 'raw');

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

function rawChunks(ctx) {
  const dir = path.join(rawDir(ctx), 'chunks');
  const out = [];
  for (const f of walkFiles(dir)) {
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l.trim()) out.push(JSON.parse(l));
  }
  return out;
}

// ---- items -----------------------------------------------------------------------------------

test('the Claude parser hands what it leaves out to a raw sink and keeps the conversation as it was', function () {
  const text = lines(
    claudeRows(SID_A, [
      {
        type: 'user',
        timestamp: '2026-03-01T10:00:04.000Z',
        message: { role: 'user', content: 'y'.repeat(200000) + ' tailwhisper' },
      },
    ]),
  );
  const items = [];
  const withSink = transcript.parse(text, { raw: (it) => items.push(it) });
  const without = transcript.parse(text);
  assert.deepStrictEqual(withSink, without, 'the sink changes nothing in the parsed conversation');
  const kinds = items.map((i) => i.kind).sort();
  assert.deepStrictEqual(kinds, ['overflow', 'thinking', 'tool-input', 'tool-output']);
  const byKind = Object.fromEntries(items.map((i) => [i.kind, i]));
  assert.match(byKind.thinking.text, /zephyrquartz/);
  assert.strictEqual(byKind['tool-input'].tool, 'Bash');
  assert.match(byKind['tool-input'].text, /command: grep -r marmaladeorbit/);
  assert.strictEqual(byKind['tool-output'].tool, 'Bash', 'the output is named after its call');
  assert.strictEqual(byKind['tool-output'].text, SHARED_OUT);
  assert.strictEqual(byKind.overflow.text, ' tailwhisper', 'only the part past the 200k cut');
  // The raw layer's own read keeps no messages but hands over the very same items.
  const only = [];
  const lean = transcript.parse(text, { raw: (it) => only.push(it), rawOnly: true });
  assert.strictEqual(lean.messages.length, 0);
  assert.deepStrictEqual(only, items);
});

test('messages past the message cap go to the raw sink whole', function () {
  const rows = [];
  for (let i = 0; i < 6; i++) {
    rows.push({
      type: i % 2 ? 'assistant' : 'user',
      message: { role: i % 2 ? 'assistant' : 'user', content: 'turn ' + i + (i === 5 ? ' capwombat' : '') },
    });
  }
  const items = [];
  const parsed = transcript.parse(lines(rows), { maxMessages: 4, raw: (it) => items.push(it) });
  assert.strictEqual(parsed.messages.length, 4);
  assert.deepStrictEqual(
    items.map((i) => [i.kind, i.text]),
    [
      ['beyond-cap', 'turn 4'],
      ['beyond-cap', 'turn 5 capwombat'],
    ],
  );
});

test('flattenValue keeps string leaves verbatim under their key path; image blocks never become text', function () {
  assert.strictEqual(
    convraw.flattenValue({ command: 'a\nb', opts: { n: 2, on: true } }),
    'command: a\nb\nopts.n: 2\nopts.on: true',
  );
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  assert.strictEqual(convraw.textOfBlocks([{ type: 'text', text: 'hello' }, img]), 'hello');
});

// ---- build -----------------------------------------------------------------------------------

test('conv index fills the raw layer: tool i/o, thinking, cut tail, tool-results files; main search unchanged', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  const report = await convindex.build(ctx, {});
  assert.ok(report.raw, 'the report has a raw section');
  assert.strictEqual(report.raw.sources, 2);
  for (const word of ['quokkatrellis', 'zephyrquartz', 'marmaladeorbit', 'pangolinvortex', 'tailwhisper']) {
    const main = await convindex.search(ctx, word, { mode: 'lexical' });
    assert.strictEqual(main.hits.length, 0, word + ' is not in the main layer');
    const both = await convindex.search(ctx, word, { mode: 'lexical', raw: true });
    assert.ok(both.hits.length >= 1, word + ' is found with raw');
    assert.strictEqual(both.hits[0].layer, 'raw');
  }
  const hit = (await convindex.search(ctx, 'quokkatrellis', { mode: 'lexical', raw: true })).hits[0];
  assert.strictEqual(hit.role, 'tool-output');
  assert.strictEqual(hit.tool, 'Bash');
  assert.ok(hit.id === 'claude:local:' + SID_A || hit.id === 'claude:local:' + SID_B);
  const tr = (await convindex.search(ctx, 'pangolinvortex', { mode: 'lexical', raw: true })).hits[0];
  assert.strictEqual(tr.id, 'claude:local:' + SID_A);
  assert.strictEqual(tr.role, 'tool-result-file');
  // A main-layer word still ranks the main layer, now labelled.
  const lh = await convindex.search(ctx, 'lighthouse', { mode: 'lexical', raw: true });
  assert.ok(lh.hits.some((h) => h.layer === 'main'));
  const plain = await convindex.search(ctx, 'lighthouse', { mode: 'lexical' });
  assert.ok(
    plain.hits.every((h) => h.layer === undefined),
    'a search without raw keeps its shape',
  );
});

test('each item is stored once by its sha256; both conversations reference it', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  await convindex.build(ctx, {});
  const h = sha(SHARED_OUT);
  const holding = rawChunks(ctx).filter((c) => c.ih === h);
  assert.strictEqual(holding.length, 1, 'the shared tool output is one chunk in one file');
  const refs = walkFiles(path.join(rawDir(ctx), 'refs')).map((f) =>
    fs
      .readFileSync(f, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
  assert.strictEqual(refs.length, 2);
  refs.forEach((list) =>
    assert.ok(
      list.some((r) => r.h === h),
      'each conversation references the item',
    ),
  );
  const owners = refs.filter((list) => list.some((r) => r.h === h && r.o === 1));
  assert.strictEqual(owners.length, 1, 'one owner');
});

test('secrets in tool output never reach raw files or search results (K7)', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  await convindex.build(ctx, {});
  for (const f of walkFiles(rawDir(ctx))) {
    assert.ok(!fs.readFileSync(f).includes(FAKE_KEY), 'no plain secret in ' + path.basename(f));
  }
  const r = await convindex.search(ctx, 'quokkatrellis', { mode: 'lexical', raw: true });
  assert.ok(!JSON.stringify(r).includes(FAKE_KEY));
  assert.match(rawChunks(ctx).find((c) => c.ih === sha(SHARED_OUT)).text, /REDACTED/);
});

test('the raw layer is private: 0700 dirs, 0600 files', { skip: process.platform === 'win32' }, async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  await convindex.build(ctx, {});
  assert.strictEqual(fs.statSync(rawDir(ctx)).mode & 0o777, 0o700);
  for (const f of walkFiles(rawDir(ctx))) assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, path.basename(f));
});

test('the main layer is byte-identical with and without the raw layer', async function () {
  const a = ctxFor();
  const b = ctxFor();
  seedHome(a, { others: true });
  seedHome(b, { others: true });
  await convindex.build(a, {});
  await convindex.build(b, { raw: false });
  assert.ok(!fs.existsSync(rawDir(b)), 'raw: false writes no raw layer');
  const ma = JSON.parse(fs.readFileSync(convindex.metaPath(a), 'utf8'));
  const mb = JSON.parse(fs.readFileSync(convindex.metaPath(b), 'utf8'));
  assert.deepStrictEqual(Object.keys(ma.sources).sort(), Object.keys(mb.sources).sort());
  for (const id of Object.keys(ma.sources)) {
    assert.deepStrictEqual(ma.sources[id].chunkHashes, mb.sources[id].chunkHashes, id);
    assert.strictEqual(
      fs.readFileSync(convindex.chunkPath(a, id), 'utf8'),
      fs.readFileSync(convindex.chunkPath(b, id), 'utf8'),
    );
  }
});

test('Kiro tool results, Codex tool calls and reasoning reach the raw layer', async function () {
  const ctx = ctxFor();
  seedHome(ctx, { others: true });
  await convindex.build(ctx, {});
  const want = {
    kiroquasar: ['kiro:cli:' + KIRO, 'tool-output'],
    kiroinputword: ['kiro:cli:' + KIRO, 'tool-input'],
    codexnebula: ['codex:' + CODEX, 'tool-output'],
    codexinputword: ['codex:' + CODEX, 'tool-input'],
    codexreason: ['codex:' + CODEX, 'thinking'],
  };
  for (const word of Object.keys(want)) {
    assert.strictEqual((await convindex.search(ctx, word, { mode: 'lexical' })).hits.length, 0, word);
    const r = await convindex.search(ctx, word, { mode: 'lexical', raw: true });
    assert.ok(r.hits.length, word + ' found with raw');
    assert.deepStrictEqual([r.hits[0].id, r.hits[0].role], want[word], word);
  }
});

test('a grown transcript appends only its new items; an unchanged one is not read again', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  const first = await convindex.build(ctx, {});
  assert.strictEqual(first.raw.parsed, 2);
  const again = await convindex.build(ctx, {});
  assert.strictEqual(again.raw.parsed, 0);
  assert.strictEqual(again.raw.reused, 2);
  const file = path.join(projDir(ctx.home), SID_B + '.jsonl');
  const id = 'claude:local:' + SID_B;
  const rawCtx = convindex.rawCtx(ctx);
  // Every item of this conversation is also in the first one, which owns them: no chunk file of its own yet.
  const read = () =>
    fs.existsSync(convindex.chunkPath(rawCtx, id)) ? fs.readFileSync(convindex.chunkPath(rawCtx, id), 'utf8') : '';
  const before = read();
  fs.appendFileSync(
    file,
    lines([
      {
        type: 'user',
        timestamp: '2026-03-01T10:00:09.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'okapimeridian new output' }],
        },
      },
    ]),
  );
  const third = await convindex.build(ctx, {});
  assert.strictEqual(third.raw.parsed, 1);
  const after = read();
  assert.ok(after.startsWith(before), 'the old chunks stay, the new item is appended');
  assert.strictEqual(after.split('\n').filter(Boolean).length - before.split('\n').filter(Boolean).length, 1);
  const r = await convindex.search(ctx, 'okapimeridian', { mode: 'lexical', raw: true });
  assert.strictEqual(r.hits[0].id, id);
  const meta = JSON.parse(fs.readFileSync(convindex.metaPath(rawCtx), 'utf8'));
  for (const rid of Object.keys(meta.sources)) {
    const row = meta.sources[rid];
    if (!row.chunks) continue;
    assert.strictEqual(fs.statSync(convindex.chunkPath(rawCtx, rid)).size, row.chunkBytes, rid);
    assert.strictEqual(fs.statSync(convindex.tokenPath(rawCtx, rid)).size, row.tokBytes, rid);
  }
});

test('lines past the committed size (a run that died) are cut before new items are appended', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  await convindex.build(ctx, {});
  const rawCtx = convindex.rawCtx(ctx);
  const id = 'claude:local:' + SID_A;
  const committed = fs.statSync(convindex.chunkPath(rawCtx, id)).size;
  fs.appendFileSync(convindex.chunkPath(rawCtx, id), '{"n":99,"text":"torn uncommitted line"}\n');
  fs.appendFileSync(
    path.join(projDir(ctx.home), SID_A + '.jsonl'),
    lines([{ type: 'user', message: { role: 'user', content: 'one more question about lemurcascade' } }]),
  );
  await convindex.build(ctx, {});
  const body = fs.readFileSync(convindex.chunkPath(rawCtx, id), 'utf8');
  assert.ok(!body.includes('torn uncommitted line'));
  assert.strictEqual(
    fs.statSync(convindex.chunkPath(rawCtx, id)).size,
    committed,
    'no new raw item, so the committed size',
  );
});

test('a signal during the raw pass stops it cleanly: committed rows match the disk, the next run resumes', async function () {
  const ctx = ctxFor();
  seedHome(ctx, { others: true });
  let inRaw = false;
  const r1 = await convindex.build(ctx, {
    onProgress: (p) => {
      if (p.phase === 'raw' && p.done >= 2) inRaw = true;
    },
    signalled: () => (inRaw ? 'SIGTERM' : null),
  });
  assert.ok(r1.raw && r1.raw.stopped, 'the raw pass reports the stop');
  assert.strictEqual(r1.raw.stopped.reason, 'signal');
  const rawCtx = convindex.rawCtx(ctx);
  const meta = JSON.parse(fs.readFileSync(convindex.metaPath(rawCtx), 'utf8'));
  const done = Object.keys(meta.sources);
  assert.ok(done.length >= 1 && done.length < 4, 'part of the sources: ' + done.length);
  for (const rid of done) {
    const row = meta.sources[rid];
    if (row.chunks) assert.strictEqual(fs.statSync(convindex.chunkPath(rawCtx, rid)).size, row.chunkBytes);
  }
  const r2 = await convindex.build(ctx, {});
  assert.strictEqual(r2.raw.parsed + r2.raw.reused, 4);
  assert.ok(!r2.raw.stopped);
});

test('conv.raw off (or --no-raw) leaves the raw layer alone', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  fs.writeFileSync(path.join(ctx.configDir, 'config.json'), JSON.stringify({ 'conv.raw': false }));
  const r = await convindex.build(ctx, {});
  assert.ok(!r.raw || r.raw.skipped);
  assert.ok(!fs.existsSync(rawDir(ctx)));
});

// ---- one read per source --------------------------------------------------------------------

// Opens of the given files while fn runs (the parsers stream a transcript through fs.openSync).
async function countOpens(files, fn) {
  const want = new Set(files);
  const counts = Object.create(null);
  const orig = fs.openSync;
  fs.openSync = function (p) {
    if (want.has(String(p))) counts[p] = (counts[p] || 0) + 1;
    return orig.apply(this, arguments);
  };
  try {
    await fn();
  } finally {
    fs.openSync = orig;
  }
  return counts;
}

function rawSummary(ctx) {
  const items = rawChunks(ctx)
    .map((c) => c.ih + ':' + c.p + ':' + c.k + ':' + c.text)
    .sort();
  const refs = walkFiles(path.join(rawDir(ctx), 'refs'))
    .map((f) =>
      fs
        .readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l).h)
        .sort()
        .join(','),
    )
    .sort();
  return { items: items, refs: refs };
}

test('a source the main pass reads is read once: its raw items come from that same read', async function () {
  const a = ctxFor();
  seedHome(a, { others: true });
  const file = path.join(projDir(a.home), SID_A + '.jsonl');
  let main;
  const plain = await countOpens([file], async () => {
    const c = ctxFor();
    seedHome(c, { others: true });
    const f = path.join(projDir(c.home), SID_A + '.jsonl');
    const n = await countOpens([f], () => convindex.build(c, { raw: false }));
    main = n[f] || 0;
  });
  assert.ok(main >= 1 && !plain[file], 'the main pass alone opens the transcript');
  let r;
  const opens = await countOpens([file], async () => {
    r = await convindex.build(a, {});
  });
  assert.strictEqual(opens[file], main, 'the raw layer adds no read of a transcript the main pass reads');
  assert.strictEqual(r.raw.parsed, 4);
  assert.strictEqual(r.raw.shared, 4, 'all four came from the main pass');
  assert.ok(!fs.existsSync(path.join(rawDir(a), 'build.lock')), 'the raw lock is released');
  // The same items as a raw-only read of the same sources (the main layer already indexed, raw built after).
  const b = ctxFor();
  seedHome(b, { others: true });
  await convindex.build(b, { raw: false });
  const rb = await convindex.build(b, {});
  assert.strictEqual(rb.raw.parsed, 4);
  assert.strictEqual(rb.raw.shared, 0, 'unchanged sources: the main pass did not read them');
  assert.deepStrictEqual(rawSummary(a), rawSummary(b));
  const rawCtx = convindex.rawCtx(a);
  const meta = JSON.parse(fs.readFileSync(convindex.metaPath(rawCtx), 'utf8'));
  for (const rid of Object.keys(meta.sources)) {
    const row = meta.sources[rid];
    assert.strictEqual(row.id, rid);
    if (!row.chunks) continue;
    assert.strictEqual(fs.statSync(convindex.chunkPath(rawCtx, rid)).size, row.chunkBytes, rid);
    assert.strictEqual(fs.statSync(convindex.tokenPath(rawCtx, rid)).size, row.tokBytes, rid);
  }
  // Only files of committed rows: nothing left under a provisional name.
  const names = new Set(Object.keys(meta.sources).map((id) => path.basename(convindex.chunkPath(rawCtx, id))));
  for (const f of fs.readdirSync(path.join(rawDir(a), 'chunks'))) assert.ok(names.has(f), 'stray raw file ' + f);
});

test('a stop during the main pass keeps the raw items of the sources it read; the next run finishes', async function () {
  const ctx = ctxFor();
  seedHome(ctx, { others: true });
  let stop = false;
  const r1 = await convindex.build(ctx, {
    onProgress: (p) => {
      if (p.phase === 'scan' && p.done >= 3) stop = true;
    },
    signalled: () => (stop ? 'SIGTERM' : null),
  });
  console.log(
    'DBG',
    JSON.stringify({
      stopped: r1.stopped,
      raw: r1.raw,
      indexed: r1.indexed,
      reused: r1.reused,
      empty: r1.empty,
      errors: r1.errors,
      warnings: r1.warnings,
    }),
  );
  assert.ok(r1.stopped, 'the main pass stopped');
  assert.ok(r1.raw && r1.raw.shared >= 1, 'the raw items read with the main pass are committed');
  const rawCtx = convindex.rawCtx(ctx);
  const meta = JSON.parse(fs.readFileSync(convindex.metaPath(rawCtx), 'utf8'));
  for (const rid of Object.keys(meta.sources)) {
    const row = meta.sources[rid];
    if (row.chunks) assert.strictEqual(fs.statSync(convindex.chunkPath(rawCtx, rid)).size, row.chunkBytes, rid);
  }
  assert.ok(!fs.existsSync(path.join(rawDir(ctx), 'build.lock')));
  const r2 = await convindex.build(ctx, {});
  assert.ok(!r2.stopped && !r2.raw.stopped);
  assert.strictEqual(r2.raw.parsed + r2.raw.reused, 4);
});

// ---- CLI and MCP (K6) ------------------------------------------------------------------------

function env(home) {
  return Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), // it wins over HOME
    KEYFLIP_TEST_CLAUDE: 'stopped',
  });
}
function run(home, args) {
  return spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', cwd: home, env: env(home) });
}

function mcp(home, calls) {
  return new Promise(function (resolve, reject) {
    const child = spawn(process.execPath, [BIN, 'mcp'], { env: env(home) });
    const got = {};
    let buf = '';
    const timer = setTimeout(function () {
      child.kill();
      reject(new Error('mcp session timed out'));
    }, 180000);
    child.stdout.on('data', function (d) {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id != null) got[msg.id] = msg;
        if (calls.every((c, i) => got[i + 1])) {
          clearTimeout(timer);
          child.kill();
          resolve(got);
        }
      }
    });
    child.on('error', reject);
    calls.forEach(function (c, i) {
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c[0], arguments: c[1] } }) +
          '\n',
      );
    });
  });
}

test('K6: conv search misses a tool-output-only string, --raw finds it and names the raw layer; MCP raw:true agrees', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  const idx = run(ctx.home, ['conv', 'index', '--no-embed']);
  assert.strictEqual(idx.status, 0, idx.stderr + idx.stdout);
  assert.match(idx.stdout, /Raw layer:/);
  const miss = run(ctx.home, ['conv', 'search', 'quokkatrellis', '--lexical']);
  assert.strictEqual(miss.status, 0, miss.stderr);
  assert.match(miss.stdout, /No conversation matched/);
  const hit = run(ctx.home, ['conv', 'search', 'quokkatrellis', '--lexical', '--raw']);
  assert.strictEqual(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /\[raw\]/);
  assert.ok(!hit.stdout.includes(FAKE_KEY));
  const js = run(ctx.home, ['conv', 'search', 'quokkatrellis', '--lexical', '--raw', '--json']);
  const out = JSON.parse(js.stdout);
  assert.strictEqual(out.hits[0].layer, 'raw');
  const res = await mcp(ctx.home, [
    ['keyflip_conv_search', { query: 'quokkatrellis', mode: 'lexical' }],
    ['keyflip_conv_search', { query: 'quokkatrellis', mode: 'lexical', raw: true }],
    ['keyflip_conv_context', { query: 'quokkatrellis', mode: 'lexical', raw: true }],
  ]);
  const body = (m) => JSON.parse(m.result.content[0].text);
  assert.strictEqual(body(res[1]).count, 0);
  const withRaw = body(res[2]);
  assert.strictEqual(withRaw.hits[0].layer, 'raw');
  assert.strictEqual(withRaw.hits[0].id, out.hits[0].id);
  assert.match(body(res[3]).context, /quokkatrellis/);
  assert.ok(!JSON.stringify(withRaw).includes(FAKE_KEY));
});

test('conv status names the raw layer', async function () {
  const ctx = ctxFor();
  seedHome(ctx);
  await convindex.build(ctx, {});
  const st = convindex.status(ctx);
  assert.ok(st.raw && st.raw.sources === 2 && st.raw.chunks > 0, JSON.stringify(st.raw));
  assert.ok(conversations.sourceKey, 'conversations module loaded');
});

test('byte arrays, image blocks and long encoded runs never enter the raw layer as text', function () {
  const bytes = Array.from({ length: 600 }, (_, i) => i % 256);
  const flat = convraw.flattenValue({
    shot: { Image: { format: 'jpeg', source: { data: bytes } } },
    raw: bytes,
    note: 'ok',
  });
  assert.ok(!/\b137\b|\n0\n/.test(flat) && flat.length < 200, flat);
  assert.match(flat, /raw: \[600 bytes\]/);
  const got = [];
  convraw.emit(
    (it) => got.push(it),
    'tool-output',
    'head ' + 'QUJD'.repeat(3000) + ' tail ' + 'ab.c'.repeat(200),
    null,
  );
  assert.strictEqual(got[0].text, 'head [blob 12000 chars] tail ' + 'ab.c'.repeat(200), 'a run under 1024 stays');
});
