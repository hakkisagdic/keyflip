// #38: the live FACTS a switch plan is built from. Split out of the CLI (and separate from
// switchplan.js, which stays dependency-free and pure) so that BOTH `keyflip <account> --dry-run` and
// the MCP `keyflip_switch` tool plan from exactly the same reading of the machine — an agent must not
// get a different story than the terminal.
//
// READ-ONLY BY CONSTRUCTION: every call below is a stat/read/decrypt-check; nothing here writes a
// file, a store entry or a Keychain item, and no network call is made (usage is deliberately NOT
// probed — a preflight must not spend quota). That is what makes a dry run safe with Claude open.
import * as core from './core.js';
import * as profiles from './profiles.js';
import * as appauth from './appauth.js';
import * as appctl from './platform.js';
import * as chatsession from './chatsession.js';
import * as oauth from './oauth.js';
import * as policy from './policy.js';
import * as verifymod from './verify.js';
import * as _browser from './browser.js';
import * as _browserswitch from './browserswitch.js';
import * as _appsignin from './appsignin.js';
import * as _dupcred from './dupcred.js';
import * as _warmcache from './warmcache.js';

function safe(fn, d) {
  try {
    return fn();
  } catch (e) {
    return d;
  }
}

// The saved profile the desktop app's OWN login currently matches (appauth.loginOf): a login that was read says whose it
// is; one that was not is known by its organization only, and `confirmed` is false. profile '' means "the app is
// signed into an account keyflip has never saved" (a real answer); null means "there is no app login to read, or it
// fits several saved accounts": callers must not act on null.
function appLogin(ctx) {
  const none = { profile: null, confirmed: true, why: null };
  if (!ctx.appDataDir) return none;
  return safe(
    function () {
      return appauth.loginOf(ctx, appauth.detectAppAccount(ctx));
    },
    { profile: null, confirmed: false, why: 'unreadable' },
  );
}
function appActiveProfile(ctx) {
  return appLogin(ctx).profile;
}

async function collect(ctx, name, opts) {
  opts = opts || {};
  const f = {
    target: name,
    email: safe(function () {
      return profiles.email(ctx.configDir, name);
    }, null),
    activeCliEmail: null,
    activeCliProfile: null,
    appActiveProfile: null,
    appUnconfirmed: null, // why the app's account above is only a guess, or null
    appHalfSwitched: false, // the last switch of the app failed and left the files of two accounts
    appCaptured: false,
    cliCaptured: false,
    appRunning: false,
    canManageApp: false,
    browserCaptured: false,
    browsers: null,
    appSignIn: null,
    needsRefresh: false,
    tokenDead: false,
    policyDenied: null,
    targetState: null,
    targetDetail: null,
    targetChecks: [],
    turns: [],
  };
  f.activeCliEmail = safe(function () {
    return core.currentEmail(ctx);
  }, null);
  if (f.activeCliEmail)
    profiles.list(ctx.configDir).forEach(function (n) {
      if (!f.activeCliProfile && profiles.email(ctx.configDir, n) === f.activeCliEmail) f.activeCliProfile = n;
    });
  const app = appLogin(ctx);
  f.appActiveProfile = app.profile;
  f.appUnconfirmed = appauth.unconfirmedNote(ctx, app) || null;
  f.appHalfSwitched = safe(function () {
    return appauth.switchUnfinished(ctx);
  }, false);
  // Running turns with their cached tokens (numbers only): what a switch right now would make them pay again.
  if (!(opts.surfaces && opts.surfaces.cli === false) && f.activeCliProfile !== name)
    f.turns = safe(function () {
      return _warmcache.sessions(ctx, {});
    }, []);
  const blob = safe(function () {
    return ctx.store.getProfile(name);
  }, null);
  f.cliCaptured = !!blob;
  f.appCaptured = safe(function () {
    return appauth.hasProfile(ctx, name);
  }, false);
  f.appRunning = safe(function () {
    return appctl.isClaudeRunning(ctx.platform);
  }, false);
  f.canManageApp = safe(function () {
    return appctl.canManageApp(ctx.platform);
  }, false);
  f.browserCaptured = safe(function () {
    return chatsession.snapshotsFor(ctx, name).length > 0;
  }, false);
  // How old the saved app sign-in is (its cookie's creation time, never its value): a claude.ai session
  // cannot be refreshed, so an old one is the "Sign in again" banner waiting to happen.
  if (f.appCaptured)
    f.appSignIn = safe(function () {
      return _appsignin.savedAge(ctx, name);
    }, null);
  // Per-browser: what the default browser leg would do (already on it / restore / skip and why).
  // null = not inspected (the browser was left out, or this platform has no browser leg).
  f.browsers =
    opts.surfaces && opts.surfaces.browser === false
      ? null
      : safe(function () {
          return _browser.supported(ctx.platform)
            ? _browserswitch.preview(ctx, name, { explicit: !!opts.explicitBrowser, noKeychainPrompt: true })
            : null;
        }, null);
  // Report a policy block as a plan line instead of throwing — the real switch still enforces it.
  if (!opts.force)
    f.policyDenied = safe(function () {
      try {
        policy.enforce(ctx, { cwd: opts.cwd || process.cwd(), account: name });
        return null;
      } catch (e) {
        return e && e.code === 'POLICY_DENIED' ? e.message : null;
      }
    }, null);
  const r = await verifymod.verifyAccount(ctx, name, {
    // The live credential only describes the machine when the machine is ALREADY on this account.
    liveAccount: f.activeCliProfile === name ? name : null,
    currentEmail: function (c) {
      return core.currentEmail(c);
    },
  });
  const b = verifymod.brief(r);
  f.targetState = b.state;
  f.targetDetail = b.detail;
  f.targetChecks = r.checks;
  // "Refresh it during the switch" is only true of an expiring token that still holds a refresh
  // token. A dead one with an empty refreshToken (how Claude stores a revoked grant) needs a human, so
  // the plan must not promise a refresh that cannot happen.
  const stored = (r.checks || []).filter(function (c) {
    return c.name === 'cli token (stored)';
  })[0];
  f.needsRefresh = !!(oauth.isExpiring(blob) && stored && stored.refreshable && stored.state !== 'fail');
  f.tokenDead = !!(stored && stored.state === 'fail');
  // A saved CLI login that is a copy of another account's token: the CLI switch is refused.
  f.duplicate = safe(function () {
    const d = _dupcred.switchRefusal(ctx, name);
    return d ? d.reason : null;
  }, null);
  return f;
}

export { collect, appLogin, appActiveProfile };
