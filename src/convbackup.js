// Backup of the conversation store (FAB-3638): what keyflip holds of chats whose own files an app may delete one day.
//
// `keyflip backup` and the change history leave these folders out on purpose (src/secretpaths.js): they are raw
// conversation text. This is their own way out, to a folder that the person names (`conv.backupDir`), best on another
// disk. It is plain text there too, so the folder should not be one that a cloud service copies.
//
//   <to>/keyflip-conversations/<stamp>/conv-index/…   text, raw layer, recorded writes, vectors
//                                     /images/…       pictures and attached files
//                                     /cloud-chats/…  what `conv pull` copied
//                                     /archive/…      sessions that `sessions archive` packed
//                                     /files.jsonl    every file with its size, time and sha256
//                                     /backup.json    written last: a folder without it is an unfinished backup
//
// Every backup is whole. A file that did not change since the one before is a hard link to that copy, so the second
// backup costs what is new. On a disk without hard links each one is a full copy, and only two are kept.
//
// What keeps it from passing a loss on:
//   * A shared copy is read again from time to time (VERIFY_IN). One that went bad is copied anew, for the older
//     backups too.
//   * A file that went bad in the store, while the index says it is the same, does not replace the good copy.
//   * What an older backup holds and the new one does not (src/convloss.js) is said, and that older one stays until the
//     chats are back or `--accept-loss` says that they may go. restore() takes it, not the newest.
// Nothing here changes the store but restore(), and that one keeps the index it replaces. It takes a file that is
// damaged in its backup from another one or from the store, and adds what only newer ones hold. One that was cut off in
// the middle is brought to its end by the next command (recover()).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as convindex from './convindex.js';
import * as config from './config.js';
import * as convloss from './convloss.js';
import * as gzlines from './gzlines.js';
import { pidAlive } from './pid.js';

const ROOT = 'keyflip-conversations';
const PARTS = ['conv-index', 'images', 'cloud-chats', 'archive'];
const FILES = 'files.jsonl';
const INFO = 'backup.json';
const PARTIAL = '.partial';
const VERSION = 1;
const KEEP_WITHOUT_LINKS = 2;
const NAME_RE = /^\d{8}T\d{6}(?:\.\d+)?$/;
const BLOCK = 1024 * 1024;
const VERIFY_IN = 7; // so many backups later every shared copy was read again
// Made again from the rest, or only true for a run: locks, unfinished writes, the search summary, and the copy of
// meta.json from before the last write.
const LEFT_OUT = /(?:\.lock|\.prev|\.part|\.partial)$|\.tmp\b|\.stage-|\.lock\.|^search-summary\.json$|^vocab\.cache$/;
// Tells when the last backup was made. It belongs to this machine, not into a backup.
const STATE = 'backup-state.json';

const cfg = (ctx, key) => config.get(ctx, key);
const nowOf = (ctx) => (ctx.now && ctx.now()) || new Date().toISOString();

class BackupError extends Error {}
const refuse = (text) => {
  throw new BackupError(text);
};

// The folder that holds the backups. It must exist, or its parent must: a disk that is not connected leaves no
// `/Volumes/<name>`, and a folder made there would quietly fill this disk instead.
function rootOf(ctx, to, create) {
  const dir = String(to || cfg(ctx, 'conv.backupDir') || '').trim();
  if (!dir) refuse('no backup folder is set: `keyflip config set conv.backupDir <folder>`, or --to <folder>');
  if (!path.isAbsolute(dir)) refuse('the backup folder must be an absolute path: ' + dir);
  const inside = path.relative(ctx.configDir, dir);
  if (!inside || (!inside.startsWith('..') && !path.isAbsolute(inside)))
    refuse("the backup folder is inside keyflip's own folder: name one elsewhere, best on another disk");
  if (!fs.existsSync(dir)) {
    if (!create || !fs.existsSync(path.dirname(dir)))
      refuse('the backup folder is not there: ' + dir + ' (is its disk connected?)');
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  const root = path.join(dir, ROOT);
  if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// The finished backups, newest first.
function list(ctx, opts) {
  const root = rootOf(ctx, opts && opts.to, false);
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => NAME_RE.test(n))
    .sort()
    .reverse()
    .map((n) => Object.assign({ name: n, path: path.join(root, n) }, readJson(path.join(root, n, INFO))))
    .filter((b) => b.version === VERSION);
}

function pick(ctx, opts) {
  const all = list(ctx, opts);
  if (!all.length) refuse('no finished backup in ' + rootOf(ctx, opts && opts.to, false));
  // Without a name: the newest that lost nothing.
  const hit = opts && opts.name ? all.find((b) => b.name === opts.name) : all.find((b) => !b.lost) || all[0];
  return hit || refuse('no backup named ' + opts.name + '; there are: ' + all.map((b) => b.name).join(', '));
}

// Every file of one folder, relative to `base`. A link in it stops the backup.
function* walk(base, dir) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return;
    throw e;
  }
  for (const e of ents) {
    if (LEFT_OUT.test(e.name) || e.name === STATE) continue;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) refuse('a link, and what it points to would be missing from the backup: ' + p);
    if (e.isDirectory()) yield* walk(base, p);
    else if (e.isFile()) yield path.relative(base, p).split(path.sep).join('/');
  }
}

