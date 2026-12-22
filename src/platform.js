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
import _path from 'path';
import { pidAlive } from './pid.js';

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
// menu: switchInteractive, keysSwitch (full switch)  desktop     only the quit and reopen of the app depends on it
// menu: switchInteractive, keysSwitch (quit wait)    desktop     waits for the app we asked to quit
// mcp: keyflip_switch consolidate suggestion         desktop     merges the app's session stores
// mcp: keyflip_consolidate_plan appRunning field     desktop     hint that the apply needs the app closed
// mcp: keyflip_consolidate, keyflip_migrate_import   desktop     merges the app's session stores
// mcp: keyflip_sessions_rebind registry patch        desktop     patches the app's session records
// mcp: keyflip_consolidate_plan empty guard          CLI too     no effect, left as it was
// switchfacts: appRunning                            CLI too     left as it was (planning fact; see the report)
// already desktop-only before this change: switchAppViaAgent, switch quit-failed check, chat flush check,
// consolidate-around-sign-in check, desktopTugRisk
function isClaudeRunning(p) {
  const t = testMode();
  if (t) return (t === 'running' || t === 'cli') && !_testStopped;
  p = plat(p);
  if (p === 'darwin') {
    // Include "Claude Helper" processes: the network service may outlive the main
    // binary by a moment while flushing the cookie DB — never write during that.
    const r = run('sh', [
      '-c',
      "ps -Axo command | grep -v grep | grep -Ec 'Claude\\.app/Contents/MacOS/Claude|Claude Helper|/claude-code/[^ ]*/claude|(^|/)claude( |$)'",
    ]);
    return (parseInt((r.stdout || '0').trim(), 10) || 0) > 0;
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
const DESKTOP_APP_PS = "ps -Axo command | grep -v grep | grep -Ec 'Claude\\.app/Contents/MacOS/Claude|Claude Helper'";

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
// `tell application "Claude" to quit` is only a request. While Code sessions run, Claude asks for a
// confirmation (a sheet on its window or a small dialog), and nothing closes until someone presses the
// button. quitClaude sends the request, waits a bounded time, and — only if the app is still up —
// reads the on-screen dialogs through System Events (the Accessibility API) and presses the quit
// confirmation of Claude's OWN window. It never presses anything in another process.
//
// Result (a structured object, never a boolean):
//   { result: 'closed' | 'needs-accessibility' | 'foreign-dialog' | 'timeout' | 'unsupported',
//     message, pressed? }
// Only 'closed' means the app is gone. Every other result changed nothing on disk.

// The Claude desktop app, as System Events names it. A dialog belongs to Claude only when the PROCESS
// matches (name and, when readable, bundle id); the text of a dialog is never used to find its owner.
const CLAUDE_PROCESS_NAME = 'Claude';
const CLAUDE_BUNDLE_ID = 'com.anthropic.claudefordesktop';

// Button titles that confirm a quit in Claude's own confirmation, one per macOS UI language keyflip
// users run (Quit / Quit Anyway, Turkish, German, French, Spanish, Italian, Portuguese, Dutch, Russian,
// Japanese, Korean, Simplified and Traditional Chinese). Matched case-insensitively against the WHOLE
// title, so "Quit and discard" or "Cancel" never match. Cancel-like titles are deliberately absent.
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
  'Claude is still open and keyflip cannot see its quit confirmation: macOS has not given the app that runs ' +
  'keyflip (your terminal or node) the Accessibility permission. Open System Settings > Privacy & Security > ' +
  'Accessibility, switch that app on, and run the command again. Nothing was changed.';
const AUTOMATION_MESSAGE =
  'macOS refused to let keyflip control Claude (Apple events were not authorized). Open System Settings > ' +
  'Privacy & Security > Automation (and Accessibility), allow the app that runs keyflip to control Claude and ' +
  'System Events, then run the command again. Nothing was changed.';

// One row per dialog or sheet of every visible app: process, bundle id, pid, window index, kind, how many
// text fields it holds (a secure field is one of them) and its button titles. Read-only.
const INSPECT_SCRIPT = [
  'on rowFor(pn, bid, pid, i, kind, el)',
  '  set tf to 0',
  '  set bn to {}',
  '  tell application "System Events"',
  '    try',
  '      set tf to count of text fields of el',
  '    end try',
  '    try',
  '      set bn to name of buttons of el',
  '    end try',
  '  end tell',
  '  set AppleScript\'s text item delimiters to "||"',
  '  set joined to ""',
  '  try',
  '    set joined to (bn as text)',
  '  end try',
  '  set AppleScript\'s text item delimiters to ""',
  '  return pn & tab & bid & tab & (pid as text) & tab & (i as text) & tab & kind & tab & (tf as text) & tab & joined & linefeed',
  'end rowFor',
  'set out to ""',
  'tell application "System Events"',
  '  set procs to application processes whose background only is false',
  '  repeat with p in procs',
  '    set pn to name of p',
  '    set pid to 0',
  '    try',
  '      set pid to unix id of p',
  '    end try',
  '    set bid to ""',
  '    try',
  '      set bid to bundle identifier of p',
  '    end try',
  '    try',
  '      repeat with i from 1 to (count of windows of p)',
  '        set w to window i of p',
  '        set sr to ""',
  '        try',
  '          set sr to subrole of w',
  '        end try',
  '        if sr is "AXDialog" or sr is "AXSystemDialog" then set out to out & my rowFor(pn, bid, pid, i, "dialog", w)',
  '        try',
  '          if (count of sheets of w) > 0 then set out to out & my rowFor(pn, bid, pid, i, "sheet", sheet 1 of w)',
  '        end try',
  '      end repeat',
  '    end try',
  '  end repeat',
  'end tell',
  'return out',
];

// Presses one named button of one window of one Claude process (window index, kind, title and pid come
// from the row that was just read and matched; they travel as argv, never inside the script text).
const PRESS_SCRIPT = [
  'on run argv',
  '  set wi to (item 1 of argv) as integer',
  '  set kind to item 2 of argv',
  '  set btn to item 3 of argv',
  '  set thePid to (item 4 of argv) as integer',
  '  tell application "System Events"',
  '    tell (first application process whose unix id is thePid)',
  '      if kind is "sheet" then',
  '        click button btn of sheet 1 of window wi',
  '      else',
  '        click button btn of window wi',
  '      end if',
  '    end tell',
  '  end tell',
  '  return "pressed"',
  'end run',
];

// The quit request itself, fire-and-forget (see quitClaude).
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

// macOS reports a missing permission through these codes/phrases in osascript's stderr.
function permissionProblem(r) {
  const text = String((r && (r.stderr || '')) || '') + String((r && r.error && r.error.message) || '');
  if (/-1743|not authorized to send apple events/i.test(text)) return 'automation';
  if (/-25211|-1719|-25204|-10004|privilege violation|assistive access|not allowed assistive|accessibility/i.test(text))
    return 'accessibility';
  return null;
}

// Parse the inspect script's output into rows. A row is Claude's own only when the process name AND the
// bundle id are Claude's (an unreadable bundle id is not Claude's: nothing is pressed then).
function parseDialogRows(stdout) {
  const rows = [];
  String(stdout || '')
    .split(/\r?\n/)
    .forEach(function (line) {
      if (!line.trim()) return;
      const f = line.split('\t');
      if (f.length < 7) return;
      const proc = f[0];
      const bundle = f[1];
      rows.push({
        process: proc,
        bundle: bundle,
        pid: parseInt(f[2], 10) || 0,
        window: parseInt(f[3], 10) || 0,
        kind: f[4] === 'sheet' ? 'sheet' : 'dialog',
        textFields: parseInt(f[5], 10) || 0,
        buttons: f[6] ? f[6].split('||') : [],
        own: proc === CLAUDE_PROCESS_NAME && bundle === CLAUDE_BUNDLE_ID,
      });
    });
  return rows;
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
  const wanted = QUIT_BUTTON_TITLES.map(function (t) {
    return t.toLowerCase();
  });
  for (let i = 0; i < buttons.length; i++) {
    if (wanted.indexOf(String(buttons[i]).trim().toLowerCase()) !== -1) return String(buttons[i]);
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

// opts (every one injectable; tests use them so no real app is ever touched):
//   run(cmd, args, input, opts) -> { code, stdout, stderr, timedOut? }   the osascript runner
//   isRunning()                                   is the Claude DESKTOP app still up
//   now()                                         clock in ms (default performance.now, monotonic)
//   sleep(ms), waitMs (total wait, default 20000), pollMs (500), graceMs (before the first look, 1500)
//   appPath (quit this bundle by path), pids (only these processes' dialogs are Claude's own)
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
  const method = opts.appPath ? 'osascript-by-path' : 'osascript';

  const sleep = typeof opts.sleep === 'function' ? opts.sleep : sleepMs;
  const waitMs = typeof opts.waitMs === 'number' && Number.isFinite(opts.waitMs) ? Math.max(0, opts.waitMs) : 20000;
  const pollMs = Math.max(1, typeof opts.pollMs === 'number' && Number.isFinite(opts.pollMs) ? opts.pollMs : 500);
  const graceMs = typeof opts.graceMs === 'number' && Number.isFinite(opts.graceMs) ? Math.max(0, opts.graceMs) : 1500;
  // Only these processes count as "Claude's own" when several Claude processes run (handover).
  const pids = Array.isArray(opts.pids) && opts.pids.length ? opts.pids.map(Number) : null;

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
  // One clock reading per call. With less than NO_TIME_LEFT_MS left nothing is started and the caller
  // gets null, which means "no time left": no press, no permission problem, the loop ends.
  const runOsa = function (lines, extra) {
    const left = remaining();
    if (left < NO_TIME_LEFT_MS) return null;
    return runner('osascript', osaArgs(lines, extra), undefined, { timeoutMs: Math.max(1, Math.ceil(left)) });
  };
  // By default the app is addressed by name. When another Claude (a keyflip clone) runs next to it, the
  // caller names the bundle by path instead, so the quit cannot land on the wrong instance.
  // The request is sent without waiting for the reply: while Claude shows its "still working" sheet the
  // quit event gets no answer until someone presses a button, so a plain `tell ... to quit` would block
  // this (synchronous) runner for the whole Apple-event timeout before a single dialog is read.
  // The first request has a limit: what is left, or QUIT_REQUEST_TIMEOUT_MS when waitMs is 0 or
  // negative (waitMs 0 still means one request and no waiting loop; QUIT_REQUEST_TIMEOUT_MS is only for
  // that case). With waitMs > 0 the request obeys the same NO_TIME_LEFT_MS guard as runOsa, whether the
  // first check said running or unknown: a request started with less time left is only killed unread.
  // When no request can be sent, nothing else would help — the app cannot close without one — so the
  // call ends here instead of sleeping and running another process check after the wait.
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
  const asked = opts.appPath
    ? runner('osascript', osaArgs(QUIT_REQUEST_BY_PATH, [String(opts.appPath)]), undefined, {
        timeoutMs: firstLimit,
      })
    : runner('osascript', osaArgs(QUIT_REQUEST), undefined, { timeoutMs: firstLimit });
  let exitCode = asked && typeof asked.code === 'number' ? asked.code : null;
  if (asked && asked.code !== 0 && permissionProblem(asked) === 'automation') {
    return {
      result: 'needs-accessibility',
      permission: 'automation',
      message: AUTOMATION_MESSAGE,
      method: method,
      exitCode: exitCode,
      dialogInspected: false,
      dialogDecision: 'permission:automation',
    };
  }

  let pressed = null;
  let cancelledOwn = null;
  let presses = 0;
  let foreign = [];
  let unmatched = [];
  let ownConfirm = null;
  let checkedAfterPress = false;
  let inspectedAfterPress = false;
  let dialogInspected = false;
  let dialogDecision = 'not-inspected';
  // Only "stopped" means the app is gone. An unknown answer counts as still running: the loop goes on
  // and the call ends as timeout, never closed.
  while (true) {
    if (state === 'stopped') {
      return {
        result: 'closed',
        message: 'Claude closed.',
        pressed: pressed || undefined,
        method: method,
        exitCode: exitCode,
        dialogInspected: dialogInspected,
        dialogDecision: dialogDecision,
      };
    }
    if (elapsed() >= waitMs) break;
    if (elapsed() >= graceMs) {
      const r = runOsa(INSPECT_SCRIPT);
      if (r === null) break;
      dialogInspected = true;
      // Every look replaces the one before. One that failed says nothing about what is on the screen now.
      inspectedAfterPress = false;
      const problem = r.code !== 0 ? permissionProblem(r) : null;
      if (problem) {
        return {
          result: 'needs-accessibility',
          permission: problem,
          message: problem === 'automation' ? AUTOMATION_MESSAGE : ACCESSIBILITY_MESSAGE,
          method: method,
          exitCode: typeof r.code === 'number' ? r.code : exitCode,
          dialogInspected: true,
          dialogDecision: 'permission:' + problem,
        };
      }
      if (r.code === 0 && !r.timedOut) {
        const rows = parseDialogRows(r.stdout);
        const own = rows.filter(function (x) {
          return x.own && (!pids || pids.indexOf(x.pid) !== -1);
        });
        foreign = rows.filter(function (x) {
          return !(x.own && (!pids || pids.indexOf(x.pid) !== -1));
        });
        unmatched = [];
        let target = null;
        for (let i = 0; i < own.length && !target; i++) {
          const title = own[i].textFields === 0 ? matchQuitButton(own[i].buttons) : null;
          if (title) target = { row: own[i], title: title };
          else unmatched.push(own[i]);
        }
        if (target && target.row.pid > 0) {
          const cTitle = matchCancelButton(target.row.buttons);
          ownConfirm = cTitle ? { row: target.row, title: cTitle } : null;
        } else {
          ownConfirm = null;
        }
        if (target && presses < 3) {
          const pressArgs = [String(target.row.window), target.row.kind, target.title, String(target.row.pid)];
          const pr = runOsa(PRESS_SCRIPT, pressArgs);
          if (pr === null) break;
          const pp = pr.code !== 0 ? permissionProblem(pr) : null;
          if (pp) {
            return {
              result: 'needs-accessibility',
              permission: pp,
              message: pp === 'automation' ? AUTOMATION_MESSAGE : ACCESSIBILITY_MESSAGE,
              method: method,
              exitCode: typeof pr.code === 'number' ? pr.code : exitCode,
              dialogInspected: true,
              dialogDecision: 'permission:' + pp,
            };
          }
          presses++;
          checkedAfterPress = false;
          inspectedAfterPress = false;
          if (pr.code === 0 && !pr.timedOut) {
            pressed = target.title;
            dialogDecision = 'pressed:' + pressed;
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
  if (state !== 'stopped' && checkedAfterPress && ownConfirm) {
    if (!inspectedAfterPress) {
      const fr = runner('osascript', osaArgs(INSPECT_SCRIPT), undefined, { timeoutMs: QUIT_REQUEST_TIMEOUT_MS });
      dialogInspected = true;
      const fp = fr && fr.code !== 0 ? permissionProblem(fr) : null;
      if (fp) {
        return {
          result: 'needs-accessibility',
          permission: fp,
          message: fp === 'automation' ? AUTOMATION_MESSAGE : ACCESSIBILITY_MESSAGE,
          method: method,
          exitCode: typeof fr.code === 'number' ? fr.code : exitCode,
          dialogInspected: true,
          dialogDecision: 'permission:' + fp,
        };
      }
      if (fr && fr.code === 0 && !fr.timedOut) {
        const fRows = parseDialogRows(fr.stdout);
        const fOwn = fRows.filter(function (x) {
          return x.own && (!pids || pids.indexOf(x.pid) !== -1);
        });
        foreign = fRows.filter(function (x) {
          return !(x.own && (!pids || pids.indexOf(x.pid) !== -1));
        });
        unmatched = [];
        let fTarget = null;
        for (let i = 0; i < fOwn.length && !fTarget; i++) {
          const fTitle = fOwn[i].textFields === 0 ? matchQuitButton(fOwn[i].buttons) : null;
          if (fTitle) fTarget = { row: fOwn[i], title: fTitle };
          else unmatched.push(fOwn[i]);
        }
        if (fTarget && fTarget.row.pid > 0) {
          const fcTitle = matchCancelButton(fTarget.row.buttons);
          ownConfirm = fcTitle ? { row: fTarget.row, title: fcTitle } : null;
        } else {
          ownConfirm = null;
        }
      } else {
        ownConfirm = null;
      }
    }
    if (ownConfirm) {
      const cancelArgs = [
        String(ownConfirm.row.window),
        ownConfirm.row.kind,
        ownConfirm.title,
        String(ownConfirm.row.pid),
      ];
      const cr = runner('osascript', osaArgs(PRESS_SCRIPT, cancelArgs), undefined, {
        timeoutMs: QUIT_REQUEST_TIMEOUT_MS,
      });
      const cp = cr && cr.code !== 0 ? permissionProblem(cr) : null;
      if (cp) {
        return {
          result: 'needs-accessibility',
          permission: cp,
          message: cp === 'automation' ? AUTOMATION_MESSAGE : ACCESSIBILITY_MESSAGE,
          method: method,
          exitCode: typeof cr.code === 'number' ? cr.code : exitCode,
          dialogInspected: true,
          dialogDecision: 'permission:' + cp,
        };
      }
      if (cr && cr.code === 0 && !cr.timedOut) {
        cancelledOwn = ownConfirm.title;
      }
    }
  }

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
  parseDialogRows,
  matchQuitButton,
  matchCancelButton,
  QUIT_BUTTON_TITLES,
  CANCEL_BUTTON_TITLES,
  ACCESSIBILITY_MESSAGE,
};
