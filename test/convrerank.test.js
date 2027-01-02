// Reranking of conversation search (FAB-3635) against a stub reranker on 127.0.0.1. Made-up conversations only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, homeEnv } from './helpers.js';
import { randomAlnum } from './fake-secret.js';
import * as convindex from '../src/convindex.js';
import * as convrerank from '../src/convrerank.js';
import * as config from '../src/config.js';
import * as mcp from '../src/mcp.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const NAMES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

function writeClaude(ctx, id, text) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, id + '.jsonl'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n',
  );
}

// `n` conversations that all match "lantern", each with a word of its own.
async function built(n) {
  const ctx = makeCtx();
  ctx.env = {};
  for (const name of NAMES.slice(0, n)) writeClaude(ctx, 'chat-' + name, 'The lantern plan, part ' + name + '.');
  assert.strictEqual((await convindex.build(ctx, {})).ok, true);
  return ctx;
}

// reply(body) -> an object to send as JSON, or { status, raw }, or null to never answer.
async function stub(t, reply) {
  const asked = [];
  const server = http.createServer(function (req, res) {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', function () {
      const body = JSON.parse(b);
      asked.push(body);
      const out = reply(body);
      if (!out) return;
      res.statusCode = out.status || 200;
      res.end(out.raw !== undefined ? out.raw : JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(function () {
    server.closeAllConnections();
    server.close();
  });
  return { url: 'http://127.0.0.1:' + server.address().port + '/api/rerank', asked: asked };
}

// Scores the document that holds `word` highest, the others by their place in the request.
const prefer = (word) => (body) => ({
  model: 'stub-reranker',
  results: body.documents
    .map((d, i) => ({ index: i, relevance_score: d.includes(word) ? 1 : -i / 100 }))
    .sort((a, b) => b.relevance_score - a.relevance_score),
});

const ids = (r) => r.hits.map((h) => h.id.replace(/^claude:local:chat-/, ''));
const LEX = { mode: 'lexical', perConv: 1 };

test('the order is the fusion of both, and the page and its size stay what was asked for', async function (t) {
  const ctx = await built(12);
  const before = ids(await convindex.search(ctx, 'lantern', Object.assign({ limit: 12 }, LEX)));
  const last = before[11];
  const s = await stub(t, prefer('part ' + last + '.'));
  config.set(ctx, 'conv.rerankUrl', s.url);
  const r = await convrerank.search(ctx, 'lantern', Object.assign({ limit: 3 }, LEX));
  // The last of twelve comes up to third place; what both orders put in front stays there.
  assert.deepStrictEqual(ids(r), [before[0], before[1], last]);
  assert.strictEqual(r.rerank.used, true);
  assert.strictEqual(r.rerank.model, 'stub-reranker');
  assert.strictEqual(r.rerank.candidates, 12);
  assert.strictEqual(r.hits[2].rerankScore, 1);
  assert.strictEqual(s.asked.length, 1);
  assert.strictEqual(s.asked[0].query, 'lantern');
  assert.strictEqual(s.asked[0].documents.length, 12);
  assert.strictEqual('model' in s.asked[0], false);
});

test('conv.rerankCandidates bounds the request, conv.rerankModel is sent', async function (t) {
  const ctx = await built(12);
  const s = await stub(t, prefer('nothing'));
  config.set(ctx, 'conv.rerankUrl', s.url);
  config.set(ctx, 'conv.rerankCandidates', '5');
  config.set(ctx, 'conv.rerankModel', 'example/reranker');
  const r = await convrerank.search(ctx, 'lantern', Object.assign({ limit: 2 }, LEX));
  assert.strictEqual(s.asked[0].documents.length, 5);
  assert.strictEqual(s.asked[0].model, 'example/reranker');
  assert.strictEqual(r.rerank.model, 'example/reranker');
  assert.strictEqual(r.rerank.candidates, 5);

  // A page longer than what the reranker reads: the hits it did not read follow in the search order.
  const plain = ids(await convindex.search(ctx, 'lantern', Object.assign({ limit: 12 }, LEX)));
  const long = await convrerank.search(ctx, 'lantern', Object.assign({ limit: 12 }, LEX));
  assert.strictEqual(s.asked[1].documents.length, 5);
  assert.strictEqual(long.rerank.candidates, 5);
  assert.deepStrictEqual(ids(long).slice(5), plain.slice(5));
  assert.strictEqual(convrerank.settings(makeCtx()).candidates, 15);
});

test('another kind of model fits by its address alone: a classifier that answers with probabilities', async function (t) {
  const ctx = await built(6);
  const opts = Object.assign({ limit: 6 }, LEX);
  const before = ids(await convindex.search(ctx, 'lantern', opts));
  // The probability that the piece answers the question; it knows two that do.
  const yes = { [before[4]]: 0.97, [before[0]]: 0.91 };
  const classifier = await stub(t, (body) => ({
    model: 'EXAMPLE-classifier',
    results: body.documents.map((d, i) => {
      const name = Object.keys(yes).find((w) => d.includes('part ' + w + '.'));
      return { index: i, relevance_score: name ? yes[name] : 0.02 };
    }),
  }));
  const ranker = await stub(t, prefer('nothing'));
  config.set(ctx, 'conv.rerankUrl', ranker.url);
  assert.deepStrictEqual(ids(await convrerank.search(ctx, 'lantern', opts)), before);
  config.set(ctx, 'conv.rerankUrl', classifier.url);
  const r = await convrerank.search(ctx, 'lantern', opts);
  assert.deepStrictEqual(ids(r).slice(0, 2), [before[0], before[4]]);
  assert.strictEqual(r.rerank.model, 'EXAMPLE-classifier');
});

test('without an address nothing is asked and nothing changes', async function () {
  const ctx = await built(4);
  const opts = Object.assign({ limit: 3 }, LEX);
  const plain = await convindex.search(ctx, 'lantern', opts);
  assert.deepStrictEqual(await convrerank.search(ctx, 'lantern', opts), plain);
  assert.strictEqual(
    convindex.contextPack(ctx, 'lantern', plain.hits, { orderLine: convrerank.line(undefined) }),
    convindex.contextPack(ctx, 'lantern', plain.hits, {}),
  );
  // Asked for by name, the answer says why it was not done.
  const named = await convrerank.search(ctx, 'lantern', opts, true);
  assert.deepStrictEqual(named.hits, plain.hits);
  assert.deepStrictEqual(named.rerank, { used: false, reason: 'conv.rerankUrl is not set' });
});

test('an address that is not this machine is refused before anything is sent', async function () {
  const ctx = await built(3);
  for (const url of [
    'http://reranker.example.com/api/rerank',
    'http://127.0.0.1.example.com/api/rerank',
    'http://x.localhost/api/rerank',
    'http://192.168.1.20:11435/api/rerank',
    'file:///tmp/x',
    'not a url',
  ]) {
    config.set(ctx, 'conv.rerankUrl', url);
    const r = await convrerank.search(ctx, 'lantern', Object.assign({ limit: 3 }, LEX));
    assert.strictEqual(r.hits.length, 3, url);
    assert.strictEqual(r.rerank.used, false, url);
    assert.match(r.rerank.reason, /conv\.rerankUrl/, url);
    assert.ok(!r.rerank.reason.includes('example.com'), url);
  }
});

test('whatever goes wrong, the search order is kept and the reason is said without the query or any text', async function (t) {
  const ctx = await built(6);
  const opts = Object.assign({ limit: 4 }, LEX);
  const plain = ids(await convindex.search(ctx, 'lantern', opts));
  const full = (b) => b.documents.map((d, i) => ({ index: i, relevance_score: i }));
  const cases = [
    [() => ({ status: 404, raw: 'lantern plan' }), /http 404/],
    [() => ({ status: 500, raw: 'lantern plan' }), /http 500/],
    [() => ({ raw: 'lantern {' }), /did not answer with JSON/],
    [() => ({ raw: 'null' }), /holds no results/],
    [() => ({ model: 'm' }), /holds no results/],
    [(b) => ({ results: full(b).slice(1) }), /scored 5 of 6/],
    [(b) => ({ results: full(b).map(() => ({ index: 0, relevance_score: 1 })) }), /malformed/],
    [(b) => ({ results: full(b).map((r) => ({ index: r.index + 1, relevance_score: 1 })) }), /malformed/],
    [(b) => ({ results: full(b).map((r) => ({ index: r.index, relevance_score: 'lantern' })) }), /malformed/],
    [() => null, /within 1000 ms/],
  ];
  config.set(ctx, 'conv.rerankTimeoutMs', '1000');
  for (const [reply, reason] of cases) {
    const s = await stub(t, reply);
    config.set(ctx, 'conv.rerankUrl', s.url);
    const r = await convrerank.search(ctx, 'lantern', opts);
    assert.strictEqual(s.asked.length, 1);
    assert.deepStrictEqual(ids(r), plain, String(reason));
    assert.strictEqual(r.rerank.used, false);
    assert.match(r.rerank.reason, reason);
    assert.ok(!/lantern/.test(r.rerank.reason));
  }
  // Nobody listens there.
  const gone = http.createServer();
  await new Promise((r) => gone.listen(0, '127.0.0.1', r));
  const port = gone.address().port;
  await new Promise((r) => gone.close(r));
  config.set(ctx, 'conv.rerankUrl', 'http://127.0.0.1:' + port + '/api/rerank');
  const r = await convrerank.search(ctx, 'lantern', opts);
  assert.deepStrictEqual(ids(r), plain);
  assert.match(r.rerank.reason, /not reachable/);
});

test('what is sent is masked like the context block', async function (t) {
  const ctx = makeCtx();
  ctx.env = {};
  const key = ['gh', 'p_'].join('') + randomAlnum(36);
  writeClaude(ctx, 'chat-one', 'The lantern token is ' + key + ' for now.');
  await convindex.build(ctx, {});
  const s = await stub(t, prefer('lantern'));
  config.set(ctx, 'conv.rerankUrl', s.url);
  const r = await convrerank.search(ctx, 'lantern ' + key, Object.assign({ limit: 3 }, LEX));
  assert.strictEqual(r.rerank.used, true);
  assert.ok(!JSON.stringify(s.asked).includes(key));
});

test('MCP: context reranks on its own, search only with rerank=true, images refuses it', async function (t) {
  const ctx = await built(12);
  const tool = (name) => mcp.TOOLS.find((x) => x.name === name);
  const before = ids(await convindex.search(ctx, 'lantern', Object.assign({ limit: 12 }, LEX)));
  const s = await stub(t, prefer('part ' + before[11] + '.'));
  config.set(ctx, 'conv.rerankUrl', s.url);
  const pack = await tool('keyflip_conv_context').run(ctx, { query: 'lantern', mode: 'lexical' });
  assert.strictEqual(pack.rerank.used, true);
  assert.match(pack.sources[2].id, new RegExp(before[11] + '$'));
  assert.match(pack.context, /\nOrder: reranked by stub-reranker, best of 12 candidates\.\n/);
  const quiet = await tool('keyflip_conv_search').run(ctx, { query: 'lantern', mode: 'lexical', limit: 2 });
  assert.strictEqual('rerank' in quiet, false);
  assert.strictEqual(s.asked.length, 1);
  const asked = await tool('keyflip_conv_search').run(ctx, {
    query: 'lantern',
    mode: 'lexical',
    limit: 3,
    rerank: true,
  });
  assert.strictEqual(asked.rerank.used, true);
  assert.match(asked.hits[2].id, new RegExp(before[11] + '$'));
  await assert.rejects(tool('keyflip_conv_search').run(ctx, { query: 'x', images: true, rerank: true }), /rerank/);
});

// Not spawnSync: the stub answers from this process.
function cli(ctx, args) {
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [BIN].concat(args), {
      env: homeEnv(ctx.home),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code: code, out: out, err: err }));
  });
}

