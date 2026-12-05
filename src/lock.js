// Cross-process advisory lock so two keyflip invocations can't interleave a
// switch (e.g. double-fired alias, the launcher app racing a terminal). The lock
// is <configDir>/.lock holding {pid, at, token}. A lock is reclaimed only when
// its owner is provably gone (dead pid) or absurdly old (a safety net against a
// crashed process whose pid was later reused). release() removes the file ONLY
// if it still carries our token, so a holder whose lock was reclaimed can never
// delete the new owner's lock.
import fs from 'fs';
import path from 'path';

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  } // EPERM = alive but not ours
}

function delay(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

function makeToken() {
  return process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

// Acquire the mutation lock. Resolves to { release() }. Throws Error with
// code 'ELOCKED' if another live keyflip holds it past timeoutMs.
async function acquire(configDir, opts) {
  opts = opts || {};
  // Per-resource locking: distinct resources (claude-cli, claude-desktop,
  // session-<name>, provider) serialize independently, so a desktop swap and a
  // CLI switch don't block each other while two CLI switches still can't race.
  const file = path.join(configDir, opts.resource ? '.lock-' + opts.resource : '.lock');
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 10000;
  // Only reclaim a *live* holder's lock after this long (a stuck/crashed-but-pid-
  // reused process). Real mutations finish in seconds; 5 min avoids ever stealing
  // a lock from a legitimately slow switch (app quit/reopen + token refresh).
  const staleMs = opts.staleMs !== undefined ? opts.staleMs : 5 * 60 * 1000;
  const token = makeToken();
  const start = Date.now();
  fs.mkdirSync(configDir, { recursive: true });

  function released() {
    // Remove the lock file only if it is still ours (token match). Never deletes
    // a lock a different process now holds.
    try {
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (info && info.token === token) fs.rmSync(file, { force: true });
    } catch (e) {
      /* gone, or unreadable — leave it for stale-reclaim */
    }
  }

  // The lock file appears with its content in one step: written to a private temp file, then hard-linked
  // to the lock name (link fails with EEXIST when the lock exists, like an exclusive create). An exclusive
  // create followed by a write left a moment where the lock file existed but was empty; a second process
  // that read it then took it for an unreadable (stale) lock, removed it and took the lock too, so two
  // processes held it at once (seen with 8 starts at the same time, 5 Dec 2026). A file system without hard
  // links falls back to the exclusive create.
  let linkable = true;
  function createLinked() {
    const tmp = file + '.' + token + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), token: token }), { mode: 0o600 });
      fs.linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'ENOTSUP' || e.code === 'ENOSYS' || e.code === 'EXDEV')) {
        linkable = false;
        return false;
      }
      throw e;
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch (e2) {
        /* ignore */
      }
    }
  }

  for (;;) {
    let fd = null;
    try {
      if (linkable && createLinked()) return { release: released };
      // here only when hard links are unsupported: the exclusive create
      fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token: token }));
      fs.closeSync(fd);
      return { release: released };
    } catch (e) {
      // Clean up a partially-created lock (fd left open / zero-byte file) if the
      // write, not the exclusive-create, is what failed (e.g. ENOSPC).
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch (e2) {
          /* ignore */
        }
        try {
          fs.rmSync(file, { force: true });
        } catch (e2) {
          /* ignore */
        }
        throw e; // this was our own file op failing, not contention
      }
      if (!e || e.code !== 'EEXIST') throw e;
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e2) {
        /* unreadable = stale */
      }
      const dead = !info || !info.pid || !pidAlive(info.pid);
      const ancient = info && Date.now() - (info.at || 0) > staleMs;
      if (dead || ancient) {
        try {
          fs.rmSync(file, { force: true });
        } catch (e2) {
          /* raced */
        }
        continue;
      }
      if (Date.now() - start >= timeoutMs) {
        const err = new Error(
          'another keyflip is running (lock held by pid ' + (info && info.pid) + ') — try again in a moment',
        );
        err.code = 'ELOCKED';
        throw err;
      }
      await delay(120);
    }
  }
}

export { acquire, pidAlive as _pidAlive };
