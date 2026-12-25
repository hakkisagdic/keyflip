// Antigravity (`agy`) usage & credits reader.
// Runs `agy -p /usage --output-format json` and `/credits` via an injected runner
// (60s timeout), normalizes quota groups (Gemini Models; Claude and GPT models) and
// windows (5h, weekly) into { used, left, resetsAt }, and writes lastUsage (never secrets)
// into the active capture's meta.json.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { withUserBin } from './exec.js';
import { liveAccount, writeLastUsage } from './antigravity.js';
import * as loginhold from './loginhold.js';

const AGY_TIMEOUT_MS = 60000;

// agy's print mode tries a silent login for a few seconds; when that fails and the process has a controlling
// terminal it opens an interactive browser OAuth on the owner's screen (5 Dec 2026, several times). A reading must
// therefore never give agy a controlling terminal: the child starts in its own session (detached => setsid on POSIX)
// with stdin closed. A detached child is not reaped with us, so the timeout ends the whole process group.
// Since 1.5.26 agy starts `open <sign-in page>` even without a terminal, so the first `open` on its PATH is one that
// refuses. No refusing `open`, no reading: a slow Keychain is enough to make the silent login fail.
const OPENERS = ['open', 'xdg-open'];
function refusingOpeners() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-no-open-'));
  OPENERS.forEach(function (name) {
    fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho "a keyflip reading opens no page" >&2\nexit 1\n', {
      mode: 0o755,
    });
  });
  return dir;
}

function removeOpeners(dir) {
  try {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a few bytes in the temp folder */
  }
}

// The same for a reading that waits for its tool: `start` gets the environment with the refusing `open` first.
function withoutOpeners(start) {
  const env = Object.assign({}, process.env);
  if (process.platform === 'win32') return start(env);
  const shims = refusingOpeners();
  try {
    env.PATH = shims + path.delimiter + (env.PATH || '');
    return start(env);
  } finally {
    removeOpeners(shims);
  }
}

const KILL_GRACE_MS = 1500;
const REAP_WAIT_MS = 1000;
// A caller with a time budget gets its answer, and no process left behind, before the budget ends: the request to end
// and the forced end both fit into it.
const BUDGET_GRACE_MS = 500;
// /credits is the lesser half: it must be gone early enough that the /usage answer still arrives in time.
const CREDITS_RESERVE_MS = 500;
const MAX_OUT = 16 * 1024 * 1024;

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function killGroup(pid, sig) {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, sig);
  } catch (e) {
    /* already gone */
  }
}

// The one place that starts agy, whoever asks. `start` can stand in for the start of the process (a test does that);
// what keeps agy from opening something is made here and handed to it: the PATH with the refusing `open` first, and a
// session of its own. A `start` that does not take both from its options is not one for agy.
async function startAgy(start, args, opts) {
  const posix = process.platform !== 'win32';
  let shims = null;
  try {
    const env = Object.assign({}, withUserBin(undefined) || process.env);
    if (posix) {
      shims = refusingOpeners();
      env.PATH = shims + path.delimiter + (env.PATH || '');
    }
    return await start('agy', args, Object.assign({}, opts, { env: env, detached: posix }));
  } finally {
    removeOpeners(shims);
  }
}

