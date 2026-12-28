// A search whose embedding server gives no query vector uses the other vector store (FAB-3638). The vectors are made up,
// and nothing here asks a server but one that the test itself runs on the loopback address.
import test from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeCtx, homeEnv } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as mcp from '../src/mcp.js';
import * as mcphttp from '../src/mcphttp.js';
import * as mcpstale from '../src/mcpstale.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const OLD = { url: 'http://127.0.0.1:19001/api/embed', model: 'EXAMPLE-old', dims: 0 };
const NEW = { url: 'http://127.0.0.1:19002/api/embed', model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 64 };
const FAR_OLD = { url: 'https://old.example/api/embed', model: 'EXAMPLE-old', dims: 0 };
const FAR_NEW = { url: 'https://new.example/api/embed', model: 'EXAMPLE-new', dims: 64 };
const TOPICS = ['apple orchard pruning', 'banana bread recipe', 'cherry blossom festival', 'quasar nebula astronomy'];

function vectorOf(text, dim) {
  const v = Array(dim).fill(0.01);
  TOPICS.forEach((t, i) => {
    if (t.split(' ').some((w) => text.includes(w))) v[i] = 1;
  });
  return v;
}
const answer = (body) => ({
  model: body.model,
  embeddings: body.input.map((t) => vectorOf(t, body.dimensions || 8)),
});

function writeChat(ctx, i) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const content = [
    { type: 'thinking', thinking: 'Hidden thought about ' + TOPICS[i] + '.' },
    { type: 'text', text: 'Topic ' + TOPICS[i] + '.' },
  ];
  const row = { type: 'user', timestamp: '2026-10-0' + (i + 1) + 'T10:00:00Z', message: { role: 'user', content } };
  fs.writeFileSync(path.join(dir, 'c' + i + '.jsonl'), JSON.stringify(row) + '\n');
}

function useSpace(ctx, sp) {
  config.set(ctx, 'conv.embedUrl', sp.url);
  config.set(ctx, 'conv.embedModel', sp.model);
  config.set(ctx, 'conv.embedDims', String(sp.dims));
}

// Four chats: the first `inOld` of them have a vector in the legacy store, all four in the space of the configured model
// (or only the first `inNew`). With the defaults a search picks the configured model.
async function indexed(t, how) {
  const o = Object.assign({ old: OLD, now: NEW, inOld: 3, inNew: 4, raw: false }, how);
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const post = async (_url, body) => answer(body);
  const embedAll = async (extra) => {
    const r = await convindex.build(ctx, Object.assign({ embed: true, post: post }, extra));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    if (!o.raw) return;
    const raw = await convindex.embedRaw(ctx, { duty: 100, sleep: async () => {}, post: post });
    assert.strictEqual(raw.complete, true, JSON.stringify(raw));
  };
  for (let i = 0; i < o.inOld; i++) writeChat(ctx, i);
  useSpace(ctx, o.old);
  await embedAll();
  for (let i = o.inOld; i < TOPICS.length; i++) writeChat(ctx, i);
  useSpace(ctx, o.now);
  await embedAll(o.inNew < TOPICS.length ? { maxEmbedSources: o.inNew } : {});
  return ctx;
}

// A poster that notes every request; the servers in `down` refuse.
function servers(down) {
  const calls = [];
  const post = async function (url, body) {
    calls.push({ url: url, body: body });
    if (down.some((s) => s.url === url)) throw new Error('embed endpoint unreachable (EXAMPLE of ' + url + ')');
    return answer(body);
  };
  return { calls: calls, post: post, urls: () => calls.map((c) => c.url) };
}

const FELL_BACK = { from: NEW.model, to: OLD.model, reason: 'embed-failed' };

