// Real quota readings for Kiro, Codex and Copilot, from each tool's OWN usage source (FAB-2245), cached in
// <configDir>/tool-usage.json so quotatable.js (no network) and toolswitch.js read the same numbers.
//
//   Kiro     GET q.us-east-1.amazonaws.com/getUsageLimits with the Kiro CLI's own login (the call the IDE logs in
//            q-client.log and kiro-cli's /usage makes); `kiro-cli whoami` first, which renews the CLI token itself.
//   Codex    GET chatgpt.com/backend-api/wham/usage with the account's own auth.json token (what `codex` /status
//            shows): weekly used_percent and reset. Live account and every capture whose token is still valid;
//            a token is never refreshed here (a rotation would be an unasked login change).
//   Copilot  GET api.github.com/copilot_internal/user with a GitHub token (GITHUB_COPILOT_TOKEN, else
//            `gh auth token` when the gh CLI is signed in): premium-request quota and its reset.
//
// Every entry: { used (%), left (%), resetsAt, readAt, source, plan?, reason? }. Failures keep the previous reading
// (marked by its age) and write a reason; nothing here switches anything.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as kiro from './kiro.js';
import * as codex from './codex.js';
import * as antigravity from './antigravity.js';
import * as agyusage from './agyusage.js';
import { run as execRun } from './exec.js';

const FILE = 'tool-usage.json';
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

