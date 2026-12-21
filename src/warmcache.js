// Is a Claude Code turn running on a warm prompt cache right now?
//
// The prompt cache belongs to the account, so moving the CLI credential in the middle of a turn makes the
// next request of that turn write the whole conversation to the cache again, at the write price, on the new
// account. This module reads what the decision needs from the local session transcripts; the decision itself
// is pure and lives in switchplan.js (`holdForTurn`), and autoswitch.js asks `hold()` before it moves anyone.
//
// Only numbers and times leave this file: never message text, a path, a session name or an id.
import fs from 'fs';
import path from 'path';
import * as _config from './config.js';
import * as _limitsignal from './limitsignal.js';
import * as _switchplan from './switchplan.js';
import { atomicWrite } from './fsutil.js';

// When the wait began: { account, since }. One record; a dotfile, so it never lists as an account.
const WAIT_FILE = '.autoswitch-turn-wait.json';
const HOUR_MS = 60 * 60 * 1000;
const FIVE_MIN_MS = 5 * 60 * 1000;

function num(v) {
  return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0;
}

function hasToolCall(msg) {
  return (
    Array.isArray(msg.content) &&
    msg.content.some(function (c) {
      return !!c && c.type === 'tool_use';
    })
  );
}

function isInterrupt(msg) {
  const text = Array.isArray(msg.content)
    ? msg.content
        .map(function (c) {
          return c && typeof c.text === 'string' ? c.text : '';
        })
        .join('')
    : msg.content;
  return typeof text === 'string' && text.indexOf('[Request interrupted by user') === 0;
}

// The end of one transcript -> { inTurn, cacheTokens, ttlMs, lastRequestAt, desktop } | null.
// A turn is running when the last record is the user's (a prompt or a tool result the model has not answered)
// or an answer that called a tool. A final answer, an API error and an interrupted request end it.
function readTail(text) {
  const lines = text.split('\n');
  let last = null;
  let answer = null;
  for (let i = lines.length - 1; i >= 0 && !(last && answer); i--) {
    if (!lines[i]) continue;
    let o;
    try {
      o = JSON.parse(lines[i]);
    } catch {
      continue; // a half-written last line, or the cut first one
    }
    if (!o || (o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta) continue;
    if (!o.message || typeof o.message !== 'object') continue;
    if (!last) last = o;
    if (!answer && o.type === 'assistant' && !o.isApiErrorMessage && o.message.usage) answer = o;
  }
  if (!last) return null;
  const at = Date.parse(last.timestamp);
  if (!isFinite(at)) return null;
  const u = answer ? answer.message.usage : {};
  const writes = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : {};
  return {
    inTurn: last.type === 'user' ? !isInterrupt(last.message) : !last.isApiErrorMessage && hasToolCall(last.message),
    cacheTokens: num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens),
    ttlMs: num(writes.ephemeral_1h_input_tokens) > 0 ? HOUR_MS : FIVE_MIN_MS,
    lastRequestAt: at,
    desktop: last.entrypoint === 'claude-desktop',
  };
}

// The sessions of the live CLI account that wrote something within the longest cache lifetime. A Desktop
// session counts only when Desktop is on the same account: otherwise the CLI switch does not touch it.
function sessions(ctx, opts) {
  opts = opts || {};
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const root = path.join(opts.claudeDir || ctx.claudeDir, 'projects');
  const out = [];
  let sameAccount = null;
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  dirs.forEach(function (d) {
    if (!d.isDirectory()) return;
    let files = [];
    try {
      files = fs.readdirSync(path.join(root, d.name));
    } catch {
      return;
    }
    files.forEach(function (f) {
      if (!f.endsWith('.jsonl')) return;
      const file = path.join(root, d.name, f);
      let s = null;
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || nowMs - st.mtimeMs > HOUR_MS) return;
        s = readTail(_limitsignal.readTailUtf8(fs, file, st.size));
      } catch {
        return;
      }
      if (!s) return;
      if (s.desktop) {
        if (sameAccount === null) sameAccount = _limitsignal.desktopMatchesCli(ctx, opts);
        if (!sameAccount) return;
      }
      out.push(s);
    });
  });
  return out;
}

function waitPath(ctx) {
  return path.join(ctx.configDir, WAIT_FILE);
}
function readWait(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(waitPath(ctx), 'utf8'));
    return j && typeof j.account === 'string' && typeof j.since === 'number' && isFinite(j.since) ? j : null;
  } catch {
    return null;
  }
}
function clear(ctx) {
  try {
    fs.unlinkSync(waitPath(ctx));
  } catch {
    /* nothing was waiting */
  }
}

function maxWaitMsOf(ctx, opts) {
  if (typeof opts.warmCacheWaitSeconds === 'number') return opts.warmCacheWaitSeconds * 1000;
  try {
    return Number(_config.get(ctx, 'autoswitch.warmCacheWaitSeconds')) * 1000 || 0;
  } catch {
    return 0; // unreadable config: switch as before
  }
}

// hold(ctx, { account, headroom, nowMs, ... }) -> { reason, since, until } while the switch should wait for
// the turn to end, else null (and the wait record is gone). `peek: true` only answers and writes nothing (the
// plan). Never throws: a doubt means "switch now".
function hold(ctx, opts) {
  const maxWaitMs = maxWaitMsOf(ctx, opts);
  if (!(maxWaitMs > 0)) return null;
  try {
    const wait = readWait(ctx);
    // A record from the future (the clock moved back) would hold for too long: start over.
    const since = wait && wait.account === opts.account && wait.since <= opts.nowMs ? wait.since : opts.nowMs;
    const d = _switchplan.holdForTurn({
      used: typeof opts.headroom === 'number' ? 100 - opts.headroom : null,
      sessions: sessions(ctx, opts),
      since: since,
      nowMs: opts.nowMs,
      maxWaitMs: maxWaitMs,
    });
    if (!d.hold) {
      if (!opts.peek) clear(ctx);
      return null;
    }
    // Without the record the wait would have no end, so a failed write lets the switch go ahead.
    if (!opts.peek) atomicWrite(waitPath(ctx), JSON.stringify({ account: opts.account, since: since }) + '\n', 0o600);
    return { reason: d.reason, since: since, until: since + maxWaitMs };
  } catch {
    return null;
  }
}

export { sessions, readTail, hold, clear, WAIT_FILE };
