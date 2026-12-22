// The autoswitch plan: what the background service would decide right now, and what it will do when the
// active account reaches the threshold — read-only (no switch, no state, no breaker or history write).
//
//   decide(view)        pure: the decision the tick takes, in the tick's order (return to the account it
//                       left, the soonest-reset early move, stay, or the threshold move). Tests run it next
//                       to autoswitch.tick on the same readings so the two cannot drift apart.
//   plan(ctx, opts)     reads the policy (config), the accounts and their usage (cache first) and weekly
//                       resets, applies `assume` overrides ("what if work were at 99 %"), and decides.
//
// Never a paid API, never a dead login: the plan has no failover step, and an account whose saved login
// is dead (expired and its refresh refused) or that belongs to another account is not a target.
import * as core from './core.js';
import * as usage from './usage.js';
import * as breaker from './breaker.js';
import * as _config from './config.js';
import * as _identity from './identity.js';
import * as _groups from './groups.js';
import * as _autosw from './autoswitch.js';
import * as _failover from './failover.js';
import * as _svc from './autoswitchservice.js';
import * as _accountdir from './accountdir.js';
import * as _dupcred from './dupcred.js';
import * as _warmcache from './warmcache.js';

function cfg(ctx, key, dflt) {
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null ? dflt : v;
  } catch {
    return dflt;
  }
}

function policyOf(ctx, opts) {
  opts = opts || {};
  const th = opts.threshold !== undefined ? opts.threshold : cfg(ctx, 'autoswitch.threshold', 95);
  return {
    strategy: opts.strategy || cfg(ctx, 'autoswitch.strategy', 'next-available') || 'next-available',
    threshold: Math.min(100, Math.max(50, Number(th) || 95)),
    appThreshold: cfg(ctx, 'autoswitch.appThreshold', 95),
    soonestMarginHours:
      opts.soonestMarginHours !== undefined ? opts.soonestMarginHours : cfg(ctx, 'autoswitch.soonestMarginHours', 0),
    warnPoints: opts.warnPoints !== undefined ? opts.warnPoints : cfg(ctx, 'autoswitch.warnPoints', 0),
    group: opts.group !== undefined ? opts.group : cfg(ctx, 'autoswitch.group', '') || '',
    desktopAutoRestart: cfg(ctx, 'desktop.autoRestart', true) !== false,
    failoverEnabled: (function () {
      try {
        return !!_failover.plan(ctx).enabled;
      } catch {
        return false;
      }
    })(),
  };
}

