// One vector store and no spare one (FAB-3638): the files of the first model are deleted once the second one is complete.
// The vectors are made up, and nothing here asks a server.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';

const OLD = { url: 'http://127.0.0.1:19001/api/embed', model: 'bge-m3', dims: 0 };
const NEW = { url: 'http://127.0.0.1:19002/api/embed', model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 64 };
const TOPICS = ['apple orchard pruning', 'banana bread recipe', 'cherry blossom festival', 'quasar nebula astronomy'];

function vectorOf(text, dim) {
  const v = Array(dim).fill(0.01);
  TOPICS.forEach((t, i) => {
    if (t.split(' ').some((w) => text.includes(w))) v[i] = 1;
  });
  return v;
}

// A poster that notes every request; the servers in `down` refuse.
function servers(down) {
  const calls = [];
  const post = async function (url, body) {
    calls.push(body.model);
    if ((down || []).some((s) => s.url === url)) throw new Error('embed endpoint unreachable');
    return { model: body.model, embeddings: body.input.map((t) => vectorOf(t, body.dimensions || 8)) };
  };
  return { calls: calls, post: post };
}

function writeChat(ctx, i, more) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const row = (topic) => {
    const content = [
      { type: 'thinking', thinking: 'Hidden thought about ' + topic + '.' },
      { type: 'text', text: 'Topic ' + topic + '.' },
    ];
    return JSON.stringify({ type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content } });
  };
  fs.writeFileSync(
    path.join(dir, 'c' + i + '.jsonl'),
    [TOPICS[i]]
      .concat(more || [])
      .map(row)
      .join('\n') + '\n',
  );
}

function use(ctx, sp) {
  config.set(ctx, 'conv.embedUrl', sp ? sp.url : '');
  config.set(ctx, 'conv.embedModel', sp ? sp.model : '');
  config.set(ctx, 'conv.embedDims', String(sp ? sp.dims : 0));
}

const embedMain = (ctx, s, extra) => convindex.build(ctx, Object.assign({ embed: true, post: s.post }, extra));
const embedRaw = (ctx, s) => convindex.embedRaw(ctx, { duty: 100, sleep: async () => {}, post: s.post });
const oldFiles = (ctx) =>
  [path.join(convindex.dirOf(ctx), 'vectors'), path.join(convindex.dirOf(ctx), 'raw', 'vectors')].flatMap((d) =>
    fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f !== '.DS_Store') : [],
  );

// Both layers embedded with both models, then the vector files of the first one are gone.
async function single(t, how) {
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  for (let i = 0; i < TOPICS.length; i++) writeChat(ctx, i);
  for (const sp of [OLD, NEW]) {
    use(ctx, sp);
    const s = servers();
    assert.strictEqual((await embedMain(ctx, s)).ok, true);
    assert.strictEqual((await embedRaw(ctx, s)).complete, true);
  }
  const dir = convindex.dirOf(ctx);
  assert.ok(oldFiles(ctx).length >= 8, 'the first model has files in both layers');
  for (const d of [path.join(dir, 'vectors'), path.join(dir, 'raw', 'vectors')]) {
    if (how === 'directories') fs.rmSync(d, { recursive: true });
    else {
      fs.readdirSync(d).forEach((f) => fs.rmSync(path.join(d, f)));
      fs.writeFileSync(path.join(d, '.DS_Store'), 'Finder'); // the Finder leaves one where files were deleted
    }
  }
  return ctx;
}

for (const how of ['directories', 'files']) {
  test('the ' + how + ' of the first model are deleted: search, status and index go on with the second', async (t) => {
    const ctx = await single(t, how);
    await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: servers().post }); // may still try the old store
    for (const opts of [{ mode: 'semantic' }, { mode: 'hybrid' }, { mode: 'hybrid', raw: true }]) {
      const s = servers();
      const r = await convindex.search(ctx, 'banana bread', Object.assign({ post: s.post }, opts));
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.mode, opts.mode);
      assert.deepStrictEqual(r.space, { model: NEW.model, dims: 64 });
      assert.strictEqual(r.hits[0].id, 'claude:local:c1');
      assert.deepStrictEqual([r.semanticError, r.semanticFallback], [undefined, undefined]);
      assert.deepStrictEqual(s.calls, [NEW.model]);
      if (opts.mode === 'hybrid') assert.deepStrictEqual(r.weights, [1, 2]);
    }
    const st = convindex.status(ctx);
    assert.strictEqual(st.searchSpace.model, NEW.model);
    assert.deepStrictEqual([st.coverage, st.pendingChunks, st.staleVectorChunks], [100, 0, 0]);
    assert.strictEqual(st.searchSpace.fallback, undefined);

    // A conversation grows and the index job runs: only the new piece is embedded, and only by the second model.
    writeChat(ctx, 1, ['dates']);
    const s = servers();
    const r = await embedMain(ctx, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual((await embedRaw(ctx, s)).complete, true);
    assert.deepStrictEqual([...new Set(s.calls)], [NEW.model]);
    assert.deepStrictEqual(oldFiles(ctx), []);
    assert.strictEqual(convindex.status(ctx).coverage, 100);
  });
}

test('one store and its server is down: words answer, and the result says that the vectors were not used', async (t) => {
  const ctx = await single(t, 'directories');
  const s = servers([OLD, NEW]);
  await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
  const r = await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mode, 'lexical');
  assert.strictEqual(r.semanticError, 'embed-failed');
  assert.strictEqual(r.semanticFallback, undefined);
  assert.strictEqual(r.hits[0].id, 'claude:local:c1');
});

test('no model is set after the deletion: the index job does not fill the index with the default model again', async (t) => {
  const ctx = await single(t, 'files');
  use(ctx, null);
  writeChat(ctx, 1, ['dates']);
  const s = servers();
  const r = await embedMain(ctx, s);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.changed, 1, 'the text is still indexed');
  assert.strictEqual(r.embedSkipped.reason, 'default-model-deleted');
  assert.match(
    r.embedSkipped.message,
    /bge-m3 has no vectors here and Qwen\/Qwen3-VL-Embedding-8B has\. Set conv\.embedUrl/,
  );
  await assert.rejects(embedMain(ctx, s, { embedOnly: true }), /nothing was embedded: no model is set/);
  assert.strictEqual(convindex.peekLiveBuildLock(ctx), null, 'the refusal leaves no lock behind');
  const raw = await embedRaw(ctx, s);
  assert.strictEqual(raw.stopped.reason, 'default-model-deleted');
  assert.deepStrictEqual(s.calls, []);
  assert.deepStrictEqual(oldFiles(ctx), []);

  // Named, it is built: that is a wish and not a leftover.
  config.set(ctx, 'conv.embedModel', OLD.model);
  assert.strictEqual((await embedMain(ctx, s)).ok, true);
  assert.deepStrictEqual([...new Set(s.calls)], [OLD.model]);
});

test('a first index with the default model is not held up', async (t) => {
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  writeChat(ctx, 0);
  const s = servers();
  const r = await embedMain(ctx, s);
  assert.strictEqual(r.embedSkipped, undefined);
  assert.deepStrictEqual(s.calls, [OLD.model]);
});
