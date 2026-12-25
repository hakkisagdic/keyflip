// SWITCH PREFLIGHT (E-#38): describe what `keyflip <account>` WOULD do BEFORE it does it.
//
// A switch writes to up to four places (CLI credential store, desktop-app login, browser session,
// consolidated chat pointers) and the outcome depends on live state: is the app running, can we
// close it, is the target's capture still valid, does a policy allow this directory. Users learn
// that by running a switch and watching — which is not a dry run. This module turns those facts into
// a PLAN: what gets written, what gets skipped, what blocks it.
//
// PURE BY CONSTRUCTION: `build()` receives already-collected facts and returns plain data. It never
// reads a credential, never touches a store, and has no side effects — which is what lets
// `--dry-run` be safe to run at any time (app open, another account active, no confirmations) and
// lets this whole branch be tested without a machine to switch.
//
// `shouldRollback()` is the matching decision function: given the post-switch read-back (see
// verify.js) it says whether to put the previous account back. Also pure — the caller decides how
// loudly to warn, because a rollback RE-WRITES credential stores.
//
// `holdForTurn()` is the third pure decision: whether an AUTOMATIC switch should wait for a running turn to
// end because the turn sits on a warm prompt cache (warmcache.js reads the facts, autoswitch.js obeys).
//
// build() returns { mode, writes[], skips[], warns[], blockers[], wouldQuit, needsConfirm } — data
// only; the CLI owns the rendering, so a plan can be printed, diffed or asserted on identically.

// Before keyflip has seen claude.ai refuse a sign-in, this age is where it starts to say so: a login about
// 22 days old was refused on 2026-12-23, and the switch told it only afterwards (FAB-4800).
const OLD_SIGN_IN_DAYS = 7;

// What to know about the saved desktop sign-in BEFORE the app is closed for it, or null when it is fresh.
// `age` is sessionage.describe()'s shape.
function oldSignInText(target, age) {
  if (!age || !age.state) return null;
  const words = {
    expired: 'has EXPIRED — the app will open on its sign-in screen',
    expiring: 'expires in ' + Math.max(0, Math.round(age.daysLeft || 0)) + ' day(s)',
    aging: 'is older than a sign-in claude.ai has refused before — expect "Sign in again"',
  };
  const old =
    age.ageDays >= OLD_SIGN_IN_DAYS ? 'may no longer be accepted — the app can open on its sign-in screen' : '';
  const again = age.usedSince
    ? 'the app was signed in to this account again after it was saved (' +
      String(age.usedSince).slice(0, 10) +
      '), which usually ends the saved one — expect the sign-in screen'
    : '';
  const refused = age.refusedAt
    ? 'was refused by claude.ai on ' + String(age.refusedAt).slice(0, 10) + ' — the app will open on its sign-in screen'
    : '';
  const what =
    refused ||
    (age.state === 'expired' ? words.expired : again || (age.state === 'fresh' ? old : words[age.state] || age.state));
  if (!what) return null;
  return (
    "the saved app sign-in for '" +
    target +
    "' is " +
    Math.round(age.ageDays) +
    ' day(s) old and ' +
    what +
    ' (sign in once in Claude, then `keyflip add ' +
    target +
    ' --app`).'
  );
}

