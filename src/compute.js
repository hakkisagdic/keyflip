// Compute as a quota group (FAB-4834, FAB-5082): Kaggle GPU/TPU hours, Colab units and this Mac's own GPU and Neural
// Engine, in the same row shape as every other pool. pools.js turns the row fields built here into rows.
//
//   mac-gpu  one ioreg reading a minute (no sudo), taken by keyflipd's `compute` part (`keyflip pools sample`):
//            compute/mac-gpu-minutes.json holds the last hours by the minute, compute/mac-gpu.jsonl one line per hour.
//   mac-ane  macOS shows the Neural Engine's load to root only, so the programs that use it write their busy time:
//            compute/mac-ane.jsonl, one line {ts, source, busySec} per busy minute (busySec <= 60), opened, appended and
//            closed each time. An idle minute has no line. Two lines of one minute (two programs) are added up.
//   colab    pools.colabCommand (one JSON line per account) or `keyflip pools record --source colab`.
//
// Both .jsonl files are renamed to <file>.<YYYY-MM> when a new month begins; keyflip never truncates them.
//
// Idle: this Mac's GPU or Neural Engine below pools.localIdlePct on average over pools.localIdleMinutes. It is one line
// in the report and one compute.idle ledger event per streak, never a system notification. Minutes in which the Mac slept
// have no sample, so they neither start nor end a streak.
import fs from 'fs';
import path from 'path';
import * as _config from './config.js';
import * as _exec from './exec.js';
import * as _ledger from './ledger.js';
import * as _lock from './lock.js';
import { atomicWrite } from './fsutil.js';

const SOURCES = ['kaggle', 'colab', 'mac-gpu', 'mac-ane'];
const IOREG = '/usr/sbin/ioreg'; // a launchd job's PATH may lack /usr/sbin
const IOREG_ARGS = ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'];
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const KEEP_MS = 3 * HOUR_MS; // longer than the longest idle window (config: 120 minutes) and the hour a row covers
const STALE_AFTER_S = 10 * 60; // the sampler writes every minute: ten without a sample means it stopped
const COVERAGE = 2 / 3; // share of the window's minutes that must have a sample before idle is judged
const TAIL_BYTES = 256 * 1024;
const LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const dir = (ctx) => path.join(ctx.configDir, 'compute');
const minutesFile = (ctx) => path.join(dir(ctx), 'mac-gpu-minutes.json');
const hoursFile = (ctx) => path.join(dir(ctx), 'mac-gpu.jsonl');
const aneFile = (ctx) => path.join(dir(ctx), 'mac-ane.jsonl');
const idleFile = (ctx) => path.join(dir(ctx), 'idle.json');
const isCompute = (p) => !!p && SOURCES.indexOf(p.source) !== -1;
const inOrder = (rows) =>
  [].concat.apply(
    [],
    SOURCES.map((s) => rows.filter((p) => p.source === s)),
  );
const onMac = (ctx, deps) => ((deps && deps.platform) || (ctx && ctx.platform) || process.platform) === 'darwin';
const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);
const round1 = (n) => Math.round(n * 10) / 10;
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function cfg(ctx, key, def) {
  try {
    const v = _config.get(ctx, key);
    return typeof v === 'number' ? v : def;
  } catch {
    return def;
  }
}
function readJson(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch {
    return null;
  }
}
function writeJson(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify(doc) + '\n', 0o600);
}

// ---- month files --------------------------------------------------------------------------------------

function firstLineMonth(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const ms = Date.parse(JSON.parse(buf.toString('utf8', 0, n).split('\n')[0]).ts);
    if (Number.isFinite(ms)) return monthOf(ms);
  } catch {
    /* no readable first line: the file's own time decides */
  } finally {
    fs.closeSync(fd);
  }
  return monthOf(fs.statSync(file).mtimeMs);
}

/**
 * Renames a file that began in an earlier month to <file>.<YYYY-MM>. A writer that has it open keeps writing into the
 * renamed file, so no line is lost. The new name is made with a hard link, which never replaces a file: when two
 * keyflip processes rotate at once, the second one cannot overwrite the finished month with the new month's file.
 */
