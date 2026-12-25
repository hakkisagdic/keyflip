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
//   jobs-done/<id>.json finished records older than the keep window;
//   jobs-archive/<id>.json finished records older than runner.archiveDays (never deleted);
//   queue/<id>.json     a start request (with the caller's environment) the runner consumes and deletes;
//   logs/<id>.log       the job's stdout+stderr unless --log names another file;
//   exits/<id>.exit     the job's exit code written by its shell wrapper (read on adoption, then deleted);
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
import { run as execRun, runAsync as execRunAsync } from './exec.js';
import { atomicWrite } from './fsutil.js';
import { createLoopStats } from './runnerloopstats.js';
import { redact } from './redact.js';
import * as ledger from './ledger.js';
import * as selfbin from './selfbin.js';
import * as _keyflipd from './keyflipd.js';
import * as _config from './config.js';
import * as _notify from './notify.js';
import * as _lockfile from './lockfile.js';
import * as _mcprun from './mcprun.js';
import * as _toolusage from './toolusage.js';
import { pidAlive } from './pid.js';
import { isMissing, unreadable } from './readfault.js';

const TOOLS = [
  'claude',
  'claude-desktop',
  'kiro',
  'agy',
  'qoder',
  'cursor',
  'codex',
  'copilot',
  'chatgpt',
  'script',
  'other',
];
const AGENT_BINARIES = [
  'claude',
  'kiro',
  'kiro-cli',
  'agy',
  'antigravity',
  'codex',
  'cursor-agent',
  'qoder',
  'opencode',
  'copilot',
];
const DEFAULT_MAX_RUN_HOURS = {
  agy: 6,
  kiro: 6,
  qoder: 6,
  codex: 6,
  copilot: 6,
  cursor: 6,
  claude: 12,
  'claude-desktop': 12,
  chatgpt: 12,
  script: 24,
  other: 24,
};
const LABEL = 'dev.keyflip.runner';
const RUNNER_DOWN_MESSAGE =
  'the keyflip runner is not running — start it once with `keyflip run install` (macOS launchd agent ' +
  LABEL +
  ') or keep `keyflip run serve` running under your service manager';
const RUNNER_UNVERIFIED_MESSAGE =
  'the keyflip runner state is unknown: its process could not be verified; try again shortly';
const SUBCOMMANDS = [
  'start',
  'status',
  'logs',
  'wait',
  'stop',
  'light',
  'unlight',
  'list',
  'prio',
  'critical',
  'heavy-wait',
  'orphans-at-risk',
  'serve',
  'install',
  'uninstall',
  'service',
];
const PRIORITIES = ['high', 'normal', 'low'];
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };
const PRIORITY_REASON_MAX = 200;
const ID_RE = /^j-\d{8}-\d{6}-[0-9a-f]{6}$/;
const LIVE = ['queued', 'waiting', 'running'];
const STALE_REQUEST_MS = 10 * 60 * 1000;
const ARCHIVE_INTERVAL_MS = 60 * 60 * 1000;
const FLAG_CHECK_INTERVAL_MS = 60 * 1000;
const OWNER_ETIME_INTERVAL_MS = 10 * 60 * 1000;
const OWNER_REUSE_DRIFT_MS = 5000;
const IDLE_SAMPLE_INTERVAL_MS = 60 * 1000;
const CPU_PS_ARGS = ['-ax', '-o', 'pid=,pgid=,time='];
const CPU_PS_TIMEOUT_MS = 10 * 1000;
const PS_TIMEOUT_MS = 10 * 1000;
const ORPHAN_IDLE_CPU_SEC = 5;
const WRAPPER_SHELL = '/bin/sh';
const WRAPPER_ARG0 = 'keyflip-job';
const WRAPPER_SCRIPT = [
  'f=$1',
  'shift',
  "trap ':' TERM INT HUP",
  '"$@"',
  'rc=$?',
  '(umask 077; t="$f.tmp.$$"; printf "%s\\n" "$rc" > "$t" && ' +
    'PATH="${PATH:+$PATH:}/bin:/usr/bin" mv -f -- "$t" "$f" || ' +
    'PATH="${PATH:+$PATH:}/bin:/usr/bin" rm -f -- "$t") 2>/dev/null || true',
  'exit "$rc"',
].join('; ');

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
function jobsArchiveDir(ctx) {
  return path.join(runnerDir(ctx), 'jobs-archive');
}
function queueDir(ctx) {
  return path.join(runnerDir(ctx), 'queue');
}
function logsDir(ctx) {
  return path.join(runnerDir(ctx), 'logs');
}
function exitsDir(ctx) {
  return path.join(runnerDir(ctx), 'exits');
}
function noticesDir(ctx) {
  return path.join(runnerDir(ctx), 'notices');
}
function ownerNoticeBase(owner) {
  const s = String(owner || 'unknown')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120);
  return s || 'unknown';
}
function flagNoticeFile(ctx, owner) {
  return path.join(noticesDir(ctx), ownerNoticeBase(owner) + '.flags.jsonl');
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
function queueFile(ctx, id) {
  return path.join(queueDir(ctx), checkId(id) + '.json');
}
function jobDoneFile(ctx, id) {
  return path.join(jobsDoneDir(ctx), checkId(id) + '.json');
}
function exitFile(ctx, id) {
  return path.join(exitsDir(ctx), checkId(id) + '.exit');
}
function wrapperArgv(ef, cmd) {
  return ['-c', WRAPPER_SCRIPT, WRAPPER_ARG0, ef].concat(cmd);
}
function exitFileOf(ctx, rec) {
  if (rec && typeof rec.exitFile === 'string' && rec.exitFile) return rec.exitFile;
  if (rec && typeof rec.id === 'string' && ID_RE.test(rec.id)) return exitFile(ctx, rec.id);
  return null;
}
function readExitFile(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw || raw.length > 16 || !/^\d+$/.test(raw)) return null;
    const n = parseInt(raw, 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}
function removeExitFile(filePath) {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    /* best effort */
  }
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
  return (
    readJobFile(jobFile(ctx, id), id) ||
    readJobFile(jobDoneFile(ctx, id), id) ||
    readJobFile(path.join(jobsArchiveDir(ctx), checkId(id) + '.json'), id)
  );
}
function writeJob(ctx, rec) {
  atomicWrite(jobFile(ctx, rec.id), JSON.stringify(rec, null, 2) + '\n', 0o600);
  return rec;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const JOB_LOCK_OLD_MS = 10000;
const JOB_LOCK_POLLS = 1200;
const JOB_LOCK_POLL_MS = 10;
const JOB_LOCK_TURNS = 2; // per poll: over a dead lock and take it; the polls do the waiting

// The process number in a lock this old may belong to another program by now: with many short jobs the numbers come
// round within minutes. A process that started after the lock was written is not its owner. Unknown means no.
function lockPidReused(cur) {
  if (!Number.isFinite(cur.at)) return false;
  const ageSec = etimeSec(runPs(['-o', 'etime=', '-p', String(cur.pid)]));
  return Number.isFinite(ageSec) && Date.now() - ageSec * 1000 > cur.at + 5000;
}

// A keyflip from before FAB-5248 locks with a folder of the same name. It carries no owner, so its age is all there
// is to judge it by, as that version does. Only a folder goes: rmdir refuses the lock file of this version.
function breakOldLockFolder(lock) {
  try {
    const st = fs.statSync(lock);
    if (st.isDirectory() && Date.now() - st.mtimeMs > JOB_LOCK_OLD_MS) fs.rmdirSync(lock);
  } catch {
    /* gone, or already replaced by a live lock */
  }
}

// Take the lock or give up after about 12 s. Polls are counted, not time, so a Mac that slept does not give up at
// once. The lock of a running process is never broken, however old it looks: its owner may have slept or be starved.
function takeJobLock(lock, text) {
  let judged = null; // ps is asked once per lock met
  const isLive = function (cur) {
    if (!pidAlive(cur.pid)) return false;
    if (!(Date.now() - cur.at > JOB_LOCK_OLD_MS)) return true;
    if (!judged || judged.token !== cur.token) judged = { token: cur.token, reused: lockPidReused(cur) };
    return !judged.reused;
  };
  for (let i = 0; i < JOB_LOCK_POLLS; i++) {
    try {
      const claim = _lockfile.claimLockFile(lock, text, isLive, JOB_LOCK_TURNS);
      if (claim.acquired) return true;
      if (!claim.holder) breakOldLockFolder(lock);
    } catch (e) {
      // Not contention: a full disk or a folder without write permission is said at once, not after 12 s as "busy".
      if (!e || e.code !== 'ENOENT') throw e;
      fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
      continue;
    }
    sleepSync(JOB_LOCK_POLL_MS);
  }
  return false;
}

// Read-modify-write under a tiny per-job lock: the runner (exit) and a CLI (stop, critical) can touch
// the same record.
function updateJob(ctx, id, fn) {
  const lock = jobFile(ctx, id) + '.lock';
  const token = process.pid + '-' + crypto.randomBytes(8).toString('hex');
  const text = JSON.stringify({ pid: process.pid, at: Date.now(), token: token });
  if (!takeJobLock(lock, text)) throw new Error('job ' + id + ' is busy (its record lock is held); try again');
  try {
    const rec = readJobLive(ctx, id);
    if (!rec) return null;
    const next = fn(rec) || rec;
    return writeJob(ctx, next);
  } finally {
    try {
      _lockfile.removeLockFile(lock, text);
    } catch {
      /* the next writer takes it over once this process is gone */
    }
  }
}

// strict: a folder that is there and cannot be read throws instead of reading as "no jobs". So does a single record,
// unless strict is a function: that one is told what is missing, and the records that could be read are returned.
function readJobsDir(dir, slowlog, strict) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch (e) {
    if (strict && !isMissing(e)) throw unreadable('the job records', dir, e);
    return [];
  }
  const out = [];
  const faults = [];
  files.forEach(function (f) {
    const m = /^(j-[0-9a-f-]+)\.json$/.exec(f);
    if (!m || !ID_RE.test(m[1])) return;
    const r = readJobFile(path.join(dir, f), m[1]);
    if (r) out.push(r);
    else if (strict) {
      const e = readFaultOf(path.join(dir, f));
      if (e) faults.push({ file: path.join(dir, f), e: e });
    }
    if (slowlog) slowlog.step('records');
  });
  if (faults.length) {
    const what = faults.length === 1 ? 'a job record' : faults.length + ' job records, the first of them,';
    const err = unreadable(what, faults[0].file, faults[0].e);
    if (typeof strict !== 'function') throw err;
    strict(err.message);
  }
  return out;
}

function readFaultOf(file) {
  try {
    fs.closeSync(fs.openSync(file, 'r'));
    return null;
  } catch (e) {
    return isMissing(e) ? null : e;
  }
}