function* manifest(dir) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(dir, FILES), 'utf8'); // some hundred bytes a file: tens of thousands of files fit
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  const lines = text.split('\n');
  lines.pop(); // empty, or the line an interrupted run was writing
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      refuse('the list of its files is damaged: ' + path.join(dir, FILES));
    }
    yield row;
  }
}

// The files of a finished backup. backup.json says how many there are: a list that was cut names fewer.
function filesOf(b) {
  const files = Array.from(manifest(b.path));
  if (files.length !== b.files)
    refuse('the list of its files is cut: ' + files.length + ' of ' + b.files + ' in ' + path.join(b.path, FILES));
  return files;
}

// Copy (or, without `dest`, only read) a file. -> { size, sha, head }, `head` the sha256 of the first `upTo` bytes.
function stream(src, dest, upTo) {
  const hash = crypto.createHash('sha256');
  let head = null;
  const buf = Buffer.allocUnsafe(BLOCK);
  const from = fs.openSync(src, 'r');
  let to = null;
  let size = 0;
  try {
    if (dest) {
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      to = fs.openSync(dest, 'wx', 0o600);
    }
    for (;;) {
      const n = fs.readSync(from, buf, 0, upTo > size ? Math.min(BLOCK, upTo - size) : BLOCK, null);
      if (!n) break;
      const part = buf.subarray(0, n);
      hash.update(part);
      if (to !== null) for (let off = 0; off < n;) off += fs.writeSync(to, part, off, n - off);
      size += n;
      if (size === upTo) head = hash.copy().digest('hex');
    }
    if (to !== null) fs.fsyncSync(to);
  } finally {
    fs.closeSync(from);
    if (to !== null) fs.closeSync(to);
  }
  return { size: size, sha: hash.digest('hex'), head: head };
}

const LINK_REFUSED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES', 'EINVAL']);

// All locks of the index: no index run, embedding or forget writes meanwhile. -> release(), or null when one is held.
function lockStore(ctx) {
  const rctx = convindex.rawCtx(ctx);
  const undo = [];
  const release = () => undo.reverse().forEach((fn) => fn());
  if (!fs.existsSync(convindex.dirOf(ctx))) return release;
  const build = convindex._acquireBuildLock(ctx);
  if (!build.acquired) return null;
  if (build.owned) undo.push(() => convindex._releaseBuildLock(ctx, build.token));
  const info = { pid: process.pid, startedAt: new Date().toISOString(), purpose: 'backup' };
  const layers = fs.existsSync(convindex.dirOf(rctx)) ? [ctx, rctx] : [ctx];
  for (const lctx of layers) {
    const embed = convindex.acquireEmbedLock(lctx, info, null);
    if (!embed.acquired) {
      release();
      return null;
    }
    undo.push(() => convindex._releaseEmbedLock(lctx, embed.token, null));
  }
  if (layers.length > 1) {
    const raw = convindex._acquireRawLock(rctx, {});
    if (!raw) {
      release();
      return null;
    }
    undo.push(() => convindex._releaseRawLock(rctx, raw));
  }
  return release;
}

const freeBytes = (dir) => {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return Infinity; // unknown: the write itself says when the disk is full
  }
};

/**
 * Make one backup.
 * `fresh` copies every file anew, so nothing is shared with the backups from before.
 * `acceptLoss` ends the watch over what older backups hold and this one does not.
 * @param {any} ctx
 * @param {{ to?: string, vectors?: boolean, fresh?: boolean, acceptLoss?: boolean, keep?: number,
 *   link?: (from: string, to: string) => void }} [opts]
 */
function create(ctx, opts) {
  opts = opts || {};
  const root = rootOf(ctx, opts.to, true);
  const release = lockStore(ctx);
  if (!release) return { ok: false, busy: true, reason: 'the index is being written; try again when that run is done' };
  try {
    return write(ctx, root, opts);
  } finally {
    release();
  }
}

