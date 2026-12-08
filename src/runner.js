// keyflip runner: long jobs that live OUTSIDE every agent app.
//
// A background job an agent starts from its session is a child of that session; when the app quits
// (an account switch closes Claude Desktop, Kiro, agy, Qoder, Cursor or Codex) the job dies with it.
// `keyflip run --owner <tool>:<name> -- <cmd...>` hands the command to one long-lived runner instead
// (launchd agent dev.keyflip.runner, or `keyflip run serve` under any service manager). The runner
// starts the job in its OWN process group (setsid), so the job's parent is the runner, never the caller,
// and nothing about it is tied to the tool that asked.
//
// State, all under <configDir>/runner/ and all 0600:
//   jobs/<id>.json      one record per live or recent job (owner, tool, label, pid, pgid, start, cwd,
//                       command, critical, state, exit code) — survives a restart of the runner, which
//                       re-adopts live jobs;
//   jobs-done/<id>.json archived finished records older than the keep window;
//   queue/<id>.json     a start request (with the caller's environment) the runner consumes and deletes;
//   logs/<id>.log       the job's stdout+stderr unless --log names another file;
//   runner.json         the serving runner's pid.
//
// `stop` signals only the process group recorded at start (after checking the leader is still the
// process that was started). There is no pattern matching anywhere: pkill/killall are never used.
// Every job step writes exactly one ledger event (ledger.js).
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn as nodeSpawn } from 'child_process';
import { run as execRun } from './exec.js';
import { atomicWrite } from './fsutil.js';
import { redact } from './redact.js';
import * as ledger from './ledger.js';
import * as selfbin from './selfbin.js';
import * as _keyflipd from './keyflipd.js';
import * as _config from './config.js';
import { pidAlive } from './pid.js';

const TOOLS = ['claude', 'claude-desktop', 'kiro', 'agy', 'qoder', 'cursor', 'codex', 'chatgpt', 'script', 'other'];
const LABEL = 'dev.keyflip.runner';
const SUBCOMMANDS = [
  'status',
  'logs',
  'wait',
  'stop',
  'list',
  'critical',
  'orphans-at-risk',
  'serve',
  'install',
  'uninstall',
  'service',
];
const ID_RE = /^j-\d{8}-\d{6}-[0-9a-f]{6}$/;
const LIVE = ['queued', 'running'];
const STALE_REQUEST_MS = 10 * 60 * 1000;
const DEFAULT_KEEP_DONE_HOURS = 48;
const ARCHIVE_INTERVAL_MS = 60 * 60 * 1000;

// ---- paths ------------------------------------------------------------------------------------------

function runnerDir(ctx) {
  return path.join(ctx.configDir, 'runner');
}
function jobsDir(ctx) {
  return path.join(runnerDir(ctx), 'jobs');
}
function jobsDoneDir(ctx) {
  return path.join(runnerDir(ctx), 'jobs-done');
}
function queueDir(ctx) {
  return path.join(runnerDir(ctx), 'queue');
}
function logsDir(ctx) {
  return path.join(runnerDir(ctx), 'logs');
}
function runnerFile(ctx) {
  return path.join(runnerDir(ctx), 'runner.json');
}
function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error("not a job id: '" + id + "' (see: keyflip run list)");
  return id;
}
function jobFile(ctx, id) {
  return path.join(jobsDir(ctx), checkId(id) + '.json');
}
function jobDoneFile(ctx, id) {
  return path.join(jobsDoneDir(ctx), checkId(id) + '.json');
}

function newId(nowMs) {
  const d = new Date(nowMs);
  const p = function (n) {
    return String(n).padStart(2, '0');
  };
  return (
    'j-' +
    d.getUTCFullYear() +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    '-' +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) +
    '-' +
    crypto.randomBytes(3).toString('hex')
  );
}

// ---- owner ------------------------------------------------------------------------------------------

// "<tool>:<session-or-name>" -> { owner, tool, name }. The tool must be a known one; nothing below
// treats any tool specially.
function parseOwner(s) {
  const str = String(s || '').trim();
  const i = str.indexOf(':');
  const tool = i === -1 ? str : str.slice(0, i);
  const name = i === -1 ? '' : str.slice(i + 1);
  if (TOOLS.indexOf(tool) === -1)
    throw new Error(
      '--owner must be <tool>:<session-or-name> with tool one of: ' + TOOLS.join(', ') + " (got '" + str + "')",
    );
  if (!name || name.length > 120 || /[\r\n\0]/.test(name))
    throw new Error("--owner needs a session or name after the tool, e.g. '" + tool + ":nightly-build'");
  return { owner: tool + ':' + name, tool: tool, name: name };
}

function ownerMatches(filter, rec) {
  if (!filter) return true;
  return rec.owner === filter || rec.tool === filter || rec.ownerName === filter;
}

// ---- records ----------------------------------------------------------------------------------------

