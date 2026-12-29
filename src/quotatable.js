// Unified quota table across Claude, Antigravity, API credits, and local providers,
// plus manual/UI recorded readings (<configDir>/quota-records.json, mode 0600).
// Read-only by default: reads caches/local files only (never triggers web/keychain/network).
import fs from 'fs';
import path from 'path';
import * as _fsutil from './fsutil.js';
import * as _profiles from './profiles.js';
import * as _usage from './usage.js';
import * as _resetread from './resetread.js';
import * as _config from './config.js';
import * as _antigravity from './antigravity.js';
import * as _agyusage from './agyusage.js';
import * as _apicredits from './apicredits.js';
import * as _provusage from './provusage.js';
import * as _journal from './kfagent/journal.js';
import * as _exceptions from './exceptions.js';
import * as _desktopsurface from './desktopsurface.js';
import * as _kiro from './kiro.js';
import * as _limitsignal from './limitsignal.js';
import * as _identity from './identity.js';
import * as _claudesources from './claudesources.js';
import * as _toolusage from './toolusage.js';
import * as _commandcode from './commandcode.js';
import { commandCodeAuthSig } from './pools.js';

const RECORDS_FILE = 'quota-records.json';
const KNOWN_TOOLS = [
  'claude',
  'antigravity',
  'api',
  'codex',
  'gemini',
  'opencode',
  'openrouter',
  'cursor',
  'copilot',
  'qoder',
  'commandcode',
];
const VALID_SOURCES = [
  'live',
  'last-known',
  'estimated',
  'web',
  'headers',
  'app-oauth',
  'limit-message',
  'ui',
  'manual',
  'seed',
];
const RECORD_SOURCES = ['ui', 'manual'];
const DEFAULT_CACHE_TTL_MS = 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

// Why a Claude account has no reading, in words a person can act on (never a guess at the numbers).
const CLAUDE_STATUS_REASONS = {
  'label-mismatch': _usage.LABEL_MISMATCH_REASON,
  'no-token':
    'the saved CLI login holds no OAuth access token (a long-lived token is inference-only and cannot read usage); `keyflip quota --live` tries the saved claude.ai browser session, else sign in fully once (keyflip add while signed in to it)',
  unsupported:
    'the usage endpoint refuses this kind of sign-in; `keyflip quota --live` tries the saved claude.ai browser session',
  'no-creds': 'no saved CLI login for this account (keyflip add while signed in to it)',
  'keychain-unreadable':
    'the Keychain could not be read just now (busy or locked); the saved login is still there and the next reading asks again',
  expired: 'the saved CLI login has expired (keyflip refresh, or sign in again)',
  throttled: 'the usage endpoint is rate-limited for now; the next reading comes after its quiet window',
};

// Every provider `keyflip quota` must account for: a reading, or the reason there is none.
const COVERED = [
  'claude',
  'codex',
  'kiro',
  'antigravity',
  'gemini',
  'copilot',
  'qoder',
  'commandcode',
  'opencode',
  'keysmith',
  'api',
];

function recordsPath(ctx) {
  return path.join(ctx.configDir, RECORDS_FILE);
}

function resolveNowMs(ctx, deps) {
  const tryVal = function (v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) return ms;
    }
    return null;
  };
  if (deps && deps.nowMs !== undefined) {
    const ms = tryVal(deps.nowMs);
    if (ms !== null) return ms;
  }
  if (deps && deps.now !== undefined) {
    const v = typeof deps.now === 'function' ? deps.now() : deps.now;
    const ms = tryVal(v);
    if (ms !== null) return ms;
  }
  if (ctx && ctx.nowMs !== undefined) {
    const ms = tryVal(ctx.nowMs);
    if (ms !== null) return ms;
  }
  if (ctx && typeof ctx.now === 'function') {
    const ms = tryVal(ctx.now());
    if (ms !== null) return ms;
  }
  return Date.now();
}

function sanitizeAccount(name, ctx) {
  const raw = _journal.sanitizeText(String(name == null ? 'default' : name), ctx && ctx.home).trim();
  if (!raw) return 'default';
  if (EMAIL_RE.test(raw)) return _profiles.sanitizeName(raw);
  return raw;
}

function sanitizeReason(msg, ctx) {
  return _journal.sanitizeText(String(msg == null ? 'unavailable' : msg), ctx && ctx.home).trim() || 'unavailable';
}

function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function ageSecondsOf(at, nowMs) {
  if (at === null || at === undefined) return null;
  const ms = typeof at === 'number' ? at : Date.parse(String(at));
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((nowMs - ms) / 1000));
}

function normalizeTool(tool) {
  const t = String(tool == null ? '' : tool)
    .trim()
    .toLowerCase();
  if (t === 'agy') return 'antigravity';
  return t;
}

function isHiddenClaudePool(tool, pool) {
  return tool === 'claude' && pool === '5h';
}

function isKnownPool(tool, pool) {
  if (typeof pool !== 'string' || !pool) return false;
  if (tool === 'claude') {
    return pool === 'weekly' || /^weekly:[a-z0-9-]+$/.test(pool);
  }
  if (tool === 'antigravity') {
    return pool === 'gemini' || pool === 'claude_gpt' || pool === 'credits';
  }
  if (tool === 'api') {
    return pool === 'credits';
  }
  return ['1h', '5h', 'five-hour', 'daily', 'weekly', 'monthly', 'credits'].indexOf(pool) !== -1;
}

function knownAccountsForTool(ctx, tool, opts) {
  if (opts && Array.isArray(opts.knownAccounts)) return opts.knownAccounts;
  if (!ctx || !ctx.configDir) return [];
  if (tool === 'claude') {
    return _profiles.list(ctx.configDir);
  }
  if (tool === 'antigravity') {
    const list = _antigravity.listCaptures(ctx).map((c) => c.slug);
    const active = _antigravity.activeSlug(ctx);
    if (active && list.indexOf(active) === -1) list.push(active);
    return list;
  }
  if (tool === 'api') {
    let apiIds = [];
    try {
      apiIds = (_apicredits.readConfig(ctx).accounts || []).map((a) => a.id).filter(Boolean);
    } catch {
      apiIds = [];
    }
    const profs = _profiles.list(ctx.configDir);
    profs.forEach(function (p) {
      if (apiIds.indexOf(p) === -1) apiIds.push(p);
    });
    return apiIds;
  }
  return [];
}

function recordKey(tool, account, pool) {
  return tool + '\0' + account + '\0' + pool;
}

// Pure read-only reader for <configDir>/quota-records.json.
function readRecords(ctx) {
  const out = Object.create(null);
  if (!ctx || !ctx.configDir) return out;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(recordsPath(ctx), 'utf8'));
  } catch {
    return out;
  }
  const list = parsed && Array.isArray(parsed.records) ? parsed.records : null;
  if (!list) return out;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const tool = normalizeTool(r.tool);
    if (KNOWN_TOOLS.indexOf(tool) === -1) continue;
    if (typeof r.account !== 'string' || !r.account || EMAIL_RE.test(r.account)) continue;
    if (!isKnownPool(tool, r.pool)) continue;
    if (RECORD_SOURCES.indexOf(r.source) === -1) continue;
    if (typeof r.used !== 'number' || !Number.isFinite(r.used) || r.used < 0) continue;
    const unit = r.unit === 'credits' || r.pool === 'credits' ? 'credits' : 'pct';
    if (unit === 'pct' && r.used > 100) continue;
    const left =
      typeof r.left === 'number' && Number.isFinite(r.left) && r.left >= 0
        ? unit === 'credits'
          ? Math.round(r.left)
          : r.left
        : null;
    const resetsAt = isoOrNull(r.resetsAt);
    const recordedAt = isoOrNull(r.recordedAt);
    out[recordKey(tool, r.account, r.pool)] = {
      tool: tool,
      account: r.account,
      pool: r.pool,
      used: unit === 'credits' ? Math.round(r.used) : r.used,
      left: left,
      unit: unit,
      resetsAt: resetsAt,
      source: r.source,
      recordedAt: recordedAt,
    };
  }
  return out;
}

function isActiveRecord(rec, nowMs) {
  if (!rec) return false;
  if (rec.resetsAt) {
    const rMs = Date.parse(rec.resetsAt);
    if (Number.isFinite(rMs) && rMs <= nowMs) return false;
  }
  return true;
}

function parseFiniteNum(val, label) {
  if (val === undefined || val === null || val === '') {
    throw new Error(label + ' must be a finite number');
  }
  const n = typeof val === 'number' ? val : Number(String(val).trim());
  if (!Number.isFinite(n)) {
    throw new Error(label + ' must be a finite number');
  }
  return n;
}

