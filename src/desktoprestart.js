// P5: Claude Desktop only picks up a new account (or a gateway) when it restarts — an in-place
// switch leaves it on the old login. This restarts it, but ONLY while it is idle: never in the
// middle of a streaming turn, never while a Desktop-hosted Claude Code session is working, and
// always with a notification. A restart that cannot happen now is remembered (one pending record)
// and retried by every autoswitch tick until the app is idle.
//
// The busy/idle decision is an interface — { name, check(ctx) -> { busy, reason } } — so tests (and
// other platforms) inject their own; the default composite reads three local signals:
//   sessions — ~/.claude/sessions/<pid>.json of Desktop-hosted Claude Code sessions (status 'busy'
//              or 'waiting', pid alive) — the strongest signal there is
//   activity — files under the app's agent-session dirs written in the last quietMs
//   cpu      — the app's process tree above cpuBusyPct (a claude.ai chat streams in the renderer)
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { run as _run } from './exec.js';
import { atomicWrite } from './fsutil.js';
import * as _appctl from './platform.js';
import * as _appauth from './appauth.js';
import * as _appsignin from './appsignin.js';
import * as _notify from './notify.js';
import * as _desktopgw from './desktopgw.js';
import * as _config from './config.js';
import * as _log from './log.js';
import * as _lock from './lock.js';
import * as _lockfile from './lockfile.js';
import { ownerLive } from './lockowner.js';
import * as _core from './core.js';
import * as _profiles from './profiles.js';
import { redact } from './redact.js';
import * as _desktopflow from './kfagent/desktopflow.js';
import * as _forceafter from './forceafter.js';
import * as _switchgate from './switchgate.js';
import * as _desktopneed from './desktopneed.js';
import * as _desktophold from './desktophold.js';
import * as _guard from './desktopguard.js';
import * as _usage from './usage.js';
import * as _ledger from './ledger.js';
import * as _claudequit from './claudequit.js';
import * as _journal from './kfagent/journal.js';
import * as _ui from './kfagent/ui.js';
import * as _desktopnotice from './desktopnotice.js';
import * as _desktopresume from './desktopresume.js';
import {
  resumePath,
  cleanSessionIds,
  skippedCount,
  readResume,
  stillWaiting,
  pruneResume,
  writeResumeRecord,
  takeBackResume,
} from './resumerecord.js';
import { stoppedAtLimit } from './limitstopped.js';
import { TASK as RESUME_TASK, noteAfterSwitch } from './resumetask.js';
import { pidAlive } from './pid.js';

const PENDING_FILE = '.desktop-restart.json';
// Held for the moment one process reads and writes the pending record (changePending).
const PENDING_LOCK_FILE = '.lock-desktop-restart';
const PENDING_LOCK_WAIT_MS = 5000;
const DESKTOP_ACCOUNT_CACHE_FILE = '.desktop-account-cache.json';
// `source` on an account action: the desktop app's own quota raised it (autoswitch.js), so `revalidate`
// must not retarget it to the CLI account.
const DESKTOP_QUOTA_SOURCE = 'desktop-quota';
// A person (or an agent through MCP) asked for the desktop app alone to move (`keyflip <acct> --only app`,
// keyflip_switch with surface=app). Same rule as above: it is a promise to move the APP, never to follow
// the CLI, and it always runs through the journaled desktop agent.
const DESKTOP_MANUAL_SOURCE = 'desktop-manual';
function isAppSource(source) {
  return source === DESKTOP_QUOTA_SOURCE || source === DESKTOP_MANUAL_SOURCE;
}
const DEFAULT_QUIET_MS = 60 * 1000;
const DEFAULT_CPU_BUSY_PCT = 20;
// A Desktop that refused to quit (an unsaved-changes dialog, a hung renderer) is not asked again
// every tick: once per this long, and the user is told once.
const QUIT_RETRY_MS = 30 * 60 * 1000;
const EPISODE_NOTIFY_FILE = '.autoswitch-notify.json';
const EPISODE_NOTIFY_COOLDOWN_MS = 60 * 60 * 1000;
// Claude was closed for a switch, and only then it showed that its login could not be saved.
const CLOSED_IN_VAIN = 'closed-in-vain';
const CLOSED_IN_VAIN_MS = 6 * 60 * 60 * 1000;
const EPISODE_NOTIFY_RETENTION_MS = 24 * 60 * 60 * 1000;
// "A background switch cannot be checked on this Mac" stays true until a person acts: said once a day.
const UNCHECKED_NOTIFY_COOLDOWN_MS = EPISODE_NOTIFY_RETENTION_MS;
// A flow whose journal moved this recently belongs to a process that is still working on it.
const FOREIGN_FLOW_FRESH_MS = 2 * 60 * 1000;
const _memoryEpisodeNotifies = new WeakMap();
// While the reason a restart is waiting does not change, the service log gets one line per change and
// then at most one every this long — never the same line every poll.
const DEFERRAL_LOG_REPEAT_MS = 10 * 60 * 1000;
// Kept on disk: the service is a new process every tick. The reason is stored as a hash, because it can name
// the user's sessions and this folder is versioned and backed up.
const DEFERRAL_LOG_FILE = '.desktop-deferral.json';
// The same for the line autoswitch writes about the app's own quota: both can be written in one tick.
const QUOTA_LOG_FILE = '.desktop-deferral-quota.json';
const _deferralLogs = new WeakMap();
function readDeferralLog(ctx, file) {
  if (!ctx.configDir) return (_deferralLogs.get(ctx) || {})[file] || null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ctx.configDir, file), 'utf8'));
    return j && typeof j === 'object' && Number.isFinite(j.at) ? j : null;
  } catch {
    return null; // missing or corrupt: the next line is logged
  }
}
function writeDeferralLog(ctx, file, seen) {
  if (!ctx.configDir) {
    _deferralLogs.set(ctx, Object.assign({}, _deferralLogs.get(ctx), { [file]: seen }));
    return;
  }
  try {
    atomicWrite(path.join(ctx.configDir, file), JSON.stringify(seen) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}
// The two readings that move every tick while the reason stays the same: the seconds and the CPU share that
// activityDetector and cpuDetector put in their text.
function steadyReason(reason) {
  return String(reason)
    .replace(/\bwrote -?\d+s ago\b/g, 'wrote just now')
    .replace(/\bis using \d+% CPU\b/g, 'is using CPU');
}
function deferralLogAllowed(ctx, reason, nowMs, file) {
  if (!ctx || typeof ctx !== 'object') return true;
  file = file || DEFERRAL_LOG_FILE;
  const hash = crypto.createHash('sha256').update(steadyReason(reason), 'utf8').digest('hex');
  const seen = readDeferralLog(ctx, file);
  if (seen && seen.reasonSha256 === hash && nowMs >= seen.at && nowMs - seen.at < DEFERRAL_LOG_REPEAT_MS) return false;
  writeDeferralLog(ctx, file, { reasonSha256: hash, at: nowMs });
  return true;
}
// Is autoswitch's line about the app's own quota (autoswitch.js desktopSurfaceTick) worth writing? One that only
// says that the switch still waits follows the rule above; any other always is.
function quotaLineAllowed(ctx, dk, nowMs) {
  if (dk.state !== 'cooldown' && !dk.pending && !dk.inFlight) return true;
  const why = [dk.state, dk.target, dk.reason || '', dk.inFlight ? 'in progress' : ''].join(' ');
  return deferralLogAllowed(ctx, why, nowMs, QUOTA_LOG_FILE);
}
function exhaustedGraceMinutesOf(ctx, deps) {
  const raw =
    deps && deps.exhaustedGraceMinutes !== undefined
      ? deps.exhaustedGraceMinutes
      : cfg(ctx, 'desktop.exhaustedGraceMinutes', 3);
  return Math.min(60, Math.max(0, typeof raw === 'number' && isFinite(raw) ? Math.round(raw) : 3));
}

// desktop.forceAfterSeconds: how long a switch in the background waits for a working agent, or null (0: as long as the
// other settings say).
function forceAfterOf(ctx) {
  const s = Number(cfg(ctx, 'desktop.forceAfterSeconds', 0));
  return s > 0 ? s : null;
}

// The Claude sessions of the desktop app that run a turn now.
function workingSessions(ctx) {
  return _desktopflow.readDefaultSessions(ctx).filter((s) => _forceafter.inTurn(s) && !isIgnoredBusySession(ctx, s));
}

// Before Claude is closed on a way that has no question of its own. target: the account it is closed for, or null.
// -> null, or why Claude stays open
async function keptOpen(ctx, target) {
  const r = await _forceafter.cut(ctx, null, { target: target || null }, () => workingSessions(ctx));
  return r.again ? _forceafter.KEPT : null;
}

// The gate before the processes of an instance get a signal (instance kill, and launch when it closes other copies).
// A session file does not say which copy of Claude hosts it, so a no keeps every copy open while a session works. It is
// read before the switch gate, which writes down what the quit will cut, and after it, for the gate can wait long.
async function instanceClose(ctx, tool, gate) {
  const kept = async function () {
    const keep = tool === 'claude' ? await keptOpen(ctx, null) : null;
    return keep && { ok: false, reason: keep };
  };
  const no = await kept();
  if (no) return no;
  const g = await gate();
  return (g.ok && (await kept())) || g;
}

// Ends processes of an instance: act() lists the pids and signals them. For Claude that is one piece of work under the
// general lock and behind the guard. The person named the copy, so a turn does not hold it back; their no does.
// -> { ok: true, value: what act returned } or { ok: false, reason }
async function instanceEnd(ctx, tool, act) {
  if (tool !== 'claude') return { ok: true, value: await act() };
  const l = await _lock.acquire(ctx.configDir);
  try {
    const shut = await _guard.guarded(ctx, { cut: true, isRunning: () => true }, async function () {
      const keep = await keptOpen(ctx, null);
      return keep ? { ok: false, reason: keep } : { ok: true, value: await act() };
    });
    return shut.answer === 'go' ? shut.value : { ok: false, reason: shut.reason };
  } finally {
    l.release();
  }
}
function deferredOut(ctx, out, nowMs) {
  const fresh = deferralLogAllowed(ctx, out.reason, nowMs);
  return Object.assign({}, out, { quiet: !fresh, logged: fresh });
}

// ---- which Claude Desktop processes are up (macOS) -------------------------------------------
// The MAIN app only: its own executable, not a `Claude Helper`, not a keyflip instance clone
// (~/.keyflip-instances/claude/<slug>/Claude.app, or anything started with --user-data-dir). Counting
// helpers or clones as "the app is still running" left a quit Desktop closed and retried forever.
function desktopProcesses(ctx, runner) {
  if (ctx.platform !== 'darwin') return { main: [], instances: [] };
  return _appctl.desktopPids(runner || _run, ctx.instancesBase);
}
function testMode() {
  return process.env.KEYFLIP_TEST_CLAUDE;
}

function cfg(ctx, key, dflt) {
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null ? dflt : v;
  } catch (e) {
    return dflt;
  }
}

// ---- detectors -------------------------------------------------------------------------------

const DEFAULT_IGNORE_TASK_NAMES = [RESUME_TASK];
function ignoreTaskNamesOf(ctx, opts) {
  if (opts && Array.isArray(opts.ignoreTaskNames)) return opts.ignoreTaskNames;
  const v = cfg(ctx, 'desktop.ignoreBusyTaskNames', DEFAULT_IGNORE_TASK_NAMES);
  return Array.isArray(v) ? v : DEFAULT_IGNORE_TASK_NAMES;
}
// `hostSessionId` (`local_<uuid>`) is the id Desktop's own session messages accept; `sessionId` in the
// same file is the CLI's id and is never recorded.
function hostSessionIdOf(j) {
  return j && typeof j.hostSessionId === 'string' && j.hostSessionId ? j.hostSessionId : null;
}
// A scheduled task run has `scheduledTaskId` in at least one of its per-account copies under
// <appData>/claude-code-sessions/<account>/<org>/<hostSessionId>.json. `scheduledRunContinued: true`
// means the run went on as normal work, so it still counts as busy. Returns null when no readable copy
// of the record exists, so the caller falls back to the task-name list.
function scheduledRunOf(ctx, hostSessionId, opts) {
  const base = (opts && opts.appDataDir) || (ctx && ctx.appDataDir);
  if (!base || !hostSessionId) return null;
  const root = path.join(base, 'claude-code-sessions');
  let accounts;
  try {
    accounts = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return null;
  }
  let scheduled = false;
  let continued = false;
  let found = false;
  accounts.forEach(function (a) {
    if (!a.isDirectory()) return;
    let orgs;
    try {
      orgs = fs.readdirSync(path.join(root, a.name), { withFileTypes: true });
    } catch (e) {
      return;
    }
    orgs.forEach(function (o) {
      if (!o.isDirectory()) return;
      let j;
      try {
        j = JSON.parse(fs.readFileSync(path.join(root, a.name, o.name, hostSessionId + '.json'), 'utf8'));
      } catch (e) {
        return;
      }
      if (!j || typeof j !== 'object' || Array.isArray(j)) return;
      found = true;
      if (j.scheduledTaskId !== undefined && j.scheduledTaskId !== null && j.scheduledTaskId !== '') scheduled = true;
      if (j.scheduledRunContinued === true) continued = true;
    });
  });
  return found ? { scheduled: scheduled, continued: continued } : null;
}
function isIgnoredBusySession(ctx, j, opts) {
  if (!j || typeof j !== 'object') return false;
  if (!_forceafter.inTurn(j)) return false;
  const id = hostSessionIdOf(j);
  if (id) {
    const run = scheduledRunOf(ctx, id, opts);
    // A copy of the session record decides: a scheduled run that did not continue is not work, and
    // anything else (including a continued run) is. The name list is only the fallback when no copy
    // of the record was found.
    if (run) return run.scheduled && !run.continued;
  }
  const ignore = ignoreTaskNamesOf(ctx, opts).map(function (n) {
    return String(n).trim().toLowerCase();
  });
  const name = typeof j.name === 'string' ? j.name.trim().toLowerCase() : '';
  return !!name && ignore.indexOf(name) !== -1;
}
function sessionsDetector(opts) {
  opts = opts || {};
  const alive = opts.pidAlive || pidAlive;
  return {
    name: 'sessions',
    check: function (ctx) {
      const dir = path.join(opts.claudeHome || ctx.home, '.claude', 'sessions');
      let files = [];
      try {
        files = fs.readdirSync(dir);
      } catch (e) {
        return { busy: false, reason: 'no Claude Code sessions', sessions: [] };
      }
      const busy = [];
      const ids = [];
      let ignored = 0;
      let skipped = 0;
      files.forEach(function (f) {
        if (!/^[0-9]+\.json$/.test(f)) return;
        let j = null;
        try {
          j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        } catch (e) {
          return;
        }
        if (!j || j.entrypoint !== 'claude-desktop' || !j.pid || !alive(j.pid)) return;
        if (!_forceafter.inTurn(j)) return;
        if (isIgnoredBusySession(ctx, j, opts)) {
          ignored++;
          return;
        }
        busy.push((j.name || 'session ' + j.pid) + ' (' + j.status + ')');
        const id = hostSessionIdOf(j);
        if (id) {
          if (ids.indexOf(id) === -1) ids.push(id);
        } else {
          skipped++;
        }
      });
      if (busy.length)
        return {
          busy: true,
          reason: 'Desktop Claude Code session(s) working: ' + busy.slice(0, 3).join(', '),
          sessions: ids,
          skipped: skipped,
        };
      return {
        busy: false,
        reason: 'no Desktop session is working' + (ignored ? ' (' + ignored + ' scheduled task run(s) ignored)' : ''),
        sessions: [],
        skipped: 0,
      };
    },
  };
}

// Newest mtime under `dir`, bounded (depth 4, 4000 entries) so a big tree never stalls a tick.
function newestMtime(dir, depth, budget) {
  let best = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return 0;
  }
  for (let i = 0; i < entries.length && budget.n > 0; i++) {
    budget.n--;
    const p = path.join(dir, entries[i].name);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > best) best = st.mtimeMs;
      if (entries[i].isDirectory() && depth > 0) {
        const sub = newestMtime(p, depth - 1, budget);
        if (sub > best) best = sub;
      }
    } catch (e) {
      /* raced */
    }
  }
  return best;
}
function activityDetector(opts) {
  opts = opts || {};
  return {
    name: 'activity',
    check: function (ctx) {
      if (!ctx.appDataDir) return { busy: false, reason: 'no desktop data dir' };
      const quiet = opts.quietMs !== undefined ? opts.quietMs : DEFAULT_QUIET_MS;
      const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
      const dirs = ['local-agent-mode-sessions', 'claude-code-sessions'].map(function (d) {
        return path.join(ctx.appDataDir, d);
      });
      let newest = 0;
      dirs.forEach(function (d) {
        const m = newestMtime(d, 4, { n: 4000 });
        if (m > newest) newest = m;
      });
      if (newest && now - newest < quiet)
        return { busy: true, reason: 'a Desktop agent session wrote ' + Math.round((now - newest) / 1000) + 's ago' };
      return { busy: false, reason: 'no recent Desktop agent activity' };
    },
  };
}
function cpuDetector(opts) {
  opts = opts || {};
  const runner = opts.run || _run;
  return {
    name: 'cpu',
    check: function (ctx) {
      if (ctx.platform !== 'darwin') return { busy: false, reason: 'cpu check is macOS-only' };
      const r = runner('ps', ['-Axo', '%cpu=,command=']);
      if (!r || r.code !== 0) return { busy: false, reason: 'ps unavailable' };
      let sum = 0;
      String(r.stdout || '')
        .split('\n')
        .forEach(function (l) {
          const m = /^\s*([0-9.]+)\s+(.*)$/.exec(l);
          if (m && /Claude\.app\/Contents\//.test(m[2]) && !/claude-code|\/claude( |$)/.test(m[2]))
            sum += parseFloat(m[1]) || 0;
        });
      const lim = opts.cpuBusyPct !== undefined ? opts.cpuBusyPct : DEFAULT_CPU_BUSY_PCT;
      return sum >= lim
        ? { busy: true, reason: 'Claude Desktop is using ' + Math.round(sum) + '% CPU (a reply is probably streaming)' }
        : { busy: false, reason: 'Claude Desktop CPU ' + Math.round(sum) + '%' };
    },
  };
}
function composite(detectors) {
  return {
    name: 'composite',
    check: function (ctx) {
      const reasons = [];
      for (let i = 0; i < detectors.length; i++) {
        let r;
        try {
          r = detectors[i].check(ctx);
        } catch (e) {
          // A detector that cannot read its signal must not green-light a restart.
          r = { busy: true, reason: detectors[i].name + ' check failed: ' + ((e && e.message) || e) };
        }
        if (r && r.busy)
          return {
            busy: true,
            reason: r.reason,
            by: detectors[i].name,
            sessions: r.sessions || [],
            skipped: r.skipped || 0,
          };
        if (r && r.reason) reasons.push(r.reason);
      }
      return { busy: false, reason: reasons.join('; ') };
    },
  };
}
function defaultDetector(ctx, opts) {
  opts = opts || {};
  return composite([
    sessionsDetector(opts),
    activityDetector({ quietMs: cfg(ctx, 'desktop.idleQuietSeconds', 60) * 1000, nowMs: opts.nowMs }),
    cpuDetector({ run: opts.run, cpuBusyPct: cfg(ctx, 'desktop.cpuBusyPercent', DEFAULT_CPU_BUSY_PCT) }),
  ]);
}

// ---- the pending record ------------------------------------------------------------------------

function pendingPath(ctx) {
  return path.join(ctx.configDir, PENDING_FILE);
}
function readPending(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(pendingPath(ctx), 'utf8'));
    return j && typeof j === 'object' && Array.isArray(j.actions) && j.actions.length ? j : null;
  } catch (e) {
    return null;
  }
}
// The only writer of the pending record. fn(the record as it is now, or null) -> the record to write, null to remove
// it, undefined to leave it. No other process writes in between, so a request made a moment ago is never overwritten or
// removed by one that still looks at the request before it. -> what fn returned
function changePending(ctx, fn) {
  const file = path.join(ctx.configDir, PENDING_LOCK_FILE);
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), token: crypto.randomUUID() });
  const isLive = function (cur) {
    return ownerLive(cur.pid, cur.at);
  };
  const until = Date.now() + PENDING_LOCK_WAIT_MS;
  fs.mkdirSync(ctx.configDir, { recursive: true });
  while (!_lockfile.claimLockFile(file, mine, isLive).acquired) {
    if (Date.now() >= until) throw new Error('another keyflip holds the record of the pending desktop switch');
    _lockfile.pause(10);
  }
  try {
    const next = fn(readPending(ctx));
    if (next) atomicWrite(pendingPath(ctx), JSON.stringify(next, null, 2) + '\n', 0o600);
    else if (next === null) fs.rmSync(pendingPath(ctx), { force: true });
    return next;
  } finally {
    _lockfile.removeLockFile(file, mine);
  }
}
function accountActionOf(rec) {
  return (
    (rec &&
      Array.isArray(rec.actions) &&
      rec.actions.find(function (a) {
        return a.kind === 'account';
      })) ||
    null
  );
}
// Is `a` the very request `b` is? Its time and its target tell: a later request has another time, one that was
// retargeted (revalidate) another target.
function sameRequest(a, b) {
  const x = accountActionOf(a);
  const y = accountActionOf(b);
  return !!a && !!b && a.since === b.since && (x && x.target) === (y && y.target);
}
// Change the request `rec` that this pass works for. A newer one in its place is left as it is. -> the record, or null
function updatePending(ctx, rec, patch) {
  let now = null;
  changePending(ctx, function (live) {
    if (!sameRequest(live, rec)) return undefined;
    now = Object.assign({}, live, patch);
    return now;
  });
  return now;
}
// Remove the request `rec` (left out: the one there is), which was carried out or given up. A newer one in its place
// stays. -> was it removed?
function clearPending(ctx, rec) {
  const live = readPending(ctx);
  if (rec === undefined) rec = live;
  let removed = false;
  if (live && sameRequest(live, rec))
    removed =
      changePending(ctx, function (cur) {
        return sameRequest(cur, rec) ? null : undefined;
      }) === null;
  else if (live && rec) _log.log('desktop: a newer request stays: ' + _journal.sanitizeText(describe(live), ctx.home));
  // The switch that was asked for is done or given up: what its flows knew about the agents is over.
  if (!readPending(ctx)) {
    const open = _journal.listOpen(ctx)[0];
    _forceafter.sweep(ctx, open ? open.id : null);
  }
  return removed;
}
// `keyflip agent abort` ended a flow to `target`: drop the request behind it, asked before `beforeMs`.
// -> the target of a request that stays, or null
function dropAborted(ctx, target, beforeMs) {
  const rec = readPending(ctx);
  const a = accountActionOf(rec);
  if (a && a.target === target && !(rec.since > beforeMs)) clearPending(ctx, rec);
  const left = accountActionOf(readPending(ctx));
  return left ? left.target : null;
}
// A request raised below 100% whose account has since reached 100% gets the exhausted grace too: mark its
// account action, keeping `since` and the rest of the record (FAB-4800). -> true when the record changed.
function markPendingExhausted(ctx, target) {
  const changed = changePending(ctx, function (rec) {
    const a = accountActionOf(rec);
    if (!a || a.target !== target || a.exhausted) return undefined;
    return Object.assign({}, rec, {
      actions: rec.actions.map(function (x) {
        return x === a ? Object.assign({}, a, { exhausted: true }) : x;
      }),
    });
  });
  return !!changed;
}

