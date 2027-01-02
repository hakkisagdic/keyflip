// H3: git-backed versioning of keyflip's OWN config/state/memory dir, so every mutation
// is inspectable (`keyflip history`) and reversible (`keyflip undo`/`restore`). Uses the
// system `git` binary (zero runtime dep) and DEGRADES TO A NO-OP if git is absent, the dir
// is gone, or versioning is disabled. Every call is best-effort and NEVER throws — a broken
// git must not break a keyflip operation.
//
// SECRETS ARE NEVER COMMITTED. A managed .gitignore excludes creds/, *.cred, browser
// sessions, and token-shaped files; secrets stay in the OS credential store. Git tracks
// only the no-secret set (the same metadata `keyflip backup` already snapshots).
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { run } from './exec.js';
import * as _log from './log.js';
import * as secretpaths from './secretpaths.js';
import { isMissing, unreadable } from './readfault.js';

// The secret set comes from the SHARED source of truth (src/secretpaths.js) so vcs and
// backup can never drift; the rest is non-secret but not worth versioning.
const GITIGNORE = ['# keyflip: NEVER version secrets — they live in the OS credential store.']
  .concat(secretpaths.gitignoreLines())
  .concat([
    '# rebuildable caches / self-referential snapshots (not versioned)',
    'embeddings.json',
    '.usage-cache.json',
    '.usage-throttle.json',
    // the provider panel's caches (src/usagepanel.js): rebuilt by every live read
    'codexbar-usage.json',
    'usage-panel.json',
    // token fingerprints -> account (P2); never versioned, never backed up
    '.identity-cache.json',
    // per-machine runtime state: a pending Desktop restart (P5), an engaged API failover (P4)
    '.desktop-restart.json',
    // the account a person chose for the desktop app on THIS machine (src/desktophold.js), and the commands of other
    // machines that were carried out here (src/fleet.js): one that is forgotten can run again. See GOES_BACK
    'desktop-manual.json',
    'fleet-applied.json',
    // what the owner allows on this machine (src/config.js): an older answer must not come back
    '.config-owner.json',
    // and the machines whose commands (src/fleet.js) and programs (src/swarm.js) it lets in: one that was taken out must
    // not come back. Only at the top: a saved skill can have a file of that name.
    '/fleet-known.json',
    '/swarm.json',
    '.failover-state.json',
    '.failover-txn.json',
    '.failover-env.json',
    '.keyflip-gateway.json',
    '.live-since.json',
    // which saved account is in this machine's live place (src/identity.js noteLabel)
    '.live-account-*.json',
    // #36/#40: a schedule receipt describes the launchd/cron job on THIS machine. Versioned, it
    // follows the repo to a second machine (`migrate`) or comes back from `restore`, and doctor —
    // which reads the receipt as "the schedule keyflip agreed to" — reports a nightly job that does
    // not exist there. Metadata-only either way (provider, cadence; never a key), so keeping it local
    // loses nothing except the false green.
    'dream-schedule.json',
    'refresh-schedule.json',
    'refresh-daemon-schedule.json',
    'conv-index-schedule.json',
    'refresh-metrics.json',
    'refresh-state.json',
    'expired-captures.json',
    '/skill-backups/',
    'login-health.json',
    'login-notices.json',
    // B1/B2 archive store: gunzip-able CHAT HISTORY, not config. A transcript can contain anything
    // a user ever pasted, so it must not enter the versioned repo that `keyflip migrate`/`backup`
    // carry between machines. Reversible either way — `keyflip sessions unarchive` reads the files.
    '/archive/',
    secretpaths.copyLine('archive'),
    // minute samples of this machine's GPU and Neural Engine (src/compute.js)
    '/compute/',
    // per-day call counts of this machine (src/callcount.js)
    '/calls/',
    // What the background service and the job runner write as they work: their logs, the journal of a desktop switch
    // (an older copy opens a finished switch again), what they measured last. Nobody goes back to these, and with them
    // in it nearly every entry held a file that was changed again a minute later, so that `undo` had to refuse.
    // A slash in front: only here at the top, not a folder of that name in a saved skill.
    '/agent/',
    'agent-state.json',
    '.autoswitch-state.json',
    '.autoswitch-warn.json',
    'needs-human.json',
    'desktop-resume.json', // carried out once: an older copy would continue that session again
    '/daemon/',
    'daemon-record.json',
    'daemon-state.json',
    '/runner/',
    'pools/*-usage.json',
    'pools/odometer.json',
    'pools/last/',
    'pools/pick-last.json',
    'reset-cache.json',
    'limit-watch.json',
    'breakers.json',
    'pace-state.json',
    'pace-standstill.json',
    'toolswitch-state.json',
    'tool-usage.json',
    'usage-sources.json',
    'notify-app-state.json',
    '# transient runtime junk',
    '.lock',
    '.lock-*',
    '*.json.lock',
    '.lock.*', // of a keyflip that waits for the lock, or takes a dead one away: gone again at any moment
    '*.pid',
    '*.sock',
    '/sockets/',
    '.DS_Store',
    '',
  ])
  .join('\n');

