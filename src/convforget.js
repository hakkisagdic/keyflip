import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import * as _fsutil from './fsutil.js';
import * as _backuprotate from './backuprotate.js';
import * as _images from './convimages.js';
import * as _imagevec from './convimagevec.js';
import * as _lockfile from './lockfile.js';
import * as cloudaside from './cloudaside.js';
import * as cloudchats from './cloudchats.js';
import * as conversations from './conversations.js';
import * as warp from './warp.js';
import { pidAlive } from './pid.js';

const FORGOTTEN_FILE = 'forgotten.json';
const DEFAULT_LOCK_WAIT_MS = 10000;
const LOCK_POLL_MS = 100;
const HASH_RE = /^[0-9a-f]{64}$/;
const STAGE_PREFIX = 'keyflip-forget-';

function indexDir(ctx, dirOf) {
  if (typeof dirOf === 'function') return dirOf(ctx);
  if (typeof dirOf === 'string' && dirOf) return dirOf;
  if (ctx && ctx.convIndexDir) {
    return path.basename(ctx.convIndexDir) === 'raw' ? path.dirname(ctx.convIndexDir) : ctx.convIndexDir;
  }
  return path.join(
    (ctx && ctx.configDir) || path.join((ctx && ctx.home) || os.homedir(), '.config', 'keyflip'),
    'conv-index',
  );
}

export function forgottenPath(ctx, dirOf) {
  return path.join(indexDir(ctx, dirOf), FORGOTTEN_FILE);
}

export function readForgotten(ctx, dirOf) {
  const file = forgottenPath(ctx, dirOf);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return new Map();
    throw new Error(
      'conv-index/' + FORGOTTEN_FILE + ' is unreadable (' + ((e && e.code) || 'read-failed') + '); fix or remove it',
    );
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error(
      'conv-index/' +
        FORGOTTEN_FILE +
        ' is unreadable (bad JSON); refusing to build so forgotten conversations do not come back',
    );
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.keys || typeof doc.keys !== 'object') {
    throw new Error(
      'conv-index/' +
        FORGOTTEN_FILE +
        ' is unreadable (bad shape); refusing to build so forgotten conversations do not come back',
    );
  }
  const out = new Map();
  Object.keys(doc.keys).forEach(function (key) {
    if (key) out.set(key, doc.keys[key] == null ? null : doc.keys[key]);
  });
  return out;
}

export function writeForgotten(ctx, dirOf, keys) {
  const doc = { keys: Object.create(null) };
  Array.from(keys.keys())
    .sort()
    .forEach(function (key) {
      doc.keys[key] = keys.get(key) || new Date().toISOString();
    });
  _fsutil.atomicWrite(forgottenPath(ctx, dirOf), JSON.stringify(doc, null, 2) + '\n', 0o600);
}

// ---- which source was forgotten ------------------------------------------------------------
//
// One conversation id can belong to two transcripts (one session in two project folders). A forget names one of them,
// so an entry of forgotten.json is { at, source, file }: `source` is a hash of the place its transcript is read from,
// `file` a hash of the file itself, by which it is known after a move. No path is stored. The index never gives a
// forgotten id to another conversation, so a row whose id is in the file is the forgotten one, always.
// Entries written before have only the time. They mean the one source that has the id; where several have it, the
// ones the index has a row for are not meant, and if that leaves more than one, none is hidden.

function idKey(id) {
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 16);
}

// The id the index gives a conversation whose own id is taken (or was forgotten): stable, made from its place.
export function secondId(id, place) {
  return id + '-' + crypto.createHash('sha1').update(String(place)).digest('hex').slice(0, 8);
}

// One conversation can be known under several ids. The entry of the one that was forgotten stands for all; those of the
// others name it in `of`, and go with it when the forget is undone.
function rootOf(keys, key) {
  const entry = keys.get(key);
  return (entry && entry.of) || key;
}

// Every place one source answers for: `keyflip sessions archive` and its reverse move a session between two of them.
function placesOf(ctx, src) {
  const key = conversations.sourceKey(src);
  if (!key) return [];
  const file = path.resolve(src.path || src.source.path);
  const sub = key.slice(file.length);
  // A Warp chat that was forgotten while Warp's own file was still read in place stays forgotten in the copy.
  return [
    file,
    conversations.liveOfArchived(ctx, file),
    conversations.archivedOfLive(ctx, file),
    warp.liveOfCopy(ctx, file),
  ]
    .filter(Boolean)
    .map((f) => f + sub);
}

// Relative to the home folder, so a home that gets another name keeps what was forgotten.
function placeHash(ctx, place) {
  const rel = path.relative(path.resolve((ctx && ctx.home) || os.homedir()), place);
  const name = rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..' ? path.join('~', rel) : place;
  return crypto.createHash('sha256').update(name).digest('hex').slice(0, 32);
}

// The file itself, whatever its name is: its number and the time it was made. A copy has others, a renamed file keeps
// both. Null where the file is gone or the file system does not tell when a file was made (numbers are used again).
function fileHash(src) {
  const key = conversations.sourceKey(src);
  if (!key) return null;
  const file = path.resolve(src.path || src.source.path);
  try {
    const st = fs.statSync(file, { bigint: true });
    if (!st.ino || st.birthtimeNs <= 0n) return null;
    return crypto
      .createHash('sha256')
      .update(st.ino + ':' + st.birthtimeNs + key.slice(file.length))
      .digest('hex')
      .slice(0, 32);
  } catch {
    return null;
  }
}

// What forgotten.json keeps of the conversation of `row`.
function entryOf(ctx, row, at) {
  const places = placesOf(ctx, row);
  if (!places.length) return at;
  const file = fileHash(row);
  return Object.assign({ at: at, source: placeHash(ctx, places[0]) }, file ? { file: file } : {});
}

// Answers for a source ({ path, subId }) whether it was forgotten. `has(src)` needs no id; `is(src, id)` takes the id
// the source has by itself and answers null where only an entry without a source has that id.
export function forgottenSources(ctx, keys) {
  const sources = new Set();
  const files = new Set();
  keys.forEach(function (entry) {
    if (entry && entry.source) sources.add(entry.source);
    if (entry && entry.file) files.add(entry.file);
  });
  const has = function (src) {
    if (sources.size && placesOf(ctx, src).some((place) => sources.has(placeHash(ctx, place)))) return true;
    return files.size > 0 && files.has(fileHash(src));
  };
  return {
    has: has,
    is: function (src, id) {
      // The copy of a cloud chat that is listed in place of the one on this machine is the same conversation.
      const others = src.insteadOf || (src.source && src.source.insteadOf) || [];
      if (others.some((o) => has(o) || keys.has(idKey(o.id)))) return true;
      if (cloudchats.APPS.includes(src.app) && ctx && ctx.configDir) {
        const copies = cloudchats.dirOf(ctx, src.app);
        // And the one here is the copy that was forgotten, also when that no longer stands in its place.
        const cloudId = src.cloudId || (src.source && src.source.cloudId);
        if (cloudchats.isId(cloudId) && has({ path: path.join(copies, cloudId + '.jsonl') })) return true;
        // The vendor gives an id to one session only, so a copy with a forgotten id is that one, wherever it was read.
        if (path.dirname(src.path || src.source.path) === copies && keys.has(idKey(id))) return true;
      }
      if (has(src) || placesOf(ctx, src).some((place) => keys.has(idKey(secondId(id, place))))) return true;
      if (!keys.has(idKey(id))) return false;
      const entry = keys.get(idKey(id));
      // A Slack day is its channel and date, wherever its file is: in the other format, in a folder that was moved.
      if (src.app === 'slack') return true;
      return entry && entry.source ? false : null;
    },
  };
}

// Also a link that leads nowhere.
function isThere(file) {
  try {
    return !!fs.lstatSync(file);
  } catch {
    return false;
  }
}

// Puts keyflip's copies of a chat aside, in the name of the forget `key`: { moved: [file], left: [{ file, reason }] }.
function putAside(ctx, key, files) {
  const out = { moved: [], left: [] };
  files.filter(isThere).forEach(function (file) {
    try {
      cloudaside.putAside(ctx, key, file);
      out.moved.push(file);
    } catch (e) {
      out.left.push({ file: file, reason: (e && e.message) || String(e) });
    }
  });
  return out;
}

