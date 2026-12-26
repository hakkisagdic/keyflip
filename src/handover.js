// `keyflip handover <account>` — put an account on a SECOND Claude Desktop window without closing the first.
//
// The main app keeps running (its Code sessions and scheduled tasks live in ITS data directory and cannot
// move). A keyflip clone of the app, signed into the target account and opened with `open -n`, is the new
// place to start work on that account's quota. Closing the main app is opt-in (`--close-old`), and even
// then only once it is idle.
//
// macOS only (the clones are APFS copies of /Applications/Claude.app). Every outside effect is injectable
// (deps), so tests run with fakes: no app is opened, quit or cloned.
import * as _instances from './instances.js';
import * as _appauth from './appauth.js';
import * as _claudequit from './claudequit.js';
import * as _desktoprestart from './desktoprestart.js';
import * as _guard from './desktopguard.js';
import * as _lock from './lock.js';
import * as _config from './config.js';
import * as _log from './log.js';
import { run as _run } from './exec.js';

const TOOL = 'claude';

// What a second window can and cannot take over. Printed, and returned as data for --json.
const MOVES = [
  'New chats, Cowork tasks and Code sessions you start in the new window run on the target account.',
  'The new window is signed in on its own (separate cookies), so it keeps the account for good and does not fight the main app.',
];
const STAYS = [
  'Code sessions already running in the main app keep running there, on the old account, until they finish: they live in the main app’s data.',
  'Scheduled tasks live in the main app’s data too. They keep firing only while the main app is open, and on the old account.',
  'Old conversations stay in the main window. Nothing is copied between the two.',
];

function cfg(ctx, key, dflt) {
  try {
    return _config.get(ctx, key);
  } catch {
    return dflt;
  }
}

