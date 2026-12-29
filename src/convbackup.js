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
// Nothing here changes the store but restore(), and that one keeps the index it replaces.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as convindex from './convindex.js';
import * as config from './config.js';

const ROOT = 'keyflip-conversations';
const PARTS = ['conv-index', 'images', 'cloud-chats', 'archive'];
const FILES = 'files.jsonl';
const INFO = 'backup.json';
const PARTIAL = '.partial';
const VERSION = 1;
const KEEP_WITHOUT_LINKS = 2;
const NAME_RE = /^\d{8}T\d{6}(?:\.\d+)?$/;
const BLOCK = 1024 * 1024;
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
  const hit = opts && opts.name ? all.find((b) => b.name === opts.name) : all[0];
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

// Copy (or, without `dest`, only read) a file. -> { size, sha }
function stream(src, dest) {
  const hash = crypto.createHash('sha256');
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
      const n = fs.readSync(from, buf, 0, BLOCK, null);
      if (!n) break;
      const part = buf.subarray(0, n);
      hash.update(part);
      if (to !== null) for (let off = 0; off < n;) off += fs.writeSync(to, part, off, n - off);
      size += n;
    }
  } finally {
    fs.closeSync(from);
    if (to !== null) fs.closeSync(to);
  }
  return { size: size, sha: hash.digest('hex') };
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
 * `fresh` copies every file anew: a copy that went bad on the backup disk is shared by all backups, the next one too.
 * @param {any} ctx
 * @param {{ to?: string, vectors?: boolean, fresh?: boolean, keep?: number,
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
  for (const dir of opts.fresh ? [] : (last ? [last.path] : []).concat(halves)) {
    try {
      for (const r of manifest(dir)) known.set(r.f, Object.assign(r, { dir: dir, half: dir !== (last && last.path) }));
    } catch (e) {
      if (!(e instanceof BackupError)) throw e; // a damaged list: what it does not name is copied again
    }
  }
  const todo = [];
  let copyBytes = 0;
  for (const part of PARTS) {
    for (const f of walk(ctx.configDir, path.join(ctx.configDir, part))) {
      if (!vectors && /\/(?:vectors|spaces|image-vectors)\//.test(f)) continue;
      const st = fs.statSync(path.join(ctx.configDir, f));
      const k = known.get(f);
      const same = !!k && k.s === st.size && k.m === st.mtimeMs;
      if (!same) copyBytes += st.size;
      todo.push({ f: f, s: st.size, m: st.mtimeMs, same: same ? k : null });
    }
  }
  if (!todo.length) refuse('there is no conversation index to back up yet: run `keyflip conv index` first');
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
  const out = { copied: 0, copiedBytes: 0, linked: 0, bytes: 0, files: todo.length };
  let canLink = true;
  const fd = fs.openSync(path.join(dir, FILES), 'wx', 0o600);
  try {
    for (const t of todo) {
      const dest = path.join(dir, t.f);
      let h = null;
      if (t.same && (canLink || t.same.half)) {
        const old = path.join(t.same.dir, t.f);
        try {
          if (fs.statSync(old).size === t.s) {
            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
            if (t.same.half) fs.renameSync(old, dest);
            else link(old, dest);
            h = t.same.h;
            out.linked++;
          }
        } catch (e) {
          if (LINK_REFUSED.has(e && e.code)) canLink = false;
          else if (!e || e.code !== 'ENOENT') throw e;
        }
      }
      if (h === null) {
        const got = stream(path.join(ctx.configDir, t.f), dest);
        h = got.sha;
        t.s = got.size;
        out.copied++;
        out.copiedBytes += got.size;
      }
      out.bytes += t.s;
      fs.writeSync(fd, JSON.stringify({ f: t.f, s: t.s, m: t.m, h: h }) + '\n');
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const meta = convindex.readMeta(ctx);
  const info = {
    version: VERSION,
    at: nowOf(ctx),
    files: out.files,
    bytes: out.bytes,
    conversations: meta ? Object.keys(meta.sources).length : 0,
    vectors: vectors,
    links: canLink,
  };
  fs.writeFileSync(path.join(dir, INFO), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(dir, path.join(root, name));
  for (const half of halves) fs.rmSync(half, { recursive: true, force: true });
  const keep = Math.max(1, opts.keep || Number(cfg(ctx, 'conv.backupKeep')) || 7);
  const pruned = prune(ctx, opts, canLink ? keep : Math.min(keep, KEEP_WITHOUT_LINKS));
  let sameDisk = false;
  try {
    sameDisk = fs.statSync(root).dev === fs.statSync(ctx.configDir).dev;
  } catch {
    /* only a note */
  }
  return Object.assign({ ok: true, name: name, path: path.join(root, name), pruned, sameDisk }, info, out);
}

function prune(ctx, opts, keep) {
  const gone = list(ctx, opts).slice(keep);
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
  // The backup is laid out like keyflip's own folder, so the index opens in place.
  const there = Object.create(ctx);
  there.configDir = b.path;
  there.convIndexDir = undefined;
  const meta = convindex.readMeta(there);
  const rctx = convindex.rawCtx(there);
  const raw = convindex.readMeta(rctx);
  for (const id of Object.keys((meta && meta.sources) || {})) {
    out.conversations++;
    const rr = raw && raw.sources[id];
    try {
      const conv = convindex.loadFromIndex(there, id);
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

/**
 * Put a backup back. The index is replaced as a whole, and the one that was there stays beside it under another name.
 * Of pictures, pulled chats and archived sessions only what is missing here comes back: what is newer here stays.
 * Every file is checked while it is copied, and nothing of the store changes before all of them are right.
 * Without `confirm` it only says what it would do.
 * @param {any} ctx
 * @param {{ to?: string, name?: string, confirm?: boolean }} [opts]
 */
function restore(ctx, opts) {
  opts = opts || {};
  const b = pick(ctx, opts);
  const index = PARTS[0];
  const files = filesOf(b);
  const wanted = files.filter((r) => r.f.startsWith(index + '/') || !fs.existsSync(path.join(ctx.configDir, r.f)));
  const bytes = wanted.reduce((n, r) => n + r.s, 0);
  const plan = { name: b.name, at: b.at, conversations: b.conversations, files: wanted.length, bytes: bytes };
  if (!opts.confirm) return Object.assign({ ok: true, confirmed: false }, plan);
  if (bytes > freeBytes(ctx.configDir)) refuse('not enough room on this disk for the backup: ' + bytes + ' bytes');
  const release = lockStore(ctx);
  if (!release) return { ok: false, busy: true, reason: 'the index is being written; try again when that run is done' };
  const live = path.join(ctx.configDir, index);
  // Named like a person's own copy of the index, so history, backups and exports leave it out (src/secretpaths.js).
  const tag = String(nowOf(ctx))
    .replace(/[-:]/g, '')
    .replace(/\..*$|Z$/, '');
  const stage = path.join(ctx.configDir, index + '.restore-' + tag);
  let aside = null;
  try {
    fs.rmSync(stage, { recursive: true, force: true });
    for (const r of wanted) {
      const got = stream(path.join(b.path, r.f), path.join(stage, r.f));
      if (got.sha !== r.h) refuse('the backup is damaged, nothing was changed: ' + r.f);
      fs.utimesSync(path.join(stage, r.f), new Date(), new Date(r.m));
    }
    const staged = path.join(stage, index);
    keepForgotten(ctx, staged);
    if (fs.existsSync(live)) {
      aside = live + '.before-restore-' + tag;
      for (let n = 1; fs.existsSync(aside); n++) aside = live + '.before-restore-' + tag + '.' + n;
      fs.renameSync(live, aside);
    }
    fs.renameSync(staged, live);
    for (const r of wanted) {
      if (r.f.startsWith(index + '/')) continue;
      const dest = path.join(ctx.configDir, r.f);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.renameSync(path.join(stage, r.f), dest);
    }
  } catch (e) {
    if (aside && !fs.existsSync(live)) fs.renameSync(aside, live);
    throw e;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    release(); // the locks went aside with the old index, or are still in place
    if (aside) dropLocks(aside);
  }
  return Object.assign({ ok: true, confirmed: true, aside: aside }, plan);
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

// After an index run: make a backup when a folder is set and the last one is older than conv.backupEveryHours. It never
// fails the index run; what went wrong is in the result, in the state file, and `keyflip doctor` says it.
// -> null when none is due.
function afterIndex(ctx, opts) {
  if (!String(cfg(ctx, 'conv.backupDir') || '').trim()) return null;
  const state = readState(ctx);
  const now = Date.parse(nowOf(ctx));
  const every = Number(cfg(ctx, 'conv.backupEveryHours')) || 24;
  if (state.lastOk && now - Date.parse(state.lastOk) < every * 3600 * 1000) return null;
  let r;
  try {
    r = create(ctx, opts);
  } catch (e) {
    r = { ok: false, reason: (e && e.message) || String(e) };
  }
  note(ctx, r);
  return r;
}

// An index that is being written is no fault, but `since` runs: an embedding of days must not hide that no backup is
// made.
function note(ctx, r) {
  const state = readState(ctx);
  const next = r.ok
    ? { lastOk: r.at, name: r.name, bytes: r.bytes }
    : Object.assign({}, state, r.busy ? {} : { error: r.reason });
  next.since = r.ok ? undefined : state.since || nowOf(ctx);
  try {
    fs.writeFileSync(statePath(ctx), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  } catch {
    /* the next run tries again */
  }
}

// For `conv status` and `doctor`: null when no folder is set.
function status(ctx) {
  const dir = String(cfg(ctx, 'conv.backupDir') || '').trim();
  if (!dir) return null;
  const state = readState(ctx);
  const every = Number(cfg(ctx, 'conv.backupEveryHours')) || 24;
  const from = state.lastOk || state.since;
  const age = from ? (Date.parse(nowOf(ctx)) - Date.parse(from)) / 3600000 : 0;
  return {
    dir: dir,
    lastOk: state.lastOk || null,
    error: state.error || null,
    late: (!state.lastOk && !!state.error) || age > Math.max(3 * every, 72),
  };
}

export { create, list, check, restore, afterIndex, note, status, BackupError, PARTS, ROOT, STATE };
