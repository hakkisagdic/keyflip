// The fast embedding path (`--embed-url`) under load (FAB-4924): 57 of 120 batches of 128 chunks ran into a fixed
// 30 s limit, and the first of them ended the fast path for the whole run. No network and no real waiting here:
// the endpoints are functions, and the clock moves when a test says so.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import cp from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as embed from '../src/embed.js';
import * as ledger from '../src/ledger.js';
import { makeEmbedLink, FIRST_RETRY_MS, MAX_RETRY_MS } from '../src/embedlink.js';
import { makeCtx } from './helpers.js';

const BIN = path.join(import.meta.dirname, '..', 'bin', 'keyflip.js');
const SPACE = 'http://127.0.0.1:11434/api/embed';
const FAST = 'http://127.0.0.1:11435/api/embed';
const MINUTE = 60 * 1000;
const T0 = 1_770_000_000_000;

const timeoutError = () => new Error('embed endpoint unreachable (embed endpoint timed out)');
const stoppingError = () => Object.assign(new Error('embed endpoint returned http 503'), { status: 503 });
const noSleep = async function () {};

function vectorOf(text) {
  const h = crypto.createHash('sha256').update(text).digest();
  return Array.from(h.subarray(0, 8), (b) => Math.fround((b - 128) / 97));
}

// Two endpoints of one space. `fast(body)` may throw; what each one answered is recorded.
function endpoints(fast) {
  const answered = { fast: [], space: [] };
  const post = async function (url, body) {
    const name = url === FAST ? 'fast' : 'space';
    if (name === 'fast') await fast(body, answered);
    answered[name].push(body.input);
    return { model: body.model, embeddings: body.input.map(vectorOf) };
  };
  return { post: post, answered: answered };
}

// One long conversation: `count` chunks in the main layer, and `count` tool results in the raw layer.
async function longConversation(count) {
  const ctx = makeCtx();
  ctx.env = {};
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-link');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  for (let i = 0; i < count; i++) {
    const at = (s) => new Date(Date.UTC(2026, 4, 1, 10, 0, i * 3 + s)).toISOString();
    const n = String(i).padStart(4, '0');
    const use = { type: 'tool_use', id: 'toolu_' + n, name: 'Bash', input: { command: 'echo ' + n } };
    const result = { type: 'tool_result', tool_use_id: use.id, content: 'raw result ' + n + ' ' + 'r'.repeat(1200) };
    rows.push(
      { type: 'user', timestamp: at(0), message: { role: 'user', content: 'item ' + n + ' ' + 'q'.repeat(1200) } },
      { type: 'assistant', timestamp: at(1), message: { role: 'assistant', content: [use] } },
      { type: 'user', timestamp: at(2), message: { role: 'user', content: [result] } },
    );
  }
  fs.writeFileSync(path.join(dir, 'long.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  config.set(ctx, 'conv.embedUrl', SPACE);
  await convindex.build(ctx, { embed: false });
  return ctx;
}

function vectorFiles(ctx) {
  const out = {};
  const walk = function (dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.f(16|32)$/.test(e.name)) out[path.relative(ctx.configDir, full)] = fs.readFileSync(full, 'base64');
    }
  };
  walk(convindex.dirOf(ctx));
  return out;
}

const LAYERS = [
  ['main', (ctx, opts) => convindex.build(ctx, Object.assign({ embedOnly: true }, opts)), (report) => report.embedding],
  [
    'raw',
    (ctx, opts) => convindex.embedRaw(ctx, Object.assign({ alongsideMain: true, duty: 100 }, opts)),
    (report) => report,
  ],
];

function runOpts(ends, extra) {
  const opts = { embedPauseMs: 0, maxLoadFactor: 0, minUptimeMin: 0, embedGateCmd: '', post: ends.post };
  return Object.assign(opts, { embedUrl: FAST, sleep: noSleep }, extra);
}

const distinct = (batches) => new Set(batches.flat()).size;

