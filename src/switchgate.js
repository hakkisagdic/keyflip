// The switch gate: every keyflip switch that QUITS or restarts an agent app asks the runner first.
//
// A job started with `keyflip run --owner <tool>:<name>` can say it is inside a critical section (a push,
// a migration, a commit — see runner.js). Before keyflip quits Claude Desktop, a Kiro / ChatGPT / Cursor /
// Claude clone, or any other app it switches, it checks for running jobs that are in a critical section
// and either belong to that tool or have a process the quit would cut (runner.orphansAtRisk). While one
// is, the switch waits — up to desktop.criticalWaitSeconds (default 1800) — and writes switch.wait ledger
// events that name the job and its lock. On timeout the switch fails (switch.fail), changes nothing, and
// names the blocking job in its output and in `keyflip state`.
//
// Right before the quit, the at-risk list (the processes that die with the app) goes into the ledger as
// a switch.quit event, so what was cut is on record. After the reopen, every owner that waited or had a
// job cut is woken: through the tool's own resume path when it has one (Claude Desktop: desktopresume.js,
// driven by the desktop flow), otherwise with a notice file <configDir>/runner/notices/<owner>.json that
// the owner's agent can read. Each wake is recorded as switch.verify.
//
// CLI-only switches that never quit an app (the Claude Code credential swap) are not gated.
//
// Files (all 0600, under <configDir>/runner/):
//   gates/<tool>.json      the gate that is waiting right now (job, lock, since, limit) — `keyflip state`
//   gates/<tool>.last.json the last gate that timed out (who blocked it), until the next switch of that tool
//   cut/<stamp>-<tool>.json the full at-risk list of one quit (the ledger event carries a summary)
//   notices/<owner>.json   the "devam" notice for an owner without a resume path
import fs from 'fs';
import path from 'path';
import * as runner from './runner.js';
import * as ledger from './ledger.js';
import * as _config from './config.js';
import * as _spawnguard from './spawnguard.js';
import { atomicWrite } from './fsutil.js';

const DEFAULT_WAIT_SECONDS = 1800;
const DEFAULT_POLL_MS = 5000;

// The app a switch quits -> the runner tools whose jobs belong to it. A Claude Code session that runs
// inside Claude Desktop may name itself claude:<session>, so the desktop gate counts those too.
const OWNER_TOOLS = {
  'claude-desktop': ['claude-desktop', 'claude'],
  kiro: ['kiro'],
  cursor: ['cursor'],
  chatgpt: ['chatgpt', 'codex'],
  codex: ['codex', 'chatgpt'],
  agy: ['agy'],
  qoder: ['qoder'],
};

// keyflip instance adapters (instances.js) -> gate tool.
const INSTANCE_TOOLS = { claude: 'claude-desktop', kiro: 'kiro', chatgpt: 'chatgpt', cursor: 'cursor' };

function gateTool(tool) {
  const t = INSTANCE_TOOLS[tool] || tool;
  if (!OWNER_TOOLS[t]) throw new Error("no switch gate for tool '" + tool + "'");
  return t;
}

function waitSecondsOf(ctx, opts) {
  if (opts && typeof opts.limitSeconds === 'number' && isFinite(opts.limitSeconds))
    return Math.max(0, opts.limitSeconds);
  try {
    const v = _config.get(ctx, 'desktop.criticalWaitSeconds');
    return typeof v === 'number' && isFinite(v) ? Math.max(0, v) : DEFAULT_WAIT_SECONDS;
  } catch {
    return DEFAULT_WAIT_SECONDS;
  }
}

function gatesDir(ctx) {
  return path.join(runner.runnerDir(ctx), 'gates');
}
function gateFile(ctx, tool) {
  return path.join(gatesDir(ctx), tool + '.json');
}
function lastFile(ctx, tool) {
  return path.join(gatesDir(ctx), tool + '.last.json');
}
function noticesDir(ctx) {
  return path.join(runner.runnerDir(ctx), 'notices');
}
function cutDir(ctx) {
  return path.join(runner.runnerDir(ctx), 'cut');
}