function defaultRunner(cmd, args, opts) {
  const timeoutMs = opts.timeoutMs || AGY_TIMEOUT_MS;
  const graceMs = opts.graceMs || KILL_GRACE_MS;
  return new Promise(function (resolve) {
    let child;
    const posix = process.platform !== 'win32';
    try {
      child = spawn(cmd, args, {
        detached: opts.detached,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: opts.env,
      });
    } catch (e) {
      resolve({ code: 1, stdout: '', stderr: '', error: e, timedOut: false });
      return;
    }
    let out = '';
    let err = '';
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    // No timer here is unref'ed: once the child is gone it can be all that keeps the process up until we answer.
    let grace = null;
    let drained = null;
    const cap = function (cur, chunk) {
      return cur.length < MAX_OUT ? cur + chunk : cur;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', function (d) {
      out = cap(out, d);
    });
    child.stderr.on('data', function (d) {
      err = cap(err, d);
    });
    const finish = function (code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(drained);
      // nothing may outlive the reading: a grandchild left in the group is ended too
      const result = {
        code: typeof code === 'number' ? code : 1,
        stdout: out,
        stderr: err,
        error: spawnError,
        timedOut: timedOut,
      };
      const done = () => resolve(result);
      if (!posix || !child.pid) return done();
      killGroup(child.pid, 'SIGKILL');
      // answer only once the group is really gone (a killed child stays a zombie until it is reaped)
      const until = Date.now() + Math.min(REAP_WAIT_MS, graceMs);
      const poll = function () {
        if (!groupAlive(child.pid) || Date.now() >= until) return done();
        setTimeout(poll, 20);
      };
      poll();
    };
    const timer = setTimeout(function () {
      timedOut = true;
      if (!child.pid) return finish(1);
      killGroup(child.pid, 'SIGTERM');
      grace = setTimeout(function () {
        finish(1);
      }, graceMs);
    }, timeoutMs);
    child.on('error', function (e) {
      spawnError = e;
      finish(1);
    });
    // 'close' fires once the output pipes are drained; a grandchild that keeps a pipe open must not hold us
    child.on('close', function (code) {
      finish(code);
    });
    child.on('exit', function (code) {
      if (settled) return;
      clearTimeout(timer); // it answered in time; only its output may still be on the way
      drained = setTimeout(function () {
        finish(code);
      }, 300);
    });
  });
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function normalizePoolName(name) {
  if (typeof name !== 'string') return 'gemini';
  const s = name.trim().toLowerCase();
  if (!s) return 'gemini';
  if (s.indexOf('gemini') !== -1) return 'gemini';
  if (s.indexOf('claude') !== -1 || s.indexOf('gpt') !== -1 || s === '3p' || s === 'claude_gpt') return 'claude_gpt';
  const slug = s.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug || 'gemini';
}

function normalizeWindowKey(bucket) {
  if (!isObj(bucket)) return null;
  if (typeof bucket.window === 'string') {
    const w = bucket.window.trim().toLowerCase();
    if (w === '5h' || w === 'weekly') return w;
  }
  const probe = [bucket.id, bucket.name]
    .filter(function (v) {
      return typeof v === 'string';
    })
    .join(' ')
    .toLowerCase();
  if (probe.indexOf('5h') !== -1 || probe.indexOf('five hour') !== -1 || probe.indexOf('five-hour') !== -1) {
    return '5h';
  }
  if (probe.indexOf('weekly') !== -1) return 'weekly';
  return null;
}

function parseIsoTime(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch (e) {
    return null;
  }
}

function parseUsageJson(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (e) {
      return { status: 'unknown', groups: {}, windows: [] };
    }
  }
  if (!isObj(obj)) return { status: 'unknown', groups: {}, windows: [] };
  if (obj.status !== undefined && String(obj.status).toUpperCase() !== 'SUCCESS') {
    return { status: 'unknown', groups: {}, windows: [] };
  }

  const rawGroups =
    isObj(obj.command) && isObj(obj.command.data) && Array.isArray(obj.command.data.groups)
      ? obj.command.data.groups
      : Array.isArray(obj.groups)
        ? obj.groups
        : null;
  if (!rawGroups || !rawGroups.length) {
    return { status: 'unknown', groups: {}, windows: [] };
  }

  const groups = {};
  const windows = [];

  for (let i = 0; i < rawGroups.length; i++) {
    const g = rawGroups[i];
    if (!isObj(g) || !Array.isArray(g.buckets)) continue;
    const groupKey = normalizePoolName(g.name);
    if (!groups[groupKey]) {
      groups[groupKey] = {
        name: typeof g.name === 'string' && g.name.trim() ? g.name.trim() : groupKey,
        windows: {},
      };
    }

    for (let j = 0; j < g.buckets.length; j++) {
      const b = g.buckets[j];
      const winKey = normalizeWindowKey(b);
      if (!winKey) continue;
      if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;

      const frac = Math.max(0, Math.min(1, b.remaining_fraction));
      const left = Number((frac * 100).toFixed(2));
      const used = Number(((1 - frac) * 100).toFixed(2));
      const disabled = !!b.disabled;
      const resetsAt = parseIsoTime(b.reset_time || b.resetsAt || b.resetTime);

      groups[groupKey].windows[winKey] = {
        used: used,
        left: left,
        resetsAt: resetsAt,
        disabled: disabled,
      };
      windows.push({
        name: groupKey + ':' + winKey,
        group: groupKey,
        window: winKey,
        usedPct: used,
        leftPct: left,
        resetsAt: resetsAt,
        disabled: disabled,
      });
    }
  }

  if (!windows.length) return { status: 'unknown', groups: {}, windows: [] };
  return { status: 'ok', groups: groups, windows: windows };
}