// A backup is laid out like keyflip's own folder, so the index in it opens in place.
function ctxOf(ctx, dir) {
  const there = Object.create(ctx);
  there.configDir = dir;
  there.convIndexDir = undefined;
  return there;
}

const isVectors = (f) => /^conv-index\/(?:raw\/)?(?:vectors|spaces|image-vectors)\//.test(f);

// The files of the store, each with where it is read from.
function filesHere(ctx, vectors) {
  const todo = [];
  for (const part of PARTS) {
    for (const f of walk(ctx.configDir, path.join(ctx.configDir, part))) {
      if (!vectors && isVectors(f)) continue;
      const from = path.join(ctx.configDir, f);
      try {
        const st = fs.statSync(from);
        todo.push({ f: f, from: from, s: st.size, m: st.mtimeMs });
      } catch (e) {
        if (!e || e.code !== 'ENOENT' || part === PARTS[0]) throw e;
        // removed since it was listed: the index is locked, the other folders are not
      }
    }
  }
  // meta.json is gone or damaged: the index reads the copy from before its last write then, and so does the backup.
  for (const lctx of [ctx, convindex.rawCtx(ctx)]) {
    const file = convindex.metaPath(lctx);
    if (readJson(file) || !readJson(file + '.prev')) continue;
    const f = path.relative(ctx.configDir, file).split(path.sep).join('/');
    const at = todo.findIndex((t) => t.f === f);
    if (at >= 0) todo.splice(at, 1);
    const st = fs.statSync(file + '.prev');
    todo.push({ f: f, from: file + '.prev', s: st.size, m: st.mtimeMs });
  }
  return todo;
}

// Which copies the index calls unchanged: file -> how many bytes of it. A main chunk file is written whole, and its row
// tells one from another. One of the raw layer only grows while its row stays: what the older row counts is still there.
function promised(ctx, last) {
  const out = new Map();
  if (!last) return out;
  const old = ctxOf(ctx, last.path);
  const say = (lctx, id, bytes) =>
    out.set(path.relative(ctx.configDir, convindex.chunkPath(lctx, id)).split(path.sep).join('/'), bytes);
  const pairs = [
    [ctx, old, (a, b) => a.hash === b.hash && a.chunkBytes === b.chunkBytes && a.profanitySig === b.profanitySig],
    [
      convindex.rawCtx(ctx),
      convindex.rawCtx(old),
      (a, b) => a.hash === b.hash && a.patternVersion === b.patternVersion,
    ],
  ];
  for (const [lctx, octx, same] of pairs) {
    const now = convindex.readMeta(lctx);
    const was = now && convindex.readMeta(octx);
    if (!was) continue;
    for (const id of Object.keys(was.sources)) {
      const row = now.sources[id];
      if (row && row.chunkBytes && same(row, was.sources[id])) say(lctx, id, row.chunkBytes);
    }
  }
  return out;
}

const wordsSound = (file) => convindex.readChunks(file).every(convindex.chunkSound);
const imageHash = (f) => (/^images\/([0-9a-f]{64})\.[a-z0-9]+$/.exec(f) || [])[1] || null;