async function recordQuota(ctx, input, opts) {
  opts = opts || {};
  input = input || {};
  const tool = normalizeTool(input.tool);
  if (KNOWN_TOOLS.indexOf(tool) === -1) {
    throw new Error('unknown tool: ' + String(input.tool) + ' (expected: ' + KNOWN_TOOLS.join(', ') + ')');
  }

  const rawAccount = String(input.account == null ? '' : input.account).trim();
  if (!rawAccount || !_profiles.NAME_RE.test(rawAccount) || EMAIL_RE.test(rawAccount)) {
    throw new Error("invalid account name: '" + rawAccount + "'");
  }
  if (tool === 'claude' || tool === 'antigravity' || tool === 'api') {
    const known = knownAccountsForTool(ctx, tool, opts);
    if (known.indexOf(rawAccount) === -1) {
      throw new Error('unknown ' + tool + " account: '" + rawAccount + "'");
    }
  }

  const pool = String(input.pool == null ? '' : input.pool)
    .trim()
    .toLowerCase();
  if (!isKnownPool(tool, pool)) {
    throw new Error("invalid pool '" + pool + "' for tool '" + tool + "'");
  }

  const source = String(input.source == null ? '' : input.source)
    .trim()
    .toLowerCase();
  if (RECORD_SOURCES.indexOf(source) === -1) {
    throw new Error("invalid source '" + source + "' (expected ui or manual)");
  }

  const unit = pool === 'credits' ? 'credits' : 'pct';
  let used = parseFiniteNum(input.used, '--used');
  if (used < 0) throw new Error('--used must be >= 0');
  if (unit === 'pct' && used > 100) throw new Error('--used must be <= 100 for percentage pools');
  if (unit === 'credits') used = Math.round(used);
  else used = Number(used.toFixed(2));

  let left = null;
  if (input.left !== undefined && input.left !== null && input.left !== '') {
    left = parseFiniteNum(input.left, '--left');
    if (left < 0) throw new Error('--left must be >= 0');
    if (unit === 'pct' && left > 100) throw new Error('--left must be <= 100 for percentage pools');
    if (unit === 'credits') left = Math.round(left);
    else left = Number(left.toFixed(2));
  } else if (unit === 'pct') {
    left = Number(Math.max(0, 100 - used).toFixed(2));
  }

  let resetsAt = null;
  if (input.resetsAt !== undefined && input.resetsAt !== null && input.resetsAt !== '') {
    resetsAt = isoOrNull(input.resetsAt);
    if (!resetsAt) throw new Error("invalid --resets ISO timestamp: '" + input.resetsAt + "'");
  }

  const nowMs = resolveNowMs(ctx, opts);
  const nowIso = new Date(nowMs).toISOString();

  const existing = readRecords(ctx);
  const entry = {
    tool: tool,
    account: rawAccount,
    pool: pool,
    used: used,
    left: left,
    unit: unit,
    resetsAt: resetsAt,
    source: source,
    recordedAt: nowIso,
  };
  existing[recordKey(tool, rawAccount, pool)] = entry;

  const recordsList = Object.keys(existing)
    .sort()
    .map((k) => existing[k]);
  _fsutil.atomicWrite(recordsPath(ctx), JSON.stringify({ version: 1, records: recordsList }, null, 2) + '\n', 0o600);

  if (source === 'ui') {
    try {
      await _exceptions.record(
        ctx,
        {
          type: 'ui-only-quota',
          target: rawAccount,
          detail: tool + ' ' + pool + ' recorded from ui',
        },
        { nowMs: nowMs, notify: opts.notify },
      );
    } catch {
      /* exception logging never breaks quota record */
    }
  }

  return Object.assign({}, entry);
}

// Why a present provider gave no numbers (the reader found the tool but no usage source).
const PROVIDER_REASONS = {
  codex: 'no rate-limit snapshot in the Codex session logs (Codex writes one per turn of a signed-in session)',
  opencode: 'opencode keeps no usage file (looked for usage.json under ~/.local/share/opencode and ~/.config/opencode)',
  gemini: 'the Gemini CLI gave no usage reading (it has no documented usage command; quota shows in-session only)',
  copilot:
    'needs GITHUB_COPILOT_TOKEN in the environment for the copilot_internal/user endpoint (`keyflip quota --live`)',
  cursor: 'Cursor usage sits behind a browser session; needs CURSOR_API_KEY in the environment',
  openrouter: 'needs OPENROUTER_API_KEY in the environment',
  antigravity: 'agy gave no reading (its language server answers only while it runs)',
  evren: 'keysmith has no x-ratelimit headers recorded for EVREN',
  'keysmith-limits': 'keysmith recorded no x-ratelimit headers for its sources',
};

function onPath(name, deps) {
  if (deps && typeof deps.which === 'function') return deps.which(name);
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  return dirs.some(function (d) {
    try {
      return !!d && fs.statSync(path.join(d, name)).isFile();
    } catch {
      return false;
    }
  });
}

function homeHas(ctx, rel) {
  try {
    return !!(ctx && ctx.home) && fs.existsSync(path.join(ctx.home, rel));
  } catch {
    return false;
  }
}

// The reason a covered provider has no row at all.
function explainMissing(ctx, tool, deps) {
  const env = (deps && deps.env) || process.env;
  switch (tool) {
    case 'claude':
      return 'no Claude account is saved (keyflip add while signed in)';
    case 'codex':
      return homeHas(ctx, '.codex') || onPath('codex', deps)
        ? PROVIDER_REASONS.codex
        : 'Codex is not installed (no ~/.codex, no codex on PATH)';
    case 'kiro':
      return homeHas(ctx, '.kiro') || onPath('kiro-cli', deps)
        ? 'no usage reading: the Kiro IDE logs one (q-client.log) when it asks the service; kiro-cli keeps none on disk and asks live only in its /usage'
        : 'Kiro is not installed (no ~/.kiro, no kiro-cli on PATH)';
    case 'antigravity':
      return homeHas(ctx, path.join('.gemini', 'antigravity-cli')) || onPath('agy', deps)
        ? 'no saved Antigravity reading (keyflip antigravity capture); `keyflip quota --live` asks agy (up to 60 s)'
        : 'Antigravity is not installed (no agy on PATH)';
    case 'gemini':
      return onPath('gemini', deps)
        ? PROVIDER_REASONS.gemini
        : 'the Gemini CLI is not installed (no gemini on PATH); Antigravity pools are their own rows';
    case 'copilot':
      if (!(
        homeHas(ctx, '.copilot') ||
        homeHas(ctx, path.join('.config', 'github-copilot')) ||
        onPath('copilot', deps)
      ))
        return 'Copilot is not installed (no ~/.copilot, no copilot on PATH)';
      return env.GITHUB_COPILOT_TOKEN
        ? 'GITHUB_COPILOT_TOKEN is set: read it with `keyflip quota --live`'
        : 'the Copilot CLI keeps no usage on disk; ' + PROVIDER_REASONS.copilot;
    case 'qoder':
      return homeHas(ctx, '.qoder') || onPath('qodercli', deps)
        ? 'no cached Qoder pools reading yet; run `keyflip pools` to read Qoder credits'
        : 'Qoder is not installed (no ~/.qoder, no qodercli on PATH)';
    case 'commandcode':
      return homeHas(ctx, path.join('.commandcode', 'auth.json')) || onPath('cmd', deps)
        ? 'no cached Command Code pools reading yet; run `keyflip pools` to read Command Code usage'
        : 'Command Code is not installed (no ~/.commandcode/auth.json, no cmd on PATH)';
    case 'opencode':
      return homeHas(ctx, path.join('.local', 'share', 'opencode')) || homeHas(ctx, path.join('.config', 'opencode'))
        ? PROVIDER_REASONS.opencode
        : 'opencode is not installed';
    case 'keysmith':
      return 'keysmith has recorded no x-ratelimit headers yet (~/.polyctl/keysmith/ratelimits.json); balance endpoints of its HTTP sources are not read by keyflip';
    case 'api':
      return 'no Console API account is set up: reading the credits needs an Admin key (keyflip api add <account> --admin-key-file -)';
    default:
      return null;
  }
}

function makeRow(fields) {
  const unit = fields.unit === 'credits' ? 'credits' : fields.unit === 'usd' ? 'usd' : 'pct';
  const source = VALID_SOURCES.indexOf(fields.source) !== -1 ? fields.source : 'last-known';
  let used = typeof fields.used === 'number' && Number.isFinite(fields.used) ? fields.used : null;
  let left = typeof fields.left === 'number' && Number.isFinite(fields.left) ? fields.left : null;
  if (unit === 'credits') {
    if (used !== null) used = Math.round(used);
    if (left !== null) left = Math.round(left);
  } else if (unit === 'usd') {
    if (used !== null) used = Math.round(used * 100) / 100;
    if (left !== null) left = Math.round(left * 100) / 100;
  }
  const row = {
    tool: String(fields.tool),
    account: String(fields.account),
    pool: String(fields.pool),
    used: used,
    left: left,
    unit: unit,
    resetsAt: isoOrNull(fields.resetsAt),
    source: source,
    ageSeconds:
      typeof fields.ageSeconds === 'number' && Number.isFinite(fields.ageSeconds)
        ? Math.max(0, Math.round(fields.ageSeconds))
        : null,
  };
  if (fields.appLive === true) {
    row.appLive = true;
  }
  if (used === null && fields.reason) {
    row.reason = String(fields.reason);
  }
  return row;
}

