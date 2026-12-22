// The provider usage panel: every provider the owner uses, every account and pool, in one row shape —
// used, left, the unit, the reset time, the source and its age — or the exact reason there is no
// reading (not installed, no session, no key, the provider gives no usage API). Never a guess.
//
// Readers, by who reads best:
//   keyflip   its own readers (src/quotatable.js): the saved Claude accounts, Codex session logs,
//             Antigravity pools, the Kiro IDE log, the Console API credits.
//   codexbar  CodexBar's CLI (github.com/steipete/CodexBar, MIT, Peter Steinberger and contributors),
//             when installed: `codexbar usage --provider <id> --format json`. keyflip runs it as an
//             external program and reads its JSON; no CodexBar source is copied (see CREDITS.md). It
//             runs only on a live read (`keyflip quota --all --live`, keyflipd's usage part) and the
//             result is cached in <configDir>/codexbar-usage.json (0600) for every other read.
//             Providers whose login keyflip manages (Claude, Codex) are not handed to CodexBar by
//             default: its readers may refresh a login, and keyflip never writes credentials here.
//   keysmith  the x-ratelimit headers keysmith records (~/.polyctl/keysmith/ratelimits.json) and the
//             list of its sources (id, kind, disabled, whether a key is set — never the key).
//   pools     what only `keyflip pools` reads (src/poolspanel.js): recorded readings, keysmith's spend caps and
//             request counts, and the compute group.
//
// Every string in a row passes secretscan before it leaves this module.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import * as _quotatable from './quotatable.js';
import * as _provusage from './provusage.js';
import * as _secretscan from './secretscan.js';
import * as _config from './config.js';
import * as _kirokeys from './kirokeys.js';
import { atomicWrite } from './fsutil.js';

const CACHE_FILE = 'codexbar-usage.json';
const SNAPSHOT_FILE = 'usage-panel.json';
const SNAPSHOT_MAX_MS = 7 * 24 * 3600 * 1000;
const NEAR_PCT = 80;
const CODEXBAR_TIMEOUT_MS = 45000;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UNITS = ['pct', 'credits', 'usd', 'requests', 'tokens', 'hours'];
const SOURCES = ['live', 'last-known', 'estimated', 'web', 'ui', 'manual', 'seed', 'codexbar', 'keysmith'];

// Every provider of the work item, in panel order. `codexbar`: CodexBar's provider id. `keysmith`:
// which keysmith source ids belong to the provider.
const PROVIDERS = [
  { id: 'claude', label: 'Claude', reader: 'keyflip' },
  { id: 'codex', label: 'Codex / ChatGPT', reader: 'keyflip', codexbar: 'codex' },
  { id: 'gemini', label: 'Gemini CLI', reader: 'codexbar', codexbar: 'gemini' },
  { id: 'antigravity', label: 'Antigravity (agy)', reader: 'keyflip', codexbar: 'antigravity' },
  { id: 'kiro', label: 'Kiro', reader: 'keyflip', codexbar: 'kiro' },
  { id: 'qoder', label: 'Qoder', reader: 'codexbar', codexbar: 'qoder' },
  { id: 'cursor', label: 'Cursor', reader: 'codexbar', codexbar: 'cursor' },
  { id: 'copilot', label: 'Copilot', reader: 'codexbar', codexbar: 'copilot' },
  { id: 'opencode', label: 'opencode', reader: 'codexbar', codexbar: 'opencode' },
  { id: 'tokenrouter', label: 'TokenRouter', reader: 'keysmith', keysmith: /^tokenrouter(?:-|$)/ },
  { id: 'openrouter', label: 'OpenRouter', reader: 'keysmith', keysmith: /^openrouter(?:-|$)/, codexbar: 'openrouter' },
  { id: 'groq', label: 'Groq', reader: 'keysmith', keysmith: /^groq(?:-|$)/, codexbar: 'groq' },
  { id: 'mistral', label: 'Mistral', reader: 'keysmith', keysmith: /^mistral(?:-|$)/, codexbar: 'mistral' },
  { id: 'cloudflare', label: 'Cloudflare Workers AI', reader: 'keysmith', keysmith: /^cloudflare(?:-|$)/ },
  { id: 'kilo', label: 'Kilo', reader: 'keysmith', keysmith: /^kilo(?:-|$)/, codexbar: 'kilo' },
  { id: 'deepseek', label: 'DeepSeek', reader: 'keysmith', keysmith: /^deepseek(?:-|$)/ },
  { id: 'api', label: 'Claude Console API credits', reader: 'keyflip' },
];

// CodexBar provider ids keyflip hands to CodexBar unless panel.codexbarProviders says otherwise.
// Claude, Codex and Kiro are left out: keyflip manages their logins, and CodexBar's readers run their
// CLIs or OAuth clients, which may refresh and rewrite a login behind keyflip (and race a switch).
const DEFAULT_CODEXBAR = ['gemini', 'qoder', 'cursor', 'copilot', 'opencode', 'openrouter', 'groq', 'mistral', 'kilo'];

// Why a provider has no usage reading even with a key, in words the owner can act on.
// Logins keyflip manages: never handed to CodexBar by default.
const MANAGED = ['claude', 'codex', 'kiro'];

