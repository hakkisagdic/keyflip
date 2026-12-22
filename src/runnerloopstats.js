// The runner's own measure of its loop (FAB-3938): how long each idle and flag pass takes, and how late the event loop
// fires a timer. FAB-3651 was reverted because its idle pass blocked the loop, and the next such decision needs the
// daemon's own numbers. The samples stay in memory; once a minute a summary goes to <runnerDir>/loop-stats.json, which
// `keyflip state` and `keyflip run status --runner` read. Nothing here runs `ps` or reads a job record.
import fs from 'fs';
import path from 'path';
import { performance } from 'perf_hooks';
import { atomicWrite } from './fsutil.js';

const SERIES = ['idlePassMs', 'flagPassMs', 'loopDelayMs'];
const WINDOW_MS = 60 * 60 * 1000;
const MAX_SAMPLES = 3600; // per series: the loop delay is sampled every second, so this is the whole window
const SAMPLE_EVERY_MS = 1000;
const WRITE_EVERY_MS = 60 * 1000;
const SLOW_EVERY_MS = 10 * 60 * 1000; // at most one `runner.slow` event in this time, over all series
const STALE_MS = 5 * 60 * 1000;

function statsFile(dir) {
  return path.join(dir, 'loop-stats.json');
}

const round = (n) => Math.round(n * 10) / 10;