// "<tool>:<name>" -> a file name that cannot escape the notices dir.
function ownerFileName(owner) {
  const s = String(owner || 'unknown')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120);
  return (s || 'unknown') + '.json';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n', 0o600);
}
function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* not there */
  }
}

// A lock path as people read it: under the home folder it is shown as ~/...
function lockLabel(ctx, lock) {
  if (!lock) return null;
  const s = String(lock);
  const home = ctx && ctx.home;
  if (home && s.indexOf(home + path.sep) === 0) return '~' + s.slice(home.length);
  return s;
}

// "j-... (lock ~/repo/.git/index.lock)" or "j-... (critical: flag)".
function describeBlocker(b) {
  if (!b) return '';
  const why = b.lock && b.reasons.indexOf('lock') !== -1 ? 'lock ' + b.lockLabel : 'critical: ' + b.reasons.join(',');
  return b.id + ' (' + why + ')';
}

// Default process seams: the real process table outside tests; an empty one under the test guard, so a
// test never scans (or reports) the developer's own apps unless it injects a table.
function procDeps(deps) {
  if (deps && deps.proc) return deps.proc;
  if (_spawnguard.active()) return { ps: [], cwdOf: () => null };
  return undefined;
}

// An array of processes at risk, or null when the process table could not be read: null is "unknown",
// never "nothing at risk" (a critical job of another tool may be cut by the quit).
function atRiskFor(ctx, tool, deps) {
  if (deps && typeof deps.atRisk === 'function') {
    try {
      const v = deps.atRisk(tool);
      return Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  }
  if (!runner.APP_BUNDLES[tool]) return [];
  try {
    const groups = runner.orphansAtRisk(ctx, { tool: tool }, procDeps(deps));
    if (!Array.isArray(groups)) return null;
    const out = [];
    groups.forEach(function (g) {
      (g.processes || []).forEach(function (p) {
        out.push(Object.assign({ app: g.app ? g.app.bundle : null }, p));
      });
    });
    return out;
  } catch {
    return null;
  }
}

/**
 * Read-only: what would the gate decide for a quit of `tool` right now?
 * @returns {{tool:string, decision:'go'|'wait', blocking:any[], atRisk:any[], untouched:any[]}}
 *   blocking  running jobs in a critical section that belong to the tool or have a process at risk
 *   atRisk    processes that die with the app (runner.orphansAtRisk)
 *   untouched running jobs of the tool that are NOT critical (they never hold a switch back)
 */
function check(ctx, tool, deps) {
  deps = deps || {};
  const t = gateTool(tool);
  const owners = OWNER_TOOLS[t];
  const atRiskList = atRiskFor(ctx, t, deps);
  // An unknown at-risk list must not read as "nothing at risk": every critical job holds the switch.
  const atRiskUnknown = atRiskList === null;
  const atRisk = atRiskList || [];
  let jobs;
  let jobsUnknown = false;
  try {
    jobs = typeof deps.jobs === 'function' ? deps.jobs() : runner.list(ctx, { running: true }, procDeps(deps));
    if (!Array.isArray(jobs)) jobsUnknown = true;
  } catch {
    jobs = [];
    jobsUnknown = true;
  }
  const cut = function (j) {
    return atRisk.some(function (p) {
      return p.pid === j.pid || (j.pgid > 1 && p.pgid === j.pgid);
    });
  };
  const blocking = [];
  const untouched = [];
  (jobsUnknown ? [] : jobs).forEach(function (j) {
    const mine = owners.indexOf(j.tool) !== -1;
    const risk = cut(j);
    if (!mine && !risk && !atRiskUnknown) return;
    if (j.inCritical) {
      const reasons = (j.criticalReasons || []).slice();
      if (atRiskUnknown && reasons.indexOf('at-risk-unknown') === -1) reasons.push('at-risk-unknown');
      blocking.push({
        id: j.id,
        owner: j.owner,
        tool: j.tool,
        label: j.label || null,
        pid: j.pid || null,
        lock: j.criticalLock || null,
        lockLabel: lockLabel(ctx, j.criticalLock),
        reasons: reasons,
        atRisk: risk,
      });
    } else if (mine || risk) {
      untouched.push({ id: j.id, owner: j.owner, tool: j.tool, atRisk: risk });
    }
  });
  // The job list itself could not be read: we cannot name the critical job, but we must not quit either.
  if (jobsUnknown) {
    blocking.push({
      id: 'unknown',
      owner: 'unknown',
      tool: t,
      label: null,
      pid: null,
      lock: null,
      lockLabel: null,
      reasons: ['jobs-unknown'],
      atRisk: false,
    });
  }
  return {
    tool: t,
    decision: blocking.length ? 'wait' : 'go',
    blocking: blocking,
    atRisk: atRisk,
    untouched: untouched,
    atRiskUnknown: atRiskUnknown,
    jobsUnknown: jobsUnknown,
  };
}

function ledgerWait(ctx, meta, b, limitSeconds, result) {
  ledger.append(ctx, {
    kind: 'switch.wait',
    tool: meta.tool,
    surface: meta.surface || 'app',
    account: meta.account || null,
    owner: b.owner,
    job_id: b.id,
    pid: b.pid || null,
    result: result,
    reason:
      result === 'released'
        ? 'job ' + describeBlocker(b) + ' left its critical section'
        : 'waiting for job ' + describeBlocker(b) + ' owned by ' + b.owner + ', up to ' + limitSeconds + 's',
  });
}

/**
 * One gate step for a caller that ticks (the desktop flow): decides, writes the ledger and the gate file.
 * state carries what the previous tick saw: { startedAt, seen: [jobId], owners: [{owner, jobs, why}] }.
 * -> { state: 'clear'|'wait'|'timeout', blocker?, reason?, gate: nextState, check }
 */
function tick(ctx, meta, state, opts) {
  opts = opts || {};
  const t = gateTool(meta.tool);
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const limitSeconds = waitSecondsOf(ctx, opts);
  const c = typeof opts.check === 'function' ? opts.check(t) : check(ctx, t, opts.deps);
  const prev = state || {};
  const seen = Array.isArray(prev.seen) ? prev.seen.slice() : [];
  const owners = Array.isArray(prev.owners) ? prev.owners.map((o) => Object.assign({}, o)) : [];
  const m = { tool: t, surface: meta.surface, account: meta.account };
  if (!c.blocking.length) {
    // Jobs that held this switch back and are gone now: say so once.
    (prev.blocking || []).forEach(function (b) {
      ledgerWait(ctx, m, b, limitSeconds, 'released');
    });
    removeFile(gateFile(ctx, t));
    removeFile(lastFile(ctx, t));
    return {
      state: 'clear',
      check: c,
      gate: {
        startedAt: prev.startedAt || null,
        seen: seen,
        owners: owners,
        blocking: [],
        waitedMs: prev.startedAt ? nowMs - prev.startedAt : 0,
      },
    };
  }
  const startedAt = typeof prev.startedAt === 'number' ? prev.startedAt : nowMs;
  c.blocking.forEach(function (b) {
    if (seen.indexOf(b.id) === -1) {
      seen.push(b.id);
      ledgerWait(ctx, m, b, limitSeconds, 'critical');
    }
    let o = owners.find((x) => x.owner === b.owner);
    if (!o) owners.push((o = { owner: b.owner, tool: b.tool, jobs: [], why: 'waited' }));
    if (o.jobs.indexOf(b.id) === -1) o.jobs.push(b.id);
  });
  const first = c.blocking[0];
  const next = { startedAt: startedAt, seen: seen, owners: owners, blocking: c.blocking, waitedMs: nowMs - startedAt };
  if (nowMs - startedAt >= limitSeconds * 1000) {
    const reason =
      'job ' +
      describeBlocker(first) +
      ' owned by ' +
      first.owner +
      ' did not leave its critical section within ' +
      limitSeconds +
      's; nothing was changed';
    removeFile(gateFile(ctx, t));
    try {
      writeJson(lastFile(ctx, t), {
        tool: t,
        account: meta.account || null,
        result: 'timeout',
        job: first.id,
        owner: first.owner,
        lock: first.lockLabel,
        reasons: first.reasons,
        since: new Date(startedAt).toISOString(),
        at: new Date(nowMs).toISOString(),
        limitSeconds: limitSeconds,
        text: 'switch failed: ' + reason,
      });
    } catch {
      /* state is best effort; the ledger and the output carry it too */
    }
    if (!opts.noFailEvent) {
      ledger.append(ctx, {
        kind: 'switch.fail',
        tool: t,
        surface: meta.surface || 'app',
        account: meta.account || null,
        owner: first.owner,
        job_id: first.id,
        pid: first.pid || null,
        result: 'critical-timeout',
        reason: reason,
      });
    }
    return { state: 'timeout', blocker: first, reason: reason, gate: next, check: c };
  }
  try {
    writeJson(gateFile(ctx, t), {
      tool: t,
      account: meta.account || null,
      surface: meta.surface || 'app',
      job: first.id,
      owner: first.owner,
      lock: first.lockLabel,
      reasons: first.reasons,
      blocking: c.blocking.map((b) => b.id),
      since: new Date(startedAt).toISOString(),
      limitSeconds: limitSeconds,
      until: new Date(startedAt + limitSeconds * 1000).toISOString(),
    });
  } catch {
    /* best effort */
  }
  return {
    state: 'wait',
    blocker: first,
    reason: 'waiting for ' + describeBlocker(first) + ', up to ' + limitSeconds + 's',
    gate: next,
    check: c,
  };
}

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

/**
 * Block until no critical job holds `tool`, or the limit passes. For one-shot callers (instance launch
 * and kill, a direct quit). opts: limitSeconds, pollMs, now(), sleep(ms), onWait(text), check, deps.
 * -> { ok: true, waitedMs, gate } | { ok: false, timeout: true, blocker, reason, gate }
 */
async function waitClear(ctx, meta, opts) {
  opts = opts || {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const nap = typeof opts.sleep === 'function' ? opts.sleep : sleep;
  const pollMs = typeof opts.pollMs === 'number' ? opts.pollMs : DEFAULT_POLL_MS;
  let state = null;
  let said = null;
  for (;;) {
    const r = tick(ctx, meta, state, Object.assign({}, opts, { nowMs: now() }));
    state = r.gate;
    if (r.state === 'clear') return { ok: true, waitedMs: state.waitedMs || 0, gate: state, check: r.check };
    if (r.state === 'timeout') return { ok: false, timeout: true, blocker: r.blocker, reason: r.reason, gate: state };
    if (typeof opts.onWait === 'function' && said !== r.blocker.id) {
      said = r.blocker.id;
      opts.onWait(r.reason);
    }
    await nap(pollMs);
  }
}

/**
 * Right before the quit: the processes that die with the app go into the ledger (switch.quit, a summary
 * in reason) and, in full, into runner/cut/<stamp>-<tool>.json. Returns { count, file }.
 */
function recordQuit(ctx, meta, atRisk, opts) {
  opts = opts || {};
  const t = gateTool(meta.tool);
  const list = Array.isArray(atRisk) ? atRisk : [];
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  let file = null;
  if (list.length) {
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
    file = path.join(cutDir(ctx), stamp + '-' + t + '.json');
    try {
      writeJson(file, {
        tool: t,
        account: meta.account || null,
        at: new Date(nowMs).toISOString(),
        processes: list.map(function (p) {
          return {
            pid: p.pid,
            pgid: p.pgid,
            age: p.age || null,
            cwd: p.cwd || null,
            command: ledger.scrub(p.command, null, 400),
          };
        }),
      });
    } catch {
      file = null;
    }
  }
  const summary = list
    .map(function (p) {
      const cmd = String(p.command || '').split(/\s+/)[0] || '?';
      return p.pid + ':' + path.basename(cmd);
    })
    .join(', ');
  ledger.append(ctx, {
    kind: 'switch.quit',
    tool: t,
    surface: meta.surface || 'app',
    account: meta.account || null,
    result: 'at-risk:' + list.length,
    reason: list.length
      ? (file ? 'full list runner/cut/' + path.basename(file) + '; ' : '') + summary
      : 'no process at risk',
  });
  return { count: list.length, file: file };
}

/**
 * After the reopen: wake every owner that waited or had a job cut, and record each wake (switch.verify).
 *   owners   [{ owner, tool, jobs: [id], why: 'waited'|'cut' }]
 *   resumed  for Claude Desktop: the sessions desktopresume.js resumed / failed ({resumed:[], failed:[]})
 * An owner whose session the desktop resume path resumed counts as woken through it; every other owner
 * gets a notice file. -> [{ owner, via: 'resume'|'notice', result }]
 */
function wake(ctx, meta, owners, opts) {
  opts = opts || {};
  const t = gateTool(meta.tool);
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const res = opts.resumed || {};
  const names = function (list) {
    const out = [];
    (list || []).forEach(function (s) {
      if (!s) return;
      ['sessionId', 'cliSessionId', 'title'].forEach(function (k) {
        if (typeof s[k] === 'string' && s[k]) out.push(s[k]);
      });
    });
    return out;
  };
  const resumedNames = names(res.resumed);
  const out = [];
  // 1. Every session the tool's own resume path knows (Claude Desktop: the flow's session snapshot).
  (res.resumed || []).forEach(function (s) {
    out.push({ owner: t + ':' + (s.sessionId || s.cliSessionId || s.title), via: 'resume', result: 'resumed' });
  });
  (res.unverified || []).forEach(function (s) {
    out.push({ owner: t + ':' + (s.sessionId || s.cliSessionId || s.title), via: 'resume', result: 'unverified' });
  });
  (res.failed || []).forEach(function (s) {
    out.push({
      owner: t + ':' + ((s && (s.sessionId || s.cliSessionId || s.title)) || 'untitled'),
      via: 'resume',
      result: 'failed',
    });
  });
  // 2. Every owner that waited or had a job cut.
  (owners || []).forEach(function (o) {
    if (!o || !o.owner) return;
    const name = String(o.owner).slice(String(o.owner).indexOf(':') + 1);
    if (resumedNames.indexOf(name) !== -1) {
      out.push({ owner: o.owner, via: 'resume', result: 'resumed', jobs: o.jobs || [] });
      return;
    }
    const notice = {
      owner: o.owner,
      tool: o.tool || null,
      message: 'devam',
      text:
        'keyflip switched ' +
        t +
        (meta.account ? ' to ' + meta.account : '') +
        '. ' +
        (o.why === 'cut' ? 'Your job(s) were cut by the quit: ' : 'The switch waited for your job(s): ') +
        (o.jobs || []).join(', ') +
        '. Continue (devam) where you left off; check `keyflip run status <id>`.',
      switched: { tool: t, account: meta.account || null },
      jobs: o.jobs || [],
      why: o.why || 'waited',
      at: new Date(nowMs).toISOString(),
    };
    let result = 'notice';
    try {
      writeJson(path.join(noticesDir(ctx), ownerFileName(o.owner)), notice);
    } catch {
      result = 'notice-failed';
    }
    out.push({ owner: o.owner, via: 'notice', result: result, jobs: o.jobs || [] });
  });
  out.forEach(function (w) {
    ledger.append(ctx, {
      kind: 'switch.verify',
      tool: t,
      surface: meta.surface || 'app',
      account: meta.account || null,
      owner: w.owner,
      job_id: w.jobs && w.jobs.length === 1 ? w.jobs[0] : null,
      result: w.via + ':' + w.result,
      reason:
        w.via === 'notice'
          ? 'devam notice written to runner/notices/' + ownerFileName(w.owner)
          : 'devam through the resume path',
    });
  });
  return out;
}

// Owners whose runner job had a process in the at-risk list (cut by the quit).
function cutOwners(c) {
  const out = [];
  ((c && c.untouched) || []).forEach(function (j) {
    if (!j.atRisk) return;
    let o = out.find((x) => x.owner === j.owner);
    if (!o) out.push((o = { owner: j.owner, tool: j.tool, jobs: [], why: 'cut' }));
    o.jobs.push(j.id);
  });
  return out;
}

function mergeOwners(a, b) {
  const out = (a || []).map((o) => Object.assign({}, o, { jobs: (o.jobs || []).slice() }));
  (b || []).forEach(function (o) {
    const hit = out.find((x) => x.owner === o.owner);
    if (!hit) out.push(Object.assign({}, o, { jobs: (o.jobs || []).slice() }));
    else
      (o.jobs || []).forEach(function (j) {
        if (hit.jobs.indexOf(j) === -1) hit.jobs.push(j);
      });
  });
  return out;
}

/**
 * The whole gate for a one-shot quit: wait (waitClear), then record the at-risk list (recordQuit).
 * meta: { tool, account, surface }. -> { ok: true, meta, gate, check } | { ok: false, reason, blocker }
 */
async function beforeQuit(ctx, meta, opts) {
  const m = Object.assign({ surface: 'app' }, meta, { tool: gateTool(meta.tool) });
  const r = await waitClear(ctx, m, opts);
  if (!r.ok) return { ok: false, reason: r.reason, blocker: r.blocker };
  recordQuit(ctx, m, r.check ? r.check.atRisk : []);
  return { ok: true, meta: m, gate: r.gate, check: r.check };
}

/** After the reopen of a one-shot quit: wake the owners that waited or were cut. Never throws. */
function afterReopen(ctx, g, opts) {
  if (!g || !g.ok) return [];
  try {
    return wake(ctx, g.meta, mergeOwners(g.gate && g.gate.owners, cutOwners(g.check)), opts || {});
  } catch {
    return [];
  }
}

/**
 * Gates for `keyflip state`: the ones waiting now (with the sentence the item asks for) and the last
 * timeout per tool. Read-only.
 */
function states(ctx) {
  let files;
  try {
    files = fs.readdirSync(gatesDir(ctx));
  } catch {
    return { waiting: [], failed: [] };
  }
  const waiting = [];
  const failed = [];
  files.sort().forEach(function (f) {
    const j = readJson(path.join(gatesDir(ctx), f));
    if (!j) return;
    if (/\.last\.json$/.test(f)) {
      failed.push(j);
      return;
    }
    if (!/\.json$/.test(f)) return;
    j.text =
      'waiting for ' +
      j.job +
      ' (' +
      (j.lock || 'critical: ' + (j.reasons || []).join(',')) +
      ') since ' +
      j.since +
      ', up to ' +
      j.until;
    waiting.push(j);
  });
  return { waiting: waiting, failed: failed };
}

/**
 * A dry run's view of the gate, written to nothing. -> { tool, decision, text, blocking, atRisk, limitSeconds }
 */
function plan(ctx, tool, opts) {
  opts = opts || {};
  const c = typeof opts.check === 'function' ? opts.check(gateTool(tool)) : check(ctx, tool, opts.deps);
  const limitSeconds = waitSecondsOf(ctx, opts);
  const text =
    c.decision === 'wait'
      ? 'would wait up to ' +
        limitSeconds +
        's for ' +
        c.blocking
          .map(function (b) {
            return describeBlocker(b) + ' owned by ' + b.owner;
          })
          .join(', ') +
        ' before quitting ' +
        c.tool
      : 'no critical job holds ' +
        c.tool +
        '; it would quit right away' +
        (c.atRisk.length ? ' (' + c.atRisk.length + ' process(es) at risk)' : '');
  return {
    tool: c.tool,
    decision: c.decision,
    text: text,
    limitSeconds: limitSeconds,
    blocking: c.blocking,
    atRisk: c.atRisk.length,
  };
}

export {
  OWNER_TOOLS,
  INSTANCE_TOOLS,
  DEFAULT_WAIT_SECONDS,
  gateTool,
  check,
  tick,
  waitClear,
  beforeQuit,
  afterReopen,
  recordQuit,
  wake,
  cutOwners,
  mergeOwners,
  states,
  plan,
  describeBlocker,
  ownerFileName,
  waitSecondsOf,
};
