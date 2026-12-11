// Every quota pool on the machine in one reading: Claude accounts (5h / weekly / Fable), Antigravity (agy) groups,
// Kiro credits, Codex, keysmith gateway spend caps (Console API, failover, TokenRouter, DeepSeek, ...), Qoder credits
// and hand-recorded API credits with their expiry dates.
//
// Display rules (owner, Nov-Dec 2026): USED first, then what is left; API credits as exact numbers with their expiry;
// Qoder has no expiry; pools that would expire unused are flagged, soonest first. keyflip only MEASURES here: nothing in
// this file stops, throttles or switches anything.
//
// Every reader is injectable (deps.readers[name]) and failure-isolated: one broken reader yields one row with a reason,
// never an exception. Secrets are never read into a row (credential files are not opened; only counters are).
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as _quotatable from './quotatable.js';
import * as _agyusage from './agyusage.js';
import * as _odometer from './odometer.js';
import * as _provusage from './provusage.js';
import * as _toolusage from './toolusage.js';
import * as _exceptions from './exceptions.js';
import * as _history from './history.js';
import * as _journal from './kfagent/journal.js';
import * as _failover from './failover.js';

// under its own folder: a *.json file next to the account files would be read as a saved account
const RECORDS_FILE = path.join('pools', 'records.json');
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const STALE_LIVE_S = 30 * 60; // a live reader older than this is shown as stale
const EXPIRY_HORIZON_MS = 7 * DAY_MS; // "will expire unused" looks this far ahead
const EXPIRY_ALERT_MS = 48 * HOUR_MS; // exception: expiring within 48 h ...
const EXPIRY_ALERT_UNUSED_PCT = 30; // ... with more than 30 % unused
const BURN_ALERT_USED_PCT = 80; // exception: weekly pool above 80 % used ...
const BURN_ALERT_WEEK_FRACTION = 0.6; // ... before 60 % of its week has passed
const PY_TIMEOUT_MS = 70 * 1000;