// The smallest sample that at least 95 % of the samples do not exceed (nearest rank).
function p95Of(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

/**
 * The samples of one runner process.
 * @param {string} dir - The runner's directory.
 * @param {{ now?: () => number, wallMs?: () => number, windowMs?: number, maxSamples?: number, sampleEveryMs?: number,
 *   writeEveryMs?: number, limits?: () => { passMs: number, loopMs: number },
 *   onSlow?: (ev: { series: string, ms: number, p95: number | null }) => void }} [opts] - `now` is a monotonic clock in
 *   ms, `wallMs` the time of day; `limits`: above these a sample is slow (0 = never), read again at every write.
 */
function createLoopStats(dir, opts) {
  opts = opts || {};
  const now = opts.now || (() => performance.now());
  const wallMs = opts.wallMs || Date.now;
  const windowMs = opts.windowMs || WINDOW_MS;
  const maxSamples = opts.maxSamples || MAX_SAMPLES;
  const sampleEveryMs = opts.sampleEveryMs || SAMPLE_EVERY_MS;
  const writeEveryMs = opts.writeEveryMs || WRITE_EVERY_MS;
  const startedAt = new Date(wallMs()).toISOString();
  /** @type {Record<string, { t: number, ms: number }[]>} */
  const samples = {};
  SERIES.forEach((name) => (samples[name] = []));
  let overlapSkips = 0;
  let lastWrite = now();
  let lastSlow = -Infinity;
  let writeMs = null;
  let timer = null;
  let limits = readLimits();

  function readLimits() {
    try {
      return opts.limits ? opts.limits() : { passMs: 0, loopMs: 0 };
    } catch {
      return { passMs: 0, loopMs: 0 };
    }
  }

  function trim(list, t) {
    while (list.length > maxSamples || (list.length && t - list[0].t > windowMs)) list.shift();
  }

  function record(series, ms) {
    const list = samples[series];
    const t = now();
    list.push({ t: t, ms: ms });
    trim(list, t);
    const limit = series === 'loopDelayMs' ? limits.loopMs : limits.passMs;
    if (!(limit > 0) || ms <= limit || t - lastSlow < SLOW_EVERY_MS || !opts.onSlow) return;
    lastSlow = t;
    try {
      opts.onSlow({ series: series, ms: Math.round(ms), p95: Math.round(p95Of(list.map((s) => s.ms)) || 0) });
    } catch {
      /* a report that cannot be written never stops the runner */
    }
  }

  function summary() {
    const t = now();
    const wall = wallMs();
    const out = { schemaVersion: 1, pid: process.pid, at: new Date(wall).toISOString(), startedAt: startedAt };
    SERIES.forEach(function (name) {
      const list = samples[name];
      trim(list, t);
      const values = list.map((s) => s.ms);
      const n = values.length;
      out[name] = {
        last: n ? round(values[n - 1]) : null,
        p95: n ? round(p95Of(values)) : null,
        max: n ? round(values.reduce((a, b) => Math.max(a, b))) : null,
        count: n,
        since: n ? new Date(wall - (t - list[0].t)).toISOString() : null,
      };
    });
    out.overlapSkips = overlapSkips; // since startedAt
    out.writeMs = writeMs; // what the write before this one cost the loop
    return out;
  }

  function maybeWrite() {
    const t = now();
    if (t - lastWrite < writeEveryMs) return false;
    lastWrite = t;
    limits = readLimits();
    try {
      atomicWrite(statsFile(dir), JSON.stringify(summary()) + '\n', 0o600);
    } catch {
      return false; // a full disk must not stop the runner; the file then goes stale and reads as unknown
    }
    writeMs = round(now() - t);
    return true;
  }

  return {
    record: record,
    summary: summary,
    maybeWrite: maybeWrite,
    // Time one pass from its start until it settles; the pass itself is returned unchanged.
    pass: function (series, run) {
      const t = now();
      return Promise.resolve()
        .then(run)
        .finally(() => record(series, now() - t));
    },
    skip: function () {
      overlapSkips++;
    },
    // How late the event loop runs: a timer that fires every `sampleEveryMs` records by how much it missed.
    start: function () {
      let last = now();
      timer = setInterval(function () {
        const t = now();
        record('loopDelayMs', Math.max(0, t - last - sampleEveryMs));
        last = t;
        maybeWrite();
      }, sampleEveryMs);
      if (timer.unref) timer.unref();
    },
    stop: function () {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/**
 * What the file says, for `keyflip state`. A missing, unreadable or old file is `unknown`: its numbers are left out, never
 * shown as zero.
 * @param {string} dir - The runner's directory.
 * @param {number} [nowMs] - The time of day.
 */
function readLoopStats(dir, nowMs) {
  const unknown = (reason, ageSec) => ({ status: 'unknown', reason: reason, ageSec: ageSec });
  let raw;
  try {
    raw = fs.readFileSync(statsFile(dir), 'utf8');
  } catch (e) {
    return unknown(e && e.code === 'ENOENT' ? 'missing' : 'unreadable', null);
  }
  let st;
  try {
    st = JSON.parse(raw);
  } catch {
    return unknown('unreadable', null);
  }
  const at = Date.parse((st && st.at) || '');
  if (!Number.isFinite(at)) return unknown('unreadable', null);
  const ageMs = (nowMs === undefined ? Date.now() : nowMs) - at;
  const ageSec = Math.max(0, Math.round(ageMs / 1000));
  if (Math.abs(ageMs) > STALE_MS) return unknown('stale', ageSec);
  const out = { status: 'ok', at: st.at, ageSec: ageSec };
  SERIES.forEach(function (name) {
    const s = st[name];
    out[name] = s && s.count > 0 ? { last: s.last, p95: s.p95, max: s.max } : null; // null: nothing measured yet
  });
  out.overlapSkips = typeof st.overlapSkips === 'number' ? st.overlapSkips : null;
  return out;
}

// One line for people, e.g. `runner loop: idle pass 12/40/310 ms, … (last/p95/max; 20 s old)`.
function fmtLoopStats(st) {
  if (!st || st.status !== 'ok')
    return 'runner loop: unknown (' + ((st && st.reason) || 'unreadable') + ' loop-stats.json)';
  const part = (label, s) =>
    label + ' ' + (s ? [s.last, s.p95, s.max].map((n) => Math.round(n)).join('/') + ' ms' : 'not measured yet');
  return (
    'runner loop: ' +
    [part('idle pass', st.idlePassMs), part('flag pass', st.flagPassMs), part('loop delay', st.loopDelayMs)].join(
      ', ',
    ) +
    ' (last/p95/max; ' +
    (st.overlapSkips === null ? '?' : st.overlapSkips) +
    ' overlapping passes skipped; ' +
    st.ageSec +
    ' s old)'
  );
}

export { SERIES, STALE_MS, statsFile, p95Of, createLoopStats, readLoopStats, fmtLoopStats };
