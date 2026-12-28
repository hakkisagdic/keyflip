# Claude Desktop resume task

`keyflip` never sends a message into a Claude Desktop session. After a restart for a
100%-used account it only records which sessions were interrupted; a **Claude Desktop
scheduled task** reads that record and asks each session to continue. This keeps the
sending inside Desktop, where the session ids and the message API live.

The record is `<configDir>/desktop-resume.json` (mode `0600`, atomic). It is written
only when the restart actually went ahead and at least one id was known:

```json
{
  "at": 1765500000000,
  "from": "work@example.com",
  "to": "backup@example.com",
  "sessions": ["local_0123…", "local_4567…"],
  "since": { "local_0123…": 1765500000000, "local_4567…": 1765500000000 },
  "skipped": 1
}
```

`at` is epoch milliseconds, `sessions` holds `hostSessionId` values (`local_<uuid>`),
`since` says when each of them was recorded (a session whose conversation went on after that is left out),
and `skipped` counts working sessions that had no `hostSessionId` and therefore cannot
be messaged. A second restart within 24 h merges its ids into the unacked ones; the
record expires after 24 h. `to` is `null` when Claude was restarted but the account was
not switched, or was switched back: the sessions were cut all the same.

## Task prompt

Create a scheduled task named **`keyflip-desktop-resume`** (the same name as the
default `desktop.ignoreBusyTaskNames` entry) that runs in Claude Desktop and gives it
this instruction:

> Run `keyflip desktop resume-pending --json`.
>
> - If the result has `switching: true`, or `sessions` is empty, stop and change nothing.
> - If the result has `damaged: true` or `error`, stop and report it; do not edit the file.
> - Otherwise, for each id in `sessions`, send that Claude Desktop session the message
>   `Account switched to <to>; continue where you left off. Restart background processes that died.`
>   exactly once. If `to` is `null`, begin the message with `Claude was restarted;` instead of
>   `Account switched to <to>;`. Do not pick an account, do not change
>   any account, quota or interval setting, and do not start a headless `claude -p`.
> - After each message is delivered, run `keyflip desktop resume-pending --ack <id>` for
>   that one id. If an ack fails, stop and leave the remaining ids for the next run.
>
> Never list, read, or send anything from the interrupted conversations themselves.

## Setting it up, once for every account

keyflip cannot make this task. The app documents one file, `~/.claude/scheduled-tasks/<name>/SKILL.md`, and
that file holds the instructions only: "Schedule, folder, and enabled state are not in this file: change them
through the Edit form or ask Claude" ([Desktop scheduled tasks](https://code.claude.com/docs/en/desktop-scheduled-tasks)).
The rest is in the app's own store, without a documented form and with the permissions of the task in it, so
keyflip never writes there.

Claude can do it: in a local session of the desktop app, ask it to create a scheduled task named
`keyflip-desktop-resume` that runs every 10 minutes with the instruction above. Then press **Run now** once and
allow what it asks for, or its first real run waits for that permission.

The app keeps the list of tasks in a folder per account
(`<appData>/claude-code-sessions/<account>/<org>/scheduled-tasks.json`; seen, not documented). A task that was
set up while the app was on one account may therefore be missing after a switch to another: do it on each.

keyflip looks at both files, without changing them, and says so when the task is missing, paused or not listed
for an account, or when it cannot tell: when `desktop.resumeAtLimit` is switched on (all saved accounts with a
desktop login), and in one notification after a switch that left such sessions waiting (the new account).
"Switched on" does not mean that the runs may send: that is not in the file.

## Checking by hand

```sh
keyflip desktop resume-pending          # human-readable pending list
keyflip desktop resume-pending --json   # {switching, at, from, to, sessions, skipped}
keyflip desktop resume-pending --ack local_0123…
```

`--ack` removes only the named ids and rewrites the file atomically. Acking every id
removes the file. An ack that cannot be written is reported as an error with exit `1`,
so the task retries instead of silently repeating the same message.

## Why the task is not counted as busy

A scheduled run has `scheduledTaskId` in its `<appData>/claude-code-sessions/<account>/<org>/<hostSessionId>.json`
copy, so the turn-edge detector ignores it. If that record is unavailable, the
`keyflip-desktop-resume` name in `desktop.ignoreBusyTaskNames` is the fallback. A run
that continued as normal work (`scheduledRunContinued: true`) still counts as busy.

See [DESKTOP-SWITCH.md](DESKTOP-SWITCH.md#desktop-resume-after-an-exhausted-account-restart)
for the restart side and `desktop.resumeAfterSwitch` / `desktop.ignoreBusyTaskNames`.
