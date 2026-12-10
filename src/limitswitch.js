// Run an account to its real limit, then move on (FAB-2122, owner 3 Dec 2026: "geçiş yapınca her hesapta
// %2 bıraksan %6 eksik kalıyor"). No percentage threshold decides anything here: a switch happens when a
// real usage-limit answer arrives, and not before.
//
//   detect(text)           is this output a spent-quota answer (not a per-minute 429, not a paid-API
//                          message)? -> { limit, kind, resetsAt, untilMs }
//   rank(rows, from, o)    the order to move to: accounts with headroom first, the one whose reset is
//                          LATEST first (the soonest-resetting one was just burnt); an account whose usage
//                          cannot be read (a long-lived inference-only token) only when nothing readable
//                          is left. Pure.
//   pickNext(ctx, from)    the same on live readings. Rows come from the pace model with the thresholds
//                          off (hardStop 100, reserve 0): an account rests only at 100 %.
//   switchHeadless(...)    a headless job hit the limit: mark the account spent, pick the next one, copy
//                          the job's session to it so `claude --resume <id>` works there.
//   switchInPlace(...)     an interactive session hit the limit (StopFailure hook): swap the CLI login to
//                          the next account; the next turn runs on it.
//
// Never the paid API: only saved subscription accounts are candidates (a provider profile or API key is
// not an account), and nothing here reaches failover.js.
import fs from 'fs';
import path from 'path';
import * as pace from './pace.js';
import * as accountdir from './accountdir.js';
import * as ledger from './ledger.js';
import * as limitsignal from './limitsignal.js';
import * as lock from './lock.js';
import * as sessions from './sessions.js';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_SCAN = 512 * 1024;
const HOOK_LOCK_BUDGET_MS = 2000;

// ---- detection ---------------------------------------------------------------------------------------