function allJobs(ctx, opts) {
  opts = opts || {};
  const out = readJobsDir(jobsDir(ctx), opts.slowlog, opts.strict);
  if (opts.all === true || opts.archive === true) {
    const seen = Object.create(null);
    out.forEach(function (r) {
      seen[r.id] = true;
    });
    const dirs = [jobsDoneDir(ctx)];
    if (opts.archive === true) dirs.push(jobsArchiveDir(ctx));
    dirs.forEach(function (dir) {
      readJobsDir(dir, opts.slowlog, opts.strict).forEach(function (r) {
        if (!seen[r.id]) {
          seen[r.id] = true;
          out.push(r);
        }
      });
    });
  }
  out.sort(function (a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

function maxJobsOf(ctx) {
  try {
    const v = _config.get(ctx, 'runner.maxJobs');
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0;
  } catch {
    return 0;
  }
}

function orphanIdleMinOf(ctx) {
  try {
    const v = _config.get(ctx, 'runner.orphanIdleMin');
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 120;
  } catch {
    return 120;
  }
}

function orphanGraceMinOf(ctx) {
  try {
    const v = _config.get(ctx, 'runner.orphanGraceMin');
    return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 10;
  } catch {
    return 10;
  }
}

const SHELL_NAMES = ['sh', 'bash', 'zsh'];
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CD_PREFIX_RE = /^\s*cd(?:\s+(?:--|-L|-P))*\s+(?:'[^']*'|"[^"]*"|[^\s;&|()]+)\s*(?:&&|;)\s*/;

function stripSurroundingQuotes(s) {
  return String(s || '').replace(/^['"]+|['"]+$/g, '');
}

function globMatch(pattern, text) {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

function skipEnvPrefix(tokens, startIdx) {
  let i = startIdx || 0;
  if (i >= tokens.length) return i;
  const first = stripSurroundingQuotes(tokens[i]);
  if (first === 'env' || first === '/usr/bin/env' || path.basename(first) === 'env') {
    i++;
    while (i < tokens.length) {
      const tok = stripSurroundingQuotes(tokens[i]);
      if (tok === '--') {
        i++;
        break;
      }
      if (tok === '-u' || tok === '--unset') {
        i += 2;
        continue;
      }
      if (/^-[i0v]+$/.test(tok)) {
        i++;
        continue;
      }
      if (ENV_ASSIGN_RE.test(tok)) {
        i++;
        continue;
      }
      break;
    }
    return i;
  }
  while (i < tokens.length && ENV_ASSIGN_RE.test(stripSurroundingQuotes(tokens[i]))) i++;
  return i;
}

function firstProgramFromScript(script) {
  let s = String(script || '').trim();
  if (!s) return null;
  while (CD_PREFIX_RE.test(s)) {
    s = s.replace(CD_PREFIX_RE, '').trim();
  }
  const firstChunk = s.split(/[;&|()]/)[0].trim();
  if (!firstChunk) return null;
  const tokens = firstChunk.match(/'[^']*'|"[^"]*"|\S+/g) || [];
  const idx = skipEnvPrefix(tokens, 0);
  if (idx >= tokens.length) return null;
  const raw = stripSurroundingQuotes(tokens[idx]);
  if (!raw) return null;
  return { raw: raw, base: path.basename(raw) };
}

function firstProgramOf(cmd) {
  if (typeof cmd === 'string') return firstProgramFromScript(cmd);
  if (!Array.isArray(cmd) || !cmd.length) return null;
  const argv = cmd.map(String);
  const idx = skipEnvPrefix(argv, 0);
  if (idx >= argv.length) return null;
  const raw = stripSurroundingQuotes(argv[idx]);
  if (!raw) return null;
  const base = path.basename(raw);
  if (SHELL_NAMES.indexOf(base) !== -1) {
    let j = idx + 1;
    while (j < argv.length) {
      const arg = argv[j];
      if (arg === '-c' || /^-[a-zA-Z]*c$/.test(arg)) {
        return j + 1 < argv.length ? firstProgramFromScript(argv[j + 1]) : null;
      }
      if (arg === '-o' || arg === '+o') {
        j += 2;
        continue;
      }
      if (/^-[a-zA-Z]+$/.test(arg)) {
        j++;
        continue;
      }
      break;
    }
  }
  return { raw: raw, base: base };
}

function lightPatternMatch(cmd, patterns) {
  if (typeof patterns !== 'string' || !patterns) return null;
  const list = patterns
    .split(',')
    .map(function (p) {
      return p.trim();
    })
    .filter(Boolean);
  if (!list.length) return null;
  const joined = Array.isArray(cmd) ? cmd.map(String).join(' ') : typeof cmd === 'string' ? cmd : '';
  if (!joined.trim()) return null;
  let basenames = null;
  let firstProg;
  let firstComputed = false;
  for (let i = 0; i < list.length; i++) {
    const pat = list[i];
    if (pat.indexOf('first:') === 0) {
      const target = pat.slice(6).trim();
      if (!target) continue;
      if (!firstComputed) {
        firstProg = firstProgramOf(cmd);
        firstComputed = true;
      }
      if (!firstProg) continue;
      if (target.indexOf('/') !== -1 ? firstProg.raw === target : firstProg.base === target) return pat;
    } else {
      if (basenames === null) {
        basenames = joined
          .split(/[\s;&|()]+/)
          .map(stripSurroundingQuotes)
          .filter(Boolean)
          .map(function (w) {
            return path.basename(w);
          })
          .filter(Boolean);
      }
      for (let j = 0; j < basenames.length; j++) {
        if (globMatch(pat, basenames[j])) return pat;
      }
    }
  }
  return null;
}

function lightPatternsOf(ctx) {
  try {
    const v = _config.get(ctx, 'runner.lightPatterns');
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

function countsAgainstCeiling(rec) {
  return !!rec && !rec.light;
}

function hasHeavyWaits(rec) {
  return !!(
    rec &&
    rec.heavyWaits &&
    typeof rec.heavyWaits === 'object' &&
    !Array.isArray(rec.heavyWaits) &&
    Object.keys(rec.heavyWaits).length > 0
  );
}

function parseHeavyWaitPid(raw) {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw > 1) return raw;
  } else if (typeof raw === 'string' && raw.length <= 16 && /^[1-9][0-9]*$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 1) return n;
  }
  const shown = raw === undefined ? '' : String(raw).slice(0, 80);
  throw new Error('invalid --pid: ' + shown);
}

function heavyWaitSinceOf(rec) {
  if (!rec || rec.state !== 'running' || !hasHeavyWaits(rec)) return null;
  let oldestMs = Infinity;
  let oldestIso = null;
  const keys = Object.keys(rec.heavyWaits);
  for (let i = 0; i < keys.length; i++) {
    const v = rec.heavyWaits[keys[i]];
    if (typeof v !== 'string' || !v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldestIso = v;
    }
  }
  return oldestIso;
}

function isWaiterPidDead(pidNum, deps) {
  if (deps && typeof deps.pidAlive === 'function') {
    try {
      const v = deps.pidAlive(pidNum);
      // Only an explicit `false` proves the waiter is dead; unknown/null/undefined/throw keeps the wait.
      return v === false;
    } catch {
      return false;
    }
  }
  return !alive(pidNum);
}

function idleSettings(ctx) {
  let minutes = 15;
  let cpuSec = 2;
  try {
    const m = _config.get(ctx, 'runner.idleMinutes');
    if (typeof m === 'number' && Number.isFinite(m) && m > 0) minutes = m;
  } catch {
    /* defaults make a corrupt config explicit in name/value but never disable accounting */
  }
  try {
    const c = _config.get(ctx, 'runner.idleCpuSec');
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) cpuSec = c;
  } catch {
    /* same conservative window; no process is stopped either way */
  }
  return { minutes: minutes, cpuSec: cpuSec, windowMs: minutes * 60 * 1000 };
}

function groupCpuOf(table, rec) {
  let total = 0;
  let members = 0;
  for (let i = 0; i < table.length; i++) {
    const p = table[i];
    if (rec.pgid ? p.pgid === rec.pgid : p.pid === rec.pid) {
      if (!(typeof p.cpuSec === 'number' && Number.isFinite(p.cpuSec) && p.cpuSec >= 0)) return null;
      members++;
      total += p.cpuSec;
    }
  }
  return members ? { total: total, members: members } : null;
}

function flagIdleLight(rec, deps) {
  const flags = rec.flags && typeof rec.flags === 'object' && !Array.isArray(rec.flags) ? rec.flags : {};
  flags['idle-light'] = new Date(nowMsOf(deps)).toISOString();
  rec.flags = flags;
}

function reclassRunning(ctx, id, light, by, deps, opts) {
  let changed = false;
  let handedToHeavyWait = false;
  let rec;
  try {
    rec = updateJob(ctx, id, function (r) {
      // `run light` on a job the runner made light for idleness, heavy-wait, or a running child pins it as manual,
      // so a later CPU burst, heavy-wait leave, or child exit does not count it again.
      const pinAuto =
        light &&
        by === 'manual' &&
        r.light &&
        (r.lightBy === 'idle' || r.lightBy === 'heavy-wait' || r.lightBy === 'child');
      const childFromIdle = light && by === 'child' && r.light && r.lightBy === 'idle';
      if (r.state !== 'running' || (!!r.light === light && !pinAuto && !childFromIdle)) return r;
      if (opts && opts.onlyIfIdleLight && (r.lightBy !== 'idle' || hasHeavyWaits(r))) return r;
      if (opts && opts.onlyIfChildLight && r.lightBy !== 'child') return r;
      if (opts && opts.onlyIfChildLight && !light && hasHeavyWaits(r)) {
        r.light = true;
        r.lightBy = 'heavy-wait';
        handedToHeavyWait = true;
        return r;
      }
      r.light = light;
      r.lightBy = by;
      if (by === 'idle') flagIdleLight(r, deps);
      else if (r.flags && typeof r.flags === 'object' && !Array.isArray(r.flags)) delete r.flags['idle-light'];
      changed = true;
      return r;
    });
  } catch {
    return null;
  }
  if (!rec) return null;
  if (handedToHeavyWait) {
    ledgerJob(ctx, 'job.class', rec, { result: 'light', reason: 'heavy-wait' }, optsForLedger(deps));
    return rec;
  }
  if (!changed) return rec;
  const kind = (opts && opts.ledgerKind) || 'job.class';
  const reason = opts && opts.ledgerReason !== undefined ? opts.ledgerReason : by;
  ledgerJob(ctx, kind, rec, { result: light ? 'light' : 'counted', reason: reason }, optsForLedger(deps));
  return rec;
}

function reconcileChildLight(ctx, ids, deps, opts) {
  const demoteOnly = !!(opts && opts.demoteOnly);
  const seen = Object.create(null);
  const running = [];
  if (Array.isArray(ids)) {
    for (let i = 0; i < ids.length; i++) {
      const id = String(ids[i] || '');
      if (!ID_RE.test(id) || seen[id]) continue;
      seen[id] = true;
      const rec = readJobLive(ctx, id);
      if (rec && rec.state === 'running') running.push(rec);
    }
  }
  const childOf = Object.create(null);
  for (let i = 0; i < running.length; i++) {
    const r = running[i];
    const pid = typeof r.parentJob === 'string' ? r.parentJob.trim() : '';
    if (pid && pid !== r.id && ID_RE.test(pid) && !childOf[pid]) {
      childOf[pid] = r.id;
    }
  }
  let demoted = 0;
  let counted = 0;
  for (let i = 0; i < running.length; i++) {
    const rec = running[i];
    const childId = childOf[rec.id];
    if (childId) {
      if (!rec.light || rec.lightBy === 'idle') {
        const after = reclassRunning(ctx, rec.id, true, 'child', deps, {
          ledgerKind: 'job.light',
          ledgerReason: 'by=child child=' + childId,
        });
        if (!rec.light && after && after.light) demoted++;
      }
    } else if (!demoteOnly && rec.light && rec.lightBy === 'child') {
      const endedChildId = opts && opts.endedChildOf && opts.endedChildOf[rec.id] ? opts.endedChildOf[rec.id] : null;
      const after = reclassRunning(ctx, rec.id, false, null, deps, {
        onlyIfChildLight: true,
        ledgerKind: 'job.unlight',
        ledgerReason: endedChildId ? 'by=child child=' + endedChildId : 'by=child',
      });
      if (after && !after.light) counted++;
    }
  }
  return { demoted: demoted, counted: counted };
}

function optsForLedger(deps) {
  return deps ? { nowMs: nowMsOf(deps) } : undefined;
}

async function checkIdle(ctx, state, opts) {
  state = state || {};
  opts = opts || {};
  const deps = opts.deps || {};
  if (opts.signal && opts.signal.aborted) return { demoted: 0, counted: 0 };
  const nowMs = nowMsOf(deps);
  if (typeof state.lastIdleAt === 'number' && nowMs >= state.lastIdleAt) {
    const everyMs =
      typeof opts.idleSampleEveryMs === 'number' && opts.idleSampleEveryMs >= 0
        ? opts.idleSampleEveryMs
        : IDLE_SAMPLE_INTERVAL_MS;
    if (nowMs - state.lastIdleAt < everyMs) return { demoted: 0, counted: 0 };
  }
  state.lastIdleAt = nowMs;
  if (!state.idle) state.idle = Object.create(null);
  let running;
  try {
    const recs = Array.isArray(opts.ids)
      ? opts.ids
          .map(function (id) {
            return ID_RE.test(String(id)) ? readJobLive(ctx, String(id)) : null;
          })
          .filter(Boolean)
      : (typeof deps.allJobs === 'function' ? deps.allJobs : allJobs)(ctx);
    running = recs.filter(function (r) {
      return r.state === 'running';
    });
  } catch {
    return { demoted: 0, counted: 0 };
  }
  const activeIds = Object.create(null);
  const eligible = [];
  for (let i = 0; i < running.length; i++) {
    const rec = running[i];
    activeIds[rec.id] = true;
    // Only an automatic idle classification may be reversed automatically. --light, a pattern, a heavy-wait
    // and a manual `run light` are explicit or active states; measuring idleness must never undo them.
    if (rec.parentJob || hasHeavyWaits(rec) || (rec.light && rec.lightBy !== 'idle')) {
      delete state.idle[rec.id];
      continue;
    }
    eligible.push(rec);
  }
  Object.keys(state.idle).forEach(function (id) {
    if (!activeIds[id]) delete state.idle[id];
  });
  if (!eligible.length) return { demoted: 0, counted: 0 };
  let table;
  try {
    table = await readCpuRowsAsync(deps, opts);
  } catch {
    return { demoted: 0, counted: 0 };
  }
  if (!table || (opts.signal && opts.signal.aborted)) return { demoted: 0, counted: 0 };
  const settings = idleSettings(ctx);
  let demoted = 0;
  let counted = 0;
  for (let i = 0; i < eligible.length; i++) {
    const rec = eligible[i];
    const groupCpu = groupCpuOf(table, rec);
    let sample = state.idle[rec.id];
    if (!groupCpu) {
      // No evidence is not an idle waiter. Keep the baseline: a brief ps failure must not become a
      // CPU burst later, or erase a long low-CPU interval before it.
      continue;
    }
    const cpuSec = groupCpu.total;
    if (
      sample &&
      (cpuSec < sample.cpuSec ||
        sample.pid !== rec.pid ||
        sample.pgid !== rec.pgid ||
        sample.members !== groupCpu.members)
    )
      sample = null;
    // The baseline is the start of the current window: it is kept across the minute-by-minute passes until the
    // window is full or the group used more than the threshold, so a 15-minute window is measured over 15
    // minutes and not over the last pass alone.
    const fresh = { pid: rec.pid, pgid: rec.pgid, members: groupCpu.members, atMs: nowMs, cpuSec: cpuSec };
    if (!sample) {
      state.idle[rec.id] = fresh;
      continue;
    }
    const elapsedMs = nowMs - sample.atMs;
    const usedSec = cpuSec - sample.cpuSec;
    if (usedSec < 0 || elapsedMs < 0) {
      state.idle[rec.id] = fresh;
      continue;
    }
    if (rec.light) {
      // idle-light: counted again as soon as it used more than the threshold within one window
      if (usedSec > settings.cpuSec) {
        const changed = reclassRunning(ctx, rec.id, false, null, deps, { onlyIfIdleLight: true });
        if (changed && !changed.light) counted++;
        state.idle[rec.id] = fresh;
      } else if (elapsedMs >= settings.windowMs) {
        state.idle[rec.id] = fresh;
      }
    } else if (usedSec >= settings.cpuSec) {
      state.idle[rec.id] = fresh; // busy in this window: a new window starts now
    } else if (elapsedMs >= settings.windowMs) {
      const changed = reclassRunning(ctx, rec.id, true, 'idle', deps);
      if (changed && changed.light) demoted++;
      state.idle[rec.id] = fresh;
    }
  }
  return { demoted: demoted, counted: counted };
}

function resolveParentRecord(ctx, req, rec) {
  const hasPreset = !!(rec && rec.parentJob);
  const id = hasPreset
    ? String(rec.parentJob).trim()
    : req && req.env && typeof req.env.KEYFLIP_JOB_ID === 'string'
      ? req.env.KEYFLIP_JOB_ID.trim()
      : '';
  if (!id || id === (rec && rec.id) || !ID_RE.test(id)) return null;
  const parent = readJobLive(ctx, id);
  if (hasPreset) return { id: id, rec: parent };
  if (!parent || LIVE.indexOf(parent.state) === -1) return null;
  return { id: id, rec: parent };
}

function normalizePriority(p) {
  return typeof p === 'string' && Object.prototype.hasOwnProperty.call(PRIORITY_RANK, p) ? p : 'normal';
}

function parsePriority(raw, required) {
  if (!required && (raw === undefined || raw === null)) return 'normal';
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (PRIORITIES.indexOf(s) === -1) {
    throw new Error(
      "invalid priority '" + (raw === undefined ? '' : raw) + "' (expected: " + PRIORITIES.join(', ') + ')',
    );
  }
  return s;
}

function sanitizePriorityReason(raw) {
  if (raw === undefined || raw === null || typeof raw !== 'string') return null;
  const collapsed = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!collapsed) return null;
  const scrubbed = ledger.scrub(collapsed, null, PRIORITY_REASON_MAX);
  return (scrubbed ? scrubbed.trim() : '') || null;
}

function parsePriorityReason(priority, raw) {
  const cleaned = sanitizePriorityReason(raw);
  if (priority === 'high' && !cleaned) {
    throw new Error('a reason is required for high priority (--reason <text>)');
  }
  return cleaned;
}

function formatPriorityLedgerReason(from, to, by, why) {
  return 'from=' + from + ' to=' + to + ' by=' + (by || '-') + ' why=' + (why || '-');
}

function priorityRank(rec) {
  return PRIORITY_RANK[normalizePriority(rec && rec.priority)];
}

function resolveBy(optsBy, env, fallbackOwner) {
  if (optsBy !== undefined && optsBy !== null && String(optsBy).trim() !== '') {
    return String(optsBy).trim();
  }
  const envOwner = env && typeof env.KEYFLIP_RUN_OWNER === 'string' ? env.KEYFLIP_RUN_OWNER.trim() : '';
  if (envOwner) return envOwner;
  return fallbackOwner || null;
}

function compareRequestOrder(a, b) {
  const pa = priorityRank(a);
  const pb = priorityRank(b);
  if (pa !== pb) return pa - pb;
  const ta = Date.parse((a && a.requestedAt) || '');
  const tb = Date.parse((b && b.requestedAt) || '');
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  const ia = (a && a.id) || '';
  const ib = (b && b.id) || '';
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

function slotsSummary(ctx, records) {
  const max = maxJobsOf(ctx);
  const jobs = records || allJobs(ctx);
  let used = 0;
  let waiting = 0;
  for (let i = 0; i < jobs.length; i++) {
    const r = jobs[i];
    if (r.state === 'running' && countsAgainstCeiling(r)) used++;
    else if (r.state === 'waiting') waiting++;
  }
  return { max: max, used: used, waiting: waiting };
}

// Waiting jobs always keep their request file in the queue directory, so reading only those records is
// enough: scanning every record in jobs/ took 4-5 s at load ~500 (1700 records, FAB-3801).
function waitingAhead(ctx, id) {
  let files;
  try {
    files = fs.readdirSync(queueDir(ctx));
  } catch {
    files = [];
  }
  const waiting = [];
  files.forEach(function (f) {
    const m = /^(j-[0-9a-f-]+)\.json$/.exec(f);
    if (!m || !ID_RE.test(m[1])) return;
    const r = readJobLive(ctx, m[1]);
    if (r && r.state === 'waiting') waiting.push(r);
  });
  waiting.sort(compareRequestOrder);
  for (let i = 0; i < waiting.length; i++) {
    if (waiting[i].id === id) return i;
  }
  return waiting.length;
}

function keepDoneMs(ctx, opts) {
  if (opts && typeof opts.keepMs === 'number' && Number.isFinite(opts.keepMs) && opts.keepMs >= 0) {
    return opts.keepMs;
  }
  return _config.get(ctx, 'runner.keepDoneHours') * 3600 * 1000;
}

function archiveDone(ctx, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const keepMs = keepDoneMs(ctx, opts);
  const moved = new Set();
  const kept = archiveRecords(jobsDir(ctx), jobsDoneDir(ctx), keepMs, nowMs, moved);
  archiveRecords(
    jobsDoneDir(ctx),
    jobsArchiveDir(ctx),
    _config.get(ctx, 'runner.archiveDays') * 86400000,
    nowMs,
    moved,
  );
  return { moved: moved.size, kept: kept };
}

function archiveRecords(dir, doneDir, keepMs, nowMs, moved) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let doneDirReady = false;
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
      const target = path.join(doneDir, f);
      // Link first: a rename would silently overwrite an archive that already has this name.
      fs.linkSync(src, target);
      fs.unlinkSync(src);
      moved.add(id);
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        // The archive already holds this name. Keep both copies unless they are identical.
        let same = false;
        try {
          same = fs.readFileSync(path.join(doneDir, f), 'utf8') === raw;
        } catch {
          same = false;
        }
        if (same) {
          try {
            fs.unlinkSync(src);
            moved.add(id);
          } catch (e2) {
            if (!e2 || e2.code !== 'ENOENT') kept++;
          }
        } else {
          kept++;
        }
      } else if (e && e.code === 'ENOENT') {
        /* the source vanished or the link target was removed: nothing to move */
      } else {
        kept++;
      }
    }
  }
  return kept;
}

