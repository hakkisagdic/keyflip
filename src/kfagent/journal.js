// Journaled state store for embedded desktop switch flows (<configDir>/agent/desktop/<id>.json).
// Stores step names, timestamps, sanitized session pointers, decisions, and outcomes — never
// tokens, cookies, UI trees, emails, or home-directory paths.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from '../fsutil.js';
import { redact } from '../redact.js';
import * as _log from '../log.js';
import * as _ledger from '../ledger.js';
import * as _forceafter from '../forceafter.js';
import { pidAlive } from '../pid.js';

const ID_RE = /^[A-Za-z0-9._-]+$/;
let idSeq = 0;
// A step that still waits for the same reason leaves one log line per this long, not one per tick.
const WAIT_LOG_REPEAT_MS = 10 * 60 * 1000;

function journalDir(ctx) {
  return path.join(ctx.configDir, 'agent', 'desktop');
}

function journalPath(ctx, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new Error('invalid desktop agent journal id');
  }
  return path.join(journalDir(ctx), id + '.json');
}

function sanitizeText(input, home) {
  if (input === null || input === undefined) return '';
  let s = redact(String(input));
  s = s.replace(/\b(?:ghp|gho|github_pat|xox[baprs]|tok)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]');
  if (home) {
    const prefixes = [String(home)];
    try {
      const rp = fs.realpathSync(home);
      if (rp && rp !== home) prefixes.push(rp);
    } catch {
      /* ignore */
    }
    prefixes.sort(function (a, b) {
      return b.length - a.length;
    });
    prefixes.forEach(function (p) {
      if (p && s.indexOf(p) !== -1) s = s.split(p).join('~');
    });
  }
  s = s.replace(/\/Users\/[^/\s"',;}\]]+/g, '[HOME]');
  s = s.replace(/\/home\/[^/\s"',;}\]]+/g, '[HOME]');
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s"',;}\]]+/g, '[HOME]');
  return s;
}

function sanitizeSession(sess, home) {
  if (!sess || typeof sess !== 'object') return null;
  const out = {};
  if (sess.sessionId !== undefined && sess.sessionId !== null) {
    out.sessionId = sanitizeText(sess.sessionId, home);
  }
  if (sess.cliSessionId !== undefined && sess.cliSessionId !== null) {
    out.cliSessionId = sanitizeText(sess.cliSessionId, home);
  }
  if (sess.title !== undefined && sess.title !== null) {
    out.title = sanitizeText(sess.title, home);
  }
  if (sess.cwd !== undefined && sess.cwd !== null) {
    out.cwd = sanitizeText(sess.cwd, home);
  }
  return out;
}

function readFileSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.id !== 'string' || !ID_RE.test(parsed.id)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function read(ctx, id) {
  return readFileSafe(journalPath(ctx, id));
}

function listAll(ctx) {
  const dir = journalDir(ctx);
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  files.forEach(function (f) {
    if (!f.endsWith('.json')) return;
    const rec = readFileSafe(path.join(dir, f));
    if (rec) out.push(rec);
  });
  out.sort(function (a, b) {
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
  return out;
}

function listOpen(ctx) {
  return listAll(ctx).filter(function (rec) {
    return rec.status === 'open';
  });
}

function writeRecord(ctx, rec) {
  atomicWrite(journalPath(ctx, rec.id), JSON.stringify(rec, null, 2) + '\n', 0o600);
  return rec;
}

function open(ctx, opts) {
  opts = opts || {};
  if (!opts.force && listOpen(ctx).length > 0) {
    throw new Error('an agent desktop flow is already open');
  }
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const id = opts.id || String(now) + '-' + process.pid + '-' + idSeq++;
  const rec = {
    version: 1,
    id: id,
    status: 'open',
    step: opts.step || 'prepare',
    target: opts.target || '',
    previous: opts.previous || null,
    previousOrg: opts.previousOrg || null,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    turnWaitStartedAt: null,
    notified: false,
    sessions: [],
    steps: {},
    decisions: {},
    result: null,
    reason: null,
  };
  // A flow autoswitch started says why, and the turn-edge bound it was given, so the notice a session
  // reads (desktopnotice.js) can name both. Manual flows keep the record exactly as before.
  if (typeof opts.trigger === 'string' && opts.trigger) {
    rec.trigger = sanitizeText(opts.trigger, ctx && ctx.home).slice(0, 60);
    if (typeof opts.turnWaitSeconds === 'number' && isFinite(opts.turnWaitSeconds)) {
      rec.turnWaitSeconds = opts.turnWaitSeconds;
    }
  }
  if (opts.force) rec.force = opts.force; // see setForce
  const saved = writeRecord(ctx, rec);
  ledgerStep(ctx, 'switch.request', saved, 'open', null);
  return saved;
}

// The ledger (ledger.js): one event per switch step. Bookkeeping steps (prepare, resume, the closing
// advance) are not switch steps and write nothing; a flow that closes without completing is switch.fail.
function ledgerStep(ctx, kind, rec, result, reason) {
  if (!kind) return;
  _ledger.append(ctx, {
    kind: kind,
    tool: 'claude-desktop',
    surface: 'desktop',
    account: rec.target || null,
    owner: rec.trigger ? 'keyflip:' + rec.trigger : null,
    result: result,
    reason: reason ? sanitizeText(reason, ctx && ctx.home) : null,
  });
}

function advance(ctx, id, step, update) {
  update = update || {};
  const rec = read(ctx, id);
  if (!rec) throw new Error('journal not found: ' + id);
  const now = update.nowMs !== undefined ? update.nowMs : Date.now();
  const home = ctx && ctx.home;
  const entry = {
    status: update.status || 'done',
    at: update.at !== undefined ? update.at : now, // when the step itself happened, if the caller knows
  };
  if (update.detail !== undefined && update.detail !== null) {
    entry.detail = sanitizeText(update.detail, home);
  }
  if (typeof update.startedAt === 'number') entry.startedAt = update.startedAt;
  rec.steps = rec.steps || {};
  const before = rec.steps[step] || {};
  const reasonBefore = rec.reason;
  rec.steps[step] = entry;
  rec.step = update.nextStep || step;
  if (update.put !== undefined) rec.put = update.put; // which login keyflip put into the app (appsignin.lastPut)
  if (update.previous !== undefined) rec.previous = update.previous;
  if (update.previousOrg !== undefined) rec.previousOrg = update.previousOrg;
  if (update.turnWaitStartedAt !== undefined) rec.turnWaitStartedAt = update.turnWaitStartedAt;
  if (update.restoreWaitStartedAt !== undefined) rec.restoreWaitStartedAt = update.restoreWaitStartedAt;
  if (update.exhaustedGraceStartedAt !== undefined) rec.exhaustedGraceStartedAt = update.exhaustedGraceStartedAt;
  // The switch gate's memory between ticks (switchgate.tick): when it started, which jobs it saw, whose.
  if (update.gate !== undefined) rec.gate = update.gate;
  if (update.notified !== undefined) rec.notified = !!update.notified;
  if (update.reason !== undefined) {
    rec.reason = update.reason === null ? null : sanitizeText(update.reason, home);
  }
  if (Array.isArray(update.sessions)) {
    rec.sessions = update.sessions
      .map(function (s) {
        return sanitizeSession(s, home);
      })
      .filter(Boolean);
  }
  // Ids of working sessions the turn edge let the restart proceed despite (exhausted grace or a
  // bounded wait). The resume record reads them after a completed restart; close() preserves them.
  if (Array.isArray(update.busySessions)) {
    rec.busySessions = update.busySessions
      .map(function (s) {
        return typeof s === 'string' ? sanitizeText(s, home) : '';
      })
      .filter(Boolean)
      .slice(0, 100);
  }
  // Ids of open sessions that stood at a usage limit when Claude was closed (limitstopped.js).
  if (Array.isArray(update.limitSessions))
    rec.limitSessions = update.limitSessions
      .filter((s) => typeof s === 'string' && s)
      .map((s) => sanitizeText(s, home))
      .slice(0, 100);
  if (update.busySkipped !== undefined) {
    const n = Number(update.busySkipped);
    rec.busySkipped = isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  if (update.decisions && typeof update.decisions === 'object') {
    rec.decisions = Object.assign({}, rec.decisions || {}, update.decisions);
  }
  rec.updatedAt = now;
  const repeated =
    entry.status === 'waiting' &&
    before.status === 'waiting' &&
    rec.reason === reasonBefore &&
    now >= before.loggedAt &&
    now - before.loggedAt < WAIT_LOG_REPEAT_MS;
  if (entry.status === 'waiting') entry.loggedAt = repeated ? before.loggedAt : now;
  const saved = writeRecord(ctx, rec);
  if (!repeated) stepLog(ctx, saved, step, entry.status, update.reason !== undefined ? saved.reason : null);
  ledgerStep(ctx, _ledger.DESKTOP_STEP_KINDS[step], saved, entry.status, saved.reason || entry.detail || null);
  return saved;
}

// Supervision: every step of a flow leaves one line in the keyflip log (what ran, with which outcome and,
// when it is waiting or failed, why). Profile names only; the text is sanitized like the journal itself.
function stepLog(ctx, rec, step, status, why) {
  _log.log(
    sanitizeText(
      'desktop agent: ' +
        step +
        ' ' +
        status +
        ' (flow ' +
        rec.id +
        ', target ' +
        (rec.target || '?') +
        ')' +
        (why ? ' — ' + why : ''),
      ctx && ctx.home,
    ),
  );
}

// What the flow knows about its working agents (the question itself: forceafter.js).
// { hand: started on a command line, afterMs: the --force-after given there or null, startedAt: since when they are
//   waited for, owner: { pid, at } the process that asks, cut: { sessions, skipped, count } what was cut already }
function setForce(ctx, id, force) {
  const rec = read(ctx, id);
  if (!rec) throw new Error('journal not found: ' + id);
  rec.force = Object.assign({}, rec.force, force);
  return writeRecord(ctx, rec);
}

// The copy of a login that the flow replaced and no account has. Written down at once, whatever becomes of the flow, and
// relative to keyflip's folder: the record holds no path of the person's home.
function addAside(ctx, id, dir) {
  const rec = read(ctx, id);
  if (!rec) return;
  rec.asides = (rec.asides || []).concat(path.relative(ctx.configDir, dir));
  try {
    writeRecord(ctx, rec);
  } catch {
    /* the app has to be opened again all the same, and keyflip's log names the copy too */
  }
}
function asidesOf(ctx, rec) {
  return ((rec && rec.asides) || []).map((dir) => path.resolve(ctx.configDir, dir));
}

// This process is looking at the app for the next `ms`: another one must not take the flow up meanwhile.
function watching(ctx, id, ms) {
  const rec = read(ctx, id);
  if (!rec) return;
  rec.watch = { pid: process.pid, until: Date.now() + ms };
  writeRecord(ctx, rec);
}
// Is another, living process looking at the app for this flow?
function watchedElsewhere(rec) {
  const w = rec && rec.watch;
  return !!(w && w.pid !== process.pid && w.until > Date.now() && pidAlive(w.pid));
}

function close(ctx, id, result, opts) {
  opts = opts || {};
  const rec = read(ctx, id);
  if (!rec) throw new Error('journal not found: ' + id);
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const home = ctx && ctx.home;
  rec.status = 'closed';
  rec.step = 'close';
  rec.result = result;
  rec.closedAt = now;
  rec.updatedAt = now;
  if (opts.reason !== undefined) {
    rec.reason = opts.reason === null ? null : sanitizeText(opts.reason, home);
  }
  rec.steps = rec.steps || {};
  rec.steps.close = { status: 'done', at: now, detail: sanitizeText(result, home) };
  const saved = writeRecord(ctx, rec);
  // Also when the quit failed: the request can be tried again, but that is another switch, which asks for itself.
  _forceafter.forget(ctx, id);
  stepLog(ctx, saved, 'close', result, saved.reason);
  // opts.ledger === false: the caller already wrote a richer switch.fail (the switch gate names the job).
  if (result !== 'completed' && opts.ledger !== false) ledgerStep(ctx, 'switch.fail', saved, result, saved.reason);
  return saved;
}

export {
  journalDir,
  open,
  read,
  advance,
  setForce,
  addAside,
  asidesOf,
  watching,
  watchedElsewhere,
  close,
  listOpen,
  listAll,
  sanitizeText,
  sanitizeSession,
};