function rotateMonth(file, nowMs) {
  try {
    const month = firstLineMonth(file);
    if (month >= monthOf(nowMs)) return null;
    const target = file + '.' + month;
    try {
      fs.linkSync(file, target);
    } catch (e) {
      // an earlier rotation that stopped half-way left both names on one file: only the old name is still to go
      if (e.code !== 'EEXIST' || fs.statSync(file).ino !== fs.statSync(target).ino) return null;
    }
    fs.unlinkSync(file);
    return target;
  } catch {
    return null;
  }
}

function readTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const from = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - from);
    const n = fs.readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8', 0, n).split('\n');
    return from ? lines.slice(1) : lines; // the first line of a cut read is half a line
  } finally {
    fs.closeSync(fd);
  }
}

// ---- mac-gpu -----------------------------------------------------------------------------------------

/** The busiest accelerator's "Device Utilization %" in an ioreg dump, or null when it names none. */
function parseUtilization(text) {
  const all = Array.from(String(text || '').matchAll(/"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)/g), (m) =>
    Number(m[1]),
  );
  return all.length ? Math.min(100, Math.max.apply(null, all)) : null;
}

function readUtilization(deps) {
  const run = deps && deps.run;
  if (!run && process.env.KEYFLIP_TEST_OFFLINE === '1') return null;
  try {
    const r = (run || _exec.run)(IOREG, IOREG_ARGS, undefined, { timeoutMs: 10000 });
    return r && r.code === 0 ? parseUtilization(r.stdout) : null;
  } catch {
    return null;
  }
}

/** The minute samples [{ ms, pct }] (pct null: the Mac was awake, but ioreg gave no figure), or null when none exist. */
function gpuSamples(ctx) {
  const d = readJson(minutesFile(ctx));
  if (!d || !Array.isArray(d.samples)) return null;
  return d.samples
    .map((s) => ({ ms: Date.parse(s && s.ts), pct: s && typeof s.pct === 'number' ? s.pct : null }))
    .filter((s) => Number.isFinite(s.ms))
    .sort((a, b) => a.ms - b.ms);
}

// One line per finished hour that has a figure and no line yet.
function hourLines(samples, lastHourMs, nowMs) {
  const thisHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const by = {};
  samples.forEach(function (s) {
    const h = Math.floor(s.ms / HOUR_MS) * HOUR_MS;
    if (s.pct !== null && h < thisHour && !(h <= lastHourMs)) (by[h] = by[h] || []).push(s.pct);
  });
  return Object.keys(by)
    .map(Number)
    .sort((a, b) => a - b)
    .map((h) => ({ ms: h, avgPct: round1(mean(by[h])), maxPct: Math.max.apply(null, by[h]), samples: by[h].length }));
}

/** One sampler pass: a GPU reading, the finished hours, the month change and the idle streaks. -> what it did. */
async function sample(ctx, deps) {
  if (!onMac(ctx, deps)) return { skipped: 'the GPU sampler is for macOS only' };
  const nowMs = deps && typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const pct = readUtilization(deps);
  const l = await _lock.acquire(ctx.configDir, { resource: 'compute', timeoutMs: 5000 });
  let hours;
  try {
    const old = readJson(minutesFile(ctx)) || {};
    // a sample from the future is from before the clock was set back
    const samples = (gpuSamples(ctx) || []).filter((s) => s.ms <= nowMs).concat([{ ms: nowMs, pct: pct }]);
    hours = hourLines(samples, Date.parse(old.lastHour), nowMs);
    [hoursFile(ctx), aneFile(ctx)].forEach((f) => rotateMonth(f, nowMs));
    fs.mkdirSync(dir(ctx), { recursive: true, mode: 0o700 });
    hours.forEach(function (h) {
      const line = { ts: new Date(h.ms).toISOString(), avgPct: h.avgPct, maxPct: h.maxPct, samples: h.samples };
      fs.appendFileSync(hoursFile(ctx), JSON.stringify(line) + '\n', { mode: 0o600 });
    });
    writeJson(minutesFile(ctx), {
      lastHour: hours.length ? new Date(hours[hours.length - 1].ms).toISOString() : old.lastHour || null,
      samples: samples
        .filter((s) => nowMs - s.ms <= KEEP_MS)
        .map((s) => ({ ts: new Date(s.ms).toISOString(), pct: s.pct })),
    });
  } finally {
    l.release();
  }
  const started = await noteIdle(ctx, { nowMs: nowMs, platform: deps && deps.platform });
  return { at: new Date(nowMs).toISOString(), gpuPct: pct, hoursWritten: hours.length, idleStarted: started };
}

/** Row fields for this Mac's GPU: its average over the hour before the last sample. No sampler yet: no row. */
function gpuRows(ctx, deps) {
  const samples = onMac(ctx, deps) ? gpuSamples(ctx) : null;
  if (!samples || !samples.length) return [];
  const row = { source: 'mac-gpu', account: 'local', pool: 'busy, 1 h average', kind: 'load', unit: 'pct' };
  const read = samples.filter((s) => s.pct !== null);
  if (!read.length) return [Object.assign(row, { state: 'unknown', reason: 'ioreg gave no "Device Utilization %"' })];
  const last = read[read.length - 1].ms;
  const hour = read.filter((s) => last - s.ms < HOUR_MS).map((s) => s.pct);
  return [
    Object.assign(row, {
      used: round1(mean(hour)),
      asOf: new Date(last).toISOString(),
      staleAfterS: STALE_AFTER_S,
      note: hour.length + ' samples',
    }),
  ];
}

// ---- mac-ane -----------------------------------------------------------------------------------------

/** Busy seconds by minute since sinceMs ({ minute: seconds, at most 60 }), or null when nothing ever wrote the file. */
function aneBusy(ctx, sinceMs, nowMs) {
  const d = new Date(nowMs);
  const lastMonth = monthOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  // the first minutes of a month are still in the file that was renamed after them
  const parts = [aneFile(ctx) + '.' + lastMonth, aneFile(ctx)].map(readTail);
  if (parts.every((x) => x === null)) return null;
  const by = Object.create(null);
  [].concat(parts[0] || [], parts[1] || []).forEach(function (line) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      return; // a half-written line
    }
    const ms = Date.parse(r && r.ts);
    const sec = r && r.busySec;
    if (!(ms >= sinceMs && ms <= nowMs) || typeof sec !== 'number' || !(sec >= 0 && sec <= 60)) return;
    const minute = Math.floor(ms / MINUTE_MS);
    by[minute] = Math.min(60, (by[minute] || 0) + sec);
  });
  return by;
}