function readCommandCodePoolCache(ctx) {
  if (!ctx || !ctx.configDir || (!ctx.home && !ctx.commandCodeHome)) return null;
  const live = _commandcode.readAuth(_commandcode.authPath(ctx));
  if (!live.present || !live.auth || typeof live.auth.apiKey !== 'string' || !live.auth.apiKey.trim()) {
    return null;
  }
  const authSig = commandCodeAuthSig(live.auth.apiKey.trim(), live.identity);
  try {
    const p = path.join(ctx.configDir, 'pools', 'commandcode-usage.json');
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.rows) || !doc.rows.length) {
      return null;
    }
    if (typeof doc.authSig !== 'string' || !doc.authSig || doc.authSig !== authSig) {
      return null;
    }
    return { readAt: isoOrNull(doc.readAt), rows: doc.rows };
  } catch {
    return null;
  }
}

const LIVE_POOL_STATES = new Set(['live', 'out']);

function isLivePoolState(state) {
  return typeof state === 'string' && LIVE_POOL_STATES.has(state);
}

function isPeriodEnded(iso, nowMs) {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= nowMs;
}

function earlierIso(a, b) {
  const isoA = isoOrNull(a);
  const isoB = isoOrNull(b);
  if (!isoA) return isoB;
  if (!isoB) return isoA;
  return Date.parse(isoA) <= Date.parse(isoB) ? isoA : isoB;
}

function normalizeQoderPoolReading(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) {
    const r = raw.find(
      (x) =>
        x &&
        typeof x === 'object' &&
        ((typeof x.used === 'number' && Number.isFinite(x.used)) ||
          (typeof x.left === 'number' && Number.isFinite(x.left))),
    );
    if (!r) return null;
    return {
      account: r.account || 'default',
      used: typeof r.used === 'number' && Number.isFinite(r.used) ? r.used : null,
      left: typeof r.left === 'number' && Number.isFinite(r.left) ? r.left : null,
      resetsAt: earlierIso(r.expiresAt, r.resetsAt),
      readAt: isoOrNull(r.asOf) || isoOrNull(r.readAt),
      fresh: r.fresh !== false && r.stale !== true && isLivePoolState(r.state),
    };
  }
  if (Array.isArray(raw.rows)) {
    const fromRows = normalizeQoderPoolReading(raw.rows);
    if (fromRows) {
      if (!fromRows.readAt) fromRows.readAt = isoOrNull(raw.at) || isoOrNull(raw.readAt);
      if (raw.fresh === false || raw.stale === true) fromRows.fresh = false;
    }
    return fromRows;
  }
  const hasResult = !!(raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result));
  const resultOk = hasResult && raw.result.raw_ok === true;
  const topOk = !hasResult && raw.raw_ok === true;
  const lastGood =
    raw.last_good && typeof raw.last_good === 'object' && !Array.isArray(raw.last_good) ? raw.last_good : null;
  const g = resultOk ? raw.result : topOk ? raw : lastGood;
  if (g && typeof g.credits_total === 'number' && Number.isFinite(g.credits_total)) {
    const used = typeof g.credits_used === 'number' && Number.isFinite(g.credits_used) ? g.credits_used : null;
    const left =
      typeof g.credits_left === 'number' && Number.isFinite(g.credits_left)
        ? g.credits_left
        : used !== null
          ? Math.max(0, g.credits_total - used)
          : null;
    return {
      account: g.plan || 'default',
      used: used,
      left: left,
      resetsAt: earlierIso(g.expires_at, g.resetsAt),
      readAt: isoOrNull(g.read_at),
      fresh: (resultOk || topOk) && raw.fresh !== false && (raw.state === undefined || isLivePoolState(raw.state)),
    };
  }
  if (
    (typeof raw.used === 'number' && Number.isFinite(raw.used)) ||
    (typeof raw.left === 'number' && Number.isFinite(raw.left))
  ) {
    return {
      account: raw.account || raw.plan || 'default',
      used: typeof raw.used === 'number' && Number.isFinite(raw.used) ? raw.used : null,
      left: typeof raw.left === 'number' && Number.isFinite(raw.left) ? raw.left : null,
      resetsAt: earlierIso(raw.expiresAt, raw.resetsAt),
      readAt: isoOrNull(raw.asOf) || isoOrNull(raw.readAt),
      fresh: raw.fresh !== false && raw.stale !== true && isLivePoolState(raw.state),
    };
  }
  return null;
}

function readQoderPoolCache(ctx) {
  if (!ctx || !ctx.configDir) return null;
  const files = [
    path.join(ctx.configDir, 'pools', 'qoder-usage.json'),
    path.join(ctx.configDir, 'pools', 'last', 'qoder.json'),
  ];
  for (let i = 0; i < files.length; i++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(files[i], 'utf8'));
      const norm = normalizeQoderPoolReading(parsed);
      if (norm && (norm.used !== null || norm.left !== null)) return norm;
    } catch {
      /* try next */
    }
  }
  return null;
}

function readUsageCacheSafe(ctx) {
  if (!ctx || !ctx.configDir) return Object.create(null);
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.create(null);
    const out = Object.create(null);
    Object.keys(parsed).forEach(function (k) {
      if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') out[k] = parsed[k];
    });
    return out;
  } catch {
    return Object.create(null);
  }
}

// The newest in-app limit message, when it belongs to `rawName` (the account the CLI is on now).
function limitHitFor(ctx, rawName, deps, nowMs) {
  try {
    if (deps.limitHit === false) return null;
    const hit =
      typeof deps.limitHit === 'function'
        ? deps.limitHit(ctx, rawName)
        : ctx && ctx.claudeDir && !process.env.KEYFLIP_TEST_OFFLINE
          ? _limitsignal.recentLimitHit(ctx, { nowMs: nowMs })
          : null;
    if (!hit) return null;
    if (typeof deps.limitHit !== 'function') {
      const live = _identity.liveSync(ctx);
      if (!live || (live.name || live.likely) !== rawName) return null;
    }
    return hit;
  } catch {
    return null;
  }
}

// What the fallback sources last said about an account (claudesources.js): why they could not read it and,
// for a dead or duplicated login, the exact step for the owner.
function sourceNote(ctx, rawName, deps) {
  try {
    const st = deps.sourcesState !== undefined ? deps.sourcesState : _claudesources.readState(ctx);
    const e = st && st[rawName];
    if (!e) return '';
    const parts = [];
    if (e.dead) parts.push('login dead: run `keyflip login ' + rawName + '`');
    else if (e.duplicateOf)
      parts.push('its saved CLI login is the same token as ' + e.duplicateOf + ': run `keyflip login ' + rawName + '`');
    if (e.lastReason && !e.dead && !e.duplicateOf) parts.push(e.lastReason);
    return parts.join('; ');
  } catch {
    return '';
  }
}

function cacheTtlOf(ctx, deps) {
  if (deps && typeof deps.cacheTtlMs === 'number' && Number.isFinite(deps.cacheTtlMs)) return deps.cacheTtlMs;
  try {
    const s = _config.get(ctx, 'usage.cacheTtlSeconds');
    if (typeof s === 'number' && Number.isFinite(s) && s >= 0) return s * 1000;
  } catch {
    /* ignore */
  }
  return DEFAULT_CACHE_TTL_MS;
}

function seedForAccount(ctx, name) {
  try {
    const raw = String(_config.get(ctx, 'autoswitch.resetSeed') || '').trim();
    if (!raw) return null;
    if (raw.indexOf('=') === -1) return isoOrNull(raw);
    const parts = raw.split(',');
    for (let i = 0; i < parts.length; i++) {
      const eq = parts[i].indexOf('=');
      if (eq !== -1 && parts[i].slice(0, eq).trim() === name) return isoOrNull(parts[i].slice(eq + 1).trim());
    }
  } catch {
    /* ignore */
  }
  return null;
}

function cachedResetFor(ctx, name, resetMap, nowMs) {
  const c = resetMap && resetMap[name];
  if (c && c.resetsAt) {
    const ms = Date.parse(c.resetsAt);
    if (Number.isFinite(ms)) {
      const rolled = _resetread.rollForward(ms, nowMs);
      const estimated = rolled !== ms;
      let src = 'last-known';
      if (estimated) src = 'estimated';
      else if (c.source === 'web' || c.source === 'chrome') src = 'web';
      else if (c.source === 'live') src = 'live';
      return {
        resetsAt: new Date(rolled).toISOString(),
        source: src,
        readAt: c.readAt || null,
      };
    }
  }
  const seed = seedForAccount(ctx, name);
  if (seed) {
    const rolled = _resetread.rollForward(Date.parse(seed), nowMs);
    return {
      resetsAt: new Date(rolled).toISOString(),
      source: 'seed',
      readAt: null,
    };
  }
  return null;
}

function pickNewerRecord(rec, cachedAtMs, nowMs) {
  if (!isActiveRecord(rec, nowMs)) return null;
  if (cachedAtMs === null || cachedAtMs === undefined) return rec;
  const recMs = rec.recordedAt ? Date.parse(rec.recordedAt) : null;
  if (recMs !== null && Number.isFinite(recMs) && recMs >= cachedAtMs) return rec;
  return null;
}

function rowFromRecord(rec, nowMs, ctx) {
  return makeRow({
    tool: rec.tool,
    account: sanitizeAccount(rec.account, ctx),
    pool: rec.pool,
    used: rec.used,
    left: rec.left,
    unit: rec.unit,
    resetsAt: rec.resetsAt,
    source: rec.source,
    ageSeconds: ageSecondsOf(rec.recordedAt, nowMs),
  });
}

