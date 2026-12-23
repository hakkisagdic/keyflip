// B1/B2: archive + compress old Claude Code transcripts. Archiving MOVES a transcript out
// of ~/.claude/projects (declutters the live history) into keyflip's archive store,
// gzipped (zlib — zero dep). The store lives under configDir, so H3 git-versions it and
// migrate/backup carry it. Fully reversible: `unarchive` gunzips it back into projects.
//
// FAB-2914 D4: a session is archived whole: its transcript (`<sid>.jsonl`), its title file (`<sid>.meta.json`)
// and everything under `<sid>/subagents/` and `<sid>/tool-results/`, each file gzipped on its own under the same
// relative path (`<archive>/<cwd-key>/<sid>.jsonl.gz`, `<archive>/<cwd-key>/<sid>/tool-results/<name>.gz`). The
// archived files stay readable sources (conversations.js, kind claude-archive). A live file is removed only after
//   1. (when asked: `opts.verify`) `conv verify` is green for the session: the index holds every message, image
//      and raw item of it and its sub-agents, and
//   2. every gz was opened again and its content's sha256 is the original's, and
//   3. no file changed while it was being archived.
// Anything short of that keeps every live file and removes only the gz files this call wrote (an older archived copy
// they replaced comes back).
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import * as fsutil from './fsutil.js';
import * as conversations from './conversations.js';
import * as convverify from './convverify.js';

const SESSION_DIRS = ['subagents', 'tool-results'];
const MAX_WALK = 100000;

function store(ctx) {
  return path.join(ctx.configDir, 'archive');
}
function projectsDir(ctx) {
  return path.join(ctx.claudeDir || path.join(ctx.home, '.claude'), 'projects');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Every file under dir (no symlinks), as paths relative to base.
function walkFiles(dir, base, out) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (out.length >= MAX_WALK) return;
    if (e.isSymbolicLink()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p));
  }
}

// The live files of a session, relative to its project dir; the transcript first.
function sessionFiles(ctx, project, sessionId) {
  const pdir = path.join(projectsDir(ctx), project);
  const out = [sessionId + '.jsonl'];
  if (fs.existsSync(path.join(pdir, sessionId + '.meta.json'))) out.push(sessionId + '.meta.json');
  for (const d of SESSION_DIRS) walkFiles(path.join(pdir, sessionId, d), pdir, out);
  return out;
}

// Is the index complete for this session (its transcript and its sub-agents)? Reads every one of them again.
function verifySession(ctx, project, sessionId, opts) {
  const sources = conversations.claudeSessionSources(ctx, project, sessionId);
  return convverify.verify(ctx, Object.assign({}, opts || {}, { sources: sources, deep: true }));
}

function removeEmptyDirs(ctx, project, sessionId) {
  const sdir = path.join(projectsDir(ctx), project, sessionId);
  const dirs = [];
  const walk = (d) => {
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(d, e.name));
    dirs.push(d);
  };
  for (const d of SESSION_DIRS) walk(path.join(sdir, d));
  dirs.push(sdir);
  for (const d of dirs) {
    try {
      fs.rmdirSync(d); // only an empty dir goes
    } catch {
      /* not empty, or not there */
    }
  }
}

