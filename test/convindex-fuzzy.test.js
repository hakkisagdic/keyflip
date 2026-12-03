// Turkish folding and typo-tolerant lexical search over the conversation index.
// Synthetic Turkish fixtures only; the embedder is a stub and no network is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as bm25 from '../src/bm25.js';
import * as convindex from '../src/convindex.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function writeClaude(ctx, id, user, assistant) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [{ type: 'user', message: { role: 'user', content: user } }];
  if (assistant) lines.push({ type: 'assistant', message: { role: 'assistant', content: assistant } });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// Every vector is the same, so the semantic list carries no information and only the lexical
// list can decide the order.
function flatPost() {
  return async function (url, body) {
    return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.5)) };
  };
}

function seed(ctx) {
  writeClaude(
    ctx,
    'tr-main',
    'Uygulamalardaki agentların darboğaz sorunu nasıl çözülür?',
    'Önce kuyruk uzunluğunu ölçün, sonra darboğaz olan adımı ayırın.',
  );
  writeClaude(
    ctx,
    'tr-ascii',
    'Veritabanı raporunda darbogaz görünüyor, indeks ekleyelim mi?',
    'İndeks eklemek yeterli olur.',
  );
  writeClaude(ctx, 'tr-user', 'Kullanıcı arayüzündeki buton hizası bozuk.', 'CSS dosyasında hizalamayı düzeltin.');
  writeClaude(ctx, 'tr-near', 'Uygulamalarındaki sürüm notlarını toparlayalım.', 'Not dosyasını güncelledim.');
  writeClaude(ctx, 'tr-bill', 'Fatura raporu için aylık toplamları çıkar.', 'Toplamlar hazır, tabloda darboğaz yok.');
  writeClaude(ctx, 'tr-trip', 'İSTANBUL gezisi için ışık ve ses ekipmanı listesi lazım.', 'Liste ekte.');
  writeClaude(ctx, 'tr-misc', 'Hafta sonu için market alışverişi planı yapalım.', 'Süt, ekmek ve peynir alalım.');
}

function ids(r) {
  return r.hits.map((h) => h.id.replace(/^claude:local:/, ''));
}

function top3(r) {
  return ids(r).slice(0, 3);
}

async function built() {
  const ctx = ctxFor();
  seed(ctx);
  const r = await convindex.build(ctx, {});
  assert.strictEqual(r.ok, true);
  return ctx;
}

test('fold keeps length, maps Turkish letters and tokenize uses it', function () {
  assert.strictEqual(bm25.fold('İSTANBUL ışık'), 'istanbul isik');
  assert.strictEqual(bm25.fold('ÇĞİÖŞÜ çğıöşü'), 'cgiosu cgiosu');
  assert.strictEqual(bm25.fold('Plain ASCII Text'), 'plain ascii text');
  const mixed = 'Darboğaz İÇİN ışık ŞĞÜÖÇ x';
  assert.strictEqual(bm25.fold(mixed).length, mixed.length);
  assert.deepStrictEqual(bm25.tokenize('Darboğaz'), bm25.tokenize('darbogaz'));
  assert.deepStrictEqual(bm25.tokenize('Darboğaz'), ['darbogaz']);
  assert.strictEqual(bm25.TOKEN_VERSION, 2);
});

test('search defaults to hybrid in the CLI and the MCP tool (unchanged)', function () {
  assert.match(fs.readFileSync(path.join(SRC, 'cli.js'), 'utf8'), /convMode\(args\) \|\| 'hybrid'/);
  assert.match(fs.readFileSync(path.join(SRC, 'mcp.js'), 'utf8'), /args\.mode\) !== -1 \? args\.mode : 'hybrid'/);
});

