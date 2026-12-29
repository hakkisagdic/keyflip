// The conversation index: chunking, incremental builds, BM25, hybrid fallback, RRF and the
// char-budgeted RAG context block. Synthetic fixtures only; no embedding endpoint is contacted.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import cp from 'child_process';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as profiles from '../src/profiles.js';
import { convReportText } from '../src/cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function writeClaude(ctx, id, lines) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}
function seed(ctx) {
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
    {
      type: 'assistant',
      message: { role: 'assistant', content: 'Run the migrate command in dry-run first, then apply it.' },
    },
  ]);
  // A question, its answer, and a second question: two chunks, so expand has a neighbour.
  writeClaude(ctx, 'expand-1', [
    { type: 'user', message: { role: 'user', content: 'ALPHAMARKER ' + 'a'.repeat(1000) } },
    { type: 'assistant', message: { role: 'assistant', content: 'BRAVOMARKER ' + 'b'.repeat(1000) } },
    { type: 'user', message: { role: 'user', content: 'CHARLIEMARKER ' + 'c'.repeat(1000) } },
  ]);
  writeClaude(ctx, 'haiku-1', [{ type: 'user', message: { role: 'user', content: 'Write a haiku about autumn.' } }]);
  const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'rollout-2026-01-01T10-00-00-abc12345.jsonl'),
    [
      { type: 'session_meta', payload: { session_id: 'abc12345', cwd: '/work/codex', originator: 'codex_cli' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Ship the release.' }] },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
}

test('two transcripts that claim one id are kept apart, and the counts still match the disk', async function () {
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  // Both files resolve to the same thread id (a rollout and a copy of it).
  const SHARED = '55555555-5555-4555-8555-555555555555';
  const meta = (id, sid) => ({ type: 'session_meta', payload: { id: id, session_id: sid, cwd: '/work/codex' } });
  const turn = (text) => ({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }] },
  });
  fs.writeFileSync(
    path.join(dir, 'rollout-2026-01-01T10-00-00-' + SHARED + '.jsonl'),
    [meta(SHARED, SHARED), turn('First copy of the thread.')].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'rollout-2026-01-02T10-00-00-' + SHARED + '.jsonl'),
    [meta(SHARED, SHARED), turn('Second copy.'), turn('And a third turn.')].map((l) => JSON.stringify(l)).join('\n') +
      '\n',
  );

  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.duplicates, 1, 'the collision is reported, not swallowed');
  assert.strictEqual(r.duplicateIds.length, 1);
  assert.strictEqual(r.duplicateIds[0].id, 'codex:' + SHARED);
  assert.ok(r.duplicateIds[0].as.startsWith('codex:' + SHARED + '-'));

  const meta1 = readManifest(ctx);
  const rows = Object.values(meta1.sources);
  assert.strictEqual(rows.length, 2, 'both conversations are indexed');
  // The point of the guard: every row is backed by its OWN chunk file.
  for (const row of rows) {
    const disk = chunkLineCount(ctx, row.id);
    assert.strictEqual(disk, row.chunks, 'row ' + row.id + ' must match its chunk file');
  }
  const texts = rows.map((r2) => fs.readFileSync(convindex.chunkPath(ctx, r2.id), 'utf8')).join('\n');
  assert.match(texts, /First copy of the thread\./);
  assert.match(texts, /Second copy\./);
});

test('K3: with keepDeleted off a deleted conversation disappears from an unfiltered build (an empty app list is no filter)', async function () {
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
  ]);
  await convindex.build(ctx, {});
  const id = 'claude:local:db-1';
  assert.ok(fs.existsSync(convindex.chunkPath(ctx, id)));

  fs.rmSync(file);
  // The CLI passes apps: [] when no --app is given — that is no filter, so the build is full.
  const r = await convindex.build(ctx, { apps: [], keepDeleted: false });
  assert.strictEqual(r.removed, 1);
  const manifest = readManifest(ctx);
  assert.strictEqual(manifest.sources[id], undefined, 'the row is gone');
  assert.strictEqual(fs.existsSync(convindex.chunkPath(ctx, id)), false, 'the chunk file is gone');
  assert.strictEqual(r.stats.sources, 0);
});

test('build parses every app, writes chunk files, and reports real counts', async function () {
  const ctx = ctxFor();
  seed(ctx);
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.indexed, 4);
  assert.strictEqual(r.stats.sources, 4);
  assert.strictEqual(r.stats.messages, 7);
  assert.ok(r.stats.chunks >= 5);
  assert.strictEqual(r.stats.byApp.claude.sources, 3);
  assert.strictEqual(r.stats.byApp.codex.sources, 1);
  assert.strictEqual(r.embedded, 0);
  const st = convindex.status(ctx);
  assert.strictEqual(st.exists, true);
  assert.strictEqual(st.vectorChunks, 0);
  assert.ok(fs.existsSync(convindex.chunkPath(ctx, 'claude:local:db-1')));
  // The manifest is not a credential store, but it lives beside them: still 0600.
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(convindex.metaPath(ctx)).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(convindex.chunkPath(ctx, 'claude:local:db-1')).mode & 0o777, 0o600);
  }
});

test('a second build reuses unchanged files; an append re-chunks only that conversation', async function () {
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
  ]);
  writeClaude(ctx, 'haiku-1', [{ type: 'user', message: { role: 'user', content: 'Write a haiku about autumn.' } }]);
  const first = await convindex.build(ctx, {});
  assert.strictEqual(first.indexed, 2);

  const second = await convindex.build(ctx, {});
  assert.strictEqual(second.reused, 2);
  assert.strictEqual(second.indexed, 0);

  fs.appendFileSync(
    file,
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'And then verify the migration.' } }) + '\n',
  );
  const third = await convindex.build(ctx, {});
  assert.strictEqual(third.changed, 1);
  assert.strictEqual(third.reused, 1);
  assert.strictEqual(third.stats.sources, 2);

  const forced = await convindex.build(ctx, { force: true });
  assert.strictEqual(forced.changed, 2);
  assert.strictEqual(forced.reused, 0);
});

test('a filtered build keeps conversations outside the filter', async function () {
  const ctx = ctxFor();
  seed(ctx);
  await convindex.build(ctx, {});
  const r = await convindex.build(ctx, { apps: ['codex'] });
  assert.strictEqual(r.changed, 0);
  assert.strictEqual(r.reused, 1);
  assert.strictEqual(r.stats.sources, 4); // claude sources were kept, not removed
});

test('lexical search finds content and catalog filters by title without parsing', async function () {
  const ctx = ctxFor();
  seed(ctx);
  await convindex.build(ctx, {});
  const r = convindex.lexical(ctx, 'database migration', { limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hits.length, 1);
  assert.strictEqual(r.hits[0].id, 'claude:local:db-1');
  assert.strictEqual(r.hits[0].app, 'claude');
  assert.match(r.hits[0].snippet, /migration/i);

  const cat = convindex.catalog(ctx, {});
  assert.strictEqual(cat.indexed, true);
  assert.strictEqual(cat.conversations.length, 4);
  assert.strictEqual(convindex.catalog(ctx, { q: 'haiku' }).conversations.length, 1);
  assert.strictEqual(convindex.catalog(ctx, { apps: ['codex'] }).conversations.length, 1);
});

test('no vectors: semantic reports no-vectors and hybrid says it ranked lexically', async function () {
  const ctx = ctxFor();
  seed(ctx);
  await convindex.build(ctx, {});
  // Must answer BEFORE calling any embedding endpoint (this test has no network dependency).
  const sem = await convindex.semantic(ctx, 'database', {});
  assert.strictEqual(sem.ok, false);
  assert.strictEqual(sem.reason, 'no-vectors');

  const hy = await convindex.search(ctx, 'database', { mode: 'hybrid', limit: 5 });
  assert.strictEqual(hy.ok, true);
  assert.strictEqual(hy.mode, 'lexical');
  assert.strictEqual(hy.semanticError, 'no-vectors');
  assert.strictEqual(hy.hits[0].id, 'claude:local:db-1');

  // The lexical list is hydrated wide (50) so fusion has candidates to work with; with no
  // semantic list the fallback must still cut back to the page that was asked for.
  const tight = await convindex.search(ctx, 'database', { mode: 'hybrid', limit: 1 });
  assert.strictEqual(tight.hits.length, 1);
  assert.strictEqual(tight.collapsed, 0);
});

test('RRF ranks a document found by both retrievers above a single-list hit', function () {
  const fused = convindex.rrf(
    [
      [{ id: 'a', chunk: 0, score: 9 }],
      [
        { id: 'a', chunk: 0, score: 0.9 },
        { id: 'b', chunk: 1, score: 0.8 },
      ],
    ],
    5,
    1,
  ).hits;
  assert.strictEqual(fused[0].id, 'a');
  assert.strictEqual(fused[1].id, 'b');
  assert.ok(fused[0].rrf > fused[1].rrf);
  assert.deepStrictEqual(fused[0].sources, { 0: true, 1: true });
  assert.strictEqual(fused[0].score, fused[0].rrf);
});

test('fusion keeps BM25 in front: a vector-only hit never displaces a lexical hit', function () {
  // With the classic RRF constant (k=60) "deep in both lists" outranked "rank 1 in one", which
  // made hybrid search worse than plain BM25 on every measured metric. The rank has to mean
  // something, and the vector list must not push a BM25 hit off the page.
  const lex = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, chunk: i, score: 9 - i }));
  const sem = [
    { id: 'f', chunk: 0, score: 0.9 },
    { id: 'a', chunk: 0, score: 0.8 },
  ];
  const fused = convindex.rrf([lex, sem], 10, 1).hits;
  const ids = fused.map((h) => h.id);
  assert.deepStrictEqual(ids.slice(0, 5), ['a', 'b', 'c', 'd', 'e'], 'the lexical order survives the fusion');
  assert.ok(ids.includes('f'), 'the vector list still contributes a candidate');
  assert.ok(
    fused.find((h) => h.id === 'f').rrf < fused.find((h) => h.id === 'e').rrf,
    'a vector-only hit scores below every lexical hit',
  );
  // The semantic list is deliberately the lighter one: the lexical rank still decides the page.
  assert.ok(convindex.RRF_WEIGHTS[1] < convindex.RRF_WEIGHTS[0], 'the semantic list carries less weight');
});

test('fusion promotes a chunk that both retrievers found', function () {
  const fused = convindex.rrf(
    [
      [
        { id: 'a', chunk: 0, score: 9 },
        { id: 'b', chunk: 1, score: 8 },
        { id: 'c', chunk: 2, score: 7 },
      ],
      [
        { id: 'c', chunk: 2, score: 0.9 },
        { id: 'z', chunk: 0, score: 0.5 },
      ],
    ],
    10,
    1,
  ).hits;
  const ids = fused.map((h) => h.id);
  assert.ok(ids.indexOf('c') < ids.indexOf('b'), 'agreement outranks a lexical-only hit');
  assert.deepStrictEqual(fused.find((h) => h.id === 'c').sources, { 0: true, 1: true });
});

// FAB-3638: `embedded` conversations with a vector, then `pending` ones without. The words of the query are only in
// `word-1`, whose vector points away from it; the nearest vector is `near-1`, which has none of the words.
const QWEN = 'Qwen/Qwen3-VL-Embedding-8B';
const nearPost = async (url, body) => ({
  model: body.model,
  embeddings: body.input.map((t) =>
    /quokka|marsupial/.test(t) ? [1, 0.1] : /quota table/.test(t) ? [-1, 0] : [0.1, 1],
  ),
});
async function weightCorpus(model, embedded, pending) {
  const ctx = ctxFor();
  const say = (id, text) => writeClaude(ctx, id, [{ type: 'user', message: { role: 'user', content: text } }]);
  say('word-1', 'the zebrafish quota table');
  say('near-1', 'a small marsupial');
  for (let i = 2; i < embedded; i++) say('fill-' + i, 'filler note number ' + i);
  await convindex.build(ctx, { embed: true, model: model, post: nearPost });
  for (let i = 0; i < pending; i++) say('late-' + i, 'late note number ' + i);
  if (pending) await convindex.build(ctx, {});
  return ctx;
}
const fusedSearch = (ctx, model, opts) =>
  convindex.search(ctx, 'zebrafish quokka', Object.assign({ mode: 'hybrid', model: model, post: nearPost }, opts));

test('FAB-3638: the vectors of a complete Qwen3-VL space lead the fusion', async function () {
  const ctx = await weightCorpus(QWEN, 10, 0);
  const r = await fusedSearch(ctx, QWEN);
  assert.strictEqual(r.mode, 'hybrid');
  assert.deepStrictEqual(r.weights, [1, 2]);
  assert.strictEqual(r.hits[0].id, 'claude:local:near-1', 'a hit of the vector list alone is first');
  // The share is counted over what was searched, so a filter does not make a complete space look incomplete.
  const some = await fusedSearch(ctx, QWEN, { ids: ['claude:local:word-1', 'claude:local:near-1'] });
  assert.deepStrictEqual(some.weights, [1, 2]);
});

test('FAB-3638: a Qwen3-VL space needs 99 % of the chunks to lead', async function () {
  const ctx = await weightCorpus(QWEN, 9, 1); // 90 %
  const r = await fusedSearch(ctx, QWEN);
  assert.strictEqual(r.mode, 'hybrid');
  assert.deepStrictEqual(r.weights, [1, 0.25]);
  assert.strictEqual(r.hits[0].id, 'claude:local:word-1');
  assert.deepStrictEqual((await fusedSearch(await weightCorpus(QWEN, 99, 1), QWEN)).weights, [1, 2]);
  assert.deepStrictEqual((await fusedSearch(await weightCorpus(QWEN, 98, 2), QWEN)).weights, [1, 0.25]);
});

test('FAB-3638: every other model keeps the light vector weight', async function () {
  for (const model of ['bge-m3', 'some-unknown-model']) {
    const r = await fusedSearch(await weightCorpus(model, 10, 0), model);
    assert.strictEqual(r.mode, 'hybrid');
    assert.deepStrictEqual(r.weights, [1, 0.25], model);
    assert.strictEqual(r.hits[0].id, 'claude:local:word-1', model);
  }
  for (const model of [undefined, null, '']) assert.deepStrictEqual(convindex.rrfWeightsFor(model), [1, 0.25]);
  assert.deepStrictEqual(convindex.rrfWeightsFor(QWEN), [1, 2]);
});

test('FAB-3638: the raw layer is weighted by its own space', async function () {
  for (const model of [QWEN, 'bge-m3']) {
    const ctx = ctxFor();
    const say = (role, content) => ({ type: role, message: { role: role, content: content } });
    writeClaude(ctx, 'tools-1', [
      say('user', 'read the logs'),
      ...[0, 1, 2, 3].flatMap((i) => [
        say('assistant', [{ type: 'tool_use', id: 't' + i, name: 'Bash', input: { command: 'cat zebrafish-' + i } }]),
        say('user', [{ type: 'tool_result', tool_use_id: 't' + i, content: 'zebrafish log ' + i }]),
      ]),
    ]);
    await convindex.build(ctx, { embed: true, model: model, post: nearPost });
    const raw = { model: model, duty: 100, embedBatch: 1, sleep: async () => {}, post: nearPost };
    await convindex.embedRaw(ctx, Object.assign({ maxChunks: 2 }, raw));
    const part = await fusedSearch(ctx, model, { raw: true });
    const whole = model === QWEN ? [1, 2] : [1, 0.25];
    assert.deepStrictEqual(part.weights, whole, 'the main layer is complete');
    assert.deepStrictEqual(part.raw.weights, [1, 0.25], 'the raw layer is not');
    assert.strictEqual((await convindex.embedRaw(ctx, raw)).complete, true);
    assert.deepStrictEqual((await fusedSearch(ctx, model, { raw: true })).raw.weights, whole);
  }
});

test('the result page is filled with distinct conversations, not with one long chat', async function () {
  const ctx = ctxFor();
  // One chat holds 120 chunks that all match, and they outrank everything else, so the top of
  // the ranking is a single conversation. The page must still be filled: a result list answers
  // "which conversations discuss this", so it needs more than one chat even when one chat wins.
  const long = [];
  for (let i = 0; i < 120; i++) {
    long.push({
      type: 'user',
      message: { role: 'user', content: 'migration '.repeat(30) + 'step ' + i + ' ' + 'x'.repeat(1100) },
    });
  }
  writeClaude(ctx, 'long-1', long);
  for (const id of ['other-1', 'other-2', 'other-3', 'other-4']) {
    // Distinct texts on purpose: identical notes would (correctly) collapse into `alsoIn`.
    writeClaude(ctx, id, [{ type: 'user', message: { role: 'user', content: 'a small migration note for ' + id } }]);
  }
  await convindex.build(ctx, {});
  const r = await convindex.lexical(ctx, 'migration', { limit: 5 });
  assert.strictEqual(r.hits.length, 5, 'the page is full');
  const ids = r.hits.map((h) => h.id);
  assert.strictEqual(new Set(ids).size, 5, 'one chunk per conversation');
  assert.ok(ids.includes('claude:local:long-1'), 'the winning chat is on the page');
});

test('equal scores keep the earlier conversation in front', async function () {
  const ctx = ctxFor();
  // Two chats with the same text get the same vector and therefore the same score. The
  // candidate heap has to break that tie the way a stable sort does, or the same query would
  // return a different conversation on every run. The second copy is folded into `alsoIn`
  // (same text, another conversation), so the page shows the earlier one and still names it.
  writeClaude(ctx, 'twin-a', [{ type: 'user', message: { role: 'user', content: 'identical text here' } }]);
  writeClaude(ctx, 'twin-b', [{ type: 'user', message: { role: 'user', content: 'identical text here' } }]);
  await convindex.build(ctx, { embed: true, post: stubPost({}) });
  const r = await convindex.semantic(ctx, 'identical text', { post: stubPost({}), limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hits.length, 1, 'one page slot, not the same paragraph twice');
  const order = Object.keys(readManifest(ctx).sources);
  assert.strictEqual(r.hits[0].id, order[0], 'the earlier conversation stays in front');
  assert.deepStrictEqual(r.hits[0].alsoIn, [order[1]]);
  assert.strictEqual(r.collapsed, 1);
});

test('identical text in a forked session fills one page slot and names the twin', async function () {
  const ctx = ctxFor();
  // A resumed/forked session repeats the earlier turns verbatim. Showing the same paragraph
  // twice spends two page slots on one answer, so the copy is folded into `alsoIn`.
  const line = [
    { type: 'user', message: { role: 'user', content: 'deploy the service to staging with kubectl' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Run kubectl apply -k overlays/staging.' } },
  ];
  writeClaude(ctx, 'fork-a', line);
  writeClaude(ctx, 'fork-b', line);
  writeClaude(ctx, 'other-1', [{ type: 'user', message: { role: 'user', content: 'deploy unrelated thing' } }]);
  writeClaude(ctx, 'other-2', [{ type: 'user', message: { role: 'user', content: 'deploy another thing' } }]);
  await convindex.build(ctx, {});
  const r = convindex.lexical(ctx, 'kubectl staging deploy', { limit: 3 });
  const ids = r.hits.map((h) => h.id);
  const forks = ids.filter((id) => id === 'claude:local:fork-a' || id === 'claude:local:fork-b');
  assert.strictEqual(forks.length, 1, 'the twin is not printed twice');
  const kept = r.hits.find((h) => h.id === forks[0]);
  assert.strictEqual(kept.alsoIn.length, 1, 'the other conversation is named, not lost');
  assert.ok(['claude:local:fork-a', 'claude:local:fork-b'].includes(kept.alsoIn[0]));
  assert.strictEqual(r.collapsed, 1);
  assert.strictEqual(new Set(ids).size, ids.length, 'the page still holds distinct conversations');
  assert.strictEqual(ids.length, 3, 'the freed slot went to another conversation');
});

test('fusion collapses a duplicate that each retriever found separately', function () {
  const lex = [
    { id: 'a', chunk: 0, score: 9, chunkHash: 'h1', alsoIn: [] },
    { id: 'c', chunk: 0, score: 8, chunkHash: 'h2', alsoIn: [] },
  ];
  const sem = [
    { id: 'b', chunk: 3, score: 0.9, chunkHash: 'h1', alsoIn: [] },
    { id: 'd', chunk: 0, score: 0.8, chunkHash: 'h3', alsoIn: [] },
  ];
  const fused = convindex.rrf([lex, sem], 10, 1);
  const ids = fused.hits.map((h) => h.id);
  assert.deepStrictEqual(ids, ['a', 'c', 'd'], 'the same text arrives once, as the higher-ranked id');
  assert.deepStrictEqual(fused.hits[0].alsoIn, ['b']);
  assert.strictEqual(fused.collapsed, 1);
});

test('chunks cut by an older scheme are rebuilt even when the transcript is untouched', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
  ]);
  await convindex.build(ctx, {});
  // Simulate a row written by the previous scheme: same id, same hash, same mtime/size — only
  // the chunking rules are older. Reusing it would keep serving chunks cut the old way.
  const meta = readManifest(ctx);
  meta.sources['claude:local:db-1'].chunkScheme = convindex.CHUNK_SCHEME - 1;
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(meta));
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.changed, 1, 'the source is re-chunked');
  assert.strictEqual(r.reused, 0);
  assert.strictEqual(readManifest(ctx).sources['claude:local:db-1'].chunkScheme, convindex.CHUNK_SCHEME);
});

test('context pack is budgeted, sourced, and expand pulls in neighbouring chunks', async function () {
  const ctx = ctxFor();
  seed(ctx);
  await convindex.build(ctx, {});
  const hit = convindex.lexical(ctx, 'BRAVOMARKER', { limit: 1 }).hits[0];
  assert.ok(hit);
  const ex = convindex.expandHit(ctx, hit, { expand: 1 });
  assert.match(ex.text, /ALPHAMARKER/);
  assert.match(ex.text, /BRAVOMARKER/);
  assert.match(ex.text, /CHARLIEMARKER/);

  const pack = convindex.contextPack(ctx, 'BRAVOMARKER', [hit], { budget: 4000, expand: 1 });
  assert.match(pack, /^# Conversation context/);
  assert.match(pack, /source: `claude:local:expand-1`/);
  assert.match(pack, /ALPHAMARKER/);
  assert.ok(pack.length < 4500, 'budget must be respected, got ' + pack.length);

  const tight = convindex.contextPack(ctx, 'BRAVOMARKER', [hit], { budget: 300, expand: 0 });
  assert.match(tight, /_No matching chunks\._/); // too small for even one source block
});

test('chunkConversation keeps a question with its answer and never orphans an answer', function () {
  // The v1 packer flushed as soon as the window filled, so a 1200-char question followed by a
  // 1200-char answer left "Assistant: …" alone at the top of the next chunk: 12.6% of the live
  // index looked like that, and a hit on one carried no question terms at all.
  const q = 'Q'.repeat(1200);
  const a = 'A'.repeat(1200);
  const chunks = convindex.chunkConversation({
    messages: [
      { role: 'user', text: q, ts: '2026-01-01T00:00:00Z' },
      { role: 'assistant', text: a, ts: null },
    ],
  });
  assert.ok(chunks.length >= 2, 'a 2400-char turn is split, it is bigger than a chunk');
  chunks.forEach((c) => assert.match(c.text.slice(0, 7), /^User: Q/, 'every piece starts with the question'));
  assert.strictEqual(chunks[0].ts, '2026-01-01T00:00:00Z');
});

test('chunkConversation packs short turns and marks oversized ones', function () {
  const conv = {
    messages: [
      { role: 'user', text: 'short one', ts: '2026-01-01T00:00:00Z' },
      { role: 'assistant', text: 'short two', ts: null },
      { role: 'user', text: 'x'.repeat(5000), ts: null },
    ],
  };
  const chunks = convindex.chunkConversation(conv);
  assert.strictEqual(chunks[0].text, 'User: short one\n\nAssistant: short two');
  const long = chunks.filter((c) => c.n > 0);
  assert.ok(long.length >= 4); // 5000 chars split at 1400 with 180 overlap
  assert.ok(long[0].text.length <= convindex.CHUNK_TARGET);
  // Continuations carry a short copy of the question they answer (bounded, so it cannot grow).
  long.slice(1).forEach((c) => {
    assert.ok(c.text.startsWith('User: xxxx'));
    assert.ok(c.text.length <= convindex.CHUNK_TARGET + 240);
  });
  long.forEach((c) => assert.strictEqual(c.role, 'user'));
  assert.strictEqual(new Set(chunks.map((c) => c.n)).size, chunks.length);
});

test('a tool result is indexed by its head, labelled, not swallowed into the answer', function () {
  // Cursor is the only adapter that keeps a tool's payload in the message text. A 40 KB `cat`
  // would otherwise own dozens of chunks and drown the turn it belongs to; the head keeps an
  // error string or a path searchable, and the label says whose words these are not.
  const dump = 'Exit code: 1\n' + 'stack frame line\n'.repeat(3000);
  const conv = {
    messages: [
      { role: 'user', text: 'why did the build fail?' },
      { role: 'assistant', text: 'the retry count', machine: false },
      { role: 'assistant', text: dump, machine: true },
    ],
  };
  const chunks = convindex.chunkConversation(conv);
  assert.strictEqual(chunks.length, 1, 'the capped payload fits in the turn');
  assert.match(chunks[0].text, /why did the build fail\?/);
  assert.match(chunks[0].text, /Assistant: the retry count/);
  assert.match(chunks[0].text, /Tool output: Exit code: 1/);
  assert.ok(chunks[0].text.length < convindex.CHUNK_TARGET * 1.5, 'the dump does not fill the chunk');
  // A message that is not a tool payload is untouched — no label, no cap.
  const plain = convindex.chunkConversation({ messages: [{ role: 'assistant', text: dump.slice(0, 100) }] });
  assert.strictEqual(plain[0].text, 'Assistant: ' + dump.slice(0, 100));
});

test('a question and its answer stay in one chunk when they fit together', function () {
  const q = 'How do I replay the WAL? ' + 'context '.repeat(80);
  const a = 'Recover the overlay before reading. ' + 'detail '.repeat(80);
  const chunks = convindex.chunkConversation({
    messages: [
      { role: 'user', text: q },
      { role: 'assistant', text: a },
    ],
  });
  assert.strictEqual(chunks.length, 1);
  assert.match(chunks[0].text, /^User: How do I replay the WAL\?/);
  assert.match(chunks[0].text, /Assistant: Recover the overlay/);
});

// ---- embedding: retries, skips, and honest mode labels --------------------------------------

function stubPost(counters) {
  // counters: { failTimes, calls, dims } — fails the first `failTimes` calls, then succeeds.
  return async function (url, body) {
    counters.calls = (counters.calls || 0) + 1;
    if ((counters.failTimes || 0) > 0) {
      counters.failTimes--;
      throw new Error('simulated: embed endpoint timed out');
    }
    const dim = counters.dim || 8;
    return { model: body.model, embeddings: body.input.map(() => Array(dim).fill(0.5)) };
  };
}

test('embed batches retry a flaky endpoint instead of failing the run', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Dry run first.' } },
  ]);
  const counters = { failTimes: 2 }; // first two batches fail, then recover
  const r = await convindex.build(ctx, { embed: true, post: stubPost(counters) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(r.stats.chunks, r.embedding.chunks);
  assert.ok(counters.calls >= 2, 'the endpoint was retried, calls=' + counters.calls);
  const st = convindex.status(ctx);
  assert.ok(st.vectorChunks > 0, 'vectors were written');
});