async function buildRows(ctx, deps) {
  deps = deps || {};
  const nowMs = resolveNowMs(ctx, deps);
  const ttlMs = cacheTtlOf(ctx, deps);
  const rows = [];
  const keychainBudget = deps.keychainBudget || null;
  const keychainStore = ctx && ctx.store ? _usage.memoKeychainStore(ctx.store, keychainBudget) : null;

  const recordsMap = deps.records !== undefined ? deps.records : readRecords(ctx);
  const consumedRecords = Object.create(null);
  const consumeRecord = function (tool, account, pool) {
    const k = recordKey(tool, account, pool);
    consumedRecords[k] = true;
    return recordsMap[k] || null;
  };

  // ---- 1. Claude accounts ----
  const claudeAccounts = Array.isArray(deps.claudeAccounts)
    ? deps.claudeAccounts
    : ctx && ctx.configDir
      ? _profiles.list(ctx.configDir)
      : [];

  let resetMap = Object.create(null);
  try {
    resetMap =
      typeof deps.readResetCache === 'function'
        ? (await deps.readResetCache(ctx)) || Object.create(null)
        : ctx && ctx.configDir
          ? _resetread.readCache(ctx)
          : Object.create(null);
  } catch {
    resetMap = Object.create(null);
  }

  let claudeCache = null;
  let liveInfos = null;
  let claudeErr = null;
  if (claudeAccounts.length > 0 || typeof deps.readClaudeUsage === 'function') {
    if (typeof deps.readClaudeUsage === 'function') {
      try {
        claudeCache = (await deps.readClaudeUsage(ctx, claudeAccounts)) || {};
      } catch (e) {
        claudeErr = sanitizeReason((e && e.message) || e, ctx);
      }
    } else {
      // --live: run the whole ladder first, so a login the usage endpoint refuses is read from the desktop
      // app, saved claude.ai session or the rate-limit headers, and the cache below carries the source
      if (deps.live && ctx && ctx.store) {
        try {
          liveInfos = await _usage.usageForProfiles(ctx, claudeAccounts, {
            fetch: deps.fetch,
            desktopFetch: deps.desktopFetch,
            webFetch: deps.webFetch,
            probeFetch: deps.probeFetch,
            findSession: deps.findSession,
            safeStoragePassword: deps.safeStoragePassword,
            liveIdentity: deps.liveIdentity,
            liveFor: deps.liveFor,
            nowMs: nowMs,
          });
        } catch {
          /* the cache read below still answers */
        }
      }
      claudeCache = readUsageCacheSafe(ctx);
    }
  }

  if (claudeErr) {
    const acctName = claudeAccounts.length ? sanitizeAccount(claudeAccounts[0], ctx) : 'default';
    rows.push(
      makeRow({
        tool: 'claude',
        account: acctName,
        pool: 'weekly',
        used: null,
        left: null,
        unit: 'pct',
        resetsAt: null,
        source: 'last-known',
        ageSeconds: null,
        reason: claudeErr,
      }),
    );
  } else {
    claudeAccounts.forEach(function (rawName) {
      const account = sanitizeAccount(rawName, ctx);
      let entry = claudeCache && claudeCache[rawName];
      if (
        entry &&
        _usage.isForeignCacheEntry(ctx, rawName, entry, {
          nowMs: nowMs,
          liveIdentity: deps.liveIdentity,
          store: keychainStore || undefined,
        })
      ) {
        entry = {
          status: 'label-mismatch',
          reason: _usage.LABEL_MISMATCH_REASON,
          usage: null,
          lastGood: null,
        };
      }
      if (!entry && liveInfos && liveInfos[rawName]) {
        entry = liveInfos[rawName];
      }
      const resetFallback = cachedResetFor(ctx, rawName, resetMap, nowMs);
      const hasLiveUsage = !!(entry && entry.status === 'ok' && entry.usage);
      const usageObj = entry ? entry.usage || entry.lastGood || null : null;
      const atMs = entry
        ? hasLiveUsage && typeof entry.at === 'number'
          ? entry.at
          : hasLiveUsage && typeof entry.readAt === 'number'
            ? entry.readAt
            : typeof entry.lastGoodAt === 'number'
              ? entry.lastGoodAt
              : typeof entry.at === 'number'
                ? entry.at
                : null
        : null;
      // a reading the saved browser session or the rate-limit headers gave (claudesources.js) keeps its
      // own source, and is fresh for as long as that source is not asked again
      const viaSrc =
        hasLiveUsage && (entry.source === 'web' || entry.source === 'headers' || entry.source === 'app-oauth')
          ? entry.source
          : null;
      const isFresh = !!(
        hasLiveUsage &&
        atMs !== null &&
        nowMs - atMs <= (viaSrc ? Math.max(ttlMs, 15 * 60 * 1000) : ttlMs) &&
        nowMs >= atMs
      );
      const defaultSrc = isFresh ? viaSrc || 'live' : 'last-known';
      const wins = (usageObj ? _usage.windowsOf(usageObj) : []).filter(function (w) {
        return !isHiddenClaudePool('claude', w.name);
      });

      if (wins.length) {
        wins.forEach(function (w) {
          const rec = pickNewerRecord(consumeRecord('claude', rawName, w.name), atMs, nowMs);
          if (rec) {
            rows.push(rowFromRecord(rec, nowMs, ctx));
            return;
          }
          const used = Number(w.pct.toFixed(2));
          const left = Number(Math.max(0, 100 - used).toFixed(2));
          let resetsAt = isoOrNull(w.resetsAt);
          let src = defaultSrc;
          if (!resetsAt && w.name === 'weekly' && resetFallback) {
            resetsAt = resetFallback.resetsAt;
            if (!isFresh) src = resetFallback.source;
          }
          rows.push(
            makeRow({
              tool: 'claude',
              account: account,
              pool: w.name,
              used: used,
              left: left,
              unit: 'pct',
              resetsAt: resetsAt,
              source: src,
              appLive: !!(hasLiveUsage && src === 'app-oauth' && entry.appLive === true),
              ageSeconds: ageSecondsOf(atMs, nowMs),
            }),
          );
        });
        // Also surface any active recorded pools for this account not present in wins
        Object.keys(recordsMap).forEach(function (k) {
          if (consumedRecords[k]) return;
          const rec = recordsMap[k];
          if (rec.tool === 'claude' && rec.account === rawName) {
            if (isHiddenClaudePool(rec.tool, rec.pool)) {
              consumedRecords[k] = true;
              return;
            }
            if (isActiveRecord(rec, nowMs)) {
              consumedRecords[k] = true;
              rows.push(rowFromRecord(rec, nowMs, ctx));
            }
          }
        });
      } else {
        let hadRecord = false;
        Object.keys(recordsMap).forEach(function (k) {
          const rec = recordsMap[k];
          if (rec.tool === 'claude' && rec.account === rawName) {
            if (isHiddenClaudePool(rec.tool, rec.pool)) {
              consumedRecords[k] = true;
              return;
            }
            if (isActiveRecord(rec, nowMs)) {
              consumedRecords[k] = true;
              hadRecord = true;
              rows.push(rowFromRecord(rec, nowMs, ctx));
            }
          }
        });
        // the in-app limit message (limit-watch's own source) for the account the CLI is on
        const hit = hadRecord ? null : limitHitFor(ctx, rawName, deps, nowMs);
        if (hit) {
          hadRecord = true;
          const resetIso = isoOrNull(hit.resetsAt);
          if (hit.kind === 'five_hour') {
            rows.push(
              makeRow({
                tool: 'claude',
                account: account,
                pool: 'weekly',
                used: null,
                left: null,
                unit: 'pct',
                resetsAt: resetIso,
                source: 'limit-message',
                ageSeconds: ageSecondsOf(Date.parse(hit.at), nowMs),
                reason: resetIso ? '5-hour limit reached until ' + resetIso : '5-hour limit reached',
              }),
            );
          } else {
            rows.push(
              makeRow({
                tool: 'claude',
                account: account,
                pool: 'weekly',
                used: 100,
                left: 0,
                unit: 'pct',
                resetsAt: resetIso,
                source: 'limit-message',
                ageSeconds: ageSecondsOf(Date.parse(hit.at), nowMs),
              }),
            );
          }
        }
        if (!hadRecord) {
          const fbNote = sourceNote(ctx, rawName, deps);
          const reason =
            (entry && typeof entry.reason === 'string' && entry.reason) ||
            (entry && entry.reason && (entry.reason.message || entry.reason.type)) ||
            (entry && entry.note) ||
            (entry && CLAUDE_STATUS_REASONS[entry.status]) ||
            (entry && entry.status && entry.status !== 'ok' ? entry.status : null) ||
            'no cached reading';
          const full = fbNote ? reason + '; ' + fbNote : reason;
          rows.push(
            makeRow({
              tool: 'claude',
              account: account,
              pool: 'weekly',
              used: null,
              left: null,
              unit: 'pct',
              resetsAt: resetFallback ? resetFallback.resetsAt : null,
              source: resetFallback ? resetFallback.source : 'last-known',
              ageSeconds: ageSecondsOf(atMs, nowMs),
              reason: sanitizeReason(full, ctx),
            }),
          );
        }
      }
    });
  }

  // ---- 2. Antigravity (`antigravity`) ----
  let agyEntries = null;
  let agyErr = null;
  if (typeof deps.readAgy === 'function') {
    try {
      const res = await deps.readAgy(ctx);
      if (Array.isArray(res)) agyEntries = res;
      else if (res && typeof res === 'object') agyEntries = [res];
      else agyEntries = [];
    } catch (e) {
      agyErr = sanitizeReason((e && e.message) || e, ctx);
    }
  } else if (ctx && ctx.configDir) {
    agyEntries = _antigravity.listCaptures(ctx).map(function (c) {
      return {
        account: c.slug,
        usage: c.lastUsage || null,
        readAt: c.lastUsage && c.lastUsage.readAt ? c.lastUsage.readAt : null,
        credits: c.lastUsage && c.lastUsage.credits !== undefined ? c.lastUsage.credits : null,
      };
    });
  } else {
    agyEntries = [];
  }

  if (agyErr) {
    rows.push(
      makeRow({
        tool: 'antigravity',
        account: 'default',
        pool: 'gemini',
        used: null,
        left: null,
        unit: 'pct',
        resetsAt: null,
        source: 'last-known',
        ageSeconds: null,
        reason: agyErr,
      }),
    );
  } else {
    agyEntries.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      const rawAcct = item.account || item.slug || 'default';
      const account = sanitizeAccount(rawAcct, ctx);
      const usageObj = item.usage || (item.groups ? { groups: item.groups } : null);
      const readAt = item.readAt || (usageObj && usageObj.readAt) || null;
      const atMs = readAt ? Date.parse(String(readAt)) : null;
      const age = ageSecondsOf(readAt, nowMs);
      // a reading of the signed-in account taken in the last 15 minutes is live (the agent reads it every tick)
      const src =
        item.source && VALID_SOURCES.indexOf(item.source) !== -1
          ? item.source
          : age !== null && age * 1000 <= 15 * 60 * 1000
            ? 'live'
            : 'last-known';

      let emittedPool = false;
      ['gemini', 'claude_gpt'].forEach(function (poolKey) {
        const stats = usageObj ? _agyusage.poolStats(usageObj, poolKey) : { used: null, left: null, resetsAt: null };
        const rec = pickNewerRecord(consumeRecord('antigravity', rawAcct, poolKey), atMs, nowMs);
        if (rec) {
          emittedPool = true;
          rows.push(rowFromRecord(rec, nowMs, ctx));
          return;
        }
        if (stats && stats.used !== null) {
          emittedPool = true;
          rows.push(
            makeRow({
              tool: 'antigravity',
              account: account,
              pool: poolKey,
              used: stats.used,
              left: stats.left,
              unit: 'pct',
              resetsAt: stats.resetsAt,
              source: src,
              ageSeconds: age,
            }),
          );
        }
      });

      const credits =
        item.credits !== undefined && item.credits !== null
          ? item.credits
          : usageObj && usageObj.credits !== undefined
            ? usageObj.credits
            : null;
      const credRec = pickNewerRecord(consumeRecord('antigravity', rawAcct, 'credits'), atMs, nowMs);
      if (credRec) {
        emittedPool = true;
        rows.push(rowFromRecord(credRec, nowMs, ctx));
      } else if (typeof credits === 'number' && Number.isFinite(credits)) {
        emittedPool = true;
        rows.push(
          makeRow({
            tool: 'antigravity',
            account: account,
            pool: 'credits',
            used: null,
            left: Math.round(credits),
            unit: 'credits',
            resetsAt: null,
            source: src,
            ageSeconds: age,
            reason: 'remaining balance only',
          }),
        );
      }

      if (!emittedPool) {
        rows.push(
          makeRow({
            tool: 'antigravity',
            account: account,
            pool: 'gemini',
            used: null,
            left: null,
            unit: 'pct',
            resetsAt: null,
            source: src,
            ageSeconds: age,
            reason: sanitizeReason(item.error || item.status || 'no cached reading', ctx),
          }),
        );
      }
    });
  }

  // ---- 3. API Credits (`api`) ----
  let apiEntries = null;
  let apiErr = null;
  if (typeof deps.readApiCredits === 'function') {
    try {
      const res = await deps.readApiCredits(ctx);
      apiEntries = Array.isArray(res) ? res : [];
    } catch (e) {
      apiErr = sanitizeReason((e && e.message) || e, ctx);
    }
  } else if (ctx && ctx.configDir) {
    try {
      const cfg = _apicredits.readConfig(ctx);
      apiEntries = (cfg.accounts || []).map(function (acct) {
        const bounds = _apicredits.cycleBounds(acct, nowMs);
        const out = {
          id: acct.id,
          resetsISO: bounds.resetsISO,
          status: 'unknown',
          used: null,
          remaining: null,
          lastEntryISO: null,
        };
        _apicredits.manualStatus(acct, out);
        return out;
      });
    } catch (e) {
      apiErr = sanitizeReason((e && e.message) || e, ctx);
    }
  } else {
    apiEntries = [];
  }

  if (apiErr) {
    rows.push(
      makeRow({
        tool: 'api',
        account: 'default',
        pool: 'credits',
        used: null,
        left: null,
        unit: 'credits',
        resetsAt: null,
        source: 'estimated',
        ageSeconds: null,
        reason: apiErr,
      }),
    );
  } else {
    apiEntries.forEach(function (a) {
      if (!a || typeof a !== 'object') return;
      const rawId = a.id || a.account || 'default';
      const account = sanitizeAccount(rawId, ctx);
      const readAt = a.lastEntryISO || a.readAt || null;
      const atMs = readAt ? Date.parse(String(readAt)) : null;
      const rec = pickNewerRecord(consumeRecord('api', rawId, 'credits'), atMs, nowMs);
      if (rec) {
        rows.push(rowFromRecord(rec, nowMs, ctx));
        return;
      }
      const isManual = a.status === 'manual';
      const src = isManual ? 'manual' : 'estimated';
      const hasNums = typeof a.used === 'number' && Number.isFinite(a.used);
      const used = hasNums ? Math.round(a.used) : null;
      const left = typeof a.remaining === 'number' && Number.isFinite(a.remaining) ? Math.round(a.remaining) : null;
      rows.push(
        makeRow({
          tool: 'api',
          account: account,
          pool: 'credits',
          used: used,
          left: left,
          unit: 'credits',
          resetsAt: a.resetsISO || a.resetsAt || null,
          source: src,
          ageSeconds: ageSecondsOf(readAt, nowMs),
          reason: used === null ? sanitizeReason(a.error || a.status || 'no cached reading', ctx) : undefined,
        }),
      );
    });
  }

  // ---- 4. Other local providers (`provusage`) ----
  let provList = null;
  let provErr = null;
  if (typeof deps.readProviders !== 'function' && deps.live && ctx && ctx.home) {
    // --live: every present provider, network and CLI readers included (claude has its own section).
    deps = Object.assign({}, deps, {
      readProviders: async function (c) {
        const all = await _provusage.readAll(c, {});
        return all.filter(function (p) {
          return p.id !== 'claude';
        });
      },
    });
  }
  if (typeof deps.readProviders === 'function') {
    try {
      const res = await deps.readProviders(ctx);
      provList = Array.isArray(res) ? res : [];
    } catch (e) {
      provErr = sanitizeReason((e && e.message) || e, ctx);
    }
  } else if (ctx && ctx.home) {
    // Only read pure local-file providers in default read-only mode (no subprocesses, no network).
    provList = [];
    const localIds = ['codex', 'opencode', 'evren', 'keysmith-limits'];
    for (let i = 0; i < localIds.length; i++) {
      try {
        const res = await _provusage.readOne(ctx, localIds[i], {
          fetch: null,
          now: function () {
            return nowMs;
          },
        });
        if (res && res.present) provList.push(res);
      } catch {
        /* ignore */
      }
    }
  } else {
    provList = [];
  }

  if (provErr) {
    rows.push(
      makeRow({
        tool: 'providers',
        account: 'default',
        pool: 'default',
        used: null,
        left: null,
        unit: 'pct',
        resetsAt: null,
        source: 'last-known',
        ageSeconds: null,
        reason: provErr,
      }),
    );
  } else {
    provList.forEach(function (p) {
      if (!p || typeof p !== 'object') return;
      const toolId = normalizeTool(p.id);
      if (!toolId || toolId === 'claude') return;
      // Antigravity has its own section; a live agy reading is used only when that section has none.
      if (
        toolId === 'antigravity' &&
        rows.some(function (r) {
          return r.tool === 'antigravity' && r.used !== null;
        })
      )
        return;
      const account = sanitizeAccount(p.account || 'default', ctx);
      const wins = Array.isArray(p.windows) ? p.windows : [];
      const provReadAt = p.readAt || (p.raw && (p.raw.readAt || p.raw.captured_at)) || null;
      const provAge = ageSecondsOf(provReadAt, nowMs);
      const provSrc = provReadAt && provAge !== null && provAge * 1000 <= ttlMs ? 'live' : 'last-known';
      if (wins.length) {
        wins.forEach(function (w) {
          if (!w || typeof w !== 'object') return;
          const pool = String(w.name || 'window');
          const rec = pickNewerRecord(consumeRecord(toolId, p.account || 'default', pool), null, nowMs);
          if (rec) {
            rows.push(rowFromRecord(rec, nowMs, ctx));
            return;
          }
          const isCred = pool === 'credits';
          // A window that reset after the reading no longer says anything about now: no number is shown.
          const resetMs = w.resetsAt ? Date.parse(String(w.resetsAt)) : NaN;
          const resetSince = Number.isFinite(resetMs) && resetMs <= nowMs;
          const used =
            !resetSince && typeof w.usedPct === 'number' && Number.isFinite(w.usedPct)
              ? isCred
                ? Math.round(w.usedPct)
                : Number(w.usedPct.toFixed(2))
              : null;
          const left = used !== null && !isCred ? Number(Math.max(0, 100 - used).toFixed(2)) : null;
          let why;
          if (used === null)
            why = resetSince
              ? 'the window reset at ' +
                new Date(resetMs).toISOString() +
                ', after the last reading' +
                (provReadAt ? ' (' + isoOrNull(provReadAt) + ')' : '') +
                '; no newer reading'
              : (COVERED.indexOf(toolId) !== -1 ? explainMissing(ctx, toolId, deps) : null) ||
                PROVIDER_REASONS[toolId] ||
                p.status ||
                'unavailable';
          rows.push(
            makeRow({
              tool: toolId,
              account: account,
              pool: pool,
              used: used,
              left: left,
              unit: isCred ? 'credits' : 'pct',
              resetsAt: resetSince ? null : w.resetsAt || null,
              source: provSrc,
              ageSeconds: provAge,
              reason: used === null ? sanitizeReason(why, ctx) : undefined,
            }),
          );
        });
      } else {
        rows.push(
          makeRow({
            tool: toolId,
            account: account,
            pool: 'default',
            used: null,
            left: null,
            unit: 'pct',
            resetsAt: null,
            source: 'last-known',
            ageSeconds: provAge,
            reason: sanitizeReason(
              p.error ||
                (p.status === 'unauthenticated' ? 'not signed in, or the key is refused' : null) ||
                (COVERED.indexOf(toolId) !== -1 ? explainMissing(ctx, toolId, deps) : null) ||
                PROVIDER_REASONS[toolId] ||
                p.status ||
                'unavailable',
              ctx,
            ),
          }),
        );
      }
    });
  }

  // ---- 4b. Claude accounts with no reading, read with the saved claude.ai browser session (--live) ----
  if (deps.live || typeof deps.webUsage === 'function') {
    const webUsage = typeof deps.webUsage === 'function' ? deps.webUsage : _resetread.webUsage;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.tool !== 'claude' || r.used !== null) continue;
      const rawName = claudeAccounts.filter(function (n) {
        return sanitizeAccount(n, ctx) === r.account;
      })[0];
      if (!rawName) continue;
      let res;
      try {
        res = await webUsage(ctx, rawName, {});
      } catch (e) {
        res = { usage: null, reason: (e && e.message) || 'failed' };
      }
      const wins = (res && res.usage ? _usage.windowsOf(res.usage) : []).filter(function (w) {
        return !isHiddenClaudePool('claude', w.name);
      });
      if (!wins.length) {
        r.reason = sanitizeReason(r.reason + '; browser session: ' + ((res && res.reason) || 'no reading'), ctx);
        continue;
      }
      const fresh = wins.map(function (w) {
        const used = Number(w.pct.toFixed(2));
        return makeRow({
          tool: 'claude',
          account: r.account,
          pool: w.name,
          used: used,
          left: Number(Math.max(0, 100 - used).toFixed(2)),
          unit: 'pct',
          resetsAt: w.resetsAt,
          source: 'web',
          ageSeconds: 0,
        });
      });
      rows.splice.apply(rows, [i, 1].concat(fresh));
      i += fresh.length - 1;
    }
  }

  // ---- 4b2. Kiro, Codex, Copilot: the tools' own usage sources (toolusage.js, cached by `quota sources`) ----
  let kiroNotRead = null; // why the last try did not read the Kiro login
  {
    let tu = {};
    try {
      tu = deps.toolUsage !== undefined ? deps.toolUsage || {} : ctx && ctx.configDir ? _toolusage.readCache(ctx) : {};
    } catch {
      tu = {};
    }
    const put = function (tool, account, pool, e) {
      if (!e || typeof e.used !== 'number') return;
      const age = ageSecondsOf(e.readAt, nowMs);
      // a reading of this tool older than the cached one (or no reading at all) gives way to it
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (
          r.tool === tool &&
          (r.used === null || r.account === account || tool === 'kiro') &&
          (r.used === null || r.ageSeconds === null || r.ageSeconds >= (age === null ? 0 : age))
        )
          rows.splice(i, 1);
      }
      if (rows.some((r) => r.tool === tool && r.account === account && typeof r.used === 'number')) return;
      const reset = e.resetsAt && Date.parse(e.resetsAt) <= nowMs;
      rows.push(
        makeRow({
          tool: tool,
          account: account,
          pool: pool,
          used: reset ? null : e.used,
          left: reset ? null : e.left,
          unit: 'pct',
          resetsAt: reset ? null : e.resetsAt,
          source: age !== null && age * 1000 <= 15 * 60 * 1000 ? 'live' : 'last-known',
          ageSeconds: age,
          reason: reset ? 'the window reset after this reading' : undefined,
        }),
      );
    };
    put('kiro', 'default', 'monthly', tu.kiro);
    if (tu.kiro && String(tu.kiro.reason || '').startsWith(_toolusage.KIRO_NOT_READ)) kiroNotRead = tu.kiro.reason;
    Object.keys(tu.codex || {}).forEach((slug) =>
      put('codex', sanitizeAccount(slug, ctx), (tu.codex[slug] && tu.codex[slug].pool) || 'weekly', tu.codex[slug]),
    );
    // Copilot row contract (read by `keyflip run` Copilot driver, FAB-3526):
    // `keyflip quota --json` rows with tool: 'copilot', account: <login>,
    // pool: 'premium' | 'credits', used, left, resetsAt, reason (when used is null).
    {
      const cEntry = tu.copilot && typeof tu.copilot === 'object' ? tu.copilot : null;
      const cEnv = (deps && deps.env) || process.env;
      const hasCopilotCfg = _toolusage.copilotConfigPresent(ctx, deps);
      const cUser = _toolusage.copilotLogin(ctx, deps);
      const cLogin = (cUser && cUser.login) || (cEntry && cEntry.login) || null;
      const cSignedOut = Boolean(
        (cEntry && cEntry.signedOut) || (hasCopilotCfg && !cUser && !cEnv.GITHUB_COPILOT_TOKEN),
      );
      const cAccount = sanitizeAccount(cLogin || (cSignedOut ? '-' : 'default'), ctx);
      const pushCredits = function (cred, src, age, fallbackReset) {
        if (
          !cred ||
          typeof cred !== 'object' ||
          (!(typeof cred.used === 'number' && Number.isFinite(cred.used)) &&
            !(typeof cred.left === 'number' && Number.isFinite(cred.left)))
        )
          return;
        const credReset = cred.resetsAt && Date.parse(cred.resetsAt) <= nowMs;
        const credRow = makeRow({
          tool: 'copilot',
          account: cAccount,
          pool: 'credits',
          used: credReset ? null : cred.used,
          left: credReset ? null : cred.left,
          unit: 'credits',
          resetsAt: credReset ? null : cred.resetsAt || fallbackReset || null,
          source: src,
          ageSeconds: age,
          reason: credReset ? 'the window reset after this reading' : undefined,
        });
        if (cEntry && cEntry.plan) credRow.plan = String(cEntry.plan);
        rows.push(credRow);
      };
      if (cSignedOut) {
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].tool === 'copilot') rows.splice(i, 1);
        }
        rows.push(
          makeRow({
            tool: 'copilot',
            account: cAccount,
            pool: 'premium',
            used: null,
            left: null,
            unit: 'pct',
            resetsAt: null,
            source: 'last-known',
            ageSeconds: cEntry ? ageSecondsOf(cEntry.readAt, nowMs) : null,
            reason: sanitizeReason((cEntry && cEntry.reason) || _toolusage.COPILOT_SIGNED_OUT, ctx),
          }),
        );
      } else if (cEntry && typeof cEntry.used === 'number') {
        const cAge = ageSecondsOf(cEntry.readAt, nowMs);
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          if (
            r.tool === 'copilot' &&
            (r.used === null || r.account === cAccount) &&
            (r.used === null || r.ageSeconds === null || r.ageSeconds >= (cAge === null ? 0 : cAge))
          ) {
            rows.splice(i, 1);
          }
        }
        if (!rows.some((r) => r.tool === 'copilot' && r.account === cAccount && typeof r.used === 'number')) {
          const cReset = cEntry.resetsAt && Date.parse(cEntry.resetsAt) <= nowMs;
          const cSrc = cAge !== null && cAge * 1000 <= 15 * 60 * 1000 ? 'live' : 'last-known';
          const premRow = makeRow({
            tool: 'copilot',
            account: cAccount,
            pool: 'premium',
            used: cReset ? null : cEntry.used,
            left: cReset ? null : cEntry.left,
            unit: 'pct',
            resetsAt: cReset ? null : cEntry.resetsAt,
            source: cSrc,
            ageSeconds: cAge,
            reason: cReset ? 'the window reset after this reading' : undefined,
          });
          if (cEntry.plan) premRow.plan = String(cEntry.plan);
          rows.push(premRow);
          pushCredits(cEntry.credits, cSrc, cAge, cEntry.resetsAt);
        }
      } else if (cEntry && cEntry.reason && (cLogin || cEntry.plan || cEntry.credits)) {
        if (!rows.some((r) => r.tool === 'copilot')) {
          const cAge = ageSecondsOf(cEntry.readAt, nowMs);
          const cSrc = cAge !== null && cAge * 1000 <= 15 * 60 * 1000 ? 'live' : 'last-known';
          const premRow = makeRow({
            tool: 'copilot',
            account: cAccount,
            pool: 'premium',
            used: null,
            left: null,
            unit: 'pct',
            resetsAt: null,
            source: cSrc,
            ageSeconds: cAge,
            reason: sanitizeReason(cEntry.reason, ctx),
          });
          if (cEntry.plan) premRow.plan = String(cEntry.plan);
          rows.push(premRow);
          pushCredits(cEntry.credits, cSrc, cAge, null);
        }
      } else if (deps.coverage !== false && cLogin && !rows.some((r) => r.tool === 'copilot')) {
        const why = typeof deps.explain === 'function' ? deps.explain : explainMissing;
        rows.push(
          makeRow({
            tool: 'copilot',
            account: cAccount,
            pool: 'premium',
            used: null,
            left: null,
            unit: 'pct',
            resetsAt: null,
            source: 'last-known',
            ageSeconds: null,
            reason: sanitizeReason(why(ctx, 'copilot', deps) || 'no reader for this provider', ctx),
          }),
        );
      }
    }
  }

  // ---- 4c. Kiro: the usage the Kiro IDE logged last (the same account limit the CLI spends) ----
  if (deps.coverage !== false && !rows.some((r) => r.tool === 'kiro')) {
    let k = null;
    try {
      k =
        typeof deps.readKiro === 'function'
          ? await deps.readKiro(ctx)
          : ctx && ctx.home
            ? _kiro.latestUsage(ctx)
            : null;
    } catch {
      k = null;
    }
    if (k && typeof k.current === 'number' && typeof k.limit === 'number' && k.limit > 0) {
      const resetMs = k.resetAt ? Date.parse(String(k.resetAt)) : NaN;
      const resetSince = Number.isFinite(resetMs) && resetMs <= nowMs;
      const pct = Number(((k.current / k.limit) * 100).toFixed(2));
      rows.push(
        makeRow({
          tool: 'kiro',
          account: 'default',
          pool: 'monthly',
          used: resetSince ? null : pct,
          left: resetSince ? null : Number(Math.max(0, 100 - pct).toFixed(2)),
          unit: 'pct',
          resetsAt: resetSince ? null : k.resetAt,
          source: 'last-known',
          ageSeconds: ageSecondsOf(k.seenAt, nowMs),
          reason: resetSince
            ? 'the monthly window reset after the last Kiro IDE reading; kiro-cli keeps no usage on disk'
            : undefined,
        }),
      );
    }
  }

  // ---- 4c2. Command Code and Qoder from pools readings (cache-only by default; never recurses into readClaude) ----
  {
    let ccDoc;
    try {
      ccDoc =
        typeof deps.readCommandCodePool === 'function'
          ? await deps.readCommandCodePool(ctx)
          : readCommandCodePoolCache(ctx);
    } catch {
      ccDoc = null;
    }
    const ccRows = Array.isArray(ccDoc) ? ccDoc : ccDoc && Array.isArray(ccDoc.rows) ? ccDoc.rows : [];
    const ccDocReadAt = ccDoc && !Array.isArray(ccDoc) ? isoOrNull(ccDoc.readAt) : null;
    ccRows.forEach(function (p) {
      if (!p || typeof p !== 'object') return;
      const poolName = String(p.pool || 'monthly');
      const rawAcct = p.account || 'default';
      const asOf = isoOrNull(p.asOf) || ccDocReadAt;
      const age = ageSecondsOf(asOf, nowMs);
      const unit = p.unit === 'usd' ? 'usd' : p.unit === 'credits' ? 'credits' : 'pct';
      const windowResetIso = isoOrNull(p.resetsAt);
      const expiresIso = isoOrNull(p.expiresAt);
      const resetsIso = windowResetIso || expiresIso;
      const resetSince = p.kind === 'window' && isPeriodEnded(windowResetIso, nowMs);
      const expiredSince = p.kind === 'balance' && isPeriodEnded(expiresIso, nowMs);
      const hasLiveState = isLivePoolState(p.state);
      const isUnknown = !hasLiveState && p.state !== 'stale';
      const used =
        !isUnknown && !resetSince && !expiredSince && typeof p.used === 'number' && Number.isFinite(p.used)
          ? p.used
          : null;
      const left =
        !isUnknown && !resetSince && !expiredSince && typeof p.left === 'number' && Number.isFinite(p.left)
          ? p.left
          : null;
      const hasNumber = used !== null || left !== null;
      const src =
        hasLiveState && !resetSince && !expiredSince && hasNumber && age !== null && age * 1000 <= 10 * 60 * 1000
          ? 'live'
          : 'last-known';
      let reason;
      if (isUnknown) reason = sanitizeReason(p.reason || 'unavailable', ctx);
      else if (resetSince) reason = 'the window reset after this reading';
      else if (expiredSince) reason = 'expired since this reading';
      rows.push(
        makeRow({
          tool: 'commandcode',
          account: sanitizeAccount(rawAcct, ctx),
          pool: poolName,
          used: used,
          left: left,
          unit: unit,
          resetsAt: resetSince ? null : resetsIso,
          source: src,
          ageSeconds: age,
          reason: reason,
        }),
      );
    });

    if (!rows.some((r) => r.tool === 'qoder')) {
      let q;
      try {
        q =
          typeof deps.readQoderPool === 'function'
            ? normalizeQoderPoolReading(await deps.readQoderPool(ctx))
            : readQoderPoolCache(ctx);
      } catch {
        q = null;
      }
      if (q && (q.used !== null || q.left !== null)) {
        const qAge = ageSecondsOf(q.readAt, nowMs);
        const qEnded = isPeriodEnded(q.resetsAt, nowMs);
        const qUsed = qEnded ? null : q.used;
        const qLeft = qEnded ? null : q.left;
        const qHasNumber = qUsed !== null || qLeft !== null;
        const qSrc =
          q.fresh && !qEnded && qHasNumber && qAge !== null && qAge * 1000 <= 30 * 60 * 1000 ? 'live' : 'last-known';
        rows.push(
          makeRow({
            tool: 'qoder',
            account: sanitizeAccount(q.account || 'default', ctx),
            pool: 'credits',
            used: qUsed,
            left: qLeft,
            unit: 'credits',
            resetsAt: qEnded ? null : q.resetsAt,
            source: qSrc,
            ageSeconds: qAge,
            reason: qEnded ? 'the window reset after this reading' : undefined,
          }),
        );
      }
    }
  }

  // ---- 4d. Every provider is accounted for: a row with a reading, or one that says why there is none ----
  if (deps.coverage !== false) {
    const why = typeof deps.explain === 'function' ? deps.explain : explainMissing;
    COVERED.forEach(function (tool) {
      const has = rows.some(function (r) {
        if (tool === 'keysmith') return r.tool === 'evren' || r.tool === 'keysmith-limits' || r.tool === 'keysmith';
        return r.tool === tool;
      });
      if (has) return;
      rows.push(
        makeRow({
          tool: tool,
          account: '-',
          pool: '-',
          used: null,
          left: null,
          unit: tool === 'api' || tool === 'qoder' ? 'credits' : tool === 'commandcode' ? 'usd' : 'pct',
          resetsAt: null,
          source: 'last-known',
          ageSeconds: null,
          reason: sanitizeReason(
            (tool === 'kiro' && kiroNotRead) || why(ctx, tool, deps) || 'no reader for this provider',
            ctx,
          ),
        }),
      );
    });
  }

  // ---- 5. Any remaining active manual/UI recorded readings ----
  Object.keys(recordsMap)
    .sort()
    .forEach(function (k) {
      if (consumedRecords[k]) return;
      const rec = recordsMap[k];
      if (isHiddenClaudePool(rec.tool, rec.pool)) return;
      if (!isActiveRecord(rec, nowMs)) return;
      rows.push(rowFromRecord(rec, nowMs, ctx));
    });

  return rows;
}

