# Autoswitch Service Operations & Log Format

## Service Log Format (`autoswitch-keyflip.log`)

Every line written by the autoswitch service (`~/Library/Logs/autoswitch-keyflip.log` on macOS, `~/.cache/keyflip/autoswitch.log` on Linux) starts with an ISO 8601 local timestamp with numeric UTC offset:

```text
[2026-12-16T02:30:05+03:00] user@example.com: 42% used — ok
```

- **Reader compatibility:** This timestamp change is the only change a reader of the log file can see. `keyflip agent ab` (`src/kfagent/replay.js`) accepts both `[YYYY-MM-DDTHH:MM:SS±HH:MM]` and legacy `[HH:MM:SS]` prefixes.

## Failed Desktop Quit (`quit-failed`)

When `desktopflow` or `desktoprestart` fails to quit Claude Desktop:

1. **Log detail:** The `desktop: quit-failed` line appends structured metadata without adding extra account names:
   `[method=<osascript|osascript-by-path|taskkill|...>, exit=<code>|result=<state>, dialog=<inspected|not-inspected>, K4=<decision>, busy=<count|unknown>]`
2. **Owner notice:** One short line is sent through `keyflip` notifications (`notify.send`) naming the target account, the reason, and the manual remedy (quit Claude Desktop with Cmd+Q). Notices are throttled to at most **one per target per 60-minute episode** (`<configDir>/.autoswitch-notify.json`) so 2-minute ticks and 30-minute quit retries do not spam.

## Tick Watchdog & Lock (`autoswitch.tickMaxSeconds`)

- **Config key:** `autoswitch.tickMaxSeconds` (integer `0..3600`, default `240`).
- **Watchdog:** `keyflip autoswitch --once` bounds each tick to `autoswitch.tickMaxSeconds` seconds. If a tick hangs, the watchdog logs:
  `[YYYY-MM-DDTHH:MM:SS±HH:MM] tick timed out at step <name> after <N>s`
  closes any open pre-swap desktop agent journal (`tick-timeout`) without touching `.desktop-restart.json`, releases its tick lock, and exits non-zero (`124`) so the next `launchd` interval starts a fresh tick and picks up the pending switch.
- **Busy-session waiting:** Waiting for busy Desktop sessions (up to `autoswitch.desktopTurnWaitSeconds`, default `1200` s) happens inside the desktop agent across ticks (`deferred`), never blocking inside a single tick.
- **Concurrent tick lock:** If a previous tick is still running, the new tick logs one line and exits `0`:
  `[YYYY-MM-DDTHH:MM:SS±HH:MM] tick skipped: previous tick pid <PID> running for <N>s`
- **How to undo / disable:** `keyflip config set autoswitch.tickMaxSeconds 0` turns the tick watchdog off.

## Waiting for a Turn on a Warm Prompt Cache (`autoswitch.warmCacheWaitSeconds`)

The prompt cache belongs to the account. A CLI switch in the middle of a turn makes the next request write the whole context to the cache again on the new account.

- **Config key:** `autoswitch.warmCacheWaitSeconds` (integer `0..1800`, default `0` = switch at once, as before).
- **What waits:** the threshold move, the early `soonest-reset` move and the move back, while a session of the live CLI account is inside a turn whose cache (5 minutes, or 1 hour when the session writes 1-hour entries) is still warm. The tick logs `<from> → <to> waits: …`; `keyflip autoswitch plan` shows it too.
- **What never waits:** an account at 100% used or with a rate-limit hit in its transcripts, a dead login, a failover, and a switch you start yourself (`--dry-run` only prints a warning). Claude Desktop keeps its own bounds (`autoswitch.desktopTurnWaitSeconds`, `desktop.exhaustedGraceMinutes`).
- **The bound:** the wait is checked once per tick, so it ends at the first tick after that many seconds. With the service's 300 s interval, `120` means "one tick".
- **How to undo:** `keyflip config set autoswitch.warmCacheWaitSeconds 0`.

## Fixed Service Copy

Running the background service straight from a live development checkout means uncommitted worktree edits can break unattended rotation. Use a fixed copy instead:

```sh
# Install launchd/cron pointing at a fixed copy (default: ~/.local/share/keyflip/service)
keyflip autoswitch service install [--copy-dir <dir>] [--repo <dir>] [--interval 300] [--fetch]

# Inspect running service, copy commit id, and whether it equals local origin/main
keyflip autoswitch service status [--json]

# Refresh the copy (ONLY after main is green!)
keyflip autoswitch service refresh [--copy-dir <dir>] [--repo <dir>] [--fetch]
```

- **Layout & zero-gap swap:** Each copy lives in `<copy-dir>/releases/<release>/` and the service plist/cron points at `<copy-dir>/current/bin/keyflip.js`. Refresh stages the new release in a sibling directory, runs `npm ci --omit=dev` there, moves it into `releases/`, atomically swaps the `current` symlink (`symlink` + `rename`), and keeps the previous release directory for one more cycle so an in-flight `launchd` tick never sees a missing script.
- **Directory safety guards:** `install --copy-dir` and `refresh` refuse `/`, symlinks, non-directory files, paths equal to or inside/above `repoDir`, and any non-empty directory that does not already carry valid `.commit` and `.service-meta.json` markers of a `keyflip` service copy.
- **Ref & tree guards:** `install --copy-dir` and `refresh` refuse when the repository working tree is dirty or when the requested ref is not the tip of `origin/main`.
- **Local tracking ref vs `--fetch`:** `service status` and default `service refresh` compare against the **local remote-tracking ref `origin/main`** (offline-safe) and label it as such. Pass `--fetch` to `service refresh` (or run `git fetch origin` first) to fetch `origin/main` from the remote before comparing.
- **Metadata:** The copied commit SHA is recorded in `<copy-dir>/.commit` and `<copy-dir>/.service-meta.json`. `keyflip autoswitch service status` (and `keyflip autoswitch status`) prints the copy's commit id and whether it equals local `origin/main`.
- **Landing procedure:** Run `git fetch origin` first (or pass `--fetch`), and run `keyflip autoswitch service refresh` **only after** `main` is green. Before switching an existing live setup to a fixed copy, back up `~/Library/LaunchAgents/com.keyflip.autoswitch.plist`.
- **How to undo:** Restore the backed-up plist and reload `launchctl`, or run `keyflip autoswitch install` (without `--copy-dir`) to point back at the checkout directly.

## Unknown-Usage Target Policy (`autoswitch.unknownTarget`)

When the active account reaches 100% and no other account has a readable usage reading:

- **`never` (default):** Do not switch to an account whose usage is `?`. Log `no readable target` and send one owner notice per 60-minute episode.
- **`guarded`:** Switch to an unknown (`?`) candidate **only** when it is the sole candidate, keyflip's usage history (`usage-history.jsonl`) shows no 100% reading for it in the last 5 hours (an unreadable or corrupt history file also blocks the switch), and no readable target exists. After a guarded move, if the new account reads 100% — or its first reading fails and the previous account is still at 100% — keyflip stops without switching back (no ping-pong), logs it, and notifies the owner once.
- **How to undo:** `keyflip config set autoswitch.unknownTarget never`.
