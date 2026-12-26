// Cross-process advisory lock so two keyflip invocations can't interleave a
// switch (e.g. double-fired alias, the launcher app racing a terminal). The lock
// is <configDir>/.lock holding {pid, at, token}. A lock is reclaimed only when
// its owner is gone (lockowner.js: a dead pid, or a pid another program has now).
// Age alone never makes it stale, except where the system cannot tell the two apart.
//
// Exclusion rests on two rules:
// 1. The lock file is only ever CREATED when absent (hard link, or exclusive create) — never overwritten.
// 2. The lock file is only ever REMOVED by a compare-and-remove: under an exclusive guard file keyed by the
//    exact content the remover saw (the content carries the holder's unique token), the remover reads the
//    file again and removes it only if it is still that same content. release() and every stale reclaim
//    go through it, so a remover can never delete a lock it has not just verified: not a newer holder's,
//    not one another reclaimer already replaced. While the guard is held the file cannot change under
//    the remover: nobody can create it (it exists) and every other remover of that content needs the guard.
// A lock file found missing is never "stale": its holder just let go, and the create is simply tried again.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pidAlive } from './pid.js';
import { ownerState } from './lockowner.js';

// A guard is held only for a re-read and a remove (microseconds). One whose owner died is reclaimed at
// once; this is its staleMs (see judge) where the system cannot tell whose pid it is.
const GUARD_STALE_MS = 5 * 60 * 1000;
const STALE_MS = 5 * 60 * 1000; // the staleMs of the lock itself (see acquire)
// Guards of guards (a remover that died holding a guard whose own remover died ...) are followed this deep.
const GUARD_DEPTH = 3;

