#!/usr/bin/env node
// Step 3: the chunks of every way of cutting, and with the header for the ways of --header-for, made by keyflip's own
// chunker through its hook. Writes one file per run (which chunk texts a conversation has) and the distinct texts to
// embed. A second call replaces all of it.
import fs from 'fs';
import path from 'path';
import { parseArgs } from 'node:util';
import * as convindex from '../../src/convindex.js';
import { fail, lineWriter, outDir, readJson, readLines, sha256, writeJson } from './common.js';

const MODEL = 'Qwen/Qwen3-VL-Embedding-8B';
const LOCAL = { url: 'http://127.0.0.1/api/embed', remote: false };
const { values: args } = parseArgs({
  options: { out: { type: 'string' }, 'header-for': { type: 'string', default: 'all' } },
});
const out = outDir(args.out);
const sample = Array.from(readLines(path.join(out, 'sample.jsonl')));
const ways = fs
  .readdirSync(out)
  .map((f) => (/^pieces-(.+)\.jsonl$/.exec(f) || [])[1])
  .filter(Boolean)
  .sort((a, b) => (b === 'today') - (a === 'today') || (a < b ? -1 : 1));
if (ways[0] !== 'today') fail('pieces-today.jsonl is missing: run split.py first');
const which = args['header-for'];
const headerWays = which === 'all' ? ways : which === 'none' ? [] : which.split(',');
const unknown = headerWays.filter((way) => !ways.includes(way));
if (unknown.length) fail('--header-for: no pieces of "' + unknown.join(', ') + '"; there are ' + ways.join(', '));

const header = (c) => [c.project, c.date, c.title].filter(Boolean).join(' · ');
const embedInput = (text) => convindex.embedInput(text, LOCAL).text.toWellFormed(); // what an index run would send
const texts = new Map(); // hash -> row, in the order they are embedded
function keep(hash, row) {
  const old = texts.get(hash);
  if (!old) texts.set(hash, row);
  else if (row.embed) old.embed = 1;
  return hash;
}

const instruction = convindex.queryInstructionFor(null, MODEL);
const questions = {};
for (const { q, text } of readJson(path.join(out, 'sample.json')).questions) {
  const t = embedInput(text);
  questions[q] = keep(sha256(instruction + '\0' + t), { text: t, embed: 1, instruction: instruction });
}

const runsDir = path.join(out, 'runs');
const newRuns = runsDir + '.tmp';
fs.rmSync(newRuns, { recursive: true, force: true });
fs.mkdirSync(newRuns, { mode: 0o700 });
const runs = [];
for (const withHeader of [false, true]) {
  for (const way of withHeader ? ways.filter((w) => headerWays.includes(w)) : ways) {
    const pieces = new Map();
    for (const row of readLines(path.join(out, 'pieces-' + way + '.jsonl'))) pieces.set(row.h, row.pieces);
    const split = (text) => {
      const list = pieces.get(sha256(text));
      if (!list) fail('pieces-' + way + '.jsonl does not belong to this sample');
      return way === 'today' ? list : list.filter((p) => p.trim()); // keyflip keeps a window of white space too
    };
    const run = { name: way + (withHeader ? '+header' : ''), way: way, header: withHeader, chunks: 0, chars: 0 };
    const writer = lineWriter(path.join(newRuns, run.name + '.jsonl'));
    for (const conv of sample) {
      const rows = convindex.chunkConversation(conv, withHeader ? { split: split, header: header } : { split: split });
      if (way === 'today') {
        const shipped = convindex.chunkConversation(conv, withHeader ? { header: header } : {});
        if (rows.map((r) => r.h).join() !== shipped.map((r) => r.h).join())
          fail('the `today` pieces are not what keyflip cuts today (conversation ' + conv.key + ')');
      }
      const c = rows.map((r) => {
        const text = r.text.toWellFormed();
        const input = embedInput(r.text);
        run.chunks++;
        run.chars += input.length;
        const h = keep(sha256(text), { text: text });
        return [h, input === text ? keep(h, { embed: 1 }) : keep(sha256(input), { text: input, embed: 1 })];
      });
      writer.add({ key: conv.key, c: c });
    }
    writer.done();
    runs.push(run);
    console.log(run.name + ': ' + run.chunks + ' chunks, ' + run.chars + ' characters');
  }
}

// chunks.json goes first and comes back last, so a call that dies in between never leaves a mix of old and new.
fs.rmSync(path.join(out, 'chunks.json'), { force: true });
fs.rmSync(runsDir, { recursive: true, force: true });
fs.renameSync(newRuns, runsDir);
const writer = lineWriter(path.join(out, 'texts.jsonl'));
let embed = 0;
let chars = 0;
for (const [h, row] of texts) {
  writer.add(Object.assign({ h: h }, row));
  if (row.embed) embed++;
  if (row.embed) chars += row.text.length;
}
writer.done();
writeJson(path.join(out, 'chunks.json'), { runs: runs, questions: questions });
console.log('to embed: ' + embed + ' distinct texts, ' + chars + ' characters');