function ledgerJob(ctx, kind, rec, extra, opts) {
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
    opts,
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

function nowMsOf(deps) {
  if (deps && typeof deps.nowMs === 'function') return deps.nowMs();
  if (deps && typeof deps.nowMs === 'number' && Number.isFinite(deps.nowMs)) return deps.nowMs;
  return Date.now();
}

// A read-only, tri-state check. A successful signal-zero probe cannot establish identity across a boot.
// The leader can exit while its process group keeps working; only ESRCH on the leader lets us ask the group.
function fastAlive(rec, deps) {
  if (!rec || !Number.isSafeInteger(rec.pid) || rec.pid <= 0) return null;
  const probe = (deps && deps.kill) || process.kill.bind(process);
  let live = true;
  try {
    probe(rec.pid, 0);
  } catch (e) {
    if (e && e.code === 'EPERM') live = true;
    else {
      if (!e || e.code !== 'ESRCH') return null;
      live = false;
      if (Number.isSafeInteger(rec.pgid) && rec.pgid > 1) {
        try {
          probe(-rec.pgid, 0);
          live = true;
        } catch (g) {
          if (g && g.code === 'EPERM') live = true;
          else if (g && g.code === 'ESRCH') live = false;
          else return null;
        }
      }
    }
  }
  if (!live) return false;
  let uptime;
  try {
    uptime = deps && typeof deps.uptime === 'function' ? deps.uptime() : os.uptime();
  } catch {
    return null;
  }
  const now = nowMsOf(deps);
  const started = rec.startedAtMs ?? Date.parse(rec.startedAt || '');
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(uptime) ||
    uptime < 0 ||
    !Number.isFinite(started) ||
    started <= 0 ||
    started > now
  )
    return null;
  return started > now - uptime * 1000;
}

// Every synchronous ps call has the same bound and preserves failure as unknown, including partial output.
function runPs(args, deps) {
  try {
    const r = ((deps && deps.run) || execRun)('ps', args, undefined, { timeoutMs: PS_TIMEOUT_MS });
    return r && r.code === 0 && !r.timedOut && !r.error && typeof r.stdout === 'string' && r.stdout.trim()
      ? r.stdout
      : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid, deps) {
  if (deps && typeof deps.pidAlive === 'function') return !!deps.pidAlive(pid);
  return alive(pid);
}

function isGroupAlive(pgid, deps) {
  if (deps && typeof deps.groupAlive === 'function') return !!deps.groupAlive(pgid);
  if (deps && typeof deps.pidAlive === 'function') return !!deps.pidAlive(pgid);
  return groupAlive(pgid);
}

function resolveNotifySend(ctx, deps) {
  if (deps && typeof deps.notifySend === 'function') return deps.notifySend;
  if (deps && typeof deps.notify === 'function') return deps.notify;
  if (deps && deps.notify && typeof deps.notify.send === 'function') return deps.notify.send;
  if (ctx && ctx.notify && typeof ctx.notify.send === 'function') return ctx.notify.send;
  return _notify.send;
}

// ps etime "[[dd-]hh:]mm:ss" -> seconds.
function etimeSec(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s || '').trim());
  if (!m) return null;
  return (
    (parseInt(m[1] || '0', 10) * 24 + parseInt(m[2] || '0', 10)) * 3600 + parseInt(m[3], 10) * 60 + parseInt(m[4], 10)
  );
}

// The process table: [{ pid, ppid, pgid, etime, ageSec, cpuSec, command }]. deps.ps may hand in the raw
// text (tests) or a ready array. CPU time is cumulative user + system seconds of the process.
function processTable(deps) {
  deps = deps || {};
  let text;
  let hasCpu;
  try {
    if (Array.isArray(deps.ps)) text = deps.ps;
    else if (typeof deps.ps === 'function') text = deps.ps();
    else if (typeof deps.ps === 'string') text = deps.ps;
    else {
      text = runPs(['-axww', '-o', 'pid=,ppid=,pgid=,etime=,time=,command='], deps);
      hasCpu = true;
    }
  } catch {
    text = null;
  }
  // A table a caller handed in is known, even when empty (the test guard's "no processes"); an
  // empty answer from ps is not.
  if (Array.isArray(text)) return text;
  const rows = parsePs(text, hasCpu);
  if (rows.length) return rows;
  return Object.defineProperty([], 'unknown', { value: true });
}

function parsePs(text, hasCpu) {
  const out = [];
  String(text || '')
    .split(/\r?\n/)
    .forEach(function (line) {
      let pid;
      let ppid;
      let pgid;
      let etime;
      let cpuSec;
      let command;
      if (hasCpu === true) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (!m) return;
        pid = parseInt(m[1], 10);
        ppid = parseInt(m[2], 10);
        pgid = parseInt(m[3], 10);
        etime = m[4];
        cpuSec = cpuTimeSec(m[5]);
        command = m[6] !== undefined ? m[6] : '';
      } else if (hasCpu === false) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (!m) return;
        pid = parseInt(m[1], 10);
        ppid = parseInt(m[2], 10);
        pgid = parseInt(m[3], 10);
        etime = m[4];
        cpuSec = null;
        command = m[5] !== undefined ? m[5] : '';
      } else {
        // Auto-detect only for raw string deps.ps: exact cpuTimeSec pattern allowing end-of-line.
        const m =
          /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+((?:(?:\d+-)?\d+:)?\d+:\d+(?:\.\d+)?)(?:\s+(.*)|$)|\s+(.*))?$/.exec(
            line,
          );
        if (!m) return;
        pid = parseInt(m[1], 10);
        ppid = parseInt(m[2], 10);
        pgid = parseInt(m[3], 10);
        etime = m[4];
        cpuSec = m[5] ? cpuTimeSec(m[5]) : null;
        command = m[6] !== undefined ? m[6] : m[7] !== undefined ? m[7] : '';
      }
      out.push({
        pid: pid,
        ppid: ppid,
        pgid: pgid,
        etime: etime,
        ageSec: etimeSec(etime),
        cpuSec: cpuSec,
        command: command,
      });
    });
  return out;
}

// One process's row, from ps asked about that pid only. The whole table (`ps -axww`) took 5-234 s at load ~500
// (FAB-3801); a single pid answers in a fraction of a second.
function procRow(pid, deps) {
  deps = deps || {};
  if (deps.ps !== undefined) return procOf(processTable(deps), pid);
  const text = runPs(['-ww', '-o', 'pid=,ppid=,pgid=,etime=,command=', '-p', String(pid)], deps);
  return procOf(parsePs(text, false), pid);
}

function procOf(table, pid) {
  for (let i = 0; i < table.length; i++) if (table[i].pid === pid) return table[i];
  return null;
}

// Is the recorded leader still the process the job started?
//   'same' (alive, same group, started at the recorded time) | 'gone' | 'other' (pid reused) | 'unknown' (no ps)
function leaderCheck(rec, deps) {
  if (!isPidAlive(rec.pid, deps)) return 'gone';
  const p = procOf(processTable(deps), rec.pid);
  if (!p) return 'unknown';
  if (p.pgid !== rec.pgid) return 'other';
  if (p.ageSec !== null && rec.startedAtMs && Math.abs(nowMsOf(deps) - p.ageSec * 1000 - rec.startedAtMs) > 5000)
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
function lockState(rec, deps) {
  const lockPath = rec.criticalLock;
  if (!lockPath) return false;
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch (e) {
    return e && e.code === 'ENOENT' ? false : null;
  }
  if (st.isDirectory && st.isDirectory()) {
    // A folder lock carries no pid: only its creation time can say whether it belongs to this job.
    const born = st.birthtimeMs || st.mtimeMs;
    return born >= (rec.startedAtMs || 0) - 1000;
  }
  // Opening a pipe waits for its writer, maybe for ever: nothing but a plain file is opened.
  if (st.isFile && !st.isFile()) return null;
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
  } catch (e) {
    return e && e.code === 'ENOENT' ? false : null;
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
    if (deps && deps.fast) return null;
    const table = processTable(deps);
    return table.unknown ? null : inJobTree(table, rec, pid);
  }
  const born = st.birthtimeMs || st.mtimeMs;
  return born >= (rec.startedAtMs || 0) - 1000;
}

function lockHeldBy(rec, deps) {
  // Unknown ownership is never permission to release a critical section.
  return lockState(rec, deps) !== false;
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
  if (isAlive === false) {
    if (deps && deps.fast && rec.criticalLock && lockState(rec, deps) === null)
      return { critical: true, reasons: ['lock-unverified'] };
    return { critical: false, reasons: reasons };
  }
  if (rec.critical) reasons.push('flag');
  if (rec.criticalSelf) reasons.push('self');
  if (rec.criticalLock) {
    const held = lockState(rec, deps);
    if (held !== false) reasons.push(held === null ? 'lock-unverified' : 'lock');
  }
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
  if (!r || !isPidAlive(r.pid, deps)) return false;
  if (r.pid === process.pid) return true;
  let info = null;
  if (deps && typeof deps.procInfo === 'function') {
    try {
      info = deps.procInfo(r.pid);
    } catch {
      return null;
    }
  } else {
    const out = runPs(['-o', 'etime=,command=', '-p', String(r.pid)], deps);
    const m = /^\s*(\S+)\s+(.*)$/.exec(String(out || '').trim());
    if (m) info = { ageSec: etimeSec(m[1]), command: m[2] };
  }
  if (!info || typeof info.command !== 'string' || !info.command || !Number.isFinite(info.ageSec)) return null;
  if (!/\brun\s+serve\b/.test(info.command)) return false;
  // The record is written when the serve loop starts, which can be well after the process started (keyflipd
  // starts its parts in turn, slower under load: 35 s was seen on 3 Dec). A reused pid started AFTER the record,
  // so only that direction needs to be tight; allow up to 5 min for the record to follow the process start.
  if (r.startedAtMs && info.ageSec !== null) {
    const procStartMs = Date.now() - info.ageSec * 1000;
    if (procStartMs > r.startedAtMs + 5000 || r.startedAtMs - procStartMs > 300000) return false;
  }
  return true;
}

// Is the runner up? Cheap: no scan of the job records (submit needs only this).
function runnerUp(ctx, deps) {
  const r = readRunner(ctx);
  const up = isRunnerProcess(r, deps);
  return { alive: up, pid: up ? r.pid : null };
}