function parseCreditsJson(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : null;
  }
  let obj = raw;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
    try {
      obj = JSON.parse(trimmed);
    } catch (e) {
      return null;
    }
  }
  if (!isObj(obj)) return null;
  const val =
    isObj(obj.command) && isObj(obj.command.data) && obj.command.data.remaining_credits !== undefined
      ? obj.command.data.remaining_credits
      : obj.remaining_credits !== undefined
        ? obj.remaining_credits
        : obj.credits;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.trunc(val);
}

// Summarize the active constraint of a quota pool (highest utilization among enabled windows).
function poolStats(usageObj, poolKey) {
  const key = normalizePoolName(poolKey);
  const g = usageObj && isObj(usageObj.groups) ? usageObj.groups[key] : null;
  const wins = g && isObj(g.windows) ? g.windows : null;
  if (!wins) return { used: null, left: null, resetsAt: null };

  let maxUsed = null;
  let maxReset = null;
  let earliestReset = null;
  let earliestMs = null;

  const keys = Object.keys(wins);
  for (let i = 0; i < keys.length; i++) {
    const w = wins[keys[i]];
    if (!isObj(w) || w.disabled) continue;
    if (typeof w.used !== 'number' || !Number.isFinite(w.used)) continue;
    if (maxUsed === null || w.used > maxUsed) {
      maxUsed = w.used;
      maxReset = typeof w.resetsAt === 'string' ? w.resetsAt : null;
    }
    if (typeof w.resetsAt === 'string') {
      const ms = Date.parse(w.resetsAt);
      if (Number.isFinite(ms) && (earliestMs === null || ms < earliestMs)) {
        earliestMs = ms;
        earliestReset = w.resetsAt;
      }
    }
  }

  if (maxUsed === null) return { used: null, left: null, resetsAt: null };
  return {
    used: maxUsed,
    left: Number((100 - maxUsed).toFixed(2)),
    resetsAt: maxReset || earliestReset,
  };
}

// Did agy itself refuse the saved login, or was there just no answer? A timeout, a start that failed, an output keyflip
// cannot read and a network or server fault are no verdict. agy's wording is not fixed, so an exit of its own for any
// other reason counts as a refusal: a dead login must not be written into the live place again on every check.
const AUTH_TEXT =
  /unauth|\b40[13]\b|invalid_grant|revoked|expired|\blog(ged)?[- ]?(in|out)\b|\bsign(ed)?[- ]?(in|out)\b|authenticat|credential/i;
function isLoginRefusal(res) {
  if (!loginhold.answered(res)) return false;
  const text = String(res.stderr || '') + '\n' + String(res.stdout || '');
  if (res.code === 0) {
    // an answer that is no usage table: a refusal only when it is an error that speaks of the login
    try {
      const j = JSON.parse(res.stdout);
      return isObj(j) && j.status !== undefined && String(j.status).toUpperCase() !== 'SUCCESS' && AUTH_TEXT.test(text);
    } catch {
      return false;
    }
  }
  return AUTH_TEXT.test(text) || !loginhold.NO_VERDICT_TEXT.test(text);
}

// -> { status: 'ok' | 'unknown', readAt, credits, groups, windows, reason?, refused? }. refused: true only when agy
// itself turned the login away. opts.confirmRefusal: after a switch, one refusal is asked about again a little later:
// a Keychain that answers slowly makes agy refuse a good login, and a refusal holds it back for a day.
const REFUSAL_WAIT_MS = 10 * 1000;
async function readUsage(ctx, opts) {
  const first = await readOnce(ctx, opts);
  if (!opts || !opts.confirmRefusal || first.refused !== true) return first;
  const waitMs = process.env.KEYFLIP_TEST_OFFLINE === '1' ? 0 : REFUSAL_WAIT_MS;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return readOnce(ctx, opts);
}

