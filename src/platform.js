// Best-effort control of the Claude desktop app, per platform. Only used by the
// CLI/menu (never by core), so the core stays hermetically testable.
//
// Test hook: set KEYFLIP_TEST_CLAUDE=running|cli|stopped to control detection and make quit/open
// no-ops (so tests never touch a real app). `running` = the desktop app and a CLI are up; `cli` =
// only a Claude Code CLI is up (isClaudeRunning true, isDesktopAppRunning false); `stopped` =
// nothing is up. quit flips state to stopped, unless
// KEYFLIP_TEST_CLAUDE_QUIT names a failure result (then the app stays "running").
import { run } from './exec.js';
import _fs from 'fs';
import _os from 'os';
import _path from 'path';
import { pidAlive } from './pid.js';
import * as _notify from './notify.js';

let _testStopped = false;

function plat(p) {
  return p || process.platform;
}
function testMode() {
  return process.env.KEYFLIP_TEST_CLAUDE;
}

// Which question each caller asks. isClaudeRunning matches the desktop app AND every terminal `claude`
// process, so it answers "may I rewrite something a Claude Code CLI also owns?". A step that only
// touches the desktop app's files or process asks isDesktopAppUp instead (isDesktopAppRunning on macOS,
// the broad check elsewhere, where the app cannot be told apart from a CLI); otherwise one terminal
// session blocks it all day.
//
// call site (function)                              decision    reason
// cli: rollbackToPrevious                            desktop     rewrites the app's login files
// cli: cmdSwitch, switchAppOnly (clone path)         desktop     quits and swaps the app only
// cli: cmdSwitch, full switch (restart and manage)   desktop     only the quit and reopen of the app depends on it; the CLI login is switched in place
// cli: cmdTransfer onBundle consolidate              desktop     merges the app's session stores
// cli: cmdChat withFlush                             desktop     flushes the app's cookie jar
// cli: cmdSessionsRebind warning                     CLI too     rewrites Claude Code transcripts
// cli: cmdSessionsRebind app registry patch          desktop     patches the app's session records
// cli: switchDesktopLogin                            desktop     writes the app's config.json
// cli: repairCookieCapture                           desktop     closes the app to flush its cookies
// cli: cmdOnboard consolidate                        desktop     merges the app's session stores
// cli: consolidateAndReport                          desktop     merges the app's session stores
// cli: cmdRefresh running check                      CLI too     must not rotate a token a CLI holds
// cli: cmdConsolidate (--watch and one-shot)         desktop     merges the app's session stores
// cli: waitForQuit                                   desktop     waits for the app we asked to quit
// cli: logoutSurfaces (desktop)                      desktop     quits, signs out and reopens the app
// menu: consolidateSilent, switchDesktopSilent       desktop     app session stores and login
// menu: switchAccount, switchLocked (full switch)    desktop     only the quit and reopen of the app depends on it
// menu: switchLocked (quit wait)                     desktop     waits for the app we asked to quit
// mcp: keyflip_switch consolidate suggestion         desktop     merges the app's session stores
// mcp: keyflip_consolidate_plan appRunning field     desktop     hint that the apply needs the app closed
// mcp: keyflip_consolidate, keyflip_migrate_import   desktop     merges the app's session stores
// mcp: keyflip_sessions_rebind registry patch        desktop     patches the app's session records
// mcp: keyflip_consolidate_plan empty guard          CLI too     no effect, left as it was
// switchfacts: appRunning                            CLI too     left as it was (planning fact; see the report)
// already desktop-only before this change: switchAppViaAgent, switch quit-failed check, chat flush check,
// consolidate-around-sign-in check, desktopTugRisk

// macOS: how many processes match, or nothing at all when `ps` could not list them. A shell in a sandbox may not run ps;
// piped straight into grep, that read as "0 processes" and the login was swapped under the open app.
function countProcesses(pattern) {
  return (
    'l=$(ps -Axo command 2>/dev/null) && [ -n "$l" ] || exit 3; ' +
    "printf '%s\\n' \"$l\" | grep -v grep | grep -Ec '" +
    pattern +
    "'"
  );
}