function readJobFile(file, id) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && j.id === id ? j : null;
  } catch {
    return null;
  }
}
function readJobLive(ctx, id) {
  return readJobFile(jobFile(ctx, id), id);
}
function readJob(ctx, id) {
  return readJobFile(jobFile(ctx, id), id) || readJobFile(jobDoneFile(ctx, id), id);
}
function writeJob(ctx, rec) {
  atomicWrite(jobFile(ctx, rec.id), JSON.stringify(rec, null, 2) + '\n', 0o600);
  return rec;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Read-modify-write under a tiny per-job lock: the runner (exit) and a CLI (stop, critical) can touch
// the same record. A lock older than 10 s is a crashed writer's and is broken, so waiting 12 s always
// ends with the lock unless a live writer keeps renewing it.
function updateJob(ctx, id, fn) {
  const lockDir = jobFile(ctx, id) + '.lock';
  let held = false;
  for (let i = 0; i < 1200 && !held; i++) {
    try {
      fs.mkdirSync(lockDir);
      held = true;
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        fs.mkdirSync(path.dirname(lockDir), { recursive: true });
        continue;
      }
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > 10000) fs.rmdirSync(lockDir);
      } catch {
        /* raced with its owner */
      }
      sleepSync(10);
    }
  }
  if (!held) throw new Error('job ' + id + ' is busy (its record lock is held); try again');
  try {
    const rec = readJobLive(ctx, id);
    if (!rec) return null;
    const next = fn(rec) || rec;
    return writeJob(ctx, next);
  } finally {
    if (held) {
      try {
        fs.rmdirSync(lockDir);
      } catch {
        /* ignore */
      }
    }
  }
}

function readJobsDir(dir) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  files.forEach(function (f) {
    const m = /^(j-[0-9a-f-]+)\.json$/.exec(f);
    if (!m || !ID_RE.test(m[1])) return;
    const r = readJobFile(path.join(dir, f), m[1]);
    if (r) out.push(r);
  });
  return out;
}

function allJobs(ctx, opts) {
  const out = readJobsDir(jobsDir(ctx));
  if (opts && opts.all === true) {
    const seen = Object.create(null);
    out.forEach(function (r) {
      seen[r.id] = true;
    });
    readJobsDir(jobsDoneDir(ctx)).forEach(function (r) {
      if (!seen[r.id]) out.push(r);
    });
  }
  out.sort(function (a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

function keepDoneMs(ctx, opts) {
  if (opts && typeof opts.keepMs === 'number' && Number.isFinite(opts.keepMs) && opts.keepMs >= 0) {
    return opts.keepMs;
  }
  let hours = null;
  try {
    if (_config.hasKey('runner.keepDoneHours')) {
      const v = _config.get(ctx, 'runner.keepDoneHours');
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) hours = v;
    }
  } catch {
    /* fall through to config.json / default */
  }
  if (hours === null && ctx && ctx.configDir) {
    try {
      const parsed = JSON.parse(fs.readFileSync(_config.configPath(ctx), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const v = Object.prototype.hasOwnProperty.call(parsed, 'runner.keepDoneHours')
          ? parsed['runner.keepDoneHours']
          : null;
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) hours = v;
      }
    } catch {
      /* missing or unreadable config.json -> default */
    }
  }
  if (hours === null) hours = DEFAULT_KEEP_DONE_HOURS;
  return hours * 3600 * 1000;
}

function archiveDone(ctx, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const keepMs = keepDoneMs(ctx, opts);
  const dir = jobsDir(ctx);
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return { moved: 0, kept: 0 };
  }
  const doneDir = jobsDoneDir(ctx);
  let doneDirReady = false;
  let moved = 0;
  let kept = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const m = /^(j-[0-9a-f-]+)\.json$/.exec(f);
    if (!m || !ID_RE.test(m[1])) continue;
    const id = m[1];
    const src = path.join(dir, f);
    if (fs.existsSync(src + '.lock')) {
      kept++;
      continue;
    }
    let raw;
    try {
      raw = fs.readFileSync(src, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      kept++;
      continue;
    }
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch {
      kept++;
      continue;
    }
    if (!rec || typeof rec !== 'object' || rec.id !== id) {
      kept++;
      continue;
    }
    if (typeof rec.state !== 'string' || !rec.state || LIVE.indexOf(rec.state) !== -1) {
      kept++;
      continue;
    }
    let doneAtMs = typeof rec.endedAt === 'string' && rec.endedAt ? Date.parse(rec.endedAt) : NaN;
    if (!Number.isFinite(doneAtMs)) {
      try {
        doneAtMs = fs.statSync(src).mtimeMs;
      } catch (e) {
        if (e && e.code === 'ENOENT') continue;
        kept++;
        continue;
      }
    }
    if (nowMs - doneAtMs <= keepMs) {
      kept++;
      continue;
    }
    if (fs.existsSync(src + '.lock')) {
      kept++;
      continue;
    }
    try {
      if (!doneDirReady) {
        fs.mkdirSync(doneDir, { recursive: true, mode: 0o700 });
        doneDirReady = true;
      }
      fs.renameSync(src, path.join(doneDir, f));
      moved++;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') kept++;
    }
  }
  return { moved: moved, kept: kept };
}

function ledgerJob(ctx, kind, rec, extra) {
  return ledger.append(
    ctx,
    Object.assign(
      {
        kind: kind,
        tool: rec.tool,
        owner: rec.owner,
        job_id: rec.id,
        pid: rec.pid || null,
        surface: 'runner',
        account: rec.account || null,
      },
      extra || {},
    ),
  );
}

// ---- processes --------------------------------------------------------------------------------------

const alive = pidAlive;
function groupAlive(pgid) {
  if (!(pgid > 1)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

// ps etime "[[dd-]hh:]mm:ss" -> seconds.
function etimeSec(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s || '').trim());
  if (!m) return null;
  return (
    (parseInt(m[1] || '0', 10) * 24 + parseInt(m[2] || '0', 10)) * 3600 + parseInt(m[3], 10) * 60 + parseInt(m[4], 10)
  );
}

// The process table: [{ pid, ppid, pgid, etime, ageSec, command }]. deps.ps may hand in the raw text
// (tests) or a ready array.
function processTable(deps) {
  deps = deps || {};
  let text;
  if (Array.isArray(deps.ps)) return deps.ps;
  if (typeof deps.ps === 'function') {
    const v = deps.ps();
    if (Array.isArray(v)) return v;
    text = v;
  } else {
    const r = (deps.run || execRun)('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,etime=,command=']);
    text = r && r.code === 0 ? r.stdout : '';
  }
  const out = [];
  String(text || '')
    .split('\n')
    .forEach(function (line) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) return;
      out.push({
        pid: parseInt(m[1], 10),
        ppid: parseInt(m[2], 10),
        pgid: parseInt(m[3], 10),
        etime: m[4],
        ageSec: etimeSec(m[4]),
        command: m[5],
      });
    });
  return out;
}

