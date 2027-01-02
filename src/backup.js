// #6 Unified backup of keyflip's own (non-secret) metadata: the profile/provider
// JSON, links, breakers — everything in configDir EXCEPT secrets (credentials
// live in the OS store / creds dir and are never copied here) and volatile files
// (locks, caches, the backups dir itself). Timestamped, retention-capped, with a
// mandatory safety snapshot before any restore.
import fs from 'fs';
import path from 'path';
import * as secretpaths from './secretpaths.js';
import * as backuprotate from './backuprotate.js';
import * as fleet from './fleet.js';
import { isMissing, unreadable } from './readfault.js';

const DEFAULT_KEEP = 3;
// Dirs never backed up: the shared SECRET set (creds/app/browser-sessions/pre-sync-backups)
// plus backup's own volatile/self-referential dirs.
// 'archive' = archived chat transcripts (gzip). They are neither metadata nor secret-free, so a
// backup must not duplicate them; vcs.js ignores the same path, so git and backup stay in sync.
// These are keyflip's own folders at the top; a folder of that name in a saved skill is part of the skill.
const SKIP_AT_TOP = [
  'logs',
  'runner',
  'agent', // the service's own: an older copy of its journal opens a finished desktop switch again
  'daemon',
  'ledger',
  'skill-backups',
  'archive',
  'calls',
];
const ARCHIVE_COPY = secretpaths.copyOf('archive'); // a person's own copy of it, as with the secret folders
// Never copy a secret-shaped FILE (shared source of truth — *.cred/*.cookies/*.key/*.token/
// *.pem/*.sql, .credentials.json, mcp-registry.json, stray *credentials.json) or a volatile
// cache/lock, wherever it sits.
// Runtime state of the autoswitch service (a pending Desktop restart, an engaged failover) is
// volatile too: restoring a stale one would replay a restart or re-engage a paid API. So is the account a person
// chose for the desktop app (desktophold.js): a restore moves no login, so that choice must not go back either;
// nor what the owner allows on this machine (config.js).
const VOLATILE_FILE =
  /^\.lock|\.json\.lock$|^\.usage-cache\.json$|^\.usage-throttle\.json$|^\.identity-cache\.json$|^\.update-check\.json$|^\.desktop-restart\.json$|^\.failover-state\.json$|^\.failover-txn\.json$|^\.failover-env\.json$|^\.keyflip-gateway\.json$|^\.live-since\.json$|^\.live-account-\w+\.json$|^desktop-manual\.json$|^\.config-owner\.json$|^desktop-resume\.json$|^\.autoswitch-state\.json$|^refresh-state\.json$|^codexbar-usage\.json$|^usage-panel\.json$/i;
// The machines that are let in (fleet.js, swarm.js): a restore must not let one in again that was taken out. At the top
// only: a saved skill can have a file of that name.
const TRUST_AT_TOP = /^(?:fleet-known|swarm)\.json$/i;
function skipFile(name) {
  return VOLATILE_FILE.test(name) || secretpaths.isSecretFile(name);
}

function backupsDir(ctx) {
  return path.join(ctx.configDir, 'backups');
}

// stamp like 20260702T093015 from ctx.now() (ISO); filename-safe, sortable.
function stamp(ctx) {
  return String(ctx.now()).replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', 'T');
}

// Copy over a file that may be read-only (its owner can still change that): the old mode comes back after.
function copyOver(src, dest) {
  try {
    fs.copyFileSync(src, dest);
  } catch (e) {
    if (!e || (e.code !== 'EACCES' && e.code !== 'EPERM')) throw e;
    let mode;
    try {
      mode = fs.statSync(dest).mode & 0o777;
      fs.chmodSync(dest, mode | 0o200);
    } catch {
      throw e;
    }
    try {
      fs.copyFileSync(src, dest);
    } finally {
      fs.chmodSync(dest, mode);
    }
  }
}

// skip: names left out at the top level, besides what is never copied. top: the folder at the top that srcDir is in.
function copyInto(srcDir, destDir, skip, top) {
  let entries = [];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch (e) {
    return 0;
  }
  let n = 0;
  entries.forEach(function (ent) {
    if (skip && skip.indexOf(ent.name) !== -1) return;
    if (ent.isDirectory()) {
      if (secretpaths.SECRET_DIRS.indexOf(ent.name) !== -1) return;
      if (!top && (SKIP_AT_TOP.indexOf(ent.name) !== -1 || ARCHIVE_COPY.test(ent.name))) return;
      if (!top && secretpaths.isSecretDir(ent.name)) return;
      n += copyInto(path.join(srcDir, ent.name), path.join(destDir, ent.name), [], top || ent.name);
    } else if (ent.isFile()) {
      if (!top && TRUST_AT_TOP.test(ent.name)) return;
      if (skipFile(ent.name) || secretpaths.isLoginNote(top, ent.name)) return;
      fs.mkdirSync(destDir, { recursive: true });
      copyOver(path.join(srcDir, ent.name), path.join(destDir, ent.name));
      n++;
    }
  });
  return n;
}

