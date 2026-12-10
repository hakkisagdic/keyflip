// Consolidate the Claude *desktop app*'s Code-session index across accounts.
//
// The app stores its "Recents" as index files at:
//   <appData>/claude-code-sessions/<accountUuid>/<orgUuid>/local_*.json
// keyed by account. Those files embed NO account id (association is purely the
// folder), and each points at a cliSessionId — the account-independent transcript
// in ~/.claude/projects.
//
// We UNION every account's folder: give each folder the sessions it is missing, so
// no matter which account the desktop app is actually logged in to, its Recents
// shows them all. (The app's own login can differ from ~/.claude.json, so we don't
// rely on a single "active" account.)
//
// The same store exists inside each keyflip instance clone
// (~/.keyflip-instances/<tool>/<slug>/User Data/claude-code-sessions), so the union
// spans the base app AND every clone: a chat read in one clone is visible in all of
// them. A clone whose instance.pid is alive is skipped, because the app owns and
// rewrites its index on exit.
//
// macOS desktop app only. The cloud "Chat" conversations (claude.ai) are NOT here —
// they live server-side per account and cannot be merged locally.
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { atomicWrite, safeDestUnder } from './fsutil.js';
import { pidAlive } from './pid.js';
import * as backuprotate from './backuprotate.js';

const BACKUP_PREFIX = 'claude-code-sessions-';

function listDirs(p) {
  try {
    return fs
      .readdirSync(p, { withFileTypes: true })
      .filter(function (d) {
        return d.isDirectory();
      })
      .map(function (d) {
        return d.name;
      });
  } catch (e) {
    return [];
  }
}
// Account and org folders are named by their UUIDs. Anything else under a store is the app's own
// bookkeeping — e.g. local-agent-mode-sessions/skills-plugin/<orgUuid>/<accountUuid>/ — and is
// NOT an account. Treating it as one made consolidate copy session pointers into it.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isAccountDirName(name) {
  return UUID_RE.test(name);
}
function listAccountDirs(p) {
  return listDirs(p).filter(isAccountDirName);
}
// The app leaves `deleted_<id>` beside the index files when the user deletes a session while
// signed in to that account. Copying the pointer back from another account's folder would
// resurrect a chat the user removed.
function isTombstoned(dir, indexName) {
  const id = indexName.slice('local_'.length, -'.json'.length);
  return fs.existsSync(path.join(dir, 'deleted_' + id));
}
function listIndexFiles(p) {
  try {
    return fs.readdirSync(p).filter(function (f) {
      return f.indexOf('local_') === 0 && f.slice(-5) === '.json';
    });
  } catch (e) {
    return [];
  }
}
function cliIdOf(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o.cliSessionId || o.sessionId || null;
  } catch (e) {
    return null;
  }
}
function copyTree(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) return; // don't follow symlinks
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    fs.readdirSync(src).forEach(function (n) {
      copyTree(path.join(src, n), path.join(dest, n));
    });
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}
function pruneBackups(ctxOrConfigDir, keep, prefix, opts) {
  prefix = prefix || BACKUP_PREFIX;
  try {
    const ctx = typeof ctxOrConfigDir === 'string' ? { configDir: ctxOrConfigDir } : ctxOrConfigDir;
    if (!ctx || !ctx.configDir) return { kept: [], trashed: [], waiting: [] };
    const bdir = path.join(ctx.configDir, 'backups');
    const entries = backuprotate.collectEntries(bdir, function (n) {
      return n.indexOf(prefix) === 0;
    });
    const rotateOpts = Object.assign({}, opts || {});
    if (keep !== undefined) rotateOpts.keep = keep;
    return backuprotate.rotate(ctx, entries, rotateOpts);
  } catch (e) {
    /* ignore */
    return { kept: [], trashed: [], waiting: [] };
  }
}
function uniquePath(base) {
  let p = base;
  let n = 1;
  while (fs.existsSync(p)) p = base + '.' + n++;
  return p;
}
function uniqueJournalPath(base) {
  let p = base + '.json';
  let n = 1;
  while (fs.existsSync(p)) p = base + '.' + n++ + '.json';
  return p;
}