function procOf(table, pid) {
  for (let i = 0; i < table.length; i++) if (table[i].pid === pid) return table[i];
  return null;
}

// Is the recorded leader still the process the job started?
//   'same' (alive, same group, started at the recorded time) | 'gone' | 'other' (pid reused) | 'unknown' (no ps)
function leaderCheck(rec, deps) {
  if (!alive(rec.pid)) return 'gone';
  const p = procOf(processTable(deps), rec.pid);
  if (!p) return 'unknown';
  if (p.pgid !== rec.pgid) return 'other';
  if (p.ageSec !== null && rec.startedAtMs && Math.abs(Date.now() - p.ageSec * 1000 - rec.startedAtMs) > 5000)
    return 'other';
  return 'same';
}

// Is `pid` the job's own leader or inside the job's process tree (its group, or a descendant)?
function inJobTree(table, rec, pid) {
  const p = procOf(table, pid);
  if (!p) return false;
  if (rec.pgid && p.pgid === rec.pgid) return true;
  let cur = p;
  for (let hops = 0; cur && hops < 64; hops++) {
    if (cur.pid === rec.pid) return true;
    cur = procOf(table, cur.ppid);
  }
  return false;
}

// The lock names the job's process tree: by the pid written in it (JSON {pid} or the first number),
// or, when it carries no pid, by being created after the job started.
function lockHeldBy(rec, deps) {
  const lockPath = rec.criticalLock;
  if (!lockPath) return false;
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch {
    return false;
  }
  let text;
  try {
    const fd = fs.openSync(lockPath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0);
      text = buf.slice(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    text = '';
  }
  let pid = null;
  try {
    const j = JSON.parse(text);
    if (typeof j === 'number') pid = j;
    else if (j && typeof j === 'object' && typeof j.pid === 'number') pid = j.pid;
  } catch {
    const m = /\b(\d{1,7})\b/.exec(text);
    if (m) pid = parseInt(m[1], 10);
  }
  if (pid) {
    if (pid === rec.pid) return true;
    return inJobTree(processTable(deps), rec, pid);
  }
  const born = st.birthtimeMs || st.mtimeMs;
  return born >= (rec.startedAtMs || 0) - 1000;
}

// { critical, reasons[] } for one record (running jobs only).
function criticalOf(rec, deps) {
  const reasons = [];
  if (rec.state !== 'running') return { critical: false, reasons: reasons };
  // A record left "running" by a job that is gone must not hold a switch back forever.
  const isAlive =
    deps && typeof deps.alive === 'function'
      ? deps.alive(rec)
      : alive(rec.pid) || (rec.pgid > 1 && groupAlive(rec.pgid));
  if (!isAlive) return { critical: false, reasons: reasons };
  if (rec.critical) reasons.push('flag');
  if (rec.criticalSelf) reasons.push('self');
  if (rec.criticalLock && lockHeldBy(rec, deps)) reasons.push('lock');
  return { critical: reasons.length > 0, reasons: reasons };
}

// ---- the runner process -----------------------------------------------------------------------------

function readRunner(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(runnerFile(ctx), 'utf8'));
    return j && typeof j.pid === 'number' ? j : null;
  } catch {
    return null;
  }
}