function write(ctx, root, opts) {
  const vectors = opts.vectors !== false;
  const older = list(ctx, opts);
  const last = older[0] || null;
  // What is there already: the last backup, and what an interrupted run got done. A first backup of many GB may take
  // several runs.
  const known = new Map();
  const halves = fs
    .readdirSync(root)
    .filter((n) => n.endsWith(PARTIAL) && NAME_RE.test(n.slice(0, -PARTIAL.length)))
    .map((n) => path.join(root, n));
  for (const dir of (last ? [last.path] : []).concat(halves)) {
    try {
      for (const r of manifest(dir)) known.set(r.f, Object.assign(r, { dir: dir, half: dir !== (last && last.path) }));
    } catch (e) {
      if (!(e instanceof BackupError)) throw e; // a damaged list: what it does not name is copied again
    }
  }
  const todo = filesHere(ctx, vectors);
  if (!todo.length) refuse('there is no conversation index to back up yet: run `keyflip conv index` first');
  let copyBytes = 0;
  let sharedBytes = 0;
  for (const t of todo) {
    t.old = known.get(t.f) || null;
    t.same = !opts.fresh && !!t.old && t.old.s === t.s && t.old.m === t.m;
    if (t.same) sharedBytes += t.s;
    else copyBytes += t.s;
  }
  // The shared copies that were read longest ago are read now.
  let toVerify = sharedBytes / VERIFY_IN;
  const due = todo.filter((t) => t.same).sort((a, b) => (a.old.v || 0) - (b.old.v || 0));
  for (const t of due) {
    if (toVerify <= 0) break;
    t.verify = true;
    toVerify -= Math.max(1, t.s);
  }
  const free = freeBytes(root);
  if (copyBytes > free)
    refuse('not enough room in the backup folder: ' + copyBytes + ' bytes are new, ' + free + ' are free');

  const stamp = String(nowOf(ctx))
    .replace(/[-:]/g, '')
    .replace(/\..*$|Z$/, '');
  let name = stamp;
  for (let n = 1; fs.existsSync(path.join(root, name)) || fs.existsSync(path.join(root, name + PARTIAL)); n++)
    name = stamp + '.' + n;
  const dir = path.join(root, name + PARTIAL);
  fs.mkdirSync(dir, { mode: 0o700 });
  const link = opts.link || fs.linkSync;
  const at = Date.parse(nowOf(ctx));
  const unchanged = promised(ctx, last);
  const out = { copied: 0, copiedBytes: 0, linked: 0, bytes: 0, files: 0, repaired: [], damagedHere: [] };
  let canLink = true;
  // Take the copy of `old` into this backup. -> false when there is none, or this disk has no links.
  const take = (old, dest) => {
    const from = path.join(old.dir, old.f);
    try {
      if (fs.statSync(from).size !== old.s) return false;
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      if (old.half) fs.renameSync(from, dest);
      else link(from, dest);
      return true;
    } catch (e) {
      if (LINK_REFUSED.has(e && e.code)) canLink = false;
      else if (!e || e.code !== 'ENOENT') throw e;
      return false;
    }
  };
  const isSound = (old) => fault(path.join(old.dir, old.f), old, false) === null;
  // One file: shared with the backup before, or copied. -> its row in the list of files
  const put = (t) => {
    const dest = path.join(dir, t.f);
    const old = t.old;
    if (t.same && (canLink || old.half)) {
      const bad = t.verify && !isSound(old);
      if (bad) out.repaired.push(t.f);
      else if (take(old, dest)) {
        out.linked++;
        return { f: t.f, s: t.s, m: t.m, h: old.h, v: t.verify ? at : old.v };
      }
    }
    const got = stream(t.from, dest, unchanged.get(t.f));
    // A file that is not what it was, or not what its name says, went bad here: the good copy stays the one that counts.
    const named = imageHash(t.f);
    const wrong = named
      ? got.sha !== named
      : unchanged.has(t.f) && !!old && old.s === unchanged.get(t.f) && got.head !== old.h;
    // It can also be the other way round: damaged when it was copied then, and mended by a restore since.
    const mended = wrong && !named && !!old && wordsSound(dest) && !wordsSound(path.join(old.dir, old.f));
    if (wrong && !mended && old && old.h !== got.sha && (!named || old.h === named) && isSound(old)) {
      out.damagedHere.push(t.f);
      fs.rmSync(dest, { force: true });
      if (!canLink || !take(old, dest)) stream(path.join(old.dir, old.f), dest);
      else out.linked++;
      return { f: t.f, s: old.s, m: old.m, h: old.h, v: at };
    }
    if (wrong && !mended) out.damagedHere.push(t.f);
    out.copied++;
    out.copiedBytes += got.size;
    return { f: t.f, s: got.size, m: t.m, h: got.sha, v: at };
  };
  const rows = new Map();
  const fd = fs.openSync(path.join(dir, FILES), 'wx', 0o600);
  try {
    for (const t of todo) {
      let row;
      try {
        row = put(t);
      } catch (e) {
        if (!e || e.code !== 'ENOENT' || t.f.startsWith(PARTS[0] + '/')) throw e;
        continue; // removed since it was listed
      }
      rows.set(row.f, row);
      out.files++;
      out.bytes += row.s;
      fs.writeSync(fd, JSON.stringify(row) + '\n');
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const lost = opts.acceptLoss ? null : lostSince(ctx, dir, rows, older);
  const meta = convindex.readMeta(ctxOf(ctx, dir));
  const info = {
    version: VERSION,
    at: nowOf(ctx),
    files: out.files,
    bytes: out.bytes,
    conversations: meta ? Object.keys(meta.sources).length : 0,
    vectors: vectors,
    links: canLink,
    lost: lost || undefined,
  };
  const infoFd = fs.openSync(path.join(dir, INFO), 'wx', 0o600);
  try {
    fs.writeFileSync(infoFd, JSON.stringify(info, null, 2) + '\n');
    fs.fsyncSync(infoFd);
  } finally {
    fs.closeSync(infoFd);
  }
  fs.renameSync(dir, path.join(root, name));
  for (const half of halves) fs.rmSync(half, { recursive: true, force: true });
  const mend = out.repaired.filter((f) => rows.has(f) && known.get(f).h === rows.get(f).h);
  if (canLink && mend.length) mendOlder(older, path.join(root, name), mend, rows, link);
  const keep = Math.max(1, opts.keep || Number(cfg(ctx, 'conv.backupKeep')) || 7);
  const pruned = prune(ctx, opts, canLink ? keep : Math.min(keep, KEEP_WITHOUT_LINKS), lost ? lost.from : []);
  let sameDisk = false;
  try {
    sameDisk = fs.statSync(root).dev === fs.statSync(ctx.configDir).dev;
  } catch {
    /* only a note */
  }
  return Object.assign({ ok: true, name: name, path: path.join(root, name), pruned, sameDisk }, info, out);
}

// What the last backup holds, or one that is kept for what it holds, and the new one in `dir` does not. The last one
// that lost nothing has all that the ones before it had. -> { from: [name], chats, files, some: [id or file] } or null
function lostSince(ctx, dir, rows, older) {
  const last = older[0];
  if (!last) return null;
  const from = [last.name].concat((last.lost && last.lost.from) || []);
  const chats = new Set();
  const files = new Set();
  const holding = [];
  for (const b of older.filter((o) => from.includes(o.name))) {
    let was;
    try {
      was = new Map(Array.from(manifest(b.path)).map((r) => [r.f, r]));
    } catch (e) {
      if (!(e instanceof BackupError)) throw e;
      was = new Map(); // its list is damaged: the chats in it are compared, its other files are not known
    }
    const gone = convloss.compare(ctx, ctxOf(ctx, b.path), ctxOf(ctx, dir), was, rows);
    if (!gone.chats.length && !gone.files.length) continue;
    holding.push(b.name);
    gone.chats.forEach((id) => chats.add(id));
    gone.files.forEach((f) => files.add(f));
  }
  if (!holding.length) return null;
  const some = Array.from(chats).concat(Array.from(files)).slice(0, 5);
  return { from: holding, chats: chats.size, files: files.size, some: some };
}

// The older backups shared the bad copies: they get the good ones.
function mendOlder(older, now, names, rows, link) {
  const wanted = new Set(names);
  for (const b of older) {
    let files;
    try {
      files = Array.from(manifest(b.path)).filter((r) => wanted.has(r.f) && r.h === rows.get(r.f).h);
    } catch (e) {
      if (!(e instanceof BackupError)) throw e;
      continue;
    }
    for (const r of files) {
      const file = path.join(b.path, r.f);
      if (fault(file, r, false) === null) continue;
      const tmp = file + '.part';
      fs.rmSync(tmp, { force: true });
      link(path.join(now, r.f), tmp);
      fs.renameSync(tmp, file);
    }
  }
}

function prune(ctx, opts, keep, held) {
  const gone = list(ctx, opts)
    .slice(keep)
    .filter((b) => !held.includes(b.name));
  // The info file first: a folder that is half removed is no finished backup any more.
  for (const b of gone) {
    fs.rmSync(path.join(b.path, INFO), { force: true });
    fs.rmSync(b.path, { recursive: true, force: true });
  }
  return gone.map((b) => b.name);
}

/**
 * Try a backup out where it lies: every file is there and (unless `quick`) has its sha256, the index in it opens, and
 * every conversation can be read from it. Writes nothing.
 * @param {any} ctx
 * @param {{ to?: string, name?: string, quick?: boolean }} [opts]
 */
function check(ctx, opts) {
  opts = opts || {};
  const b = pick(ctx, opts);
  const out = {
    name: b.name,
    path: b.path,
    at: b.at,
    files: 0,
    bad: [],
    conversations: 0,
    unreadable: [],
    messages: 0,
    lost: b.lost || null,
  };
  try {
    for (const r of filesOf(b)) {
      out.files++;
      const why = fault(path.join(b.path, r.f), r, opts.quick);
      if (why) out.bad.push(r.f + ': ' + why);
    }
  } catch (e) {
    if (!(e instanceof BackupError)) throw e;
    out.bad.push(e.message);
  }
  const there = ctxOf(ctx, b.path);
  const meta = convindex.readMeta(there);
  const rctx = convindex.rawCtx(there);
  const raw = convindex.readMeta(rctx);
  for (const id of Object.keys((meta && meta.sources) || {})) {
    out.conversations++;
    const rr = raw && raw.sources[id];
    try {
      const conv = convindex.loadFromIndex(there, id, { meta: meta });
      if (!conv.messages.length) throw new Error('no messages');
      if (rr && rr.chunks && fs.statSync(convindex.chunkPath(rctx, id)).size < (rr.chunkBytes || 0))
        throw new Error('its raw layer is cut');
      out.messages += conv.messages.length;
    } catch (e) {
      if (e && e.code === 'CONV_NOT_FOUND')
        out.conversations--; // forgotten: hidden there as here
      else out.unreadable.push(id + ': ' + ((e && e.message) || e));
    }
  }
  if (!meta) out.bad.push('conv-index/meta.json: no index can be read from it');
  return Object.assign({ ok: !out.bad.length && !out.unreadable.length }, out);
}

function fault(file, r, quick) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return 'missing';
  }
  if (size !== r.s) return 'cut or changed';
  return !quick && stream(file).sha !== r.h ? 'damaged' : null;
}