// A switch can end up in one of these shapes. Mirrors cmdSwitch's real branches so the plan cannot
// drift from the code it describes.
//   'already-active' — nothing to do for the CLI/app (both are already on the target)
//   'app-only'       — the CLI is already the target (or `--only app`); only the desktop app's login moves
//   'browser-only'   — only the browser's claude.ai session moves (`--only browser`, or CLI+app already there)
//   'restart'        — full switch; Claude gets quit and reopened
//   'in-place'       — full switch with --force (or `--only cli`); Claude keeps running and may fight the swap
//   'plain'          — full switch; Claude is closed (or cannot be managed on this OS)
//   'refuse'         — nothing runs: a blocker stops the switch before it starts
function build(facts, opts) {
  facts = facts || {};
  opts = opts || {};
  const autoYes = !!opts.autoYes;
  const force = !!opts.force;
  const plan = { mode: 'plain', writes: [], skips: [], warns: [], blockers: [], wouldQuit: false, needsConfirm: false };

  const push = function (arr, msg) {
    if (msg) arr.push(msg);
  };
  // A refused switch promises NOTHING — an empty write list is the guarantee behind `--dry-run`'s
  // "nothing was changed", so every refusal path funnels through here instead of leaving half a plan.
  const refuse = function (msg) {
    plan.mode = 'refuse';
    plan.writes = [];
    plan.wouldQuit = false;
    plan.needsConfirm = false;
    if (msg) plan.blockers.push(msg);
    return plan;
  };

  // What the TARGET can actually authenticate with, from the read-back verifier (may be absent when
  // the caller skipped verification). A switch that "succeeds" onto a dead capture is the failure
  // this whole feature exists to surface BEFORE the machine moves.
  const state = facts.targetState || null;
  if (state === 'fail')
    push(
      plan.warns,
      "'" +
        facts.target +
        "' is NOT usable right now (" +
        (facts.targetDetail || 'its credentials are dead') +
        ') — the switch would land on a surface that cannot authenticate.',
    );
  else if (state === 'none')
    push(plan.warns, "nothing captured for '" + facts.target + "' — there is no credential to switch to.");
  else if (state === 'warn')
    push(
      plan.warns,
      "'" + facts.target + "' is usable but decaying (run `keyflip verify " + facts.target + ' --usage`).',
    );
  // A revoked grant has no refresh token at all: no command can revive it, and a plan that buried
  // that behind "refreshes during the switch" would send the user into a dead session.
  if (facts.tokenDead)
    push(
      plan.warns,
      'its stored CLI token cannot be refreshed (Claude stores no refresh token) — only a real sign-in fixes that surface.',
    );

  // --- surface selection ------------------------------------------------------------------------
  // Every surface moves by default; `--only` narrows it (opts.surfaces from the CLI's parser). The
  // legacy `opts.browser === false` still means "not the browser".
  const sf = opts.surfaces || { cli: true, app: true, browser: opts.browser !== false, only: false };
  // core.performSwitch refuses a CLI switch onto a duplicate credential, so the plan says so up front.
  if (sf.cli && facts.duplicate)
    return refuse(
      facts.duplicate +
        (sf.app ? '; the desktop app alone can still move: keyflip ' + facts.target + ' --only app' : ''),
    );
  // The switch itself is the user's call, so a warm turn is only a line in the plan, never a wait. Those turns run on
  // the CLI login: they lose their cache only when that one moves.
  const cliMoves = sf.cli && !(facts.activeCliProfile && facts.activeCliProfile === facts.target);
  const warm = cliMoves ? warmTurns(facts.turns, opts.nowMs !== undefined ? opts.nowMs : Date.now()) : [];
  if (warm.length)
    push(
      plan.warns,
      turnWords(warm) + ': switching now makes it write that context again on ' + facts.target + ' (or let it finish).',
    );
  // The saved desktop-app sign-in cannot be refreshed (a claude.ai cookie needs a human), so its AGE
  // is a fact the user should see before relying on it: near its hard 28-day end, or past the age at
  // which the server has refused one before (the "Sign in again" banner).
  if (sf.app && facts.appCaptured) push(plan.warns, oldSignInText(facts.target, facts.appSignIn));
  const browserLines = function () {
    if (!sf.browser) {
      if (sf.only) push(plan.skips, 'the browser claude.ai session — left out by --only');
      return;
    }
    if (Array.isArray(facts.browsers)) {
      if (!facts.browsers.length) push(plan.skips, 'no Chromium browser with a claude.ai cookie jar on this machine');
      facts.browsers.forEach(function (b) {
        if (b.action === 'already') push(plan.skips, b.browser + ' claude.ai is already on this account');
        else if (b.action === 'sync')
          plan.writes.push(
            'the ' +
              b.browser +
              ' claude.ai session → ' +
              facts.target +
              (b.quit ? ' (' + b.browser + ' is closed and reopened to apply it)' : ''),
          );
        else if (b.reason === 'would-lose-tabs')
          push(
            plan.skips,
            b.browser +
              ' is open and would lose its tabs if closed — `keyflip ' +
              facts.target +
              ' --only browser` closes it anyway (or turn on "Continue where you left off")',
          );
        else
          push(
            plan.skips,
            b.browser +
              ': no saved claude.ai session for this account — sign in there, then `keyflip browser capture ' +
              facts.target +
              '`',
          );
        if (b.extension === 'moves')
          plan.writes.push('the Claude extension in ' + b.browser + ' → its saved sign-in for ' + facts.target);
        else if (b.extension === 'no-snapshot')
          push(
            plan.skips,
            'the Claude extension in ' +
              b.browser +
              ': no saved sign-in for this account — it stays as it is; sign in to it once, quit the browser, then ' +
              '`keyflip browser capture ' +
              facts.target +
              '`',
          );
        else if (b.extension === 'unreadable')
          push(
            plan.skips,
            'the Claude extension in ' + b.browser + ': its saved sign-in cannot be read — both stay as they are',
          );
        else if (b.extension === 'other-account')
          push(
            plan.skips,
            'the Claude extension in ' + b.browser + ' is on another account and stays there while the browser is open',
          );
        else if (b.extension === 'signed-out')
          push(
            plan.skips,
            'the Claude extension in ' +
              b.browser +
              ' has no sign-in on the disk; the saved one stays unused while the browser is open',
          );
      });
    } else if (facts.browserCaptured) plan.writes.push('the browser claude.ai session → ' + facts.target);
    else
      push(plan.skips, 'no saved browser session exists for this account (capture one with `keyflip browser capture`)');
  };

  // --only browser: nothing else is looked at.
  if (sf.only && !sf.cli && !sf.app) {
    plan.mode = 'browser-only';
    push(plan.skips, 'the CLI and the desktop app — left out by --only');
    browserLines();
    return plan;
  }

  // --only cli: the credential moves in place; Claude is neither closed nor re-logged.
  if (sf.only && sf.cli && !sf.app) {
    push(plan.skips, 'the desktop app login — left out by --only');
    if (facts.email && facts.email === facts.activeCliEmail) {
      plan.mode = 'already-active';
      push(plan.skips, 'the CLI is already on this account');
    } else if (facts.policyDenied) return refuse(facts.policyDenied + '  (override with --force)');
    else if (!facts.cliCaptured) return refuse("no CLI login captured for '" + facts.target + "'");
    else {
      plan.mode = 'in-place';
      plan.writes.push('the CLI login (OAuth blob) → ' + facts.target);
      if (facts.appRunning && facts.appActiveProfile !== facts.target)
        push(plan.warns, 'Claude Desktop stays on its own account and may rewrite the shared CLI login back.');
    }
    browserLines();
    return plan;
  }

  // The app's account was only guessed (its login was not read): the plan says so and never calls it settled.
  const unread = facts.appUnconfirmed || null;
  const unreadWords = "the desktop app's account is " + unread;

  // --only app: the desktop app moves; the CLI is left where it is.
  if (sf.only && sf.app && !sf.cli) {
    push(plan.skips, 'the CLI login — left out by --only');
    if (!facts.appCaptured) return refuse("no saved desktop-app login for '" + facts.target + "'");
    if (facts.appActiveProfile === facts.target && !unread && !facts.appHalfSwitched) {
      plan.mode = 'already-active';
      push(plan.skips, 'the desktop app is already on this account');
      browserLines();
      return plan;
    }
    plan.mode = 'app-only';
    if (unread) push(plan.warns, unreadWords + '. The real switch reads it first and stops when it cannot.');
    plan.writes.push("the Claude desktop app's login → " + facts.target);
    plan.writes.push('consolidated chat pointers');
    if (facts.appRunning) {
      if (!facts.canManageApp)
        return refuse('Claude is open and cannot be auto-closed on this OS — quit it first, or --force.');
      plan.wouldQuit = true;
      if (!autoYes) plan.needsConfirm = true;
    }
    browserLines();
    return plan;
  }

  // --- already-active / app-only branch --------------------------------------------------------
  if (facts.email && facts.email === facts.activeCliEmail) {
    const appNow = facts.appActiveProfile; // null = can't tell, '' = app on an unsaved account
    if (appNow === null || (appNow === facts.target && !facts.appHalfSwitched) || !facts.appCaptured) {
      plan.mode = 'already-active';
      push(plan.skips, 'the CLI is already on this account');
      if (unread && facts.appCaptured)
        push(plan.warns, unreadWords + '. The real switch reads it first and moves an app that is on another account.');
      else if (appNow === facts.target && !unread) push(plan.skips, 'the desktop app is already on it too');
      if (!facts.appCaptured && appNow !== null && appNow !== facts.target)
        push(plan.skips, "the app is on another account, but no app login is saved for '" + facts.target + "'");
      // "Already active" covers the CLI and the app; the browser can still lag behind them.
      browserLines();
      if (plan.writes.length) plan.mode = 'browser-only';
      return plan;
    }
    plan.mode = 'app-only';
    plan.writes.push("the Claude desktop app's login → " + facts.target);
    plan.writes.push('consolidated chat pointers');
    browserLines();
    if (appNow === facts.target)
      push(plan.warns, 'the last switch of the desktop app did not finish, so its login is switched again.');
    else if (appNow)
      push(
        plan.warns,
        'the CLI already reads as this account; only the desktop app is on ' +
          appNow +
          (unread ? ' (' + unread + ')' : '') +
          '.',
      );
    else
      push(
        plan.warns,
        'the CLI already reads as this account; the desktop app is on an account keyflip has not saved.',
      );
    if (facts.appRunning) {
      if (!facts.canManageApp)
        return refuse('Claude is open and cannot be auto-closed on this OS — quit it first, or --force.');
      plan.wouldQuit = true;
      // A prompt is not a blocker — it is just the next thing that will happen. Callers set --restart
      // (or answer it), and the plan says so instead of looking like a refusal.
      if (!autoYes) plan.needsConfirm = true;
    }
    return plan;
  }

  // --- full switch -----------------------------------------------------------------------------
  if (facts.policyDenied) return refuse(facts.policyDenied + '  (override with --force)');

  if (facts.cliCaptured) plan.writes.push('the CLI login (OAuth blob) → ' + facts.target);
  else
    push(
      plan.skips,
      "no CLI login captured for '" + facts.target + "' — the desktop app would move, the CLI would not",
    );

  if (facts.appCaptured) plan.writes.push("the Claude desktop app's login → " + facts.target);
  else push(plan.skips, 'no saved desktop-app login for this account — the app stays where it is');

  browserLines();
  if (facts.cliCaptured || facts.appCaptured) plan.writes.push('consolidated chat pointers');

  if (facts.appRunning) {
    if (force) {
      plan.mode = 'in-place';
      push(
        plan.warns,
        '--force swaps while Claude keeps running: the app can rewrite the shared login back to its own account, and its cookies stay locked until you restart it.',
      );
    } else if (facts.canManageApp) {
      plan.mode = 'restart';
      plan.wouldQuit = true;
      push(plan.warns, 'Claude will be QUIT and REOPENED as part of this switch.');
      if (!autoYes) plan.needsConfirm = true;
    } else if (autoYes) {
      plan.mode = 'plain';
      push(
        plan.warns,
        'Claude cannot be auto-closed on this OS; --yes swaps the CLI only and you restart it yourself.',
      );
    } else return refuse('Claude is open and cannot be auto-closed on this OS — quit it first, or --force.');
  }

  // Saved-session decay: the token gets refreshed at switch time when possible, so a stale-but-
  // refreshable capture is not a blocker; say what will happen.
  if (facts.needsRefresh && plan.mode !== 'refuse')
    push(
      plan.skips,
      'its stored OAuth token is expiring — `keyflip` refreshes it during the switch when no session is live',
    );

  return plan;
}

