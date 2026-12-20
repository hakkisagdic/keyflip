// The one way to take, refresh and give back a lock file that other processes judge by its content (FAB-5248).
// It is built on the create and the compare-and-remove of lock.js, which explains why they exclude:
// - A lock appears with its text in one step. Created empty and filled afterwards, it could be read empty by
//   another process, taken for dead and deleted under its owner.
// - A lock is removed or replaced only under a guard file named after the exact text the caller saw, and only
//   while it still holds that text, so a process with an outdated view never touches a newer lock.
// What "live" means (process number, age, last boot) stays with each caller.
import { createExclusive, removeIfSame, readRaw } from './lock.js';

// An empty lock file belongs to a keyflip from before this module, between its create and its write (or to one
// that crashed there). It counts as dead only after this long.
const EMPTY_LOCK_MS = 5000;
const TURNS = 100;
const PAUSE_MS = 2;

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Create the lock complete with its text. -> true | false (the name is taken). Any other error is thrown.
function createLockFile(file, text) {
  return createExclusive(file, text, { linkable: true });
}

// Remove the lock if it still holds exactly `raw`. -> 'removed' | 'changed' | 'busy' (see removeIfSame).
function removeLockFile(file, raw) {
  return removeIfSame(file, raw, EMPTY_LOCK_MS, { linkable: true }, 0);
}

// Give the lock a new text (a heartbeat) if it still holds exactly `raw`. Same answers as removeLockFile.
function replaceLockFile(file, raw, text) {
  return removeIfSame(file, raw, EMPTY_LOCK_MS, { linkable: true }, 0, text);
}

function parseLock(raw) {
  try {
    const cur = JSON.parse(raw);
    return cur && typeof cur === 'object' ? cur : null;
  } catch {
    return null;
  }
}

// Take the lock, over a dead one if need be. `isLive(cur)` judges the parsed text of a lock in the way; text that
// is not a JSON object is dead. Of any number of processes that meet one dead lock exactly one gets it.
// -> { acquired: true } | { acquired: false, holder } (holder null: the lock could not be read or removed, or
// another process is at work on it, or `turns` ran out). Throws when the lock cannot be created for another reason than its name.
function claimLockFile(file, text, isLive, turns = TURNS) {
  // Another turn means that a lock went away in between. The bound only guards against a name that is taken but
  // never readable, such as a dangling link.
  for (let turn = 0; turn < turns; turn++) {
    if (createLockFile(file, text)) return { acquired: true };
    try {
      const raw = readRaw(file);
      if (raw === null) continue;
      const cur = parseLock(raw);
      if (cur && isLive(cur)) return { acquired: false, holder: cur };
      if (removeLockFile(file, raw) === 'removed') continue;
    } catch {
      return { acquired: false, holder: null };
    }
    pause(PAUSE_MS); // another process is removing it, or an older keyflip is about to fill it
  }
  return { acquired: false, holder: null };
}

export { createLockFile, removeLockFile, replaceLockFile, claimLockFile, parseLock, readRaw, pause };