function fmtNum(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '?';
  const r = Math.round(v * 100) / 100;
  return String(r);
}

function fmtResetUtc(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const day = d.getUTCDate();
  const mon = MONTHS[d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return day + ' ' + mon + ' ' + hh + ':' + mm + ' UTC'; // as `keyflip pools` writes it
}

function fmtAge(ageSeconds) {
  if (typeof ageSeconds !== 'number' || !Number.isFinite(ageSeconds)) return null;
  if (ageSeconds < 60) return ageSeconds + 's';
  const mins = Math.round(ageSeconds / 60);
  if (mins < 60) return mins + 'm';
  const hours = Math.round(mins / 60);
  if (hours < 48) return hours + 'h';
  return Math.round(hours / 24) + 'd';
}

function renderText(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 'No quota readings available.';
  return list
    .map(function (r) {
      const head = r.tool + '  ' + r.account + '  ' + r.pool + '  ';
      let usagePart;
      if (r.unit === 'credits') {
        const uStr = r.used !== null ? String(Math.round(r.used)) : '?';
        const lStr = r.left !== null ? String(Math.round(r.left)) : '?';
        usagePart = uStr + ' credits used, ' + lStr + ' credits left';
      } else if (r.unit === 'usd') {
        const uStr = r.used !== null ? '$' + Number(r.used).toFixed(2) : '?';
        const lStr = r.left !== null ? '$' + Number(r.left).toFixed(2) : '?';
        usagePart = uStr + ' used, ' + lStr + ' left';
      } else if (r.used !== null) {
        const uStr = fmtNum(r.used) + '%';
        const lStr = r.left !== null ? fmtNum(r.left) + '%' : '?%';
        usagePart = uStr + ' used, ' + lStr + ' left';
      } else {
        usagePart = '? used, ? left';
      }

      const resetStr = fmtResetUtc(r.resetsAt);
      const resetPart = resetStr ? ', resets ' + resetStr : '';
      const ageStr = fmtAge(r.ageSeconds);
      const srcLabel = r.source === 'app-oauth' && r.appLive ? 'desktop app (live)' : r.source;
      const metaParts = [srcLabel];
      if (ageStr) metaParts.push(ageStr);
      if (r.used === null && r.reason) metaParts.push(r.reason);
      return head + usagePart + resetPart + ' (' + metaParts.join(', ') + ')';
    })
    .join('\n');
}

function parseRecordArgs(args) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--used' && i + 1 < args.length) {
      opts.used = args[++i];
    } else if (a.indexOf('--used=') === 0) {
      opts.used = a.slice('--used='.length);
    } else if (a === '--left' && i + 1 < args.length) {
      opts.left = args[++i];
    } else if (a.indexOf('--left=') === 0) {
      opts.left = a.slice('--left='.length);
    } else if (a === '--resets' && i + 1 < args.length) {
      opts.resetsAt = args[++i];
    } else if (a.indexOf('--resets=') === 0) {
      opts.resetsAt = a.slice('--resets='.length);
    } else if (a === '--source' && i + 1 < args.length) {
      opts.source = args[++i];
    } else if (a.indexOf('--source=') === 0) {
      opts.source = a.slice('--source='.length);
    } else if (a && a[0] === '-') {
      throw new Error('unknown option: ' + a);
    } else {
      pos.push(a);
    }
  }
  if (pos.length < 3 || opts.used === undefined || opts.source === undefined) {
    throw new Error(
      'usage: keyflip quota record <tool> <account> <pool> --used N [--left N] [--resets ISO] --source ui|manual',
    );
  }
  return {
    tool: pos[0],
    account: pos[1],
    pool: pos[2],
    used: opts.used,
    left: opts.left,
    resetsAt: opts.resetsAt,
    source: opts.source,
  };
}