for (const [layer, run, partOf] of LAYERS) {
  test('FAB-4924: a ' + layer + ' batch too big for the time limit is halved and the fast path stays', async () => {
    const ctx = await longConversation(150);
    const sizes = [];
    const ends = endpoints(function (body) {
      sizes.push(body.input.length);
      if (body.input.length > 40) throw timeoutError();
    });
    const report = await run(ctx, runOpts(ends, { embedBatch: 128, embedUrlFallback: true }));
    assert.strictEqual(report.ok, true, JSON.stringify(partOf(report).error));
    assert.strictEqual(partOf(report).fallback, undefined);
    assert.strictEqual(ledger.query(ctx, { kind: 'ane.fallback' }).length, 0);
    assert.strictEqual(ends.answered.space.length, 1, 'only the same-space check went to the space URL');
    const [check, ...rest] = sizes;
    assert.strictEqual(check, 16);
    assert.deepStrictEqual(rest.slice(0, 3), [128, 64, 32], 'two timeouts, then a size that works');
    assert.strictEqual(Math.max(...rest.slice(2)), 32, 'no later request is that big again');

    // Same vectors, same order as a run that never had a timeout.
    const calm = await longConversation(150);
    await run(calm, runOpts(endpoints(noSleep), { embedBatch: 128 }));
    assert.deepStrictEqual(vectorFiles(ctx), vectorFiles(calm));
    assert.ok(Object.keys(vectorFiles(ctx)).length > 0);
  });

  test('FAB-4924: a ' + layer + ' run goes back to the fast path after a while, and no chunk is lost', async () => {
    const ctx = await longConversation(150);
    let now = T0;
    let stopping = false;
    const ends = endpoints(function (body, answered) {
      if (answered.fast.length === 3) stopping = true; // the check and two batches: then the server restarts
      if (stopping && now - T0 < 7 * MINUTE) throw stoppingError();
      stopping = false;
      if (answered.fast.length === 3) answered.fast.push([]);
    });
    const post = async function (url, body) {
      if (url === SPACE) now += MINUTE; // the slow endpoint takes a minute a request
      return ends.post(url, body);
    };
    const opts = runOpts({ post: post }, { embedBatch: 10, embedUrlFallback: true, clock: () => now });
    const report = await run(ctx, opts);
    assert.strictEqual(report.ok, true, JSON.stringify(partOf(report).error));
    assert.strictEqual(partOf(report).fallback.reason, 'transport-error');
    assert.strictEqual(partOf(report).fallback.detail, 'http 503');
    assert.strictEqual(partOf(report).fastPathResumed, 1);
    const events = ledger.query(ctx, { kind: 'ane.fallback' });
    assert.strictEqual(events.length, 1);
    assert.match(events[0].reason, /cause=transport-error why=http-503/);

    // Without the 16 sample texts of the checks, every chunk was embedded once: nothing lost, nothing done twice.
    const real = (batches) => batches.filter((b) => b.length !== 16);
    const fast = real(ends.answered.fast);
    const space = real(ends.answered.space);
    assert.strictEqual(fast.flat().length + space.flat().length, distinct(fast.concat(space)));
    assert.ok(space.length >= 5 && space.length < 10, 'the space URL bridged the gap: ' + space.length);
    assert.ok(fast.length > 2, 'the rest went over the fast path again');
    const calm = await longConversation(150);
    await run(calm, runOpts(endpoints(noSleep), { embedBatch: 10 }));
    assert.deepStrictEqual(vectorFiles(ctx), vectorFiles(calm));

    const stats = convindex.readEmbedUrlStats(ctx);
    assert.strictEqual(stats.lastResult, 'fallback');
    assert.deepStrictEqual(stats.failures, { transport: 1 });
    assert.strictEqual(stats.lastFailure.part, 'transport');
    assert.strictEqual(stats.lastFailure.detail, 'http 503');
  });

  test('FAB-4924: a ' + layer + ' run without fallback keeps its vectors when the server stops', async function () {
    const ctx = await longConversation(60);
    const first = endpoints(function (body, answered) {
      if (answered.fast.length === 4) throw stoppingError();
    });
    const r1 = await run(ctx, runOpts(first, { embedBatch: 10 }));
    assert.strictEqual(r1.ok, false);
    assert.match(partOf(r1).error, /http 503/);
    const second = endpoints(noSleep);
    const r2 = await run(ctx, runOpts(second, { embedBatch: 10 }));
    assert.strictEqual(r2.ok, true, JSON.stringify(partOf(r2).error));
    const kept = first.answered.fast.slice(1).flat();
    const sent = second.answered.fast.slice(1).flat();
    assert.strictEqual(kept.length, 30);
    assert.strictEqual(sent.filter((t) => kept.includes(t)).length, 0, 'the first 30 are not asked again');
    const calm = await longConversation(60);
    await run(calm, runOpts(endpoints(noSleep), { embedBatch: 10 }));
    assert.deepStrictEqual(vectorFiles(ctx), vectorFiles(calm));
  });
}

test('FAB-4924: conv status says which part failed, the vectors or the way to them', async function () {
  const ctx = await longConversation(20);
  const at = (now) => ({ embedUrlFallback: true, maxEmbedSources: 1, clock: () => now });
  const unreachable = () => {
    throw new Error('embed endpoint unreachable (connect ECONNREFUSED)');
  };
  await convindex.build(ctx, runOpts(endpoints(unreachable), { embedOnly: true, ...at(T0) }));
  const other = endpoints(noSleep);
  const post = async function (url, body) {
    const answer = await other.post(url, body);
    if (url === FAST) answer.embeddings.forEach((v) => v.reverse());
    return answer;
  };
  await convindex.embedRaw(ctx, runOpts({ post: post }, { alongsideMain: true, duty: 100, ...at(T0 + 1000) }));
  const stats = convindex.readEmbedUrlStats(ctx);
  assert.deepStrictEqual(stats.failures, { transport: 1, check: 1 });
  assert.deepStrictEqual(stats.lastFailure, {
    part: 'check',
    detail: 'cosine-too-low',
    at: new Date(T0 + 1000).toISOString(),
  });
  const env = Object.assign({}, process.env, { HOME: ctx.home, KEYFLIP_CONFIG_DIR: ctx.configDir, KEYFLIP_VCS: 'off' });
  delete env.KEYFLIP_EMBED_URL;
  const out = cp.spawnSync(process.execPath, [BIN, 'conv', 'status'], { env: env, encoding: 'utf8' });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /embed-url checks: 2 \(0 passed, 0 refused, 2 fallback\) · last fallback\n/);
  assert.match(
    out.stdout,
    /why not: check 1, transport 1 · last: check, other vectors \(cosine-too-low\) at 2026-02-02T02:40:01\.000Z/,
  );
});