// Claude Code's own wording for a spent subscription pool, as seen in `claude -p` output, stream-json
// results and StopFailure payloads. A per-minute 429 and an API-credit message are NOT in this list.
// "usage limit … resets" counts only with Claude's name in front: another tool's "your usage limit
// resets on the 1st" (a tool result, a job's own output) is not a spent Claude pool. A rate_limit_error
// that names a quota counts unless it is the per-minute kind (pace.limitMatch decides that one).
const QUOTA_RES = [
  /Claude AI usage limit reached/i,
  /You(?:'ve| have) (?:hit|reached) your (?:weekly |5-hour |session |opus |fable |sonnet )?(?:usage )?limit/i,
  /(?:usage|weekly|5-hour|session|opus|fable|sonnet) limit reached/i,
  /\bClaude(?: AI)? usage limit\b[^\n]{0,80}\bresets?\b/i,
];

// -> { limit: boolean, kind: 'quota'|'rate'|null, resetsAt: ISO|null, untilMs: number|null,
//      matched: the matched line (redacted, at most 200 characters) | null }
function detect(text, opts) {
  const s = String(text || '');
  const nowMs = opts && typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const out = { limit: false, kind: null, resetsAt: null, untilMs: null, matched: null };
  if (!s) return out;
  let hit = null;
  QUOTA_RES.forEach(function (re) {
    const m = re.exec(s);
    if (m && (hit === null || m.index < hit.index)) hit = { kind: 'quota', index: m.index, text: m[0] };
  });
  if (!hit) hit = pace.limitMatch(s);
  out.kind = hit ? hit.kind : null;
  out.limit = out.kind === 'quota';
  if (hit) out.matched = pace.evidenceLine(s, hit.index, hit.text);
  if (!out.limit) return out;
  // "Claude AI usage limit reached|1733250000" (epoch seconds) or "resets 3pm (Europe/Istanbul)".
  const epoch = /usage limit reached\|(\d{9,13})\b/i.exec(s);
  let ms = null;
  if (epoch) {
    const n = parseInt(epoch[1], 10);
    ms = n < 1e11 ? n * 1000 : n;
  } else {
    const iso = limitsignal.parseResetText(s, nowMs);
    if (iso) ms = Date.parse(iso);
  }
  if (ms !== null && isFinite(ms) && ms > nowMs) {
    out.untilMs = ms;
    out.resetsAt = new Date(ms).toISOString();
  }
  return out;
}

// The part of a file written after `fromByte` (the last MAX_SCAN bytes of it at most).
function readSince(file, fromByte) {
  const st = fs.statSync(file);
  const start = Math.max(Number(fromByte) || 0, st.size - MAX_SCAN, 0);
  if (start >= st.size) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// ---- setting -----------------------------------------------------------------------------------------

// KEYFLIP_SWITCH_ON_LIMIT=1|0 wins; else config pace.switchOnLimit.
function enabled(ctx, env) {
  return pace.runToLimit(ctx, env);
}

// ---- order -------------------------------------------------------------------------------------------

function hoursOf(r) {
  return r.hoursToReset === null || r.hoursToReset === undefined ? -Infinity : r.hoursToReset;
}

// rows: pace.compute output (thresholds off). -> { order: [{account, reason, readable}], skipped: [] }
function rank(rows, from) {
  const skipped = [];
  const readable = [];
  const blind = [];
  rows.forEach(function (r) {
    if (r.account === from) return;
    if (!r.runnable) return skipped.push(accountdir.notRunnableReason(r));
    if (r.recommendation === 'rest') return skipped.push(r.account + ': ' + r.reason);
    if (r.used === null || r.used === undefined) return blind.push(r);
    readable.push(r);
  });
  readable.sort(function (a, b) {
    const ha = hoursOf(a);
    const hb = hoursOf(b);
    if (ha !== hb && !(isFinite(ha) && isFinite(hb) && Math.abs(ha - hb) < 1 / 60)) return hb > ha ? 1 : -1; // the latest reset first
    const la = a.left === null ? -1 : a.left;
    const lb = b.left === null ? -1 : b.left;
    if (la !== lb) return lb - la;
    return a.account < b.account ? -1 : a.account > b.account ? 1 : 0;
  });
  blind.sort(function (a, b) {
    return a.account < b.account ? -1 : a.account > b.account ? 1 : 0;
  });
  const order = readable.map(function (r) {
    return {
      account: r.account,
      readable: true,
      reason:
        r.left +
        '% left, weekly resets ' +
        (r.hoursToReset === null ? 'at an unknown time' : 'in ' + r.hoursToReset + ' h') +
        ' (latest reset among accounts with room)',
    };
  });
  // An account whose usage cannot be read is the last resort: only when nothing readable remains.
  blind.forEach(function (r) {
    if (!order.length)
      order.push({ account: r.account, readable: false, reason: 'usage unreadable (' + r.reason + '); last resort' });
    else skipped.push(r.account + ': usage unreadable, kept as last resort');
  });
  return { order: order, skipped: skipped };
}

// Live readings, thresholds off. deps = the pace deps (tests: infos, resets, history, nowMs, state).
async function pickNext(ctx, from, deps) {
  deps = deps || {};
  const g = await pace.gather(
    ctx,
    Object.assign({ desktopAccount: null }, deps, { settings: { hardStopPct: 100, reservePct: 0 } }),
  );
  const st = deps.state || pace.readState(ctx);
  const rows = pace.compute(g.readings, { nowMs: g.nowMs, settings: g.settings, state: st, model: deps.model });
  const r = rank(rows, from);
  return {
    account: r.order.length ? r.order[0].account : null,
    reason: r.order.length ? r.order[0].reason : 'no account has quota left: ' + r.skipped.join('; '),
    order: r.order,
    skipped: r.skipped,
  };
}

// ---- headless: move the job's session to the next account --------------------------------------------

async function homeDir(ctx, account, deps) {
  const home = await accountdir.homeFor(ctx, account, { inUseAccounts: deps && deps.inUseAccounts });
  return home.dir || ctx.claudeDir;
}

// Copy a session transcript (and its sidecar directory) between two accounts' config directories, so
// `claude --resume <id>` finds it on the target. -> { copied, file, reason }
async function transferSession(ctx, o, deps) {
  deps = deps || {};
  if (!o || !SAFE_ID.test(String(o.sessionId || ''))) return { copied: false, reason: 'no valid session id' };
  const id = String(o.sessionId);
  const src = deps.fromDir || (await homeDir(ctx, o.from, deps));
  const dst = deps.toDir || (await homeDir(ctx, o.to, deps));
  if (!src || !dst) return { copied: false, reason: 'config directory unknown' };
  if (path.resolve(src) === path.resolve(dst)) return { copied: false, reason: 'same config directory' };
  const proj = path.join(src, 'projects');
  let key = o.cwd ? sessions.encodeCwd(path.resolve(o.cwd)) : null;
  let file = key ? path.join(proj, key, id + '.jsonl') : null;
  if (!file || !fs.existsSync(file)) {
    file = null;
    let dirs = [];
    try {
      dirs = fs.readdirSync(proj);
    } catch {
      dirs = [];
    }
    for (const d of dirs) {
      const f = path.join(proj, d, id + '.jsonl');
      if (fs.existsSync(f)) {
        file = f;
        key = d;
        break;
      }
    }
  }
  if (!file) return { copied: false, reason: 'the session has no transcript yet (the limit hit on its first turn)' };
  const destDir = path.join(dst, 'projects', key);
  const dest = path.join(destDir, id + '.jsonl');
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  let same = false;
  try {
    same = fs.statSync(dest).size >= fs.statSync(file).size;
  } catch {
    same = false;
  }
  if (!same) fs.copyFileSync(file, dest);
  try {
    fs.chmodSync(dest, 0o600);
  } catch {
    /* best effort */
  }
  const side = path.join(proj, key, id);
  try {
    if (fs.statSync(side).isDirectory()) fs.cpSync(side, path.join(destDir, id), { recursive: true });
  } catch {
    /* no sidecar */
  }
  return { copied: true, file: dest, reason: same ? 'already on the target' : 'copied' };
}

// A headless job ended on a usage-limit answer. Mark the account spent until its reset, pick the next one
// and carry the session over. o: { from, text, sessionId, cwd, owner }.
// -> { ok, switched, account, reason, transfer, untilMs } ; ok=false when the output is no limit or no
// account is left (the caller then waits for the reset, exactly as before).
async function switchHeadless(ctx, o, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const d = detect(o.text, { nowMs: nowMs });
  if (!d.limit) return { ok: false, switched: false, reason: 'no usage-limit answer in the output' };
  if (o.from) {
    const n = await pace.noteLimit(ctx, o.from, 'quota', {
      untilMs: d.untilMs || undefined,
      source: 'limit-switch',
      matched: d.matched,
      sessionId: o.sessionId,
      nowMs: nowMs,
    });
    ledger.append(ctx, {
      kind: 'pace.limit',
      tool: 'claude',
      account: o.from,
      surface: 'headless',
      owner: o.owner,
      result: 'quota',
      reason: pace.evidenceReason('spent pool (headless job output)', n),
    });
  }
  const next = await pickNext(ctx, o.from, Object.assign({}, deps, { nowMs: nowMs }));
  if (!next.account) {
    ledger.append(ctx, {
      kind: 'limit.switch',
      tool: 'claude',
      account: o.from || undefined,
      result: 'no-account',
      reason: next.reason,
    });
    return { ok: false, switched: false, reason: next.reason, untilMs: d.untilMs, resetsAt: d.resetsAt };
  }
  let transfer = { copied: false, reason: 'no session id given' };
  if (o.sessionId) {
    try {
      transfer = await transferSession(
        ctx,
        { from: o.from, to: next.account, sessionId: o.sessionId, cwd: o.cwd },
        deps,
      );
    } catch (e) {
      transfer = { copied: false, reason: 'transfer failed: ' + (e && e.message) };
    }
  }
  ledger.append(ctx, {
    kind: 'limit.switch',
    tool: 'claude',
    surface: 'headless',
    account: next.account,
    owner: o.owner,
    result: 'ok',
    reason: 'limit on ' + (o.from || '?') + ' -> ' + next.account + ': ' + next.reason + '; session ' + transfer.reason,
  });
  return {
    ok: true,
    switched: true,
    account: next.account,
    reason: next.reason,
    transfer: transfer,
    untilMs: d.untilMs,
    resetsAt: d.resetsAt,
  };
}

// ---- interactive: swap the CLI login in place ---------------------------------------------------------

// A StopFailure hook saw a usage-limit answer on the session's `account`. When that account is the live
// CLI login, swap the CLI login to the next one (core.performSwitch: the same in-place swap `keyflip
// <name> --only cli` does); a running Claude Code reads the new login on its next request. The desktop
// app is NOT touched (its Code tab holds its own token for the life of its engine process).
// o: { account, text, entrypoint, sessionId, hit?, source? } (the daemon's watcher passes hit, its proof
// and source 'limit-watch'). deps.performSwitch / deps.activeAccount are the test seams.
async function switchInPlace(ctx, o, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const d = o.hit
    ? {
        limit: true,
        kind: 'quota',
        untilMs: o.hit.untilMs || null,
        resetsAt: o.hit.resetsAt || null,
        matched: o.hit.proof || null,
      }
    : detect(o.text, { nowMs: nowMs });
  if (!d.limit) return { ok: false, switched: false, reason: 'no usage-limit answer' };
  if (o.account) {
    const source = o.source || 'limit-hook';
    const hasBudget = typeof deps.lockTimeoutMs === 'number' || source === 'limit-hook';
    const budgetMs = typeof deps.lockTimeoutMs === 'number' ? deps.lockTimeoutMs : HOOK_LOCK_BUDGET_MS;
    if (hasBudget) {
      const acquireFn = (deps.lock && deps.lock.acquire) || lock.acquire;
      try {
        const probe = await acquireFn(ctx.configDir, { resource: 'pace-pick', timeoutMs: budgetMs });
        probe.release();
      } catch (e) {
        if (lock.isBusy(e)) return { ok: false, switched: false, deferred: true, reason: 'deferred: lock busy' };
        throw e;
      }
    }
    let n;
    try {
      n = await pace.noteLimit(ctx, o.account, 'quota', {
        untilMs: d.untilMs || undefined,
        source: source,
        matched: d.matched,
        sessionId: o.sessionId,
        entrypoint: o.entrypoint,
        nowMs: nowMs,
      });
    } catch (e) {
      if (lock.isBusy(e)) return { ok: false, switched: false, deferred: true, reason: 'deferred: lock busy' };
      throw e;
    }
    ledger.append(ctx, {
      kind: 'pace.limit',
      tool: 'claude',
      account: o.account,
      surface: 'cli',
      result: 'quota',
      reason: pace.evidenceReason(o.hit ? 'spent pool (limit watcher)' : 'spent pool (StopFailure hook)', n),
    });
  }
  const next = await pickNext(ctx, o.account, Object.assign({}, deps, { nowMs: nowMs }));
  const desktop = o.entrypoint === 'claude-desktop';
  if (!next.account) {
    ledger.append(ctx, {
      kind: 'limit.switch',
      tool: 'claude',
      surface: 'cli',
      account: o.account || undefined,
      result: 'no-account',
      reason: next.reason,
    });
    return { ok: false, switched: false, reason: next.reason };
  }
  let live = deps.activeAccount;
  if (live === undefined) {
    try {
      const core = await import('./core.js');
      const a = core.listProfiles(ctx).find(function (e) {
        return e.active;
      });
      live = a ? a.name : null;
    } catch {
      live = null;
    }
  }
  // A session on its own account directory (keyflip run) is not the live login: nothing to swap for it.
  if (o.account && live && o.account !== live) {
    ledger.append(ctx, {
      kind: 'limit.switch',
      tool: 'claude',
      surface: 'cli',
      account: o.account,
      result: 'not-live',
      reason: 'limit on ' + o.account + ', which is not the live CLI login (' + live + '); no swap',
    });
    return { ok: false, switched: false, reason: 'the session account is not the live CLI login', next: next.account };
  }
  const perform = deps.performSwitch || (await import('./core.js')).performSwitch;
  perform(ctx, next.account, { reason: 'usage limit on ' + (o.account || '?') + ' (limit hook)' });
  ledger.append(ctx, {
    kind: 'limit.switch',
    tool: 'claude',
    surface: 'cli',
    account: next.account,
    result: 'ok',
    reason:
      'limit on ' +
      (o.account || '?') +
      ' -> ' +
      next.account +
      ': ' +
      next.reason +
      (desktop ? '; desktop Code tab needs: keyflip ' + next.account + ' --only app, then a new session' : ''),
  });
  return { ok: true, switched: true, account: next.account, reason: next.reason, desktop: desktop };
}

// ---- the daemon's watcher ----------------------------------------------------------------------------

function watchStatePath(ctx) {
  return path.join(ctx.configDir, 'limit-watch.json');
}
function readWatch(ctx) {
  try {
    return JSON.parse(fs.readFileSync(watchStatePath(ctx), 'utf8')) || {};
  } catch {
    return {};
  }
}

async function liveAccountOf(ctx) {
  try {
    const core = await import('./core.js');
    const a = core.listProfiles(ctx).find(function (e) {
      return e.active;
    });
    return a ? a.name : null;
  } catch {
    return null;
  }
}

// One pass (keyflipd runs it every minute while the setting is on): has the live CLI account just hit its
// real limit? Two proofs count: Claude Code wrote a rate-limit line into a transcript since this login went
// live (limitsignal), or the account's own reading says 100 % used. Either swaps the CLI login to the next
// account (switchInPlace). Nothing here looks at a percentage below 100.
// deps: limitSignal, readings (cached usage rows), activeAccount, plus switchInPlace's seams.
async function watch(ctx, o, deps) {
  o = o || {};
  deps = deps || {};
  const nowMs = typeof o.nowMs === 'number' ? o.nowMs : Date.now();
  if (!(o.force || enabled(ctx, deps.env))) return { state: 'off' };
  const st = readWatch(ctx);
  const live = deps.activeAccount !== undefined ? deps.activeAccount : await liveAccountOf(ctx);
  if (!live) return { state: 'idle', reason: 'no live CLI account' };
  let hit = null;
  let proof = null;
  try {
    const sig = deps.limitSignal || limitsignal.recentLimitHit;
    const h = await sig(ctx, { nowMs: nowMs, activeAccount: live });
    if (h && h.at && !(st.lastHitAt && Date.parse(h.at) <= Date.parse(st.lastHitAt))) {
      hit = {
        at: h.at,
        resetsAt: h.resetsAt || null,
        untilMs: h.resetsAt ? Date.parse(h.resetsAt) : null,
        sessionId: h.sessionId || null,
        entrypoint: h.entrypoint || null,
      };
      proof = 'transcript limit line at ' + h.at + (h.kind ? ' (' + h.kind + ', ' + (h.source || '?') + ')' : '');
    }
  } catch {
    /* a broken signal never breaks the watcher */
  }
  if (!hit) {
    try {
      const rows = deps.readings || (await pace.readAccounts(ctx, { cached: true, nowMs: nowMs, accounts: [live] }));
      const r = rows.filter(function (x) {
        return x.account === live;
      })[0];
      if (r && typeof r.used === 'number' && r.used >= 100) {
        hit = {
          at: new Date(nowMs).toISOString(),
          resetsAt: r.resetsAt || null,
          untilMs: r.resetsAt ? Date.parse(r.resetsAt) : null,
        };
        proof = 'weekly reading at ' + r.used + '%' + (r.readAt ? ' (read ' + r.readAt + ')' : '');
      }
    } catch {
      /* no reading */
    }
  }
  if (!hit) return { state: 'idle', account: live };
  if (st.lastTryAt && nowMs - st.lastTryAt < 10 * 60000 && st.lastTryAccount === live)
    return {
      state: 'waiting',
      account: live,
      reason: 'no account to move to yet (tried ' + new Date(st.lastTryAt).toISOString() + ')',
    };
  hit.proof = proof;
  const r = await switchInPlace(
    ctx,
    {
      account: live,
      hit: hit,
      entrypoint: o.entrypoint || hit.entrypoint || undefined,
      sessionId: hit.sessionId || undefined,
      source: 'limit-watch',
    },
    Object.assign({}, deps, { nowMs: nowMs, activeAccount: live }),
  );
  if (r && r.deferred) {
    return Object.assign({ state: 'deferred', from: live, proof: proof }, r);
  }
  const next = { lastHitAt: hit.at };
  if (!r.switched) {
    next.lastTryAt = nowMs;
    next.lastTryAccount = live;
  }
  try {
    fs.writeFileSync(watchStatePath(ctx), JSON.stringify(next) + '\n', { mode: 0o600 });
  } catch {
    /* best effort */
  }
  return Object.assign({ state: r.switched ? 'switched' : 'stuck', from: live, proof: proof }, r);
}

export {
  watch,
  detect,
  readSince,
  enabled,
  rank,
  pickNext,
  transferSession,
  switchHeadless,
  switchInPlace,
  QUOTA_RES,
  HOOK_LOCK_BUDGET_MS,
};