// `count` one-message conversations. `failWith` gets the number of the distinct source being sent, or 'probe' for any
// other request, and returns the error message it fails with (null = it embeds). `options` go to the embedding build.
async function embedMany(count, failWith, prepare, options) {
  const ctx = ctxFor();
  for (let n = 1; n <= count; n++) {
    writeClaude(ctx, 'src-' + n, [
      { type: 'user', message: { role: 'user', content: 'Made-up conversation text number ' + n + '.' } },
    ]);
  }
  if (prepare) {
    await convindex.build(ctx, {});
    prepare(ctx);
  }
  const order = [];
  const probes = [];
  let calls = 0;
  const report = await convindex.build(ctx, {
    ...options,
    embed: true,
    sleep: async () => {},
    post: async function (_url, body) {
      calls++;
      const key = body.input.join('\n');
      const isProbe = !key.includes('Made-up conversation text number');
      if (isProbe) probes.push(body);
      else if (!order.includes(key)) order.push(key);
      const message = failWith(isProbe ? 'probe' : order.indexOf(key) + 1);
      if (message) throw new Error(message);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  return { ctx: ctx, report: report, calls: calls, tried: order.length, probes: probes };
}

test('FAB-5248: three bad sources in a row and a healthy probe: they are skipped and recorded, the rest embeds', async function () {
  const { ctx, report, tried, probes } = await embedMany(5, (n) =>
    n <= 3 ? 'embed endpoint returned http 500' : null,
  );
  assert.strictEqual(tried, 5, 'the sources behind the three bad ones are reached');
  assert.strictEqual(probes.length, 1);
  assert.strictEqual(probes[0].input.length, 1, 'one fixed sentence');
  assert.strictEqual(report.embedded, 2);
  assert.strictEqual(report.ok, false);
  assert.strictEqual(report.embedding.errors, 3);
  assert.strictEqual(report.embedding.stoppedOnErrors, undefined);
  assert.strictEqual(report.embedding.skipped.length, 3);
  const sources = readManifest(ctx).sources;
  for (const row of report.embedding.skipped) {
    assert.deepStrictEqual(Object.keys(row).sort(), ['chunks', 'id'], 'id and chunk count only, no text');
    assert.strictEqual(row.chunks, sources[row.id].chunks);
    assert.ok(!sources[row.id].vec, 'a skipped source stays pending');
  }
  assert.strictEqual(new Set(report.embedding.skipped.map((row) => row.id)).size, 3);
  const line = convReportText(ctx, Object.assign({ ms: 1 }, report));
  assert.match(line, /2 conversation\(s\) embedded · 3 skipped · last error: embed endpoint returned http 500/);
  assert.doesNotMatch(line, /Vectors failed/);
});

test('FAB-5248: an endpoint that fails every request stops the run after three sources and one probe', async function () {
  for (const message of [
    'embed endpoint returned http 404',
    'embed endpoint unreachable (ECONNREFUSED)',
    'embed endpoint timed out',
  ]) {
    const { ctx, report, calls, tried, probes } = await embedMany(5, () => message);
    assert.strictEqual(tried, 3, message);
    assert.strictEqual(probes.length, 1, message);
    assert.strictEqual(calls, 10, '3 sources x 3 attempts and the probe');
    assert.strictEqual(report.ok, false);
    assert.strictEqual(report.embedding.stoppedOnErrors, true);
    assert.strictEqual(report.embedding.skipped, undefined, 'the sources are not to blame');
    assert.match(convReportText(ctx, Object.assign({ ms: 1 }, report)), /Vectors failed: embed endpoint/);
  }
});

test('FAB-5248: every further three failures in a row get their own probe, and a later outage still stops the run', async function () {
  let probe = 0;
  const { ctx, report, tried, probes } = await embedMany(9, (n) => {
    if (n === 'probe') return ++probe === 1 ? null : 'embed endpoint returned http 503';
    return n === 4 ? null : 'embed endpoint returned http 500';
  });
  assert.strictEqual(tried, 7);
  assert.strictEqual(probes.length, 2);
  assert.strictEqual(report.embedded, 1);
  assert.strictEqual(report.embedding.skipped.length, 3, 'only the sources before the healthy probe');
  assert.strictEqual(report.embedding.stoppedOnErrors, true);
  assert.match(
    convReportText(ctx, Object.assign({ ms: 1 }, report)),
    /1 conversation\(s\) embedded · 3 skipped · stopped: embed endpoint returned http 500/,
  );
});

test('FAB-5248: one or two bad sources are recorded without a probe', async function () {
  const { report, probes } = await embedMany(5, (n) =>
    n === 1 || n === 5 ? 'embed endpoint returned http 500' : null,
  );
  assert.strictEqual(probes.length, 0);
  assert.strictEqual(report.embedded, 3);
  assert.strictEqual(report.embedding.skipped.length, 2);
});

// `bad` sources in a row answer http 500, with one good source in front. A hold file appears during the last request of
// the last bad one (three requests per source), or never.
async function failThenPause(bad, atEnd, pause) {
  const hold = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-hold-')), 'hold');
  let sent = 0;
  const run = await embedMany(
    bad + (atEnd ? 1 : 3),
    (n) => {
      if (n === 'probe' || n === 1 || n > bad + 1) return null;
      if (++sent === bad * 3 && pause) fs.writeFileSync(hold, '');
      return 'embed endpoint returned http 500';
    },
    null,
    { holdFiles: [hold] },
  );
  return { ...run, count: bad + (atEnd ? 1 : 3) };
}

for (const bad of [1, 2, 3]) {
  for (const atEnd of [false, true]) {
    for (const pause of [false, true]) {
      const where = atEnd ? 'at the end of the list' : 'in the middle of the list';
      test(`FAB-5248: ${bad} failed ${where}, ${pause ? 'then a pause: none is skipped, all stay pending' : 'no pause: skipped and recorded'}`, async function () {
        const { report, tried, probes, count } = await failThenPause(bad, atEnd, pause);
        const e = report.embedding;
        assert.strictEqual(e.errors, bad);
        assert.strictEqual(e.stoppedOnErrors, undefined);
        assert.strictEqual(!!e.paused, pause);
        assert.strictEqual(!!e.holdFile, pause, 'a pause names its hold file');
        assert.strictEqual(e.skipped ? e.skipped.length : 0, pause ? 0 : bad);
        assert.strictEqual(probes.length, !pause && bad === 3 ? 1 : 0);
        assert.strictEqual(tried, pause ? bad + 1 : count, 'a pause ends the run, a failure does not');
        assert.strictEqual(report.embedded, pause ? 1 : count - bad);
        assert.strictEqual(e.remainingSources, count - report.embedded);
      });
    }
  }
}

test('FAB-5248: one failure and a pause inside the next source: the failed source stays pending, not skipped', async function () {
  const hold = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-hold-')), 'hold');
  let sent = 0;
  const { report, calls, tried } = await embedMany(
    5,
    () => {
      if (++sent === 4) fs.writeFileSync(hold, '');
      return 'embed endpoint returned http 500';
    },
    null,
    { holdFiles: [hold] },
  );
  assert.strictEqual(tried, 2);
  assert.strictEqual(calls, 4, 'no request after the pause');
  assert.strictEqual(report.embedding.errors, 1);
  assert.strictEqual(report.embedding.paused, true);
  assert.strictEqual(report.embedding.skipped, undefined);
  assert.strictEqual(report.embedding.remainingSources, 5);
});

test('FAB-5248: a pause during a last source that needs no request: the failed source before it stays pending', async function () {
  const hold = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-hold-')), 'hold');
  const { report, calls } = await embedMany(
    2,
    () => 'embed endpoint returned http 500',
    (ctx) => {
      // The last source has all its vectors in a partial file, so it is finished without a request.
      const sources = readManifest(ctx).sources;
      const id = Object.keys(sources).pop();
      const space = convindex.buildSpaceOf(ctx).hash;
      const hashes = sources[id].chunkHashes;
      fs.mkdirSync(convindex.spacePartialDir(ctx, space), { recursive: true, mode: 0o700 });
      fs.writeFileSync(convindex.spacePartialVectorPath(ctx, space, id), Buffer.alloc(hashes.length * 8 * 4, 1));
      fs.writeFileSync(convindex.spacePartialMetaPath(ctx, space, id), JSON.stringify({ dim: 8, hashes: hashes }));
    },
    {
      holdFiles: [hold],
      onProgress: (p) => {
        if (p.phase === 'embed' && p.done === p.total) fs.writeFileSync(hold, '');
      },
    },
  );
  assert.strictEqual(calls, 3, 'only the failed source was sent');
  assert.strictEqual(report.embedded, 1);
  assert.strictEqual(report.embedding.paused, true);
  assert.strictEqual(report.embedding.skipped, undefined);
  assert.strictEqual(report.embedding.remainingSources, 1);
});

test('FAB-5248: one failure and then the time limit: the failed source stays pending, not skipped', async function () {
  let now = 1_700_000_000_000;
  let sent = 0;
  const { report, tried } = await embedMany(
    5,
    () => {
      if (++sent === 3) now += 61_000;
      return 'embed endpoint returned http 500';
    },
    null,
    { maxRunMinutes: 1, clock: () => now },
  );
  assert.strictEqual(tried, 1);
  assert.strictEqual(report.stopped.reason, 'time');
  assert.strictEqual(report.embedding.errors, 1);
  assert.strictEqual(report.embedding.skipped, undefined);
  assert.strictEqual(report.embedding.remainingSources, 5);
});

test('FAB-5248: a local write error stops the run after three sources, without a probe', async function () {
  const { report, calls, tried, probes } = await embedMany(
    5,
    () => null,
    (ctx) => {
      // A folder in the place of each vector file: every write of a vector file fails.
      for (const id of Object.keys(readManifest(ctx).sources)) {
        fs.mkdirSync(path.join(convindex.vectorPath(ctx, id), 'x'), { recursive: true });
      }
    },
  );
  assert.strictEqual(tried, 3);
  assert.strictEqual(calls, 3);
  assert.strictEqual(probes.length, 0);
  assert.strictEqual(report.ok, false);
  assert.strictEqual(report.embedded, 0);
  assert.strictEqual(report.embedding.errors, 3);
  assert.strictEqual(report.embedding.stoppedOnErrors, true);
  assert.strictEqual(report.embedding.skipped, undefined);
});

test('a source that keeps failing is skipped, the rest still embed', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'First conversation text alpha.' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Answer alpha.' } },
  ]);
  writeClaude(ctx, 'haiku-1', [
    { type: 'user', message: { role: 'user', content: 'Second conversation text beta.' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Answer beta.' } },
  ]);
  // Every embed call fails: both sources hit 3 retries, the loop stops on the streak,
  // but the build itself still produced chunks and reports the failure honestly.
  const counters = { failTimes: 999 };
  const r = await convindex.build(ctx, { embed: true, post: stubPost(counters) });
  assert.strictEqual(r.ok, false);
  assert.match(r.embedding.error, /timed out/);
  assert.ok(r.embedding.errors >= 1, 'per-source errors are counted');
  // Lexical search still works on what was built — the corpus is not lost.
  const hits = convindex.lexical(ctx, 'alpha', { limit: 3 });
  assert.strictEqual(hits.hits.length, 1);
});

// FAB-3657: meta.json checkpoints of an embedding run follow conv.embedCheckpointSources / conv.embedCheckpointSec,
// and the interval is counted from the end of the write (a slow write used to make every conversation due again).
function seedMany(ctx, n) {
  for (let i = 0; i < n; i++) {
    writeClaude(ctx, 'ck-' + String(i).padStart(3, '0'), [
      { type: 'user', message: { role: 'user', content: 'Checkpoint cadence conversation number ' + i + ' alpha.' } },
      { type: 'assistant', message: { role: 'assistant', content: 'Answer ' + i + '.' } },
    ]);
  }
}
function blockMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test('FAB-3657: embedding checkpoints follow embedCheckpointSources, and none mid-run with a large cadence', async function () {
  const ctx = ctxFor();
  seedMany(ctx, 12);
  await convindex.build(ctx, {});
  let checkpoints = 0;
  const r = await convindex.build(ctx, {
    embedOnly: true,
    post: stubPost({}),
    embedCheckpointSources: 5,
    embedCheckpointSec: 3600,
    onCheckpoint: () => checkpoints++,
  });
  assert.strictEqual(r.embedding.sources, 12, JSON.stringify(r.embedding));
  assert.strictEqual(checkpoints, 2, 'after 5 and 10 conversations');
  assert.strictEqual(convindex.status(ctx).pendingChunks, 0, 'the final write records every vector');

  const ctx2 = ctxFor();
  seedMany(ctx2, 12);
  await convindex.build(ctx2, {});
  let none = 0;
  await convindex.build(ctx2, {
    embedOnly: true,
    post: stubPost({}),
    embedCheckpointSources: 1000,
    embedCheckpointSec: 3600,
    onCheckpoint: () => none++,
  });
  assert.strictEqual(none, 0, 'no mid-run checkpoint');
  assert.strictEqual(convindex.status(ctx2).pendingChunks, 0);
});

test('FAB-3657: a checkpoint slower than embedCheckpointSec does not make the next conversation due again', async function () {
  const ctx = ctxFor();
  seedMany(ctx, 4);
  await convindex.build(ctx, {});
  let checkpoints = 0;
  await convindex.build(ctx, {
    embedOnly: true,
    post: stubPost({}),
    embedCheckpointSources: 2,
    embedCheckpointSec: 1,
    onCheckpoint: () => {
      checkpoints++;
      blockMs(1200); // the "write" takes longer than the 1 s interval
    },
  });
  assert.strictEqual(checkpoints, 2, 'after conversations 2 and 4 only, not after 3');
});

test('FAB-3657: checkpoint cadence keys validate their range', function () {
  const ctx = ctxFor();
  assert.throws(() => config.set(ctx, 'conv.embedCheckpointSec', '0'), />= 1/);
  assert.throws(() => config.set(ctx, 'conv.embedCheckpointSec', '3601'), /<= 3600/);
  assert.throws(() => config.set(ctx, 'conv.embedCheckpointSources', '0'), />= 1/);
  config.set(ctx, 'conv.embedCheckpointSources', '500');
  assert.strictEqual(config.get(ctx, 'conv.embedCheckpointSources'), 500);
  assert.strictEqual(config.get(ctx, 'conv.rawWaitsForMain'), true);
});

test('semantic search reports mode=semantic and no-vectors before touching an endpoint', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [{ type: 'user', message: { role: 'user', content: 'alpha beta gamma' } }]);
  // No index at all yet: must fail fast without embedding.
  let sem = await convindex.semantic(ctx, 'alpha', { post: stubPost({ calls: 0 }) });
  assert.strictEqual(sem.ok, false);
  assert.strictEqual(sem.reason, 'no-index');

  // Index exists but nothing is vectorized yet: also fail fast, still no endpoint call.
  await convindex.build(ctx, {});
  sem = await convindex.semantic(ctx, 'alpha', { post: stubPost({ calls: 0 }) });
  assert.strictEqual(sem.ok, false);
  assert.strictEqual(sem.reason, 'no-vectors');

  await convindex.build(ctx, { embed: true, post: stubPost({}) });
  sem = await convindex.semantic(ctx, 'alpha', { post: stubPost({}) });
  assert.strictEqual(sem.ok, true);
  assert.strictEqual(sem.mode, 'semantic', 'a semantic hit is labelled semantic');
  assert.strictEqual(sem.hits.length, 1);
});

// ---- disk/meta integrity -------------------------------------------------------------------

function readManifest(ctx) {
  return JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8'));
}

function chunkLineCount(ctx, id) {
  const file = convindex.chunkPath(ctx, id);
  if (!fs.existsSync(file)) return 0;
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim()).length;
}

function totalDiskChunks(ctx) {
  const meta = readManifest(ctx);
  return Object.keys(meta.sources).reduce((n, id) => n + chunkLineCount(ctx, id), 0);
}

test('a meta row that belongs to another id is re-chunked, never reused', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Dry run first.' } },
  ]);
  await convindex.build(ctx, {});
  const id = 'claude:local:db-1';
  // Reproduce the old collision shape: the row filed under this id actually belongs to a
  // different conversation, and this id never got a chunk file. mtime/size still match.
  const meta = readManifest(ctx);
  meta.sources[id].id = 'claude:local:somebody-else';
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(meta));
  fs.rmSync(convindex.chunkPath(ctx, id));

  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.changed, 1);
  assert.strictEqual(r.reused, 0);
  assert.strictEqual(readManifest(ctx).sources[id].id, id);
  assert.ok(chunkLineCount(ctx, id) > 0, 'the chunk file was rebuilt');
  assert.strictEqual(r.stats.chunks, totalDiskChunks(ctx));
});

test('a missing chunk file can never be recorded as embedded; the next build heals it', async function () {
  const ctx = ctxFor();
  seed(ctx);
  await convindex.build(ctx, { embed: true, post: stubPost({}) });
  assert.strictEqual(convindex.status(ctx).coverage, 100);
  const id = 'claude:local:db-1';
  assert.strictEqual(convindex.readChunks(convindex.chunkPath(ctx, id)).length, chunkLineCount(ctx, id));

  fs.rmSync(convindex.chunkPath(ctx, id));
  // A build filtered to codex carries the claude rows over untouched. The embedding pass
  // used to read 0 chunks for the deleted one, write a 0-byte vector and count it embedded.
  const r = await convindex.build(ctx, { apps: ['codex'], embed: true, post: stubPost({}) });
  assert.strictEqual(r.rechunk, 1);
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, id)), false, 'no empty vector file');
  const manifest = readManifest(ctx);
  assert.strictEqual(manifest.sources[id].chunks, 0);
  assert.strictEqual(manifest.sources[id].hash, null, 'flagged for a re-chunk');
  assert.strictEqual(manifest.sources[id].vec, null);
  assert.strictEqual(manifest.stats.chunks, totalDiskChunks(ctx), 'stats never outrun the disk');

  // hash=null defeats the mtime/size shortcut, so a plain build restores the source.
  const heal = await convindex.build(ctx, {});
  assert.strictEqual(heal.changed, 1);
  assert.ok(chunkLineCount(ctx, id) > 0);
  assert.strictEqual(heal.stats.chunks, totalDiskChunks(ctx));
});

test('a torn chunk file is reconciled to the disk, never embedded as if complete', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'expand-1', [
    { type: 'user', message: { role: 'user', content: 'ALPHAMARKER ' + 'a'.repeat(1000) } },
    { type: 'assistant', message: { role: 'assistant', content: 'BRAVOMARKER ' + 'b'.repeat(1000) } },
    { type: 'user', message: { role: 'user', content: 'CHARLIEMARKER ' + 'c'.repeat(1000) } },
  ]);
  await convindex.build(ctx, { embed: true, post: stubPost({}) });
  const id = 'claude:local:expand-1';
  const file = convindex.chunkPath(ctx, id);
  const full = convindex.readChunks(file).length;
  assert.ok(full >= 2, 'the exchange is one chunk and the next question another');
  // Keep only the first line and drop the vector, so the source is picked up for embedding
  // with fewer chunks than the manifest claims.
  fs.writeFileSync(file, JSON.stringify(convindex.readChunks(file)[0]) + '\n');
  fs.rmSync(convindex.vectorPath(ctx, id));

  const r = await convindex.build(ctx, { embed: true, post: stubPost({}) });
  assert.strictEqual(r.changed, 1, 'the torn file is re-chunked from its source');
  const manifest = readManifest(ctx);
  assert.strictEqual(manifest.sources[id].chunks, full);
  assert.strictEqual(chunkLineCount(ctx, id), full);
  assert.strictEqual(manifest.sources[id].vec.count, full, 'the vector matches what is on disk');
  assert.strictEqual(r.stats.chunks, totalDiskChunks(ctx));

  const heal = await convindex.build(ctx, {});
  assert.strictEqual(heal.changed, 0);
  assert.strictEqual(chunkLineCount(ctx, id), full, 'the healed file stays whole');
  assert.strictEqual(heal.stats.chunks, totalDiskChunks(ctx));
});

test('a manifest row that lies about the chunk count is reconciled to the file, not trusted', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Dry run first.' } },
  ]);
  await convindex.build(ctx, { embed: true, post: stubPost({}) });
  const id = 'claude:local:db-1';
  // The file on disk still holds N chunks; only the manifest row lies.
  const metaFile = convindex.metaPath(ctx);
  const lying = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  lying.sources[id].chunks = 999;
  fs.writeFileSync(metaFile, JSON.stringify(lying));

  const r = await convindex.build(ctx, { embed: true, post: stubPost({}) });
  assert.strictEqual(r.rechunk, 1);
  const after = readManifest(ctx);
  assert.strictEqual(after.sources[id].chunks, chunkLineCount(ctx, id));
  assert.strictEqual(after.sources[id].vec.count, chunkLineCount(ctx, id));
  assert.strictEqual(r.stats.chunks, totalDiskChunks(ctx));
});

test('the token sidecar speeds lexical search without changing it, and a torn/missing one falls back', async function () {
  const ctx = ctxFor();
  seed(ctx);
  await convindex.build(ctx, {});
  const id = 'claude:local:db-1';
  const tok = convindex.tokenPath(ctx, id);
  assert.ok(fs.existsSync(tok), 'the sidecar is written with the chunks');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(tok).mode & 0o777, 0o600);
  const want = convindex.lexical(ctx, 'database migration', { limit: 5 });
  assert.strictEqual(want.hits[0].id, id);
  assert.match(want.hits[0].snippet, /migration/i);
  assert.ok('role' in want.hits[0] && 'ts' in want.hits[0], 'hit metadata is hydrated from the chunk');

  // Missing sidecar: the per-source text fallback must rank identically.
  fs.rmSync(tok);
  const fallback = convindex.lexical(ctx, 'database migration', { limit: 5 });
  assert.deepStrictEqual(
    fallback.hits.map((h) => h.id),
    want.hits.map((h) => h.id),
  );

  // The next build regenerates it from the chunk file alone (still a reuse, no re-parse).
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.reused, 4);
  assert.ok(fs.existsSync(tok));

  // A torn sidecar is caught by the chunk-count check, not trusted silently.
  fs.writeFileSync(tok, Buffer.from([1, 0, 0, 0]));
  const torn = convindex.lexical(ctx, 'database migration', { limit: 5 });
  assert.deepStrictEqual(
    torn.hits.map((h) => h.id),
    want.hits.map((h) => h.id),
  );
});

test('status only counts vector files that really hold dim*count floats', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [{ type: 'user', message: { role: 'user', content: 'alpha beta gamma' } }]);
  await convindex.build(ctx, { embed: true, post: stubPost({}) });
  assert.strictEqual(convindex.status(ctx).coverage, 100);

  fs.writeFileSync(convindex.vectorPath(ctx, 'claude:local:db-1'), '');
  const st = convindex.status(ctx);
  assert.strictEqual(st.vectorSources, 0, 'a 0-byte vector is not coverage');
  assert.strictEqual(st.vectorChunks, 0);
  assert.strictEqual(st.coverage, 0);

  // ...and the next embed pass treats it as missing and rewrites it.
  const r = await convindex.build(ctx, { embed: true, post: stubPost({}) });
  assert.strictEqual(r.rechunk, 0);
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(convindex.status(ctx).coverage, 100);
});

// ---- which account worked on it ------------------------------------------------------------
// The manifest row carries the account, so `conv list` can show it and `conv search --account`
// can filter on it without re-reading a single transcript.