test('FAB-4924: the time limit of a request follows the number of its texts', async function () {
  assert.deepStrictEqual([1, 30, 128, 512].map(embed.requestLimitMs), [30_000, 30_000, 128_000, 300_000]);
  const seen = [];
  const post = async function (url, body, timeoutMs) {
    seen.push(timeoutMs);
    return { embeddings: body.input.map(vectorOf) };
  };
  await embed.embed(new Array(128).fill('x'), { url: FAST, post: post });
  await embed.embed(new Array(128).fill('x'), { url: FAST, post: post, timeoutMs: 700 });
  assert.deepStrictEqual(seen, [128_000, 700], 'a limit the caller sets stays');
});

test('FAB-4924: only a timeout makes the next request smaller, and a 503 is asked again', async function () {
  const asked = [];
  const answers = [stoppingError, stoppingError, null, timeoutError, null];
  const post = async function (url, body) {
    asked.push(body.input.length);
    const fail = answers.shift();
    if (fail) throw fail();
    return { embeddings: body.input.map(vectorOf) };
  };
  const size = { max: 8 };
  const pauses = [];
  const hooks = { sleep: async (ms) => pauses.push(ms) };
  const texts = 'abcdefgh'.split('');
  const opts = { url: FAST, post: post };
  assert.strictEqual((await embed.embedSome(texts, opts, size, hooks)).count, 8);
  const got = await embed.embedSome(texts, opts, size, hooks);
  assert.deepStrictEqual(got, { count: 4, vectors: texts.slice(0, 4).map(vectorOf) });
  assert.deepStrictEqual(asked, [8, 8, 8, 8, 4]);
  assert.deepStrictEqual(pauses, [1500, 3000, 1500]);
  assert.strictEqual(size.max, 4);
  // One text that times out stays one text, and three failures are the end.
  const one = { max: 1 };
  const always = { url: FAST, post: () => Promise.reject(timeoutError()) };
  await assert.rejects(embed.embedSome(texts, always, one, hooks), /timed out/);
  assert.strictEqual(one.max, 1);
});

test('FAB-4924: a real server that hangs or stops is told apart', async function () {
  const server = http.createServer(function (req, res) {
    req.resume();
    if (req.url === '/hangs') return;
    res.statusCode = 503;
    res.end('{"error":"server is shutting down; request not computed"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const kindOf = (url) => embed.embed(['x'], { url: url, timeoutMs: 100 }).then(() => null, embed.failureKind);
  try {
    assert.strictEqual(await kindOf(base + '/hangs'), 'timeout');
    assert.strictEqual(await kindOf(base + '/stops'), 'http 503');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  assert.strictEqual(await kindOf(base + '/gone'), 'unreachable');
});

test('FAB-4924: the wait before the fast path is tried again doubles, and other vectors end it', async function () {
  let now = 0;
  let answer = { ok: true };
  const falls = [];
  const link = makeEmbedLink({
    embedUrl: FAST,
    spaceUrl: SPACE,
    fallback: true,
    batchSize: 32,
    clock: () => now,
    check: async () => answer,
    onFallback: (info) => falls.push(info.phase + ':' + info.detail),
  });
  assert.strictEqual(await link.start(['a']), true);
  link.size().max = 8;
  assert.strictEqual(link.failed(timeoutError()), true);
  assert.strictEqual(link.url, null);
  assert.strictEqual(link.size().max, 32, 'the other endpoint has its own batch size');
  now = FIRST_RETRY_MS - 1;
  assert.strictEqual(await link.recheck(), false);
  now = FIRST_RETRY_MS;
  answer = { ok: false, reason: 'transport-error', detail: 'timeout' };
  assert.strictEqual(await link.recheck(), false);
  now += 2 * FIRST_RETRY_MS - 1;
  assert.strictEqual(link.due(), false);
  now += 1;
  answer = { ok: true };
  assert.strictEqual(await link.recheck(), true);
  assert.strictEqual(link.url, FAST);
  assert.strictEqual(link.size().max, 8, 'and the fast one keeps what it learned');
  assert.strictEqual(link.failed(stoppingError()), true);
  assert.deepStrictEqual(falls, ['mid-run:timeout', 'mid-run:http 503']);
  now += MAX_RETRY_MS;
  answer = { ok: false, reason: 'cosine-too-low' };
  assert.strictEqual(await link.recheck(), false);
  now += 100 * MAX_RETRY_MS;
  assert.strictEqual(link.due(), false, 'another model answers there now');
  assert.deepStrictEqual(link.why, { part: 'check', detail: 'cosine-too-low' });
  assert.strictEqual(link.outcome, 'fallback');
});