function isClaudeRunning(p) {
  const t = testMode();
  if (t) return (t === 'running' || t === 'cli') && !_testStopped;
  p = plat(p);
  if (p === 'darwin') {
    // Include "Claude Helper" processes: the network service may outlive the main
    // binary by a moment while flushing the cookie DB — never write during that.
    const r = run('sh', [
      '-c',
      countProcesses('Claude\\.app/Contents/MacOS/Claude|Claude Helper|/claude-code/[^ ]*/claude|(^|/)claude( |$)'),
    ]);
    return String((r && r.stdout) || '').trim() !== '0'; // no count: it may well be running
  }
  if (p === 'win32') {
    const r = run('tasklist', []);
    return /(^|\s)Claude(\.exe)?/i.test(r.stdout || '');
  }
  // linux and others
  const r = run('sh', ['-c', "ps -e -o comm= 2>/dev/null | grep -Ei 'claude'"]);
  return !!(r.stdout || '').trim();
}

// Is the Claude DESKTOP APP (not the CLI) running? The app — unlike a Claude Code
// CLI process — can rewrite the shared login after a switch, so callers use this to
// warn about a desktop↔CLI tug-of-war. macOS only (the only managed desktop app).
// The ps command behind the desktop-app question; its output is a count of matching processes.
const DESKTOP_APP_PS = countProcesses('Claude\\.app/Contents/MacOS/Claude|Claude Helper');

// Three answers, never a guess: 'running', 'stopped' or 'unknown'. A timed-out call and stdout without
// a whole number are 'unknown' — the app is NOT gone then. `timeoutMs`, when given, caps the call.
function desktopAppProcessState(runner, timeoutMs) {
  const callOpts = typeof timeoutMs === 'number' ? { timeoutMs: timeoutMs } : undefined;
  const r = runner('sh', ['-c', DESKTOP_APP_PS], undefined, callOpts);
  if (!r || r.timedOut) return 'unknown';
  const out = String(r.stdout || '').trim();
  if (!/^[0-9]+$/.test(out)) return 'unknown';
  return parseInt(out, 10) > 0 ? 'running' : 'stopped';
}

function isDesktopAppRunning(p) {
  const t = testMode();
  if (t) return t === 'running' && !_testStopped;
  p = plat(p);
  if (p !== 'darwin') return false;
  // Still a boolean for every caller: only a seen zero means "not running"; a failed or unreadable
  // check is treated as running, so no caller writes the app's live files on an unknown answer.
  return desktopAppProcessState(run) !== 'stopped';
}

// The question desktop-app-only steps ask. On macOS it is isDesktopAppRunning (the app, not a CLI). Where
// the app is not told apart from a CLI (Windows, Linux) it stays the broad check, so a step never writes
// into the app's live files while the app may be open. A test mode follows isDesktopAppRunning.
function isDesktopAppUp(p) {
  if (testMode()) return isDesktopAppRunning(p);
  if (plat(p) === 'darwin') return isDesktopAppRunning(p);
  return isClaudeRunning(p);
}

// ---- Quitting the Claude desktop app (macOS) -------------------------------------------------------
//
// A quit is only a request. While Code sessions run, Claude asks for a confirmation (a sheet on its window or a small
// dialog), and nothing closes until someone presses the button. quitClaude sends the request, waits a bounded time, and,
// only if the app is still up, has that confirmation of Claude's OWN window pressed. Nothing in another process is pressed.
//
// Looking at the screen and pressing a button is done by the signed Keyflip.app (src/native/keyflip-app/claude-quit.swift,
// FAB-4823), which holds macOS's Accessibility permission for it. node needs no permission, and there is no other way in here:
// without the app, or without its permission, the confirmation is left to the person and the result says so.
//
// Result (a structured object, never a boolean):
//   { result: 'closed' | 'needs-accessibility' | 'foreign-dialog' | 'timeout' | 'unsupported',
//     message, pressed?, attempts? }
// Only 'closed' means the app is gone. Every other result changed nothing on disk. `attempts` lists every press.