test('owner typo queries bring the right conversation into the top 3', async function () {
  const ctx = await built();
  const cases = [
    ['Uygulsmalardaki', 'tr-main'],
    ['agentlsrın', 'tr-main'],
    ['darbogaz', 'tr-main'],
    ['darboğaz', 'tr-ascii'], // typed with ğ, the document is spelled without it
    ['kullanici', 'tr-user'], // i for ı
    ['KULLANICI', 'tr-user'],
    ['kullanıcı', 'tr-user'],
    ['kulanıcı', 'tr-user'], // a typo AND the Turkish letter
    ['istanbul ısık', 'tr-trip'],
  ];
  for (const [q, want] of cases) {
    const r = convindex.lexical(ctx, q, { limit: 10 });
    assert.strictEqual(r.ok, true);
    assert.ok(top3(r).includes(want), q + ' -> ' + JSON.stringify(ids(r)));
  }
});

test('the typo is named in `fuzzy` and the snippet lands on the matching text', async function () {
  const ctx = await built();
  const r = convindex.lexical(ctx, 'Uygulsmalardaki', { limit: 10 });
  assert.strictEqual(ids(r)[0], 'tr-main');
  assert.ok(r.fuzzy, 'expansion ran');
  assert.deepStrictEqual(Object.keys(r.fuzzy), ['uygulsmalardaki']);
  assert.ok(r.fuzzy.uygulsmalardaki.includes('uygulamalardaki'));
  assert.match(r.hits[0].snippet, /Uygulamalardaki/, 'the original spelling is kept in the snippet');
  const r2 = convindex.lexical(ctx, 'agentlsrın', { limit: 10 });
  assert.ok(r2.fuzzy.agentlsrin.includes('agentlarin'));
  assert.match(r2.hits[0].snippet, /agentların/);
});

test('an exact query ranks its document first and a fuzzy hit never outranks it', async function () {
  const ctx = await built();
  // "uygulamalarindaki" (tr-near) is one edit from "uygulamalardaki" (tr-main).
  const exact = convindex.lexical(ctx, 'uygulamalardaki', { limit: 10 });
  const order = ids(exact);
  assert.strictEqual(order[0], 'tr-main');
  assert.ok(order.includes('tr-near'), 'the near spelling is found, below the exact one');
  assert.ok(order.indexOf('tr-main') < order.indexOf('tr-near'));
  assert.deepStrictEqual(exact.fuzzy, { uygulamalardaki: ['uygulamalarindaki'] });
  assert.ok(exact.hits[0].score > exact.hits[order.indexOf('tr-near')].score);
  // The other way round: the spelling tr-near has is exact for that query.
  const other = convindex.lexical(ctx, 'uygulamalarındaki', { limit: 10 });
  assert.strictEqual(ids(other)[0], 'tr-near');
});

test('hybrid mode (flat stub embedder) also has the right conversation in the top 3', async function () {
  const ctx = await built();
  const b = await convindex.build(ctx, { embed: true, post: flatPost() });
  assert.strictEqual(b.ok, true);
  for (const [q, want] of [
    ['Uygulsmalardaki', 'tr-main'],
    ['agentlsrın', 'tr-main'],
    ['kulanıcı', 'tr-user'],
    ['darboğaz', 'tr-ascii'],
  ]) {
    const r = await convindex.search(ctx, q, { mode: 'hybrid', limit: 10, post: flatPost() });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.mode, 'hybrid');
    assert.ok(top3(r).includes(want), q + ' -> ' + JSON.stringify(ids(r)));
  }
  const typo = await convindex.search(ctx, 'Uygulsmalardaki', { mode: 'hybrid', limit: 10, post: flatPost() });
  assert.ok(typo.fuzzy && typo.fuzzy.uygulsmalardaki, 'hybrid carries the fuzzy note too');
});