// Never signed: a user's global commit.gpgsign would ask for their key (or fail) on every keyflip change.
const IDENT = ['-c', 'user.email=keyflip@localhost', '-c', 'user.name=keyflip', '-c', 'commit.gpgsign=false'];

function gitAvailable() {
  try {
    const r = run('git', ['--version']);
    return !!(r && r.code === 0);
  } catch (e) {
    return false;
  }
}

// Versioning is ON by default; disabled by KEYFLIP_VCS=off (tests/CI), a `.noversion`
// marker in the config dir (user opt-out), or a missing git binary.
function isEnabled(ctx) {
  if (process.env.KEYFLIP_VCS === 'off') return false;
  try {
    if (fs.existsSync(path.join(ctx.configDir, '.noversion'))) return false;
  } catch (e) {
    /* ignore */
  }
  return gitAvailable();
}

function isRepo(ctx) {
  try {
    return fs.existsSync(path.join(ctx.configDir, '.git'));
  } catch (e) {
    return false;
  }
}
function dirExists(ctx) {
  try {
    return fs.existsSync(ctx.configDir);
  } catch (e) {
    return false;
  }
}

// env: variables on top of the ones of this process. In English always: git's own words are read below, and a Mac set to
// another language gets them translated (a held index.lock was then told as "a file was changed").
function git(ctx, args, input, env) {
  try {
    return run('git', ['-C', ctx.configDir].concat(args), input, {
      timeoutMs: Number(process.env.KEYFLIP_VCS_GIT_TIMEOUT_MS) || 20000,
      env: Object.assign({}, process.env, { LC_ALL: 'C' }, env),
    });
  } catch (e) {
    return { code: 1, stdout: '', stderr: String(e && e.message) };
  }
}

// git's own lock files of this repository, the ones an entry needs: while one lies there, no entry can be made.
// -> [{ file, since: ms }]
function lockFiles(ctx) {
  const dir = path.join(ctx.configDir, '.git');
  const heads = path.join(dir, 'refs', 'heads');
  let refs = [];
  try {
    refs = fs.readdirSync(heads).filter((n) => n.endsWith('.lock'));
  } catch {
    /* no repository, or none of ours */
  }
  return [path.join(dir, 'index.lock'), path.join(dir, 'HEAD.lock')]
    .concat(refs.map((n) => path.join(heads, n)))
    .flatMap(function (file) {
      try {
        return [{ file: file, since: fs.lstatSync(file).mtimeMs }];
      } catch {
        return [];
      }
    });
}

// Is the git that made this lock surely gone? The file names no owner. But a process does not outlive a restart of the
// computer, and a day is far more than any git takes, should the folder be shared with another computer. Anything
// younger is left for a person to judge.
const DAY_MS = 24 * 3600 * 1000;
function isDead(ctx, lock) {
  const booted = ctx.bootedAt || Date.now() - os.uptime() * 1000;
  return lock.since < booted - 10 * 60 * 1000 && lock.since < Date.now() - DAY_MS;
}

