#!/usr/bin/env node
// Step 1: the conversations the race runs on. The source conversation of every question and random others up to a
// budget, read by keyflip's own loaders and masked like the index build masks them. The known copies of a source are
// only listed. Reads the index and the transcripts, changes neither. Prints counts and ids only.
import fs from 'fs';
import path from 'path';
import { parseArgs } from 'node:util';
import { createContext } from '../../src/context.js';
import * as config from '../../src/config.js';
import * as conversations from '../../src/conversations.js';
import * as convindex from '../../src/convindex.js';
import * as images from '../../src/convimages.js';
import * as profanity from '../../src/profanity.js';
import * as profanityModel from '../../src/profanity-model.js';
import { maskSecrets, SECRET_MARKER } from '../../src/secretscan.js';
import { fail, lineWriter, outDir, readJson, sha256, writeJson } from './common.js';

const text = { type: 'string' };
const { values: args } = parseArgs({
  options: {
    questions: text,
    pieces: text,
    correct: text,
    index: text,
    out: text,
    chunks: { type: 'string', default: '8000' },
    'max-source-chars': { type: 'string', default: '200000' },
    seed: { type: 'string', default: '1' },
  },
});
for (const k of ['questions', 'pieces', 'correct', 'index', 'out']) if (!args[k]) fail('--' + k + ' is missing');
const budget = Number(args.chunks);
if (!(budget > 0)) fail('--chunks must be a number above 0');
const maxSource = Number(args['max-source-chars']);
if (!(maxSource > 0)) fail('--max-source-chars must be a number above 0');
const out = outDir(args.out);
const sampleFile = path.join(out, 'sample.jsonl');
if (fs.existsSync(sampleFile)) fail('there is a sample in ' + out + ' already; take a new directory for a new one');

const indexDir = path.resolve(args.index);
const ctx = Object.assign(createContext({ configDir: path.dirname(indexDir) }), { convIndexDir: indexDir });
const meta = convindex.readMeta(ctx);
if (!meta) fail('no readable meta.json in ' + indexDir);
const forgotten = convindex.forgottenKeysOf(ctx);
const idOf = new Map(); // sha1 key -> conversation id
for (const id of Object.keys(meta.sources)) {
  const key = convindex.keyOf(id);
  if (!forgotten.has(key)) idOf.set(key, id);
}
const discovered = new Map(conversations.discover(ctx, {}).map((s) => [conversations.sourceKey(s), s]));

// ---- the masks of the index build ----
async function makeFilter() {
  if (!config.get(ctx, 'conv.profanityFilter')) return null;
  const wanted = profanity.normalizeModelId(config.get(ctx, 'conv.profanityModel'));
  const model = wanted !== 'off' && profanityModel.getInstalledModel(ctx, wanted) ? wanted : 'off';
  return profanity.createFilter({
    configDir: ctx.configDir,
    model: model,
    threshold: config.get(ctx, 'conv.profanityThreshold'),
    classifier: model === 'off' ? null : await profanityModel.loadLocalClassifier(ctx, model),
  });
}
const filter = await makeFilter();

// A title is often the first message cut at 100 characters, and half a secret matches no pattern. So the masked
// message is cut again; of another long title the last word goes, which is the only one that can be a half.
function safeTitle(conv, clean) {
  const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g; // the loaders drop them from a title too
  const line = (s) => s.replace(control, '').trim().replace(/\s+/g, ' ');
  const title = line(String(conv.title || ''));
  const from = conv.messages.find((m) => title && line(String(m.text || '')).startsWith(title));
  if (from) return line(clean(from.text)).slice(0, title.length);
  return line(clean(title.length < 100 ? title : title.replace(/\s*\S*$/, '')));
}

const count = { source: 0, other: 0, unreadable: 0, fromIndex: 0, asInIndex: 0, cutDifferently: 0, tooBig: 0 };

function load(id, needed) {
  const row = meta.sources[id];
  const src = discovered.get(conversations.sourceKey(row));
  try {
    // No image store is open, so reading copies nothing into it; the labels in the text are the same.
    if (src) return images.withStore(null, () => conversations.load(ctx, src, {}));
    if (!needed) return null;
    return { ...convindex.loadFromIndex(ctx, id), fromIndex: true }; // the transcript is gone, its text is still here
  } catch {
    count.unreadable++;
    return null;
  }
}

const taken = new Map(); // key -> its chunks of today: [{ text, cut }]
const tooLong = new Set(); // sources over --max-source-chars; no random other either
const writer = lineWriter(sampleFile);
let chunks = 0;