test('the first server refuses: semantic and hybrid answer from the other store, by its own settings, and say so', async function (t) {
  const ctx = await indexed(t);
  for (const mode of ['semantic', 'hybrid']) {
    const s = servers([NEW]);
    const r = await convindex.search(ctx, 'banana bread', { mode: mode, post: s.post });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.mode, mode);
    assert.deepStrictEqual(r.semanticFallback, FELL_BACK);
    assert.deepStrictEqual(r.space, { model: OLD.model, dims: 8 });
    assert.strictEqual(r.hits[0].id, 'claude:local:c1');
    assert.strictEqual(r.semanticError, undefined);
    assert.deepStrictEqual(s.urls(), [NEW.url, OLD.url]);
    assert.deepStrictEqual(Object.keys(s.calls[1].body).sort(), ['input', 'model'], 'no dimensions, no instruction');
    if (mode === 'hybrid') assert.deepStrictEqual(r.weights, [1, 0.25], 'the weights of the model that answered');
    // The same answer as when that store is picked in the first place.
    const direct = await convindex.search(ctx, 'banana bread', { mode, post: s.post, searchSpace: 'legacy' });
    assert.deepStrictEqual(r.hits, direct.hits);
    assert.deepStrictEqual(r.semanticCoverage || r.coverage, direct.semanticCoverage || direct.coverage);
    assert.strictEqual(r.scan, direct.scan);
  }
});

test('the legacy store is picked and its server refuses: the configured model answers, with dimensions and instruction', async function (t) {
  const ctx = await indexed(t, { inOld: 4 });
  const s = servers([OLD]);
  const r = await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
  assert.deepStrictEqual(r.semanticFallback, { from: OLD.model, to: NEW.model, reason: 'embed-failed' });
  assert.strictEqual(s.calls.length, 2);
  assert.strictEqual(s.calls[1].body.dimensions, 64);
  assert.strictEqual(s.calls[1].body.instruction, convindex.DEFAULT_QWEN_QUERY_INSTRUCTION);
  assert.deepStrictEqual(r.weights, [1, 2]);
});

test('an answer without a vector counts as a failure too', async function (t) {
  const ctx = await indexed(t);
  const post = async (url, body) => (url === NEW.url ? { embeddings: [] } : answer(body));
  const r = await convindex.search(ctx, 'banana bread', { mode: 'semantic', post: post });
  assert.deepStrictEqual(r.semanticFallback, Object.assign({}, FELL_BACK, { reason: 'no-query-vector' }));
});

test('one server for both models: silence until the time limit is not waited for twice, a refusal is tried again', async function (t) {
  const ctx = await indexed(t, { old: Object.assign({}, OLD, { url: NEW.url }) });
  const ask = async function (message) {
    const models = [];
    const post = async function (_url, body) {
      models.push(body.model);
      if (body.model === NEW.model) throw new Error(message);
      return answer(body);
    };
    return {
      models: models,
      r: await convindex.search(ctx, 'banana bread', { mode: 'hybrid', raw: true, post: post }),
    };
  };
  const silent = await ask('embed endpoint timed out');
  assert.deepStrictEqual(silent.models, [NEW.model]);
  assert.strictEqual(silent.r.semanticFallback, undefined);
  assert.strictEqual(silent.r.semanticError, 'embed-failed');
  // The server is there, it only lacks the model.
  const refused = await ask('embed http 404: model not found');
  assert.deepStrictEqual(refused.models, [NEW.model, OLD.model]);
  assert.deepStrictEqual(refused.r.semanticFallback, FELL_BACK);
});

test('both servers refuse: words only, with the reason of the first', async function (t) {
  const ctx = await indexed(t);
  const s = servers([NEW, OLD]);
  const r = await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
  assert.strictEqual(r.mode, 'lexical');
  assert.strictEqual(r.semanticError, 'embed-failed');
  assert.ok(r.semanticDetail.includes(NEW.url), r.semanticDetail);
  assert.strictEqual(r.semanticFallback, undefined);
  assert.strictEqual(r.hits[0].id, 'claude:local:c1');
  assert.deepStrictEqual(s.urls(), [NEW.url, OLD.url]);
});

test('policy build and legacy: no second try', async function (t) {
  const ctx = await indexed(t);
  for (const [policy, sp] of [
    ['build', NEW],
    ['legacy', OLD],
  ]) {
    config.set(ctx, 'conv.searchSpace', policy);
    const s = servers([sp]);
    const r = await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
    assert.strictEqual(r.semanticError, 'embed-failed');
    assert.deepStrictEqual(s.urls(), [sp.url]);
    assert.strictEqual(convindex.status(ctx).searchSpace.fallback, undefined);
  }
});

