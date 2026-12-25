// Auto-switch on usage threshold (adopted from claude-swap PR #76 / issues #38,
// #50): watch the ACTIVE account's utilization and, when it crosses the
// threshold, swap the CLI credential to another account chosen by strategy.
// Only the CLI credential is swapped here (Claude Code picks it up on its next
// request; the file backend re-reads immediately, the macOS keychain cache is
// ~30s). Claude Desktop follows through desktoprestart.js (idle-only restart),
// driven by the caller, never by this module.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import * as core from './core.js';
import * as usage from './usage.js';
import * as breaker from './breaker.js';
import * as history from './history.js';
import * as _groups from './groups.js';
import * as fsutil from './fsutil.js';
import * as _config from './config.js';
import * as _identity from './identity.js';
import * as _limitsignal from './limitsignal.js';
import * as _fosurface from './fosurface.js';
import * as _desktopgw from './desktopgw.js';
import * as _desktoprestart from './desktoprestart.js';
import * as _appauth from './appauth.js';
import * as _appsignin from './appsignin.js';
import * as _resetread from './resetread.js';
import * as _log from './log.js';
import * as _exec from './exec.js';
import * as _dupcred from './dupcred.js';
import * as _spawnguard from './spawnguard.js';
import * as _exceptions from './exceptions.js';
import * as _journal from './kfagent/journal.js';
import * as _desktopflow from './kfagent/desktopflow.js';
import * as _ledger from './ledger.js';
import * as _desktophold from './desktophold.js';
import * as _accountdir from './accountdir.js';
import * as _notify from './notify.js';
import * as _warmcache from './warmcache.js';
import * as _lockfile from './lockfile.js';
import { pidAlive } from './pid.js';

const STATE_FILE = '.autoswitch-state.json';
const TICK_LOCK_FILE = '.lock-autoswitch-tick';
const UNKNOWN_GUARD_FILE = '.autoswitch-unknown-guard.json';
const UNKNOWN_HISTORY_WINDOW_MS = 5 * 60 * 60 * 1000;
const DEFAULT_THRESHOLD = 95;
// The early (soonest-reset) check reads every candidate on each tick; a reading this recent is enough.
const EARLY_CACHE_TTL_MS = 15 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 15 * 1000;
const ACTIVE_BLIND_THRESHOLD = 2;

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatUtcOffset(offsetMinutes) {
  const rounded = Math.round(offsetMinutes);
  const sign = rounded >= 0 ? '+' : '-';
  const abs = Math.abs(rounded);
  return sign + pad2(Math.floor(abs / 60)) + ':' + pad2(abs % 60);
}

// Format a timestamp as ISO 8601 local time with numeric offset, e.g. 2026-12-16T02:30:05+03:00.
function formatLocalIso(input, opts) {
  opts = opts || {};
  let ms;
  if (input instanceof Date) ms = input.getTime();
  else if (typeof input === 'number' && Number.isFinite(input)) ms = input;
  else ms = Date.now();
  if (!Number.isFinite(ms)) ms = Date.now();

  if (typeof opts.offsetMinutes === 'number' && Number.isFinite(opts.offsetMinutes)) {
    const d = new Date(ms + opts.offsetMinutes * 60000);
    return (
      d.getUTCFullYear() +
      '-' +
      pad2(d.getUTCMonth() + 1) +
      '-' +
      pad2(d.getUTCDate()) +
      'T' +
      pad2(d.getUTCHours()) +
      ':' +
      pad2(d.getUTCMinutes()) +
      ':' +
      pad2(d.getUTCSeconds()) +
      formatUtcOffset(opts.offsetMinutes)
    );
  }

  if (typeof opts.timeZone === 'string' && opts.timeZone.trim()) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: opts.timeZone.trim(),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'longOffset',
      }).formatToParts(new Date(ms));
      const map = Object.create(null);
      parts.forEach(function (p) {
        if (p.type !== 'literal') map[p.type] = p.value;
      });
      const hour = map.hour === '24' ? '00' : map.hour;
      let off = '+00:00';
      const tzName = String(map.timeZoneName || '');
      const m = /(?:GMT|UTC)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?/.exec(tzName);
      if (m) {
        off = m[1] + pad2(parseInt(m[2], 10)) + ':' + pad2(m[3] ? parseInt(m[3], 10) : 0);
      }
      if (map.year && map.month && map.day && hour && map.minute && map.second) {
        return map.year + '-' + map.month + '-' + map.day + 'T' + hour + ':' + map.minute + ':' + map.second + off;
      }
    } catch {
      /* invalid timeZone falls back to local system timezone */
    }
  }

  const d = new Date(ms);
  const offsetMin = -d.getTimezoneOffset();
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    'T' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ':' +
    pad2(d.getSeconds()) +
    formatUtcOffset(offsetMin === 0 ? 0 : offsetMin)
  );
}

// A module a later part of keyflip adds (surfacesteps.js: the other surfaces that follow a switch).
// Absent -> null, and the caller does nothing.
async function importOptional(spec) {
  try {
    return await import(spec);
  } catch (e) {
    return null;
  }
}

async function runSurfaceSteps(ctx, ev, opts) {
  const mod = opts.surfaceSteps !== undefined ? opts.surfaceSteps : await importOptional('./surfacesteps.js');
  if (!mod || typeof mod.afterSwitch !== 'function') return null;
  try {
    return (await mod.afterSwitch(ctx, ev, opts)) || null;
  } catch (e) {
    return null;
  }
}

async function runSurfaceTick(ctx, opts) {
  const mod = opts.surfaceSteps !== undefined ? opts.surfaceSteps : await importOptional('./surfacesteps.js');
  if (!mod || typeof mod.onTick !== 'function') return null;
  try {
    return (await mod.onTick(ctx, opts)) || null;
  } catch (e) {
    return null;
  }
}

function statePath(ctx) {
  return path.join(ctx.configDir, STATE_FILE);
}

function readState(ctx) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(ctx), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const hasPrimary = typeof raw.primary === 'string' && raw.primary.length > 0;
    const hasBlind = typeof raw.activeBlind === 'number' && raw.activeBlind > 0;
    const hasRefresh = typeof raw.lastRefreshAt === 'number' && isFinite(raw.lastRefreshAt);
    return hasPrimary || hasBlind || hasRefresh ? raw : null;
  } catch (e) {
    return null;
  }
}

function writeState(ctx, state) {
  try {
    fsutil.atomicWrite(statePath(ctx), JSON.stringify(state, null, 2) + '\n', 0o600);
  } catch (e) {
    /* best effort */
  }
}

function persistState(ctx, state, nowMs) {
  const clean = {};
  if (state && typeof state.primary === 'string' && state.primary.length > 0) {
    clean.primary = state.primary;
    if (typeof state.switchedTo === 'string') clean.switchedTo = state.switchedTo;
    if (typeof state.at === 'number' && isFinite(state.at)) clean.at = state.at;
  }
  if (state && typeof state.activeBlind === 'number' && state.activeBlind > 0) {
    clean.activeBlind = state.activeBlind;
    if (typeof state.activeBlindAccount === 'string') clean.activeBlindAccount = state.activeBlindAccount;
  }
  if (state && typeof state.lastRefreshAt === 'number' && isFinite(state.lastRefreshAt)) {
    const expired =
      nowMs !== undefined && nowMs >= state.lastRefreshAt && nowMs - state.lastRefreshAt >= REFRESH_COOLDOWN_MS;
    if (!expired) {
      clean.lastRefreshAt = state.lastRefreshAt;
      if (typeof state.lastRefreshAccount === 'string') clean.lastRefreshAccount = state.lastRefreshAccount;
    }
  }
  if (!Object.keys(clean).length) {
    clearState(ctx);
    return null;
  }
  writeState(ctx, clean);
  return clean;
}

// The "switch coming" warning is sent once per crossing: <configDir>/.autoswitch-warn.json { account, at,
// target } until that account drops back under the warning level (or another account is active).
const WARN_FILE = '.autoswitch-warn.json';

function readWarn(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ctx.configDir, WARN_FILE), 'utf8'));
    return j && typeof j.account === 'string' ? j : null;
  } catch {
    return null;
  }
}

