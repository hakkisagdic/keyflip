// `keyflip conv why <file|commit>`: which conversations wrote a file, or wrote what a commit contains.
//
// The answer comes from recorded facts only: the write store (writeindex.js) says which session wrote which
// path and when, git says which files a commit changed and when. Nothing is guessed from words in a chat.
//
//   file     every session with a recorded write of it.
//   commit   for each file the commit changed, the writes between the previous commit of that file and this one
//            (author times: a rebase keeps them). `confidence` is
//              high   a write in that window, in a checkout of this repository
//              low    only a write after the author time but before the commit time (an amend looks like that),
//                     or a write of the same relative path in a folder git does not know (a removed worktree)
//            Files no session wrote are listed too: a person, a script or an unindexed session changed them.
//
// Read-only. Every path, title and commit subject passes pii.maskPaths and pii.scrub on the way out: the home
// folder reads `~`, another user's home loses its name, e-mails and the like are redacted.
import fs from 'fs';
import path from 'path';
import * as writeindex from './writeindex.js';
import * as convwrites from './convwrites.js';
import * as convindex from './convindex.js';
import * as pii from './pii.js';
import * as _score from './sessionscore.js';
import { run as execRun } from './exec.js';

const MAX_FILES = 200; // files of one commit that are looked up; each one costs a `git log`
const GIT_TIMEOUT_MS = 15 * 1000;

function gitIn(cwd, runner) {
  return function (args) {
    const r = runner('git', ['-C', cwd].concat(args), undefined, { timeoutMs: GIT_TIMEOUT_MS });
    return r && r.code === 0 ? String(r.stdout || '') : null;
  };
}

function epochMs(text) {
  const n = parseInt(String(text || '').trim(), 10);
  return isFinite(n) && n > 0 ? n * 1000 : null;
}

function readCommit(git, target) {
  // A leading dash would be read as an option.
  if (target[0] === '-') return null;
  const sha = (git(['rev-parse', '--verify', '--quiet', target + '^{commit}']) || '').trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return null;
  const head = (git(['log', '-1', '--format=%at%n%ct%n%s', sha]) || '').split('\n');
  // A merge is compared with its first parent: what it brought into the branch.
  const names = git(['log', '-1', '-m', '--first-parent', '--format=', '--name-only', '-z', sha]) || '';
  return {
    sha: sha,
    authorMs: epochMs(head[0]),
    commitMs: epochMs(head[1]),
    subject: head.slice(2).join(' ').trim(),
    files: names
      .split('\0')
      .map(function (f) {
        return f.replace(/^\n+/, '');
      })
      .filter(Boolean),
  };
}

// Every folder this repository is checked out in: an agent often writes in a worktree and commits there, and a
// path through a symlink (/tmp on macOS) differs from the one git prints.
function checkouts(git, cwd) {
  const out = [];
  const add = function (dir) {
    const d = dir && path.resolve(dir);
    if (d && out.indexOf(d) === -1) out.push(d);
  };
  const prefix = (git(['rev-parse', '--show-prefix']) || '').trim();
  add(prefix ? path.resolve(cwd, path.relative(prefix, '.')) : cwd);
  add((git(['rev-parse', '--show-toplevel']) || '').trim());
  (git(['worktree', 'list', '--porcelain']) || '').split('\n').forEach(function (l) {
    if (l.indexOf('worktree ') === 0) add(l.slice('worktree '.length));
  });
  return out;
}

function newGroups() {
  const bySession = new Map();
  return {
    add: function (ev, file, sure) {
      const id = ev.session || 'unknown';
      let g = bySession.get(id);
      if (!g) {
        g = { session: id, sure: false, files: new Map(), writes: 0, subagentWrites: 0, first: null, last: null };
        g.source = null;
        bySession.set(id, g);
      }
      g.sure = g.sure || sure;
      g.files.set(file, (g.files.get(file) || 0) + 1);
      g.writes++;
      if (ev.subagent) g.subagentWrites++;
      else g.source = ev.source || g.source;
      if (ev.ts && (!g.first || ev.ts < g.first)) g.first = ev.ts;
      if (ev.ts && (!g.last || ev.ts > g.last)) g.last = ev.ts;
    },
    list: function () {
      return Array.from(bySession.values()).sort(function (a, b) {
        return (
          Number(b.sure) - Number(a.sure) ||
          b.files.size - a.files.size ||
          String(b.last || '').localeCompare(String(a.last || '')) ||
          a.session.localeCompare(b.session)
        );
      });
    },
  };
}

