// The keyflip ledger: one append-only, queryable record of everything keyflip does — jobs the runner
// starts and stops, every step of an account switch, captures, renewals and autoswitch ticks — so an
// agent in ANY tool (Claude, Kiro, agy, Qoder, Cursor, Codex, a script) can ask "what happened, and
// what is going on now" instead of guessing.
//
// <configDir>/ledger/YYYY-MM.jsonl (UTC month of the event), one JSON object per line, mode 0600.
// Twelve monthly files are kept; older ones are removed when a new month's file is started.
//
// Privacy is by construction, not by convention: only the ten whitelisted fields are ever written
// (ts, kind, tool, account, surface, owner, job_id, pid, result, reason), every string goes through the
// secret redactor plus the token patterns below, an email address becomes the account slug it belongs
// to (or "[email]"), and reason is capped. A job's command line and environment never reach the ledger.
//
// The human log (log.js -> logs/keyflip.log) is separate and unchanged. Writing to the ledger never
// throws: a full disk must not break a switch.
import fs from 'fs';
import path from 'path';
import { redact } from './redact.js';
import * as profiles from './profiles.js';
import { isMissing, unreadable } from './readfault.js';

const KINDS = [
  'job.start',
  'job.wait',
  'job.exit',
  'job.class',
  'job.light',
  'job.unlight',
  'job.stop',
  'job.critical.enter',
  'job.critical.leave',
  'job.orphan-idle',
  'job.orphan-stop',
  'job.orphan-active',
  'job.orphan-busy',
  'runner.flag',
  'runner.slow',
  'run.priority',
  'switch.request',
  'switch.wait',
  'switch.quit',
  'switch.swap',
  'switch.open',
  'switch.verify',
  'switch.fail',
  'account.capture',
  'account.refresh',
  'autoswitch.tick',
  'agent.tick',
  'agent.switch',
  'mcp.switch',
  'pace.limit',
  'pace.clear',
  'limit.switch',
  'limit.resume',
  'desktop.switch',
  'desktop.resume-pending',
  'desktop.quit-press',
  'pace.pick',
  'needs-human',
  'daemon.start',
  'daemon.stop',
  'daemon.part',
  'agent.summary',
  'proxy.park',
  'proxy.guard',
  'mcp.staleDelegate',
  'ane.fallback',
  'pool.parked',
  'pool.reset',
  'pool.switch',
  'pool.burn-risk',
  'compute.idle',
];
const FIELDS = ['ts', 'kind', 'tool', 'account', 'surface', 'owner', 'job_id', 'pid', 'result', 'reason'];
const KEEP_MONTHS = 12;
const MAX_REASON = 300;
const MAX_FIELD = 120;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function ledgerDir(ctx) {
  return path.join(ctx.configDir, 'ledger');
}

function monthOf(ms) {
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

function fileFor(ctx, ms) {
  return path.join(ledgerDir(ctx), monthOf(ms) + '.jsonl');
}

// email -> account slug, built once per write from the saved profiles. Never throws.
function emailMap(ctx) {
  const map = {};
  try {
    profiles.list(ctx.configDir).forEach(function (name) {
      const em = profiles.email(ctx.configDir, name);
      if (em) map[String(em).toLowerCase()] = name;
    });
  } catch {
    /* no profiles: every email becomes [email] */
  }
  return map;
}

// Secrets and prompt-ish payloads out of one string. Emails become the slug of the account they
// belong to, or "[email]".
function scrub(s, emails, max) {
  if (s === null || s === undefined) return null;
  let out = redact(String(s));
  out = out.replace(/\b(?:ghp|gho|ghs|ghu|github_pat|xox[baprs]|glpat|npm)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  out = out.replace(
    /\b(password|passwd|pwd|token|secret|api[_-]?key|cookie|session[_-]?key)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1$2[REDACTED]',
  );
  // A long mixed-case opaque run (base64/base64url) is a credential far more often than it is a word;
  // slugs, ids and paths are lower-case or broken by "/" and ".", so they survive.
  out = out.replace(
    /(?<![A-Za-z0-9_+=-])(?=[A-Za-z0-9_+=-]*[0-9])(?=[A-Za-z0-9_+=-]*[A-Z])(?=[A-Za-z0-9_+=-]*[a-z])[A-Za-z0-9_+=-]{32,}/g,
    '[REDACTED]',
  );
  out = out.replace(EMAIL_RE, function (m) {
    return (emails && emails[m.toLowerCase()]) || '[email]';
  });
  out = out.replace(/[\r\n\t]+/g, ' ');
  if (out.length > max) out = out.slice(0, max - 1) + '…';
  return out;
}

// One sanitized event in canonical field order; unknown keys are dropped. null when kind is unknown.
function normalize(ctx, ev, nowMs) {
  if (!ev || KINDS.indexOf(ev.kind) === -1) return null;
  const emails = emailMap(ctx);
  const out = {};
  FIELDS.forEach(function (k) {
    if (k === 'ts') {
      out.ts = new Date(nowMs).toISOString();
      return;
    }
    const v = ev[k];
    if (k === 'pid') {
      out.pid = typeof v === 'number' && isFinite(v) && v > 0 ? Math.floor(v) : null;
      return;
    }
    if (k === 'kind') {
      out.kind = ev.kind;
      return;
    }
    out[k] =
      v === undefined || v === null || v === '' ? null : scrub(v, emails, k === 'reason' ? MAX_REASON : MAX_FIELD);
  });
  return out;
}

// Keep the newest KEEP_MONTHS monthly files; called when a month's file is first created.
function prune(ctx, nowMs) {
  try {
    const files = fs.readdirSync(ledgerDir(ctx)).filter(function (f) {
      return /^\d{4}-\d{2}\.jsonl$/.test(f);
    });
    const d = new Date(nowMs);
    const cutoff = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (KEEP_MONTHS - 1), 1));
    const cut = monthOf(cutoff.getTime());
    files.forEach(function (f) {
      if (f.slice(0, 7) < cut) fs.rmSync(path.join(ledgerDir(ctx), f), { force: true });
    });
  } catch {
    /* pruning is best effort */
  }
}