// view = { strategy, threshold, soonestMarginHours, warnPoints, nowMs, active, primary,
//          accounts: [{ name, headroom: number|null, reset: {ms,estimated,source}|null, runnable, why? }] }
// accounts are in the tick's rotation order (the one after the active account first).
// -> { action: 'wait'|'return'|'early'|'stay'|'switch'|'no-candidate', target, reason, next, approaching? }
function decide(view) {
  const th = view.threshold;
  const margin = 100 - th;
  const floor = Math.min(95, margin + 10);
  const byName = {};
  view.accounts.forEach(function (a) {
    byName[a.name] = a;
  });
  const act = byName[view.active] || null;
  const h = act ? act.headroom : null;
  const others = view.accounts.filter(function (a) {
    return a.name !== view.active;
  });
  const runnable = others.filter(function (a) {
    return a.runnable;
  });
  const infos = {};
  view.accounts.forEach(function (a) {
    infos[a.name] = {
      headroom: a.headroom,
      reset: a.reset
        ? {
            resetsAt: new Date(a.reset.ms).toISOString(),
            estimated: !!a.reset.estimated,
            source: a.reset.source || null,
          }
        : null,
    };
  });
  function pick(need, strategy) {
    const pool = runnable.filter(function (a) {
      return typeof a.headroom === 'number' && a.headroom > need;
    });
    if (!pool.length) return null;
    return usage.pickByStrategy(pool, infos, strategy, {}) || pool[0];
  }
  function readOk(r) {
    return !!r && !r.estimated && r.source !== 'seed';
  }
  const nextAt = pick(margin, view.strategy);
  const next = nextAt ? nextAt.name : null;
  const out = function (action, target, reason, extra) {
    return Object.assign({ action: action, target: target || null, reason: reason, next: next }, extra || {});
  };
  if (!act) return out('wait', null, 'no active CLI account');
  if (typeof h !== 'number')
    return out('wait', null, view.active + ' usage unknown — the tick never acts on a missing reading');
  const used = Math.round(100 - h);
  const marginH = typeof view.soonestMarginHours === 'number' ? view.soonestMarginHours : 0;
  const marginMs = marginH * 3600 * 1000;

  // 1. back to the account a threshold move left, once it has real room (and, under soonest-reset, only
  //    when its weekly window does not reset later than the active one's by more than the margin)
  const prim = view.primary && view.primary !== view.active ? byName[view.primary] : null;
  let returnHeld = null;
  if (prim && prim.runnable && typeof prim.headroom === 'number') {
    let later = false;
    if (view.strategy === 'soonest-reset' && h > margin && marginH > 0 && readOk(prim.reset) && readOk(act.reset)) {
      later = prim.reset.ms - act.reset.ms > marginMs;
    }
    // the tick records the hold whenever the later reset blocks the return; it falls through to the checks below
    if (later) returnHeld = 'not returning to ' + prim.name + ': it resets later than ' + act.name;
    else if (prim.headroom >= floor) {
      return out(
        'return',
        prim.name,
        prim.name + ' has room again (' + Math.round(100 - prim.headroom) + '% used); back to it',
      );
    }
  }
  const held = returnHeld ? { returnHeld: returnHeld } : {};

  if (h > margin) {
    // 2. soonest-reset early move: another account with real room whose window resets more than the
    //    margin earlier (read resets only)
    if (view.strategy === 'soonest-reset' && marginH > 0 && readOk(act.reset)) {
      const eligible = runnable.filter(function (a) {
        return (
          typeof a.headroom === 'number' &&
          a.headroom > Math.max(margin, floor - 0.0001) &&
          readOk(a.reset) &&
          a.reset.ms > view.nowMs &&
          act.reset.ms - a.reset.ms > marginMs
        );
      });
      if (eligible.length) {
        const e = usage.pickByStrategy(eligible, infos, 'soonest-reset', {}) || eligible[0];
        return out(
          'early',
          e.name,
          e.name +
            "'s weekly window resets " +
            new Date(e.reset.ms).toISOString() +
            ', more than ' +
            marginH +
            ' h before ' +
            act.name +
            "'s; spend it first",
          held,
        );
      }
    }
    const extra = Object.assign({}, held);
    if (view.warnPoints > 0 && used >= th - view.warnPoints)
      extra.approaching = { account: act.name, used: used, threshold: th, target: next };
    return out('stay', null, act.name + ' ' + used + '% used, under ' + th + '%', extra);
  }
  // 3. the threshold move
  if (nextAt)
    return out(
      'switch',
      nextAt.name,
      act.name + ' ' + used + '% used >= ' + th + '%; ' + nextAt.name + ' by ' + view.strategy,
      held,
    );
  return out(
    'no-candidate',
    null,
    act.name + ' ' + used + '% used >= ' + th + '% and no other live account has room; staying (no paid API)',
    held,
  );
}

// "name=pct" or "name=pct@ISO" -> { name: { pct, resetsAt? } }
function parseAssume(list) {
  const out = {};
  (list || []).forEach(function (s) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._@-]*)=(-?\d+(?:\.\d+)?)(?:@(.+))?$/.exec(String(s || '').trim());
    if (!m) throw new Error("bad --assume '" + s + "' — use name=pct or name=pct@2026-12-11T10:00:00Z");
    const rawPct = parseFloat(m[2]);
    if (!isFinite(rawPct) || rawPct < 0 || rawPct > 100) {
      throw new Error("bad --assume '" + s + "' — percent must be 0..100");
    }
    const pct = rawPct === 0 ? 0 : rawPct;
    const rec = { pct: pct };
    if (m[3]) {
      const ms = Date.parse(m[3]);
      if (!isFinite(ms)) throw new Error("bad reset time in --assume '" + s + "'");
      rec.resetsAt = new Date(ms).toISOString();
    }
    out[m[1]] = rec;
  });
  return out;
}

