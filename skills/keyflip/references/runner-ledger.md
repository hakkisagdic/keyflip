# Long jobs, the ledger and `keyflip state`

## Contents

- Why jobs die on a switch
- Start, watch and stop a job
- Critical sections
- Ask before a switch
- The ledger
- What would die if an app quit
- MCP tools

## Why jobs die on a switch

A background job started from an agent session is a child of that session. When the app quits
(an account switch closes Claude Desktop, Kiro, Antigravity, Qoder, Cursor or the Codex app), the
job dies with it. `keyflip run` hands the job to the keyflip runner instead: one launchd agent
(`dev.keyflip.runner`) that starts the job in its own process group, so its parent is the runner,
not your session, and it keeps running whatever happens to the app. Nothing here is Claude-specific:
every tool uses the same commands.

Use `keyflip run` for any background job over 5 minutes, and for any push or merge done under a
lock, from any tool.

## Start, watch and stop a job

```bash
keyflip run install                       # once: the launchd agent (keyflip run service shows it)
keyflip run --owner kiro:nightly --label build --cwd ~/src/app -- make release
keyflip run list --running                # owner, tool, label, pid, group, start, cwd, command
keyflip run status <id>                   # one job, with its critical state and exit code
keyflip run logs <id> --tail 50
keyflip run wait <id> --timeout 600       # exits with the job's exit code
keyflip run stop <id>                     # SIGTERM to the job's own group, SIGKILL after 5 s
```

`--owner` is `<tool>:<session-or-name>`; tool is one of claude, claude-desktop, kiro, agy, qoder,
cursor, codex, copilot, chatgpt, script or other. The command returns the job id at once. Jobs are recorded
under the keyflip config directory (`runner/jobs/<id>.json`) and survive a restart of the runner.
`stop` signals only the process group recorded at start, never anything found by name.

`keyflip run --owner copilot:<name> -- copilot -p "…"` spends GitHub Copilot's monthly premium requests with the
sign-in that is already there (`copilot login`, `gh auth login`, or a token variable); without one the job is refused
and nothing is queued. `keyflip pools` shows what is left of the month.

## Critical sections

A switch must not cut a job in the middle of a push, a merge or a training step. A job is in a
critical section when it was started with `--critical`, when the file named by `--critical-lock`
exists and was made by the job's process tree, or when it said so itself:

```bash
keyflip run --owner script:train --critical-lock ~/.local/state/train.lock -- ./train.sh
keyflip run critical enter            # inside the job: the id comes from $KEYFLIP_JOB_ID
keyflip run critical leave
```

## Ask before a switch

`keyflip state --json` is one read-only answer to "what is going on now": the active account per
tool and surface, the runner and its running jobs, the jobs in a critical section, any pending
desktop switch with its step and the reason it waits, the last 20 ledger events, and the
login-health snapshot. Read it before proposing a switch; if `critical` is not empty, say which
job would be cut and wait or ask.

## The ledger

Everything keyflip does is appended to a monthly JSONL ledger (12 months kept): job start, exit,
stop and critical enter/leave; every switch step (request, wait, quit, swap, open, verify, fail);
captures, renewals and autoswitch ticks. No token, cookie, password or prompt text is ever written,
and emails appear as the account slug.

```bash
keyflip ledger query --since 2h --kind switch
keyflip ledger query --owner kiro:nightly --json
keyflip ledger calls --days 30   # how often each command and MCP tool was used
```

## What would die if an app quit

`keyflip run orphans-at-risk [--tool claude-desktop|kiro|agy|qoder|cursor|codex|chatgpt]` lists
the processes below that app's main process (not its own helpers), with pid, age, cwd and command.
It is read-only: move what matters into `keyflip run` before a switch.

## The switch gate

Every keyflip switch that quits an app (Claude Desktop, and the Kiro / ChatGPT / Cursor / Claude
clones of `keyflip instance launch|kill`) waits while a job of that tool, or a job whose process the
quit would cut, is in a critical section: up to `desktop.criticalWaitSeconds` (default 1800). On
timeout it fails and changes nothing. `keyflip state` shows the wait (`gates.waiting`: "waiting for
<job> (<lock>) since <t>, up to <limit>") and the last timeout (`gates.failed`). After the reopen,
each owner that waited or was cut is woken: through the app's resume path, or a "devam" notice in
`runner/notices/<owner>.json` that an agent should read when it starts. `keyflip <account> --only app
--dry-run` shows the gate's decision without writing anything. To hold a switch back from your own
job, enter a critical section (`keyflip run critical enter`) and leave it as soon as it is safe.

## MCP tools

Read-only, no confirmation: `keyflip_state`, `keyflip_run_list`, `keyflip_run_status`,
`keyflip_ledger_query`. `keyflip_run_start` and `keyflip_run_stop` need `confirm: true` after the
user agreed, like `keyflip_switch`.
