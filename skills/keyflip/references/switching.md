# Switching details

```bash
keyflip <name>                    # moves EVERY surface by default: CLI, desktop app AND the
                                   # browser's claude.ai session (so the Claude Chrome extension),
                                   # from saved snapshots; a surface it can't move is named, not hidden
keyflip <name> --only cli|app|browser   # just those surfaces (comma-separated)
keyflip <name> --browser          # also close an open browser that won't restore its tabs
                                   # (skipped by default rather than closed behind the user's back)
keyflip next --strategy next-available  # first account that isn't exhausted
```

**Desktop↔CLI tug-of-war (macOS):** a `--force` swap only moves the CLI credential.
If the Claude **desktop app** is running on a *different* account, it can rewrite the
shared login and silently undo the switch — `--force` prints a warning when it detects
this. To make the switch stick, use `--restart` (moves the app too) or quit the app.

**A `--restart` switch is verified, not assumed.** After reopening Claude, keyflip waits
a few seconds and reads the app's cookie jar; if it came back signed out it prints a
`⚠ Claude reopened on its SIGN-IN screen` warning (`appSignedIn: false` in `--json`)
instead of reporting a clean switch. Report that warning to the user — do not retry the
switch, it will fail the same way (see "A saved capture is not a live login" in references/status.md).

**Every switch reads itself back, and a clean exit is not a success.** `keyflip <name>`
re-checks the account it just moved to and prints `✓ verified: usable now` or
`· read-back: NOT usable — <which check>` (`verified: {state, headline, detail}` plus
`cliEmailAfterSwitch` in `--json`). A successful write and a usable machine are different
facts: an expired token, a dead cookie capture, or a CLI credential that is still the old
account all follow exit code 0. Run `keyflip <name> --dry-run` (or the read-only
`keyflip_switch_plan` MCP tool) BEFORE you ask for consent — it names the writes, the
blockers and the target's state without touching anything, so you can tell the user "this
switch would leave every surface signed out" instead of discovering it afterwards.
`--no-verify` skips the read-back; `--rollback-on-fail` puts the previous account back when
it fails (opt-in: it re-writes credential stores, and only when the account it left was
itself a saved profile — `keyflip undo` reverts metadata, never credentials).
