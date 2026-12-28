# Automated Claude Desktop Account Switch

`keyflip` can optionally coordinate Claude Desktop account switches through a journaled state machine (`src/kfagent/desktopflow.js`) instead of waiting indefinitely for an idle window.

> **Status:** The pre-restart warning hook, journaled orchestrator, UI guard, abort/rollback path, and `--dry-run` rehearsal are covered by automated unit and CLI tests with fakes. Live end-to-end session resume remains **unproven** until Rehearsals A–C complete in a live window.

## Configuration & Opt-In

A switch of the **desktop app itself** always runs through the journaled flow below, whatever `desktop.agent` says: `keyflip <account> --only app`, `keyflip_switch` with `surface: "app"`, and the request autoswitch records when the app's own account passes `autoswitch.appThreshold`. The flag only governs the older case, a restart that merely follows a CLI switch:

- `desktop.agent` (`false` default) — route follow-the-CLI restarts through the 9-step journaled flow too.
- `autoswitch.appThreshold` (`95` default) — utilization % at which autoswitch moves the desktop app. Independent of `autoswitch.threshold`, which only governs the CLI account: the two surfaces are read separately, because Code-tab sessions in the app bill the account the app is signed into.
- `desktop.autoRestart` (`true` default) — allow `keyflip` to quit and reopen Claude Desktop when switching accounts.
- `desktop.turnWaitSeconds` (`600` default) — bounded wait at `turn_edge` while Desktop-hosted sessions are busy before proceeding to quit.
- `desktop.exhaustedGraceMinutes` (`3` default, `0`–`60`) — when the app's account is at 100% used (it cannot call the model at all), busy sessions defer the restart only this long; after it the restart proceeds. Below 100% the busy deferral stays unbounded as before.
- `desktop.forceAfterSeconds` (`0` default, off) — for background switches: how long a working session is waited for before the notification that it will be cut; see [An agent whose turn hangs](#an-agent-whose-turn-hangs---force-after). With it on, a restart that follows a CLI switch also goes through the journaled flow.
- `desktop.resumeAfterSwitch` (`true` default) — record the Desktop session ids a restart interrupted, so the Desktop scheduled task can offer to resume them (see [Desktop resume after an exhausted-account restart](#desktop-resume-after-an-exhausted-account-restart)).
- `desktop.resumeAtLimit` (`false` default, off) — also put the open sessions that stand at a usage limit into that record, so that they go on with the new account. It does nothing while `desktop.resumeAfterSwitch` is off; keyflip says so when you set either of them.
- `desktop.switchWithoutKeychain` (`false` default, off; macOS) — let background switches go on without the Keychain key; see [Background switches without the Keychain](#background-switches-without-the-keychain).
- `desktop.ignoreBusyTaskNames` (`['keyflip-desktop-resume']` default) — session names that never count as busy Desktop work. Used as a fallback when a scheduled-task run cannot be told apart by its session record.
- `desktop.minSwitchIntervalHours` (`12` default) — cooldown window after a completed switch or a `stopped` mismatch. A 100%-used app account does not wait for this interval when another account has room: the request is recorded with `exhausted: interval overridden`; below 100% the interval applies unchanged.

Enable the orchestrator with:

```sh
keyflip config set desktop.agent true
```

## What a desktop switch does when it is asked for by hand

`keyflip <account> --only app [--restart]` records a pending switch (`source: desktop-manual`, never retargeted to the CLI account), then runs the flow until it ends or `desktop.turnWaitSeconds` (+ 2 min) is used up. It ignores the minimum switch interval (an explicit request is not an oscillation) and `desktop.autoRestart` (that setting is for restarts nobody asked for). If Claude is running, it asks first unless `--restart` is given. A switch that cannot finish says why, leaves the request pending and the login files untouched; see `keyflip agent status`.

### An agent whose turn hangs (`--force-after`)

`keyflip <account> --force-after[=<seconds>]` (with or without `--only app`) closes Claude like `--restart`, but waits for working sessions only this long (60 s by default). It takes the place of `desktop.turnWaitSeconds` and `desktop.exhaustedGraceMinutes`.

A session works while it runs a turn (`busy`) and while it asks its person something in the middle of one (`waiting`).

1. After that time it names the sessions, with the time each last wrote its transcript, and asks `Cut it and switch? Type y or n`. Only a key pressed after the question is on the screen counts, and an empty line is no answer. If they finish meanwhile, the switch goes on and nothing is cut.
2. **Yes, or no answer within 60 s:** each working session gets an interrupt (5 s), then an end signal (5 s), then a kill. Only the process that wrote the session file is signalled (its start time is compared), and never one that started this keyflip. The ids of the cut sessions go into the resume record at once, with the account the app is still on; the new account is written there after the switch.
3. **No:** nothing is cut; the switch comes when the sessions are done. The answer belongs to the target account and holds until the switch is over (done, failed or given up): for sessions that begin later, for any other switch to that account meanwhile (another terminal, `--only app`, the menu), and when the terminal is closed and the background service goes on with it. A background switch that is tried again after a failed quit asks again. Until then every other command that can end a session (`consolidate`, `logout --desktop`, `logout --close`, `reset --logout`, `chat --flush`, `handover --close-old`, `instance kill`, `instance launch` when it closes another copy) closes nothing while a session of the desktop app works; `logout` then signs out of nothing, and `reset --logout` resets nothing at all. `keyflip agent abort` takes the "no" back; a switch that still waits asks again. A "no" that comes when the cut has begun is too late, is reported so and is not kept.
4. **No terminal** (stdin or stderr is none): a notification comes instead of the question and the same minute runs. `keyflip agent wait` is the "no", as long as the question stands. A notification that no channel took is no question, and nothing is cut: in the background `keyflip agent status` says why. On a command line the notice is also printed, and that is enough when its output is a terminal; in a log or a pipe it is not. The question is then tried once more after a minute, and if that reaches nobody either, the command ends with an error and changes nothing (with `--only app` it waits as long as any other such switch and stays pending). To have a channel: `keyflip notify`.

The answer counts only for the turns that the question named (session, process with its start time, place in the transcript) and for the process that asked. The sessions are read again right before the signals: another session, or a new turn of the same one, starts the question over with its own full minute. The question is in `<configDir>/agent/cut/<switch>.json`, the "no" beside it in `<switch>.no`; an answer is written there in the moment it is read.

If the switch has to be taken back (the app landed on the wrong account, `--rollback-on-fail`), a session that began after Claude was opened again was not asked about: the app is then left where it is, and the message says so.

`desktop.forceAfterSeconds` never applies to a switch started on a command line, nor shortens the time given there, also when that command ended before the switch began and the service carries it out. A question of the service does not stand for one of a command line that joins the same switch, also when both are notifications. While that keyflip runs, the background service leaves its switch alone; when its terminal is gone, the service goes on with the same time.

With `--instance` there is no question: if a session is still working, the switch stops and changes nothing.

A job in a critical section (`keyflip run`) is not cut by this; the switch gate still waits for it. Without the flag, and with `desktop.forceAfterSeconds` at 0, nobody is asked; the turn edge waits for a session that asks its person something as it does for a busy one. On Windows no signal is sent; the quit ends the sessions.

The login the switch replaces is saved into its own profile first, so its account must be confirmed by a full read of the app's token:

| Read of the current login | Started by hand (`--only app`) | Background (autoswitch, a recorded `keyflip_switch`) |
| --- | --- | --- |
| full | saved, then switched | saved, then switched |
| partial, Keychain key not read | asks for the key; with it saved, then switched; without it not switched, the reason is printed | no dialog, not switched; the reason goes to a notification, the log and the ledger (but see [without the Keychain](#background-switches-without-the-keychain)) |
| partial for another reason | not switched, the reason is printed | not switched, the reason is shown as above |
| full, but it fits several saved accounts of one organization | not switched, the reason is printed | not switched, the reason is shown as above |

This is checked before Claude is closed and again at the swap. A refused request is dropped. A signed-out app has no login to save and is switched as usual, with one exception: without the Keychain key the background agent does not restart an open app, because it could not check the result. The same goes for a flow that a closed terminal left waiting (journal result `not-checked`); a flow that already quit Claude is finished.

Without the key the app's own quota cannot be followed either. The autoswitch service then says so once a day in a notification (`desktop-unchecked`) and in its log on every pass, if there are at least two saved desktop logins.

### Background switches without the Keychain

macOS keeps the key to the app's token under the Keychain item `Claude Safe Storage`. keyflip never asks for it in the background, and allowing the item for good is not the way: "Always Allow" gives it to `/usr/bin/security`, that is, to every program of the user. With `desktop.switchWithoutKeychain` on, a background switch goes by what it can read without the key, and only when every sign names the same saved account:

1. the app's session cookie was made at the very moment of exactly one saved sign-in (only its time is read);
2. the last line about an account in the app's log (`~/Library/Logs/Claude/main.log`) names that account and its organization, and is not older than the sign-in (it is after the clock was set back);
3. the newest entry of the app's own list of organizations is that organization. A list that is missing, has no date or cannot be read is a missing sign;
4. the app's token is not the saved one of another account;
5. the log names no other account since keyflip last put a login into the app, or a sign-in to this account came after that, or the app's token is the saved one of this account. keyflip notes each such switch in `<configDir>/app/.last-put`, by the last line the log had then (a hash of it), not by the time. When the log holds neither that line nor a sign-in to this account any more (the app cuts its log), or keyflip has not switched the app yet, only the token can tell. A switch or a sign-in by hand makes it certain again.

If one of them is missing or says something else, keyflip says that it could not tell which account the app is on, and why. Claude is not closed and nothing is saved. All of it is read again when Claude is closed, right before its login is saved: a sign-in that came to disk only then ends the switch, and Claude is opened again as it was. After the switch the same signs have to name the new account (its log is waited for up to a minute); otherwise the result is `unverified`, never `completed`.

Saving and writing a login need no key: the app's files are copied as they are, still encrypted.

Such a switch never cuts a session. It waits without a time limit until no session works, `desktop.exhaustedGraceMinutes` and `desktop.turnWaitSeconds` included, and says so once. A chat or an agent-mode task that wrote within `desktop.idleQuietSeconds` counts as work. `desktop.forceAfterSeconds`, when you set it, still asks and cuts as described above. A switch that you start yourself asks for the key as before.

A switch that was cut off after the new login was put in place (the computer went down) is finished by the next pass: the app holds exactly the saved login of the target then.

What this rests on is the wording of the app's log. An app version that writes other lines ends in "could not tell", not in a wrong name. Tested with made-up sign-ins and a stand-in app; not yet in a live window.

"Already on this account" is only said of a login that was read. `keyflip <account>` with the CLI already there and an app it could not read leaves the app alone, says so and exits 1.

`keyflip_switch` (MCP) decides *already active* **per surface**: the CLI being on the account no longer hides a desktop app that is on another one. With `surface: "app"` (or `all` when the app is known to be elsewhere) it records the pending switch; it never closes the app from inside the call, because the agent that calls it may be running inside Desktop. When the app is there already, nothing is recorded and `desktopApp` in the answer says so; "already on this account" holds the app there only when a person asks at a terminal or in the menu.

Not routed through the agent: the all-surfaces switch (`keyflip <account>` with the CLI also moving) and `--instance`. They use the same quit as below, but not the journal.

### An automatic switch that waited is measured again

An automatic switch can wait for hours until no session works. When it is asked for longer than five minutes ago, keyflip reads the quota of both accounts again right before Claude is closed, or before the login of a closed app is written. This holds for the requests of the autoswitch service, of keyflip's own agent (`mcp.accountSwitch`) and for the restart that follows the CLI, never for a switch a person asked for.

- The target is at or over `autoswitch.appThreshold`, or fuller than the account the app is on: the switch is dropped (journal result `not-needed`) and you are told why. A switch to the account that resets soonest may go to a fuller one, as before.
- The app's own quota asked for the switch and its account has room again: dropped too.
- One of the readings cannot be had: the switch goes on waiting, until `desktop.pendingMaxHours`.

A dropped switch is no failed one: no pause follows, and the next request is made when it is needed.

## Nine-Step Journaled Flow

Each switch creates a mode `0600` journal under `<configDir>/agent/desktop/<id>.json` and advances step-by-step:

1. `prepare` — verify the target profile has a saved Desktop login, record the previous profile/org for rollback, snapshot active session pointers, and consolidate Desktop session indexes (`appsessions.consolidate`) while preparing.
2. `notice` — check whether the Claude Code `desktop-notice` hook is installed. If not installed, record `skipped: hook not installed` and continue normally.
3. `turn_edge` — poll Desktop-hosted sessions at `~/.claude/sessions/<pid>.json`. While busy sessions remain and `elapsed < desktop.turnWaitSeconds`, defer (`status: waiting`); once idle or past the deadline, proceed. When the request is for an account at 100% used (busy sessions cannot run a turn anyway), the wait is capped at `desktop.exhaustedGraceMinutes` from the first deferral (`waiting` names the grace), then the flow proceeds to `quit` even with busy sessions; the critical-section gate below still holds it. The service logs the grace start and expiry once and repeats an unchanged deferral reason at most every 10 minutes. When the flow proceeds, it stores the working sessions' `hostSessionId` values (`local_<uuid>`, the id Desktop's own session messages accept — not the file's `sessionId`) on the journal's `turn_edge` step; a working session with no `hostSessionId` is counted in `busySkipped` instead. A session that is a scheduled-task run (`scheduledTaskId` in its `claude-code-sessions` copy) and did not continue as normal work (`scheduledRunContinued: true`) is not working work and does not count; `desktop.ignoreBusyTaskNames` matches the session `name` only when that record is unavailable.
4. `quit` — quit the main Claude Desktop executable (never helper/clone instances) with `platform.quitClaude`; see [Quitting the app](#quitting-the-app-macos) for what it presses and what it refuses. If that does not close the app and a UI driver is available, the guarded driver (`src/kfagent/ui.js`) inspects the dialog via rule `K4` (`safe-confirm` only on known quit buttons).
5. `swap` — confirm Desktop is closed, then apply the target profile credentials (`appauth.applyFromProfile`).
6. `open` — relaunch Claude Desktop and wait for the main process to appear.
7. `verify` — re-read the active Desktop org/profile (`appauth.detectActiveOrg`). If it matches an unexpected org or stale previous org, automatically roll back (`quit -> apply previous while closed -> open -> verify`) and close the journal as `rolled-back` (or `stopped` if rollback fails). When the account cannot be told, or is another one, and a second switch is at work or put a login into the app meanwhile, this flow waits for it or ends as `stopped` without a message: the later switch gives the answer. If a sign-in challenge or secure field appears (`K4`), pause with `needs-person`.
8. `resume` — locate saved sessions in the reopened Desktop UI and prompt them to continue (see below).
9. `close` — mark the journal `closed` with result `completed`.

### Inspecting & Aborting an Open Flow

- `keyflip agent status [--json]` — print whether a flow journal is open (`open: false` when idle, or `step`, `stepStatus`, `target`, `ageSeconds` when open), the **wait reason** (`waiting: ...`, e.g. busy sessions at the turn edge), the **last error** (the failed step of the open flow, or how the last closed flow ended when it did not complete) where the copy of a replaced login is that no saved account has (`asides`), and the pending request(s). Every step of a flow also writes one line to the keyflip log (`keyflip log --grep "desktop agent"`).
- `keyflip agent wait` — the "no" to a switch that asks whether to cut working sessions: it waits until they are done. Prints a notice when nothing asks.
- `keyflip agent abort` — if an open flow has reached or passed `swap`, restore the previous Desktop login using the orchestrator's rollback path (`desktopflow.rollbackToPrevious`) while Desktop is closed, reopen Desktop, and close the journal as `aborted`. The login the app had is kept first; when it belongs to no saved account the command says where its copy is (`asides` in `--json`). When the account before the switch is not known, nothing is put back, and the answer says so. An account you chose after the flow began stays: the flow is closed and nothing is restored. While a session is in the middle of a turn nothing is closed and the flow stays open; `--yes` closes Claude anyway, but not against a "no" that still stands. When no flow is open, prints a notice and exits `0`. Either way it takes back a "no" to cutting working sessions that still stands (`takenBack` in `--json`); an abort that fails leaves it.

## Quitting the app (macOS)

`tell application "Claude" to quit` is only a request. With Code sessions running, Claude asks for confirmation (a sheet on its window, or a small dialog) and nothing closes until someone answers. `platform.quitClaude` therefore:

1. asks the main app's own process to quit, without waiting for its reply (while the confirmation is up the quit is not answered), and returns `closed` if the app goes away by itself (no permission is needed in that case);
2. after a short grace period, has the dialogs on the screen read by `Keyflip.app` (the Accessibility API, read-only);
3. has a button pressed **only** when the dialog belongs to Claude's own process (one of the asked process ids **and** bundle id `com.anthropic.claudefordesktop`), is a sheet or a dialog, has no text field, and offers a button whose whole title is in the list below (case-insensitive). `Keyflip.app` checks all of this again before it presses;
4. waits up to 20 s in total, then gives up with a clear result and no state change.

Result (an object, never a boolean): `closed`, `needs-accessibility`, `foreign-dialog`, `timeout` (or `unsupported` on Linux). Titles pressed: Quit, Quit Anyway, Quit Claude, Çık, Yine de Çık, Claude'dan Çık, Kapat, Yine de Kapat, Beenden, Trotzdem beenden, Quitter, Quitter quand même, Salir, Salir de todos modos, Esci, Esci comunque, Sair, Sair mesmo assim, Afsluiten, Toch afsluiten, Выйти, Всё равно выйти, 終了, 強制終了, 종료, 退出, 仍然退出, 結束, 仍要結束. `Cancel`, `Wait for Claude`, `Delete…` and anything not on the list are never pressed. The sheet Claude shows while Code sessions run ("Claude is still working … Quit anyway / Wait for Claude / Cancel") is answered with `Quit anyway`: the running Code sessions and their background commands are stopped, which is the point of the switch.

Limits, stated plainly:

- **Accessibility permission, for `Keyflip.app` only.** Build the app once (`bash scripts/build-keyflip-app.sh`), then switch **Keyflip** on under *System Settings > Privacy & Security > Accessibility*. `open -n ~/Applications/Keyflip.app --args --claude-access --ask` puts it on that list. Your terminal and node need no such permission; if you gave it to them for keyflip, switch it off. The app keeps the permission after a rebuild (see [NOTIFY-APP.md](NOTIFY-APP.md)). Without it the result is `needs-accessibility` after about 5 s and the message says exactly that; the app stays open and nothing is written.
- **Without `Keyflip.app`**, or with one built by an older version, keyflip only sends the quit (macOS may ask for *Automation* once) and leaves the confirmation to you for the whole wait. The message names the build command.
- **Every press is recorded**: window, button, what macOS answered (AXError) and whether Claude was gone within a second, in `keyflip log` and as `desktop.quit-press` in `keyflip ledger`.
- **Another app's dialog is never touched.** If Claude stays open and a dialog of a different process is on screen, the result is `foreign-dialog` and the message names that app.
- **Button titles are localized by macOS and by Claude.** A language not in the list is not pressed (result `timeout`, naming the buttons it saw); answer the dialog by hand and re-run.
- **A failed quit ends that attempt.** In the desktop agent a quit that fails closes the flow as `quit-failed` (nothing was swapped), records the quit method, exit code/result, dialog inspection and K4 decision, and busy session count in the log, and sends at most one owner notice per target per 60-minute episode (asking the owner to quit Desktop with Cmd+Q). A manual switch (`--only app`, `surface=app`) reports the failure and drops its request; an automatic one stays pending and is tried again no sooner than 30 minutes later, as a fresh flow that sends the notice and waits at the turn edge again, so sessions that became busy in the meantime are respected. In a switch of both surfaces (`keyflip <account> --restart`, the menu) a failed quit stops before the CLI credential moves.
- **One last look before every quit and every write.** Under the lock, right before Claude is closed or its login is written, `src/desktopguard.js` reads again whether you chose another account, whether Claude runs and which sessions are in a turn (working or waiting for your answer). A newer choice stops the switch, a new turn sends it back to the turn edge, and the reason is shown. A way back after a failed switch waits for a turn too, at most `desktop.turnWaitSeconds`. `keyflip logout --desktop`, `keyflip reset --logout` and `handover --close-old` look here before they end or delete anything. `test/desktop-guard.test.js` fails on a quit, a write or a signal in `src` that skips this. `--force-after` asks here again after its wait, before it sends a signal. `keyflip instance launch` and `instance kill` close the clones you name also in the middle of a turn, but under the lock, and not against a "no" (see [`--force-after`](#an-agent-whose-turn-hangs---force-after)).
- **Nobody waits for your answer.** No lock is held while a question is open or a switch waits for a job or a quiet moment, also with `--force-after`. After a yes the command takes the lock and reads everything again; when what it showed has changed, it asks again. `keyflip fleet push` asks once per command of its inbox: what is decided is shown and out of the inbox before the next question, a "no" too, and the rest follows.
- **One flow at a time.** `keyflip <account> --only app` refuses while another desktop switch (to a different account) is open; let it finish or run `keyflip agent abort`.
- **Two Claude processes.** When a clone runs next to the main app (see handover), only the main app's process ids are asked to quit and only their dialogs count.
- The dialog layout is Electron's; if a Claude update changes how the confirmation is built (for example a web-rendered modal inside the window), the Accessibility API may not show it as a dialog and the result is `timeout`. This is tested with real macOS windows of a stand-in app, not against every Claude release. Windows keeps `taskkill`; Linux has no managed app.

## Handover: a second window instead of a restart (`keyflip handover`)

```sh
keyflip handover <account> [--close-old] [--wait <seconds>]
```

Opens the account's keyflip clone of Claude (`~/.keyflip-instances/claude/<account>`, created on first use) with `open -n -a <clone> --env CLAUDE_CONFIG_DIR=… --args --user-data-dir=…`, **without closing the main app**. A clone that is already signed in needs no login step and no deep link; an unsigned one first gets the account's saved desktop login written into its own data directory while it is closed (never the main app's).

What moves: new chats, Cowork tasks and Code sessions started in the new window use the target account. What does not: Code sessions already running in the main app and scheduled tasks live in the main app's data directory, so they keep running there, on the old account, and the scheduled tasks only fire while the main app is open. Old conversations are not copied. The command prints both lists.

Closing the old app is opt-in. With `--close-old`, keyflip waits (up to `--wait`, default `desktop.turnWaitSeconds`) until the main app is idle by the same detector the restart flow uses, then quits it by bundle path and pids; a busy app is left open and the command says so. Closing it stops the scheduled tasks.

Limits: macOS only; needs `/Applications/Claude.app`; two windows means a `claude://` link opens in whichever one macOS picks (the command warns when another keyflip window is open); a clone's login is a copy, so a claude.ai cookie older than about 28 days needs one fresh sign-in (`keyflip add <account> --app`).

## Pre-Restart Warning Hook (`desktopnotice`)

When a flow journal is open, running Claude Code sessions can be warned once before Desktop restarts:

```sh
keyflip hook install --desktop-notice
```

- Adds marker-tagged (`keyflip-desktop-notice`) entries to `PostToolUse` and `UserPromptSubmit` in `~/.claude/settings.json` (`ctx.claudeSettingsPath`).
- Creates a timestamped backup under `<configDir>/backups/`, writes atomically, and refuses untouched if `settings.json` contains invalid JSON.
- `keyflip hook uninstall --desktop-notice` removes only `keyflip-desktop-notice` entries and leaves all other user settings and hooks intact.
- `keyflip hook desktop-notice`:
  - Checks `kfagent/journal.listOpen(ctx)` first. When no flow is open, exits `0` with no stdout and no extra file reads.
  - When a flow is open, computes remaining minutes `N` from `desktop.turnWaitSeconds` and emits JSON `additionalContext` (`"Desktop will restart in N min; commit and push your work branch."`) once per Claude session, tracked by a mode `0600` marker under `<configDir>/agent/notice/`.

## Post-Restart Session Resume (`desktopresume`)

`src/desktopresume.js` implements the `resume` seam of `desktopflow.runTick`:

1. **Sanitized pre-quit snapshot (`snapshotSessions`)** — reads local Desktop session indexes (`claude-code-sessions` and `local-agent-mode-sessions`, excluding archived/tombstoned items) and retains **only** four sanitized fields via `journal.sanitizeSession`: `sessionId`, `cliSessionId`, `title`, `cwd`. No transcript text, messages, emails, tokens, or raw home paths are stored.
2. **Closed-app index consolidation (`consolidateForTarget`)** — runs `appsessions.consolidate` only when Desktop is closed.
3. **Guarded UI resume (`resumeSessions`)** — for each saved session, finds its row by title in `ui.snapshot`, clicks it via `ui.click`, locates a non-secure prompt input, and types the fixed-table key `resume_prompt` (`"Continue where you left off."`) via `ui.typeFixed`.
4. **Busy polling** — polls the session status record up to 2 minutes (`120000 ms`). If no `busy` signal exists (`unknown`), records the session as `unverified` rather than fabricating `busy`.
5. **Fallbacks & single notification** — if a session cannot be opened in the UI:
   - `claude://` deep-link fallback is **off by default** (`allowDeepLink: false`) until measured in live rehearsal.
   - Records a `claude --resume <cliSessionId>` headless fallback suggestion when `cliSessionId` is present.
   - Emits **one** consolidated notification naming every unopenable session title.

## Desktop resume after an exhausted-account restart

A restart for a 100%-used account is allowed to cut through busy sessions after the short grace. Their work is not lost: when the flow knows the restart went ahead, it writes `<configDir>/desktop-resume.json` (mode `0600`, atomic) with the interrupted `hostSessionId`s, the previous and new account, the time and a `skipped` count for working sessions that had no `hostSessionId`. A deferral, a failed quit, `desktop.resumeAfterSwitch=false`, or a list with no ids writes nothing.

- The record is a live union: a second restart within 24 h keeps the first restart's ids that were not acked yet instead of replacing them.
- `keyflip desktop resume-pending [--json] [--ack <id>...]` reports the pending ids; `--ack` removes the ids the task delivered (all acked → the file is removed). It reports `switching: true` while a Desktop switch is still open, `error` (exit `1`) when an ack cannot be written, and a damaged record (unreadable, bad shape, or any read error other than a missing file) as an error with exit `1`.
- With `desktop.resumeAtLimit` on, the record also takes the open sessions that nobody cut but that stand at a usage limit: a Code-tab session keeps the login it was started with and goes on only when it gets a message. Taken is a session whose last turn ended with the limit message within the last 24 h, that no person has written to since, and only when the app is known to be on the new account. A switch that failed, or after which nobody could see that the app kept its sign-in, writes none of them. keyflip does not send that message: without the scheduled task they stay where they are, and keyflip says so when the setting is switched on and after such a switch (see [desktop-resume-task.md](desktop-resume-task.md)).
- keyflip never sends a session message, runs `claude -p`, or wakes a session on this path. A Claude Desktop scheduled task does the sending; see [desktop-resume-task.md](desktop-resume-task.md).
- An id stays in the record only while its conversation still waits: one that went on since it was recorded, or that a person stopped or wrote to, is not reported any more and is taken out at the next switch.
- Ids older than 24 h are dropped on read. The task ignores its own scheduled runs through the `scheduledTaskId` record (or the `keyflip-desktop-resume` name fallback), so it cannot count itself as busy.

## Hard Safety Boundary (`src/kfagent/guard.js`)

Before any UI click or text entry, `guard.checkScreen` and `guard.checkAction` enforce an unbypassable boundary (`outcome: 'needs-person'`):

- Any `AXSecureTextField`, `secure: true`, or password field is refused.
- Challenge URLs (`/challenge`, `accounts.google.*/pwd`, `totp`, `challenge`) and challenge prompts (`"Verify it's you"`, 2-step, passkey, verification code) are refused.
- Account-creation buttons (`Create account`, `Sign up`, `Hesap oluştur`) are refused.
- `ui.typeFixed` accepts only keys from `guard.FIXED_TEXTS` and writes via `--stdin` (arbitrary strings and prototype keys are rejected).
- Shadow/optional decision models (`agent.decisionModel`) can never override a `K4` hard boundary.

### Shadow Decision Model & A/B Replay (`keyflip agent ab`)

When `agent.decisionModel` is set, `src/kfagent/judge.js` routes `K1`–`K4` judgment calls through the local gateway (`agent.endpoint`, with the key of `agent.provider` when that profile is at the same address) or, when `agent.decisionProvider` names a provider profile, through that profile's address and key (timeout `agent.decisionTimeoutMs` defaulting to `2000` ms): non-ollaya models (such as `qwen2.5:0.5b`) use `/v1/chat/completions` with a strict JSON-schema enum, while `laya*` and `clef*` models use `/v1/systemone`. Only masked counts, percentages, enum flags, and account aliases are sent, any timeout/error/off-enum response falls back cleanly to the deterministic rule, and `desktopflow.runTick` records each call, with the profile that paid (`provider`) and why there was no answer (`reason`), to mode `0600` `<configDir>/agent/shadow.jsonl` while `agent.shadow` (`true` default) keeps the rule authoritative. To compare rule (`A`), `qwen2.5:0.5b` (`B`), `laya:multilingual` (`C`), and `clef` (`D`) offline or against a local gateway, run `keyflip agent ab --log <file> --arms A,B,C,D [--json]` (`src/kfagent/replay.js`), which masks account labels to `acct-N`, injects 20 synthetic `K3` anomalies, logs mismatches for owner labelling under `<configDir>/agent/ab-mismatches.jsonl` (skipping `K4` unless `--k4 <file>` is supplied), and enforces that no arm leaves shadow automatically without owner labels favouring it alongside `>= 95%` agreement and `<= 2000 ms` p95 latency (ties go to `B`).

## Rehearsal Plan (`keyflip agent rehearse`)

Preview the rehearsal plan without writing files or touching Desktop, Keychain, or the network:

```sh
keyflip agent rehearse --to <target-account> --dry-run
```

In a scheduled live maintenance window, run:

```sh
keyflip agent rehearse --to <target-account>
```

The live rehearsal covers three checks and writes a sanitized report to `<configDir>/agent/rehearsal-<YYYY-MM-DD>.json` (mode `0600`):

- **Rehearsal A (End-to-End Switch & Timing):** Runs the 9-step flow to `<target-account>` and records per-step durations from journal timestamps. The login it replaces is saved to its account, or copied aside when nobody can name it; the command says where (`asides` in `--json`). It never asks for the Keychain.
- **Rehearsal B (Warning & Session Resume):** Verifies that running sessions receive the `desktop-notice` warning once, quit at turn-edge/deadline, and either resume cleanly or emit one consolidated fallback notification.
- **Rehearsal C (Guard & Abort):** Confirms hard-boundary stops (`needs-person`) and that `keyflip agent abort` restores the prior login if aborted at or after `swap`.
- **Hypothesis 2 (+5 min / +30 min CLI Check):** Reads `identity.liveSync` before the switch and again at `+5 min` and `+30 min` to confirm that switching Desktop does not unexpectedly alter the active CLI login. The lock is held for the flow only, not for these 30 minutes; when the flow was put off, there is nothing to check and the command ends at once with the reason.