// Out of git's way, not deleted: under another name in .git, where the next one replaces it.
function moveDeadLocks(ctx) {
  for (const lock of lockFiles(ctx).filter((l) => isDead(ctx, l))) {
    const to = path.join(ctx.configDir, '.git', 'keyflip-dead-' + path.basename(lock.file));
    try {
      fs.renameSync(lock.file, to);
      // Another keyflip may have been faster, and what was moved is the lock of a git that runs: back with it.
      if (fs.lstatSync(to).mtimeMs !== lock.since) {
        fs.linkSync(to, lock.file);
        continue;
      }
      // Nothing was recorded since then, also by a keyflip that did not say so: the next entry has to know it.
      if (!missed(ctx)) writeMissed(ctx, lock.since, 'a git that was killed on ' + day(lock.since) + ' left its lock');
      _log.log('warning: a git that was killed on ' + day(lock.since) + ' had left its lock file; it is now ' + to);
    } catch {
      /* it stays, and is told as what stops the history (missed) */
    }
  }
}
const day = (at) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');

// The history stands still: a change could not be recorded. Kept in .git until an entry is made again, so that it is
// said and not only skipped. -> { since, last, why } or null
const missedFile = (ctx) => path.join(ctx.configDir, '.git', 'keyflip-missed');
function missed(ctx) {
  try {
    const m = JSON.parse(fs.readFileSync(missedFile(ctx), 'utf8'));
    return m && isEnabled(ctx) ? { since: String(m.since), last: String(m.last || ''), why: String(m.why) } : null;
  } catch {
    return null;
  }
}
function writeMissed(ctx, since, why) {
  const last = (log(ctx, 1)[0] || { date: '' }).date;
  try {
    fs.writeFileSync(missedFile(ctx), JSON.stringify({ since: new Date(since).toISOString(), last: last, why: why }));
  } catch {
    /* keyflip.log has it */
  }
}
function noteMissed(ctx, r) {
  const lock = lockFiles(ctx)[0];
  const said = String((r && r.stderr) || '').split('\n')[0];
  const why = lock
    ? "git's lock file " +
      lock.file +
      ' is there since ' +
      day(lock.since) +
      '. Another git may be at work. If none runs, one that was killed left that file: delete it'
    : said || (r && r.error ? 'git was stopped before it was done' : 'git did not do it');
  const before = missed(ctx);
  if (before && before.why === why) return;
  writeMissed(ctx, before ? Date.parse(before.since) : lock ? lock.since : Date.now(), why);
  _log.log('warning: the change history (keyflip history) stands still: ' + why);
}

// Init the repo + write the managed .gitignore, idempotently. Does NOT create the config
// dir (so it never resurrects a dir that `reset` just deleted). Returns true if a repo exists.
function ensureRepo(ctx) {
  if (!isEnabled(ctx) || !dirExists(ctx)) return false;
  moveDeadLocks(ctx);
  const gi = path.join(ctx.configDir, '.gitignore');
  // REFRESH the managed .gitignore every run (not just when absent) so an already-init'd
  // repo picks up newly-added secret patterns — otherwise a stale .gitignore keeps leaking.
  try {
    const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : null;
    if (cur !== GITIGNORE) {
      // First, so that a command cut short here leaves it. One that is there already is older still.
      if (cur !== null && isRepo(ctx) && !fs.existsSync(olderList(ctx))) fs.writeFileSync(olderList(ctx), cur);
      fs.writeFileSync(gi, GITIGNORE);
    }
  } catch (e) {
    /* ignore */
  }
  if (!isRepo(ctx)) {
    const r = git(ctx, ['init', '-q']);
    if (!r || r.code !== 0) return false;
    git(ctx, ['config', 'user.email', 'keyflip@localhost']);
    git(ctx, ['config', 'user.name', 'keyflip']);
    commit(ctx, 'init keyflip versioning');
  } else {
    if (fs.existsSync(olderList(ctx))) recordNewlyCovered(ctx);
    // Untrack anything now-ignored that was committed before the rule existed (e.g. app/ oauth
    // cache leaked by an older keyflip). This stops FUTURE commits from carrying it; it does not
    // scrub history. Every time: once it failed (git's lock file was there), nothing else would.
    purgeIgnoredFromIndex(ctx);
  }
  try {
    fs.chmodSync(path.join(ctx.configDir, '.git'), 0o700); // an entry holds files that only their owner may read
  } catch {
    /* another owner's, or a file system without modes */
  }
  return isRepo(ctx);
}