const HERE = path.dirname(fileURLToPath(import.meta.url));

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function numOr(v, d) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}
function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1)) return null; // 1970 epoch placeholders are no date
  return new Date(ms).toISOString();
}
function nowOf(ctx, deps) {
  if (deps && typeof deps.now === 'function') return deps.now();
  if (deps && typeof deps.nowMs === 'number') return deps.nowMs;
  if (ctx && typeof ctx.now === 'function') {
    const v = ctx.now();
    const ms = typeof v === 'number' ? v : Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function pctOf(used, total) {
  return total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : null;
}

// One normalised pool. unit: pct | usd | credits | req. kind: window (renews), balance (expires), spend (a cap over a period).
function makePool(f, nowMs) {
  const unit = ['pct', 'usd', 'credits', 'req'].indexOf(f.unit) !== -1 ? f.unit : 'pct';
  let used = numOr(f.used, null);
  let left = numOr(f.left, null);
  let total = numOr(f.total, null);
  if (unit === 'pct') {
    if (used === null && left !== null) used = round2(100 - left);
    if (left === null && used !== null) left = round2(100 - used);
    if (total === null && used !== null) total = 100;
  } else {
    if (total !== null && used !== null && left === null) left = round2(Math.max(0, total - used));
    if (total !== null && left !== null && used === null) used = round2(Math.max(0, total - left));
    if (total === null && used !== null && left !== null) total = round2(used + left);
  }
  const usedPct = unit === 'pct' ? used : used !== null && total ? pctOf(used, total) : null;
  const resetsAt = isoOrNull(f.resetsAt);
  const expiresAt = isoOrNull(f.expiresAt);
  const asOf = isoOrNull(f.asOf);
  const ageSeconds = asOf ? Math.max(0, Math.round((nowMs - Date.parse(asOf)) / 1000)) : null;
  let state = f.state || (used === null && left === null && !f.spendOnly ? 'unknown' : 'live');
  const resetMs = Date.parse(isoOrNull(f.resetsAt) || '');
  if (state === 'live' && f.kind !== 'spend' && Number.isFinite(resetMs) && resetMs < nowMs) {
    state = 'stale'; // the reading predates its own reset: the figure no longer holds
    f = Object.assign({}, f, { reason: f.reason || 'reading is from before its reset' });
  }
  if (state === 'live' && ageSeconds !== null && ageSeconds > (f.staleAfterS || STALE_LIVE_S)) state = 'stale';
  const p = {
    source: String(f.source),
    account: String(f.account || 'default'),
    pool: String(f.pool),
    label: f.label || String(f.source) + ' ' + String(f.account || 'default') + ' ' + String(f.pool),
    kind: f.kind || 'window',
    unit: unit,
    used: used,
    left: left,
    total: total,
    usedPct: usedPct === null ? null : round2(usedPct),
    resetsAt: resetsAt,
    expiresAt: expiresAt,
    noExpiry: !!f.noExpiry,
    asOf: asOf,
    ageSeconds: ageSeconds,
    state: state,
  };
  if (f.reason) p.reason = String(f.reason);
  if (f.note) p.note = String(f.note);
  if (f.overage) p.overage = round2(f.overage);
  // "Will expire unused": something is lost at the reset or expiry, it is near, and a real share is still unused.
  // A 5-hour window renews all the time and is never flagged.
  const endMs = Date.parse(expiresAt || resetsAt || '');
  p.endsAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : null;
  p.unusedPct = usedPct === null ? null : round2(100 - usedPct);
  p.willExpireUnused =
    !p.noExpiry &&
    state !== 'unknown' &&
    p.pool !== '5h' &&
    Number.isFinite(endMs) &&
    endMs > nowMs &&
    endMs - nowMs <= EXPIRY_HORIZON_MS &&
    p.unusedPct !== null &&
    p.unusedPct > EXPIRY_ALERT_UNUSED_PCT &&
    (f.kind !== 'spend' || !!expiresAt);
  return p;
}

// ---------------------------------------------------------------------------------------------------- readers
function authish(reason) {
  return /no-token|no OAuth access token|unauth|expired|401|403|re-?login|sign(ed)?[- ]?out|login required|not logged/i.test(
    String(reason || ''),
  );
}

async function readClaude(ctx, nowMs, deps) {
  const rows = await _quotatable.buildRows(ctx, deps && deps.quotaDeps ? deps.quotaDeps : {});
  const out = [];
  rows
    .filter(function (r) {
      return r.tool === 'claude';
    })
    .forEach(function (r) {
      const asOf =
        r.ageSeconds !== null && r.ageSeconds !== undefined
          ? new Date(nowMs - r.ageSeconds * 1000).toISOString()
          : null;
      const bad = r.used === null;
      out.push(
        makePool(
          {
            source: 'claude',
            account: r.account,
            pool: r.pool,
            used: r.used,
            left: r.left,
            unit: 'pct',
            resetsAt: r.resetsAt,
            asOf: asOf,
            staleAfterS: 2 * 3600,
            state: bad ? (authish(r.reason) ? 'auth-error' : 'unknown') : 'live', // the refresh daemon keeps the cache fresh; makePool marks it stale by age
            reason: r.reason,
          },
          nowMs,
        ),
      );
    });
  return out;
}

const AGY_GROUP_LABEL = { gemini: 'Gemini models', claude_gpt: 'Claude and GPT models' };

async function readAgy(ctx, nowMs, deps) {
  const res = await _agyusage.readUsage(
    ctx,
    Object.assign({ writeMeta: false, now: () => nowMs }, (deps && deps.agy) || {}),
  );
  if (!res || res.status !== 'ok') {
    return [
      makePool(
        { source: 'agy', account: 'default', pool: 'usage', state: 'unknown', reason: 'agy /usage not readable' },
        nowMs,
      ),
    ];
  }
  const out = [];
  Object.keys(res.groups).forEach(function (gk) {
    const g = res.groups[gk];
    Object.keys(g.windows).forEach(function (wk) {
      const w = g.windows[wk];
      if (w.disabled) return;
      out.push(
        makePool(
          {
            source: 'agy',
            account: AGY_GROUP_LABEL[gk] || g.name || gk,
            pool: wk,
            used: w.used,
            left: w.left,
            unit: 'pct',
            resetsAt: w.resetsAt,
            asOf: res.readAt,
          },
          nowMs,
        ),
      );
    });
  });
  if (res.credits !== null && res.credits !== undefined) {
    const c = typeof res.credits === 'number' ? res.credits : numOr(res.credits && res.credits.remaining, null);
    if (c !== null) {
      out.push(
        makePool(
          {
            source: 'agy',
            account: 'default',
            pool: 'credits',
            kind: 'balance',
            unit: 'credits',
            left: c,
            asOf: res.readAt,
            noExpiry: true,
            note: 'agy shows the balance only, no total',
          },
          nowMs,
        ),
      );
    }
  }
  return out;
}

function keysmithDir(ctx, deps) {
  return (deps && deps.keysmithDir) || path.join((ctx && ctx.home) || os.homedir(), '.local', 'share', 'keysmith');
}
function keysmithConfig(ctx, deps) {
  const p =
    (deps && deps.keysmithConfig) || path.join((ctx && ctx.home) || os.homedir(), '.config', 'keysmith', 'config.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}

// Kiro: keysmith's credit guard keeps the figure kiro-cli's /usage reported for every login. Only counters are read.
async function readKiro(ctx, nowMs, deps) {
  let d;
  try {
    d = JSON.parse(fs.readFileSync(path.join(keysmithDir(ctx, deps), 'credit-guard.json'), 'utf8'));
  } catch {
    return [
      makePool(
        {
          source: 'kiro',
          account: 'kiro-cli',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'credit-guard.json unreadable',
        },
        nowMs,
      ),
    ];
  }
  const best = {};
  Object.keys(d.logins || {}).forEach(function (k) {
    const v = d.logins[k] || {};
    const rd = v.reading || {};
    if (typeof rd.used !== 'number' || typeof rd.limit !== 'number') return;
    const key = k.split('#').pop();
    if (!best[key] || (v.at || 0) > (best[key].at || 0)) best[key] = { at: v.at || 0, rd: rd };
  });
  const seen = {};
  const list = Object.keys(best)
    .map((k) => best[k])
    .filter(function (b) {
      // a reading whose reset day has passed belongs to an earlier month: a newer one replaces it
      const r = Date.parse(b.rd.resetsOn || '');
      return !(Number.isFinite(r) && r < nowMs);
    })
    .sort((a, b) => b.at - a.at);
  const out = [];
  list.forEach(function (b, i) {
    const sig = b.rd.used + '|' + b.rd.limit + '|' + b.rd.resetsOn;
    if (seen[sig]) return;
    seen[sig] = true;
    out.push(
      makePool(
        {
          source: 'kiro',
          account: 'kiro-cli' + (list.length > 1 ? '-' + (i + 1) : ''),
          pool: 'monthly',
          kind: 'balance',
          unit: 'credits',
          used: b.rd.used,
          total: b.rd.limit,
          left: Math.max(0, round2(b.rd.limit - b.rd.used)),
          overage: b.rd.used > b.rd.limit ? b.rd.used - b.rd.limit : 0,
          resetsAt: b.rd.resetsOn,
          asOf: new Date(b.at).toISOString(),
          staleAfterS: 2 * 3600,
        },
        nowMs,
      ),
    );
  });
  if (!out.length) {
    out.push(
      makePool(
        {
          source: 'kiro',
          account: 'kiro-cli',
          pool: 'monthly',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'no current reading in the credit guard',
        },
        nowMs,
      ),
    );
  }
  return out;
}

// Codex rows come from two places. The API reading keyflip keeps in <configDir>/tool-usage.json (written by
// `keyflip quota` and the daemon; the account's own usage endpoint, no model call) measures the whole account,
// other users' spend included. The local session record (`$CODEX_HOME/sessions`) is only the last rate-limit
// snapshot Codex itself wrote on this machine, so it is the fallback: it is used for a pool the cache has no
// row for, and a snapshot whose window already reset is never shown as a figure (its percentage is for a
// window that no longer exists). This function reads the cache; it makes no network call.
function codexApiRows(ctx, nowMs) {
  let cache = {};
  try {
    cache = _toolusage.readCache(ctx) || {};
  } catch {
    cache = {};
  }
  const entries = cache.codex && typeof cache.codex === 'object' ? cache.codex : {};
  const rows = [];
  Object.keys(entries)
    .sort()
    .forEach(function (slug) {
      const e = entries[slug];
      if (!e || typeof e !== 'object' || typeof e.used !== 'number' || !Number.isFinite(e.used)) return;
      const readAt = isoOrNull(e.readAt);
      const resetMs = Date.parse(isoOrNull(e.resetsAt) || '');
      const base = {
        source: 'codex',
        account: slug,
        pool: e.pool === '5h' ? '5h' : 'weekly',
        unit: 'pct',
        resetsAt: e.resetsAt,
        asOf: readAt,
        staleAfterS: 2 * 3600,
        note: String(e.source || 'codex-api'),
      };
      if (Number.isFinite(resetMs) && resetMs < nowMs) {
        // the window reset after this reading: the old figure no longer holds, so no number is shown
        rows.push(
          makePool(Object.assign(base, { state: 'stale', reason: 'the window reset after this reading' }), nowMs),
        );
        return;
      }
      rows.push(makePool(Object.assign(base, { used: e.used }), nowMs));
    });
  return rows;
}

async function readCodex(ctx, nowMs, deps) {
  const apiRows = codexApiRows(ctx, nowMs);
  const apiPools = {};
  apiRows.forEach(function (r) {
    apiPools[r.pool] = true;
  });
  const res = await _provusage.readOne(
    ctx,
    'codex',
    Object.assign({ fetch: null, now: () => nowMs }, (deps && deps.prov) || {}),
  );
  if (!res || !res.present) return apiRows;
  if (!res.windows.length) {
    if (apiRows.length) return apiRows;
    return [
      makePool(
        {
          source: 'codex',
          account: 'default',
          pool: 'weekly',
          state: res.status === 'unauthenticated' ? 'auth-error' : 'unknown',
          reason: 'no rate-limit snapshot in the local Codex sessions',
        },
        nowMs,
      ),
    ];
  }
  const local = [];
  res.windows.forEach(function (w) {
    const pool = /5|hour/i.test(w.name) ? '5h' : 'weekly';
    if (apiPools[pool]) return; // the API reading of the same pool wins
    const resetMs = Date.parse(isoOrNull(w.resetsAt) || '');
    const fields = {
      source: 'codex',
      account: 'default',
      pool: pool,
      unit: 'pct',
      resetsAt: w.resetsAt,
      asOf: (res.raw && res.raw.capturedAt) || null,
      staleAfterS: 6 * 3600,
      note: w.name,
    };
    if (Number.isFinite(resetMs) && resetMs < nowMs) {
      local.push(
        makePool(
          Object.assign(fields, {
            state: 'unknown',
            reason: 'no Codex reading since its reset (the local session record is older than the reset)',
          }),
          nowMs,
        ),
      );
      return;
    }
    local.push(makePool(Object.assign(fields, { used: w.usedPct }), nowMs));
  });
  return apiRows.concat(local);
}

// The running keysmith gateway keeps its own cap meter for the failover key; when it answers, that figure wins.
async function gatewayCap(ctx, deps) {
  if (deps && deps.gatewayCap) return deps.gatewayCap();
  if (deps && (deps.keysmithDir || deps.noGateway)) return null;
  try {
    const p = _failover.resolvePlan(ctx, { keysmithConfig: ctx.keysmithConfig });
    const r = await _failover.gatewayReady(ctx, { plan: p, fetch: ctx.fetch });
    if (r && r.ok && r.cap && typeof r.cap.spent === 'number') return { adapter: r.cap.target, spent: r.cap.spent };
  } catch {
    /* gateway down or keychain locked: the log figure stands */
  }
  return null;
}

function readJsonlSpend(dir, sinceMinMs) {
  // Every usage.jsonl* file (the current one and the monthly rotations) -> [{ts(ms), adapter, usd}]
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^usage\.jsonl(\.\d{4}-\d{2})?$/.test(f));
  } catch {
    return out;
  }
  files.forEach(function (f) {
    let text = '';
    try {
      const full = path.join(dir, f);
      if (fs.statSync(full).mtimeMs < sinceMinMs) return;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      return;
    }
    text.split('\n').forEach(function (line) {
      if (!line || line[0] !== '{') return;
      try {
        const r = JSON.parse(line);
        const ts = Date.parse(r.ts);
        if (!Number.isFinite(ts) || ts < sinceMinMs) return;
        out.push({ ts: ts, adapter: String(r.adapter || ''), usd: numOr(r.cost && r.cost.usd, 0) });
      } catch {
        /* skip a bad line */
      }
    });
  });
  return out;
}

// keysmith: the spend caps the owner set (Console API key, failover, TokenRouter, DeepSeek, ...) measured against the
// gateway's own usage log, plus request/cost counters for the adapters that have no cap.
async function readKeysmith(ctx, nowMs, deps) {
  const cfg = keysmithConfig(ctx, deps);
  const spend = (cfg.limits && cfg.limits.spend) || {};
  const monthStart = new Date(new Date(nowMs).getFullYear(), new Date(nowMs).getMonth(), 1).getTime();
  const caps = [];
  Object.keys(spend).forEach(function (k) {
    if (k === 'adapters') {
      Object.keys(spend.adapters || {}).forEach((a) =>
        caps.push({ adapter: a, usd: spend.adapters[a], since: monthStart, until: null }),
      );
    } else if (isObj(spend[k])) {
      caps.push({
        adapter: k,
        usd: spend[k].usd,
        since: Date.parse(spend[k].since || '') || monthStart,
        until: spend[k].until || null,
      });
    }
  });
  const earliest = Math.min.apply(null, caps.map((c) => c.since).concat([monthStart, nowMs - WEEK_MS]));
  const rows = readJsonlSpend(keysmithDir(ctx, deps), earliest);
  const out = [];
  const gw = await gatewayCap(ctx, deps);
  caps.forEach(function (c) {
    let used = rows.filter((r) => r.adapter === c.adapter && r.ts >= c.since).reduce((s, r) => s + r.usd, 0);
    const fromGateway = !!(gw && gw.adapter === c.adapter);
    if (fromGateway) used = gw.spent;
    const lastTs = rows.filter((r) => r.adapter === c.adapter).reduce((m, r) => Math.max(m, r.ts), 0);
    out.push(
      makePool(
        {
          source: 'keysmith',
          account: c.adapter,
          pool: 'spend cap',
          kind: 'spend',
          unit: 'usd',
          used: round2(used),
          total: numOr(c.usd, null),
          expiresAt: c.until ? c.until + (String(c.until).length <= 10 ? 'T00:00:00Z' : '') : null,
          asOf: lastTs ? new Date(lastTs).toISOString() : new Date(nowMs).toISOString(),
          staleAfterS: 365 * 86400,
          note:
            (fromGateway ? 'reported by the running gateway' : 'summed from the gateway usage log') +
            ' since ' +
            new Date(c.since).toISOString().slice(0, 10),
        },
        nowMs,
      ),
    );
  });
  const covered = caps.map((c) => c.adapter);
  [
    ['tokenrouter', /^tokenrouter/],
    ['deepseek', /^deepseek/],
    ['evren', /^evren/],
    ['kiro', /^kiro/],
    ['agy', /^agy/],
  ].forEach(function (g) {
    const mine = rows.filter((r) => g[1].test(r.adapter) && covered.indexOf(r.adapter) === -1);
    const wk = mine.filter((r) => r.ts >= nowMs - WEEK_MS);
    out.push(
      makePool(
        {
          source: 'keysmith',
          account: g[0] + '*',
          pool: 'gateway use, 7 days',
          kind: 'spend',
          unit: 'req',
          used: wk.length,
          asOf: new Date(nowMs).toISOString(),
          spendOnly: true,
          note:
            'list value $' +
            round2(wk.reduce((s, r) => s + r.usd, 0)).toFixed(2) +
            '; requests through the gateway only',
        },
        nowMs,
      ),
    );
  });
  return out;
}

function pyReader(deps) {
  const cands = [path.join(HERE, '..', 'scripts', 'readers', 'qoder_usage.py')];
  if (deps && deps.qoderScript) cands.unshift(deps.qoderScript);
  return cands.find((p) => fs.existsSync(p)) || null;
}

function runPy(script, args, extraEnv) {
  return new Promise(function (resolve) {
    let out = '';
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    let child;
    try {
      child = spawn('python3', ['-I', script].concat(args), {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: Object.assign({}, process.env, Object.assign({ PYTHONDONTWRITEBYTECODE: '1' }, extraEnv || {})),
      });
    } catch {
      return finish(null);
    }
    const timer = setTimeout(function () {
      try {
        child.kill('SIGTERM'); // only the child this process started
      } catch {
        /* gone */
      }
      finish(null);
    }, PY_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', function () {
      clearTimeout(timer);
      try {
        finish(JSON.parse(out.slice(out.indexOf('{'))));
      } catch {
        finish(null);
      }
    });
  });
}

// Qoder: the credit panel only exists inside the interactive program; scripts/readers/qoder_usage.py drives it in a
// pseudo-terminal without sending a prompt. Qoder credits carry no expiry (owner, 19 Nov 2026).
async function readQoder(ctx, nowMs, deps) {
  const script = pyReader(deps);
  if (!script)
    return [
      makePool(
        {
          source: 'qoder',
          account: 'default',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'qoder reader script missing',
        },
        nowMs,
      ),
    ];
  const dir = path.join(ctx.configDir, 'pools');
  fs.mkdirSync(path.join(dir, 'qoder-cwd'), { recursive: true, mode: 0o700 });
  // the reader keeps its cache and its throwaway working folder inside keyflip's own config, not in another tool's
  const r = await runPy(script, ['--cached', '--max-age', '30', '--json'], {
    QODER_USAGE_CACHE: path.join(dir, 'qoder-usage.json'),
    QODER_USAGE_CWD: path.join(dir, 'qoder-cwd'),
  });
  const g = r && (r.raw_ok ? r : r.last_good);
  if (!g || typeof g.credits_total !== 'number') {
    return [
      makePool(
        {
          source: 'qoder',
          account: 'default',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: (r && r.reason) || 'qoder /usage not readable',
        },
        nowMs,
      ),
    ];
  }
  return [
    makePool(
      {
        source: 'qoder',
        account: g.plan || 'default',
        pool: 'credits',
        kind: 'balance',
        unit: 'credits',
        used: g.credits_used,
        total: g.credits_total,
        left: g.credits_left,
        expiresAt: g.expires_at || null,
        noExpiry: !g.expires_at,
        asOf: g.read_at,
        state: r.raw_ok ? 'live' : 'stale',
        staleAfterS: 2 * 3600,
      },
      nowMs,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------------- records
function recordsPath(ctx) {
  return path.join(ctx.configDir, RECORDS_FILE);
}
function readRecords(ctx) {
  try {
    const d = JSON.parse(fs.readFileSync(recordsPath(ctx), 'utf8'));
    return isObj(d) && Array.isArray(d.records) ? d.records : [];
  } catch {
    return [];
  }
}

// A hand-read figure (an API credit read off a Console page, a TokenRouter balance): exact numbers, an expiry (or
// --no-expiry), and the time it was read. Same source+account+pool replaces the earlier record.
function recordPool(ctx, input, deps) {
  const nowMs = nowOf(ctx, deps);
  const need = (k) => {
    if (!input[k]) throw new Error('missing --' + k);
    return String(input[k]);
  };
  const unit = input.unit || 'usd';
  if (['usd', 'credits', 'pct', 'req'].indexOf(unit) === -1) throw new Error('--unit must be usd, credits, pct or req');
  const num = (k) => {
    if (input[k] === undefined || input[k] === null || input[k] === '') return null;
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < 0) throw new Error('--' + k + ' must be a number >= 0');
    return n;
  };
  const rec = {
    source: need('source'),
    account: need('account'),
    pool: need('pool'),
    unit: unit,
    used: num('used'),
    left: num('left'),
    total: num('total'),
    expiresAt: input.expires ? isoOrNull(input.expires) : null,
    noExpiry: !!input.noExpiry,
    asOf: isoOrNull(input.asOf) || new Date(nowMs).toISOString(),
    note: input.note ? _journal.sanitizeText(String(input.note), ctx.home) : '',
  };
  if (input.expires && !rec.expiresAt) throw new Error('invalid --expires date');
  if (rec.used === null && rec.left === null) throw new Error('give --used or --left');
  const recs = readRecords(ctx).filter(
    (r) => !(r.source === rec.source && r.account === rec.account && r.pool === rec.pool),
  );
  recs.push(rec);
  fs.mkdirSync(path.dirname(recordsPath(ctx)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(recordsPath(ctx), JSON.stringify({ records: recs }, null, 2) + '\n', { mode: 0o600 });
  return rec;
}

async function readRecorded(ctx, nowMs) {
  return readRecords(ctx).map(function (r) {
    return makePool(
      {
        source: r.source,
        account: r.account,
        pool: r.pool,
        kind: 'balance',
        unit: r.unit,
        // a hand reading that gives only what was left: nothing was spent as of that reading
        used: r.used === null && r.left !== null && r.total === null ? 0 : r.used,
        left: r.left,
        total: r.total === null && r.used === null ? r.left : r.total,
        expiresAt: r.expiresAt,
        noExpiry: r.noExpiry,
        asOf: r.asOf,
        staleAfterS: DAY_MS / 1000, // a hand reading older than a day is shown as stale, with its age
        note: r.note,
      },
      nowMs,
    );
  });
}

// ---------------------------------------------------------------------------------------------------- the reading
const READERS = {
  claude: readClaude,
  agy: readAgy,
  kiro: readKiro,
  codex: readCodex,
  keysmith: readKeysmith,
  qoder: readQoder,
  recorded: (ctx, nowMs) => readRecorded(ctx, nowMs),
};

async function readPools(ctx, deps) {
  deps = deps || {};
  const nowMs = nowOf(ctx, deps);
  const readers = Object.assign({}, READERS, deps.readers || {});
  const skip = deps.skip || [];
  const names = Object.keys(readers).filter((n) => skip.indexOf(n) === -1);
  const lists = await Promise.all(
    names.map(async function (n) {
      try {
        const r = await readers[n](ctx, nowMs, deps);
        return Array.isArray(r) ? r : [];
      } catch (e) {
        const msg = _journal.sanitizeText(String((e && e.message) || e), ctx && ctx.home);
        return [
          makePool(
            {
              source: n,
              account: 'default',
              pool: 'reader',
              state: authish(msg) ? 'auth-error' : 'unknown',
              reason: 'reader failed: ' + msg,
            },
            nowMs,
          ),
        ];
      }
    }),
  );
  const pools = [].concat.apply([], lists);
  _odometer.annotate(ctx, pools);
  const expiring = pools
    .filter((p) => p.willExpireUnused)
    .sort((a, b) => Date.parse(a.endsAt) - Date.parse(b.endsAt))
    .map((p) => ({ label: p.label, endsAt: p.endsAt, unusedPct: p.unusedPct, left: p.left, unit: p.unit }));
  return { schemaVersion: 1, readAt: new Date(nowMs).toISOString(), pools: pools, willExpireUnused: expiring };
}

// ---------------------------------------------------------------------------------------------------- rendering
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
  return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + (hh === '00:00' ? ' ' + d.getUTCFullYear() : ' ' + hh + ' UTC');
}
function num(n, unit) {
  if (n === null || n === undefined) return '?';
  if (unit === 'usd') return '$' + Number(n).toFixed(2);
  if (unit === 'pct') return String(round2(n)).replace(/\.0+$/, '') + '%';
  return String(round2(n));
}
function fmtAge(s) {
  if (s === null || s === undefined) return 'age unknown';
  if (s < 90) return s + 's';
  if (s < 5400) return Math.round(s / 60) + 'm';
  if (s < 2 * 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

function describe(p) {
  if (p.used === null && p.left === null) return 'not read' + (p.reason ? ': ' + p.reason : '');
  if (p.used === null) return num(p.left, p.unit) + ' left';
  let s = num(p.used, p.unit) + ' used';
  if (p.unit === 'req') return s;
  if (p.left !== null) s += ', ' + num(p.left, p.unit) + ' left';
  if (p.unit !== 'pct' && p.total !== null) s += ' of ' + num(p.total, p.unit);
  if (p.usedPct !== null && p.unit !== 'pct') s += ' (' + String(round2(p.usedPct)).replace(/\.0+$/, '') + '% used)';
  if (p.overage) s += ', over the cap by ' + num(p.overage, p.unit);
  return s;
}

function renderText(snap) {
  const lines = [];
  snap.pools.forEach(function (p) {
    let when = '';
    if (p.noExpiry) when = ', no expiry';
    else if (p.expiresAt) when = ', expires ' + fmtDate(p.expiresAt);
    else if (p.resetsAt) when = ', resets ' + fmtDate(p.resetsAt);
    const flag = p.willExpireUnused ? '  [will expire unused]' : '';
    lines.push(
      p.source.padEnd(9) +
        ' ' +
        p.account.padEnd(22) +
        ' ' +
        p.pool.padEnd(18) +
        ' ' +
        describe(p) +
        when +
        '  (' +
        p.state +
        ', ' +
        fmtAge(p.ageSeconds) +
        ')' +
        flag +
        (p.note && p.kind !== 'window' ? '  - ' + p.note : ''),
    );
  });
  if (snap.willExpireUnused.length) {
    lines.push('');
    lines.push('Will expire unused (soonest first):');
    snap.willExpireUnused.forEach((e) =>
      lines.push('  ' + fmtDate(e.endsAt) + '  ' + e.label + '  ' + num(e.unusedPct, 'pct') + ' unused'),
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------- exceptions
// Three signals, each a recorded exception (and a notification through keyflip's notify settings) while it holds,
// closed again when it stops holding. Measuring only: nothing here changes a pool, an account or a running job.
function evaluate(snap, nowMs) {
  const out = [];
  snap.pools.forEach(function (p) {
    const target = p.source + ':' + p.account + ':' + p.pool;
    const endMs = Date.parse(p.endsAt || '');
    if (p.state === 'auth-error') {
      out.push({
        type: 'reader-auth-error',
        target: target,
        detail: 'reader of ' + p.label + ' cannot sign in: ' + (p.reason || 'auth error'),
      });
    }
    if (
      !p.noExpiry &&
      p.pool !== '5h' &&
      p.state !== 'unknown' &&
      Number.isFinite(endMs) &&
      endMs > nowMs &&
      endMs - nowMs <= EXPIRY_ALERT_MS &&
      p.unusedPct !== null &&
      p.unusedPct > EXPIRY_ALERT_UNUSED_PCT
    ) {
      out.push({
        type: 'pool-expiring-unused',
        target: target,
        detail:
          p.label +
          ': ' +
          num(p.unusedPct, 'pct') +
          ' unused (' +
          num(p.left, p.unit) +
          ' left) and it ends ' +
          fmtDate(p.endsAt),
      });
    }
    if (p.pool === 'weekly' && p.usedPct !== null && Number.isFinite(Date.parse(p.resetsAt || ''))) {
      const resetMs = Date.parse(p.resetsAt);
      const frac = 1 - (resetMs - nowMs) / WEEK_MS;
      if (frac >= 0 && frac < BURN_ALERT_WEEK_FRACTION && p.usedPct > BURN_ALERT_USED_PCT) {
        out.push({
          type: 'pool-burning-fast',
          target: target,
          detail:
            p.label + ': ' + num(p.usedPct, 'pct') + ' used with ' + Math.round(frac * 100) + '% of its week gone',
        });
      }
    }
  });
  return out;
}

const WATCH_TYPES = ['reader-auth-error', 'pool-expiring-unused', 'pool-burning-fast'];

async function applyExceptions(ctx, snap, nowMs, deps) {
  const want = evaluate(snap, nowMs);
  const key = (e) => e.type + '\0' + e.target;
  const wantKeys = {};
  want.forEach((e) => (wantKeys[key(e)] = true));
  const opts = { nowMs: nowMs };
  if (deps && deps.notify !== undefined) opts.notify = deps.notify;
  const raised = [];
  for (const e of want) raised.push(await _exceptions.record(ctx, e, opts));
  const closed = [];
  _exceptions.list(ctx, { open: true }).forEach(function (o) {
    if (WATCH_TYPES.indexOf(o.type) !== -1 && !wantKeys[key(o)]) {
      const c = _exceptions.close(ctx, o.type, o.target, { nowMs: nowMs, detail: 'condition no longer holds' });
      if (c) closed.push(c);
    }
  });
  return { raised: raised, closed: closed };
}

// One scheduled pass: read everything, keep the history line, raise or close the exceptions. Never stops anything.
async function watch(ctx, deps) {
  const nowMs = nowOf(ctx, deps);
  const snap = await readPools(ctx, deps);
  _odometer.update(ctx, snap.pools, nowMs);
  _odometer.annotate(ctx, snap.pools);
  _history.recordPools(ctx, snap);
  const ex = await applyExceptions(ctx, snap, nowMs, deps);
  try {
    fs.mkdirSync(path.join(ctx.configDir, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, 'agent', 'pools-last.json'), JSON.stringify({ at: snap.readAt }) + '\n', {
      mode: 0o600,
    });
  } catch {
    /* the stamp is only a throttle */
  }
  return { snapshot: snap, raised: ex.raised, closed: ex.closed };
}

// The refresh daemon calls this every pass; it does the real work at most once per interval (default one hour).
async function watchIfDue(ctx, deps) {
  const every = (deps && deps.everyMs) || HOUR_MS;
  const nowMs = nowOf(ctx, deps);
  try {
    const last = Date.parse(
      JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'agent', 'pools-last.json'), 'utf8')).at,
    );
    if (Number.isFinite(last) && nowMs - last < every - 60000) return null;
  } catch {
    /* never run: due */
  }
  return watch(ctx, deps);
}

// ---------------------------------------------------------------------------------------------------- burned unused
// What each Claude account's WEEKLY window left on the table when it reset: the share still unused at the last reading
// before the reset (owner, 2 Dec 2026: "otherwise every account burns its last ~10 %"). Measured only.
//
// samples: [{ at, account, used }] (usage-history.jsonl and the claude weekly rows of pools-history.jsonl).
// resets: { account: ISO of any known weekly reset } (the reset reader's cache, a reading's resetsAt). With a known
// reset the week boundaries are that time plus or minus whole weeks; without one a reset is seen as a fall of the used
// share by at least DROP_PCT points between two readings. A week with no reading in its last 7 days is not reported.
const DROP_PCT = 15;
function burnedUnused(samples, resets, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  resets = resets || {};
  const by = {};
  (samples || []).forEach(function (x) {
    const ms = Date.parse(x && x.at);
    if (!x || !x.account || typeof x.used !== 'number' || !Number.isFinite(ms) || ms > nowMs) return;
    (by[x.account] = by[x.account] || []).push({ ms: ms, used: x.used });
  });
  const out = [];
  Object.keys(by)
    .sort()
    .forEach(function (account) {
      const xs = by[account].sort((a, b) => a.ms - b.ms);
      const known = Date.parse(resets[account] || '');
      const ends = [];
      if (Number.isFinite(known)) {
        // every boundary between the first reading and now
        let b = known - Math.ceil((known - xs[0].ms) / WEEK_MS) * WEEK_MS;
        if (b <= xs[0].ms) b += WEEK_MS;
        for (; b <= nowMs; b += WEEK_MS) ends.push({ ms: b, how: 'reset time' });
      } else {
        for (let i = 1; i < xs.length; i++)
          if (xs[i].used + DROP_PCT <= xs[i - 1].used) ends.push({ ms: xs[i].ms, how: 'fall in use', prev: i - 1 });
      }
      ends.forEach(function (e) {
        let last = null;
        if (e.prev !== undefined) last = xs[e.prev];
        else
          for (let i = xs.length - 1; i >= 0; i--)
            if (xs[i].ms < e.ms) {
              last = xs[i];
              break;
            }
        if (!last || e.ms - last.ms > WEEK_MS) return;
        out.push({
          account: account,
          resetAt: new Date(e.ms).toISOString(),
          resetFrom: e.how,
          used: round2(last.used),
          unused: round2(Math.max(0, 100 - last.used)),
          lastReadAt: new Date(last.ms).toISOString(),
          lastReadHoursBefore: round2((e.ms - last.ms) / HOUR_MS),
        });
      });
    });
  out.sort((a, b) => Date.parse(a.resetAt) - Date.parse(b.resetAt) || (a.account < b.account ? -1 : 1));
  if (typeof opts.weeks === 'number' && opts.weeks > 0) {
    const since = nowMs - opts.weeks * WEEK_MS;
    return out.filter((r) => Date.parse(r.resetAt) >= since);
  }
  return out;
}

// The samples and known resets on this machine: usage-history.jsonl, the claude weekly rows of pools-history.jsonl,
// the reset reader's cache and the resets seen in pools-history. Only saved accounts (deps.accounts) are kept.
async function burnedInputs(ctx, deps) {
  deps = deps || {};
  let accounts = deps.accounts;
  if (!accounts) {
    try {
      accounts = (await import('./profiles.js')).list(ctx.configDir);
    } catch {
      accounts = null;
    }
  }
  const keep = (a) => !accounts || accounts.indexOf(a) !== -1;
  const samples = [];
  const resets = {};
  (deps.usage || _history.readUsage(ctx)).forEach(function (u) {
    if (u && keep(u.account) && typeof u.sevenDay === 'number')
      samples.push({ at: u.at, account: u.account, used: u.sevenDay });
  });
  (deps.poolsHistory || _history.readPoolsHistory(ctx)).forEach(function (line) {
    ((line && line.pools) || []).forEach(function (p) {
      if (!p || p.s !== 'claude' || p.p !== 'weekly' || !keep(p.a)) return;
      if (typeof p.u === 'number') samples.push({ at: line.at, account: p.a, used: p.u });
      if (p.end && !resets[p.a]) resets[p.a] = p.end;
    });
  });
  let cache = deps.resets;
  if (!cache) {
    try {
      cache = (await import('./resetread.js')).readCache(ctx);
    } catch {
      cache = {};
    }
  }
  Object.keys(cache || {}).forEach(function (a) {
    const e = cache[a];
    const iso = e && typeof e === 'object' ? e.resetsAt : e;
    if (iso && keep(a)) resets[a] = iso;
  });
  return { samples: samples, resets: resets };
}

function renderBurned(rows) {
  if (!rows.length) return 'No weekly reset seen in the history yet.';
  const lines = ['Weekly windows that reset, with what was left unused (burned unused):'];
  rows.forEach(function (r) {
    lines.push(
      '  ' +
        r.resetAt.slice(0, 16).replace('T', ' ') +
        ' UTC  ' +
        r.account.padEnd(16) +
        ' ' +
        (num(r.unused, 'pct') + ' burned unused').padEnd(20) +
        ' (' +
        num(r.used, 'pct') +
        ' used at the last reading, ' +
        r.lastReadHoursBefore +
        ' h before the reset; by ' +
        r.resetFrom +
        ')',
    );
  });
  const per = {};
  rows.forEach(function (r) {
    (per[r.account] = per[r.account] || []).push(r.unused);
  });
  lines.push('');
  Object.keys(per)
    .sort()
    .forEach(function (a) {
      const v = per[a];
      const avg = v.reduce((x, y) => x + y, 0) / v.length;
      lines.push('  ' + a.padEnd(16) + ' ' + v.length + ' week(s), on average ' + num(avg, 'pct') + ' burned unused');
    });
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------- cli
function parseFlags(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--no-expiry') o.noExpiry = true;
    else if (a.startsWith('--')) {
      o[a.slice(2).replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = args[++i];
    }
  }
  return o;
}

async function runCli(ctx, rest, io) {
  rest = rest || [];
  const sub = rest[0];
  try {
    if (sub === 'record') {
      const rec = recordPool(ctx, parseFlags(rest.slice(1)));
      if (io.JSON_MODE) return io.jsonOut({ recorded: rec });
      return io.print(
        'Recorded ' +
          rec.source +
          ' ' +
          rec.account +
          ' ' +
          rec.pool +
          ': ' +
          describe(makePool(Object.assign({ kind: 'balance' }, rec), nowOf(ctx))),
      );
    }
    if (sub === 'watch') {
      const w = await watch(ctx);
      if (io.JSON_MODE)
        return io.jsonOut({
          readAt: w.snapshot.readAt,
          pools: w.snapshot.pools.length,
          raised: w.raised,
          closed: w.closed,
        });
      return io.print(
        'Read ' +
          w.snapshot.pools.length +
          ' pools; ' +
          w.raised.length +
          ' open exception(s), ' +
          w.closed.length +
          ' closed.',
      );
    }
    if (sub === 'history') {
      const f = parseFlags(rest.slice(1));
      const weeks = f.weeks !== undefined ? parseInt(f.weeks, 10) : undefined;
      const inp = await burnedInputs(ctx);
      const rows = burnedUnused(inp.samples, inp.resets, { nowMs: nowOf(ctx), weeks: weeks });
      if (io.JSON_MODE) return io.jsonOut({ burnedUnused: rows });
      return io.print(renderBurned(rows));
    }
    const snap = await readPools(ctx);
    if (io.JSON_MODE) return io.jsonOut(snap);
    return io.print(renderText(snap));
  } catch (e) {
    return io.fail(e.message);
  }
}

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const mcpTools = [
  {
    name: 'keyflip_pools',
    title: 'Every quota pool on the machine',
    description:
      'THE quota tool for agents (the admin keeps no quota files of its own): every pool in one reading - Claude accounts (5h/weekly/Fable), Antigravity (agy) groups and credits, Kiro credits, Codex, keysmith gateway spend caps (Console API, failover, TokenRouter, DeepSeek), Qoder credits (no expiry) and recorded API credits with exact amounts and expiry dates. USED comes first, then what is left. "willExpireUnused" lists pools that end soon with a real share still unused, soonest first. Measures only; never stops or throttles anything.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: RO,
    run: async function (ctx) {
      const snap = await readPools(ctx);
      return Object.assign({}, snap, { text: renderText(snap) });
    },
  },
];

export {
  recordsPath as recordsPathForTest,
  RECORDS_FILE,
  EXPIRY_ALERT_MS,
  makePool,
  readPools,
  renderText,
  evaluate,
  applyExceptions,
  watch,
  watchIfDue,
  recordPool,
  burnedUnused,
  burnedInputs,
  renderBurned,
  runCli,
  mcpTools,
};