// The share of the last `minutes` finished minutes in which the Neural Engine was busy.
function anePct(ctx, minutes, nowMs) {
  const end = Math.floor(nowMs / MINUTE_MS);
  const by = aneBusy(ctx, (end - minutes) * MINUTE_MS, nowMs);
  if (!by) return null;
  const busy = Object.keys(by).filter((m) => Number(m) < end && by[m] > 0);
  return { pct: round1((busy.reduce((s, m) => s + by[m], 0) / (minutes * 60)) * 100), busyMinutes: busy.length };
}

/** Row fields for the Neural Engine: the busy share of the last hour as its users wrote it. No file yet: no row. */
function aneRows(ctx, nowMs, deps) {
  const r = onMac(ctx, deps) ? anePct(ctx, 60, nowMs) : null;
  if (!r) return [];
  return [
    {
      source: 'mac-ane',
      account: 'local',
      pool: 'busy, 1 h average',
      kind: 'load',
      unit: 'pct',
      used: r.pct,
      asOf: new Date(nowMs).toISOString(),
      note: r.busyMinutes + ' busy minutes, as written by the programs that use it',
    },
  ];
}

// ---- idle --------------------------------------------------------------------------------------------

/**
 * What is idle on this Mac now: [{ source, idle, avgPct, minutes, belowPct, since }]; idle is null when it cannot be
 * judged, since is the first sample of the window.
 */
