// Can the backup of the conversations be relied on (FAB-3638)? Twelve days in which nearly everything goes wrong: apps
// delete and cut their chats, files of the index and copies on the backup disk go bad, rows and lists vanish. At the end
// the newest state is put back, and every line, every tool output and every picture that was ever indexed must be there.
// All chats here are made up. More of it: KEYFLIP_TRIAL_SEEDS=30 node --test test/convbackup-trial.test.js
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convbackup from '../src/convbackup.js';
import * as convindex from '../src/convindex.js';
import * as convverify from '../src/convverify.js';
import * as images from '../src/convimages.js';

const SEEDS = Number(process.env.KEYFLIP_TRIAL_SEEDS) || 3;
const DAYS = 12;
const FIRST = 25;

function world(t, seed) {
  let x = seed * 104729 + 7;
  const next = (n) => (x = (x * 48271) % 2147483647) % n;
  const pick = (list) => list[next(list.length)];
  const ctx = makeCtx();
  ctx.env = {};
  let at = Date.parse('2026-12-01T08:00:00Z');
  ctx.now = () => new Date(at).toISOString();
  ctx.disk = fs.mkdtempSync(path.join(path.dirname(ctx.home), 'kf-trial-disk-'));
  t.after(() => [ctx.home, ctx.disk].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  config.set(ctx, 'conv.backupDir', ctx.disk);
  config.set(ctx, 'conv.backupKeep', 3);
  const truth = { lines: new Map(), outputs: new Map(), pictures: new Map() }; // what must be there -> which chat
  const chats = [];
  let n = 0;
  const row = (type, content) =>
    JSON.stringify({ type, timestamp: ctx.now(), cwd: '/work', message: { role: type, content } });
  function turn(chat) {
    const line = () => 'line' + n++ + ' ' + Array.from({ length: 1 + next(60) }, () => 'w' + n++).join(' ');
    const said = Array.from({ length: 1 + next(4) }, line);
    const answered = Array.from({ length: 1 + next(6) }, line);
    const output = 'output' + n++ + ' ' + Array.from({ length: next(400) }, () => 'o' + n++).join(' ');
    const content = [{ type: 'text', text: said.join('\n') }];
    if (!next(6)) {
      const png = Buffer.concat([
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ', 'base64'),
        crypto.createHash('sha512').update(String(n++)).digest(),
      ]);
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
      });
      chat.fresh.pictures.push(images.sha256(png));
    }
    chat.fresh.lines.push(...said, ...answered);
    const id = 't' + n++;
    chat.fresh.outputs.push(output, 'command: run' + id);
    chat.rows.push(
      row('user', content),
      row('assistant', [
        { type: 'text', text: answered.join('\n') },
        { type: 'tool_use', id: id, name: 'Bash', input: { command: 'run' + id } },
      ]),
      row('user', [{ type: 'tool_result', tool_use_id: id, content: output }]),
    );
  }
  const fileOf = (i) =>
    path.join(
      ctx.home,
      '.claude',
      'projects',
      '-work',
      String(i).padStart(8, '0') + '-2222-4333-8444-555555555555.jsonl',
    );
  const idOf = (i) => 'claude:local:' + path.basename(fileOf(i), '.jsonl');
  const save = (chat) => {
    fs.mkdirSync(path.dirname(fileOf(chat.i)), { recursive: true });
    fs.writeFileSync(fileOf(chat.i), chat.rows.join('\n') + '\n');
  };
  const add = () => {
    const chat = { i: chats.length, rows: [], gone: false, fresh: { lines: [], outputs: [], pictures: [] } };
    chats.push(chat);
    for (let k = 1 + next(5); k > 0; k--) turn(chat);
    save(chat);
  };
  const settle = () =>
    chats.forEach((chat) => {
      for (const kind of Object.keys(truth)) for (const v of chat.fresh[kind].splice(0)) truth[kind].set(v, chat.i);
    });
  return { ctx, next, pick, truth, chats, turn, save, add, fileOf, idOf, settle, day: () => (at += 25 * 3600000) };
}

function missing(w) {
  const { ctx, truth, idOf } = w;
  const out = [];
  const meta = convindex.readMeta(ctx);
  const text = new Map();
  for (const [line, i] of truth.lines) {
    if (!text.has(i)) {
      let messages = [];
      try {
        messages = convindex.loadFromIndex(ctx, idOf(i), { meta: meta }).messages;
      } catch {
        /* no row, or nothing to read in its file */
      }
      text.set(i, new Set(messages.flatMap((m) => m.text.split('\n').map((l) => l.trim()))));
    }
    if (!text.get(i).has(line)) out.push('line of ' + i + ': ' + line.slice(0, 20));
  }
  const rctx = convindex.rawCtx(ctx);
  const raw = convindex.readMeta(rctx);
  const words = new Set(); // no two are the same in all of the trial
  for (const id of Object.keys(raw.sources))
    for (const c of convindex.readChunks(convindex.chunkPath(rctx, id)))
      for (const word of c.text.split(/\s+/)) words.add(word);
  for (const [o, i] of truth.outputs)
    if (
      !o
        .trim()
        .split(' ')
        .every((word) => words.has(word))
    )
      out.push('output of ' + i + ': ' + o.slice(0, 12));
  for (const [hash, i] of truth.pictures) {
    const file = images.storeFind(images.storeDir(ctx.configDir), hash);
    if (!file || images.sha256(fs.readFileSync(file)) !== hash) out.push('picture of ' + i);
  }
  return out;
}