// Where else the conversation of an index row can be read: `others`, the same one under another id ({ id, path, subId }),
// and `files`, where keyflip's copies of it are. The id comes from another app's file and names one of ours. Warp knows
// a chat by one id on this machine and by another in its cloud. One Droid session id can be in two folders here, and
// then the copy may be the other one's.
function sameChat(ctx, row, id) {
  const app = String(id).split(':')[0];
  if (!row || !row.path || !ctx || !ctx.configDir || !cloudchats.APPS.includes(app)) return { others: [], files: [] };
  const dir = cloudchats.dirOf(ctx, app);
  const isMe = (c) => path.resolve(c.path) === path.resolve(row.path) && (c.subId || '') === (row.subId || '');
  const here = cloudchats.chatsHere(ctx, app);
  const me = here.find(isMe);
  const named =
    path.dirname(path.resolve(row.path)) === path.resolve(dir)
      ? path.basename(row.path, '.jsonl')
      : row.cloudId || (me && me.cloudId);
  const cloudId = cloudchats.isId(named) ? named : null;
  // An older keyflip took longer ids too. No pull asks for such a chat, but its copy is there.
  const isOld = !cloudId && typeof named === 'string' && cloudaside.isCopyName(named + '.jsonl');
  const old = isOld ? path.join(dir, named + '.jsonl') : null;
  const twins = here.filter((c) => c === me || ((cloudId || old) && c.cloudId === named));
  if (app === 'droid' && me && twins.length > 1) return { others: [], files: [] };
  const copy = cloudId ? { id: cloudId, path: path.join(dir, cloudId + '.jsonl') } : null;
  const files = twins.map((c) => c.file).concat(copy ? copy.path : old);
  return {
    others: (app === 'warp' ? twins.concat(copy || []) : [])
      .filter((c) => !isMe(c))
      .map((c) => ({ id: app + ':' + conversations.safeId(c.id), path: c.path, subId: c.subId })),
    files: files.filter((f, i) => f && files.indexOf(f) === i && isThere(f)),
  };
}

// For the code that copies chats. The file is read again when it changed: a forget can come while a pull is under way.
//   stamp()            tells one state of the forgotten chats from another
//   leaveOut(app, c)   `c` is one conversation, under each id it has: [{ id, file, path?, subId?, cloudId? }], `file`
//                      where its copy is or would be. Null when it was not forgotten. Otherwise it is under all of its
//                      ids from now on, its copies are put aside, and { notMoved: [{ file, reason }] } comes back.
export function forgottenChats(ctx, core) {
  let state = null;
  const stamp = function () {
    try {
      const st = fs.statSync(forgottenPath(ctx, core.dirOf), { bigint: true });
      return st.ino + '-' + st.mtimeNs + '-' + st.size;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
  };
  const known = function () {
    const at = stamp();
    if (!state || state.at !== at) {
      const keys = readForgotten(ctx, core.dirOf);
      state = { at: at, keys: keys, sources: forgottenSources(ctx, keys) };
    }
    return state;
  };
  const leaveOut = function (app, under) {
    const { keys, sources } = known();
    if (!keys.size) return null;
    const all = under.map((c) => ({
      id: app + ':' + conversations.safeId(c.id),
      file: c.file,
      src: { app: app, path: c.path || c.file, subId: c.subId, cloudId: c.cloudId },
    }));
    const hit = all.find((c) => sources.is(c.src, c.id) !== false);
    if (!hit) return null;
    const of = forgetOf(ctx, keys, hit);
    if (!of) return { notMoved: [] };
    const more = all.filter((c) => !keys.has(idKey(c.id)));
    // Of two Droid sessions here with this id, one may not be forgotten, and the copy may be that one's.
    const files =
      app === 'droid' && othersHere(ctx, sources, hit.id) ? [] : all.map((c) => c.file).filter((f) => f && isThere(f));
    if (!more.length && !files.length) return { notMoved: [] };
    // Under the lock that `--undo` takes the entry away with: a copy put aside after that would be nobody's.
    let undone = false;
    let left = [];
    const got = core.withMetaLock(ctx, { timeoutMs: DEFAULT_LOCK_WAIT_MS }, function () {
      const cur = readForgotten(ctx, core.dirOf);
      undone = !cur.has(of);
      if (undone) return;
      if (more.length) {
        more.forEach((c) => cur.set(idKey(c.id), Object.assign({ of: of }, entryOf(ctx, c.src, nowIso(ctx)))));
        writeForgotten(ctx, core.dirOf, cur);
      }
      left = putAside(ctx, of, files).left;
    });
    if (!got.acquired) left = files.map((f) => ({ file: f, reason: 'another keyflip is at work (meta.lock)' }));
    // Another forget may name the chat too.
    return undone ? leaveOut(app, under) : { notMoved: left };
  };
  return { stamp: stamp, leaveOut: leaveOut };
}

// The key of the forget that `c` was found by: its id, or the place it is read from.
function forgetOf(ctx, keys, c) {
  if (keys.has(idKey(c.id))) return rootOf(keys, idKey(c.id));
  const places = placesOf(ctx, c.src);
  if (cloudchats.isId(c.src.cloudId))
    places.push(path.join(cloudchats.dirOf(ctx, c.src.app), c.src.cloudId + '.jsonl'));
  const hashes = places.map((place) => placeHash(ctx, place));
  for (const [key, entry] of keys) if (entry && hashes.includes(entry.source)) return rootOf(keys, key);
  return null;
}

function othersHere(ctx, sources, id) {
  return cloudchats
    .chatsHere(ctx, 'droid')
    .some((c) => 'droid:' + conversations.safeId(c.id) === id && !sources.has({ path: c.path }));
}

// The sources of a whole list that were not forgotten. `idOf` gives the id a source has by itself, `meta` is the main
// layer's meta.json (or null).
export function withoutForgotten(ctx, keys, sources, idOf, meta) {
  if (!keys.size) return sources;
  const known = forgottenSources(ctx, keys);
  const indexed = new Set();
  const unfinished = new Map(); // id -> the source of a forget that was stopped half way
  const rows = (meta && meta.sources) || {};
  for (const id of Object.keys(rows)) {
    if (keys.has(idKey(id))) unfinished.set(id, conversations.sourceKey(rows[id]));
    else indexed.add(conversations.sourceKey(rows[id]));
  }
  return sources.filter(function (src) {
    const id = idOf(src);
    const gone = known.is(src, id);
    if (gone !== null) return !gone;
    const key = conversations.sourceKey(src);
    if (unfinished.has(id)) return unfinished.get(id) !== key;
    if (indexed.has(key)) return true;
    return sources.some((o) => o !== src && idOf(o) === id && !indexed.has(conversations.sourceKey(o)));
  });
}

// An entry without a source gets the one a full build found for it, so a conversation that takes the same id later is
// not mistaken for it. For a caller that holds build.lock; a busy meta.lock leaves it to the next build.
export function nameForgotten(ctx, id, src, core) {
  core.withMetaLock(ctx, { timeoutMs: 0 }, function () {
    const keys = readForgotten(ctx, core.dirOf);
    const entry = keys.get(core.keyOf(id));
    if (!keys.has(core.keyOf(id)) || (entry && entry.source)) return;
    keys.set(core.keyOf(id), entryOf(ctx, src, typeof entry === 'string' ? entry : nowIso(ctx)));
    writeForgotten(ctx, core.dirOf, keys);
  });
}

// `ref` was the id of a forgotten conversation, or the start of it, and now finds only the other one with that id. A
// forget that is run twice must not take that one: it wants the longer id.
function meansForgotten(ctx, keys, row, ref) {
  for (const place of placesOf(ctx, row)) {
    const tail = secondId('', place);
    if (!row.id.endsWith(tail)) continue;
    const base = row.id.slice(0, -tail.length);
    if (!keys.has(idKey(base))) continue;
    if (base.indexOf(ref) === 0 || base.split(':').pop().indexOf(ref) === 0) return true;
  }
  return false;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function countOrphanRawRows(ctx, mainMeta, rawMeta) {
  const mainDir = indexDir(ctx);
  if (mainMeta === undefined) mainMeta = readJsonSafe(path.join(mainDir, 'meta.json'));
  if (rawMeta === undefined) rawMeta = readJsonSafe(path.join(mainDir, 'raw', 'meta.json'));
  const mainSources = (mainMeta && mainMeta.sources) || {};
  const rawSources = (rawMeta && rawMeta.sources) || {};
  let count = 0;
  Object.keys(rawSources).forEach(function (id) {
    if (Object.prototype.hasOwnProperty.call(mainSources, id) && mainSources[id]) return;
    const row = rawSources[id];
    const srcPath = row && typeof row.path === 'string' ? row.path : '';
    if (!srcPath) {
      count++;
      return;
    }
    try {
      fs.statSync(srcPath);
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) count++;
    }
  });
  return count;
}

function busy(code, lock, holder) {
  const e = new Error(
    (lock === 'Trash'
      ? 'the Trash is unusable; nothing was changed'
      : 'the index is busy (' + lock + '); nothing was changed, try again') +
      (holder && holder.pid ? ' (pid ' + holder.pid + ')' : ''),
  );
  e.code = code;
  if (lock === 'Trash') e.code = 'CONV_FORGET_TRASH';
  return e;
}

// The error of a forget that was taken back: the reason, and that nothing changed.
function notForgotten(e) {
  if (e && /^CONV_FORGET_/.test(e.code || '')) return e;
  const err = new Error('nothing was changed, try again: ' + ((e && e.message) || String(e)));
  err.code = 'CONV_FORGET_FAILED';
  err.cause = e;
  return err;
}

function clockOf(opts) {
  return opts && typeof opts.clock === 'function' ? opts.clock : Date.now;
}

function sleepFnOf(opts) {
  if (opts && typeof opts.sleepSync === 'function') return opts.sleepSync;
  return function (ms) {
    try {
      _lockfile.pause(ms);
    } catch {
      /* no Atomics.wait */
    }
  };
}

function lockWaitMsOf(opts) {
  if (opts && typeof opts.lockWaitMs === 'number' && Number.isFinite(opts.lockWaitMs) && opts.lockWaitMs >= 0) {
    return opts.lockWaitMs;
  }
  return DEFAULT_LOCK_WAIT_MS;
}

function waitForLock(tryAcquire, opts, deadlineMs) {
  const now = clockOf(opts);
  const pause = sleepFnOf(opts);
  for (;;) {
    const res = tryAcquire();
    if (res && res.ok) return res;
    const remaining = deadlineMs - now();
    if (remaining <= 0) return res || { ok: false, holder: null };
    pause(Math.min(LOCK_POLL_MS, remaining));
  }
}

function mutateForgotten(ctx, core, key, change, waitOpts, deadlineMs) {
  let prevValue = undefined;
  let hadBefore = false;
  let nextSize = 0;
  let existed = false;
  const added = [];
  let of = key;
  const got = waitForLock(
    function () {
      const res = core.withMetaLock(ctx, { timeoutMs: 0 }, function () {
        const cur = readForgotten(ctx, core.dirOf);
        if (cur.has(key)) {
          hadBefore = true;
          prevValue = cur.get(key);
        }
        if (change.op === 'set') {
          // Nothing names the source any more (a forget that is run again): what the entry says of it stays.
          cur.set(
            key,
            typeof change.value === 'string' && prevValue && prevValue.source
              ? Object.assign({}, prevValue, { at: change.value })
              : prevValue && prevValue.of
                ? Object.assign({ of: prevValue.of }, change.value)
                : change.value,
          );
          of = rootOf(cur, key);
          (change.also || []).forEach(function (other) {
            const k = idKey(other.id);
            if (cur.has(k)) return;
            cur.set(k, Object.assign({ of: of }, entryOf(ctx, other, nowIso(ctx))));
            added.push(k);
          });
          existed = true;
          writeForgotten(ctx, core.dirOf, cur);
        } else if (change.op === 'delete') {
          existed = cur.has(key);
          if (existed) {
            of = rootOf(cur, key);
            Array.from(cur.keys()).forEach((k) => rootOf(cur, k) === of && k !== of && cur.delete(k));
            cur.delete(of);
            if (cur.size) writeForgotten(ctx, core.dirOf, cur);
            else fs.rmSync(forgottenPath(ctx, core.dirOf), { force: true });
          }
        } else if (change.op === 'restore') {
          if (change.hadBefore) cur.set(key, change.prevValue);
          else cur.delete(key);
          (change.added || []).forEach((k) => cur.delete(k));
          if (cur.size) writeForgotten(ctx, core.dirOf, cur);
          else fs.rmSync(forgottenPath(ctx, core.dirOf), { force: true });
        }
        nextSize = cur.size;
      });
      return res && res.acquired ? { ok: true } : { ok: false };
    },
    waitOpts,
    deadlineMs,
  );
  if (!got.ok) return { acquired: false };
  return { acquired: true, hadBefore, prevValue, added, of, existed, size: nextSize };
}

function ownFiles(core, ctx, rctx, id) {
  return [
    core.chunkPath(ctx, id),
    core.tokenPath(ctx, id),
    core.vocPath(ctx, id),
    core.vectorPath(ctx, id),
    core.rawRefsPath(rctx, id),
    core.chunkPath(rctx, id),
    core.tokenPath(rctx, id),
    core.vocPath(rctx, id),
    core.rawVectorPath(rctx, id),
  ].filter(function (f) {
    try {
      return fs.existsSync(f);
    } catch {
      return false;
    }
  });
}

function readRefs(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  raw.split('\n').forEach(function (line) {
    if (!line) return;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.h === 'string') out.push(r);
    } catch {
      /* torn line */
    }
  });
  return out;
}