test('the manifest stores the account that worked on a conversation, and keeps the label', async function () {
  const ctx = ctxFor();
  profiles.write(ctx.configDir, { name: 'gmail', email: 'g@example.com' });
  const logDir = path.join(ctx.configDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'keyflip.log'),
    '2026-10-14T09:00:00.000Z active -> gmail\n2026-10-14T20:00:00.000Z active -> yahoo\n',
    { mode: 0o600 },
  );
  writeClaude(ctx, 'db-1', [
    {
      type: 'user',
      timestamp: '2026-10-14T10:00:00.000Z',
      message: { role: 'user', content: 'How do we run the database migration safely?' },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-14T10:30:00.000Z',
      message: { role: 'assistant', content: 'Run migrate in dry-run first, then apply it.' },
    },
  ]);

  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.ok, true);
  const row = Object.values(readManifest(ctx).sources).find((s) => s.id === 'claude:local:db-1');
  assert.ok(row, 'the transcript is indexed');
  assert.strictEqual(row.account, 'gmail');
  assert.strictEqual(row.accountSource, 'inferred');
  assert.strictEqual(row.accountConfidence, 'high');

  // The second build (this is what `conv index --schedule` runs) must NOT relabel the
  // inference as the user's word.
  await convindex.build(ctx, {});
  const row2 = Object.values(readManifest(ctx).sources).find((s) => s.id === 'claude:local:db-1');
  assert.strictEqual(row2.account, 'gmail');
  assert.strictEqual(row2.accountSource, 'inferred', 'an inference stays an inference');
});

test('the account filter uses the stored account', async function () {
  const ctx = ctxFor();
  profiles.write(ctx.configDir, { name: 'gmail', email: 'g@example.com' });
  const logDir = path.join(ctx.configDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'keyflip.log'), '2026-10-14T09:00:00.000Z active -> gmail\n', {
    mode: 0o600,
  });
  writeClaude(ctx, 'db-1', [
    {
      type: 'user',
      timestamp: '2026-10-14T10:00:00.000Z',
      message: { role: 'user', content: 'database migration plan' },
    },
  ]);
  writeClaude(ctx, 'haiku-1', [
    {
      type: 'user',
      timestamp: '2026-10-14T10:10:00.000Z',
      message: { role: 'user', content: 'a haiku about autumn' },
    },
  ]);
  await convindex.build(ctx, {});

  const all = convindex.catalog(ctx, {});
  assert.strictEqual(all.conversations.length, 2);
  const only = convindex.catalog(ctx, { account: 'gmail' });
  assert.strictEqual(only.conversations.length, 2, 'both sit in the gmail window');
  const none = convindex.catalog(ctx, { account: 'yahoo' });
  assert.strictEqual(none.conversations.length, 0, 'a row that is not there never matches');

  // Ensure search({ account, limit }) narrows activeSources BEFORE applying limit so a lower-ranked
  // account still fills its requested page rather than being dropped post-limit.
  profiles.write(ctx.configDir, { name: 'yahoo', email: 'y@example.com' });
  fs.writeFileSync(
    path.join(logDir, 'keyflip.log'),
    '2026-10-14T09:00:00.000Z active -> gmail\n2026-10-14T12:00:00.000Z active -> yahoo\n',
    { mode: 0o600 },
  );
  writeClaude(ctx, 'yahoo-db', [
    {
      type: 'user',
      timestamp: '2026-10-14T13:00:00.000Z',
      message: { role: 'user', content: 'database migration note for yahoo' },
    },
  ]);
  // Give gmail-db a much higher term frequency so it outranks yahoo-db globally
  writeClaude(ctx, 'db-1', [
    {
      type: 'user',
      timestamp: '2026-10-14T10:00:00.000Z',
      message: { role: 'user', content: 'database migration database migration database migration plan' },
    },
  ]);
  await convindex.build(ctx, { force: true });
  const yahooPage = await convindex.search(ctx, 'database migration', { account: 'yahoo', limit: 1 });
  assert.strictEqual(yahooPage.hits.length, 1, 'account filter before limit fills the page for yahoo');
  assert.strictEqual(yahooPage.hits[0].id, 'claude:local:yahoo-db');
  assert.strictEqual(yahooPage.accountFiltered, 'yahoo');
});

test('search hasImage: says partial when the wide page was full and too few of its hits hold an image', async function () {
  const ctx = ctxFor();
  const chat = (id, text) => writeClaude(ctx, id, [{ type: 'user', message: { role: 'user', content: text } }]);
  for (let i = 0; i < 101; i++) chat('plain-' + i, 'zebra zebra zebra number ' + i);
  chat('picture', 'zebra [image: image/png, 8x6] ' + 'word '.repeat(100));
  await convindex.build(ctx, {});
  const search = (limit) => convindex.search(ctx, 'zebra', { mode: 'lexical', hasImage: true, limit: limit });
  const cut = await search(1); // looks at the best 100
  assert.deepStrictEqual([cut.hits.length, cut.partial], [0, true]);
  const all = await search(11); // at 110
  assert.deepStrictEqual([all.hits.map((h) => h.id), 'partial' in all], [['claude:local:picture'], false]);
});

test('when the embedding model changes, vectors regenerate incrementally newest-first across dimension changes', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'old-chat', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00.000Z',
      message: { role: 'user', content: 'Older conversation about budget notifications.' },
    },
  ]);
  writeClaude(ctx, 'new-chat', [
    {
      type: 'user',
      timestamp: '2026-10-15T10:00:00.000Z',
      message: { role: 'user', content: 'Newest conversation about harcama sınırına yaklaşınca bütçe.' },
    },
  ]);

  // Initial embedding pass with an older 8-dim model (e.g. nomic-embed-text).
  const r1 = await convindex.build(ctx, {
    embed: true,
    model: 'nomic-embed-text',
    post: stubPost({ dim: 8 }),
  });
  assert.strictEqual(r1.embedded, 2);
  assert.strictEqual(convindex.status(ctx, { model: 'nomic-embed-text' }).coverage, 100);

  // Switch active model to bge-m3 (16-dim in this stub): coverage for bge-m3 starts at 0%
  // while staleVectorChunks tracks the 2 old nomic-embed-text vectors on disk.
  const stBefore = convindex.status(ctx, { model: 'bge-m3' });
  assert.strictEqual(stBefore.coverage, 0);
  assert.strictEqual(stBefore.staleVectorSources, 2);
  assert.strictEqual(stBefore.staleModel, 'nomic-embed-text');

  // Incremental pass capped at 1 source (maxEmbedSources: 1): must embed new-chat first!
  const r2 = await convindex.build(ctx, {
    embed: true,
    model: 'bge-m3',
    maxEmbedSources: 1,
    post: stubPost({ dim: 16 }),
  });
  assert.strictEqual(r2.embedded, 1);
  assert.strictEqual(r2.embedding.remainingSources, 1);
  const metaMid = readManifest(ctx);
  assert.strictEqual(
    metaMid.sources['claude:local:new-chat'].vec.model,
    'nomic-embed-text',
    'legacy meta row stays untouched',
  );
  assert.strictEqual(metaMid.sources['claude:local:old-chat'].vec.model, 'nomic-embed-text');
  const bgeSpace = convindex.buildSpaceOf(ctx, { model: 'bge-m3' });
  const bgeMid = convindex.readSpaceVec(ctx, bgeSpace.hash);
  assert.strictEqual(bgeMid.model, 'bge-m3');
  assert.strictEqual(bgeMid.rows['claude:local:new-chat'].dim, 16);
  assert.strictEqual(bgeMid.rows['claude:local:old-chat'], undefined);

  // Hybrid search works seamlessly mid-migration when mode='hybrid' and searchSpace='build'.
  const hyMid = await convindex.search(ctx, 'harcama bütçe', {
    mode: 'hybrid',
    model: 'bge-m3',
    searchSpace: 'build',
    post: stubPost({ dim: 16 }),
  });
  assert.strictEqual(hyMid.ok, true);
  assert.strictEqual(hyMid.mode, 'hybrid');
  assert.strictEqual(hyMid.semanticCoverage.sources, 1);

  // Second incremental pass finishes the remaining source (old-chat).
  const r3 = await convindex.build(ctx, {
    embed: true,
    model: 'bge-m3',
    post: stubPost({ dim: 16 }),
  });
  assert.strictEqual(r3.embedded, 1);
  assert.strictEqual(r3.embedding.remainingSources, 0);
  const stAfter = convindex.status(ctx, { model: 'bge-m3' });
  assert.strictEqual(stAfter.coverage, 100);
  assert.strictEqual(stAfter.staleVectorSources, 2, 'legacy nomic-embed-text vectors remain intact on disk');
});

test('search() defaults to lexical (pure BM25) when opts.mode is omitted, never hitting the embedding endpoint', async function () {
  // MEDIUM 3: Library callers that omit opts.mode must get local BM25, not a network call.
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
  ]);
  await convindex.build(ctx, { embed: true, post: stubPost({ dim: 8 }) });
  const counters = { calls: 0 };
  const res = await convindex.search(ctx, 'database migration', {
    post: stubPost(counters),
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.hits.length, 1);
  assert.strictEqual(counters.calls, 0, 'omitting mode must not call the embedding endpoint');
});

test('a plain build (no --embed) never spawns a background embedding worker when stored space differs from default', async function () {
  // MEDIUM 4: Plain `keyflip conv index` (no --embed) must not silently start a detached
  // embedding worker or trigger hours of GPU/CPU work on upgrade.
  const ctx = ctxFor();
  writeClaude(ctx, 'db-1', [
    { type: 'user', message: { role: 'user', content: 'How do we run the database migration safely?' } },
  ]);
  await convindex.build(ctx, { embed: true, model: 'nomic-embed-text', post: stubPost({ dim: 8 }) });
  const savedNodeTest = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const r = await convindex.build(ctx, {
      model: 'bge-m3',
      spawn: function () {
        return { pid: process.ppid, unref: function () {} };
      },
    });
    assert.strictEqual(r.backgroundEmbed, undefined, 'plain build must not trigger backgroundEmbed');
    assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), false, 'plain build must not create embed.lock');
  } finally {
    if (savedNodeTest !== undefined) process.env.NODE_TEST_CONTEXT = savedNodeTest;
    fs.rmSync(convindex.embedLockPath(ctx), { force: true });
  }
});

test('read-only search paths (semantic and search) never spawn a background writer process even when stale vectors exist', async function () {
  // HIGH 2: Read-only search paths must never start detached writer processes as a side effect.
  const ctx = ctxFor();
  writeClaude(ctx, 'old-chat', [
    { type: 'user', message: { role: 'user', content: 'Older conversation about database migrations.' } },
  ]);
  await convindex.build(ctx, { embed: true, model: 'nomic-embed-text', post: stubPost({ dim: 8 }) });
  let spawnCalls = 0;
  const customSpawn = function () {
    spawnCalls++;
    return { pid: 99999, unref: function () {} };
  };
  const savedNodeTest = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const sem = await convindex.semantic(ctx, 'database', {
      model: 'bge-m3',
      searchSpace: 'build',
      spawn: customSpawn,
    });
    assert.strictEqual(sem.ok, false);
    assert.strictEqual(sem.reason, 'no-vectors');
    assert.strictEqual(spawnCalls, 0, 'semantic() must never spawn a background worker');
    assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), false, 'no embed.lock written by search');
  } finally {
    if (savedNodeTest !== undefined) process.env.NODE_TEST_CONTEXT = savedNodeTest;
    fs.rmSync(convindex.embedLockPath(ctx), { force: true });
  }

  const hy = await convindex.search(ctx, 'database', {
    mode: 'hybrid',
    model: 'bge-m3',
    searchSpace: 'build',
    spawn: customSpawn,
    post: stubPost({ dim: 16 }),
  });
  assert.strictEqual(hy.ok, true);
  assert.strictEqual(hy.mode, 'lexical');
  assert.strictEqual(spawnCalls, 0, 'hybrid search() must never spawn a background worker');
});

test('foreground build({embed:true}) respects an active embed.lock held by another process and never clobbers its lock or vectors', async function () {
  // HIGH 1 + LOW 3: Mutual exclusion between concurrent index/embed writers.
  // If a background worker (or another process, e.g. process.ppid) holds embed.lock:
  // 1) A foreground build({embed:true}) (such as the scheduled 30-min tick) must NOT run a duplicate
  //    embedding pass, must NOT overwrite embed.lock with its own pid, and must NOT delete embed.lock on exit.
  // 2) Concurrent meta.json writes must preserve fresh `vec` progress written to disk by the active worker.
  const ctx = ctxFor();
  writeClaude(ctx, 'chat-1', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'First chat text.' } },
  ]);
  writeClaude(ctx, 'chat-2', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Second chat text.' } },
  ]);
  await convindex.build(ctx, {});

  // Simulate an active background worker holding embed.lock under a live external PID (process.ppid).
  const holderPid = process.ppid && process.ppid !== process.pid ? process.ppid : process.pid;
  const spCalls = [];
  const fakeSpawn = function () {
    spCalls.push(1);
    return { pid: holderPid, unref: function () {} };
  };
  const bg1 = convindex.spawnBackgroundEmbed(ctx, { spawn: fakeSpawn, model: 'bge-m3' });
  assert.strictEqual(bg1.started, true, 'spawnBackgroundEmbed starts when injectable spawn is provided');
  assert.strictEqual(bg1.pid, holderPid);
  assert.strictEqual(spCalls.length, 1);

  // A second concurrent spawnBackgroundEmbed must see the lock and refuse to start a second worker.
  const bg2 = convindex.spawnBackgroundEmbed(ctx, { spawn: fakeSpawn, model: 'bge-m3' });
  assert.strictEqual(bg2.started, false);
  assert.strictEqual(bg2.alreadyRunning, true);
  assert.strictEqual(bg2.pid, holderPid);
  assert.strictEqual(spCalls.length, 1, 'must not spawn a second worker while lock is held');

  // Simulate the background worker having finished embedding chat-2 on disk while another build runs.
  const metaOnDisk = readManifest(ctx);
  const vecBuf = Buffer.alloc(16 * 4, 1);
  fs.mkdirSync(path.dirname(convindex.vectorPath(ctx, 'claude:local:chat-2')), { recursive: true });
  fs.writeFileSync(convindex.vectorPath(ctx, 'claude:local:chat-2'), vecBuf);
  metaOnDisk.sources['claude:local:chat-2'].vec = {
    space: bg1.space,
    dim: 16,
    count: 1,
    model: 'bge-m3',
    host: 'localhost:11434',
    remote: false,
  };
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(metaOnDisk, null, 2));

  // Now run a foreground build({embed:true}) from a different writer (simulate lock held by another live pid):
  // If holderPid === process.pid (rare), use pid 1 or ppid; on macOS/Linux process.ppid !== process.pid.
  assert.notStrictEqual(holderPid, process.pid, 'test requires a distinct live holderPid (process.ppid)');
  const embedCounter = { calls: 0 };
  const fgReport = await convindex.build(ctx, {
    embed: true,
    model: 'bge-m3',
    post: stubPost(embedCounter),
  });
  assert.strictEqual(
    embedCounter.calls,
    0,
    'foreground build must not duplicate embedding work while worker holds embed.lock',
  );
  assert.strictEqual(fgReport.embedded, 0);
  assert.strictEqual(fgReport.embedding.busy, true, 'report.embedding.busy indicates another embed writer is active');
  assert.strictEqual(fgReport.embedding.busyPid, holderPid);

  // Critical: embed.lock must STILL exist and belong to holderPid after foreground build exits!
  const stAfterFg = convindex.backgroundStatus(ctx);
  assert.strictEqual(stAfterFg.running, true, 'foreground build must not delete the background worker lock on exit');
  assert.strictEqual(stAfterFg.pid, holderPid);

  // Critical: chat-2's vector metadata must still be preserved in meta.json!
  const metaAfterFg = readManifest(ctx);
  assert.ok(metaAfterFg.sources['claude:local:chat-2'].vec, 'concurrent build must not clobber worker vec progress');
  assert.strictEqual(metaAfterFg.sources['claude:local:chat-2'].vec.dim, 16);

  // Clean up simulated lock
  fs.rmSync(convindex.embedLockPath(ctx), { force: true });
});

test('concurrent meta.json writers: a worker checkpoint merges newer and added rows from disk and discards vectors for rows modified mid-embed', async function () {
  // HIGH 1 + NEW MEDIUM 1: While a long-running embedding pass is in flight, a concurrent
  // lexical build (e.g. a 30-minute scheduled tick) can add new conversations and update existing
  // conversations in meta.json and on disk. When the embedding worker later checkpoints or finishes
  // its snapshotMeta() to meta.json:
  // 1) Newly added rows on disk must NOT disappear.
  // 2) Rows updated on disk with a newer mtimeMs/hash must NOT revert to the worker's stale hash/chunkHashes.
  // 3) If a source's chunk file/hash changed on disk while the worker was embedding it, the worker
  //    must NOT attach a vector computed against new chunks onto the old chunkHashes.
  const ctx = ctxFor();
  writeClaude(ctx, 'chat-a', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Original chat A content.' } },
  ]);
  writeClaude(ctx, 'chat-b', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Original chat B content.' } },
  ]);
  await convindex.build(ctx, {});

  let midBuildDone = false;
  const postWithConcurrentLexicalBuild = async function (url, body) {
    if (!midBuildDone) {
      midBuildDone = true;
      // Simulate a concurrent lexical tick running while the worker is mid-embedding:
      // 1) Modify chat-a with a new turn (newer mtime + new hash + new chunks on disk)
      const fileA = writeClaude(ctx, 'chat-a', [
        {
          type: 'user',
          timestamp: '2026-10-01T10:00:00Z',
          message: { role: 'user', content: 'Original chat A content.' },
        },
        {
          type: 'assistant',
          timestamp: '2026-10-03T10:00:00Z',
          message: { role: 'assistant', content: 'Appended answer during worker run.' },
        },
      ]);
      const future = new Date(Date.now() + 60000);
      fs.utimesSync(fileA, future, future);
      // 2) Add a brand-new conversation chat-c
      writeClaude(ctx, 'chat-c', [
        {
          type: 'user',
          timestamp: '2026-10-04T10:00:00Z',
          message: { role: 'user', content: 'Brand new chat C added by concurrent lexical build.' },
        },
      ]);
      // Run the concurrent lexical build (writes updated chat-a and new chat-c to meta.json)
      await convindex.build(ctx, { embed: false });
    }
    const inputs = (body && body.input) || [];
    return { embeddings: inputs.map(() => new Array(8).fill(0.25)) };
  };

  await convindex.build(ctx, {
    embed: true,
    model: 'bge-m3',
    post: postWithConcurrentLexicalBuild,
  });

  const finalMeta = readManifest(ctx);
  assert.ok(
    finalMeta.sources['claude:local:chat-c'],
    'newly added row chat-c from concurrent lexical build must survive worker writeMeta',
  );
  assert.strictEqual(
    finalMeta.sources['claude:local:chat-a'].counts.messages,
    2,
    'updated row chat-a from concurrent lexical build must keep its newer 2-message state, not revert to 1',
  );
  assert.strictEqual(
    finalMeta.sources['claude:local:chat-a'].chunks,
    1,
    'chat-a still has 1 chunk after the concurrent update',
  );
  const diskChunksA = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:chat-a'));
  assert.deepStrictEqual(
    finalMeta.sources['claude:local:chat-a'].chunkHashes,
    diskChunksA.map((c) => c.h),
    'chat-a chunkHashes in meta.json match the new chunk file on disk, not the worker start-time snapshot',
  );
  assert.strictEqual(
    finalMeta.sources['claude:local:chat-a'].vec,
    null,
    'chat-a changed on disk during the worker run so stale-snapshot vector must not be bound to mismatched chunkHashes',
  );
  assert.ok(
    finalMeta.sources['claude:local:chat-b'].vec && finalMeta.sources['claude:local:chat-b'].vec.dim === 8,
    'unchanged row chat-b keeps its newly computed vector',
  );
});

test('spawnBackgroundEmbed passes KEYFLIP_CONFIG_DIR, and the spawned worker takes over embed.lock under its own pid and releases it on exit', async function () {
  // LOW 9 + NEW LOW 2 + NEW LOW 3:
  // 1) spawnBackgroundEmbed must set KEYFLIP_CONFIG_DIR (which createContext reads) in the child env.
  // 2) When the spawned worker runs build({embed:true}) under its own pid (written to embed.lock by the parent),
  //    acquireEmbedLock recognizes its own pid, updates progress, embeds the sources, and releases embed.lock on exit.
  // 3) An expired/stale lock (whose heartbeat/updatedAt is past the stale window) is safely reclaimed without a remove race.
  const ctx = ctxFor();
  writeClaude(ctx, 'bg-worker-chat', [
    {
      type: 'user',
      timestamp: '2026-10-05T10:00:00Z',
      message: { role: 'user', content: 'Background worker takeover test.' },
    },
  ]);

  let capturedEnv = null;
  let capturedArgs = null;
  // Spawn stub returns process.pid to simulate the child process taking over the lock written for its PID.
  const fakeSpawn = function (_execPath, args, opts) {
    capturedArgs = args;
    capturedEnv = opts && opts.env;
    return { pid: process.pid, unref: function () {} };
  };

  // build({embed:true, background:true}) must write lexical index and invoke spawnBackgroundEmbed
  const bgBuild = await convindex.build(ctx, {
    embed: true,
    background: true,
    model: 'bge-m3',
    spawn: fakeSpawn,
  });
  assert.ok(
    bgBuild.backgroundEmbed && bgBuild.backgroundEmbed.started,
    'build({embed:true, background:true}) starts background worker',
  );
  assert.strictEqual(
    capturedEnv && capturedEnv.KEYFLIP_CONFIG_DIR,
    ctx.configDir,
    'child env must carry KEYFLIP_CONFIG_DIR',
  );
  assert.ok(Array.isArray(capturedArgs) && capturedArgs.indexOf('--foreground') !== -1);
  assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), true, 'embed.lock exists after spawnBackgroundEmbed');

  // Now the worker itself runs foreground build({embed:true}) with the same PID that embed.lock was reserved for:
  const workerReport = await convindex.build(ctx, {
    embed: true,
    model: 'bge-m3',
    post: stubPost({ dim: 8 }),
  });
  assert.strictEqual(workerReport.embedded, 1, 'worker took over its reserved embed.lock and embedded the source');
  assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), false, 'worker released embed.lock on completion');

  // Verify stale-lock reclamation when a live PID was reused after the lock expired (updatedAt older than staleMs):
  const holderPid = process.ppid && process.ppid !== process.pid ? process.ppid : process.pid;
  fs.writeFileSync(
    convindex.embedLockPath(ctx),
    JSON.stringify({
      pid: holderPid,
      token: 'stale-token',
      startedAt: '2020-01-01T00:00:00.000Z',
      updatedAt: Date.now() - 24 * 3600 * 1000,
      model: 'bge-m3',
      space: 'deadbeef',
    }) + '\n',
  );
  assert.strictEqual(
    convindex.backgroundStatus(ctx).running,
    false,
    'a lock whose heartbeat is hours old (PID reuse) is treated as stale, not running forever',
  );

  // And on POSIX, if a crashed worker PID was immediately reused by an unrelated non-node process (e.g. PID 1),
  // process identity verification detects PID reuse even when updatedAt is fresh:
  if (process.platform !== 'win32') {
    fs.writeFileSync(
      convindex.embedLockPath(ctx),
      JSON.stringify({
        pid: 1,
        token: 'reused-pid-token',
        startedAt: new Date().toISOString(),
        updatedAt: Date.now(),
        model: 'bge-m3',
        space: 'deadbeef',
      }) + '\n',
    );
    assert.strictEqual(
      convindex.backgroundStatus(ctx).running,
      false,
      'a lock whose PID now belongs to a non-node process (PID reuse) is reported as not running',
    );
    const reclaimBuild = await convindex.build(ctx, {
      embed: true,
      force: true,
      model: 'bge-m3',
      post: stubPost({ dim: 8 }),
    });
    assert.strictEqual(reclaimBuild.embedded, 1, 'writer reclaims a lock whose PID belongs to a non-node process');
  }
});

