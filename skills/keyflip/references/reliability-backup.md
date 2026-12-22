## Contents

- `autoswitch` service & usage history / multi-provider limits
- Backup, `share`, `sync`, `migrate`, and `agents` memory/config
- `settings`, `statusline`, `menubar`, `panel`, and VS Code companion
- Live LAN & zero-knowledge relay `transfer`
- `fleet` multi-machine control plane & origin authentication
- `consolidate`, git history/undo/restore, `mcpreg`, `gateway`, and MCP parity

## Reliability, history, backup, sharing, sync

- `keyflip autoswitch --threshold 90 -y` skips accounts whose circuit breaker is
  open (repeatedly failing) and logs every failover. It is a FOREGROUND loop —
  for real unattended rotation (no terminal to keep open) install it as a service:
  `keyflip autoswitch install [--interval 300]` (launchd/cron runs `--once` on a
  timer), `keyflip autoswitch status|uninstall`. Defaults come from `keyflip config`.
  MCP: `keyflip_autoswitch_service` (action=status|install|remove; install/remove
  need confirm). This is the fix when a user says "autoswitch never switches" —
  they were running the foreground loop only in a terminal that wasn't open.
- `keyflip usage --history` — per-account 5h/7d trend + failover events.
- `keyflip usage --providers` — usage/limits across the OTHER AI tools on this machine (Codex/Gemini/
  Cursor/Copilot/opencode/OpenRouter + Claude), from provusage (the CodexBar-style monitor). MCP:
  `keyflip_provider_usage` (read-only; reads only usage numbers + reset times, never a token value).
- `keyflip backup now|list|restore <n>` — snapshots keyflip metadata (no secrets);
  restore takes a safety backup first.
- `keyflip share <provider> [--no-secrets]` → a `keyflip://` link; `keyflip import
  '<url>'` previews + confirms. Account links are pointer-only (never the token).
- `keyflip sync push|pull --url <webdav> --passphrase-file <f>` — encrypted
  cross-device sync. Or point `KEYFLIP_CONFIG_DIR` at a Dropbox/iCloud folder.
- `keyflip migrate export <file> [--passphrase-file <f>]` — bundle EVERYTHING
  portable (all accounts + providers + every Claude Code session transcript **+ your
  `~/.claude` MEMORY**: CLAUDE.md and `projects/*/memory/*`) to carry to a new machine;
  encrypt with `--passphrase-file`. `keyflip migrate import <file> [--force]
  [--passphrase-file <f>]` **MERGES** it into the target: accounts, providers,
  transcripts AND memory are UNIONed — anything already there is kept (never clobbered)
  unless `--force`. Trim/select what goes in the bundle (also on `migrate push` and `transfer
  serve`): `--no-memory`/`--no-sessions`/`--no-providers`/`--no-accounts`, or select transcripts
  with `--sessions <id,id>` / `--search "<term>"` / `--newer-than <7d>` / `--older-than <30d>`,
  or `--only-sessions` / `--only-memory` / `--only-config` / `--only-agents` for a single-kind bundle. The bundle
  also carries **portable CONFIG** (J): keyflip's **MCP registry**, Claude Code's `settings.json`,
  and Claude Desktop's MCP config — so a new machine is ready (`--no-config` to exclude).
- `keyflip agents` — list which **other AI agents** have MEMORY and/or CONFIG on this machine
  that keyflip can carry (Cursor `~/.cursor/rules/`+`mcp.json`, Gemini `~/.gemini/GEMINI.md`+`settings.json`,
  Codex `~/.codex/AGENTS.md`+`memories/`+`config.toml`). Add `--agents` (or `--agents=cursor,gemini`)
  to carry MEMORY (**markdown ONLY**, no secrets), and/or `--agent-config` to carry CONFIG (MCP
  servers/settings) — config is **secret-scanned + redacted by default** (`src/secretscan.js`) so keys
  don't travel; the structure moves and you re-enter keys on the new machine (`${ENV}` refs are kept).
  Re-redacted again on import (defence in depth). To move a full setup between YOUR OWN machines,
  `--agent-config-secrets` carries the REAL keys — but only with encryption (CLI warns; MCP
  `agent_config_secrets` refuses without `passphrase_file`). Both off by default; work on `migrate
  export`/`push`/`transfer`. (MCP: `keyflip_agents` to inspect; `agents`/`agent_config`/`agent_config_secrets` on `keyflip_migrate_export`.)
- `keyflip settings [show | get <key> | set <key> <value> | unset <key>]` — view/edit
  `~/.claude/settings.json` (dot-paths for nesting, e.g. `set env.ANTHROPIC_MODEL opus`; Claude
  hot-reloads it). These settings ride `migrate`/`transfer` to other machines. (MCP: `keyflip_settings`.)
- `keyflip statusline install` — show the active account (+ provider, + cached quota) right in the
  Claude Code prompt. `keyflip statusline` (no args) emits the line; `uninstall` removes it. Fast,
  cache-only (no network). (MCP: `keyflip_statusline`.)