function plistPath(home) {
  return path.join(home || os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
}
function serviceLog(home) {
  return path.join(home || os.homedir(), 'Library', 'Logs', 'keyflip-runner.log');
}

// The pid in runner.json is the runner only while that process is a `run serve` started at the recorded
// time: after a crash or a power cut the file stays behind and its pid can belong to anything.
function isRunnerProcess(r, deps) {
  if (!r || !alive(r.pid)) return false;
  if (r.pid === process.pid) return true;
  let info = null;
  if (deps && typeof deps.procInfo === 'function') info = deps.procInfo(r.pid);
  else {
    const out = (deps && deps.run ? deps.run : execRun)('ps', ['-o', 'etime=,command=', '-p', String(r.pid)]);
    const m = /^\s*(\S+)\s+(.*)$/.exec(String((out && out.stdout) || '').trim());
    if (m) info = { ageSec: etimeSec(m[1]), command: m[2] };
  }
  if (!info || !/\brun\s+serve\b/.test(info.command)) return false;
  // The record is written when the serve loop starts, which can be well after the process started (keyflipd
  // starts its parts in turn, slower under load: 35 s was seen on 3 Dec). A reused pid started AFTER the record,
  // so only that direction needs to be tight; allow up to 5 min for the record to follow the process start.
  if (r.startedAtMs && info.ageSec !== null) {
    const procStartMs = Date.now() - info.ageSec * 1000;
    if (procStartMs > r.startedAtMs + 5000 || r.startedAtMs - procStartMs > 300000) return false;
  }
  return true;
}

function runnerState(ctx, deps) {
  const r = readRunner(ctx);
  const up = isRunnerProcess(r, deps);
  return {
    alive: up,
    pid: up ? r.pid : null,
    startedAt: up ? r.startedAt || null : null,
    label: LABEL,
    installed: ctx.platform === 'darwin' || process.platform === 'darwin' ? fs.existsSync(plistPath(ctx.home)) : null,
  };
}

/**
 * Serve: the long-lived runner loop. Starts queued jobs, records exits, re-adopts live jobs after a
 * restart and writes critical-lock transitions to the ledger. Resolves when stopped (opts.signal / SIGTERM).
 */
function serve(ctx, opts) {
  opts = opts || {};
  const spawnFn = opts.spawn || nodeSpawn;
  const pollMs = opts.pollMs || 250;
  const mine = readRunner(ctx);
  if (mine && mine.pid !== process.pid && isRunnerProcess(mine, opts.deps)) {
    return Promise.resolve({ ok: false, reason: 'already-running', pid: mine.pid });
  }
  fs.mkdirSync(queueDir(ctx), { recursive: true, mode: 0o700 });
  fs.mkdirSync(jobsDir(ctx), { recursive: true, mode: 0o700 });
  fs.mkdirSync(logsDir(ctx), { recursive: true, mode: 0o700 });
  const bootMs = Date.now();
  atomicWrite(
    runnerFile(ctx),
    JSON.stringify({ pid: process.pid, startedAt: new Date(bootMs).toISOString(), startedAtMs: bootMs }) + '\n',
    0o600,
  );

  const children = {}; // id -> ChildProcess (jobs this runner started; it gets their exit codes)
  const adopted = {}; // id -> true (live jobs from an earlier runner; only liveness is known)
  const lastCritical = {}; // id -> bool, lock-driven transitions

  function finish(id, code, signal, extra) {
    let rec = null;
    // The runner must survive a record it cannot write (the job's end is then re-read on adoption).
    try {
      updateJob(ctx, id, function (r) {
        if (LIVE.indexOf(r.state) === -1) return r; // stop() already closed it (runner was down then)
        r.state = extra && extra.state ? extra.state : 'exited';
        r.exitCode = typeof code === 'number' ? code : null;
        r.signal = signal || null;
        // An adopted job's end is seen, not reported: its exit status went to the runner that started it.
        if (r.state === 'exited' && r.exitCode === null && !r.signal) r.exitUnknown = true;
        r.endedAt = new Date().toISOString();
        if (extra && extra.error) r.error = extra.error;
        rec = r;
        return r;
      });
    } catch {
      rec = null;
    }
    if (rec) {
      const result =
        rec.state === 'failed'
          ? 'failed'
          : rec.state === 'lost'
            ? 'lost'
            : signal
              ? 'signal:' + signal
              : code === 0
                ? 'ok'
                : typeof code === 'number'
                  ? 'exit:' + code
                  : 'exit:unknown';
      ledgerJob(ctx, 'job.exit', rec, {
        result: result,
        reason: (extra && extra.error) || (rec.stopRequested ? 'stopped' : null),
      });
    }
    delete children[id];
    delete adopted[id];
    delete lastCritical[id];
  }

  function start(req) {
    const rec = readJobLive(ctx, req.id);
    if (!rec || rec.state !== 'queued') return;
    // A request nobody picked up in time was already given up by its caller: never start it hours later.
    if (Date.now() - Date.parse(rec.requestedAt || '') > STALE_REQUEST_MS || !(Date.parse(rec.requestedAt || '') > 0)) {
      finish(rec.id, null, null, {
        state: 'failed',
        error: 'stale request: the runner was not serving when it was made',
      });
      return;
    }
    const logFile = rec.log || path.join(logsDir(ctx), rec.id + '.log');
    let out = null;
    let child = null;
    let err = null;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      out = fs.openSync(logFile, 'a', 0o600);
      const env = Object.assign({}, req.env || process.env, {
        KEYFLIP_JOB_ID: rec.id,
        KEYFLIP_JOB_OWNER: rec.owner,
      });
      child = spawnFn(rec.cmd[0], rec.cmd.slice(1), {
        cwd: rec.cwd,
        env: env,
        detached: true, // setsid: its own session and process group, never the caller's
        stdio: ['ignore', out, out],
      });
    } catch (e) {
      err = (e && (e.code || e.message)) || 'spawn failed';
    } finally {
      if (out !== null) {
        try {
          fs.closeSync(out);
        } catch {
          /* ignore */
        }
      }
    }
    if (!child || !child.pid) {
      // Spawn errors (ENOENT, a missing cwd) arrive as an 'error' event with no pid.
      const fail = function (e2) {
        finish(rec.id, null, null, {
          state: 'failed',
          error: String(err || (e2 && (e2.code || e2.message)) || 'spawn failed'),
        });
      };
      if (child && typeof child.once === 'function' && !err) child.once('error', fail);
      else fail(null);
      return;
    }
    children[rec.id] = child;
    // Listeners first: whatever happens to the record below, the exit is still seen.
    child.on('error', function (e) {
      finish(rec.id, null, null, { error: String((e && (e.code || e.message)) || e) });
    });
    child.on('exit', function (code, signal) {
      finish(rec.id, code, signal);
    });
    const startedAtMs = Date.now();
    let started;
    try {
      started = updateJob(ctx, rec.id, function (r) {
        r.state = 'running';
        r.pid = child.pid;
        r.pgid = child.pid; // detached => setsid => the leader's pid is the group id
        r.runnerPid = process.pid;
        r.startedAt = new Date(startedAtMs).toISOString();
        r.startedAtMs = startedAtMs;
        r.log = logFile;
        return r;
      });
    } catch {
      started = null;
    }
    if (started)
      ledgerJob(ctx, 'job.start', started, {
        result: 'started',
        reason: started.critical ? 'critical' : started.label || null,
      });
  }

  function drainQueue() {
    let files;
    try {
      files = fs.readdirSync(queueDir(ctx)).filter(function (f) {
        return /^j-[0-9a-f-]+\.json$/.test(f);
      });
    } catch {
      return;
    }
    files.sort().forEach(function (f) {
      const p = path.join(queueDir(ctx), f);
      let req;
      try {
        req = JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {
        req = null;
      }
      try {
        fs.rmSync(p, { force: true }); // the caller's environment is on disk only until it is read
      } catch {
        /* ignore */
      }
      if (req && typeof req.id === 'string' && ID_RE.test(req.id)) start(req);
    });
  }

  function watchAdopted() {
    Object.keys(adopted).forEach(function (id) {
      const r = readJobLive(ctx, id);
      if (!r || LIVE.indexOf(r.state) === -1) {
        delete adopted[id];
        return;
      }
      if (!alive(r.pid) && !groupAlive(r.pgid)) finish(id, null, null);
    });
  }

  function watchCritical() {
    Object.keys(children)
      .concat(Object.keys(adopted))
      .forEach(function (id) {
        const r = readJobLive(ctx, id);
        if (!r || r.state !== 'running' || !r.criticalLock) return;
        const held = lockHeldBy(r, opts.deps);
        const was = !!lastCritical[id];
        if (held !== was) {
          lastCritical[id] = held;
          ledgerJob(ctx, held ? 'job.critical.enter' : 'job.critical.leave', r, { result: 'lock', reason: null });
        }
      });
  }

  // Re-adopt: a job still alive from an earlier runner keeps running and stays tracked; one that died
  // while no runner was up is closed as lost (its exit code is gone with its parent).
  allJobs(ctx).forEach(function (r) {
    if (r.state === 'running') {
      const who = leaderCheck(r, opts.deps);
      if (who === 'same' || who === 'unknown' || (who === 'gone' && groupAlive(r.pgid))) adopted[r.id] = true;
      else finish(r.id, null, null, { state: 'lost' }); // gone, or its pid now belongs to another process
    }
  });

  return new Promise(function (resolve) {
    let stopped = false;
    let ticks = 0;
    let lastArchiveMs = 0;
    const archiveEveryMs =
      typeof opts.archiveEveryMs === 'number' && opts.archiveEveryMs > 0 ? opts.archiveEveryMs : ARCHIVE_INTERVAL_MS;
    const slowEvery = Math.max(1, Math.round(2000 / pollMs)); // liveness and lock checks every ~2 s
    const maybeArchive = function () {
      if (lastArchiveMs && Date.now() - lastArchiveMs < archiveEveryMs) return;
      lastArchiveMs = Date.now();
      try {
        archiveDone(ctx);
      } catch {
        /* a failed archive pass must never stop the runner */
      }
    };
    const tick = function () {
      drainQueue();
      if (ticks++ % slowEvery !== 0) return;
      watchAdopted();
      watchCritical();
      maybeArchive();
    };
    tick();
    const iv = setInterval(tick, pollMs);
    let watcher = null;
    try {
      watcher = fs.watch(queueDir(ctx), function () {
        drainQueue();
      });
    } catch {
      watcher = null;
    }
    const stop = function () {
      if (stopped) return;
      stopped = true;
      clearInterval(iv);
      if (watcher) watcher.close();
      const cur = readRunner(ctx);
      if (cur && cur.pid === process.pid) fs.rmSync(runnerFile(ctx), { force: true });
      // Jobs keep running in their own groups; the next runner re-adopts them. Their handles must not
      // keep this process alive until they end.
      Object.keys(children).forEach(function (id) {
        try {
          children[id].unref();
        } catch {
          /* ignore */
        }
      });
      resolve({ ok: true, stopped: true });
    };
    if (opts.signal) opts.signal.addEventListener('abort', stop);
    if (opts.handleSignals !== false) {
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    }
  });
}

// ---- caller side ------------------------------------------------------------------------------------

/**
 * Hand a command to the runner. Returns the job record (state running, or queued when the runner has
 * not picked it up within waitMs). Throws when no runner is serving.
 */
async function submit(ctx, spec, opts) {
  opts = opts || {};
  const o = parseOwner(spec.owner);
  const cmd = Array.isArray(spec.cmd) ? spec.cmd.map(String) : [];
  if (!cmd.length || !cmd[0]) throw new Error('nothing to run: give the command after --');
  const rs = opts.assumeRunner ? { alive: true, pid: opts.assumeRunner } : runnerState(ctx);
  if (!rs.alive) {
    const err = new Error(
      'the keyflip runner is not running — start it once with `keyflip run install` (macOS launchd agent ' +
        LABEL +
        ') or keep `keyflip run serve` running under your service manager',
    );
    // @ts-ignore
    err.code = 'RUNNER_DOWN';
    throw err;
  }
  const cwd = path.resolve(spec.cwd || process.cwd());
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('x');
  } catch {
    throw new Error('--cwd is not a directory: ' + cwd);
  }
  const nowMs = Date.now();
  const id = newId(nowMs);
  const rec = {
    version: 1,
    id: id,
    owner: o.owner,
    tool: o.tool,
    ownerName: o.name,
    label: spec.label ? String(spec.label).slice(0, 120) : null,
    account: spec.account ? String(spec.account) : null,
    accountDir: spec.accountDir ? String(spec.accountDir) : null,
    cmd: cmd,
    cwd: cwd,
    log: spec.log ? path.resolve(cwd, String(spec.log)) : path.join(logsDir(ctx), id + '.log'),
    critical: !!spec.critical,
    criticalLock: spec.criticalLock ? path.resolve(cwd, String(spec.criticalLock)) : null,
    criticalSelf: false,
    state: 'queued',
    pid: null,
    pgid: null,
    runnerPid: rs.pid,
    callerPid: process.pid,
    requestedAt: new Date(nowMs).toISOString(),
    startedAt: null,
    startedAtMs: null,
    endedAt: null,
    exitCode: null,
    signal: null,
    stopRequested: null,
  };
  fs.mkdirSync(jobsDir(ctx), { recursive: true, mode: 0o700 });
  writeJob(ctx, rec);
  const qfile = path.join(queueDir(ctx), id + '.json');
  atomicWrite(qfile, JSON.stringify({ id: id, env: spec.env || process.env }) + '\n', 0o600);
  const waitMs = opts.waitMs === undefined ? 10000 : opts.waitMs;
  const poll = async function (ms) {
    const until = Date.now() + ms;
    let cur = readJob(ctx, id);
    while (cur && cur.state === 'queued' && Date.now() < until) {
      await new Promise(function (r) {
        setTimeout(r, 50);
      });
      cur = readJob(ctx, id);
    }
    return cur;
  };
  let cur = await poll(waitMs);
  if (cur && cur.state === 'queued') {
    // Not picked up: take the request (and the environment in it) back off the disk. If the rename fails
    // the runner has just taken it, so give it a moment to record the start.
    const taken = qfile + '.withdrawn-' + process.pid;
    let withdrawn;
    try {
      fs.renameSync(qfile, taken);
      withdrawn = true;
      fs.rmSync(taken, { force: true });
    } catch {
      withdrawn = false;
    }
    if (withdrawn) {
      const after = updateJob(ctx, id, function (r) {
        if (r.state === 'queued') {
          r.state = 'failed';
          r.error = 'the runner did not pick the job up within ' + Math.round(waitMs / 1000) + ' s';
          r.endedAt = new Date().toISOString();
        }
        return r;
      });
      // The runner may have started it between our last look and the withdrawal: then it is running.
      if (after && after.state !== 'failed') return after;
      throw new Error(
        'the keyflip runner did not pick the job up within ' + Math.round(waitMs / 1000) + ' s; nothing was started',
      );
    }
    cur = await poll(5000);
  }
  return cur || rec;
}

