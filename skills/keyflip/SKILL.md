---
name: keyflip
description: >-
  Manage multiple Anthropic/Claude accounts on this machine with the keyflip
  CLI: check which account is active, compare each account's remaining 5h/7d
  quota, switch or rotate accounts (with the user's consent), run a second
  account in parallel in one terminal, search past conversations across every
  agent, install skills into each agent on the machine, and diagnose
  login/quota problems.
  Use when the user mentions switching Claude accounts, hitting rate limits /
  usage caps, "which account am I on", account quotas, parallel accounts,
  past-conversation search, or installing a skill for several agents.
---

# keyflip — operating multiple Claude accounts

keyflip swaps the machine's Claude credentials between saved accounts. It
manages BOTH login surfaces: the Claude Code CLI credential (Keychain on macOS,
`~/.claude/.credentials.json` elsewhere) and the desktop app's login (token +
session cookie). Chat/session history in `~/.claude/projects` is
account-independent and always safe.

## Ground rules

1. **Never switch accounts without the user's explicit consent.** A switch
   changes who gets billed and rate-limited mid-conversation.
2. Prefer `--json` for anything you parse: one JSON object on stdout
   (`schemaVersion: 1`), human text on stderr, errors as `{"error":{...}}`
   with exit 1.
3. Mutations are already serialized (cross-process lock) and transactional —
   do not retry a failed switch blindly; read the error, it says what to do.
4. If MCP tools named `keyflip_*` are available, prefer them over shelling
   out; their semantics match the CLI (`keyflip mcp --setup` shows setup).
5. **Get explicit user consent before any mutating or destructive action**
   (account switches, mutating MCP tools with `confirm: true`, `reset`,
   `uninstall`, `scrub-history`, `secrets tolerate`, `threads mirror`,
   `skill add`/`remove`, `conv index`, `dream --apply`, `fleet trust`,
   `swarm drain --allow-exec`).

## Read state (safe, no confirmation needed)

```bash
keyflip status --json          # {"cli":{"email":...},"app":{"name":...,"email":...}}
keyflip list --json            # accounts + cliCaptured/appCaptured/activeCli/activeApp
keyflip list --usage --json    # + usage {fiveHour:{pct},sevenDay:{pct}}, usageStatus, headroomPct
```

For `usageStatus` sentinels, `headroomPct`, and desktop-app live-session vs saved-capture caveats (including post-update sign-out), read [references/status.md](references/status.md).

## Switching (get consent first)

```bash
keyflip <name> --dry-run         # the PLAN only: which surfaces would be written, what blocks the
                                   # switch, and whether that account can still authenticate at all
keyflip <name|number> --force     # swap in place; a running Claude Code picks it
                                   # up on its next request (keychain cache ~30s on macOS)
keyflip <name> --restart          # also close & reopen the desktop app (full switch)
keyflip next --strategy best            # rotate to the account with most headroom
```

Inside an active Claude Code conversation, prefer `--force` (in-place): the
session continues on the new account without closing anything. Use `--restart`
only when the user also wants the desktop app moved — it closes the app.

Always run `keyflip <name> --dry-run` (MCP: `keyflip_switch_plan`) before asking for consent, and check `verified` in the result afterward. For `--only`, `--browser`, `--rollback-on-fail`, `next-available`, Desktop↔CLI tug-of-war, and `--restart` read-back details, read [references/switching.md](references/switching.md).

## When the user hits a rate limit

1. `keyflip list --usage --json` — find candidates with `headroomPct > 0`.
2. Report the options and ask which account to switch to (or propose
   `next --strategy best`). Before you offer one, `keyflip <name> --dry-run`
   (MCP: `keyflip_switch_plan`) — an account with headroom but a dead capture
   is not an option, and the plan says which is which.
3. After consent: `keyflip <name> --force` (or the `keyflip_switch` MCP tool
   with `confirm: true`). Read `verified` in the result before telling the user
   the switch worked.