// ---- Desktop sessions interrupted by a restart (resumerecord.js) --------------------------------
function interruptedSessionIds(d) {
  const list = d && Array.isArray(d.sessions) ? d.sessions : [];
  return cleanSessionIds(
    list.map(function (s) {
      return typeof s === 'string' ? s : s && s.hostSessionId;
    }),
  );
}
// A detector's answer as the list of sessions desktopguard.turnsNow reads. A busy verdict with no id must still count as
// busy; otherwise Desktop restarts under it. Those entries carry no id, so they are counted as skipped.
function detectedSessions(d) {
  if (!d || !d.busy) return [];
  const working = function (id) {
    return { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: id, pid: process.pid };
  };
  const list = interruptedSessionIds(d).map(working);
  for (let i = 0; i < skippedCount(d); i++) list.push(working());
  return list.length ? list : [working()];
}
// Read + optional ack in one place, so the CLI can never print and ack from different snapshots.
// -> { damaged } | { switching, sessions, at?, from?, to? }. `switching` is true while a restart or a
// journaled desktop switch is under way: there is nothing to resume until it settles.
function resumePending(ctx, opts) {
  opts = opts || {};
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const acks = cleanSessionIds(opts.ack);
  const switching = !!readPending(ctx) || _journal.listOpen(ctx).length > 0;
  const got = readResume(ctx, { nowMs: now });
  if (got.damaged) return { damaged: true };
  let rec = got.record;
  if (rec) rec.sessions = stillWaiting(ctx, rec);
  if (rec && acks.length) {
    const keep = rec.sessions.filter(function (id) {
      return acks.indexOf(id) === -1;
    });
    if (!keep.length) {
      try {
        fs.unlinkSync(resumePath(ctx));
      } catch (e) {
        if (!e || e.code !== 'ENOENT')
          return {
            error: 'could not remove the acknowledged resume record: ' + ((e && e.message) || e),
          };
      }
      rec = null;
    } else {
      const next = Object.assign({}, rec, { sessions: keep });
      try {
        atomicWrite(resumePath(ctx), JSON.stringify(next, null, 2) + '\n', 0o600);
        rec = next;
      } catch (e) {
        // The task must see this as a failure, or it sends the same message again every few minutes
        // while believing the ack was recorded.
        return {
          error: 'could not record the resume ack: ' + ((e && e.message) || e),
        };
      }
    }
  }
  if (switching)
    return {
      switching: true,
      sessions: [],
      skipped: rec ? rec.skipped : 0,
      at: rec ? rec.at : null,
      from: rec ? rec.from : null,
      to: rec ? rec.to : null,
    };
  if (!rec) return { switching: false, sessions: [], skipped: 0 };
  return {
    switching: false,
    at: rec.at,
    from: rec.from,
    to: rec.to,
    sessions: rec.sessions,
    skipped: rec.skipped,
  };
}

const SEVERAL = 'several-accounts';
const NOT_SAVED = 'not-saved';
const CANNOT_TELL = 'cannot-tell';

// The login a switch is about to replace. Only a full read names its account: with det.reason set, det.org is
// the allowlist's guess and can be another account's. opts.allowKeychainPrompt (a switch a person started in the
// foreground) lets a read that lacks the Keychain key ask for it; opts.keyMemo keeps that key for the operation.
// -> { known: true, profile: name|null } (null: a login keyflip has not saved, or a signed-out app)
//  | { known: false, why } (why 'several-accounts': it was read, but more than one saved account fits it)
function outgoingLogin(ctx, opts) {
  opts = opts || {};
  let det = null;
  try {
    det = _appauth.detectAppAccount(ctx);
    if (det && det.reason === 'keychain-locked' && opts.allowKeychainPrompt === true)
      det = _appauth.detectAppAccount(
        Object.assign({}, ctx, { allowKeychainPrompt: true, safeStorageMemo: opts.keyMemo }),
      );
  } catch {
    det = null;
  }
  if (det && det.org && !det.reason) {
    const owner = _appauth.ownerOfLogin(ctx, det);
    return owner === null ? { known: false, why: SEVERAL } : { known: true, profile: owner || null };
  }
  if (!_appauth.mayHoldLogin(ctx)) return { known: true, profile: null };
  if (det && (det.reason === 'keychain-locked' || det.reason === 'no-desktop-config') && keyless(ctx, opts)) {
    const told = toldWithoutKey(ctx);
    return told.account ? { known: true, profile: told.account } : { known: false, why: CANNOT_TELL, detail: told.why };
  }
  return { known: false, why: (det && det.reason) || 'unreadable' };
}

// desktop.switchWithoutKeychain: a background pass on a Mac that may not ask for the Keychain key goes by the signs it can
// read without it, and only when they all name the same saved account (appsignin.certainAccount). A switch that a person
// makes asks for the key as before.
function keyless(ctx, deps) {
  return (
    ctx.platform === 'darwin' &&
    !(deps && deps.allowKeychainPrompt === true) &&
    cfg(ctx, 'desktop.switchWithoutKeychain', false) === true &&
    !_appauth.canReadSafeStorage(ctx)
  );
}
function toldWithoutKey(ctx) {
  try {
    return _appsignin.certainAccount(ctx);
  } catch {
    return { why: 'its files could not be read' };
  }
}