function sleepMs(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

function sessionOf(ctx, userDataDir, deps) {
  if (typeof deps.signedIn === 'function') return !!deps.signedIn(userDataDir);
  try {
    return !!_appauth.liveAppSession(Object.assign({}, ctx, { appDataDir: userDataDir }), { run: ctx.run }).signedIn;
  } catch {
    return false;
  }
}

/**
 * Open the target account in a second window.
 * opts: { closeOld, waitSeconds }   deps: instances, applyLogin(ctx, name, userDataDir), signedIn(userDataDir),
 *   run, mainPids(), detector, quit, sleep, nowFn
 * -> { ok, code, message, opened?, created?, moves, staysBehind, warnings, closeOld? }
 * code: opened | already-open | unsupported | no-login | no-app | apply-failed | open-failed
 */
async function handover(ctx, name, opts, deps) {
  opts = opts || {};
  deps = deps || {};
  const inst = deps.instances || _instances;
  const run = deps.run || _run;
  const warnings = [];
  const base = { moves: MOVES.slice(), staysBehind: STAYS.slice(), warnings: warnings };
  function done(ok, code, message, extra) {
    _log.log('handover ' + name + ': ' + code + (ok ? '' : ' — ' + message));
    return Object.assign({ ok: ok, code: code, message: message }, base, extra || {});
  }

  if (ctx.platform !== 'darwin') {
    return done(
      false,
      'unsupported',
      'handover needs a macOS clone of the Claude app; on this OS switch with `keyflip ' + name + ' --only app`.',
    );
  }
  const hasLogin = deps.hasLogin ? deps.hasLogin(ctx, name) : _appauth.hasProfile(ctx, name);
  if (!hasLogin) {
    return done(
      false,
      'no-login',
      "no saved desktop-app login for '" +
        name +
        "' — sign in once in Claude as that account, then run: keyflip add " +
        name +
        ' --app',
    );
  }

  let instance = inst.getInstance(TOOL, name, ctx.instancesBase);
  let created = false;
  if (!instance) {
    try {
      instance = inst.createInstance(TOOL, name);
      created = true;
    } catch (e) {
      return done(false, 'no-app', (e && e.message) || 'could not create the instance');
    }
  }
  if (instance.running) {
    return done(true, 'already-open', 'the ' + name + ' window is already open: switch to it with Cmd+Tab.', {
      instance: { slug: name, pid: instance.pid || null },
      created: created,
    });
  }

  let aside = ''; // where the login is that the clone had: every failure from the write on names it
  // A signed-in clone needs no deep link and no login step. An unsigned one gets the account's saved
  // desktop login written into ITS data (never the main app's), while it is closed.
  if (!sessionOf(ctx, instance.userDataDir, deps)) {
    const apply = deps.applyLogin
      ? deps.applyLogin
      : function (c, n, dir) {
          // It counts as signed out, but a login that only could not be read is copied aside first.
          const into = { instanceUserDataDir: dir };
          return _desktoprestart.withAside(c, n, () => _appauth.applyFromProfile(c, n, into), into);
        };
    const cloneRuns = function () {
      const i = inst.getInstance(TOOL, name, ctx.instancesBase);
      return !!(i && i.running);
    };
    let a;
    let held = null;
    try {
      held = await _lock.acquire(ctx.configDir); // another keyflip may be saving this very login
      const put = await _guard.guarded(ctx, { closed: true, isRunning: cloneRuns }, function () {
        return apply(ctx, name, instance.userDataDir);
      });
      a = put.answer === 'go' ? put.value : { ok: false, reason: put.reason };
    } catch (e) {
      a = { ok: false, reason: (e && e.message) || String(e) };
    } finally {
      if (held) held.release();
    }
    if (a && a.aside) {
      aside = ' ' + _desktoprestart.asideText(a.aside, { instanceUserDataDir: instance.userDataDir }) + '.';
      warnings.push(aside.trim());
    }
    if (!a || a.ok === false) {
      return done(
        false,
        'apply-failed',
        'the saved login for ' +
          name +
          ' could not be put into its window (' +
          ((a && a.reason) || 'failed') +
          ').' +
          aside,
        { created: created },
      );
    }
  }

  // The deep-link trap: with two instances open, a claude:// link goes to whichever macOS picks.
  const others = (function () {
    try {
      return inst.listInstances(TOOL, ctx.instancesBase).filter(function (i) {
        return i.running && i.slug !== name;
      });
    } catch {
      return [];
    }
  })();
  if (others.length)
    warnings.push(
      'another keyflip window is open (' +
        others
          .map(function (i) {
            return i.slug;
          })
          .join(', ') +
        '): a claude:// link opens in whichever window macOS picks.',
    );

  const args = [
    '-n',
    '-a',
    instance.appPath,
    '--env',
    'CLAUDE_CONFIG_DIR=' + instance.configDir,
    '--args',
    '--user-data-dir=' + instance.userDataDir,
  ];
  const r = run('open', args);
  if (!r || r.code !== 0) {
    const why = ((r && r.stderr) || 'open failed').trim();
    return done(false, 'open-failed', 'could not open the new window: ' + why + (aside && '.' + aside), {
      created: created,
    });
  }
  const result = { opened: true, created: created, instance: { slug: name, appPath: instance.appPath } };
  const msg = 'opened a second Claude window for ' + name + '; the main app was not touched.';
  _log.log('handover ' + name + ': opened (main app untouched)');

  if (opts.closeOld)
    // The new window is open whatever happens here, and the answer has to say so.
    result.closeOld = await closeOldWhenIdle(ctx, opts, deps).catch(function (e) {
      return { closed: false, reason: 'the main app could not be closed: ' + ((e && e.message) || e) };
    });
  else warnings.push('the main app is still open on the old account; close it yourself, or re-run with --close-old.');
  return done(true, 'opened', msg, result);
}

// Close the MAIN app, only once it is idle (no busy Desktop session, no recent activity), within a bound.
// -> { closed, reason }
async function closeOldWhenIdle(ctx, opts, deps) {
  const sleep = deps.sleep || sleepMs;
  const nowFn = deps.nowFn || Date.now;
  const waitSeconds = opts.waitSeconds !== undefined ? opts.waitSeconds : cfg(ctx, 'desktop.turnWaitSeconds', 600);
  const detector = deps.detector || _desktoprestart.defaultDetector(ctx, {});
  const mainPids =
    typeof deps.mainPids === 'function'
      ? deps.mainPids
      : function () {
          const p = _desktoprestart.desktopProcesses(ctx);
          return p ? p.main : [];
        };
  const deadline = nowFn() + Math.max(0, waitSeconds) * 1000;
  let d = detector.check(ctx);
  while (d && d.busy && nowFn() < deadline) {
    await sleep(deps.pollMs !== undefined ? deps.pollMs : 5000);
    d = detector.check(ctx);
  }
  if (d && d.busy) {
    return { closed: false, reason: 'the main app is still busy (' + d.reason + '); it was left open.' };
  }
  const quit =
    deps.quit ||
    function (_platform, quitOpts) {
      return _claudequit.quitClaude(ctx, quitOpts);
    };
  const isRunning = function () {
    const p = mainPids();
    return !!(p && p.length);
  };
  // Not while another keyflip changes the login of the app, and only if it is still idle then.
  let held;
  try {
    held = await _lock.acquire(ctx.configDir);
  } catch (e) {
    if (!_lock.isBusy(e)) throw e;
    return { closed: false, reason: _lock.busyMessage('keyflip', e, { action: 'closed' }) + '.' };
  }
  let shut;
  try {
    const idle = {
      isRunning: isRunning,
      sessions: function () {
        return _desktoprestart.detectedSessions(detector.check(ctx));
      },
    };
    shut = await _guard.guarded(ctx, idle, async function (found) {
      const keep = found.running ? await _desktoprestart.keptOpen(ctx, null) : null;
      if (keep) return { result: 'kept', message: keep + '; it was left open.' };
      const pids = mainPids(); // now: Claude may have been closed or opened again while this waited for the lock
      if (!pids || !pids.length) return { result: 'closed', wasClosed: true };
      // The main app is addressed by its bundle PATH and its own pids, never by the name "Claude": two
      // processes carry that name now, and the new window must survive.
      return await quit(ctx.platform, {
        appPath: deps.mainAppPath || '/Applications/Claude.app',
        pids: pids,
        isRunning: isRunning,
        run: deps.run,
      });
    });
  } finally {
    held.release();
  }
  if (shut.answer !== 'go') return { closed: false, reason: shut.reason + '; the main app was left open.' };
  const q = shut.value;
  if (q && q.wasClosed) return { closed: true, reason: 'the main app was not running.' };
  const ok = q && q.result === 'closed';
  return { closed: !!ok, reason: ok ? 'the main app was closed while idle.' : (q && q.message) || 'it did not close.' };
}

export { handover, MOVES, STAYS };