4. Long unattended runs: suggest `keyflip autoswitch --threshold 90 -y`
   (auto-rotates the CLI credential at the threshold; never touches the app).

## Long jobs, the ledger and `keyflip state`

A switch quits the desktop apps, and a job started from an app's session dies
with it. Start a job over 5 minutes, or a push or merge under a lock, with
`keyflip run --owner <tool>:<name> -- <cmd>`: the keyflip runner
(`dev.keyflip.runner`) owns it, in its own process group.
Before a switch, read `keyflip state --json` (MCP: `keyflip_state`):
running jobs, critical sections, a pending switch and why it waits, and the
last ledger events; `keyflip ledger query --since 2h` shows what keyflip did.
If `critical` is not empty, name the job and wait or ask. Details:
[references/runner-ledger.md](references/runner-ledger.md).

## Reference guide

Read only the reference file that matches the user's request:

| Job | Reference |
|---|---|
| `usageStatus` sentinels, `headroomPct`, desktop session vs saved capture | [references/status.md](references/status.md) |
| Switch flags (`--only`, `--browser`, `--rollback-on-fail`), tug-of-war, read-back | [references/switching.md](references/switching.md) |
| Capture/onboard accounts (`onboard`, `setup`, `add`, `login`, `browser`, MCP overview) | [references/capture.md](references/capture.md) |
| Search/read/index/resume chats across tools (`conv*`, `sessions`, `recall`, `dream`, `llm`, `chains`, `secrets`, `refresh --schedule`) | [references/conversations.md](references/conversations.md) |
| Find or recover what agents wrote to files (`conv writes`, `conv file`) | [references/conv-writes.md](references/conv-writes.md) |
| Chat auto-delete settings (`retention`) | [references/retention.md](references/retention.md) |
| Third-party providers, relays, `provider fork`, `test --all`, `doctor`, `freshness` | [references/providers.md](references/providers.md) |
| ChatGPT.app + Codex CLI shared login (`chatgpt`/`codex`) | [references/chatgpt-codex.md](references/chatgpt-codex.md) |
| Command Code CLI + VS Code login (`commandcode`) | [references/command-code.md](references/command-code.md) |
| Isolated APFS app clones on macOS (`instance`) | [references/isolated-apps.md](references/isolated-apps.md) |
| Autoswitch service, backups, `share`/`sync`, `migrate`, `transfer`, `fleet`, `consolidate`, `mcpreg`, `gateway` | [references/reliability-backup.md](references/reliability-backup.md) |
| Groups, budgets, webhook notifications, shell auto-activation, `.env` import, audit log, `foreign` | [references/groups-budgets.md](references/groups-budgets.md) |
| Orchestrator (`run-job`/`fanout`), `cost`, `tier`, `team`, `policy`, `vault`, `route`, `swarm`, `ui`, `brain`, `license` | [references/orchestration-cost.md](references/orchestration-cost.md) |
| Group split sessions across accounts into one named task (`threads`) | [references/threads.md](references/threads.md) |
| Portable `.keyflip/` project context, unified `rules`, `checkpoint`, `handoff` | [references/context-layer.md](references/context-layer.md) |
| Install cross-agent skills (`skill`, `install-skill`) and failover `proxy` / `proxy-routes.json` / `cooldown` | [references/skills-and-proxy.md](references/skills-and-proxy.md) |
| Run a second account in parallel in one terminal (`run`, `link`) | [references/parallel-accounts.md](references/parallel-accounts.md) |
| Long jobs outside the app (`run --owner`, `run list/stop/critical`, `orphans-at-risk`), `ledger`, `state` | [references/runner-ledger.md](references/runner-ledger.md) |
| Unattended switching (`autoswitch plan`) | [references/autoswitch.md](references/autoswitch.md) |
| Spread work by quota left and reset time (`pace`, `run --account auto`, `agent run`, `quota --live`) | [references/pacing.md](references/pacing.md) |
| Troubleshoot expired tokens, missing captures, folder rebind, `reset` / `uninstall` | [references/troubleshooting.md](references/troubleshooting.md) |