function countLines(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return 0;
  }
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function allRows(mainMeta, rawMeta) {
  const seen = new Set();
  const rows = [];
  function add(meta) {
    if (!meta || !meta.sources) return;
    Object.keys(meta.sources).forEach(function (id) {
      if (seen.has(id)) return;
      const row = meta.sources[id];
      if (!row) return;
      seen.add(id);
      rows.push(row);
    });
  }
  add(mainMeta);
  add(rawMeta);
  return rows;
}

function nowIso(ctx) {
  return (ctx && ctx.now && ctx.now()) || new Date().toISOString();
}

function compactStamp(iso) {
  return String(iso || new Date().toISOString())
    .replace(/[-:]/g, '')
    .replace(/\..*$/, '');
}

function forgottenKeysOf(core, ctx) {
  return readForgotten(ctx, core.dirOf);
}

function trashIsUsable(ctx) {
  const platform = (ctx && ctx.platform) || process.platform;
  if (platform === 'win32') return true;
  try {
    if (platform === 'darwin') {
      const dir = path.join(ctx.home, '.Trash');
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.keyflip-forget-probe-' + process.pid);
      fs.writeFileSync(probe, 'probe', { mode: 0o600 });
      fs.rmSync(probe, { force: true });
      return true;
    }
    const dataHome =
      (ctx && ctx.xdgDataHome) ||
      (ctx && ctx.env && ctx.env.XDG_DATA_HOME) ||
      path.join((ctx && ctx.home) || os.homedir(), '.local', 'share');
    const filesDir = path.join(dataHome, 'Trash', 'files');
    const infoDir = path.join(dataHome, 'Trash', 'info');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(infoDir, { recursive: true });
    const probe = path.join(filesDir, '.keyflip-forget-probe-' + process.pid);
    fs.writeFileSync(probe, 'probe', { mode: 0o600 });
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

// ---- image scanning and cleanup (D1) -------------------------------------------------------
function knownImageIndex(ctx) {
  const storeDir = _images.storeDir(ctx.configDir);
  const byHash = new Map();
  const byShort = new Map();
  function addFull(hash, file) {
    if (!HASH_RE.test(hash)) return;
    if (!byHash.has(hash)) byHash.set(hash, file || null);
    else if (file && !byHash.get(hash)) byHash.set(hash, file);
    const short = hash.slice(0, 16);
    if (!byShort.has(short)) byShort.set(short, new Set());
    byShort.get(short).add(hash);
  }
  for (const item of _images.storeList(storeDir)) {
    addFull(item.hash, item.file);
  }
  for (const sp of _imagevec.listSpaces(ctx)) {
    for (const file of [path.join(sp.dir, 'rows.jsonl'), path.join(sp.dir, 'refused.jsonl')]) {
      let raw = '';
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (r && typeof r.hash === 'string') addFull(r.hash.toLowerCase(), null);
        } catch {
          /* torn tail */
        }
      }
    }
  }
  const gRef = path.join(_imagevec.rootDir(ctx), 'refused.jsonl');
  try {
    const raw = fs.readFileSync(gRef, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && typeof r.hash === 'string') addFull(r.hash.toLowerCase(), null);
      } catch {
        /* torn tail */
      }
    }
  } catch {
    /* absent */
  }
  const qDoc = readJsonSafe(_imagevec.quarantinePath(ctx));
  if (qDoc && typeof qDoc === 'object') {
    for (const bucket of [qDoc.strikes, qDoc.quarantined]) {
      if (!bucket || typeof bucket !== 'object') continue;
      for (const h of Object.keys(bucket)) addFull(h.toLowerCase(), null);
    }
  }
  const refs = readJsonSafe(_imagevec.refsPath(ctx));
  if (refs && refs.byImage && typeof refs.byImage === 'object') {
    for (const h of Object.keys(refs.byImage)) addFull(h.toLowerCase(), null);
  }
  return { byHash, byShort, refs };
}