test('withMetaLock waits past 200ms contention and never writes unlocked when meta.lock is held', async function () {
  // Round 3 MEDIUM 1:
  // 1) A meta.lock held for ~350ms (representing a 100-300ms meta.json merge+write on a 2k-source index)
  //    must be waited out by a concurrent build instead of timing out at 200ms and writing unlocked.
  // 2) If meta.lock remains held by a live external process past the wait deadline, writeMeta must
  //    NOT fall through and clobber meta.json unlocked.
  const ctx = ctxFor();
  writeClaude(ctx, 'lock-chat-1', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Lock test chat 1.' } },
  ]);
  await convindex.build(ctx, {});

  const metaLockFile = path.join(ctx.configDir, 'conv-index', 'meta.lock');
  const holderPid = process.ppid && process.ppid !== process.pid ? process.ppid : process.pid;

  // Case A: meta.lock is held by a live writer that finishes after 350ms (> 200ms) and writes a new row
  // just before releasing meta.lock. If the waiting build gave up at 200ms and wrote unlocked while
  // the holder was still mid-write, the holder or waiter would clobber each other without merging.
  fs.writeFileSync(metaLockFile, JSON.stringify({ pid: holderPid, at: Date.now(), token: 'holder-' + '350ms' }) + '\n');
  // Spawn a helper process that sleeps 300ms, writes a new row "claude:local:holder-added" to meta.json,
  // and removes meta.lock:
  const chunkFileAdded = convindex.chunkPath(ctx, 'claude:local:holder-added');
  fs.mkdirSync(path.dirname(chunkFileAdded), { recursive: true });
  fs.writeFileSync(
    chunkFileAdded,
    JSON.stringify({ n: 0, role: 'user', text: 'Added by holder', h: 'h1', len: 3 }) + '\n',
  );

  const helperScript = [
    "const fs = require('fs');",
    'setTimeout(() => {',
    '  const metaFile = ' + JSON.stringify(convindex.metaPath(ctx)) + ';',
    '  const lockFile = ' + JSON.stringify(metaLockFile) + ';',
    "  const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));",
    "  m.sources['claude:local:holder-added'] = {",
    "    id: 'claude:local:holder-added', app: 'claude', chunks: 1, bytes: 15,",
    "    counts: { messages: 1 }, mtimeMs: Date.now() + 50000, hash: 'holderhash', chunkBytes: 64",
    '  };',
    '  fs.writeFileSync(metaFile, JSON.stringify(m, null, 2));',
    '  fs.rmSync(lockFile, { force: true });',
    '}, 300);',
  ].join('\n');
  const childProcess = await import('child_process');
  const helper = childProcess.spawn(process.execPath, ['-e', helperScript], { stdio: 'ignore' });
  // Listen for the exit now: a build that outlasts the helper must not miss the event and wait forever.
  const helperExited = new Promise((resolve) => helper.on('exit', resolve));
  // Update meta.lock PID to the live helper PID
  fs.writeFileSync(
    metaLockFile,
    JSON.stringify({ pid: helper.pid, at: Date.now(), token: 'holder-' + '300ms' }) + '\n',
  );

  writeClaude(ctx, 'lock-chat-2', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Lock test chat 2.' } },
  ]);
  await convindex.build(ctx, {});
  await helperExited;

  const mergedMeta = readManifest(ctx);
  assert.ok(
    mergedMeta.sources['claude:local:holder-added'],
    'build must wait past 300ms for meta.lock holder to finish and merge its row, not write unlocked at 200ms',
  );
  assert.ok(mergedMeta.sources['claude:local:lock-chat-2'], 'waiter row is also written');

  // Case B: If meta.lock is held past the wait deadline by a live external process, writeMeta must NEVER write unlocked.
  const sentinelMeta = readManifest(ctx);
  sentinelMeta.sentinelProtectedByLock = true;
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(sentinelMeta, null, 2));
  fs.writeFileSync(
    metaLockFile,
    JSON.stringify({ pid: holderPid, at: Date.now(), token: 'held-past-deadline' }) + '\n',
  );
  try {
    writeClaude(ctx, 'lock-chat-3', [
      {
        type: 'user',
        timestamp: '2026-10-03T10:00:00Z',
        message: { role: 'user', content: 'Should not write unlocked.' },
      },
    ]);
    await convindex.build(ctx, { metaLockTimeoutMs: 50 });
    const afterContended = readManifest(ctx);
    assert.strictEqual(
      afterContended.sentinelProtectedByLock,
      true,
      'meta.json must NEVER be overwritten unlocked when meta.lock cannot be acquired',
    );
  } finally {
    fs.rmSync(metaLockFile, { force: true });
  }
});

test('worker checkpoint does not resurrect a source deleted by a concurrent full lexical build, and status() is purely read-only', async function () {
  // Round 3 LOW 2 + LOW 4:
  // 1) If a concurrent full lexical build deletes a conversation while an embedding worker is running,
  //    the worker checkpoint / final writeMeta must NOT resurrect the deleted source row in meta.json.
  // 2) status() / backgroundStatus() must be strictly read-only: never create meta.lock, never delete
  //    embed.lock on disk, and never spawn a child process (such as ps).
  const ctx = ctxFor();
  const fileDel = writeClaude(ctx, 'to-be-deleted', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Conversation that will be deleted.' },
    },
  ]);
  writeClaude(ctx, 'stays-alive', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Conversation that stays.' } },
  ]);
  await convindex.build(ctx, {});

  let deletedDuringEmbed = false;
  const postWithConcurrentDelete = async function (_url, body) {
    if (!deletedDuringEmbed) {
      deletedDuringEmbed = true;
      // Delete the transcript file and run a concurrent full lexical build
      fs.rmSync(fileDel, { force: true });
      const delBuild = await convindex.build(ctx, { embed: false, keepDeleted: false });
      assert.strictEqual(delBuild.removed, 1);
      assert.strictEqual(readManifest(ctx).sources['claude:local:to-be-deleted'], undefined);
    }
    const inputs = (body && body.input) || [];
    return { embeddings: inputs.map(() => new Array(8).fill(0.5)) };
  };

  await convindex.build(ctx, {
    embed: true,
    model: 'bge-m3',
    post: postWithConcurrentDelete,
  });

  const afterEmbed = readManifest(ctx);
  assert.strictEqual(
    afterEmbed.sources['claude:local:to-be-deleted'],
    undefined,
    'worker writeMeta must not resurrect a source whose transcript and chunk file were removed by a concurrent lexical build',
  );
  assert.strictEqual(afterEmbed.stats.sources, 1, 'stats.sources must reflect only the surviving conversation');

  // Verify status() and backgroundStatus() are strictly read-only even when a stale embed.lock exists on disk:
  const staleLockFile = convindex.embedLockPath(ctx);
  fs.writeFileSync(
    staleLockFile,
    JSON.stringify({
      pid: 999999,
      token: 'stale-ro-token',
      startedAt: '2020-01-01T00:00:00.000Z',
      updatedAt: Date.now() - 24 * 3600 * 1000,
      model: 'bge-m3',
      space: 'deadbeef',
    }) + '\n',
  );
  const childProcess = await import('child_process');
  const origSpawnSync = childProcess.default.spawnSync;
  let spawnSyncCalls = 0;
  childProcess.default.spawnSync = function () {
    spawnSyncCalls++;
    return origSpawnSync.apply(this, arguments);
  };
  try {
    const st = convindex.status(ctx);
    assert.strictEqual(st.backgroundEmbed, null, 'status() reports stale embed.lock as not running');
    assert.strictEqual(
      fs.existsSync(staleLockFile),
      true,
      'read-only status() must NOT unlink embed.lock on disk (cleanup belongs to writers)',
    );
    assert.strictEqual(
      fs.existsSync(path.join(ctx.configDir, 'conv-index', 'meta.lock')),
      false,
      'read-only status() must NOT create meta.lock',
    );
    assert.strictEqual(spawnSyncCalls, 0, 'read-only status() must NOT spawn a child process (ps)');
  } finally {
    childProcess.default.spawnSync = origSpawnSync;
    fs.rmSync(staleLockFile, { force: true });
  }
});

test('when meta.lock cannot be acquired, build() returns ok:false with an explicit error and does not mutate chunk/token/vector files on disk', async function () {
  // Round 4 MEDIUM 1:
  // If meta.lock is held past the wait deadline:
  // 1) build() must report ok: false with an explicit meta.lock error in report.errors.
  // 2) Destructive chunk/token/vector writes and deletions must NOT have happened before meta.lock
  //    was acquired, so existing chunk/vector files on disk never drift apart from meta.json.
  const ctx = ctxFor();
  const file1 = writeClaude(ctx, 'drift-chat-1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Original text before lock contention.' },
    },
  ]);
  const file2 = writeClaude(ctx, 'drift-chat-2', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Second chat that will be deleted while lock is held.' },
    },
  ]);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });

  const id1 = 'claude:local:drift-chat-1';
  const id2 = 'claude:local:drift-chat-2';
  const origChunk1 = fs.readFileSync(convindex.chunkPath(ctx, id1), 'utf8');
  const origChunk2 = fs.readFileSync(convindex.chunkPath(ctx, id2), 'utf8');

  // Modify chat-1 and delete chat-2 while meta.lock is held by an external process:
  writeClaude(ctx, 'drift-chat-1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'MODIFIED text during lock contention.' },
    },
  ]);
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(file1, future, future);
  fs.rmSync(file2, { force: true });

  const metaLockFile = path.join(ctx.configDir, 'conv-index', 'meta.lock');
  const holderPid = process.ppid && process.ppid !== process.pid ? process.ppid : process.pid;
  fs.writeFileSync(metaLockFile, JSON.stringify({ pid: holderPid, at: Date.now(), token: 'lock-tok-1' }) + '\n');
  try {
    const failedReport = await convindex.build(ctx, { metaLockTimeoutMs: 50 });
    assert.strictEqual(failedReport.ok, false, 'build() must return ok:false when meta.lock cannot be acquired');
    assert.ok(
      failedReport.errors.some((e) => String(e && (e.error || e)).includes('meta.lock')),
      'report.errors must explain that meta.json write failed due to meta.lock contention',
    );
    assert.strictEqual(
      fs.readFileSync(convindex.chunkPath(ctx, id1), 'utf8'),
      origChunk1,
      'chat-1 chunk file on disk must NOT be overwritten when meta.lock was not acquired',
    );
    assert.strictEqual(
      fs.existsSync(convindex.chunkPath(ctx, id2)),
      true,
      'chat-2 chunk file on disk must NOT be deleted when meta.lock was not acquired',
    );
    assert.strictEqual(fs.readFileSync(convindex.chunkPath(ctx, id2), 'utf8'), origChunk2);
  } finally {
    fs.rmSync(metaLockFile, { force: true });
  }
});

test('full build removes stale old-id rows when a transcript re-parses under a new id even though its file still exists on disk', async function () {
  // Round 4 MEDIUM 2:
  // When a source file still exists on disk, but re-parsing assigns it a different id (e.g. an ID_SCHEME
  // bump, Codex session_id -> id migration, or collision handling), the old id is no longer produced by
  // the scan and its path is now owned by the new id. A full build must remove the old id row and its
  // orphaned chunk/vector/token files instead of keeping both rows forever because fs.existsSync(s.path) is true.
  const ctx = ctxFor();
  writeClaude(ctx, 'renamed-id-chat', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Chat that used to have an older id.' },
    },
  ]);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });

  const newId = 'claude:local:renamed-id-chat';
  const oldId = 'claude:local:legacy-scheme-id';
  const meta = readManifest(ctx);
  const currentEntry = meta.sources[newId];
  assert.ok(currentEntry);

  // Simulate an index built under an older ID_SCHEME where this exact transcript path was stored under oldId:
  delete meta.sources[newId];
  meta.sources[oldId] = Object.assign({}, currentEntry, {
    id: oldId,
    scheme: 1,
  });
  fs.writeFileSync(convindex.chunkPath(ctx, oldId), fs.readFileSync(convindex.chunkPath(ctx, newId)));
  fs.rmSync(convindex.chunkPath(ctx, newId), { force: true });
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(meta, null, 2));

  // Now run a full build: the transcript file still exists at s.path, and re-parses as newId.
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.ok, true);
  const after = readManifest(ctx);
  assert.ok(after.sources[newId], 'the new id is indexed');
  assert.strictEqual(
    after.sources[oldId],
    undefined,
    'the superseded old id row must be removed even though its transcript file still exists on disk',
  );
  assert.strictEqual(
    fs.existsSync(convindex.chunkPath(ctx, oldId)),
    false,
    'the superseded old id chunk file must be cleaned up',
  );
  assert.strictEqual(after.stats.sources, 1, 'stats.sources must count the conversation once, not twice');
});

test('withMetaLock never steals a meta.lock held by a live process even when its initial timestamp is older than 30s, and stages chunk/token files to temp paths before acquiring meta.lock', async function () {
  // Round 5 MEDIUM 1:
  // 1) A meta.lock held by a LIVE process whose initial timestamp is > 30s old must NOT be reclaimed
  //    as stale while its holder PID is still alive (only dead PIDs or a PID-reuse age > 2h may be reclaimed).
  // 2) New chunk and token files must be staged to temporary paths before taking meta.lock so the
  //    critical section inside meta.lock only performs fast renames/deletes + meta.json merge.
  const ctx = ctxFor();
  writeClaude(ctx, 'live-lock-chat', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Initial chat before live lock test.' },
    },
  ]);
  await convindex.build(ctx, {});

  const sentinelMeta = readManifest(ctx);
  sentinelMeta.heldByLiveBuilderOver30s = true;
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(sentinelMeta, null, 2));

  // Simulate a live builder (holderPid) whose meta.lock was acquired 45 seconds ago (> 30s META_LOCK_STALE_MS):
  const metaLockFile = path.join(ctx.configDir, 'conv-index', 'meta.lock');
  const holderPid = process.ppid && process.ppid !== process.pid ? process.ppid : process.pid;
  const lockPayload =
    JSON.stringify({
      pid: holderPid,
      at: Date.now(),
      updatedAt: Date.now(),
      token: 'live-holder-' + '45s',
    }) + '\n';
  fs.writeFileSync(metaLockFile, lockPayload);
  // The clock moves instead of the lock's time: a lock from before its holder's start would not be its lock.
  const realNow = Date.now;
  Date.now = () => realNow() + 45 * 1000;

  try {
    writeClaude(ctx, 'live-lock-chat-2', [
      {
        type: 'user',
        timestamp: '2026-10-02T10:00:00Z',
        message: { role: 'user', content: 'Second chat while 45s live lock is held.' },
      },
    ]);
    const r = await convindex.build(ctx, { metaLockTimeoutMs: 60 });
    assert.strictEqual(
      r.ok,
      false,
      'build must NOT steal a meta.lock held by a live process just because it is 45s old (> 30s)',
    );
    assert.strictEqual(
      fs.readFileSync(metaLockFile, 'utf8'),
      lockPayload,
      'the live holder meta.lock file must remain untouched',
    );
    assert.strictEqual(
      readManifest(ctx).heldByLiveBuilderOver30s,
      true,
      'meta.json must not be overwritten while the live holder still owns meta.lock',
    );
    // And any temporary staged files created before meta.lock acquisition must be cleaned up on abort:
    const chunkFiles = fs.readdirSync(path.join(ctx.configDir, 'conv-index', 'chunks'));
    assert.strictEqual(
      chunkFiles.some((f) => f.includes('.tmp-') || f.includes('.stage-')),
      false,
      'no leftover staged temp chunk files after failed meta.lock acquisition',
    );
  } finally {
    Date.now = realNow;
    fs.rmSync(metaLockFile, { force: true });
  }
});

test('with keepDeleted off, a source that shrinks to zero messages removes its row and deletes its orphaned chunk, vector, and token files', async function () {
  // Round 5 LOW 2:
  // When a previously indexed conversation is truncated/emptied so it parses to 0 messages,
  // the empty-source branch in build() must also queue its id in pendingDeletes so its chunk,
  // vector, and token files are removed from disk instead of leaking as orphans.
  const ctx = ctxFor();
  const file = writeClaude(ctx, 'emptied-chat', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Conversation that will become empty.' },
    },
  ]);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });

  const id = 'claude:local:emptied-chat';
  assert.strictEqual(fs.existsSync(convindex.chunkPath(ctx, id)), true);
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, id)), true);
  assert.strictEqual(fs.existsSync(convindex.tokenPath(ctx, id)), true);

  // Overwrite the transcript file so it still exists on disk but has 0 user/assistant messages:
  fs.writeFileSync(file, JSON.stringify({ type: 'summary', summary: 'no messages' }) + '\n');
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(file, future, future);

  const r = await convindex.build(ctx, { keepDeleted: false });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.empty, 1);
  assert.strictEqual(r.removed, 1);
  assert.strictEqual(readManifest(ctx).sources[id], undefined, 'row is removed from meta.json');
  assert.strictEqual(
    fs.existsSync(convindex.chunkPath(ctx, id)),
    false,
    'orphaned chunk file for emptied source must be deleted',
  );
  assert.strictEqual(
    fs.existsSync(convindex.vectorPath(ctx, id)),
    false,
    'orphaned vector file for emptied source must be deleted',
  );
  assert.strictEqual(
    fs.existsSync(convindex.tokenPath(ctx, id)),
    false,
    'orphaned token file for emptied source must be deleted',
  );
});

test('when an emptied source had a colliding id that another source claims in the same build, pendingDeletes does not delete the newly written chunk/token files', async function () {
  // Round 6 LOW 1:
  // Two transcripts share a canonical id (e.g. two Codex rollouts with the same session_meta id).
  // Codex discovery orders newer mtimes first (pinned via explicit fs.utimesSync), so file2 is scanned first and owns canonicalId
  // ("codex:" + SHARED) while file1 gets the collision alt id.
  // When file2 shrinks to 0 messages, it hits the empty-source branch and queues prev.id (canonicalId)
  // in pendingDeletes; in the same scan, file1 is modified (no longer matching the fast stat shortcut)
  // so it re-parses and claims canonicalId. At commit time, pendingDeletes must be filtered against
  // next/claimed so it does NOT delete the chunk and token files just written for file1.
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  const SHARED = '77777777-7777-4777-8777-777777777777';
  const metaLine = { type: 'session_meta', payload: { id: SHARED, session_id: SHARED, cwd: '/work/codex' } };
  const turnLine = (text) => ({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }] },
  });
  const file1 = path.join(dir, 'rollout-2026-01-01T10-00-00-' + SHARED + '.jsonl');
  const file2 = path.join(dir, 'rollout-2026-01-02T10-00-00-' + SHARED + '.jsonl');
  fs.writeFileSync(file1, [metaLine, turnLine('First rollout text.')].map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(file2, [metaLine, turnLine('Second rollout text.')].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const now = Date.now();
  fs.utimesSync(file1, new Date(now - 20000), new Date(now - 20000));
  fs.utimesSync(file2, new Date(now - 10000), new Date(now - 10000));

  await convindex.build(ctx, {});
  const canonicalId = 'codex:' + SHARED;
  assert.strictEqual(readManifest(ctx).sources[canonicalId].path, file2, 'file2 initially owns canonicalId');

  // Now file2 shrinks to 0 messages, and file1 grows by a turn so it re-parses and claims canonicalId:
  fs.writeFileSync(file2, JSON.stringify(metaLine) + '\n');
  fs.writeFileSync(
    file1,
    [metaLine, turnLine('First rollout text.'), turnLine('Appended turn so file1 re-parses and claims canonicalId.')]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  fs.utimesSync(file1, new Date(now + 10000), new Date(now + 10000));
  fs.utimesSync(file2, new Date(now + 20000), new Date(now + 20000));

  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.ok, true);
  const after = readManifest(ctx);
  assert.ok(after.sources[canonicalId], 'canonicalId row is now owned by file1');
  assert.strictEqual(after.sources[canonicalId].path, file1);
  assert.strictEqual(
    fs.existsSync(convindex.chunkPath(ctx, canonicalId)),
    true,
    "chunk file for canonicalId must NOT be deleted by file2's empty-source pendingDeletes",
  );
  assert.strictEqual(
    fs.existsSync(convindex.tokenPath(ctx, canonicalId)),
    true,
    "token sidecar for canonicalId must NOT be deleted by file2's empty-source pendingDeletes",
  );
  assert.strictEqual(chunkLineCount(ctx, canonicalId), after.sources[canonicalId].chunks);
});

test('Codex rollouts with colliding ids keep newer-mtime owner regardless of write order and index same-mtime ties safely', async function () {
  const SHARED = '88888888-8888-4888-8888-888888888888';
  const metaLine = { type: 'session_meta', payload: { id: SHARED, session_id: SHARED, cwd: '/work/codex' } };
  const turnLine = (text) => ({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }] },
  });
  const olderTime = new Date('2026-01-01T10:00:00Z');
  const newerTime = new Date('2026-01-02T10:00:00Z');
  async function buildPair(order, mtimeFor) {
    const ctx = ctxFor();
    const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '01', '01');
    fs.mkdirSync(dir, { recursive: true });
    const files = {
      first: {
        path: path.join(dir, 'rollout-2026-01-01T10-00-00-' + SHARED + '.jsonl'),
        body: [metaLine, turnLine('First rollout text.')].map((l) => JSON.stringify(l)).join('\n') + '\n',
      },
      second: {
        path: path.join(dir, 'rollout-2026-01-02T10-00-00-' + SHARED + '.jsonl'),
        body: [metaLine, turnLine('Second rollout text.')].map((l) => JSON.stringify(l)).join('\n') + '\n',
      },
    };
    for (const key of order) {
      fs.writeFileSync(files[key].path, files[key].body);
    }
    for (const key of order) {
      const t = mtimeFor(key);
      fs.utimesSync(files[key].path, t, t);
    }
    const r = await convindex.build(ctx, {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.duplicates, 1);
    return { ctx: ctx, files: files };
  }

  const run12 = await buildPair(['first', 'second'], (key) => (key === 'first' ? olderTime : newerTime));
  const run21 = await buildPair(['second', 'first'], (key) => (key === 'first' ? olderTime : newerTime));
  const owner12 = path.basename(readManifest(run12.ctx).sources['codex:' + SHARED].path);
  const owner21 = path.basename(readManifest(run21.ctx).sources['codex:' + SHARED].path);
  assert.strictEqual(owner12, owner21, 'same canonical owner regardless of write order');
  assert.strictEqual(
    owner12,
    'rollout-2026-01-02T10-00-00-' + SHARED + '.jsonl',
    'newer-mtime rollout wins regardless of write order',
  );

  // Exact same-mtime ties must still index both conversations cleanly with matching chunk counts.
  const sameTime = new Date('2026-01-02T12:00:00Z');
  const tied = await buildPair(['first', 'second'], () => sameTime);
  const manifest = readManifest(tied.ctx);
  const rows = Object.values(manifest.sources);
  assert.strictEqual(rows.length, 2, 'both same-mtime conversations are indexed');
  const tiedOwner = manifest.sources['codex:' + SHARED] && manifest.sources['codex:' + SHARED].path;
  assert.ok(
    tiedOwner === tied.files.first.path || tiedOwner === tied.files.second.path,
    'canonical owner must be one of the two colliding files',
  );
  for (const row of rows) {
    assert.strictEqual(chunkLineCount(tied.ctx, row.id), row.chunks, 'row ' + row.id + ' matches its chunk file');
  }
});

test('when an emptied source had an id that another source claims but fails to produce chunks for, the emptied source is still deleted and not resurrected', async function () {
  // Round 7 LOW 1:
  // If source A (file2) empties and its prev.id is canonicalId, and source B (file1) claims
  // canonicalId at line 1071 but fails to produce chunks (e.g. its only message is a tool-only
  // message with empty text so chunkConversation(conv) returns [] and continues without setting
  // next[canonicalId]), checking claimed.has(id) would wrongly drop canonicalId from pendingDeletes
  // and removedIds, causing writeMeta to resurrect the stale row from disk. Only next[id] must be checked.
  const ctx = ctxFor();
  const dir1 = path.join(ctx.home, '.claude', 'projects', '-work-proj-a');
  const dir2 = path.join(ctx.home, '.claude', 'projects', '-work-proj-b');
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  const file1 = path.join(dir1, 'shared-id.jsonl');
  const file2 = path.join(dir2, 'shared-id.jsonl');
  const userTurn = (text) => ({ type: 'user', message: { role: 'user', content: text } });
  const toolOnlyTurn = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] },
  };
  const now = Date.now();
  fs.writeFileSync(file1, JSON.stringify(userTurn('First project transcript.')) + '\n');
  fs.writeFileSync(file2, JSON.stringify(userTurn('Second project transcript.')) + '\n');
  fs.utimesSync(file1, new Date(now - 20000), new Date(now - 20000));
  fs.utimesSync(file2, new Date(now - 10000), new Date(now - 10000));

  await convindex.build(ctx, {});
  const canonicalId = 'claude:local:shared-id';
  assert.strictEqual(
    readManifest(ctx).sources[canonicalId].path,
    file2,
    'file2 (newer mtime) initially owns canonicalId',
  );
  assert.strictEqual(fs.existsSync(convindex.chunkPath(ctx, canonicalId)), true);

  // Now file2 shrinks to 0 messages, while file1 has only a tool_use assistant message (non-empty
  // conv.messages because tools.length > 0, so it calls claimId(canonicalId, file1), but
  // chunkConversation(conv) returns [] because m.text is empty, so next[canonicalId] is not set).
  fs.writeFileSync(file2, '');
  fs.writeFileSync(file1, JSON.stringify(toolOnlyTurn) + '\n');
  fs.utimesSync(file2, new Date(now + 20000), new Date(now + 20000));
  fs.utimesSync(file1, new Date(now + 10000), new Date(now + 10000));

  const r = await convindex.build(ctx, { keepDeleted: false });
  assert.strictEqual(r.ok, true);
  const after = readManifest(ctx);
  assert.strictEqual(
    after.sources[canonicalId],
    undefined,
    'canonicalId must be removed from meta.json when the claiming source produces no chunks',
  );
  assert.strictEqual(
    fs.existsSync(convindex.chunkPath(ctx, canonicalId)),
    false,
    'stale chunk file for canonicalId must be deleted',
  );
  assert.strictEqual(
    fs.existsSync(convindex.tokenPath(ctx, canonicalId)),
    false,
    'stale token sidecar for canonicalId must be deleted',
  );
});

