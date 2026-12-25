// keyflipd: ONE supervisor for all of keyflip's background work, so no Claude session has to collect
// quotas, renew logins or watch accounts. One launchd agent (dev.keyflip.daemon) runs `keyflip daemon
// run`, which starts and watches its parts as child processes:
//
//   refresh      service   the refresh daemon (bin/keyflip-refresh.js): expiry watch, renewals, notices
//   refresh-due  periodic  `keyflip refresh --all --due` every 15 min (was com.keyflip.refresh)
//   runner       service   `keyflip run serve`: the job runner and its critical locks
//   agent        service   `keyflip agent run`: health, renewals, quota, pace, the model's advice, the
//                          daily summary (its model comes from agentmodel.js, never a subscription)
//   limit-watch  periodic  `keyflip limit watch` every minute: run-to-limit (FAB-2122), swaps the live CLI login at a real limit
//   claude-usage periodic  `keyflip quota sources` every daemon.claudeUsageMinutes (5): every real Claude account
//                          read through the ladder, source and age kept; owner steps for dead logins
//   compute      periodic  `keyflip pools sample` every minute (macOS only): this Mac's GPU load and idle streaks
//   usage        periodic  `keyflip quota --all --live --json` every daemon.usageMinutes: every provider's
//                          usage, CodexBar's CLI included when installed (the panel reads its cache)
//   conv-index   periodic  `keyflip conv index …` every daemon.convMinutes (only when it was scheduled)
//
// A service that exits is restarted with a back-off (5 s doubling to 10 min; reset after 10 min up). A
// periodic part runs at start and then on its cadence; a run still going is never doubled, and a run
// over its time limit is stopped. Each part writes to its own log (<configDir>/daemon/logs/<part>.log).
//
// `keyflip daemon start` installs dev.keyflip.daemon and folds the separate launchd jobs into it: each
// one that is loaded is unloaded with -w (so it does not come back at login next to the daemon) and
// recorded; `keyflip daemon stop` unloads the daemon and loads exactly those jobs again. The autoswitch
// service (com.keyflip.autoswitch) is left alone: its desktop actions stay with it, behind the switch
// gate; the daemon never quits or reopens an app.
//
// The daemon also serves a read-only page and data endpoint on loopback (daemon.port, default 47821):
// GET /api/state -> quota, pace, notices, parts; GET /v1/usage -> the provider panel (every provider and
// account, src/usagepanel.js; ?format=xbar renders the menu-bar plugin's text); GET /v1/pace -> the pace
// answer and the "needs you" items. Nothing there spends money or changes anything.
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { spawn as nodeSpawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as _config from './config.js';
import * as ledger from './ledger.js';
import * as selfbin from './selfbin.js';
import * as needshuman from './needshuman.js';
import { atomicWrite } from './fsutil.js';
import { run as execRun } from './exec.js';
import { pidAlive } from './pid.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LABEL = 'dev.keyflip.daemon';
const STATE_FILE = 'daemon-state.json';
const RECORD_FILE = 'daemon-record.json';
const AUTOSWITCH_LABEL = 'com.keyflip.autoswitch';
const BACKOFF_MIN_MS = 5000;
const BACKOFF_MAX_MS = 10 * 60000;
const STABLE_MS = 10 * 60000;
const STOP_WAIT_MS = 15000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const KILL_GRACE_MS = 30000;
const SNAPSHOT_TTL_MS = 15000;
const SNAPSHOT_IDLE_MINUTES = 5;
const SNAPSHOT_KEYS = ['usage', 'pace', 'state'];

const PARTS = {
  refresh: {
    kind: 'service',
    legacy: ['com.keyflip.refresh-daemon'],
    does: 'the refresh daemon: watches every login and renews what is about to expire',
    argv: function () {
      return { exec: selfbin.nodePath(), args: [path.join(__dirname, '..', 'bin', 'keyflip-refresh.js')] };
    },
  },
  'refresh-due': {
    kind: 'periodic',
    legacy: ['com.keyflip.refresh'],
    every: function () {
      return 15;
    },
    timeoutMin: 10,
    does: 'renews every stored token that is due (keyflip refresh --all --due)',
    args: ['refresh', '--all', '--due'],
  },
  runner: {
    kind: 'service',
    legacy: ['dev.keyflip.runner'],
    does: 'the job runner: starts queued jobs, records exits and critical locks',
    args: ['run', 'serve'],
  },
  agent: {
    kind: 'service',
    legacy: ['dev.keyflip.agent'],
    does: "keyflip's own agent: health, renewals, quota, pace, advice and the daily summary",
    args: ['agent', 'run'],
  },
  usage: {
    kind: 'periodic',
    legacy: [],
    every: function (ctx) {
      return Number(cfg(ctx, 'daemon.usageMinutes', 30));
    },
    timeoutMin: 10,
    does: "reads every provider's usage (CodexBar too, when installed) so `keyflip quota` and the panel stay current",
    args: ['quota', '--all', '--live', '--json'],
  },
  'claude-usage': {
    kind: 'periodic',
    legacy: [],
    every: function (ctx) {
      return Number(cfg(ctx, 'daemon.claudeUsageMinutes', 5));
    },
    timeoutMin: 3,
    does: 'reads every real Claude account (OAuth endpoint, saved claude.ai session, rate-limit headers; each with its own backoff) and raises an owner step for a dead or duplicated login',
    args: ['quota', 'sources'],
  },
  'limit-watch': {
    kind: 'periodic',
    legacy: [],
    every: function () {
      return 1;
    },
    timeoutMin: 2,
    does: 'run-to-limit: when the live CLI login hits its real usage limit, swap it to the next account (only when pace.switchOnLimit is on)',
    args: ['limit', 'watch'],
  },
  compute: {
    kind: 'periodic',
    legacy: [],
    platform: 'darwin',
    every: function () {
      return 1;
    },
    timeoutMin: 2,
    does: "samples this Mac's GPU load (ioreg, no sudo) and notes when the GPU or the Neural Engine has gone idle",
    args: ['pools', 'sample'],
  },
  'conv-index': {
    kind: 'periodic',
    legacy: ['com.keyflip.conv-index'],
    optional: true,
    every: function (ctx) {
      return Number(cfg(ctx, 'daemon.convMinutes', 30));
    },
    timeoutMin: 60,
    does: 'keeps every local chat searchable (keyflip conv index)',
    argv: async function (ctx, self) {
      const schedule = await import('./schedule.js');
      const c = schedule.convCommand({ configDir: ctx.configDir });
      // the same command, run by the daemon's own keyflip
      const i = c.args.indexOf('conv');
      return { exec: self.exec, args: self.args.concat(i === -1 ? ['conv', 'index'] : c.args.slice(i)) };
    },
  },
};

function cfg(ctx, key, def) {
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null || v === '' ? def : v;
  } catch {
    return def;
  }
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function statePath(ctx) {
  return path.join(ctx.configDir, STATE_FILE);
}
function recordPath(ctx) {
  return path.join(ctx.configDir, RECORD_FILE);
}
function logDir(ctx) {
  return path.join(ctx.configDir, 'daemon', 'logs');
}
function partLog(ctx, name) {
  return path.join(logDir(ctx), name + '.log');
}
function plistPath(home) {
  return path.join(home || os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
}
function serviceLog(home) {
  return path.join(home || os.homedir(), 'Library', 'Logs', 'keyflip-daemon.log');
}
function legacyPlist(home, label) {
  return path.join(home || os.homedir(), 'Library', 'LaunchAgents', label + '.plist');
}

function readState(ctx) {
  return readJson(statePath(ctx));
}

// The command line of a pid, or null when it cannot be read.
function psCommand(pid, runner) {
  try {
    const r = (runner || execRun)('ps', ['-o', 'command=', '-p', String(pid)]);
    const out = r && r.code === 0 ? String(r.stdout || '').trim() : '';
    return out || null;
  } catch {
    return null;
  }
}

// A recorded daemon pid is that daemon only while the pid is alive AND runs `daemon run`: after a crash
// or a reboot the pid may belong to another process, and a start must not be refused for it.
// When `ps` cannot be read, the live pid is trusted (refusing a second daemon is the safer error).
function daemonAlive(st, opts) {
  if (!st || !st.pid || !pidAlive(st.pid)) return false;
  if (st.pid === process.pid) return true;
  const cmd = opts && opts.procCommand ? opts.procCommand(st.pid) : psCommand(st.pid, opts && opts.run);
  return cmd === null ? true : /\bdaemon\s+run\b/.test(cmd);
}
function readRecord(ctx) {
  return readJson(recordPath(ctx));
}

/**
 * Why a separate job must not be installed now: keyflipd folded it in (it runs that work, and a second
 * copy would do it twice). Null when the job is free to install.
 */
function foldedReason(ctx, label) {
  const rec = ctx && ctx.configDir ? readRecord(ctx) : null;
  if (!rec || !(rec.folded || []).some((f) => f.label === label)) return null;
  return (
    'keyflipd (' +
    LABEL +
    ') runs this work now; run `keyflip daemon stop` first to go back to the separate ' +
    label +
    ' job'
  );
}

/** The parts this daemon runs: daemon.parts, plus the optional ones `daemon start` folded in. */
function partNames(ctx) {
  const want = String(
    cfg(ctx, 'daemon.parts', 'refresh,refresh-due,runner,agent,usage,claude-usage,limit-watch,compute'),
  )
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean);
  const rec = readRecord(ctx);
  ((rec && rec.extraParts) || []).forEach(function (p) {
    if (want.indexOf(p) === -1) want.push(p);
  });
  return want.filter(function (p, i, a) {
    const only = PARTS[p] && PARTS[p].platform;
    if (only && only !== (ctx.platform || process.platform)) return false;
    return PARTS[p] && a.indexOf(p) === i;
  });
}

// How the daemon runs keyflip itself: the same node and script that run the daemon.
function selfArgv(opts) {
  if (opts && opts.self) return opts.self;
  return { exec: process.execPath, args: [path.join(__dirname, '..', 'bin', 'keyflip.js')] };
}

async function argvOf(ctx, name, self) {
  const p = PARTS[name];
  if (p.argv) return await p.argv(ctx, self);
  return { exec: self.exec, args: self.args.concat(p.args) };
}

function openLog(ctx, name) {
  const file = partLog(ctx, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, file + '.1');
  } catch {
    /* no log yet */
  }
  return fs.openSync(file, 'a', 0o600);
}