// Why the login a switch would replace stops it, or null. opts.allowKeychainPrompt marks a switch a person makes: they
// may leave a login keyflip has not saved; a background switch never takes the only copy of one away.
function stopFor(ctx, out, opts) {
  if (!out.known) return out.detail ? out.why + ': ' + out.detail : out.why;
  return !out.profile && opts.allowKeychainPrompt !== true && _appauth.mayHoldLogin(ctx) ? NOT_SAVED : null;
}

// Why a switch did not happen, and what the person can do about it.
function unsavedReason(ctx, target, why, opts) {
  if (why === NOT_SAVED)
    return (
      'the desktop app is signed in to an account that keyflip has not saved, so the app was not switched. To keep ' +
      'that login, save it with `keyflip add <new name> --app`; to switch without it, run `keyflip ' +
      target +
      ' --only app`'
    );
  if (why === SEVERAL)
    return (
      "the desktop app's current login fits several saved accounts of one organization, so it could not be saved " +
      'first and the app was not switched. To keep it, save it with `keyflip add <account> --app`; then sign out in ' +
      'Claude and try again'
    );
  if (why.indexOf(CANNOT_TELL) === 0) return cannotTell(target, why.slice(CANNOT_TELL.length + 2));
  let hint =
    'Open Claude and let it finish signing in, then try again; if that login need not be kept, sign out in Claude first';
  if (why === 'keychain-locked') {
    if (ctx.platform !== 'darwin') hint = 'Unlock the system keyring and try again';
    else if (opts && opts.allowKeychainPrompt === true)
      hint = 'Run it again and allow the Keychain prompt for "Claude Safe Storage"';
    else hint = 'Run `keyflip ' + target + ' --only app` in a terminal and allow the Keychain prompt';
  }
  return (
    "the desktop app's current login could not be identified (" +
    why +
    '), so it could not be saved first and the app was not switched. ' +
    hint
  );
}

// What an `account` action gets from the caller's deps. No consent unless the caller says so.
function applyOptsOf(deps) {
  return { allowKeychainPrompt: deps.allowKeychainPrompt === true, keyMemo: deps.keyMemo || {}, onAside: deps.onAside };
}

// Save the login the app holds to `name` before a switch replaces it. -> null, or the answer of a switch that must stop:
// the login would be lost. Without a session cookie there is none to lose, and neither is there in the files of two
// accounts that a failed switch left: the switch puts them right. A sign-in older than the saved one stays out: the
// person may have put that one back since (`keyflip restore-capture`).
function keepLogin(ctx, name) {
  if (_appauth.liveSignInIsOlder(ctx, name) === true) return null;
  let kept = null;
  try {
    kept = _appauth.snapshotToProfile(ctx, name, { preserve: true });
  } catch (e) {
    kept = { reason: (e && e.code) || 'error' };
  }
  // Saved without its cookie (a first capture) it is not kept: the cookie is the login.
  if ((kept && ((kept.ok && kept.cookies === 'ok') || kept.unfinished)) || !_appauth.mayHoldLogin(ctx)) return null;
  return {
    ok: false,
    outgoingUnsaved: true,
    reason:
      "the desktop app's current login could not be saved to '" +
      name +
      "' (" +
      ((kept && kept.reason) || (kept && kept.ok ? 'its session cookie could not be read' : 'error')) +
      '), so the app was not switched',
  };
}

// The copies that this run made of logins it replaced and no account has. Whoever answers for the run reads them here
// (cli.jsonOut), so no caller in between can forget one. cli.main() empties it.
const asidesOfRun = [];

// Run put() (it writes the login of `target`) where no saved account is known to own the login the app holds: that one is
// copied aside first, and put() does not run when it cannot be. The copy stays, also when the switch fails.
// -> put()'s answer, with { aside: folder } when the app does not hold that login any more (it was replaced, or put()
// stopped halfway) and no account has the same sign-in. opts.instanceUserDataDir: the login of that clone.
function withAside(ctx, target, put, opts) {
  if (_appauth.savedLoginProblem(ctx, target)) return put(); // it writes nothing then, and says why
  const left = _appauth.setAside(ctx, opts);
  const clone = !!(opts && opts.instanceUserDataDir);
  if (left.failed)
    return {
      ok: false,
      outgoingUnsaved: true,
      reason:
        (clone ? 'the login this clone has' : "the desktop app's current login") +
        ' is saved under no account and could not be copied aside (' +
        left.failed +
        '), so the ' +
        (clone ? 'clone' : 'app') +
        ' was not switched',
    };
  if (!left.dir || left.saved) return put();
  let r;
  try {
    r = put();
  } catch (e) {
    r = { ok: false, half: true, reason: (e && e.message) || String(e) }; // nobody knows how far it came
  }
  const where = clone ? 'the clone' : 'the app';
  const what = r.ok
    ? 'that ' + target + ' replaced in ' + where
    : where + ' had before a switch to ' + target + ' failed';
  _log.log('desktop: the login ' + what + ' is saved under no account; copy: ' + left.dir);
  if (!r.ok && !r.half) return r;
  if (!asidesOfRun.includes(left.dir)) asidesOfRun.push(left.dir);
  return Object.assign(r, { aside: left.dir });
}

// What a reason says of such copies.
function keptNote(dirs) {
  const all = [...new Set(dirs)];
  return all.length
    ? '; the login that was there was saved to no account, a copy of it is in ' + all.join(' and ')
    : '';
}

// What a person is told about it.
function asideText(dir, opts) {
  if (opts && opts.instanceUserDataDir)
    return 'the login this clone had was saved to no account. A copy of it is in ' + dir;
  return (
    'the login the app had was saved to no account. A copy of it is in ' +
    dir +
    '. To keep such a login as an account, run `keyflip add <new name> --app` before you switch'
  );
}

// Another login is in the app (r: the answer of the write): the one that could not be saved is not there any more, so an
// automatic switch may close Claude again. -> r
function loginPut(ctx, r) {
  const map = r.ok ? readEpisodeNotifies(ctx) : {};
  if (map[CLOSED_IN_VAIN] !== undefined) {
    delete map[CLOSED_IN_VAIN];
    writeEpisodeNotifies(ctx, map);
  }
  return r;
}

// What a restart is FOR. Only `account` restarts exist: Claude Desktop never uses a gateway.
//   account -> the desktop login of profile `target`. The outgoing login is saved first; when that cannot be
//   done nothing is written ({ ok: false, outgoingUnsaved: true }). opts.rollback puts back the login a
//   failed switch replaced: that switch saved the outgoing one, so an unidentified login does not stop it. A person may
//   have signed in since, so what cannot be saved to its account is copied aside there too.
//   opts.leaveUnknown (the menu, where a person picks): it does not stop it either. A login that goes on without an
//   account of its own is copied aside first; the answer has the folder ({ ok: true, aside }) and opts.onAside gets it.
const KINDS = {
  account: function (ctx, target, opts) {
    opts = opts || {};
    // Nothing to restore -> touch nothing (not even the outgoing login's token cache).
    if (!_appauth.hasProfile(ctx, target)) return { ok: false, reason: 'no saved desktop login for this profile' };
    const out = outgoingLogin(ctx, opts);
    const why = opts.rollback ? null : stopFor(ctx, out, opts);
    // The switch that did this was cut off before it could write that down. It had saved the login before already.
    if (why && _appsignin.isPut(ctx, target)) return loginPut(ctx, _appauth.applyFromProfile(ctx, target));
    if (why && !opts.leaveUnknown)
      return { ok: false, outgoingUnsaved: true, reason: unsavedReason(ctx, target, why, opts) };
    // The login of the target itself too: the person may have signed in to it by hand after a switch that failed (the
    // cookie is only on disk now that the app is closed), or the app renewed the one it has.
    if (out.known && out.profile) {
      const lost = keepLogin(ctx, out.profile);
      if (!lost) return loginPut(ctx, _appauth.applyFromProfile(ctx, target));
      if (!opts.rollback) return lost;
    }
    const put = loginPut(
      ctx,
      withAside(ctx, target, () => _appauth.applyFromProfile(ctx, target)),
    );
    if (put.aside && typeof opts.onAside === 'function') opts.onAside(put.aside);
    return put;
  },
};

// Asked while the app is still open, so a switch that cannot save the outgoing login, or has no usable one to put in its
// place, never closes it.
// -> the reason, or null when the switch may go on.
function outgoingBlock(ctx, rec, kinds, applyOpts, now) {
  if (kinds.account !== KINDS.account) return null; // an injected apply has its own rules
  const a = rec.actions.find(function (x) {
    return x.kind === 'account';
  });
  if (!a || !_appauth.hasProfile(ctx, a.target)) return null;
  const problem = _appauth.savedLoginProblem(ctx, a.target);
  if (problem) return problem;
  const why = stopFor(ctx, outgoingLogin(ctx, applyOpts), applyOpts);
  if (why && _appsignin.isPut(ctx, a.target)) return null;
  if (why) return unsavedReason(ctx, a.target, why, applyOpts);
  // Only a closed Claude shows whether its login can be saved. When it could not, an automatic switch does not close it
  // again and again for the same answer.
  const last = _desktophold.isAutomatic(a) ? readEpisodeNotifies(ctx)[CLOSED_IN_VAIN] : undefined;
  return last !== undefined && now >= last && now - last < CLOSED_IN_VAIN_MS
    ? "the desktop app's current login could not be saved when Claude was closed for a switch, so Claude is not closed " +
        'for one again within ' +
        CLOSED_IN_VAIN_MS / 3600000 +
        ' hours. To switch now, run `keyflip ' +
        a.target +
        ' --only app`'
    : null;
}

// Drop a request whose outgoing login cannot be saved and say why: the keyflip log, the ledger and, for a switch
// nobody is waiting for at a terminal, one notification per target and episode. closed: Claude was closed for it.
async function refuseUnsaved(ctx, rec, reason, notify, applyOpts, now, closed) {
  const a = accountActionOf(rec);
  const target = (a && a.target) || '';
  if (closed) {
    const map = readEpisodeNotifies(ctx);
    map[CLOSED_IN_VAIN] = now;
    writeEpisodeNotifies(ctx, map, now);
  }
  clearPending(ctx, rec);
  _log.log('desktop: not switched to ' + target + ': ' + reason);
  _ledger.append(ctx, {
    kind: 'switch.fail',
    tool: 'claude-desktop',
    surface: 'desktop',
    account: target,
    owner: 'keyflip:' + ((a && a.reason) || 'manual'),
    result: 'refused',
    reason: reason,
  });
  if (!applyOpts.allowKeychainPrompt)
    await notifyOncePerEpisode(
      ctx,
      'outgoing-unsaved:' + target,
      function () {
        return notify('desktop-restart', 'Claude Desktop was not switched to ' + target + ': ' + reason + '.');
      },
      { nowMs: now },
    );
  return { state: 'apply-failed', reason: reason };
}
function groupOf(kind) {
  return kind;
}
const ORDER = { account: 1 };
function describeAction(a) {
  if (a.kind === 'account') return 'switch to ' + (a.email || a.target);
  return a.kind;
}
function describe(rec) {
  return rec.actions.map(describeAction).join(' and ');
}

function isGatewayAction(a) {
  return !!(a && typeof a.kind === 'string' && /^gateway-/.test(a.kind));
}

// Drop any legacy `gateway-*` actions from `.desktop-restart.json` while keeping `account` actions.
function dropGatewayActions(ctx) {
  if (!ctx || !ctx.configDir || !readPending(ctx)) return { dropped: false, removed: [], kept: 0 };
  const out = { dropped: false, removed: [], kept: 0 };
  changePending(ctx, function (rec) {
    if (!rec) return undefined;
    const keep = rec.actions.filter(function (a) {
      return !isGatewayAction(a);
    });
    out.kept = keep.length;
    if (keep.length === rec.actions.length) return undefined;
    out.dropped = true;
    out.removed = rec.actions.filter(isGatewayAction).map(function (a) {
      return a.kind;
    });
    return keep.length ? Object.assign({}, rec, { actions: keep }) : null;
  });
  return out;
}

// §8.3 one-time migration: if `.desktop-restart.json` contains a legacy `gateway-off` or
// `gateway-on` action, drop the gateway action immediately (keeping any `account` action),
// and run `desktopgw.restore(ctx)` only when Claude Desktop is not running.
function migratePendingGateway(ctx, opts) {
  opts = opts || {};
  if (!ctx || !ctx.configDir) return { migrated: false, removed: [], kept: 0 };
  const rec = readPending(ctx);
  if (!rec) return { migrated: false, removed: [], kept: 0 };
  const gwActions = rec.actions.filter(isGatewayAction);
  if (!gwActions.length) return { migrated: false, removed: [], kept: rec.actions.length };
  const dropped = dropGatewayActions(ctx);
  const runner = opts.run || ctx.run;
  const isRunningFn =
    typeof opts.isRunning === 'function'
      ? opts.isRunning
      : typeof opts.isDesktopRunning === 'function'
        ? opts.isDesktopRunning
        : null;
  const deskRunning = isRunningFn
    ? !!isRunningFn()
    : process.env.KEYFLIP_TEST_OFFLINE === '1' && !runner
      ? false
      : isMainAppRunning(ctx, runner);
  const hasOff = gwActions.some(function (a) {
    return a.kind === 'gateway-off';
  });
  const kindLabel = hasOff ? 'gateway-off' : gwActions[0].kind;
  if (deskRunning) {
    _log.log('migrated pending ' + kindLabel + ': deferred Desktop first-party config restore (Desktop is running)');
    return {
      migrated: true,
      restored: false,
      deferred: true,
      removed: dropped.removed,
      kept: dropped.kept,
    };
  }
  let restored = false;
  try {
    const r = _desktopgw.restore(ctx);
    restored = !!(r && r.restored);
  } catch {
    restored = false;
  }
  _log.log('migrated pending ' + kindLabel + ': restored Desktop first-party config');
  return {
    migrated: true,
    restored: restored,
    deferred: false,
    removed: dropped.removed,
    kept: dropped.kept,
  };
}

function isMainAppRunning(ctx, runner) {
  if (testMode()) return _appctl.isDesktopAppRunning(ctx.platform);
  if (ctx.platform !== 'darwin') return _appctl.isDesktopAppRunning(ctx.platform);
  const p = desktopProcesses(ctx, runner);
  return p ? p.main.length > 0 : true;
}