test('K2: status reports pendingChunks and pendingTokensEstimate and both drop as chunks are embedded', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'p1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'First ' + 'a'.repeat(1100) },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-01T10:01:00Z',
      message: { role: 'assistant', content: 'Answer ' + 'b'.repeat(1100) },
    },
  ]);
  writeClaude(ctx, 'p2', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Second ' + 'c'.repeat(200) },
    },
  ]);
  await convindex.build(ctx, {});

  const st0 = convindex.status(ctx);
  assert.strictEqual(st0.pendingSources, 2);
  assert.strictEqual(st0.pendingChunks, st0.stats.chunks);
  assert.ok(st0.pendingChunks >= 3);
  assert.ok(st0.pendingTokensEstimate > 0);

  // Embed only the newest conversation (p2, 1 chunk).
  const r1 = await convindex.build(ctx, { embed: true, maxEmbedSources: 1, post: stubPost({ dim: 8 }) });
  assert.strictEqual(r1.embedded, 1);
  const embeddedN = r1.embedding.chunks;
  assert.ok(embeddedN >= 1);

  const st1 = convindex.status(ctx);
  assert.strictEqual(st1.pendingSources, 1);
  assert.strictEqual(st1.pendingChunks, st0.pendingChunks - embeddedN);
  assert.ok(st1.pendingTokensEstimate > 0 && st1.pendingTokensEstimate < st0.pendingTokensEstimate);

  await convindex.build(ctx, { embed: true, post: stubPost({ dim: 8 }) });
  const st2 = convindex.status(ctx);
  assert.strictEqual(st2.pendingSources, 0);
  assert.strictEqual(st2.pendingChunks, 0);
  assert.strictEqual(st2.pendingTokensEstimate, 0);
});

test('K3: embed-batch caps request size and embed-pause-ms enforces inter-request pause on loopback server', async function () {
  const ctx = ctxFor();
  // Create 5 sessions x 8 chunks each = 40 chunks.
  for (let s = 0; s < 5; s++) {
    const turns = [];
    for (let t = 0; t < 8; t++) {
      turns.push({
        type: 'user',
        timestamp: '2026-10-0' + (s + 1) + 'T10:0' + t + ':00Z',
        message: { role: 'user', content: 'Session ' + s + ' turn ' + t + ' ' + 'x'.repeat(1200) },
      });
    }
    writeClaude(ctx, 'batch-sess-' + s, turns);
  }
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const at = Date.now();
      const parsed = JSON.parse(body);
      seen.push({ count: parsed.input.length, at: at });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => new Array(8).fill(0.25)) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const r = await new Promise((resolve, reject) => {
      const child = cp.spawn(
        process.execPath,
        [BIN, 'conv', 'index', '--embed', '--embed-pause-ms', '200', '--embed-batch', '4', '--json'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            HOME: ctx.home,
            USERPROFILE: ctx.home,
            XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
            KEYFLIP_CONFIG_DIR: ctx.configDir,
            APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
            CODEX_HOME: path.join(ctx.home, '.codex'),
            CLAUDE_CONFIG_DIR: path.join(ctx.home, '.claude'), // it wins over HOME
            KEYFLIP_EMBED_URL: 'http://127.0.0.1:' + port + '/api/embed',
            KEYFLIP_TEST_CLAUDE: 'stopped',
          }),
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d;
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ status: code, stdout: stdout, stderr: stderr }));
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.stats.chunks, 40);
    assert.strictEqual(seen.length, 10);
    for (let i = 0; i < seen.length; i++) {
      assert.ok(seen[i].count >= 1 && seen[i].count <= 4, 'batch size <= 4, got ' + seen[i].count);
      if (i > 0) {
        const gap = seen[i].at - seen[i - 1].at;
        assert.ok(gap >= 200, 'gap between requests must be >= 200 ms, got ' + gap + ' ms at index ' + i);
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('K4: max-embed embeds N newest sessions per run and status reports remaining', async function () {
  const ctx = ctxFor();
  for (let i = 0; i < 10; i++) {
    writeClaude(ctx, 'm-' + String(i).padStart(2, '0'), [
      {
        type: 'user',
        timestamp: '2026-10-' + String(i + 1).padStart(2, '0') + 'T10:00:00Z',
        message: { role: 'user', content: 'Session number ' + i },
      },
    ]);
  }
  await convindex.build(ctx, {});

  const r1 = await convindex.build(ctx, { embed: true, maxEmbedSources: 3, post: stubPost({ dim: 8 }) });
  assert.strictEqual(r1.embedded, 3);
  assert.strictEqual(r1.embedding.remainingSources, 7);
  const st1 = convindex.status(ctx);
  assert.strictEqual(st1.vectorSources, 3);
  assert.strictEqual(st1.pendingSources, 7);
  const m1 = readManifest(ctx).sources;
  assert.ok(m1['claude:local:m-09'].vec, 'newest session embedded first');
  assert.ok(m1['claude:local:m-08'].vec);
  assert.ok(m1['claude:local:m-07'].vec);
  assert.strictEqual(m1['claude:local:m-06'].vec, null);

  const r2 = await convindex.build(ctx, { embed: true, maxEmbedSources: 3, post: stubPost({ dim: 8 }) });
  assert.strictEqual(r2.embedded, 3);
  assert.strictEqual(r2.embedding.remainingSources, 4);
  const st2 = convindex.status(ctx);
  assert.strictEqual(st2.vectorSources, 6);
  assert.strictEqual(st2.pendingSources, 4);
  const m2 = readManifest(ctx).sources;
  assert.ok(m2['claude:local:m-06'].vec);
  assert.ok(m2['claude:local:m-05'].vec);
  assert.ok(m2['claude:local:m-04'].vec);
});

test('K7: old-format manifest rows and vectors are reused without recomputing embeddings', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'legacy-1', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Legacy chat one.' } },
  ]);
  writeClaude(ctx, 'legacy-2', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Legacy chat two.' } },
  ]);
  await convindex.build(ctx, { embed: true, post: stubPost({ dim: 8 }) });

  // Strip new metadata fields to simulate an index written by the previous release.
  const legacyMeta = readManifest(ctx);
  delete legacyMeta.candidateSources;
  delete legacyMeta.truncated;
  Object.values(legacyMeta.sources).forEach((s) => delete s.subId);
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(legacyMeta, null, 2));

  const counters = { calls: 0 };
  const rReuse = await convindex.build(ctx, { embed: true, post: stubPost(counters) });
  assert.strictEqual(rReuse.reused, 2);
  assert.strictEqual(rReuse.changed, 0);
  assert.strictEqual(rReuse.embedded, 0);
  assert.strictEqual(counters.calls, 0, 'existing vectors must not be recomputed');

  writeClaude(ctx, 'fresh-3', [
    { type: 'user', timestamp: '2026-10-03T10:00:00Z', message: { role: 'user', content: 'Brand new third chat.' } },
  ]);
  const countersNew = { calls: 0 };
  const rAdd = await convindex.build(ctx, { embed: true, post: stubPost(countersNew) });
  assert.strictEqual(rAdd.reused, 2);
  assert.strictEqual(rAdd.changed, 1);
  assert.strictEqual(rAdd.embedded, 1);
  assert.strictEqual(countersNew.calls, 1, 'only the newly added source is embedded');
});

test('K2 & K7: profanity filter masks stored chunks and embedded text while leaving source byte-identical', async function () {
  const ctx = ctxFor();
  const srcFile = writeClaude(ctx, 'prof-1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Bu siktir hatayı deployment sırasında nasıl çözeriz?' },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-01T10:01:00Z',
      message: { role: 'assistant', content: 'Logları kontrol edip rollback yapalım, sıkıntı yok.' },
    },
  ]);
  const rawBefore = fs.readFileSync(srcFile);

  const embeddedInputs = [];
  const capturePost = async function (url, body) {
    embeddedInputs.push(...body.input);
    return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
  };

  const r = await convindex.build(ctx, { embed: true, post: capturePost });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.profanityFilter, 'on');
  assert.strictEqual(r.profanityMasked, 1);

  const rawAfter = fs.readFileSync(srcFile);
  assert.strictEqual(Buffer.compare(rawBefore, rawAfter), 0, 'original transcript must remain byte-identical');

  const chunks = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:prof-1'));
  assert.strictEqual(chunks.length, 1);
  assert.ok(!/siktir/i.test(chunks[0].text), 'stored chunk must not contain profanity');
  assert.match(chunks[0].text, /Bu \[…\] hatayı/);
  assert.match(chunks[0].text, /sıkıntı yok/);

  assert.strictEqual(embeddedInputs.length, 1);
  assert.ok(!/siktir/i.test(embeddedInputs[0]), 'embedded input must be masked');
  assert.match(embeddedInputs[0], /\[…\]/);

  // K7: lexical search finds nothing for the masked word, while contextPack for a surrounding word shows […]
  const lexMasked = await convindex.search(ctx, 'siktir', { mode: 'lexical' });
  assert.strictEqual(lexMasked.hits.length, 0);

  const lexClean = await convindex.search(ctx, 'deployment', { mode: 'lexical' });
  assert.strictEqual(lexClean.hits.length, 1);
  const pack = convindex.contextPack(ctx, 'deployment', lexClean.hits);
  assert.match(pack, /\[…\]/);
  assert.ok(!/siktir/i.test(pack));
});

test('K3: with conv.profanityFilter off, chunks and embeddings keep raw unmasked text', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityFilter', 'off');
  writeClaude(ctx, 'prof-off', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Bu siktir hatayı incele.' },
    },
  ]);
  const embeddedInputs = [];
  const r = await convindex.build(ctx, {
    embed: true,
    post: async (url, body) => {
      embeddedInputs.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.25)) };
    },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.profanityFilter, 'off');
  assert.strictEqual(r.profanityMasked, 0);

  const chunks = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:prof-off'));
  assert.match(chunks[0].text, /siktir/);
  assert.ok(!chunks[0].text.includes('[…]'));
  assert.match(embeddedInputs[0], /siktir/);

  const st = convindex.status(ctx);
  assert.strictEqual(st.profanityFilter, 'off');
  assert.strictEqual(st.profanityMasked, 0);
});

test('K4, K6 & K8: profanitySig change and --rebuild-profanity re-embed only changed chunks and toggle off cleanly', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityFilter', 'off');

  writeClaude(ctx, 'clean-conv', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Sadece temiz bir konuşma, hiçbir küfür yok.' },
    },
  ]);
  writeClaude(ctx, 'mixed-conv', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Chunk zero clean turn ' + 'a'.repeat(1200) },
    },
    {
      type: 'user',
      timestamp: '2026-10-02T10:01:00Z',
      message: { role: 'user', content: 'Chunk one has siktir word ' + 'b'.repeat(1200) },
    },
    {
      type: 'user',
      timestamp: '2026-10-02T10:02:00Z',
      message: { role: 'user', content: 'Chunk two clean turn ' + 'c'.repeat(1200) },
    },
  ]);

  const initialInputs = [];
  await convindex.build(ctx, {
    embed: true,
    post: async (url, body) => {
      initialInputs.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.strictEqual(initialInputs.length, 4, '3 chunks in mixed-conv + 1 chunk in clean-conv');
  const unmaskedMixedChunks = convindex
    .readChunks(convindex.chunkPath(ctx, 'claude:local:mixed-conv'))
    .map((c) => c.text);

  // K6: enable filter and run incremental index --embed (signature mismatch triggers automatic re-chunk)
  config.set(ctx, 'conv.profanityFilter', 'on');
  const reembeddedInputs = [];
  const rOn = await convindex.build(ctx, {
    embed: true,
    post: async (url, body) => {
      reembeddedInputs.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.strictEqual(rOn.ok, true);
  assert.strictEqual(rOn.profanityFilter, 'on');
  assert.strictEqual(rOn.profanityMasked, 1);
  assert.strictEqual(reembeddedInputs.length, 1, 'only the single changed chunk is re-embedded');
  assert.strictEqual(rOn.embedding.reembeddedChunks, 1);
  assert.match(reembeddedInputs[0], /Chunk one has \[…\] word/);

  const stOn = convindex.status(ctx);
  assert.strictEqual(stOn.profanityFilter, 'on');
  assert.strictEqual(stOn.profanityMasked, 1);

  // Verify no chunk file under conv-index/chunks contains the listed profane word
  const chunksDir = path.join(convindex.dirOf(ctx), 'chunks');
  const allChunkText = fs
    .readdirSync(chunksDir)
    .map((f) => fs.readFileSync(path.join(chunksDir, f), 'utf8'))
    .join('\n');
  assert.ok(!/siktir/i.test(allChunkText), 'chunk files on disk must contain zero profanity');

  // K4: --rebuild-profanity when already masked embeds 0 chunks, and on legacy/unmasked meta embeds only changed chunk
  const noopInputs = [];
  const rNoop = await convindex.build(ctx, {
    embed: true,
    rebuildProfanity: true,
    post: async (url, body) => {
      noopInputs.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.strictEqual(rNoop.ok, true);
  assert.strictEqual(noopInputs.length, 0, 'already-masked chunks need no re-embedding');
  assert.strictEqual(rNoop.profanityMasked, 1);

  // K8: switching filter off re-chunks back to exact unmasked text
  config.set(ctx, 'conv.profanityFilter', 'off');
  const offInputs = [];
  const rOff = await convindex.build(ctx, {
    embed: true,
    post: async (url, body) => {
      offInputs.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.strictEqual(rOff.ok, true);
  assert.strictEqual(offInputs.length, 1, 'only the unmasked chunk re-embeds when turning filter off');
  const restoredChunks = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:mixed-conv')).map((c) => c.text);
  assert.deepStrictEqual(restoredChunks, unmaskedMixedChunks);
  assert.strictEqual(convindex.status(ctx).profanityFilter, 'off');
  assert.strictEqual(convindex.status(ctx).profanityMasked, 0);
});

// ---- keepDeleted: the index keeps a conversation after its source file is deleted -------------

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function rowWithoutGone(row) {
  const c = Object.assign({}, row);
  delete c.sourceGoneAt;
  return crypto.createHash('sha256').update(JSON.stringify(c)).digest('hex');
}
function seedThree(ctx) {
  const files = {};
  files.a = writeClaude(ctx, 'keep-a', [
    { type: 'user', message: { role: 'user', content: 'Alpha question about kubernetes rollout.' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Alpha answer: use a canary.' } },
  ]);
  files.b = writeClaude(ctx, 'keep-b', [
    { type: 'user', message: { role: 'user', content: 'Bravo question about zebrafish genomes.' } },
    { type: 'assistant', message: { role: 'assistant', content: 'Bravo answer: sequence it.' } },
  ]);
  files.c = writeClaude(ctx, 'keep-c', [
    { type: 'user', message: { role: 'user', content: 'Charlie question about sourdough.' } },
  ]);
  return files;
}

test('K1: a deleted source stays in the index byte-identical, is searchable, and shows from its chunks', async function () {
  const ctx = ctxFor();
  const files = seedThree(ctx);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });
  const id = 'claude:local:keep-b';
  const row0 = readManifest(ctx).sources[id];
  const before = {
    row: rowWithoutGone(row0),
    chunk: sha(convindex.chunkPath(ctx, id)),
    vec: sha(convindex.vectorPath(ctx, id)),
    tok: sha(convindex.tokenPath(ctx, id)),
  };
  fs.rmSync(files.b);
  const r = await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });
  assert.strictEqual(r.removed, 0);
  const row1 = readManifest(ctx).sources[id];
  assert.ok(row1, 'the row is kept');
  assert.ok(row1.sourceGoneAt, 'the first miss is recorded');
  assert.strictEqual(rowWithoutGone(row1), before.row);
  assert.strictEqual(sha(convindex.chunkPath(ctx, id)), before.chunk);
  assert.strictEqual(sha(convindex.vectorPath(ctx, id)), before.vec);
  assert.strictEqual(sha(convindex.tokenPath(ctx, id)), before.tok);
  // A second full build keeps the first timestamp.
  await convindex.build(ctx, {});
  assert.strictEqual(readManifest(ctx).sources[id].sourceGoneAt, row1.sourceGoneAt);

  const hits = convindex.lexical(ctx, 'zebrafish', {});
  assert.ok(JSON.stringify(hits).includes(id), 'search finds it');
  assert.ok(!JSON.stringify(hits).includes('sourceGoneAt'));
  const cat = convindex.catalog(ctx, {});
  assert.ok(cat.conversations.some((c) => c.id === id));
  assert.ok(!JSON.stringify(cat).includes('sourceGoneAt'), 'no label in the catalog');
  assert.ok(!JSON.stringify(convindex.status(ctx)).includes('sourceGoneAt'));

  const conv = convindex.loadFromIndex(ctx, id);
  assert.strictEqual(conv.fromIndex, true);
  assert.strictEqual(conv.app, 'claude');
  assert.deepStrictEqual(
    conv.messages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.match(conv.messages[0].text, /zebrafish genomes/);
  assert.match(conv.messages[1].text, /sequence it/);
});

test('K2: a restored source is re-parsed, not duplicated, and sourceGoneAt is cleared', async function () {
  const ctx = ctxFor();
  const files = seedThree(ctx);
  await convindex.build(ctx, {});
  const body = fs.readFileSync(files.b, 'utf8');
  fs.rmSync(files.b);
  await convindex.build(ctx, {});
  assert.ok(readManifest(ctx).sources['claude:local:keep-b'].sourceGoneAt);
  fs.writeFileSync(files.b, body);
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.removed, 0);
  const m = readManifest(ctx);
  assert.strictEqual(Object.keys(m.sources).length, 3, 'no duplicate row');
  assert.strictEqual(m.sources['claude:local:keep-b'].sourceGoneAt, undefined);
});

test('K3: with keepDeleted off a vanished source is removed; rows already marked gone stay', async function () {
  const ctx = ctxFor();
  const files = seedThree(ctx);
  await convindex.build(ctx, {});
  fs.rmSync(files.a);
  await convindex.build(ctx, {}); // kept (default on), marked gone
  fs.rmSync(files.b);
  const r = await convindex.build(ctx, { keepDeleted: false });
  assert.strictEqual(r.removed, 1);
  const m = readManifest(ctx);
  assert.strictEqual(m.sources['claude:local:keep-b'], undefined);
  assert.ok(m.sources['claude:local:keep-a'], 'a source that went missing before the switch stays');
  assert.strictEqual(fs.existsSync(convindex.chunkPath(ctx, 'claude:local:keep-b')), false);
});

test('K3b: the config key conv.keepDeleted is read, defaults on, and accepts on/off', async function () {
  const ctx = ctxFor();
  assert.strictEqual(config.get(ctx, 'conv.keepDeleted'), true);
  const files = seedThree(ctx);
  await convindex.build(ctx, {});
  config.set(ctx, 'conv.keepDeleted', 'off');
  assert.strictEqual(config.get(ctx, 'conv.keepDeleted'), false);
  fs.rmSync(files.c);
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.removed, 1);
});

test('K4: forget without confirm changes nothing; with confirm removes index files and leaves the source', async function () {
  const ctx = ctxFor();
  const files = seedThree(ctx);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });
  const id = 'claude:local:keep-a';
  const plan = convindex.forget(ctx, id, {});
  assert.strictEqual(plan.removed, false);
  assert.ok(plan.files.length >= 3);
  assert.ok(readManifest(ctx).sources[id]);
  assert.ok(fs.existsSync(convindex.chunkPath(ctx, id)));
  const done = convindex.forget(ctx, id, { confirm: true });
  assert.strictEqual(done.removed, true);
  assert.strictEqual(readManifest(ctx).sources[id], undefined);
  [convindex.chunkPath(ctx, id), convindex.vectorPath(ctx, id), convindex.tokenPath(ctx, id)].forEach((f) =>
    assert.strictEqual(fs.existsSync(f), false, f),
  );
  assert.ok(fs.existsSync(files.a), 'the source file is untouched');
  assert.strictEqual(readManifest(ctx).stats.sources, 2);
  assert.throws(() => convindex.forget(ctx, 'nope-nothing', { confirm: true }), /no conversation/);
});

test('K5: a re-embed with a different model re-embeds a gone source from its stored chunks', async function () {
  const ctx = ctxFor();
  const files = seedThree(ctx);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });
  const id = 'claude:local:keep-b';
  fs.rmSync(files.b);
  await convindex.build(ctx, { embed: true, model: 'bge-m3', post: stubPost({ dim: 8 }) });
  const oldSpace = readManifest(ctx).sources[id].vec.space;
  const seen = [];
  const post = async function (_u, body) {
    seen.push(...body.input);
    return { model: body.model, embeddings: body.input.map(() => Array(12).fill(0.25)) };
  };
  const r = await convindex.build(ctx, { embed: true, model: 'nomic-embed-text', post: post });
  assert.strictEqual(r.ok, true);
  const row = readManifest(ctx).sources[id];
  assert.ok(row.sourceGoneAt);
  assert.strictEqual(row.vec && row.vec.space, oldSpace, 'legacy vectors remain intact');
  const nomicSp = convindex.readSpaceVec(ctx, convindex.buildSpaceOf(ctx, { model: 'nomic-embed-text' }).hash);
  assert.ok(nomicSp && nomicSp.rows[id] && nomicSp.rows[id].dim === 12, 'vectors written into new model space');
  assert.ok(
    seen.some((t) => /zebrafish/.test(t)),
    'embedded from the stored chunk text',
  );
});

test('K6: filtered and truncated builds delete nothing', async function () {
  const ctx = ctxFor();
  const files = seedThree(ctx);
  await convindex.build(ctx, {});
  fs.rmSync(files.b);
  const r = await convindex.build(ctx, { apps: ['codex'], keepDeleted: false });
  assert.strictEqual(r.removed, 0);
  const m = readManifest(ctx);
  assert.ok(m.sources['claude:local:keep-b']);
  assert.strictEqual(m.sources['claude:local:keep-b'].sourceGoneAt, undefined, 'a filtered build does not even mark');
  const r2 = await convindex.build(ctx, { limitSources: 1, keepDeleted: false });
  assert.strictEqual(r2.removed, 0);
  assert.ok(readManifest(ctx).sources['claude:local:keep-b']);
});

// ---- Stage-2 profanity model tests (K2, K6, K7, K8) ----------------------------------------

test('K2 & K8: convindex.build runs stage-2 classifier pre-pass, tracks extra count, and respects profanityFilter=false', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small');
  config.set(ctx, 'conv.profanityThreshold', '0.8');

  const srcFile = writeClaude(ctx, 'stage2-conv', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: {
        role: 'user',
        content: 'Merhaba, bugün sıkıntı yok. Sen tam bir beceriksizsin!',
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-01T10:01:00Z',
      message: { role: 'assistant', content: 'Logları inceleyelim.' },
    },
  ]);
  const rawBefore = fs.readFileSync(srcFile);

  let clfCalls = 0;
  const fakeClassifier = async (texts) => {
    clfCalls++;
    return texts.map((t) => ({ score: t.includes('beceriksizsin') ? 0.91 : 0.05 }));
  };

  const embedded = [];
  const r = await convindex.build(ctx, {
    embed: true,
    profanityClassifier: fakeClassifier,
    post: async (_u, body) => {
      embedded.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });

  assert.strictEqual(r.ok, true);
  assert.ok(clfCalls >= 1);
  assert.strictEqual(r.profanityFilter, 'on');
  assert.strictEqual(r.profanityModel, 'Horizon-Labs/multilingual-toxicity-small');
  assert.strictEqual(r.profanityMasked, 1);
  assert.strictEqual(r.profanityModelMasked, 1);
  assert.strictEqual(Buffer.compare(rawBefore, fs.readFileSync(srcFile)), 0);

  const chunks = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:stage2-conv'));
  assert.strictEqual(chunks.length, 1);
  assert.ok(!/beceriksizsin/i.test(chunks[0].text));
  assert.match(chunks[0].text, /sıkıntı yok\. \[…\]/);
  assert.ok(!/beceriksizsin/i.test(embedded[0]));

  const st = convindex.status(ctx);
  assert.strictEqual(st.profanityModel, 'Horizon-Labs/multilingual-toxicity-small');
  assert.strictEqual(st.profanityModelMasked, 1);
  assert.strictEqual(st.profanityMasked, 1);

  // Turning conv.profanityFilter off disables stage-2 classifier as well
  config.set(ctx, 'conv.profanityFilter', 'off');
  let offCalls = 0;
  const rOff = await convindex.build(ctx, {
    profanityClassifier: async (texts) => {
      offCalls++;
      return texts.map(() => ({ score: 0.99 }));
    },
  });
  assert.strictEqual(offCalls, 0);
  assert.strictEqual(rOff.profanityFilter, 'off');
  assert.strictEqual(rOff.profanityModel, 'off');
  assert.strictEqual(rOff.profanityModelMasked, 0);
  const stOff = convindex.status(ctx);
  assert.strictEqual(stOff.profanityModel, 'off');
  assert.strictEqual(stOff.profanityModelMasked, 0);
});

test('K6: missing configured profanity model warns once, falls back to word list, and recovers on later build', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small');
  writeClaude(ctx, 'fallback-conv', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Bu siktir hatayı düzelt. Sen tam bir beceriksizsin!' },
    },
  ]);

  const r1 = await convindex.build(ctx, {});
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.profanityModel, 'off');
  assert.strictEqual(r1.profanityMasked, 1);
  assert.strictEqual(r1.profanityModelMasked, 0);
  assert.strictEqual(r1.warnings.length, 1);
  assert.match(r1.warnings[0].error, /multilingual-toxicity-small/);

  const chunks1 = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:fallback-conv'));
  assert.ok(!/siktir/i.test(chunks1[0].text), 'word list still masked');
  assert.match(chunks1[0].text, /beceriksizsin/, 'unmasked sentence kept until model works');

  // Now provide working classifier -> signature differs from fallback, so it re-masks automatically
  const r2 = await convindex.build(ctx, {
    profanityClassifier: async (texts) => texts.map((t) => ({ score: t.includes('beceriksizsin') ? 0.9 : 0.05 })),
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.profanityModel, 'Horizon-Labs/multilingual-toxicity-small');
  assert.strictEqual(r2.profanityModelMasked, 1);
  const chunks2 = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:fallback-conv'));
  assert.ok(!/beceriksizsin/i.test(chunks2[0].text));
});