// The interval of a periodic part, read now. `every(ctx)` must return a finite number above 0; anything
// else (NaN, 0, a negative number, a throw) keeps the last good number, and 30 when there is none.
function readEvery(ctx, name, last) {
  let v;
  try {
    const part = PARTS[name];
    v = part && typeof part.every === 'function' ? part.every(ctx) : NaN;
  } catch {
    v = NaN;
  }
  if (Number.isFinite(v) && v > 0) return v;
  if (Number.isFinite(last) && last > 0) return last;
  return 30;
}

/**
 * The supervisor. opts: spawn (inject), self ({exec,args}), parts (names), now(), setTimer/clearTimer
 * (inject), env. Returns { start(), stop(), snapshot() }.
 */
function createSupervisor(ctx, opts) {
  opts = opts || {};
  const spawnFn = opts.spawn || nodeSpawn;
  const self = selfArgv(opts);
  const names = opts.parts || partNames(ctx);
  const now =
    opts.now ||
    function () {
      return Date.now();
    };
  const setTimer = opts.setTimer || setTimeout;
  const clearTimer = opts.clearTimer || clearTimeout;
  const parts = {};
  let stopping = false;
  let startedAt = null;
  let ui = null;
  names.forEach(function (n) {
    parts[n] = {
      name: n,
      kind: PARTS[n].kind,
      state: 'idle',
      child: null,
      pid: null,
      startedAtMs: null,
      restarts: 0,
      fails: 0,
      runs: 0,
      lastExit: null,
      lastRunAt: null,
      nextRunAt: null,
      timer: null,
      killTimer: null,
      everyMinutes: PARTS[n].kind === 'periodic' ? readEvery(ctx, n, null) : null,
      waitStartedAt: null,
      backoff: false,
    };
  });

  function iso(ms) {
    return ms ? new Date(ms).toISOString() : null;
  }

  function snapshot() {
    const out = {};
    Object.keys(parts).forEach(function (n) {
      const p = parts[n];
      out[n] = {
        kind: p.kind,
        state: p.state,
        pid: p.pid,
        startedAt: iso(p.startedAtMs),
        restarts: p.restarts,
        runs: p.runs,
        lastExit: p.lastExit,
        lastRunAt: iso(p.lastRunAt),
        nextRunAt: iso(p.nextRunAt),
        everyMinutes: p.everyMinutes,
      };
    });
    return {
      schemaVersion: 1,
      label: LABEL,
      pid: process.pid,
      startedAt: iso(startedAt),
      at: iso(now()),
      stopping: stopping,
      ui: ui,
      parts: out,
    };
  }

  function setUi(u) {
    ui = u;
    save();
  }

  function save() {
    if (opts.noState) return;
    try {
      atomicWrite(statePath(ctx), JSON.stringify(snapshot(), null, 2) + '\n', 0o600);
    } catch {
      /* a full disk must not stop the parts */
    }
  }

  function note(name, result, reason) {
    try {
      ledger.append(ctx, {
        kind: 'daemon.part',
        tool: 'keyflip',
        surface: name,
        result: result,
        reason: reason ? String(reason).slice(0, 200) : undefined,
      });
    } catch {
      /* best effort */
    }
  }

  async function launch(p) {
    if (stopping || p.child) return;
    let c;
    let fd = null;
    try {
      c = await argvOf(ctx, p.name, self);
      fd = opts.spawn ? 'ignore' : openLog(ctx, p.name);
    } catch (e) {
      p.state = 'failed';
      p.fails++;
      p.lastExit = { code: null, signal: null, at: iso(now()), error: String((e && e.message) || e).slice(0, 200) };
      save();
      return scheduleNext(p, true);
    }
    if (stopping) return;
    let child;
    try {
      child = spawnFn(c.exec, c.args, {
        stdio: ['ignore', fd, fd],
        env: Object.assign({}, opts.env || process.env, { KEYFLIP_DAEMON_PART: p.name }),
        detached: false,
      });
    } catch (e) {
      child = null;
      p.lastExit = { code: null, signal: null, at: iso(now()), error: String((e && e.message) || e).slice(0, 200) };
    } finally {
      if (typeof fd === 'number') {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    if (!child) {
      p.state = 'failed';
      p.fails++;
      save();
      return scheduleNext(p, true);
    }
    p.child = child;
    p.pid = child.pid || null;
    p.startedAtMs = now();
    p.state = 'running';
    p.backoff = false;
    p.runs++;
    if (p.kind === 'periodic') {
      p.lastRunAt = p.startedAtMs;
      const lim = (PARTS[p.name].timeoutMin || 10) * 60000;
      p.killTimer = setTimer(function () {
        if (p.child !== child) return;
        try {
          child.kill('SIGTERM');
        } catch {
          /* gone */
        }
        // a run that ignores SIGTERM is killed, so the part never stays silently dead
        p.killTimer = setTimer(function () {
          if (p.child !== child) return;
          try {
            child.kill('SIGKILL');
          } catch {
            /* gone */
          }
        }, KILL_GRACE_MS);
      }, lim);
    }
    child.on('error', function () {
      /* the exit handler records it */
    });
    child.once('exit', function (code, signal) {
      if (p.child !== child) return;
      if (p.killTimer) clearTimer(p.killTimer);
      p.killTimer = null;
      const upMs = now() - (p.startedAtMs || now());
      p.child = null;
      p.pid = null;
      p.lastExit = { code: code, signal: signal || null, at: iso(now()) };
      if (stopping) {
        p.state = 'stopped';
        save();
        if (p.onStopped) p.onStopped();
        return;
      }
      if (p.kind === 'service') {
        p.restarts++;
        p.fails = upMs >= STABLE_MS ? 0 : p.fails + 1;
        note(p.name, 'exited', 'code ' + code + (signal ? ' signal ' + signal : '') + '; restarting');
        scheduleNext(p, true);
      } else {
        if (code !== 0) note(p.name, 'failed', 'code ' + code + (signal ? ' signal ' + signal : ''));
        scheduleNext(p, false);
      }
      save();
    });
    save();
  }

  function scheduleNext(p, failed) {
    if (stopping) return;
    let ms;
    if (p.kind === 'service') {
      ms = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * Math.pow(2, Math.max(0, p.fails - 1)));
      p.state = 'waiting';
    } else {
      p.everyMinutes = readEvery(ctx, p.name, p.everyMinutes);
      ms = p.everyMinutes * 60000;
      if (failed) ms = Math.min(ms, BACKOFF_MAX_MS);
      p.backoff = !!failed;
      p.state = 'waiting';
    }
    p.waitStartedAt = now();
    p.nextRunAt = now() + ms;
    p.timer = setTimer(function () {
      p.timer = null;
      launch(p);
    }, ms);
    save();
  }

  // The one watcher: every 60 s it reads the interval of each periodic part that is waiting. A changed
  // number re-plans that part's wait from the moment the wait began, at once when it is already past.
  // A running part, a service and a part waiting out a failed start are left alone.
  function checkIntervals() {
    Object.keys(parts).forEach(function (n) {
      const p = parts[n];
      if (stopping || p.kind !== 'periodic' || p.state !== 'waiting' || p.backoff) return;
      if (!p.timer) return; // its timer has fired: the launch is under way, a second plan would start it twice
      const next = readEvery(ctx, n, p.everyMinutes);
      if (next === p.everyMinutes) return;
      p.everyMinutes = next;
      clearTimer(p.timer);
      const from = p.waitStartedAt != null ? p.waitStartedAt : now();
      const wait = Math.max(0, from + next * 60000 - now());
      p.nextRunAt = now() + wait;
      p.timer = setTimer(function () {
        p.timer = null;
        launch(p);
      }, wait);
      save();
    });
  }

  let watchTimer = null;

  function startIntervalWatch() {
    if (stopping || watchTimer) return;
    watchTimer = setTimer(function () {
      watchTimer = null;
      if (stopping) return;
      checkIntervals();
      if (!stopping) startIntervalWatch();
    }, 60000);
  }

  async function start() {
    startedAt = now();
    for (const n of Object.keys(parts)) await launch(parts[n]);
    startIntervalWatch();
    save();
    return snapshot();
  }

  function stop(o) {
    o = o || {};
    stopping = true;
    if (watchTimer) clearTimer(watchTimer);
    watchTimer = null;
    const waits = [];
    Object.keys(parts).forEach(function (n) {
      const p = parts[n];
      if (p.timer) clearTimer(p.timer);
      if (p.killTimer) clearTimer(p.killTimer);
      p.timer = null;
      p.killTimer = null;
      p.nextRunAt = null;
      if (!p.child) {
        p.state = 'stopped';
        return;
      }
      const child = p.child;
      waits.push(
        new Promise(function (resolve) {
          p.onStopped = resolve;
          try {
            child.kill('SIGTERM');
          } catch {
            resolve();
          }
          const hard = setTimer(function () {
            if (p.child === child) {
              try {
                child.kill('SIGKILL');
              } catch {
                /* gone */
              }
            }
            resolve();
          }, o.waitMs || STOP_WAIT_MS);
          const prevDone = p.onStopped;
          p.onStopped = function () {
            clearTimer(hard);
            prevDone();
          };
        }),
      );
    });
    save();
    return Promise.all(waits).then(function () {
      save();
      return snapshot();
    });
  }

  return { start: start, stop: stop, snapshot: snapshot, setUi: setUi, parts: parts };
}

// ---- the data endpoint and page ---------------------------------------------------------------------

/** The "needs you" items: needs-human notices and login-health notices. Never throws. */
async function noticesOf(ctx, deps) {
  deps = deps || {};
  const out = [];
  try {
    needshuman.list(ctx).forEach(function (n) {
      out.push({ key: n.key, kind: n.kind, account: n.account, text: n.text, fix: n.fix, since: n.firstAt });
    });
    const lh = deps.loginNotices
      ? deps.loginNotices(ctx)
      : ((await import('./loginhealth.js')).readState(ctx) || {}).notices || [];
    lh.forEach(function (n) {
      out.push({
        key: 'login/' + n.key,
        kind: 'login',
        account: n.account || null,
        text: n.text,
        fix: n.fix || null,
        since: null,
      });
    });
  } catch {
    /* notices stay as read */
  }
  return out;
}

/** The pace answer the panel shows (cached readings only), with the "needs you" items. */
async function paceData(ctx, deps) {
  deps = deps || {};
  const out = { at: new Date().toISOString(), accounts: [], next: null, desktop: null, notices: [] };
  try {
    const p = deps.pace ? await deps.pace(ctx) : await (await import('./pace.js')).pace(ctx, { cached: true });
    out.accounts = (p.accounts || []).map(function (r) {
      return {
        account: r.account,
        used: r.used,
        left: r.left === undefined ? null : r.left,
        hoursToReset: r.hoursToReset,
        burnPerHour: r.burnPerHour,
        safeRatePerHour: r.safeRatePerHour === undefined ? null : r.safeRatePerHour,
        recommendation: r.recommendation,
        reason: r.reason || null,
      };
    });
    out.next = p.next ? { account: p.next.account, reason: p.next.reason } : null;
    out.desktop = p.desktop || null;
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 200);
  }
  out.notices = await noticesOf(ctx, deps);
  return out;
}