// Button titles that confirm a quit in Claude's own confirmation, one per macOS UI language keyflip
// users run (Quit / Quit Anyway, Turkish, German, French, Spanish, Italian, Portuguese, Dutch, Russian,
// Japanese, Korean, Simplified and Traditional Chinese). Matched case-insensitively against the WHOLE
// title, so "Quit and discard" or "Cancel" never match. Cancel-like titles are deliberately absent. Keyflip.app has the same
// two lists and presses nothing else.
const QUIT_BUTTON_TITLES = Object.freeze([
  'Quit',
  'Quit Anyway',
  'Quit Claude',
  'Çık',
  'Yine de Çık',
  'Claude’dan Çık',
  "Claude'dan Çık",
  'Kapat',
  'Yine de Kapat',
  'Beenden',
  'Trotzdem beenden',
  'Quitter',
  'Quitter quand même',
  'Salir',
  'Salir de todos modos',
  'Esci',
  'Esci comunque',
  'Sair',
  'Sair mesmo assim',
  'Afsluiten',
  'Toch afsluiten',
  'Выйти',
  'Всё равно выйти',
  '終了',
  '強制終了',
  '종료',
  '退出',
  '仍然退出',
  '結束',
  '仍要結束',
]);
// Closed set of cancel button titles for dismissing Claude's own quit confirmation when another app's
// window blocks the switch. Matched whole-title only, never in another app's dialog.
const CANCEL_BUTTON_TITLES = Object.freeze([
  'Cancel',
  'İptal',
  'Vazgeç',
  'Abbrechen',
  'Annuler',
  'Cancelar',
  'Annulla',
  'Annuleer',
  'Отмена',
  'キャンセル',
  '취소',
  '取消',
]);

const ACCESSIBILITY_MESSAGE =
  'Claude is still open and keyflip cannot see its quit confirmation: Keyflip.app has no Accessibility permission. Open ' +
  'System Settings > Privacy & Security > Accessibility, switch "Keyflip" on (only that one, not your terminal or node), ' +
  'and run the command again. Or quit Claude yourself with Cmd+Q. Nothing was changed.';
function noAppMessage() {
  return (
    'Claude is still open. If it asks whether to quit, answer it and run the command again. keyflip answers it by itself ' +
    'once its app is built from this version (' +
    _notify.buildAppCommand() +
    ') and "Keyflip" is switched on under System Settings > Privacy & Security > Accessibility. Nothing was changed.'
  );
}

// The quit request for a Mac without Keyflip.app, sent without waiting for Claude's reply. It reads and presses nothing.
const QUIT_REQUEST = ['ignoring application responses', '  tell application "Claude" to quit', 'end ignoring'];
const QUIT_REQUEST_BY_PATH = [
  'on run argv',
  '  ignoring application responses',
  '    tell application (item 1 of argv) to quit',
  '  end ignoring',
  'end run',
];

function osaArgs(lines, extra) {
  const args = [];
  lines.forEach(function (l) {
    args.push('-e', l);
  });
  return args.concat(extra || []);
}

// The process ids of the main Claude app and of the keyflip clones that run next to it, from ps. null: ps did not answer.
// A clone has its own data directory or lives under .keyflip-instances (or `instancesBase`).
const MAIN_EXE_RE = /(^|\s)(\S*\/Claude\.app)\/Contents\/MacOS\/Claude(\s|$)/;
function desktopPids(runner, instancesBase, timeoutMs) {
  const out = { main: [], instances: [] };
  const callOpts = typeof timeoutMs === 'number' ? { timeoutMs: timeoutMs } : undefined;
  const r = runner('ps', ['-Axo', 'pid=,command='], undefined, callOpts);
  if (!r || r.code !== 0) return null;
  const inst = instancesBase ? String(instancesBase) : null;
  String(r.stdout || '')
    .split('\n')
    .forEach(function (l) {
      const m = /^\s*([0-9]+)\s+(.*)$/.exec(l);
      if (!m) return;
      const cmd = m[2];
      const exe = MAIN_EXE_RE.exec(cmd);
      if (!exe) return;
      const isClone =
        /--user-data-dir/.test(cmd) ||
        /[\\/]\.keyflip-instances[\\/]/.test(exe[2]) ||
        (inst && exe[2].indexOf(inst) === 0);
      (isClone ? out.instances : out.main).push(parseInt(m[1], 10));
    });
  return out;
}