function runnerState(ctx, deps) {
  const r = readRunner(ctx);
  let up = deps && deps.fast ? (r ? fastAlive(r, deps) : false) : isRunnerProcess(r, deps);
  if (!r && readFaultOf(runnerFile(ctx))) up = null; // the runner's own file is there and unreadable: not known
  return {
    alive: up,
    checked: deps && deps.fast ? 'pid' : 'process',
    pid: up ? r.pid : null,
    startedAt: up ? r.startedAt || null : null,
    label: LABEL,
    installed: ctx.platform === 'darwin' || process.platform === 'darwin' ? fs.existsSync(plistPath(ctx.home)) : null,
    slots: slotsSummary(ctx, deps && deps.records),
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
  if (mine && mine.pid !== process.pid) {
    const up = isRunnerProcess(mine, opts.deps);
    if (up !== false)
      return Promise.resolve({
        ok: false,
        reason: up === null ? 'runner-unverified' : 'already-running',
        pid: mine.pid,
      });
  }
  fs.mkdirSync(queueDir(ctx), { recursive: true, mode: 0o700 });
  fs.mkdirSync(jobsDir(ctx), { recursive: true, mode: 0o700 });
  fs.mkdirSync(logsDir(ctx), { recursive: true, mode: 0o700 });
  fs.mkdirSync(exitsDir(ctx), { recursive: true, mode: 0o700 });
  const bootMs = Date.now();
  atomicWrite(
    runnerFile(ctx),
    JSON.stringify({ pid: process.pid, startedAt: new Date(bootMs).toISOString(), startedAtMs: bootMs }) + '\n',
    0o600,
  );

  // drainQueue runs when something changed (a request arrived, a job ended) and on every slow tick; a fast tick
  // with nothing new skips it (each pass reads every request and running record: FAB-3801).
  let queueDirty = true;
  let adopting = true;
  const children = {}; // id -> ChildProcess (jobs this runner started; it gets their exit codes)
  const adopted = {}; // id -> true (live jobs from an earlier runner; only liveness is known)
  const runningParentOf = Object.create(null); // childId -> parentId
  const runningChildrenOf = Object.create(null); // parentId -> Set<childId>
  const lastCritical = {}; // id -> bool, lock-driven transitions
  const flagState = { lastChecked: {}, lastOwnerEtime: {}, orphan: {} };
  const idleState = {};
  const trackedIds = function () {
    const seen = Object.create(null);
    return Object.keys(children)
      .concat(Object.keys(adopted))
      .filter(function (id) {
        if (seen[id]) return false;
        seen[id] = true;
        return true;
      });
  };

  function trackChildLink(childId, parentId) {
    if (!parentId || parentId === childId || !ID_RE.test(parentId)) return;
    const prev = runningParentOf[childId];
    if (prev && prev !== parentId && runningChildrenOf[prev]) {
      runningChildrenOf[prev].delete(childId);
      if (runningChildrenOf[prev].size === 0) delete runningChildrenOf[prev];
    }
    runningParentOf[childId] = parentId;
    if (!runningChildrenOf[parentId]) runningChildrenOf[parentId] = new Set();
    runningChildrenOf[parentId].add(childId);
  }

  function untrackChildLink(childId, fallbackParentId) {
    const parentId = runningParentOf[childId] || fallbackParentId || null;
    delete runningParentOf[childId];
    if (parentId && runningChildrenOf[parentId]) {
      runningChildrenOf[parentId].delete(childId);
      if (runningChildrenOf[parentId].size === 0) delete runningChildrenOf[parentId];
    }
    return parentId;
  }

  function firstRunningChildOf(parentId) {
    const set = runningChildrenOf[parentId];
    if (!set || !set.size) return null;
    for (const cid of set) {
      if (!children[cid] && !adopted[cid]) {
        set.delete(cid);
        if (runningParentOf[cid] === parentId) delete runningParentOf[cid];
        continue;
      }
      const r = readJobLive(ctx, cid);
      if (r && r.state === 'running' && r.parentJob === parentId) return cid;
      set.delete(cid);
      if (runningParentOf[cid] === parentId) delete runningParentOf[cid];
    }
    if (set.size === 0) delete runningChildrenOf[parentId];
    return null;
  }

  function finish(id, code, signal, extra) {
    let rec = null;
    let efToRemove = null;
    const isChild = Object.prototype.hasOwnProperty.call(children, id);
    // The runner must survive a record it cannot write (the job's end is then re-read on adoption).
    try {
      updateJob(ctx, id, function (r) {
        if (LIVE.indexOf(r.state) === -1) return r; // stop() already closed it (runner was down then)
        efToRemove = exitFileOf(ctx, r);
        const state = extra && extra.state ? extra.state : 'exited';
        let exitCode = typeof code === 'number' ? code : null;
        const sig = signal || null;
        if (!isChild && state === 'exited' && exitCode === null && !sig && !(extra && extra.error)) {
          const fromFile = readExitFile(efToRemove);
          if (fromFile !== null) exitCode = fromFile;
        }
        r.state = state;
        r.exitCode = exitCode;
        r.signal = sig;
        // An adopted job's end is seen, not reported: without a readable exit file its exit status is unknown.
        if (r.state === 'exited' && r.exitCode === null && !r.signal) r.exitUnknown = true;
        r.endedAt = new Date().toISOString();
        delete r.heavyWaits;
        if (extra && extra.error) r.error = extra.error;
        rec = r;
        return r;
      });
    } catch {
      rec = null;
    }
    _mcprun.removeForJob(ctx, id);
    if (rec) {
      removeExitFile(efToRemove);
      const result =
        rec.state === 'failed'
          ? 'failed'
          : rec.state === 'lost'
            ? 'lost'
            : rec.signal
              ? 'signal:' + rec.signal
              : rec.exitCode === 0
                ? 'ok'
                : typeof rec.exitCode === 'number'
                  ? 'exit:' + rec.exitCode
                  : 'exit:unknown';
      ledgerJob(ctx, 'job.exit', rec, {
        result: result,
        reason: (extra && extra.error) || (rec.stopRequested ? 'stopped' : null),
      });
    }
    queueDirty = true; // a slot may be free
    delete children[id];
    delete adopted[id];
    delete lastCritical[id];
    delete flagState.lastChecked[id];
    delete flagState.lastOwnerEtime[id];
    delete flagState.orphan[id];
    if (idleState.idle) delete idleState.idle[id];
    const parentId = untrackChildLink(id, rec && rec.parentJob);
    if (!adopting && parentId && (children[parentId] || adopted[parentId]) && !firstRunningChildOf(parentId)) {
      const endedChildOf = Object.create(null);
      endedChildOf[parentId] = id;
      reconcileChildLight(ctx, [parentId], opts.deps, { endedChildOf: endedChildOf });
    }
    return rec;
  }

  function countedRunning() {
    const seen = Object.create(null);
    let n = 0;
    Object.keys(children)
      .concat(Object.keys(adopted))
      .forEach(function (id) {
        if (seen[id]) return;
        seen[id] = true;
        const r = readJobLive(ctx, id);
        if (r && r.state === 'running' && countsAgainstCeiling(r)) n++;
      });
    return n;
  }

  function start(req, parentJob) {
    const failRes = { started: false, delta: 0, demoted: 0, wokeWaitingParent: false };
    const rec = readJobLive(ctx, req.id);
    if (!rec || (rec.state !== 'queued' && rec.state !== 'waiting')) return failRes;
    // A request nobody picked up in time was already given up by its caller: never start it hours later.
    // Waiting jobs were already accepted by a runner and are never failed as stale.
    if (rec.state === 'queued') {
      const reqMs = Date.parse(rec.requestedAt || '');
      if (!(reqMs > 0) || nowMsOf(opts.deps) - reqMs > STALE_REQUEST_MS) {
        finish(rec.id, null, null, {
          state: 'failed',
          error: 'stale request: the runner was not serving when it was made',
        });
        return failRes;
      }
    }
    const logFile = rec.log || path.join(logsDir(ctx), rec.id + '.log');
    const ef = rec.exitFile || exitFile(ctx, rec.id);
    let out = null;
    let child = null;
    let err = null;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.mkdirSync(path.dirname(ef), { recursive: true, mode: 0o700 });
      out = fs.openSync(logFile, 'a', 0o600);
      const env = Object.assign({}, req.env || process.env, {
        KEYFLIP_JOB_ID: rec.id,
        KEYFLIP_JOB_OWNER: rec.owner,
      });
      child = spawnFn(WRAPPER_SHELL, wrapperArgv(ef, rec.cmd), {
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
      return failRes;
    }
    children[rec.id] = child;
    // Listeners first: whatever happens to the record below, the exit is still seen.
    child.on('error', function (e) {
      finish(rec.id, null, null, { error: String((e && (e.code || e.message)) || e) });
    });
    child.on('exit', function (code, signal) {
      finish(rec.id, code, signal);
    });
    const startedAtMs = nowMsOf(opts.deps);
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
        r.exitFile = ef;
        if (parentJob) r.parentJob = parentJob;
        return r;
      });
    } catch {
      started = null;
    }
    if (started)
      ledgerJob(
        ctx,
        'job.start',
        started,
        {
          result: 'started',
          reason: started.critical ? 'critical' : started.label || null,
        },
        { nowMs: startedAtMs },
      );
    let selfCounted = 0;
    let demoted = 0;
    let wokeWaitingParent = false;
    if (children[rec.id]) {
      const effectiveParent = (started && started.parentJob) || parentJob || rec.parentJob || null;
      if (effectiveParent) trackChildLink(rec.id, effectiveParent);
      selfCounted = countsAgainstCeiling(started || rec) ? 1 : 0;
      const reconcileIds = [];
      if (effectiveParent) {
        if (children[effectiveParent] || adopted[effectiveParent]) {
          reconcileIds.push(effectiveParent);
          if (idleState.idle) delete idleState.idle[effectiveParent];
        } else {
          // Parent is queued/waiting and now has a running child, so it can start as light(child).
          wokeWaitingParent = true;
        }
      }
      const existingChildId = firstRunningChildOf(rec.id);
      if (existingChildId) {
        reconcileIds.push(existingChildId);
        if (idleState.idle) delete idleState.idle[rec.id];
      }
      if (reconcileIds.length > 0 && started) {
        reconcileIds.push(started.id);
        const res = reconcileChildLight(ctx, reconcileIds, opts.deps, { demoteOnly: true });
        demoted = res.demoted;
        if (demoted > 0) queueDirty = true;
      }
      if (wokeWaitingParent) queueDirty = true;
    }
    return { started: true, delta: selfCounted - demoted, demoted: demoted, wokeWaitingParent: wokeWaitingParent };
  }

  function drainQueue() {
    for (let pass = 0; pass < 2; pass++) {
      queueDirty = false;
      let files;
      try {
        files = fs.readdirSync(queueDir(ctx)).filter(function (f) {
          return /^j-[0-9a-f-]+\.json$/.test(f);
        });
      } catch {
        return;
      }
      if (!files.length) return;
      const entries = [];
      files.sort().forEach(function (f) {
        const p = path.join(queueDir(ctx), f);
        let raw;
        try {
          raw = fs.readFileSync(p, 'utf8');
        } catch (e) {
          if (e && e.code === 'ENOENT') return;
          return;
        }
        let req;
        try {
          req = JSON.parse(raw);
        } catch {
          req = null;
        }
        if (!req || typeof req.id !== 'string' || !ID_RE.test(req.id)) {
          try {
            fs.rmSync(p, { force: true });
          } catch {
            /* ignore */
          }
          return;
        }
        const rec = readJobLive(ctx, req.id);
        if (!rec || (rec.state !== 'queued' && rec.state !== 'waiting')) {
          try {
            fs.rmSync(p, { force: true });
          } catch {
            /* ignore */
          }
          return;
        }
        entries.push({ path: p, req: req, rec: rec });
      });
      if (!entries.length) return;
      entries.sort(function (a, b) {
        return compareRequestOrder(a.rec, b.rec);
      });
      const max = maxJobsOf(ctx);
      let used = max > 0 ? countedRunning() : 0;
      const nowMs = nowMsOf(opts.deps);
      let needExtraPass = false;
      for (let i = 0; i < entries.length; i++) {
        const ent = entries[i];
        const rec = ent.rec;
        if (rec.state === 'queued') {
          const reqMs = Date.parse(rec.requestedAt || '');
          if (!(reqMs > 0) || nowMs - reqMs > STALE_REQUEST_MS) {
            try {
              fs.rmSync(ent.path, { force: true });
            } catch {
              /* ignore */
            }
            finish(rec.id, null, null, {
              state: 'failed',
              error: 'stale request: the runner was not serving when it was made',
            });
            continue;
          }
        }
        const parentInfo = resolveParentRecord(ctx, ent.req, rec);
        const parentJob = parentInfo ? parentInfo.id : null;
        const parentRec = parentInfo ? parentInfo.rec : null;
        const childBypass = !!(
          parentJob &&
          parentRec &&
          LIVE.indexOf(parentRec.state) !== -1 &&
          !parentRec.light &&
          (parentRec.state === 'running' || !firstRunningChildOf(parentJob))
        );
        const parentTakesChildLight = !!firstRunningChildOf(rec.id);
        const bypass = !!rec.light || childBypass || parentTakesChildLight;
        if (!bypass && max > 0 && used >= max) {
          if (rec.state === 'queued') {
            const waitAtMs = nowMsOf(opts.deps);
            let transitioned = false;
            let waited = null;
            try {
              waited = updateJob(ctx, rec.id, function (r) {
                if (r.state !== 'queued') return r;
                r.state = 'waiting';
                r.waitingSince = new Date(waitAtMs).toISOString();
                r.waitSlots = { used: used, max: max }; // the caller prints this without scanning every record
                transitioned = true;
                return r;
              });
            } catch {
              waited = null;
            }
            if (transitioned && waited) {
              ledgerJob(
                ctx,
                'job.wait',
                waited,
                { result: 'waiting', reason: 'slots ' + used + '/' + max + ' busy' },
                { nowMs: waitAtMs },
              );
            }
          }
          continue;
        }
        try {
          fs.rmSync(ent.path, { force: true }); // the caller's environment is on disk only until it is read
        } catch {
          /* ignore */
        }
        const res = start(ent.req, parentJob);
        if (res.started) {
          if (max > 0) used = Math.max(0, used + res.delta);
          if (res.demoted > 0 || res.wokeWaitingParent) needExtraPass = true;
        }
      }
      if (!needExtraPass && !queueDirty) return;
      if (pass === 1) {
        // Bounded to one extra pass per drainQueue call; leave dirty for the next tick if more work arrived.
        queueDirty = true;
        return;
      }
    }
  }

  function watchAdopted() {
    Object.keys(adopted).forEach(function (id) {
      const r = readJobLive(ctx, id);
      if (!r || LIVE.indexOf(r.state) === -1) {
        delete adopted[id];
        const parentId = untrackChildLink(id, r && r.parentJob);
        if (!adopting && parentId && (children[parentId] || adopted[parentId]) && !firstRunningChildOf(parentId)) {
          const endedChildOf = Object.create(null);
          endedChildOf[parentId] = id;
          reconcileChildLight(ctx, [parentId], opts.deps, { endedChildOf: endedChildOf });
          queueDirty = true;
        }
        return;
      }
      if (!isPidAlive(r.pid, opts.deps) && !isGroupAlive(r.pgid, opts.deps)) finish(id, null, null);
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

  function watchHeavyWaits() {
    const seen = Object.create(null);
    const ids = Object.keys(children).concat(Object.keys(adopted));
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (seen[id]) continue;
      seen[id] = true;
      const r = readJobLive(ctx, id);
      if (!r || r.state !== 'running' || !hasHeavyWaits(r)) continue;
      const keys = Object.keys(r.heavyWaits);
      for (let j = 0; j < keys.length; j++) {
        let pidNum;
        try {
          pidNum = parseHeavyWaitPid(keys[j]);
        } catch {
          continue;
        }
        if (!isWaiterPidDead(pidNum, opts.deps)) continue;
        try {
          heavyWait(ctx, id, false, pidNum, opts.deps);
        } catch {
          // Concurrent job exit or transient lock error must not abort cleanup of remaining tracked jobs.
          break;
        }
      }
    }
  }

  // Re-adopt: a job still alive from an earlier runner keeps running and stays tracked; one that died
  // while no runner was up is closed as lost (its exit code is gone with its parent).
  const lost = [];
  try {
    allJobs(ctx).forEach(function (r) {
      if (r.state === 'running') {
        const who = leaderCheck(r, opts.deps);
        if (who === 'same' || who === 'unknown' || (who === 'gone' && isGroupAlive(r.pgid, opts.deps))) {
          adopted[r.id] = true;
          trackChildLink(r.id, r.parentJob);
        } else if (readExitFile(exitFileOf(ctx, r)) !== null) {
          finish(r.id, null, null);
        } else {
          const closed = finish(r.id, null, null, { state: 'lost' }); // gone, or its pid now belongs to another process
          if (closed && closed.state === 'lost') lost.push(closed);
        }
      } else if (r.state === 'waiting') {
        const qfile = path.join(queueDir(ctx), r.id + '.json');
        if (!fs.existsSync(qfile)) {
          finish(r.id, null, null, {
            state: 'failed',
            error: 'lost while waiting for a slot (request file missing)',
          });
        }
      }
    });
  } finally {
    adopting = false;
  }
  const childLightInit = reconcileChildLight(ctx, trackedIds(), opts.deps);
  if (childLightInit.demoted > 0) queueDirty = true;
  if (lost.length) {
    const sendNotify = resolveNotifySend(ctx, opts.deps);
    const payload = {
      message: 'keyflip: ' + lost.length + ' job(s) ended while no runner was up; exit status unknown',
      count: lost.length,
      jobs: lost.slice(0, 5).map(function (j) {
        return {
          id: j.id,
          owner: j.owner,
          label: j.label || null,
          endedAt: j.endedAt || null,
        };
      }),
    };
    Promise.resolve()
      .then(function () {
        return sendNotify(ctx, 'job-lost', payload);
      })
      .catch(function () {});
  }

  return new Promise(function (resolve) {
    let stopped = false;
    let ticks = 0;
    let lastArchiveMs = 0;
    const archiveEveryMs =
      typeof opts.archiveEveryMs === 'number' && opts.archiveEveryMs > 0 ? opts.archiveEveryMs : ARCHIVE_INTERVAL_MS;
    const slowEveryMs = typeof opts.slowEveryMs === 'number' && opts.slowEveryMs > 0 ? opts.slowEveryMs : 2000;
    const slowEvery = Math.max(1, Math.round(slowEveryMs / pollMs)); // liveness and lock checks every ~2 s
    let flagCheckBusy = false;
    let idleCheckBusy = false;
    let idleDueFrom = null; // when the running idle pass started, or the last one it kept from starting was due
    const cpuSampleCache = { atMs: null, sample: null, inflight: null };
    const loopStats = createLoopStats(
      runnerDir(ctx),
      Object.assign(
        {
          limits: function () {
            return {
              passMs: _config.get(ctx, 'runner.slowPassSec') * 1000,
              loopMs: _config.get(ctx, 'runner.slowLoopMs'),
            };
          },
          onSlow: function (ev) {
            ledger.append(ctx, {
              kind: 'runner.slow',
              surface: 'runner',
              pid: process.pid,
              result: 'slow',
              reason: 'series=' + ev.series + ' ms=' + ev.ms + ' p95=' + ev.p95,
            });
          },
        },
        opts.loopStats || {},
      ),
    );
    const stopAc = new AbortController();
    const maybeArchive = function () {
      if (lastArchiveMs && Date.now() - lastArchiveMs < archiveEveryMs) return;
      lastArchiveMs = Date.now();
      try {
        archiveDone(ctx);
      } catch {
        /* a failed archive pass must never stop the runner */
      }
    };
    const maybeCheckFlags = function () {
      if (stopped) return;
      if (flagCheckBusy) return loopStats.skip();
      flagCheckBusy = true;
      loopStats
        .pass('flagPassMs', function () {
          return checkFlags(
            ctx,
            flagState,
            Object.assign({}, opts, { ids: trackedIds(), cpuCache: cpuSampleCache, signal: stopAc.signal }),
          );
        })
        .catch(function () {
          /* a failed flag check must never stop the runner */
        })
        .finally(function () {
          flagCheckBusy = false;
        });
    };
    const maybeCheckIdle = function () {
      if (stopped) return;
      const nowMs = nowMsOf(opts.deps);
      const everyMs =
        typeof opts.idleSampleEveryMs === 'number' && opts.idleSampleEveryMs >= 0
          ? opts.idleSampleEveryMs
          : IDLE_SAMPLE_INTERVAL_MS;
      if (idleCheckBusy) {
        if (nowMs - idleDueFrom >= everyMs) {
          idleDueFrom = nowMs;
          loopStats.skip();
        }
        return;
      }
      if (
        typeof idleState.lastIdleAt === 'number' &&
        nowMs >= idleState.lastIdleAt &&
        nowMs - idleState.lastIdleAt < everyMs
      ) {
        return;
      }
      idleCheckBusy = true;
      idleDueFrom = nowMs;
      loopStats
        .pass('idlePassMs', function () {
          return checkIdle(
            ctx,
            idleState,
            Object.assign({}, opts, { ids: trackedIds(), cpuCache: cpuSampleCache, signal: stopAc.signal }),
          );
        })
        .then(function (idle) {
          if (stopped) return;
          if (idle && idle.demoted > 0) {
            queueDirty = true;
            drainQueue();
          }
        })
        .catch(function () {
          /* an unreadable process table or config never stops the runner */
        })
        .finally(function () {
          idleCheckBusy = false;
        });
    };
    let drainSoon = false;
    const tick = function () {
      const isSlow = ticks++ % slowEvery === 0;
      if (isSlow) watchAdopted();
      if (isSlow || queueDirty) drainQueue();
      maybeCheckIdle();
      if (!isSlow) return;
      watchCritical();
      watchHeavyWaits();
      maybeArchive();
      maybeCheckFlags();
    };
    tick();
    const iv = setInterval(tick, pollMs);
    loopStats.start();
    let watcher = null;
    try {
      // opts.watch: test seam (same signature as fs.watch); file events can lag by many seconds on a loaded
      // machine, and the tick still drains the queue when they do.
      const watchFn = typeof opts.watch === 'function' ? opts.watch : fs.watch;
      watcher = watchFn(queueDir(ctx), function () {
        // One drain for a burst of events (a request is a temp write plus a rename; the runner's own removals
        // fire too).
        queueDirty = true;
        if (drainSoon) return;
        drainSoon = true;
        setImmediate(function () {
          drainSoon = false;
          if (queueDirty && !stopped) drainQueue();
        });
      });
    } catch {
      watcher = null;
    }
    const stop = function () {
      if (stopped) return;
      stopped = true;
      stopAc.abort();
      clearInterval(iv);
      loopStats.stop();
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

// ---- owner process & ceiling ------------------------------------------------------------------------

function execBasename(command) {
  const s = String(command || '').trim();
  if (!s) return '';
  const tok0 = s.split(/\s+/)[0];
  const b0 = path.basename(tok0).replace(/^-/, '').toLowerCase();
  if (AGENT_BINARIES.indexOf(b0) !== -1) return b0;
  if (s[0] === '/') {
    const m = /^([^"']+?)(?:\s+-|\s+\/|$)/.exec(s);
    if (m) {
      const prefix = m[1].trim();
      const ws = prefix.search(/\s/);
      if (ws !== -1 && prefix.indexOf('/', ws) !== -1) {
        return path.basename(prefix).toLowerCase();
      }
    }
  }
  return b0;
}

function isAgentCommand(command) {
  return AGENT_BINARIES.indexOf(execBasename(command)) !== -1;
}

function parseOwnerPid(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  if (/^[1-9]\d*$/.test(s)) return parseInt(s, 10);
  if (strict) throw new Error('--owner-pid must be a positive integer');
  return null;
}

function findOwnerProcess(callerPid, nowMs, explicitPid, deps) {
  deps = deps || {};
  // A test hands in a whole table (deps.ps): read it once. Otherwise walk the caller's ancestors one pid at a
  // time: submit must not wait for the full process table (FAB-3801).
  let rowOf;
  if (deps.ps !== undefined) {
    let table;
    try {
      table = processTable(deps);
    } catch {
      table = [];
    }
    rowOf = function (pid) {
      return procOf(table, pid);
    };
  } else {
    rowOf = function (pid) {
      if (pid === process.pid) {
        // This process: its parent is known without asking ps; `keyflip run` itself is never the agent.
        return { pid: pid, ppid: process.ppid, pgid: null, etime: null, ageSec: null, command: process.argv.join(' ') };
      }
      try {
        return procRow(pid, deps);
      } catch {
        return null;
      }
    };
  }
  if (explicitPid) {
    const p = rowOf(explicitPid);
    return {
      ownerPid: explicitPid,
      ownerStartedAtMs: p && p.ageSec !== null ? nowMs - p.ageSec * 1000 : null,
    };
  }
  let pid = callerPid;
  const seen = Object.create(null);
  for (let hops = 0; hops < 64 && pid > 0 && !seen[pid]; hops++) {
    seen[pid] = true;
    const cur = rowOf(pid);
    if (!cur) break;
    if (isAgentCommand(cur.command)) {
      return {
        ownerPid: cur.pid,
        ownerStartedAtMs: cur.ageSec !== null ? nowMs - cur.ageSec * 1000 : null,
      };
    }
    if (!cur.ppid || cur.ppid === cur.pid || cur.ppid <= 0) break;
    pid = cur.ppid;
  }
  return null;
}

function resolveMaxRunMs(ctx, tool, maxHoursOpt) {
  if (maxHoursOpt !== undefined && maxHoursOpt !== null && maxHoursOpt !== '') {
    const n = typeof maxHoursOpt === 'number' ? maxHoursOpt : Number(String(maxHoursOpt).trim());
    if (!Number.isFinite(n) || n < 0) throw new Error('--max-hours must be a number >= 0');
    return Math.round(n * 3600 * 1000);
  }
  try {
    if (_config.hasKey('runner.maxRunHours')) {
      const v = _config.get(ctx, 'runner.maxRunHours');
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v * 3600 * 1000);
    }
  } catch {
    /* fall through to per-tool table */
  }
  const h = Object.prototype.hasOwnProperty.call(DEFAULT_MAX_RUN_HOURS, tool)
    ? DEFAULT_MAX_RUN_HOURS[tool]
    : DEFAULT_MAX_RUN_HOURS.other;
  return h * 3600 * 1000;
}

// ---- caller side ------------------------------------------------------------------------------------

const COPILOT_NO_SIGN_IN =
  'GitHub Copilot is not signed in here, so the job was not started. Sign in once with `copilot login`, or with ' +
  '`gh auth login` (Copilot uses that sign-in too), or start this command with COPILOT_GITHUB_TOKEN, GH_TOKEN or ' +
  'GITHUB_TOKEN set (a classic ghp_ token does not work)';

// `copilot -p …`: a run nobody watches, which can only fail when there is no sign-in.
function isCopilotPrompt(cmd) {
  if (path.basename(cmd[0]) !== 'copilot') return false;
  return cmd.some((a) => a === '-p' || a === '--prompt' || a.indexOf('--prompt=') === 0);
}

/**
 * Hand a command to the runner. Returns the job record (state running, or queued when the runner has
 * not picked it up within waitMs). Throws when the runner is certainly not serving; an unknown runner
 * state still queues the job and leaves the outcome to the pickup wait.
 */
async function submit(ctx, spec, opts) {
  opts = opts || {};
  const o = parseOwner(spec.owner);
  const cmd = Array.isArray(spec.cmd) ? spec.cmd.map(String) : [];
  if (!cmd.length || !cmd[0]) throw new Error('nothing to run: give the command after --');
  const priority = parsePriority(spec.priority);
  const priorityReason = parsePriorityReason(priority, spec.reason);
  const explicitPid =
    spec.ownerPid !== undefined && spec.ownerPid !== null && spec.ownerPid !== ''
      ? parseOwnerPid(spec.ownerPid, true)
      : parseOwnerPid((opts.env || spec.env || process.env).KEYFLIP_OWNER_PID, false);
  const maxRunMs = resolveMaxRunMs(ctx, o.tool, spec.maxHours);
  const detachEnv = opts.env || process.env;
  const detach =
    spec.detach !== undefined
      ? !!spec.detach
      : opts.detach !== undefined
        ? !!opts.detach
        : String((detachEnv && detachEnv.KEYFLIP_RUN_DETACH) || '').trim() === '1';
  const rs = opts.assumeRunner ? { alive: true, pid: opts.assumeRunner } : runnerUp(ctx, opts.deps);
  // Unknown is not "down": queue the job and let the wait decide. Only a certain "not serving" refuses.
  if (rs.alive === false && !detach) {
    const err = new Error(RUNNER_DOWN_MESSAGE);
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
  if (isCopilotPrompt(cmd)) {
    const deps = Object.assign({ env: spec.env || process.env }, opts.deps);
    if (!_toolusage.copilotSignIn(ctx, deps)) {
      const err = new Error(COPILOT_NO_SIGN_IN);
      // @ts-ignore
      err.code = 'COPILOT_SIGNED_OUT';
      throw err;
    }
  }
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : nowMsOf(opts.deps);
  const callerPid = typeof spec.callerPid === 'number' ? spec.callerPid : process.pid;
  const ownerProc = findOwnerProcess(callerPid, nowMs, explicitPid, opts.deps);
  const explicitLight = !!spec.light;
  const matchedLightPattern = explicitLight ? null : lightPatternMatch(cmd, lightPatternsOf(ctx));
  const id = newId(nowMs);
  // --mcp <set>: the arguments and environment that give this job the set's MCP servers and no others. Refused
  // here, before anything is stored, when the command's agent cannot take a set.
  const baseEnv = spec.env || process.env;
  const mcp = spec.mcpSet ? _mcprun.forJob(ctx, spec.mcpSet, cmd, id, { env: baseEnv, cwd: cwd }) : null;
  const rec = {
    version: 1,
    id: id,
    owner: o.owner,
    tool: o.tool,
    ownerName: o.name,
    label: spec.label ? String(spec.label).slice(0, 120) : null,
    account: spec.account ? String(spec.account) : null,
    accountDir: spec.accountDir ? String(spec.accountDir) : null,
    cmd: mcp ? mcp.cmd : cmd,
    cwd: cwd,
    log: spec.log ? path.resolve(cwd, String(spec.log)) : path.join(logsDir(ctx), id + '.log'),
    exitFile: exitFile(ctx, id),
    critical: !!spec.critical,
    criticalLock: spec.criticalLock ? path.resolve(cwd, String(spec.criticalLock)) : null,
    criticalSelf: false,
    light: explicitLight || !!matchedLightPattern,
    lightBy: matchedLightPattern ? 'pattern:' + matchedLightPattern : null,
    priority: priority,
    priorityReason: priorityReason,
    parentJob: null,
    waitingSince: null,
    orphanIdleSince: null,
    orphanStopAt: null,
    state: 'queued',
    pid: null,
    pgid: null,
    runnerPid: rs.alive ? rs.pid : null,
    callerPid: callerPid,
    maxRunMs: maxRunMs,
    requestedAt: new Date(nowMs).toISOString(),
    startedAt: null,
    startedAtMs: null,
    endedAt: null,
    exitCode: null,
    signal: null,
    stopRequested: null,
  };
  if (mcp) rec.mcpSet = String(spec.mcpSet);
  if (ownerProc) {
    rec.ownerPid = ownerProc.ownerPid;
    if (ownerProc.ownerStartedAtMs !== null) rec.ownerStartedAtMs = ownerProc.ownerStartedAtMs;
  }
  fs.mkdirSync(jobsDir(ctx), { recursive: true, mode: 0o700 });
  fs.mkdirSync(queueDir(ctx), { recursive: true, mode: 0o700 });
  writeJob(ctx, rec);
  if (mcp) mcp.write(); // after the record: a sweep then sees that the file's job is live
  const qfile = queueFile(ctx, id);
  const jobEnv = mcp ? Object.assign({}, baseEnv, mcp.env) : baseEnv;
  atomicWrite(qfile, JSON.stringify({ id: id, priority: priority, env: jobEnv }) + '\n', 0o600);
  if (detach) {
    if (priority === 'high') {
      const by = resolveBy(spec.by, opts.env || spec.env || process.env, o.owner);
      ledgerJob(
        ctx,
        'run.priority',
        rec,
        { result: 'none->high', reason: formatPriorityLedgerReason('none', 'high', by, priorityReason) },
        { nowMs: nowMs },
      );
    }
    const result = readJobLive(ctx, id) || rec;
    // Submission metadata only; a serving runner may already have picked the job up.
    if (rs.alive === null && result.runnerPid === null) result.runnerAlive = null;
    return result;
  }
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
    // Not picked up: only withdraw if the runner did not already move it to waiting or running.
    let withdrew = false;
    const after = updateJob(ctx, id, function (r) {
      if (r.state !== 'queued') return r;
      r.state = 'failed';
      r.error = 'the runner did not pick the job up within ' + Math.round(waitMs / 1000) + ' s';
      r.endedAt = new Date().toISOString();
      withdrew = true;
      return r;
    });
    if (withdrew) {
      _mcprun.removeForJob(ctx, id);
      try {
        fs.rmSync(qfile, { force: true });
      } catch {
        /* ignore */
      }
      throw new Error(
        'the keyflip runner did not pick the job up within ' + Math.round(waitMs / 1000) + ' s; nothing was started',
      );
    }
    if (after && after.state !== 'queued') {
      if (priority === 'high') {
        const by = resolveBy(spec.by, opts.env || spec.env || process.env, o.owner);
        ledgerJob(
          ctx,
          'run.priority',
          after,
          { result: 'none->high', reason: formatPriorityLedgerReason('none', 'high', by, priorityReason) },
          { nowMs: nowMs },
        );
      }
      return after;
    }
    cur = await poll(5000);
  }
  if (priority === 'high') {
    const by = resolveBy(spec.by, opts.env || spec.env || process.env, o.owner);
    ledgerJob(
      ctx,
      'run.priority',
      cur || rec,
      { result: 'none->high', reason: formatPriorityLedgerReason('none', 'high', by, priorityReason) },
      { nowMs: nowMs },
    );
  }
  return cur || rec;
}

function withCritical(rec, deps) {
  let live = false;
  if (rec.state === 'running') {
    if (deps && deps.fast) live = fastAlive(rec, deps);
    else if (deps && typeof deps.alive === 'function') live = deps.alive(rec);
    else live = isPidAlive(rec.pid, deps) || isGroupAlive(rec.pgid, deps);
  }
  const c = criticalOf(rec, deps && deps.fast ? Object.assign({}, deps, { alive: () => live }) : deps);
  const out = Object.assign({}, rec, {
    critical: !!rec.critical,
    inCritical: c.critical,
    criticalReasons: c.reasons,
    light: !!rec.light,
    lightBy: rec.lightBy || null,
    priority: normalizePriority(rec.priority),
    priorityReason: rec.priorityReason ? redact(String(rec.priorityReason)) : null,
    parentJob: rec.parentJob || null,
    waitingSince: rec.waitingSince || null,
    heavyWaitSince: heavyWaitSinceOf(rec),
    orphanIdleSince: rec.orphanIdleSince || null,
    orphanStopAt: rec.orphanStopAt || null,
    flags: rec.flags && typeof rec.flags === 'object' ? Object.assign({}, rec.flags) : {},
  });
  // The command line goes to every tool's model through list/status/MCP: mask secrets in it.
  out.cmd = (rec.cmd || []).map(function (a) {
    return redact(String(a));
  });
  out.alive = live;
  return out;
}

function status(ctx, id, deps) {
  const rec = readJob(ctx, checkId(id));
  if (!rec) throw new Error('no such job: ' + id);
  return withCritical(rec, deps);
}

// Throws when a record is there and cannot be read: who asks before closing an app must not take it for "nothing
// runs". deps.onUnreadable(message) gets that instead, and the other jobs are returned.
function list(ctx, filter, deps) {
  filter = filter || {};
  deps = Object.assign({}, deps, { fast: filter.fast === true });
  const records = allJobs(ctx, {
    all: filter.all === true,
    archive: filter.archive === true,
    slowlog: deps.slowlog,
    strict: deps.onUnreadable || true,
  });
  if (typeof deps.onRecords === 'function') deps.onRecords(records);
  if (deps.slowlog) deps.slowlog.step('process checks');
  return records
    .filter(function (r) {
      if (!ownerMatches(filter.owner, r)) return false;
      if (filter.tool && r.tool !== filter.tool) return false;
      if (filter.running && LIVE.indexOf(r.state) === -1) return false;
      return true;
    })
    .map(function (r) {
      const out = withCritical(r, deps);
      if (deps.slowlog) deps.slowlog.step('process checks');
      return out;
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
    if (rec.state === 'running' && !alive(rec.pid) && !groupAlive(rec.pgid) && runnerState(ctx).alive === false)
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
  let rec = readJob(ctx, checkId(id));
  if (!rec) throw new Error('no such job: ' + id);
  if (rec.state === 'waiting') {
    const stopAtMs = nowMsOf(deps);
    let closed = null;
    const updated = updateJob(ctx, id, function (r) {
      if (r.state !== 'waiting') return r;
      r.stopRequested = { at: new Date(stopAtMs).toISOString(), signal: null, by: opts.by || null };
      if (opts.stopReason) r.stopReason = opts.stopReason;
      r.state = 'exited';
      r.exitCode = null;
      r.signal = null;
      r.endedAt = new Date(stopAtMs).toISOString();
      closed = r;
      return r;
    });
    if (closed) {
      _mcprun.removeForJob(ctx, id);
      try {
        fs.rmSync(path.join(queueDir(ctx), id + '.json'), { force: true });
      } catch {
        /* ignore */
      }
      ledgerJob(
        ctx,
        'job.stop',
        closed,
        { result: 'cancelled', reason: opts.reason || 'waiting' },
        { nowMs: stopAtMs },
      );
      ledgerJob(ctx, 'job.exit', closed, { result: 'stopped', reason: 'stopped' }, { nowMs: stopAtMs });
      return { stopped: true, result: 'stopped', record: closed };
    }
    const cur = updated || readJob(ctx, id) || rec;
    if (cur.state !== 'running') {
      return { stopped: false, reason: 'not running (' + cur.state + ')', record: cur };
    }
    rec = cur;
  }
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
  if (who === 'gone' && isGroupAlive(rec.pgid, deps) && !opts.forceGroup)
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
  if (!isGroupAlive(rec.pgid, deps)) {
    if (opts.stopReason) {
      try {
        updateJob(ctx, id, function (r) {
          r.stopReason = opts.stopReason;
          return r;
        });
      } catch {
        /* ignore */
      }
    }
    result = 'already-gone';
    ledgerJob(ctx, 'job.stop', rec, { result: result, reason: opts.reason || null }, { nowMs: nowMsOf(deps) });
  } else {
    const stopAtMs = nowMsOf(deps);
    const asked = updateJob(ctx, id, function (r) {
      r.stopRequested = { at: new Date(stopAtMs).toISOString(), signal: signal, by: opts.by || null };
      if (opts.stopReason) r.stopReason = opts.stopReason;
      return r;
    });
    // One job.stop per stop call, written before the signal so it precedes the job.exit it causes.
    ledgerJob(ctx, 'job.stop', asked || rec, { result: signal, reason: opts.reason || null }, { nowMs: stopAtMs });
    kill(-rec.pgid, signal);
    result = 'signalled';
    const graceMs = opts.graceMs === undefined ? 5000 : opts.graceMs;
    if (graceMs > 0) {
      const until = Date.now() + graceMs;
      while (isGroupAlive(rec.pgid, deps) && Date.now() < until) {
        await new Promise(function (r) {
          setTimeout(r, 100);
        });
      }
      if (!isGroupAlive(rec.pgid, deps)) result = 'stopped';
      else if (opts.force !== false) {
        kill(-rec.pgid, 'SIGKILL');
        result = 'killed';
      } else result = 'still-running';
    }
  }
  // No runner left to record the end: close the record here so it does not read "running" forever.
  if (result !== 'signalled' && result !== 'still-running' && runnerState(ctx, deps).alive === false) {
    const closeAtMs = nowMsOf(deps);
    let closed = null;
    updateJob(ctx, id, function (r) {
      if (LIVE.indexOf(r.state) === -1) return r;
      r.state = 'exited';
      r.signal = result === 'killed' ? 'SIGKILL' : signal;
      r.endedAt = new Date(closeAtMs).toISOString();
      delete r.heavyWaits;
      closed = r;
      return r;
    });
    if (closed) _mcprun.removeForJob(ctx, id);
    if (closed)
      ledgerJob(
        ctx,
        'job.exit',
        closed,
        { result: 'signal:' + closed.signal, reason: 'stopped' },
        { nowMs: closeAtMs },
      );
  }
  const done = result === 'stopped' || result === 'killed' || result === 'already-gone';
  return { stopped: done, result: result, record: readJob(ctx, id) || rec };
}

// ---- orphan / over-long job flagging ----------------------------------------------------------------

function ownerAgeSec(pid, deps) {
  deps = deps || {};
  if (typeof deps.etimeOf === 'function') {
    const v = deps.etimeOf(pid);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') return etimeSec(v);
    return null;
  }
  if (typeof deps.run === 'function') {
    return etimeSec(runPs(['-o', 'etime=', '-p', String(pid)], deps));
  }
  if (deps.ps !== undefined) {
    const v = typeof deps.ps === 'function' ? deps.ps(['-o', 'etime=', '-p', String(pid)]) : deps.ps;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
      const direct = etimeSec(v.trim());
      if (direct !== null) return direct;
      const p = procOf(processTable({ ps: v }), pid);
      return p ? p.ageSec : null;
    }
    if (Array.isArray(v)) {
      const p = procOf(v, pid);
      if (!p) return null;
      if (typeof p.ageSec === 'number' && Number.isFinite(p.ageSec)) return p.ageSec;
      return p.etime ? etimeSec(p.etime) : null;
    }
    return null;
  }
  return etimeSec(runPs(['-o', 'etime=', '-p', String(pid)], deps));
}

function isTrashPath(target, home, fsMod) {
  const resolved = path.resolve(target);
  if (/^\/Volumes\/[^/]+\/\.Trashes(?:\/|$)/.test(resolved)) return true;
  const h = home || os.homedir();
  if (!h) return false;
  const rawTrash = path.resolve(h, '.Trash');
  let realTrash = null;
  try {
    realTrash = fsMod.realpathSync(rawTrash);
  } catch {
    realTrash = null;
  }
  if (resolved === rawTrash || resolved.indexOf(rawTrash + path.sep) === 0) return true;
  if (realTrash && (resolved === realTrash || resolved.indexOf(realTrash + path.sep) === 0)) return true;
  return false;
}

function checkCwd(rec, home, fsMod) {
  if (!rec.cwd) return null;
  try {
    const real = fsMod.realpathSync(rec.cwd);
    if (isTrashPath(real, home, fsMod)) return 'cwd-in-trash';
    return null;
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      if (isTrashPath(path.resolve(rec.cwd), home, fsMod)) return 'cwd-in-trash';
      return 'cwd-missing';
    }
    throw e;
  }
}

function fmtAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? h + 'h' + rem + 'm' : h + 'h';
}

function flagSummary(rec, reason, ageMs, maxRunMs) {
  const head = 'keyflip runner: ' + rec.id + ' (' + rec.owner + ') ';
  if (reason === 'cwd-in-trash') return head + 'cwd is in the Trash - stopped';
  if (reason === 'cwd-missing') return head + 'cwd no longer exists';
  if (reason === 'owner-gone') return head + 'owner process is gone';
  if (reason === 'over-ceiling') {
    const runH = ageMs !== null ? Math.round(ageMs / 3600000) : 0;
    const capH = +(maxRunMs / 3600000).toFixed(2);
    return head + 'running ' + runH + ' h, over its ' + capH + ' h ceiling';
  }
  return head + reason;
}

// ps CPU time "[[dd-]hh:]mm:ss[.ff]" -> seconds.
function cpuTimeSec(s) {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(s || '').trim());
  if (!m) return null;
  const days = parseInt(m[1] || '0', 10);
  const hours = parseInt(m[2] || '0', 10);
  const mins = parseInt(m[3], 10);
  const secs = parseFloat(m[4]);
  if (!Number.isFinite(secs)) return null;
  return (days * 24 + hours) * 3600 + mins * 60 + secs;
}

// Parse `ps -ax -o pid=,pgid=,time=` text into [{ pid, pgid, cpuSec }].
function parsePsCpuRows(text) {
  const rows = [];
  String(text || '')
    .split(/\r?\n/)
    .forEach(function (line) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
      if (!m) return;
      const pid = parseInt(m[1], 10);
      const pgid = parseInt(m[2], 10);
      if (!(pgid > 0)) return;
      rows.push({ pid: pid, pgid: pgid, cpuSec: cpuTimeSec(m[3]) });
    });
  return rows;
}

// Parse `ps -ax -o pid=,pgid=,time=` text into a null-prototype { [pgid]: totalCpuSec } map.
function parsePsCpu(text) {
  return sumCpuRows(parsePsCpuRows(text));
}

function normalizeCpuRows(rows) {
  if (!Array.isArray(rows)) return null;
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i];
    if (!p || typeof p !== 'object') continue;
    const pid = typeof p.pid === 'number' ? p.pid : parseInt(String(p.pid || ''), 10);
    const pgid = typeof p.pgid === 'number' ? p.pgid : parseInt(String(p.pgid || ''), 10);
    let sec = null;
    if (typeof p.cpuSec === 'number' && Number.isFinite(p.cpuSec) && p.cpuSec >= 0) sec = p.cpuSec;
    else if (p.time !== undefined) sec = cpuTimeSec(p.time);
    out.push({ pid: Number.isFinite(pid) ? pid : 0, pgid: Number.isFinite(pgid) ? pgid : 0, cpuSec: sec });
  }
  return out;
}

function parseCpuTextToRows(text) {
  const rows = parsePsCpuRows(text);
  if (rows.length > 0 || String(text || '').trim() === '') return rows;
  return parsePs(text);
}

function sumCpuRows(rows) {
  if (!Array.isArray(rows)) return null;
  const map = Object.create(null);
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i];
    if (!p || typeof p !== 'object') continue;
    const pgid = typeof p.pgid === 'number' ? p.pgid : parseInt(String(p.pgid || ''), 10);
    if (!(pgid > 0)) continue;
    let sec = null;
    if (typeof p.cpuSec === 'number' && Number.isFinite(p.cpuSec) && p.cpuSec >= 0) sec = p.cpuSec;
    else if (p.time !== undefined) sec = cpuTimeSec(p.time);
    if (sec === null) continue;
    map[pgid] = (map[pgid] || 0) + sec;
    count++;
  }
  return count > 0 ? map : null;
}