/**
 * The provider panel from caches (src/usagepanel.js): every provider and account, one row shape.
 * Never runs CodexBar or any network reader; keyflipd's usage part keeps the caches fresh.
 */
async function usageData(ctx, deps) {
  deps = deps || {};
  if (deps.panel) return deps.panel(ctx);
  return (await import('./usagepanel.js')).collect(ctx, { live: false, poolsMemoMs: 60000 });
}

/** Everything the UI shows, from local caches only (no network, no Keychain). Never throws. */
async function uiData(ctx, deps) {
  deps = deps || {};
  const out = { at: new Date().toISOString(), daemon: null, quota: null, pace: null, notices: [], agent: null };
  try {
    const st = readState(ctx);
    out.daemon = st && pidAlive(st.pid) ? { pid: st.pid, startedAt: st.startedAt, parts: st.parts } : null;
  } catch {
    out.daemon = null;
  }
  try {
    const rows = deps.quota ? await deps.quota(ctx) : await (await import('./quotatable.js')).buildRows(ctx, {});
    out.quota = (rows || []).map(function (r) {
      return {
        tool: r.tool,
        account: r.account,
        pool: r.pool || null,
        used: r.used === undefined ? null : r.used,
        resetsAt: r.resetsAt || null,
        source: r.source || null,
        reason: r.reason || null,
      };
    });
  } catch (e) {
    out.quota = { error: String((e && e.message) || e).slice(0, 200) };
  }
  try {
    const p = deps.pace ? await deps.pace(ctx) : await (await import('./pace.js')).pace(ctx, { cached: true });
    out.pace = {
      accounts: (p.accounts || []).map(function (r) {
        return {
          account: r.account,
          used: r.used,
          hoursToReset: r.hoursToReset,
          burnPerHour: r.burnPerHour,
          recommendation: r.recommendation,
        };
      }),
      next: p.next ? { account: p.next.account, reason: p.next.reason } : null,
      desktop: p.desktop || null,
    };
  } catch (e) {
    out.pace = { error: String((e && e.message) || e).slice(0, 200) };
  }
  out.notices = await noticesOf(ctx, deps);
  try {
    const sup = await import('./kfsupervisor.js');
    const a = sup.readState(ctx);
    out.agent = a
      ? {
          at: a.at,
          steps: a.steps,
          advice: a.advice,
          summary: a.summary ? { day: a.summary.day, model: a.summary.model } : null,
        }
      : null;
  } catch {
    out.agent = null;
  }
  return out;
}