function judgeIdle(ctx, nowMs, deps) {
  const samples = onMac(ctx, deps) ? gpuSamples(ctx) : null;
  if (!samples) return [];
  const minutes = cfg(ctx, 'pools.localIdleMinutes', 15);
  const belowPct = cfg(ctx, 'pools.localIdlePct', 10);
  const inWindow = samples.filter((s) => s.ms <= nowMs && nowMs - s.ms < minutes * MINUTE_MS);
  const enough = (n) => n >= Math.ceil(minutes * COVERAGE);
  const verdict = (source, avg) => ({
    source: source,
    idle: avg === null ? null : avg < belowPct,
    avgPct: avg,
    minutes: minutes,
    belowPct: belowPct,
    since: inWindow.length ? new Date(inWindow[0].ms).toISOString() : null,
  });
  const read = inWindow.filter((s) => s.pct !== null).map((s) => s.pct);
  const out = [verdict('mac-gpu', enough(read.length) ? round1(mean(read)) : null)];
  const ane = anePct(ctx, minutes, nowMs);
  // no busy line may also mean the Mac slept: only the sampler knows that it was awake
  if (ane) out.push(verdict('mac-ane', enough(inWindow.length) ? ane.pct : null));
  return out;
}

/** The idle ones, each with the start of its streak. Reads only. */
function idleNow(ctx, nowMs, deps) {
  const streaks = readJson(idleFile(ctx)) || {};
  return judgeIdle(ctx, nowMs, deps)
    .filter((v) => v.idle)
    .map(function (v) {
      const s = streaks[v.source];
      const since = s && Date.parse(s.since) <= nowMs ? s.since : v.since;
      return { source: v.source, avgPct: v.avgPct, minutes: v.minutes, belowPct: v.belowPct, since: since };
    });
}

/** Opens and closes the streaks; a new one writes one compute.idle ledger event. -> the sources that became idle. */
async function noteIdle(ctx, deps) {
  const nowMs = deps && typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const started = [];
  const verdicts = judgeIdle(ctx, nowMs, deps).filter((v) => v.idle !== null);
  if (!verdicts.length) return started;
  const l = await _lock.acquire(ctx.configDir, { resource: 'compute', timeoutMs: 5000 });
  try {
    const streaks = readJson(idleFile(ctx)) || {};
    let changed = false;
    verdicts.forEach(function (v) {
      if (!!streaks[v.source] === v.idle) return;
      changed = true;
      if (!v.idle) {
        delete streaks[v.source];
        return;
      }
      streaks[v.source] = { since: v.since };
      started.push(v.source);
      _ledger.append(
        ctx,
        {
          kind: 'compute.idle',
          tool: v.source,
          account: 'local',
          result: 'idle',
          reason: 'avgPct=' + v.avgPct + ' minutes=' + v.minutes + ' belowPct=' + v.belowPct,
        },
        { nowMs: nowMs },
      );
    });
    if (changed) writeJson(idleFile(ctx), streaks);
  } finally {
    l.release();
  }
  return started;
}

function idleLine(v, fmtTime) {
  return (
    v.source +
    ' is idle: ' +
    v.avgPct +
    '% busy on average over the last ' +
    v.minutes +
    ' min (below ' +
    v.belowPct +
    '%), since ' +
    fmtTime(v.since)
  );
}

// ---- colab -------------------------------------------------------------------------------------------

/**
 * The output of pools.colabCommand, one JSON line per Google account: { account, unitsLeft, unitsUsed, unitsTotal,
 * expiresAt, readAt }, or what kept it from being read: { account, error, needsSignIn }. A free account has no unit
 * balance: { account, limit: "what Colab states" } is shown as it is, never as a number. -> { rows } or { reason }.
 */