// keyflip never reads a keysmith key, so it cannot call a provider's own usage or balance endpoint.
const KEYSMITH_NO_READING =
  "keysmith holds the key, but keyflip does not read keysmith keys for the provider's usage or balance endpoint, and keysmith has recorded no x-ratelimit headers for this source yet";

// ---- small helpers -----------------------------------------------------------------------------------

function cfg(ctx, key, def) {
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null || v === '' ? def : v;
  } catch {
    return def;
  }
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function ageOf(at, nowMs) {
  const t = typeof at === 'number' ? at : Date.parse(String(at || ''));
  return Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null;
}

/** One string, safe to show: no secret shape, no e-mail address, no home path. */
function cleanText(s, ctx) {
  if (s === null || s === undefined) return s;
  let t = _secretscan.redactShapes(String(s)).text;
  if (_secretscan.looksSecret(t)) return _secretscan.REDACTED;
  const home = (ctx && ctx.home) || os.homedir();
  if (home && home.length > 1) t = t.split(home).join('~');
  t = t.replace(EMAIL_RE, '<email>');
  return t.length > 400 ? t.slice(0, 397) + '...' : t;
}

function stateOf(r) {
  if (r.used === null) return 'unknown';
  if (r.unit === 'pct') {
    if (r.used >= 100 || (r.left !== null && r.left <= 0)) return 'out';
    if (r.used >= NEAR_PCT) return 'near';
    return 'ok';
  }
  if (r.left !== null && r.left <= 0) return 'out';
  if (r.left !== null && r.used !== null && r.used + r.left > 0 && (r.used / (r.used + r.left)) * 100 >= NEAR_PCT)
    return 'near';
  return 'ok';
}

/**
 * The one row shape every reader produces. Unknown units and sources fall back to safe values; every
 * string is cleaned (guardRow), a row without a reading carries its reason.
 */
function panelRow(f, ctx) {
  const unit = UNITS.indexOf(f.unit) !== -1 ? f.unit : 'pct';
  let used = num(f.used);
  let left = num(f.left);
  if (unit === 'pct') {
    if (used !== null) used = Number(used.toFixed(2));
    if (left === null && used !== null) left = Number(Math.max(0, 100 - used).toFixed(2));
    if (left !== null) left = Number(left.toFixed(2));
  } else if (unit === 'credits' || unit === 'requests' || unit === 'tokens') {
    if (used !== null) used = Math.round(used);
    if (left !== null) left = Math.round(left);
  } else {
    if (used !== null) used = Number(used.toFixed(2));
    if (left !== null) left = Number(left.toFixed(2));
  }
  const row = {
    provider: String(f.provider),
    account: String(f.account == null ? 'default' : f.account),
    pool: String(f.pool == null ? 'default' : f.pool),
    used: used,
    left: used === null ? null : left,
    unit: unit,
    resetsAt: used === null ? null : isoOrNull(f.resetsAt),
    source: SOURCES.indexOf(f.source) !== -1 ? f.source : 'last-known',
    ageSeconds: num(f.ageSeconds) === null ? null : Math.max(0, Math.round(f.ageSeconds)),
  };
  if (used === null) row.reason = String(f.reason || 'no reading');
  if (f.note) row.note = String(f.note);
  row.state = f.state || stateOf(row);
  return guardRow(row, ctx);
}

/** No secret-shaped value ever reaches a row: every string field is cleaned. */
function guardRow(row, ctx) {
  const out = {};
  Object.keys(row).forEach(function (k) {
    const v = row[k];
    out[k] = typeof v === 'string' ? cleanText(v, ctx) : v;
  });
  return out;
}

// ---- CodexBar's CLI ----------------------------------------------------------------------------------

