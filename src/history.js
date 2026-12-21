// Append-only logs (#7 event log, #12 usage history) as JSONL, pruned to a max
// line count so they never grow unbounded. Failure to log never breaks a command.
import fs from 'fs';
import path from 'path';
import { redactDeep } from './redact.js';
import { recordValue } from './license.js';

const MAX_LINES = 5000;

function eventsFile(ctx) {
  return path.join(ctx.configDir, 'events.jsonl');
}
function usageFile(ctx) {
  return path.join(ctx.configDir, 'usage-history.jsonl');
}

function append(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', { mode: 0o600 });
    // Cheap periodic prune: if the file grows large, keep only the last MAX_LINES.
    const st = fs.statSync(file);
    if (st.size > MAX_LINES * 200) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length > MAX_LINES) fs.writeFileSync(file, lines.slice(-MAX_LINES).join('\n') + '\n', { mode: 0o600 });
    }
  } catch (e) {
    /* logging must never break the tool */
  }
}

function read(file, limit) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const slice = limit ? lines.slice(-limit) : lines;
    return slice
      .map(function (l) {
        try {
          return JSON.parse(l);
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    return [];
  }
}

// Record a failover / breaker event: { at, kind, from, to, reason }.
function recordEvent(ctx, ev) {
  append(eventsFile(ctx), redactDeep(Object.assign({ at: ctx.now() }, ev)));
  if (ev && ev.kind) recordValue(ctx, ev.kind); // the license's value ledger; a no-op while the paywall is off
}
function readEvents(ctx, limit) {
  return read(eventsFile(ctx), limit);
}

// Record a usage sample: { at, account, status, fiveHour, sevenDay }.
function recordUsage(ctx, account, info) {
  const u = info && info.usage;
  append(usageFile(ctx), {
    at: ctx.now(),
    account: account,
    status: info && info.status,
    fiveHour: u && u.fiveHour ? u.fiveHour.pct : null,
    sevenDay: u && u.sevenDay ? u.sevenDay.pct : null,
  });
}
// One line per scheduled pool reading (keyflip pools watch): every pool with its used/left figures.
function recordPools(ctx, snap) {
  append(path.join(ctx.configDir, 'pools-history.jsonl'), {
    at: snap.readAt,
    pools: (snap.pools || []).map(function (p) {
      return {
        s: p.source,
        a: p.account,
        p: p.pool,
        u: p.used,
        l: p.left,
        t: p.total,
        unit: p.unit,
        state: p.state,
        end: p.endsAt,
      };
    }),
  });
}
function readPoolsHistory(ctx, limit) {
  return read(path.join(ctx.configDir, 'pools-history.jsonl'), limit);
}
function readUsage(ctx, limit) {
  return read(usageFile(ctx), limit);
}

export { recordPools, readPoolsHistory, recordEvent, readEvents, recordUsage, readUsage, eventsFile, usageFile };