// Every keyflip instance user-data dir that could carry a Claude store. We read the pid file
// keyflip itself writes; an instance launched by hand has no pid file, so it is treated as
// closed (the add-only write is still safe; the worst case is the app overwriting it on exit).
function instanceRoots(ctx) {
  const home = (ctx && ctx.home) || os.homedir();
  const bases = [
    ctx && ctx.instancesBase,
    path.join(home, '.keyflip-instances'),
    path.join(home, 'Library', 'Application Support', 'keyflip-instances'),
  ].filter(Boolean);
  const seen = Object.create(null);
  const out = [];
  bases.forEach(function (base) {
    listDirs(base).forEach(function (tool) {
      listDirs(path.join(base, tool)).forEach(function (slug) {
        const dir = path.join(base, tool, slug);
        const userData = path.join(dir, 'User Data');
        if (!fs.existsSync(userData)) return;
        const key = path.resolve(userData);
        if (seen[key]) return;
        seen[key] = true;
        let running = false;
        try {
          running = pidAlive(parseInt(fs.readFileSync(path.join(dir, 'instance.pid'), 'utf8'), 10));
        } catch (e) {
          /* no pid file / unreadable: assume closed */
        }
        out.push({ appDataDir: userData, label: tool + '/' + slug, running: running });
      });
    });
  });
  return out;
}

// A collision-safe filename derived from the transcript id. cliSessionId is normally a UUID;
// sanitize anyway so a hostile/corrupt index can never escape the account folder.
function safeId(id) {
  const s = String(id || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);
  return s || crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 16);
}

// Where to put one missing pointer. The app names files by its own local id, and two accounts can
// legitimately use the SAME filename for DIFFERENT transcripts. A bare existsSync() skip loses
// one of them (the bug this replaces); instead, fall back to the transcript id as the filename.
function destinationFor(dir, entry) {
  const wanted = entry.name;
  if (isTombstoned(dir, wanted)) return { skip: 'tombstone' };
  const direct = path.join(dir, wanted);
  if (!fs.existsSync(direct)) return { to: direct, name: wanted };
  if (cliIdOf(direct) === entry.cliId) return { skip: 'exists' };

  const stem = 'local_' + safeId(entry.cliId);
  let name = stem + '.json';
  for (let n = 2; ; n++) {
    if (isTombstoned(dir, name)) return { skip: 'tombstone' };
    const dest = path.join(dir, name);
    if (!fs.existsSync(dest)) return { to: dest, name: name };
    if (cliIdOf(dest) === entry.cliId) return { skip: 'exists' };
    name = stem + '-' + n + '.json';
  }
}

// ---- field merge (incident 1 Dec 2026: an archived, renamed session came back unarchived under its old
// title, because an older copy of its record in another account's folder was the one shown) ----------
//
// Every account folder holds its own copy of a session's record. Sharing used to add missing copies
// only, from whichever copy it met first, and never looked at the copies already there — so a rename or an
// archive made under one account was invisible (or undone) under the others. Now, for every session, the
// user-visible fields are merged across all copies before anything is shared:
//   title (with titleSource and previousTitles) — the newest rename wins: a copy whose previousTitles
//     holds the other copy's title was renamed after it; otherwise more renames, then later activity;
//   isArchived — sticky: archived in any copy (or listed in any folder's archived-sessions.idx) means
//     archived everywhere; nothing here ever unarchives a session.
// Records that change are backed up first (backups/session-fields-<stamp>/), and the counts are reported.
const ARCHIVE_IDX = 'archived-sessions.idx';
const FIELD_BACKUP_PREFIX = 'session-fields-';
const TITLE_FIELDS = ['title', 'titleSource', 'previousTitles'];