async function plan(ctx, opts) {
  opts = opts || {};
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const pol = policyOf(ctx, opts);
  const assume = opts.assume || {};
  const list = core.listProfiles(ctx);
  const assumeKeys = Object.keys(assume);
  if (assumeKeys.length) {
    const known = list
      .map(function (e) {
        return e.name;
      })
      .sort();
    const knownSet = new Set(known);
    for (let i = 0; i < assumeKeys.length; i++) {
      const k = assumeKeys[i];
      if (!knownSet.has(k)) {
        throw new Error(
          'unknown account in --assume: ' + k + ' (known: ' + (known.length ? known.join(', ') : 'none') + ')',
        );
      }
    }
  }
  const activeIdx = list.findIndex(function (e) {
    return e.active;
  });
  const active = activeIdx === -1 ? null : list[activeIdx];
  const ordered = [];
  if (active) ordered.push(active);
  for (let k = 1; k <= list.length; k++) {
    const e = list[((activeIdx === -1 ? 0 : activeIdx) + k) % list.length];
    if (!e || (active && e.name === active.name) || ordered.indexOf(e) !== -1) continue;
    ordered.push(e);
  }
  let scoped = ordered;
  if (pol.group) {
    const inGroup = _groups.filterProfiles(ctx, ordered, pol.group).map(function (e) {
      return e.name;
    });
    scoped = ordered.filter(function (e) {
      return (active && e.name === active.name) || inGroup.indexOf(e.name) !== -1;
    });
  }
  const names = scoped.map(function (e) {
    return e.name;
  });
  let maxStaleMs = opts.maxStaleMs;
  if (maxStaleMs === undefined) maxStaleMs = cfg(ctx, 'autoswitch.maxStaleSeconds', 900) * 1000;
  const infos =
    (names.length &&
      (await usage.usageForProfiles(ctx, names, {
        fetch: opts.fetch,
        nowMs: opts.nowMs,
        // The threshold move's own cache age (usage.cacheTtlSeconds), not the early check's 15 min: a
        // transient miss (a keychain read that failed once) must not stand in the plan for 15 minutes.
        cacheTtlMs: opts.cacheTtlMs,
        liveFor: active ? active.name : undefined,
      }))) ||
    {};
  const eff = {};
  names.forEach(function (n) {
    const info = infos[n];
    const e = usage.effectiveHeadroom(info, nowMs, maxStaleMs);
    eff[n] = info
      ? Object.assign({}, info, { headroom: e.headroom, usage: info.usage || e.usage })
      : { headroom: null };
  });
  await _autosw.attachResetsFor(ctx, opts, nowMs, names, eff);
  const deadCache = {};
  const deadOf = function (name) {
    if (!(name in deadCache)) {
      try {
        deadCache[name] =
          (typeof opts.deadLogin === 'function'
            ? opts.deadLogin(ctx, name)
            : _accountdir.deadLogin(ctx, name, { nowMs: opts.nowMs })) || null;
      } catch {
        deadCache[name] = null;
      }
    }
    return deadCache[name];
  };
  // name -> duplicate-credential refusal (the same check the tick and core.performSwitch make)
  let dups = null;
  const dupOf = function (name) {
    if (dups === null) {
      try {
        dups = typeof opts.duplicates === 'function' ? opts.duplicates() : _dupcred.refusals(ctx);
      } catch {
        dups = {};
      }
    }
    return dups[name] ? dups[name].reason : null;
  };
  const accounts = scoped.map(function (e) {
    const info = eff[e.name] || {};
    let headroom = typeof info.headroom === 'number' ? info.headroom : null;
    let reset = _autosw.readWeeklyReset(info) || usage.weeklyResetOf(info);
    const a = assume[e.name];
    if (a) {
      headroom = 100 - a.pct;
      if (a.resetsAt) reset = { ms: Date.parse(a.resetsAt), estimated: false, source: 'assumed' };
    }
    let why = null;
    let hasCli = false;
    let unreadable = null;
    try {
      hasCli = !!ctx.store.getProfile(e.name);
    } catch (err) {
      hasCli = false;
      if (err && err.code === 'EKEYCHAIN') unreadable = String(err.message || err.code).slice(0, 120);
    }
    let wrong = null;
    try {
      wrong = _identity.wrongOwnerOf(ctx, e.name);
    } catch {
      wrong = null;
    }
    if (e.enabled === false) why = 'disabled';
    else if (unreadable) why = 'keychain unreadable (' + unreadable + ')';
    else if (!hasCli) why = 'no saved CLI login';
    else if (wrong) why = 'its saved login is ' + wrong + "'s token";
    else if (deadOf(e.name)) why = deadOf(e.name);
    else if (dupOf(e.name)) why = dupOf(e.name);
    else if (!breaker.isAvailable(ctx, e.name, { nowMs: opts.nowMs })) why = 'cooling down (circuit breaker)';
    return {
      name: e.name,
      email: e.email || null,
      active: !!(active && e.name === active.name),
      used: headroom === null ? null : Math.round((100 - headroom) * 10) / 10,
      headroom: headroom,
      status: a ? 'assumed' : info.status || null,
      reset: reset && isFinite(reset.ms) ? reset : null,
      resetsAt: reset && isFinite(reset.ms) ? new Date(reset.ms).toISOString() : null,
      runnable: !why,
      why: why || (headroom === null && info.status ? 'usage unreadable (' + info.status + ')' : null),
    };
  });
  const st = _autosw.readState(ctx);
  const decision = decide({
    strategy: pol.strategy,
    threshold: pol.threshold,
    soonestMarginHours: pol.soonestMarginHours,
    warnPoints: pol.warnPoints,
    nowMs: nowMs,
    active: active ? active.name : null,
    primary: st && st.primary ? st.primary : null,
    accounts: accounts,
  });
  // The move the tick would hold back until a turn on a warm prompt cache ends (asked, never recorded).
  if (active && ['return', 'early', 'switch'].indexOf(decision.action) !== -1) {
    const act = accounts.find(function (a) {
      return a.active;
    });
    const w = _warmcache.hold(ctx, {
      account: active.name,
      activeAccount: active.name,
      headroom: act ? act.headroom : null,
      nowMs: nowMs,
      warmCacheWaitSeconds: opts.warmCacheWaitSeconds,
      peek: true,
    });
    if (w) decision.waitsForTurn = { reason: w.reason, until: new Date(w.until).toISOString() };
  }
  let service = null;
  if (opts.service !== false) {
    try {
      service = _svc.status(ctx, { home: ctx.home, run: opts.run || ctx.run });
    } catch {
      service = null;
    }
  }
  let desktop = null;
  if (typeof opts.desktopAccount === 'function') {
    try {
      desktop = opts.desktopAccount(ctx) || null;
    } catch {
      desktop = null;
    }
  }
  return {
    policy: pol,
    service: service
      ? {
          installed: !!service.installed,
          healthy: !!service.healthy,
          threshold: service.threshold || null,
          strategy: service.strategy || null,
          policySource: service.policySource || null,
        }
      : null,
    active: active ? active.name : null,
    desktop: desktop,
    primary: st && st.primary ? st.primary : null,
    assumed: Object.keys(assume),
    accounts: accounts.map(function (a) {
      const o = Object.assign({}, a);
      delete o.reset;
      return o;
    }),
    decision: decision,
  };
}

export { plan, decide, parseAssume, policyOf };