const PAGE = [
  '<!doctype html><html><head><meta charset="utf-8"><title>keyflip</title>',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px;color:#1d1d1f;background:#fafafa}',
  'h1{font-size:18px}h2{font-size:15px;margin-top:24px}table{border-collapse:collapse}',
  'td,th{padding:4px 12px 4px 0;text-align:left;border-bottom:1px solid #e5e5e5}',
  '.muted{color:#86868b}.warn{color:#b25000}li{margin:4px 0}</style></head><body>',
  '<h1>keyflip <span class=muted id=at></span></h1>',
  '<h2>Accounts</h2><table id=pace></table><p id=next class=muted></p>',
  '<h2>Needs you</h2><ul id=notices></ul>',
  '<h2>Daemon</h2><table id=parts></table>',
  '<script>',
  'function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c];});}',
  'function load(){fetch("/api/state").then(function(r){return r.json();}).then(function(s){',
  ' document.getElementById("at").textContent=s.at.slice(0,16).replace("T"," ")+"Z";',
  ' var p=(s.pace&&s.pace.accounts)||[];',
  ' document.getElementById("pace").innerHTML="<tr><th>account</th><th>used</th><th>reset in</th><th>pace</th></tr>"+p.map(function(r){return "<tr><td>"+esc(r.account)+"</td><td>"+(r.used==null?"?":esc(r.used)+"%")+"</td><td>"+(r.hoursToReset==null?"?":esc(r.hoursToReset)+" h")+"</td><td>"+esc(r.recommendation)+"</td></tr>";}).join("");',
  ' var n=s.pace&&s.pace.next;document.getElementById("next").textContent=n?("next work: "+(n.account||"none")+" — "+n.reason):"";',
  ' document.getElementById("notices").innerHTML=(s.notices||[]).map(function(x){return "<li class=warn>"+esc(x.text)+(x.fix?" <span class=muted>— "+esc(x.fix)+"</span>":"")+"</li>";}).join("")||"<li class=muted>nothing</li>";',
  ' var d=(s.daemon&&s.daemon.parts)||{};',
  ' document.getElementById("parts").innerHTML=Object.keys(d).map(function(k){var x=d[k];return "<tr><td>"+esc(k)+"</td><td>"+esc(x.state)+"</td><td class=muted>"+esc(x.lastRunAt||x.startedAt||"")+"</td></tr>";}).join("")||"<tr><td class=muted>daemon not running</td></tr>";',
  '});}load();setInterval(load,30000);',
  '</script></body></html>',
].join('\n');