function commitGroups(ctx, git, cwd, commit) {
  const groups = newGroups();
  const roots = checkouts(git, cwd);
  const rows = writeindex.listPaths(ctx);
  const unexplained = [];
  commit.files.slice(0, MAX_FILES).forEach(function (rel) {
    const known = roots.map(function (r) {
      return path.join(r, rel);
    });
    // A root commit has no parent; then every earlier write counts.
    const prev = epochMs(git(['log', '-1', '--format=%at', commit.sha + '^', '--', ':(top,literal)' + rel]));
    let found = false;
    rows.forEach(function (row) {
      const inRepo = known.indexOf(row.path) !== -1;
      // A bare file name (README.md) in an unknown folder says nothing.
      if (!inRepo && !(rel.indexOf('/') !== -1 && row.path.endsWith('/' + rel))) return;
      writeindex.readEvents(ctx, row.path).forEach(function (ev) {
        const t = Date.parse(ev.ts || '');
        if (!isFinite(t) || (prev !== null && t <= prev)) return;
        // git keeps whole seconds
        const inWindow = t < commit.authorMs + 1000;
        if (!inWindow && t >= commit.commitMs + 1000) return;
        groups.add(ev, rel, inRepo && inWindow);
        found = true;
      });
    });
    if (!found) unexplained.push(rel);
  });
  return { groups: groups.list(), unexplained: unexplained, unchecked: Math.max(0, commit.files.length - MAX_FILES) };
}

// session id -> { title, app } from the conversation index, when there is one.
function titlesOf(ctx, noTools) {
  const out = new Map();
  let cat = null;
  try {
    // Without an index the catalog would parse every transcript just for a title.
    cat = convindex.readMeta(ctx) ? convindex.catalog(ctx, { noTools: noTools }) : null;
  } catch {
    cat = null;
  }
  ((cat && cat.conversations) || []).forEach(function (c) {
    if (c.surface !== 'subagent') out.set(String(c.id).split(':').pop(), c.title || null);
  });
  return out;
}

function why(ctx, target, opts) {
  opts = opts || {};
  const q = String(target == null ? '' : target).trim();
  if (!q) throw new Error('why needs a file or a commit');
  if (!writeindex.status(ctx).exists) throw new Error(convwrites.NO_STORE);
  const cwd = path.resolve(opts.cwd || process.cwd());
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 10));
  const home = ctx.home;
  const mask = function (text) {
    return text == null ? null : pii.scrub(pii.maskPaths(text, home)).text;
  };
  const git = gitIn(cwd, opts.run || ctx.run || execRun);

  // A file of that name wins over a branch or tag of the same name: `conv why docs` in a repo with a docs/ ref.
  const isFile = fs.existsSync(path.resolve(cwd, q));
  const commit = isFile ? null : readCommit(git, q);
  const out = { target: mask(q), kind: commit ? 'commit' : 'file' };
  let groups;
  if (commit) {
    const r = commitGroups(ctx, git, cwd, commit);
    groups = r.groups;
    out.commit = commit.sha;
    out.committedAt = commit.commitMs === null ? null : new Date(commit.commitMs).toISOString();
    out.subject = mask(commit.subject);
    out.files = commit.files.length;
    out.unexplained = r.unexplained.map(mask);
    if (r.unchecked) out.unchecked = r.unchecked;
  } else {
    const r = convwrites.resolvePath(ctx, q, cwd);
    if (r.error) throw new Error(mask(r.error));
    const g = newGroups();
    writeindex.readEvents(ctx, r.row.path).forEach(function (ev) {
      g.add(ev, r.row.path, true);
    });
    groups = g.list();
    out.path = mask(r.row.path);
  }
  const titles = groups.length ? titlesOf(ctx, opts.noTools) : new Map();
  out.total = groups.length;
  out.conversations = groups.slice(0, limit).map(function (g) {
    const row = {
      session: g.session,
      title: mask(titles.get(g.session) || null),
      confidence: g.sure ? 'high' : 'low',
      writes: g.writes,
      subagentWrites: g.subagentWrites,
      firstAt: g.first,
      lastAt: g.last,
    };
    if (commit)
      row.files = Array.from(g.files.keys()).map(function (f) {
        return { path: mask(f), writes: g.files.get(f) };
      });
    if (opts.score) row.efficiency = efficiencyOf(g.source, home);
    return row;
  });
  return out;
}

// null when the session's own transcript is not there (only its sub-agents wrote, or it was deleted).
function efficiencyOf(file, home) {
  try {
    return file && fs.existsSync(file) ? _score.scoreFile(file, home) : null;
  } catch {
    return null;
  }
}

export { why, MAX_FILES };