// An older archived copy at dest waits beside it until this call is done. Returns its path, or null when there is none.
function setAside(dest) {
  try {
    if (!fs.lstatSync(dest).isFile()) throw new Error('not a file: ' + path.basename(dest));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const prev = dest + '.prev-' + process.pid;
  fs.renameSync(dest, prev);
  return prev;
}

// Write a file that must not be there yet. Unlike a rename, a link never replaces what appeared at dest meanwhile.
function writeNew(dest, data, st) {
  const tmp = dest + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.utimesSync(tmp, st.atime, st.mtime);
    try {
      fs.linkSync(tmp, dest);
    } catch (e) {
      if (e.code === 'EEXIST') throw e;
      fs.copyFileSync(tmp, dest, fs.constants.COPYFILE_EXCL); // a disk without hard links
      fs.utimesSync(dest, st.atime, st.mtime);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// gzip a live session into the archive store; remove the live files only when every check passed.
function archiveSession(ctx, project, sessionId, opts) {
  opts = opts || {};
  const pdir = path.join(projectsDir(ctx), project);
  const src = path.join(pdir, sessionId + '.jsonl');
  if (!fs.existsSync(src)) return { ok: false, reason: 'not-found' };
  const root = store(ctx);
  const files = sessionFiles(ctx, project, sessionId).map((rel) => ({
    rel: rel,
    from: path.join(pdir, rel),
    dest: path.join(root, project, rel + '.gz'),
  }));
  for (const f of files) if (!fsutil.safeDestUnder(root, f.dest).ok) return { ok: false, reason: 'unsafe-path' };
  for (const f of files) {
    try {
      const st = fs.statSync(f.from);
      f.size = st.size;
      f.mtimeMs = st.mtimeMs;
      f.atime = st.atime;
      f.mtime = st.mtime;
    } catch {
      return { ok: false, reason: 'not-found', file: f.rel };
    }
  }
  if (opts.verify) {
    const v =
      typeof opts.verify === 'function'
        ? opts.verify(ctx, project, sessionId)
        : verifySession(ctx, project, sessionId, opts.verifyOpts);
    if (!v.ok) return { ok: false, reason: 'verify-red', verify: v };
  }

  const written = [];
  const undo = () => {
    for (const w of written) {
      try {
        fs.rmSync(w.dest, { force: true });
        if (w.prev) fs.renameSync(w.prev, w.dest);
      } catch {
        /* the others are still put back */
      }
    }
  };
  let bytes = 0;
  let gzBytes = 0;
  for (const f of files) {
    let raw;
    try {
      raw = fs.readFileSync(f.from);
    } catch (e) {
      undo();
      // Node reads no file above 2 GB in one piece: such a session can be indexed but stays where it is.
      const big = e && e.code === 'ERR_FS_FILE_TOO_LARGE';
      return { ok: false, reason: big ? 'too-large' : 'not-found', file: f.rel };
    }
    if (raw.length !== f.size) {
      undo();
      return { ok: false, reason: 'changed', file: f.rel };
    }
    try {
      const gz = zlib.gzipSync(raw);
      written.push({ dest: f.dest, prev: setAside(f.dest) });
      fsutil.atomicWrite(f.dest, gz, 0o600);
      fs.utimesSync(f.dest, f.atime, f.mtime);
    } catch (e) {
      undo();
      return { ok: false, reason: 'write-failed', detail: e.message, file: f.rel };
    }
    // Open the archive again: its content must be the original, byte for byte.
    let back;
    try {
      back = zlib.gunzipSync(fs.readFileSync(f.dest));
    } catch {
      back = null;
    }
    if (!back || sha256(back) !== sha256(raw)) {
      undo();
      return { ok: false, reason: 'hash-mismatch', file: f.rel };
    }
    bytes += raw.length;
    try {
      gzBytes += fs.statSync(f.dest).size;
    } catch {
      /* counted as 0 */
    }
  }
  // A file written to meanwhile (a session still in use) keeps its live copy; so do all the others.
  for (const f of files) {
    let st;
    try {
      st = fs.statSync(f.from);
    } catch {
      st = null;
    }
    if (!st || st.size !== f.size || st.mtimeMs !== f.mtimeMs) {
      undo();
      return { ok: false, reason: 'changed', file: f.rel };
    }
  }
  for (const w of written) {
    try {
      if (w.prev) fs.rmSync(w.prev, { force: true });
    } catch {
      /* the older copy stays beside the new one */
    }
  }
  let kept = 0;
  for (const f of files) {
    try {
      fs.rmSync(f.from);
    } catch {
      kept++; // the archive is complete; a live copy that cannot be removed stays
    }
  }
  removeEmptyDirs(ctx, project, sessionId);
  const out = { ok: true, bytes: bytes, gzBytes: gzBytes, dest: files[0].dest, files: files.length };
  if (kept) out.kept = kept;
  return out;
}

// gunzip an archived session back into ~/.claude/projects; remove the archived copies.
function unarchiveSession(ctx, project, sessionId) {
  const root = store(ctx);
  const adir = path.join(root, project);
  const gz = path.join(adir, sessionId + '.jsonl.gz');
  if (!fs.existsSync(gz)) return { ok: false, reason: 'not-archived' };
  const rels = [sessionId + '.jsonl.gz'];
  if (fs.existsSync(path.join(adir, sessionId + '.meta.json.gz'))) rels.push(sessionId + '.meta.json.gz');
  for (const d of SESSION_DIRS) walkFiles(path.join(adir, sessionId, d), adir, rels);
  const pdir = path.join(projectsDir(ctx), project);
  const files = [];
  for (const rel of rels) {
    if (rel.slice(-3) !== '.gz') continue;
    const f = { rel: rel, live: rel.slice(0, -3), from: path.join(adir, rel) };
    f.dest = path.join(pdir, f.live);
    if (!fsutil.safeDestUnder(projectsDir(ctx), f.dest).ok) return { ok: false, reason: 'unsafe-path' };
    files.push(f);
  }
  const unpack = (f) => {
    try {
      f.st = fs.statSync(f.from);
      const raw = zlib.gunzipSync(fs.readFileSync(f.from));
      f.bytes = raw.length;
      return raw;
    } catch {
      return null;
    }
  };
  // A live file that is already there stays as it is: the same bytes are fine, other bytes stop the restore, and so
  // does a file that cannot be read. All of them are looked at before the first write.
  for (const f of files) {
    let cur;
    try {
      cur = fs.readFileSync(f.dest);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      return { ok: false, reason: 'live-unreadable', detail: e.code || e.message, file: f.live };
    }
    const raw = unpack(f);
    if (!raw) return { ok: false, reason: 'corrupt', file: f.rel };
    if (!cur.equals(raw)) return { ok: false, reason: 'live-exists', file: f.live };
    f.same = true;
  }
  for (const f of files) {
    if (f.same) continue;
    const raw = unpack(f);
    if (!raw) return { ok: false, reason: 'corrupt', file: f.rel };
    try {
      writeNew(f.dest, raw, f.st);
    } catch (e) {
      if (e.code === 'EEXIST') return { ok: false, reason: 'live-exists', file: f.live }; // it appeared meanwhile
      return { ok: false, reason: 'write-failed', detail: e.message };
    }
  }
  for (const f of files) {
    try {
      fs.rmSync(f.from);
    } catch {
      /* ignore */
    }
  }
  const sdir = path.join(adir, sessionId);
  const dirs = [];
  const walk = (d) => {
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(d, e.name));
    dirs.push(d);
  };
  walk(sdir);
  for (const d of dirs) {
    try {
      fs.rmdirSync(d);
    } catch {
      /* not empty */
    }
  }
  return { ok: true, bytes: files[0].bytes, dest: files[0].dest, files: files.length };
}

// Archived transcripts, newest first: [{ project, sessionId, gzBytes, mtime }].
function listArchived(ctx) {
  const root = store(ctx);
  const out = [];
  let projs;
  try {
    projs = fs.readdirSync(root);
  } catch {
    return out;
  }
  projs.forEach(function (p) {
    let files;
    try {
      files = fs.readdirSync(path.join(root, p));
    } catch {
      return;
    }
    files.forEach(function (f) {
      if (f.slice(-9) !== '.jsonl.gz') return;
      let st;
      try {
        st = fs.statSync(path.join(root, p, f));
      } catch {
        return;
      }
      if (!st.isFile()) return;
      out.push({
        project: p,
        sessionId: f.slice(0, -9),
        gzBytes: st.size,
        mtimeMs: st.mtimeMs,
        mtime: st.mtime.toISOString(),
      });
    });
  });
  out.sort(function (a, b) {
    return b.mtimeMs - a.mtimeMs;
  });
  return out;
}

// Resolve an archived session by id or unique prefix.
function findArchived(ctx, idOrPrefix) {
  const all = listArchived(ctx);
  const exact = all.filter(function (r) {
    return r.sessionId === idOrPrefix;
  });
  if (exact.length) return exact[0];
  const pre = all.filter(function (r) {
    return r.sessionId.indexOf(idOrPrefix) === 0;
  });
  return pre.length === 1 ? pre[0] : null;
}

export { store, archiveSession, unarchiveSession, listArchived, findArchived, verifySession, sessionFiles };