function loopbackOk(req) {
  const host = String((req.headers && req.headers.host) || '').toLowerCase();
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return name === '' || name === '127.0.0.1' || name === 'localhost' || name === '::1';
}

/** The read-only loopback server. Resolves { server, port, url }. GET only; no route changes anything. */
function serveUi(ctx, opts) {
  opts = opts || {};
  const deps = opts.deps || {};
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  const rawTtl =
    opts.snapshotTtlMs != null ? Number(opts.snapshotTtlMs) : Number(cfg(ctx, 'daemon.snapshotTtlMs', SNAPSHOT_TTL_MS));
  const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : SNAPSHOT_TTL_MS;
  const rawIdleMs =
    opts.snapshotIdleMs != null
      ? Number(opts.snapshotIdleMs)
      : Number(cfg(ctx, 'daemon.snapshotIdleMinutes', SNAPSHOT_IDLE_MINUTES)) * 60000;
  const idleMs = Number.isFinite(rawIdleMs) && rawIdleMs > 0 ? rawIdleMs : SNAPSHOT_IDLE_MINUTES * 60000;
  const setInt = opts.setInterval || setInterval;
  const clearInt = opts.clearInterval || clearInterval;

  const cache = {
    usage: { value: null, at: null, inflight: null, error: null },
    pace: { value: null, at: null, inflight: null, error: null },
    state: { value: null, at: null, inflight: null, error: null },
  };
  let closed = false;
  let lastRequestAt = now();
  let refreshing = false;
  let warmTimer = null;
  let refreshTimer = null;

  function ageOf(snap) {
    const ms = Math.floor(now() - snap.at);
    return ms < 0 ? 0 : ms;
  }

  function isFresh(entry) {
    return entry.at !== null && now() - entry.at < ttlMs;
  }

  function isIdle() {
    return now() - lastRequestAt >= idleMs;
  }

  const stateDeps = Object.assign({}, deps, {
    pace: async function () {
      const entry = cache.pace;
      if (entry.at !== null && (isFresh(entry) || refreshing)) return entry.value;
      if (refreshing && entry.error) throw entry.error;
      try {
        const snap = await ensureFresh('pace');
        return snap.value;
      } catch (err) {
        if (entry.at !== null) return entry.value;
        throw err;
      }
    },
  });

  const compute = {
    usage: function () {
      return usageData(ctx, deps);
    },
    pace: async function () {
      const res = await paceData(ctx, deps);
      if (res && res.error) throw new Error(res.error);
      return res;
    },
    state: function () {
      return uiData(ctx, stateDeps);
    },
  };

  function startRefresh(key) {
    const entry = cache[key];
    if (entry.inflight) return entry.inflight;
    let raw;
    try {
      raw = Promise.resolve(compute[key]());
    } catch (err) {
      raw = Promise.reject(err);
    }
    const p = raw.then(
      function (val) {
        entry.value = val;
        entry.at = now();
        entry.error = null;
        entry.inflight = null;
        return { value: entry.value, at: entry.at };
      },
      function (err) {
        entry.error = err;
        entry.inflight = null;
        throw err;
      },
    );
    entry.inflight = p;
    p.catch(function () {
      /* recorded in entry.error; callers awaiting p still observe the rejection */
    });
    return p;
  }

  function ensureFresh(key) {
    const entry = cache[key];
    if (isFresh(entry)) return Promise.resolve({ value: entry.value, at: entry.at });
    return startRefresh(key);
  }

  function readSnapshot(key) {
    const entry = cache[key];
    if (entry.at !== null) {
      if (!isFresh(entry) && !closed) startRefresh(key);
      return Promise.resolve({ value: entry.value, at: entry.at });
    }
    return startRefresh(key);
  }

  async function runCycle(force) {
    if (closed || refreshing) return;
    refreshing = true;
    try {
      for (const key of SNAPSHOT_KEYS) {
        if (closed) return;
        try {
          if (force) await startRefresh(key);
          else await ensureFresh(key);
        } catch {
          /* recorded in cache[key].error */
        }
      }
    } finally {
      refreshing = false;
    }
  }

  const server = http.createServer(function (req, res) {
    if (!loopbackOk(req)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('forbidden');
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET' });
      return res.end('read-only');
    }
    const url = String(req.url || '/').split('?')[0];
    const query = new URLSearchParams(String(req.url || '').split('?')[1] || '');
    if (url === '/v1/usage' || url === '/v1/pace') {
      lastRequestAt = now();
      const send = function (code, type, body, extraHeaders) {
        res.writeHead(code, Object.assign({ 'content-type': type, 'cache-control': 'no-store' }, extraHeaders || {}));
        res.end(body);
      };
      const work =
        url === '/v1/pace'
          ? readSnapshot('pace').then(function (snap) {
              return {
                type: 'application/json',
                body: JSON.stringify(snap.value),
                ageMs: ageOf(snap),
              };
            })
          : query.get('format') === 'xbar'
            ? Promise.all([
                readSnapshot('usage'),
                readSnapshot('pace').catch(function () {
                  return null;
                }),
              ]).then(async function (pair) {
                const usageSnap = pair[0];
                const paceSnap = pair[1];
                const _panel = await import('./usagepanel.js');
                const xbar = _panel.renderXbar(usageSnap.value, paceSnap ? paceSnap.value : {});
                return {
                  type: 'text/plain; charset=utf-8',
                  body: xbar + '\n',
                  ageMs: paceSnap ? Math.max(ageOf(usageSnap), ageOf(paceSnap)) : ageOf(usageSnap),
                };
              })
            : readSnapshot('usage').then(function (snap) {
                return {
                  type: 'application/json',
                  body: JSON.stringify(snap.value),
                  ageMs: ageOf(snap),
                };
              });
      work
        .then(function (r) {
          send(200, r.type, r.body, { 'x-keyflip-snapshot-age-ms': String(r.ageMs) });
        })
        .catch(function () {
          if (!res.headersSent) send(500, 'text/plain', 'failed');
          else res.end();
        });
      return;
    }
    if (url === '/api/state') {
      lastRequestAt = now();
      readSnapshot('state').then(
        function (snap) {
          res.writeHead(200, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-keyflip-snapshot-age-ms': String(ageOf(snap)),
          });
          res.end(JSON.stringify(snap.value));
        },
        function () {
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
            res.end('failed');
          } else {
            res.end();
          }
        },
      );
      return;
    }
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
      });
      return res.end(PAGE);
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  server.on('close', function () {
    closed = true;
    if (warmTimer) {
      clearTimeout(warmTimer);
      warmTimer = null;
    }
    if (refreshTimer) {
      clearInt(refreshTimer);
      refreshTimer = null;
    }
  });

  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(opts.port != null ? opts.port : Number(cfg(ctx, 'daemon.port', 47821)), '127.0.0.1', function () {
      const port = server.address().port;
      if (opts.warm !== false) {
        warmTimer = setTimeout(function () {
          warmTimer = null;
          runCycle(false);
        }, 0);
        if (warmTimer && typeof warmTimer.unref === 'function') warmTimer.unref();
      }
      refreshTimer = setInt(function () {
        if (closed || isIdle()) return;
        return runCycle(true);
      }, ttlMs);
      if (refreshTimer && typeof refreshTimer.unref === 'function') refreshTimer.unref();
      resolve({ server: server, port: port, url: 'http://127.0.0.1:' + port });
    });
  });
}