test('the other store needs vectors for half of the chunks', async function (t) {
  for (const [inOld, tries] of [
    [1, 1],
    [2, 2],
  ]) {
    const ctx = await indexed(t, { inOld: inOld });
    const s = servers([NEW]);
    const r = await convindex.search(ctx, 'apple orchard', { mode: 'hybrid', post: s.post });
    assert.strictEqual(s.calls.length, tries, inOld + ' of 4');
    assert.strictEqual(r.semanticError, tries === 1 ? 'embed-failed' : undefined);
    assert.strictEqual(convindex.status(ctx).searchSpace.fallback, tries === 1 ? undefined : OLD.model);
  }
});

test('a query goes to another computer only when the first server was on one', async function (t) {
  const cases = [
    { old: OLD, now: FAR_NEW, inOld: 4, down: OLD, urls: [OLD.url] },
    { old: FAR_OLD, now: NEW, inOld: 3, down: NEW, urls: [NEW.url] },
    { old: OLD, now: FAR_NEW, inOld: 3, down: FAR_NEW, urls: [FAR_NEW.url, OLD.url] },
    { old: FAR_OLD, now: FAR_NEW, inOld: 3, down: FAR_NEW, urls: [FAR_NEW.url, FAR_OLD.url] },
  ];
  for (const c of cases) {
    const ctx = await indexed(t, c);
    const s = servers([c.down]);
    const r = await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
    assert.deepStrictEqual(s.urls(), c.urls);
    assert.strictEqual(r.semanticError, c.urls.length === 1 ? 'embed-failed' : undefined);
  }
});

test('an old note that calls a store local does not send the query away', async function (t) {
  const ctx = await indexed(t, { now: FAR_NEW, inOld: 4 });
  const file = convindex.spaceVecPath(ctx, convindex.buildSpaceOf(ctx).hash);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.remote = false;
  fs.writeFileSync(file, JSON.stringify(doc));
  const s = servers([OLD]);
  await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
  assert.deepStrictEqual(s.urls(), [OLD.url]);
});

test('a query that may not leave the machine is not tried again', async function (t) {
  const ctx = await indexed(t, { now: FAR_NEW });
  const s = servers([]);
  const r = await convindex.search(ctx, 'banana bread', {
    mode: 'hybrid',
    post: s.post,
    residualCheck: () => ({ clean: false, byCategory: { email: 1 } }),
  });
  assert.strictEqual(r.semanticError, 'embed-refused');
  assert.deepStrictEqual(s.urls(), []);
});

test('the raw layer uses the same store, and one search asks each server once', async function (t) {
  const ctx = await indexed(t, { raw: true });
  const find = (s, mode) => convindex.search(ctx, 'banana bread', { mode: mode, raw: true, post: s.post });
  for (const mode of ['semantic', 'hybrid']) {
    const s = servers([NEW]);
    const r = await find(s, mode);
    assert.deepStrictEqual(r.semanticFallback, FELL_BACK);
    assert.deepStrictEqual(s.urls(), [NEW.url, OLD.url]);
    assert.ok(r.hits.some((h) => h.layer === 'raw' && h.id === 'claude:local:c1'));
    // Vectors rank the raw layer too: a word search alone reports no weights.
    if (mode === 'hybrid') assert.deepStrictEqual(r.raw.weights, [1, 0.25]);
  }
  const none = servers([NEW, OLD]);
  const r = await find(none, 'hybrid');
  assert.strictEqual(r.semanticError, 'embed-failed');
  assert.strictEqual(r.raw.weights, undefined);
  assert.deepStrictEqual(none.urls(), [NEW.url, OLD.url]);
});

