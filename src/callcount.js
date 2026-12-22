// How often each command and MCP tool is called (FAB-5260), so a feature nobody uses can be told from one that
// leaves no other trace. Only the catalog name and the UTC day are kept: never an argument, an account or a path.
//
// <configDir>/calls/YYYY-MM-DD/<via>.<name>: one byte per call ('.'), one more when it failed ('x'). Appending a
// byte needs no lock and cannot lose another process's count. Counting never throws and never creates the config
// directory. Days older than KEEP_DAYS go when a new day starts. KEYFLIP_CALLCOUNT=off counts nothing.
import fs from 'fs';
import path from 'path';
import { isMissing, unreadable } from './readfault.js';

const KEEP_DAYS = 90;
const DAY_MS = 86400000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_RE = /^(cli|mcp)\.([a-z][a-z0-9_-]{0,80})$/;

function callsDir(ctx) {
  return path.join(ctx.configDir, 'calls');
}
function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function add(ctx, via, name, mark, nowMs) {
  if (process.env.KEYFLIP_CALLCOUNT === 'off') return false;
  try {
    const file = via + '.' + name;
    if (!ctx || !ctx.configDir || !FILE_RE.test(file) || !fs.existsSync(ctx.configDir)) return false;
    const day = dayOf(typeof nowMs === 'number' ? nowMs : Date.now());
    const dir = path.join(callsDir(ctx), day);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      prune(ctx, day);
    }
    fs.appendFileSync(path.join(dir, file), mark, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function prune(ctx, today) {
  const cut = dayOf(Date.parse(today) - KEEP_DAYS * DAY_MS);
  fs.readdirSync(callsDir(ctx)).forEach(function (d) {
    if (DAY_RE.test(d) && d < cut) fs.rmSync(path.join(callsDir(ctx), d), { recursive: true, force: true });
  });
}

/** One call of a catalog command ("cli") or MCP tool ("mcp"), counted when it starts. */
function called(ctx, via, name, nowMs) {
  return add(ctx, via, name, '.', nowMs);
}
/** The same call ended with an error. */
function failed(ctx, via, name, nowMs) {
  return add(ctx, via, name, 'x', nowMs);
}

/**
 * Totals per command and tool over the last `days` days, most used first. Throws when the counts cannot be read.
 * @param {any} ctx
 * @param {{days?: number, nowMs?: number}} [opts]
 * @returns {{since: string, days: number, countingSince: string|null, calls: Array<{via: string, name: string, calls: number, failed: number, last: string}>}}
 */
function totals(ctx, opts) {
  opts = opts || {};
  const days = Math.min(KEEP_DAYS, Math.max(1, Math.floor(Number(opts.days)) || 30));
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const since = dayOf(nowMs - (days - 1) * DAY_MS);
  const read = function (dir) {
    try {
      return fs.readdirSync(dir);
    } catch (e) {
      if (isMissing(e)) return [];
      throw unreadable('the call counts', dir, e);
    }
  };
  const all = read(callsDir(ctx))
    .filter((d) => DAY_RE.test(d))
    .sort();
  const by = Object.create(null);
  all
    .filter((d) => d >= since)
    .forEach(function (d) {
      const dir = path.join(callsDir(ctx), d);
      read(dir).forEach(function (f) {
        const m = FILE_RE.exec(f);
        if (!m) return;
        let text;
        try {
          text = fs.readFileSync(path.join(dir, f), 'utf8');
        } catch (e) {
          if (isMissing(e)) return;
          throw unreadable('the call counts', path.join(dir, f), e);
        }
        const bad = text.split('x').length - 1;
        const row = by[f] || (by[f] = { via: m[1], name: m[2], calls: 0, failed: 0, last: d });
        row.calls += text.length - bad;
        row.failed += bad;
        row.last = d;
      });
    });
  const calls = Object.keys(by)
    .map((k) => by[k])
    .sort((a, b) => b.calls - a.calls || (a.via + a.name < b.via + b.name ? -1 : 1));
  return { since: since, days: days, countingSince: all[0] || null, calls: calls };
}

export { KEEP_DAYS, callsDir, called, failed, totals };
