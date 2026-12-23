// Is the process that wrote a lock still running? A process number alone does not say so: after a crash or a
// restart the system gives it to another program. The age of the lock does not say so either: a Mac that sleeps for
// a night makes every lock of a live run look hours old, and a second writer beside it can ruin the index.
// So the start of the process is compared with the time in the lock: a process that started after the lock was
// written did not write it. That needs nothing but the pid and the time, which the locks of every version carry.
import fs from 'fs';
import os from 'os';
import { performance } from 'perf_hooks';
import { pidAlive } from './pid.js';
import * as _exec from './exec.js';

const START_SLACK_MS = 5000; // the system rounds a start time to the second
const BOOT_SLACK_MS = 60 * 1000;
const PS_TIMEOUT_MS = 2000;
const PS_CACHE_MS = 5 * 1000; // a waiter asks about the same pid many times a second, and must notice its end
const LINUX_TICKS_PER_S = 100; // USER_HZ, the unit of /proc start times on every architecture Node runs on

const psCache = new Map(); // pid -> { at, ms }

function linuxStart(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // from field 3 (state) on
    if (f[0] === 'Z') return Infinity; // ended, only its parent has not looked yet: it holds nothing
    const boot = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
    const ms = boot ? Number(boot[1]) * 1000 + (Number(f[19]) / LINUX_TICKS_PER_S) * 1000 : NaN;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function psStart(pid, look, run, fresh) {
  const hit = psCache.get(pid);
  if (hit && !fresh && performance.now() - hit.at < PS_CACHE_MS) return hit.ms;
  if (!look) return null;
  // A fixed language and time zone, or the date cannot be read back.
  const env = Object.assign({}, process.env, { LC_ALL: 'C', TZ: 'UTC' });
  let ms = null;
  try {
    const r = run('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], undefined, { timeoutMs: PS_TIMEOUT_MS, env: env });
    const m = r && r.code === 0 ? /^\s*(\S+)\s+(.+?)\s*$/.exec(String(r.stdout)) : null;
    const t = m ? Date.parse(m[2] + ' UTC') : NaN;
    if (m && m[1][0] === 'Z')
      ms = Infinity; // ended, as in linuxStart
    else if (Number.isFinite(t)) ms = t;
  } catch {
    /* unknown */
  }
  // An end is not remembered: the number is free from now on and may be another program's a moment later.
  if (ms === Infinity) psCache.delete(pid);
  else psCache.set(pid, { at: performance.now(), ms: ms });
  return ms;
}

// When the process with this number started (ms since 1970), null when that cannot be told. `look: false` never
// starts a program: on macOS the answer is then known only if it was looked up a moment ago. `fresh: true` does not
// take an answer from a moment ago (before a signal is sent).
function processStartMs(pid, opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  if (pid === process.pid) return performance.timeOrigin;
  if (platform === 'linux') return linuxStart(pid);
  if (platform === 'win32') return null;
  return psStart(pid, opts.look !== false, opts.run || _exec.run, opts.fresh === true);
}

// -> 'alive' (the writer of the lock runs) | 'dead' | 'unknown' (a process has that number, and nothing shows
// that it is another one). A lock is taken over only from a dead owner. `writtenMs` is the last time in the lock.
// Injectable for tests: nowMs, uptimeSec, pidAlive, startMs(pid), platform, run.
function ownerState(pid, writtenMs, opts) {
  opts = opts || {};
  if (!(opts.pidAlive || pidAlive)(pid)) return 'dead';
  if (!(writtenMs > 0)) return 'unknown';
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const age = now - writtenMs;
  if (age >= 0 && age <= START_SLACK_MS) return 'alive'; // too young to prove anything else
  const start = opts.startMs ? opts.startMs(Number(pid)) : processStartMs(Number(pid), opts);
  if (start !== null) return start > writtenMs + START_SLACK_MS ? 'dead' : 'alive';
  const uptime = opts.uptimeSec !== undefined ? opts.uptimeSec : os.uptime();
  return uptime > 0 && writtenMs < now - uptime * 1000 - BOOT_SLACK_MS ? 'dead' : 'unknown';
}

function ownerLive(pid, writtenMs, opts) {
  return ownerState(pid, writtenMs, opts) !== 'dead';
}

export { ownerState, ownerLive, processStartMs };