function onPath(name, env) {
  const dirs = String((env && env.PATH) || process.env.PATH || '').split(path.delimiter);
  for (let i = 0; i < dirs.length; i++) {
    if (!dirs[i]) continue;
    const p = path.join(dirs[i], name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Where CodexBar's CLI is: panel.codexbarPath, `codexbar` on PATH, or the app's bundled helper. */
function codexbarBinary(ctx, deps) {
  deps = deps || {};
  if (typeof deps.codexbarPath === 'string' || deps.codexbarPath === null) return deps.codexbarPath;
  const set = cfg(ctx, 'panel.codexbarPath', '');
  if (set) return fs.existsSync(set) ? set : null;
  const found = onPath('codexbar', deps.env);
  if (found) return found;
  const helper = '/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI';
  return (ctx && ctx.platform ? ctx.platform : process.platform) === 'darwin' && fs.existsSync(helper) ? helper : null;
}

function enabledCodexbar(ctx, deps) {
  if (deps && Array.isArray(deps.codexbarProviders)) return deps.codexbarProviders.slice();
  const raw = cfg(ctx, 'panel.codexbarProviders', DEFAULT_CODEXBAR.join(','));
  return String(raw)
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean);
}

function windowPool(slot, w, labels) {
  const label = labels && typeof labels[slot] === 'string' && labels[slot] ? labels[slot] : null;
  if (label) return label;
  return num(w.windowMinutes) !== null ? _provusage.windowNameForMinutes(w.windowMinutes) : slot;
}

/**
 * One CodexBar usage entry ({ provider, source, usage | error }) -> panel rows. Pure; `provider` is
 * keyflip's provider id, `at` the time of the reading (ISO or ms).
 */
function parseCodexbar(entry, provider, at, nowMs, ctx, account) {
  const acct = account || 'default';
  const ageSeconds = ageOf(at, nowMs);
  if (!entry || typeof entry !== 'object') {
    return [
      panelRow(
        { provider: provider, account: acct, pool: '-', source: 'codexbar', reason: 'codexbar gave no entry' },
        ctx,
      ),
    ];
  }
  if (entry.error || !entry.usage) {
    const msg = (entry.error && (entry.error.message || entry.error.kind)) || 'no usage in the reply';
    return [
      panelRow(
        {
          provider: provider,
          account: acct,
          pool: '-',
          source: 'codexbar',
          ageSeconds: ageSeconds,
          reason: 'codexbar: ' + msg,
        },
        ctx,
      ),
    ];
  }
  const u = entry.usage;
  const labels = entry.rateWindowLabels || {};
  const readAt = u.updatedAt || at;
  const age = ageOf(readAt, nowMs);
  const rows = [];
  const seen = [];
  const push = function (pool, w) {
    const used = num(w && w.usedPercent);
    if (used === null) return;
    const key =
      used.toFixed(4) + '|' + (w.resetsAt || '') + '|' + (num(w.windowMinutes) === null ? '' : w.windowMinutes);
    if (seen.indexOf(key) !== -1) return;
    seen.push(key);
    const resetMs = w.resetsAt ? Date.parse(String(w.resetsAt)) : NaN;
    // A window that reset after the reading says nothing about now.
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      rows.push(
        panelRow(
          {
            provider: provider,
            account: acct,
            pool: pool,
            source: 'codexbar',
            ageSeconds: age,
            reason: 'the window reset at ' + new Date(resetMs).toISOString() + ', after the last codexbar reading',
          },
          ctx,
        ),
      );
      return;
    }
    rows.push(
      panelRow(
        {
          provider: provider,
          account: acct,
          pool: pool,
          used: used,
          unit: 'pct',
          resetsAt: w.resetsAt,
          source: 'codexbar',
          ageSeconds: age,
        },
        ctx,
      ),
    );
  };
  ['primary', 'secondary', 'tertiary'].forEach(function (slot) {
    if (u[slot] && typeof u[slot] === 'object') push(windowPool(slot, u[slot], labels), u[slot]);
  });
  (Array.isArray(u.extraRateWindows) ? u.extraRateWindows : []).forEach(function (x) {
    if (x && x.window) push(String(x.title || x.id || 'window'), x.window);
  });
  const cost = u.providerCost;
  const costResetMs = cost && cost.resetsAt ? Date.parse(String(cost.resetsAt)) : NaN;
  if (
    cost &&
    num(cost.limit) !== null &&
    cost.limit > 0 &&
    num(cost.used) !== null &&
    !(Number.isFinite(costResetMs) && costResetMs <= nowMs)
  ) {
    rows.push(
      panelRow(
        {
          provider: provider,
          account: acct,
          pool: 'cost' + (cost.period ? ' (' + cost.period + ')' : ''),
          used: cost.used,
          left: Math.max(0, cost.limit - cost.used),
          unit: 'usd',
          resetsAt: cost.resetsAt,
          source: 'codexbar',
          ageSeconds: age,
        },
        ctx,
      ),
    );
  }
  if (!rows.length) {
    rows.push(
      panelRow(
        {
          provider: provider,
          account: acct,
          pool: '-',
          source: 'codexbar',
          ageSeconds: age,
          reason: 'codexbar returned no usage window',
        },
        ctx,
      ),
    );
  }
  return rows;
}

function cachePath(ctx) {
  return path.join(ctx.configDir, CACHE_FILE);
}

function readCache(ctx) {
  try {
    const d = JSON.parse(fs.readFileSync(cachePath(ctx), 'utf8'));
    return d && typeof d === 'object' && d.providers && typeof d.providers === 'object' ? d : null;
  } catch {
    return null;
  }
}

function runCodexbar(bin, id, deps) {
  if (deps && typeof deps.runCodexbar === 'function') return deps.runCodexbar(bin, id);
  const r = spawnSync(bin, ['usage', '--provider', id, '--format', 'json', '--json-only', '--no-color'], {
    encoding: 'utf8',
    timeout: CODEXBAR_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) return { error: r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message };
  return { stdout: r.stdout || '' };
}

/**
 * Ask CodexBar for each enabled provider and keep what it said (entries only, cleaned of secrets) in
 * the cache. Returns { installed, bin, at, providers: { id: { at, entry } } }.
 */
function refreshCodexbar(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const bin = codexbarBinary(ctx, deps);
  if (!bin) return { installed: false, at: new Date(nowMs).toISOString(), providers: {} };
  const out = { installed: true, at: new Date(nowMs).toISOString(), providers: {} };
  enabledCodexbar(ctx, deps).forEach(function (id) {
    let entry;
    const res = runCodexbar(bin, id, deps) || {};
    if (res.error) entry = { provider: id, error: { message: String(res.error) } };
    else {
      try {
        const parsed = JSON.parse(String(res.stdout || '').trim() || 'null');
        entry = Array.isArray(parsed)
          ? parsed.find(function (e) {
              return e && e.provider === id;
            }) || parsed[0]
          : parsed;
      } catch {
        entry = { provider: id, error: { message: 'codexbar printed no JSON' } };
      }
    }
    out.providers[id] = { at: out.at, entry: scrubEntry(entry, ctx) };
  });
  try {
    if (ctx && ctx.configDir) atomicWrite(cachePath(ctx), JSON.stringify(out, null, 2) + '\n', 0o600);
  } catch {
    /* the reading is still returned */
  }
  return out;
}

// Keep only what the panel reads from an entry; identities (e-mail, account ids) are dropped.
function scrubEntry(e, ctx) {
  if (!e || typeof e !== 'object') return null;
  const win = function (w) {
    if (!w || typeof w !== 'object') return null;
    return { usedPercent: num(w.usedPercent), resetsAt: isoOrNull(w.resetsAt), windowMinutes: num(w.windowMinutes) };
  };
  const out = { provider: String(e.provider || ''), source: typeof e.source === 'string' ? e.source : null };
  if (e.error) out.error = { message: cleanText(String(e.error.message || e.error.kind || 'error'), ctx) };
  if (e.usage && typeof e.usage === 'object') {
    const u = e.usage;
    out.usage = {
      updatedAt: isoOrNull(u.updatedAt),
      primary: win(u.primary),
      secondary: win(u.secondary),
      tertiary: win(u.tertiary),
      extraRateWindows: (Array.isArray(u.extraRateWindows) ? u.extraRateWindows : []).slice(0, 20).map(function (x) {
        return {
          id: cleanText(String((x && x.id) || ''), ctx),
          title: cleanText(String((x && x.title) || ''), ctx),
          window: win(x && x.window),
        };
      }),
      providerCost:
        u.providerCost && typeof u.providerCost === 'object'
          ? {
              used: num(u.providerCost.used),
              limit: num(u.providerCost.limit),
              currencyCode:
                typeof u.providerCost.currencyCode === 'string' ? u.providerCost.currencyCode.slice(0, 8) : null,
              period: typeof u.providerCost.period === 'string' ? cleanText(u.providerCost.period, ctx) : null,
              resetsAt: isoOrNull(u.providerCost.resetsAt),
            }
          : null,
    };
    if (e.rateWindowLabels && typeof e.rateWindowLabels === 'object') {
      out.rateWindowLabels = {};
      ['primary', 'secondary', 'tertiary'].forEach(function (k) {
        if (typeof e.rateWindowLabels[k] === 'string') out.rateWindowLabels[k] = cleanText(e.rateWindowLabels[k], ctx);
      });
    }
  }
  return out;
}

/** CodexBar's state for a read: live (runs it) or from the cache. */
function codexbarState(ctx, deps) {
  deps = deps || {};
  if (deps.codexbar) return deps.codexbar;
  if (deps.live) return refreshCodexbar(ctx, deps);
  const bin = codexbarBinary(ctx, deps);
  const cache = readCache(ctx);
  return { installed: !!bin, at: cache ? cache.at : null, providers: (cache && cache.providers) || {}, cached: true };
}

// ---- keysmith ----------------------------------------------------------------------------------------

function keysmithConfigPath(ctx, env) {
  env = env || {};
  if (env.KEYSMITH_CONFIG) return env.KEYSMITH_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(ctx.home || os.homedir(), '.config');
  return path.join(base, 'keysmith', 'config.json');
}

/** keysmith's sources: id, kind, disabled and whether a key is set. Never a key or its reference. */
function keysmithSources(ctx, deps) {
  deps = deps || {};
  if (Array.isArray(deps.keysmithSources)) return deps.keysmithSources;
  let d;
  try {
    d = JSON.parse(fs.readFileSync(keysmithConfigPath(ctx, deps.env || {}), 'utf8'));
  } catch {
    return null;
  }
  const a = d && d.adapters;
  if (!a || typeof a !== 'object') return [];
  const list = Array.isArray(a)
    ? a.map(function (x) {
        return [x && x.id, x];
      })
    : Object.keys(a).map(function (k) {
        return [k, a[k]];
      });
  return list
    .filter(function (p) {
      return typeof p[0] === 'string' && p[1] && typeof p[1] === 'object';
    })
    .map(function (p) {
      return {
        id: p[0],
        kind: String(p[1].kind || ''),
        disabled: p[1].disabled === true,
        hasKey: !!(p[1].apiKey || p[1].apiKeyEnv),
      };
    });
}

function keysmithLimitRows(ctx, provider, src, nowMs) {
  let entries;
  try {
    entries = _provusage.ratelimitEntries(ctx).entries;
  } catch {
    entries = null;
  }
  const e = (entries || []).find(function (x) {
    return x.source === src.id;
  });
  if (!e) return null;
  const r = _provusage.ratelimitRead(e, {
    now: function () {
      return nowMs;
    },
  });
  const age = r.raw && typeof r.raw.ageSeconds === 'number' ? r.raw.ageSeconds : null;
  if (!r.windows.length)
    return [
      panelRow(
        {
          provider: provider,
          account: src.id,
          pool: '-',
          source: 'keysmith',
          ageSeconds: age,
          reason:
            age !== null && age > 24 * 3600
              ? 'the last x-ratelimit headers are older than a day'
              : 'the recorded x-ratelimit headers carry no limit',
        },
        ctx,
      ),
    ];
  return r.windows.map(function (w) {
    // A window that reset since the headers were recorded says nothing about now.
    const resetMs = w.resetsAt ? Date.parse(String(w.resetsAt)) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= nowMs)
      return panelRow(
        {
          provider: provider,
          account: src.id,
          pool: w.name,
          source: 'keysmith',
          ageSeconds: age,
          reason:
            'the window reset at ' + new Date(resetMs).toISOString() + ', after the last recorded x-ratelimit headers',
        },
        ctx,
      );
    return panelRow(
      {
        provider: provider,
        account: src.id,
        pool: w.name,
        used: w.usedPct,
        unit: 'pct',
        resetsAt: w.resetsAt,
        source: 'keysmith',
        ageSeconds: age,
      },
      ctx,
    );
  });
}

// ---- assembling the panel ----------------------------------------------------------------------------

function fromQuota(q, provider, ctx) {
  return panelRow(
    {
      provider: provider,
      account: q.account === '-' ? 'default' : q.account,
      pool: q.pool === '-' ? '-' : q.pool,
      used: q.used,
      left: q.left,
      unit: q.unit,
      resetsAt: q.resetsAt,
      source: q.source,
      ageSeconds: q.ageSeconds,
      reason: q.reason,
    },
    ctx,
  );
}

function kiroLists(ctx, deps) {
  if (deps.kiro) return deps.kiro;
  const out = { accounts: [], keys: [] };
  try {
    // listAccounts reads account folders only; listKeys with noLength never opens a Keychain item.
    const k = deps._kiro;
    out.accounts = (k ? k.listAccounts(ctx) : []).map(function (a) {
      return a.name;
    });
    out.keys = (deps._kiroapikey ? deps._kiroapikey.listKeys(ctx, { noLength: true, run: ctx.run }) : []).map(
      function (x) {
        return { account: x.account, present: !!x.present };
      },
    );
  } catch {
    /* lists stay empty */
  }
  return out;
}

/**
 * Build every panel row. deps: live (run CodexBar, and keyflip's own live readers), nowMs, quotaRows
 * (instead of quotatable.buildRows), codexbar (a ready state), keysmithSources, kiro ({ accounts,
 * keys }), codexbarProviders, codexbarPath, runCodexbar, env.
 */
async function collect(ctx, deps) {
  deps = Object.assign({}, deps || {});
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  deps.nowMs = nowMs;
  if (!deps.kiro && !deps._kiro) {
    deps._kiro = await import('./kiro.js');
    deps._kiroapikey = await import('./kiroapikey.js');
  }
  let quota;
  try {
    quota = Array.isArray(deps.quotaRows) ? deps.quotaRows : await _quotatable.buildRows(ctx, { live: !!deps.live });
  } catch (e) {
    quota = [];
    deps.quotaError = String((e && e.message) || e);
  }
  let extra = [];
  let countRow = null; // set when keysmith's request log could be read
  try {
    const pp = await import('./poolspanel.js');
    const got = await pp.read(ctx, deps);
    extra = got.rows;
    if (got.countsRead) countRow = pp.countRow;
  } catch (e) {
    extra = [{ provider: 'pools', reason: 'keyflip pools readers failed: ' + String((e && e.message) || e) }];
  }
  const takeExtra = function (match) {
    const mine = extra.filter(match);
    extra = extra.filter((r) => mine.indexOf(r) === -1);
    return mine;
  };
  // A Console account with a recorded reading, or the "no account is set up" row beside one, needs no second row.
  const consoleAccounts = extra.filter((r) => r.provider === 'api').map((r) => r.account);
  if (consoleAccounts.length)
    quota = quota.filter(
      (q) => q.tool !== 'api' || q.used !== null || (q.account !== '-' && consoleAccounts.indexOf(q.account) === -1),
    );
  const cb = codexbarState(ctx, deps);
  const cbOn = enabledCodexbar(ctx, deps);
  const ks = keysmithSources(ctx, deps);
  const kiro = kiroLists(ctx, deps);
  const used = new Set();
  const rows = [];

  const quotaFor = function (tool) {
    return quota.filter(function (q, i) {
      if (q.tool !== tool) return false;
      used.add(i);
      return true;
    });
  };
  const cbRows = function (p, account) {
    if (!p.codexbar) return { rows: [], why: null };
    if (cbOn.indexOf(p.codexbar) === -1)
      return {
        rows: [],
        why:
          'the codexbar reader is off for ' +
          p.id +
          (MANAGED.indexOf(p.codexbar) !== -1
            ? ': CodexBar would run the ' + p.id + ' login keyflip manages and may refresh it'
            : '') +
          ' (config panel.codexbarProviders)',
      };
    if (!cb.installed) return { rows: [], why: 'codexbar not installed (brew install steipete/tap/codexbar)' };
    let hit = cb.providers && cb.providers[p.codexbar];
    const hitMs = hit ? Date.parse(String(hit.at || '')) : NaN;
    if (hit && (!Number.isFinite(hitMs) || nowMs - hitMs > SNAPSHOT_MAX_MS)) hit = null; // older than a week
    if (!hit) return { rows: [], why: 'codexbar has not been asked yet (keyflip quota --all --live)' };
    const got = parseCodexbar(hit.entry, p.id, hit.at, nowMs, ctx, account);
    const readings = got.filter(function (r) {
      return r.used !== null;
    });
    return readings.length ? { rows: readings, why: null } : { rows: [], why: got[0] && got[0].reason };
  };
  const reasonRow = function (p, account, why) {
    rows.push(
      panelRow({ provider: p.id, account: account || 'default', pool: '-', source: 'last-known', reason: why }, ctx),
    );
  };

  PROVIDERS.forEach(function (p) {
    const own = quotaFor(p.id);
    const ownRead = own.filter(function (q) {
      return q.used !== null;
    });
    const ownWhy = own.length ? own[0].reason || null : null;

    if (p.id === 'kiro') {
      // The IDE log reading is the IDE's account; kiro-cli's own reading comes through CodexBar.
      own.forEach(function (q) {
        rows.push(
          fromQuota(Object.assign({}, q, { account: q.account === 'default' ? 'kiro-ide' : q.account }), 'kiro', ctx),
        );
      });
      const c = cbRows(p, 'kiro-cli');
      c.rows.forEach(function (r) {
        rows.push(r);
      });
      if (!c.rows.length && c.why) reasonRow(p, 'kiro-cli', c.why);
      kiro.accounts.forEach(function (name) {
        reasonRow(
          p,
          name,
          'no reading per saved account: Kiro reports usage only for the account signed in to kiro-cli or the IDE (the kiro-cli and kiro-ide rows)',
        );
      });
      kiro.keys.forEach(function (k) {
        const rec = takeExtra((r) => r.provider === 'kiro' && r.account === k.account);
        if (rec.length)
          return rec.forEach((r) =>
            rows.push(panelRow(Object.assign({}, r, { account: 'api-key:' + k.account }), ctx)),
          );
        reasonRow(
          p,
          'api-key:' + k.account,
          k.present
            ? _kirokeys.NOT_READ.replace('<name>', k.account)
            : 'no key: the Keychain item of this Kiro API key is missing',
        );
      });
      return;
    }

    if (p.reader === 'keysmith') {
      const mine = (ks || []).filter(function (s) {
        return p.keysmith.test(s.id);
      });
      let got = 0;
      const c = cbRows(p);
      const counted = takeExtra((r) => r.provider === p.id);
      counted.forEach(function (r) {
        rows.push(panelRow(r, ctx));
        got++;
      });
      mine.forEach(function (s) {
        const lim = keysmithLimitRows(ctx, p.id, s, nowMs);
        if (lim) {
          lim.forEach(function (r) {
            rows.push(r);
          });
          got += lim.length;
          return;
        }
        if (counted.some((r) => r.account === s.id)) return; // its request count is its reading
        if (p.id === 'deepseek' && s.hasKey && countRow) {
          rows.push(panelRow(countRow(s.id, 0, 0, 0), ctx));
          got++;
          return;
        }
        reasonRow(
          p,
          s.id,
          !s.hasKey
            ? 'no key: keysmith source ' + s.id + ' has no key set'
            : (s.disabled ? 'disabled in keysmith; ' : '') +
                KEYSMITH_NO_READING +
                (c.why && !c.rows.length ? '; ' + c.why : ''),
        );
        got++;
      });
      c.rows.forEach(function (r) {
        rows.push(r);
      });
      ownRead.forEach(function (q) {
        rows.push(fromQuota(q, p.id, ctx));
      });
      if (!got && !c.rows.length && !ownRead.length) {
        const parts = [
          ks === null ? 'keysmith is not set up (no config)' : 'no key: keysmith holds no ' + p.label + ' source',
        ];
        if (c.why) parts.push(c.why);
        reasonRow(p, 'default', parts.join('; '));
      }
      return;
    }

    if (p.reader === 'codexbar') {
      const c = cbRows(p);
      c.rows.forEach(function (r) {
        rows.push(r);
      });
      ownRead.forEach(function (q) {
        rows.push(fromQuota(q, p.id, ctx));
      });
      if (!c.rows.length && !ownRead.length) {
        const parts = [];
        if (c.why) parts.push(c.why);
        if (ownWhy) parts.push('keyflip: ' + ownWhy);
        if (!parts.length) parts.push('codexbar reader is off for ' + p.id + ' (config panel.codexbarProviders)');
        reasonRow(p, 'default', parts.join('; '));
      }
      return;
    }

    // keyflip's own reader first; CodexBar only where keyflip has no reading and it is enabled.
    own.forEach(function (q) {
      rows.push(fromQuota(q, p.id, ctx));
    });
    const more = takeExtra((r) => r.provider === p.id);
    more.forEach((r) => rows.push(panelRow(r, ctx)));
    if (!ownRead.length) {
      const c = cbRows(p);
      c.rows.forEach(function (r) {
        rows.push(r);
      });
    }
    if (!own.length && !more.length)
      reasonRow(p, 'default', _quotatable.explainMissing(ctx, p.id, deps) || 'no reader for this provider');
  });

  // Anything else keyflip read (EVREN, keysmith limits, manual records) keeps its row.
  quota.forEach(function (q, i) {
    if (used.has(i)) return;
    rows.push(fromQuota(q, q.tool === 'evren' || q.tool === 'keysmith-limits' ? 'keysmith' : q.tool, ctx));
  });
  extra.forEach((r) => rows.push(panelRow(r, ctx)));
  if (deps.quotaError) reasonRow({ id: 'keyflip' }, 'default', 'keyflip readers failed: ' + deps.quotaError);

  // A live read is kept (rows only) so a cached read still shows what only a live reader sees (agy's
  // language server, the claude.ai session): a provider with no reading now takes the last live rows.
  let merged = rows;
  if (deps.live) writeSnapshot(ctx, nowMs, rows);
  else if (deps.snapshot !== false) merged = withSnapshot(rows, deps.snapshotData || readSnapshot(ctx), nowMs, ctx);

  return {
    at: new Date(nowMs).toISOString(),
    codexbar: { installed: !!cb.installed, at: cb.at || null, providers: cbOn },
    rows: merged,
    providers: summarize(merged),
  };
}

function snapshotPath(ctx) {
  return path.join(ctx.configDir, SNAPSHOT_FILE);
}

function writeSnapshot(ctx, nowMs, rows) {
  if (!ctx || !ctx.configDir) return;
  try {
    const keep = rows.filter(function (r) {
      return r.used !== null;
    });
    atomicWrite(snapshotPath(ctx), JSON.stringify({ at: new Date(nowMs).toISOString(), rows: keep }) + '\n', 0o600);
  } catch {
    /* the read itself is still returned */
  }
}

function readSnapshot(ctx) {
  try {
    const d = JSON.parse(fs.readFileSync(snapshotPath(ctx), 'utf8'));
    return d && Array.isArray(d.rows) && typeof d.at === 'string' ? d : null;
  } catch {
    return null;
  }
}

/**
 * The rows of a provider × account that has no reading now are replaced by its rows from the last live
 * read, aged by the time since; a pool whose reset has passed keeps no number. Every other row stays as
 * it is (other accounts, their reasons). Pure.
 */
function withSnapshot(rows, snap, nowMs, ctx) {
  if (!snap || !Array.isArray(snap.rows)) return rows;
  const snapMs = Date.parse(snap.at);
  if (!Number.isFinite(snapMs) || nowMs - snapMs > SNAPSHOT_MAX_MS || snapMs > nowMs) return rows;
  const extra = Math.round((nowMs - snapMs) / 1000);
  const keyOf = function (r) {
    return r.provider + '\u0000' + r.account;
  };
  const present = {};
  const readNow = {};
  rows.forEach(function (r) {
    present[keyOf(r)] = true;
    if (r.used !== null) readNow[keyOf(r)] = true;
  });
  const fromSnap = {};
  snap.rows.forEach(function (r) {
    if (!r || typeof r !== 'object' || r.used === null || r.used === undefined) return;
    const k = keyOf(r);
    if (!present[k] || readNow[k]) return;
    const resetMs = r.resetsAt ? Date.parse(String(r.resetsAt)) : NaN;
    const age = (typeof r.ageSeconds === 'number' ? r.ageSeconds : 0) + extra;
    const row =
      Number.isFinite(resetMs) && resetMs <= nowMs
        ? panelRow(
            {
              provider: r.provider,
              account: r.account,
              pool: r.pool,
              source: r.source,
              ageSeconds: age,
              reason: 'the window reset at ' + new Date(resetMs).toISOString() + ', after the last live reading',
            },
            ctx,
          )
        : panelRow(Object.assign({}, r, { ageSeconds: age }), ctx);
    (fromSnap[k] = fromSnap[k] || []).push(row);
  });
  const out = [];
  const done = {};
  rows.forEach(function (r) {
    const k = keyOf(r);
    const sub = fromSnap[k];
    if (!sub) return out.push(r);
    if (done[k]) return;
    done[k] = true;
    sub.forEach(function (x) {
      out.push(x);
    });
  });
  return out;
}

const STATE_RANK = { out: 3, near: 2, ok: 1, unknown: 0 };

/** One line per provider with its most critical pool, and its accounts. */
function summarize(rows) {
  const order = PROVIDERS.map(function (p) {
    return p.id;
  });
  const by = {};
  rows.forEach(function (r) {
    (by[r.provider] = by[r.provider] || []).push(r);
  });
  return Object.keys(by)
    .sort(function (a, b) {
      const ia = order.indexOf(a) === -1 ? 999 : order.indexOf(a);
      const ib = order.indexOf(b) === -1 ? 999 : order.indexOf(b);
      return ia - ib || a.localeCompare(b);
    })
    .map(function (id) {
      const list = by[id];
      const read = list.filter(function (r) {
        return r.used !== null;
      });
      const critical = read.length
        ? read.reduce(function (a, b) {
            const ra = STATE_RANK[a.state];
            const rb = STATE_RANK[b.state];
            if (rb !== ra) return rb > ra ? b : a;
            const pa = a.unit === 'pct' ? a.used : -1;
            const pb = b.unit === 'pct' ? b.used : -1;
            return pb > pa ? b : a;
          })
        : list[0];
      const meta = PROVIDERS.find(function (p) {
        return p.id === id;
      });
      const accounts = [];
      list.forEach(function (r) {
        if (accounts.indexOf(r.account) === -1) accounts.push(r.account);
      });
      return {
        id: id,
        label: meta ? meta.label : id,
        state: critical.state,
        critical: critical,
        accounts: accounts.map(function (a) {
          return {
            account: a,
            rows: list.filter(function (r) {
              return r.account === a;
            }),
          };
        }),
      };
    });
}

// ---- text and menu-bar renderings --------------------------------------------------------------------

function fmtUntil(iso, nowMs) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((t - nowMs) / 60000));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + (m % 60) + 'm' : (m % 60) + 'm';
}