function dirSize(dir) {
  let total = 0;
  try {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(dir, e.name);
      total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
    });
  } catch (e) {
    /* ignore */
  }
  return total;
}

function create(ctx, opts) {
  opts = opts || {};
  // Guarantee a unique dir even for two backups in the same second (stamp has
  // 1s resolution) so retention/history never silently merge two snapshots.
  const base = 'backup-' + stamp(ctx) + (opts.suffix ? '-' + opts.suffix : '');
  let name = base,
    dest = path.join(backupsDir(ctx), name),
    n = 1;
  while (fs.existsSync(dest)) {
    name = base + '.' + n++;
    dest = path.join(backupsDir(ctx), name);
  }
  fs.mkdirSync(dest, { recursive: true });
  try {
    fs.chmodSync(dest, 0o700); // the change history goes with it: an entry of an older keyflip can hold a private file
  } catch {
    /* a file system without modes */
  }
  const files = copyInto(ctx.configDir, dest);
  // keep:Infinity skips pruning (used by the pre-restore safety snapshot so it
  // can never evict the very backup being restored).
  if (opts.keep !== Infinity) prune(ctx, opts.keep);
  return { name: name, path: dest, files: files, sizeBytes: dirSize(dest) };
}

function list(ctx) {
  let entries = [];
  try {
    entries = fs.readdirSync(backupsDir(ctx));
  } catch (e) {
    if (!isMissing(e)) throw unreadable('the backups', backupsDir(ctx), e);
    return [];
  }
  return entries
    .filter(function (n) {
      return n.indexOf('backup-') === 0;
    })
    .sort()
    .reverse()
    .map(function (n) {
      const p = path.join(backupsDir(ctx), n);
      let mtime = null;
      try {
        mtime = fs.statSync(p).mtime.toISOString();
      } catch (e) {
        /* */
      }
      return { name: n, path: p, sizeBytes: dirSize(p), mtime: mtime };
    });
}

function prune(ctx, keep, opts) {
  const entries = backuprotate.collectEntries(backupsDir(ctx), function (n) {
    return n.indexOf('backup-') === 0;
  });
  const rotateOpts = Object.assign({}, opts || {});
  if (keep !== undefined) rotateOpts.keep = keep;
  return backuprotate.rotate(ctx, entries, rotateOpts).trashed.length;
}

// Restore a backup by name or 1-based index (as shown by list). Takes a safety
// snapshot of the current state first.
function restore(ctx, nameOrIndex) {
  const all = list(ctx);
  let target = null;
  if (/^[0-9]+$/.test(String(nameOrIndex))) target = all[parseInt(nameOrIndex, 10) - 1];
  else
    target = all.filter(function (b) {
      return b.name === nameOrIndex;
    })[0];
  if (!target) throw new Error('no such backup: ' + nameOrIndex + ' (see: keyflip backup list)');
  const before = dirSize(target.path);
  create(ctx, { suffix: 'pre-restore', keep: Infinity }); // safety net that never prunes the target
  if (!fs.existsSync(target.path)) throw new Error('the backup being restored disappeared — aborting');
  // The list of the fleet commands carried out here only grows: with the older copy in its place, or without the ids in
  // it, a command would run a second time.
  const applied = fleet.addApplied(ctx, path.join(target.path, fleet.APPLIED_FILE)) ? 1 : 0;
  // copy the backup's files back over configDir (additive; never touches creds)
  // The change history (.git) already holds every version since; the backup's older copy comes back only
  // where there is none.
  const hasHistory = fs.existsSync(path.join(ctx.configDir, '.git'));
  const restored =
    applied + copyInto(target.path, ctx.configDir, [fleet.APPLIED_FILE].concat(hasHistory ? ['.git'] : []));
  if (before > 0 && restored === 0) throw new Error('restore copied 0 files (backup unreadable) — nothing changed');
  return { name: target.name, files: restored };
}

export { create, list, prune, restore, backupsDir, stamp, DEFAULT_KEEP };