// What a rollback can HONESTLY restore. A switch moves up to three things (CLI blob, app login,
// browser session); a rollback can only put back something that was itself a saved profile AND was
// actually moved by this switch, so the caller never claims more recovery than it performed.
// prev = { cli, app, target } (account names before the switch), moved = { cli:bool, app:bool }.
function rollbackScope(prev, moved) {
  prev = prev || {};
  moved = moved || {};
  const out = { cli: null, app: null, notes: [] };
  if (moved.cli) {
    if (prev.cli && prev.cli !== prev.target) out.cli = prev.cli;
    else
      out.notes.push(
        prev.cli
          ? 'the CLI was already on the target — nothing to restore there'
          : "the previous CLI account isn't a saved profile, so keyflip cannot put it back",
      );
  }
  if (moved.app) {
    if (prev.app && prev.app !== prev.target && prev.appCaptured) out.app = prev.app;
    else if (prev.app && prev.app !== prev.target)
      out.notes.push("no saved app login for '" + prev.app + "' — the desktop app cannot be moved back");
  }
  return out;
}

// Should the previous account be put back? Pure so the policy is testable; the caller owns the
// (credential-writing) action. Only ever answers `do:true` when the user opted in, because a
// rollback re-writes the very stores a switch just wrote — and if the user has already begun fixing
// the new account by hand, silently undoing the switch would clobber that.
// readback = the post-switch read-back: { scope, state, detail, appSignedIn, cliMismatch }.
function shouldRollback(readback, opts) {
  opts = opts || {};
  const no = { do: false, reason: null };
  if (!opts.rollbackOnFail) return no;
  const res = readback || {};
  // The app reopened on its sign-in screen: the saved cookie was refused. That is the single most
  // confusing half-switch, and it is directly observable, so it stands alone.
  if (res.appSignedIn === false) {
    const why = { do: true, reason: 'the desktop app reopened on its SIGN-IN screen — the saved session was refused' };
    return guard(why, res);
  }
  // The credential on disk is still the previous account: the write never landed, so nothing else
  // about this switch can be trusted.
  if (res.cliMismatch)
    return guard({ do: true, reason: 'the CLI credential on disk is still ' + res.cliMismatch }, res);
  if (res.state === 'fail' || res.state === 'none')
    return guard(
      {
        do: true,
        reason: 'the account we switched to cannot authenticate (' + (res.detail || 'no usable credential') + ')',
      },
      res,
    );
  return no;
}