test('CLI: conv context and conv search --rerank name the order they used', async function (t) {
  const ctx = await built(8);
  const before = ids(await convindex.search(ctx, 'lantern', Object.assign({ limit: 8 }, LEX)));
  const s = await stub(t, prefer('part ' + before[7] + '.'));
  config.set(ctx, 'conv.rerankUrl', s.url);
  const text = await cli(ctx, ['conv', 'context', 'lantern', '--lexical']);
  assert.strictEqual(text.code, 0, text.err);
  assert.match(text.out, /\nOrder: reranked by stub-reranker, best of 8 candidates\.\n/);
  assert.ok(text.out.indexOf('chat-' + before[7]) < text.out.indexOf('chat-' + before[2]));
  const json = await cli(ctx, ['conv', 'search', 'lantern', '--lexical', '--rerank', '--limit', '3', '--json']);
  const o = JSON.parse(json.out.trim().split('\n').pop());
  assert.strictEqual(o.query, 'lantern');
  assert.strictEqual(o.rerank.used, true);
  assert.match(o.hits[2].id, new RegExp(before[7] + '$'));
  const asked = s.asked.length;
  const plain = await cli(ctx, ['conv', 'search', 'lantern', '--lexical', '--json']);
  assert.strictEqual('rerank' in JSON.parse(plain.out.trim().split('\n').pop()), false);
  assert.strictEqual(s.asked.length, asked);
});