test('an exact query that fills the page has no fuzzy field and scans the sidecars once', async function () {
  const ctx = await built();
  const sources = Object.keys(JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8')).sources).length;
  const real = fs.readFileSync;
  let t32Reads = 0;
  fs.readFileSync = function (f) {
    if (typeof f === 'string' && f.endsWith('.t32')) t32Reads++;
    return real.apply(this, arguments);
  };
  let exact;
  let typo;
  try {
    // "darbogaz" is in three conversations and the page is two.
    exact = convindex.lexical(ctx, 'darbogaz', { limit: 2 });
    const exactReads = t32Reads;
    t32Reads = 0;
    typo = convindex.lexical(ctx, 'darbogzz', { limit: 2 });
    assert.strictEqual(exactReads, sources, 'one scan: every sidecar read once');
    assert.strictEqual(t32Reads, 2 * sources, 'a typo needs the second scan');
  } finally {
    fs.readFileSync = real;
  }
  assert.strictEqual(exact.hits.length, 2);
  assert.strictEqual(exact.fuzzy, undefined);
  assert.ok(typo.fuzzy && typo.fuzzy.darbogzz.includes('darbogaz'));
});

test('ensureTokenVersion rebuilds the sidecars once and writes VERSION last', async function () {
  const ctx = await built();
  const tokens = path.join(convindex.dirOf(ctx), 'tokens');
  const version = path.join(tokens, 'VERSION');
  assert.strictEqual(fs.readFileSync(version, 'utf8'), '2', 'a fresh build is stamped');
  // An index from before folding: no VERSION and a stale vocabulary file.
  fs.rmSync(version);
  const key = convindex.keyOf('claude:local:tr-main');
  const voc = path.join(tokens, key + '.voc');
  fs.writeFileSync(voc, 'stale');
  fs.rmSync(path.join(convindex.dirOf(ctx), 'vocab.cache'), { force: true });
  const r = convindex.lexical(ctx, 'darboğaz', { limit: 10 });
  assert.ok(top3(r).includes('tr-main'));
  assert.strictEqual(fs.readFileSync(version, 'utf8'), '2');
  assert.match(fs.readFileSync(voc, 'utf8'), /darbogaz/, 'the vocabulary was regenerated from the chunks');
  assert.strictEqual(convindex.ensureTokenVersion(ctx), false, 'a second call has nothing to do');
  // No index at all: nothing to do and nothing created.
  assert.strictEqual(convindex.ensureTokenVersion(ctxFor()), false);
});

test('loadVocab counts sources, caches in vocab.cache and refreshes after the meta changes', async function () {
  const ctx = await built();
  const cache = path.join(convindex.dirOf(ctx), 'vocab.cache');
  const v1 = convindex.loadVocab(ctx);
  assert.strictEqual(v1.get('darbogaz'), 3, 'three conversations contain it');
  assert.ok(!v1.has('ab'), 'short terms are not kept');
  assert.ok(fs.existsSync(cache));
  assert.strictEqual((fs.statSync(cache).mode & 0o777).toString(8), '600');
  const first = fs.readFileSync(cache, 'utf8');
  const stamp = first.split('\n')[0];
  const st = fs.statSync(convindex.metaPath(ctx));
  assert.strictEqual(stamp, st.size + ':' + st.mtimeMs);
  const mtime = fs.statSync(cache).mtimeMs;
  const v2 = convindex.loadVocab(ctx);
  assert.strictEqual(v2.get('darbogaz'), 3);
  assert.strictEqual(fs.statSync(cache).mtimeMs, mtime, 'the second call reads, it does not rewrite');
  assert.ok(first.includes('darbogaz\t3\n'));

  writeClaude(ctx, 'tr-new', 'Yedekleme betiğinde zamanlayıcı hatası var.', 'Cron satırını düzeltin.');
  await convindex.build(ctx, {});
  const v3 = convindex.loadVocab(ctx);
  assert.ok(v3.has('zamanlayici'), 'a new conversation shows up after the meta changed');
  assert.notStrictEqual(fs.readFileSync(cache, 'utf8').split('\n')[0], stamp, 'the cache carries the new stamp');
});

test('forgetting a conversation removes its vocabulary file', async function () {
  const ctx = await built();
  const voc = convindex.vocPath(ctx, 'claude:local:tr-misc');
  assert.ok(fs.existsSync(voc));
  convindex.forget(ctx, 'tr-misc', { confirm: true });
  assert.ok(!fs.existsSync(voc));
  assert.ok(!convindex.loadVocab(ctx).has('peynir'));
});