function collectRefsFromChunkFile(file, idx) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { hashes: new Set(), unreadable: false };
    return { hashes: new Set(), unreadable: true };
  }
  const hashes = new Set();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const refs = _images.chunkImageRefs(line);
    for (const h of refs.full) hashes.add(h);
    for (const s of refs.short) {
      const matched = idx.byShort.get(s);
      if (matched) for (const h of matched) hashes.add(h);
    }
  }
  return { hashes, unreadable: false };
}

function hasRefsEntryFor(refs, id) {
  if (!refs || typeof refs !== 'object') return false;
  if (refs.sources && Object.prototype.hasOwnProperty.call(refs.sources, id)) return true;
  if (refs.bySource && Object.prototype.hasOwnProperty.call(refs.bySource, id)) return true;
  if (refs.byImage && typeof refs.byImage === 'object') {
    for (const h of Object.keys(refs.byImage)) {
      const arr = refs.byImage[h];
      if (Array.isArray(arr) && arr.some((r) => r && r.id === id)) return true;
    }
  }
  return false;
}

function scanImages(ctx, core, rctx, id, mainMeta, rawMeta, keys) {
  const idx = knownImageIndex(ctx);
  const refs = idx.refs;
  const targetKey = core.keyOf(id);
  const targetFileName = targetKey + '.jsonl';
  const idHashes = new Set();
  const unreadableChunkFiles = [];

  for (const file of [core.chunkPath(ctx, id), core.chunkPath(rctx, id)]) {
    const r = collectRefsFromChunkFile(file, idx);
    for (const h of r.hashes) idHashes.add(h);
    if (r.unreadable && unreadableChunkFiles.indexOf(file) === -1) unreadableChunkFiles.push(file);
  }
  if (refs && refs.bySource && refs.bySource[id] && refs.bySource[id].images) {
    for (const h of Object.keys(refs.bySource[id].images)) {
      if (HASH_RE.test(h)) idHashes.add(h);
    }
  }
  if (refs && refs.byImage && typeof refs.byImage === 'object') {
    for (const h of Object.keys(refs.byImage)) {
      const arr = refs.byImage[h];
      if (HASH_RE.test(h) && Array.isArray(arr) && arr.some((r) => r && r.id === id)) idHashes.add(h);
    }
  }

  const otherHashes = new Set();
  for (const dir of [path.join(core.dirOf(ctx), 'chunks'), path.join(core.dirOf(rctx), 'chunks')]) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      if (unreadableChunkFiles.indexOf(dir) === -1) unreadableChunkFiles.push(dir);
      continue;
    }
    for (const name of entries.sort()) {
      if (!name.endsWith('.jsonl') || name === targetFileName) continue;
      const file = path.join(dir, name);
      const r = collectRefsFromChunkFile(file, idx);
      if (r.unreadable) {
        if (unreadableChunkFiles.indexOf(file) === -1) unreadableChunkFiles.push(file);
      } else {
        for (const h of r.hashes) otherHashes.add(h);
      }
    }
  }

  if (refs && refs.byImage && typeof refs.byImage === 'object') {
    const mainSources = (mainMeta && mainMeta.sources) || {};
    const rawSources = (rawMeta && rawMeta.sources) || {};
    for (const h of Object.keys(refs.byImage)) {
      const arr = refs.byImage[h];
      if (!Array.isArray(arr)) continue;
      for (const r of arr) {
        if (!r || !r.id || r.id === id) continue;
        if (keys && keys.has(core.keyOf(r.id))) continue;
        const alive =
          Object.prototype.hasOwnProperty.call(mainSources, r.id) ||
          Object.prototype.hasOwnProperty.call(rawSources, r.id) ||
          fs.existsSync(core.chunkPath(ctx, r.id)) ||
          fs.existsSync(core.chunkPath(rctx, r.id));
        if (alive && HASH_RE.test(h)) otherHashes.add(h);
      }
    }
  }

  const exclusiveHashes = new Set();
  const sharedHashes = new Set();
  const exclusiveFiles = [];
  if (unreadableChunkFiles.length > 0) {
    for (const h of idHashes) sharedHashes.add(h);
  } else {
    for (const h of idHashes) {
      if (otherHashes.has(h)) sharedHashes.add(h);
      else {
        exclusiveHashes.add(h);
        const f = idx.byHash.get(h);
        if (f && fs.existsSync(f)) exclusiveFiles.push(f);
      }
    }
  }

  return {
    idHashes,
    exclusiveHashes,
    sharedHashes,
    exclusiveFiles: exclusiveFiles.sort(),
    unreadableChunkFiles,
    hasRefs: hasRefsEntryFor(refs, id),
  };
}

function recoverSpaceReadyFiles(spaceDir) {
  const vecReady = path.join(spaceDir, 'vectors.f32.forget-ready');
  const rowsReady = path.join(spaceDir, 'rows.jsonl.forget-ready');
  const vecFile = path.join(spaceDir, 'vectors.f32');
  const rowsFile = path.join(spaceDir, 'rows.jsonl');
  if (fs.existsSync(rowsReady)) {
    if (fs.existsSync(vecReady)) fs.renameSync(vecReady, vecFile);
    fs.renameSync(rowsReady, rowsFile);
  } else if (fs.existsSync(vecReady)) {
    fs.rmSync(vecReady, { force: true });
  }
  for (const tmp of ['vectors.f32.forget-tmp', 'rows.jsonl.forget-tmp']) {
    const f = path.join(spaceDir, tmp);
    if (fs.existsSync(f)) fs.rmSync(f, { force: true });
  }
}

function hasPendingImageRecovery(ctx) {
  for (const sp of _imagevec.listSpaces(ctx)) {
    for (const name of [
      'vectors.f32.forget-ready',
      'rows.jsonl.forget-ready',
      'vectors.f32.forget-tmp',
      'rows.jsonl.forget-tmp',
    ]) {
      if (fs.existsSync(path.join(sp.dir, name))) return true;
    }
  }
  return false;
}

function filterJsonlByHash(file, exclusiveHashes) {
  if (!exclusiveHashes.size || !fs.existsSync(file)) return;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const lines = raw.split('\n');
  const kept = [];
  let changed = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj = null;
    try {
      obj = JSON.parse(line);
    } catch {
      kept.push(line);
      continue;
    }
    if (obj && typeof obj.hash === 'string' && exclusiveHashes.has(obj.hash.toLowerCase())) {
      changed = true;
      continue;
    }
    kept.push(line);
  }
  if (!changed) return;
  if (!kept.length) fs.rmSync(file, { force: true });
  else _fsutil.atomicWrite(file, kept.join('\n') + '\n', 0o600);
}