function withCritical(rec, deps) {
  const c = criticalOf(rec, deps);
  const out = Object.assign({}, rec, { critical: !!rec.critical, inCritical: c.critical, criticalReasons: c.reasons });
  // The command line goes to every tool's model through list/status/MCP: mask secrets in it.
  out.cmd = (rec.cmd || []).map(function (a) {
    return redact(String(a));
  });
  out.alive = rec.state === 'running' ? alive(rec.pid) || groupAlive(rec.pgid) : false;
  return out;
}

function status(ctx, id, deps) {
  const rec = readJob(ctx, checkId(id));
  if (!rec) throw new Error('no such job: ' + id);
  return withCritical(rec, deps);
}

function list(ctx, filter, deps) {
  filter = filter || {};
  return allJobs(ctx, { all: filter.all === true })
    .filter(function (r) {
      if (!ownerMatches(filter.owner, r)) return false;
      if (filter.tool && r.tool !== filter.tool) return false;
      if (filter.running && LIVE.indexOf(r.state) === -1) return false;
      return true;
    })
    .map(function (r) {
      return withCritical(r, deps);
    });
}

function logs(ctx, id, opts) {
  opts = opts || {};
  const rec = readJob(ctx, checkId(id));
  if (!rec) throw new Error('no such job: ' + id);
  const file = rec.log || path.join(logsDir(ctx), id + '.log');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    text = '';
  }
  const n = parseInt(String(opts.tail === undefined ? 200 : opts.tail), 10);
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return { id: id, file: file, lines: n > 0 ? lines.slice(-n) : lines };
}

