// Cross-platform "write a file as safely as we can".
// POSIX: temp + atomic rename. Windows: rename onto an open/existing file can
// fail (EPERM/EACCES/EBUSY), so fall back to an in-place write.
import fs from 'fs';
import path from 'path';

let seq = 0; // process-unique suffix component (avoids Date.now/Math.random)

// The in-place fallback may truncate the target before it fails. When it does, the temp file is the
// only complete copy, so it is kept and named (never the data) in an EATOMIC error.
function atomicFailure(tmp, cause) {
  const reason = cause && cause.code ? cause.code : 'write error';
  const err = new Error(
    'atomic write failed (rename and in-place write both failed: ' +
      reason +
      '); the complete new content is kept at ' +
      tmp,
  );
  err.code = 'EATOMIC';
  err.tmpPath = tmp;
  err.cause = cause;
  return err;
}

function atomicWrite(filePath, data, mode) {
  stageWrite(filePath, data, mode).put();
}

// The two halves of atomicWrite, for files that belong together: write all of them completely beside their targets
// first, then put them in place. -> { tmp, put() }. Who does not put a file removes tmp.
function stageWrite(filePath, data, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // When the caller doesn't pin a mode, preserve the existing file's permission
  // bits (default 0600 for a new file) rather than silently re-setting them.
  if (mode === undefined || mode === null) {
    try {
      mode = fs.statSync(filePath).mode & 0o777;
    } catch (e) {
      mode = 0o600;
    }
  }
  const tmp = filePath + '.tmp-' + process.pid + '-' + seq++; // unique within dir -> never inherits a stale file's mode
  try {
    fs.rmSync(tmp, { force: true });
  } catch (e) {
    /* ignore */
  }
  try {
    fs.writeFileSync(tmp, data, { mode: mode });
  } catch (e) {
    // A part of the content (a full disk): of no use, and it can hold a login.
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e2) {
      /* ignore */
    }
    throw e;
  }
  return { tmp: tmp, put: () => putStaged(tmp, filePath, data, mode) };
}

function putStaged(tmp, filePath, data, mode) {
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    // Windows: destination held open by Claude, or replace-existing not permitted.
    try {
      fs.writeFileSync(filePath, data, { mode: mode });
    } catch (e2) {
      throw atomicFailure(tmp, e2); // the temp file stays: it may be the only complete copy
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e3) {
      /* ignore */
    }
  }
  try {
    fs.chmodSync(filePath, mode);
  } catch (e) {
    /* best effort (e.g. Windows) */
  }
}

// Like atomicWrite, but the content comes from an iterable of strings that is written piece by
// piece, so a very large file (the conversation index manifest) never exists as one giant string
// or buffer in memory. Same temp + rename shape and the same permission rules.
function atomicWriteChunks(filePath, pieces, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (mode === undefined || mode === null) {
    try {
      mode = fs.statSync(filePath).mode & 0o777;
    } catch (e) {
      mode = 0o600;
    }
  }
  const tmp = filePath + '.tmp-' + process.pid + '-' + seq++;
  try {
    fs.rmSync(tmp, { force: true });
  } catch (e) {
    /* ignore */
  }
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    let batch = '';
    for (const piece of pieces) {
      batch += piece;
      if (batch.length >= 1 << 20) {
        fs.writeSync(fd, batch);
        batch = '';
      }
    }
    if (batch) fs.writeSync(fd, batch);
  } catch (e) {
    fs.closeSync(fd);
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e2) {
      /* ignore */
    }
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    // Windows: destination held open, or replace-existing not permitted.
    try {
      fs.copyFileSync(tmp, filePath);
    } catch (e2) {
      throw atomicFailure(tmp, e2); // the temp file stays: it may be the only complete copy
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e3) {
      /* ignore */
    }
  }
  try {
    fs.chmodSync(filePath, mode);
  } catch (e) {
    /* best effort (e.g. Windows) */
  }
}

// Is `dest` safe to write as a file strictly under `root`, even against symlink escapes
// that a lexical path check misses? Three checks:
//   (a) dest is lexically under root (blocks `../` and absolute-path escapes),
//   (b) the deepest EXISTING ancestor dir realpaths to still-under-root (blocks a
//       pre-planted symlinked intermediate directory, e.g. projects/x -> /tmp/out),
//   (c) if dest already exists it is not a symlink (blocks following a planted leaf
//       symlink, e.g. settings.json -> ~/.bashrc).
// `opts.allowSymlinkLeaf` relaxes (c) for callers that only ever UNLINK or re-create the leaf
// (installing a skill as a symlink to its source): removing a symlink never touches its target,
// and the intermediate-directory check (b) still holds.
// Returns { ok:true } or { ok:false, reason }. Used by every bundle-merge write so an
// untrusted bundle can never land a file outside its intended root.
function deepestExisting(p) {
  let d = p;
  while (d !== path.dirname(d) && !fs.existsSync(d)) d = path.dirname(d);
  return d;
}
function safeDestUnder(root, dest, opts) {
  opts = opts || {};
  const lroot = path.resolve(root);
  const resolved = path.resolve(dest);
  if (resolved !== lroot && resolved.indexOf(lroot + path.sep) !== 0) return { ok: false, reason: 'escape' };
  // The trusted real prefix = realpath of root's deepest EXISTING ancestor. Both anchors are
  // realpath'd, so a symlinked FS root (e.g. macOS /var -> /private/var) doesn't false-positive.
  let ranchor;
  try {
    ranchor = fs.realpathSync(deepestExisting(lroot));
  } catch (e) {
    return { ok: false, reason: 'ancestor' };
  }
  let ranc;
  try {
    ranc = fs.realpathSync(deepestExisting(path.dirname(resolved)));
  } catch (e) {
    return { ok: false, reason: 'ancestor' };
  }
  if (ranc !== ranchor && ranc.indexOf(ranchor + path.sep) !== 0) return { ok: false, reason: 'symlink-dir' };
  try {
    if (fs.lstatSync(resolved).isSymbolicLink() && !opts.allowSymlinkLeaf) return { ok: false, reason: 'symlink-leaf' };
  } catch (e) {
    /* absent = fine */
  }
  return { ok: true };
}

// Recursively sort object keys so identical logical configs serialize to
// identical bytes (stable diffs, reproducible snapshots).
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value)
      .sort()
      .forEach(function (k) {
        out[k] = sortKeys(value[k]);
      });
    return out;
  }
  return value;
}

// Deterministic JSON: recursively key-sorted, 2-space indented, trailing newline.
function writeJsonStable(filePath, obj, mode) {
  atomicWrite(filePath, JSON.stringify(sortKeys(obj), null, 2) + '\n', mode);
}

// Read a JSON config for read-modify-WRITE. A MISSING file is a legit empty
// config ({}); a file that EXISTS but doesn't parse is NOT emptiness — returning
// {} and writing it back would silently destroy the user's real config. So we
// throw, and the caller (usually inside txn.withRollback) aborts without writing.
function readJsonForWrite(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(filePath + ' exists but is not valid JSON — refusing to overwrite it (fix or remove it first)');
  }
}

export { atomicWrite, stageWrite, atomicWriteChunks, sortKeys, writeJsonStable, readJsonForWrite, safeDestUnder };