function parseColab(text, nowMs, clean) {
  const rows = [];
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    let d = null;
    try {
      d = JSON.parse(line);
    } catch {
      /* reported below */
    }
    if (!d || typeof d !== 'object') return { reason: 'colab command output is not one JSON line per account' };
    if (!LABEL_RE.test(d.account))
      return { reason: 'colab account must be a short label (a-z, 0-9, _ -), not an address' };
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    const row = { source: 'colab', account: d.account, pool: 'units', kind: 'balance', unit: 'credits' };
    const left = num(d.unitsLeft);
    const used = num(d.unitsUsed);
    if (d.error || (left === null && used === null)) {
      row.state = d.needsSignIn === true ? 'auth-error' : 'unknown';
      row.reason = d.error
        ? clean(String(d.error))
        : d.limit
          ? 'no unit balance; Colab states: ' + clean(String(d.limit))
          : 'no unit balance in the reading';
    } else {
      Object.assign(row, { left: left, used: used, total: num(d.unitsTotal), expiresAt: d.expiresAt || null });
      row.asOf = d.readAt || new Date(nowMs).toISOString();
      row.staleAfterS = 86400; // read a few times a day
    }
    rows.push(row);
  }
  return rows.length ? { rows: rows } : { reason: 'colab command printed nothing' };
}

/** A Colab account both recorded by hand and read by the command is one row: the newer figure, never a missing one. */
function mergeColab(pools) {
  const kept = {};
  const has = (p) => p.used !== null || p.left !== null;
  return pools.filter(function (p) {
    if (p.source !== 'colab') return true;
    const k = p.account + '\0' + p.pool;
    const first = kept[k];
    if (!first) {
      kept[k] = p;
      return true;
    }
    const better = has(p) && (!has(first) || Date.parse(p.asOf || '') > Date.parse(first.asOf || ''));
    const loser = better ? Object.assign({}, first) : p;
    if (better) {
      Object.keys(first).forEach((f) => delete first[f]);
      Object.assign(first, p);
    }
    if (!has(loser) && loser.reason && !first.reason) first.reason = 'the last reading failed: ' + loser.reason;
    return false;
  });
}

// ---- the report ---------------------------------------------------------------------------------------

/** Why a source of the group has no row at all: { source, reason }. */
function notSetUp(ctx, rows, deps) {
  const mac = onMac(ctx, deps);
  const why = {
    kaggle: 'set pools.kaggleCommand',
    colab:
      'set pools.colabCommand, or enter it by hand: keyflip pools record --source colab --account <label> --pool units',
    'mac-gpu': mac ? "no sample yet: keyflipd's compute part takes one a minute (keyflip daemon start)" : 'macOS only',
    'mac-ane': mac ? 'no program has written its busy time yet (compute/mac-ane.jsonl)' : 'macOS only',
  };
  return SOURCES.filter((s) => !rows.some((p) => p.source === s)).map((s) => ({ source: s, reason: why[s] }));
}

/** The whole group on one line, for an hourly report. fmt: { describe(row), time(iso) } of pools.js. */
function reportLine(rep, fmt) {
  const parts = rep.pools.map(function (p) {
    const end = p.expiresAt
      ? ', expires ' + fmt.time(p.expiresAt)
      : p.resetsAt
        ? ', resets ' + fmt.time(p.resetsAt)
        : '';
    const name = p.kind === 'load' ? p.source : p.source + ' ' + (p.source === 'kaggle' ? p.pool : p.account);
    const text = p.kind === 'load' && p.used !== null ? p.used + '% busy (1 h)' : fmt.describe(p);
    const flag = p.willExpireUnused ? ' (will expire unused)' : p.state === 'stale' ? ' (stale)' : '';
    return name + ' ' + text + end + flag;
  });
  rep.idle.forEach((v) => parts.push(idleLine(v, fmt.time)));
  rep.notSetUp.filter((n) => n.reason !== 'macOS only').forEach((n) => parts.push(n.source + ' not set up'));
  return 'Compute: ' + parts.join('; ');
}

export {
  SOURCES,
  isCompute,
  inOrder,
  dir,
  parseUtilization,
  rotateMonth,
  sample,
  gpuRows,
  aneRows,
  judgeIdle,
  idleNow,
  noteIdle,
  idleLine,
  parseColab,
  mergeColab,
  notSetUp,
  reportLine,
};