// A rollback is only offered when there is something to roll INTO — half-restoring a machine would
// leave the user worse off than an honest warning.
function guard(decision, res) {
  const scope = (res && res.scope) || {};
  if (scope.cli || scope.app) return decision;
  return {
    do: false,
    reason:
      decision.reason +
      '; and nothing can be rolled back' +
      (scope.notes && scope.notes.length ? ' (' + scope.notes.join('; ') + ')' : ''),
  };
}

// ---- waiting for a turn on a warm prompt cache ----
// sessions: [{ inTurn, cacheTokens, ttlMs, lastRequestAt }]. Only a RUNNING turn counts. Between two turns the
// cache is usually warm as well, but that is the boundary a switch is supposed to use: waiting for it to go
// cold would mean waiting for as long as anyone works.
function warmTurns(sessions, nowMs) {
  return (Array.isArray(sessions) ? sessions : []).filter(function (s) {
    return !!s && s.inTurn && s.cacheTokens > 0 && nowMs - s.lastRequestAt < s.ttlMs;
  });
}
function turnWords(warm) {
  const tokens = warm.reduce(function (sum, s) {
    return sum + s.cacheTokens;
  }, 0);
  return (
    (warm.length === 1 ? 'a turn is running' : warm.length + ' turns are running') +
    ' on a warm prompt cache (' +
    tokens +
    ' tokens)'
  );
}

// { used, sessions, since, nowMs, maxWaitMs } -> { hold, reason }
//   used       % used of the account being left (null = not known)
//   since      when this wait began; maxWaitMs bounds it, so a machine that is never idle still switches
// A spent account (100 %) cannot finish the turn, so nothing waits there: the Desktop side has its own short
// grace for that case (desktop.exhaustedGraceMinutes), the CLI credential moves at once.
function holdForTurn(input) {
  const go = function (reason) {
    return { hold: false, reason: reason };
  };
  if (!(input.maxWaitMs > 0)) return go('waiting for a turn is off');
  if (typeof input.used !== 'number' || !isFinite(input.used)) return go('the usage of the account is not known');
  if (input.used >= 100) return go('the account is spent');
  const warm = warmTurns(input.sessions, input.nowMs);
  if (!warm.length) return go('no turn is running on a warm prompt cache');
  // Also when the start of the wait is not known: a wait nobody can measure must not last for ever.
  if (!(input.nowMs - input.since < input.maxWaitMs)) return go('waited long enough');
  return { hold: true, reason: turnWords(warm) };
}

export { oldSignInText, build, rollbackScope, shouldRollback, holdForTurn };
