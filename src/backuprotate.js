// @ts-check
// Shared backup rotation: keeps the newest N copies of each backup kind and moves
// extras older than `trashAfterDays` to the user's Trash (never deleting outright on
// macOS or Linux).
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as config from './config.js';
import { compareAnyBackupNames } from './backupnames.js';

const DEFAULT_KEEP = 3;
const DEFAULT_TRASH_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Parse a timestamp candidate (number, Date, ISO string, or zero-arg function) to epoch ms.
 * @param {any} val
 * @returns {number | null}
 */
function parseTimeMs(val) {
  if (typeof val === 'function') {
    try {
      val = val();
    } catch {
      return null;
    }
  }
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Resolve current epoch ms for mtime age comparison.
 * Does NOT fall back to `ctx.now()` because test contexts often freeze `ctx.now()`
 * to a past fixture date while filesystem `mtimeMs` uses wall-clock time.
 * @param {any} ctx
 * @param {any} opts
 * @returns {number}
 */
function resolveAgeNowMs(ctx, opts) {
  const fromOptsMs = opts && parseTimeMs(opts.nowMs);
  if (fromOptsMs !== null) return fromOptsMs;
  const fromOptsNow = opts && parseTimeMs(opts.now);
  if (fromOptsNow !== null) return fromOptsNow;
  const fromCtxMs = ctx && parseTimeMs(ctx.nowMs);
  if (fromCtxMs !== null) return fromCtxMs;
  return Date.now();
}

/**
 * Resolve timestamp Date for Trash collision suffixes and Linux DeletionDate.
 * @param {any} ctx
 * @param {any} opts
 * @returns {Date}
 */
function resolveStampDate(ctx, opts) {
  const ms =
    (opts && parseTimeMs(opts.nowMs)) ??
    (opts && parseTimeMs(opts.now)) ??
    (ctx && parseTimeMs(ctx.nowMs)) ??
    (ctx && parseTimeMs(ctx.now)) ??
    Date.now();
  return new Date(ms);
}

/**
 * Format compact sortable stamp `YYYYMMDDTHHMMSS`.
 * @param {Date} date
 * @returns {string}
 */
function formatStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
}

/**
 * Measure file count, symlink count, and total regular-file bytes without following symlinks.
 * @param {string} absPath
 * @returns {{ files: number, symlinks: number, bytes: number }}
 */
function measureTree(absPath) {
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink()) return { files: 0, symlinks: 1, bytes: 0 };
  if (st.isDirectory()) {
    const total = { files: 0, symlinks: 0, bytes: 0 };
    for (const name of fs.readdirSync(absPath)) {
      const sub = measureTree(path.join(absPath, name));
      total.files += sub.files;
      total.symlinks += sub.symlinks;
      total.bytes += sub.bytes;
    }
    return total;
  }
  return { files: 1, symlinks: 0, bytes: st.size };
}

/**
 * Copy a file, symlink, or directory tree without following symlinks.
 * @param {string} src
 * @param {string} dest
 */
function copyTreeEntry(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      copyTreeEntry(path.join(src, name), path.join(dest, name));
    }
    try {
      fs.chmodSync(dest, st.mode & 0o777);
    } catch {
      /* best effort */
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  try {
    fs.chmodSync(dest, st.mode & 0o777);
  } catch {
    /* best effort */
  }
}

/**
 * Move `src` to `dest`, falling back to verified copy + remove when rename hits EXDEV.
 * @param {string} src
 * @param {string} dest
 * @param {(from: string, to: string) => void} renameFn
 * @param {(from: string, to: string) => void} copyFn
 */