async function defaultNotify(ctx, event, message, opts) {
  opts = opts || {};
  const cleanMessage = redact(String(message == null ? '' : message));
  let r = null;
  try {
    r = await _notify.send(ctx, event, { message: cleanMessage }, { force: true, run: opts.run });
  } catch {
    r = null;
  }
  // No second path: a banner only ever comes from notify.send, which honours the desktop setting.
  return r;
}

function episodeNotifyPath(ctx) {
  return path.join(ctx.configDir, EPISODE_NOTIFY_FILE);
}

function readEpisodeNotifies(ctx) {
  const map = Object.create(null);
  if (!ctx || !ctx.configDir) {
    return ctx && typeof ctx === 'object' ? _memoryEpisodeNotifies.get(ctx) || map : map;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(episodeNotifyPath(ctx), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      Object.keys(raw).forEach(function (k) {
        if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) map[k] = raw[k];
      });
    }
  } catch {
    /* missing or corrupt map starts empty */
  }
  return map;
}

function writeEpisodeNotifies(ctx, map, nowMs) {
  const clean = Object.create(null);
  Object.keys(map).forEach(function (k) {
    const v = map[k];
    if (
      typeof v === 'number' &&
      Number.isFinite(v) &&
      (nowMs === undefined || nowMs - v < EPISODE_NOTIFY_RETENTION_MS)
    ) {
      clean[k] = v;
    }
  });
  if (!ctx || !ctx.configDir) {
    if (ctx && typeof ctx === 'object') _memoryEpisodeNotifies.set(ctx, clean);
    return;
  }
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true });
    atomicWrite(episodeNotifyPath(ctx), JSON.stringify(clean, null, 2) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}

async function notifyOncePerEpisode(ctx, episodeKey, sendFn, opts) {
  opts = opts || {};
  const key = String(episodeKey || '').trim();
  if (!key || typeof sendFn !== 'function') return { sent: false, throttled: false };
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const cooldownMs =
    typeof opts.cooldownMs === 'number' && Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
      ? opts.cooldownMs
      : EPISODE_NOTIFY_COOLDOWN_MS;
  const map = readEpisodeNotifies(ctx);
  const lastAt = map[key];
  if (typeof lastAt === 'number' && Number.isFinite(lastAt) && nowMs >= lastAt && nowMs - lastAt < cooldownMs) {
    return { sent: false, throttled: true, lastAt: lastAt };
  }
  let res;
  try {
    res = await sendFn();
  } catch (e) {
    return { sent: false, throttled: false, error: (e && e.message) || String(e) };
  }
  if (res && typeof res === 'object' && (res.ok === false || res.sent === false)) {
    return { sent: false, throttled: false, result: res };
  }
  map[key] = nowMs;
  writeEpisodeNotifies(ctx, map, nowMs);
  return { sent: true, throttled: false, result: res };
}

function formatQuitFailedOwnerNotice(target, reason, detail) {
  const safeTarget = _journal
    .sanitizeText(String(target || 'target'), null)
    .replace(/\s+/g, ' ')
    .trim();
  const base = String((detail && detail.message) || reason || 'Claude Desktop did not quit')
    .replace(/\s*\[method=[^\]]*\]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const shortReason = _journal.sanitizeText(base, null).slice(0, 180);
  return (
    'Desktop switch to ' +
    safeTarget +
    ' failed (' +
    shortReason +
    ') — quit Claude Desktop by hand (Cmd+Q) so keyflip can apply it.'
  );
}

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

// Record that Claude Desktop must restart for `action` ({ kind: 'account', target, email?, reason }).
// Gateway restart kinds do not exist and are rejected.
function request(ctx, action, opts) {
  if (!action || !Object.prototype.hasOwnProperty.call(KINDS, action.kind)) {
    throw new Error("unsupported desktop restart kind: '" + ((action && action.kind) || '') + "'");
  }
  opts = opts || {};
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const entry = Object.assign({}, action);
  if (entry.source !== undefined && !isAppSource(entry.source)) delete entry.source;
  const byPerson = !_desktophold.isAutomatic(entry);
  let result = null;
  changePending(ctx, function (prev) {
    const asked = accountActionOf(prev);
    // What a person asked for waits its turn: an automatic request does not take its place. One that follows the CLI
    // goes where the CLI went (revalidate).
    if (asked && !byPerson && !_desktophold.isAutomatic(asked)) {
      result = prev;
      return undefined;
    }
    const actions = (prev ? prev.actions : []).filter(function (a) {
      return !isGatewayAction(a) && groupOf(a.kind) !== groupOf(entry.kind);
    });
    actions.push(entry);
    actions.sort(function (a, b) {
      return (ORDER[groupOf(a.kind)] || 9) - (ORDER[groupOf(b.kind)] || 9);
    });
    // The service repeats its request every tick; a person who asks again makes a new one.
    const same = !byPerson && prev && JSON.stringify(prev.actions) === JSON.stringify(actions);
    result = { actions: actions, since: same ? prev.since : now, notified: same ? !!prev.notified : false };
    return result;
  });
  return result;
}

// Try the pending restart now. deps (all injectable): detector, isRunning, quit, open, notify,
// waitMs, pollMs, kinds, enabled. -> { state: 'none'|'disabled'|'applied'|'deferred'|'quit-failed'|
// 'apply-failed'|'restarted', reason?, pending? }
// The CLI account right now (the account Desktop is meant to follow), by its token. null = unknown.
function currentCliAccount(ctx) {
  try {
    const a = _core.listProfiles(ctx).find(function (e) {
      return e.active;
    });
    return a ? a.name : null;
  } catch (e) {
    return null;
  }
}
function desktopAccountCachePath(ctx) {
  return path.join(ctx.configDir, DESKTOP_ACCOUNT_CACHE_FILE);
}
function resolveCacheAt(ctx, opts) {
  if (opts && typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs)) return opts.nowMs;
  if (ctx && typeof ctx.nowMs === 'number' && Number.isFinite(ctx.nowMs)) return ctx.nowMs;
  return Date.now();
}
function writeDesktopAccountCache(ctx, account, opts) {
  if (!ctx || !ctx.configDir || typeof account !== 'string' || !account.trim()) return;
  const at = resolveCacheAt(ctx, opts);
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true });
    atomicWrite(desktopAccountCachePath(ctx), JSON.stringify({ account: account.trim(), at: at }) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}