const cut = (file, w) => {
  const size = fs.statSync(file).size;
  fs.truncateSync(file, w.next(size || 1));
};
const flip = (file, w, quiet) => {
  const st = fs.statSync(file);
  const bytes = fs.readFileSync(file);
  if (!bytes.length) return;
  bytes[w.next(bytes.length)] ^= 1;
  // Not over the file: on the backup disk its bytes are shared, and that is what goes bad there.
  fs.writeFileSync(file, bytes);
  if (quiet) fs.utimesSync(file, st.atime, st.mtime);
};
const filesIn = (dir) =>
  fs
    .readdirSync(dir, { recursive: true })
    .map((f) => path.join(dir, String(f)))
    .filter((f) => fs.statSync(f).isFile());

for (let seed = 1; seed <= SEEDS; seed++) {
  test('twelve bad days, then a restore: no line, output or picture is missing (' + seed + ')', async (t) => {
    const w = world(t, seed);
    const { ctx } = w;
    const index = async () => {
      const r = await convindex.build(ctx, { embed: false });
      assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    };
    const backup = () => {
      const r = convbackup.afterIndex(ctx);
      assert.strictEqual(r && r.ok, true, JSON.stringify(r));
      return r;
    };
    for (let i = 0; i < FIRST; i++) w.add();
    await index();
    w.settle();
    backup();
    let seen = 0;
    for (let d = 0; d < DAYS; d++) {
      w.day();
      // The apps: new chats, longer ones, deleted ones, ones that are cut or emptied and gone on with.
      w.add();
      w.chats[w.chats.length - 1].day = d;
      for (let k = 0; k < 4; k++) {
        const chat = w.pick(w.chats);
        // One change a day: what an app writes and takes back before the index saw it was never there.
        if (chat.gone || chat.day === d) continue;
        chat.day = d;
        const what = w.next(4);
        if (what === 0) {
          fs.rmSync(w.fileOf(chat.i));
          chat.gone = true;
          continue;
        }
        if (what === 1) chat.rows = chat.rows.slice(0, w.next(chat.rows.length + 1));
        if (what !== 1 || w.next(2)) w.turn(chat);
        w.save(chat);
      }
      await index();
      w.settle();
      assert.deepStrictEqual(d < 1 ? missing(w) : [], [], 'the index itself lost nothing yet');
      seen += backup().damagedHere.length;
      // Something in the store goes bad after its backup.
      const store = path.join(ctx.configDir, 'conv-index');
      const layer = w.pick([store, path.join(store, 'raw')]);
      const chunkFile = w.pick(filesIn(path.join(layer, 'chunks')));
      const harm = w.next(7);
      if (harm === 0) cut(chunkFile, w);
      if (harm === 1) flip(chunkFile, w, false);
      if (harm === 2) fs.rmSync(chunkFile);
      if (harm === 3) {
        const pictures = filesIn(images.storeDir(ctx.configDir));
        if (pictures.length) w.pick([cut, flip, (f) => fs.rmSync(f)])(w.pick(pictures), w);
      }
      if (harm === 4) {
        const file = path.join(layer, 'meta.json');
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (let k = 0; k < 3; k++) delete meta.sources[w.pick(Object.keys(meta.sources))];
        fs.writeFileSync(file, JSON.stringify(meta));
      }
      if (harm === 5) cut(path.join(layer, 'meta.json'), w);
      if (harm === 6) fs.rmSync(path.join(store, 'raw', w.pick(['refs', 'tokens'])), { recursive: true });
      // And now and then a copy on the backup disk, of a file that is whole here.
      if (!w.next(3)) {
        const newest = convbackup.list(ctx)[0].path;
        const copy = w.pick(filesIn(path.join(newest, 'conv-index', 'tokens')));
        flip(copy, w, true);
      }
    }
    w.day();
    await index();
    const before = missing(w);
    backup();
    const r = convbackup.restore(ctx, { confirm: true });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(missing(w), [], 'after the restore');
    await index();
    assert.deepStrictEqual(missing(w), [], 'after the next index run');
    const v = convverify.verify(ctx, { deep: true });
    // Of a chat whose own file is gone and whose lists went with the row, nobody can say that nothing is missing. That is
    // said, and no fault here: all of it was counted above.
    const unsure = (g) => g.gone && !g.damaged && !g.raw && String(g.kinds) === 'raw';
    assert.deepStrictEqual(v.gaps.filter((g) => !unsure(g)).slice(0, 2), []);
    assert.deepStrictEqual([v.stores, v.damagedMeta], [[], undefined]);
    w.day();
    const last = backup();
    assert.strictEqual(last.lost, undefined, JSON.stringify(last.lost));
    t.diagnostic(
      [w.truth.lines.size + ' lines', w.truth.outputs.size + ' outputs', w.truth.pictures.size + ' pictures'].join(
        ', ',
      ) +
        '; missing before the restore: ' +
        before.length +
        '; damaged files seen by backups: ' +
        seen,
    );
  });
}
