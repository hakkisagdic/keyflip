// The Claude desktop app as one surface in `keyflip quota` and `keyflip status`: which saved profile it is
// signed into, how much headroom that profile has, and the threshold autoswitch moves it at.
// Read-only: it reads the shared usage cache (no network), the app's own config for the account, and
// keyflip's config. Profile names only, never an e-mail address or an org id.
import fs from 'fs';
import path from 'path';
import * as _appauth from './appauth.js';
import * as _sessionage from './sessionage.js';
import * as _config from './config.js';
import * as _usage from './usage.js';

const SURFACE = 'claude-desktop-app';

// The threshold autoswitch applies to the app: autoswitch.appThreshold (default 95), independent of the
// CLI's autoswitch.threshold.
function thresholdOf(ctx) {
  try {
    return _config.get(ctx, 'autoswitch.appThreshold');
  } catch {
    return 95;
  }
}

function readCache(ctx) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// The saved profile the app is signed into, or null (not installed, signed out, an unsaved account, or
// the app's store cannot be read here). deps.desktopAccount is the test seam.
function accountOf(ctx, deps) {
  if (deps && typeof deps.desktopAccount === 'function') return deps.desktopAccount(ctx) || null;
  if (!ctx || !ctx.appDataDir) return null;
  try {
    const det = _appauth.detectAppAccount(ctx);
    if (!det || !det.org) return null;
    // A login that was read says whose it is; otherwise the organization of the app's list is the best hint.
    if (!det.reason) return _appauth.ownerOfLogin(ctx, det) || null;
    return _sessionage.profileForOrg(ctx.configDir, det.org) || null;
  } catch {
    return null;
  }
}

// -> { surface, account, headroom, used, threshold, state } or null when the machine has no desktop app.
//   state: 'ok' | 'over' (at/over its threshold) | 'unknown' (account or reading missing)
function read(ctx, deps) {
  deps = deps || {};
  const seamed = typeof deps.desktopAccount === 'function';
  if (!seamed && !(ctx && ctx.appDataDir)) return null;
  const threshold = thresholdOf(ctx);
  const account = accountOf(ctx, deps);
  const out = {
    surface: SURFACE,
    account: account,
    headroom: null,
    used: null,
    threshold: threshold,
    state: 'unknown',
  };
  if (!account) return out;
  const entry = (deps.usageCache || readCache(ctx))[account];
  const u = entry && (entry.usage || entry.lastGood);
  const h = u ? _usage.headroom(u) : null;
  if (typeof h !== 'number') return out;
  out.headroom = Number(h.toFixed(2));
  out.used = Number(Math.max(0, 100 - h).toFixed(2));
  out.state = out.used >= threshold ? 'over' : 'ok';
  return out;
}

function line(d) {
  if (!d) return '';
  const who = d.account || 'unknown account';
  if (d.headroom === null) return 'claude desktop app  ' + who + '  ? used, ? left  (threshold ' + d.threshold + '%)';
  return (
    'claude desktop app  ' +
    who +
    '  ' +
    d.used +
    '% used, ' +
    d.headroom +
    '% left  (threshold ' +
    d.threshold +
    '%' +
    (d.state === 'over' ? ', over' : '') +
    ')'
  );
}

export { SURFACE, read, line, thresholdOf };
