// Antigravity (`agy`) usage & credits reader.
// Runs `agy -p /usage --output-format json` and `/credits` via an injected runner
// (60s timeout), normalizes quota groups (Gemini Models; Claude and GPT models) and
// windows (5h, weekly) into { used, left, resetsAt }, and writes lastUsage (never secrets)
// into the active capture's meta.json.
import { run as execRun } from './exec.js';
import { activeSlug, liveSlug, writeLastUsage } from './antigravity.js';

const AGY_TIMEOUT_MS = 60000;

function defaultRunner(cmd, args, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || AGY_TIMEOUT_MS;
  return execRun(cmd, args || [], undefined, { timeoutMs: timeoutMs });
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

async function readUsage(ctx, opts) {
  opts = opts || {};
  const runner = typeof opts.runner === 'function' ? opts.runner : defaultRunner;
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : AGY_TIMEOUT_MS;
  const nowMs = typeof opts.now === 'function' ? opts.now() : Date.now();
  const readAt = new Date(nowMs).toISOString();

  let usageRes;
  try {
    usageRes = await runner('agy', ['-p', '/usage', '--output-format', 'json'], { timeoutMs: timeoutMs });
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
    return { status: 'unknown', readAt: readAt, credits: null, groups: {}, windows: [], reason: why };
  }

  const parsed = parseUsageJson(usageRes.stdout);
  if (parsed.status !== 'ok') {
    return {
      status: 'unknown',
      readAt: readAt,
      credits: null,
      groups: {},
      windows: [],
      reason: 'agy answered, but not with a usage table keyflip can read',
    };
  }

  let credits = null;
  if (opts.includeCredits !== false) {
    let credRes;
    try {
      credRes = await runner('agy', ['-p', '/credits', '--output-format', 'json'], { timeoutMs: timeoutMs });
    } catch (e) {
      credRes = null;
    }
    if (credRes && credRes.code === 0 && credRes.stdout) {
      credits = parseCreditsJson(credRes.stdout);
    }
  }

  if (opts.writeMeta !== false && ctx && ctx.configDir) {
    // The reading belongs to whoever is signed in NOW (keychain e-mail), not to what active.json last said.
    const targetSlug = opts.slug || (await liveSlug(ctx, opts));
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

export { AGY_TIMEOUT_MS, normalizePoolName, parseUsageJson, parseCreditsJson, poolStats, readUsage };