function cpuPsTimeoutMsOf(opts, deps) {
  if (
    opts &&
    typeof opts.idlePsTimeoutMs === 'number' &&
    Number.isFinite(opts.idlePsTimeoutMs) &&
    opts.idlePsTimeoutMs > 0
  ) {
    return opts.idlePsTimeoutMs;
  }
  if (deps && typeof deps.psTimeoutMs === 'number' && Number.isFinite(deps.psTimeoutMs) && deps.psTimeoutMs > 0) {
    return deps.psTimeoutMs;
  }
  return CPU_PS_TIMEOUT_MS;
}

function cpuCacheTtlMs(opts) {
  const idleEvery =
    opts && typeof opts.idleSampleEveryMs === 'number' && opts.idleSampleEveryMs >= 0
      ? opts.idleSampleEveryMs
      : IDLE_SAMPLE_INTERVAL_MS;
  const flagEvery =
    opts && typeof opts.flagCheckEveryMs === 'number' && opts.flagCheckEveryMs >= 0
      ? opts.flagCheckEveryMs
      : FLAG_CHECK_INTERVAL_MS;
  const base = Math.min(idleEvery, flagEvery);
  if (base <= 0) return 0;
  return Math.max(0, base - Math.min(5000, Math.floor(base / 4)));
}