const tagOf = (ctx) =>
  String(nowOf(ctx))
    .replace(/[-:]/g, '')
    .replace(/\..*$|Z$/, '');

// Can the file that is here still be read? What is newer than the backup stays, what went bad does not.
function isBroken(file, r) {
  const st = fs.statSync(file);
  if (!st.size) return r.s > 0;
  if (st.size === r.s && st.mtimeMs === r.m) return stream(file).sha !== r.h;
  if (st.size === r.s && stream(file).sha === r.h) return false;
  if (imageHash(r.f)) return stream(file).sha !== imageHash(r.f);
  try {
    if (/\.gz$/.test(r.f)) gzlines.withGunzippedFile(file, () => {});
    else if (/\.jsonl$/.test(r.f))
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .forEach((l) => JSON.parse(l));
    return false;
  } catch {
    return true;
  }
}

/**
 * Put a backup back: the newest that lost nothing, or the one that is named. The index is replaced, and the one that was
 * there stays beside it under another name; what it has beyond the backup, as far as it is whole, goes over first. Of pictures, pulled chats and archived sessions only what is
 * missing or damaged here comes back: what is newer here stays.
 * Every file is checked while it is copied; one that went bad in this backup is taken from another. Nothing of the store
 * changes before the new index is complete.
 * Without `confirm` it only says what it would do.
 * @param {any} ctx
 * @param {{ to?: string, name?: string, confirm?: boolean }} [opts]
 */