async function readOnce(ctx, opts) {
  opts = opts || {};
  const runner = typeof opts.runner === 'function' ? opts.runner : defaultRunner;
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : AGY_TIMEOUT_MS;
  const remaining = typeof opts.remaining === 'function' ? opts.remaining : null;
  const nowMs = typeof opts.now === 'function' ? opts.now() : Date.now();
  const readAt = new Date(nowMs).toISOString();

  if (typeof opts.runner !== 'function' && process.env.KEYFLIP_TEST_OFFLINE === '1') {
    return {
      status: 'unknown',
      readAt: readAt,
      credits: null,
      groups: {},
      windows: [],
      reason: 'agy is offline (test)',
    };
  }

  // -> the options of one call, or null when there is no time left for it
  const callOpts = function (reserveMs) {
    if (!remaining) return { timeoutMs: timeoutMs };
    const rem = remaining();
    const graceMs = Math.min(BUDGET_GRACE_MS, Math.ceil(rem / 10));
    const ms = Math.min(timeoutMs, rem - graceMs - reserveMs);
    return ms > 0 ? { timeoutMs: ms, graceMs: graceMs } : null;
  };

  const usageOpts = callOpts(0);
  if (!usageOpts) {
    return {
      status: 'unknown',
      readAt: readAt,
      credits: null,
      groups: {},
      windows: [],
      reason: 'agy did not answer in time',
    };
  }

  let usageRes;
  try {
    usageRes = await startAgy(runner, ['-p', '/usage', '--output-format', 'json'], usageOpts);
  } catch (e) {
    usageRes = null;
  }

  if (!usageRes || usageRes.code !== 0 || !usageRes.stdout) {
    // why, so the agent's note says more than "no reading" (no command output beyond a short stderr head)
    const why = !usageRes
      ? 'agy could not be started'
      : usageRes.timedOut
        ? 'agy did not answer within ' + Math.round(timeoutMs / 1000) + 's'
        : 'agy exited ' + usageRes.code + (usageRes.stderr ? ': ' + String(usageRes.stderr).trim().slice(0, 100) : '');
    const out = { status: 'unknown', readAt: readAt, credits: null, groups: {}, windows: [], reason: why };
    return isLoginRefusal(usageRes) ? Object.assign(out, { refused: true }) : out;
  }

  const parsed = parseUsageJson(usageRes.stdout);
  if (parsed.status !== 'ok') {
    const out = {
      status: 'unknown',
      readAt: readAt,
      credits: null,
      groups: {},
      windows: [],
      reason: 'agy answered, but not with a usage table keyflip can read',
    };
    return isLoginRefusal(usageRes) ? Object.assign(out, { refused: true }) : out;
  }

  let credits = null;
  if (opts.includeCredits !== false) {
    const creditsOpts = callOpts(CREDITS_RESERVE_MS);
    if (creditsOpts) {
      let credRes;
      try {
        credRes = await startAgy(runner, ['-p', '/credits', '--output-format', 'json'], creditsOpts);
      } catch (e) {
        credRes = null;
      }
      if (credRes && credRes.code === 0 && credRes.stdout) {
        credits = parseCreditsJson(credRes.stdout);
      }
    }
  }

  if (opts.writeMeta !== false && ctx && ctx.configDir) {
    // The reading belongs to whoever is signed in NOW (keychain e-mail), not to what active.json last said.
    // When the keychain gives no answer nobody is known to be, and the reading is stored for nobody.
    const live = opts.slug ? null : await liveAccount(ctx, opts);
    const targetSlug = opts.slug || (live.unanswered ? null : live.slug);
    if (targetSlug) {
      writeLastUsage(ctx, targetSlug, {
        readAt: readAt,
        credits: credits,
        groups: parsed.groups,
      });
    }
  }

  return {
    status: 'ok',
    readAt: readAt,
    credits: credits,
    groups: parsed.groups,
    windows: parsed.windows,
  };
}

export {
  AGY_TIMEOUT_MS,
  normalizePoolName,
  parseUsageJson,
  parseCreditsJson,
  poolStats,
  readUsage,
  withoutOpeners,
  killGroup,
};