function nowMsOf(ctx, opts) {
  if (opts && typeof opts.nowMs === 'number') return opts.nowMs;
  if (ctx && typeof ctx.ledgerNowMs === 'function') return ctx.ledgerNowMs();
  return Date.now();
}

/**
 * Append one event. Returns the line written, or null (unknown kind / write failed). Never throws.
 * @param {any} ctx
 * @param {{kind:string, tool?:string, account?:string, surface?:string, owner?:string, job_id?:string, pid?:number, result?:string, reason?:string}} ev
 * @param {{nowMs?:number}} [opts]
 */
function append(ctx, ev, opts) {
  try {
    if (!ctx || !ctx.configDir) return null;
    const nowMs = nowMsOf(ctx, opts);
    const line = normalize(ctx, ev, nowMs);
    if (!line) return null;
    const file = fileFor(ctx, nowMs);
    const fresh = !fs.existsSync(file);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 });
    if (fresh) prune(ctx, nowMs);
    return line;
  } catch {
    return null;
  }
}

// "2h", "30m", "45s", "7d", "1w", or an ISO date -> epoch ms. null when unparseable.
function parseSince(s, nowMs) {
  if (s === null || s === undefined || s === '') return null;
  if (typeof s === 'number') return s;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i.exec(String(s).trim());
  if (m) {
    const n = parseFloat(m[1]);
    const unit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2].toLowerCase()];
    return (nowMs === undefined ? Date.now() : nowMs) - n * unit;
  }
  const t = Date.parse(String(s));
  return isNaN(t) ? null : t;
}

function readFile(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(function (l) {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    if (isMissing(e)) return []; // pruned between the listing and the read
    throw unreadable('the ledger', file, e);
  }
}

// kind filter: exact ("job.start"), a family ("job" or "job.*" matches job.start, job.critical.enter).
function kindMatches(filter, kind) {
  if (!filter) return true;
  const f = String(filter).replace(/\.\*$/, '');
  return kind === f || String(kind).indexOf(f + '.') === 0;
}

/**
 * Events, oldest first, filtered. Read-only. Throws when the ledger is there and cannot be read.
 * @param {any} ctx
 * @param {{since?:string|number, until?:string|number, tool?:string, kind?:string, owner?:string, account?:string, job?:string, limit?:number, nowMs?:number}} [q]
 */
function query(ctx, q) {
  q = q || {};
  const nowMs = typeof q.nowMs === 'number' ? q.nowMs : Date.now();
  const since = parseSince(q.since, nowMs);
  if (q.since && since === null)
    throw new Error("cannot read --since '" + q.since + "' (use 2h, 30m, 7d or an ISO date)");
  const until = parseSince(q.until, nowMs);
  let files;
  try {
    files = fs
      .readdirSync(ledgerDir(ctx))
      .filter(function (f) {
        return /^\d{4}-\d{2}\.jsonl$/.test(f);
      })
      .sort();
  } catch (e) {
    if (!isMissing(e)) throw unreadable('the ledger', ledgerDir(ctx), e);
    files = [];
  }
  if (since !== null) {
    const first = monthOf(since);
    files = files.filter(function (f) {
      return f.slice(0, 7) >= first;
    });
  }
  // owner matches the whole owner ("kiro:test") or its tool part ("kiro") or its name part ("test").
  const ownerOk = function (o) {
    if (!q.owner) return true;
    if (!o) return false;
    if (o === q.owner) return true;
    const i = o.indexOf(':');
    return i !== -1 && (o.slice(0, i) === q.owner || o.slice(i + 1) === q.owner);
  };
  let out = [];
  files.forEach(function (f) {
    readFile(path.join(ledgerDir(ctx), f)).forEach(function (ev) {
      const t = Date.parse(ev.ts);
      if (since !== null && !(t >= since)) return;
      if (until !== null && !(t <= until)) return;
      if (q.tool && ev.tool !== q.tool) return;
      if (!kindMatches(q.kind, ev.kind)) return;
      if (!ownerOk(ev.owner)) return;
      if (q.account && ev.account !== q.account) return;
      if (q.job && ev.job_id !== q.job) return;
      out.push(ev);
    });
  });
  out.sort(function (a, b) {
    return a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0;
  });
  const limit = parseInt(String(q.limit), 10);
  if (limit > 0 && out.length > limit) out = out.slice(-limit);
  return out;
}

// The desktop agent's journal steps -> ledger kinds. One step call, one event; steps that are
// bookkeeping (prepare, resume, the closing advance) are not switch steps and write nothing.
const DESKTOP_STEP_KINDS = {
  notice: 'switch.wait',
  turn_edge: 'switch.wait',
  quit: 'switch.quit',
  swap: 'switch.swap',
  open: 'switch.open',
  verify: 'switch.verify',
};

export { KINDS, FIELDS, KEEP_MONTHS, DESKTOP_STEP_KINDS, ledgerDir, append, query, parseSince, scrub, monthOf };