// A line in the entry of recordNewlyCovered, by which undo knows it.
const COVERED = 'Keyflip-Entry: newly-covered';
// And one in the first entry after a long time without any: it holds what every command since then changed, and undo
// would take all of that back at once.
const AFTER_GAP = 'Keyflip-Entry: after-gap';
const LONG_GAP_MS = 3600 * 1000;

// Files that lay here all along and that the keyflip before this one left out of the history, by the list of private
// files it had (olderList): into an entry of their own. In the entry of the command that comes first, undo would take
// them for new files of that command and delete them. Made in an index of its own, so that nothing of the command gets
// into it. The older list stays until that entry is there, and no other one is made before it (commit).
const olderList = (ctx) => path.join(ctx.configDir, '.git', 'keyflip-older-ignore');
function recordNewlyCovered(ctx) {
  const env = { GIT_INDEX_FILE: path.join(ctx.configDir, '.git', 'keyflip-covered-index') };
  // -> what git printed; throws when it did not do it
  const must = function (args, own) {
    const r = git(ctx, args, undefined, own);
    if (!r || r.code !== 0) throw new Error('git ' + args[0]);
    return String(r.stdout || '');
  };
  const parts = function (names, each) {
    for (let i = 0; i < names.length; i += 500) each(names.slice(i, i + 500));
  };
  try {
    const head = commitId(ctx, 'HEAD');
    const names = [];
    // No entry yet: the first one takes everything, and undo takes nothing back from it.
    if (head)
      parts(listed({ stdout: must(['ls-files', '-o', '-z', '--exclude-standard']) }), function (some) {
        const was = ['--literal-pathspecs', 'ls-files', '-o', '-i', '-z', '--exclude-from=' + olderList(ctx), '--'];
        names.push(...listed({ stdout: must(was.concat(some)) }));
      });
    if (names.length) {
      names.push('.gitignore');
      const add = function (some, own) {
        if (!stage(ctx, ['--'].concat(some), own)) throw new Error('git add');
      };
      must(['read-tree', head], env);
      parts(names, (some) => add(some, env));
      const tree = must(['write-tree'], env).trim();
      const says = ['-m', 'keyflip: files that an older keyflip left out of the history', '-m', COVERED];
      const made = must(IDENT.concat(['commit-tree', tree, '-p', head], says)).trim();
      must(['update-ref', '-m', 'keyflip: newly covered files', 'HEAD', made, head]);
      parts(names, (some) => add(some));
    }
    fs.rmSync(olderList(ctx), { force: true });
  } catch {
    /* the next command tries again */
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

// Drop from the git index any tracked file the current .gitignore now excludes.
function purgeIgnoredFromIndex(ctx) {
  const ls = git(ctx, ['ls-files', '-i', '-c', '-z', '--exclude-standard']); // -z: git quotes a name that is not ASCII
  if (!ls || ls.code !== 0) return;
  const files = String(ls.stdout || '')
    .split('\0')
    .filter(Boolean);
  // In parts: thousands of names (job logs an older keyflip versioned) do not fit in one command line.
  // -f: git refuses a file that was staged and changed again since. With --cached the file itself stays either way.
  for (let i = 0; i < files.length; i += 500)
    git(ctx, ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--'].concat(files.slice(i, i + 500)));
}

// `git add` that goes on past what git cannot take: a file that cannot be read, a folder that is a repository without a
// commit. One of them kept every entry from being made, and nothing said so. What is left out is said once in
// keyflip.log. -> were the others staged? (No while another git holds the index.)
function stage(ctx, what, env, why) {
  const r = git(ctx, ['--literal-pathspecs', 'add', '--ignore-errors'].concat(what), undefined, env);
  // It ends with 1 for that, and says what it left; without a word it was stopped, and nothing is staged.
  const some = r && r.code === 1 && !r.error && !!String(r.stderr || '').trim();
  if (!r || (r.code !== 0 && !some)) {
    if (why) why.r = r;
    return false;
  }
  if (what[0] !== '-A') return true; // the entry that follows asks for everything again
  const said = path.join(ctx.configDir, '.git', 'keyflip-left-out');
  const now = r.code
    ? String(r.stderr || '')
        .split('\n')
        .filter((l) => l && !/^(hint|warning): /.test(l))
        .join('; ')
    : '';
  try {
    const before = fs.existsSync(said) ? fs.readFileSync(said, 'utf8') : '';
    if (now === before) return true;
    if (now) fs.writeFileSync(said, now);
    else fs.rmSync(said, { force: true });
    if (now) _log.log('warning: the change history (keyflip history) goes on without what git cannot take: ' + now);
  } catch {
    /* the entry matters more */
  }
  return true;
}

// Stage everything (minus .gitignore'd secrets) and commit IF something changed. Best-effort.
// opts.always: also when nothing changed, for work that leaves no trace in the versioned files (see undo).
function commit(ctx, message, opts) {
  const always = !!(opts && opts.always);
  if (!isEnabled(ctx) || !isRepo(ctx)) return false;
  const stopped = function (r) {
    noteMissed(ctx, r);
    return false;
  };
  if (fs.existsSync(olderList(ctx))) return stopped();
  const why = {};
  if (!stage(ctx, ['-A'], undefined, why)) return stopped(why.r);
  const same = git(ctx, ['diff', '--cached', '--quiet']); // 1: something is staged
  if (!same || same.code > 1 || same.error) return stopped(same);
  const gap = missed(ctx);
  if (!always && same.code === 0) {
    if (gap) fs.rmSync(missedFile(ctx), { force: true });
    return false; // nothing to commit
  }
  const long = gap && Date.now() - Date.parse(gap.since) > LONG_GAP_MS;
  const how = ['commit', '-q'].concat(always ? ['--allow-empty'] : []);
  const says = ['-m', 'keyflip: ' + String(message || 'update')].concat(long ? ['-m', AFTER_GAP] : []);
  const r = git(ctx, IDENT.concat(how, says));
  if (!r || r.code !== 0) return stopped(r);
  if (gap) {
    fs.rmSync(missedFile(ctx), { force: true });
    _log.log(
      'the change history goes on; its new entry also holds what was not recorded since ' + (gap.last || gap.since),
    );
  }
  return true;
}

// Does the state repo name a REMOTE? keyflip never pushes — that is always the user's own decision,
// through `git` or the GitHub UI. This exists for the one feature that writes CONVERSATION TEXT into
// the state dir (the #35 thread mirror): every such file is git-ignored by secretpaths, but "ignored"
// is only a promise about `git add -A`, and a repo pointed at a hosted remote is a repo where someone
// will eventually type `git add -f`. Asking is cheaper than explaining the leak. False when there is
// no repo (nothing to push) and false if git cannot be consulted — the answer degrades to "local".
function hasRemote(ctx) {
  if (!isRepo(ctx)) return false;
  const r = git(ctx, ['remote']);
  if (!r || r.code !== 0) return false;
  return String(r.stdout || '')
    .split('\n')
    .some(function (line) {
      return !!line.trim();
    });
}

// List the files git currently TRACKS (relative to configDir). Used by `keyflip doctor` to
// verify no secret ever slipped into version control. Empty if not a repo.
function tracked(ctx) {
  if (!isRepo(ctx)) return [];
  const r = git(ctx, ['ls-files', '-z']);
  if (!r || r.code !== 0) return [];
  return String(r.stdout || '')
    .split('\0')
    .filter(Boolean);
}

// Auto-version hook for the mutation funnel: ensure the repo, then commit with a label (opts: see commit).
function autoCommit(ctx, label, opts) {
  try {
    if (!isEnabled(ctx)) return false;
    ensureRepo(ctx);
    return commit(ctx, label, opts);
  } catch (e) {
    return false;
  }
}

// Recent history (newest first): [{ ref, subject, date }]. from: the commit to begin at, instead of HEAD.
function log(ctx, n, from) {
  if (!isRepo(ctx)) return [];
  const r = git(ctx, ['log', '--pretty=%h\x01%s\x01%cI', '-n', String(n || 20)].concat(from || []));
  if (!r || r.code !== 0) return [];
  return String(r.stdout || '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(function (line) {
      const p = line.split('\x01');
      return { ref: p[0], subject: p[1] || '', date: p[2] || '' };
    });
}

// The same list for a person or a tool that asked for it: throws when a history is there and cannot be read,
// which log() above (used where history is only a detail) answers with an empty list.
function readLog(ctx, n) {
  const dir = path.join(ctx.configDir, '.git');
  try {
    fs.statSync(dir);
    // git walks up to a parent repository when this one is unreadable and would list THAT history.
    fs.closeSync(fs.openSync(path.join(dir, 'HEAD'), 'r'));
  } catch (e) {
    if (isMissing(e) && !isRepo(ctx)) return [];
    throw unreadable('the change history', dir, e);
  }
  const head = git(ctx, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (head && head.code === 1 && !String(head.stderr || '').trim()) return []; // a repository without a commit yet
  const out = head && head.code === 0 ? log(ctx, n) : [];
  if (!out.length) {
    const why =
      String((head && head.stderr) || '').trim() || (gitAvailable() ? 'git log failed' : 'git is not installed');
    throw unreadable('the change history', dir, { message: why.split('\n')[0] });
  }
  return out;
}

// What going back in the history leaves alone, as pathspecs. The records of what happened (keyflip.log, the ledger, the
// usage and spending lists): they get lines between two entries too, and none may be lost. And what is true of this
// machine whatever the settings are: the time of the last look for a new version, the account a person chose for the
// desktop app and the fleet commands carried out here (going back moves no login and calls no command back). An older
// keyflip versioned the last two: they can still be in the commit that is taken back or read. So can an older .gitignore,
// and files it did not name yet: brought back, the next `git add -A` would version what is private today, and an old
// copy of a login would replace the one in use. The list and all that it names stay as they are now.
const RECORDS = ['logs', '*.log', '*.jsonl', '.update-check.json'];
const NEVER_VERSIONED = GITIGNORE.split('\n')
  .filter((line) => line && line[0] !== '#')
  .map(function (line) {
    // As git reads such a line: one with a slash before its end holds from the top, any other one at every depth.
    const at = line.slice(0, -1).indexOf('/') === -1 ? '**/' + line : line.replace(/^\//, '');
    return ':(exclude,icase,glob)' + at + (line.slice(-1) === '/' ? '**' : '');
  });
const GOES_BACK = ['.', ':(exclude).gitignore'].concat(
  RECORDS.concat('desktop-manual.json', 'fleet-applied.json').map((p) => ':(exclude)' + p),
  NEVER_VERSIONED,
);

// The full id of the commit that `ref` names, '' when this repository has none of that name. A name that begins with a
// dash is never one: git would read it as an option.
function commitId(ctx, ref) {
  if (ref[0] === '-') return '';
  const r = git(ctx, ['rev-parse', '-q', '--verify', ref + '^{commit}']);
  const id = r && r.code === 0 ? String(r.stdout || '').trim() : '';
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id : ''; // SHA-1 or SHA-256
}

// Why git did not do it, for a person. Its own lock file (another git at work, or one that was killed) is said as such:
// it has nothing to do with the files here or with the entry that was asked for.
function failed(r, why) {
  const said = String((r && r.stderr) || '').split('\n')[0];
  const at = /'([^']*index\.lock)'/.exec(said);
  let reason = (why || 'git failed') + (said ? ' (' + said + ')' : '');
  if (at) {
    reason = 'nothing was changed: git cannot lock its index (' + said + '). Another git may be at work: try again';
    if (fs.existsSync(at[1])) reason += '. If no git runs, one that was killed left that file: delete it';
  }
  return { ok: false, reason: reason, detail: r && r.stderr };
}

// Undo the most recent change (a NEW commit that reverses it — history is preserved). `git revert` would refuse as soon
// as a record got one more line, so the tree to go to is put together in an index of its own: HEAD with the files that
// go back as they were before it. Only files that differ between the two are touched, and git refuses when one of them
// was changed since the last entry.
function undo(ctx) {
  if (!isEnabled(ctx)) return { ok: false, reason: 'versioning-disabled' };
  if (!isRepo(ctx)) return { ok: false, reason: 'not-a-repo' };
  moveDeadLocks(ctx);
  // The last change is then not the last entry. The list of private files first, as this keyflip has it: this entry would
  // version what an older one does not name.
  if (missed(ctx) && ensureRepo(ctx)) commit(ctx, 'changes that were not recorded');
  const gap = missed(ctx);
  if (gap) return { ok: false, reason: 'the last change is not in the history: ' + gap.why };
  // Read once: another command may commit meanwhile, and its change is not the one to take back.
  const head = commitId(ctx, 'HEAD');
  const before = head + '~1';
  const count = head && git(ctx, ['rev-list', '--count', head]);
  if (!count || parseInt(String(count.stdout || '0').trim(), 10) < 2) return { ok: false, reason: 'nothing-to-undo' };
  const last = log(ctx, 1, head)[0] || { ref: '', subject: '' };
  // An entry for work that changed none of the files here (commit's `always`), but for keyflip's own records: going past
  // it would take back an older change, which is not the last one.
  // Nor one for files that lay here before it (recordNewlyCovered): taking it back would delete them.
  const body = listed(git(ctx, ['log', '-1', '--format=%b', head]))
    .join('')
    .split('\n');
  if (body.indexOf(AFTER_GAP) !== -1) {
    return {
      ok: false,
      reason:
        'the last entry holds more than one change: keyflip could not write the history for a while before it. ' +
        'To go back: keyflip history, then keyflip restore <ref>',
    };
  }
  const same = git(ctx, ['diff', '--quiet', before, head, '--'].concat(GOES_BACK));
  if ((same && same.code === 0) || body.indexOf(COVERED) !== -1) {
    return {
      ok: false,
      reason:
        'the last change' +
        (last.subject ? ' (' + last.subject.replace(/^keyflip: /, '') + ')' : '') +
        ' left nothing that undo can take back. To go back further: keyflip history, then keyflip restore <ref>',
    };
  }
  const index = path.join(ctx.configDir, '.git', 'keyflip-undo-index');
  let tree = '';
  try {
    for (const args of [['read-tree', head], ['reset', '-q', before, '--'].concat(GOES_BACK), ['write-tree']]) {
      const r = git(ctx, args, undefined, { GIT_INDEX_FILE: index });
      if (!r || r.code !== 0) return failed(r);
      tree = String(r.stdout || '').trim();
    }
  } finally {
    try {
      fs.rmSync(index, { force: true });
    } catch {
      /* the next undo writes it anew */
    }
  }
  git(ctx, ['update-index', '-q', '--refresh']); // a file that was only touched is not a changed one
  const changed = listed(git(ctx, ['diff', '--name-only', '-z', head, tree, '--']));
  const put = keepModes(ctx, changed, () => git(ctx, ['read-tree', '-m', '-u', head, tree]));
  if (!put || put.code !== 0) return failed(put, 'nothing was taken back: a file was changed since the last entry');
  // The new lines of the records go with it: left over, they would be the next entry, and the one a second undo sees.
  // Not those of a private file: one that an older keyflip versioned is still tracked when undo is the first command.
  const records = listed(git(ctx, ['ls-files', '-m', '-z', '--'].concat(RECORDS, NEVER_VERSIONED)));
  if (records.length) git(ctx, ['add', '-u', '--'].concat(records));
  const says = ['-m', 'Revert "' + last.subject + '"', '-m', 'This reverts commit ' + last.ref + '.'];
  const r = git(ctx, IDENT.concat(['commit', '-q'], says));
  if (r && r.code === 0) return { ok: true, detail: r.stderr };
  // No entry, so nothing is taken back either: to where the history ends now, which may no longer be `head`.
  keepModes(ctx, changed, () => git(ctx, ['read-tree', '-m', '-u', tree, 'HEAD']));
  return failed(r);
}

// git writes every file it changes with the mode of a new one. Run `put`, then give each file of `names` the mode it had,
// and one that was not there the mode keyflip gives its files (a script of a skill can still be run).
function keepModes(ctx, names, put) {
  const at = (n) => path.join(ctx.configDir, n);
  const modes = names.map(function (n) {
    try {
      return fs.lstatSync(at(n)).mode & 0o777;
    } catch {
      return null;
    }
  });
  const r = put();
  names.forEach(function (n, i) {
    try {
      const st = fs.lstatSync(at(n));
      const mode = modes[i] === null ? (st.mode & 0o100 ? 0o700 : 0o600) : modes[i];
      if (st.isFile()) fs.chmodSync(at(n), mode);
    } catch {
      /* the entry has none of it */
    }
  });
  return r;
}

// The names git printed with -z.
function listed(r) {
  return String((r && r.stdout) || '')
    .split('\0')
    .filter(Boolean);
}

// The tree with nothing in it, which git knows without it being stored, named the way the repository of `id` does it.
function emptyTree(id) {
  return crypto
    .createHash(id.length === 64 ? 'sha256' : 'sha1')
    .update('tree 0\0')
    .digest('hex');
}

// Restore the tracked files to a past ref (checkout the tree, then commit the result).
function restore(ctx, ref) {
  if (!isEnabled(ctx)) return { ok: false, reason: 'versioning-disabled' };
  if (!isRepo(ctx)) return { ok: false, reason: 'not-a-repo' };
  const id = commitId(ctx, String(ref));
  if (!id) return { ok: false, reason: 'bad-ref', detail: 'the history has no entry ' + String(ref) };
  // The list as this keyflip has it, before anything is staged: the entry made below would version what an older one
  // does not name.
  ensureRepo(ctx);
  // An entry can hold none of the files that go back; git refuses to check nothing out.
  const held = git(ctx, ['diff', '--name-only', '-z', emptyTree(id), id, '--'].concat(GOES_BACK));
  if (!held || held.code !== 0) return { ok: false, reason: 'bad-ref', detail: held && held.stderr };
  if (!listed(held).length) return { ok: true };
  // What was changed since the last entry would be lost for good.
  const add = git(ctx, ['add', '-A']);
  if (add && /index\.lock/.test(String(add.stderr))) return failed(add);
  commit(ctx, 'before restore ' + String(ref));
  // Without what was changed inside another repository (a skill that was cloned here): no entry can hold that, and the
  // checkout below does not touch it.
  const how = ['status', '--porcelain', '-z', '--no-renames', '--ignore-submodules=dirty', '--'];
  const open = git(ctx, how.concat(GOES_BACK));
  const left = listed(open).map((l) => l.slice(3));
  if (!open || open.code !== 0 || left.length) {
    const which = left.slice(0, 3).join(', ') + (left.length > 3 ? ' and ' + (left.length - 3) + ' more' : '');
    const why = String((add && add.code !== 0 && add.stderr) || '').split('\n')[0];
    return {
      ok: false,
      reason: 'unrecorded',
      detail:
        'a change made since the last entry could not be recorded' +
        (which ? ': ' + which : '') +
        (why ? ' (' + why + ')' : ''),
    };
  }
  const co = keepModes(ctx, listed(held), () => git(ctx, ['checkout', id, '--'].concat(GOES_BACK)));
  if (!co || co.code !== 0) return failed(co);
  commit(ctx, 'restore ' + String(ref));
  return { ok: true };
}

// User opt-out / opt-in (a marker file; git history is kept either way).
function disable(ctx) {
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, '.noversion'), '');
    return true;
  } catch (e) {
    return false;
  }
}
function enable(ctx) {
  try {
    fs.rmSync(path.join(ctx.configDir, '.noversion'), { force: true });
  } catch (e) {
    /* ignore */
  }
  return ensureRepo(ctx);
}

export {
  GITIGNORE,
  lockFiles,
  isDead,
  missed,
  gitAvailable,
  isEnabled,
  isRepo,
  ensureRepo,
  commit,
  autoCommit,
  log,
  readLog,
  tracked,
  hasRemote,
  undo,
  restore,
  disable,
  enable,
};