- `keyflip menubar` — emit menu-bar/tray plugin output (active account + 5h quota in the title;
  dropdown of accounts colour-coded by quota with **click-to-switch**, providers, open-dashboard).
  `keyflip menubar --install [--dir <plugins-folder>] [--interval 30s]` drops a wrapper into the host's
  plugin folder. The plugin format is shared, so it installs on **macOS xbar/SwiftBar** (xbar's folder
  auto-detected; SwiftBar via `--dir`) AND **Linux GNOME Argos / KDE kargos** (`$XDG_CONFIG_HOME/argos`).
  No daemon in keyflip — the host re-runs it on an interval. CLI-only (it IS the machine-readable surface).
- `keyflip panel [--open]` — a command-activated LOCAL web dashboard (loopback only, read-only, not a
  daemon): account grid with quota bars + 5h usage sparklines, a **session-activity calendar heatmap**
  (GitHub-style, 26 weeks) and a **memory constellation** (keepsakes linked by shared terms), providers,
  recent sessions (folder-gone flagged), keepsakes.
  Ctrl-C stops it. It's a human UI over the same data the read MCP tools expose, so it stays CLI-only.
  `keyflip panel --export <file> [--anon]` writes a **share-safe STATIC snapshot** (self-contained
  HTML, no script/fetch/secrets; accounts+quota+activity+providers ONLY — no session content;
  `--anon` masks emails/names). For "here's my account/quota picture" without exposing anything private.
- **VS Code companion** (`vscode-keyflip/`, not an MCP surface): status-bar account indicator, a
  QuickPick switcher (with 5h/7d quota), Open Dashboard, and a status view — all shelling out to the
  `keyflip` CLI with `--json`. Local `.vsix` install (no marketplace yet). Bilingual README.
  Desktop-app/browser logins are machine-bound — re-capture via `onboard`.
  Via MCP: `keyflip_migrate_export` / `keyflip_migrate_import` (both need `confirm:true`).
  No-LAN relay: `keyflip migrate push --url <webdav> --passphrase-file <f>` on the
  source, `keyflip migrate pull --url <same> --passphrase-file <f> [--force]` on the
  target — same encrypted bundle, moved through a WebDAV server (always encrypted;
  pull previews + merges).
- `keyflip transfer serve` (source) ↔ `keyflip transfer pull [<host:port>] --code XXXX`
  (target) — LIVE device-to-device transfer over the LAN, no file or cloud. `serve`
  shows a one-time code (add `--qr` for a scannable terminal QR of the `keyflip://transfer?…`
  pairing URL — zero-dep encoder, decoder-verified) and streams the encrypted bundle only to a
  peer presenting it (single-shot, auto-expires, rate-limited); `pull` auto-discovers the peer via
  a UDP beacon when no host is given, then MERGES (same union semantics; `--force` overwrites).
  **Reverse (push):** `keyflip transfer serve --receive` on the TARGET waits with a code, and
  `keyflip transfer push <host:port> --code XXXX` on the SOURCE sends (with the E2 filters) to
  it — for "send my sessions to my other, listening machine". LAN transfer is TTY/foreground so
  it stays CLI-only; the MCP path for cross-machine is `keyflip_migrate_push`/`_pull` (WebDAV) and
  `keyflip_transfer_relay_pull` (one-shot pull of a `serve --relay` bundle via a synced folder / WebDAV
  URL, using the "<rendezvous>-<key>" code; mutating, confirm-gated, deletes the blob on pickup).
  **INTERNET (relay):** `keyflip transfer serve --relay <dir|url>` ↔ `keyflip transfer pull --relay
  <dir|url> --code <rendezvous>-<key>` keeps the same one-time-code UX but routes the encrypted bundle
  through a **user-controlled, zero-knowledge relay** (a synced folder OR a WebDAV URL, auto-detected).
  The code is two parts: `rendezvous` is the public relay slot; `key` is the AES passphrase that NEVER
  reaches the relay. One-shot (deleted on pickup). No relay of your own? `keyflip transfer relay
  [--dir D --host H --port P --auth-user U --auth-pass-file f] [--allow-open]` hosts a self-contained,
  zero-dep blob store (no Docker/daemon; refuses a public bind without auth unless `--allow-open`).