function moveWithExdevFallback(src, dest, renameFn, copyFn) {
  try {
    renameFn(src, dest);
    return;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    const srcStats = measureTree(src);
    try {
      copyFn(src, dest);
      const destStats = measureTree(dest);
      if (
        destStats.files !== srcStats.files ||
        destStats.bytes !== srcStats.bytes ||
        destStats.symlinks !== srcStats.symlinks
      ) {
        throw new Error('cross-volume copy verification failed (size mismatch)', { cause: err });
      }
    } catch (copyErr) {
      try {
        fs.rmSync(dest, { recursive: true, force: true });
      } catch {
        /* best effort cleanup of incomplete destination */
      }
      throw copyErr;
    }
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/**
 * Resolve XDG_DATA_HOME cleanly without leaking host env into hermetic temp-home tests.
 * @param {any} ctx
 * @param {any} opts
 * @param {string} home
 * @returns {string}
 */
function resolveXdgDataHome(ctx, opts, home) {
  if (opts && opts.xdgDataHome) return opts.xdgDataHome;
  if (ctx && ctx.xdgDataHome) return ctx.xdgDataHome;
  if (ctx && ctx.env && ctx.env.XDG_DATA_HOME) return ctx.env.XDG_DATA_HOME;
  const customHome = Boolean(ctx && ctx.home && path.resolve(ctx.home) !== path.resolve(os.homedir()));
  if (!(ctx && ctx.env) && !customHome && process.env.XDG_DATA_HOME) {
    return process.env.XDG_DATA_HOME;
  }
  return path.join(home, '.local', 'share');
}

/**
 * Encode an absolute POSIX path per freedesktop Trash specification.
 * @param {string} absPath
 * @returns {string}
 */
function encodeTrashPath(absPath) {
  return path.resolve(absPath).split('/').map(encodeURIComponent).join('/');
}

/**
 * Pick a non-colliding entry name inside a Trash target.
 * @param {string} base
 * @param {string} stamp
 * @param {(name: string) => boolean} isTaken
 * @returns {string}
 */
function pickTrashName(base, stamp, isTaken) {
  if (!isTaken(base)) return base;
  const stamped = base + ' ' + stamp;
  if (!isTaken(stamped)) return stamped;
  let n = 2;
  while (isTaken(stamped + '-' + n)) n += 1;
  return stamped + '-' + n;
}

/**
 * Move a file or folder to the user's Trash. Never deletes on macOS or Linux.
 * @param {any} ctx
 * @param {string} absPath
 * @param {any} [opts]
 * @returns {{ moved: boolean, to: string | null, error: string | null }}
 */
function toTrash(ctx, absPath, opts) {
  opts = opts || {};
  const home = (ctx && ctx.home) || os.homedir();
  const platform = (ctx && ctx.platform) || process.platform;
  const renameFn = opts.renameSync || (ctx && ctx.renameSync) || fs.renameSync;
  const copyFn = opts.copyEntry || copyTreeEntry;

  try {
    fs.lstatSync(absPath);
  } catch (err) {
    return {
      moved: false,
      to: null,
      error: err && err.code === 'ENOENT' ? 'not found' : err && err.message ? err.message : String(err),
    };
  }

  try {
    if (platform === 'win32') {
      // win32: keep today's behaviour (rmSync) — Windows Recycle Bin requires Shell/COM APIs.
      fs.rmSync(absPath, { recursive: true, force: true });
      return { moved: true, to: null, error: null };
    }

    const stampDate = resolveStampDate(ctx, opts);
    const stamp = formatStamp(stampDate);
    const base = path.basename(absPath);

    if (platform === 'darwin') {
      const trashDir = path.join(home, '.Trash');
      fs.mkdirSync(trashDir, { recursive: true });
      const name = pickTrashName(base, stamp, function (candidate) {
        return fs.existsSync(path.join(trashDir, candidate));
      });
      const dest = path.join(trashDir, name);
      moveWithExdevFallback(absPath, dest, renameFn, copyFn);
      return { moved: true, to: dest, error: null };
    }

    // linux (and other POSIX): freedesktop.org Trash specification
    const xdgData = resolveXdgDataHome(ctx, opts, home);
    const trashRoot = path.join(xdgData, 'Trash');
    const filesDir = path.join(trashRoot, 'files');
    const infoDir = path.join(trashRoot, 'info');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(infoDir, { recursive: true });

    let infoFile;
    let destFile;
    for (;;) {
      const name = pickTrashName(base, stamp, function (candidate) {
        return (
          fs.existsSync(path.join(filesDir, candidate)) || fs.existsSync(path.join(infoDir, candidate + '.trashinfo'))
        );
      });
      const candidateInfo = path.join(infoDir, name + '.trashinfo');
      const candidateDest = path.join(filesDir, name);
      const deletionDate = stampDate.toISOString().slice(0, 19);
      const body = '[Trash Info]\nPath=' + encodeTrashPath(absPath) + '\nDeletionDate=' + deletionDate + '\n';
      try {
        fs.writeFileSync(candidateInfo, body, { flag: 'wx', mode: 0o600 });
        infoFile = candidateInfo;
        destFile = candidateDest;
        break;
      } catch (e) {
        if (e && e.code === 'EEXIST') continue;
        throw e;
      }
    }

    try {
      moveWithExdevFallback(absPath, destFile, renameFn, copyFn);
      return { moved: true, to: destFile, error: null };
    } catch (moveErr) {
      try {
        if (infoFile) fs.unlinkSync(infoFile);
      } catch {
        /* best effort */
      }
      throw moveErr;
    }
  } catch (err) {
    return { moved: false, to: null, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Read a numeric setting from config.js when ctx.configDir is present, else return fallback.
 * @param {any} ctx
 * @param {string} key
 * @param {number} fallback
 * @returns {number}
 */
function readConfigNumber(ctx, key, fallback) {
  if (!ctx || !ctx.configDir) return fallback;
  try {
    const val = config.get(ctx, key);
    return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Collect backup entries `{ path, mtimeMs }` from a directory matching an optional predicate.
 * @param {string} dir
 * @param {(name: string, dirent: fs.Dirent) => boolean} [predicate]
 * @returns {Array<{ path: string, mtimeMs: number }>}
 */
function collectEntries(dir, predicate) {
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const dirent of dirents) {
    if (predicate && !predicate(dirent.name, dirent)) continue;
    const abs = path.join(dir, dirent.name);
    try {
      const st = fs.lstatSync(abs);
      out.push({ path: abs, mtimeMs: st.mtimeMs });
    } catch {
      /* raced */
    }
  }
  return out;
}

/**
 * Rotate one kind of backup entries: keep the newest `keep`, and move extras older
 * than `trashAfterDays` to the Trash. Younger extras stay until they age out.
 * @param {any} ctx
 * @param {Array<{ path: string, mtimeMs?: number }>} entries
 * @param {any} [opts]
 * @returns {{ kept: string[], trashed: string[], waiting: string[] }}
 */
function rotate(ctx, entries, opts) {
  opts = opts || {};
  const keepRaw = opts.keep !== undefined ? opts.keep : readConfigNumber(ctx, 'backups.keep', DEFAULT_KEEP);
  const trashAfterDaysRaw =
    opts.trashAfterDays !== undefined
      ? opts.trashAfterDays
      : readConfigNumber(ctx, 'backups.trashAfterDays', DEFAULT_TRASH_AFTER_DAYS);
  const trashAfterDays =
    typeof trashAfterDaysRaw === 'number' && Number.isFinite(trashAfterDaysRaw)
      ? Math.max(0, trashAfterDaysRaw)
      : DEFAULT_TRASH_AFTER_DAYS;
  const nowMs = resolveAgeNowMs(ctx, opts);

  const normalized = [];
  for (const entry of entries || []) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
    let mtimeMs = entry.mtimeMs;
    if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) {
      try {
        mtimeMs = fs.lstatSync(entry.path).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
    }
    normalized.push({ path: entry.path, mtimeMs: mtimeMs });
  }

  // Newest first; files of the same moment by their names, which carry the time and the order within it.
  normalized.sort(function (a, b) {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return compareAnyBackupNames(path.basename(b.path), path.basename(a.path));
  });

  if (keepRaw === Infinity) {
    return {
      kept: normalized.map(function (e) {
        return e.path;
      }),
      trashed: [],
      waiting: [],
    };
  }

  const keepNum = typeof keepRaw === 'number' && Number.isFinite(keepRaw) ? keepRaw : DEFAULT_KEEP;
  const effectiveKeep = Math.max(0, Math.floor(keepNum));
  const kept = normalized.slice(0, effectiveKeep).map(function (e) {
    return e.path;
  });
  const candidates = normalized.slice(effectiveKeep);
  const trashed = [];
  const waiting = [];

  for (const candidate of candidates) {
    const oldEnough = trashAfterDays <= 0 || nowMs - candidate.mtimeMs >= trashAfterDays * DAY_MS;
    if (!oldEnough) {
      waiting.push(candidate.path);
      continue;
    }
    const res = toTrash(ctx, candidate.path, opts);
    if (res.moved) trashed.push(candidate.path);
    else waiting.push(candidate.path);
  }

  return { kept: kept, trashed: trashed, waiting: waiting };
}

export { DEFAULT_KEEP, DEFAULT_TRASH_AFTER_DAYS, toTrash, rotate, collectEntries };
