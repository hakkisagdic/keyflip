# Pacing: spreading work over the accounts

Read this before starting long or parallel Claude work, or when an account is near its limit.

## Ask first

- `keyflip pace` (MCP `keyflip_pace`, read-only): per account `used`, `left`, `hoursToReset`,
  `burnPerHour` (null when unknown — never guessed), `safeRatePerHour` and the recommendation:
  `take more`, `normal`, `slow down`, `rest`, or `unknown` (no reading). `next` names the account
  that takes the next job; `desktop` says whether the desktop app should move (a recommendation only).
- `keyflip pace --cached` reads only the shared cache (no network); `--model fable` also holds that
  model's weekly pool against the 98 % stop.

## Start work on the right account, without switching

```bash
keyflip run --account auto -- claude -p "<task>"          # the pacing model picks
keyflip run --account <name> -- claude -p "<task>"        # refused while that account rests (--force overrides)
keyflip run --account auto --fallback <provider> -- …     # every account resting: a provider profile (keysmith)
keyflip run --account auto --strategy use-it-or-lose-it --critical -- claude -p "<task>"  # soonest weekly reset first
```

- `--strategy use-it-or-lose-it` (or config `pace.strategy`): among accounts with headroom, the one whose weekly
  window resets soonest; the 5 h window and the model pool (Opus/Sonnet/Fable) still rest an account; the desktop
  app's account only when no other fits. `keyflip pace --strategy use-it-or-lose-it --next 3` previews the picks.
- `keyflip pools history` shows the share each account left unused at each weekly reset (measure only).

- Exit 75 from `keyflip run --account …` means nothing started (no account has room now, or the pick queue stayed
  full for `KEYFLIP_PICK_LOCK_WAIT_MS`, default 60 s): ask again later; it is not a configuration error.
- The job runs under the keyflip runner, in `~/.config/keyflip/accounts/<name>/claude` (that account's own
  official Claude Code config directory). The live login, the desktop app and other terminals stay as they are.
- This spends the chosen account's quota: ask the user first. MCP: `keyflip_run_start` with `account`
  (`confirm: true`).
- Never pool requests through a proxy or inject tokens per request; one official `claude` process per account.

## 429s

- A spent pool (usage limit reached) rests the account: the next job goes elsewhere. Record it by hand with
  `keyflip pace note <account> quota`.
- A per-minute rate limit paces new starts on the same account for two minutes: `keyflip pace note <account> rate`.
- The plugin's `StopFailure` hook and the keyflip agent record both kinds (ledger kind `pace.limit`). Each mark
  carries its evidence (source, the matched text redacted to 200 characters, session id, entrypoint), shown on the
  row's `mark` in `keyflip pace --json`.
- A reading beats an unconfirmed mark: when a usage reading newer than the mark shows every pool the job needs
  below the stop line, the mark rests the account only for a probe window (`pace.probeMinutes`, 15 min, doubling
  for each further hit inside `pace.probeResetHours`, 6 h, never past the mark's own end). A reading at or after
  the mark at the stop line, or no readable usage, keeps the mark until the reset.
- `keyflip pace clear <account>|--all` removes spent and rate marks (ledger kind `pace.clear`).
- When `keyflip run --account auto` finds no account, keyflip sends one `quota` notification (at most every
  30 minutes) naming each account's reason, if `keyflip notify` has a sink.

## keyflip's own agent

- `keyflip agent install` (launchd `dev.keyflip.agent`), `keyflip agent run --once`, `keyflip agent supervisor`.
- Every 10 minutes: health, renewals, account-directory sync, 429 scan, pace, desktop advice; `agent.tick` in the
  ledger, the last tick in `keyflip state` (`agent`).
- With `mcp.accountSwitch` set to `agent` (off by default) it also leaves an account that is over its threshold, through
  the MCP tool `keyflip_switch`: not while a session works, not when the live account is not certain, at most twice in
  five hours. `keyflip agent switch [<account>]` and `keyflip agent ask "<request>"` do it when a person asks.
- That setting holds for every MCP client: `keyflip_switch` and the other tools that change the Claude account are `off`
  by default, `agent` opens them for keyflip's own agent, `local` for every program on this machine, HTTP never. Only the
  owner changes it, in a terminal. When the tool refuses, use `keyflip <name> --force` after consent.
- Its model runs on keysmith (`agent.model`, default `cheap`; key in the `agent.provider` profile) or a Claude API
  key, never on a subscription login. A model that cannot be reached stops nothing else.

## Full quota

- `keyflip quota` gives every provider (Claude, Codex, Kiro, Antigravity, Gemini, Copilot, Qoder, opencode,
  keysmith, API credits) a row: a reading with its source and age, or the reason there is none.
- `keyflip quota --live` also asks the network and CLI readers (agy pools, Copilot with a token, an account's
  saved claude.ai browser session when its CLI login cannot read usage).

## Run to the limit (FAB-2122)

`pace.switchOnLimit` (or `KEYFLIP_SWITCH_ON_LIMIT=1`) turns every percentage threshold off: an account rests only at
100 %, and an account is left only when a real usage-limit answer arrives.

- Jobs at once: in this mode the safe rate does not cap how many jobs an account carries. A "slow down" account still
  takes the next job (outside this mode it takes one job at a time); the caller's own slots bound the concurrency.

- Order: the account that resets soonest is burnt first; on a limit the next account is the one WITH headroom whose weekly
  reset is LATEST. An account whose usage cannot be read (a long-lived inference-only token) is the last resort.
- Headless jobs (`cli-is2.sh`, default on): the job runs with `--session-id`; on a usage-limit answer
  `keyflip limit switch` marks the account spent, picks the next one and copies the session transcript to it; the job
  continues with `claude --resume <id>`. Each switch is a `limit.switch` ledger event and a log line.
- Interactive Claude Code: the plugin's StopFailure hook swaps the live CLI login (`keyflip pace hook stop-failure`), and
  keyflipd's `limit-watch` part (every minute) does the same when a transcript shows a limit line or the live account's
  reading hits 100 %. The next turn runs on the new login. The desktop app's Code tab is NOT reached: its engine holds its
  own OAuth token (CLAUDE_CODE_OAUTH_TOKEN in the process environment) for as long as it lives; move the app with
  `keyflip <account> --only app` and start a new session / restart it.
- A session that already waits at a limit sends no next request, so the switch alone does not move it. With
  `pace.resumeAfterSwitch` on (default off) the plugin's background StopFailure hook (`keyflip pace hook resume-wait`)
  waits for the switch and lets the session go on: ledger kind `limit.resume`, at most twice in 5 hours, never on an
  account at whose limit it stopped. Terminal sessions only, and only while the session still shows that conversation.
- Never the paid API: only saved subscription accounts are candidates; `KEYFLIP_FALLBACK=never` stays.
- `keyflip limit status|next|detect|switch|watch`.