async function take(key, role) {
  if (taken.has(key)) return true;
  const id = idOf.get(key);
  const conv = id && !tooLong.has(key) && load(id, role === 'source');
  if (!conv) return false;
  if (role === 'source' && conv.messages.reduce((n, m) => n + String(m.text || '').length, 0) > maxSource) {
    tooLong.add(key);
    return false;
  }
  if (conv.fromIndex) count.fromIndex++;
  const mask = filter ? (await filter.prepare(conv)).mask : null;
  const clean = (s) => maskSecrets(mask ? mask(s).text : s, { marker: SECRET_MARKER }).text;
  const messages = [];
  for (const m of conv.messages) {
    const body = clean(String(m.text || '').trim());
    if (!body) continue;
    messages.push({ role: m.role, ts: m.ts || null, text: body, machine: m.machine === true || undefined });
  }
  const today = convindex.chunkConversation({ messages: messages });
  if (!today.length) return false;
  const hashes = today.map((c) => c.h).join();
  if (
    hashes !==
    convindex
      .chunkConversation(conv, { mask: mask })
      .map((c) => c.h)
      .join()
  )
    count.cutDifferently++;
  if (hashes === (meta.sources[id].chunkHashes || []).join()) count.asInIndex++;
  const long = [];
  const whole = new Set(
    convindex.chunkConversation({ messages: messages }, { split: (t) => (long.push(t), [t]) }).map((c) => c.h),
  );
  writer.add({
    key: key,
    id: id,
    role: role,
    title: safeTitle(conv, clean),
    project: clean(path.basename(conv.cwd || '')),
    date: String(conv.updatedAt || conv.createdAt || '').slice(0, 10),
    messages: messages,
    long: long.map((t) => ({ h: sha256(t), text: t })),
  });
  taken.set(key, role === 'source' ? today.map((c) => ({ text: c.text, cut: !whole.has(c.h) })) : null);
  chunks += today.length;
  count[role]++;
  return true;
}

// Was the piece a question was written from cut out of a long turn, or is it a whole turn (or several)?
function groupOf(piece) {
  const rows = taken.get(convindex.keyOf(piece.id)) || [];
  const t = String(piece.text || '');
  const row = t
    ? rows.find((r) => r.text === t) || (t.length >= 50 ? rows.find((r) => r.text.includes(t)) : null)
    : rows[Number(piece.n)];
  return row ? (row.cut ? 'cut' : 'whole') : 'unknown';
}

const pieceOf = new Map();
for (const p of readJson(args.pieces)) if (!pieceOf.has(String(p.q))) pieceOf.set(String(p.q), p);
const correct = readJson(args.correct);
const written = Object.entries(readJson(args.questions)).filter(([, t]) => String(t || '').trim());
const asked = written.filter(([q]) => pieceOf.has(q));
if (asked.length < written.length) console.log(written.length - asked.length + ' questions left out: no piece');

const questions = [];
const dropped = [];
let leftOut = 0;
for (const [q, t] of asked) {
  const source = convindex.keyOf(pieceOf.get(q).id);
  if (await take(source, 'source')) {
    // The copies are not loaded; one that comes in as a random other, or as another question's source, is correct too.
    const keys = new Set([source].concat((correct[q] && correct[q][1]) || []));
    questions.push({ q: q, text: String(t).trim(), correct: Array.from(keys), group: groupOf(pieceOf.get(q)) });
  } else if (tooLong.has(source)) leftOut++;
  else dropped.push(q);
}

// Random others. One that does not fit is left out, so a single huge chat cannot fill the budget several times.
let state = Number(args.seed) >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let x = Math.imul(state ^ (state >>> 15), state | 1);
  x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const rest = Array.from(idOf.keys())
  .filter((k) => !taken.has(k) && !tooLong.has(k))
  .sort();
for (let i = rest.length - 1; i > 0; i--) {
  const j = Math.floor(random() * (i + 1));
  [rest[i], rest[j]] = [rest[j], rest[i]];
}
for (const key of rest) {
  if (chunks >= budget * 0.99) break;
  if ((meta.sources[idOf.get(key)].chunks || 0) > budget - chunks) count.tooBig++;
  else await take(key, 'other');
}
writer.done();

const rows = Array.from(idOf.values(), (id) => meta.sources[id].chunks || 0);
writeJson(path.join(out, 'sample.json'), {
  seed: Number(args.seed),
  budget: budget,
  maxSourceChars: maxSource,
  chunks: chunks,
  index: { sources: rows.length, chunks: rows.reduce((a, b) => a + b, 0) },
  count: count,
  questions: questions,
  // background.py leaves these out, and every `correct` one above.
  conversations: Array.from(taken.keys()),
  forgotten: Array.from(forgotten.keys()),
});
const groups = (g) => questions.filter((x) => x.group === g).length;
console.log(
  `${questions.length} questions: ${groups('cut')} from a cut turn, ${groups('whole')} from a whole one, ` +
    `${groups('unknown')} unknown`,
);
console.log(`${leftOut} questions left out: their source has more than ${maxSource} characters`);
if (dropped.length) console.log('left out, the source conversation cannot be read: ' + dropped.join(' '));
const copies = new Set(questions.flatMap((x) => x.correct.slice(1)).filter((k) => taken.has(k)));
console.log(
  `${taken.size} conversations with ${chunks} chunks of today: ${count.source} sources, ${count.other} others; ` +
    `${copies.size} of them are listed as a copy`,
);
console.log(
  `${count.asInIndex} are cut exactly as the index has them; read from the index: ${count.fromIndex}, ` +
    `unreadable: ${count.unreadable}, too big for what was left: ${count.tooBig}`,
);
if (count.cutDifferently)
  console.log(`WARNING: ${count.cutDifferently} conversations are cut differently once their text is masked`);