function dropImageVectors(ctx, id, exclusiveHashes) {
  const root = _imagevec.rootDir(ctx);
  if (!fs.existsSync(root)) return;

  for (const sp of _imagevec.listSpaces(ctx)) {
    recoverSpaceReadyFiles(sp.dir);
    if (exclusiveHashes.size) {
      const rowsFile = path.join(sp.dir, 'rows.jsonl');
      const vecFile = path.join(sp.dir, 'vectors.f32');
      let rawRows = '';
      try {
        rawRows = fs.readFileSync(rowsFile, 'utf8');
      } catch {
        rawRows = '';
      }
      if (rawRows) {
        const parsed = [];
        for (const line of rawRows.split('\n')) {
          if (!line.trim()) continue;
          try {
            const r = JSON.parse(line);
            if (r && Number.isInteger(r.n) && typeof r.hash === 'string') parsed.push(r);
          } catch {
            /* torn tail */
          }
        }
        const rowBytes = sp.dims * 4;
        const vecBuf = fs.existsSync(vecFile) ? fs.readFileSync(vecFile) : Buffer.alloc(0);
        const keepRows = [];
        const keepVecs = [];
        let changed = false;
        for (let i = 0; i < parsed.length; i++) {
          const r = parsed[i];
          if (exclusiveHashes.has(r.hash.toLowerCase())) {
            changed = true;
            continue;
          }
          const offset = i * rowBytes;
          if (offset + rowBytes <= vecBuf.length) {
            keepVecs.push(vecBuf.subarray(offset, offset + rowBytes));
          }
          keepRows.push(JSON.stringify(Object.assign({}, r, { n: keepRows.length })));
        }
        if (changed) {
          const vecTmp = vecFile + '.forget-tmp';
          const vecReady = vecFile + '.forget-ready';
          const rowsTmp = rowsFile + '.forget-tmp';
          const rowsReady = rowsFile + '.forget-ready';
          fs.writeFileSync(vecTmp, keepVecs.length ? Buffer.concat(keepVecs) : Buffer.alloc(0), { mode: 0o600 });
          fs.renameSync(vecTmp, vecReady);
          fs.writeFileSync(rowsTmp, keepRows.length ? keepRows.join('\n') + '\n' : '', { mode: 0o600 });
          fs.renameSync(rowsTmp, rowsReady);
          fs.renameSync(vecReady, vecFile);
          fs.renameSync(rowsReady, rowsFile);
        }
      }
      filterJsonlByHash(path.join(sp.dir, 'refused.jsonl'), exclusiveHashes);
    }
  }

  if (exclusiveHashes.size) {
    filterJsonlByHash(path.join(root, 'refused.jsonl'), exclusiveHashes);
    const qFile = _imagevec.quarantinePath(ctx);
    if (fs.existsSync(qFile)) {
      const q = readJsonSafe(qFile);
      if (q && typeof q === 'object' && !Array.isArray(q)) {
        let changed = false;
        for (const bucket of [q.strikes, q.quarantined]) {
          if (!bucket || typeof bucket !== 'object') continue;
          for (const h of Array.from(exclusiveHashes)) {
            if (Object.prototype.hasOwnProperty.call(bucket, h)) {
              delete bucket[h];
              changed = true;
            }
          }
        }
        if (changed) _fsutil.atomicWrite(qFile, JSON.stringify(q), 0o600);
      }
    }
  }

  const refsFile = _imagevec.refsPath(ctx);
  if (fs.existsSync(refsFile)) {
    const refs = readJsonSafe(refsFile);
    if (refs && typeof refs === 'object' && refs.version === 2) {
      let changed = false;
      if (refs.sources && Object.prototype.hasOwnProperty.call(refs.sources, id)) {
        delete refs.sources[id];
        changed = true;
      }
      if (refs.bySource && Object.prototype.hasOwnProperty.call(refs.bySource, id)) {
        delete refs.bySource[id];
        changed = true;
      }
      if (refs.byImage && typeof refs.byImage === 'object') {
        for (const h of Object.keys(refs.byImage)) {
          if (exclusiveHashes.has(h.toLowerCase())) {
            delete refs.byImage[h];
            changed = true;
            continue;
          }
          const arr = refs.byImage[h];
          if (!Array.isArray(arr)) continue;
          const nextArr = arr.filter((r) => r && r.id !== id);
          if (nextArr.length !== arr.length) {
            changed = true;
            if (nextArr.length) refs.byImage[h] = nextArr;
            else delete refs.byImage[h];
          }
        }
      }
      if (changed) _fsutil.atomicWrite(refsFile, JSON.stringify(refs), 0o600);
    }
  }
}

// ---- shared raw items reassignment (D2) ----------------------------------------------------
function scanShared(core, rctx, id, rmeta) {
  const ownerFile = core.rawRefsPath(rctx, id);
  const ownerName = path.basename(ownerFile);
  const ownerRefs = readRefs(ownerFile);
  const owned = new Set();
  ownerRefs.forEach(function (r) {
    if (r.o === 1) owned.add(r.h);
  });
  const chunksByItem = new Map();
  core.readChunks(core.chunkPath(rctx, id)).forEach(function (c) {
    if (!c || typeof c.ih !== 'string' || !owned.has(c.ih)) return;
    if (!chunksByItem.has(c.ih)) chunksByItem.set(c.ih, []);
    chunksByItem.get(c.ih).push(c);
  });
  const keyToId = new Map();
  Object.keys((rmeta && rmeta.sources) || {}).forEach(function (rid) {
    keyToId.set(core.keyOf(rid), rid);
  });
  const targets = new Map();
  const refsDir = path.join(core.dirOf(rctx), 'refs');
  let names = [];
  try {
    names = fs.readdirSync(refsDir).sort();
  } catch {
    names = [];
  }
  names.forEach(function (name) {
    if (!/\.jsonl$/.test(name) || name === ownerName) return;
    const rid = keyToId.get(name.slice(0, -'.jsonl'.length));
    if (!rid) return;
    readRefs(path.join(refsDir, name)).forEach(function (line) {
      if (!owned.has(line.h) || targets.has(line.h)) return;
      targets.set(line.h, rid);
    });
  });
  const exclusive = [];
  owned.forEach(function (h) {
    if (!targets.has(h)) exclusive.push(h);
  });
  return { owned: owned, chunksByItem: chunksByItem, targets: targets, exclusive: exclusive };
}

function fingerprintOf(h) {
  return Buffer.from(String(h).slice(0, 32), 'hex').toString('latin1');
}

function dropStored(rctx, core, remove) {
  if (!remove.size) return;
  const file = path.join(core.dirOf(rctx), 'items.idx');
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return;
  }
  const keep = [];
  for (let i = 0; i + 16 <= buf.length; i += 16) {
    const k = buf.toString('latin1', i, i + 16);
    if (!remove.has(k)) keep.push(buf.subarray(i, i + 16));
  }
  if (keep.length === buf.length / 16) return;
  const out = Buffer.concat(keep);
  _fsutil.atomicWrite(file, out, 0o600);
}

function applyReassign(core, rctx, rmeta, plan, rollback) {
  const rb = Array.isArray(rollback) ? rollback : [];
  const byTarget = new Map();
  plan.targets.forEach(function (rid, h) {
    if (!byTarget.has(rid)) byTarget.set(rid, new Set());
    byTarget.get(rid).add(h);
  });
  const updates = new Map();
  byTarget.forEach(function (assigned, rid) {
    const row = rmeta.sources[rid];
    if (!row) return;
    const cFile = core.chunkPath(rctx, rid);
    const tFile = core.tokenPath(rctx, rid);
    const vFile = core.vocPath(rctx, rid);
    const refsFile = core.rawRefsPath(rctx, rid);
    const cExisted = fs.existsSync(cFile);
    const tExisted = fs.existsSync(tFile);
    const baseChunkBytes = fileSize(cFile);
    const baseTokBytes = fileSize(tFile);
    const vRaw = fs.existsSync(vFile) ? fs.readFileSync(vFile) : null;
    const refsRaw = fs.existsSync(refsFile) ? fs.readFileSync(refsFile) : null;
    rb.push({
      cFile: cFile,
      tFile: tFile,
      vFile: vFile,
      refsFile: refsFile,
      cExisted: cExisted,
      tExisted: tExisted,
      baseChunkBytes: baseChunkBytes,
      baseTokBytes: baseTokBytes,
      vRaw: vRaw,
      refsRaw: refsRaw,
    });
    const committedChunks = row.chunkBytes || 0;
    const committedTokens = row.tokBytes || 0;
    if (fileSize(cFile) > committedChunks) fs.truncateSync(cFile, committedChunks);
    if (fileSize(tFile) > committedTokens) fs.truncateSync(tFile, committedTokens);
    const curChunks = countLines(cFile);
    const curChunkBytes = fileSize(cFile);
    const curTokBytes = fileSize(tFile);
    const vocab = new Set();
    try {
      (vRaw ? vRaw.toString('utf8') : '').split('\n').forEach(function (w) {
        if (w) vocab.add(w);
      });
    } catch {
      /* rebuilt */
    }
    let existingRaw = '';
    try {
      existingRaw = fs.readFileSync(cFile, 'utf8');
    } catch {
      existingRaw = '';
    }
    const vocabBefore = vocab.size;
    let n = curChunks;
    let chars = 0;
    let ownedAdded = 0;
    const lines = [];
    const toks = [];
    assigned.forEach(function (h) {
      if (existingRaw.indexOf('"ih":"' + h + '"') !== -1) return;
      const chunks = plan.chunksByItem.get(h) || [];
      if (!chunks.length) return;
      chunks.forEach(function (c) {
        const enc = core.encodeChunkTokens(c.text, vocab);
        const chunk = Object.assign({}, c, { n: n++ });
        chunk.len = enc.len;
        const line = JSON.stringify(chunk) + '\n';
        lines.push(line);
        toks.push(enc.buf);
        chars += c.text.length;
      });
      ownedAdded++;
    });
    if (lines.length) {
      fs.appendFileSync(cFile, lines.join(''), { mode: 0o600 });
      fs.appendFileSync(tFile, Buffer.concat(toks), { mode: 0o600 });
    }
    if (vocab.size !== vocabBefore) _fsutil.atomicWrite(vFile, Array.from(vocab).join('\n'), 0o600);
    if (refsRaw !== null) {
      let changed = false;
      const out = refsRaw
        .toString('utf8')
        .split('\n')
        .map(function (line) {
          if (!line) return line;
          let r;
          try {
            r = JSON.parse(line);
          } catch {
            return line;
          }
          if (r && assigned.has(r.h) && r.o !== 1) {
            r.o = 1;
            changed = true;
            return JSON.stringify(r);
          }
          return line;
        })
        .join('\n');
      if (changed) _fsutil.atomicWrite(refsFile, out, 0o600);
    }
    const chunks = countLines(cFile);
    const nextRow = Object.assign({}, row, {
      chunks: chunks,
      chunkBytes: fileSize(cFile),
      tokBytes: fileSize(tFile),
      bytes: fileSize(cFile),
      chars: (row.chars || 0) + chars,
      owned: (row.owned || 0) + ownedAdded,
      hash: 'raw:' + chunks + ':' + fileSize(cFile),
    });
    updates.set(rid, nextRow);
  });
  return { updates: updates, rollback: rb };
}