// Every real saved Claude account through the whole reading ladder. -> { accounts, ownerSteps }
async function readClaudeSources(ctx, opts) {
  opts = opts || {};
  const nowMs = Date.now();
  const names = _profiles.list(ctx.configDir).filter(function (n) {
    try {
      return !!ctx.store.getProfile(n);
    } catch {
      return false;
    }
  });
  const infos = names.length
    ? await _usage.usageForProfiles(ctx, names, {
        forceSources: opts.force === true,
        cacheTtlMs: opts.force ? 0 : undefined,
      })
    : {};
  try {
    await _toolusage.refreshAll(ctx, {});
  } catch {
    /* the next pass tries again */
  }
  let steps = [];
  try {
    steps = await _claudesources.ownerSteps(ctx, {});
  } catch {
    steps = [];
  }
  return {
    accounts: names.map(function (n) {
      const i = infos[n] || {};
      const wins = i.usage ? _usage.windowsOf(i.usage) : [];
      const row = {
        account: n,
        status: i.status || 'unknown',
        source: i.usage ? i.source || 'oauth' : null,
        ageSeconds: typeof i.readAt === 'number' ? Math.max(0, Math.round((nowMs - i.readAt) / 1000)) : null,
        windows: wins.map((w) => ({ name: w.name, used: Number(w.pct.toFixed(2)), resetsAt: w.resetsAt || null })),
      };
      if (i.usage && i.appLive === true) row.appLive = true;
      return row;
    }),
    ownerSteps: steps.map((s) => ({ name: s.name, kind: s.kind, text: s.text, fix: s.fix })),
  };
}

