// Interactive menu. Two modes:
//   • keys mode  — a real TTY: arrow-key navigation (↑/↓, Enter), number shortcuts.
//   • line mode  — piped/non-TTY (tests, CI): type a number/letter + Enter.
import readline from 'readline';
import * as core from './core.js';
import * as profiles from './profiles.js';
import * as appctl from './platform.js';
import * as claudequit from './claudequit.js';
import * as appsessions from './appsessions.js';
import * as appauth from './appauth.js';
import * as lock from './lock.js';
import * as threads from './threads.js';
import * as config from './config.js';
import * as ownergate from './ownergate.js';
import * as styleModule from './style.js';
import * as switchgate from './switchgate.js';
import * as desktophold from './desktophold.js';
import * as desktopguard from './desktopguard.js';
import * as desktoprestart from './desktoprestart.js';

// Styling is bound to the stream the menu actually writes to, so a piped / test output stays plain
// text (style.make disables color on a non-TTY) and a real terminal gets dim hints. `ui.color=false`
// is honoured the same way the CLI honours it, and an unknown key must never turn a render into a crash.
function stylesFor(out, ctx) {
  let off = false;
  try {
    off = config.get(ctx, 'ui.color') === false;
  } catch (e) {
    off = false;
  }
  return styleModule.make(out, { color: !off });
}