async function wait(ctx, id, opts) {
  opts = opts || {};
  checkId(id);
  const until = opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity;
  const pollMs = opts.pollMs || 500;
  for (;;) {
    const rec = readJob(ctx, id);
    if (!rec) throw new Error('no such job: ' + id);
    if (LIVE.indexOf(rec.state) === -1) return { done: true, record: rec };
    // No runner and nothing alive: nobody will ever record the end.
    if (rec.state === 'running' && !alive(rec.pid) && !groupAlive(rec.pgid) && !runnerState(ctx).alive)
      return { done: true, record: Object.assign({}, rec, { state: 'lost' }) };
    if (Date.now() >= until) return { done: false, record: rec };
    await new Promise(function (r) {
      setTimeout(r, pollMs);
    });
  }
}

/**
 * Stop a job: signal its recorded process group, never anything found by name. The leader must still
 * be the process that was started (same group, started at the recorded time), or nothing is sent.
 */
async function stop(ctx, id, opts, deps) {
  opts = opts || {};
  const rec = readJob(ctx, checkId(id));
  if (!rec) throw new Error('no such job: ' + id);
  if (rec.state !== 'running' || !(rec.pgid > 1)) {
    return { stopped: false, reason: 'not running (' + rec.state + ')', record: rec };
  }
  const kill = (deps && deps.kill) || process.kill.bind(process);
  const who = leaderCheck(rec, deps);
  if (who === 'other')
    return { stopped: false, reason: 'pid ' + rec.pid + ' was reused by another process; nothing sent', record: rec };
  if (who === 'unknown')
    return {
      stopped: false,
      reason: 'cannot read the process table to verify pid ' + rec.pid + '; nothing sent',
      record: rec,
    };
  // The leader is gone but its group still has members: that is this job's group unless the pid was
  // reused and a new group made under it, which cannot be told apart from here. Ask for --force.
  if (who === 'gone' && groupAlive(rec.pgid) && !opts.forceGroup)
    return {
      stopped: false,
      reason:
        'the job leader (pid ' +
        rec.pid +
        ') has exited but process group ' +
        rec.pgid +
        ' still has members; pass --force to signal that group',
      record: rec,
    };
  const signal = opts.signal || 'SIGTERM';
  let result;
  if (!groupAlive(rec.pgid)) {
    result = 'already-gone';
    ledgerJob(ctx, 'job.stop', rec, { result: result, reason: opts.reason || null });
  } else {
    const asked = updateJob(ctx, id, function (r) {
      r.stopRequested = { at: new Date().toISOString(), signal: signal, by: opts.by || null };
      return r;
    });
    // One job.stop per stop call, written before the signal so it precedes the job.exit it causes.
    ledgerJob(ctx, 'job.stop', asked || rec, { result: signal, reason: opts.reason || null });
    kill(-rec.pgid, signal);
    result = 'signalled';
    const graceMs = opts.graceMs === undefined ? 5000 : opts.graceMs;
    if (graceMs > 0) {
      const until = Date.now() + graceMs;
      while (groupAlive(rec.pgid) && Date.now() < until) {
        await new Promise(function (r) {
          setTimeout(r, 100);
        });
      }
      if (!groupAlive(rec.pgid)) result = 'stopped';
      else if (opts.force !== false) {
        kill(-rec.pgid, 'SIGKILL');
        result = 'killed';
      } else result = 'still-running';
    }
  }
  // No runner left to record the end: close the record here so it does not read "running" forever.
  if (result !== 'signalled' && result !== 'still-running' && !runnerState(ctx, deps).alive) {
    let closed = null;
    updateJob(ctx, id, function (r) {
      if (LIVE.indexOf(r.state) === -1) return r;
      r.state = 'exited';
      r.signal = result === 'killed' ? 'SIGKILL' : signal;
      r.endedAt = new Date().toISOString();
      closed = r;
      return r;
    });
    if (closed) ledgerJob(ctx, 'job.exit', closed, { result: 'signal:' + closed.signal, reason: 'stopped' });
  }
  const done = result === 'stopped' || result === 'killed' || result === 'already-gone';
  return { stopped: done, result: result, record: readJob(ctx, id) || rec };
}