async function runCli(ctx, rest, io) {
  rest = Array.isArray(rest) ? rest : [];
  if (rest[0] === 'record') {
    let parsed;
    try {
      parsed = parseRecordArgs(rest.slice(1));
    } catch (e) {
      if (io && typeof io.fail === 'function') return io.fail(e.message);
      throw e;
    }
    try {
      const recorded = await recordQuota(ctx, parsed);
      if (io && io.JSON_MODE) {
        io.jsonOut({ recorded: recorded });
        return;
      }
      const line =
        'Recorded ' +
        recorded.tool +
        ' ' +
        recorded.account +
        ' ' +
        recorded.pool +
        ': ' +
        renderText([recorded]).split('  ').slice(3).join('  ');
      if (io && typeof io.print === 'function') io.print(line);
      else process.stdout.write(line + '\n');
      return;
    } catch (e) {
      if (io && typeof io.fail === 'function') return io.fail(e.message);
      throw e;
    }
  }

  // `keyflip quota sources [--force]`: read every real Claude account through the whole ladder (OAuth usage
  // endpoint, saved claude.ai session, rate-limit headers), write the shared usage cache and raise the
  // owner steps (dead or duplicated logins). keyflipd's `claude-usage` part runs it every few minutes.
  if (rest[0] === 'sources') {
    const res = await readClaudeSources(ctx, { force: rest.indexOf('--force') !== -1 });
    if (io && io.JSON_MODE) {
      io.jsonOut(res);
      return;
    }
    const lines = res.accounts.map(function (a) {
      return (
        a.account +
        '  ' +
        (a.windows.length
          ? a.windows.map((w) => w.name + ' ' + w.used + '% used').join(', ') +
            ' (' +
            (a.source === 'app-oauth' && a.appLive ? 'desktop app (live)' : a.source) +
            ', ' +
            a.ageSeconds +
            's)'
          : 'no reading (' + a.status + ')')
      );
    });
    res.ownerSteps.forEach(function (st) {
      lines.push('OWNER STEP  ' + st.text + ' -> ' + st.fix);
    });
    const out = lines.join('\n');
    if (io && typeof io.print === 'function') io.print(out);
    else process.stdout.write(out + '\n');
    return;
  }

  // --all: the provider panel — every provider and account the owner uses, CodexBar and keysmith
  // included (src/usagepanel.js). Without it the table stays what it was.
  if (rest.indexOf('--all') !== -1) {
    const _panel = await import('./usagepanel.js');
    const panel = await _panel.collect(ctx, { live: rest.indexOf('--live') !== -1 });
    if (rest.indexOf('--xbar') !== -1) {
      // The menu-bar plugin's text (SwiftBar/xbar), with the cached pace and the "needs you" items.
      const d = await import('./keyflipd.js');
      const xbar = _panel.renderXbar(panel, await d.paceData(ctx));
      if (io && typeof io.print === 'function') io.print(xbar);
      else process.stdout.write(xbar + '\n');
      return;
    }
    if (io && io.JSON_MODE) {
      io.jsonOut(panel);
      return;
    }
    const ptext = _panel.renderText(panel);
    if (io && typeof io.print === 'function') io.print(ptext);
    else process.stdout.write(ptext + '\n');
    return;
  }
  const rows = await buildRows(ctx, { live: rest.indexOf('--live') !== -1 });
  // The desktop app bills its own account, which is not necessarily the CLI's: shown as its own surface
  // (absent on a machine without the app).
  const desktop = _desktopsurface.read(ctx, io && io.desktopSurface);
  if (io && io.JSON_MODE) {
    io.jsonOut(desktop ? { rows: rows, desktopApp: desktop } : { rows: rows });
    return;
  }
  const text = renderText(rows) + (desktop ? '\n' + _desktopsurface.line(desktop) : '');
  if (io && typeof io.print === 'function') io.print(text);
  else process.stdout.write(text + '\n');
}

export {
  readClaudeSources,
  RECORDS_FILE,
  KNOWN_TOOLS,
  COVERED,
  explainMissing,
  VALID_SOURCES,
  RECORD_SOURCES,
  recordsPath,
  readRecords,
  recordQuota,
  buildRows,
  renderText,
  runCli,
};