function rollbackReassign(rollback) {
  if (!Array.isArray(rollback)) return;
  for (let i = rollback.length - 1; i >= 0; i--) {
    const r = rollback[i];
    try {
      if (!r.cExisted) fs.rmSync(r.cFile, { force: true });
      else if (fs.existsSync(r.cFile)) fs.truncateSync(r.cFile, r.baseChunkBytes);
      if (!r.tExisted) fs.rmSync(r.tFile, { force: true });
      else if (fs.existsSync(r.tFile)) fs.truncateSync(r.tFile, r.baseTokBytes);
      if (r.vRaw === null) fs.rmSync(r.vFile, { force: true });
      else _fsutil.atomicWrite(r.vFile, r.vRaw, 0o600);
      if (r.refsRaw === null) fs.rmSync(r.refsFile, { force: true });
      else _fsutil.atomicWrite(r.refsFile, r.refsRaw, 0o600);
    } catch {
      /* best-effort */
    }
  }
}

// ---- Trash staging bundle inside conv-index/ (D4) ------------------------------------------
function stagePathOf(mainDir, rawDir, imgDir, file) {
  const abs = path.resolve(file);
  if (abs.startsWith(path.resolve(rawDir) + path.sep)) {
    return path.join('raw', path.relative(rawDir, abs));
  }
  if (abs.startsWith(path.resolve(mainDir) + path.sep)) {
    return path.join('main', path.relative(mainDir, abs));
  }
  if (abs.startsWith(path.resolve(imgDir) + path.sep)) {
    return path.join('images', path.basename(abs));
  }
  throw new Error('not a file of the index: ' + abs);
}

function removeEmptyDirs(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) removeEmptyDirs(path.join(dir, e.name));
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

function restoreStageDir(stageDir, mainDir, rawDir, imgDir) {
  if (!fs.existsSync(stageDir)) return;
  function restoreSub(sub, targetRoot) {
    const base = path.join(stageDir, sub);
    if (!fs.existsSync(base)) return;
    function walkSub(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const src = path.join(dir, e.name);
        if (e.isDirectory()) walkSub(src);
        else {
          const rel = path.relative(base, src);
          const dst = path.join(targetRoot, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.renameSync(src, dst);
        }
      }
    }
    walkSub(base);
  }
  restoreSub('main', mainDir);
  restoreSub('raw', rawDir);
  restoreSub('images', imgDir);
  // Only what was made here goes. A file that found no place stays, and with it the folder.
  fs.rmSync(path.join(stageDir, 'rows.json'), { force: true });
  fs.rmSync(path.join(stageDir, 'writes'), { recursive: true, force: true });
  removeEmptyDirs(stageDir);
}

function findStageDirs(mainDir) {
  try {
    return fs
      .readdirSync(mainDir)
      .filter((n) => n.startsWith(STAGE_PREFIX))
      .sort()
      .map((n) => path.join(mainDir, n));
  } catch {
    return [];
  }
}

function stageBelongsTo(stageDir, id, key) {
  const rows = readJsonSafe(path.join(stageDir, 'rows.json'));
  if (rows && ((rows.main && rows.main.id === id) || (rows.raw && rows.raw.id === id))) return true;
  for (const sub of [
    path.join(stageDir, 'main', 'chunks', key + '.jsonl'),
    path.join(stageDir, 'raw', 'chunks', key + '.jsonl'),
    path.join(stageDir, 'raw', 'refs', key + '.jsonl'),
  ]) {
    if (fs.existsSync(sub)) return true;
  }
  return false;
}

function cleanDeadTmpFiles(dirs) {
  const tmpRe = /\.tmp-(\d+)-\d+$/;
  const lockTmpRe = /\.lock\.(\d+)-[^/]+\.tmp$/;
  for (const root of dirs) {
    if (!fs.existsSync(root)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(root, e.name);
      if (e.isDirectory()) continue;
      if (e.name.endsWith('.forget-tmp')) {
        try {
          fs.rmSync(full, { force: true });
        } catch {
          /* best effort */
        }
        continue;
      }
      const m = tmpRe.exec(e.name) || lockTmpRe.exec(e.name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) {
        try {
          fs.rmSync(full, { force: true });
        } catch {
          /* best effort */
        }
      }
    }
  }
}

function pickStageDir(mainDir, iso) {
  const base = path.join(mainDir, STAGE_PREFIX + compactStamp(iso));
  if (!fs.existsSync(base)) return base;
  let n = 2;
  while (fs.existsSync(base + '-' + n)) n++;
  return base + '-' + n;
}

function restoreRawSnapshot(rawMetaFile, rawMetaBuf, rawIdxFile, rawIdxBuf) {
  try {
    if (rawMetaBuf === null) fs.rmSync(rawMetaFile, { force: true });
    else _fsutil.atomicWrite(rawMetaFile, rawMetaBuf, 0o600);
  } catch {
    /* best effort */
  }
  try {
    if (rawIdxBuf === null) fs.rmSync(rawIdxFile, { force: true });
    else _fsutil.atomicWrite(rawIdxFile, rawIdxBuf, 0o600);
  } catch {
    /* best effort */
  }
}

function undo(ctx, ref, opts, core) {
  const trimmed = String(ref || '').trim();
  const key = core.keyOf(trimmed);
  const deadlineMs = clockOf(opts)() + lockWaitMsOf(opts);
  const buildGot = waitForLock(
    function () {
      const bl = core.acquireBuildLock(ctx);
      return bl && bl.acquired ? { ok: true, lock: bl } : { ok: false, holder: bl && bl.holder };
    },
    opts,
    deadlineMs,
  );
  if (!buildGot.ok) throw busy('CONV_FORGET_BUSY', 'build.lock', buildGot.holder);
  const buildLock = buildGot.lock;
  try {
    const keys = readForgotten(ctx, core.dirOf);
    if (!keys.has(key)) {
      const e = new Error(
        "no forgotten conversation matching '" + trimmed + "' — it takes the full id, as the forget printed it",
      );
      e.code = 'CONV_NOT_FOUND';
      throw e;
    }
    // First the copies: as long as the entry is there, a run that stops here can be run again.
    const of = rootOf(keys, key);
    const putBack = () => (ctx.configDir ? cloudaside.putBack(ctx, of) : { back: [], left: [] });
    const first = putBack();
    const mut = mutateForgotten(ctx, core, key, { op: 'delete' }, opts, deadlineMs);
    if (!mut.acquired) {
      putAside(ctx, of, first.back);
      throw busy('CONV_FORGET_BUSY', 'meta.lock');
    }
    // A pull may have put one aside again until the entry was gone.
    const last = putBack();
    const put = { back: Array.from(new Set(first.back.concat(last.back))), left: last.left };
    const res = {
      id: trimmed,
      title: null,
      app: null,
      files: [],
      confirmed: !!opts.confirm,
      removed: false,
      undone: true,
      copies: put.back,
      trashNote:
        'files moved to the Trash are not put back automatically; run `keyflip conv index` to index from the source again',
    };
    if (put.left.length) res.leftOnDisk = put.left.map((l) => ({ file: l.file, what: 'copy', reason: l.reason }));
    return res;
  } finally {
    if (buildLock.owned) core.releaseBuildLock(ctx, buildLock.token);
  }
}

// True only when nothing is there for certain, not when it could not be looked at.
function isGone(file) {
  if (typeof file !== 'string' || !file) return false;
  try {
    fs.statSync(file);
    return false;
  } catch (e) {
    return !!e && e.code === 'ENOENT';
  }
}