function readRecord(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch (e) {
    return null;
  }
}
function readArchiveIdx(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, ARCHIVE_IDX), 'utf8'));
    if (o && Array.isArray(o.archived)) return o;
  } catch (e) {
    /* none / unreadable */
  }
  return null;
}
function prevTitles(rec) {
  return Array.isArray(rec.previousTitles)
    ? rec.previousTitles.filter(function (t) {
        return typeof t === 'string';
      })
    : [];
}
// > 0 when a's title is provably newer than b's: a's previousTitles holds b's title and not the
// reverse (a rename appends the old title). 0 when the copies agree or nothing proves an order.
function titleNewer(a, b) {
  if (a.title === b.title) return 0;
  const aAfter = typeof b.title === 'string' && prevTitles(a).indexOf(b.title) !== -1;
  const bAfter = typeof a.title === 'string' && prevTitles(b).indexOf(a.title) !== -1;
  if (aAfter && !bAfter) return 1;
  if (bAfter && !aAfter) return -1;
  return 0;
}
function sameJson(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

// The merged view of one session across its copies. copies: [{ dir, path, rec }]
// -> { title fields from the newest rename, archived (sticky) }
function mergedFields(copies, archivedIn) {
  let winner = copies[0].rec;
  copies.forEach(function (c) {
    if (titleNewer(c.rec, winner) > 0) winner = c.rec;
  });
  // The title moves only when the winner is provably newer than every copy that differs from it;
  // without that proof (activity time says nothing about renames) every title stays as it is.
  const provable = copies.every(function (c) {
    return c.rec.title === winner.title || titleNewer(winner, c.rec) > 0;
  });
  // archivedIn is keyed by the transcript (cliSessionId): a folder's archive index names local ids, which
  // two different transcripts can share, so it is resolved per folder (planFieldMerge).
  const archived = copies.some(function (c) {
    return c.rec.isArchived === true || !!archivedIn[c.id];
  });
  const out = { archived: archived };
  TITLE_FIELDS.forEach(function (k) {
    if (provable && winner[k] !== undefined) out[k] = winner[k];
  });
  return out;
}

// What one copy must become: null when it already matches. -> { rec, titleChanged, archiveChanged }
function applyFields(rec, fields) {
  const next = Object.assign({}, rec);
  let titleChanged = false;
  TITLE_FIELDS.forEach(function (k) {
    if (fields[k] === undefined) return;
    if (!sameJson(next[k], fields[k])) {
      next[k] = fields[k];
      if (k === 'title') titleChanged = true;
    }
  });
  const fieldsChanged = TITLE_FIELDS.some(function (k) {
    return fields[k] !== undefined && !sameJson(rec[k], fields[k]);
  });
  let archiveChanged = false;
  if (fields.archived && rec.isArchived !== true) {
    next.isArchived = true;
    archiveChanged = true;
  }
  if (!fieldsChanged && !archiveChanged) return null;
  return { rec: next, titleChanged: titleChanged, archiveChanged: archiveChanged };
}

function stampOf(ctx) {
  return String(ctx.now()).replace(/[:.]/g, '-');
}

// Plan the field merge over every copy in orgDirs. Read-only.
// -> { updates: [{ path, store, rec, titleChanged, archiveChanged, from: {title, isArchived} }],
//      idx: [{ dir, store, add: [sessionId] }], merged: { cliId -> fields } }
function planFieldMerge(orgDirs) {
  const copies = Object.create(null);
  const archivedIn = Object.create(null); // cliSessionId -> true
  const idxOf = Object.create(null);
  // dir -> local sessionId -> [cliSessionId]: a local id that names two transcripts in one folder is
  // ambiguous there; its archive entry is neither read nor written for that folder.
  const sidsOf = Object.create(null);
  let ambiguous = 0;
  orgDirs.forEach(function (entry) {
    const idx = readArchiveIdx(entry.dir);
    idxOf[entry.dir] = idx;
    const sids = (sidsOf[entry.dir] = Object.create(null));
    const recs = [];
    listIndexFiles(entry.dir).forEach(function (f) {
      const file = path.join(entry.dir, f);
      const rec = readRecord(file);
      const id = rec && (rec.cliSessionId || rec.sessionId);
      if (!id) return;
      recs.push({ id: id, rec: rec });
      if (typeof rec.sessionId === 'string') {
        const l = (sids[rec.sessionId] = sids[rec.sessionId] || []);
        if (l.indexOf(id) === -1) l.push(id);
      }
      (copies[id] = copies[id] || []).push({ id: id, dir: entry.dir, store: entry.store, path: file, rec: rec });
    });
    if (idx)
      idx.archived.forEach(function (sid) {
        if (typeof sid !== 'string' || !sids[sid]) return;
        if (sids[sid].length !== 1) {
          ambiguous++;
          return;
        }
        archivedIn[sids[sid][0]] = true;
      });
  });
  const updates = [];
  const idxAdds = Object.create(null);
  const merged = Object.create(null);
  Object.keys(copies).forEach(function (id) {
    const list = copies[id];
    const fields = mergedFields(list, archivedIn);
    merged[id] = fields;
    list.forEach(function (c) {
      // One copy has nothing to agree with: the app's own record stays exactly as it is.
      const u = list.length > 1 ? applyFields(c.rec, fields) : null;
      if (u)
        updates.push({
          path: c.path,
          store: c.store,
          rec: u.rec,
          titleChanged: u.titleChanged,
          archiveChanged: u.archiveChanged,
          from: { title: c.rec.title, isArchived: c.rec.isArchived === true },
          to: { title: u.rec.title, isArchived: u.rec.isArchived === true },
        });
    });
    // Archive is sticky in the folder index too: every folder holding a copy lists it.
    if (fields.archived && list.length > 1) {
      list.forEach(function (c) {
        const sid = c.rec.sessionId;
        if (!sid) return;
        if ((sidsOf[c.dir][sid] || []).length !== 1) return; // shared local id: leave that index alone
        const idx = idxOf[c.dir];
        if (idx && idx.archived.indexOf(sid) !== -1) return;
        const a = (idxAdds[c.dir] = idxAdds[c.dir] || { dir: c.dir, store: c.store, add: [] });
        if (a.add.indexOf(sid) === -1) a.add.push(sid);
      });
    }
  });
  return {
    updates: updates,
    idx: Object.keys(idxAdds).map(function (k) {
      return idxAdds[k];
    }),
    merged: merged,
    idxOf: idxOf,
    sidsOf: sidsOf,
    ambiguous: ambiguous,
  };
}

// Back up every record and index the merge will change, then write them. -> { written, backup }
function applyFieldMerge(ctx, fp) {
  const touched = fp.updates
    .map(function (u) {
      return { path: u.path, store: u.store };
    })
    .concat(
      fp.idx.map(function (a) {
        return { path: path.join(a.dir, ARCHIVE_IDX), store: a.store };
      }),
    );
  if (!touched.length) return { written: 0, backup: null };
  let backup = null;
  try {
    backup = uniquePath(path.join(ctx.configDir, 'backups', FIELD_BACKUP_PREFIX + stampOf(ctx)));
    touched.forEach(function (t) {
      if (!fs.existsSync(t.path)) return;
      const rel = path.join(safeId(t.store), path.relative(t.store, t.path));
      const dest = path.join(backup, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(t.path, dest);
    });
    pruneBackups(ctx, undefined, FIELD_BACKUP_PREFIX);
  } catch (e) {
    // No backup, no write: a record is never changed without its copy kept first.
    return { written: 0, backup: null, error: 'backup failed: ' + ((e && e.message) || e) };
  }
  let written = 0;
  fp.updates.forEach(function (u) {
    try {
      atomicWrite(u.path, JSON.stringify(u.rec)); // keeps the file's own mode
      written++;
    } catch (e) {
      /* skip */
    }
  });
  fp.idx.forEach(function (a) {
    try {
      const file = path.join(a.dir, ARCHIVE_IDX);
      const cur = readArchiveIdx(a.dir) || { v: 1, archived: [] };
      a.add.forEach(function (sid) {
        if (cur.archived.indexOf(sid) === -1) cur.archived.push(sid);
      });
      atomicWrite(file, JSON.stringify(cur));
    } catch (e) {
      /* skip */
    }
  });
  return { written: written, backup: backup };
}

function fieldCounts(fp) {
  return {
    titlesChanged: fp.updates.filter(function (u) {
      return u.titleChanged;
    }).length,
    archivedChanged:
      fp.updates.filter(function (u) {
        return u.archiveChanged;
      }).length +
      fp.idx.reduce(function (n, a) {
        return n + a.add.length;
      }, 0),
  };
}

// Merge one account-keyed index store (<root>/<storeName>/<accountUuid>/<orgUuid>/local_*.json)
// so every account's folder — in the base app and in every writable clone — gains the sessions
// it is missing.
function mergeStore(ctx, storeName, backupPrefix, opts) {
  opts = opts || {};
  const roots = Array.isArray(opts.roots)
    ? opts.roots
    : ctx.appDataDir
      ? [{ appDataDir: ctx.appDataDir, label: null, running: false }]
      : [];
  const stores = [];
  const seen = Object.create(null);
  roots.forEach(function (root) {
    if (!root || !root.appDataDir) return;
    const key = path.resolve(root.appDataDir);
    if (seen[key]) return;
    seen[key] = true;
    const store = path.join(root.appDataDir, storeName);
    if (!fs.existsSync(store)) return;
    stores.push({ root: root, store: store });
  });
  if (!stores.length) {
    return {
      ok: false,
      merged: 0,
      reason: ctx.appDataDir ? 'no ' + storeName + ' store found' : 'only the macOS desktop app has this store',
      accounts: 0,
      roots: 0,
      skippedRunning: 0,
    };
  }

  const runningStores = stores.filter(function (s) {
    return !!s.root.running;
  });
  const writable = stores.filter(function (s) {
    return !s.root.running;
  });
  const orgDirs = [];
  writable.forEach(function (s) {
    listAccountDirs(s.store).forEach(function (acct) {
      listAccountDirs(path.join(s.store, acct)).forEach(function (org) {
        orgDirs.push({ dir: path.join(s.store, acct, org), store: s.store, root: s.root });
      });
    });
  });
  const skippedRunning = runningStores.length;
  if (orgDirs.length < 2) {
    return {
      ok: true,
      merged: 0,
      backup: null,
      backups: [],
      accounts: orgDirs.length,
      roots: stores.length,
      skippedRunning: skippedRunning,
      runningLabels: runningStores.map(function (s) {
        return (s.root.label || 'base') + ' (running)';
      }),
    };
  }

  // Field merge first: titles (newest rename) and archive state (sticky) agree across every copy.
  const fp = planFieldMerge(orgDirs);
  // The merged record each folder that lacks the session receives (never an older copy as it was).
  const updated = Object.create(null);
  fp.updates.forEach(function (u) {
    updated[u.path] = u.rec;
  });
  // fieldMerge === false (the app is open): records the app owns are not rewritten; only a missing copy
  // is added, and it is the merged record. A later run with the app closed applies the rest.
  const fieldsDeferred = opts.fieldMerge === false;
  if (fieldsDeferred) {
    fp.updates = [];
    fp.idx = [];
  }

  // Master set: one representative index file per unique cliSessionId.
  const master = Object.create(null); // cliId -> { name, from, cliId, rec? }
  orgDirs.forEach(function (entry) {
    listIndexFiles(entry.dir).forEach(function (f) {
      const id = cliIdOf(path.join(entry.dir, f));
      if (id && !master[id]) {
        const from = path.join(entry.dir, f);
        master[id] = { name: f, from: from, cliId: id, rec: updated[from] || null };
      }
    });
  });

  // Plan: give every folder the sessions it is missing.
  const plan = [];
  let skippedExists = 0;
  let skippedTomb = 0;
  orgDirs.forEach(function (entry) {
    const dir = entry.dir;
    const have = Object.create(null);
    listIndexFiles(dir).forEach(function (f) {
      const id = cliIdOf(path.join(dir, f));
      if (id) have[id] = true;
    });
    Object.keys(master).forEach(function (id) {
      if (have[id]) return;
      const m = master[id];
      const dest = destinationFor(dir, m);
      if (dest.skip === 'exists') {
        skippedExists++;
        return;
      }
      if (dest.skip === 'tombstone') {
        skippedTomb++;
        return;
      }
      plan.push({ from: m.from, to: dest.to, store: entry.store, root: entry.root, rec: m.rec, dir: dir });
    });
  });

  // A session archived anywhere is listed in the archive index of every folder that receives it too.
  plan.forEach(function (p) {
    if (fieldsDeferred) return;
    const m = p.rec || readRecord(p.from);
    const id = m && (m.cliSessionId || m.sessionId);
    if (!id || !fp.merged[id] || !fp.merged[id].archived || !m.sessionId) return;
    let a = fp.idx.find(function (x) {
      return x.dir === p.dir;
    });
    const idx = fp.idxOf[p.dir];
    if (idx && idx.archived.indexOf(m.sessionId) !== -1) return;
    // The new copy's local id already names another transcript in that folder: leave its index alone.
    const there = (fp.sidsOf[p.dir] && fp.sidsOf[p.dir][m.sessionId]) || [];
    if (there.some((x) => x !== id)) return;
    if (!a) fp.idx.push((a = { dir: p.dir, store: p.store, add: [] }));
    if (a.add.indexOf(m.sessionId) === -1) a.add.push(m.sessionId);
  });
  const counts = fieldCounts(fp);
  const fieldSummary = {
    titlesChanged: counts.titlesChanged,
    archivedChanged: counts.archivedChanged,
    fieldChanges: fp.updates.length,
    ambiguousArchive: fp.ambiguous,
  };
  const fieldPlan = fp.updates.slice(0, 50).map(function (u) {
    return { record: path.relative(u.store, u.path), from: u.from, to: u.to };
  });

  if (opts.dryRun && (plan.length || fp.updates.length || fp.idx.length)) {
    return Object.assign(
      {
        ok: true,
        merged: 0,
        wouldMerge: plan.length,
        plan: plan.slice(0, 50).map(function (p) {
          return {
            from: p.from,
            to: path.relative(p.store, p.to),
            store: p.store,
            instance: (p.root && p.root.label) || null,
          };
        }),
        planTruncated: plan.length > 50,
        fieldPlan: fieldPlan,
        backup: null,
        backups: [],
        accounts: orgDirs.length,
        roots: stores.length,
        skippedRunning: skippedRunning,
        skippedExists: skippedExists,
        skippedTomb: skippedTomb,
      },
      fieldSummary,
    );
  }

  // Records whose title or archive state changes are backed up and rewritten before anything is shared.
  let fieldRes = { written: 0, backup: null };
  if (!opts.dryRun && (fp.updates.length || fp.idx.length)) fieldRes = applyFieldMerge(ctx, fp);
  if (fieldRes.error) {
    return Object.assign(
      { ok: false, merged: 0, reason: fieldRes.error, accounts: orgDirs.length, roots: stores.length },
      fieldSummary,
      { titlesChanged: 0, archivedChanged: 0, fieldChanges: 0 },
    );
  }

  if (!plan.length) {
    return Object.assign(
      {
        ok: true,
        merged: 0,
        backup: null,
        backups: [],
        accounts: orgDirs.length,
        roots: stores.length,
        skippedRunning: skippedRunning,
        skippedExists: skippedExists,
        skippedTomb: skippedTomb,
        fieldBackup: fieldRes.backup,
      },
      fieldSummary,
    );
  }

  // The merge only adds missing session files (`destinationFor` guarantees the target path does not
  // exist; field/archive-index edits are already backed up by `applyFieldMerge`). Write a compact
  // undo journal per store listing added relative paths (plus any defensive overwrite copy) instead
  // of duplicating the whole store tree.
  const backups = []; // [{ store, path }]
  const storesToBackup = [];
  const planByStore = Object.create(null);
  plan.forEach(function (p) {
    if (storesToBackup.indexOf(p.store) === -1) {
      storesToBackup.push(p.store);
      planByStore[p.store] = [];
    }
    planByStore[p.store].push(p);
  });

  let merged = 0;
  storesToBackup.forEach(function (store) {
    const root = stores.filter(function (s) {
      return s.store === store;
    })[0].root;
    const ts = String(ctx.now()).replace(/[:.]/g, '-');
    const label = root.label ? 'instance-' + safeId(root.label.replace('/', '-')) + '-' : '';
    const journalPath = uniqueJournalPath(path.join(ctx.configDir, 'backups', backupPrefix + label + ts));
    const journalStem = path.basename(journalPath, '.json');
    const added = [];
    const overwritten = [];

    planByStore[store].forEach(function (p) {
      const rel = path.relative(store, p.to);
      try {
        let savedBackup = null;
        if (fs.existsSync(p.to)) {
          savedBackup = path.join(ctx.configDir, 'backups', '.overwritten', journalStem, rel);
          fs.mkdirSync(path.dirname(savedBackup), { recursive: true });
          fs.copyFileSync(p.to, savedBackup);
        }
        // The merged record when the field merge changed it, else the source copy as it is.
        if (p.rec) fs.writeFileSync(p.to, JSON.stringify(p.rec));
        else fs.copyFileSync(p.from, p.to);
        merged += 1;
        if (savedBackup) overwritten.push({ rel: rel, backup: savedBackup });
        else added.push(rel);
      } catch (e) {
        /* skip */
      }
    });

    if (added.length || overwritten.length) {
      try {
        const journal = {
          schemaVersion: 1,
          kind: 'appsessions-merge-journal',
          store: store,
          storeName: storeName,
          instance: root.label || null,
          createdAt: String(ctx.now()),
          added: added,
          overwritten: overwritten,
        };
        atomicWrite(journalPath, JSON.stringify(journal, null, 2) + '\n', 0o600);
        backups.push({ store: store, path: journalPath });
        pruneBackups(ctx, undefined, backupPrefix);
      } catch (e) {
        /* a failed journal write must not abort the merge summary */
      }
    }
  });
  // New copies of archived sessions: listed in their new folder's archive index as well.
  if (fp.idx.length) {
    fp.idx.forEach(function (a) {
      try {
        const cur = readArchiveIdx(a.dir) || { v: 1, archived: [] };
        let changed = false;
        a.add.forEach(function (sid) {
          if (cur.archived.indexOf(sid) === -1) {
            cur.archived.push(sid);
            changed = true;
          }
        });
        if (changed) atomicWrite(path.join(a.dir, ARCHIVE_IDX), JSON.stringify(cur));
      } catch (e) {
        /* skip */
      }
    });
  }
  const baseBackup = backups.filter(function (b) {
    const root = stores.filter(function (s) {
      return s.store === b.store;
    })[0].root;
    return !root.label;
  })[0];
  return {
    ok: true,
    merged: merged,
    titlesChanged: counts.titlesChanged,
    archivedChanged: counts.archivedChanged,
    fieldChanges: fp.updates.length,
    ambiguousArchive: fp.ambiguous,
    fieldBackup: fieldRes.backup,
    backup: baseBackup ? baseBackup.path : (backups[0] && backups[0].path) || null,
    backups: backups.map(function (b) {
      return b.path;
    }),
    accounts: orgDirs.length,
    roots: stores.length,
    skippedRunning: skippedRunning,
    skippedExists: skippedExists,
    skippedTomb: skippedTomb,
    runningLabels: runningStores.map(function (s) {
      return (s.root.label || 'base') + ' (running)';
    }),
  };
}

// Store names that carry per-account chat pointers.
const STORE_NAMES = ['claude-code-sessions', 'local-agent-mode-sessions'];

function instanceRootsWithStore(ctx, roots) {
  return roots.filter(function (r) {
    return STORE_NAMES.some(function (name) {
      return fs.existsSync(path.join(r.appDataDir, name));
    });
  });
}

// Consolidate BOTH the Claude Code Recents and the Cowork session indexes — in the base app and
// in every non-running instance clone — so every account sees them all. Returns the combined
// merge count plus per-store/instance diagnostics.
function consolidate(ctx, opts) {
  opts = opts || {};
  const roots = [];
  if (ctx.appDataDir) roots.push({ appDataDir: ctx.appDataDir, label: null, running: false });
  if (opts.includeInstances !== false) roots.push.apply(roots, instanceRoots(ctx));
  const withStore = instanceRootsWithStore(ctx, roots);
  if (!roots.length) {
    return { ok: false, merged: 0, reason: 'only the macOS desktop app has this store' };
  }
  const mergeOpts = { roots: roots, dryRun: !!opts.dryRun, fieldMerge: opts.fieldMerge };
  const code = mergeStore(ctx, 'claude-code-sessions', 'claude-code-sessions-', mergeOpts);
  const cowork = mergeStore(ctx, 'local-agent-mode-sessions', 'cowork-sessions-', mergeOpts);
  const merged = (code.merged || 0) + (cowork.merged || 0);
  const would = (code.wouldMerge || 0) + (cowork.wouldMerge || 0);
  const plan = (code.plan || []).concat(cowork.plan || []);
  return {
    ok: code.ok || cowork.ok,
    merged: merged,
    wouldMerge: opts.dryRun ? would : undefined,
    wouldCode: opts.dryRun ? code.wouldMerge || 0 : undefined,
    wouldCowork: opts.dryRun ? cowork.wouldMerge || 0 : undefined,
    dryRun: !!opts.dryRun,
    backups: (code.backups || []).concat(cowork.backups || []),
    plan: plan.length ? plan : undefined,
    planTruncated: !!(code.planTruncated || cowork.planTruncated),
    planTotal: would || undefined,
    code: code.merged || 0,
    cowork: cowork.merged || 0,
    instances: withStore.filter(function (r) {
      return !!r.label;
    }).length,
    roots: withStore.length,
    skippedRunning: Math.max(code.skippedRunning || 0, cowork.skippedRunning || 0),
    runningLabels: Array.from(new Set((code.runningLabels || []).concat(cowork.runningLabels || []))),
    skippedExists: code.skippedExists || 0,
    skippedTomb: code.skippedTomb || 0,
    // The field merge (newest rename wins, archive is sticky): how many titles and archive states it
    // changed (or, in a dry run, would change), a sample of the changes, and the dated record backups.
    titlesChanged: (code.titlesChanged || 0) + (cowork.titlesChanged || 0),
    archivedChanged: (code.archivedChanged || 0) + (cowork.archivedChanged || 0),
    fieldChanges: (code.fieldChanges || 0) + (cowork.fieldChanges || 0),
    fieldPlan: opts.dryRun ? (code.fieldPlan || []).concat(cowork.fieldPlan || []) : undefined,
    fieldBackups: [code.fieldBackup, cowork.fieldBackup].filter(Boolean),
    ambiguousArchive: (code.ambiguousArchive || 0) + (cowork.ambiguousArchive || 0),
  };
}

// Undo a previous `mergeStore` using either a new `.json` undo journal (moves added paths to
// the Trash and restores any overwritten copy) or a legacy full-copy backup directory.
function undoMerge(ctx, backupPath, opts) {
  opts = opts || {};
  let st;
  try {
    st = fs.lstatSync(backupPath);
  } catch (e) {
    return { ok: false, kind: 'missing', reason: 'backup not found: ' + backupPath };
  }
  if (st.isDirectory()) {
    let targetStore = opts.store || null;
    if (!targetStore && ctx && ctx.appDataDir) {
      const name = path.basename(backupPath);
      if (name.indexOf('cowork-sessions-') === 0) targetStore = path.join(ctx.appDataDir, 'local-agent-mode-sessions');
      else if (name.indexOf(BACKUP_PREFIX) === 0) targetStore = path.join(ctx.appDataDir, 'claude-code-sessions');
    }
    if (!targetStore) return { ok: false, kind: 'legacy-dir', reason: 'target store path required' };
    copyTree(backupPath, targetStore);
    return { ok: true, kind: 'legacy-dir', store: targetStore, restoredFrom: backupPath };
  }
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch (e) {
    return { ok: false, kind: 'journal', reason: 'invalid undo journal: ' + (e && e.message ? e.message : e) };
  }
  if (!journal || typeof journal !== 'object' || !Array.isArray(journal.added)) {
    return { ok: false, kind: 'journal', reason: 'malformed undo journal' };
  }
  const store = opts.store || journal.store;
  if (!store || typeof store !== 'string') {
    return { ok: false, kind: 'journal', reason: 'missing target store in journal' };
  }
  const removed = [];
  const restored = [];
  const missing = [];
  const errors = [];
  journal.added.forEach(function (rel) {
    if (typeof rel !== 'string' || !rel) return;
    const abs = path.resolve(store, rel);
    if (!safeDestUnder(store, abs).ok) {
      errors.push({ rel: rel, error: 'unsafe path' });
      return;
    }
    if (!fs.existsSync(abs)) {
      missing.push(rel);
      return;
    }
    const r = backuprotate.toTrash(ctx, abs, opts);
    if (r.moved) removed.push(rel);
    else errors.push({ rel: rel, error: r.error || 'trash failed' });
  });
  (journal.overwritten || []).forEach(function (item) {
    if (!item || typeof item.rel !== 'string' || !item.rel) return;
    const abs = path.resolve(store, item.rel);
    if (!safeDestUnder(store, abs).ok) {
      errors.push({ rel: item.rel, error: 'unsafe path' });
      return;
    }
    if (!item.backup || !fs.existsSync(item.backup)) {
      errors.push({ rel: item.rel, error: 'overwritten backup missing' });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(item.backup, abs);
      restored.push(item.rel);
    } catch (e) {
      errors.push({ rel: item.rel, error: e && e.message ? e.message : String(e) });
    }
  });
  return {
    ok: errors.length === 0,
    kind: 'journal',
    store: store,
    removed: removed,
    restored: restored,
    missing: missing,
    errors: errors,
  };
}

export {
  consolidate,
  mergeStore,
  undoMerge,
  planFieldMerge,
  titleNewer,
  ARCHIVE_IDX,
  pruneBackups,
  isAccountDirName,
  instanceRoots,
  instanceRootsWithStore,
  destinationFor,
};