test('K7: threshold change triggers --rebuild-profanity and keeps unchanged chunk hashes & embeddings', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small');
  config.set(ctx, 'conv.profanityThreshold', '0.8');

  writeClaude(ctx, 'thresh-conv', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Temiz ilk parça. ' + 'Uzun bağlam ' + 'a'.repeat(1200) },
    },
    {
      type: 'user',
      timestamp: '2026-10-02T10:01:00Z',
      message: { role: 'user', content: 'Sınırda ikinci parça. ' + 'Uzun bağlam ' + 'b'.repeat(1200) },
    },
    {
      type: 'user',
      timestamp: '2026-10-02T10:02:00Z',
      message: { role: 'user', content: 'Ağır üçüncü parça. ' + 'Uzun bağlam ' + 'c'.repeat(1200) },
    },
  ]);

  const fakeClassifier = async (texts) =>
    texts.map((t) => {
      if (t.includes('Ağır üçüncü parça.')) return { score: 0.92 };
      if (t.includes('Sınırda ikinci parça.')) return { score: 0.65 };
      return { score: 0.05 };
    });

  const initialEmbeds = [];
  const r1 = await convindex.build(ctx, {
    embed: true,
    profanityClassifier: fakeClassifier,
    post: async (_u, body) => {
      initialEmbeds.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.strictEqual(r1.profanityModelMasked, 1);
  assert.strictEqual(initialEmbeds.length, 3);
  const hashesBefore = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:thresh-conv')).map((c) => c.h);
  const sigBefore = readManifest(ctx).profanitySig;

  // Lower threshold from 0.8 -> 0.6 so chunk 1 crosses threshold, chunk 0 stays unchanged
  config.set(ctx, 'conv.profanityThreshold', '0.6');
  const reembedded = [];
  const r2 = await convindex.build(ctx, {
    embed: true,
    rebuildProfanity: true,
    profanityClassifier: fakeClassifier,
    post: async (_u, body) => {
      reembedded.push(...body.input);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });

  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.profanityModelMasked, 2);
  const hashesAfter = convindex.readChunks(convindex.chunkPath(ctx, 'claude:local:thresh-conv')).map((c) => c.h);
  assert.notStrictEqual(readManifest(ctx).profanitySig, sigBefore);
  assert.strictEqual(hashesAfter[0], hashesBefore[0], 'unchanged chunk 0 keeps exact hash');
  assert.notStrictEqual(hashesAfter[1], hashesBefore[1], 'newly masked chunk 1 hash changes');
  assert.strictEqual(hashesAfter[2], hashesBefore[2], 'already masked chunk 2 keeps exact hash');
  assert.strictEqual(reembedded.length, 1, 'only the single newly masked chunk is re-embedded');
  assert.match(reembedded[0], /^User: \[…\] Uzun bağlam b+/);
});

// ---- unified GPU embedding pause (FAB-3428) -------------------------------------------------

test('FAB-3428: embedPause/embedPaused manage both main and raw embed.pause files with thin raw wrappers', function () {
  const ctx = ctxFor();
  const mainFlag = convindex.embedPausePath(ctx);
  const rawFlag = convindex.rawEmbedPausePath(ctx);

  assert.strictEqual(mainFlag, path.join(convindex.dirOf(ctx), 'embed.pause'));
  assert.strictEqual(rawFlag, path.join(convindex.dirOf(convindex.rawCtx(ctx)), 'embed.pause'));
  assert.strictEqual(convindex.embedPaused(ctx), false);
  assert.strictEqual(convindex.rawEmbedPaused(ctx), false);

  const on1 = convindex.embedPause(ctx, true);
  assert.deepStrictEqual(on1, { paused: true, changed: true, files: [mainFlag, rawFlag] });
  assert.strictEqual(fs.existsSync(mainFlag), true);
  assert.strictEqual(fs.existsSync(rawFlag), true);
  assert.strictEqual(convindex.embedPaused(ctx), true);
  assert.strictEqual(convindex.rawEmbedPaused(ctx), true);

  const on2 = convindex.embedPause(ctx, true);
  assert.deepStrictEqual(on2, { paused: true, changed: false, files: [mainFlag, rawFlag] });

  // Deleting only the main flag leaves raw flag -> still paused; removing raw too -> unpaused.
  fs.rmSync(mainFlag);
  assert.strictEqual(convindex.embedPaused(ctx), true);
  assert.strictEqual(convindex.rawEmbedPaused(ctx), true);
  fs.rmSync(rawFlag);
  assert.strictEqual(convindex.embedPaused(ctx), false);
  assert.strictEqual(convindex.rawEmbedPaused(ctx), false);

  // Set both again and clear via embedPause(ctx, false).
  convindex.embedPause(ctx, true);
  const off1 = convindex.embedPause(ctx, false);
  assert.deepStrictEqual(off1, { paused: false, changed: true, files: [mainFlag, rawFlag] });
  assert.strictEqual(fs.existsSync(mainFlag), false);
  assert.strictEqual(fs.existsSync(rawFlag), false);
  assert.strictEqual(convindex.embedPaused(ctx), false);

  const off2 = convindex.embedPause(ctx, false);
  assert.deepStrictEqual(off2, { paused: false, changed: false, files: [mainFlag, rawFlag] });

  // rawEmbedPause acts as a thin wrapper toggling both files while keeping `{ paused, changed, file }`.
  const rawOn = convindex.rawEmbedPause(ctx, true);
  assert.strictEqual(rawOn.paused, true);
  assert.strictEqual(rawOn.changed, true);
  assert.strictEqual(rawOn.file, rawFlag);
  assert.strictEqual(fs.existsSync(mainFlag), true);
  assert.strictEqual(fs.existsSync(rawFlag), true);

  const rawOff = convindex.rawEmbedPause(ctx, false);
  assert.strictEqual(rawOff.paused, false);
  assert.strictEqual(rawOff.changed, true);
  assert.strictEqual(rawOff.file, rawFlag);
  assert.strictEqual(fs.existsSync(mainFlag), false);
  assert.strictEqual(fs.existsSync(rawFlag), false);
});

test('FAB-3428: pre-paused build skips embedding with zero requests while keeping lexical and raw indexes current', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'pause-pre-1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Pre-paused lexical indexing check alpha.' },
    },
  ]);
  writeClaude(ctx, 'pause-pre-2', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Pre-paused lexical indexing check beta.' },
    },
  ]);

  convindex.embedPause(ctx, true);
  const counters = { calls: 0 };
  const report = await convindex.build(ctx, { embed: true, post: stubPost(counters) });

  assert.strictEqual(report.ok, true);
  assert.strictEqual(report.stopped, undefined);
  assert.strictEqual(report.indexed, 2);
  assert.strictEqual(counters.calls, 0);
  assert.strictEqual(report.embedded, 0);
  assert.strictEqual(report.embedding.paused, true);
  assert.strictEqual(report.embedding.remainingSources, 2);
  assert.ok(report.raw && !report.raw.skipped, 'raw layer still runs while embedding is paused');

  const lex = convindex.lexical(ctx, 'alpha', { limit: 5 });
  assert.strictEqual(lex.hits.length, 1);

  assert.strictEqual(convindex.readScanState(ctx).lastRun.embedPaused, true);
  const st = convindex.status(ctx);
  assert.strictEqual(st.embedPaused, true);
  assert.strictEqual(st.scan.embedPaused, true);
});

test('FAB-3428: --background and detached worker honor embedPause without spawning or calling embedder', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'pause-bg-1', [
    {
      type: 'user',
      timestamp: '2026-10-05T10:00:00Z',
      message: { role: 'user', content: 'Background pause test conversation.' },
    },
  ]);

  convindex.embedPause(ctx, true);
  let spawnCalled = 0;
  const fakeSpawn = function () {
    spawnCalled++;
    return { pid: process.pid, unref: function () {} };
  };

  const bgReport = await convindex.build(ctx, {
    embed: true,
    background: true,
    model: 'bge-m3',
    spawn: fakeSpawn,
  });
  assert.strictEqual(bgReport.ok, true);
  assert.strictEqual(spawnCalled, 0, 'background worker is not spawned while paused');
  assert.strictEqual(bgReport.backgroundEmbed.started, false);
  assert.strictEqual(bgReport.backgroundEmbed.paused, true);
  assert.strictEqual(bgReport.embedding.paused, true);
  assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), false);
  assert.strictEqual(convindex.readScanState(ctx).lastRun.embedPaused, true);

  // Simulate a detached worker whose embed.lock was already reserved for process.pid before --pause ran.
  fs.mkdirSync(convindex.dirOf(ctx), { recursive: true });
  fs.writeFileSync(
    convindex.embedLockPath(ctx),
    JSON.stringify({
      pid: process.pid,
      token: 'tok',
      startedAt: new Date().toISOString(),
      model: 'bge-m3',
      space: 'x',
    }) + '\n',
  );
  const counters = { calls: 0 };
  const workerReport = await convindex.build(ctx, { embed: true, post: stubPost(counters) });
  assert.strictEqual(counters.calls, 0);
  assert.strictEqual(workerReport.ok, true);
  assert.strictEqual(workerReport.embedding.paused, true);
  assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), false, 'reserved lock released when paused');
});

test('FAB-3428: mid-phase pause stops between sources, commits finished vectors, and resumes remaining sources', async function () {
  const ctx = ctxFor();
  for (let i = 0; i < 3; i++) {
    writeClaude(ctx, 'mid-src-' + i, [
      {
        type: 'user',
        timestamp: '2026-10-0' + (i + 1) + 'T10:00:00Z',
        message: { role: 'user', content: 'Mid-phase source ' + i + ' payload.' },
      },
    ]);
  }

  let calls = 0;
  const r1 = await convindex.build(ctx, {
    embed: true,
    post: async function (_url, body) {
      calls++;
      if (calls === 1) convindex.embedPause(ctx, true);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });

  assert.strictEqual(calls, 1, 'no further requests after embedPause(true)');
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.stopped, undefined);
  assert.strictEqual(r1.embedding.paused, true);
  assert.strictEqual(r1.embedded, 1);
  assert.strictEqual(r1.embedding.remainingSources, 2);
  assert.strictEqual(convindex.readScanState(ctx).lastRun.embedPaused, true);

  const meta1 = readManifest(ctx);
  const vecRows1 = Object.keys(meta1.sources).filter((id) => meta1.sources[id].vec);
  assert.strictEqual(vecRows1.length, 1, 'finished source vector is committed');
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, vecRows1[0])), true);

  convindex.embedPause(ctx, false);
  const r2 = await convindex.build(ctx, {
    embed: true,
    post: async function (_url, body) {
      calls++;
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.strictEqual(r2.ok, true);
  assert.ok(!r2.embedding.paused);
  assert.strictEqual(r2.embedded, 2, 'only the remaining 2 sources are embedded');
  assert.strictEqual(calls, 3);
  const meta2 = readManifest(ctx);
  assert.strictEqual(Object.keys(meta2.sources).filter((id) => meta2.sources[id].vec).length, 3);
});

test('FAB-3428: mid-phase pause inside a multi-batch source stops before the next batch request', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'mid-batch-1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Batch zero ' + 'a'.repeat(1200) },
    },
    {
      type: 'user',
      timestamp: '2026-10-01T10:01:00Z',
      message: { role: 'user', content: 'Batch one ' + 'b'.repeat(1200) },
    },
    {
      type: 'user',
      timestamp: '2026-10-01T10:02:00Z',
      message: { role: 'user', content: 'Batch two ' + 'c'.repeat(1200) },
    },
  ]);

  let calls = 0;
  const r = await convindex.build(ctx, {
    embed: true,
    embedBatch: 1,
    post: async function (_url, body) {
      calls++;
      if (calls === 1) convindex.embedPause(ctx, true);
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });

  assert.strictEqual(calls, 1, 'stopped before batch 2 inside the same source');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stopped, undefined);
  assert.strictEqual(r.embedding.paused, true);
  assert.strictEqual(r.embedded, 0);
});

test('FAB-3522: embedOnly skips discover, embeds pending rows oldest-first, and stops at 0 remaining', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'old-1', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Oldest chat one.' } },
  ]);
  writeClaude(ctx, 'mid-2', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Middle chat two.' } },
  ]);
  writeClaude(ctx, 'new-3', [
    { type: 'user', timestamp: '2026-10-03T10:00:00Z', message: { role: 'user', content: 'Newest chat three.' } },
  ]);

  const lex = await convindex.build(ctx, { embed: false });
  assert.strictEqual(lex.indexed, 3);

  await assert.rejects(
    () => convindex.build(ctx, { embedOnly: true, embed: false }),
    /--embed-only cannot be combined with --no-embed/,
  );

  const seen = [];
  const fakePost = async function (_url, body) {
    seen.push(body.input[0]);
    return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
  };
  const failDiscover = function () {
    throw new Error('discover must not be called in embedOnly mode');
  };

  // Paused state stops embedOnly before any embed call and does not call discover.
  convindex.embedPause(ctx, true);
  const pausedRes = await convindex.build(ctx, {
    embedOnly: true,
    discover: failDiscover,
    post: fakePost,
  });
  assert.strictEqual(pausedRes.ok, true);
  assert.strictEqual(pausedRes.embedding.paused, true);
  assert.strictEqual(pausedRes.embedding.remainingSources, 3);
  assert.strictEqual(seen.length, 0);
  convindex.embedPause(ctx, false);

  const r1 = await convindex.build(ctx, {
    embedOnly: true,
    maxEmbedSources: 2,
    discover: failDiscover,
    post: fakePost,
  });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.embedOnly, true);
  assert.strictEqual(r1.embedded, 2);
  assert.strictEqual(r1.embedding.remainingSources, 1);
  assert.match(seen[0], /Oldest chat one/);
  assert.match(seen[1], /Middle chat two/);
  assert.strictEqual(fs.existsSync(convindex.embedRatePath(ctx)), true);

  const r2 = await convindex.build(ctx, {
    embedOnly: true,
    discover: failDiscover,
    post: fakePost,
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.embedded, 1);
  assert.strictEqual(r2.embedding.remainingSources, 0);
  assert.match(seen[2], /Newest chat three/);

  const callsBefore = seen.length;
  const r3 = await convindex.build(ctx, {
    embedOnly: true,
    discover: failDiscover,
    post: fakePost,
  });
  assert.strictEqual(r3.ok, true);
  assert.strictEqual(r3.embedded, 0);
  assert.strictEqual(r3.embedding.remainingSources, 0);
  assert.strictEqual(seen.length, callsBefore, 'nothing pending sends no embed requests');
});

test('FAB-3522: main build.lock skips concurrent run and takes over a stale lock from a dead pid', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'lock-chat', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Lock test chat.' } },
  ]);

  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const childExited = new Promise((resolve) => child.on('exit', resolve));
  const lockFile = convindex.buildLockPath(ctx);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const livePayload = JSON.stringify({
    pid: child.pid,
    startedAt: new Date().toISOString(), // after the last boot, or the lock counts as stale
    token: 'live-holder-token',
  });
  fs.writeFileSync(lockFile, livePayload + '\n');

  try {
    const busyRes = await convindex.build(ctx, {
      discover: function () {
        throw new Error('discover must not run while build.lock is held');
      },
    });
    assert.strictEqual(busyRes.ok, true);
    assert.strictEqual(busyRes.busy, true);
    assert.strictEqual(busyRes.busyPid, child.pid);
    assert.strictEqual(
      busyRes.message,
      'another conv index run is in progress (pid ' + child.pid + '); this one did nothing',
    );
    assert.strictEqual(fs.existsSync(lockFile), true, 'live build.lock is preserved');
  } finally {
    child.kill('SIGKILL');
    await childExited;
  }

  // Now child.pid is dead: the stale lock must be reclaimed and the build must run.
  const takenOver = await convindex.build(ctx, { embed: false });
  assert.strictEqual(takenOver.ok, true);
  assert.ok(!takenOver.busy);
  assert.strictEqual(takenOver.indexed, 1);
  assert.strictEqual(fs.existsSync(lockFile), false, 'build.lock is released on finish');
});

test('FAB-3522: status() computes rolling embedRate, embedEta, and caps embed-rate.jsonl size', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'rate-1', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Rate chat one.' } },
  ]);
  writeClaude(ctx, 'rate-2', [
    { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'Rate chat two.' } },
  ]);
  writeClaude(ctx, 'rate-3', [
    { type: 'user', timestamp: '2026-10-03T10:00:00Z', message: { role: 'user', content: 'Rate chat three.' } },
  ]);

  let now = Date.UTC(2026, 11, 10, 12, 0, 0);
  await convindex.build(ctx, {
    embed: true,
    maxEmbedSources: 1,
    clock: () => now,
    post: async function (_url, body) {
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });

  // 1 chunk embedded at t = 12:00, 2 chunks pending => rate = 1/hr, ETA = +2h.
  const st1 = convindex.status(ctx, { clock: () => now + 60000 });
  assert.strictEqual(st1.embedRate, 1);
  assert.strictEqual(st1.pendingChunks, 2);
  assert.strictEqual(st1.embedEta, new Date(now + 60000 + 2 * 3600000).toISOString());

  // Past the 60-minute window: rate drops to 0 and ETA becomes null.
  const stOld = convindex.status(ctx, { clock: () => now + 61 * 60000 });
  assert.strictEqual(stOld.embedRate, 0);
  assert.strictEqual(stOld.embedEta, null);

  // Compaction keeps embed-rate.jsonl capped at <= 64 KB even after thousands of lines.
  const rateFile = convindex.embedRatePath(ctx);
  const bigLines = [];
  for (let i = 0; i < 3000; i++) {
    bigLines.push(JSON.stringify({ t: now + i, n: 1 }));
  }
  fs.writeFileSync(rateFile, bigLines.join('\n') + '\n');
  assert.ok(fs.statSync(rateFile).size > 64 * 1024);
  await convindex.build(ctx, {
    embedOnly: true,
    maxEmbedSources: 1,
    clock: () => now + 3000,
    post: async function (_url, body) {
      return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
    },
  });
  assert.ok(fs.statSync(rateFile).size <= 64 * 1024, 'embed-rate.jsonl stays within 64 KB cap');
});

test('FAB-3522: a build.lock written before the last boot is stale even when its pid is alive again', function () {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const uptimeSec = 3600; // booted at 17:00
  const before = { pid: 4242, startedAt: '2026-12-10T14:00:00Z' };
  const after = { pid: 4242, startedAt: '2026-12-10T17:30:00Z' };
  assert.strictEqual(convindex._buildLockPredatesBoot(before, now, uptimeSec), true);
  assert.strictEqual(convindex._buildLockPredatesBoot(after, now, uptimeSec), false);
  assert.strictEqual(
    convindex._buildLockPredatesBoot({ pid: 1, startedAt: Date.parse('2026-12-10T14:00:00Z') }, now, uptimeSec),
    true,
  );
  assert.strictEqual(convindex._buildLockPredatesBoot({ pid: 1 }, now, uptimeSec), false, 'no time: keep');
  assert.strictEqual(convindex._buildLockPredatesBoot(before, now, 0), false, 'no uptime: keep');
});

test('FAB-3557: main-layer chunking masks secrets, keeps PII/git SHAs, and reports secretsMasked', async function () {
  const ctx = ctxFor();
  const fakeHf = 'hf' + '_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234567890';
  const fakeKs = 'ks' + '_' + 'AbCdEf1234567890GhIjKlMn';
  const sha40 = '1234567890abcdef' + '1234567890abcdef12345678';
  const email = 'dev.search@example.test';
  const phone = '+14155550199';
  const ipv4 = '10.20.30.40';

  writeClaude(ctx, 'secret-main', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:00Z',
      message: {
        role: 'user',
        content: 'Use ' + fakeHf + ' for commit ' + sha40 + ' and mail ' + email + ' or ' + phone + ' at ' + ipv4,
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:00:05Z',
      message: {
        role: 'assistant',
        content: 'Configured ' + fakeKs + ' safely.',
      },
    },
  ]);

  const chunks = convindex.chunkConversation({
    messages: [
      { role: 'user', machine: true, text: 'STDOUT secret ' + fakeHf + ' git ' + sha40 },
      { role: 'assistant', text: 'OK' },
    ],
  });
  assert.strictEqual(chunks.secretsMasked, 1);
  assert.ok(!chunks[0].text.includes(fakeHf));
  assert.ok(chunks[0].text.includes('[REDACTED:secret]'));
  assert.ok(chunks[0].text.includes(sha40));

  const r = await convindex.build(ctx, { embed: false });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.secretsMasked, 2);

  const meta = convindex.readMeta(ctx);
  const row = meta.sources['claude:local:secret-main'];
  assert.ok(row);
  assert.ok(!String(row.title).includes(fakeHf), 'title in meta must not leak secret');
  const rawChunkFile = fs.readFileSync(convindex.chunkPath(ctx, row.id), 'utf8');
  assert.ok(!rawChunkFile.includes(fakeHf));
  assert.ok(!rawChunkFile.includes(fakeKs));
  assert.ok(rawChunkFile.includes('[REDACTED:secret]'));
  assert.ok(rawChunkFile.includes(sha40));
  assert.ok(rawChunkFile.includes(email));
  assert.ok(rawChunkFile.includes(phone));
  assert.ok(rawChunkFile.includes(ipv4));

  assert.strictEqual((await convindex.search(ctx, fakeHf, { mode: 'lexical' })).hits.length, 0);
  assert.strictEqual((await convindex.search(ctx, sha40, { mode: 'lexical' })).hits.length, 1);
  assert.strictEqual((await convindex.search(ctx, email, { mode: 'lexical' })).hits.length, 1);
});