export function forget(ctx, ref, opts, core) {
  opts = opts || {};
  if (opts.undo) return undo(ctx, ref, opts, core);
  const trimmed = String(ref || '').trim();
  const rctx = core.rawCtx(ctx);
  const mainDir = core.dirOf(ctx);
  const mainMeta = core.readMeta(ctx);
  const rawMeta = core.readMeta(rctx);
  const keys = forgottenKeysOf(core, ctx);
  const rows = allRows(mainMeta, rawMeta);
  let m = conversations.matchRef(rows, trimmed);
  if (m.match && meansForgotten(ctx, keys, m.match, trimmed)) {
    m = { match: null, reason: 'not-found', candidates: [m.match] };
  }
  const key = core.keyOf(trimmed);
  let id = null;
  if (m.match) id = m.match.id;
  else if (
    keys.has(key) &&
    (ownFiles(core, ctx, rctx, trimmed).length ||
      (mainMeta && mainMeta.sources && mainMeta.sources[trimmed]) ||
      (rawMeta && rawMeta.sources && rawMeta.sources[trimmed]) ||
      hasRefsEntryFor(readJsonSafe(_imagevec.refsPath(ctx)), trimmed) ||
      findStageDirs(mainDir).some((d) => stageBelongsTo(d, trimmed, key)) ||
      core.writes.countWrites(ctx, writerOf(ctx, trimmed, mainMeta, rawMeta, keys)).events > 0 ||
      hasPendingImageRecovery(ctx))
  ) {
    id = trimmed;
  } else {
    const e = new Error(
      m.reason === 'ambiguous'
        ? "'" + trimmed + "' matches several conversations — use more of the id"
        : "no conversation matching '" + trimmed + "'",
    );
    e.code = m.reason === 'ambiguous' ? 'CONV_AMBIGUOUS' : 'CONV_NOT_FOUND';
    e.candidates = m.candidates || [];
    throw e;
  }
  const mainRow = mainMeta && mainMeta.sources ? mainMeta.sources[id] || null : null;
  const rawRow = rawMeta && rawMeta.sources ? rawMeta.sources[id] || null : null;
  const files = ownFiles(core, ctx, rctx, id);
  const imgPlan = scanImages(ctx, core, rctx, id, mainMeta, rawMeta, keys);
  const orphanRawRows = countOrphanRawRows(ctx, mainMeta, rawMeta);
  const writes = core.writes.countWrites(ctx, writerOf(ctx, id, mainMeta, rawMeta, keys));
  const plan = {
    id: id,
    title: (mainRow && mainRow.title) || (rawRow && rawRow.title) || null,
    app: (mainRow && mainRow.app) || (rawRow && rawRow.app) || null,
    files: files.map(function (f) {
      return path.basename(f);
    }),
    images: imgPlan.exclusiveFiles.map(function (f) {
      return path.basename(f);
    }),
    imageCount: imgPlan.exclusiveFiles.length,
    sharedImages: imgPlan.sharedHashes.size,
    unreadableChunkFiles: imgPlan.unreadableChunkFiles,
    orphanRawRows: orphanRawRows,
    recordedWrites: writes.events,
    recordedWritePaths: writes.paths,
    copies: sameChat(ctx, mainRow || rawRow, id).files.filter((f) => cloudaside.isOwn(ctx, f)),
    // Its app deleted the transcript already (Claude Code does after 30 days): what goes to the Trash is the only copy.
    onlyCopy: isGone((mainRow || rawRow || {}).path),
    layers: [mainRow ? 'main' : null, rawRow ? 'raw' : null].filter(Boolean),
    confirmed: !!opts.confirm,
    removed: false,
    undone: false,
  };
  if (!opts.confirm) return plan;

  const deadlineMs = clockOf(opts)() + lockWaitMsOf(opts);
  const buildGot = waitForLock(
    function () {
      const bl = core.acquireBuildLock(ctx);
      return bl && bl.acquired ? { ok: true, lock: bl } : { ok: false, holder: bl && bl.holder };
    },
    opts,
    deadlineMs,
  );
  if (!buildGot.ok) throw busy('CONV_FORGET_BUSY', 'build.lock', buildGot.holder);
  const buildLock = buildGot.lock;
  try {
    return forgetLocked(ctx, id, plan, core, rctx, opts, deadlineMs);
  } finally {
    if (buildLock.owned) core.releaseBuildLock(ctx, buildLock.token);
  }
}

// The confirmed forget of one conversation, for a caller that holds build.lock: takes the other locks, then works.
function forgetLocked(ctx, id, plan, core, rctx, opts, deadlineMs) {
  let rawToken = null;
  let imgLock = null;
  try {
    const hasRaw = fs.existsSync(core.dirOf(rctx));
    if (hasRaw) {
      const rawGot = waitForLock(
        function () {
          const tok = core.acquireRawLock(rctx, { waitEmbedMs: 0 });
          return tok ? { ok: true, token: tok } : { ok: false };
        },
        opts,
        deadlineMs,
      );
      if (!rawGot.ok) throw busy('CONV_FORGET_BUSY', 'raw/build.lock');
      rawToken = rawGot.token;
    }
    if (fs.existsSync(_imagevec.rootDir(ctx))) {
      const imgGot = waitForLock(
        function () {
          const l = _imagevec.acquireLock(ctx);
          return l && l.ok ? { ok: true, lock: l } : { ok: false, holder: l && l.pid ? { pid: l.pid } : null };
        },
        opts,
        deadlineMs,
      );
      if (!imgGot.ok) throw busy('CONV_FORGET_BUSY', 'image-vectors/run.lock', imgGot.holder);
      imgLock = imgGot.lock;
    }
    const metaGot = waitForLock(
      function () {
        const res = core.withMetaLock(ctx, { timeoutMs: 0 }, function () {});
        return res && res.acquired ? { ok: true } : { ok: false };
      },
      opts,
      deadlineMs,
    );
    if (!metaGot.ok) throw busy('CONV_FORGET_BUSY', 'meta.lock');
    if (hasRaw) {
      const rawMetaGot = waitForLock(
        function () {
          const res = core.withMetaLock(rctx, { timeoutMs: 0 }, function () {});
          return res && res.acquired ? { ok: true } : { ok: false };
        },
        opts,
        deadlineMs,
      );
      if (!rawMetaGot.ok) throw busy('CONV_FORGET_BUSY', 'raw/meta.lock');
    }
    if (!trashIsUsable(ctx)) throw busy('CONV_FORGET_TRASH', 'Trash');
    const run = () => confirm(ctx, id, plan, core, rctx, opts, deadlineMs);
    if (!fs.existsSync(core.writes.dirOf(ctx))) return run();
    const writesGot = waitForLock(
      function () {
        const res = core.writes._withWriteLock(ctx, { lockTimeoutMs: 0 }, run);
        return { ok: res.acquired, value: res.value };
      },
      opts,
      deadlineMs,
    );
    if (!writesGot.ok) throw busy('CONV_FORGET_BUSY', 'writes/writes.lock');
    return writesGot.value;
  } finally {
    if (imgLock) imgLock.release();
    if (rawToken) core.releaseRawLock(rctx, rawToken);
  }
}

// A forget that was stopped half way left its key in forgotten.json and its rows in the index. Until it is finished the
// conversation is hidden, but so is every tool output that other conversations share with it: the raw layer keeps such
// a text once, in the file of the one that had it first. A build therefore finishes the forget before it reads
// anything. What cannot be finished now (another lock is busy, no Trash) stays whole and is reported.
// For a caller that holds build.lock. `mainMeta` is the main layer's meta.json, already read.
export function finishPending(ctx, mainMeta, opts, core) {
  const out = { finished: [], pending: [] };
  const keys = forgottenKeysOf(core, ctx);
  if (!keys.size) return out;
  const rctx = core.rawCtx(ctx);
  const ids = new Set();
  for (const meta of [mainMeta, core.readMeta(rctx)]) {
    for (const id of Object.keys((meta && meta.sources) || {})) if (keys.has(core.keyOf(id))) ids.add(id);
  }
  const once = Object.assign({}, opts, { lockWaitMs: 0 });
  for (const id of ids) {
    try {
      const plan = forgetLocked(ctx, id, {}, core, rctx, once, clockOf(once)());
      out.finished.push({ id: id, leftOnDisk: plan.leftOnDisk || [] });
    } catch (e) {
      out.pending.push({ id: id, error: (e && e.message) || String(e) });
    }
  }
  return out;
}

// What the store of recorded file writes (src/writeindex.js) needs to know to find the writes of a conversation: its
// transcript, by its index row or by its entry in forgotten.json, and the transcripts the index knows as others.
function writerOf(ctx, id, mainMeta, rawMeta, keys) {
  const mainSources = (mainMeta && mainMeta.sources) || {};
  const rawSources = (rawMeta && rawMeta.sources) || {};
  const row = mainSources[id] || rawSources[id];
  const own = new Set(row ? placesOf(ctx, row) : []);
  const entry = keys.get(idKey(id));
  const others = new Set();
  for (const sources of [mainSources, rawSources]) {
    for (const other of Object.keys(sources)) {
      if (other !== id) for (const place of placesOf(ctx, sources[other])) others.add(place);
    }
  }
  let base = id;
  for (const place of own) if (id.endsWith(secondId('', place))) base = id.slice(0, -secondId('', place).length);
  return {
    id: base,
    known: own.size > 0 || !!(entry && entry.source),
    owns: function (source) {
      const place = path.resolve(source);
      return own.size ? own.has(place) : !!(entry && entry.source) && placeHash(ctx, place) === entry.source;
    },
    others: others,
  };
}

