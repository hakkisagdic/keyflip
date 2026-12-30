// What an older backup of the conversations holds and a newer one does not (FAB-3638). src/convbackup.js asks before it
// removes an old backup: a store that lost something is backed up like any other, and the last backup from before the
// loss must not go because newer ones took its place.
//
// A chat that the person forgot is no loss, and neither is a line that is masked now. Everything is read from the two
// backups, never from the store.
import fs from 'fs';
import path from 'path';
import * as convindex from './convindex.js';
import * as conversations from './conversations.js';
import * as images from './convimages.js';

const rel = (there, file) => path.relative(there.configDir, file).split(path.sep).join('/');

function linesOf(there, id, meta) {
  const out = [];
  let conv;
  try {
    conv = convindex.loadFromIndex(there, id, { meta: meta });
  } catch {
    return out;
  }
  for (const m of conv.messages) for (const l of String(m.text || '').split('\n')) if (l.trim()) out.push(l.trim());
  return out;
}

// The lines of `was` that are not in `now`. A line with another mask in it (profanity, a secret) is the same line: as
// many words, and more than half of them in the same places.
function missingLines(was, now) {
  const have = new Set(now);
  const gone = was.filter((l) => !have.has(l));
  if (!gone.length) return gone;
  const had = new Set(was);
  const changed = new Map(); // number of words -> the new lines with as many
  for (const l of now) {
    if (had.has(l)) continue;
    const words = l.split(/\s+/);
    if (!changed.has(words.length)) changed.set(words.length, []);
    changed.get(words.length).push(words);
  }
  return gone.filter((l) => {
    const words = l.split(/\s+/);
    return !(changed.get(words.length) || []).some(
      (other) => other.filter((w, i) => w === words[i]).length * 2 > words.length,
    );
  });
}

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
const ownedOf = (rctx, id) =>
  rowsOf(convindex.rawRefsPath(rctx, id))
    .filter((r) => r.o === 1)
    .map((r) => r.h);

// Chats of the raw layer whose tool outputs and thinking are gone. An output that two chats share is kept once, by one
// of them, and that can be another one now.
function rawLoss(before, after, forgotten, sameFile) {
  const was = convindex.rawCtx(before);
  const now = convindex.rawCtx(after);
  const oldMeta = convindex.readMeta(was);
  if (!oldMeta) return [];
  const nowRows = (convindex.readMeta(now) || { sources: {} }).sources;
  const open = new Map(); // hash of an output -> the chat that had it
  for (const id of Object.keys(oldMeta.sources)) {
    if (forgotten.has(convindex.keyOf(id)) || !oldMeta.sources[id].chunks) continue;
    if (nowRows[id] && sameFile(convindex.chunkPath(was, id), convindex.rawRefsPath(was, id))) continue;
    const have = new Set(nowRows[id] ? ownedOf(now, id) : []);
    for (const h of ownedOf(was, id)) if (!have.has(h)) open.set(h, id);
  }
  if (open.size) for (const id of Object.keys(nowRows)) for (const h of ownedOf(now, id)) open.delete(h);
  return Array.from(new Set(open.values()));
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
  const sameFile = (...files) =>
    files.every((file) => {
      const a = oldFiles.get(rel(before, file));
      const b = newFiles.get(rel(before, file));
      return !!a && !!b && a.h === b.h;
    });
  const chats = new Set();
  for (const id of Object.keys((oldMeta && oldMeta.sources) || {})) {
    const row = oldMeta.sources[id];
    if (forgotten.has(convindex.keyOf(id)) || !row.chunks) continue;
    const now = rows[id] ? id : byKey.get(conversations.sourceKey(row));
    if (now === id && sameFile(convindex.chunkPath(before, id))) continue;
    if (!now || missingLines(linesOf(before, id, oldMeta), linesOf(after, now, newMeta)).length) chats.add(id);
  }
  for (const id of rawLoss(before, after, forgotten, sameFile)) chats.add(id);
  return { chats: Array.from(chats), files: fileLoss(ctx, before, oldMeta, oldFiles, newFiles, forgotten) };
}

export { compare, missingLines };
