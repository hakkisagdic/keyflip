#!/usr/bin/env node
// The part of score.py that must be keyflip's own code: src/bm25.js, the float16 decoder and rrf() of the index, plus
// an exact cosine. Reads the output directory, prints JSON: per run and ranking the conversations found, best first.
// In every list a conversation stands once, with its best chunk, as in `conv search`.
import fs from 'fs';
import path from 'path';
import * as bm25 from '../../src/bm25.js';
import { decodeF16, rrf } from '../../src/convindex.js';
import { fail, readJson, readLines } from './common.js';

const DEPTH = 50; // what a hybrid search takes from each list; background.py keeps 60
const INDEX = 'vectors in the whole index';
const out = process.argv[2];
const weights = process.argv.slice(3).map((w) => w.split(':').map(Number)); // words : vectors
const { runs, questions: queryHash } = readJson(path.join(out, 'chunks.json'));
const questions = readJson(path.join(out, 'sample.json')).questions;
const backgroundFile = path.join(out, 'background.json'); // question -> [cosine, conversation], from the real index
const background = fs.existsSync(backgroundFile) ? readJson(backgroundFile).questions : null;
if (background && !questions.every((x) => background[x.q])) fail('background.json does not belong to this sample');
const terms = questions.map((x) => Array.from(new Set(bm25.tokenize(x.text))));
const known = new Set(terms.flat());

// Word counts per text, only for words some question has: scores() needs the length of a text and those.
const words = new Map();
const wanted = new Set();
for (const row of readLines(path.join(out, 'texts.jsonl'))) {
  if (row.embed) wanted.add(row.h);
  if (row.instruction) continue;
  const toks = bm25.tokenize(row.text);
  const tf = new Map();
  for (const t of toks) if (known.has(t)) tf.set(t, (tf.get(t) || 0) + 1);
  words.set(row.h, { length: toks.length, tf: tf });
}
// Stands for the token array of a text in bm25.scores(), which reads its length and walks it.
const tokensOf = (w, list) => ({
  length: w.length,
  forEach: (fn) => {
    for (const t of list) for (let n = w.tf.get(t) || 0; n > 0; n--) fn(t);
  },
});

// Every vector file: one JSON line { dim, hashes }, then the float16 rows.
function* vectors() {
  const dir = path.join(out, 'vectors');
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    if (!f.endsWith('.f16')) continue;
    const buf = fs.readFileSync(path.join(dir, f));
    const nl = buf.indexOf(10);
    const { dim, hashes } = JSON.parse(buf.toString('utf8', 0, nl));
    const all = decodeF16(buf.subarray(nl + 1));
    for (let i = 0; i < hashes.length; i++) {
      if (!wanted.has(hashes[i])) continue;
      const v = all.subarray(i * dim, (i + 1) * dim);
      let norm = 0;
      for (let j = 0; j < dim; j++) norm += v[j] * v[j];
      yield { h: hashes[i], v: v, norm: Math.sqrt(norm) };
    }
  }
}
const isQuery = new Set(Object.values(queryHash));
const queryVec = new Map();
for (const x of vectors()) if (isQuery.has(x.h)) queryVec.set(x.h, { v: x.v.slice(), norm: x.norm });
const queries = questions.map((x) => queryVec.get(queryHash[x.q]));
const cosine = new Map(); // text -> its cosine with every question
if (queries.every(Boolean)) {
  for (const x of vectors()) {
    if (isQuery.has(x.h)) continue;
    const row = new Float64Array(queries.length);
    for (let k = 0; k < queries.length; k++) {
      const q = queries[k];
      let dot = 0;
      for (let j = 0; j < x.v.length; j++) dot += x.v[j] * q.v[j];
      row[k] = x.norm && q.norm ? dot / (x.norm * q.norm) : 0;
    }
    cosine.set(x.h, row);
  }
}

// Best first; the first chunk of every conversation stays.
function perConversation(hits) {
  const seen = new Set();
  const list = [];
  for (const h of hits) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    list.push(h);
    if (list.length === DEPTH) break;
  }
  return list;
}

const result = {};
for (const run of runs) {
  const chunks = [];
  for (const row of readLines(path.join(out, 'runs', run.name + '.jsonl')))
    row.c.forEach(([h, e], i) => chunks.push({ id: row.key, chunk: i, h: h, e: e }));
  const missing = chunks.filter((c) => !cosine.has(c.e)).length;
  const lists = { bm25: {} };
  const names = ['vectors'].concat(background ? INDEX : [], process.argv.slice(3));
  if (!missing) for (const name of names) lists[name] = {};
  questions.forEach((x, k) => {
    const docs = chunks.map((c) => ({ id: c, toks: tokensOf(words.get(c.h), terms[k]) }));
    const lex = perConversation(
      bm25.scores(docs, x.text).map((s) => ({ id: s.id.id, chunk: s.id.chunk, score: s.score })),
    );
    lists.bm25[x.q] = lex.map((h) => h.id);
    if (missing) return;
    const nearest = (hits) => perConversation(hits.sort((a, b) => b.score - a.score));
    const sem = nearest(chunks.map((c) => ({ id: c.id, chunk: c.chunk, score: cosine.get(c.e)[k] })));
    lists.vectors[x.q] = sem.map((h) => h.id);
    if (background) {
      const others = background[x.q].map(([score, key]) => ({ id: key, score: score }));
      lists[INDEX][x.q] = nearest(sem.concat(others)).map((h) => h.id);
    }
    weights.forEach((w, i) => {
      lists[process.argv[3 + i]][x.q] = rrf([lex, sem], DEPTH, 1, w).hits.map((h) => h.id);
    });
  });
  result[run.name] = { missing: missing, lists: lists };
}
process.stdout.write(JSON.stringify(result));