function delay(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

// The saved account the desktop app is on. The menu never asks for the Keychain, so on a Mac this is often only the
// guess of appauth.loginOf: `sure` is false then, and the header says so.
function appOf(ctx) {
  if (!ctx.appDataDir) return { name: null, sure: true };
  const login = appauth.loginOf(ctx, appauth.detectAppAccount(ctx));
  return { name: login.profile || null, sure: login.confirmed };
}
function appWords(ctx, app) {
  if (!app.name) return 'unknown';
  return (profiles.email(ctx.configDir, app.name) || app.name) + (app.sure ? '' : ' (not confirmed)');
}

// Serialize menu mutations with any other keyflip process.
async function withLock(ctx, onErr, fn) {
  let l;
  try {
    l = await lock.acquire(ctx.configDir, {
      timeoutMs: 5000,
      onWait: function (what) {
        onErr('  ⏳ ' + lock.waitLine(what));
      },
    });
  } catch (e) {
    onErr('  ❌ ' + e.message);
    return null;
  }
  try {
    return await fn(l);
  } finally {
    l.release();
  }
}

// Only merge into the app store while the app is actually closed.
function consolidateSilent(ctx) {
  if (appctl.isDesktopAppUp(ctx.platform)) return { ok: false, merged: 0 };
  return appsessions.consolidate(ctx);
}

// Swap the desktop app's own login (config.json), only while it's closed.
// The switch gate before the menu quits Claude (switchgate.js). It can wait half an hour for a job: the lock `l` is let go
// between two looks, and the guard asks again before the quit. -> { ok, reason?, meta, gate, check }
function gateQuit(ctx, name, say, l) {
  return switchgate.beforeQuit(
    ctx,
    { tool: 'claude-desktop', surface: 'app', account: name },
    {
      onWait: function (why) {
        say('  ↳ ' + why + ' — the switch waits (see: keyflip state)');
      },
      sleep: function (ms) {
        return l.pause(function () {
          return delay(ms);
        });
      },
    },
  );
}
function wakeOwners(ctx, g) {
  switchgate.afterReopen(ctx, g);
}

const NO_APP_LOGIN = 'no saved desktop login for this profile';
// `choice`: what the guard is asked about a switch to the picked account (switchAccount).
async function switchDesktopSilent(ctx, name, choice) {
  const put = await desktopguard.guarded(ctx, Object.assign({}, choice, { closed: true }), function () {
    // Saves the login the app holds first, as every other switch does.
    return desktoprestart.KINDS.account(ctx, name, { allowKeychainPrompt: true, keyMemo: {}, leaveUnknown: true });
  });
  if (put.answer === 'stop') return { ok: false, reason: put.reason };
  if (put.answer === 'ask')
    return { ok: false, reason: appauth.hasProfile(ctx, name) ? 'Claude is open' : NO_APP_LOGIN };
  // A switch picked in the menu is manual: autoswitch must not undo it (desktophold.js).
  if (put.value && put.value.ok) desktophold.recordManual(ctx, name, { by: 'menu', asked: choice.asked });
  return put.value;
}

const OPEN_QUESTION = '  Claude / Claude Code is open and will be closed to switch. Continue? [y/N] ';

// The account that the CLI is on already: the switch decides which of its logins stays, and Claude is not closed for it.
// Whoever held the lock until now may have moved the CLI: then this is an ordinary switch, with its question (`other`).
// -> false: the menu goes on
async function stayOn(ctx, name, p, other) {
  const who = profiles.email(ctx.configDir, name) || name;
  let left = false;
  await withLock(ctx, p, function () {
    left = !core.isActive(ctx, name);
    if (left) return;
    const did = core.performSwitch(ctx, name);
    if (did.note) p('  ⚠️ ' + did.note);
    if (did.cli && !did.already) p('  ✅ The CLI uses the saved login of ' + who + ' now.');
    else p("  '" + who + "' is already active.");
  });
  return left ? other() : false;
}

// The switch of both modes. `askYes(question)` -> did the person agree? -> did something move?
async function switchAccount(ctx, name, p, askYes) {
  const managed = appctl.canManageApp(ctx.platform);
  const choice = {
    target: name,
    asked: Date.now(),
    isRunning: function () {
      return appctl.isDesktopAppUp(ctx.platform);
    },
    isIgnored: function (s) {
      return desktoprestart.isIgnoredBusySession(ctx, s);
    },
  };
  // Asked before the lock is taken: no other keyflip should wait for a person's answer.
  let agreed = false;
  if (managed && appctl.isDesktopAppUp(ctx.platform)) {
    choice.seen = await desktopguard.turnsNow(ctx, choice); // the yes is for these
    agreed = await askYes(OPEN_QUESTION);
    if (!agreed) {
      p('  Cancelled — nothing was changed.');
      return false;
    }
  }
  const moved = await withLock(ctx, p, function (l) {
    return switchLocked(ctx, name, p, agreed, choice, l);
  });
  return moved === true;
}

// Runs under the lock and looks again whether Claude is open: the keyflip that held the lock until now may have closed
// or opened it.
async function switchLocked(ctx, name, p, agreed, choice, l) {
  const heldBack = function (g) {
    p('  ' + g.reason + ', so nothing was changed. Choose the account again to switch.');
    return false;
  };
  const other = desktopguard.newerChoice(ctx, choice); // before the CLI login moves
  if (other) return heldBack(other);
  const managed = appctl.canManageApp(ctx.platform);
  const running = managed && appctl.isDesktopAppUp(ctx.platform);
  let gq = null;
  if (running) {
    if (!agreed) {
      p('  Claude was opened meanwhile, so nothing was changed. Choose the account again to close Claude and switch.');
      return false;
    }
    // Closing it for a login that is refused afterwards interrupts work for nothing.
    const unusable = appauth.hasProfile(ctx, name) && appauth.savedLoginProblem(ctx, name);
    if (unusable) {
      p('  Switch stopped, nothing was changed: ' + unusable);
      return false;
    }
    gq = await gateQuit(ctx, name, p, l);
    if (!gq.ok) {
      p('  Switch stopped, nothing was changed: ' + gq.reason);
      return false;
    }
    let keep = null;
    const shut = await desktopguard.guarded(ctx, choice, async function () {
      keep = await desktoprestart.keptOpen(ctx, name);
      if (keep) return null;
      p('  Quitting Claude...');
      return await claudequit.quitClaude(ctx);
    });
    if (shut.answer !== 'go') return heldBack(shut);
    if (keep) {
      p('  Switch stopped, nothing was changed: ' + keep);
      return false;
    }
    const quit = shut.value;
    if (quit && quit.result !== 'closed') p('  ' + quit.message);
    for (let i = 0; i < 40 && appctl.isDesktopAppUp(ctx.platform); i++) {
      await delay(500);
    }
    // The desktop app is still up after a failed quit: switch nothing (the message above said so).
    if (quit && quit.result && quit.result !== 'closed' && appctl.isDesktopAppRunning(ctx.platform)) return false;
  }
  let did;
  let appl;
  try {
    did = core.performSwitch(ctx, name);
    if (did.note) p('  ⚠️ ' + did.note);
    if (!did.cli) p("  ↳ CLI login for this profile isn't captured — switching the desktop app only.");
    appl = await switchDesktopSilent(ctx, name, choice);
    if (appl.ok) p('  ↳ switched the Claude desktop-app login too.');
    else if (appl.reason !== NO_APP_LOGIN) p('  ⚠️ desktop app NOT switched: ' + (appl.reason || 'failed'));
    if (appl.aside) p('  ⚠️ ' + desktoprestart.asideText(appl.aside) + '.');
    const cons = consolidateSilent(ctx);
    if (cons.ok && cons.merged) p('  ↳ shared ' + cons.merged + ' session pointer(s) so every account shows them all.');
  } finally {
    if (running) {
      p('  Reopening Claude...');
      appctl.openClaude(ctx.platform);
      wakeOwners(ctx, gq);
    }
  }
  const who = profiles.email(ctx.configDir, name) || name;
  if (!did.cli && !appl.ok) {
    p('  ⚠️ Neither the CLI nor the desktop app was switched to: ' + who);
    return false;
  }
  // The success line names only what moved.
  const what = !did.cli ? 'the desktop app ' : !appl.ok && appauth.hasProfile(ctx, name) ? 'the CLI ' : '';
  p('  ✅ Switched ' + what + 'to: ' + who);
  if (!managed) p('  ↪ Restart Claude Code to apply.');
  return true;
}

// Default the highlight to the first NON-active account (the one you'd switch to).
function firstNonActiveIndex(ctx) {
  const list = core.listProfiles(ctx);
  for (let i = 0; i < list.length; i++) {
    if (!list[i].active) return i;
  }
  return 0;
}

// -------------------------------------------------------------------------
// line mode (readline question loop) — used for piped stdin / tests
// -------------------------------------------------------------------------
// Why this is not `rl.question`: readline fires a 'line' event the moment it parses a newline, and a
// question that is not yet pending would simply DROP it. Piping `printf 't\n1\n\nq\n' | keyflip menu`
// sends every answer in one chunk, so the second and later answers vanished and the menu acted on stale
// or missing input. A queue attached to the interface keeps them, in order, for whoever asks next.
function queueFor(rl) {
  if (rl.__kfQueue) return rl.__kfQueue;
  const q = { lines: [], waiter: null };
  rl.on('line', function (line) {
    if (q.waiter) {
      const w = q.waiter;
      q.waiter = null;
      w(line);
      return;
    }
    q.lines.push(line);
  });
  rl.on('close', function () {
    rl.__closed = true;
    if (q.waiter) {
      const w = q.waiter;
      q.waiter = null;
      w(null);
    }
  });
  rl.__kfQueue = q;
  return q;
}

function ask(rl, q) {
  const queue = queueFor(rl);
  if (q && rl.output && rl.output.write) rl.output.write(q);
  return new Promise(function (resolve) {
    if (queue.lines.length) {
      resolve(queue.lines.shift());
      return;
    }
    if (rl.__closed) {
      resolve(null);
      return;
    }
    queue.waiter = resolve;
  });
}

function switchInteractive(ctx, name, p, rl) {
  return switchAccount(ctx, name, p, async function (question) {
    const ans = await ask(rl, question);
    return ans !== null && /^y(es)?$/i.test(ans.trim());
  });
}

async function menuAdd(ctx, rl, p) {
  const cur = core.currentEmail(ctx);
  if (!cur) {
    p('');
    p('  No logged-in account detected. Log in in Claude first, then try again.');
    return;
  }
  p('');
  p('  Current account: ' + cur);
  const suggested = profiles.sanitizeName(cur);
  const raw = await ask(rl, '  Save as [' + suggested + ']  (Enter=accept, name, or c=cancel): ');
  if (raw === null) {
    p('  Cancelled.');
    return;
  }
  const ans = raw.trim();
  if (ans === 'c' || ans === 'C') {
    p('  Cancelled.');
    return;
  }
  await withLock(ctx, p, async function () {
    const now = core.currentEmail(ctx);
    if (now !== cur) {
      p('  Claude Code is on ' + (now || 'no account') + ' now, so nothing was saved. Choose [a] again to save it.');
      return;
    }
    const r = core.addCurrent(ctx, ans === '' ? undefined : ans);
    p(
      r.refreshed
        ? "  ↻ '" + r.email + "' already saved as '" + r.name + "' — refreshed."
        : "  💾 saved '" + r.email + "' as '" + r.name + "'.",
    );
  });
}

// -> the lines that say how it ended: the keys mode clears the screen right after and shows them again.
async function menuRemove(ctx, rl, p) {
  const list = core.listProfiles(ctx);
  if (!list.length) {
    p('  Nothing to remove.');
    return;
  }
  list.forEach(function (e) {
    p('    [' + e.index + '] ' + (e.email || e.name) + '  (' + e.name + ')');
  });
  const raw = await ask(rl, '  Remove which?  (number, Enter=cancel): ');
  if (raw === null) {
    p('  Cancelled.');
    return;
  }
  const ans = raw.trim();
  if (ans === '') {
    p('  Cancelled.');
    return;
  }
  const name = core.resolveProfile(ctx, ans);
  if (!name) {
    p('  Invalid selection.');
    return;
  }
  const told = [];
  const say = function (s) {
    told.push(s);
    p(s);
  };
  const inUse = function () {
    const used = core.removalBlocker(ctx, name);
    if (used) say('  Nothing was removed: ' + used + ', or run: keyflip remove ' + name + ' --force');
    return !!used;
  };
  if (inUse()) return told;
  const em = profiles.email(ctx.configDir, name);
  // Asked before the lock is taken: no other keyflip should wait for a person's answer.
  const yes = await ask(rl, '  Delete account ' + name + (em ? ' (' + em + ')' : '') + '? ' + core.REMOVAL + ' [y/N] ');
  if (yes === null || !/^y(es)?$/i.test(yes.trim())) {
    say('  Cancelled.');
    return told;
  }
  const remove = async function () {
    // The yes was for the account that was there then, with nothing running on it.
    if (!profiles.exists(ctx.configDir, name) || profiles.email(ctx.configDir, name) !== em) {
      say("  '" + name + "' was changed meanwhile, so nothing was removed. Choose [d] again to delete it.");
      return;
    }
    if (inUse()) return;
    const gone = core.removeProfile(ctx, name);
    say('  🗑 removed: ' + name);
    if (gone.stays.length) say('  · still on this machine:');
    gone.stays.forEach((s) => say('    ' + s.path + '  (' + s.why + ')'));
  };
  try {
    await ownergate.guarded(ctx, () => withLock(ctx, say, remove)); // Touch ID is asked for without the lock too
  } catch (e) {
    if (!(e instanceof ownergate.OwnerRefused)) throw e;
    say('  ' + e.message);
  }
  return told;
}

// -------------------------------------------------------------------------
// threads screen (#42) — READ-ONLY on purpose
// -------------------------------------------------------------------------
// A thread is the one thing an account switch threatens: the same task, named, spread over two
// accounts' sessions. So the screen that shows it lives in the menu that performs the switch.
// It lists POINTERS (id, account, where the transcript is) and prints the CLI command that would
// change anything; it never reads a transcript body, never writes, and never spends quota.
function whenStamp(iso) {
  const s = String(iso || '');
  if (!s) return 'never';
  const ms = Date.parse(s);
  if (isNaN(ms)) return s.slice(0, 10);
  const diff = Date.now() - ms;
  if (diff < 90 * 1000) return 'just now';
  if (diff < 60 * 60 * 1000) return Math.round(diff / 60000) + 'm ago';
  if (diff < 36 * 60 * 60 * 1000) return Math.round(diff / 3600000) + 'h ago';
  if (diff < 7 * 24 * 3600 * 1000) return Math.round(diff / 86400000) + 'd ago';
  return s.slice(0, 10);
}

// One thread's members, each with what is true about it ON THIS MACHINE right now.
function threadDetail(ctx, row, p, style) {
  const dim = style.dim;
  let t;
  try {
    t = threads.read(ctx, row.slug);
  } catch (e) {
    p('  ⚠ ' + e.message);
    return;
  }
  if (!t) {
    p('  "' + row.slug + '" is gone — it was deleted while this screen was open.');
    return;
  }
  let exp;
  try {
    // index + assignments are computed once and passed in: N members must not each re-scan the store.
    exp = threads.expand(ctx, t, { index: threads.index(ctx), assigned: threads.assignments(ctx) });
  } catch (e) {
    p('  ⚠ could not resolve its members: ' + e.message);
    return;
  }
  p('');
  p('  ' + row.slug + (t.title && threads.slugify(t.title) !== row.slug ? '  — ' + t.title : ''));
  Object.keys(exp.accounts)
    .sort()
    .forEach(function (a) {
      p('    ' + (a === 'unassigned' ? '⚠ no account' : a) + ': ' + exp.accounts[a] + ' member(s)');
    });
  exp.rows.forEach(function (m) {
    const tag = m.kind === 'chat' ? 'chat' : 'sess';
    p(
      '    [' +
        tag +
        '] ' +
        String(m.id).slice(0, 8) +
        (m.account ? (m.provenance === 'inferred' ? '  ' + dim('(inferred)') + ' ' : '  ') : '  ⚠ unassigned') +
        (m.label ? clip(m.label, 48) : ''),
    );
    if (!m.resolved) {
      p('           ' + dim(m.reason || 'not reachable from here'));
      return;
    }
    p('           ' + dim(clip(m.cwd || m.project || '', 70) + (m.cwdGone ? '   (folder is gone)' : '')));
    p('           ' + dim(whenStamp(m.mtime) + ' · ' + resumeLine(m)));
  });
  // Only a SESSION pointer can be missing "here" — a cloud chat is server-side by nature and its own
  // reason line already says how to read it, so counting it as unresolved would be a false alarm.
  const gone = exp.rows.filter(function (m) {
    return m.kind === 'session' && !m.resolved;
  }).length;
  if (gone)
    p(
      '    ' +
        dim(
          gone +
            ' session pointer(s) resolve to nothing on this machine; the thread still names them, so a re-capture or a `threads add` fixes it',
        ),
    );
  p('');
  p(
    '  ' +
      dim(
        'merged read: keyflip threads show ' +
          row.slug +
          ' --timeline   ·   continue: keyflip threads open ' +
          row.slug,
      ),
  );
}

// "Finds the fragmentation instead of asking for it" — the CLI's rule: only a folder whose sessions are
// assigned to TWO OR MORE NAMED accounts is evidence of a switch. Reporting a thread is NOT done here:
// naming a task is the user's call, so this screen prints the command and stops.
function threadSuggest(ctx, p, style) {
  const dim = style.dim;
  let rows;
  try {
    rows = threads.candidates(ctx, {});
  } catch (e) {
    p('  ⚠ ' + e.message);
    return;
  }
  p('');
  if (!rows.length) {
    p('  ✓ Nothing looks fragmented: no project folder holds sessions assigned to two or more named accounts.');
    p(
      dim(
        '    (checked the newest 400; an UNASSIGNED session is not evidence of a switch — assign first:' +
          ' keyflip sessions assign <session-id> <account>,' +
          ' or guess from the switch log: keyflip sessions attribute)',
      ),
    );
    return;
  }
  rows.forEach(function (g) {
    p('  ' + clip(g.cwd || g.project, 70));
    p('    ' + g.accounts.join(' + ') + ' · ' + g.sessions + ' session(s), ' + g.unthreaded + ' not in any thread yet');
    p(
      '    ' +
        dim('keyflip threads create ' + g.suggestedSlug + ' --title "…"   then add its ' + g.open.length + ' id(s)'),
    );
  });
  p('');
  p('  ' + dim('This screen does not create threads — naming one is your call.'));
}

function clip(s, n) {
  const v = String(s == null ? '' : s)
    .replace(/\s+/g, ' ')
    .trim();
  return v.length > n ? v.slice(0, n - 1) + '…' : v;
}

// `expand()` hands back resumeCommand()'s {cwd, command, args}; the menu shows what the user would paste,
// so it renders it the way `keyflip threads show` does — the cd matters, a transcript resumes in its folder.
function resumeLine(m) {
  const r = m.resume || {};
  return 'cd ' + (r.cwd || m.cwd || '.') + ' && ' + r.command + ' ' + (r.args || []).join(' ');
}

async function menuThreads(ctx, rl, p, style) {
  const dim = style.dim;
  for (;;) {
    const rows = threads.summaries(ctx);
    const st = threads.stats(ctx);
    p('');
    p(
      '  ══ Threads ══  ' +
        st.threads +
        ' thread(s), ' +
        st.members +
        ' member(s): ' +
        st.sessions +
        ' session(s), ' +
        st.chats +
        ' cloud chat(s)',
    );
    if (!rows.length) {
      p('  None yet. A thread gives one task a single name across accounts, so switching does not');
      p('  fragment it into separate chats:');
      p('    keyflip threads create <slug> --title "…"');
      p('    keyflip threads add <slug> <session-id>');
      p('    keyflip threads suggest   ' + dim('finds work two or more accounts already touched'));
      p('');
      p('  ' + dim('[s] look for split work · Enter back to accounts'));
    } else {
      rows.forEach(function (r, i) {
        p(
          '  [' +
            (i + 1) +
            '] ' +
            r.slug +
            '  ' +
            r.members +
            ' member(s): ' +
            r.sessions +
            ' session(s)' +
            (r.chats ? ', ' + r.chats + ' chat(s)' : '') +
            '  ' +
            dim(whenStamp(r.updatedAt)),
        );
        if (r.title && threads.slugify(r.title) !== r.slug) p('        ' + dim('“' + clip(r.title, 72) + '”'));
        p(
          '        ' +
            dim(
              (r.accounts.length
                ? 'accounts: ' + r.accounts.join(', ') + (r.inferred ? '  (' + r.inferred + ' inferred)' : '')
                : 'no account attributed yet — keyflip sessions attribute guesses them') +
                (r.noAccount ? '  · ' + r.noAccount + ' member(s) unassigned' : ''),
            ),
        );
        if (r.corrupt) p('        ⚠ unreadable thread file: ' + clip(r.file, 60));
        else if (r.droppedMembers)
          p('        ⚠ ' + r.droppedMembers + ' invalid member(s) ignored in ' + clip(r.file, 60));
      });
      p('');
      if (st.spanning.length)
        p('  ✓ ' + st.spanning.length + ' thread(s) span more than one account: ' + st.spanning.slice(0, 6).join(', '));
      if (st.noAccount)
        p(
          '  ⚠ ' +
            st.noAccount +
            ' member(s) would resume as the CURRENT account (' +
            st.noAccountSlugs.slice(0, 6).join(', ') +
            ')  ' +
            dim('fix: keyflip sessions assign <session-id> <account>'),
        );
      if (st.corrupt && st.corrupt.length) p('  ⚠ unreadable thread file(s): ' + st.corrupt.join(', '));
      if (st.mirrorFiles)
        p(
          '  ' +
            dim(
              st.mirrorFiles +
                ' markdown mirror(s) for other agents · mirroring ' +
                (st.mirrorEnabled ? 'is on' : 'is off'),
            ),
        );
      p('');
      p('  ' + dim('[number] members · [s] look for split work · Enter back to accounts'));
    }
    const raw = await ask(rl, '  Threads: ');
    if (raw === null) return;
    const c = raw.trim();
    if (c === '' || c === 'q' || c === 'b' || c === 'back') return;
    if (c === 's' || c === 'S') {
      threadSuggest(ctx, p, style);
      continue;
    }
    if (/^[0-9]+$/.test(c)) {
      const r = rows[parseInt(c, 10) - 1];
      if (!r) {
        p('  Invalid choice.');
        continue;
      }
      threadDetail(ctx, r, p, style);
      continue;
    }
    p('  Invalid choice.');
  }
}

async function runMenuLine(ctx, io) {
  io = io || {};
  const out = io.out || process.stdout;
  const rl = readline.createInterface({ input: io.input || process.stdin, output: out, terminal: false });
  rl.on('close', function () {
    rl.__closed = true;
  });
  const p = function (s) {
    out.write((s == null ? '' : s) + '\n');
  };
  const style = stylesFor(out, ctx);
  let appActive = appOf(ctx);
  try {
    for (;;) {
      const cur = core.currentEmail(ctx);
      const list = core.listProfiles(ctx);
      p('════════════════════════════════════════════');
      p('        Keyflip (keyflip)');
      p('════════════════════════════════════════════');
      p(
        '  Claude Code: ' +
          (cur || 'not logged in') +
          (ctx.appDataDir ? '   ·   Desktop app: ' + appWords(ctx, appActive) : ''),
      );
      p('');
      if (!list.length) p('  No saved accounts yet — press [a] to save the current one.');
      else
        list.forEach(function (e) {
          const now = (e.active ? 'cli' : '') + (e.name === appActive.name ? (e.active ? '+app' : 'app') : '');
          p('  ' + (now ? '● ' : '  ') + '[' + e.index + '] ' + (e.email || e.name) + (now ? '   (' + now + ')' : ''));
        });
      p('');
      p('  [number] switch   [a] save current   [d] delete   [t] threads   [r] refresh   [q] quit');
      p('════════════════════════════════════════════');
      const raw = await ask(rl, '  Choose: ');
      if (raw === null) {
        break;
      }
      const c = raw.trim();
      if (c === '' || c === 'q' || c === 'Q') {
        p('');
        p('  Bye.');
        break;
      }
      if (c === 'a' || c === 'A') {
        await menuAdd(ctx, rl, p);
        appActive = appOf(ctx);
        continue;
      }
      if (c === 'd' || c === 'D') {
        await menuRemove(ctx, rl, p);
        continue;
      }
      if (c === 't' || c === 'T') {
        await menuThreads(ctx, rl, p, style);
        continue;
      }
      if (c === 'r' || c === 'R') {
        appActive = appOf(ctx);
        continue;
      }
      if (/^[0-9]+$/.test(c)) {
        const name = core.resolveProfile(ctx, c);
        if (!name) {
          p('  Invalid choice.');
          continue;
        }
        let did = false;
        try {
          const change = () => switchInteractive(ctx, name, p, rl);
          did = core.isActive(ctx, name) ? await stayOn(ctx, name, p, change) : await change();
        } catch (err) {
          p('  ❌ ' + (err && err.message ? err.message : err));
        }
        if (!did) {
          continue;
        }
        p('');
        p('  Done — you can close this window.');
        p('');
        break;
      }
      p('  Invalid choice.');
    }
  } finally {
    rl.close();
  }
}

// -------------------------------------------------------------------------
// keys mode (raw keypress) — used on a real TTY
// -------------------------------------------------------------------------
function runMenuKeys(ctx, io) {
  io = io || {};
  const input = io.input || process.stdin;
  const output = io.output || process.stdout;
  const write = function (s) {
    output.write(s);
  };

  readline.emitKeypressEvents(input);
  if (input.isTTY && input.setRawMode) {
    try {
      input.setRawMode(true);
    } catch (e) {
      /* ignore */
    }
  }
  if (input.resume) input.resume();

  let sel = firstNonActiveIndex(ctx);
  let appActive = appOf(ctx);

  return new Promise(function (resolve) {
    let finished = false;
    let cleanupConfirm = null; // set while a [y/N] prompt is pending
    function finish() {
      if (finished) return;
      finished = true;
      if (cleanupConfirm) {
        const c = cleanupConfirm;
        cleanupConfirm = null;
        c();
      }
      if (input.isTTY && input.setRawMode) {
        try {
          input.setRawMode(false);
        } catch (e) {
          /* ignore */
        }
      }
      if (input.pause) input.pause();
      input.removeListener('keypress', onKey);
      input.removeListener('end', finish);
      resolve();
    }
    input.once('end', finish); // stdin closed -> exit cleanly instead of hanging

    function render() {
      const list = core.listProfiles(ctx);
      const cur = core.currentEmail(ctx);
      if (sel > list.length - 1) sel = list.length ? list.length - 1 : 0;
      if (sel < 0) sel = 0;
      write('\x1b[2J\x1b[3J\x1b[H');
      write('════════════════════════════════════════════\n');
      write('        Keyflip (keyflip)\n');
      write('════════════════════════════════════════════\n');
      write(
        '  Claude Code: ' +
          (cur || 'not logged in') +
          (ctx.appDataDir ? '\n  Desktop app: ' + appWords(ctx, appActive) : '') +
          '\n\n',
      );
      if (!list.length) {
        write('  No saved accounts yet — press [a] to save the current one.\n');
      } else {
        list.forEach(function (e, i) {
          const now = (e.active ? 'cli' : '') + (e.name === appActive.name ? (e.active ? '+app' : 'app') : '');
          const label = ' [' + e.index + '] ' + (e.email || e.name) + (now ? '  ● ' + now : '');
          if (i === sel) write('\x1b[7m❯' + label + '\x1b[0m\n');
          else write('  ' + label + '\n');
        });
      }
      write('\n  ↑/↓ move · Enter switch · [a] add · [d] delete · [t] threads · [r] refresh · [q] quit\n');
    }

    function askYesNoKey(question) {
      return new Promise(function (res) {
        write('\n' + question);
        function h(str, key) {
          input.removeListener('keypress', h);
          cleanupConfirm = null;
          write('\n');
          res(/^y/i.test(str || '') || (key && key.name === 'y'));
        }
        cleanupConfirm = function () {
          input.removeListener('keypress', h);
          res(false);
        }; // on stdin close
        input.on('keypress', h);
      });
    }

    async function switchSel() {
      const list = core.listProfiles(ctx);
      if (!list.length) return;
      const e = list[sel];
      input.removeListener('keypress', onKey);
      let ok = false;
      const said = [];
      const p = function (m) {
        said.push(m);
        write(m + '\n');
      };
      try {
        const change = () => switchAccount(ctx, e.name, p, askYesNoKey);
        ok = e.active ? await stayOn(ctx, e.name, p, change) : await change();
      } catch (err) {
        p('  ❌ ' + (err && err.message ? err.message : err));
      }
      if (ok) {
        write('\n  Done — you can close this window.\n');
        finish();
      } else if (!finished) {
        input.on('keypress', onKey);
        render();
        write('\n' + said.join('\n') + '\n'); // render() cleared the screen, and with it why nothing was switched
      }
    }

    async function lineAction(fn) {
      input.removeListener('keypress', onKey);
      if (input.isTTY && input.setRawMode) {
        try {
          input.setRawMode(false);
        } catch (e) {
          /* ignore */
        }
      }
      const rl = readline.createInterface({ input: input, output: output });
      const p = function (s) {
        write((s == null ? '' : s) + '\n');
      };
      const style = stylesFor(output, ctx);
      let told = null;
      try {
        told = await fn(ctx, rl, p, style);
      } catch (err) {
        told = ['  ❌ ' + (err && err.message ? err.message : err)];
        p(told[0]);
      } finally {
        rl.close();
      }
      if (finished) return; // stdin closed during the sub-prompt
      if (input.isTTY && input.setRawMode) {
        try {
          input.setRawMode(true);
        } catch (e) {
          /* ignore */
        }
      }
      if (input.resume) input.resume();
      input.on('keypress', onKey);
      render();
      if (told && told.length) write('\n' + told.join('\n') + '\n'); // render() cleared the screen
    }

    async function onKey(str, key) {
      key = key || {};
      // Exit: q, Esc, Ctrl-C, Ctrl-D (terminal EOF).
      if (key.name === 'q' || key.name === 'escape' || (key.ctrl && (key.name === 'c' || key.name === 'd'))) {
        write('\n  Bye.\n');
        finish();
        return;
      }
      if (key.ctrl || key.meta) return; // ignore all other Ctrl-/Alt- chords (Ctrl-A, Ctrl-K, ...)
      if (key.name === 'up' || key.name === 'k') {
        sel -= 1;
        render();
        return;
      }
      if (key.name === 'down' || key.name === 'j') {
        sel += 1;
        render();
        return;
      }
      if (key.name === 'r') {
        appActive = appOf(ctx);
        render();
        return;
      }
      if (key.name === 'return') {
        await switchSel();
        return;
      } // CR only, not Ctrl-J/LF
      if (str && /^[0-9]$/.test(str)) {
        const list = core.listProfiles(ctx);
        const i = parseInt(str, 10);
        if (i >= 1 && i <= list.length) {
          sel = i - 1;
          await switchSel();
        }
        return;
      }
      if (key.name === 'a') {
        await lineAction(menuAdd);
        return;
      }
      if (key.name === 'd') {
        await lineAction(menuRemove);
        return;
      }
      if (key.name === 't') {
        await lineAction(menuThreads);
        return;
      }
    }

    input.on('keypress', onKey);
    render();
  });
}

function runMenu(ctx, io) {
  if (io && io.input) return runMenuLine(ctx, io);
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') return runMenuKeys(ctx);
  return runMenuLine(ctx, io);
}

export { runMenu, runMenuLine, runMenuKeys, firstNonActiveIndex };
