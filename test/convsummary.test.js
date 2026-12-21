// FAB-4937: a search reads the search summaries in place of meta.json and vec.json, chooses its space from them, and
// gives the answers of the full files. Synthetic fixtures; the embedding endpoint is a stub.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as convsummary from '../src/convsummary.js';
import { splitQuery } from '../src/convquery.js';
import { TOOLS } from '../src/mcp.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const DIM = 8;
const URL_A = 'http://localhost:1/api/embed';
const TOPICS = ['ALPHA', 'BETA', 'GAMMA'];

const post = async function (url, body) {
  const vec = function (text) {
    const v = new Array(DIM).fill(0.01);
    TOPICS.forEach((t, i) => (v[i] += text.split(t).length - 1));
    v[DIM - 1] += (text.length % 7) / 50;
    return v;
  };
  return { model: body.model, embeddings: body.input.map(vec) };
};

function ctxFor(t, model) {
  const ctx = makeCtx();
  ctx.env = { KEYFLIP_EMBED_URL: URL_A, KEYFLIP_EMBED_MODEL: model || 'model-one' };
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}

function write(ctx, id, text, project) {
  const dir = path.join(ctx.home, '.claude', 'projects', project || '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { type: 'user', cwd: '/work/proj', message: { role: 'user', content: text } },
    { type: 'assistant', message: { role: 'assistant', content: 'answer to ' + text } },
  ];
  fs.writeFileSync(path.join(dir, id + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const build = (ctx, opts) => convindex.build(ctx, Object.assign({ embed: true, post: post }, opts));
const search = (ctx, q, opts) => convindex.search(ctx, q, Object.assign({ mode: 'semantic', post: post }, opts));
const metaFile = (ctx) => convindex.metaPath(ctx);
const summaryOf = (file) => convsummary.fileFor(file);
const answer = (r) => ({
  ok: r.ok,
  reason: r.reason,
  hits: r.hits,
  space: r.space,
  coverage: r.coverage,
  scan: r.scan,
});

// An index with the old model's vectors for every conversation but one and the new model's for all: two stores to
// choose between.
async function twoSpaces(t) {
  const ctx = ctxFor(t);
  for (let i = 0; i < 12; i++) write(ctx, 'src-' + i, TOPICS[i % 3] + ' source number ' + i);
  await build(ctx);
  ctx.env.KEYFLIP_EMBED_MODEL = 'model-two';
  write(ctx, 'late-1', 'GAMMA a late one');
  await build(ctx);
  assert.strictEqual(convindex.resolveSearchSpace(ctx, {}).model, 'model-two');
  return ctx;
}
const newSpaceFile = (ctx) => convindex.spaceVecPath(ctx, convindex.buildSpaceOf(ctx).hash);

// What `fn` opens or looks at, by path.
async function touched(fn) {
  const seen = { read: [], stat: [] };
  const orig = { readFileSync: fs.readFileSync, statSync: fs.statSync };
  fs.readFileSync = (f, ...a) => (seen.read.push(String(f)), orig.readFileSync(f, ...a));
  fs.statSync = (f, ...a) => (seen.stat.push(String(f)), orig.statSync(f, ...a));
  try {
    seen.result = await fn();
  } finally {
    Object.assign(fs, orig);
  }
  seen.full = seen.read.filter((f) => /(?:meta|vec)\.json$/.test(f)).map((f) => path.basename(f));
  seen.vectorStats = seen.stat.filter((f) => /\.f(?:32|16)$/.test(f)).length;
  return seen;
}

function files(root) {
  return fs
    .readdirSync(root, { recursive: true })
    .map((f) => path.join(root, String(f)))
    .filter((f) => fs.statSync(f).isFile());
}

test('a search after a build reads no full list, looks at no vector file and answers as the full files do', async function (t) {
  const ctx = await twoSpaces(t);
  const cases = [
    {},
    { limit: 3 },
    { cwd: '/work' },
    { cwd: '/elsewhere' },
    { apps: ['claude'] },
    { apps: ['codex'] },
    { sinceMs: 1 },
    { ids: ['claude:local:src-1', 'claude:local:src-4'] },
    { excludeSubagents: true },
  ];
  for (const mode of ['semantic', 'hybrid', 'lexical']) {
    for (const c of cases) {
      const opts = Object.assign({ mode: mode }, c);
      const fast = await touched(() => search(ctx, 'BETA source', opts));
      assert.deepStrictEqual(fast.full, [], mode + JSON.stringify(c));
      assert.strictEqual(fast.vectorStats, 0);
      const summaries = [metaFile(ctx), newSpaceFile(ctx)].map(summaryOf);
      summaries.forEach((f) => fs.rmSync(f));
      const full = await search(ctx, 'BETA source', opts);
      const exact = await search(ctx, 'BETA source', Object.assign({ exact: true }, opts));
      assert.deepStrictEqual(answer(fast.result), answer(full), mode + JSON.stringify(c));
      assert.deepStrictEqual(fast.result.hits, exact.hits, mode + JSON.stringify(c));
      await search(ctx, 'BETA', { mode: 'hybrid' }); // both are there again
      summaries.forEach((f) => assert.ok(fs.existsSync(f), f));
    }
  }
});

test('the space chosen from the summaries is the one a look at the files chooses', async function (t) {
  const ctx = await twoSpaces(t);
  const same = function (label) {
    for (const searchSpace of ['auto', 'legacy', 'build']) {
      for (const model of ['model-one', 'model-two', 'model-three']) {
        const opts = { searchSpace: searchSpace, model: model };
        const reads = { _read: { meta: new Map(), space: new Map() } };
        assert.deepStrictEqual(
          convindex.resolveSearchSpace(ctx, Object.assign(reads, opts)),
          convindex.resolveSearchSpace(ctx, opts),
          [label, searchSpace, model].join(' '),
        );
      }
    }
  };
  same('two stores');
  const meta = convindex.readMeta(ctx);
  // an index of before meta.embedding, and one whose old store is gone
  fs.writeFileSync(metaFile(ctx), JSON.stringify(Object.assign({}, meta, { embedding: null })));
  await search(ctx, 'ALPHA');
  assert.ok(convsummary.isCurrent(metaFile(ctx)));
  same('no meta.embedding');
  Object.values(meta.sources).forEach((s) => delete s.vec);
  fs.writeFileSync(metaFile(ctx), JSON.stringify(Object.assign({}, meta, { embedding: null })));
  await search(ctx, 'ALPHA');
  same('one store');
});

test('one store without meta.embedding keeps the model and address its rows name', async function (t) {
  const ctx = ctxFor(t);
  write(ctx, 'src-1', 'ALPHA text');
  await build(ctx);
  const meta = convindex.readMeta(ctx);
  delete meta.embedding;
  fs.writeFileSync(metaFile(ctx), JSON.stringify(meta));
  ctx.env.KEYFLIP_EMBED_MODEL = 'model-two';
  const first = await search(ctx, 'ALPHA');
  assert.ok(convsummary.isCurrent(metaFile(ctx)));
  assert.strictEqual(first.space.model, 'model-one');
  assert.deepStrictEqual(answer(await search(ctx, 'ALPHA')), answer(first));
});

test('a summary that is missing, cut, of another version or of another file is not used, and is made again', async function (t) {
  const ctx = await twoSpaces(t);
  const right = answer(await search(ctx, 'ALPHA source'));
  for (const source of [metaFile(ctx), newSpaceFile(ctx)]) {
    const file = summaryOf(source);
    const good = fs.readFileSync(file);
    const text = good.toString('utf8');
    const bad = {
      missing: null,
      empty: '',
      cut: good.subarray(0, good.length - 9),
      'a line short': text.split('\n').slice(0, 2).join('\n'),
      'another version': text.replace('{"version":' + convsummary.VERSION, '{"version":99'),
      'another file': text.replace(/"stamp":"\d+/, '"stamp":"1'),
      'rows that do not match': text.replace(/"rows":\d+/, '"rows":4'),
      'a column short': text.replace(/"counts":\[\d+,/, '"counts":['),
    };
    for (const name of Object.keys(bad)) {
      if (bad[name] === null) fs.rmSync(file);
      else fs.writeFileSync(file, bad[name]);
      const seen = await touched(() => search(ctx, 'ALPHA source'));
      assert.deepStrictEqual(answer(seen.result), right, name);
      assert.ok(seen.full.includes(path.basename(source)), name + ': the full file was read');
      assert.deepStrictEqual((await touched(() => search(ctx, 'ALPHA source'))).full, [], name + ': made again');
    }
  }
});

test('a meta.json somebody else wrote is seen at once, and a held lock or a closed folder only costs the summary', async function (t) {
  const ctx = await twoSpaces(t);
  await search(ctx, 'ALPHA');
  const meta = convindex.readMeta(ctx);
  meta.sources['claude:local:src-0'].title = 'a title of an older keyflip';
  fs.writeFileSync(metaFile(ctx), JSON.stringify(meta));
  fs.writeFileSync(
    convindex.metaLockPath(ctx),
    JSON.stringify({ pid: process.pid, at: Date.now(), updatedAt: Date.now(), token: 'held' }) + '\n',
  );
  const find = async () => (await search(ctx, 'ALPHA source')).hits.find((h) => h.id === 'claude:local:src-0').title;
  assert.strictEqual(await find(), 'a title of an older keyflip');
  assert.strictEqual(convsummary.isCurrent(metaFile(ctx)), false, 'nothing is written beside a writer');
  fs.rmSync(convindex.metaLockPath(ctx));
  assert.strictEqual(await find(), 'a title of an older keyflip');
  assert.strictEqual(convsummary.isCurrent(metaFile(ctx)), true);
  assert.strictEqual(await find(), 'a title of an older keyflip');
});

test('vectors that are gone from the disk: the search looks at the files, chooses again, and does so once', async function (t) {
  const ctx = await twoSpaces(t);
  const dir = path.join(path.dirname(newSpaceFile(ctx)), 'vectors');
  fs.readdirSync(dir)
    .slice(0, 9)
    .forEach((f) => fs.rmSync(path.join(dir, f)));
  assert.strictEqual(convindex.resolveSearchSpace(ctx, {}).model, 'model-one');
  const first = await touched(() => search(ctx, 'BETA source'));
  assert.strictEqual(first.result.space.model, 'model-one');
  assert.ok(first.vectorStats > 0);
  assert.deepStrictEqual(first.result.hits, (await search(ctx, 'BETA source', { exact: true })).hits);
  const second = await touched(() => search(ctx, 'BETA source'));
  assert.deepStrictEqual(answer(second.result), answer(first.result));
  assert.strictEqual(second.vectorStats, 0, 'what the look found is in the summary');
  await build(ctx); // the next build makes the missing vectors
  const third = await touched(() => search(ctx, 'BETA source'));
  assert.strictEqual(third.result.space.model, 'model-two');
  assert.strictEqual(third.vectorStats, 0);
});

test('a changed conversation is scanned next to the bits of the others, from the summaries alone', async function (t) {
  const ctx = ctxFor(t);
  for (let i = 0; i < 20; i++) write(ctx, 'src-' + i, 'ALPHA source number ' + i);
  await build(ctx);
  const space = path.join(convindex.spaceDir(ctx, convindex.buildSpaceOf(ctx).hash), 'bits.bin');
  const old = fs.readFileSync(space);
  write(ctx, 'src-3', 'BETA replaced wording');
  await build(ctx);
  fs.writeFileSync(space, old);
  const seen = await touched(() => search(ctx, 'BETA'));
  assert.deepStrictEqual(seen.full, []);
  assert.strictEqual(seen.result.scan, 'bits');
  assert.strictEqual(seen.result.hits[0].id, 'claude:local:src-3');
  assert.deepStrictEqual(seen.result.hits, (await search(ctx, 'BETA', { exact: true })).hits);
  // rows read one after the other and rows read by the thread pool are the same rows
  const pooled = await search(ctx, 'BETA', { _rowsSyncMs: -1 });
  assert.strictEqual(pooled.scan, 'bits');
  assert.deepStrictEqual(pooled.hits, seen.result.hits);
});

test('the raw layer is searched from its own summary', async function (t) {
  const ctx = await twoSpaces(t);
  const rctx = convindex.rawCtx(ctx);
  assert.ok(convsummary.isCurrent(metaFile(rctx)));
  for (const mode of ['lexical', 'hybrid']) {
    const fast = await touched(() => search(ctx, 'GAMMA late', { mode: mode, raw: true }));
    assert.deepStrictEqual(fast.full, []);
    fs.rmSync(summaryOf(metaFile(rctx)));
    const full = await search(ctx, 'GAMMA late', { mode: mode, raw: true });
    assert.deepStrictEqual(fast.result.hits, full.hits);
    assert.deepStrictEqual(fast.result.raw, full.raw);
  }
});

test('a forgotten conversation is in no summary, not even one a stop left behind', async function (t) {
  const ctx = await twoSpaces(t);
  const id = 'claude:local:src-7';
  const naming = () => files(convindex.dirOf(ctx)).filter((f) => fs.readFileSync(f).includes(id));
  assert.ok(naming().includes(summaryOf(metaFile(ctx))) && naming().includes(summaryOf(newSpaceFile(ctx))));
  // an older keyflip took it off the vector list and left the summary alone: no write of that list comes any more
  const list = JSON.parse(fs.readFileSync(newSpaceFile(ctx), 'utf8'));
  delete list.rows[id];
  fs.writeFileSync(newSpaceFile(ctx), JSON.stringify(list));
  assert.strictEqual(convindex.forget(ctx, id, { confirm: true }).removed, true);
  assert.deepStrictEqual(naming(), []);
  const seen = await touched(() => search(ctx, 'BETA source'));
  assert.deepStrictEqual(seen.full, ['vec.json']);
  assert.deepStrictEqual(naming(), []);
  assert.ok(seen.result.hits.length && !seen.result.hits.some((h) => h.id === id));
});

test('a title masked by a rescrub is masked in the summary too', async function (t) {
  const ctx = ctxFor(t);
  write(ctx, 'src-1', 'ALPHA plain text');
  await build(ctx);
  const token = 'ghp_' + 'FAKE'.repeat(9);
  const meta = convindex.readMeta(ctx);
  meta.sources['claude:local:src-1'].title = 'title with ' + token;
  fs.writeFileSync(metaFile(ctx), JSON.stringify(meta));
  const chunk = convindex.chunkPath(ctx, 'claude:local:src-1');
  fs.writeFileSync(chunk, fs.readFileSync(chunk, 'utf8').replace('plain', 'plain ' + token));
  await search(ctx, 'ALPHA', { mode: 'lexical' });
  assert.ok(fs.readFileSync(summaryOf(metaFile(ctx)), 'utf8').includes(token), 'the summary has the title');
  await convindex.rescrub(ctx, {});
  assert.deepStrictEqual(
    files(convindex.dirOf(ctx)).filter((f) => fs.readFileSync(f).includes(token)),
    [],
  );
  assert.ok(convsummary.isCurrent(metaFile(ctx)));
});

test('a context block reads the list once for all its hits', async function (t) {
  const ctx = await twoSpaces(t);
  const hits = (await search(ctx, 'ALPHA source')).hits;
  assert.ok(hits.length > 3);
  const seen = await touched(async () => convindex.contextPack(ctx, 'ALPHA source', hits, {}));
  assert.deepStrictEqual(seen.full, []);
  assert.strictEqual(seen.read.filter((f) => path.basename(f) === convsummary.NAME).length, 1);
  assert.ok(seen.result.includes('## 1. [claude] ' + hits[0].title));
});

test('the MCP search does not take stock of the index first, and still says what is missing', async function (t) {
  const run = (name, ctx, args) => TOOLS.find((x) => x.name === name).run(ctx, args);
  const ctx = await twoSpaces(t);
  for (const name of ['keyflip_conv_search', 'keyflip_conv_context']) {
    const seen = await touched(() => run(name, ctx, { query: 'ALPHA source', mode: 'lexical' }));
    assert.deepStrictEqual(seen.full, [], name);
    assert.strictEqual(seen.vectorStats, 0, name);
  }
  const bare = ctxFor(t);
  await assert.rejects(run('keyflip_conv_search', bare, { query: 'x' }), /no conversation index yet/);
  await assert.rejects(run('keyflip_conv_context', bare, { query: 'x' }), /no conversation index yet/);
  write(bare, 'src-1', 'ALPHA text');
  await convindex.build(bare, { embed: false });
  const semantic = { query: 'ALPHA', mode: 'semantic' };
  await assert.rejects(run('keyflip_conv_search', bare, semantic), /no embeddings yet: mode=semantic needs/);
  await assert.rejects(run('keyflip_conv_context', bare, semantic), /no embeddings yet: pass embed=true/);
});

test('a dash word belongs to the query once it has begun, and everything after a bare -- does', function () {
  const values = ['--limit', '--app'];
  const of = (...args) => {
    const r = splitQuery(args, values);
    return [r.query, r.options.join(' ')];
  };
  assert.deepStrictEqual(of('git push', '--force-with-lease'), ['git push --force-with-lease', '']);
  assert.deepStrictEqual(of('java', '-Xmx4g', '--limit', '3', '--lexical'), ['java -Xmx4g', '--limit 3 --lexical']);
  assert.deepStrictEqual(of('--limit', '3', '-p flag of docker'), ['-p flag of docker', '--limit 3']);
  assert.deepStrictEqual(of('--lexical', '--', '--raw', 'layer', '--limit'), ['--raw layer --limit', '--lexical']);
  assert.deepStrictEqual(of('one', '--limit', '--', 'two'), ['one two', '--limit']);
  assert.deepStrictEqual(of('--semantc', 'words'), ['words', ''], 'a mistyped option in front is no text');
  assert.deepStrictEqual(of('a', '-', 'b'), ['a - b', '']);
});

test('conv search and conv context take a query with dash words', async function (t) {
  const ctx = ctxFor(t);
  write(ctx, 'src-1', 'how to run docker with restartpolicy always');
  write(ctx, 'src-2', 'something else about lexical raw layers');
  await convindex.build(ctx, { embed: false });
  const cli = function (...args) {
    const r = spawnSync(process.execPath, [BIN, 'conv'].concat(args), {
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        HOME: ctx.home,
        USERPROFILE: ctx.home,
        KEYFLIP_CONFIG_DIR: ctx.configDir,
        KEYFLIP_TEST_CLAUDE: 'stopped',
      }),
    });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  const one = JSON.parse(cli('search', 'docker', '--restartpolicy', '--lexical', '--json'));
  assert.strictEqual(one.query, 'docker --restartpolicy');
  assert.strictEqual(one.mode, 'lexical');
  assert.deepStrictEqual(
    one.hits.map((h) => h.id),
    ['claude:local:src-1'],
  );
  const two = JSON.parse(cli('search', '--lexical', '--json', '--', '--raw', '--help'));
  assert.strictEqual(two.query, '--raw --help');
  assert.deepStrictEqual(
    two.hits.map((h) => h.id),
    ['claude:local:src-2'],
  );
  assert.match(cli('context', '--lexical', '--', '-restartpolicy'), /Query: -restartpolicy\n[^]*docker/);
});