function restore(ctx, opts) {
  opts = opts || {};
  if (opts.confirm) recover(ctx);
  const index = PARTS[0];
  const all = list(ctx, opts);
  let b = pick(ctx, opts);
  let files = null;
  // The list of files of the best one can be damaged: then the next best.
  for (const next of opts.name ? [b] : [b].concat(all.filter((o) => o !== b && o.name !== b.name))) {
    try {
      files = filesOf(next);
      b = next;
      break;
    } catch (e) {
      if (!(e instanceof BackupError) || opts.name || next === all[all.length - 1]) throw e;
    }
  }
  if (!files) refuse('no backup with a whole list of its files');
  // What newer ones have beyond it, oldest first. One that is named is taken as it is.
  const newer = opts.name ? [] : all.filter((o) => o.name > b.name).reverse();
  const beside = new Map(); // pictures, pulled chats, packed sessions: the newest copy of each
  const listOf = (o) => {
    try {
      return Array.from(manifest(o.path));
    } catch (e) {
      if (!(e instanceof BackupError)) throw e;
      return [];
    }
  };
  for (const r of files) if (!r.f.startsWith(index + '/')) beside.set(r.f, r);
  for (const o of newer) for (const r of listOf(o)) if (!r.f.startsWith(index + '/')) beside.set(r.f, r);
  const damaged = [];
  const wanted = files
    .filter((r) => r.f.startsWith(index + '/'))
    .concat(
      Array.from(beside.values()).filter((r) => {
        const here = path.join(ctx.configDir, r.f);
        if (!fs.existsSync(here)) return true;
        if (!isBroken(here, r)) return false;
        damaged.push(r.f);
        return true;
      }),
    );
  const bytes = wanted.reduce((n, r) => n + r.s, 0);
  const plan = {
    name: b.name,
    at: b.at,
    conversations: b.conversations,
    files: wanted.length,
    bytes: bytes,
    damaged: damaged.length,
    lost: b.lost || null,
    newer: newer.map((o) => o.name),
  };
  if (!opts.confirm) return Object.assign({ ok: true, confirmed: false }, plan);
  if (bytes > freeBytes(ctx.configDir)) refuse('not enough room on this disk for the backup: ' + bytes + ' bytes');
  const release = lockStore(ctx);
  if (!release) return { ok: false, busy: true, reason: 'the index is being written; try again when that run is done' };
  const live = path.join(ctx.configDir, index);
  // Named like a person's own copy of the index, so history, backups and exports leave it out (src/secretpaths.js).
  const stage = path.join(ctx.configDir, index + STAGE + tagOf(ctx));
  let aside = null;
  let onlyHere = 0;
  let brought = 0;
  const unreadable = [];
  try {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { mode: 0o700 });
    writeJson(path.join(stage, RUN), { pid: process.pid });
    const others = [b].concat(all.filter((o) => o.name !== b.name)).map((o) => o.path);
    for (const r of wanted) {
      if (takeSound(r, others.concat(ctx.configDir), path.join(stage, r.f))) continue;
      if (NEEDED.test(r.f)) refuse('the backup is damaged, nothing was changed: ' + r.f);
      if (!MADE_AGAIN.test(r.f)) unreadable.push(r.f);
    }
    keepForgotten(ctx, path.join(stage, index));
    const there = ctxOf(ctx, stage);
    for (const o of newer) convloss.bringOver(ctxOf(ctx, o.path), there);
    brought = convloss.bringOver(ctx, there);
    convloss.fillIn(there);
    onlyHere = countOnlyHere(ctx, there);
    // From here on a run that is cut off is brought to its end by recover().
    writeJson(path.join(stage, RUN), { pid: process.pid, ready: true });
    aside = swap(ctx, stage);
  } catch (e) {
    if (!fs.existsSync(live)) {
      const was = asideOf(ctx, stage);
      if (was) fs.renameSync(was, live);
    }
    throw e;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    release(); // the locks went aside with the old index, or are still in place
    if (aside) dropLocks(aside);
  }
  return Object.assign({ ok: true, confirmed: true, aside, brought, onlyHere, unreadable }, plan);
}