// `critical enter|leave` — the job says it is (no longer) inside a section a switch must not cut.
function critical(ctx, id, enter) {
  checkId(id);
  let changed = null;
  const rec = updateJob(ctx, id, function (r) {
    changed = r;
    r.criticalSelf = !!enter;
    return r;
  });
  if (!changed || !rec) throw new Error('no such job: ' + id);
  if (rec.state !== 'running') throw new Error('job ' + id + ' is not running (' + rec.state + ')');
  ledgerJob(ctx, enter ? 'job.critical.enter' : 'job.critical.leave', rec, { result: 'self' });
  return rec;
}

// ---- at-risk scan -----------------------------------------------------------------------------------

// Where each tool's app runs from. A process whose executable lives inside the bundle is the app itself
// (helpers, renderers); anything else below the app's main process is work that dies with it.
const APP_BUNDLES = {
  'claude-desktop': ['Claude.app'],
  kiro: ['Kiro.app'],
  agy: ['Antigravity.app'],
  qoder: ['Qoder.app'],
  cursor: ['Cursor.app'],
  codex: ['Codex.app'],
  chatgpt: ['ChatGPT.app'],
};

function bundleRootOf(command, bundle) {
  const i = command.indexOf('/' + bundle + '/Contents/MacOS/');
  return i === -1 ? null : command.slice(0, i + 1 + bundle.length);
}

function cwdsOf(pids, deps) {
  deps = deps || {};
  if (typeof deps.cwdOf === 'function') {
    const m = {};
    pids.forEach(function (p) {
      m[p] = deps.cwdOf(p);
    });
    return m;
  }
  const out = {};
  if (!pids.length) return out;
  const r = (deps.run || execRun)('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')]);
  let cur = null;
  String((r && r.stdout) || '')
    .split('\n')
    .forEach(function (l) {
      if (l[0] === 'p') cur = parseInt(l.slice(1), 10);
      else if (l[0] === 'n' && cur) out[cur] = l.slice(1);
    });
  return out;
}

/**
 * Processes that would die if a tool's app quit: descendants of the app's main process that are not
 * part of the app bundle. Read-only.
 * @returns {{tool:string, app:{pid:number, bundle:string}|null, processes:any[]}[]}
 */