// ---- the foreground run (what launchd executes) -----------------------------------------------------

/**
 * `keyflip daemon run`. One per config directory. opts: supervisor opts, signal (AbortSignal, tests),
 * port (UI; 0 = any free port; daemon.port 0 = no UI), onReady.
 */
async function run(ctx, opts) {
  opts = opts || {};
  const cur = readState(ctx);
  if (cur && cur.pid && cur.pid !== process.pid && !cur.stopping && daemonAlive(cur, opts))
    return { ok: false, reason: 'already running', pid: cur.pid };
  const sup = createSupervisor(ctx, opts);
  let ui = null;
  const port = opts.port != null ? opts.port : Number(cfg(ctx, 'daemon.port', 47821));
  if (port !== 0 || opts.port === 0) {
    try {
      ui = await serveUi(ctx, { port: port, deps: opts.uiDeps });
    } catch (e) {
      ui = { error: String((e && e.message) || e).slice(0, 200) };
    }
  }
  ledger.append(ctx, { kind: 'daemon.start', tool: 'keyflip', surface: 'daemon', result: 'ok', pid: process.pid });
  await sup.start();
  if (ui && ui.url) sup.setUi({ url: ui.url, port: ui.port });
  if (opts.onReady) opts.onReady({ supervisor: sup, ui: ui });
  await new Promise(function (resolve) {
    const done = function () {
      process.removeListener('SIGTERM', done);
      process.removeListener('SIGINT', done);
      resolve();
    };
    if (!opts.signal) {
      process.on('SIGTERM', done);
      process.on('SIGINT', done);
    } else if (opts.signal.aborted) resolve();
    else opts.signal.addEventListener('abort', done);
  });
  const snap = await sup.stop({ waitMs: opts.stopWaitMs });
  if (ui && ui.server) await new Promise((r) => ui.server.close(() => r()));
  ledger.append(ctx, { kind: 'daemon.stop', tool: 'keyflip', surface: 'daemon', result: 'ok', pid: process.pid });
  const now = readState(ctx);
  if (now && now.pid === process.pid) {
    try {
      fs.rmSync(statePath(ctx), { force: true });
    } catch {
      /* ignore */
    }
  }
  return { ok: true, parts: snap.parts };
}

// ---- launchd: start / stop / status / logs ----------------------------------------------------------

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// launchd's ProcessType for the job that carries the runner (this daemon, or dev.keyflip.runner on its
// own). Every runner job inherits it with its whole process tree, and `taskpolicy` cannot lift a job
// out of it: Standard kept jobs at PRI 20 (utility QoS) and a loaded machine ran their CPU work 24-50
// times slower. So the default is Interactive (PRI 31); config runner.processType may pick another.
const PROCESS_TYPES = { interactive: 'Interactive', standard: 'Standard', background: 'Background' };
const DEFAULT_PROCESS_TYPE = 'interactive';

/** A config value -> its key in PROCESS_TYPES; anything else falls back to the default. */
function normalProcessType(v) {
  const k = String(v == null ? '' : v)
    .trim()
    .toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROCESS_TYPES, k) ? k : DEFAULT_PROCESS_TYPE;
}

/** The ProcessType the runner's launchd job should carry, from config runner.processType. */
function processTypeOf(ctx) {
  return normalProcessType(cfg(ctx, 'runner.processType', DEFAULT_PROCESS_TYPE));
}

/** The ProcessType string written to a plist for a config value (an invalid value -> the default). */
function plistProcessType(v) {
  return PROCESS_TYPES[normalProcessType(v)];
}

/** The ProcessType an installed plist text declares, or null when it declares none. */
function processTypeInPlist(text) {
  const m = /<key>ProcessType<\/key>\s*<string>([^<]*)<\/string>/.exec(String(text || ''));
  return m ? m[1].trim() : null;
}

const RUNNER_JOB_ID_RE = /^j-\d{8}-\d{6}-[0-9a-f]{6}$/;

