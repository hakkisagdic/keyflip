## Contents

- Onboarding commands (`onboard`, `setup`, `add`, `login`, `--long-lived`)
- Browser & Claude Chrome extension (`keyflip browser status|logout|capture|sync`)
- MCP tool overview & CLI-only interactive screens

## Capturing accounts (onboarding)

To save accounts, the user must be logged into each one; keyflip reads the live
login and stores it. Two ways:

- **`keyflip onboard`** — the full guided first-run: per account it drives a browser
  sign-in, captures it (CLI + browser), points the live CLI at it, offers to capture
  the Claude Desktop app too (the user signs the app in, keyflip snapshots it), syncs
  all chats, then asks for the next. At the per-account prompt, choosing **`p`** adds an
  **API-key provider** endpoint inline (name → base URL → bearer/api-key → hidden key →
  optionally route to it) instead of an OAuth subscription. Superset of `setup`;
  interactive (TTY) — tell the user to run it themselves, ideally NOT inside the desktop app.
- **`keyflip setup`** — a lighter wizard: it captures the current login, then
  auto-detects each new account as the user signs into it (`/logout`→`/login`, or
  the desktop app) and saves it, until they type `d`. Interactive (TTY).
- **`keyflip add [name]`** — captures whatever is logged in right now (one account).
  Scriptable. `--app` = desktop app only. `--token <file|->` imports a raw
  credential (secrets via file/stdin, never argv). `--dry-run` = report what it WOULD
  save (which account, new vs refreshed, whether the app jar has a usable session) and
  write NOTHING — use it to check before capturing, since a real `add` commits to the
  git-versioned state repo.
- **`keyflip login [name] --email <x>`** — signs in via the OFFICIAL `claude auth
  login` in an ISOLATED config dir (the user's current login is NOT disturbed) and
  captures the minted token. The only human step is approving in the browser. Note:
  OAuth uses the browser's current claude.ai session, so if the browser is signed
  into a different account, keyflip captures THAT and warns (mismatch) — the user
  must sign the browser into the target account first (see `keyflip browser`).
- **`keyflip login <name> --long-lived`** — mints a ONE-YEAR Claude Code token with the
  same official flow `claude setup-token` uses (one browser Authorize click; the browser
  must be signed into claude.ai as that account). Stored in the Keychain as
  `longlived__<name>`, never printed. A switch hands the CLI the normal login while it is
  alive or refreshable, and this token when that login is dead for good (expired, no
  refresh token). The token is INFERENCE-ONLY: chat/code/tools work; Remote Control and
  Claude in Chrome still need a full login. `keyflip verify` shows its remaining days.
  For an **enterprise / SSO** account add `--sso` (drives `claude auth login --sso`,
  handling the org picker); `--console` captures a Console (API) account. Both flags
  also work on `keyflip onboard` (they apply to every OAuth sign-in in that run).

**Browser / the Claude Chrome extension (macOS):** the extension has no login of
its own — it inherits the browser's claude.ai session. If that != the active
CLI/desktop account, the extension's native-messaging bridge refuses to connect
("user mismatch"). `keyflip browser status` shows the browser's claude.ai account
and flags a mismatch; `keyflip browser logout` clears it (reversible, quit the
browser first) so the user can sign in as the right account. `keyflip browser capture
[name]` SAVES the browser's current claude.ai session under that account (refusing a
browser that is signed in as a different one), and `keyflip browser sync [name]` does the
opposite — it RESTORES a saved session into the browser (quits and reopens it; defaults to
the active account), the same alignment `keyflip <name> --browser` does on a switch.
Sessions are also captured automatically during `onboard`/`login`. What `capture` saves is
what `keyflip chat --as <name>` reads, so it is the way to make another account's cloud
Chat history readable without switching to it.

**Via MCP:** almost everything here is also an MCP tool — `keyflip_login`, `keyflip_logout`,
`keyflip_browser_status`/`_logout`/`_sync`, `keyflip_chatgpt` (read-only status) and
`keyflip_chatgpt_capture`/`_switch`/`_refresh` (need `confirm`), `keyflip_consolidate` (plan first with the read-only `keyflip_consolidate_plan` — it works while the desktop app is open), `keyflip_switch`/`_next`,
`keyflip_switch_plan` (read-only: the dry run, no confirm needed), `keyflip_verify` (per-account
liveness), `keyflip_refresh` (guarded token revival), `keyflip_refresh_schedule`
(`action=status|install|remove` for the nightly `refresh --all`; install/remove need `confirm`),
`keyflip_llm` (read-only: which model the chores will use
and whose quota it burns, `probe:true` to test it), `keyflip_recall` (`answer:true` = a cited
synthesis), **history hygiene** (`keyflip_history_audit` / `keyflip_memory_audit` read-only scans of
every blob the state repo ever committed and of the keepsakes; `keyflip_history_scrub` /
`keyflip_memory_redact` mutate and need `confirm`; `keyflip_secrets_policy` reads and
`keyflip_secrets_tolerate` writes the "this finding is expected" policy — see the toleration rule in references/conversations.md),
**credential chains** (`keyflip_chains` read-only:
which store each capture was copied from, who can renew each part, what is stale/shared/loose;
`keyflip_chains_tighten` chmods and needs `confirm`), **threads** (`keyflip_threads` read-only:
list / `slug` / `timeline` / `suggest` / reverse `id`; `keyflip_thread_create|add|remove|drop|mirror`
need `confirm` — see references/threads.md), `keyflip_list`/`_status`, providers, backups;
session lifecycle: `keyflip_sessions` (search
returns content snippets + an `orphan` flag), `keyflip_sessions_rebind` (folder-rename fix),
`keyflip_sessions_archive`/`_unarchive`/`_archived`, `keyflip_sessions_export` (a chat → clean
markdown/HTML/json for sharing), `keyflip_foreign_export` (normalize ANOTHER agent's session
log — message-event JSONL (Claude Code, opencode, Gemini, **Qoder CLI**) / Cursor SQLite /
generic JSON / Copilot YAML / Aider MD — into the same view
via from-scratch zero-dep SQLite + YAML readers); conversation layer:
`keyflip_conv_list`/`_show`/`_search`/`_context`/`_status` read EVERY local tool's chats
(Claude Code, Codex, Kiro, Gemini, Qoder, Cursor, opencode, Copilot, Aider) in one shape and
never build the index themselves — `keyflip_conv_index` and `keyflip_conv_export` (single file,
bulk, Obsidian vault, or a `target` handoff bundle) need `confirm` (see
references/conversations.md); cross-machine: `keyflip_migrate_export`/
`_import`/`_push`/`_pull` (export takes `agents:true` to also carry other agents' memory) and
`keyflip_agents` (inspect); git versioning: `keyflip_history`/`_undo`/`_restore`. The mutating
ones require `confirm: true`; `keyflip_login` opens a browser for the human. Only the
TTY-interactive screens stay CLI-only: the `onboard`/`setup` wizards, the foreground `transfer serve`,
and `keyflip menu` — whose `[t]` threads screen is read-only, so it is worth pointing a human at, but it
takes no `--json` and an agent must not drive it.