function orphansAtRisk(ctx, opts, deps) {
  opts = opts || {};
  if (opts.tool && !APP_BUNDLES[opts.tool]) {
    throw new Error("no app to scan for tool '" + opts.tool + "' (apps: " + Object.keys(APP_BUNDLES).join(', ') + ')');
  }
  const table = processTable(deps);
  const kids = {};
  table.forEach(function (p) {
    (kids[p.ppid] = kids[p.ppid] || []).push(p);
  });
  const tools = opts.tool ? [opts.tool] : Object.keys(APP_BUNDLES);
  const results = [];
  tools.forEach(function (tool) {
    APP_BUNDLES[tool].forEach(function (bundle) {
      // Main processes: inside the bundle, with a parent that is not inside the same bundle.
      const mains = table.filter(function (p) {
        const root = bundleRootOf(p.command, bundle);
        if (!root) return false;
        const parent = procOf(table, p.ppid);
        return !(parent && parent.command.indexOf(root + '/') === 0);
      });
      mains.forEach(function (main) {
        const root = bundleRootOf(main.command, bundle);
        const found = [];
        const queue = (kids[main.pid] || []).slice();
        const seen = {};
        while (queue.length) {
          const p = queue.shift();
          if (seen[p.pid]) continue;
          seen[p.pid] = true;
          (kids[p.pid] || []).forEach(function (c) {
            queue.push(c);
          });
          if (p.command.indexOf(root + '/') === 0) continue; // the app's own helper
          found.push(p);
        }
        const cwds = cwdsOf(
          found.map(function (p) {
            return p.pid;
          }),
          deps,
        );
        results.push({
          tool: tool,
          app: { pid: main.pid, bundle: bundle },
          processes: found.map(function (p) {
            return {
              pid: p.pid,
              ppid: p.ppid,
              pgid: p.pgid,
              age: p.etime,
              ageSec: p.ageSec,
              cwd: cwds[p.pid] || null,
              command: redact(p.command).slice(0, 400),
            };
          }),
        });
      });
    });
  });
  return results;
}

// ---- launchd service --------------------------------------------------------------------------------

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildPlist(c, opts) {
  opts = opts || {};
  const prog = [c.exec]
    .concat(c.args)
    .map(function (a) {
      return '      <string>' + xmlEsc(a) + '</string>';
    })
    .join('\n');
  const env = { PATH: selfbin.jobPath(c.exec) };
  if (opts.configDir) env.KEYFLIP_CONFIG_DIR = opts.configDir;
  const envXml = Object.keys(env)
    .map(function (k) {
      return '      <key>' + k + '</key><string>' + xmlEsc(env[k]) + '</string>';
    })
    .join('\n');
  const log = xmlEsc(serviceLog(opts.home));
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n  <dict>\n' +
    '    <key>Label</key><string>' +
    LABEL +
    '</string>\n' +
    '    <key>ProgramArguments</key>\n    <array>\n' +
    prog +
    '\n    </array>\n' +
    '    <key>EnvironmentVariables</key>\n    <dict>\n' +
    envXml +
    '\n    </dict>\n' +
    '    <key>RunAtLoad</key><true/>\n' +
    // Restart after a crash, not after a clean "another runner is already serving" exit.
    '    <key>KeepAlive</key>\n    <dict>\n      <key>SuccessfulExit</key><false/>\n    </dict>\n' +
    '    <key>ThrottleInterval</key><integer>30</integer>\n' +
    // Jobs run in their own groups already; this also keeps launchd from reaping anything when the
    // runner itself restarts.
    '    <key>AbandonProcessGroup</key><true/>\n' +
    // Every job inherits this class with its whole tree (keyflipd.js PROCESS_TYPES): Interactive by
    // default, config runner.processType otherwise.
    '    <key>ProcessType</key><string>' +
    _keyflipd.plistProcessType(opts.processType) +
    '</string>\n' +
    '    <key>StandardOutPath</key><string>' +
    log +
    '</string>\n' +
    '    <key>StandardErrorPath</key><string>' +
    log +
    '</string>\n' +
    '  </dict>\n</plist>\n'
  );
}

function install(ctx, opts) {
  opts = opts || {};
  const folded = _keyflipd.foldedReason(ctx, LABEL);
  if (folded) return { ok: false, reason: 'keyflipd', detail: folded };
  if ((opts.platform || ctx.platform || process.platform) !== 'darwin') {
    return {
      ok: false,
      reason: 'unsupported',
      detail: 'launchd is macOS-only: keep `keyflip run serve` running under your service manager (systemd --user)',
    };
  }
  const runner = opts.run || execRun;
  const self = selfbin.resolveSelf({
    run: opts.run,
    fs: opts.fs,
    execPath: opts.execPath,
    fallbackScript: opts.script,
  });
  const c = selfbin.argvFor(self, ['run', 'serve']);
  const bad = selfbin.problems(c, { fs: opts.fs });
  if (bad.length) return { ok: false, reason: 'unrunnable', detail: bad.join('; ') };
  const p = plistPath(ctx.home);
  const defaultDir = path.join(ctx.home || os.homedir(), '.config', 'keyflip');
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.mkdirSync(path.dirname(serviceLog(ctx.home)), { recursive: true });
    fs.writeFileSync(
      p,
      buildPlist(c, {
        home: ctx.home,
        configDir: ctx.configDir !== defaultDir ? ctx.configDir : null,
        processType: _keyflipd.processTypeOf(ctx),
      }),
    );
  } catch (e) {
    return { ok: false, reason: 'write-failed', detail: e.message };
  }
  runner('launchctl', ['unload', p]);
  const r = runner('launchctl', ['load', p]);
  return { ok: !r || r.code === 0, path: p, label: LABEL, log: serviceLog(ctx.home), exec: c.exec, args: c.args };
}

function uninstall(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || execRun;
  const p = plistPath(ctx.home);
  const existed = fs.existsSync(p);
  if (existed) runner('launchctl', ['unload', p]);
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* ignore */
  }
  return { ok: true, path: p, existed: existed, note: 'running jobs keep running in their own groups' };
}

export {
  TOOLS,
  LABEL,
  SUBCOMMANDS,
  APP_BUNDLES,
  runnerDir,
  parseOwner,
  processTable,
  etimeSec,
  criticalOf,
  lockHeldBy,
  readJob,
  allJobs,
  archiveDone,
  runnerState,
  isRunnerProcess,
  leaderCheck,
  serve,
  submit,
  status,
  list,
  logs,
  wait,
  stop,
  critical,
  orphansAtRisk,
  buildPlist,
  install,
  uninstall,
  plistPath,
};