function writeWarn(ctx, rec) {
  try {
    fsutil.atomicWrite(path.join(ctx.configDir, WARN_FILE), JSON.stringify(rec, null, 2) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}

function clearWarn(ctx) {
  try {
    fs.unlinkSync(path.join(ctx.configDir, WARN_FILE));
  } catch {
    /* ignore */
  }
}

// autoswitch.warnPoints: warn this many points below the threshold (0 = off).
function warnPointsOf(ctx, opts) {
  if (opts && typeof opts.warnPoints === 'number') return opts.warnPoints;
  try {
    const v = _config.get(ctx, 'autoswitch.warnPoints');
    return typeof v === 'number' && isFinite(v) ? v : 0;
  } catch {
    return 0;
  }
}

// autoswitch.soonestMarginHours (0 = the soonest-reset early move is off).
function soonestMarginOf(ctx, opts) {
  if (opts && opts.soonestMarginHours !== undefined) return opts.soonestMarginHours;
  try {
    return _config.get(ctx, 'autoswitch.soonestMarginHours');
  } catch {
    return 0;
  }
}

// A saved login the server rejected (expired, refresh refused) is never a target: switching to it would put a
// dead token live. -> reason string | null. opts.deadLogin is the test seam.
function deadLoginOf(ctx, name, opts) {
  try {
    if (opts && typeof opts.deadLogin === 'function') return opts.deadLogin(ctx, name) || null;
    return _accountdir.deadLogin(ctx, name, { nowMs: opts && opts.nowMs }) || null;
  } catch {
    return null;
  }
}

// A weekly reset that may move anyone: read from a reading or the reset cache, never estimated or seeded.
function readWeeklyReset(info) {
  const r = usage.weeklyResetOf(info);
  return r && !r.estimated && r.source !== 'seed' ? r : null;
}

function readLiveBlob(ctx) {
  try {
    return ctx.store.getLive();
  } catch {
    return null;
  }
}

// The live access token has simply aged past its expiry (Claude Code renews it on its next request),
// as opposed to a login the server rejects outright.
function liveTokenAged(ctx, nowMs) {
  try {
    const o = JSON.parse(readLiveBlob(ctx)).claudeAiOauth;
    return !!(o && typeof o.expiresAt === 'number' && o.expiresAt <= nowMs);
  } catch {
    return false;
  }
}

// Trigger one cheap headless Claude Code call (`claude -p`) so the CLI renews its own live OAuth token
// without rotating the live refresh token behind Claude Code's back.
async function triggerLiveRefresh(ctx, opts) {
  const runner =
    typeof opts.refreshRunner === 'function'
      ? opts.refreshRunner
      : typeof opts.run === 'function'
        ? opts.run
        : ctx && typeof ctx.run === 'function'
          ? ctx.run
          : null;
  if (!runner && (process.env.KEYFLIP_TEST_OFFLINE === '1' || _spawnguard.active())) {
    return { attempted: false, ok: false, reason: 'offline' };
  }
  const timeoutMs =
    typeof opts.refreshTimeoutMs === 'number' && opts.refreshTimeoutMs > 0 ? opts.refreshTimeoutMs : REFRESH_TIMEOUT_MS;
  try {
    const r = await Promise.resolve((runner || _exec.run)('claude', ['-p', 'ok'], '', { timeoutMs: timeoutMs }));
    return { attempted: true, ok: !!(r && r.code === 0), result: r || null };
  } catch (e) {
    return { attempted: true, ok: false, reason: (e && e.message) || String(e) };
  }
}

// When the windows that put an account over the threshold reset — the moment it has headroom again
// whether or not its usage can be read then. ISO string or null.
function recoverAtOf(u, threshold) {
  if (!u || typeof u !== 'object') return null;
  let wins = [u.fiveHour, u.sevenDay].filter(Boolean);
  if (!wins.length) wins = [u.sevenDayOpus, u.sevenDaySonnet].filter(Boolean);
  let latest = null;
  wins.forEach(function (w) {
    if (typeof w.pct !== 'number' || w.pct < threshold) return;
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!isNaN(t) && (latest === null || t > latest)) latest = t;
  });
  return latest === null ? null : new Date(latest).toISOString();
}

function sleepMs(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

function clearState(ctx) {
  try {
    fs.unlinkSync(statePath(ctx));
  } catch (e) {
    /* ignore */
  }
}

// H4: If the active account's usage reading for this tick is status 'ok' and fresh
// (eff.basis === 'live', not served from a stale/last-good cache) and the window named
// by the hit's kind (five_hour -> fiveHour, seven_day -> sevenDay, seven_day_opus -> sevenDayOpus;
// unknown kind -> both) is below the threshold, ignore the hit and return the log message.
function freshReadingOverrulesHit(activeInfo, eff, hit, threshold) {
  if (!activeInfo || activeInfo.status !== 'ok' || !activeInfo.usage) return null;
  if (!eff || eff.basis !== 'live') return null;
  const u = activeInfo.usage;
  const kind = (hit && hit.kind) || 'unknown';
  if (kind === 'five_hour' || kind === 'seven_day' || kind === 'seven_day_opus') {
    const prop = kind === 'five_hour' ? 'fiveHour' : kind === 'seven_day' ? 'sevenDay' : 'sevenDayOpus';
    const w = u[prop];
    if (w && typeof w.pct === 'number' && w.pct < threshold) {
      return 'limit signal ignored: a fresh reading shows ' + Math.round(w.pct) + '% (' + kind + ')';
    }
    return null;
  }
  const present = [
    { name: 'five_hour', w: u.fiveHour },
    { name: 'seven_day', w: u.sevenDay },
  ].filter(function (x) {
    return x.w && typeof x.w.pct === 'number';
  });
  if (
    present.length &&
    present.every(function (x) {
      return x.w.pct < threshold;
    })
  ) {
    const picked = present.reduce(function (a, b) {
      return b.w.pct > a.w.pct ? b : a;
    });
    return 'limit signal ignored: a fresh reading shows ' + Math.round(picked.w.pct) + '% (' + picked.name + ')';
  }
  return null;
}

// Only rotate to an account we KNOW is below the threshold AND whose breaker is not open
// (recently-failing accounts are skipped until their recovery window).
function poolFor(ctx, candidates, effInfos, need, bopts) {
  return candidates.filter(function (c) {
    const info = effInfos[c.name];
    return info && typeof info.headroom === 'number' && info.headroom > need && breaker.isAvailable(ctx, c.name, bopts);
  });
}

async function attachResetsFor(ctx, opts, nowMs, names, infos) {
  const reader = opts.readReset || _resetread.readReset;
  for (let i = 0; i < names.length; i++) {
    const info = infos[names[i]];
    if (!info) continue;
    try {
      const r = await reader(ctx, names[i], Object.assign({ info: info, nowMs: nowMs }, opts.resetRead || {}));
      if (r) info.reset = r;
    } catch (e) {
      /* a reset we cannot read stays unknown */
    }
  }
}

// ---- the Claude desktop app as a surface of its own ---------------------------------------------
// Desktop Code-tab sessions bill the account the APP is signed into, not the CLI's. The CLI evaluation
// never sees that account, so this one reads it, and when it is at/over its threshold it records a
// pending desktop switch to the best other account that has a saved desktop login. The CLI credential
// is never touched here; the restart itself is the journaled desktop flow's job (desktoprestart.js),
// taken at a turn edge (an app-surface request always runs through the agent, whatever `desktop.agent` says).
const DESKTOP_SOURCE = 'desktop-quota';

// The threshold for the app: autoswitch.appThreshold (default 95), evaluated apart from the CLI's.
function desktopThresholdFor(ctx, opts) {
  if (typeof opts.appThreshold === 'number') return opts.appThreshold;
  try {
    return _config.get(ctx, 'autoswitch.appThreshold');
  } catch (e) {
    return 95;
  }
}

function desktopTurnWaitSeconds(ctx, opts) {
  if (typeof opts.desktopTurnWaitSeconds === 'number') return opts.desktopTurnWaitSeconds;
  try {
    return _config.get(ctx, 'autoswitch.desktopTurnWaitSeconds');
  } catch (e) {
    return 1200;
  }
}

function unknownTargetPolicyOf(ctx, opts) {
  let raw = opts && opts.unknownTarget !== undefined ? opts.unknownTarget : undefined;
  if (raw === undefined) {
    try {
      raw = _config.get(ctx, 'autoswitch.unknownTarget');
    } catch {
      raw = 'never';
    }
  }
  return raw === 'guarded' ? 'guarded' : 'never';
}

function unknownGuardPath(ctx) {
  return path.join(ctx.configDir, UNKNOWN_GUARD_FILE);
}

function readUnknownGuard(ctx, nowMs) {
  const empty = Object.create(null);
  if (!ctx || !ctx.configDir) return empty;
  try {
    const raw = JSON.parse(fs.readFileSync(unknownGuardPath(ctx), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
    ['desktop', 'cli'].forEach(function (surface) {
      const rec = raw[surface];
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
      if (typeof rec.from !== 'string' || typeof rec.to !== 'string' || typeof rec.at !== 'number') return;
      if (!Number.isFinite(rec.at)) return;
      if (nowMs !== undefined && nowMs - rec.at > UNKNOWN_HISTORY_WINDOW_MS) return;
      empty[surface] = { from: rec.from, to: rec.to, at: rec.at };
    });
  } catch {
    /* missing or corrupt guard starts empty */
  }
  return empty;
}

function writeUnknownGuard(ctx, surface, rec, nowMs) {
  if (!ctx || !ctx.configDir) return;
  const cur = readUnknownGuard(ctx, nowMs);
  if (rec) cur[surface] = { from: rec.from, to: rec.to, at: rec.at };
  else delete cur[surface];
  const clean = Object.create(null);
  Object.keys(cur).forEach(function (k) {
    clean[k] = cur[k];
  });
  try {
    if (!Object.keys(clean).length) {
      fs.rmSync(unknownGuardPath(ctx), { force: true });
      return;
    }
    fs.mkdirSync(ctx.configDir, { recursive: true });
    fsutil.atomicWrite(unknownGuardPath(ctx), JSON.stringify(clean, null, 2) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}

function clearUnknownGuard(ctx, surface) {
  writeUnknownGuard(ctx, surface, null);
}

// Check whether `accountName` was seen at 100% utilization within `windowMs` in keyflip's usage history.
// Corrupt lines are skipped individually so one partial write does not hide valid history; only when
// the file is unreadable or every non-empty line is corrupt does it return { exhausted: true, unreadable: true }
// (safe side: refuse guarded unknown switch when history cannot be verified at all).
function wasExhaustedRecently(ctx, accountName, nowMs, windowMs) {
  const win = windowMs !== undefined ? windowMs : UNKNOWN_HISTORY_WINDOW_MS;
  if (!ctx || !ctx.configDir || !accountName) return { exhausted: false, unreadable: false };
  const file = history.usageFile(ctx);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exhausted: false, unreadable: false };
    return { exhausted: true, unreadable: true };
  }
  const lines = String(raw)
    .split('\n')
    .filter(function (l) {
      return l.trim().length > 0;
    });
  if (!lines.length) return { exhausted: false, unreadable: false };
  let validLines = 0;
  let badLines = 0;
  for (let i = 0; i < lines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      badLines += 1;
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      badLines += 1;
      continue;
    }
    validLines += 1;
    if (entry.account !== accountName) continue;
    const t = typeof entry.at === 'number' ? entry.at : Date.parse(entry.at);
    if (!Number.isFinite(t) || t > nowMs || nowMs - t > win) continue;
    if (
      (typeof entry.fiveHour === 'number' && entry.fiveHour >= 100) ||
      (typeof entry.sevenDay === 'number' && entry.sevenDay >= 100)
    ) {
      return { exhausted: true, unreadable: false, seenAt: t };
    }
  }
  if (badLines > 0 && badLines >= validLines) {
    return { exhausted: true, unreadable: true };
  }
  return { exhausted: false, unreadable: false, skippedBadLines: badLines };
}

async function notifyNoReadableTarget(ctx, episodeKey, message, opts, nowMs) {
  return _desktoprestart.notifyOncePerEpisode(
    ctx,
    episodeKey,
    function () {
      if (opts && typeof opts.notify === 'function') {
        return opts.notify('quota', message);
      }
      return _notify.send(ctx, 'quota', { message: message }, { run: opts && opts.run, fetch: opts && opts.fetch });
    },
    { nowMs: nowMs, cooldownMs: opts && opts.ownerNotifyCooldownMs },
  );
}

async function desktopSurfaceTick(ctx, opts, cliResult) {
  if (opts.desktop === false) return null;
  const seamed = typeof opts.desktopAccount === 'function';
  if (!seamed && (!ctx.appDataDir || process.env.KEYFLIP_TEST_OFFLINE === '1' || _spawnguard.active())) return null;
  // The CLI moved this tick: Desktop follows that move through the pending record the caller writes.
  if (cliResult && (cliResult.state === 'switched' || cliResult.state === 'switched-back')) return null;

  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const dThreshold = desktopThresholdFor(ctx, opts);
  const margin = 100 - dThreshold;
  const strategy = opts.strategy || 'next-available';
  const base = { account: null, headroom: null, threshold: dThreshold };
  function result(state, extra, line) {
    return Object.assign({ state: state }, base, extra || {}, { line: 'desktop app: ' + line });
  }

  let app = null;
  try {
    app = await (seamed ? opts.desktopAccount(ctx) : _desktoprestart.desktopAccountNow(ctx));
  } catch (e) {
    app = null;
  }
  if (!app && !seamed && !_desktoprestart.canCheckDesktop(ctx)) {
    // Without the Keychain nothing here can tell the app's account, so the automatic switch is off. Say it where
    // the person sees it, but only to someone it could have switched (two saved desktop logins).
    const logins = core.listProfiles(ctx).filter(function (e) {
      return e.enabled !== false && _appauth.hasProfile(ctx, e.name);
    }).length;
    let told = null;
    if (logins > 1) {
      told = await _desktoprestart.notifyAutoOff(ctx, opts.notify, nowMs, { run: opts.run });
    }
    return result(
      'unchecked',
      { reason: 'Keychain permission needed', ownerNotified: !!(told && told.sent) },
      'not switched automatically: its account cannot be read without Keychain permission; ' +
        'switch it by hand with: keyflip <account> --only app',
    );
  }
  if (!app)
    return result(
      'unknown',
      { reason: 'account not recognised' },
      'its account could not be confirmed, or is not a saved profile',
    );
  base.account = app;

  // Never undo a manual switch: a desktop someone moved here by hand stays for desktop.minSwitchIntervalHours.
  const hold = _desktophold.activeHold(ctx, { nowMs: nowMs });
  if (hold && hold.target === app) {
    return result(
      'manual-hold',
      { reason: 'switched by hand', until: new Date(hold.until).toISOString() },
      app +
        ' was chosen by hand at ' +
        new Date(hold.at).toISOString() +
        '; not moving it before ' +
        new Date(hold.until).toISOString(),
    );
  }

  let maxStaleMs = opts.maxStaleMs;
  if (maxStaleMs === undefined) {
    try {
      maxStaleMs = _config.get(ctx, 'autoswitch.maxStaleSeconds') * 1000;
    } catch (e) {
      maxStaleMs = 900 * 1000;
    }
  }
  const usageFor = typeof opts.usageFor === 'function' ? opts.usageFor : usage.usageForProfiles;
  const list = core.listProfiles(ctx);
  const cliActive = list.find(function (e) {
    return e.active;
  });
  const readOpts = function (liveFor) {
    return {
      fetch: opts.fetch,
      probeFetch: opts.probeFetch,
      webFetch: opts.webFetch,
      findSession: opts.findSession,
      nowMs: opts.nowMs,
      cacheTtlMs: opts.cacheTtlMs,
      lockTimeoutMs: opts.lockTimeoutMs,
      liveFor: liveFor,
    };
  };
  const appInfos = await usageFor(ctx, [app], readOpts(cliActive && cliActive.name === app ? app : undefined));
  const appInfo = appInfos ? appInfos[app] : null;
  const eff = usage.effectiveHeadroom(appInfo, nowMs, maxStaleMs);
  const dGuard = readUnknownGuard(ctx, nowMs).desktop || null;
  if (typeof eff.headroom !== 'number') {
    const why = (appInfo && appInfo.status) || 'no reading';
    if (dGuard && dGuard.to === app) {
      let oldAtLimit = true;
      try {
        const oldInfos = await usageFor(ctx, [dGuard.from], readOpts(undefined));
        const oldEff = usage.effectiveHeadroom(oldInfos ? oldInfos[dGuard.from] : null, nowMs, maxStaleMs);
        oldAtLimit = typeof oldEff.headroom !== 'number' || oldEff.headroom <= 0;
      } catch {
        oldAtLimit = true;
      }
      if (oldAtLimit) {
        const stopMsg =
          'keyflip: desktop app moved to ' +
          app +
          ' (reading failed) and ' +
          dGuard.from +
          ' is still at 100% — stopped to avoid ping-pong';
        _log.log('autoswitch: ' + stopMsg);
        const nRes = await notifyNoReadableTarget(ctx, 'unknown-escape-stopped:desktop:' + app, stopMsg, opts, nowMs);
        return result(
          'no-target',
          {
            reason:
              'no readable target: ' +
              app +
              ' unreadable after guarded move and ' +
              dGuard.from +
              ' still at 100% — stopped (no ping-pong)',
            pingPongStopped: true,
            ownerNotified: !!nRes.sent,
          },
          app + ' unreadable after guarded move and ' + dGuard.from + ' still at 100% — stopping (no ping-pong)',
        );
      }
    }
    return result('unknown', { reason: 'usage ' + why }, app + ' usage unknown (' + why + ') — waiting');
  }
  base.headroom = eff.headroom;
  const label = app + ' ' + Math.round(100 - eff.headroom) + '% used';
  if (eff.headroom > margin) {
    if (dGuard && dGuard.to === app) clearUnknownGuard(ctx, 'desktop');
    return result('below', null, label + ' — ok');
  }

  // Over its threshold: which other account can take the app?
  const hasLogin =
    typeof opts.hasDesktopLogin === 'function'
      ? opts.hasDesktopLogin
      : function (c, name) {
          return !_appauth.savedLoginProblem(c, name);
        };
  const appIdx = list.findIndex(function (e) {
    return e.name === app;
  });
  let candidates = [];
  for (let k = 1; k <= list.length; k++) {
    const e = list[(Math.max(appIdx, 0) + k) % list.length];
    if (e.name === app || e.enabled === false) continue;
    if (dGuard && dGuard.to === app && eff.headroom <= 0 && e.name === dGuard.from) continue;
    let ok = false;
    try {
      ok = !!hasLogin(ctx, e.name);
    } catch (err) {
      ok = false;
    }
    if (!ok) continue;
    let wrong = null;
    try {
      wrong = _identity.wrongOwnerOf(ctx, e.name);
    } catch (err) {
      wrong = null;
    }
    if (!wrong && !deadLoginOf(ctx, e.name, opts) && !_appsignin.refusedAt(ctx, e.name)) candidates.push(e);
  }
  if (opts.group) candidates = _groups.filterProfiles(ctx, candidates, opts.group);
  const names = candidates.map(function (e) {
    return e.name;
  });
  const effInfos = {};
  if (names.length) {
    const cinfos = (await usageFor(ctx, names, readOpts(undefined))) || {};
    candidates.forEach(function (c) {
      const info = cinfos[c.name];
      const e = usage.effectiveHeadroom(info, nowMs, maxStaleMs);
      effInfos[c.name] = info ? Object.assign({}, info, { headroom: e.headroom, usage: info.usage || e.usage }) : info;
    });
  }
  // Never pick a fuller account: a target must have more headroom than the account the desktop is on.
  const pool = poolFor(ctx, candidates, effInfos, margin, { nowMs: opts.nowMs }).filter(function (c) {
    return effInfos[c.name].headroom > eff.headroom;
  });
  const over = label + ' (threshold ' + dThreshold + '%)';
  // Unknown-usage target policy (autoswitch.unknownTarget = 'never' | 'guarded', default 'never'):
  // When the account at 100% has no readable candidate with headroom, 'never' refuses blind targets
  // and notifies the owner once per episode; 'guarded' permits a sole unknown candidate only when
  // keyflip's usage history has no 100% reading for it in the last 5h, and stops on ping-pong.
  let lastResort = false;
  if (!pool.length && eff.headroom <= 0) {
    if (dGuard && dGuard.to === app) {
      const stopMsg =
        'keyflip: desktop app ' +
        app +
        ' reads 100% after guarded move from ' +
        dGuard.from +
        ' — stopped to avoid ping-pong';
      _log.log('autoswitch: ' + stopMsg);
      const nRes = await notifyNoReadableTarget(ctx, 'unknown-escape-stopped:desktop:' + app, stopMsg, opts, nowMs);
      return result(
        'no-target',
        {
          reason: 'no readable target: ' + app + ' read 100% after guarded move — stopped (no ping-pong)',
          pingPongStopped: true,
          ownerNotified: !!nRes.sent,
        },
        over + ' after guarded move — stopping (no ping-pong)',
      );
    }
    const blind = candidates
      .filter(function (c) {
        const info = effInfos[c.name];
        return !(info && typeof info.headroom === 'number') && breaker.isAvailable(ctx, c.name, { nowMs: opts.nowMs });
      })
      .sort(function (a, b) {
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
    if (blind.length) {
      const policy = unknownTargetPolicyOf(ctx, opts);
      if (policy !== 'guarded') {
        const msg =
          'keyflip: desktop app ' + app + ' is at 100% and no readable target is available — staying on ' + app;
        const nRes = await notifyNoReadableTarget(ctx, 'no-readable-target:desktop:' + app, msg, opts, nowMs);
        return result(
          'no-target',
          {
            reason: 'no readable target',
            unknownCandidates: blind.map(function (c) {
              return c.name;
            }),
            ownerNotified: !!nRes.sent,
          },
          over + ' — no readable target — staying',
        );
      }
      if (blind.length > 1) {
        const msg =
          'keyflip: desktop app ' +
          app +
          ' is at 100% and multiple unknown targets exist with no readable target — staying on ' +
          app;
        const nRes = await notifyNoReadableTarget(ctx, 'no-readable-target:desktop:' + app, msg, opts, nowMs);
        return result(
          'no-target',
          {
            reason: 'no readable target',
            unknownCandidates: blind.map(function (c) {
              return c.name;
            }),
            ownerNotified: !!nRes.sent,
          },
          over + ' — no readable target — staying',
        );
      }
      const sole = blind[0];
      const hist = wasExhaustedRecently(ctx, sole.name, nowMs, UNKNOWN_HISTORY_WINDOW_MS);
      if (hist.exhausted) {
        const whyBlocked = hist.unreadable ? 'usage history unreadable' : 'seen at 100% in last 5h';
        const msg =
          'keyflip: desktop app ' +
          app +
          ' is at 100% and ' +
          sole.name +
          ' (' +
          whyBlocked +
          ') cannot be used as a guarded target';
        const nRes = await notifyNoReadableTarget(ctx, 'no-readable-target:desktop:' + app, msg, opts, nowMs);
        return result(
          'no-target',
          {
            reason: 'no readable target (' + sole.name + ' ' + whyBlocked + ')',
            unknownBlocked: sole.name,
            ownerNotified: !!nRes.sent,
          },
          over + ' — no readable target (' + sole.name + ' ' + whyBlocked + ') — staying',
        );
      }
      pool.push(sole);
      lastResort = true;
    }
  }
  if (!pool.length) {
    return result(
      'no-target',
      { reason: 'no other account with a desktop login has headroom' },
      over + ' but no other account with a desktop login has headroom — staying',
    );
  }

  // A request already waiting for a pool member, or a flow already running, is left alone: choosing a
  // new "best" every tick would restart the wait and make two writers fight over the target.
  const inPool = function (name) {
    return pool.some(function (c) {
      return c.name === name;
    });
  };
  const agentNote =
    'the desktop agent switches it at a turn edge, waiting up to ' +
    Math.round(desktopTurnWaitSeconds(ctx, opts) / 60) +
    ' min for a busy session';
  const flow = _journal.listOpen(ctx)[0];
  if (flow && inPool(flow.target)) {
    // The flow reads `exhausted` from the pending record each agent tick, so a running flow gets the grace too (FAB-5034).
    if (eff.headroom <= 0) _desktoprestart.markPendingExhausted(ctx, flow.target);
    return result(
      'requested',
      { target: flow.target, inFlight: true },
      over + ' → switch to ' + flow.target + ' in progress',
    );
  }
  const pending = _desktoprestart.readPending(ctx);
  const waiting = pending
    ? pending.actions.find(function (a) {
        // A person's request comes first, also when it is for an account this would not choose.
        return a.kind === 'account' && (inPool(a.target) || !_desktophold.isAutomatic(a));
      })
    : null;
  if (waiting) {
    // Raised below 100% and now spent: the waiting request gets the short exhausted grace from here on.
    if (eff.headroom <= 0 && !waiting.exhausted) _desktoprestart.markPendingExhausted(ctx, waiting.target);
    return result(
      'requested',
      { target: waiting.target, pending: true },
      over + ' → switch to ' + waiting.target + ' already requested; ' + agentNote,
    );
  }

  if (strategy === 'soonest-reset') await attachResetsFor(ctx, opts, nowMs, names, effInfos);
  const picked = usage.pickByStrategy(pool, effInfos, strategy, { model: opts.model }) || pool[0];

  // Anti ping-pong: the flow's own cooldown (desktop.minSwitchIntervalHours) also guards the request.
  let minHours = 12;
  try {
    minHours = _config.get(ctx, 'desktop.minSwitchIntervalHours');
  } catch (e) {
    minHours = 12;
  }
  const cd = _desktopflow.checkCooldown(ctx, picked.name, nowMs, minHours);
  // A spent account (100% used) cannot call the model at all, so the anti-ping-pong interval must not
  // keep it there. Only the interval yields: the stopped-switch and quit-retry guards still hold.
  const exhausted = eff.headroom <= 0;
  const hard = exhausted ? _desktopflow.checkCooldown(ctx, picked.name, nowMs, minHours, { skipInterval: true }) : cd;
  if (hard)
    return result('cooldown', { target: picked.name, reason: hard }, over + ' — not switching yet (' + hard + ')');
  const intervalOverridden = !!cd && exhausted && !hard;
  const overrideNote = intervalOverridden ? '; exhausted: interval overridden' : '';

  const action = {
    kind: 'account',
    target: picked.name,
    email: null,
    reason: lastResort ? 'app quota; usage unreadable, last resort' : 'app quota',
    source: DESKTOP_SOURCE,
    from: app,
  };
  if (exhausted) action.exhausted = true;
  const requestDesktop =
    typeof opts.requestDesktop === 'function'
      ? opts.requestDesktop
      : function (to, a) {
          _desktoprestart.request(ctx, a, { nowMs: nowMs });
          return true;
        };
  let requested = false;
  try {
    requested = !!(await requestDesktop(picked, action));
  } catch (e) {
    requested = false;
  }
  if (!requested) {
    return result(
      'unknown',
      { target: picked.name, reason: 'request failed' },
      over + ' but the switch request could not be recorded',
    );
  }
  history.recordEvent(ctx, {
    kind: 'autoswitch-desktop',
    from: app,
    to: picked.name,
    reason:
      'desktop app usage ' +
      Math.round(100 - eff.headroom) +
      '% >= threshold ' +
      dThreshold +
      (intervalOverridden ? '; exhausted: interval overridden' : ''),
  });
  if (lastResort) {
    writeUnknownGuard(ctx, 'desktop', { from: app, to: picked.name, at: nowMs }, nowMs);
  } else {
    clearUnknownGuard(ctx, 'desktop');
  }
  _ledger.append(ctx, {
    kind: 'desktop.switch',
    tool: 'claude',
    surface: 'app',
    account: picked.name,
    owner: 'keyflip:autoswitch',
    result: 'requested',
    reason:
      app +
      ' -> ' +
      picked.name +
      ': ' +
      over +
      (lastResort ? '; usage unreadable; last resort' : '; most headroom') +
      overrideNote,
  });
  return result(
    'requested',
    { target: picked.name, lastResort: lastResort, intervalOverridden: intervalOverridden },
    over +
      ' → switch to ' +
      picked.name +
      (lastResort ? ' (last resort)' : '') +
      ' requested' +
      overrideNote +
      '; ' +
      agentNote,
  );
}

async function tickInner(ctx, opts, out) {
  opts = opts || {};
  const step =
    typeof opts.onStep === 'function'
      ? function (name) {
          try {
            opts.onStep(name);
          } catch {
            /* observer errors never break tick */
          }
        }
      : function () {};
  step('recover-txn');
  // §4.2: a record left in `phase:"probing"` (crash mid-transaction) is rolled back first.
  try {
    const rec = _fosurface.recoverCrashedTxn(ctx, { nowMs: opts.nowMs, pidAlive: opts.pidAlive });
    if (rec && rec.rolledBack) out.recoveredTxn = rec;
  } catch {
    /* never break tick */
  }
  // §8.3 one-time pending gateway migration + §8.1 step 3 Desktop `3p` leftover re-check.
  try {
    const isRunningFn =
      typeof opts.isDesktopRunning === 'function'
        ? opts.isDesktopRunning
        : typeof opts.isRunning === 'function'
          ? opts.isRunning
          : null;
    const mig = _desktoprestart.migratePendingGateway(ctx, {
      isRunning: isRunningFn,
      run: opts.run || ctx.run,
    });
    if (mig && mig.migrated) {
      out.migratedGateway = mig;
    } else if (ctx && ctx.appDataDir && _desktopgw.hasLeftovers(ctx)) {
      const deskRunning = isRunningFn
        ? !!isRunningFn()
        : process.env.KEYFLIP_TEST_OFFLINE === '1' && !opts.run && !ctx.run
          ? false
          : _desktoprestart.isMainAppRunning(ctx, opts.run || ctx.run);
      if (!deskRunning) _desktopgw.restore(ctx);
    }
  } catch {
    /* never break tick */
  }
  // §4.4: Desktop-leak guard while `cli-settings` is kept.
  try {
    const leakNotify =
      typeof opts.notify === 'function'
        ? opts.notify
        : opts.failover && typeof opts.failover.notify === 'function'
          ? opts.failover.notify
          : null;
    const leak = await _fosurface.checkDesktopLeak(ctx, {
      listProcesses: opts.listProcesses,
      run: opts.run,
      spawn: opts.spawn,
      env: opts.env,
      nowMs: opts.nowMs,
      notify: leakNotify,
    });
    if (leak && leak.leaked) out.desktopLeak = leak;
  } catch {
    /* never break tick */
  }
  // Switch at >= N% utilization. 95 (P3): late enough not to waste a window, early enough that the
  // next account is in place before the current one starts refusing.
  const threshold = opts.threshold !== undefined ? opts.threshold : DEFAULT_THRESHOLD;
  const strategy = opts.strategy || 'next-available';
  step('identity');
  // P2: the active account is the one the LIVE TOKEN belongs to. Resolve it first (offline match,
  // else the profile endpoint once per token), and if ~/.claude.json carries another account's label,
  // repair the label — under the switch lock when the caller provides one.
  if (opts.resolveIdentity !== false) {
    try {
      await _identity.resolveLive(ctx, { fetch: opts.identityFetch || opts.fetch, nowMs: opts.nowMs });
      const doRepair =
        opts.repairLabel ||
        function () {
          return _identity.repairIfMismatched(ctx);
        };
      const rep = await doRepair();
      if (rep && rep.repaired) {
        out.identityRepair = rep;
        history.recordEvent(ctx, {
          kind: 'identity-repair',
          from: rep.from || null,
          to: rep.to,
          reason: 'the live token belongs to ' + rep.to + '; the ~/.claude.json label said ' + (rep.from || 'nothing'),
        });
      }
    } catch (e) {
      /* identity stays label-based for this tick */
    }
  }
  const list = core.listProfiles(ctx);
  let activeIdx = -1;
  list.forEach(function (e, i) {
    if (e.active) activeIdx = i;
  });
  if (activeIdx === -1) return { state: 'no-active', active: null, headroom: null, switchedTo: null };
  const active = list[activeIdx];
  const bopts = { nowMs: opts.nowMs };
  const margin = 100 - threshold;
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();

  let st = readState(ctx);
  if (st && st.primary === active.name) {
    const nextSt = Object.assign({}, st);
    delete nextSt.primary;
    delete nextSt.switchedTo;
    delete nextSt.at;
    st = persistState(ctx, nextSt, nowMs);
  }

  const fo = opts.failover ? opts.failover.state() : null;
  const cliGuard = readUnknownGuard(ctx, nowMs).cli || null;
  step('usage');

  let infos = await usage.usageForProfiles(ctx, [active.name], {
    fetch: opts.fetch,
    probeFetch: opts.probeFetch,
    webFetch: opts.webFetch,
    findSession: opts.findSession,
    nowMs: opts.nowMs,
    cacheTtlMs: opts.cacheTtlMs,
    lockTimeoutMs: opts.lockTimeoutMs,
    liveFor: active.name,
    recordHistory: true,
  });
  // While the endpoint is throttled, a RECENT last-good reading still decides (usage.effectiveHeadroom).
  let maxStaleMs = opts.maxStaleMs;
  if (maxStaleMs === undefined) {
    try {
      maxStaleMs = _config.get(ctx, 'autoswitch.maxStaleSeconds') * 1000;
    } catch (e) {
      maxStaleMs = 900 * 1000;
    }
  }
  let eff = usage.effectiveHeadroom(infos[active.name], nowMs, maxStaleMs);
  let activeInfo = infos[active.name] || null;
  let activeStatus = (activeInfo && activeInfo.status) || null;
  let h = eff.headroom;
  let basis = eff.basis;
  let retryAt = (activeInfo && activeInfo.retryAt) || null;

  // When the active account's access token has aged past expiry and no quiet window is active,
  // run one cheap `claude -p` call (at most once per 10 min) so Claude Code refreshes its own token,
  // then re-read usage once.
  let refreshAttempted = false;
  if (
    typeof h !== 'number' &&
    activeStatus === 'expired' &&
    liveTokenAged(ctx, nowMs) &&
    !fo &&
    !(retryAt && nowMs < retryAt)
  ) {
    const lastAt =
      st && st.lastRefreshAccount === active.name && typeof st.lastRefreshAt === 'number' ? st.lastRefreshAt : null;
    const cooledDown = lastAt === null || nowMs < lastAt || nowMs - lastAt >= REFRESH_COOLDOWN_MS;
    if (cooledDown) {
      const blobBefore = readLiveBlob(ctx);
      const ref = await triggerLiveRefresh(ctx, opts);
      if (ref.attempted) {
        refreshAttempted = true;
        st = persistState(
          ctx,
          Object.assign({}, st || {}, { lastRefreshAt: nowMs, lastRefreshAccount: active.name }),
          nowMs,
        );
        const blobAfter = readLiveBlob(ctx);
        if (ref.ok || (blobAfter && blobAfter !== blobBefore)) {
          infos = await usage.usageForProfiles(ctx, [active.name], {
            fetch: opts.fetch,
            probeFetch: opts.probeFetch,
            webFetch: opts.webFetch,
            findSession: opts.findSession,
            nowMs: opts.nowMs,
            cacheTtlMs: 0,
            lockTimeoutMs: opts.lockTimeoutMs,
            liveFor: active.name,
            recordHistory: true,
          });
          eff = usage.effectiveHeadroom(infos[active.name], nowMs, maxStaleMs);
          activeInfo = infos[active.name] || null;
          activeStatus = (activeInfo && activeInfo.status) || null;
          h = eff.headroom;
          basis = eff.basis;
          retryAt = (activeInfo && activeInfo.retryAt) || null;
        }
      }
    }
  }

  // Track consecutive ticks where the active account stays unreadable (not throttled/pending).
  // A non-aged 401/403 is immediately dead (`rejected`); an aged or otherwise blind active account
  // falls over after ACTIVE_BLIND_THRESHOLD consecutive blind ticks (`active-token-expired`).
  const rawHeadroom = h;
  let activeDead = false;
  let activeBlind = 0;
  if (typeof h === 'number') {
    if (st && (st.activeBlind || st.activeBlindAccount)) {
      const nextSt = Object.assign({}, st);
      delete nextSt.activeBlind;
      delete nextSt.activeBlindAccount;
      st = persistState(ctx, nextSt, nowMs);
    }
  } else if (activeStatus === 'expired' && !liveTokenAged(ctx, nowMs)) {
    h = 0;
    basis = 'rejected';
    activeDead = true;
  } else if (activeStatus !== 'throttled' && activeStatus !== 'pending') {
    const prevBlind =
      st && st.activeBlindAccount === active.name && typeof st.activeBlind === 'number' ? st.activeBlind : 0;
    activeBlind = prevBlind + 1;
    st = persistState(
      ctx,
      Object.assign({}, st || {}, { activeBlind: activeBlind, activeBlindAccount: active.name }),
      nowMs,
    );
    if (activeBlind >= ACTIVE_BLIND_THRESHOLD) {
      h = 0;
      basis = 'active-token-expired';
      activeDead = true;
    }
  }
  // Hysteresis: once away (on another account, or on the API failover), come back only at >= this.
  const recoveryFloor = Math.min(95, margin + 10);

  // P4: the API failover (keysmith) — engaged when every account is KNOWN to be over the threshold,
  // released as soon as a Claude account has recovered (or the gateway stops answering).
  // opts.failover = { state, engage, release, check?, markLost?, clearLost? }.
  let limitHit = null;
  if (!fo && !activeDead && opts.limitSignal !== false) {
    const sigFn = typeof opts.limitSignal === 'function' ? opts.limitSignal : _limitsignal.recentLimitHit;
    try {
      const hit = await sigFn(ctx, {
        nowMs: opts.nowMs,
        activeAccount: active.name,
        claudeDir: opts.claudeDir,
        appAccount: opts.appAccount,
      });
      if (hit && hit.at) {
        const ignoredMsg = freshReadingOverrulesHit(activeInfo, eff, hit, threshold);
        if (ignoredMsg) {
          _log.log(ignoredMsg);
          out.limitSignalIgnored = ignoredMsg;
        } else {
          h = 0;
          basis = 'limit-signal';
          limitHit = { at: hit.at, resetsAt: hit.resetsAt || null, kind: hit.kind || 'unknown' };
          if (limitHit.resetsAt) {
            const resetMs = Date.parse(limitHit.resetsAt);
            if (isFinite(resetMs) && resetMs > nowMs) {
              breaker.markCooldown(ctx, active.name, resetMs - nowMs, 'quota', bopts);
            }
          }
        }
      }
    } catch (e) {
      /* broken limitSignal never breaks tick */
    }
  }
  async function releaseFailover(to, why, extra) {
    if (!fo) return false;
    try {
      const r = await opts.failover.release(Object.assign({ to: to, reason: why }, extra || {}));
      return !!(r && r.ok);
    } catch (e) {
      return false;
    }
  }
  async function noCandidate(extra) {
    const base = Object.assign(
      { state: 'no-candidate', active: active, headroom: h, switchedTo: null },
      limitHit ? { basis: basis, limitHit: limitHit } : {},
      extra || {},
    );
    if (!opts.failover) return base;
    if (fo) return Object.assign(base, { state: 'failover', failover: fo });
    if (opts.failover.enabled === false) return base;
    let e;
    try {
      const engageInfo = {
        from: active.name,
        reason: limitHit
          ? _limitsignal.formatLimitHitReason(limitHit, { timeZone: opts.timeZone })
          : activeDead
            ? basis === 'active-token-expired'
              ? 'the live login of ' +
                active.name +
                ' expired and could not be refreshed, and no other account has headroom'
              : 'the live login of ' + active.name + ' is rejected and no other account has headroom'
            : 'usage ' + Math.round(100 - h) + '% >= ' + threshold + '% and no other account below it',
        recoverAt: limitHit
          ? limitHit.resetsAt
          : activeDead
            ? null
            : recoverAtOf((activeInfo && (activeInfo.usage || activeInfo.lastGood)) || null, threshold),
      };
      if (opts.nowMs !== undefined) engageInfo.nowMs = opts.nowMs;
      e = await opts.failover.engage(engageInfo);
    } catch (err) {
      e = { ok: false, reason: (err && err.message) || String(err) };
    }
    if (e && e.ok) return Object.assign(base, { state: 'failover-engaged', failover: e.state || null });
    if (e && e.disabled) return base;
    if (e && e.retry) {
      return Object.assign(base, { failoverRetry: true, failoverError: e.reason || 'keychain unavailable' });
    }
    if (e && e.backoff) {
      return Object.assign(base, { failoverError: e.reason || 'failover unavailable' });
    }
    return Object.assign(base, { failoverError: (e && e.reason) || 'failover unavailable' });
  }

  // While on the failover, the gateway must still be there: Claude Code points at it, so a dead
  // gateway is a dead Claude Code. Retry up to 3 times within the tick (2 s, 5 s, 10 s), then hold
  // the failover in a degraded state for failover.lostGraceSeconds before releasing it.
  if (fo && typeof opts.failover.check === 'function') {
    step('failover-check');
    const existingLostSince = (fo && fo.lostSince) || null;
    const runCheck = async function () {
      try {
        const r = await opts.failover.check();
        return r && typeof r === 'object' ? r : { ok: !!r };
      } catch (e) {
        return { ok: false, reason: (e && e.message) || String(e) };
      }
    };
    const firstPause = opts.failoverRecheckMs !== undefined ? opts.failoverRecheckMs : 2000;
    const pauses = [firstPause, 5000, 10000];
    let ok = await runCheck();
    for (let i = 0; i < pauses.length && (!ok || (!ok.ok && !ok.retry)); i++) {
      await (opts.sleep || sleepMs)(pauses[i]);
      ok = await runCheck();
    }
    if (ok && ok.ok) {
      if (existingLostSince) {
        delete fo.lostSince;
        if (typeof opts.failover.clearLost === 'function') opts.failover.clearLost();
        else _log.log('gateway back');
        out.gatewayBack = true;
      }
    } else if (ok && ok.retry) {
      // Transient keychain unavailability: retry next tick without marking lost or releasing.
      out.failoverRetry = true;
    } else {
      const why = 'the failover gateway stopped answering (' + ((ok && ok.reason) || 'no answer') + ')';
      let graceSec = 300;
      if (typeof opts.lostGraceSeconds === 'number' && opts.lostGraceSeconds > 0) {
        graceSec = opts.lostGraceSeconds;
      } else {
        try {
          const cfgGrace = Number(_config.get(ctx, 'failover.lostGraceSeconds'));
          if (isFinite(cfgGrace) && cfgGrace > 0) graceSec = cfgGrace;
        } catch (e) {
          graceSec = 300;
        }
      }
      if (!existingLostSince) {
        const lostSince = new Date(nowMs).toISOString();
        fo.lostSince = lostSince;
        if (typeof opts.failover.markLost === 'function') opts.failover.markLost(lostSince);
        const notifyFn =
          typeof opts.notify === 'function'
            ? opts.notify
            : opts.failover && typeof opts.failover.notify === 'function'
              ? opts.failover.notify
              : null;
        if (notifyFn) {
          const mins = Math.max(1, Math.round(graceSec / 60));
          try {
            await notifyFn(
              'quota',
              'The failover gateway is not answering — holding the failover for up to ' + mins + ' min',
            );
          } catch (e) {
            /* notify never breaks tick */
          }
        }
        return {
          state: 'failover-degraded',
          active: active,
          headroom: h,
          switchedTo: null,
          reason: why,
          lostSince: lostSince,
          failover: fo,
        };
      }
      const lostMs = Date.parse(existingLostSince);
      if (isFinite(lostMs) && nowMs - lostMs >= graceSec * 1000) {
        delete fo.lostSince;
        const rel = await releaseFailover(active.name, why, { lost: true });
        return {
          state: 'failover-lost',
          active: active,
          headroom: h,
          switchedTo: null,
          reason: why,
          failoverReleased: rel,
        };
      }
      return {
        state: 'failover-degraded',
        active: active,
        headroom: h,
        switchedTo: null,
        reason: why,
        lostSince: existingLostSince,
        failover: fo,
      };
    }
  }
  // A manual engage (`keyflip failover on`) never auto-releases: only `keyflip failover off` or a
  // lost gateway past the grace period above ends it.
  if (fo && fo.manual) {
    return { state: 'failover', active: active, headroom: h, switchedTo: null, basis: basis, failover: fo };
  }
  if (fo && typeof h === 'number' && h >= recoveryFloor) {
    await releaseFailover(active.name, active.name + ' recovered (' + Math.round(h) + '% headroom)');
    return { state: 'failback', active: active, headroom: h, switchedTo: null, basis: basis };
  }
  // The window that put the account over has reset: it has headroom now even if its usage cannot be
  // read (on the failover nothing renews the live token, so the read may keep failing).
  if (fo && typeof rawHeadroom !== 'number' && fo.recoverAt && Date.parse(fo.recoverAt) <= nowMs) {
    await releaseFailover(active.name, active.name + "'s usage window reset at " + fo.recoverAt);
    return { state: 'failback', active: active, headroom: null, switchedTo: null, basis: 'window-reset' };
  }

  // autoswitch.warmCacheWaitSeconds: a running turn on a warm prompt cache may finish first. Asked right
  // before each of the three moves (back, early, threshold) and only while the account can still answer.
  function heldForTurn(target) {
    if (fo || activeDead || limitHit) return null;
    const w = _warmcache.hold(
      ctx,
      Object.assign({}, opts, { account: active.name, activeAccount: active.name, headroom: h, nowMs: nowMs }),
    );
    if (!w) return null;
    return {
      state: 'deferred',
      active: active,
      headroom: h,
      switchedTo: null,
      basis: basis,
      target: target.name,
      reason: w.reason,
      waitUntil: new Date(w.until).toISOString(),
    };
  }

  // Every switch of a tick. It can wait for the lock, and a person can choose an account meanwhile: theirs stays, the
  // next tick reads the usage of that one.
  function moveTo(target) {
    return opts.performSwitch
      ? opts.performSwitch(target.name, active.name)
      : switchFrom(ctx, target.name, active.name);
  }
  function overtaken(target, did) {
    return {
      state: 'deferred',
      active: active,
      headroom: h,
      switchedTo: null,
      basis: basis,
      target: target.name,
      reason: 'Claude Code was moved to ' + did.overtaken + ' while this switch waited',
    };
  }

  // Automatic switch-back: if we previously auto-switched away from a primary
  // account and that primary account is enabled, healthy, and has recovered
  // with a +10% hysteresis buffer above the threshold, return to it.
  if (
    st &&
    st.primary &&
    st.primary !== active.name &&
    opts.returnToPrimary !== false &&
    !(cliGuard && cliGuard.to === active.name && st.primary === cliGuard.from && (typeof h !== 'number' || h <= 0))
  ) {
    step('return-primary');
    const primaryProfile = list.find(function (e) {
      return e.name === st.primary && e.enabled !== false;
    });
    let primaryHasCli = false;
    if (primaryProfile) {
      try {
        primaryHasCli = !!ctx.store.getProfile(primaryProfile.name);
        // a primary whose saved login is a copy of another account's token: returning changes nothing
        if (primaryHasCli && _dupcred.switchRefusal(ctx, primaryProfile.name)) primaryHasCli = false;
      } catch (e) {
        primaryHasCli = false;
      }
    }
    if (
      primaryProfile &&
      primaryHasCli &&
      !deadLoginOf(ctx, primaryProfile.name, opts) &&
      breaker.isAvailable(ctx, primaryProfile.name, bopts)
    ) {
      const pinfos = await usage.usageForProfiles(ctx, [primaryProfile.name], {
        fetch: opts.fetch,
        probeFetch: opts.probeFetch,
        webFetch: opts.webFetch,
        findSession: opts.findSession,
        nowMs: opts.nowMs,
        cacheTtlMs: opts.cacheTtlMs,
      });
      const pinfo = pinfos[primaryProfile.name];
      // soonest-reset: the primary is not "home" when its weekly window resets later than the active
      // account's by more than the margin — the active one is spent first (both resets must be read).
      let laterReset = null;
      if (
        strategy === 'soonest-reset' &&
        pinfo &&
        pinfo.status === 'ok' &&
        typeof pinfo.headroom === 'number' &&
        typeof h === 'number' &&
        h > margin
      ) {
        const marginH = soonestMarginOf(ctx, opts);
        if (typeof marginH === 'number' && marginH > 0) {
          const pair = {};
          pair[primaryProfile.name] = Object.assign({}, pinfo);
          pair[active.name] = Object.assign({}, activeInfo || {}, { headroom: h, usage: eff.usage || null });
          await attachResetsFor(ctx, opts, nowMs, [primaryProfile.name, active.name], pair);
          const pr = readWeeklyReset(pair[primaryProfile.name]);
          const ar = readWeeklyReset(pair[active.name]);
          if (pr && ar && pr.ms - ar.ms > marginH * 3600 * 1000) {
            laterReset =
              primaryProfile.name +
              "'s weekly window resets " +
              new Date(pr.ms).toISOString() +
              ', after ' +
              active.name +
              "'s (" +
              new Date(ar.ms).toISOString() +
              ')';
          }
        }
      }
      if (laterReset) out.returnHeld = 'not returning to ' + primaryProfile.name + ': ' + laterReset;
      if (
        !laterReset &&
        pinfo &&
        pinfo.status === 'ok' &&
        typeof pinfo.headroom === 'number' &&
        pinfo.headroom >= recoveryFloor
      ) {
        const heldBack = heldForTurn(primaryProfile);
        if (heldBack) return heldBack;
        const didBack = await moveTo(primaryProfile);
        if (didBack && didBack.overtaken) return overtaken(primaryProfile, didBack);
        if (!didBack || didBack.cli !== false) {
          clearState(ctx);
          history.recordEvent(ctx, {
            kind: 'autoswitch-return',
            from: active.name,
            to: primaryProfile.name,
            reason: 'primary recovered (' + Math.round(pinfo.headroom) + '% headroom)',
          });
          const rel = await releaseFailover(primaryProfile.name, 'primary recovered');
          const back = { state: 'switched-back', active: active, headroom: h, switchedTo: primaryProfile };
          if (rel) back.failoverReleased = true;
          return back;
        }
      }
    }
  }

  // Candidates in rotation order with their usage. Only enabled accounts with a captured CLI
  // credential are candidates: switching to an app-only or disabled profile wouldn't change the live
  // login or would violate user pause. A profile whose stored token the profile endpoint named as
  // ANOTHER account's (P2 damage) is skipped: switching "to" it would put that other account live.
  async function gatherCandidates(cacheTtlMs) {
    let candidates = [];
    const skipped = [];
    let dups = null; // name -> duplicate-credential refusal, read once per gather
    for (let k = 1; k <= list.length; k++) {
      const e = list[(activeIdx + k) % list.length];
      if (e.active) continue;
      if (e.enabled === false) continue;
      let hasCli = false;
      try {
        hasCli = !!ctx.store.getProfile(e.name);
      } catch (err) {
        hasCli = false;
        // The Keychain could not be read: the login is likely there, so say so instead of dropping
        // the account as if it had none. It is not a target this check; the next check asks again.
        if (err && err.code === 'EKEYCHAIN') {
          skipped.push({
            name: e.name,
            reason:
              'keychain unreadable, its saved login could not be read this check (' +
              String(err.message || err.code).slice(0, 120) +
              ')',
          });
          continue;
        }
      }
      if (!hasCli) continue;
      let wrong = null;
      try {
        wrong = _identity.wrongOwnerOf(ctx, e.name);
      } catch (err) {
        wrong = null;
      }
      if (wrong) {
        skipped.push({
          name: e.name,
          reason: 'its saved login is ' + wrong + "'s token (keyflip login " + e.name + ')',
        });
        continue;
      }
      const dead = deadLoginOf(ctx, e.name, opts);
      if (dead) {
        skipped.push({ name: e.name, reason: dead });
        continue;
      }
      // A copy of another account's token: switching to it changes the label, not the quota.
      if (dups === null) {
        try {
          dups = _dupcred.refusals(ctx);
        } catch (err) {
          dups = {};
        }
      }
      const dup = dups[e.name] || null;
      if (dup) {
        skipped.push({ name: e.name, reason: dup.reason });
        continue;
      }
      candidates.push(e);
    }
    const extraOut = skipped.length ? { skippedCandidates: skipped } : {};
    // Optional group scoping (config autoswitch.group / --group): rotate only within a tagged pool.
    // Applied BEFORE the usage fetch so out-of-group accounts aren't queried. Preserves rotation order.
    if (opts.group) candidates = _groups.filterProfiles(ctx, candidates, opts.group);
    const effInfos = {};
    if (!candidates.length) return { candidates: candidates, extraOut: extraOut, effInfos: effInfos };
    const cinfos = await usage.usageForProfiles(
      ctx,
      candidates.map(function (e) {
        return e.name;
      }),
      {
        fetch: opts.fetch,
        probeFetch: opts.probeFetch,
        webFetch: opts.webFetch,
        findSession: opts.findSession,
        nowMs: opts.nowMs,
        cacheTtlMs: cacheTtlMs,
      },
    );
    // Feed the circuit breaker: an expired token is a real failure signal; a
    // healthy read is a success. (Only definitive signals — throttled/unknown
    // never move breaker state.)
    candidates.forEach(function (c) {
      const cst = cinfos[c.name] && cinfos[c.name].status;
      if (cst === 'expired') breaker.recordFailure(ctx, c.name, bopts);
      else if (cst === 'ok') breaker.recordSuccess(ctx, c.name, bopts);
    });
    // A throttled candidate with a recent last-good reading is judged on that reading, like the active one.
    candidates.forEach(function (c) {
      const info = cinfos[c.name];
      const e = usage.effectiveHeadroom(info, nowMs, maxStaleMs);
      effInfos[c.name] = info ? Object.assign({}, info, { headroom: e.headroom, usage: info.usage || e.usage }) : info;
    });
    return { candidates: candidates, extraOut: extraOut, effInfos: effInfos };
  }
  function poolOf(candidates, effInfos, need) {
    return poolFor(ctx, candidates, effInfos, need, bopts);
  }
  // soonest-reset: an info without its own weekly reset gets the reset reader's answer (cache, web
  // page, seed) as `info.reset`, which usage.pickByStrategy orders by.
  async function attachResets(names, infos) {
    return attachResetsFor(ctx, opts, nowMs, names, infos);
  }

  // Early switch (strategy soonest-reset): the active account still has headroom, but a candidate's
  // weekly window resets more than autoswitch.soonestMarginHours earlier — spend that one first so its
  // quota is not lost at its reset. Only on READ reset times: an estimated (rolled) or seeded value, or
  // an unknown one on either side, never moves anyone. The CLI switches now; Claude Desktop only gets
  // a pending request, which the journaled desktop flow takes (desktop.minSwitchIntervalHours, idle).
  async function earlySwitch(below) {
    const marginH = soonestMarginOf(ctx, opts);
    if (!(typeof marginH === 'number' && marginH > 0)) return null;
    const activeView = { headroom: h, usage: eff.usage || null };
    const activeInfos = {};
    activeInfos[active.name] = Object.assign({}, activeInfo || {}, activeView);
    await attachResets([active.name], activeInfos);
    const activeReset = usage.weeklyResetOf(activeInfos[active.name]);
    if (!activeReset || activeReset.estimated || activeReset.source === 'seed') return null;
    const g = await gatherCandidates(opts.cacheTtlMs !== undefined ? opts.cacheTtlMs : EARLY_CACHE_TTL_MS);
    // Hysteresis: an early move needs a target with real room (the switch-back floor), not one that just
    // went under the threshold — else an account left at 99 % could be picked again on the next tick.
    const pool = poolOf(g.candidates, g.effInfos, Math.max(margin, recoveryFloor - 0.0001));
    if (!pool.length) return null;
    await attachResets(
      pool.map(function (c) {
        return c.name;
      }),
      g.effInfos,
    );
    const marginMs = marginH * 3600 * 1000;
    const eligible = pool.filter(function (c) {
      const r = usage.weeklyResetOf(g.effInfos[c.name]);
      return !!r && !r.estimated && r.source !== 'seed' && r.ms > nowMs && activeReset.ms - r.ms > marginMs;
    });
    if (!eligible.length) return null;
    const picked = usage.pickByStrategy(eligible, g.effInfos, 'soonest-reset', { model: opts.model });
    if (!picked) return null;
    const pickedReset = usage.weeklyResetOf(g.effInfos[picked.name]);
    const heldEarly = heldForTurn(picked);
    if (heldEarly) return heldEarly;
    const did = await moveTo(picked);
    if (did && did.overtaken) return overtaken(picked, did);
    if (did && did.cli === false) return null;
    // Not a "switched away while exhausted" move: nothing to return to, so no switch-back state.
    clearState(ctx);
    const hoursEarlier = Math.round((activeReset.ms - pickedReset.ms) / 3600000);
    const reason =
      'soonest-reset: ' +
      picked.name +
      "'s weekly window resets " +
      new Date(pickedReset.ms).toISOString() +
      ', ' +
      hoursEarlier +
      ' h before ' +
      active.name +
      "'s (" +
      new Date(activeReset.ms).toISOString() +
      '); margin ' +
      marginH +
      ' h';
    history.recordEvent(ctx, { kind: 'autoswitch-early', from: active.name, to: picked.name, reason: reason });
    let desktopRequested = false;
    try {
      const requestDesktop =
        opts.requestDesktop ||
        function (to) {
          if (!ctx.appDataDir || _appauth.savedLoginProblem(ctx, to.name)) return false;
          _desktoprestart.request(
            ctx,
            { kind: 'account', target: to.name, email: to.email || null, reason: 'autoswitch-early' },
            { nowMs: nowMs },
          );
          return true;
        };
      desktopRequested = !!(await requestDesktop(picked));
    } catch (e) {
      desktopRequested = false;
    }
    const surfaces = await runSurfaceSteps(
      ctx,
      { from: active.name, to: picked.name, reason: reason, early: true },
      opts,
    );
    return Object.assign(
      {},
      below,
      { state: 'switched', early: true, switchedTo: picked, reason: reason, desktopRequested: desktopRequested },
      surfaces ? { surfaces: surfaces } : {},
      g.extraOut,
    );
  }

  // "Switch coming": the active account is within autoswitch.warnPoints of the threshold. Once per
  // crossing, name the account the threshold move would take now (read-only: nothing switches here).
  async function approaching(below) {
    const pts = warnPointsOf(ctx, opts);
    if (!(typeof pts === 'number' && pts > 0)) return below;
    const used = 100 - h;
    const w = readWarn(ctx);
    if (used < threshold - pts) {
      if (w) clearWarn(ctx);
      return below;
    }
    if (w && w.account === active.name) return below;
    const g = await gatherCandidates(opts.cacheTtlMs !== undefined ? opts.cacheTtlMs : EARLY_CACHE_TTL_MS);
    const pool = poolOf(g.candidates, g.effInfos, margin);
    if (pool.length && strategy === 'soonest-reset')
      await attachResets(
        pool.map(function (c) {
          return c.name;
        }),
        g.effInfos,
      );
    const picked = pool.length
      ? usage.pickByStrategy(pool, g.effInfos, strategy, { model: opts.model }) || pool[0]
      : null;
    writeWarn(ctx, { account: active.name, at: nowMs, target: picked ? picked.name : null });
    return Object.assign({}, below, {
      approaching: {
        account: active.name,
        used: Math.round(used),
        threshold: threshold,
        target: picked ? picked.name : null,
      },
    });
  }

  const unknownActive = Object.assign(
    {
      state: 'unknown',
      active: active,
      headroom: null,
      switchedTo: null,
      usageStatus: activeStatus,
      retryAt: retryAt,
    },
    refreshAttempted ? { refreshAttempted: true } : {},
    activeBlind > 0 ? { activeBlind: activeBlind } : {},
  );
  if (typeof h !== 'number') {
    // Not on the failover: never act on a reading we do not have.
    if (!fo) {
      if (cliGuard && cliGuard.to === active.name) {
        let oldAtLimit = true;
        try {
          const oldInfos = await usage.usageForProfiles(ctx, [cliGuard.from], {
            fetch: opts.fetch,
            probeFetch: opts.probeFetch,
            webFetch: opts.webFetch,
            findSession: opts.findSession,
            nowMs: opts.nowMs,
            cacheTtlMs: opts.cacheTtlMs,
          });
          const oldEff = usage.effectiveHeadroom(oldInfos ? oldInfos[cliGuard.from] : null, nowMs, maxStaleMs);
          oldAtLimit = typeof oldEff.headroom !== 'number' || oldEff.headroom <= 0;
        } catch {
          oldAtLimit = true;
        }
        if (oldAtLimit) {
          const stopMsg =
            'keyflip: CLI moved to ' +
            active.name +
            ' (reading failed) and ' +
            cliGuard.from +
            ' is still at 100% — stopped to avoid ping-pong';
          _log.log('autoswitch: ' + stopMsg);
          const nRes = await notifyNoReadableTarget(
            ctx,
            'unknown-escape-stopped:cli:' + active.name,
            stopMsg,
            opts,
            nowMs,
          );
          return {
            state: 'no-candidate',
            active: active,
            headroom: null,
            switchedTo: null,
            basis: 'no-readable-target',
            reason:
              'no readable target: ' +
              active.name +
              ' unreadable after guarded move and ' +
              cliGuard.from +
              ' still at 100% — stopped (no ping-pong)',
            pingPongStopped: true,
            ownerNotified: !!nRes.sent,
          };
        }
      }
      return unknownActive;
    }
    // On the failover with the active account unreadable: a RECOVERED other account still ends it.
  } else {
    // On the failover and recovering, but not past the hysteresis band yet: stay there (no flapping).
    if (fo && h > margin)
      return { state: 'failover', active: active, headroom: h, switchedTo: null, basis: basis, failover: fo };
    if (h > margin) {
      if (cliGuard && cliGuard.to === active.name) clearUnknownGuard(ctx, 'cli');
      const below = { state: 'below', active: active, headroom: h, switchedTo: null, basis: basis };
      const early = strategy === 'soonest-reset' ? await earlySwitch(below) : null;
      if (early) {
        clearWarn(ctx);
        return early;
      }
      return approaching(below);
    }
  }
  clearWarn(ctx);

  // Threshold crossed (or failing back) — pick a target in rotation order.
  step('candidates');
  const g = await gatherCandidates(opts.cacheTtlMs);
  const candidates =
    cliGuard && cliGuard.to === active.name && typeof h === 'number' && h <= 0
      ? g.candidates.filter(function (c) {
          return c.name !== cliGuard.from;
        })
      : g.candidates;
  const effInfos = g.effInfos;
  const extraOut = g.extraOut;
  if (!candidates.length) {
    if (typeof h !== 'number') return Object.assign(unknownActive, { state: 'failover', failover: fo }, extraOut);
    if (cliGuard && cliGuard.to === active.name && h <= 0) {
      const stopMsg =
        'keyflip: CLI account ' +
        active.name +
        ' reads 100% after guarded move from ' +
        cliGuard.from +
        ' — stopped to avoid ping-pong';
      _log.log('autoswitch: ' + stopMsg);
      const nRes = await notifyNoReadableTarget(ctx, 'unknown-escape-stopped:cli:' + active.name, stopMsg, opts, nowMs);
      return noCandidate(
        Object.assign(
          {
            basis: 'no-readable-target',
            reason: 'no readable target: ' + active.name + ' read 100% after guarded move — stopped (no ping-pong)',
            pingPongStopped: true,
            ownerNotified: !!nRes.sent,
          },
          extraOut,
        ),
      );
    }
    return noCandidate(Object.assign(basis ? { basis: basis } : {}, extraOut));
  }

  // Leaving the failover takes a RECOVERED account (hysteresis), not one just under the threshold.
  const need = fo ? recoveryFloor - 0.0001 : margin;
  const pool = poolOf(candidates, effInfos, need);
  let unknownPicked = false;
  if (!pool.length) {
    if (typeof h !== 'number') return Object.assign(unknownActive, { state: 'failover', failover: fo }, extraOut);
    if (cliGuard && cliGuard.to === active.name && h <= 0) {
      const stopMsg =
        'keyflip: CLI account ' +
        active.name +
        ' reads 100% after guarded move from ' +
        cliGuard.from +
        ' — stopped to avoid ping-pong';
      _log.log('autoswitch: ' + stopMsg);
      const nRes = await notifyNoReadableTarget(ctx, 'unknown-escape-stopped:cli:' + active.name, stopMsg, opts, nowMs);
      return noCandidate(
        Object.assign(
          {
            basis: 'no-readable-target',
            reason: 'no readable target: ' + active.name + ' read 100% after guarded move — stopped (no ping-pong)',
            pingPongStopped: true,
            ownerNotified: !!nRes.sent,
          },
          extraOut,
        ),
      );
    }
    // "No account has headroom" must be KNOWN, not assumed: an account whose usage cannot be read
    // right now (endpoint throttled, lock busy, offline) may be idle — paying for the API while it
    // sits unused would be the wrong trade. Wait for its reading instead.
    const unknown = candidates.filter(function (c) {
      const info = effInfos[c.name];
      if (!breaker.isAvailable(ctx, c.name, bopts)) return false;
      if (!info) return true;
      if (typeof info.headroom === 'number') return false;
      return ['expired', 'no-creds', 'no-token'].indexOf(info.status) === -1;
    });
    if (unknown.length && !fo) {
      const policy = unknownTargetPolicyOf(ctx, opts);
      let blockedReason = null;
      if (h <= 0 && policy === 'guarded' && unknown.length === 1) {
        const sole = unknown[0];
        const hist = wasExhaustedRecently(ctx, sole.name, nowMs, UNKNOWN_HISTORY_WINDOW_MS);
        if (!hist.exhausted) {
          pool.push(sole);
          unknownPicked = true;
        } else {
          blockedReason =
            'no readable target (' +
            sole.name +
            (hist.unreadable ? ' usage history unreadable' : ' seen at 100% in last 5h') +
            ')';
        }
      }
      if (!pool.length) {
        let ownerNotified;
        if (h <= 0) {
          const msg =
            'keyflip: CLI account ' + active.name + ' is at 100% with no readable target — staying on ' + active.name;
          const nRes = await notifyNoReadableTarget(ctx, 'no-readable-target:cli:' + active.name, msg, opts, nowMs);
          ownerNotified = !!nRes.sent;
        }
        return Object.assign(
          {
            state: 'no-candidate',
            active: active,
            headroom: h,
            switchedTo: null,
            basis: basis,
            reason: blockedReason || (h <= 0 ? 'no readable target' : undefined),
            unknownCandidates: unknown.map(function (c) {
              return c.name;
            }),
          },
          ownerNotified !== undefined ? { ownerNotified: ownerNotified } : {},
          limitHit ? { limitHit: limitHit } : {},
          opts.failover && opts.failover.enabled !== false
            ? {
                failoverDeferred:
                  'not engaging the paid failover while the usage of ' +
                  unknown
                    .map(function (c) {
                      return c.name;
                    })
                    .join(', ') +
                  ' is unknown',
              }
            : {},
          extraOut,
        );
      }
    }
    if (!pool.length) return noCandidate(Object.assign(basis ? { basis: basis } : {}, extraOut));
  }
  if (strategy === 'soonest-reset')
    await attachResets(
      pool.map(function (c) {
        return c.name;
      }),
      effInfos,
    );
  const picked = usage.pickByStrategy(pool, effInfos, strategy, { model: opts.model }) || pool[0];
  if (!picked) return noCandidate(Object.assign(basis ? { basis: basis } : {}, extraOut));

  const held = heldForTurn(picked);
  if (held) return Object.assign(held, extraOut);

  step('switch');
  const did = await moveTo(picked);
  if (did && did.overtaken) return Object.assign(overtaken(picked, did), extraOut);
  // If nothing actually swapped (no CLI credential), report it rather than
  // claiming a switch — prevents the caller from looping on a phantom success.
  if (did && did.cli === false) return noCandidate(basis ? { basis: basis } : undefined);
  persistState(
    ctx,
    {
      primary: st && st.primary ? st.primary : active.name,
      switchedTo: picked.name,
      at: nowMs,
    },
    nowMs,
  );
  if (unknownPicked) {
    writeUnknownGuard(ctx, 'cli', { from: active.name, to: picked.name, at: nowMs }, nowMs);
  } else {
    clearUnknownGuard(ctx, 'cli');
  }
  history.recordEvent(ctx, {
    kind: 'autoswitch',
    from: active.name,
    to: picked.name,
    reason: limitHit
      ? _limitsignal.formatLimitHitHeadline(limitHit, { timeZone: opts.timeZone })
      : activeDead
        ? basis === 'active-token-expired'
          ? 'active-token-expired'
          : 'the live login of ' + active.name + ' is rejected by Anthropic (401/403)'
        : typeof h !== 'number'
          ? 'failing back from the API failover: ' + picked.name + ' has headroom'
          : 'usage ' +
            Math.round(100 - h) +
            '% >= threshold ' +
            threshold +
            (basis === 'last-good' ? ' (last good reading; endpoint throttled)' : ''),
  });
  const res = Object.assign(
    { state: 'switched', active: active, headroom: h, switchedTo: picked, basis: basis },
    unknownPicked ? { lastResort: true } : {},
    limitHit ? { limitHit: limitHit } : {},
    extraOut,
  );
  if (await releaseFailover(picked.name, picked.name + ' has headroom')) res.failoverReleased = true;
  return res;
}

// The switch a tick decided on for the account `from`, made under the general lock by the caller. When Claude Code is
// on another account by now, nothing is switched. -> { cli } | { cli: false, overtaken: the account now }
function switchFrom(ctx, name, from) {
  const now = core.listProfiles(ctx).find(function (e) {
    return e.active;
  });
  if (from && (!now || now.name !== from))
    return { cli: false, overtaken: now ? now.name : 'an account keyflip has not saved' };
  return core.performSwitch(ctx, name);
}

// One watch iteration. Injectable deps for tests (fetch, nowMs, performSwitch(name, from), repairLabel). Returns
//   { state: 'idle'|'no-active'|'below'|'switched'|'switched-back'|'no-candidate'|'unknown'|
//            'deferred' (a turn on a warm prompt cache may finish: target, reason, waitUntil; without waitUntil: a
//                        person moved Claude Code while the switch waited for the lock)|
//            'failover-engaged'|'failover'|'failback'|'failover-degraded'|'failover-lost',
//     active, headroom, switchedTo, identityRepair?, failoverReleased?, failoverError?,
//     failoverDeferred?, unknownCandidates?, skippedCandidates?, limitHit?, limitSignalIgnored?,
//     lostSince?, gatewayBack? }
async function tick(ctx, opts) {
  const step =
    opts && typeof opts.onStep === 'function'
      ? function (name) {
          try {
            opts.onStep(name);
          } catch {
            /* observer errors never break tick */
          }
        }
      : function () {};
  const side = {};
  const r = await tickInner(ctx, opts || {}, side);
  // The wait for a turn is over once nothing is waiting any more. A tick that could not read the usage says
  // nothing about that: the clock keeps running, so unreadable ticks cannot stretch the bound.
  if (r && !(r.state === 'deferred' && r.waitUntil) && r.state !== 'unknown') _warmcache.clear(ctx);
  if (side.identityRepair) r.identityRepair = side.identityRepair;
  if (side.gatewayBack) r.gatewayBack = true;
  if (side.limitSignalIgnored) r.limitSignalIgnored = side.limitSignalIgnored;
  if (side.recoveredTxn) r.recoveredTxn = side.recoveredTxn;
  if (side.migratedGateway) r.migratedGateway = side.migratedGateway;
  if (side.desktopLeak) r.desktopLeak = side.desktopLeak;
  if (side.failoverRetry) r.failoverRetry = true;
  if (side.returnHeld) r.returnHeld = side.returnHeld;
  if (!r.surfaces) {
    step('surfaces');
    const st = await runSurfaceTick(ctx, opts || {});
    if (st) r.surfaces = st;
  }
  // The desktop app's own account (never changes r.state, never touches the CLI credential).
  step('desktop-tick');
  try {
    const dk = await desktopSurfaceTick(ctx, opts || {}, r);
    if (dk) r.desktop = dk;
  } catch {
    /* a desktop reading never breaks the CLI tick */
  }
  try {
    const exMod = (opts && opts.exceptions) || _exceptions;
    const exOpts = { nowMs: opts && opts.nowMs };
    if (
      r &&
      r.active &&
      (r.basis === 'rejected' ||
        r.basis === 'active-token-expired' ||
        (r.state === 'unknown' && r.usageStatus === 'expired'))
    ) {
      await exMod.record(
        ctx,
        { type: 'needs-relogin', target: r.active.name, detail: 'autoswitch: ' + (r.basis || r.usageStatus) },
        exOpts,
      );
    } else if (
      r &&
      r.active &&
      typeof r.headroom === 'number' &&
      r.basis !== 'rejected' &&
      r.basis !== 'active-token-expired'
    ) {
      exMod.close(ctx, 'needs-relogin', r.active.name, exOpts);
    }
    if (r && (r.state === 'switched' || r.state === 'switched-back') && r.switchedTo && r.switchedTo.name) {
      exMod.close(ctx, 'needs-relogin', r.switchedTo.name, exOpts);
    }
    if (
      r &&
      ((r.state === 'no-candidate' && !(Array.isArray(r.unknownCandidates) && r.unknownCandidates.length > 0)) ||
        r.state === 'failover-engaged')
    ) {
      await exMod.record(
        ctx,
        {
          type: 'all-exhausted',
          target: 'claude',
          detail: 'autoswitch: no candidate with headroom (' + (r.basis || r.state) + ')',
        },
        exOpts,
      );
    } else if (
      r &&
      (r.state === 'below' || r.state === 'switched' || r.state === 'switched-back' || r.state === 'failback')
    ) {
      exMod.close(ctx, 'all-exhausted', 'claude', exOpts);
    }
    await exMod.sweepDesktopPending(ctx, exOpts);
  } catch {
    /* failure to record exceptions must never alter autoswitch */
  }
  _ledger.append(ctx, {
    kind: 'autoswitch.tick',
    tool: 'claude',
    surface: 'cli',
    account: r && r.switchedTo && r.switchedTo.name ? r.switchedTo.name : r && r.active ? r.active.name : null,
    owner: 'keyflip:autoswitch',
    result: (r && r.state) || null,
    reason: (r && r.basis) || null,
  });
  return r;
}

function tickLockPath(ctx) {
  return path.join(ctx.configDir, TICK_LOCK_FILE);
}

function readLockRaw(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function parseTickLock(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    if (typeof j.pid !== 'number' || !Number.isInteger(j.pid) || j.pid <= 0) return null;
    return j;
  } catch {
    return null;
  }
}

let _ownProcStartCache = undefined;

function parsePsLine(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  // POSIX `ps -p <pid> -o lstart=,command=`: lstart is 5 whitespace tokens (Dow Mon DD HH:MM:SS YYYY).
  const m = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(s);
  if (!m) return null;
  return { lstart: m[1].replace(/\s+/g, ' ').trim(), command: m[2].trim() };
}

function readProcInfo(pid, runner) {
  if (process.platform === 'win32') return null;
  const runFn = typeof runner === 'function' ? runner : _exec.run;
  try {
    const r = runFn('ps', ['-p', String(pid), '-o', 'lstart=,command='], undefined, { timeoutMs: 2000 });
    if (!r || r.timedOut || r.error || r.code !== 0) return null;
    return parsePsLine(r.stdout);
  } catch {
    return null;
  }
}

// Returns true when `pid` is verified as an earlier keyflip autoswitch tick, false when provably reused
// by another process or started later, or null when identity cannot be verified (never steal on null).
function defaultPidMatchesLock(info, runner) {
  if (!info || typeof info.pid !== 'number' || info.pid <= 0) return null;
  const proc = readProcInfo(info.pid, runner);
  if (!proc) return null;
  if (typeof info.procStart === 'string' && info.procStart && proc.lstart && proc.lstart !== info.procStart) {
    return false;
  }
  if (!/keyflip|autoswitch/i.test(proc.command)) {
    return false;
  }
  return true;
}

function ownProcStart(pid, opts) {
  if (opts && (opts.pid || opts.pidAlive)) return null;
  if (process.platform === 'win32') return null;
  if (pid === process.pid && _ownProcStartCache !== undefined) return _ownProcStartCache;
  const info = readProcInfo(pid, opts && opts.run);
  const start = info && info.lstart ? info.lstart : null;
  if (pid === process.pid) _ownProcStartCache = start;
  return start;
}

function acquireTickLock(ctx, opts) {
  opts = opts || {};
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const pid = typeof opts.pid === 'number' && Number.isInteger(opts.pid) && opts.pid > 0 ? opts.pid : process.pid;
  const aliveFn = typeof opts.pidAlive === 'function' ? opts.pidAlive : pidAlive;
  const token = pid + '-' + nowMs + '-' + Math.random().toString(36).slice(2, 10);
  if (!ctx || !ctx.configDir) {
    return { acquired: true, path: null, token: token, pid: pid, startedAt: nowMs };
  }
  const lockPath = tickLockPath(ctx);
  fs.mkdirSync(ctx.configDir, { recursive: true });
  const procStart = ownProcStart(pid, opts);
  const lockDoc = { pid: pid, startedAt: nowMs, token: token };
  if (procStart) lockDoc.procStart = procStart;
  const payload = JSON.stringify(lockDoc) + '\n';

  // Another turn means that a lock went away in between, or that another process is removing this dead one.
  for (let attempt = 0; attempt < 20; attempt++) {
    let createError = null;
    try {
      if (_lockfile.createLockFile(lockPath, payload)) {
        return { acquired: true, path: lockPath, token: token, pid: pid, startedAt: nowMs };
      }
    } catch (e) {
      // A full disk, no write permission. The lock of a running tick can still be read, so that is looked at first.
      createError = (e && e.code) || 'error';
    }
    let raw;
    try {
      raw = readLockRaw(lockPath);
    } catch {
      return {
        acquired: false,
        pid: null,
        ageSeconds: null,
        startedAt: null,
        unknown: true,
        reason: 'lock read error',
      };
    }
    if (raw === null && createError) {
      return {
        acquired: false,
        pid: null,
        ageSeconds: null,
        startedAt: null,
        unknown: true,
        reason: 'lock create error: ' + createError,
      };
    }
    if (raw === null) continue;
    const info = parseTickLock(raw);
    if (info) {
      let alive;
      try {
        alive = aliveFn(info.pid);
      } catch {
        alive = null;
      }
      const ageSeconds =
        typeof info.startedAt === 'number' && Number.isFinite(info.startedAt)
          ? Math.max(0, Math.round((nowMs - info.startedAt) / 1000))
          : null;
      let matches = true;
      if (alive === true) {
        if (typeof opts.pidMatchesLock === 'function') {
          try {
            matches = opts.pidMatchesLock(info);
          } catch {
            matches = null;
          }
        } else if (typeof opts.pidAlive !== 'function' && process.platform !== 'win32') {
          matches = defaultPidMatchesLock(info, opts.run);
        }
      }
      if (alive === true && matches === true) {
        return {
          acquired: false,
          pid: info.pid,
          ageSeconds: ageSeconds,
          startedAt: info.startedAt || null,
          unknown: false,
        };
      }
      if (alive !== false && matches !== false) {
        return {
          acquired: false,
          pid: info.pid,
          ageSeconds: ageSeconds,
          startedAt: info.startedAt || null,
          unknown: true,
          reason: alive === null ? 'pid liveness unknown' : 'pid identity unknown',
        };
      }
      // Dead PID or provably reused PID: exactly one process removes it, then the create is tried again.
      try {
        if (_lockfile.removeLockFile(lockPath, raw) !== 'removed') _lockfile.pause(2);
      } catch {
        return {
          acquired: false,
          pid: null,
          ageSeconds: null,
          startedAt: null,
          unknown: true,
          reason: 'lock reclaim failed',
        };
      }
    } else {
      let mtimeMs = nowMs;
      try {
        mtimeMs = fs.statSync(lockPath).mtimeMs;
      } catch {
        continue;
      }
      if (nowMs - mtimeMs < 5000) {
        return {
          acquired: false,
          pid: null,
          ageSeconds: null,
          startedAt: null,
          unknown: true,
          reason: 'corrupt or incomplete lock file',
        };
      }
      try {
        if (_lockfile.removeLockFile(lockPath, raw) !== 'removed') _lockfile.pause(2);
      } catch {
        return {
          acquired: false,
          pid: null,
          ageSeconds: null,
          startedAt: null,
          unknown: true,
          reason: 'lock reclaim failed',
        };
      }
    }
  }
  return { acquired: false, pid: null, ageSeconds: null, startedAt: null, unknown: true, reason: 'lock contention' };
}

function formatTickSkipLine(lock) {
  if (
    lock &&
    typeof lock.pid === 'number' &&
    lock.pid > 0 &&
    typeof lock.ageSeconds === 'number' &&
    Number.isFinite(lock.ageSeconds)
  ) {
    return 'tick skipped: previous tick pid ' + lock.pid + ' running for ' + lock.ageSeconds + 's';
  }
  return 'tick skipped: lock state unknown (' + ((lock && lock.reason) || 'unreadable lock file') + ')';
}

function releaseTickLock(ctx, handle) {
  if (!handle || !handle.path || !handle.token) return false;
  try {
    const raw = readLockRaw(handle.path);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.token === handle.token) {
      return _lockfile.removeLockFile(handle.path, raw) === 'removed';
    }
  } catch {
    /* ignore */
  }
  return false;
}

const PRE_SWAP_STEPS = ['prepare', 'notice', 'turn_edge', 'gate', 'quit'];

function closePreSwapJournalsOnTimeout(ctx, reason, nowMs) {
  if (!ctx || !ctx.configDir) return [];
  const closed = [];
  const openList = _journal.listOpen(ctx);
  openList.forEach(function (j) {
    if (j.step && PRE_SWAP_STEPS.indexOf(j.step) === -1) return;
    try {
      closed.push(
        _desktopflow.endFlow(ctx, j, 'tick-timeout', { nowMs: nowMs, reason: reason }, function () {
          return _desktoprestart.isMainAppRunning(ctx, ctx.run);
        }),
      );
    } catch {
      /* best effort */
    }
  });
  return closed;
}

function tickMaxSecondsOf(ctx, opts) {
  if (opts && opts.tickMaxSeconds !== undefined) {
    const n = Number(opts.tickMaxSeconds);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  try {
    const v = Number(_config.get(ctx, 'autoswitch.tickMaxSeconds'));
    if (Number.isFinite(v) && v >= 0) return v;
  } catch {
    /* fallback below */
  }
  return 240;
}

const STEP_NAME_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function writeStepFile(filePath, name) {
  if (!filePath || typeof filePath !== 'string') return false;
  const s = String(name == null ? '' : name).trim();
  if (!STEP_NAME_RE.test(s)) return false;
  try {
    fs.writeFileSync(filePath, s + '\n', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function readStepFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    const s = fs.readFileSync(filePath, 'utf8').trim();
    return STEP_NAME_RE.test(s) ? s : null;
  } catch {
    return null;
  }
}

async function runBoundedTick(ctx, runFn, opts) {
  opts = opts || {};
  const rawNow =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return ctx && ctx.nowMs !== undefined ? ctx.nowMs : Date.now();
        };
  const nowFn = function () {
    const v = rawNow();
    return typeof v === 'number' && Number.isFinite(v) ? v : Date.now();
  };
  const maxSec = tickMaxSecondsOf(ctx, opts);
  const lock = opts.skipLock
    ? { acquired: true, path: null, token: null, pid: process.pid, startedAt: nowFn() }
    : acquireTickLock(ctx, {
        nowMs: nowFn(),
        pidAlive: opts.pidAlive,
        pidMatchesLock: opts.pidMatchesLock,
        pid: opts.pid,
        run: opts.run,
      });
  if (!lock.acquired) {
    const skipLine = formatTickSkipLine(lock);
    return {
      state: 'skipped',
      skipped: true,
      timedOut: false,
      pid: lock.pid,
      ageSeconds: lock.ageSeconds,
      unknown: !!lock.unknown,
      line: skipLine,
      exitCode: 0,
    };
  }

  const startedAt = nowFn();
  let currentStep = 'init';
  if (opts.stepFile) writeStepFile(opts.stepFile, currentStep);
  const setStep = function (name) {
    if (name) {
      currentStep = String(name);
      if (opts.stepFile) writeStepFile(opts.stepFile, currentStep);
    }
  };
  const setT = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
  const clearT = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;

  return new Promise(function (resolve, reject) {
    let settled = false;
    let timerHandle = null;

    function clearTimerSafe() {
      if (timerHandle !== null) {
        try {
          clearT(timerHandle);
        } catch {
          /* ignore */
        }
        timerHandle = null;
      }
    }

    if (maxSec > 0) {
      timerHandle = setT(function () {
        if (settled) return;
        settled = true;
        timerHandle = null;
        const nowEnd = nowFn();
        const wallSec = Math.round((nowEnd - startedAt) / 1000);
        const elapsedSec = wallSec > 0 ? wallSec : maxSec;
        const timeoutLine = 'tick timed out at step ' + currentStep + ' after ' + elapsedSec + 's';
        try {
          closePreSwapJournalsOnTimeout(ctx, timeoutLine, nowEnd);
        } catch {
          /* best effort */
        }
        releaseTickLock(ctx, lock);
        resolve({
          state: 'timeout',
          skipped: false,
          timedOut: true,
          step: currentStep,
          elapsedSeconds: elapsedSec,
          line: timeoutLine,
          exitCode: 124,
        });
      }, maxSec * 1000);
    }

    Promise.resolve()
      .then(function () {
        return runFn(setStep);
      })
      .then(
        function (val) {
          if (settled) return;
          settled = true;
          clearTimerSafe();
          releaseTickLock(ctx, lock);
          resolve({
            state: 'ok',
            skipped: false,
            timedOut: false,
            value: val,
            exitCode: 0,
          });
        },
        function (err) {
          if (settled) return;
          settled = true;
          clearTimerSafe();
          releaseTickLock(ctx, lock);
          reject(err);
        },
      );
  });
}

// Parent-process watchdog for `autoswitch --once`: holds `.lock-autoswitch-tick`, spawns the actual
// tick in a separate process group, and kills the child tree after `autoswitch.tickMaxSeconds` even
// when a synchronous child call (`spawnSync`) blocks the child's event loop completely.
async function superviseTickProcess(ctx, spec, opts) {
  opts = opts || {};
  const rawNow =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return ctx && ctx.nowMs !== undefined ? ctx.nowMs : Date.now();
        };
  const nowFn = function () {
    const v = rawNow();
    return typeof v === 'number' && Number.isFinite(v) ? v : Date.now();
  };
  const maxSec = tickMaxSecondsOf(ctx, opts);
  const lock = acquireTickLock(ctx, {
    nowMs: nowFn(),
    pidAlive: opts.pidAlive,
    pidMatchesLock: opts.pidMatchesLock,
    pid: opts.pid,
    run: opts.run,
  });
  if (!lock.acquired) {
    return {
      state: 'skipped',
      skipped: true,
      timedOut: false,
      pid: lock.pid,
      ageSeconds: lock.ageSeconds,
      unknown: !!lock.unknown,
      line: formatTickSkipLine(lock),
      exitCode: 0,
    };
  }

  const startedAt = nowFn();
  const stepFile =
    ctx && ctx.configDir
      ? path.join(ctx.configDir, '.autoswitch-tick-step.' + lock.pid + '.' + startedAt + '.tmp')
      : null;
  if (stepFile) writeStepFile(stepFile, 'init');

  function cleanupStepFile() {
    if (!stepFile) return;
    try {
      fs.rmSync(stepFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const setT = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
  const clearT = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
  const graceMs =
    typeof opts.graceMs === 'number' && Number.isFinite(opts.graceMs) && opts.graceMs >= 0 ? opts.graceMs : 300;
  const childEnv = Object.assign({}, process.env, (spec && spec.env) || {}, {
    KEYFLIP_AUTOSWITCH_SUPERVISED: '1',
  });
  if (stepFile) childEnv.KEYFLIP_AUTOSWITCH_STEP_FILE = stepFile;

  let child;
  try {
    child = spawnFn(spec.exec, (spec && spec.args) || [], {
      stdio: opts.stdio || 'inherit',
      detached: process.platform !== 'win32',
      env: childEnv,
    });
  } catch (err) {
    cleanupStepFile();
    releaseTickLock(ctx, lock);
    return {
      state: 'error',
      skipped: false,
      timedOut: false,
      error: (err && err.message) || String(err),
      exitCode: 1,
    };
  }

  function killChildTree(sig) {
    if (!child) return;
    if (typeof opts.kill === 'function') {
      try {
        opts.kill(child, sig);
      } catch {
        /* ignore */
      }
      return;
    }
    if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        /* fall back to direct child kill */
      }
    }
    try {
      child.kill(sig);
    } catch {
      /* ignore */
    }
  }

  return new Promise(function (resolve) {
    let settled = false;
    let exited = false;
    let timerHandle = null;
    const exitWaiters = [];

    function clearTimerSafe() {
      if (timerHandle !== null) {
        try {
          clearT(timerHandle);
        } catch {
          /* ignore */
        }
        timerHandle = null;
      }
    }

    function onSigTerm() {
      killChildTree('SIGTERM');
      cleanupStepFile();
      releaseTickLock(ctx, lock);
      process.exit(143);
    }
    function onSigInt() {
      killChildTree('SIGINT');
      cleanupStepFile();
      releaseTickLock(ctx, lock);
      process.exit(130);
    }
    function detachSignals() {
      if (opts.noSignalHandlers) return;
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('SIGINT', onSigInt);
    }
    if (!opts.noSignalHandlers) {
      process.on('SIGTERM', onSigTerm);
      process.on('SIGINT', onSigInt);
    }

    function waitChildExit(ms) {
      if (exited || ms <= 0) return Promise.resolve(exited);
      return new Promise(function (done) {
        let h = null;
        function finish(flag) {
          if (h !== null) clearT(h);
          done(flag);
        }
        exitWaiters.push(function () {
          finish(true);
        });
        h = setT(function () {
          finish(exited);
        }, ms);
      });
    }

    child.once('exit', function (code, signal) {
      exited = true;
      while (exitWaiters.length) {
        const w = exitWaiters.shift();
        try {
          w();
        } catch {
          /* ignore */
        }
      }
      if (settled) return;
      settled = true;
      clearTimerSafe();
      detachSignals();
      cleanupStepFile();
      releaseTickLock(ctx, lock);
      resolve({
        state: 'ok',
        skipped: false,
        timedOut: false,
        exitCode: typeof code === 'number' ? code : signal ? 128 : 1,
        signal: signal || null,
      });
    });

    child.once('error', function (err) {
      exited = true;
      while (exitWaiters.length) {
        const w = exitWaiters.shift();
        try {
          w();
        } catch {
          /* ignore */
        }
      }
      if (settled) return;
      settled = true;
      clearTimerSafe();
      detachSignals();
      cleanupStepFile();
      releaseTickLock(ctx, lock);
      resolve({
        state: 'error',
        skipped: false,
        timedOut: false,
        error: (err && err.message) || String(err),
        exitCode: 1,
      });
    });

    if (maxSec > 0) {
      timerHandle = setT(async function () {
        if (settled) return;
        settled = true;
        timerHandle = null;
        detachSignals();
        const stepName = readStepFile(stepFile) || 'init';
        killChildTree('SIGTERM');
        const closedGracefully = await waitChildExit(graceMs);
        if (!closedGracefully) {
          killChildTree('SIGKILL');
          await waitChildExit(500);
        }
        cleanupStepFile();
        const nowEnd = nowFn();
        const wallSec = Math.round((nowEnd - startedAt) / 1000);
        const elapsedSec = wallSec > 0 ? wallSec : maxSec;
        const timeoutLine = 'tick timed out at step ' + stepName + ' after ' + elapsedSec + 's';
        try {
          closePreSwapJournalsOnTimeout(ctx, timeoutLine, nowEnd);
        } catch {
          /* best effort */
        }
        releaseTickLock(ctx, lock);
        resolve({
          state: 'timeout',
          skipped: false,
          timedOut: true,
          step: stepName,
          elapsedSeconds: elapsedSec,
          line: timeoutLine,
          exitCode: 124,
        });
      }, maxSec * 1000);
    }
  });
}

export {
  tick,
  switchFrom,
  readState,
  clearState,
  recoverAtOf,
  desktopSurfaceTick,
  attachResetsFor,
  readWeeklyReset,
  readWarn,
  formatLocalIso,
  acquireTickLock,
  releaseTickLock,
  formatTickSkipLine,
  tickMaxSecondsOf,
  writeStepFile,
  readStepFile,
  closePreSwapJournalsOnTimeout,
  runBoundedTick,
  superviseTickProcess,
  unknownTargetPolicyOf,
  wasExhaustedRecently,
  TICK_LOCK_FILE,
  DEFAULT_THRESHOLD,
  EARLY_CACHE_TTL_MS,
};