test('FAB-3557: rescrub re-masks main + raw chunks, updates meta/sidecars, drops & re-embeds vectors, and keeps clean reuse', async function () {
  const ctx = ctxFor();
  const fakeMain = 'hf' + '_' + 'PlantMainToken1234567890AbCdEfGhIj';
  const fakeRaw = 'sgp' + '_' + 'a1b2c3d4e5f60718_0123456789abcdef0123456789abcdef01234567';
  const mainPlaceholder = 'MAIN_PLANT_TOKEN_SLOT_UNMASKED';
  const rawPlaceholder = 'RAW_PLANT_TOKEN_SLOT_UNMASKED';

  writeClaude(ctx, 'clean-conv', [
    { type: 'user', timestamp: '2026-12-01T09:00:00Z', message: { role: 'user', content: 'Clean alpha topic.' } },
    { type: 'assistant', timestamp: '2026-12-01T09:00:02Z', message: { role: 'assistant', content: 'Clean answer.' } },
  ]);
  writeClaude(ctx, 'dirty-conv', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:00Z',
      message: { role: 'user', content: 'Deploy zenithproject with ' + mainPlaceholder },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:00:02Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running command now.' },
          { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'echo ' + rawPlaceholder } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:03Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'done ' + rawPlaceholder }],
      },
    },
  ]);

  const seenEmbed = [];
  const fakePost = async function (_url, body) {
    for (const t of body.input) seenEmbed.push(t);
    return { model: body.model, embeddings: body.input.map(() => [0.5, 0.25, 0.125, 0.75]) };
  };
  const built = await convindex.build(ctx, { embed: true, post: fakePost });
  assert.strictEqual(built.ok, true);
  assert.strictEqual(built.embedded, 2);
  const rawEmb = await convindex.embedRaw(ctx, { duty: 100, embedPauseMs: 0, post: fakePost });
  assert.strictEqual(rawEmb.ok, true);
  assert.ok(rawEmb.embeddedChunks >= 1);

  // Simulate an older index that already had unmasked tokens stored in main & raw chunks.
  const dirtyId = 'claude:local:dirty-conv';
  const cleanId = 'claude:local:clean-conv';
  const rctx = convindex.rawCtx(ctx);
  const patchChunkFile = (layerCtx, id, from, to) => {
    const file = convindex.chunkPath(layerCtx, id);
    const updated = fs.readFileSync(file, 'utf8').split(from).join(to);
    fs.writeFileSync(file, updated, { mode: 0o600 });
    const rows = convindex.readChunks(file);
    const m = convindex.readMeta(layerCtx);
    m.sources[id].chunkBytes = fs.statSync(file).size;
    if (m.sources[id].chunkHashes) m.sources[id].chunkHashes = rows.map((c) => c.h);
    if (m.sources[id].hash && String(m.sources[id].hash).startsWith('raw:')) {
      m.sources[id].hash = 'raw:' + rows.length + ':' + m.sources[id].chunkBytes;
    }
    fs.writeFileSync(convindex.metaPath(layerCtx), JSON.stringify(m, null, 2) + '\n', { mode: 0o600 });
  };
  patchChunkFile(ctx, dirtyId, mainPlaceholder, fakeMain);
  patchChunkFile(rctx, dirtyId, rawPlaceholder, fakeRaw);

  const cleanMainChunkBefore = fs.readFileSync(convindex.chunkPath(ctx, cleanId), 'utf8');
  const cleanVecBefore = fs.statSync(convindex.vectorPath(ctx, cleanId)).mtimeMs;

  // 1. Dry-run: counts only, no leaks, nothing modified on disk.
  const dry = await convindex.rescrub(ctx, { dryRun: true });
  assert.strictEqual(dry.ok, true);
  assert.strictEqual(dry.dryRun, true);
  assert.strictEqual(dry.filesScanned, 3);
  assert.strictEqual(dry.filesChanged, 2);
  assert.ok(dry.valuesMasked >= 2);
  assert.ok(dry.vectorsDropped >= 2);
  assert.strictEqual(dry.byLabel['huggingface-access-token'], 1);
  assert.ok(dry.byLabel['sourcegraph-access-token'] >= 1);
  assert.strictEqual(JSON.stringify(dry).includes(fakeMain), false);
  assert.strictEqual(JSON.stringify(dry).includes(fakeRaw), false);
  assert.strictEqual(JSON.stringify(dry).includes('zenithproject'), false);
  assert.ok(fs.readFileSync(convindex.chunkPath(ctx, dirtyId), 'utf8').includes(fakeMain));

  // 2. Real rescrub: masks both layers, rebuilds sidecars, updates meta, drops vectors of changed source only.
  const res = await convindex.rescrub(ctx, {});
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.filesChanged, 2);
  assert.ok(res.vectorsDropped >= 2);
  assert.strictEqual(fs.readFileSync(convindex.chunkPath(ctx, cleanId), 'utf8'), cleanMainChunkBefore);
  assert.strictEqual(fs.statSync(convindex.vectorPath(ctx, cleanId)).mtimeMs, cleanVecBefore);
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, dirtyId)), false);
  assert.strictEqual(fs.existsSync(convindex.rawVectorPath(rctx, dirtyId)), false);

  const mainFileAfter = fs.readFileSync(convindex.chunkPath(ctx, dirtyId), 'utf8');
  const rawFileAfter = fs.readFileSync(convindex.chunkPath(rctx, dirtyId), 'utf8');
  assert.ok(!mainFileAfter.includes(fakeMain));
  assert.ok(!rawFileAfter.includes(fakeRaw));
  assert.strictEqual(fs.statSync(convindex.chunkPath(ctx, dirtyId)).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(convindex.chunkPath(rctx, dirtyId)).mode & 0o777, 0o600);

  const mainMetaAfter = convindex.readMeta(ctx);
  const rawMetaAfter = convindex.readMeta(rctx);
  assert.strictEqual(mainMetaAfter.sources[dirtyId].vec, null);
  assert.strictEqual(mainMetaAfter.sources[dirtyId].chunkBytes, fs.statSync(convindex.chunkPath(ctx, dirtyId)).size);
  assert.strictEqual(rawMetaAfter.sources[dirtyId].vec, undefined);
  assert.strictEqual(rawMetaAfter.sources[dirtyId].chunkBytes, fs.statSync(convindex.chunkPath(rctx, dirtyId)).size);
  assert.strictEqual(rawMetaAfter.sources[dirtyId].tokBytes, fs.statSync(convindex.tokenPath(rctx, dirtyId)).size);

  // 3. Subsequent normal build must reuse both main and raw rows cleanly without truncating or rechunking.
  const nextBuild = await convindex.build(ctx, { embed: false });
  assert.strictEqual(nextBuild.ok, true);
  assert.strictEqual(nextBuild.reused, 2);
  assert.strictEqual(nextBuild.changed, 0);
  assert.strictEqual(nextBuild.rechunk, 0);
  assert.strictEqual(nextBuild.raw.parsed, 0);
  assert.ok(nextBuild.raw.reused >= 1);

  // 4. Next embed-only re-embeds only the changed source with masked text.
  seenEmbed.length = 0;
  const reEmbed = await convindex.build(ctx, { embedOnly: true, post: fakePost });
  assert.strictEqual(reEmbed.ok, true);
  assert.strictEqual(reEmbed.embedded, 1);
  assert.strictEqual(
    seenEmbed.some((t) => t.includes(fakeMain)),
    false,
  );
  assert.strictEqual(
    seenEmbed.some((t) => t.includes('[REDACTED:secret]')),
    true,
  );

  // 5. Search no longer finds the planted tokens, while normal terms still match.
  assert.strictEqual((await convindex.search(ctx, fakeMain, { mode: 'lexical' })).hits.length, 0);
  assert.strictEqual((await convindex.search(ctx, fakeRaw, { mode: 'lexical', raw: true })).hits.length, 0);
  assert.strictEqual((await convindex.search(ctx, 'zenithproject', { mode: 'lexical' })).hits.length, 1);

  // 6. Second rescrub is a no-op.
  const noop = await convindex.rescrub(ctx, {});
  assert.strictEqual(noop.ok, true);
  assert.strictEqual(noop.filesChanged, 0);
  assert.strictEqual(noop.valuesMasked, 0);
  assert.strictEqual(noop.vectorsDropped, 0);
});

test('FAB-3557: rescrub honors build.lock and resumes after a mid-run stop', async function () {
  const ctx = ctxFor();
  const fakeA = 'hf' + '_' + 'StopFirstToken1234567890AbCdEfGh';
  const fakeB = 'hf' + '_' + 'StopSecondToken1234567890AbCdEfG';
  writeClaude(ctx, 'stop-a', [
    { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'first STOP_SLOT_A' } },
  ]);
  writeClaude(ctx, 'stop-b', [
    { type: 'user', timestamp: '2026-12-01T10:01:00Z', message: { role: 'user', content: 'second STOP_SLOT_B' } },
  ]);
  await convindex.build(ctx, { embed: false });
  for (const [id, slot, tok] of [
    ['claude:local:stop-a', 'STOP_SLOT_A', fakeA],
    ['claude:local:stop-b', 'STOP_SLOT_B', fakeB],
  ]) {
    const f = convindex.chunkPath(ctx, id);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(slot, tok), { mode: 0o600 });
  }

  // build.lock held -> busy
  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const childExited = new Promise((resolve) => child.on('exit', resolve));
  const lockFile = convindex.buildLockPath(ctx);
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString(), token: 'rescrub-lock-test' }) + '\n',
  );
  try {
    const busy = await convindex.rescrub(ctx, {});
    assert.strictEqual(busy.busy, true);
    assert.match(busy.message, /another conv index run is in progress/);
  } finally {
    child.kill('SIGKILL');
    await childExited;
  }

  // Stop after 1st file is checked via signalled()
  let checks = 0;
  const partial = await convindex.rescrub(ctx, {
    signalled: function () {
      checks++;
      return checks >= 2 ? 'SIGTERM' : null;
    },
  });
  assert.strictEqual(partial.ok, true);
  assert.ok(partial.stopped && partial.stopped.reason === 'signal');
  assert.strictEqual(partial.filesChanged, 1);
  assert.ok(convindex.status(ctx).rescrub && convindex.status(ctx).rescrub.status === 'partial');

  // Re-run finishes the remaining file and clears the partial status.
  const finished = await convindex.rescrub(ctx, {});
  assert.strictEqual(finished.ok, true);
  assert.strictEqual(finished.stopped, null);
  assert.strictEqual(finished.filesChanged, 1);
  assert.strictEqual(convindex.status(ctx).rescrub, null);
});

function seedDirtyLayerFiles(layerCtx, opts) {
  const isRaw = !!opts.isRaw;
  const count = opts.count;
  const prefix = opts.prefix || 'src';
  const indexDir = convindex.dirOf(layerCtx);
  fs.mkdirSync(path.join(indexDir, 'chunks'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(indexDir, 'tokens'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(indexDir, 'vectors'), { recursive: true, mode: 0o700 });
  const sources = Object.create(null);
  const ids = [];
  const secrets = [];
  for (let i = 0; i < count; i++) {
    const id = 'claude:local:' + prefix + '-' + String(i).padStart(4, '0');
    const tok = 'hf' + '_' + 'BatchTok' + String(i).padStart(4, '0') + 'AbCdEfGhIjKlMnOpQrStUv';
    const text = 'Chunk ' + i + ' carries ' + tok + ' keepword' + i;
    const h = crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
    const chunkLine = JSON.stringify({ i: 0, ts: '2026-12-01T10:00:00Z', len: 5, h: h, text: text }) + '\n';
    const cPath = convindex.chunkPath(layerCtx, id);
    fs.writeFileSync(cPath, chunkLine, { mode: 0o600 });
    const tPath = convindex.tokenPath(layerCtx, id);
    const vPath = path.join(indexDir, 'tokens', convindex.keyOf(id) + '.voc');
    fs.writeFileSync(tPath, Buffer.alloc(16, 1), { mode: 0o600 });
    fs.writeFileSync(vPath, 'keepword' + i + '\n', { mode: 0o600 });
    const vecFile = isRaw ? convindex.rawVectorPath(layerCtx, id) : convindex.vectorPath(layerCtx, id);
    fs.writeFileSync(vecFile, Buffer.alloc(16, 2), { mode: 0o600 });
    const cBytes = Buffer.byteLength(chunkLine);
    sources[id] = isRaw
      ? {
          id: id,
          app: 'claude',
          chunks: 1,
          chunkBytes: cBytes,
          tokBytes: 16,
          bytes: cBytes,
          hash: 'raw:1:' + cBytes,
          redacted: 0,
          vec: { space: 'sp1', count: 1 },
        }
      : {
          id: id,
          app: 'claude',
          title: 'Clean title ' + i,
          chunks: 1,
          chunkBytes: cBytes,
          chunkHashes: [h],
          bytes: cBytes,
          vec: { space: 'sp1', count: 1 },
        };
    ids.push(id);
    secrets.push(tok);
  }
  const meta = {
    schemaVersion: convindex.SCHEMA_VERSION,
    builtAt: '2026-12-01T10:00:00Z',
    embedding: { space: 'sp1', model: 'test-model' },
    stats: { sources: count, chunks: count, messages: count, bytes: 0 },
    sources: sources,
  };
  fs.writeFileSync(convindex.metaPath(layerCtx), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
  return { ids: ids, secrets: secrets };
}

function assertLayerMatchesDisk(layerCtx, isRaw, ids) {
  const m = convindex.readMeta(layerCtx);
  assert.ok(m && m.sources);
  for (const id of ids) {
    const row = m.sources[id];
    assert.ok(row, 'missing meta row for ' + id);
    const cFile = convindex.chunkPath(layerCtx, id);
    assert.strictEqual(row.chunkBytes, fs.statSync(cFile).size, 'chunkBytes mismatch for ' + id);
    const parsed = convindex.readChunks(cFile);
    const expectedHashes = parsed.map((c) =>
      crypto.createHash('sha1').update(String(c.text)).digest('hex').slice(0, 16),
    );
    assert.deepStrictEqual(
      parsed.map((c) => c.h),
      expectedHashes,
      'chunk line hashes mismatch for ' + id,
    );
    if (!isRaw) {
      assert.deepStrictEqual(row.chunkHashes, expectedHashes, 'meta chunkHashes mismatch for ' + id);
    } else {
      assert.strictEqual(
        row.tokBytes,
        fs.statSync(convindex.tokenPath(layerCtx, id)).size,
        'raw tokBytes mismatch for ' + id,
      );
    }
  }
}

test('FAB-3557: rescrub batches meta.json writes across 450 changed files and respects byte cap', async function () {
  const ctx = ctxFor();
  const seeded = seedDirtyLayerFiles(ctx, { isRaw: false, count: 450, prefix: 'batch' });

  let metaWrites = 0;
  const res = await convindex.rescrub(ctx, {
    metaWriter: function (_file, _meta, doWrite) {
      metaWrites++;
      doWrite();
    },
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.filesScanned, 450);
  assert.strictEqual(res.filesChanged, 450);
  assert.strictEqual(res.valuesMasked, 450);
  assert.strictEqual(res.vectorsDropped, 450);
  assert.ok(metaWrites <= 4, 'expected <= 4 meta.json writes for 450 files, got ' + metaWrites);
  assert.strictEqual(metaWrites, 3, '200 + 200 + 50 => 3 batched meta.json writes');
  assertLayerMatchesDisk(ctx, false, seeded.ids);
  for (let i = 0; i < seeded.ids.length; i++) {
    assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, seeded.ids[i])), false);
    const body = fs.readFileSync(convindex.chunkPath(ctx, seeded.ids[i]), 'utf8');
    assert.strictEqual(body.includes(seeded.secrets[i]), false);
    assert.strictEqual(body.includes('[REDACTED:secret]'), true);
  }
  const state = JSON.parse(fs.readFileSync(convindex.rescrubStatePath(ctx), 'utf8'));
  assert.strictEqual(state.status, 'done');

  // Byte-cap early flush: small batchMaxBytes forces multiple flushes even when batchFiles is large.
  const ctxBytes = ctxFor();
  seedDirtyLayerFiles(ctxBytes, { isRaw: false, count: 6, prefix: 'bytecap' });
  let capWrites = 0;
  const capRes = await convindex.rescrub(ctxBytes, {
    batchFiles: 200,
    batchMaxBytes: 300,
    metaWriter: function (_file, _meta, doWrite) {
      capWrites++;
      doWrite();
    },
  });
  assert.strictEqual(capRes.ok, true);
  assert.strictEqual(capRes.filesChanged, 6);
  assert.ok(capWrites >= 3, 'byte cap must trigger early flushes, got ' + capWrites);
});

test('FAB-3557: rescrub stop after first flush keeps main + raw meta rows consistent and second run completes', async function () {
  // Case A: stop after first main-layer flush, with both main (5) and raw (5) dirty files.
  const ctx = ctxFor();
  const rctx = convindex.rawCtx(ctx);
  const mainSeed = seedDirtyLayerFiles(ctx, { isRaw: false, count: 5, prefix: 'mstop' });
  const rawSeed = seedDirtyLayerFiles(rctx, { isRaw: true, count: 5, prefix: 'rstop' });

  let mainWrites = 0;
  let stopNow = false;
  const partialMain = await convindex.rescrub(ctx, {
    batchFiles: 2,
    signalled: function () {
      return stopNow ? 'SIGTERM' : null;
    },
    metaWriter: function (_file, _meta, doWrite) {
      doWrite();
      mainWrites++;
      if (mainWrites === 1) stopNow = true;
    },
  });
  assert.strictEqual(partialMain.ok, true);
  assert.ok(partialMain.stopped && partialMain.stopped.reason === 'signal');
  assert.strictEqual(partialMain.filesChanged, 2);
  assert.strictEqual(convindex.status(ctx).rescrub.status, 'partial');
  assertLayerMatchesDisk(ctx, false, mainSeed.ids);
  assertLayerMatchesDisk(rctx, true, rawSeed.ids);
  // First 2 main files (in keyOf(id) filename order) masked & vectors dropped; remaining 3 untouched.
  const orderedMain = mainSeed.ids
    .map((id, idx) => ({ id: id, secret: mainSeed.secrets[idx], stem: convindex.keyOf(id) }))
    .sort((a, b) => (a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0));
  for (let i = 0; i < 2; i++) {
    assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, orderedMain[i].id)), false);
    assert.strictEqual(
      fs.readFileSync(convindex.chunkPath(ctx, orderedMain[i].id), 'utf8').includes(orderedMain[i].secret),
      false,
    );
  }
  for (let i = 2; i < 5; i++) {
    assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, orderedMain[i].id)), true);
    assert.strictEqual(
      fs.readFileSync(convindex.chunkPath(ctx, orderedMain[i].id), 'utf8').includes(orderedMain[i].secret),
      true,
    );
  }

  const finishedA = await convindex.rescrub(ctx, { batchFiles: 2 });
  assert.strictEqual(finishedA.ok, true);
  assert.strictEqual(finishedA.stopped, null);
  assert.strictEqual(finishedA.layers.main.filesChanged, 3);
  assert.strictEqual(finishedA.layers.raw.filesChanged, 5);
  assert.strictEqual(convindex.status(ctx).rescrub, null);
  assertLayerMatchesDisk(ctx, false, mainSeed.ids);
  assertLayerMatchesDisk(rctx, true, rawSeed.ids);

  // Case B: stop after first raw-layer flush verifies raw tokBytes/chunkBytes stay consistent.
  const ctxRawStop = ctxFor();
  const rctxRawStop = convindex.rawCtx(ctxRawStop);
  const rawOnlySeed = seedDirtyLayerFiles(rctxRawStop, { isRaw: true, count: 5, prefix: 'rawonly' });
  let rawWrites = 0;
  let stopRaw = false;
  const partialRaw = await convindex.rescrub(ctxRawStop, {
    batchFiles: 2,
    signalled: function () {
      return stopRaw ? 'SIGTERM' : null;
    },
    metaWriter: function (_file, _meta, doWrite) {
      doWrite();
      rawWrites++;
      if (rawWrites === 1) stopRaw = true;
    },
  });
  assert.strictEqual(partialRaw.ok, true);
  assert.ok(partialRaw.stopped && partialRaw.stopped.reason === 'signal');
  assert.strictEqual(partialRaw.layers.raw.filesChanged, 2);
  assert.strictEqual(convindex.status(ctxRawStop).rescrub.status, 'partial');
  assertLayerMatchesDisk(rctxRawStop, true, rawOnlySeed.ids);

  const finishedB = await convindex.rescrub(ctxRawStop, { batchFiles: 2 });
  assert.strictEqual(finishedB.ok, true);
  assert.strictEqual(finishedB.stopped, null);
  assert.strictEqual(finishedB.layers.raw.filesChanged, 3);
  assert.strictEqual(convindex.status(ctxRawStop).rescrub, null);
  assertLayerMatchesDisk(rctxRawStop, true, rawOnlySeed.ids);
});

test('FAB-3557: rescrub dry-run writes nothing across main and raw layers', async function () {
  const ctx = ctxFor();
  const rctx = convindex.rawCtx(ctx);
  const mainSeed = seedDirtyLayerFiles(ctx, { isRaw: false, count: 3, prefix: 'drym' });
  const rawSeed = seedDirtyLayerFiles(rctx, { isRaw: true, count: 2, prefix: 'dryr' });

  const mainMetaBefore = fs.readFileSync(convindex.metaPath(ctx), 'utf8');
  const rawMetaBefore = fs.readFileSync(convindex.metaPath(rctx), 'utf8');
  const mainChunkBefore = fs.readFileSync(convindex.chunkPath(ctx, mainSeed.ids[0]), 'utf8');
  const rawChunkBefore = fs.readFileSync(convindex.chunkPath(rctx, rawSeed.ids[0]), 'utf8');

  let metaWrites = 0;
  const dry = await convindex.rescrub(ctx, {
    dryRun: true,
    metaWriter: function (_file, _meta, doWrite) {
      metaWrites++;
      doWrite();
    },
  });
  assert.strictEqual(dry.ok, true);
  assert.strictEqual(dry.dryRun, true);
  assert.strictEqual(dry.filesChanged, 5);
  assert.strictEqual(dry.valuesMasked, 5);
  assert.strictEqual(dry.vectorsDropped, 5);
  assert.strictEqual(metaWrites, 0);
  assert.strictEqual(fs.existsSync(convindex.rescrubStatePath(ctx)), false);
  assert.strictEqual(fs.readFileSync(convindex.metaPath(ctx), 'utf8'), mainMetaBefore);
  assert.strictEqual(fs.readFileSync(convindex.metaPath(rctx), 'utf8'), rawMetaBefore);
  assert.strictEqual(fs.readFileSync(convindex.chunkPath(ctx, mainSeed.ids[0]), 'utf8'), mainChunkBefore);
  assert.strictEqual(fs.readFileSync(convindex.chunkPath(rctx, rawSeed.ids[0]), 'utf8'), rawChunkBefore);
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, mainSeed.ids[0])), true);
  assert.strictEqual(fs.existsSync(convindex.rawVectorPath(rctx, rawSeed.ids[0])), true);
});

function seedChunks(ctx, name, count) {
  const lines = [];
  for (let i = 0; i < count; i++) {
    lines.push({
      type: 'user',
      timestamp:
        '2026-12-10T10:' + String(Math.floor(i / 60)).padStart(2, '0') + ':' + String(i % 60).padStart(2, '0') + 'Z',
      message: {
        role: 'user',
        content: 'ChunkSeed ' + name + ' item ' + String(i).padStart(4, '0') + ' ' + 'q'.repeat(1200),
      },
    });
  }
  return writeClaude(ctx, name, lines);
}

function deterministicPost(dim, onBatch) {
  return async function (url, body) {
    if (onBatch) await onBatch(url, body);
    const embeddings = body.input.map((text) => {
      const digest = crypto.createHash('sha256').update(text).digest();
      const vec = new Array(dim);
      for (let d = 0; d < dim; d++) {
        vec[d] = Math.fround(((digest[d % digest.length] + d * 17) % 251) / 251);
      }
      return vec;
    });
    return { model: body.model, embeddings: embeddings };
  };
}

test('FAB-4935: a text pass that embeds nothing keeps the old vectors usable, so the next pass embeds only new chunks', async function () {
  let sent = 0;
  const post = deterministicPost(8, (_url, body) => {
    sent += body.input.length;
  });
  const vectorsOf = async function (count) {
    const ref = ctxFor();
    seedChunks(ref, 'grow', count);
    await convindex.build(ref, { embed: true, post: deterministicPost(8) });
    return fs.readFileSync(convindex.vectorPath(ref, Object.keys(readManifest(ref).sources)[0]));
  };
  const ctx = ctxFor();
  seedChunks(ctx, 'grow', 60);
  await convindex.build(ctx, { embed: true, post: post });
  const id = Object.keys(readManifest(ctx).sources)[0];
  const row = () => readManifest(ctx).sources[id];
  assert.strictEqual(sent, 60);

  // Two hourly passes while embedding is paused, each with new text.
  sent = 0;
  convindex.embedPause(ctx, true);
  for (const count of [62, 65]) {
    seedChunks(ctx, 'grow', count);
    const paused = await convindex.build(ctx, { embed: true, post: post });
    assert.strictEqual(paused.embedding.paused, true);
    assert.strictEqual(row().vec, null, 'the text has no current vectors yet');
  }
  convindex.embedPause(ctx, false);
  const resumed = await convindex.build(ctx, { embed: true, post: post });
  assert.strictEqual(sent, 5);
  assert.strictEqual(resumed.embedding.reembeddedChunks, 5);
  assert.strictEqual(row().oldVec, undefined, 'nothing is kept once the vectors are current');
  assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctx, id)), await vectorsOf(65)), 0);

  // A pass without --embed.
  sent = 0;
  seedChunks(ctx, 'grow', 66);
  await convindex.build(ctx, { post: post });
  const only = await convindex.build(ctx, { embed: true, embedOnly: true, post: post });
  assert.strictEqual(only.embedding.reembeddedChunks, 1);
  assert.strictEqual(sent, 1);

  // A vector file written after the kept hashes were (a run that died before it recorded the file).
  sent = 0;
  seedChunks(ctx, 'grow', 67);
  await convindex.build(ctx, { post: post });
  fs.utimesSync(convindex.vectorPath(ctx, id), 1_700_000_000, 1_700_000_000);
  await convindex.build(ctx, { embed: true, post: post });
  assert.strictEqual(sent, 67);
  assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctx, id)), await vectorsOf(67)), 0);
});

test('FAB-4935: a text pass during an embedding run does not lose the vectors that the run wrote', async function () {
  const reference = async function (count) {
    const ref = ctxFor();
    seedChunks(ref, 'race', count);
    await convindex.build(ref, { embed: true, post: deterministicPost(8) });
    return fs.readFileSync(convindex.vectorPath(ref, Object.keys(readManifest(ref).sources)[0]));
  };
  const grown = await reference(24);
  // `during`: the text grows while its own vectors are being made. `before`: it grows after they were made and before
  // the run records them, while the run is at the next conversation.
  for (const when of ['during', 'before']) {
    const ctx = ctxFor();
    seedChunks(ctx, 'race', 20);
    if (when === 'before') seedChunks(ctx, 'later', 30); // newer, so embedded second
    await convindex.build(ctx, {});
    const id = Object.keys(readManifest(ctx).sources).find((k) => k.includes('race'));
    let grew = false;
    let raceSent = 0;
    const post = deterministicPost(8, async (_url, body) => {
      raceSent += body.input.filter((t) => t.includes('ChunkSeed race')).length;
      const mine = body.input.some((t) => t.includes(when === 'during' ? 'ChunkSeed race' : 'ChunkSeed later'));
      if (grew || !mine) return;
      grew = true;
      seedChunks(ctx, 'race', 24);
      await convindex.build(ctx, { embed: false });
    });
    await convindex.build(ctx, { embed: true, embedOnly: true, post: post });
    assert.ok(grew && raceSent === 20, when + ': the first 20 were embedded, ' + raceSent);
    assert.strictEqual(readManifest(ctx).sources[id].chunks, 24, when);

    let sent = 0;
    const next = deterministicPost(8, (_url, body) => {
      sent += body.input.length;
    });
    await convindex.build(ctx, { embed: true, embedOnly: true, post: next });
    assert.strictEqual(sent, 4, when + ': only the new chunks');
    assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctx, id)), grown), 0, when);
  }
});

test('FAB-4935: vectors of text that was rewritten during their own embedding are not left on disk', async function () {
  const ctx = ctxFor();
  seedChunks(ctx, 'swap', 6);
  await convindex.build(ctx, {});
  const id = Object.keys(readManifest(ctx).sources)[0];
  let swapped = false;
  const post = deterministicPost(8, async () => {
    if (swapped) return;
    swapped = true;
    const file = convindex.chunkPath(ctx, id);
    const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
    rows[2] = Object.assign({}, rows[2], { text: 'masked', h: 'masked' });
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  });
  await convindex.build(ctx, { embed: true, embedOnly: true, post: post });
  assert.ok(swapped);
  assert.ok(!fs.existsSync(convindex.vectorPath(ctx, id)));
  assert.strictEqual(readManifest(ctx).sources[id].oldVec, undefined);
});