test('vector files of the other store are gone: the search starts over and still asks each server once', async function (t) {
  const ctx = await indexed(t);
  for (const f of fs.readdirSync(path.join(convindex.dirOf(ctx), 'vectors')))
    fs.rmSync(path.join(convindex.dirOf(ctx), 'vectors', f));
  const s = servers([NEW]);
  const r = await convindex.search(ctx, 'banana bread', { mode: 'hybrid', post: s.post });
  assert.strictEqual(r.mode, 'lexical');
  assert.strictEqual(r.semanticError, 'embed-failed');
  assert.deepStrictEqual(s.urls(), [NEW.url, OLD.url]);
});

test('the first server answers: exactly one request and no semanticFallback', async function (t) {
  const ctx = await indexed(t);
  for (const mode of ['semantic', 'hybrid']) {
    const s = servers([OLD]);
    const r = await convindex.search(ctx, 'banana bread', { mode: mode, post: s.post });
    assert.deepStrictEqual(r.space, { model: NEW.model, dims: 64 });
    assert.deepStrictEqual(s.urls(), [NEW.url]);
    assert.ok(!('semanticFallback' in r));
  }
});

test('conv search, conv status and the MCP tools name the store that answered', async function (t) {
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const up = http.createServer(function (req, res) {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => res.end(JSON.stringify(answer(JSON.parse(body)))));
  });
  const gone = http.createServer();
  await listen(up);
  await listen(gone);
  const urlOf = (server) => 'http://127.0.0.1:' + server.address().port + '/api/embed';
  const old = { url: urlOf(up), model: OLD.model, dims: 0 };
  // A model that is configured by its address: a remote client does not get that.
  const dead = { url: urlOf(gone), model: 'http://gpu.example/EXAMPLE-new', dims: 64 };
  await new Promise((resolve) => gone.close(resolve));
  t.after(() => new Promise((resolve) => up.close(resolve)));
  const ctx = await indexed(t, { old: old, now: dead });
  const fell = { from: dead.model, to: old.model, reason: 'embed-failed' };

  const env = Object.assign(homeEnv(ctx.home), { KEYFLIP_VCS: 'off' });
  delete env.KEYFLIP_EMBED_URL;
  delete env.KEYFLIP_EMBED_MODEL;
  const cli = (...args) =>
    new Promise((resolve) =>
      cp.execFile(process.execPath, [BIN, 'conv'].concat(args), { env: env }, (err, stdout, stderr) => {
        assert.ok(!err, stderr);
        resolve(stdout);
      }),
    );
  const text = await cli('search', 'banana');
  const line = 'vectors of ' + dead.model + ' unavailable (embed-failed) — searched with ' + old.model + '.';
  assert.ok(text.includes(line), text);
  assert.deepStrictEqual(JSON.parse(await cli('search', 'banana', '--json')).semanticFallback, fell);
  assert.deepStrictEqual(JSON.parse(await cli('context', 'banana', '--json')).semanticFallback, fell);
  assert.ok((await cli('status')).includes(', active: ' + dead.model + ', falls back to ' + old.model + ')'));

  const call = async function (name, remote, of = ctx) {
    const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: { query: 'banana' } } };
    const opts = { remote: remote, staleTracker: mcpstale.createTracker({ disabled: true }) };
    const r = await mcp.handleEnvelope(of, msg, opts);
    return (remote ? mcphttp.redactResponse(r) : r).result.structuredContent.semanticFallback;
  };
  for (const name of ['keyflip_conv_search', 'keyflip_conv_context']) {
    assert.deepStrictEqual(await call(name, false), fell);
    assert.deepStrictEqual(await call(name, true), { from: '(hidden)', to: old.model, reason: 'embed-failed' });
  }
  const shown = ['hf.co/EXAMPLE/embed-GGUF:Q8_0', 'embed:0.6b'];
  const hidden = ['gpu.example:8080?key=FAKE', '10.0.0.5/v1', 'C:/models/embed.gguf'];
  for (const model of shown.concat(hidden)) {
    const other = await indexed(t, { old: old, now: Object.assign({}, dead, { model: model }) });
    assert.strictEqual((await call('keyflip_conv_search', false, other)).from, model);
    const from = (await call('keyflip_conv_search', true, other)).from;
    assert.strictEqual(from, shown.includes(model) ? model : '(hidden)');
  }
});