function delay(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

function makeToken() {
  return process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

// A holder that needs longer than the usual few seconds says what it does and for how long at most (what, forMs).
function holderContent(opts) {
  const c = { pid: process.pid, at: Date.now(), token: makeToken() };
  if (opts && opts.what && opts.forMs > 0) Object.assign(c, { what: opts.what, forMs: opts.forMs });
  return JSON.stringify(c);
}

// The file's content, or null when there is no file. Any other error is real and is thrown.
function readRaw(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

// The guard file serializing the removers of `p` while it holds exactly `raw`.
function guardFor(p, raw) {
  return p + '.rm-' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

// An empty lock file is a holder between its exclusive create and its write (the no-hard-link fallback):
// stale only once its mtime is past staleMs. -> true | false | null (no file)
function emptyIsStale(p, staleMs) {
  try {
    return Date.now() - fs.statSync(p).mtimeMs > staleMs;
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

// May the holder of this content be reclaimed? -> { gone } | { stale, info }
function judge(p, raw, staleMs) {
  if (raw === '') {
    const s = emptyIsStale(p, staleMs);
    return s === null ? { gone: true } : { stale: s, info: null };
  }
  let info;
  try {
    info = JSON.parse(raw);
  } catch {
    return { stale: true, info: null }; // non-empty and not JSON: never a whole file we wrote
  }
  if (!info || typeof info !== 'object') return { stale: true, info: null };
  // Its number may belong to another program by now, or to a program that has ended: neither holds the lock. An owner
  // that runs keeps it however long it takes: a switch can wait many minutes for a session, or for a person's answer.
  const owner = info.pid ? ownerState(info.pid, info.at) : 'dead';
  // Whose number it is cannot be told on Windows, nor without a time in the lock: there age is all there is to go by.
  const blind = owner === 'unknown' && (process.platform === 'win32' || !(info.at > 0));
  const ancient = Date.now() - (info.at || 0) > staleMs;
  return { stale: owner === 'dead' || (blind && ancient), info: info };
}

// Create `p` holding `content` only if it does not exist. -> true (created) | false (it exists).
// The file appears with its content in one step: written to a private temp file, then hard-linked to the
// name (link fails with EEXIST like an exclusive create). An exclusive create followed by a write left a
// moment where the file existed but was empty. A file system without hard links (st.linkable turns false)
// falls back to the exclusive create; an empty file is then treated as a holder mid-write (emptyIsStale).
function createExclusive(p, content, st) {
  if (st.linkable) {
    const tmp = p + '.' + makeToken() + '.tmp';
    try {
      fs.writeFileSync(tmp, content, { mode: 0o600 });
      fs.linkSync(tmp, p);
      return true;
    } catch (e) {
      if (e && e.code === 'EEXIST') return false;
      if (e && (e.code === 'EPERM' || e.code === 'ENOTSUP' || e.code === 'ENOSYS' || e.code === 'EXDEV')) {
        st.linkable = false;
      } else {
        throw e;
      }
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  let fd;
  try {
    fd = fs.openSync(p, 'wx', 0o600);
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, content);
    fs.closeSync(fd);
    return true;
  } catch (e) {
    // our own write failed (e.g. ENOSPC), not contention: take back the empty file we just created
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

function replaceWith(p, content) {
  const tmp = p + '.' + makeToken() + '.tmp';
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, p);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Compare-and-remove: remove `p` only if it still holds exactly `raw`, with every remover of that same
// content serialized through the guard file guardFor(p, raw). An empty `raw` is removed only if the file is
// still empty AND old (an empty file is not unique: a new holder's mid-write file is empty too).
// -> 'removed' | 'changed' (the file is gone or no longer `raw`: nothing removed) | 'busy' (another remover
// holds the guard right now; it will finish the job).
// With `next` the file is not removed but replaced by a file holding `next`, in one step and under the same guard
// ('removed' then says that `raw` is gone). acquire() and release() never pass it; lockfile.js does.
const leftGuards = new Map(); // guards of this process that could not be removed after use: path -> content
function removeIfSame(p, raw, staleMs, st, depth, next) {
  const guard = guardFor(p, raw);
  const mine = holderContent();
  for (let tries = 0; tries < 5; tries++) {
    if (createExclusive(guard, mine, st)) {
      try {
        if (readRaw(p) !== raw) return 'changed';
        if (raw === '' && emptyIsStale(p, staleMs) !== true) return 'changed';
        if (next === undefined) fs.rmSync(p, { force: true });
        else replaceWith(p, next);
        return 'removed';
      } finally {
        // our own guard; once the remove above is decided, a guard for this content guards nothing more
        try {
          if (readRaw(guard) === mine) fs.rmSync(guard, { force: true });
        } catch {
          leftGuards.set(guard, mine); // its owner (we) runs, so only we can take it away: the next try does
        }
      }
    }
    const g = readRaw(guard);
    if (g === null) continue; // that remover just finished
    if (leftGuards.get(guard) === g) {
      // Under a guard of its own like any other: somebody else may have taken it for a dead one meanwhile. At the last
      // depth there is no further guard, and nobody but us would ever take it away.
      if (depth >= GUARD_DEPTH) fs.rmSync(guard, { force: true });
      else if (removeIfSame(guard, g, GUARD_STALE_MS, st, depth + 1) === 'busy') continue;
      leftGuards.delete(guard);
      continue;
    }
    const v = judge(guard, g, GUARD_STALE_MS);
    if (v.gone) continue;
    if (!v.stale || depth >= GUARD_DEPTH) return 'busy';
    removeIfSame(guard, g, GUARD_STALE_MS, st, depth + 1); // its remover died holding it
  }
  return 'busy';
}

// A lock of ours that could not be let go (a full disk, no free file handle). Its owner still runs, so nobody else may
// take it away: it is tried again until it is gone. A process that ends meanwhile is a dead owner like any other.
const AGAIN_MS = 5000;
function letGo(file, raw, staleMs) {
  try {
    if (removeIfSame(file, raw, staleMs, { linkable: true }, 0) !== 'busy') return;
  } catch {
    /* tried again below */
  }
  setTimeout(() => letGo(file, raw, staleMs), AGAIN_MS).unref();
}

// Is this the lock of a holder that asked for more time (holderContent) and still has some left?
function stillBusy(info) {
  return !!(info && info.forMs > 0 && Date.now() < info.at + info.forMs);
}

function waitLine(what) {
  return 'another keyflip is ' + what + '; this command waits until that is done';
}

// A command that let its lock go in the middle of its work waits longer to get it back than one that has not started.
const PAUSE_RETAKE_MS = 60000;

// Acquire the mutation lock. Resolves to { release(), pause(fn) }. Throws Error with
// code 'ELOCKED' if another live keyflip holds it past timeoutMs.
// opts.what + opts.forMs: this holder needs that long. A caller without a timeoutMs of its own, or with
// opts.onWait(what) (called once), does not count that time: its timeoutMs starts when it is over.
async function acquire(configDir, opts) {
  opts = opts || {};
  // Per-resource locking: distinct resources (claude-cli, claude-desktop,
  // session-<name>, provider) serialize independently, so a desktop swap and a
  // CLI switch don't block each other while two CLI switches still can't race.
  const file = path.join(configDir, opts.resource ? '.lock-' + opts.resource : '.lock');
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 10000;
  // How old a lock must be to be reclaimed when nobody can tell whether its owner still runs (see judge), and the
  // longest a patient caller waits in all.
  const staleMs = opts.staleMs !== undefined ? opts.staleMs : STALE_MS;
  const st = { linkable: true };
  const start = Date.now();
  const patient = opts.timeoutMs === undefined || typeof opts.onWait === 'function';
  let until = start + timeoutMs;
  let told = false;
  fs.mkdirSync(configDir, { recursive: true });
  let held = null;
  let again = null; // the lock taken after a pause

  // Let the lock go while fn waits (for a person, a job, a quiet moment) and take it again. The holder has to read anew
  // what it acts on: another keyflip may have worked meanwhile.
  async function pause(fn) {
    released();
    try {
      return await fn();
    } finally {
      again = await acquire(configDir, Object.assign({}, opts, { timeoutMs: PAUSE_RETAKE_MS }));
    }
  }

  function released() {
    if (again) {
      again.release();
      again = null;
    }
    // Remove the lock file only if it still carries our content (token). Never deletes a lock a different
    // process now holds; 'busy' means a reclaimer is removing ours right now, which is the same outcome.
    if (held === null) return;
    const raw = held;
    held = null;
    letGo(file, raw, staleMs);
  }

  for (;;) {
    const content = holderContent(opts);
    if (createExclusive(file, content, st)) {
      held = content;
      return { release: released, pause: pause };
    }
    const raw = readRaw(file);
    // No file: the holder let go between our create and our read. That is not a stale lock; try again.
    if (raw === null) continue;
    const v = judge(file, raw, staleMs);
    if (v.gone) continue;
    if (v.stale && removeIfSame(file, raw, staleMs, st, 0) !== 'busy') continue;
    // Never past staleMs in all: a row of such holders must not keep a command for ever.
    if (patient && stillBusy(v.info)) {
      until = Math.max(until, Math.min(Date.now() + timeoutMs, start + staleMs));
      if (!told && opts.onWait) opts.onWait(String(v.info.what));
      told = true;
    }
    if (Date.now() >= until) {
      const err = new Error(
        'another keyflip is running (lock held by pid ' + (v.info && v.info.pid) + ') — try again in a moment',
      );
      err.code = 'ELOCKED';
      throw err;
    }
    await delay(120);
  }
}

// The same lock for a step that can be left for the next time and must not wait: -> { release() }, or null when another
// one holds it.
function tryAcquire(configDir, opts) {
  const file = path.join(configDir, '.lock');
  const st = { linkable: true };
  const mine = holderContent(opts);
  const release = () => letGo(file, mine, STALE_MS);
  for (let tries = 0; tries < 5; tries++) {
    if (createExclusive(file, mine, st)) return { release: release };
    const raw = readRaw(file);
    if (raw === null) continue; // it was just let go
    const v = judge(file, raw, STALE_MS);
    if (!v.gone && (!v.stale || removeIfSame(file, raw, STALE_MS, st, 0) === 'busy')) return null;
  }
  return null;
}

const EXIT_TEMPFAIL = 75;

function isBusy(err) {
  return !!(err && err.code === 'ELOCKED');
}

function busyMessage(what, err, opts) {
  opts = opts || {};
  const ms =
    typeof opts.waitedMs === 'number' ? opts.waitedMs : err && typeof err.waitedMs === 'number' ? err.waitedMs : null;
  const secs =
    ms !== null && isFinite(ms) && ms >= 0
      ? ms > 0 && ms < 1000
        ? Number((ms / 1000).toFixed(1))
        : Math.round(ms / 1000)
      : null;
  const action = opts.action || 'changed';
  return (
    what +
    ' is busy (another keyflip held the lock' +
    (secs !== null ? ' for ' + secs + ' s' : '') +
    '); nothing was ' +
    action +
    ', try again'
  );
}

export {
  acquire,
  tryAcquire,
  EXIT_TEMPFAIL,
  isBusy,
  busyMessage,
  waitLine,
  createExclusive,
  removeIfSame,
  readRaw,
  pidAlive as _pidAlive,
  guardFor as _guardFor,
};