function raceTimeout(valueOrPromise, timeoutMs, signal) {
  if (!valueOrPromise || typeof valueOrPromise.then !== 'function') {
    return { timedOut: false, value: valueOrPromise };
  }
  if (signal && signal.aborted) {
    return Promise.resolve({ timedOut: true, value: null });
  }
  return new Promise(function (resolve) {
    let settled = false;
    let timer = null;
    function onAbort() {
      finish({ timedOut: true, value: null });
    }
    function finish(res) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(res);
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(function () {
        finish({ timedOut: true, value: null });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    Promise.resolve(valueOrPromise).then(
      function (val) {
        finish({ timedOut: false, value: val });
      },
      function () {
        finish({ timedOut: true, value: null });
      },
    );
  });
}

function sampleFromValue(v, allowObjectMap) {
  if (Array.isArray(v)) return { rows: normalizeCpuRows(v), map: null };
  if (typeof v === 'string') return { rows: parseCpuTextToRows(v), map: null };
  if (allowObjectMap && v && typeof v === 'object') return { rows: null, map: v };
  return null;
}

async function fetchCpuSampleRaw(deps, timeoutMs, signal) {
  try {
    if (deps.psCpu !== undefined) {
      const raw =
        typeof deps.psCpu === 'function'
          ? deps.psCpu(CPU_PS_ARGS.slice(), { timeoutMs: timeoutMs, signal: signal })
          : deps.psCpu;
      const raced = await raceTimeout(raw, timeoutMs, signal);
      if (raced.timedOut) return null;
      return sampleFromValue(raced.value, true);
    }
    if (deps.ps !== undefined) {
      const raw = typeof deps.ps === 'function' ? deps.ps(CPU_PS_ARGS.slice()) : deps.ps;
      const raced = await raceTimeout(raw, timeoutMs, signal);
      if (raced.timedOut) return null;
      return sampleFromValue(raced.value, false);
    }
    const runFn =
      typeof deps.runAsync === 'function' ? deps.runAsync : typeof deps.run === 'function' ? deps.run : execRunAsync;
    const raw = runFn('ps', CPU_PS_ARGS.slice(), undefined, { timeoutMs: Math.min(timeoutMs, PS_TIMEOUT_MS) });
    const raced = await raceTimeout(raw, timeoutMs, signal);
    if (raced.timedOut) return null;
    const res = raced.value;
    if (!res || res.timedOut || res.code !== 0) return null;
    return { rows: parsePsCpuRows(res.stdout), map: null };
  } catch {
    return null;
  }
}

async function readCpuSampleAsync(deps, opts) {
  deps = deps || {};
  opts = opts || {};
  const nowMs = nowMsOf(deps);
  const timeoutMs = cpuPsTimeoutMsOf(opts, deps);
  const signal = opts.signal || null;
  const cache = opts.cpuCache || null;
  const ttlMs = cache ? cpuCacheTtlMs(opts) : 0;
  if (cache && ttlMs > 0) {
    if (cache.sample && typeof cache.atMs === 'number' && nowMs >= cache.atMs && nowMs - cache.atMs < ttlMs) {
      return cache.sample;
    }
    if (cache.inflight && nowMs >= cache.inflight.atMs && nowMs - cache.inflight.atMs < ttlMs) {
      return await cache.inflight.promise;
    }
    const p = fetchCpuSampleRaw(deps, timeoutMs, signal);
    cache.inflight = { atMs: nowMs, promise: p };
    try {
      const sample = await p;
      if (sample) {
        cache.sample = sample;
        cache.atMs = nowMs;
      }
      return sample;
    } finally {
      if (cache.inflight && cache.inflight.promise === p) cache.inflight = null;
    }
  }
  return await fetchCpuSampleRaw(deps, timeoutMs, signal);
}

async function readCpuRowsAsync(deps, opts) {
  const sample = await readCpuSampleAsync(deps, opts);
  return sample && Array.isArray(sample.rows) ? sample.rows : null;
}

async function groupCpuTableAsync(deps, opts) {
  deps = deps || {};
  opts = opts || {};
  try {
    if (deps.groupCpu !== undefined) {
      const raw = typeof deps.groupCpu === 'function' ? deps.groupCpu() : deps.groupCpu;
      const raced = await raceTimeout(raw, cpuPsTimeoutMsOf(opts, deps), opts.signal || null);
      if (raced.timedOut) return null;
      const v = raced.value;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      if (Array.isArray(v)) return sumCpuRows(v);
      if (typeof v === 'string') return parsePsCpu(v);
      return null;
    }
    const sample = await readCpuSampleAsync(deps, opts);
    if (!sample) return null;
    if (sample.map) return sample.map;
    return sample.rows ? sumCpuRows(sample.rows) : null;
  } catch {
    return null;
  }
}

function statJobLog(rec, fsMod) {
  if (!rec || !rec.log) return null;
  const statFn = fsMod && typeof fsMod.statSync === 'function' ? fsMod.statSync : fs.statSync;
  try {
    const st = statFn(rec.log);
    if (!st || typeof st.size !== 'number' || typeof st.mtimeMs !== 'number') return null;
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function isJobInCritical(rec, deps) {
  if (!rec || rec.state !== 'running') return false;
  if (rec.critical || rec.criticalSelf) return true;
  if (rec.criticalLock) {
    try {
      return !!lockHeldBy(rec, deps);
    } catch {
      return false;
    }
  }
  return false;
}

async function sendRunnerNotice(ctx, rec, noticeObj, notifyPayload, deps) {
  try {
    const file = flagNoticeFile(ctx, rec.owner);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(noticeObj) + '\n', { mode: 0o600 });
  } catch {
    /* notice write is best effort */
  }
  try {
    const notifySend = resolveNotifySend(ctx, deps);
    const notifyOpts =
      deps && deps.notifyOpts
        ? deps.notifyOpts
        : deps && (deps.fetch || deps.run)
          ? { fetch: deps.fetch, run: deps.run }
          : undefined;
    await notifySend(ctx, 'runner', notifyPayload, notifyOpts);
  } catch {
    /* notification is best effort */
  }
}

function recordCpuSample(entry, nowMs, cpuSec, windowMs) {
  if (!Array.isArray(entry.cpuSamples)) entry.cpuSamples = [];
  const samples = entry.cpuSamples;
  const last = samples.length ? samples[samples.length - 1] : null;
  if (last && last.atMs === nowMs) {
    last.cpuSec = cpuSec;
  } else if (
    samples.length >= 2 &&
    samples[samples.length - 1].cpuSec === cpuSec &&
    samples[samples.length - 2].cpuSec === cpuSec
  ) {
    samples[samples.length - 1].atMs = nowMs;
  } else {
    samples.push({ atMs: nowMs, cpuSec: cpuSec });
  }
  const cutoff = nowMs - windowMs;
  let anchorIdx = -1;
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i].atMs <= cutoff) {
      anchorIdx = i;
      break;
    }
  }
  if (anchorIdx > 0) samples.splice(0, anchorIdx);
}