function writeDesktopAccountUnknown(ctx, opts) {
  if (!ctx || !ctx.configDir) return;
  const at = resolveCacheAt(ctx, opts);
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true });
    atomicWrite(
      desktopAccountCachePath(ctx),
      JSON.stringify({ account: null, unknown: true, since: at, at: at }) + '\n',
      0o600,
    );
  } catch {
    /* best effort */
  }
}
function readDesktopAccountCache(ctx) {
  if (!ctx || !ctx.configDir) return null;
  try {
    const j = JSON.parse(fs.readFileSync(desktopAccountCachePath(ctx), 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const at =
      typeof j.at === 'number' && Number.isFinite(j.at) && j.at >= 0
        ? j.at
        : typeof j.since === 'number' && Number.isFinite(j.since) && j.since >= 0
          ? j.since
          : null;
    if (at === null) return null;
    if (j.unknown === true) {
      if (j.account !== null && j.account !== undefined) return null;
      return { account: null, unknown: true, since: at, at: at };
    }
    if (j.unknown !== undefined && j.unknown !== false) return null;
    if (typeof j.account !== 'string' || !j.account.trim()) return null;
    return { account: j.account.trim(), at: at };
  } catch {
    return null;
  }
}
// Cache what a live read proved and return whose login it is (see ownerOfLogin: '' = not saved, null = not named). A
// full read of a login keyflip has not saved, and an app that holds no login, end the account cached before: it is
// written as unknown. A partial read (det.reason) of an app that may be signed in only guesses the org, and a login
// that several saved accounts could own names none: they prove nothing and the cache stays.
function cacheLiveRead(ctx, det) {
  if (det && det.org && !det.reason) {
    const profile = _appauth.ownerOfLogin(ctx, det);
    if (profile) writeDesktopAccountCache(ctx, profile);
    else if (profile === '') writeDesktopAccountUnknown(ctx);
    return profile;
  }
  if (ctx.appDataDir && fs.existsSync(ctx.appDataDir) && !_appauth.mayHoldLogin(ctx)) writeDesktopAccountUnknown(ctx);
  return null;
}
// The saved profile the desktop app is signed into right now (may read the app's token cache), or null when a
// full read did not name it. Cached: see cacheLiveRead.
function desktopAccountNow(ctx) {
  try {
    const det = _appauth.detectAppAccount(ctx);
    return cacheLiveRead(ctx, det) || cacheTold(ctx, det) || null;
  } catch (e) {
    return null;
  }
}
// The same without the Keychain key, where that is switched on and certain; or null.
function cacheTold(ctx, det) {
  if (!det || det.reason !== 'keychain-locked' || !keyless(ctx)) return null;
  const told = toldWithoutKey(ctx).account || null;
  if (told) writeDesktopAccountCache(ctx, told);
  return told;
}
// Can this pass tell which account the app is on? On macOS that takes the Keychain, which only a switch a
// person started may ask for (deps.allowKeychainPrompt, set by switchViaAgent) or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.
function canCheckDesktop(ctx, deps) {
  return (
    !!(deps && deps.allowKeychainPrompt === true) ||
    _appauth.canReadSafeStorage(ctx) ||
    (keyless(ctx, deps) && !!toldWithoutKey(ctx).account)
  );
}
// Nothing was changed because it is not certain which account the app is on.
function cannotTell(target, why) {
  return (
    'keyflip could not tell for certain which account the desktop app is on' +
    (why ? ' (' + why + ')' : '') +
    ', so nothing was saved and the app was not switched. To switch it by hand: keyflip ' +
    target +
    ' --only app'
  );
}
function uncheckedReason(ctx, target, deps) {
  if (keyless(ctx, deps)) return cannotTell(target, toldWithoutKey(ctx).why);
  return (
    'keyflip may not check on this Mac which account the app is on without the Keychain. Run `keyflip ' +
    target +
    ' --only app` in a terminal and allow the Keychain prompt'
  );
}
// The automatic switch of the app's own quota is off as long as its account cannot be read: said at most once a
// day, by the service, to someone it could have switched. -> { sent }
function notifyAutoOff(ctx, notify, nowMs, opts) {
  const message = keyless(ctx)
    ? 'The Claude desktop app: ' + cannotTell('<account>', toldWithoutKey(ctx).why)
    : 'The Claude desktop app is not switched automatically: on this Mac keyflip may not check which account it is on ' +
      'without the Keychain. Switch it by hand: keyflip <account> --only app';
  return notifyOncePerEpisode(
    ctx,
    'desktop-unchecked',
    function () {
      return typeof notify === 'function'
        ? notify('desktop-restart', message)
        : defaultNotify(ctx, 'desktop-restart', message, { run: opts && opts.run });
    },
    { nowMs: nowMs, cooldownMs: UNCHECKED_NOTIFY_COOLDOWN_MS },
  );
}
// The same after Claude was opened for a switch that has no Keychain key: its log says which account it uses only once
// its window is up, so that is waited for. deps null: no wait.
const TOLD_STEPS = 60;
async function detectOnceTold(ctx, deps) {
  const steps = !deps
    ? 1
    : deps.toldPolls !== undefined
      ? deps.toldPolls
      : process.env.KEYFLIP_TEST_CLAUDE
        ? 1
        : TOLD_STEPS;
  for (let i = 1; ; i++) {
    const r = detectDesktopLive(ctx);
    if ((r && !r.fallback) || i >= steps) return r;
    await new Promise((resolve) => setTimeout(resolve, deps.toldPollMs !== undefined ? deps.toldPollMs : 1000));
  }
}
// Live detection for desktopflow: status/token path first; allowlist fallback is marked fallback: true.
function detectDesktopLive(ctx) {
  try {
    const det = _appauth.detectAppAccount(ctx);
    const owner = cacheLiveRead(ctx, det);
    if (det && det.org && !det.reason)
      return { org: det.org, profile: owner || null, source: 'live', fallback: owner === null, exact: true };
    const told = cacheTold(ctx, det);
    if (told) return { org: null, profile: told, source: 'live', fallback: false, exact: true };
  } catch {
    /* fall through to allowlist fallback */
  }
  const fb = _desktopflow.defaultDetect(ctx);
  return fb ? Object.assign({}, fb, { source: 'allowlist', fallback: true }) : null;
}

// Read the app account at most once per tick, caching null and caught errors via `done`.
function desktopAccountOnce(ctx, deps) {
  let done = false;
  let value = null;
  return function () {
    if (done) return value;
    done = true;
    try {
      const raw =
        deps && deps.desktopAccount
          ? deps.desktopAccount(ctx)
          : ctx.platform === 'darwin' && !testMode()
            ? desktopAccountNow(ctx)
            : null;
      value = typeof raw === 'string' && raw.length > 0 ? raw : null;
    } catch {
      value = null;
    }
    return value;
  };
}

// Drop any `account` action whose target Desktop is already signed into.
// Re-reads PENDING_FILE before mutating it so a concurrent request() written while the
// account read ran is never erased. -> { rec: object|null, dropped: boolean, replaced?: boolean }
function dropAlreadyOnTarget(ctx, rec, onDesktop) {
  if (!onDesktop || !rec || !Array.isArray(rec.actions) || _appauth.switchUnfinished(ctx))
    return { rec: rec, dropped: false };
  const matches = function (a) {
    return !!(a && a.kind === 'account' && a.target === onDesktop);
  };
  if (!rec.actions.some(matches)) return { rec: rec, dropped: false };
  let out = { rec: null, dropped: false };
  changePending(ctx, function (live) {
    if (!live) return undefined;
    const rest = live.actions.filter(function (a) {
      return !matches(a);
    });
    if (rest.length === live.actions.length) {
      out = { rec: null, dropped: false, replaced: true };
      return undefined;
    }
    out = rest.length
      ? { rec: Object.assign({}, live, { actions: rest, notified: false }), dropped: false }
      : { rec: null, dropped: true };
    return out.rec;
  });
  if (out.dropped) _log.log('desktop: already on ' + onDesktop + ' — no restart needed');
  return out;
}

// A pending record is a promise to make Desktop follow the CLI. Before acting on it, migrate any
// legacy gateway-* action FIRST (restoring Desktop first-party config before expiry could ever
// drop the record), then check expiry and retarget `account` actions. -> rec | null.
function revalidate(ctx, rec, deps, now) {
  deps = deps || {};
  if (rec && Array.isArray(rec.actions) && rec.actions.some(isGatewayAction)) {
    migratePendingGateway(ctx, { isRunning: deps.isRunning || deps.isDesktopRunning, run: deps.run });
    rec = readPending(ctx);
    if (!rec) return null;
  }
  const maxAgeMs = deps.maxAgeMs !== undefined ? deps.maxAgeMs : cfg(ctx, 'desktop.pendingMaxHours', 12) * 3600 * 1000;
  if (maxAgeMs > 0 && typeof rec.since === 'number' && now - rec.since > maxAgeMs) {
    if (clearPending(ctx, rec))
      _log.log(
        'desktop: dropped a pending restart older than ' + Math.round(maxAgeMs / 3600000) + 'h (' + describe(rec) + ')',
      );
    return null;
  }
  const cli = deps.currentCli ? deps.currentCli(ctx) : currentCliAccount(ctx);
  let changed = false;
  const actions = [];
  rec.actions.forEach(function (a) {
    // A request for the APP alone (its own quota, or a manual --only app) is not a promise to follow the CLI.
    if (a.kind !== 'account' || !cli || cli === a.target || isAppSource(a.source)) {
      actions.push(a);
      return;
    }
    changed = true;
    const has = deps.hasDesktopLogin ? deps.hasDesktopLogin(ctx, cli) : _appauth.hasProfile(ctx, cli);
    if (has) actions.push(Object.assign({}, a, { target: cli, email: _profiles.email(ctx.configDir, cli) || null }));
  });
  if (!changed) return rec;
  if (!actions.length) {
    if (clearPending(ctx, rec))
      _log.log('desktop: dropped a pending account restart (the CLI moved to ' + cli + ', which has no desktop login)');
    return null;
  }
  return updatePending(ctx, rec, { actions: actions, notified: false });
}

// Automatic requests (autoswitch, a follow of an automatic CLI move) that would undo a manual desktop switch
// or move the desktop to a fuller account are dropped here, whoever recorded them (desktophold.js). So is a person's
// own request once they chose another account after it.
// deps: desktopAccount(ctx), usedPct(name), minHoursHold. -> rec | null (nothing left)
function dropRefusedAuto(ctx, rec, deps, now) {
  if (!rec || !Array.isArray(rec.actions)) return rec;
  if (!accountActionOf(rec)) return rec;
  let current;
  const cur = function () {
    if (current !== undefined) return current;
    try {
      current = deps.desktopAccount
        ? deps.desktopAccount(ctx) || null
        : ctx.platform === 'darwin' && !testMode()
          ? desktopAccountNow(ctx)
          : null;
    } catch (e) {
      current = null;
    }
    return current;
  };
  const usedPct =
    typeof deps.usedPct === 'function'
      ? deps.usedPct
      : function (name) {
          return _usage.cachedUsedPct(ctx, name, now);
        };
  const keep = [];
  const dropped = [];
  rec.actions.forEach(function (a) {
    if (a.kind !== 'account') {
      keep.push(a);
      return;
    }
    if (!_desktophold.isAutomatic(a)) {
      const later = _desktophold.movedSince(ctx, a.target, rec.since + 1);
      if (later) dropped.push({ a: a, why: 'a person chose ' + later + ' for the desktop after this request' });
      else keep.push(a);
      return;
    }
    const why = _desktophold.refuseAuto(ctx, a.target, {
      nowMs: now,
      minHours: deps.minHoursHold,
      current: cur(),
      usedPct: usedPct,
      early: a.reason === 'autoswitch-early',
    });
    if (why) dropped.push({ a: a, why: why });
    else keep.push(a);
  });
  if (!dropped.length) return rec;
  dropped.forEach(function (d) {
    noteDropped(ctx, d.a, d.why);
  });
  if (!keep.length) {
    clearPending(ctx, rec);
    return null;
  }
  return updatePending(ctx, rec, { actions: keep });
}

// Ask the quota again for an automatic request that waited long (desktopneed.js). r: { target, trigger, since, blind }.
function neededNow(ctx, r, current, deps, now) {
  const mock = deps.nowMs !== undefined ? { nowMs: deps.nowMs } : null;
  const what = { current: current, nowMs: now, live: currentCliAccount(ctx), usageFor: deps.usageFor };
  return _desktopneed.askAgain(
    ctx,
    Object.assign(what, r, { readOpts: Object.assign({ fetch: deps.fetch || ctx.fetch || undefined }, mock) }),
  );
}
const isBlind = (a) => /last resort/.test(String((a && a.reason) || ''));

// The same for a pending request that no flow carries out. -> the answer of the tick, or null: go on.
async function heldByQuota(ctx, rec, current, deps, now, notify) {
  const a = accountActionOf(rec);
  if (!a || !_desktophold.isAutomatic(a)) return null;
  const r = { target: a.target, trigger: triggerOf(a), since: rec.since, blind: isBlind(a) };
  const need = await neededNow(ctx, r, current, deps, now);
  if (!need) return null;
  if (need.wait) return deferredOut(ctx, { state: 'deferred', reason: need.wait, pending: rec }, now);
  noteDropped(ctx, a, need.stop);
  clearPending(ctx, rec);
  if (rec.notified)
    await notify('desktop-restart', 'Claude Desktop stays where it is, not switched: ' + need.stop + '.');
  return { state: 'none', dropped: true, reason: need.stop };
}

function noteDropped(ctx, a, why) {
  const kind = _desktophold.isAutomatic(a) ? 'an automatic switch' : 'the requested switch';
  _log.log('desktop: dropped ' + kind + ' to ' + a.target + ': ' + why);
  _ledger.append(ctx, {
    kind: 'switch.fail',
    tool: 'claude-desktop',
    surface: 'desktop',
    account: a.target,
    owner: 'keyflip:' + (a.reason || 'autoswitch'),
    result: 'refused',
    reason: why,
  });
}

// What the guard (desktopguard.js) is asked for the pending request `rec`; the same rules as dropRefusedAuto.
function guardOf(rec, deps, now, isRunning) {
  const a = accountActionOf(rec);
  const auto = _desktophold.isAutomatic(a);
  return {
    target: a ? a.target : null,
    since: rec.since + (auto ? 0 : 1),
    automatic: auto,
    nowMs: now,
    minHours: deps.minHoursHold,
    isRunning: isRunning,
  };
}

// The guard did not say go: the request is dropped for a person's newer choice, else it waits. -> the answer of the tick
function heldBack(ctx, rec, g, now) {
  if (g.answer === 'ask') return deferredOut(ctx, { state: 'deferred', reason: g.reason, pending: rec }, now);
  const a = accountActionOf(rec);
  noteDropped(ctx, a, g.reason);
  clearPending(ctx, rec);
  return { state: 'none', dropped: true, reason: g.reason };
}

// Every action of the request, in order; the first failure stops the rest (a half-applied state is reported).
// note: what the reason of a failure after this one has to say of replaced logins; that of this one says it already.
async function applyActions(ctx, rec, kinds, applyOpts) {
  const asides = [];
  for (let i = 0; i < rec.actions.length; i++) {
    const a = rec.actions[i];
    const fn = kinds[a.kind];
    if (!fn) return { ok: false, reason: 'unknown restart action ' + a.kind };
    let r;
    try {
      r = await fn(ctx, a.target, applyOpts);
    } catch (e) {
      r = { ok: false, reason: (e && e.message) || String(e) };
    }
    if (r && r.outgoingUnsaved) return r;
    if (r && r.aside) asides.push(r.aside);
    if (r && r.ok === false)
      return { ok: false, reason: describeAction(a) + ': ' + (r.reason || 'failed') + keptNote(asides) };
  }
  return { ok: true, note: keptNote(asides) };
}

// Why autoswitch asked for this restart, in words a session can read; '' for any other requester.
function triggerOf(action) {
  if (!action) return '';
  if (action.source === DESKTOP_QUOTA_SOURCE) return 'app quota';
  if (action.reason === 'autoswitch') return 'autoswitch';
  if (action.reason === 'autoswitch-early') return 'soonest reset';
  return '';
}

function mapAgentOutcome(out, rec) {
  if (!out || out.result === 'none') return { state: 'none' };
  // The flow read the login first and found the app on the target: nothing was quit or swapped.
  if (out.result === 'completed' && /^already on /.test(String(out.reason || '')))
    return { state: 'restarted', alreadyOn: true };
  if (out.result === 'completed') return { state: 'restarted' };
  if (out.result === 'unverified') return { state: 'unverified', reason: out.reason };
  if (out.result === 'open-failed') return { state: 'open-failed', reason: out.reason };
  if (out.result === 'sign-in-needed') return { state: 'sign-in-needed', reason: out.reason };
  if (out.result === 'deferred') return { state: 'deferred', reason: out.reason, pending: rec || undefined };
  if (out.result === 'quit-failed') {
    return {
      state: 'quit-failed',
      reason: out.reason,
      quitDetail: out.quitDetail,
      target: out.target,
      pending: rec || undefined,
    };
  }
  if (out.result === 'not-needed') return { state: 'none', dropped: true, reason: out.reason };
  // The switch gate timed out on a critical job: nothing was quit or swapped; the reason names the job.
  if (out.result === 'critical-timeout') return { state: 'critical-timeout', reason: out.reason, blocker: out.blocker };
  return { state: 'apply-failed', reason: out.reason || out.result };
}

// Wrap the switch gate so a running keyflip Claude instance always holds the quit after the gate
// says clear (and also when no gate is configured), without calling recordQuit or polluting the
// underlying gate's critical-wait timer. Keeping startedAt with rechecked: false on instance wait
// lets desktopflow recheck the turn edge once the instance ends.
function wrapGateWithInstanceCheck(baseGate, runningInstances, fallbackNowMs) {
  return {
    tick: async function (c, meta, state, tickOpts) {
      let baseStateInput = state;
      if (state && state.instanceWait) {
        baseStateInput = Object.assign({}, state);
        delete baseStateInput.instanceWait;
        delete baseStateInput.rechecked;
        baseStateInput.startedAt = typeof state.baseStartedAt === 'number' ? state.baseStartedAt : null;
        delete baseStateInput.baseStartedAt;
      }
      let g = null;
      if (baseGate) {
        g = await baseGate.tick(c, meta, baseStateInput, tickOpts);
        if (g && (g.state === 'wait' || g.state === 'timeout')) return g;
      }
      const prevGate =
        g && g.gate && typeof g.gate === 'object'
          ? g.gate
          : { startedAt: null, seen: [], owners: [], blocking: [], waitedMs: 0 };
      const instances = runningInstances();
      if (Array.isArray(instances) && instances.length) {
        const tickNow = tickOpts && typeof tickOpts.nowMs === 'number' ? tickOpts.nowMs : fallbackNowMs;
        const baseStartedAt = typeof prevGate.startedAt === 'number' ? prevGate.startedAt : null;
        const waitStartedAt =
          baseStartedAt !== null
            ? baseStartedAt
            : state && typeof state.startedAt === 'number'
              ? state.startedAt
              : tickNow;
        return {
          state: 'wait',
          reason: 'a keyflip Claude instance is running (pid ' + instances.join(', ') + ')',
          gate: Object.assign({}, prevGate, {
            startedAt: waitStartedAt,
            baseStartedAt: baseStartedAt,
            blocking: [],
            rechecked: false,
            instanceWait: true,
          }),
          check: g ? g.check : null,
        };
      }
      if (baseGate) return g && g.gate ? g : Object.assign({ gate: prevGate }, g);
      return { state: 'clear', check: null, gate: prevGate };
    },
    recordQuit: function (c, meta, atRisk, opts) {
      if (baseGate && typeof baseGate.recordQuit === 'function') {
        return baseGate.recordQuit(c, meta, atRisk, opts);
      }
      return null;
    },
    mergeOwners: function (a, b) {
      if (baseGate && typeof baseGate.mergeOwners === 'function') {
        return baseGate.mergeOwners(a, b);
      }
      return Array.isArray(a) ? a : [];
    },
    cutOwners: function (check) {
      if (baseGate && typeof baseGate.cutOwners === 'function') {
        return baseGate.cutOwners(check);
      }
      return [];
    },
    wake: function (c, meta, owners, opts) {
      if (baseGate && typeof baseGate.wake === 'function') {
        return baseGate.wake(c, meta, owners, opts);
      }
      return null;
    },
  };
}

// Run fn under keyflip's general lock, or not at all while another keyflip holds it: nothing is waited for, the
// request stays and the next tick tries again.
async function underLock(ctx, rec, now, fn) {
  let held;
  try {
    held = await _lock.acquire(ctx.configDir, Object.assign({ timeoutMs: 0 }, _desktopflow.LOCK_USE));
  } catch (e) {
    if (!_lock.isBusy(e)) throw e;
    return deferredOut(ctx, { state: 'deferred', reason: _desktopflow.LOCK_BUSY, pending: rec }, now);
  }
  try {
    return await fn();
  } finally {
    held.release();
  }
}

async function processPendingAgent(ctx, deps) {
  deps = deps || {};
  const now = deps.nowMs !== undefined ? deps.nowMs : Date.now();
  const once = desktopAccountOnce(ctx, deps);
  const autoDeps = Object.assign({}, deps, { desktopAccount: once });
  migratePendingGateway(ctx, { isRunning: deps.isRunning || deps.isDesktopRunning, run: deps.run });
  const openFlows = _journal.listOpen(ctx);
  let rec = readPending(ctx);
  // Claude was reopened a moment ago and another process still looks whether it stayed signed in.
  if (_journal.watchedElsewhere(openFlows[0]))
    return {
      state: 'deferred',
      reason: 'another keyflip is making this switch',
      pending: rec || undefined,
      quiet: true,
    };
  let dropped = false;
  if (rec) {
    rec = revalidate(ctx, rec, deps, now);
    if (!rec) dropped = true;
  }
  // A flow already under way is never cut short here; only a request that has not started is checked.
  if (rec && !openFlows.length) {
    rec = dropRefusedAuto(ctx, rec, autoDeps, now);
    if (!rec) dropped = true;
  }
  if (!openFlows.length && !rec) return dropped ? { state: 'none', dropped: true } : { state: 'none' };

  const enabled = deps.enabled !== undefined ? deps.enabled : cfg(ctx, 'desktop.autoRestart', true);
  const procs = function () {
    if (deps.isRunning || testMode()) return null;
    return desktopProcesses(ctx, deps.run);
  };
  // Running keyflip Claude instance PIDs, or null when the process list could not be read.
  // An unreadable process list keeps today's answer and does not hold the flow.
  const runningInstances = function () {
    if (typeof deps.runningInstances === 'function') return deps.runningInstances(ctx);
    const pv = procs();
    return pv && Array.isArray(pv.instances) ? pv.instances : null;
  };
  const isRunning =
    deps.isRunning ||
    function () {
      if (testMode() || ctx.platform !== 'darwin') return _appctl.isDesktopAppRunning(ctx.platform);
      const p = desktopProcesses(ctx, deps.run);
      return p ? p.main.length > 0 : true;
    };
  const quit =
    deps.quit ||
    function () {
      return _claudequit.quitClaude(ctx);
    };
  const open =
    deps.open ||
    function () {
      return _appctl.openClaude(ctx.platform);
    };
  const notify =
    deps.notify ||
    function (event, message) {
      return defaultNotify(ctx, event, message, { run: deps.run });
    };
  const kinds = deps.kinds || KINDS;
  const customKinds = Boolean(deps.kinds && deps.kinds !== KINDS);
  const applyOpts = applyOptsOf(deps);

  if (!openFlows.length && rec) {
    let what = describe(rec);
    if (!isRunning()) {
      const stays = await heldByQuota(ctx, rec, once(), deps, now, notify);
      if (stays) return stays;
      return await underLock(ctx, rec, now, async function () {
        // Another keyflip may have carried out or replaced this request since it was read.
        if (!sameRequest(readPending(ctx), rec)) return { state: 'none' };
        // Or a person chose another account since, or Claude was opened: then the next pass closes it first.
        const ask = Object.assign(guardOf(rec, deps, now, isRunning), { closed: true });
        const put = await _guard.guarded(ctx, ask, function () {
          return applyActions(ctx, rec, kinds, applyOpts);
        });
        if (put.answer !== 'go') return heldBack(ctx, rec, put, now);
        const r = put.value;
        if (r.outgoingUnsaved) return await refuseUnsaved(ctx, rec, r.reason, notify, applyOpts, now);
        clearPending(ctx, rec);
        if (r.ok === false) return { state: 'apply-failed', reason: r.reason };
        const moved = accountActionOf(rec);
        if (moved) writeDesktopAccountUnknown(ctx, deps.nowMs !== undefined ? { nowMs: deps.nowMs } : undefined);
        recordChoice(ctx, moved, now, deps);
        _log.log('desktop: ' + what + ' (app was closed, no restart needed)');
        return { state: 'applied' };
      });
    }
    if (!enabled) {
      const checked = dropAlreadyOnTarget(ctx, rec, once());
      if (!checked.rec) return checked.dropped ? { state: 'none', dropped: true } : { state: 'none' };
      rec = checked.rec;
      what = describe(rec);
      if (!rec.notified) {
        await notify(
          'desktop-restart',
          _journal.sanitizeText(
            'Claude Desktop needs a restart to ' + what + ' (auto-restart is off).',
            ctx && ctx.home,
          ),
        );
        updatePending(ctx, rec, { notified: true });
      }
      return { state: 'disabled', pending: rec };
    }
    const instances = runningInstances();
    if (Array.isArray(instances) && instances.length) {
      return deferredOut(
        ctx,
        {
          state: 'deferred',
          reason: 'a keyflip Claude instance is running (pid ' + instances.join(', ') + ')',
          pending: rec,
        },
        now,
      );
    }
    const blocked = outgoingBlock(ctx, rec, kinds, applyOpts, now);
    if (blocked) return await refuseUnsaved(ctx, rec, blocked, notify, applyOpts, now);
  }

  const asked = accountActionOf(rec);
  const target = (openFlows[0] && openFlows[0].target) || (asked && asked.target) || '';
  if (!target) return { state: 'none' };
  // The request this flow carries out. One for another account came later: nothing here speaks for it or removes it,
  // the next pass takes it up.
  const carried = asked && asked.target === target ? rec : null;
  const acctAction = carried ? asked : null;
  const byPerson = !!acctAction && !_desktophold.isAutomatic(acctAction);
  const refused = function (why, closed) {
    const a = acctAction || { kind: 'account', target: target, reason: 'autoswitch' };
    return refuseUnsaved(ctx, { since: carried && carried.since, actions: [a] }, why, notify, applyOpts, now, closed);
  };

  // Never quit Claude for a switch whose result this pass cannot check. outgoingBlock already refused the request
  // of a signed-in app; what is left here is a signed-out one, and a flow another process started. A flow that
  // already quit the app is finished (the app must come back), and says itself that it is unverified.
  const flow = openFlows[0] || null;
  const quitDone = !!(flow && flow.steps && flow.steps.quit && flow.steps.quit.status === 'done');
  const seamed = typeof deps.detect === 'function' || typeof deps.desktopAccount === 'function' || customKinds;
  if (!seamed && !quitDone && !canCheckDesktop(ctx, deps)) {
    // `keyflip <acct> --only app` in a terminal touches its flow every few seconds while it waits: leave it alone.
    if (flow && now - flow.updatedAt < FOREIGN_FLOW_FRESH_MS)
      return {
        state: 'deferred',
        reason: 'another keyflip is making this switch',
        pending: rec || undefined,
        quiet: true,
      };
    const why = uncheckedReason(ctx, target, deps);
    if (flow) _desktopflow.endFlow(ctx, flow, 'not-checked', { nowMs: now, reason: why, ledger: false }, isRunning);
    return await refused(why);
  }

  let ui = deps.ui;
  if (ui === undefined) {
    const candidate = _ui.createDesktopUi(ctx, {
      run: deps.uiRun || deps.run,
      which: deps.which,
      bin: deps.uiBin,
      target: target,
      decide: deps.decide,
    });
    if (candidate && candidate.available) {
      ui = candidate;
    }
  }

  // A switch autoswitch started waits at the turn edge for autoswitch.desktopTurnWaitSeconds (a manual
  // one keeps desktop.turnWaitSeconds) and tells the sessions why Desktop is about to restart.
  const trigger = (openFlows[0] && openFlows[0].trigger) || triggerOf(acctAction);
  // A request raised because the app's account is spent (100% used): busy sessions get only the short
  // exhausted grace, then the restart proceeds (the critical-section gate still applies).
  const exhausted = !!(acctAction && acctAction.exhausted);
  const exhaustedGraceMinutes = exhaustedGraceMinutesOf(ctx, deps);

  const watchSignIn = signInWatchOf(deps);
  const baseGate = deps.gate === false ? null : deps.gate && typeof deps.gate === 'object' ? deps.gate : _switchgate;
  let appliedFakeTarget = null;
  // The setting is for switches that nobody started on a command line. One of those keeps the time given there (or
  // none) when its terminal is gone and this pass goes on with it, or begins it: the request says so then.
  const hand = flow ? !!(flow.force && flow.force.hand) && flow.force : (acctAction && acctAction.hand) || null;
  const forceSeconds = deps.hand
    ? null
    : !hand
      ? forceAfterOf(ctx)
      : typeof hand.afterMs === 'number'
        ? hand.afterMs / 1000
        : null;
  const force =
    deps.force ||
    (forceSeconds === null
      ? undefined
      : _forceafter.create(ctx, {
          seconds: forceSeconds,
          service: true,
          notify: (message) => notify('desktop-restart', message),
        }));
  const flowOpts = {
    lockWaitMs: 0, // a tick waits for nobody: the next one tries again
    hand: deps.hand === true || (!flow && !!hand),
    target: target,
    trigger: trigger || undefined,
    minSwitchIntervalHours: deps.minSwitchIntervalHours,
    byPerson: byPerson,
    exhausted: exhausted,
    exhaustedGraceMinutes: exhaustedGraceMinutes,
    onlyIdle: deps.onlyIdle !== undefined ? deps.onlyIdle : keyless(ctx, deps),
    force: force,
    // With force the agents have until the end of the question; the notice they get counts down to it.
    turnWaitSeconds: force
      ? (force.afterMs + force.answerMs) / 1000
      : deps.turnWaitSeconds !== undefined
        ? deps.turnWaitSeconds
        : trigger
          ? cfg(ctx, 'autoswitch.desktopTurnWaitSeconds', 1200)
          : undefined,
    // The clock runs on during the round: preparing it can take longer than half of the minute to answer.
    now: deps.nowMs !== undefined ? () => now : Date.now,
    isRunning: isRunning,
    quit: quit,
    open: open,
    notify: notify,
    waitMs: deps.waitMs,
    openWaitMs: deps.openWaitMs,
    pollMs: deps.pollMs,
    ui: ui,
    notice: deps.notice !== undefined ? deps.notice : _desktopnotice.createNoticeSeam(),
    resume:
      deps.resume !== undefined
        ? deps.resume
        : ui
          ? _desktopresume.createResumeSeam({ ui: ui, notify: notify, target: target })
          : undefined,
    decide: deps.decide,
    gate: wrapGateWithInstanceCheck(baseGate, runningInstances, now),
    gateDeps: deps.gateDeps,
    criticalWaitSeconds: deps.criticalWaitSeconds,
    isIgnoredSession: function (s) {
      return isIgnoredBusySession(ctx, s, { ignoreTaskNames: deps.ignoreBusyTaskNames });
    },
    hasProfile: function (c, t) {
      if (typeof deps.hasDesktopLogin === 'function') return deps.hasDesktopLogin(c, t);
      if (customKinds) return true;
      return _appauth.hasProfile(c, t);
    },
    savedProblem: function (c, t) {
      return typeof deps.hasDesktopLogin === 'function' || customKinds ? null : _appauth.savedLoginProblem(c, t);
    },
    reportsUnsaved: true,
    stillWanted:
      !trigger || byPerson || hand || deps.hand
        ? undefined
        : async function (j) {
            const since = carried ? carried.since : j.createdAt;
            const r = { target: j.target, trigger: trigger, since: since, blind: isBlind(acctAction) };
            const need = await neededNow(ctx, r, j.previous || null, deps, now);
            // Its request is gone (desktop.pendingMaxHours): nobody waits for it any more.
            return need && need.wait && !carried ? { stop: 'the quota could not be read again in time' } : need;
          },
    signedIn: watchSignIn,
    apply: async function (c, t, o) {
      const fn = kinds.account;
      if (!fn) return { ok: false, reason: 'unknown restart action account' };
      const res = await fn(c, t, Object.assign({}, applyOpts, o));
      if (!res || res.ok !== false) appliedFakeTarget = t;
      return res;
    },
  };

  if (typeof deps.detect === 'function') {
    flowOpts.detect = deps.detect;
  } else if (typeof deps.desktopAccount === 'function') {
    flowOpts.detect = function (c) {
      const p = deps.desktopAccount(c);
      if (p) return { org: null, profile: p, source: 'live', fallback: false };
      const fb = _desktopflow.defaultDetect(c);
      return fb ? Object.assign({}, fb, { source: 'allowlist', fallback: true }) : null;
    };
  } else if (customKinds) {
    flowOpts.detect = function () {
      return appliedFakeTarget ? { org: null, profile: appliedFakeTarget, source: 'live', fallback: false } : null;
    };
  } else {
    let opened = false;
    flowOpts.open = function () {
      opened = true;
      return open();
    };
    flowOpts.detect = function (c) {
      if (keyless(c, deps)) return detectOnceTold(c, opened ? deps : null);
      if (deps.allowKeychainPrompt !== true) return detectDesktopLive(c);
      return detectDesktopLive(Object.assign({}, c, { allowKeychainPrompt: true, safeStorageMemo: deps.keyMemo }));
    };
  }

  if (typeof deps.sessions === 'function') {
    flowOpts.sessions = deps.sessions;
  } else if (deps.detector && typeof deps.detector.check === 'function') {
    flowOpts.sessions = function (c) {
      return detectedSessions(deps.detector.check(c));
    };
  } else if (flowOpts.onlyIdle && !force) {
    // A chat or an agent-mode task writes no session file: what it leaves behind counts here too.
    flowOpts.sessions = function (c) {
      const working = _desktopflow.readDefaultSessions(c);
      return working.some((s) => _forceafter.inTurn(s) && !isIgnoredBusySession(c, s))
        ? working
        : working.concat(detectedSessions(defaultDetector(c, { run: deps.run || c.run }).check(c)));
    };
  }

  const out = await _desktopflow.runTick(ctx, flowOpts);
  if (out && out.journal && out.journal.status === 'closed') {
    // A quit that failed changed nothing. An automatic request stays pending and is tried again after the
    // back-off (desktopflow.QUIT_RETRY_MS) with a fresh notice and turn-edge wait; a manual one was answered
    // as failed to the person who asked, so it is dropped rather than carried out later behind their back.
    // Only the request this flow carried out goes: one made meanwhile, or one for another account, is still to be done.
    const keep = out.result === 'quit-failed' && !(acctAction && acctAction.source === DESKTOP_MANUAL_SOURCE);
    if (carried && !keep) clearPending(ctx, carried);
    if (!keep) _forceafter.forget(ctx, out.journal.id);
  }
  if (out && out.outgoingUnsaved) return Object.assign(await refused(out.reason, true), { flowTarget: out.target });
  const mapped = mapAgentOutcome(out, rec);
  if (out && out.result === 'quit-failed') {
    const failedTarget = out.target || target;
    const noticeMsg = formatQuitFailedOwnerNotice(failedTarget, out.reason, out.quitDetail);
    const noticeRes = await notifyOncePerEpisode(
      ctx,
      'quit-failed:' + failedTarget,
      function () {
        return notify('desktop-restart', noticeMsg);
      },
      { nowMs: now, cooldownMs: deps.quitNotifyCooldownMs },
    );
    mapped.ownerNotified = !!noticeRes.sent;
  }
  if (out && out.target && mapped.state !== 'none') mapped.flowTarget = out.target;
  const cut = (out && out.journal && out.journal.force && out.journal.force.cut) || null;
  if (cut) mapped.cutSessions = cut.count;
  const cacheOpts = deps.nowMs !== undefined ? { nowMs: deps.nowMs } : undefined;
  if (out && out.result === 'completed' && out.target) {
    writeDesktopAccountCache(ctx, out.target, cacheOpts);
  } else if (
    out &&
    (out.result === 'unverified' ||
      out.result === 'open-failed' ||
      out.result === 'sign-in-needed' ||
      (out.result === 'stopped' &&
        out.journal &&
        out.journal.steps &&
        out.journal.steps.swap &&
        out.journal.steps.swap.status === 'done'))
  ) {
    writeDesktopAccountUnknown(ctx, cacheOpts);
  }
  if (out && out.result === 'completed' && !mapped.alreadyOn && !out.elsewhere) {
    const j = out.journal || {};
    const left = (j.limitSessions || []).concat(
      j.busySessions || [],
      (j.force && j.force.cut && j.force.cut.sessions) || [],
    );
    const waiting = noteAfterSwitch(ctx, out.target, left);
    if (waiting) await notify('desktop-restart', waiting);
  }
  // The app was there already: a choice only when a person asked (deps.person), not each time a script does.
  if (out && out.result === 'completed' && (!mapped.alreadyOn || deps.person)) recordChoice(ctx, acctAction, now, deps);
  return mapped.state === 'deferred' ? deferredOut(ctx, mapped, now) : mapped;
}

// A person (CLI --only app, keyflip_switch) moved the desktop: hold it there against automatic moves. An account they
// chose after that request stays their choice. `now` is when this pass began; the choice counts from the moment it is in
// place, so that a flow another process began in between sees it. deps.asked: when the person gave the command.
function recordChoice(ctx, action, now, deps) {
  if (!action || _desktophold.isAutomatic(action) || _desktophold.movedSince(ctx, action.target, now + 1)) return;
  _desktophold.recordManual(ctx, action.target, {
    nowMs: deps.nowMs, // tests only
    by: action.reason || 'manual',
    asked: deps.asked,
  });
}

// Does claude.ai keep the saved sign-in the app was opened with? The answer is remembered for the automatic switch.
// undefined = nothing to watch (an injected app is no real one).
function signInWatchOf(deps) {
  const watch =
    deps.signedIn !== undefined
      ? deps.signedIn
      : (deps.kinds && deps.kinds !== KINDS) || deps.isRunning
        ? undefined
        : _appsignin.watch;
  if (!watch) return undefined;
  return async function (ctx, o) {
    const ok = await watch(ctx, o);
    // Another account was put in place by hand meanwhile: what was seen says nothing about this one.
    if (!_desktophold.movedSince(ctx, o.target, o.since)) _appsignin.noteVerdict(ctx, o.target, ok, o.since);
    return ok;
  };
}

async function processPending(ctx, deps) {
  deps = deps || {};
  // A switch of the desktop app itself (its own quota, `--only app`, keyflip_switch surface=app) always
  // goes through the journaled agent: bounded turn wait, a quit that answers Claude's own confirmation,
  // verify and rollback. Only a restart that follows the CLI still honours desktop.agent.
  const pend = readPending(ctx);
  const appRequest = !!(
    pend &&
    Array.isArray(pend.actions) &&
    pend.actions.some(function (a) {
      return isAppSource(a.source);
    })
  );
  const follows = !!(pend && Array.isArray(pend.actions) && pend.actions.some((a) => a.kind === 'account'));
  if (
    cfg(ctx, 'desktop.agent', false) ||
    appRequest ||
    _journal.listOpen(ctx).length ||
    (follows && forceAfterOf(ctx) !== null)
  ) {
    return processPendingAgent(ctx, deps);
  }
  if (!pend) return { state: 'none' };
  // Read, quit, swap and reopen are one piece of work: no other keyflip changes or saves a login in between.
  const after = { look: null };
  const out = await underLock(ctx, pend, deps.nowMs !== undefined ? deps.nowMs : Date.now(), function () {
    return processPendingFollow(ctx, deps, after);
  });
  // Looking at the open app takes most of a minute: other commands need not wait for that.
  return after.look ? await after.look() : out;
}

// The restart that follows the CLI, with desktop.agent off. Runs under the general lock.
// after.look: what is still to be done when the lock is free again; its answer is the one of the pass.
async function processPendingFollow(ctx, deps, after) {
  const now = deps.nowMs !== undefined ? deps.nowMs : Date.now();
  const once = desktopAccountOnce(ctx, deps);
  const autoDeps = Object.assign({}, deps, { desktopAccount: once });
  migratePendingGateway(ctx, { isRunning: deps.isRunning || deps.isDesktopRunning, run: deps.run });
  let rec = readPending(ctx);
  if (!rec) return { state: 'none' };
  rec = revalidate(ctx, rec, deps, now);
  if (!rec) return { state: 'none', dropped: true };
  rec = dropRefusedAuto(ctx, rec, autoDeps, now);
  if (!rec) return { state: 'none', dropped: true };
  const enabled = deps.enabled !== undefined ? deps.enabled : cfg(ctx, 'desktop.autoRestart', true);
  // Live process view (macOS, not under test): the main app vs keyflip clones of it.
  const procs = function () {
    if (deps.isRunning || testMode()) return null;
    return desktopProcesses(ctx, deps.run);
  };
  const isRunning =
    deps.isRunning ||
    function () {
      if (testMode() || ctx.platform !== 'darwin') return _appctl.isDesktopAppRunning(ctx.platform);
      const p = desktopProcesses(ctx, deps.run);
      return p ? p.main.length > 0 : true; // ps unreadable: assume running, never apply under it
    };
  const quit =
    deps.quit ||
    function () {
      return _claudequit.quitClaude(ctx);
    };
  const open =
    deps.open ||
    function () {
      return _appctl.openClaude(ctx.platform);
    };
  const notify =
    deps.notify ||
    function (event, message) {
      return defaultNotify(ctx, event, message, { run: deps.run });
    };
  const kinds = deps.kinds || KINDS;
  const applyOpts = applyOptsOf(deps);
  let what = describe(rec);
  // Writes the login, only while Claude is closed and the request still stands. -> the guard's answer
  function applyClosed() {
    const ask = Object.assign(guardOf(rec, deps, now, isRunning), { closed: true });
    return _guard.guarded(ctx, ask, function () {
      return applyActions(ctx, rec, kinds, applyOpts);
    });
  }

  const cacheOpts = deps.nowMs !== undefined ? { nowMs: deps.nowMs } : undefined;
  // Closed app: nothing to interrupt — apply now, it starts on the new state.
  if (!isRunning()) {
    const stays = await heldByQuota(ctx, rec, once(), deps, now, notify);
    if (stays) return stays;
    const put = await applyClosed();
    if (put.answer !== 'go') return heldBack(ctx, rec, put, now);
    const a = put.value;
    if (a.outgoingUnsaved) return await refuseUnsaved(ctx, rec, a.reason, notify, applyOpts, now);
    clearPending(ctx, rec);
    if (a.ok === false) return { state: 'apply-failed', reason: a.reason };
    const moved = accountActionOf(rec);
    if (moved) writeDesktopAccountUnknown(ctx, cacheOpts);
    recordChoice(ctx, moved, now, deps);
    _log.log('desktop: ' + what + ' (app was closed, no restart needed)');
    return { state: 'applied' };
  }
  const onDesktop = once();
  const checked = dropAlreadyOnTarget(ctx, rec, onDesktop);
  if (!checked.rec) return checked.dropped ? { state: 'none', dropped: true } : { state: 'none' };
  rec = checked.rec;
  what = describe(rec);
  if (!enabled) {
    if (!rec.notified) {
      await notify('desktop-restart', 'Claude Desktop needs a restart to ' + what + ' (auto-restart is off).');
      updatePending(ctx, rec, { notified: true });
    }
    return { state: 'disabled', pending: rec };
  }
  const blocked = outgoingBlock(ctx, rec, kinds, applyOpts, now);
  if (blocked) return await refuseUnsaved(ctx, rec, blocked, notify, applyOpts, now);
  // It refused to quit recently: do not ask again (and do not notify again) before QUIT_RETRY_MS.
  if (rec.quitFailedAt && now - rec.quitFailedAt < (deps.quitRetryMs !== undefined ? deps.quitRetryMs : QUIT_RETRY_MS))
    return deferredOut(
      ctx,
      { state: 'deferred', reason: 'Claude Desktop did not quit last time; retrying later', pending: rec },
      now,
    );
  // A keyflip clone of the app is running: `quit` addresses the app by name and could hit the
  // clone (another account's window), and the process check could never see "closed". Wait.
  const pv = procs();
  const d0 =
    pv && pv.instances.length
      ? { busy: true, reason: 'a keyflip Claude instance is running (pid ' + pv.instances.join(', ') + ')' }
      : null;
  const detector = deps.detector || defaultDetector(ctx, { run: deps.run });
  const d = d0 || detector.check(ctx);
  let busy = !!(d && d.busy);
  let busyReason = (d && d.reason) || 'busy';
  // The exhausted grace applies only to a busy answer from the detector. A keyflip clone in the
  // process table is never a case for it: `quit` addresses the app by name and could close the clone.
  if (busy && !d0) {
    const legacyAcct = rec.actions.find(function (a) {
      return a.kind === 'account';
    });
    if (legacyAcct && legacyAcct.exhausted && !keyless(ctx, deps)) {
      const graceMinutes = exhaustedGraceMinutesOf(ctx, deps);
      const graceMs = graceMinutes * 60 * 1000;
      let started = typeof rec.exhaustedGraceStartedAt === 'number' ? rec.exhaustedGraceStartedAt : null;
      if (started === null) {
        started = now;
        rec = Object.assign({}, rec, { exhaustedGraceStartedAt: started });
        updatePending(ctx, rec, { exhaustedGraceStartedAt: started });
        _log.log('desktop: exhausted account — busy-session grace started (' + graceMinutes + ' min)');
      }
      if (now - started >= graceMs) {
        busy = false;
        _log.log(
          'desktop: exhausted account — busy-session grace expired after ' +
            graceMinutes +
            ' min; restarting despite: ' +
            busyReason,
        );
      } else {
        busyReason = 'exhausted busy-session grace (' + graceMinutes + ' min): ' + busyReason;
      }
    }
  }
  if (busy) {
    if (!rec.notified) {
      await notify(
        'desktop-restart',
        'Claude Desktop will restart to ' + what + ' as soon as it is idle (' + busyReason + ').',
      );
      updatePending(ctx, rec, { notified: true });
    }
    return deferredOut(ctx, { state: 'deferred', reason: busyReason, pending: rec }, now);
  }
  // Working sessions the restart is about to cut (empty for a plain idle restart). The grace path can
  // turn a busy verdict into "restart anyway"; keep the ids it saw for the resume record.
  const interruptedIds = interruptedSessionIds(d);

  // The switch gate: a keyflip run job of Claude Desktop in a critical section holds the quit (bounded by
  // desktop.criticalWaitSeconds); a timeout drops the request with nothing changed.
  const gate = deps.gate === false ? null : deps.gate && typeof deps.gate === 'object' ? deps.gate : _switchgate;
  const acct0 = rec.actions.find(function (a) {
    return a.kind === 'account';
  });
  const gateMeta = { tool: 'claude-desktop', surface: 'desktop', account: (acct0 && acct0.target) || null };
  let gateState = null;
  let clear = function () {};
  let keep = await keptOpen(ctx, gateMeta.account);
  if (keep) return deferredOut(ctx, { state: 'deferred', reason: keep, pending: rec }, now);
  if (gate) {
    const g = await gate.tick(ctx, gateMeta, rec.gate || null, {
      nowMs: now,
      limitSeconds: deps.criticalWaitSeconds,
      deps: deps.gateDeps,
    });
    if (g.state === 'wait') {
      updatePending(ctx, rec, { gate: g.gate });
      return deferredOut(ctx, { state: 'deferred', reason: g.reason, pending: rec }, now);
    }
    if (g.state === 'timeout') {
      clearPending(ctx, rec);
      await notify('desktop-restart', 'Claude Desktop was not restarted to ' + what + ': ' + g.reason + '.');
      return { state: 'critical-timeout', reason: g.reason, blocker: g.blocker };
    }
    clear = function () {
      gate.recordQuit(ctx, gateMeta, g.check ? g.check.atRisk : [], { nowMs: now });
      gateState = Object.assign({}, g.gate, { owners: gate.mergeOwners(g.gate.owners, gate.cutOwners(g.check)) });
    };
  }
  const stays = await heldByQuota(ctx, rec, onDesktop, deps, now, notify);
  if (stays) return stays;
  await notify('desktop-restart', 'Restarting Claude Desktop to ' + what + '.');
  // This path has no journal: what the quit cuts is written down before it, and again below with the new account.
  const cut = { sessions: interruptedIds, skipped: skippedCount(d), from: onDesktop, to: null };
  const resumeBefore = readResume(ctx, { nowMs: now }).record;
  let early = null;
  let atLimit = []; // open sessions that stand at a usage limit
  const known = detectedSessions(d);
  const turns = {
    seen: await _guard.turnsNow(ctx, {
      sessions: function () {
        return known;
      },
    }),
    sessions: function (c) {
      return detectedSessions(detector.check(c));
    },
  };
  const shut = await _guard.guarded(ctx, Object.assign(guardOf(rec, deps, now, isRunning), turns), async function () {
    keep = await keptOpen(ctx, gateMeta.account);
    if (keep) return null;
    clear();
    pruneResume(ctx, { nowMs: now });
    early = interruptedIds.length ? writeResumeRecord(ctx, cut, { nowMs: now, early: true }) : null;
    atLimit = stoppedAtLimit(ctx, { isIgnored: (s) => isIgnoredBusySession(ctx, s), nowMs: now });
    return await quit();
  });
  if (shut.answer !== 'go') return heldBack(ctx, rec, shut, now);
  if (keep) return deferredOut(ctx, { state: 'deferred', reason: keep, pending: rec }, now);
  const quitRes = shut.value;
  const waitMs = deps.waitMs !== undefined ? deps.waitMs : 20000;
  const pollMs = deps.pollMs !== undefined ? deps.pollMs : 500;
  let waited = 0;
  while (isRunning() && waited < waitMs) {
    await sleep(pollMs);
    waited += pollMs;
  }
  if (isRunning()) {
    // It refused to quit (an unsaved-changes dialog, a hung renderer): leave it alone, keep pending,
    // say so ONCE per episode, and do not try again for a while.
    if (early) takeBackResume(ctx, resumeBefore, { nowMs: now });
    const failed = Object.assign({}, rec, { quitFailedAt: now, notified: true });
    try {
      updatePending(ctx, rec, { quitFailedAt: now, notified: true });
    } catch (e) {
      /* best effort */
    }
    _forceafter.forget(ctx, _forceafter.REQUEST); // the next try is another switch
    const targetName = (acct0 && acct0.target) || what;
    const quitDetail = {
      method:
        (quitRes && typeof quitRes === 'object' && quitRes.method) ||
        (ctx && ctx.platform === 'win32' ? 'taskkill' : 'osascript'),
      exitCode:
        quitRes && typeof quitRes === 'object' && typeof quitRes.exitCode === 'number' ? quitRes.exitCode : null,
      result: (quitRes && typeof quitRes === 'object' && quitRes.result) || 'timeout',
      message:
        quitRes && typeof quitRes === 'object' && typeof quitRes.message === 'string'
          ? _journal.sanitizeText(quitRes.message, ctx && ctx.home)
          : null,
      dialogInspected: Boolean(
        quitRes &&
        typeof quitRes === 'object' &&
        (quitRes.dialogInspected === true || quitRes.result === 'foreign-dialog'),
      ),
      k4Decision: (quitRes && typeof quitRes === 'object' && quitRes.dialogDecision) || 'none',
      busySessions: interruptedIds.length + skippedCount(d),
    };
    const qReason =
      'Claude Desktop did not quit' +
      (quitRes && typeof quitRes === 'object' && quitRes.message ? ': ' + quitRes.message : '') +
      ' [' +
      _desktopflow.formatQuitDetailFields(quitDetail) +
      ']';
    const noticeMsg = formatQuitFailedOwnerNotice(targetName, qReason, quitDetail);
    const noticeRes = await notifyOncePerEpisode(
      ctx,
      'quit-failed:' + targetName,
      function () {
        return notify('desktop-restart', noticeMsg);
      },
      { nowMs: now, cooldownMs: deps.quitNotifyCooldownMs },
    );
    return {
      state: 'quit-failed',
      reason: qReason,
      quitDetail: quitDetail,
      target: targetName,
      ownerNotified: !!noticeRes.sent,
      pending: failed,
    };
  }
  const put = await applyClosed();
  const a = put.answer === 'go' ? put.value : { ok: false, reason: put.reason };
  const openedAt = Date.now();
  if (!isRunning()) await open(); // reopen whatever happened: the user had it open
  // The restart cut these sessions, also when the login could not be swapped (then there is no new account).
  const swapped = !(a && a.ok === false);
  // The early record counted the sessions without an id already.
  const done = { skipped: early ? 0 : cut.skipped, to: swapped && acct0 ? acct0.target : null };
  writeResumeRecord(ctx, Object.assign({}, cut, done), { nowMs: now });
  if (gate && gateState) {
    try {
      gate.wake(ctx, gateMeta, gateState.owners || [], { nowMs: now });
    } catch (e) {
      /* waking is best effort */
    }
  }
  if (put.answer !== 'go') return heldBack(ctx, rec, put, now);
  if (a && a.outgoingUnsaved) return await refuseUnsaved(ctx, rec, a.reason, notify, applyOpts, now, true);
  if (!swapped) {
    await notify(
      'desktop-restart',
      'Claude Desktop restarted, but could not ' + what + ': ' + (a.reason || 'failed') + '.',
    );
    clearPending(ctx, rec); // retrying a failing apply every tick would restart the app every tick
    return { state: 'apply-failed', reason: a.reason || 'apply failed' };
  }
  clearPending(ctx, rec);
  if (acct0 && acct0.target) writeDesktopAccountUnknown(ctx, cacheOpts);
  // kept: the app was seen to keep the sign-in. Sessions at a limit can go on only then.
  const landed = async function (kept) {
    _log.log('desktop: restarted to ' + what + ' (idle: ' + d.reason + ')');
    recordChoice(ctx, acct0, now, deps);
    if (kept && atLimit.length && acct0)
      writeResumeRecord(ctx, { sessions: atLimit, from: onDesktop, to: acct0.target }, { nowMs: now });
    const waiting = acct0 && noteAfterSwitch(ctx, acct0.target, (kept ? atLimit : []).concat(interruptedIds));
    if (waiting) await notify('desktop-restart', waiting);
    return { state: 'restarted' };
  };
  // An app that did not come up says nothing about the sign-in: its cookies lie there untouched.
  const openWaitMs = deps.openWaitMs !== undefined ? deps.openWaitMs : 15000;
  for (let ms = 0; !isRunning() && ms < openWaitMs; ms += pollMs) await sleep(pollMs);
  if (!isRunning()) {
    const why = 'Claude Desktop did not reopen after the restart to ' + what + a.note;
    _log.log('desktop: ' + why);
    await notify('desktop-restart', why + '. Open it yourself.');
    return { state: 'open-failed', reason: why };
  }
  // The files are in place, but claude.ai may refuse the saved sign-in: then the app shows its sign-in screen.
  const watchSignIn = acct0 && acct0.target ? signInWatchOf(deps) : undefined;
  if (!watchSignIn) return landed(false);
  after.look = async function () {
    const kept = await watchSignIn(ctx, { since: openedAt, target: acct0.target });
    // The lock was free meanwhile. What the app shows after another switch by hand is no answer about this one.
    const chosen = _desktophold.movedSince(ctx, acct0.target, openedAt);
    if (chosen) {
      _log.log('desktop: restarted to ' + what + '; a person chose ' + chosen + ' since');
      return { state: 'restarted' };
    }
    if (kept !== false) return landed(kept === true);
    const reason = 'claude.ai refused the saved desktop sign-in of ' + acct0.target + a.note;
    _log.log('desktop: restarted to ' + what + ', but ' + reason);
    await notify(
      'desktop-restart',
      'Claude opened on its sign-in screen: the saved sign-in of ' +
        acct0.target +
        ' is no longer accepted. Sign in once' +
        a.note +
        '.',
    );
    return { state: 'sign-in-needed', reason: reason };
  };
  return { state: 'restarted' };
}

// Which saved profile the desktop app is signed into, and whether `target` has a saved desktop login.
// deps.desktopAccount(ctx) is the test seam. current === null means "cannot tell".
function appSurface(ctx, target, deps) {
  deps = deps || {};
  const hasLogin = (function () {
    try {
      return !!(ctx && ctx.appDataDir && _appauth.hasProfile(ctx, target));
    } catch {
      return false;
    }
  })();
  const current = (function () {
    try {
      return typeof deps.desktopAccount === 'function' ? deps.desktopAccount(ctx) || null : desktopAccountNow(ctx);
    } catch {
      return null;
    }
  })();
  // The token of one account beside the cookies of another is not "on" it: the switch has to be done again.
  return { hasLogin: hasLogin, current: current, on: current === target && !_appauth.switchUnfinished(ctx) };
}

// Why keyflip's agent must not move the app to `target` by itself, or null: the rules of the autoswitch service.
function refuseByAgent(ctx, target, current, agent) {
  const nowMs = agent.nowMs !== undefined ? agent.nowMs : Date.now();
  const minHours = cfg(ctx, 'desktop.minSwitchIntervalHours', 12);
  return (
    _desktophold.refuseAuto(ctx, target, { nowMs: nowMs, minHours: minHours, current: current }) ||
    _desktopflow.checkCooldown(ctx, target, nowMs, minHours, { skipInterval: agent.spent === true })
  );
}

// Move the desktop app (alone) to `target` through the agent and wait for the outcome, bounded by
// desktop.turnWaitSeconds plus a short slack. The CLI credential is never touched. The request is
// recorded first, so a crash or a quit that never succeeds leaves a visible pending switch and an open
// journal, not a half-done silent state.
// It can wait half an hour, so the caller must not hold the general lock: each step that needs it takes it.
// deps: everything processPendingAgent takes, plus tickMs (pause between ticks), sleep, slackSeconds, and asked (when the
// person gave the command: an account chosen after that stops it, state 'stopped').
// -> the last { state, reason?, pending? } from processPending, plus { waitedMs }.
async function switchViaAgent(ctx, target, deps) {
  deps = deps || {};
  const nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : Date.now;
  const started = nowFn();
  const turnWait = deps.turnWaitSeconds !== undefined ? deps.turnWaitSeconds : cfg(ctx, 'desktop.turnWaitSeconds', 600);
  const slack = deps.slackSeconds !== undefined ? deps.slackSeconds : 120;
  // The switch gate may hold the quit for a critical job on top of the turn-edge wait.
  const criticalWait =
    deps.criticalWaitSeconds !== undefined ? deps.criticalWaitSeconds : _switchgate.waitSecondsOf(ctx);
  const asking = deps.force ? deps.force.afterMs + deps.force.answerMs : 0;
  const tickMs = deps.tickMs !== undefined ? deps.tickMs : 2000;
  const wait = typeof deps.sleep === 'function' ? deps.sleep : sleep;
  let said = null;
  // Say why it waits (turn edge, switch gate) once per new reason, so a person is not left guessing.
  const say = function (why) {
    if (typeof deps.onDeferred !== 'function' || !why || why === said) return;
    said = why;
    deps.onDeferred(why);
  };
  // The person who started this switch is here to answer a Keychain dialog: the login it replaces is read with
  // consent, and the key is kept for this switch only.
  const tickDeps = Object.assign(
    { minSwitchIntervalHours: 0, enabled: true, allowKeychainPrompt: true, keyMemo: {}, hand: true },
    deps,
  );
  delete tickDeps.nowFn;
  delete tickDeps.onDeferred;
  let busy = _journal.listOpen(ctx)[0];
  let begun = started;
  // Claude was reopened for it, and another keyflip looks whether it stayed signed in: that is over in a minute.
  while (_journal.watchedElsewhere(busy)) {
    say('another keyflip is finishing a switch of the desktop app to ' + busy.target);
    await wait(tickMs);
    begun = nowFn(); // that wait does not count
    busy = _journal.listOpen(ctx)[0];
  }
  // A person chose another account after that switch began, so it is not made any more: let it close before this one.
  if (busy && _desktophold.movedSince(ctx, busy.target, busy.createdAt)) {
    await processPending(ctx, tickDeps);
    busy = _journal.listOpen(ctx)[0];
  }
  // Another desktop switch is already under way: never let it run in this one's name.
  if (busy && busy.target !== target) {
    return {
      state: 'busy',
      reason:
        'another desktop switch (to ' +
        busy.target +
        ') is in progress at step ' +
        busy.step +
        '; let it finish (keyflip agent status) or stop it with: keyflip agent abort',
      waitedMs: nowFn() - started,
    };
  }
  const deadline =
    begun + Math.max(Math.max(0, turnWait) * 1000, asking) + (Math.max(0, criticalWait) + Math.max(0, slack)) * 1000;
  const email = _profiles.email(ctx.configDir, target) || null;
  const mine = request(ctx, {
    kind: 'account',
    target: target,
    email: email,
    reason: 'manual',
    source: DESKTOP_MANUAL_SOURCE,
    hand: { afterMs: deps.force ? deps.force.afterMs : null }, // for the service, when this command ends without a flow
  });
  // A choice made from here on stops the flow; one made before it, but after this command was given, stops it here.
  const other = _guard.newerChoice(ctx, { target: target, asked: deps.asked });
  if (other) {
    clearPending(ctx, mine);
    return { state: 'stopped', reason: other.reason, waitedMs: nowFn() - started };
  }
  _forceafter.carry(ctx, { id: _forceafter.REQUEST, target: target });
  _log.log('desktop: switch to ' + target + ' requested (manual, through the agent)');
  let out;
  for (;;) {
    try {
      out = await processPending(ctx, tickDeps);
    } catch (e) {
      if (deps.force) deps.force.asker.close();
      throw e;
    }
    if (!out || out.state !== 'deferred') break;
    say(out.reason);
    // A keyflip clone (handover) blocks the quit until it is closed; waiting the turn bound does not help.
    if (/keyflip Claude instance is running/.test(String(out.reason || ''))) break;
    const open = deps.force && _journal.listOpen(ctx)[0];
    // A question that is up gets its full minute.
    if (nowFn() >= deadline && !(open && _forceafter.asking(ctx, open))) break;
    await wait(tickMs);
  }
  if (deps.force) {
    deps.force.asker.close();
    // From here on the background service goes on with it.
    const left = _journal.listOpen(ctx)[0];
    if (left && left.force && left.force.owner && left.force.owner.pid === process.pid)
      _journal.setForce(ctx, left.id, { owner: null });
  }
  // The flow that ran must be this one's (the open-flow check above makes that so; say it if not).
  if (out && out.flowTarget && out.flowTarget !== target) {
    return {
      state: 'busy',
      reason: 'the desktop agent ran a switch to ' + out.flowTarget,
      waitedMs: nowFn() - started,
    };
  }
  return Object.assign({}, out, { waitedMs: nowFn() - started });
}

export { formatQuitDetailFields } from './kfagent/desktopflow.js';
export {
  isIgnoredBusySession,
  detectedSessions,
  sessionsDetector,
  activityDetector,
  cpuDetector,
  composite,
  defaultDetector,
  request,
  processPending,
  revalidate,
  desktopAccountNow,
  detectDesktopLive,
  canCheckDesktop,
  refuseByAgent,
  notifyAutoOff,
  readDesktopAccountCache,
  writeDesktopAccountCache,
  writeDesktopAccountUnknown,
  DESKTOP_ACCOUNT_CACHE_FILE,
  migratePendingGateway,
  dropGatewayActions,
  readPending,
  markPendingExhausted,
  clearPending,
  dropAborted,
  resumePending,
  writeResumeRecord,
  readResume,
  desktopProcesses,
  isMainAppRunning,
  KINDS,
  withAside,
  asidesOfRun,
  keptNote,
  loginPut,
  asideText,
  PENDING_FILE,
  DESKTOP_QUOTA_SOURCE,
  DESKTOP_MANUAL_SOURCE,
  appSurface,
  switchViaAgent,
  quotaLineAllowed,
  workingSessions,
  keptOpen,
  instanceClose,
  instanceEnd,
  dropRefusedAuto,
  notifyOncePerEpisode,
  formatQuitFailedOwnerNotice,
  EPISODE_NOTIFY_COOLDOWN_MS,
  defaultNotify as notifyLoud,
};