function confirm(ctx, id, plan, core, rctx, opts, deadlineMs) {
  const key = core.keyOf(id);
  const mainDir = core.dirOf(ctx);
  const rawDir = core.dirOf(rctx);
  const imgDir = _images.storeDir(ctx.configDir);

  // Clean any dead-PID temp leftovers from an interrupted prior run, and restore any half-built stage dir for id.
  const tmpDirs = [
    mainDir,
    path.join(mainDir, 'chunks'),
    path.join(mainDir, 'tokens'),
    path.join(mainDir, 'vectors'),
    rawDir,
    path.join(rawDir, 'chunks'),
    path.join(rawDir, 'tokens'),
    path.join(rawDir, 'refs'),
    path.join(rawDir, 'vectors'),
    _imagevec.rootDir(ctx),
  ];
  for (const sp of _imagevec.listSpaces(ctx)) tmpDirs.push(sp.dir);
  cleanDeadTmpFiles(tmpDirs);
  for (const d of findStageDirs(mainDir)) {
    if (stageBelongsTo(d, id, key)) restoreStageDir(d, mainDir, rawDir, imgDir);
  }

  const mainMeta = core.readMeta(ctx);
  const rawMeta = core.readMeta(rctx);
  const mainRow = mainMeta && mainMeta.sources ? mainMeta.sources[id] || null : null;
  const rawRow = rawMeta && rawMeta.sources ? rawMeta.sources[id] || null : null;
  const rawMetaFile = core.metaPath(rctx);
  const rawIdxFile = path.join(rawDir, 'items.idx');
  const rawMetaBuf = fs.existsSync(rawMetaFile) ? fs.readFileSync(rawMetaFile) : null;
  const rawIdxBuf = fs.existsSync(rawIdxFile) ? fs.readFileSync(rawIdxFile) : null;

  const scanned = scanShared(core, rctx, id, rawMeta);
  const preKeys = forgottenKeysOf(core, ctx);
  const imgPlan = scanImages(ctx, core, rctx, id, mainMeta, rawMeta, preKeys);
  plan.images = imgPlan.exclusiveFiles.map((f) => path.basename(f));
  plan.imageCount = imgPlan.exclusiveFiles.length;
  plan.sharedImages = imgPlan.sharedHashes.size;
  plan.unreadableChunkFiles = imgPlan.unreadableChunkFiles;
  const writer = writerOf(ctx, id, mainMeta, rawMeta, preKeys);
  const writes = core.writes.countWrites(ctx, writer);
  plan.recordedWrites = writes.events;
  plan.recordedWritePaths = writes.paths;
  const same = sameChat(ctx, mainRow || rawRow, id);
  plan.copies = [];

  const mark = mutateForgotten(
    ctx,
    core,
    key,
    { op: 'set', value: entryOf(ctx, mainRow || rawRow, nowIso(ctx)), also: same.others },
    opts,
    deadlineMs,
  );
  if (!mark.acquired) {
    throw busy('CONV_FORGET_BUSY', 'meta.lock');
  }

  // Until the files are in the Trash every step can be taken back, and any failure takes all of them back.
  const rollback = [];
  let stageDir = null;
  const revertBeforeTrash = function () {
    if (stageDir) {
      try {
        restoreStageDir(stageDir, mainDir, rawDir, imgDir);
      } catch {
        /* best effort */
      }
    }
    restoreRawSnapshot(rawMetaFile, rawMetaBuf, rawIdxFile, rawIdxBuf);
    rollbackReassign(rollback);
    try {
      mutateForgotten(
        ctx,
        core,
        key,
        { op: 'restore', hadBefore: mark.hadBefore, prevValue: mark.prevValue, added: mark.added },
        opts,
        clockOf(opts)() + lockWaitMsOf(opts),
      );
    } catch {
      /* the key stays: the conversation is hidden, and the next forget or build finishes the work */
    }
  };

  const left = [];
  try {
    const reassigned = applyReassign(core, rctx, rawMeta || { sources: {} }, scanned, rollback);

    // Commit reassigned targets into raw/meta.json while keeping id until final cleanup so crash recovery always sees id.
    if (rawMeta && rawMeta.sources && reassigned.updates.size) {
      const nextRaw = Object.assign({}, rawMeta.sources);
      reassigned.updates.forEach(function (row, rid) {
        nextRaw[rid] = row;
      });
      const wroteRaw = core.writeMeta(rctx, Object.assign({}, rawMeta, { sources: nextRaw }), {});
      if (!wroteRaw) throw busy('CONV_FORGET_BUSY', 'raw/meta.lock');
    }

    const removeStored = new Set();
    scanned.exclusive.forEach(function (h) {
      removeStored.add(fingerprintOf(h));
    });
    dropStored(rctx, core, removeStored);

    for (const uf of imgPlan.unreadableChunkFiles) {
      left.push({ file: uf, what: 'index file', reason: 'unreadable chunk file; kept image(s)' });
    }

    const filesToMove = ownFiles(core, ctx, rctx, id).concat(imgPlan.exclusiveFiles);
    if (filesToMove.length || mainRow || rawRow || writes.events) {
      stageDir = pickStageDir(mainDir, nowIso(ctx));
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(stageDir, 'rows.json'),
        JSON.stringify({ main: mainRow || null, raw: rawRow || null }, null, 2) + '\n',
        { mode: 0o600 },
      );
      for (const file of filesToMove) {
        if (!fs.existsSync(file)) continue;
        const rel = stagePathOf(mainDir, rawDir, imgDir, file);
        const dest = path.join(stageDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.renameSync(file, dest);
      }
      // Copies: the store is cleaned once they are in the Trash, so taking the forget back leaves it untouched.
      if (writes.events) core.writes.copyWrites(ctx, writer, path.join(stageDir, 'writes'));
      const trashFn = typeof opts.toTrash === 'function' ? opts.toTrash : _backuprotate.toTrash;
      const r = trashFn(ctx, stageDir);
      if (!r || !r.moved) throw busy('CONV_FORGET_TRASH', 'Trash');
    }
  } catch (e) {
    revertBeforeTrash();
    throw notForgotten(e);
  }

  const put = putAside(ctx, mark.of, same.files);
  plan.copies = put.moved;
  put.left.forEach((l) => left.push({ file: l.file, what: 'copy', reason: l.reason }));
  core.writes.purgeWrites(ctx, writer);
  dropImageVectors(ctx, id, imgPlan.exclusiveHashes);
  left.push(...core.dropSourcesVectorsAllSpaces(ctx, [id]));
  left.push(...core.dropSourcesVectorsAllSpaces(rctx, [id]));
  for (const lctx of [ctx, rctx]) {
    try {
      fs.rmSync(path.join(core.dirOf(lctx), 'vocab.cache'), { force: true });
    } catch {
      /* derived */
    }
    // Names every conversation; the writes of meta.json below make it again without this one.
    left.push(...core.dropSearchSummary(core.metaPath(lctx)));
  }
  try {
    const st = core.readScanState(ctx);
    let changed = false;
    if (st && st.deferred && st.deferred[id]) {
      delete st.deferred[id];
      changed = true;
    }
    if (st && st.current && (st.current.key === id || st.current.id === id)) {
      st.current = null;
      changed = true;
    }
    if (changed) core.writeScanState(ctx, st);
  } catch {
    /* derived */
  }
  try {
    fs.rmSync(core.classifyCachePath(ctx, id), { force: true });
  } catch {
    /* derived */
  }
  if (rawMeta && rawMeta.sources && rawRow) {
    const curRaw = core.readMeta(rctx) || rawMeta;
    if (curRaw && curRaw.sources && curRaw.sources[id]) {
      const nextRaw = Object.assign({}, curRaw.sources);
      delete nextRaw[id];
      const wroteRaw = core.writeMeta(rctx, Object.assign({}, curRaw, { sources: nextRaw }), {
        removedIds: new Set([id]),
      });
      if (!wroteRaw) left.push({ file: rawMetaFile, what: 'index file', reason: 'raw/meta.lock busy' });
    }
  }
  if (mainMeta && mainMeta.sources && mainRow) {
    const nextMain = Object.assign({}, mainMeta.sources);
    delete nextMain[id];
    const wroteMain = core.writeMeta(ctx, Object.assign({}, mainMeta, { sources: nextMain }), {
      removedIds: new Set([id]),
    });
    if (!wroteMain) left.push({ file: core.metaPath(ctx), what: 'index file', reason: 'meta.lock busy' });
  }
  plan.removed = true;
  if (left.length) plan.leftOnDisk = left;
  return plan;
}