function fmtValue(r) {
  if (r.used === null) return '?';
  if (r.unit === 'pct') return r.used + '%';
  if (r.unit === 'usd') return '$' + r.used + (r.left !== null ? ' ($' + r.left + ' left)' : '');
  return r.used + ' ' + r.unit + (r.left !== null ? ' (' + r.left + ' left)' : '');
}

function fmtAge(s) {
  if (s === null || s === undefined) return '';
  if (s < 90) return s + 's';
  if (s < 5400) return Math.round(s / 60) + 'm';
  if (s < 172800) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

function renderText(panel) {
  const nowMs = Date.parse(panel.at) || Date.now();
  const lines = [];
  panel.rows.forEach(function (r) {
    const parts = [r.provider, r.account, r.pool, fmtValue(r)];
    if (r.used !== null && r.resetsAt) parts.push('resets in ' + fmtUntil(r.resetsAt, nowMs));
    parts.push(r.source + (r.ageSeconds !== null ? ' ' + fmtAge(r.ageSeconds) + ' ago' : ''));
    if (r.used === null) parts.push(r.reason);
    if (r.note) parts.push('- ' + r.note);
    lines.push(parts.join('  '));
  });
  lines.push('codexbar: ' + (panel.codexbar.installed ? 'installed' : 'not installed'));
  return lines.join('\n');
}

const COLORS = { ok: '#2e7d32', near: '#b26a00', out: '#c62828', unknown: '#757575' };
const ICONS = { ok: '●', near: '◐', out: '○', unknown: '◌' };

function clip(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// A line starting with '-' would read as a deeper level or a separator.
function xbarSafe(s) {
  return String(s == null ? '' : s)
    .replace(/\|/g, '/')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^-+/, '');
}

/**
 * The SwiftBar/xbar plugin format: the title, then one line per provider with its most critical pool
 * and a submenu per account; then pace and the "needs you" items. Read-only: no line runs a command.
 */
function renderXbar(panel, extra) {
  extra = extra || {};
  const nowMs = Date.parse(panel.at) || Date.now();
  const worst = panel.providers.reduce(function (a, p) {
    return STATE_RANK[p.state] > STATE_RANK[a] ? p.state : a;
  }, 'unknown');
  const claude = panel.providers.find(function (p) {
    return p.id === 'claude';
  });
  const title = 'kf ' + (claude && claude.critical && claude.critical.used !== null ? claude.critical.used + '%' : '?');
  const out = [xbarSafe(title) + ' | color=' + COLORS[worst], '---'];
  panel.providers.forEach(function (p) {
    const c = p.critical;
    const val =
      c.used === null
        ? 'unknown'
        : fmtValue(c) + ' ' + c.pool + (c.resetsAt ? ', resets in ' + fmtUntil(c.resetsAt, nowMs) : '');
    out.push(xbarSafe(ICONS[p.state] + ' ' + p.label + ': ' + val) + ' | color=' + COLORS[p.state]);
    p.accounts.forEach(function (a) {
      out.push('--' + xbarSafe(a.account));
      a.rows.forEach(function (r) {
        const head = r.pool === '-' ? '' : r.pool + ': ';
        const line =
          r.used === null
            ? head + clip(r.reason, 160)
            : head + fmtValue(r) + (r.resetsAt ? ', resets in ' + fmtUntil(r.resetsAt, nowMs) : '');
        out.push(
          '----' +
            xbarSafe(line) +
            ' | color=' +
            COLORS[r.state] +
            (r.used === null ? '' : ' | tooltip=' + xbarSafe(r.source + ' ' + fmtAge(r.ageSeconds) + ' ago')),
        );
      });
    });
  });
  const pace = extra; // keyflipd.paceData: { accounts, next, notices }
  if (pace && Array.isArray(pace.accounts) && pace.accounts.length) {
    out.push('---', 'Pace');
    pace.accounts.forEach(function (a) {
      out.push(
        '--' +
          xbarSafe(
            a.account +
              ': ' +
              a.recommendation +
              (a.hoursToReset !== null && a.hoursToReset !== undefined ? ', reset in ' + a.hoursToReset + ' h' : ''),
          ),
      );
    });
    if (pace.next) out.push('--' + xbarSafe('next job: ' + (pace.next.account || 'none') + ' — ' + pace.next.reason));
  }
  const notices = extra.notices || [];
  out.push('---', 'Needs you (' + notices.length + ')' + (notices.length ? ' | color=' + COLORS.near : ''));
  notices.forEach(function (n) {
    out.push('--' + xbarSafe(cleanText(n.text + (n.fix ? ' — ' + n.fix : ''), null)));
  });
  out.push(
    '---',
    xbarSafe(
      'read ' +
        panel.at.slice(0, 16).replace('T', ' ') +
        'Z · codexbar ' +
        (panel.codexbar.installed ? 'on' : 'not installed'),
    ),
  );
  return out.join('\n');
}

export {
  PROVIDERS,
  DEFAULT_CODEXBAR,
  CACHE_FILE,
  SNAPSHOT_FILE,
  withSnapshot,
  NEAR_PCT,
  panelRow,
  guardRow,
  cleanText,
  stateOf,
  parseCodexbar,
  scrubEntry,
  codexbarBinary,
  refreshCodexbar,
  codexbarState,
  keysmithSources,
  collect,
  summarize,
  renderText,
  renderXbar,
};