// Without these there is no index to put back.
const NEEDED = /^conv-index\/(?:meta|forgotten)\.json$/;
// Made again from the chunks (convloss.fillIn), or by the next embedding.
const MADE_AGAIN = /^conv-index\/(?:raw\/)?(?:tokens|vectors|spaces|image-vectors)\//;

// Copy the file of row `r` from the first of `dirs` that has it whole. -> false when none has
function takeSound(r, dirs, dest) {
  for (const dir of dirs) {
    const from = path.join(dir, r.f);
    try {
      if (fs.statSync(from).size !== r.s) continue;
    } catch {
      continue;
    }
    if (stream(from, dest).sha === r.h) {
      fs.utimesSync(dest, new Date(), new Date(r.m));
      return true;
    }
    fs.rmSync(dest, { force: true });
  }
  return false;
}

const STAGE = '.restore-';
const RUN = 'run.json';
const writeJson = (file, doc) => fs.writeFileSync(file, JSON.stringify(doc) + '\n', { mode: 0o600 });

// Where the index that the files in `stage` replaced was put, or null.
function asideOf(ctx, stage) {
  const name = (readJson(path.join(stage, RUN)) || {}).aside;
  const dir = name && path.join(ctx.configDir, name);
  return dir && fs.existsSync(dir) ? dir : null;
}

// Put the checked files of `stage` in their places. -> where the index that was here is now, or null
function swap(ctx, stage) {
  const index = PARTS[0];
  const live = path.join(ctx.configDir, index);
  const staged = path.join(stage, index);
  let aside = null;
  const free = () => {
    const base = live + '.before-restore-' + tagOf(ctx);
    let dir = base;
    for (let n = 1; fs.existsSync(dir); n++) dir = base + '.' + n;
    return dir;
  };
  if (fs.existsSync(staged)) {
    if (fs.existsSync(live)) {
      keepForgotten(ctx, staged);
      aside = free();
      writeJson(path.join(stage, RUN), { pid: process.pid, ready: true, aside: path.basename(aside) });
      fs.renameSync(live, aside);
    }
    fs.renameSync(staged, live);
  }
  const damaged = path.join(ctx.configDir, index + '.before-restore-files-' + tagOf(ctx));
  for (const part of PARTS.slice(1)) {
    for (const f of walk(stage, path.join(stage, part))) {
      const dest = path.join(ctx.configDir, f);
      if (fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(path.join(damaged, f)), { recursive: true, mode: 0o700 });
        fs.renameSync(dest, path.join(damaged, f));
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.renameSync(path.join(stage, f), dest);
    }
  }
  return aside;
}

/**
 * Bring a restore that was cut off between its last steps to its end; without this the store would look empty, and the
 * next index run would build a new one. One that was cut off while it still copied changed nothing: its files go.
 * Called before anything reads or writes the index.
 * @param {any} ctx
 */