function isGroupCpuIdle(entry, nowMs, windowMs, currentCpuSec, graceBaselineCpuSec) {
  if (
    typeof graceBaselineCpuSec === 'number' &&
    Number.isFinite(graceBaselineCpuSec) &&
    Math.max(0, currentCpuSec - graceBaselineCpuSec) >= ORPHAN_IDLE_CPU_SEC
  ) {
    return false;
  }
  if (currentCpuSec < ORPHAN_IDLE_CPU_SEC) return true;
  const samples = Array.isArray(entry.cpuSamples) ? entry.cpuSamples : [];
  const cutoff = nowMs - windowMs;
  let ref = null;
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i].atMs <= cutoff) {
      ref = samples[i];
      break;
    }
  }
  if (ref) return Math.max(0, currentCpuSec - ref.cpuSec) < ORPHAN_IDLE_CPU_SEC;
  return false;
}

async function applyFlag(ctx, rec, reason, nowMs, maxRunMs, deps, opts) {
  opts = opts || {};
  const isoNow = new Date(nowMs).toISOString();
  let added = false;
  let updated = null;
  updated = updateJob(ctx, rec.id, function (r) {
    if (r.state !== 'running') return r;
    if (r.flags && Object.prototype.hasOwnProperty.call(r.flags, reason)) return r;
    r.flags = Object.assign({}, r.flags || {});
    r.flags[reason] = isoNow;
    added = true;
    return r;
  });
  if (!added || !updated) return false;
  const ageMs = typeof updated.startedAtMs === 'number' ? Math.max(0, nowMs - updated.startedAtMs) : null;
  const summary = flagSummary(updated, reason, ageMs, maxRunMs);
  ledgerJob(
    ctx,
    'runner.flag',
    updated,
    {
      result: reason,
      reason: reason + ' cwd=' + (updated.cwd || '-') + ' age=' + (ageMs !== null ? fmtAge(ageMs) : '-'),
    },
    { nowMs: nowMs },
  );
  await sendRunnerNotice(
    ctx,
    updated,
    {
      at: isoNow,
      id: updated.id,
      owner: updated.owner,
      tool: updated.tool,
      reason: reason,
      cwd: updated.cwd || null,
      ageMs: ageMs,
      stopped: reason === 'cwd-in-trash',
      message: summary,
    },
    {
      message: summary,
      id: updated.id,
      owner: updated.owner,
      tool: updated.tool,
      reason: reason,
      cwd: updated.cwd || null,
      ageMs: ageMs,
      stopped: reason === 'cwd-in-trash',
    },
    deps,
  );
  if (!opts.deferStop && reason === 'cwd-in-trash') {
    try {
      const stopFn = deps && typeof deps.stop === 'function' ? deps.stop : stop;
      await stopFn(
        ctx,
        updated.id,
        {
          by: 'runner',
          reason: 'cwd-in-trash',
          stopReason: 'cwd-in-trash',
          graceMs: deps && typeof deps.graceMs === 'number' ? deps.graceMs : undefined,
        },
        deps,
      );
    } catch {
      /* stop failure must never crash the runner */
    }
  }
  return true;
}

async function checkOrphanIdleJob(ctx, rec, state, nowMs, idleMin, graceMin, fsMod, getGroupCpu, deps) {
  const logStat = statJobLog(rec, fsMod);
  if (!logStat) return;

  let entry = state.orphan[rec.id];
  let logChanged = false;
  let logGrew = false;
  if (!entry) {
    entry = {
      logSize: logStat.size,
      logMtimeMs: logStat.mtimeMs,
      logLastChangedAtMs: Math.min(logStat.mtimeMs, nowMs),
      lastSeenAtMs: nowMs,
      cpuSamples: [],
      idleStartCpuSec: null,
      busyNotified: !!rec.orphanBusyAt,
    };
    state.orphan[rec.id] = entry;
  } else {
    logChanged = logStat.size !== entry.logSize || logStat.mtimeMs !== entry.logMtimeMs;
    logGrew = logStat.size > entry.logSize || logStat.mtimeMs > entry.logMtimeMs;
    if (logChanged) {
      entry.logLastChangedAtMs =
        logStat.mtimeMs !== entry.logMtimeMs && logStat.mtimeMs >= entry.lastSeenAtMs && logStat.mtimeMs <= nowMs
          ? logStat.mtimeMs
          : nowMs;
      entry.logSize = logStat.size;
      entry.logMtimeMs = logStat.mtimeMs;
    }
    entry.lastSeenAtMs = nowMs;
  }

  const idleWindowMs = idleMin * 60 * 1000;
  const logIdleMs = Math.max(0, nowMs - entry.logLastChangedAtMs);
  const logIdle = !logChanged && logIdleMs >= idleWindowMs;
  const inCritical = isJobInCritical(rec, deps);
  const isoNow = new Date(nowMs).toISOString();
  const stopAtMs = rec.orphanStopAt ? Date.parse(rec.orphanStopAt) : NaN;

  if (Number.isFinite(stopAtMs)) {
    const activeReasons = [];
    if (logChanged || !logIdle) activeReasons.push('log');
    if (inCritical) activeReasons.push('critical');
    if (!activeReasons.length) {
      const cpuSec = await getGroupCpu(rec.pgid);
      if (cpuSec === null) return;
      recordCpuSample(entry, nowMs, cpuSec, idleWindowMs);
      if (!isGroupCpuIdle(entry, nowMs, idleWindowMs, cpuSec, entry.idleStartCpuSec)) {
        activeReasons.push('cpu');
      }
    }
    if (activeReasons.length > 0) {
      const cleared = updateJob(ctx, rec.id, function (r) {
        if (r.state !== 'running') return r;
        r.orphanIdleSince = null;
        r.orphanStopAt = null;
        return r;
      });
      entry.idleStartCpuSec = null;
      if (cleared) {
        ledgerJob(
          ctx,
          'job.orphan-active',
          cleared,
          { result: 'active', reason: 'activity=' + activeReasons.join(',') },
          { nowMs: nowMs },
        );
      }
      return;
    }
    if (nowMs >= stopAtMs) {
      const stopFn = deps && typeof deps.stop === 'function' ? deps.stop : stop;
      const stopRes = await stopFn(
        ctx,
        rec.id,
        {
          by: 'runner',
          reason: 'orphan-idle',
          stopReason: 'orphan-idle',
          graceMs: deps && typeof deps.graceMs === 'number' ? deps.graceMs : undefined,
        },
        deps,
      );
      if (stopRes && (stopRes.stopped || stopRes.result === 'signalled')) {
        const stoppedRec = stopRes.record || rec;
        const msg =
          'keyflip runner: ' +
          stoppedRec.id +
          ' (' +
          stoppedRec.owner +
          ') stopped as owner-gone and idle (orphan-idle)';
        ledgerJob(
          ctx,
          'job.orphan-stop',
          stoppedRec,
          { result: stopRes.result || 'stopped', reason: 'orphan-idle' },
          { nowMs: nowMs },
        );
        await sendRunnerNotice(
          ctx,
          stoppedRec,
          {
            at: isoNow,
            id: stoppedRec.id,
            owner: stoppedRec.owner,
            tool: stoppedRec.tool,
            reason: 'orphan-stop',
            cwd: stoppedRec.cwd || null,
            stopped: true,
            message: msg,
          },
          {
            message: msg,
            id: stoppedRec.id,
            owner: stoppedRec.owner,
            tool: stoppedRec.tool,
            reason: 'orphan-stop',
            cwd: stoppedRec.cwd || null,
            stopped: true,
          },
          deps,
        );
      }
    }
    return;
  }

  if (logGrew) {
    if (!entry.busyNotified && !rec.orphanBusyAt) {
      entry.busyNotified = true;
      const marked = updateJob(ctx, rec.id, function (r) {
        if (r.state !== 'running' || r.orphanBusyAt) return r;
        r.orphanBusyAt = isoNow;
        return r;
      });
      const targetRec = marked || rec;
      const msg =
        'keyflip runner: ' +
        targetRec.id +
        ' (' +
        targetRec.owner +
        ') owner process is gone, log is still growing; keeping job running';
      ledgerJob(ctx, 'job.orphan-busy', targetRec, { result: 'busy', reason: 'log-growing' }, { nowMs: nowMs });
      await sendRunnerNotice(
        ctx,
        targetRec,
        {
          at: isoNow,
          id: targetRec.id,
          owner: targetRec.owner,
          tool: targetRec.tool,
          reason: 'orphan-busy',
          cwd: targetRec.cwd || null,
          stopped: false,
          message: msg,
        },
        {
          message: msg,
          id: targetRec.id,
          owner: targetRec.owner,
          tool: targetRec.tool,
          reason: 'orphan-busy',
          cwd: targetRec.cwd || null,
          stopped: false,
        },
        deps,
      );
    }
    return;
  }

  if (inCritical) return;
  const cpuSec = await getGroupCpu(rec.pgid);
  if (cpuSec === null) return;
  recordCpuSample(entry, nowMs, cpuSec, idleWindowMs);
  if (!logIdle || !isGroupCpuIdle(entry, nowMs, idleWindowMs, cpuSec, null)) return;

  const idleMinutes = Math.floor(logIdleMs / 60000);
  const stopAtIso = new Date(nowMs + graceMin * 60 * 1000).toISOString();
  let scheduled = false;
  const updated = updateJob(ctx, rec.id, function (r) {
    if (r.state !== 'running' || r.orphanStopAt) return r;
    r.orphanIdleSince = isoNow;
    r.orphanStopAt = stopAtIso;
    scheduled = true;
    return r;
  });
  if (!scheduled || !updated) return;
  entry.idleStartCpuSec = cpuSec;
  const msg =
    'keyflip runner: ' +
    updated.id +
    ' (' +
    updated.owner +
    ') owner is gone and job is idle (' +
    idleMinutes +
    'm); will stop in ' +
    graceMin +
    ' min unless activity returns';
  ledgerJob(
    ctx,
    'job.orphan-idle',
    updated,
    { result: 'scheduled', reason: 'idle=' + idleMinutes + 'm grace=' + graceMin + 'm stopAt=' + stopAtIso },
    { nowMs: nowMs },
  );
  await sendRunnerNotice(
    ctx,
    updated,
    {
      at: isoNow,
      id: updated.id,
      owner: updated.owner,
      tool: updated.tool,
      reason: 'orphan-idle',
      idleMinutes: idleMinutes,
      orphanIdleSince: isoNow,
      orphanStopAt: stopAtIso,
      cwd: updated.cwd || null,
      stopped: false,
      message: msg,
    },
    {
      message: msg,
      id: updated.id,
      owner: updated.owner,
      tool: updated.tool,
      reason: 'orphan-idle',
      idleMinutes: idleMinutes,
      orphanIdleSince: isoNow,
      orphanStopAt: stopAtIso,
      cwd: updated.cwd || null,
      stopped: false,
    },
    deps,
  );
}