function groupAlive(pgid) {
  if (!(pgid > 1)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

/**
 * Live runner jobs from <configDir>/runner/jobs/ without importing runner.js (avoids circular deps).
 * Used to guard launchd reloads of dev.keyflip.daemon and dev.keyflip.runner.
 */
function runningRunnerJobs(ctx, opts) {
  opts = opts || {};
  const runnerDir = path.join(ctx.configDir, 'runner');
  const jobsDir = path.join(runnerDir, 'jobs');
  let files;
  try {
    files = fs.readdirSync(jobsDir);
  } catch {
    return [];
  }
  const out = [];
  files.forEach(function (f) {
    const m = /^(j-[0-9a-f-]+)\.json$/.exec(f);
    if (!m || !RUNNER_JOB_ID_RE.test(m[1])) return;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(jobsDir, f), 'utf8'));
    } catch {
      return;
    }
    if (!rec || typeof rec !== 'object' || rec.id !== m[1]) return;
    if (rec.state === 'running') {
      const isUp =
        typeof opts.alive === 'function'
          ? opts.alive(rec)
          : (rec.pid > 0 && pidAlive(rec.pid)) || (rec.pgid > 1 && groupAlive(rec.pgid));
      if (isUp) out.push(rec);
    } else if (rec.state === 'queued') {
      if (fs.existsSync(path.join(runnerDir, 'queue', rec.id + '.json'))) out.push(rec);
    }
  });
  out.sort(function (a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

/** One-line summary of a running runner job for refusal messages. */
function formatRunningJob(j) {
  return (
    j.id + '  ' + j.state + '  ' + (j.owner || '-') + (j.label ? ' [' + j.label + ']' : '') + '  pid=' + (j.pid || '-')
  );
}

/** Standard refusal result when reloading launchd while runner jobs are active. */
function runningJobsRefusal(label, jobs) {
  return {
    ok: false,
    reason: 'running-jobs',
    detail:
      jobs.length +
      ' runner job(s) are currently running; reloading ' +
      label +
      ' can drop running jobs. Wait for them to finish or re-run with --force:\n' +
      jobs
        .map(function (j) {
          return '  ' + formatRunningJob(j);
        })
        .join('\n'),
    jobs: jobs.map(function (j) {
      return {
        id: j.id,
        state: j.state,
        owner: j.owner || null,
        label: j.label || null,
        pid: j.pid || null,
        pgid: j.pgid || null,
      };
    }),
  };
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
    '    <key>KeepAlive</key><true/>\n' +
    '    <key>ThrottleInterval</key><integer>30</integer>\n' +
    '    <key>ExitTimeOut</key><integer>30</integer>\n' +
    // keyflipd stops its own parts cleanly on SIGTERM; AbandonProcessGroup keeps launchd from reaping
    // detached runner jobs when the daemon itself restarts or reloads.
    '    <key>AbandonProcessGroup</key><true/>\n' +
    // The runner is one of this daemon's parts: its jobs inherit this class (see PROCESS_TYPES).
    '    <key>ProcessType</key><string>' +
    plistProcessType(opts.processType) +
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

function loaded(label, runner) {
  const r = runner('launchctl', ['list', label]);
  return !!r && r.code === 0 && String(r.stdout || '').indexOf(label) !== -1;
}

/**
 * Install and load dev.keyflip.daemon; fold the separate jobs into it. opts: run, platform, fs, execPath,
 * script (selfbin), home.
 */
function start(ctx, opts) {
  opts = opts || {};
  if ((opts.platform || ctx.platform || process.platform) !== 'darwin')
    return {
      ok: false,
      reason: 'unsupported',
      detail: 'launchd is macOS-only: run `keyflip daemon run` under your service manager',
    };
  const runner = opts.run || execRun;
  const home = ctx.home || os.homedir();
  const self = selfbin.resolveSelf({
    run: opts.run,
    fs: opts.fs,
    execPath: opts.execPath,
    fallbackScript: opts.script,
  });
  const c = selfbin.argvFor(self, ['daemon', 'run']);
  const bad = selfbin.problems(c, { fs: opts.fs });
  if (bad.length) return { ok: false, reason: 'unrunnable', detail: bad.join('; ') };

  // Fold: every legacy job of a part the daemon runs (and conv-index when it was scheduled) is
  // remembered, so `daemon stop` can load exactly those again. The order keeps the machine covered at
  // every step: the record and the plist are written first, the daemon is loaded and seen loaded, and
  // only then are the old jobs unloaded (-w). A failure before that point changes no old job.
  const prev = readRecord(ctx);
  const folded = ((prev && prev.folded) || []).slice();
  const extra = ((prev && prev.extraParts) || []).slice();
  const want = partNames(ctx);
  if (!opts.force && (want.indexOf('runner') !== -1 || fs.existsSync(plistPath(home)))) {
    const liveJobs = runningRunnerJobs(ctx, opts);
    if (liveJobs.length) return runningJobsRefusal(LABEL, liveJobs);
  }
  const toUnload = [];
  Object.keys(PARTS).forEach(function (name) {
    const part = PARTS[name];
    part.legacy.forEach(function (label) {
      const plist = legacyPlist(home, label);
      if (!fs.existsSync(plist)) return;
      const isLoaded = loaded(label, runner);
      if (part.optional && want.indexOf(name) === -1) {
        if (!isLoaded) return;
        extra.push(name);
      } else if (want.indexOf(name) === -1) return;
      if (
        !folded.some(function (f) {
          return f.label === label;
        })
      )
        folded.push({ label: label, plist: plist, wasLoaded: isLoaded });
      if (isLoaded) toUnload.push(plist);
    });
  });
  const p = plistPath(home);
  const defaultDir = path.join(home, '.config', 'keyflip');
  // A re-start (doctor suggests one for a dead or doubled daemon) has a plist and a record already, and
  // the old jobs are folded: a failure must put that daemon back, or give the old jobs back.
  let prevPlist = null;
  try {
    prevPlist = fs.readFileSync(p, 'utf8');
  } catch {
    prevPlist = null;
  }
  const undoFiles = function () {
    try {
      if (prevPlist !== null) fs.writeFileSync(p, prevPlist);
      else fs.rmSync(p, { force: true });
      if (prev) atomicWrite(recordPath(ctx), JSON.stringify(prev, null, 2) + '\n', 0o600);
      else fs.rmSync(recordPath(ctx), { force: true });
    } catch {
      /* best effort */
    }
  };
  // After a failure: the previous daemon loaded again, else every job a previous start folded loaded
  // again (as `stop` does). Returns what the machine is left with.
  const recover = function () {
    if (prevPlist !== null) {
      const back = runner('launchctl', ['load', '-w', p]);
      if ((!back || back.code === 0) && loaded(LABEL, runner)) return 'the previous daemon was loaded again';
      runner('launchctl', ['unload', '-w', p]);
      try {
        fs.rmSync(p, { force: true });
      } catch {
        /* ignore */
      }
    }
    const restored = [];
    ((prev && prev.folded) || []).forEach(function (f) {
      if (!f.wasLoaded || !fs.existsSync(f.plist)) return;
      runner('launchctl', ['load', '-w', f.plist]);
      restored.push(f.label);
    });
    if (prev) {
      try {
        fs.rmSync(recordPath(ctx), { force: true });
      } catch {
        /* ignore */
      }
    }
    return restored.length
      ? 'the separate jobs were loaded again: ' + restored.join(', ')
      : 'the separate jobs were left as they were';
  };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.mkdirSync(path.dirname(serviceLog(home)), { recursive: true });
    atomicWrite(
      recordPath(ctx),
      JSON.stringify(
        {
          installedAt: new Date().toISOString(),
          label: LABEL,
          folded: folded,
          extraParts: extra.filter(function (x, i, a) {
            return a.indexOf(x) === i;
          }),
        },
        null,
        2,
      ) + '\n',
      0o600,
    );
    fs.writeFileSync(
      p,
      buildPlist(c, {
        home: home,
        configDir: ctx.configDir !== defaultDir ? ctx.configDir : null,
        processType: processTypeOf(ctx),
      }),
    );
  } catch (e) {
    undoFiles();
    return { ok: false, reason: 'write-failed', detail: e.message + '; nothing was changed in launchd' };
  }
  runner('launchctl', ['unload', p]);
  const r = runner('launchctl', ['load', '-w', p]);
  if ((r && r.code !== 0) || !loaded(LABEL, runner)) {
    runner('launchctl', ['unload', '-w', p]);
    undoFiles();
    const left = recover();
    return {
      ok: false,
      reason: 'load-failed',
      detail: 'launchd did not take ' + LABEL + ((r && r.stderr && ': ' + String(r.stderr).trim()) || '') + '; ' + left,
    };
  }
  toUnload.forEach(function (plist) {
    runner('launchctl', ['unload', '-w', plist]);
  });
  return {
    ok: true,
    path: p,
    label: LABEL,
    log: serviceLog(home),
    folded: folded.map(function (f) {
      return f.label;
    }),
    autoswitch: fs.existsSync(legacyPlist(home, AUTOSWITCH_LABEL)) ? 'left alone' : 'not installed',
  };
}

/** Unload and remove dev.keyflip.daemon, then load again exactly the jobs `start` folded. */
function stop(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || execRun;
  const home = ctx.home || os.homedir();
  const p = plistPath(home);
  const existed = fs.existsSync(p);
  if (existed) runner('launchctl', ['unload', '-w', p]);
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* ignore */
  }
  const rec = readRecord(ctx) || {};
  const restored = [];
  (rec.folded || []).forEach(function (f) {
    if (!f.wasLoaded || !fs.existsSync(f.plist)) return;
    runner('launchctl', ['load', '-w', f.plist]);
    restored.push(f.label);
  });
  try {
    fs.rmSync(recordPath(ctx), { force: true });
  } catch {
    /* ignore */
  }
  return { ok: true, path: p, existed: existed, restored: restored };
}

// Why the last run of a periodic part failed ("exit 1", "signal SIGTERM", the start error), or null. A service part
// has no runs: one that exits is restarted, and its state says so.
function lastRunFailure(kind, s) {
  const e = kind === 'periodic' && s ? s.lastExit : null;
  if (!e) return null;
  if (e.error) return 'did not start: ' + e.error;
  if (e.signal) return 'signal ' + e.signal;
  return e.code ? 'exit ' + e.code : null;
}

/** Everything `keyflip daemon status` and `doctor` show. */
function status(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || execRun;
  const home = ctx.home || os.homedir();
  const darwin = (opts.platform || ctx.platform || process.platform) === 'darwin';
  const st = readState(ctx);
  const alive = daemonAlive(st, opts);
  const rec = readRecord(ctx);
  const names = partNames(ctx);
  const parts = names.map(function (n) {
    const s = alive && st.parts && st.parts[n] ? st.parts[n] : null;
    const pidOk = s && s.pid ? pidAlive(s.pid) : false;
    return {
      name: n,
      kind: PARTS[n].kind,
      does: PARTS[n].does,
      state: !alive ? 'down' : s ? (s.state === 'running' && !pidOk ? 'gone' : s.state) : 'unknown',
      pid: pidOk ? s.pid : null,
      restarts: s ? s.restarts : 0,
      lastRunAt: s ? s.lastRunAt : null,
      nextRunAt: s ? s.nextRunAt : null,
      lastExit: s ? s.lastExit : null,
      failed: lastRunFailure(PARTS[n].kind, s),
    };
  });
  // A legacy job still loaded next to a live daemon runs the same work twice.
  const doubled = [];
  if (darwin && alive)
    names.forEach(function (n) {
      PARTS[n].legacy.forEach(function (label) {
        if (loaded(label, runner)) doubled.push(label);
      });
    });
  return {
    label: LABEL,
    installed: darwin ? fs.existsSync(plistPath(home)) : null,
    loaded: darwin ? loaded(LABEL, runner) : null,
    alive: alive,
    pid: alive ? st.pid : null,
    startedAt: alive ? st.startedAt : null,
    ui: alive && st.ui ? st.ui : null,
    parts: parts,
    allRunning:
      alive &&
      parts.every(function (p) {
        return p.kind === 'service' ? p.state === 'running' : p.state === 'running' || p.state === 'waiting';
      }),
    folded: rec ? (rec.folded || []).map((f) => f.label) : [],
    doubled: doubled,
    autoswitch: darwin ? (loaded(AUTOSWITCH_LABEL, runner) ? 'loaded (left alone)' : 'not loaded') : null,
    notices: needshuman.list(ctx).length,
    log: serviceLog(home),
  };
}

function tail(file, n) {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      const lines = buf.toString('utf8').split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      return lines.slice(-n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The last n lines of a part's log, or of the daemon's own log (part omitted). */
function logs(ctx, part, n) {
  const file = part ? partLog(ctx, part) : serviceLog(ctx.home);
  if (part && !PARTS[part]) return { ok: false, reason: 'unknown part (' + Object.keys(PARTS).join(', ') + ')' };
  const lines = tail(file, n || 50);
  return lines === null ? { ok: false, reason: 'no log yet', file: file } : { ok: true, file: file, lines: lines };
}

export {
  LABEL,
  PARTS,
  STATE_FILE,
  partNames,
  readEvery,
  createSupervisor,
  uiData,
  usageData,
  paceData,
  noticesOf,
  serveUi,
  loopbackOk,
  run,
  buildPlist,
  PROCESS_TYPES,
  DEFAULT_PROCESS_TYPE,
  processTypeOf,
  plistProcessType,
  processTypeInPlist,
  runningRunnerJobs,
  formatRunningJob,
  runningJobsRefusal,
  start,
  stop,
  status,
  logs,
  readState,
  readRecord,
  foldedReason,
  plistPath,
  statePath,
  partLog,
};