function recover(ctx) {
  const index = PARTS[0];
  let names = [];
  try {
    names = fs
      .readdirSync(ctx.configDir)
      .filter((n) => n.startsWith(index + STAGE) && NAME_RE.test(n.slice((index + STAGE).length)));
  } catch {
    return null;
  }
  let done = null;
  for (const n of names) {
    const stage = path.join(ctx.configDir, n);
    const run = readJson(path.join(stage, RUN));
    if (!run || pidAlive(run.pid)) continue;
    const live = path.join(ctx.configDir, index);
    const staged = fs.existsSync(path.join(stage, index));
    // The index was still the old one when the run died: the person saw it fail and can start it again.
    if (run.ready && (!staged || !fs.existsSync(live) || asideOf(ctx, stage))) {
      const release = lockStore(ctx);
      if (!release) continue;
      let aside = null;
      try {
        aside = swap(ctx, stage);
      } finally {
        release();
      }
      if (aside) dropLocks(aside);
      done = n;
    }
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return done;
}

// Chats of the index here that the one in `there` does not have. They stay in the index that is put aside.
function countOnlyHere(ctx, there) {
  const here = convindex.readMeta(ctx);
  const rows = (convindex.readMeta(there) || { sources: {} }).sources;
  return Object.keys((here && here.sources) || {}).filter((id) => !rows[id]).length;
}

function dropLocks(dir) {
  for (const d of [dir, path.join(dir, 'raw')]) {
    let names = [];
    try {
      names = fs.readdirSync(d);
    } catch {
      /* no raw layer */
    }
    for (const n of names) if (/\.lock$/.test(n)) fs.rmSync(path.join(d, n), { force: true });
  }
}

// A chat that was forgotten after the backup was made stays forgotten.
function keepForgotten(ctx, staged) {
  const now = convindex.readForgotten(ctx);
  const then = convindex.readForgotten(ctx, staged);
  if (![...now.keys()].some((k) => !then.has(k))) return;
  for (const [k, v] of now) then.set(k, v);
  convindex.writeForgotten(ctx, staged, then);
}

// ---- the regular one --------------------------------------------------------------------------------------------

const statePath = (ctx) => path.join(convindex.dirOf(ctx), STATE);
const readState = (ctx) => readJson(statePath(ctx)) || {};

// When the last backup in the folder that is set now was made: what lies there says it, and the note of this machine
// only while that disk is not connected.
function lastOf(ctx) {
  const state = readState(ctx);
  try {
    const last = list(ctx)[0];
    return last ? { at: last.at, lost: last.lost || null } : { at: null, lost: null };
  } catch (e) {
    if (!(e instanceof BackupError)) throw e;
    return { at: state.lastOk || null, lost: state.lost || null };
  }
}

// After an index run: make a backup when a folder is set and the last one is older than conv.backupEveryHours. It never
// fails the index run; what went wrong is in the result, in the state file, and `keyflip doctor` says it.
// -> null when none is due.
function afterIndex(ctx, opts) {
  if (!String(cfg(ctx, 'conv.backupDir') || '').trim()) return null;
  const now = Date.parse(nowOf(ctx));
  const every = Number(cfg(ctx, 'conv.backupEveryHours')) || 24;
  let r;
  try {
    const last = lastOf(ctx).at;
    if (last && now - Date.parse(last) < every * 3600 * 1000) return null;
    r = create(ctx, opts);
  } catch (e) {
    r = { ok: false, reason: (e && e.message) || String(e) };
  }
  note(ctx, r);
  return r;
}

// An index that is being written is no fault: `busy` only explains why the last backup is old.
function note(ctx, r) {
  const next = r.ok
    ? { lastOk: r.at, name: r.name, bytes: r.bytes, lost: r.lost, damagedHere: r.damagedHere.length || undefined }
    : Object.assign({}, readState(ctx), r.busy ? { busy: true } : { error: r.reason, busy: undefined });
  try {
    fs.writeFileSync(statePath(ctx), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  } catch {
    /* the next run tries again */
  }
}

// For `conv status` and `doctor`: null when no folder is set. `late` from the start: a folder without a backup in it is
// no backup.
function status(ctx) {
  const dir = String(cfg(ctx, 'conv.backupDir') || '').trim();
  if (!dir) return null;
  const state = readState(ctx);
  const every = Number(cfg(ctx, 'conv.backupEveryHours')) || 24;
  const last = lastOf(ctx);
  const age = last.at ? (Date.parse(nowOf(ctx)) - Date.parse(last.at)) / 3600000 : Infinity;
  return {
    dir: dir,
    lastOk: last.at,
    error: state.error || null,
    busy: !!state.busy,
    late: age > Math.max(3 * every, 72),
    lost: last.lost,
    damagedHere: state.damagedHere || 0,
  };
}

export { create, list, check, restore, recover, afterIndex, note, status, BackupError, PARTS, ROOT, STATE };