async function checkFlags(ctx, state, opts) {
  state = state || { lastChecked: {}, lastOwnerEtime: {}, orphan: {} };
  if (!state.lastChecked) state.lastChecked = {};
  if (!state.lastOwnerEtime) state.lastOwnerEtime = {};
  if (!state.orphan) state.orphan = {};
  opts = opts || {};
  const deps = opts.deps || {};
  const nowMs = nowMsOf(deps);
  const checkEveryMs =
    typeof opts.flagCheckEveryMs === 'number' && opts.flagCheckEveryMs >= 0
      ? opts.flagCheckEveryMs
      : FLAG_CHECK_INTERVAL_MS;
  const etimeEveryMs =
    typeof opts.ownerEtimeEveryMs === 'number' && opts.ownerEtimeEveryMs >= 0
      ? opts.ownerEtimeEveryMs
      : OWNER_ETIME_INTERVAL_MS;
  const fsMod = deps.fs || fs;
  const home = deps.home || (ctx && ctx.home) || os.homedir();
  const idleMin = orphanIdleMinOf(ctx);
  const graceMin = orphanGraceMinOf(ctx);
  let cpuTableLoaded = false;
  let cpuTable = null;
  const getGroupCpu = async function (pgid) {
    if (!cpuTableLoaded) {
      cpuTableLoaded = true;
      cpuTable = await groupCpuTableAsync(deps, opts);
    }
    if (!cpuTable || !(pgid > 0)) return null;
    return Object.prototype.hasOwnProperty.call(cpuTable, pgid) ? cpuTable[pgid] : null;
  };
  let running;
  try {
    // The runner passes the jobs it tracks (opts.ids): reading every record in jobs/ (1700 at 48 h of history)
    // every 2 s kept its event loop ~90% busy at load ~500 and delayed every pickup (FAB-3801).
    const recs = Array.isArray(opts.ids)
      ? opts.ids
          .map(function (id) {
            return ID_RE.test(String(id)) ? readJobLive(ctx, String(id)) : null;
          })
          .filter(Boolean)
      : allJobs(ctx);
    running = recs.filter(function (r) {
      return r.state === 'running';
    });
  } catch {
    return { checked: 0, flagged: 0 };
  }
  const activeIds = Object.create(null);
  running.forEach(function (r) {
    activeIds[r.id] = true;
  });
  Object.keys(state.lastChecked).forEach(function (id) {
    if (!activeIds[id]) delete state.lastChecked[id];
  });
  Object.keys(state.lastOwnerEtime).forEach(function (id) {
    if (!activeIds[id]) delete state.lastOwnerEtime[id];
  });
  Object.keys(state.orphan).forEach(function (id) {
    if (!activeIds[id]) delete state.orphan[id];
  });
  let checked = 0;
  let flagged = 0;
  for (let i = 0; i < running.length; i++) {
    const rec = running[i];
    if (state.lastChecked[rec.id] !== undefined && nowMs - state.lastChecked[rec.id] < checkEveryMs) continue;
    state.lastChecked[rec.id] = nowMs;
    checked++;
    const existing = rec.flags && typeof rec.flags === 'object' ? rec.flags : {};
    const reasons = [];
    try {
      const cwdReason = checkCwd(rec, home, fsMod);
      if (cwdReason && !Object.prototype.hasOwnProperty.call(existing, cwdReason)) reasons.push(cwdReason);
    } catch {
      /* failed cwd check must never stop the runner */
    }
    try {
      if (
        typeof rec.ownerPid === 'number' &&
        rec.ownerPid > 0 &&
        !Object.prototype.hasOwnProperty.call(existing, 'owner-gone')
      ) {
        if (!isPidAlive(rec.ownerPid, deps)) {
          reasons.push('owner-gone');
        } else if (typeof rec.ownerStartedAtMs === 'number' && Number.isFinite(rec.ownerStartedAtMs)) {
          if (state.lastOwnerEtime[rec.id] === undefined || nowMs - state.lastOwnerEtime[rec.id] >= etimeEveryMs) {
            state.lastOwnerEtime[rec.id] = nowMs;
            const ageSec = ownerAgeSec(rec.ownerPid, deps);
            if (ageSec !== null && Math.abs(nowMs - ageSec * 1000 - rec.ownerStartedAtMs) > OWNER_REUSE_DRIFT_MS) {
              reasons.push('owner-gone');
            }
          }
        }
      }
    } catch {
      /* failed owner check must never stop the runner */
    }
    let maxRunMs = 0;
    try {
      maxRunMs =
        typeof rec.maxRunMs === 'number' && Number.isFinite(rec.maxRunMs)
          ? rec.maxRunMs
          : resolveMaxRunMs(ctx, rec.tool);
      if (
        !Object.prototype.hasOwnProperty.call(existing, 'over-ceiling') &&
        maxRunMs > 0 &&
        typeof rec.startedAtMs === 'number' &&
        Number.isFinite(rec.startedAtMs) &&
        nowMs - rec.startedAtMs > maxRunMs
      ) {
        reasons.push('over-ceiling');
      }
    } catch {
      /* failed ceiling check must never stop the runner */
    }
    let shouldStop = false;
    for (let k = 0; k < reasons.length; k++) {
      const reason = reasons[k];
      try {
        const applied = await applyFlag(ctx, rec, reason, nowMs, maxRunMs, deps, { deferStop: true });
        if (applied) {
          flagged++;
          if (reason === 'cwd-in-trash') shouldStop = true;
        }
      } catch {
        /* a failed flag write must never stop the runner */
      }
    }
    if (shouldStop) {
      try {
        const stopFn = deps && typeof deps.stop === 'function' ? deps.stop : stop;
        await stopFn(
          ctx,
          rec.id,
          {
            by: 'runner',
            reason: 'cwd-in-trash',
            stopReason: 'cwd-in-trash',
            graceMs: deps && typeof deps.graceMs === 'number' ? deps.graceMs : undefined,
          },
          deps,
        );
      } catch {
        /* stop failure must never stop the runner */
      }
      continue;
    }
    if (idleMin > 0) {
      try {
        const curRec = reasons.length ? readJobLive(ctx, rec.id) : rec;
        if (curRec && curRec.state === 'running' && curRec.flags && curRec.flags['owner-gone']) {
          await checkOrphanIdleJob(ctx, curRec, state, nowMs, idleMin, graceMin, fsMod, getGroupCpu, deps);
        }
      } catch {
        /* failed orphan-idle check must never stop the runner */
      }
    }
  }
  return { checked: checked, flagged: flagged };
}

function setLight(ctx, id, light, deps) {
  const current = readJob(ctx, checkId(id));
  if (!current) throw new Error('no such job: ' + id);
  if (current.state !== 'running') throw new Error('job ' + id + ' is not running (' + current.state + ')');
  const rec = reclassRunning(ctx, id, !!light, light ? 'manual' : null, deps);
  if (!rec || rec.state !== 'running')
    throw new Error('job ' + id + ' ended while its class was being changed; nothing was restarted');
  return rec;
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

// `heavy-wait enter|leave` — a waiter inside a running job is blocked on an external heavy slot and
// should not hold one of the runner's counted places until it gets the slot (or dies).
function heavyWait(ctx, id, enter, pid, deps) {
  checkId(id);
  const pidNum = parseHeavyWaitPid(pid);
  const pidKey = String(pidNum);
  const isEnter = !!enter;
  const nowMs = nowMsOf(deps);
  let result = 'unchanged';
  let classChanged = false;
  const rec = updateJob(ctx, id, function (r) {
    if (r.state !== 'running') {
      throw new Error('job ' + id + ' is not running (' + r.state + ')');
    }
    const map =
      r.heavyWaits && typeof r.heavyWaits === 'object' && !Array.isArray(r.heavyWaits)
        ? Object.assign({}, r.heavyWaits)
        : {};
    const wasEmpty = Object.keys(map).length === 0;
    if (isEnter) {
      if (!Object.prototype.hasOwnProperty.call(map, pidKey)) {
        map[pidKey] = new Date(nowMs).toISOString();
      }
      r.heavyWaits = map;
      if (wasEmpty && !r.light && !r.parentJob) {
        r.light = true;
        r.lightBy = 'heavy-wait';
        result = 'light';
        classChanged = true;
      } else {
        result = 'unchanged';
      }
    } else {
      if (!Object.prototype.hasOwnProperty.call(map, pidKey)) {
        result = 'not-waiting';
        return r;
      }
      delete map[pidKey];
      if (Object.keys(map).length === 0) {
        delete r.heavyWaits;
        if (r.lightBy === 'heavy-wait') {
          const wasLight = !!r.light;
          r.light = false;
          r.lightBy = null;
          if (wasLight) {
            result = 'counted';
            classChanged = true;
          } else {
            result = 'unchanged';
          }
        } else {
          result = 'unchanged';
        }
      } else {
        r.heavyWaits = map;
        result = 'unchanged';
      }
    }
    return r;
  });
  if (!rec) {
    const archived = readJob(ctx, id);
    if (archived) {
      throw new Error('job ' + id + ' is not running (' + archived.state + ')');
    }
    throw new Error('no such job: ' + id);
  }
  if (classChanged) {
    ledgerJob(ctx, 'job.class', rec, { result: result, reason: 'heavy-wait' }, optsForLedger(deps));
  }
  return { record: rec, result: result };
}

function prio(ctx, id, priority, opts) {
  opts = opts || {};
  checkId(id);
  const to = parsePriority(priority, true);
  const priorityReason = parsePriorityReason(to, opts.reason);
  let from = null;
  const updated = updateJob(ctx, id, function (r) {
    if (r.state !== 'waiting' && r.state !== 'queued') {
      throw new Error('cannot change priority of job ' + id + ': state is ' + r.state + ' (must be waiting or queued)');
    }
    from = normalizePriority(r.priority);
    r.priority = to;
    if (priorityReason !== null || from !== to) r.priorityReason = priorityReason;
    return r;
  });
  if (!updated) {
    const archived = readJob(ctx, id);
    if (archived) {
      throw new Error(
        'cannot change priority of job ' + id + ': state is ' + archived.state + ' (must be waiting or queued)',
      );
    }
    throw new Error('no such job: ' + id);
  }
  const by = resolveBy(opts.by, opts.env || process.env, updated.owner);
  if (to === 'high' || from !== to) {
    ledgerJob(
      ctx,
      'run.priority',
      updated,
      { result: from + '->' + to, reason: formatPriorityLedgerReason(from, to, by, priorityReason) },
      { nowMs: nowMsOf(opts.deps) },
    );
  }
  return {
    job: withCritical(updated, opts.deps),
    from: from,
    to: to,
    by: by,
    reason: priorityReason,
    changed: from !== to,
  };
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
  if (table.unknown) throw new Error('cannot read the process table; processes at risk are unknown');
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
  if (!opts.force) {
    const liveJobs = _keyflipd.runningRunnerJobs(ctx, opts);
    if (liveJobs.length) return _keyflipd.runningJobsRefusal(LABEL, liveJobs);
  }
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
  updateJob as _updateJob,
  WRAPPER_SHELL,
  WRAPPER_SCRIPT,
  wrapperArgv,
  exitsDir,
  exitFile,
  TOOLS,
  AGENT_BINARIES,
  DEFAULT_MAX_RUN_HOURS,
  LABEL,
  RUNNER_DOWN_MESSAGE,
  RUNNER_UNVERIFIED_MESSAGE,
  SUBCOMMANDS,
  PRIORITIES,
  PRIORITY_REASON_MAX,
  APP_BUNDLES,
  runnerDir,
  jobFile,
  queueFile,
  flagNoticeFile,
  parseOwner,
  normalizePriority,
  parsePriority,
  sanitizePriorityReason,
  parsePriorityReason,
  findOwnerProcess,
  resolveMaxRunMs,
  checkFlags,
  checkIdle,
  reconcileChildLight,
  setLight,
  parsePs,
  procRow,
  parsePsCpu,
  processTable,
  etimeSec,
  cpuTimeSec,
  criticalOf,
  lockHeldBy,
  readJob,
  allJobs,
  archiveDone,
  runnerState,
  slotsSummary,
  waitingAhead,
  lightPatternMatch,
  fmtAge,
  runnerUp,
  isRunnerProcess,
  leaderCheck,
  serve,
  submit,
  status,
  list,
  logs,
  wait,
  stop,
  prio,
  critical,
  heavyWait,
  orphansAtRisk,
  buildPlist,
  install,
  uninstall,
  plistPath,
};
