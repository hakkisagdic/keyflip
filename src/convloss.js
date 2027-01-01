// What an older backup of the conversations holds and a newer one does not (FAB-3638). src/convbackup.js asks before it
// removes an old backup: a store that lost something is backed up like any other, and the last backup from before the
// loss must not go because newer ones took its place.
//
// A chat that the person forgot is no loss, and neither is a line that is masked now. Everything is read from the two
// backups, never from the store.
import fs from 'fs';
import path from 'path';
import * as bm25 from './bm25.js';
import * as convindex from './convindex.js';
import * as conversations from './conversations.js';
import * as images from './convimages.js';
import { lostChunks, withLost } from './convkeep.js';

const rel = (there, file) => path.relative(there.configDir, file).split(path.sep).join('/');

function rowsOf(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
// A chunk that went bad is no copy: not in a newer backup, and in an older one it is nothing to wait for.
const soundIn = (there, id) => convindex.readChunks(convindex.chunkPath(there, id)).filter(convindex.chunkSound);
// The pieces of tool outputs that `chunks` hold: by their place, for one that is masked in another way now, or by their
// words, for one whose place went bad.
const placeOf = (c) => c.ih + ':' + c.p;
function holder(chunks) {
  const have = new Set(chunks.flatMap((c) => [placeOf(c), c.h]));
  return (c) => have.has(placeOf(c)) || have.has(c.h);
}

// Chats of the raw layer whose tool outputs and thinking are gone. An output that two chats share is kept once, by one
// of them, and that can be another one now.
function rawLoss(before, after, forgotten, sameFile) {
  const was = convindex.rawCtx(before);
  const now = convindex.rawCtx(after);
  const oldMeta = convindex.readMeta(was);
  if (!oldMeta) return [];
  const nowRows = (convindex.readMeta(now) || { sources: {} }).sources;
  let open = []; // [a piece of an output, the chat that had it]
  for (const id of Object.keys(oldMeta.sources)) {
    if (forgotten.has(convindex.keyOf(id)) || !oldMeta.sources[id].chunks) continue;
    if (nowRows[id] && sameFile(convindex.chunkPath(was, id))) continue;
    // From the files: the list of references names only what the source still has.
    const has = holder(nowRows[id] ? soundIn(now, id) : []);
    for (const c of soundIn(was, id)) if (!has(c)) open.push([c, id]);
  }
  for (const id of open.length ? Object.keys(nowRows) : []) {
    const has = holder(soundIn(now, id));
    open = open.filter((o) => !has(o[0]));
  }
  return Array.from(new Set(open.map((o) => o[1])));
}

const KEPT_FILES = /^(?:images|cloud-chats|archive|conv-index\/writes\/(?:blobs|events))\//;

// Pictures, pulled chats, packed sessions and recorded writes that are no longer there.
function fileLoss(ctx, before, oldMeta, oldFiles, newFiles, forgotten) {
  const gone = Array.from(oldFiles.keys()).filter((f) => KEPT_FILES.test(f) && !newFiles.has(f));
  if (!gone.length) return gone;
  const forgottenRows = Object.keys((oldMeta && oldMeta.sources) || {}).filter((id) =>
    forgotten.has(convindex.keyOf(id)),
  );
  // Files that went with a forgotten chat: its pictures, its own copy, what it wrote.
  const theirs = new Set();
  const labels = new Set();
  for (const id of forgottenRows) {
    if (oldMeta.sources[id].path) theirs.add(rel(ctx, oldMeta.sources[id].path));
    for (const c of rowsOf(convindex.chunkPath(before, id))) {
      const refs = images.chunkImageRefs(c);
      for (const h of refs.full.concat(refs.short)) labels.add(h.slice(0, 16));
    }
  }
  return gone.filter((f) => {
    if (theirs.has(f)) return false;
    if (f.startsWith('images/')) return !labels.has(path.posix.basename(f).slice(0, 16));
    if (f.startsWith('conv-index/')) return !forgottenRows.length;
    // A session that was unpacked again is back where Claude Code reads it.
    const live = f.startsWith('archive/') && conversations.liveOfArchived(ctx, path.join(ctx.configDir, f));
    return !(live && fs.existsSync(live));
  });
}

/**
 * @param {any} ctx this machine's store: for the paths of its files
 * @param {any} before the older backup, as a ctx
 * @param {any} after the newer one
 * @param {Map<string, {s: number, h: string}>} oldFiles
 * @param {Map<string, {s: number, h: string}>} newFiles
 * @returns {{ chats: string[], files: string[] }}
 */
function compare(ctx, before, after, oldFiles, newFiles) {
  const forgotten = convindex.readForgotten(after);
  const oldMeta = convindex.readMeta(before);
  const newMeta = convindex.readMeta(after);
  const rows = (newMeta && newMeta.sources) || {};
  const byKey = new Map(Object.keys(rows).map((id) => [conversations.sourceKey(rows[id]), id]));
  const sameFile = (file) => {
    const a = oldFiles.get(rel(before, file));
    const b = newFiles.get(rel(before, file));
    return !!a && !!b && a.h === b.h;
  };
  const chats = new Set();
  for (const id of Object.keys((oldMeta && oldMeta.sources) || {})) {
    const row = oldMeta.sources[id];
    if (forgotten.has(convindex.keyOf(id)) || !row.chunks) continue;
    const now = rows[id] ? id : byKey.get(conversations.sourceKey(row));
    if (now === id && sameFile(convindex.chunkPath(before, id))) continue;
    if (!now || lostChunks(soundIn(before, id), soundIn(after, now), convindex.CHUNK_OVERLAP).length) chats.add(id);
  }
  for (const id of rawLoss(before, after, forgotten, sameFile)) chats.add(id);
  return { chats: Array.from(chats), files: fileLoss(ctx, before, oldMeta, oldFiles, newFiles, forgotten) };
}

// The chunks of this row that are what they were when they were written. `all`: is that every one?
function soundChunks(lctx, row) {
  if (!row || !row.chunks) return { chunks: [], all: false };
  const chunks = convindex.readChunks(convindex.chunkPath(lctx, row.id));
  const good = chunks.slice(0, row.chunks).filter(convindex.chunkSound);
  return { chunks: good, all: good.length === row.chunks };
}

function copyOver(of, from, to, id) {
  const dest = of(to, id);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.rmSync(dest, { force: true });
  if (fs.existsSync(of(from, id))) fs.copyFileSync(of(from, id), dest);
}

// The rows of one layer: those of `from` that `to` does not have, or has less of, go over with their files.
// `less(old, now)`: does `now` lack something of `old`? Then `both` makes one of the two, and
// `fields` what its row says of it.
function layerOver(from, to, wanted, less, both, fields) {
  const theirs = convindex.readMeta(from);
  const mine = convindex.readMeta(to);
  const done = [];
  if (!theirs || !mine) return done;
  for (const id of Object.keys(theirs.sources)) {
    const row = theirs.sources[id];
    if (!wanted(id, row)) continue;
    const theirChunks = soundChunks(from, row);
    let chunks = theirChunks.chunks;
    if (!chunks.length) continue;
    // Some of them went bad: the others are taken by themselves.
    let joined = theirChunks.all ? null : chunks;
    if (mine.sources[id]) {
      const old = soundChunks(to, mine.sources[id]).chunks;
      if (!less(chunks, old)) continue;
      if (less(old, chunks)) joined = both(old, chunks);
    }
    copyOver(convindex.chunkPath, from, to, id);
    // The word lists are made again by fillIn(), the vectors by the next embedding.
    for (const of of [convindex.tokenPath, convindex.vocPath, convindex.vectorPath, convindex.rawVectorPath])
      fs.rmSync(of(to, id), { force: true });
    convindex.dropSourceVectorsAllSpaces(to, id);
    mine.sources[id] = Object.assign({}, row, { vec: null });
    if (joined) {
      chunks = joined;
      const bytes = convindex._writeChunkFiles(to, id, chunks);
      Object.assign(mine.sources[id], { chunks: chunks.length, chunkBytes: bytes }, fields(row, chunks, to));
    }
    delete mine.sources[id].oldVec;
    done.push({ id: id, chunks: chunks });
  }
  if (!done.length) return done;
  mine.stats = convindex._countStats(mine.sources);
  convindex._writeMetaFile(to, mine, false);
  return done;
}

const mainFields = (row, chunks) => ({
  chunkHashes: chunks.map((c) => c.h),
  held: row.held || { messages: (row.counts && row.counts.messages) || 0 },
  images: convindex.imageCount(chunks),
});
const rawFields = (row, chunks, rctx) => {
  const bytes = fs.statSync(convindex.chunkPath(rctx, row.id)).size;
  const tokBytes = fs.statSync(convindex.tokenPath(rctx, row.id)).size;
  return { bytes: bytes, tokBytes: tokBytes, hash: 'raw:' + chunks.length + ':' + bytes };
};

// One list of what the tools of a chat wrote, from two: an output whose chunks are in its file is its own.
function joinRefs(rctx, id, old, now, chunks) {
  const own = new Set(chunks.map((c) => c.ih));
  const refs = new Map();
  for (const r of now.concat(old || []))
    if (!refs.has(r.h)) refs.set(r.h, Object.assign({}, r, { o: own.has(r.h) ? 1 : 0 }));
  for (const c of chunks) if (!refs.has(c.ih)) refs.set(c.ih, { h: c.ih, k: c.k, ts: c.ts || undefined, o: 1 });
  writeLines(convindex.rawRefsPath(rctx, id), Array.from(refs.values()));
}

function writeLines(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
}

/**
 * Before the index of a backup takes the place of the one here: the chats that came after the backup, and those that
 * grew since, are taken over, as far as their files here are whole. Their own files may be deleted by now. Vectors are
 * made again.
 * @param {any} from the index that is here
 * @param {any} to the one of the backup, not in its place yet
 * @returns {number} how many
 */
function bringOver(from, to) {
  const forgotten = convindex.readForgotten(to);
  const isKept = (id) => !forgotten.has(convindex.keyOf(id));
  const lacks = (old, now) => !!old.length && lostChunks(old, now, convindex.CHUNK_OVERLAP).length > 0;
  const both = (old, now) => withLost(old, now, convindex.CHUNK_OVERLAP).chunks;
  const brought = new Set(layerOver(from, to, isKept, lacks, both, mainFields).map((d) => d.id));
  const meta = convindex.readMeta(to);
  const outputs = (old, now) => {
    const has = holder(now);
    return old.some((c) => !has(c));
  };
  const rto = convindex.rawCtx(to);
  const rfrom = convindex.rawCtx(from);
  const isThere = (id) => isKept(id) && !!meta && !!meta.sources[id];
  // The outputs of a chat have no order of their own.
  const all = (old, now) => {
    const has = holder(old);
    const items = new Map(); // the pieces of one output stay together
    for (const c of old.concat(now.filter((c) => !has(c)))) items.set(c.ih, (items.get(c.ih) || []).concat(c));
    const chunks = Array.from(items.values()).flatMap((list) => list.sort((a, b) => a.p - b.p));
    return chunks.map((c, n) => Object.assign({}, c, { n: n }));
  };
  const refsBefore = new Map();
  const refsOf = (rctx, id) => rowsOf(convindex.rawRefsPath(rctx, id));
  for (const id of Object.keys((convindex.readMeta(rfrom) || { sources: {} }).sources))
    if (isThere(id)) refsBefore.set(id, refsOf(rto, id));
  const raw = layerOver(rfrom, rto, isThere, outputs, all, rawFields);
  if (raw.length) {
    const stored = convindex.loadRawStored(rto);
    for (const d of raw) {
      brought.add(d.id);
      joinRefs(rto, d.id, refsBefore.get(d.id), refsOf(rfrom, d.id), d.chunks);
      for (const c of d.chunks) stored.add(Buffer.from(String(c.ih).slice(0, 32), 'hex').toString('latin1'));
    }
    fs.writeFileSync(convindex._rawStoredPath(rto), Buffer.from(Array.from(stored).join(''), 'latin1'), {
      mode: 0o600,
    });
  }
  return brought.size;
}

/**
 * What an index that is not in its place yet lacks and its chunks still tell: the word lists that a search reads, and the
 * lists of what each chat's tools wrote.
 * @param {any} ctx
 */
function fillIn(ctx) {
  const rctx = convindex.rawCtx(ctx);
  for (const lctx of [ctx, rctx]) {
    const meta = convindex.readMeta(lctx);
    if (!meta) continue;
    const version = path.join(convindex.dirOf(lctx), 'tokens', 'VERSION');
    let current = false;
    try {
      current = fs.readFileSync(version, 'utf8').trim() === String(bm25.TOKEN_VERSION);
    } catch {
      /* the first search makes all of them */
    }
    for (const id of Object.keys(meta.sources)) {
      if (!meta.sources[id].chunks) continue;
      const words = fs.existsSync(convindex.tokenPath(lctx, id)) && fs.existsSync(convindex.vocPath(lctx, id));
      const refs = lctx !== rctx || fs.existsSync(convindex.rawRefsPath(lctx, id));
      if ((words || !current) && refs) continue;
      const { chunks, all } = soundChunks(lctx, meta.sources[id]);
      if (!all) continue;
      if (!words && current) convindex._writeTokenFiles(lctx, id, chunks);
      if (!refs) joinRefs(lctx, id, [], [], chunks);
    }
  }
}

export { compare, bringOver, fillIn };