- **FLEET — one screen for every machine.** `keyflip fleet init --dir <shared-folder>` links this
  machine into a control plane through an **encrypted shared folder** (Dropbox/iCloud/synced dir;
  same fleet passphrase everywhere). Before any folder is set up, `keyflip fleet discover` finds the
  other keyflip machines **on the same LAN** via a UDP multicast beacon (public identity + key
  fingerprint only — no passphrase, safe to print; MCP `keyflip_fleet_discover`). It also ANNOUNCES
  this machine while listening (ON by default; `fleet announce off` to opt out). If multicast finds
  nobody it falls back to `tailscale status --json` and lists online tailnet peers (marked
  `[Tailscale]`). A discovered peer is only reachable — acting on it needs the passphrase AND a
  **pinned** key. **Adding a machine is
  deliberate and two-sided:** never trust a peer on first sight. Pair with `keyflip fleet invite`
  (mints a one-time code, shown once) + `fleet join <host-id> --code <code>` on the other machine +
  `fleet push --accept-join <host-id> --code-file <f>` here; or `fleet trust <machine>` after
  comparing fingerprints. A peer that only publishes shows as `pending`/`unpinned` and its commands
  are IGNORED — offer pairing, don't just trust it.
  `keyflip fleet push [--with-secrets]` publishes this machine's
  status (accounts + cached quota + recent chats with **reply status**: assistant=replied,
  user=waiting) AND applies commands queued for it (consent-gated). An agent can do the same over MCP
  with `keyflip_fleet_push`: `with_secrets` and `apply` are SEPARATE consents, and omitting `apply`
  reports queued switch/save commands as skipped. `keyflip fleet status` (or the
  web `fleet panel`) shows EVERY machine on one screen + flags chats that got a **new reply** since
  last check. `keyflip fleet switch <machine> <account>` queues a remote switch; `keyflip fleet
  send-account <acct> --to <machine> [--from <machine>]` distributes an account — so from machine A
  you can hand machine C's account to machine B; `keyflip fleet collect` gathers every published
  account locally. Everything in the rendezvous is encrypted (nothing plaintext at rest).
  **Origin authentication:** each machine owns an Ed25519 signing key (private key 0600, local only,
  never in the shared folder). Commands are signed; a receiver REJECTS any command whose signature
  doesn't verify against the sender's PINNED key — and a key is pinned only by the invite/join pairing
  above or an explicit `fleet trust`, never on first sight (so a leaked passphrase can neither forge a
  command nor add a machine). If a peer's key later CHANGES it's flagged as possible key
  substitution and its commands are rejected until `keyflip fleet trust <machine>` re-pins the new key
  (consent-gated). (MCP: `keyflip_fleet_status` / `keyflip_fleet_keys` (read), `keyflip_fleet_push` /
  `keyflip_fleet_switch` / `keyflip_fleet_send_account` / `keyflip_fleet_collect` / `keyflip_fleet_trust`
  (need `confirm:true`; push also needs `passphrase_file`).)
- `keyflip consolidate [--watch] [--no-instances]` — union every account's chat index so each shows
  ALL conversations. It covers Claude Desktop's Recents AND Cowork stores in the base app **and in
  every non-running instance clone** (`User Data/…`); a live `instance.pid` is skipped and reported,
  and `--no-instances` limits the pass to the base app. Two accounts can use the same `local_*.json`
  filename for different transcripts — keyflip then falls back to `local_<cliSessionId>.json` rather
  than dropping one, and a `deleted_<id>` tombstone still wins. The desktop app's store is locked
  while it runs, so a one-shot offers to close→sync→reopen the app; `--watch` re-syncs on an interval
  whenever the app is closed. Also runs automatically on a switch. (MCP: `keyflip_consolidate`.)
  Kiro's chat state is keyed by workspace and ChatGPT's conversations are server-side per account, so
  neither has a per-account chat index to merge — but their **logins** are managed
  (`keyflip kiro`, `keyflip chatgpt`).
- `keyflip history` / `keyflip undo` / `keyflip restore <ref>` — keyflip's config/state dir
  is a git repo; every mutation auto-commits (**secrets are git-ignored** — creds/*.cred,
  browser sessions, tokens stay in the OS store), so any change is inspectable and
  reversible. `keyflip versioning [on|off]` toggles it (ON by default; needs `git`).
- `keyflip mcpreg` — register an MCP server once, project it into every agent keyflip can write
  (Claude Code/Desktop, Cursor, Kiro, Gemini CLI, Devin/Windsurf, opencode, Codex); `mcpreg surfaces` names
  each target, its path and why one is skipped. Continue (array shape) and Copilot
  (repo-scoped) are NOT projected — say so instead of writing their files by hand.
  `mcpreg set <set> <server...>` names a set; `run --mcp <set>`, a runner job or `run-job --mcp <set>` starts
  one agent with only those servers.
- `keyflip desktop gateway-experimental <provider>` — experimental: route the Claude
  **desktop app** through a provider gateway (restart the app to apply); `keyflip gateway off` undoes it.

**These all have MCP tools too** (2026-07 parity pass) — an agent can do everything the CLI can:
`keyflip_gateway_status` / `keyflip_gateway_use` / `keyflip_gateway_off`; `keyflip_mcpreg_list` /
`keyflip_mcpreg_set` / `keyflip_mcpreg_enable` / `keyflip_mcpreg_remove`; `keyflip_speedtest` (RANK
a provider's endpoints, read-only — does not change the active URL); `keyflip_share` /
`keyflip_share_apply` (build/import `keyflip://` links); `keyflip_sync_test` / `keyflip_sync_push` /
`keyflip_sync_pull` (encrypted WebDAV account sync); `keyflip_links` / `keyflip_link` (directory→account
pins); `keyflip_transfer_pull` (pull+merge a bundle from a LAN peer running `transfer serve`); and
`keyflip_autoswitch_tick` (one usage-check that may switch at the threshold). Every mutating one needs
`confirm:true`; secrets (WebDAV/passphrase) are passed as `*_file` paths, never inline.
