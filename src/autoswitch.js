// Auto-switch on usage threshold (adopted from claude-swap PR #76 / issues #38,
// #50): watch the ACTIVE account's utilization and, when it crosses the
// threshold, swap the CLI credential to another account chosen by strategy.
// Only the CLI credential is swapped here (Claude Code picks it up on its next
// request; the file backend re-reads immediately, the macOS keychain cache is
// ~30s). Claude Desktop follows through desktoprestart.js (idle-only restart),
// driven by the caller, never by this module.
import fs from 'fs';
import path from 'path';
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

const STATE_FILE = '.autoswitch-state.json';
const DEFAULT_THRESHOLD = 95;
// The early (soonest-reset) check reads every candidate on each tick; a reading this recent is enough.
const EARLY_CACHE_TTL_MS = 15 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 15 * 1000;
const ACTIVE_BLIND_THRESHOLD = 2;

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
  if (!app) return result('unknown', { reason: 'account not recognised' }, 'its account is not a saved profile');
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
  if (typeof eff.headroom !== 'number') {
    const why = (appInfo && appInfo.status) || 'no reading';
    return result('unknown', { reason: 'usage ' + why }, app + ' usage unknown (' + why + ') — waiting');
  }
  base.headroom = eff.headroom;
  const label = app + ' ' + Math.round(100 - eff.headroom) + '% used';
  if (eff.headroom > margin) return result('below', null, label + ' — ok');

  // Over its threshold: which other account can take the app?
  const hasLogin =
    typeof opts.hasDesktopLogin === 'function'
      ? opts.hasDesktopLogin
      : function (c, name) {
          return _appauth.hasProfile(c, name);
        };
  const appIdx = list.findIndex(function (e) {
    return e.name === app;
  });
  let candidates = [];
  for (let k = 1; k <= list.length; k++) {
    const e = list[(Math.max(appIdx, 0) + k) % list.length];
    if (e.name === app || e.enabled === false) continue;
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
    if (!wrong && !deadLoginOf(ctx, e.name, opts)) candidates.push(e);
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
  // The CLI limit path's last resort (limitswitch.rank): the app's account is spent (nothing left) and no
  // account has a readable headroom, so an app-captured account whose usage cannot be read (a long-lived
  // inference token, such as yahoo) takes it. Saved profiles only: the paid API is never a candidate.
  let lastResort = false;
  if (!pool.length && eff.headroom <= 0) {
    const blind = candidates
      .filter(function (c) {
        const info = effInfos[c.name];
        return !(info && typeof info.headroom === 'number') && breaker.isAvailable(ctx, c.name, { nowMs: opts.nowMs });
      })
      .sort(function (a, b) {
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
    if (blind.length) {
      pool.push(blind[0]);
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
        return a.kind === 'account' && inPool(a.target);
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

  // Automatic switch-back: if we previously auto-switched away from a primary
  // account and that primary account is enabled, healthy, and has recovered
  // with a +10% hysteresis buffer above the threshold, return to it.
  if (st && st.primary && st.primary !== active.name && opts.returnToPrimary !== false) {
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
        const doSwitchBack =
          opts.performSwitch ||
          function (name) {
            return core.performSwitch(ctx, name);
          };
        const didBack = await doSwitchBack(primaryProfile.name);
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
    const doSwitch =
      opts.performSwitch ||
      function (name) {
        return core.performSwitch(ctx, name);
      };
    const did = await doSwitch(picked.name);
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
          if (!ctx.appDataDir || !_appauth.hasProfile(ctx, to.name)) return false;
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
    if (!fo) return unknownActive;
    // On the failover with the active account unreadable: a RECOVERED other account still ends it.
  } else {
    // On the failover and recovering, but not past the hysteresis band yet: stay there (no flapping).
    if (fo && h > margin)
      return { state: 'failover', active: active, headroom: h, switchedTo: null, basis: basis, failover: fo };
    if (h > margin) {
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
  const g = await gatherCandidates(opts.cacheTtlMs);
  const candidates = g.candidates;
  const effInfos = g.effInfos;
  const extraOut = g.extraOut;
  if (!candidates.length) {
    if (typeof h !== 'number') return Object.assign(unknownActive, { state: 'failover', failover: fo }, extraOut);
    return noCandidate(Object.assign(basis ? { basis: basis } : {}, extraOut));
  }

  // Leaving the failover takes a RECOVERED account (hysteresis), not one just under the threshold.
  const need = fo ? recoveryFloor - 0.0001 : margin;
  const pool = poolOf(candidates, effInfos, need);
  if (!pool.length) {
    if (typeof h !== 'number') return Object.assign(unknownActive, { state: 'failover', failover: fo }, extraOut);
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
      return Object.assign(
        {
          state: 'no-candidate',
          active: active,
          headroom: h,
          switchedTo: null,
          basis: basis,
          unknownCandidates: unknown.map(function (c) {
            return c.name;
          }),
        },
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
    return noCandidate(Object.assign(basis ? { basis: basis } : {}, extraOut));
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

  const doSwitch =
    opts.performSwitch ||
    function (name) {
      return core.performSwitch(ctx, name);
    };
  const did = await doSwitch(picked.name);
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
    limitHit ? { limitHit: limitHit } : {},
    extraOut,
  );
  if (await releaseFailover(picked.name, picked.name + ' has headroom')) res.failoverReleased = true;
  return res;
}

// One watch iteration. Injectable deps for tests (fetch, nowMs, performSwitch, repairLabel). Returns
//   { state: 'idle'|'no-active'|'below'|'switched'|'switched-back'|'no-candidate'|'unknown'|
//            'failover-engaged'|'failover'|'failback'|'failover-degraded'|'failover-lost',
//     active, headroom, switchedTo, identityRepair?, failoverReleased?, failoverError?,
//     failoverDeferred?, unknownCandidates?, skippedCandidates?, limitHit?, limitSignalIgnored?,
//     lostSince?, gatewayBack? }
async function tick(ctx, opts) {
  const side = {};
  const r = await tickInner(ctx, opts || {}, side);
  if (side.identityRepair) r.identityRepair = side.identityRepair;
  if (side.gatewayBack) r.gatewayBack = true;
  if (side.limitSignalIgnored) r.limitSignalIgnored = side.limitSignalIgnored;
  if (side.recoveredTxn) r.recoveredTxn = side.recoveredTxn;
  if (side.migratedGateway) r.migratedGateway = side.migratedGateway;
  if (side.desktopLeak) r.desktopLeak = side.desktopLeak;
  if (side.failoverRetry) r.failoverRetry = true;
  if (side.returnHeld) r.returnHeld = side.returnHeld;
  if (!r.surfaces) {
    const st = await runSurfaceTick(ctx, opts || {});
    if (st) r.surfaces = st;
  }
  // The desktop app's own account (never changes r.state, never touches the CLI credential).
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

export {
  tick,
  readState,
  clearState,
  recoverAtOf,
  desktopSurfaceTick,
  attachResetsFor,
  readWeeklyReset,
  readWarn,
  DEFAULT_THRESHOLD,
  EARLY_CACHE_TTL_MS,
};
