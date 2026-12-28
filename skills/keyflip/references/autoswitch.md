# Unattended switching (the autoswitch service)

When the user wants the machine to move between accounts on its own, the
service does it (`keyflip autoswitch install`: launchd/cron runs
`keyflip autoswitch --once` every 5 minutes) under one policy in
`keyflip config`. Only flags given at install are written into the job; every
other setting is read on each check, so a `keyflip config set` changes the
running service without a reinstall.

## The policy

| Key | Example | Meaning |
|---|---|---|
| `autoswitch.strategy` | `soonest-reset` | among accounts with room, the one whose weekly window resets first is spent first |
| `autoswitch.threshold` | `99` | move when the active account reaches 99 % (5-hour or weekly window) |
| `autoswitch.soonestMarginHours` | `6` | early move to an account with real room that resets 6+ h sooner |
| `autoswitch.warnPoints` | `2` | one "switch coming" notification at 97 %, naming the target |
| `failover.enabled` | `false` | never the paid API |

A threshold move remembers the account it left and comes back once that one
has real room again (the switch-back floor: 10 points under the threshold),
unless under `soonest-reset` its weekly window now resets later than the active
one's. An early move never takes an account with less room than that floor. A
saved login that is dead (expired, refresh refused) is never a target. Claude
Desktop follows every move through a restart taken only while it is idle, with a
notification (`keyflip notify set --desktop`); a desktop someone switched by hand
is left alone for `desktop.minSwitchIntervalHours`.

## What the user can ask

| User asks | Do |
|---|---|
| "show the plan" / "what happens when X fills up" | `keyflip autoswitch plan [--assume X=99]` (MCP `keyflip_autoswitch_plan`, read-only) |
| "status" | `keyflip autoswitch status`, `keyflip state --json` (read-only) |
| "turn it on" | after consent: `keyflip autoswitch install` (MCP `keyflip_autoswitch_service` install, confirm; answers only when the owner set `mcp.accountSwitch` to `local`) |
| "turn it off" | after consent: `keyflip autoswitch uninstall` (MCP remove, confirm) |
| "switch now" | `keyflip <name> --dry-run`, then after consent `keyflip <name> --force` (Desktop too: `--restart`) |
| "change the rule" | after consent: `keyflip config set autoswitch.threshold 98` |

`--assume` takes `name=pct` or `name=pct@ISO` (a what-if weekly reset too, for
example after a manual reset that moved the window). The plan switches nothing.
Installing the service is the user's standing consent for its moves.