test('FAB-4935: a kept link that no longer describes the vector file is dropped from meta.json', async function () {
  for (const how of ['gone', 'rewritten']) {
    const ctx = ctxFor();
    seedChunks(ctx, 'dead', 6);
    await convindex.build(ctx, { embed: true, post: deterministicPost(8) });
    const id = Object.keys(readManifest(ctx).sources)[0];
    seedChunks(ctx, 'dead', 8);
    await convindex.build(ctx, {});
    assert.ok(readManifest(ctx).sources[id].oldVec, how + ': kept while the file is there');
    if (how === 'gone') fs.rmSync(convindex.vectorPath(ctx, id));
    else fs.utimesSync(convindex.vectorPath(ctx, id), 1_700_000_000, 1_700_000_000);
    seedChunks(ctx, 'other', 2);
    await convindex.build(ctx, {});
    assert.strictEqual(readManifest(ctx).sources[id].oldVec, undefined, how);
  }
});

test('FAB-5360: guard stop mid-source checkpoints 40/100 chunks, resume sends only 60 and matches uninterrupted vector file byte-for-byte (legacy + VL space)', async function () {
  // 1) Legacy space
  const refCtx = ctxFor();
  seedChunks(refCtx, 'big-leg', 100);
  const refBuild = await convindex.build(refCtx, {
    embed: true,
    embedBatch: 10,
    post: deterministicPost(8),
  });
  assert.strictEqual(refBuild.ok, true);
  assert.strictEqual(refBuild.embedded, 1);
  const refMeta = readManifest(refCtx);
  const legId = Object.keys(refMeta.sources)[0];
  assert.strictEqual(refMeta.sources[legId].chunks, 100);
  const refVecBytes = fs.readFileSync(convindex.vectorPath(refCtx, legId));

  const ctx = ctxFor();
  seedChunks(ctx, 'big-leg', 100);
  const legSpace = convindex.buildSpaceOf(ctx);
  let now = 1_700_000_000_000;
  let stopBatches = 0;
  const r1 = await convindex.build(ctx, {
    embed: true,
    embedBatch: 10,
    maxRunMinutes: 1,
    clock: () => now,
    post: deterministicPost(8, () => {
      stopBatches++;
      if (stopBatches === 4) now += 61_000;
    }),
  });
  assert.strictEqual(stopBatches, 4);
  assert.ok(r1.stopped && r1.stopped.reason === 'time');
  assert.strictEqual(r1.embedded, 0);
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, legId)), false);

  const pDir = convindex.spacePartialDir(ctx, legSpace.hash);
  const pVec = convindex.spacePartialVectorPath(ctx, legSpace.hash, legId);
  const pMeta = convindex.spacePartialMetaPath(ctx, legSpace.hash, legId);
  assert.strictEqual(fs.statSync(pDir).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(pVec).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(pMeta).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(pVec).size, 40 * 8 * 4);
  const pDoc = JSON.parse(fs.readFileSync(pMeta, 'utf8'));
  assert.strictEqual(pDoc.dim, 8);
  assert.strictEqual(pDoc.hashes.length, 40);
  assert.deepStrictEqual(pDoc.hashes, readManifest(ctx).sources[legId].chunkHashes.slice(0, 40));

  let resumeSent = 0;
  const r2 = await convindex.build(ctx, {
    embed: true,
    embedBatch: 10,
    post: deterministicPost(8, (_url, body) => {
      resumeSent += body.input.length;
    }),
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.embedded, 1);
  assert.strictEqual(resumeSent, 60);
  assert.strictEqual(r2.embedding.reembeddedChunks, 60);
  assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctx, legId)), refVecBytes), 0);
  assert.strictEqual(fs.existsSync(pVec), false);
  assert.strictEqual(fs.existsSync(pMeta), false);

  let thirdSent = 0;
  const r3 = await convindex.build(ctx, {
    embed: true,
    embedBatch: 10,
    post: deterministicPost(8, (_url, body) => {
      thirdSent += body.input.length;
    }),
  });
  assert.strictEqual(r3.ok, true);
  assert.strictEqual(r3.embedded, 0);
  assert.strictEqual(thirdSent, 0);

  // 2) Named VL space (non-legacy: build one legacy source first so VL uses spaces/<hash>/vectors/)
  const refVlCtx = ctxFor();
  writeClaude(refVlCtx, 'seed-leg', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Seed legacy space.' } },
  ]);
  await convindex.build(refVlCtx, { embed: true, post: deterministicPost(8) });
  config.set(refVlCtx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(refVlCtx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  config.set(refVlCtx, 'conv.embedDims', '32');
  seedChunks(refVlCtx, 'big-vl', 100);
  const refVl = await convindex.build(refVlCtx, {
    embed: true,
    embedBatch: 10,
    post: deterministicPost(32),
  });
  assert.strictEqual(refVl.ok, true);
  assert.strictEqual(refVl.embedding.isLegacy, false);
  const vlId = Object.keys(readManifest(refVlCtx).sources).find((k) => k.includes('big-vl'));
  const vlSpace = convindex.buildSpaceOf(refVlCtx);
  const refVlBytes = fs.readFileSync(convindex.spaceVectorPath(refVlCtx, vlSpace.hash, vlId, 'f32'));

  const vlCtx = ctxFor();
  writeClaude(vlCtx, 'seed-leg', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Seed legacy space.' } },
  ]);
  await convindex.build(vlCtx, { embed: true, post: deterministicPost(8) });
  config.set(vlCtx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(vlCtx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  config.set(vlCtx, 'conv.embedDims', '32');
  seedChunks(vlCtx, 'big-vl', 100);
  let vlNow = 1_700_000_000_000;
  let vlBatches = 0;
  const v1 = await convindex.build(vlCtx, {
    embed: true,
    embedBatch: 10,
    maxRunMinutes: 1,
    clock: () => vlNow,
    post: deterministicPost(32, (_url, body) => {
      if (body.input.some((t) => t.includes('ChunkSeed big-vl'))) {
        vlBatches++;
        if (vlBatches === 4) vlNow += 61_000;
      }
    }),
  });
  assert.ok(v1.stopped && v1.stopped.reason === 'time');
  assert.strictEqual(v1.embedding.isLegacy, false);
  assert.strictEqual(fs.existsSync(convindex.spaceVectorPath(vlCtx, vlSpace.hash, vlId, 'f32')), false);
  const vlPartialVec = convindex.spacePartialVectorPath(vlCtx, vlSpace.hash, vlId);
  const vlPartialMeta = convindex.spacePartialMetaPath(vlCtx, vlSpace.hash, vlId);
  assert.strictEqual(fs.statSync(vlPartialVec).size, 40 * 32 * 4);
  assert.strictEqual(JSON.parse(fs.readFileSync(vlPartialMeta, 'utf8')).hashes.length, 40);

  let vlResumeSent = 0;
  const v2 = await convindex.build(vlCtx, {
    embed: true,
    embedBatch: 10,
    post: deterministicPost(32, (_url, body) => {
      vlResumeSent += body.input.length;
    }),
  });
  assert.strictEqual(v2.ok, true);
  assert.strictEqual(v2.embedding.isLegacy, false);
  // seed-leg (1 chunk) + remaining 60 chunks of big-vl
  assert.strictEqual(vlResumeSent, 61);
  assert.strictEqual(
    Buffer.compare(fs.readFileSync(convindex.spaceVectorPath(vlCtx, vlSpace.hash, vlId, 'f32')), refVlBytes),
    0,
  );
  assert.strictEqual(fs.existsSync(vlPartialVec), false);
  assert.strictEqual(fs.existsSync(vlPartialMeta), false);
});

test('FAB-5360: batch failing 3 times at batch 6 keeps first 5 batches in partial and healthy resume sends only the rest', async function () {
  const refCtx = ctxFor();
  seedChunks(refCtx, 'fail-src', 100);
  await convindex.build(refCtx, { embed: true, embedBatch: 10, post: deterministicPost(8) });
  const id = Object.keys(readManifest(refCtx).sources)[0];
  const refBytes = fs.readFileSync(convindex.vectorPath(refCtx, id));

  const ctx = ctxFor();
  seedChunks(ctx, 'fail-src', 100);
  const space = convindex.buildSpaceOf(ctx);
  let calls = 0;
  const basePost = deterministicPost(8);
  const r1 = await convindex.build(ctx, {
    embed: true,
    embedBatch: 10,
    sleep: async () => {},
    post: async function (url, body) {
      calls++;
      if (calls >= 6) throw new Error('endpoint 503');
      return basePost(url, body);
    },
  });
  assert.strictEqual(calls, 8, '5 healthy batches + 3 failed attempts on batch 6');
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.embedding.errors, 1);
  assert.strictEqual(fs.existsSync(convindex.vectorPath(ctx, id)), false);

  const pVec = convindex.spacePartialVectorPath(ctx, space.hash, id);
  const pMeta = convindex.spacePartialMetaPath(ctx, space.hash, id);
  assert.strictEqual(fs.statSync(pVec).size, 50 * 8 * 4);
  assert.strictEqual(JSON.parse(fs.readFileSync(pMeta, 'utf8')).hashes.length, 50);

  let resumeSent = 0;
  const r2 = await convindex.build(ctx, {
    embed: true,
    embedBatch: 10,
    post: deterministicPost(8, (_url, body) => {
      resumeSent += body.input.length;
    }),
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.embedded, 1);
  assert.strictEqual(resumeSent, 50);
  assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctx, id)), refBytes), 0);
  assert.strictEqual(fs.existsSync(pVec), false);
  assert.strictEqual(fs.existsSync(pMeta), false);

  // Empty response from endpoint must fail (never treated as success) while keeping completed batches
  const emptyCtx = ctxFor();
  seedChunks(emptyCtx, 'empty-src', 30);
  const emptySpace = convindex.buildSpaceOf(emptyCtx);
  let emptyCalls = 0;
  const rEmpty = await convindex.build(emptyCtx, {
    embed: true,
    embedBatch: 10,
    sleep: async () => {},
    post: async function (url, body) {
      emptyCalls++;
      if (emptyCalls === 3) return { model: body.model, embeddings: [] };
      return basePost(url, body);
    },
  });
  const emptyId = Object.keys(readManifest(emptyCtx).sources)[0];
  assert.strictEqual(rEmpty.ok, false);
  assert.strictEqual(rEmpty.embedding.errors, 1);
  assert.strictEqual(
    fs.statSync(convindex.spacePartialVectorPath(emptyCtx, emptySpace.hash, emptyId)).size,
    20 * 8 * 4,
  );
});

test('FAB-5360: corrupt partial files (short, wrong dim with dims>0 and dims=0, bad JSON, orphan, extra bytes) are ignored and removed without throwing', async function () {
  async function runCorruptCase(label, configureCtx, corruptFn, expectedDim, expectedSent = 10) {
    const ctx = ctxFor();
    if (configureCtx) configureCtx(ctx);
    seedChunks(ctx, 'corrupt-' + label, 10);
    await convindex.build(ctx, { embed: false });
    const id = Object.keys(readManifest(ctx).sources)[0];
    const space = convindex.buildSpaceOf(ctx);
    const hashes = readManifest(ctx).sources[id].chunkHashes;
    const pDir = convindex.spacePartialDir(ctx, space.hash);
    const pVec = convindex.spacePartialVectorPath(ctx, space.hash, id);
    const pMeta = convindex.spacePartialMetaPath(ctx, space.hash, id);
    fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
    corruptFn(pVec, pMeta, hashes);

    let sent = 0;
    const res = await convindex.build(ctx, {
      embedOnly: true,
      embedBatch: 5,
      post: deterministicPost(expectedDim, (_url, body) => {
        sent += body.input.length;
      }),
    });
    assert.strictEqual(res.ok, true, label + ' completes without throwing');
    assert.strictEqual(sent, expectedSent, label + ' embeds chunks from scratch');
    assert.strictEqual(fs.existsSync(pVec), false, label + ' removes partial .f32');
    assert.strictEqual(fs.existsSync(pMeta), false, label + ' removes partial .json');
    const outFile = res.embedding.isLegacy
      ? convindex.vectorPath(ctx, id)
      : convindex.spaceVectorPath(ctx, space.hash, id, 'f32');
    assert.strictEqual(fs.statSync(outFile).size, 10 * expectedDim * 4, label + ' final vector file size matches');
  }

  await runCorruptCase(
    'short-f32',
    null,
    (pVec, pMeta, hashes) => {
      fs.writeFileSync(pVec, Buffer.alloc(4 * 8 * 4 - 4));
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 8, hashes: hashes.slice(0, 4) }));
    },
    8,
  );

  await runCorruptCase(
    'extra-bytes-f32',
    null,
    (pVec, pMeta, hashes) => {
      fs.writeFileSync(pVec, Buffer.alloc(4 * 8 * 4 + 4));
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 8, hashes: hashes.slice(0, 4) }));
    },
    8,
  );

  await runCorruptCase(
    'wrong-dim-configured',
    (ctx) => {
      config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
      config.set(ctx, 'conv.embedDims', '32');
    },
    (pVec, pMeta, hashes) => {
      fs.writeFileSync(pVec, Buffer.alloc(4 * 16 * 4));
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 16, hashes: hashes.slice(0, 4) }));
    },
    32,
  );

  // With dims=0 and no prior embedded sources, the first batch (5) reveals the true dim (8),
  // discards the 16-dim partial, and retries all 10 chunks cleanly from scratch (5 + 10 = 15).
  await runCorruptCase(
    'wrong-dim-unconfigured',
    (ctx) => {
      config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
      config.set(ctx, 'conv.embedDims', '0');
    },
    (pVec, pMeta, hashes) => {
      fs.writeFileSync(pVec, Buffer.alloc(4 * 16 * 4));
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 16, hashes: hashes.slice(0, 4) }));
    },
    8,
    15,
  );

  await runCorruptCase(
    'bad-json',
    null,
    (pVec, pMeta) => {
      fs.writeFileSync(pVec, Buffer.alloc(4 * 8 * 4));
      fs.writeFileSync(pMeta, '{broken');
    },
    8,
  );

  await runCorruptCase(
    'orphan-f32',
    null,
    (pVec) => {
      fs.writeFileSync(pVec, Buffer.alloc(4 * 8 * 4));
    },
    8,
  );

  await runCorruptCase(
    'orphan-json',
    null,
    (_pVec, pMeta, hashes) => {
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 8, hashes: hashes.slice(0, 4) }));
    },
    8,
  );

  await runCorruptCase(
    'empty-hashes',
    null,
    (pVec, pMeta) => {
      fs.writeFileSync(pVec, Buffer.alloc(0));
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 8, hashes: [] }));
    },
    8,
  );

  await runCorruptCase(
    'blank-hash-item',
    null,
    (pVec, pMeta) => {
      fs.writeFileSync(pVec, Buffer.alloc(1 * 8 * 4));
      fs.writeFileSync(pMeta, JSON.stringify({ dim: 8, hashes: [''] }));
    },
    8,
  );
});

test('FAB-5360: partial checkpoint writes at 25-batch mark, 120-second mark (injected clock), appends across checkpoints, and saves in stop path', async function () {
  // Part A: 25-batch mark + append + pause stop path
  const refCtx = ctxFor();
  seedChunks(refCtx, 'mark-25', 55);
  await convindex.build(refCtx, { embed: true, embedBatch: 1, post: deterministicPost(8) });
  const refId = Object.keys(readManifest(refCtx).sources)[0];
  const refBytes = fs.readFileSync(convindex.vectorPath(refCtx, refId));

  const ctx25 = ctxFor();
  seedChunks(ctx25, 'mark-25', 55);
  const space25 = convindex.buildSpaceOf(ctx25);
  const pVec25 = convindex.spacePartialVectorPath(ctx25, space25.hash, refId);
  const pMeta25 = convindex.spacePartialMetaPath(ctx25, space25.hash, refId);
  let batchNo = 0;
  let sawNoCheckpointAt25 = false;
  let saw25CheckpointAt26 = false;
  let saw50CheckpointAt51 = false;
  const rPause = await convindex.build(ctx25, {
    embed: true,
    embedBatch: 1,
    post: deterministicPost(8, () => {
      batchNo++;
      if (batchNo === 25) {
        sawNoCheckpointAt25 = !fs.existsSync(pVec25) && !fs.existsSync(pMeta25);
      } else if (batchNo === 26) {
        saw25CheckpointAt26 =
          fs.existsSync(pVec25) &&
          fs.statSync(pVec25).size === 25 * 8 * 4 &&
          (fs.statSync(pVec25).mode & 0o777) === 0o600 &&
          JSON.parse(fs.readFileSync(pMeta25, 'utf8')).hashes.length === 25;
      } else if (batchNo === 51) {
        saw50CheckpointAt51 =
          fs.existsSync(pVec25) &&
          fs.statSync(pVec25).size === 50 * 8 * 4 &&
          JSON.parse(fs.readFileSync(pMeta25, 'utf8')).hashes.length === 50;
      } else if (batchNo === 52) {
        convindex.embedPause(ctx25, true);
      }
    }),
  });
  assert.strictEqual(sawNoCheckpointAt25, true, 'no checkpoint before 25th batch completes');
  assert.strictEqual(saw25CheckpointAt26, true, 'checkpoint exists with 25 vectors after 25th batch');
  assert.strictEqual(saw50CheckpointAt51, true, 'checkpoint appended to 50 vectors after 50th batch');
  assert.strictEqual(rPause.embedding.paused, true);
  assert.strictEqual(batchNo, 52);
  assert.strictEqual(fs.statSync(pVec25).size, 52 * 8 * 4, 'finally path appended remaining 2 batches');
  assert.strictEqual(JSON.parse(fs.readFileSync(pMeta25, 'utf8')).hashes.length, 52);

  convindex.embedPause(ctx25, false);
  let tailSent = 0;
  const rDone = await convindex.build(ctx25, {
    embed: true,
    embedBatch: 1,
    post: deterministicPost(8, (_url, body) => {
      tailSent += body.input.length;
    }),
  });
  assert.strictEqual(rDone.ok, true);
  assert.strictEqual(tailSent, 3);
  assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctx25, refId)), refBytes), 0);
  assert.strictEqual(fs.existsSync(pVec25), false);
  assert.strictEqual(fs.existsSync(pMeta25), false);

  // Part B: 120-second mark (injected clock)
  const ctx120 = ctxFor();
  seedChunks(ctx120, 'mark-120', 10);
  const space120 = convindex.buildSpaceOf(ctx120);
  let now = 2_000_000_000_000;
  let b120 = 0;
  let noCkAtBatch2 = false;
  let ckAtBatch3 = false;
  let id120 = null;
  const r120 = await convindex.build(ctx120, {
    embed: true,
    embedBatch: 1,
    clock: () => now,
    post: deterministicPost(8, () => {
      b120++;
      if (!id120) id120 = Object.keys(readManifest(ctx120).sources)[0];
      const pVec120 = convindex.spacePartialVectorPath(ctx120, space120.hash, id120);
      const pMeta120 = convindex.spacePartialMetaPath(ctx120, space120.hash, id120);
      if (b120 === 1) {
        now += 60_000;
      } else if (b120 === 2) {
        noCkAtBatch2 = !fs.existsSync(pVec120);
        now += 60_000;
      } else if (b120 === 3) {
        ckAtBatch3 =
          fs.existsSync(pVec120) &&
          fs.statSync(pVec120).size === 2 * 8 * 4 &&
          JSON.parse(fs.readFileSync(pMeta120, 'utf8')).hashes.length === 2;
      }
    }),
  });
  assert.strictEqual(r120.ok, true);
  assert.strictEqual(noCkAtBatch2, true, '60s elapsed does not trigger checkpoint');
  assert.strictEqual(ckAtBatch3, true, '120s elapsed triggers partial checkpoint');
  assert.strictEqual(fs.existsSync(convindex.spacePartialVectorPath(ctx120, space120.hash, id120)), false);
});

test('FAB-5360: stale partials removed when chunks change, when partial already covers all chunks, on forget(), and on rescrub()', async function () {
  // Case A: chunk list changed (0 overlap with partial hashes) -> partial removed, all chunks embedded
  const ctxStale = ctxFor();
  seedChunks(ctxStale, 'stale-src', 6);
  await convindex.build(ctxStale, { embed: false });
  const staleId = Object.keys(readManifest(ctxStale).sources)[0];
  const staleSpace = convindex.buildSpaceOf(ctxStale);
  const staleVec = convindex.spacePartialVectorPath(ctxStale, staleSpace.hash, staleId);
  const staleMeta = convindex.spacePartialMetaPath(ctxStale, staleSpace.hash, staleId);
  fs.mkdirSync(convindex.spacePartialDir(ctxStale, staleSpace.hash), { recursive: true, mode: 0o700 });
  fs.writeFileSync(staleVec, Buffer.alloc(3 * 8 * 4));
  fs.writeFileSync(staleMeta, JSON.stringify({ dim: 8, hashes: ['unrelated-0', 'unrelated-1', 'unrelated-2'] }));
  let staleSent = 0;
  const rStale = await convindex.build(ctxStale, {
    embedOnly: true,
    embedBatch: 10,
    post: deterministicPost(8, (_url, body) => {
      staleSent += body.input.length;
    }),
  });
  assert.strictEqual(rStale.ok, true);
  assert.strictEqual(staleSent, 6);
  assert.strictEqual(fs.existsSync(staleVec), false);
  assert.strictEqual(fs.existsSync(staleMeta), false);

  // Case B: partial already covers 100% of chunks -> 0 embed requests, complete .f32 written, partials removed
  const refCtx = ctxFor();
  seedChunks(refCtx, 'full-partial', 8);
  await convindex.build(refCtx, { embed: true, embedBatch: 8, post: deterministicPost(8) });
  const fullId = Object.keys(readManifest(refCtx).sources)[0];
  const refBytes = fs.readFileSync(convindex.vectorPath(refCtx, fullId));
  const fullHashes = readManifest(refCtx).sources[fullId].chunkHashes;

  const ctxFull = ctxFor();
  seedChunks(ctxFull, 'full-partial', 8);
  await convindex.build(ctxFull, { embed: false });
  const fullSpace = convindex.buildSpaceOf(ctxFull);
  const fullPVec = convindex.spacePartialVectorPath(ctxFull, fullSpace.hash, fullId);
  const fullPMeta = convindex.spacePartialMetaPath(ctxFull, fullSpace.hash, fullId);
  fs.mkdirSync(convindex.spacePartialDir(ctxFull, fullSpace.hash), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fullPVec, refBytes);
  fs.writeFileSync(fullPMeta, JSON.stringify({ dim: 8, hashes: fullHashes }));
  let fullSent = 0;
  const rFull = await convindex.build(ctxFull, {
    embedOnly: true,
    post: deterministicPost(8, (_url, body) => {
      fullSent += body.input.length;
    }),
  });
  assert.strictEqual(rFull.ok, true);
  assert.strictEqual(rFull.embedded, 1);
  assert.strictEqual(fullSent, 0);
  assert.strictEqual(Buffer.compare(fs.readFileSync(convindex.vectorPath(ctxFull, fullId)), refBytes), 0);
  assert.strictEqual(fs.existsSync(fullPVec), false);
  assert.strictEqual(fs.existsSync(fullPMeta), false);

  // Case C: forget() removes leftover partial files
  const ctxForget = ctxFor();
  seedChunks(ctxForget, 'forget-partial', 4);
  await convindex.build(ctxForget, { embed: false });
  const forgetId = Object.keys(readManifest(ctxForget).sources)[0];
  const forgetSpace = convindex.buildSpaceOf(ctxForget);
  const forgetPVec = convindex.spacePartialVectorPath(ctxForget, forgetSpace.hash, forgetId);
  const forgetPMeta = convindex.spacePartialMetaPath(ctxForget, forgetSpace.hash, forgetId);
  fs.mkdirSync(convindex.spacePartialDir(ctxForget, forgetSpace.hash), { recursive: true, mode: 0o700 });
  fs.writeFileSync(forgetPVec, Buffer.alloc(2 * 8 * 4));
  fs.writeFileSync(forgetPMeta, JSON.stringify({ dim: 8, hashes: ['a', 'b'] }));
  const forgot = convindex.forget(ctxForget, forgetId, { confirm: true });
  assert.strictEqual(forgot.removed, true);
  assert.strictEqual(fs.existsSync(forgetPVec), false);
  assert.strictEqual(fs.existsSync(forgetPMeta), false);

  // Case D: rescrub() removes leftover partial files of a re-masked source
  const ctxScrub = ctxFor();
  const seeded = seedDirtyLayerFiles(ctxScrub, { isRaw: false, count: 1, prefix: 'pscrub' });
  const scrubId = seeded.ids[0];
  const scrubSpaceHash = '0123456789abcdef';
  const scrubPVec = convindex.spacePartialVectorPath(ctxScrub, scrubSpaceHash, scrubId);
  const scrubPMeta = convindex.spacePartialMetaPath(ctxScrub, scrubSpaceHash, scrubId);
  fs.mkdirSync(convindex.spacePartialDir(ctxScrub, scrubSpaceHash), { recursive: true, mode: 0o700 });
  fs.writeFileSync(scrubPVec, Buffer.alloc(1 * 8 * 4));
  fs.writeFileSync(scrubPMeta, JSON.stringify({ dim: 8, hashes: ['old-hash'] }));
  const scrubbed = await convindex.rescrub(ctxScrub);
  assert.strictEqual(scrubbed.ok, true);
  assert.strictEqual(scrubbed.filesChanged, 1);
  assert.strictEqual(fs.existsSync(scrubPVec), false);
  assert.strictEqual(fs.existsSync(scrubPMeta), false);
});