function filePath(ctx) {
  return path.join(ctx.configDir, FILE);
}
function readCache(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(filePath(ctx), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}
function writeCache(ctx, c) {
  try {
    atomicWrite(filePath(ctx), JSON.stringify(c) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}
function secs(v) {
  const n = num(v);
  return n === null ? null : new Date(n * 1000).toISOString();
}
async function getJson(doFetch, url, headers, timeoutMs) {
  const res = await doFetch(url, {
    headers: headers,
    signal:
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || 15000) : undefined,
  });
  if (!res || !res.ok) return { status: (res && res.status) || null, body: null };
  return { status: res.status, body: await res.json() };
}
function fetchOf(deps) {
  return deps.fetch || (!process.env.KEYFLIP_TEST_OFFLINE && typeof fetch !== 'undefined' ? fetch : null);
}

// ---- Kiro ----
function parseKiro(body) {
  const u = kiro.parseUsageLine(JSON.stringify({ output: body }));
  if (!u || u.limit === null || !(u.limit > 0)) return u ? { usage: u, used: null } : null;
  return { usage: u, used: Number(((u.current / u.limit) * 100).toFixed(2)) };
}
async function readKiro(ctx, deps) {
  deps = deps || {};
  const doFetch = fetchOf(deps);
  if (!doFetch) return { reason: 'offline' };
  const run = deps.run || execRun;
  // the CLI renews its own token when it runs (`whoami` is read-only and cheap)
  try {
    run(deps.kiroCli || 'kiro-cli', ['whoami'], undefined, { timeoutMs: 20000 });
  } catch {
    /* the token may still be valid */
  }
  const raw = kiro.readCliRaw(ctx, { run: run });
  if (!raw.present) return { reason: 'no Kiro CLI login on this machine' };
  const r = await getJson(
    doFetch,
    'https://q.us-east-1.amazonaws.com/getUsageLimits?origin=AI_EDITOR&resourceType=AGENTIC_REQUEST',
    {
      Authorization: 'Bearer ' + raw.tokenObj.access_token,
      'user-agent': 'keyflip-usage',
    },
  );
  if (!r.body)
    return { reason: 'the usage call answered HTTP ' + (r.status || '?') + ' (sign in again: kiro-cli login)' };
  const p = parseKiro(r.body);
  if (!p || p.used === null) return { reason: 'the usage answer carried no limit' };
  return {
    used: p.used,
    left: Number(Math.max(0, 100 - p.used).toFixed(2)),
    resetsAt: p.usage.resetAt
      ? new Date(p.usage.resetAt > 1e11 ? p.usage.resetAt : p.usage.resetAt * 1000).toISOString()
      : null,
    plan: p.usage.subscriptionType || null,
    detail: p.usage.current + ' / ' + p.usage.limit + ' ' + (p.usage.unit || ''),
  };
}

// ---- Codex ----
function readAuthTokens(file) {
  try {
    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = a && a.tokens;
    if (!t || !t.access_token) return null;
    let exp = null;
    try {
      const pl = JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString('utf8'));
      exp = num(pl.exp);
    } catch {
      exp = null;
    }
    return { token: t.access_token, accountId: t.account_id || '', exp: exp };
  } catch {
    return null;
  }
}
async function readCodexOne(doFetch, auth, nowMs) {
  if (!auth) return { reason: 'no readable auth.json' };
  if (auth.exp !== null && auth.exp * 1000 <= nowMs)
    return { reason: 'its saved token is expired (codex renews it the next time it runs)' };
  const r = await getJson(doFetch, 'https://chatgpt.com/backend-api/wham/usage', {
    Authorization: 'Bearer ' + auth.token,
    'chatgpt-account-id': auth.accountId,
    'user-agent': 'codex_cli_rs',
  });
  if (!r.body) return { reason: 'the usage call answered HTTP ' + (r.status || '?') };
  const rl = r.body.rate_limit || {};
  const w = rl.primary_window || rl.secondary_window;
  if (!w || num(w.used_percent) === null) return { reason: 'the usage answer carried no window' };
  const used = rl.limit_reached ? 100 : w.used_percent;
  return {
    used: used,
    left: Number(Math.max(0, 100 - used).toFixed(2)),
    resetsAt: secs(w.reset_at),
    plan: r.body.plan_type || null,
    pool: num(w.limit_window_seconds) === 18000 ? '5h' : 'weekly',
  };
}
async function readCodexAll(ctx, deps) {
  deps = deps || {};
  const doFetch = fetchOf(deps);
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const out = {};
  if (!doFetch) return out;
  let st = null;
  try {
    st = codex.status(ctx, {});
  } catch {
    st = null;
  }
  const live = st && st.live ? st.live.email : null;
  const caps = (st && st.accounts) || [];
  for (const c of caps) {
    const isLive = live && c.email === live;
    const file = isLive ? codex.authPath(ctx) : path.join(codex.accountDir(ctx, c.slug), 'auth.json');
    out[c.slug] = await readCodexOne(doFetch, readAuthTokens(file), nowMs);
    out[c.slug].live = !!isLive;
  }
  return out;
}

// ---- Copilot ----
async function copilotToken(deps) {
  if (process.env.GITHUB_COPILOT_TOKEN) return process.env.GITHUB_COPILOT_TOKEN;
  if (deps.copilotToken) return deps.copilotToken;
  try {
    const r = (deps.run || execRun)('gh', ['auth', 'token'], undefined, { timeoutMs: 8000 });
    if (r && r.code === 0 && r.stdout) return String(r.stdout).trim();
  } catch {
    /* none */
  }
  return null;
}
async function readCopilot(ctx, deps) {
  deps = deps || {};
  const doFetch = fetchOf(deps);
  if (!doFetch) return { reason: 'offline' };
  const token = await copilotToken(deps);
  if (!token) return { reason: 'no GitHub token (set GITHUB_COPILOT_TOKEN or sign the gh CLI in: gh auth login)' };
  const r = await getJson(doFetch, 'https://api.github.com/copilot_internal/user', {
    Authorization: 'token ' + token,
    'user-agent': 'keyflip-usage',
    accept: 'application/json',
  });
  if (!r.body) return { reason: 'the Copilot usage call answered HTTP ' + (r.status || '?') };
  const q =
    (r.body.quota_snapshots &&
      (r.body.quota_snapshots.premium_interactions || r.body.quota_snapshots.premium_models)) ||
    null;
  if (!q || q.unlimited || num(q.percent_remaining) === null)
    return {
      reason: q && q.unlimited ? 'the plan has unlimited premium requests' : 'the answer carried no premium quota',
      plan: r.body.copilot_plan || null,
    };
  const left = Number(q.percent_remaining.toFixed(2));
  return {
    used: Number((100 - left).toFixed(2)),
    left: left,
    resetsAt: r.body.quota_reset_date ? new Date(r.body.quota_reset_date).toISOString() : null,
    plan: r.body.copilot_plan || null,
  };
}

const AGY_FRESH_MS = 10 * 60 * 1000;

/**
 * Antigravity (`agy`): one login per machine, so one live reading per tick, for the account that is signed in
 * NOW (keychain e-mail matched to a saved capture). The numbers go to that capture's meta.json (lastUsage), which
 * is where quotatable.js and toolswitch.js read the per-account rows; the other saved accounts keep their last
 * reading (marked by its age) because agy cannot read an account that is not the signed-in one. A reading
 * younger than 10 minutes is not repeated (each costs two ~4 s agy runs). -> { slug, status, readAt?, reason? }
 */
async function readAgy(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const id = await antigravity.liveIdentity({ keychain: deps.keychain });
  if (!id.found) return { slug: null, status: 'signed-out', reason: 'agy is not signed in' };
  const slug = await antigravity.liveSlug(ctx, { keychain: deps.keychain });
  if (!slug)
    return {
      slug: null,
      status: 'unsaved',
      reason: 'the signed-in agy account is not saved: keyflip antigravity capture <name>',
    };
  const cap = antigravity.listCaptures(ctx).filter((c) => c.slug === slug)[0];
  const at = cap && cap.lastUsage && cap.lastUsage.readAt ? Date.parse(cap.lastUsage.readAt) : NaN;
  if (!deps.force && Number.isFinite(at) && nowMs - at < AGY_FRESH_MS && nowMs >= at)
    return { slug: slug, status: 'fresh', readAt: cap.lastUsage.readAt };
  const res = await agyusage.readUsage(ctx, {
    runner: deps.agyRunner,
    now: () => nowMs,
    slug: slug,
    includeCredits: deps.agyCredits !== false,
  });
  if (!res || res.status !== 'ok')
    return { slug: slug, status: 'unknown', reason: (res && res.reason) || 'agy gave no reading' };
  return { slug: slug, status: 'ok', readAt: res.readAt };
}

/** Read all of them and write the cache. -> the cache object. */
async function refreshAll(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const cache = readCache(ctx);
  const keep = function (prev, cur, source) {
    if (cur && cur.used !== undefined && cur.used !== null)
      return Object.assign({}, cur, { readAt: nowMs, source: source });
    return Object.assign(
      {},
      prev && prev.used !== undefined
        ? {
            used: prev.used,
            left: prev.left,
            resetsAt: prev.resetsAt,
            readAt: prev.readAt,
            source: prev.source,
            plan: prev.plan,
            pool: prev.pool,
          }
        : {},
      { reason: cur && cur.reason },
    );
  };
  const which = deps.only || ['kiro', 'codex', 'copilot', 'agy'];
  if (which.indexOf('kiro') !== -1)
    cache.kiro = keep(
      cache.kiro,
      await readKiro(ctx, deps).catch((e) => ({ reason: String(e.message || e) })),
      'kiro-api',
    );
  if (which.indexOf('codex') !== -1) {
    const all = await readCodexAll(ctx, deps).catch(() => ({}));
    cache.codex = cache.codex || {};
    Object.keys(all).forEach(
      (slug) =>
        (cache.codex[slug] = Object.assign(keep(cache.codex[slug], all[slug], 'codex-api'), { live: all[slug].live })),
    );
  }
  if (which.indexOf('copilot') !== -1)
    cache.copilot = keep(
      cache.copilot,
      await readCopilot(ctx, deps).catch((e) => ({ reason: String(e.message || e) })),
      'copilot-api',
    );
  if (which.indexOf('agy') !== -1) {
    const a = await readAgy(ctx, deps).catch((e) => ({ slug: null, status: 'error', reason: String(e.message || e) }));
    cache.agy = Object.assign({ checkedAt: nowMs }, a);
  }
  writeCache(ctx, cache);
  return cache;
}

export { FILE, readCache, refreshAll, readAgy, readKiro, readCodexAll, readCopilot, parseKiro };