// One call to Keyflip.app -> { code, report }: `code` is the app's own word (see claudeExitCodes in claude-quit.swift) or
// 'failed'. It is started with `open`, not as a child of node: macOS then asks for the permission of Keyflip.app and not of
// the program that runs keyflip. The answer, one line, comes back through a file: `open` passes no output on, and it does
// not reliably wait for an app that ends this soon.
async function askKeyflipApp(runner, bin, args, timeoutMs) {
  const bundle = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(bin);
  const failed = { code: 'failed', report: {} };
  const read = function (text) {
    try {
      const report = JSON.parse(text);
      return report && typeof report.code === 'string' ? { code: report.code, report: report } : failed;
    } catch {
      return failed;
    }
  };
  if (!bundle) {
    const r = runner(bin, args, undefined, { timeoutMs: timeoutMs });
    return !r || r.timedOut ? failed : read(r.stdout);
  }
  const dir = _fs.mkdtempSync(_path.join(_os.tmpdir(), 'keyflip-claude-'));
  const file = _path.join(dir, 'answer.json');
  const until = performance.now() + timeoutMs;
  try {
    const how = ['-n', '-g', '-j', '--stdout', file, bundle[1], '--args'];
    const r = runner('open', how.concat(args), undefined, { timeoutMs: timeoutMs });
    if (!r || r.code !== 0 || r.timedOut) return failed;
    while (true) {
      let text = '';
      try {
        text = _fs.readFileSync(file, 'utf8');
      } catch {
        /* not written yet */
      }
      if (text.endsWith('\n')) return read(text);
      if (performance.now() >= until) return failed;
      await sleepMs(50);
    }
  } finally {
    _fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The dialogs of a look, checked field by field. `own` is the app's answer: a process that was named and is Claude by its
// bundle id. A dialog of another app comes without its buttons.
function dialogRows(report) {
  const list = report && Array.isArray(report.dialogs) ? report.dialogs : [];
  return list
    .filter(function (d) {
      return d && typeof d === 'object';
    })
    .map(function (d) {
      return {
        process: String(d.process || ''),
        pid: Number(d.pid) || 0,
        window: Number(d.window) || 0,
        kind: d.kind === 'sheet' ? 'sheet' : 'dialog',
        textFields: typeof d.textFields === 'number' ? d.textFields : 1,
        buttons: Array.isArray(d.buttons) ? d.buttons.map(String) : [],
        own: d.own === true,
      };
    });
}

function normButtonTitle(s) {
  return String(s == null ? '' : s)
    .trim()
    .replace(/\u0130/g, 'i')
    .replace(/\u0307/g, '')
    .toLowerCase();
}

function matchQuitButton(buttons) {
  if (!Array.isArray(buttons)) return null;
  const wanted = QUIT_BUTTON_TITLES.map(normButtonTitle);
  for (let i = 0; i < buttons.length; i++) {
    if (wanted.indexOf(normButtonTitle(buttons[i])) !== -1) return String(buttons[i]);
  }
  return null;
}

function matchCancelButton(buttons) {
  if (!Array.isArray(buttons)) return null;
  const wanted = CANCEL_BUTTON_TITLES.map(normButtonTitle);
  for (let i = 0; i < buttons.length; i++) {
    if (typeof buttons[i] !== 'string') continue;
    if (wanted.indexOf(normButtonTitle(buttons[i])) !== -1) return buttons[i];
  }
  return null;
}

function sleepMs(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

// Time limits of the quit wait. Named so every one is testable through the injected runner.
const NO_TIME_LEFT_MS = 200; // below this nothing is started; the call has no time left
const QUIT_REQUEST_TIMEOUT_MS = 2000; // the first request with waitMs 0 or negative
const PROCESS_CHECK_MAX_MS = 5000; // one process check may never take longer
const PROCESS_CHECK_MIN_MS = 1000; // its floor, even when the wait itself is used up
const NO_PERMISSION_WAIT_MS = 5000; // how long an app that is just closing is given once nothing can be pressed

// Where Keyflip.app's program is, or null when the app is not built here or was built before it could answer a quit. Such an
// app would not answer at all, so its Info.plist is asked first.
function keyflipAppBin() {
  const r = _notify.resolveAppPath(null, { verifyOnDisk: true });
  if (!r.ok) return null;
  const bundle = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(r.bin);
  if (!bundle) return r.bin;
  try {
    const plist = _fs.readFileSync(_path.join(bundle[1], 'Contents', 'Info.plist'), 'utf8');
    return /<key>KeyflipAnswersQuit<\/key>\s*<true\/>/.test(plist) ? r.bin : null;
  } catch {
    return null;
  }
}

// opts (every one injectable; tests use them so no real app is ever touched):
//   run(cmd, args, input, opts) -> { code, stdout, stderr, timedOut? }   runs ps, open and osascript
//   appBin                                        Keyflip.app's program, or null for "not built" (default: looked up)
//   isRunning()                                   is the Claude DESKTOP app still up
//   now()                                         clock in ms (default performance.now, monotonic)
//   sleep(ms), waitMs (total wait, default 20000), pollMs (500), graceMs (before the first look, 1500)
//   appPath (the bundle the request names when Keyflip.app is missing), pids (the processes to quit; default: the main app's)
//   instancesBase (where keyflip's clones of Claude live)
async function quitClaude(p, opts) {
  opts = opts || {};
  const injected = typeof opts.run === 'function';
  if (testMode() && !injected) {
    // KEYFLIP_TEST_CLAUDE_QUIT=timeout|needs-accessibility|foreign-dialog: the app refuses to close.
    const refuse = process.env.KEYFLIP_TEST_CLAUDE_QUIT;
    if (refuse && refuse !== 'closed') {
      if (refuse === 'foreign-dialog') {
        const foreignApp =
          String(process.env.KEYFLIP_TEST_FOREIGN_APP || 'OtherApp')
            .replace(/[\r\n\t]+/g, ' ')
            .trim() || 'başka uygulama';
        return {
          result: 'foreign-dialog',
          message:
            'geçiş yapılmadı, sebep: ' +
            foreignApp +
            ' penceresi. keyflip never presses buttons of other apps. Nothing was changed.',
          foreign: foreignApp,
          method: 'test',
          exitCode: 1,
          dialogInspected: true,
          dialogDecision: 'foreign-dialog',
        };
      }
      return {
        result: refuse,
        message: 'Claude Desktop did not close (test).',
        method: 'test',
        exitCode: 1,
        dialogInspected: false,
        dialogDecision: 'not-inspected',
      };
    }
    _testStopped = true;
    return {
      result: 'closed',
      message: 'Claude closed.',
      method: 'test',
      exitCode: 0,
      dialogInspected: false,
      dialogDecision: 'not-inspected',
    };
  }
  p = plat(p);
  const runner = injected ? opts.run : run;
  if (p === 'win32') {
    const tk = runner('taskkill', ['/IM', 'Claude.exe', '/F']);
    return {
      result: 'closed',
      message: 'Claude closed.',
      method: 'taskkill',
      exitCode: tk && typeof tk.code === 'number' ? tk.code : null,
      dialogInspected: false,
      dialogDecision: 'not-inspected',
    };
  }
  if (p !== 'darwin') {
    return {
      result: 'unsupported',
      message: 'There is no managed Claude desktop app on this OS.',
      method: 'unsupported',
      exitCode: null,
      dialogInspected: false,
      dialogDecision: 'not-inspected',
    };
  }
  const bin = opts.appBin !== undefined ? opts.appBin : keyflipAppBin();
  const method = bin ? 'keyflip-app' : opts.appPath ? 'osascript-by-path' : 'osascript';

  const sleep = typeof opts.sleep === 'function' ? opts.sleep : sleepMs;
  const waitMs = typeof opts.waitMs === 'number' && Number.isFinite(opts.waitMs) ? Math.max(0, opts.waitMs) : 20000;
  const pollMs = Math.max(1, typeof opts.pollMs === 'number' && Number.isFinite(opts.pollMs) ? opts.pollMs : 500);
  const graceMs = typeof opts.graceMs === 'number' && Number.isFinite(opts.graceMs) ? Math.max(0, opts.graceMs) : 1500;
  const givenPids = Array.isArray(opts.pids) && opts.pids.length ? opts.pids.map(Number) : null;

  // The default clock is monotonic: a changed system time can neither cut nor stretch the wait.
  // `opts.now` still replaces it (tests inject a fake clock).
  const hasNow = typeof opts.now === 'function';
  const now = hasNow
    ? opts.now
    : function () {
        return performance.now();
      };
  // The clock starts before the first process check, so a slow check counts against the wait. A check
  // that outlives the wait is the one last check the whole call may take after it.
  const started = now();
  // The sleep sum is still a clock for callers that inject `sleep` without `now` (tests do): the wall
  // clock cannot see a fake sleep. With the default clock it is only a lower bound.
  let slept = 0;
  const elapsed = function () {
    const wall = Math.max(0, now() - started);
    return hasNow ? wall : Math.max(wall, slept);
  };
  const remaining = function () {
    return Math.max(0, waitMs - elapsed());
  };
  // The default check has three answers. An injected `opts.isRunning` keeps its boolean form: false is
  // the only answer that means the app is gone.
  const appState =
    typeof opts.isRunning === 'function'
      ? function () {
          return opts.isRunning() ? 'running' : 'stopped';
        }
      : function () {
          if (testMode()) return isDesktopAppRunning(p) ? 'running' : 'stopped';
          // Ceil: spawnSync rejects a non-integer timeout, and the default clock is fractional.
          const limit = Math.ceil(Math.min(PROCESS_CHECK_MAX_MS, Math.max(PROCESS_CHECK_MIN_MS, remaining())));
          return desktopAppProcessState(runner, limit);
        };
  const attempts = [];
  // Only these processes are asked and looked at: a keyflip clone of Claude that runs next to the main app is left alone.
  let pids = givenPids;
  const pidArgs = function () {
    if (!pids || !pids.length) {
      const left = Math.ceil(Math.min(PROCESS_CHECK_MAX_MS, Math.max(PROCESS_CHECK_MIN_MS, remaining())));
      const found = desktopPids(runner, opts.instancesBase, left);
      pids = found && found.main.length ? found.main : null;
    }
    return (pids || []).reduce(function (out, pid) {
      return out.concat('--pid', String(pid));
    }, []);
  };
  // One clock reading per call. With less than NO_TIME_LEFT_MS left nothing is started and the caller
  // gets null, which means "no time left": no press, no permission problem, the loop ends.
  const askApp = function (args) {
    const left = remaining();
    if (left < NO_TIME_LEFT_MS) return null;
    return askKeyflipApp(runner, bin, args, Math.max(1, Math.ceil(left)));
  };
  const lookArgs = function (limitMs) {
    // The app ends its look at the other apps in time to answer.
    return ['--claude-look']
      .concat(pidArgs())
      .concat('--limit-ms', String(Math.min(4000, Math.max(100, Math.floor(limitMs / 2)))));
  };
  const pressArgs = function (row, title) {
    return ['--claude-press', '--pid', String(row.pid), '--window', String(row.window), '--kind', row.kind].concat(
      '--button',
      title,
    );
  };
  const noteAttempt = function (row, title, a) {
    attempts.push({
      window: row.window,
      kind: row.kind,
      button: title,
      result: a.code,
      axError: typeof a.report.axError === 'number' ? a.report.axError : null,
      closed: a.report.closed === true,
    });
  };
  const noPermission = function (decision) {
    return {
      result: 'needs-accessibility',
      permission: bin ? 'accessibility' : 'no-app',
      message: bin ? ACCESSIBILITY_MESSAGE : noAppMessage(),
      attempts: attempts.length ? attempts : undefined,
      method: method,
      exitCode: exitCode,
      dialogInspected: decision === 'permission:accessibility',
      dialogDecision: decision,
    };
  };
  // The request is sent without waiting for the reply: while Claude shows its "still working" sheet a quit
  // gets no answer until someone presses a button.
  // The first request has a limit: what is left, or QUIT_REQUEST_TIMEOUT_MS when waitMs is 0 or
  // negative (waitMs 0 still means one request and no waiting loop; QUIT_REQUEST_TIMEOUT_MS is only for
  // that case). With waitMs > 0 the request obeys the same NO_TIME_LEFT_MS guard as askApp, whether the
  // first check said running or unknown: a request started with less time left is only killed unread.
  // When no request can be sent, nothing else would help — the app cannot close without one — so the
  // call ends here instead of sleeping and running another process check after the wait.
  let exitCode = null;
  let state = appState();
  if (state === 'stopped') {
    return {
      result: 'closed',
      message: 'Claude was not running.',
      method: method,
      exitCode: null,
      dialogInspected: false,
      dialogDecision: 'not-inspected',
    };
  }
  let firstLimit = null;
  if (waitMs <= 0) {
    firstLimit = QUIT_REQUEST_TIMEOUT_MS;
  } else {
    const left = remaining();
    if (left >= NO_TIME_LEFT_MS) firstLimit = Math.ceil(left);
  }
  if (firstLimit === null) {
    return {
      result: 'timeout',
      message:
        'Less than ' +
        NO_TIME_LEFT_MS +
        ' ms of the quit wait were left after the first process check, so Claude was not asked to quit and nothing was changed. Run the command again.',
      method: method,
      exitCode: null,
      dialogInspected: false,
      dialogDecision: 'not-inspected',
    };
  }
  if (bin) {
    // No process of the main app: only its helpers are left, it is closing already.
    const who = pidArgs();
    const asked = who.length ? await askKeyflipApp(runner, bin, ['--claude-quit'].concat(who), firstLimit) : null;
    exitCode = asked && asked.code !== 'asked' && asked.code !== 'not-running' ? 1 : 0;
  } else {
    const asked = opts.appPath
      ? runner('osascript', osaArgs(QUIT_REQUEST_BY_PATH, [String(opts.appPath)]), undefined, { timeoutMs: firstLimit })
      : runner('osascript', osaArgs(QUIT_REQUEST), undefined, { timeoutMs: firstLimit });
    exitCode = asked && typeof asked.code === 'number' ? asked.code : null;
    // macOS did not let the request through: waiting would not change that.
    if (asked && asked.code !== 0 && /-1743|not authorized to send apple events/i.test(String(asked.stderr || '')))
      return noPermission('permission:automation');
  }

  let pressed = null;
  let cancelledOwn = null;
  let presses = 0;
  let foreign = [];
  let unmatched = [];
  let ownConfirm = null;
  let target = null;
  let checkedAfterPress = false;
  let inspectedAfterPress = false;
  // What one look saw: Claude's own quit confirmation with its confirm and cancel buttons, its other dialogs, other apps'.
  const readRows = function (report) {
    const rows = dialogRows(report);
    foreign = rows.filter(function (x) {
      return !x.own;
    });
    unmatched = [];
    target = null;
    ownConfirm = null;
    rows.forEach(function (x) {
      if (!x.own) return;
      const title = !target && x.textFields === 0 && x.pid > 0 ? matchQuitButton(x.buttons) : null;
      if (title) target = { row: x, title: title };
      else if (!target) unmatched.push(x);
    });
    const cancel = target ? matchCancelButton(target.row.buttons) : null;
    if (cancel) ownConfirm = { row: target.row, title: cancel };
  };
  let dialogInspected = false;
  let dialogDecision = 'not-inspected';
  let blocked = bin ? null : 'permission:no-app'; // why nothing can be pressed
  let blockedAt = null;
  // Only "stopped" means the app is gone. An unknown answer counts as still running: the loop goes on
  // and the call ends as timeout, never closed.
  while (true) {
    if (state === 'stopped') {
      return {
        result: 'closed',
        message: pressed
          ? 'Claude asked whether to quit; keyflip pressed "' + pressed + '". Claude closed.'
          : 'Claude closed.',
        pressed: pressed || undefined,
        attempts: attempts.length ? attempts : undefined,
        method: method,
        exitCode: exitCode,
        dialogInspected: dialogInspected,
        dialogDecision: dialogDecision,
      };
    }
    if (elapsed() >= waitMs) break;
    // Without the permission nothing more can be done here. An app that was just closing still gets a moment; without the
    // app the whole wait is left to the person, who may be answering the question right now.
    if (blockedAt !== null && elapsed() - blockedAt >= NO_PERMISSION_WAIT_MS) break;
    if (!blocked && elapsed() >= graceMs) {
      const r = await askApp(lookArgs(remaining()));
      if (r === null) break;
      dialogInspected = true;
      // Every look replaces the one before. One that failed says nothing about what is on the screen now.
      inspectedAfterPress = false;
      if (r.code === 'needs-accessibility') {
        blocked = 'permission:accessibility';
        blockedAt = elapsed();
      } else if (r.code === 'dialog' || r.code === 'no-dialog' || r.code === 'foreign-dialog') {
        readRows(r.report);
        if (target && presses < 3) {
          const pr = await askApp(pressArgs(target.row, target.title));
          if (pr === null) break;
          noteAttempt(target.row, target.title, pr);
          if (pr.code === 'needs-accessibility') {
            blocked = 'permission:accessibility';
            blockedAt = elapsed();
          } else {
            presses++;
            checkedAfterPress = false;
            inspectedAfterPress = false;
            if (pr.code === 'pressed') {
              pressed = target.title;
              dialogDecision = 'pressed:' + pressed;
            }
          }
        } else {
          if (presses > 0) inspectedAfterPress = true;
          if (foreign.length && !unmatched.length) {
            dialogDecision = 'foreign-dialog';
          } else if (unmatched.length && !pressed) {
            dialogDecision = 'unmatched-buttons';
          } else if (!pressed) {
            dialogDecision = 'no-dialog';
          }
        }
      }
    }
    const left = remaining();
    if (left <= 0) break;
    const step = Math.min(pollMs, left);
    await sleep(step);
    slept += step;
    state = appState();
    if (presses > 0) checkedAfterPress = true;
  }

  // Only when the wait ended with Claude still running and its own quit confirmation still open,
  // dismiss that confirmation once (Claude's pid only, closed CANCEL_BUTTON_TITLES set) so it does
  // not stay left on screen.
  if (!blocked && state !== 'stopped' && checkedAfterPress && ownConfirm) {
    if (!inspectedAfterPress) {
      const fr = await askKeyflipApp(runner, bin, lookArgs(QUIT_REQUEST_TIMEOUT_MS), QUIT_REQUEST_TIMEOUT_MS);
      dialogInspected = true;
      if (fr.code === 'needs-accessibility') blocked = 'permission:accessibility';
      if (fr.code === 'dialog' || fr.code === 'no-dialog' || fr.code === 'foreign-dialog') readRows(fr.report);
      else ownConfirm = null;
    }
    if (ownConfirm) {
      const { row, title } = ownConfirm;
      const cr = await askKeyflipApp(runner, bin, pressArgs(row, title), QUIT_REQUEST_TIMEOUT_MS);
      noteAttempt(row, title, cr);
      if (cr.code === 'needs-accessibility') blocked = 'permission:accessibility';
      if (cr.code === 'pressed') cancelledOwn = title;
    }
  }
  if (blocked) return noPermission(blocked);

  if (foreign.length && !unmatched.length) {
    const names =
      foreign
        .map(function (x) {
          return String(x.process || '')
            .replace(/[\r\n\t]+/g, ' ')
            .trim();
        })
        .filter(function (v, i, a) {
          return v && a.indexOf(v) === i;
        })
        .join(', ') || 'başka uygulama';
    return {
      result: 'foreign-dialog',
      message:
        'geçiş yapılmadı, sebep: ' +
        names +
        ' penceresi. keyflip never presses buttons of other apps. Answer that dialog, then run the command ' +
        'again. Nothing was changed.',
      foreign: names,
      pressed: pressed || undefined,
      cancelled: cancelledOwn || undefined,
      attempts: attempts.length ? attempts : undefined,
      method: method,
      exitCode: exitCode,
      dialogInspected: dialogInspected,
      dialogDecision: 'foreign-dialog',
    };
  }
  const why = unmatched.length
    ? ' Claude shows a dialog whose buttons (' +
      unmatched
        .map(function (x) {
          return x.buttons.join(' / ') || 'no buttons';
        })
        .join('; ') +
      ') keyflip does not treat as a quit confirmation; answer it yourself.'
    : '';
  return {
    result: 'timeout',
    message:
      'Claude Desktop did not close within ' +
      Math.round(waitMs / 1000) +
      ' s, so nothing was changed. Quit it with Cmd+Q and run the command again.' +
      why,
    pressed: pressed || undefined,
    cancelled: cancelledOwn || undefined,
    attempts: attempts.length ? attempts : undefined,
    method: method,
    exitCode: exitCode,
    dialogInspected: dialogInspected,
    dialogDecision: cancelledOwn ? 'cancelled:' + cancelledOwn : dialogInspected ? dialogDecision : 'not-inspected',
  };
}

function openClaude(p) {
  if (testMode()) {
    _testStopped = false;
    return true;
  }
  p = plat(p);
  if (p === 'darwin') {
    run('open', ['-a', 'Claude']);
    return true;
  }
  if (p === 'win32') {
    run('cmd', ['/c', 'start', '', 'Claude']);
    return true;
  }
  return false;
}

// Structured detection of live Claude Code sessions from the PID files Claude
// itself writes (~/.claude/sessions/<pid>.json) — tells us WHICH instances are
// running (pid, cwd, entrypoint) with real liveness, unlike ps|grep.
function claudeInstances(home) {
  const fs = _fs;
  const path = _path;
  const dir = path.join(home, '.claude', 'sessions');
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  files.forEach(function (f) {
    if (!/^[0-9]+\.json$/.test(f)) return;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (j && j.pid && pidAlive(j.pid)) {
        out.push({ pid: j.pid, cwd: j.cwd || null, entrypoint: j.entrypoint || 'cli', kind: j.kind || null });
      }
    } catch (e) {
      /* skip unreadable */
    }
  });
  return out;
}

// Can we reliably quit AND relaunch the desktop app automatically?
// macOS only: `osascript quit` + `open -a Claude` are dependable. On Windows the
// relaunch (`start "" Claude`) is not reliable, and on Linux there is no managed
// desktop app — there we just swap and ask the user to restart Claude.
function canManageApp(p) {
  p = plat(p);
  return p === 'darwin';
}

export {
  isClaudeRunning,
  isDesktopAppRunning,
  isDesktopAppUp,
  quitClaude,
  openClaude,
  canManageApp,
  claudeInstances,
  desktopPids,
  dialogRows,
  matchQuitButton,
  matchCancelButton,
  QUIT_BUTTON_TITLES,
  CANCEL_BUTTON_TITLES,
  ACCESSIBILITY_MESSAGE,
};
