// G7: launcher integration (Alfred Script Filter JSON) without a background process.
// Modeled on src/menubar.js: pure render given state + lightweight local state reader.
// Raycast requires a separate TypeScript/React extension and is intentionally out of scope here.
import fs from 'fs';
import path from 'path';
import * as _core from './core.js';
import * as _provider from './provider.js';
import * as _profiles from './profiles.js';

// Safe sentinel passed as Alfred `arg` for the "Rotate to next" action. Starts with `_`, so it
// can never collide with a valid profile name (`profiles.NAME_RE` requires leading `[A-Za-z0-9]`).
const ROTATE_ARG = '__next__';

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\x00-\x1f\x7f]+/g;

function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(CTRL_RE, ' ')
    .replace(/ +/g, ' ')
    .trim();
}

function pct(p) {
  return typeof p === 'number' && !isNaN(p) ? Math.round(p) + '%' : '—';
}

function isSafeArg(s) {
  return typeof s === 'string' && (s === ROTATE_ARG || _profiles.isValidName(s));
}

function safeRead(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// Lightweight read-only state builder matching panel.buildState's account/active fields
// without scanning sessions, keepsakes, conversation indexes, or spawning detectors.
function buildState(ctx) {
  let usageCache = {};
  try {
    usageCache = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8')) || {};
  } catch {
    usageCache = {};
  }

  const accounts = safeRead(function () {
    return _core.listProfiles(ctx).map(function (p) {
      const entry = usageCache[p.name] || {};
      const u = entry.usage || (entry.lastGood && entry.lastGood.usage) || null;
      const fiveHourPct = u && u.fiveHour && typeof u.fiveHour.pct === 'number' ? u.fiveHour.pct : null;
      const sevenDayPct = u && u.sevenDay && typeof u.sevenDay.pct === 'number' ? u.sevenDay.pct : null;
      return {
        name: p.name,
        email: p.email || null,
        active: !!p.active,
        enabled: p.enabled !== false,
        fiveHourPct: fiveHourPct,
        sevenDayPct: sevenDayPct,
      };
    });
  }, []);

  const activeEmail = safeRead(function () {
    return _core.currentEmail(ctx);
  }, null);
  const activeProvider = safeRead(function () {
    const ap = _provider.readActive(ctx);
    return (ap && ap.name) || null;
  }, null);

  return {
    activeEmail: activeEmail,
    activeProvider: activeProvider,
    accounts: accounts,
  };
}

function findNextAccount(accounts, active) {
  if (accounts.length < 2) return null;
  let activeIdx = -1;
  for (let i = 0; i < accounts.length; i++) {
    if (accounts[i] === active || (accounts[i] && accounts[i].active)) {
      activeIdx = i;
      break;
    }
  }
  for (let k = 1; k <= accounts.length; k++) {
    const cand = accounts[(activeIdx + k) % accounts.length];
    if (cand && !cand.active) return cand;
  }
  return null;
}

function makeAccountItem(a, idx) {
  const rawName = a && typeof a.name === 'string' ? a.name : '';
  const nameOk = _profiles.isValidName(rawName);
  const displayName = cleanText(rawName) || '(invalid)';
  const emailText = a && a.email ? cleanText(a.email) : '';
  const quotaSub =
    '5h ' +
    pct(a && a.fiveHourPct) +
    ' · 7d ' +
    pct(a && a.sevenDayPct) +
    (emailText ? ' · ' + emailText : '') +
    (a && a.active ? ' · active' : '') +
    (a && a.enabled === false ? ' · disabled' : '');

  if (!nameOk) {
    return {
      uid: 'keyflip-account-invalid-' + idx,
      title: displayName,
      subtitle: 'Invalid account name — cannot switch',
      valid: false,
    };
  }
  return {
    uid: 'keyflip-account-' + rawName,
    title: (a && a.active ? '✓ ' : '') + displayName,
    subtitle: quotaSub,
    arg: rawName,
    autocomplete: rawName,
    match: cleanText(rawName + (emailText ? ' ' + emailText : '')),
    valid: true,
  };
}

/**
 * Render Alfred Script Filter JSON (`{ items: [...] }`) from launcher state.
 * @param {object} state - State from `buildState(ctx)`.
 * @param {object} [opts] - Render options (`query`).
 * @returns {{ items: Array<object> }} Alfred Script Filter payload.
 */
function renderAlfred(state, opts) {
  const s = state && typeof state === 'object' ? state : {};
  const accounts = Array.isArray(s.accounts) ? s.accounts : [];
  const q = typeof (opts && opts.query) === 'string' ? opts.query.trim().toLowerCase() : '';
  const active =
    accounts.find(function (a) {
      return !!(a && a.active);
    }) || null;

  const activeLabel = active
    ? cleanText(active.name)
    : s.activeEmail
      ? cleanText(String(s.activeEmail).split('@')[0])
      : 'none';
  const activeTitle = 'Active: ' + (activeLabel || 'none') + ' · 5h ' + pct(active ? active.fiveHourPct : null);
  const activeSubtitle = active
    ? '7d ' +
      pct(active.sevenDayPct) +
      (active.email ? ' · ' + cleanText(active.email) : '') +
      (s.activeProvider ? ' · provider ' + cleanText(s.activeProvider) : '')
    : 'No active account — run keyflip add';
  const activeItem = {
    uid: 'keyflip-active',
    title: activeTitle,
    subtitle: activeSubtitle,
    valid: false,
  };

  let rotateItem;
  if (accounts.length >= 2) {
    const next = findNextAccount(accounts, active);
    const nextSub =
      next && _profiles.isValidName(next.name)
        ? 'Next: ' + cleanText(next.name) + ' · 5h ' + pct(next.fiveHourPct)
        : 'Switch to the next saved account (in-place)';
    rotateItem = {
      uid: 'keyflip-rotate-next',
      title: 'Rotate to next',
      subtitle: nextSub,
      arg: ROTATE_ARG,
      valid: true,
    };
  } else {
    rotateItem = {
      uid: 'keyflip-rotate-next',
      title: 'Rotate to next',
      subtitle: 'Need at least 2 saved accounts to rotate',
      valid: false,
    };
  }

  if (!q) {
    return {
      items: [activeItem].concat(accounts.map(makeAccountItem), [rotateItem]),
    };
  }

  const matched = [];
  for (let i = 0; i < accounts.length; i++) {
    const a = accounts[i];
    const nameHay = cleanText(a && a.name).toLowerCase();
    const emailHay = cleanText(a && a.email).toLowerCase();
    if (nameHay.indexOf(q) !== -1 || emailHay.indexOf(q) !== -1) {
      matched.push(makeAccountItem(a, i));
    }
  }
  if (accounts.length >= 2 && 'rotate to next'.indexOf(q) !== -1) {
    matched.push(rotateItem);
  }
  return { items: matched };
}

/**
 * Build state from ctx (unless `opts.state` is injected) and render Alfred Script Filter JSON.
 * @param {object} ctx - CLI context.
 * @param {object} [opts] - Render options (`state`, `query`).
 * @returns {{ items: Array<object> }} Alfred Script Filter payload.
 */
function render(ctx, opts) {
  opts = opts || {};
  const state = opts.state || buildState(ctx);
  return renderAlfred(state, opts);
}

export { ROTATE_ARG, buildState, cleanText, isSafeArg, renderAlfred, render };
