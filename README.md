# keyflip

**English** | [Türkçe](README.tr.md)

Switch between multiple **Anthropic / Claude Code** accounts with a click (or one command).
Log in to several accounts once, then hop between them without repeatedly logging in and out.

**Cross-platform:** macOS, Linux, and Windows. Pure Node.js, zero runtime dependencies.

[![CI](https://github.com/hakkisagdic/keyflip/actions/workflows/ci.yml/badge.svg)](https://github.com/hakkisagdic/keyflip/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/keyflip)](https://www.npmjs.com/package/keyflip)
[![Node.js](https://img.shields.io/node/v/keyflip)](https://nodejs.org)
[![License: MIT](https://img.shields.io/github/license/hakkisagdic/keyflip)](https://github.com/hakkisagdic/keyflip/blob/main/LICENSE)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](https://github.com/hakkisagdic/keyflip)
[![GitHub stars](https://img.shields.io/github/stars/hakkisagdic/keyflip)](https://github.com/hakkisagdic/keyflip/stargazers)

> **Platform scope.** The core — account switch, providers, sessions, the
> failover proxy, skills, MCP — is **cross-platform** (macOS/Linux/Windows,
> CI-tested on all three). The **desktop-app** features (desktop login swap,
> Cowork, session consolidation, gateway) read the Claude desktop app's data:
> they run on **macOS and Windows** (Linux has no official desktop app).
> Auto-detecting the app's account now has a **Windows path too** (DPAPI +
> AES-GCM via `src/wincrypt.js`, fixture-tested; the exact real-install paths
> still need on-device validation). `keyflip chat` and `keyflip browser` (which
> decrypt `claude.ai` cookies from Claude Desktop or Chrome/Edge/Brave/Arc) now
> run on **macOS and Windows** (DPAPI + AES-256-GCM `v10`/`v11` wired and
> fixture-tested; Chrome 127+ `v20` App-Bound cookies are detected with guidance)
> — see [docs/PORTING.md](docs/PORTING.md).

---

## Why it's safe

- **Your OAuth tokens stay in the OS credential store.** On macOS that's the Keychain; on Linux/Windows it's Claude's own `~/.claude/.credentials.json`. keyflip copies tokens _between_ those slots — it adds no new plaintext token file, and this repository contains **no credentials of any kind**.
- A switch changes only two things: the live credential slot and the account pointer in `~/.claude.json` (`oauthAccount` + `userID`).
- Your session history in `~/.claude/projects` is **account-independent** — it shows up under whichever account is active.

---

## Passkeys & device-bound credentials

Claude (web and the desktop app) now offers **passkey (WebAuthn) sign-in**. What that means for keyflip:

- **A passkey replaces the login step, not the session.** After WebAuthn the client still receives ordinary session credentials — exactly what keyflip saves and swaps. Adding a passkey does not invalidate existing profiles or saved logins.
- **Synced passkeys follow your Apple ID.** On macOS, passkeys created in Safari/Chrome live in iCloud Keychain and already work on every Mac signed into the same Apple ID. keyflip never exports WebAuthn credentials — no transfer is needed or offered. Touch ID is only the local unlock: biometric data never leaves the device and is never part of a capture.
- **Device-bound passkeys and hardware security keys cannot be moved.** If an account is bound to one, the only way onto a new machine is an interactive login there.
- **Desktop-app logins stay machine-specific.** The app's cookies are encrypted with that machine's Safe Storage key, which is why `keyflip transfer` deliberately excludes them (re-run `keyflip add` on each machine instead).

---

## Requirements

- **Node.js ≥ 20** (Claude Code already needs Node)
- The **Claude** app / Claude Code, logged in to the account(s) you want to save
- macOS, Linux, or Windows

---

## Install

**macOS / Linux — one line** (no npm, no sudo; fetches the sources and, on macOS, builds a launcher app, `~/Applications/Keyflip Menu.app`):

```bash
curl -fsSL https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.sh | bash
```

**Windows — PowerShell** (also creates a Start Menu / Desktop shortcut):

```powershell
irm https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.ps1 | iex
```

**Via npm (any OS):**

```bash
npm install --global keyflip                       # from the npm registry
# or straight from git (no registry needed):
npm install --global git+https://github.com/hakkisagdic/keyflip.git
```

**From a clone:**

```bash
git clone https://github.com/hakkisagdic/keyflip.git && cd keyflip && ./install.sh   # or: .\install.ps1 on Windows
```

The installer places the code in `~/.local/share/keyflip`, links `keyflip` into `~/.local/bin`, and adds it to your `PATH`. Uninstall with `./uninstall.sh` (or `npm uninstall -g keyflip`).

---

## First-time setup (find & save your accounts)

The easy way — run the guided wizard and it captures every account for you:

```bash
keyflip setup
```

It saves whatever you're logged in to right now, then loops: sign out and into
your next account (`/logout` then `/login` in Claude Code, or the desktop app) and
keyflip **detects the new login automatically and saves it** — no keypress needed.
Type `d` when you're done. Profiles are named from your email automatically.

Prefer to do it by hand? `keyflip add` saves whatever you're logged in to right now
(one account at a time). On macOS the first Keychain read shows an **“Always
Allow”** prompt — approve it.

---

## Everyday use

Run `keyflip` (or open the launcher: **“Keyflip Menu”** on macOS, **“Keyflip”** on Windows) and pick an account by number:

```
        Keyflip (keyflip)
  Active: alice@example.com

  → [1] alice@example.com
    [2] bob@example.org

  [number] switch   [a] save current   [d] delete   [t] threads   [r] refresh   [q] quit
```

`[t]` opens the **threads** screen: the same task, named, when it is spread over two accounts' sessions
because quota ran out mid-work. It lists every thread with its members — which account each one belongs
to, where its transcript is, how fresh it is, and the exact `cd … && claude --resume …` line that would
continue it — plus `[s]`, which _looks for_ split work instead of asking you to remember it. It is
read-only on purpose: it never reads a transcript body, never writes, never spends quota, and printing a
thread's name is the only way to change one (`keyflip threads create|add|open …`). An unassigned member
is flagged with the fix, because a session keyflip cannot attribute would resume as the _current_
account — that is how a task silently fragments.

If Claude / Claude Code is open, keyflip first asks **“Claude will be closed to switch — continue?”** On **yes** it closes Claude, switches, and reopens it (macOS); on **no** it cancels and changes nothing.

### CLI

```bash
keyflip                       # interactive menu (↑/↓ + Enter)
keyflip onboard [--manual] [--sso] [--console]   # full first-run: sign in per account, point CLI+browser
                              #   at it, sync chats, ask for the next ("p" = API-key provider; --sso = enterprise)
keyflip setup                 # lighter: log in in Claude, keyflip auto-detects & captures
keyflip login [name] [--email x] [--sso] [--console]   # official browser flow, isolated + captured (--sso = enterprise)
                              #   a saved name accepts only its own account: anyone else is refused, nothing is written
keyflip login <name> --long-lived   # one browser click for a ONE-YEAR CLI token (inference-only);
                              #   switches use it when the account's normal login is dead for good
keyflip add [name] [--app] [--dry-run]   # save the logged-in account(s) — CLI + desktop app (--dry-run = plan only)
keyflip browser [status|logout|sync]   # check/reset/restore the browser claude.ai account (extension)
keyflip <name|number>         # switch EVERY surface to that account — CLI, desktop app and the
                              # browser's claude.ai session (so the Chrome extension too); a surface
                              # with no saved login is skipped and named, the rest still switch
keyflip <name> --only cli     # ...just these surfaces: cli | app | browser (comma-separated)
keyflip <name> --restart      # ...close & reopen Claude without asking
keyflip <name> --force-after  # ...close it too, but wait at most 60 s for a working agent, then ask
                              # whether to cut it; no answer in a minute means yes (=<seconds>)
keyflip <name> --force        # ...swap without closing Claude (restart it yourself)
keyflip <name> --browser      # ...also close an open browser that won't restore its tabs (by
                              # default such a browser is skipped, never closed behind your back)
keyflip <name> --dry-run      # ...show the PLAN first: what would be written, what blocks it, and
                              # whether that account can even authenticate — changes NOTHING
keyflip <name> --no-verify    # ...skip the read-back every switch does by default (see `verify`)
keyflip <name> --rollback-on-fail  # ...and if that read-back says the switch didn't land a usable
                              # account, put the previous one back (opt-in: it re-writes credentials)
keyflip next                  # rotate to the next saved account
keyflip next --strategy best  # ...or pick by remaining quota (also: next-available, soonest-reset)
keyflip antigravity [status|list|capture|switch]   # capture/switch Antigravity (agy) Google accounts (Keychain gemini/antigravity), read back; `agy` is an alias
keyflip qoder [status|list|capture|switch]         # the Qoder slot: `keyflip qoder capture <name>` saves the signed-in Qoder account
keyflip provider catalog      # built-in presets (Z.AI, Kimi, DeepSeek, MiniMax, OpenRouter, Ollama…)
keyflip provider add <id> --key-file -                    # ...a preset needs only a key
keyflip provider add <name> --base-url <url> --key-file - # ...or save any 3rd-party endpoint
keyflip provider models <id|name>   # ask the endpoint what it really serves (GET /v1/models)
keyflip use <name>            # route Claude Code to a provider (keyflip provider off = back)
keyflip doctor                # health check: secrets-in-git, orphaned sessions, versioning, config, login, endpoints, desktop app session, auto-update state, background services (installed? loaded? when did each last run?)
                              #   add --history to also scan every blob keyflip ever committed for a reachable secret
keyflip backup now|list|restore <n>   # snapshot keyflip metadata (no secrets)
keyflip usage --history       # per-account usage trend + failover events
keyflip usage --providers     # usage/limits across OTHER AI tools on this machine (Codex/Gemini/Cursor/Copilot/OpenRouter + Claude, and EVREN and other OpenAI-compatible sources from the x-ratelimit-* headers keysmith records) — the CodexBar-style monitor
keyflip quota [--json]        # unified quota table across Claude, Antigravity pools, API credits (whole numbers), and local providers (used shown first)
keyflip quota record <tool> <acct> <pool> --used N [--left N] [--resets ISO] --source ui|manual   # record a UI or manual quota reading
keyflip pools [--json]        # EVERY quota pool in one reading (Claude 5h/weekly/Fable, agy, Kiro, Codex, Command Code, keysmith caps, Qoder, API credits): used first, then left, expiry, "will expire unused"
keyflip pools record --source api --account A --pool P --unit usd --left 68.24 --expires ISO | --no-expiry   # a hand-read figure (exact cents)
keyflip pools record --console <file|->   # take in Console credit readings (one JSON line per account)
keyflip pools --compute [--line]   # computing power only: Kaggle GPU/TPU hours, Colab units, this Mac's GPU and Neural Engine load, and what is idle (docs/POOL-PACE.md)
keyflip config set pools.allocations '{"kiro": "coding"}'   # what each account is for, shown on its rows (<source>[:<account>])
keyflip pools usable <source>[:<account>] [--json]   # answer from saved readings whether a pool can take a job now (exit 0 usable/unknown, exit 1 blocked, no readers/network)
keyflip pools pick <source> [--json]   # the account that can take the next job (exit 0 its name, 1 none and why, 2 unknown source)
keyflip pools watch           # one agent pass: read all, keep history, raise/close the pool exceptions (the refresh daemon runs it hourly)
keyflip exceptions [--open] [--json]   # exception log for agents (needs-relogin, desktop-pending-long, ui-only-quota, all-exhausted, …)
keyflip agent [status|rehearse|abort|ab]   # inspect/rehearse/abort the journaled Desktop agent switch flow and run shadow decision A/B replay
keyflip handover <acct> [--close-old]   # open a SECOND Claude window on that account (open -n clone) without closing the first (macOS); see docs/DESKTOP-SWITCH.md
keyflip api status            # the monthly Claude API credit a Max/Team plan grants its linked Console org
                              #   (Admin key reads usage; the balance shown is an estimate)
keyflip status                # which account each surface is on (CLI + desktop app)
keyflip verify [acct] [--usage] [--live]   # would switching there WORK right now? reads the stored/live
                              # token expiry, the app cookie capture (its session cookie + its expiry),
                              # the token cache and the browser capture age — never a secret value
keyflip health [--json]       # every login of every provider (Claude CLI/app/browser, Kiro, Antigravity,
                              # Codex, Gemini, Copilot, Qoder, keysmith): kind, expiry, last renewal,
                              # renews without you or not, next action; NEEDS YOU = a sign-in within 72 h
keyflip state [--json]        # the daemon's last health snapshot + open "needs you" notices (1/day/login)
keyflip renew --long-lived <acct>   # one click for a one-year CLI token: that account stops needing sign-ins
keyflip restore-capture <acct> --surface app|cli|browser [--from <date>] | --list
                              # put back a saved Claude login; a capture that cannot sign in never replaces
                              # a good one, and a re-capture (add, switch, browser capture) keeps the old
                              # one first (last 5 per account+surface)
keyflip refresh [acct|--all]  # revive stored OAuth tokens; refuses while a Claude is running them
                              # (rotating one under a live session logs a surface out)
keyflip refresh --schedule [--at 04:30] | --unschedule | --schedule-status
keyflip freshness [--json]    # how old every saved login is: CLI token + claude.ai sign-ins (alias: age)                              # put `refresh --all` on a nightly timer (launchd/cron) — tokens expire on
                              # the calendar, not on the day you switch; run it unattended while idle
keyflip chains [acct] [--tighten [--apply]]   # what one login is MADE of: which store each capture was
                              # copied from, who can renew each part (the tool / keyflip on switch / a fresh
                              # capture / only a human), and what is stale, shared or world-readable.
                              # Stats only — it never reads a secret and never queries the Keychain
keyflip list [--usage]        # accounts; --usage adds each one's 5h/7d utilization
keyflip autoswitch            # watch usage; auto-swap the CLI account at a threshold
keyflip link [name|--remove]  # map this directory tree to an account for `run`
keyflip shell-init <bash|zsh|fish>   # print a shell hook so `cd` auto-activates the pinned account (eval "$(keyflip shell-init zsh)")
keyflip group [list|tag <acct> <g…>|untag <acct> <g>|members <g>]   # tag accounts into pools; `next --group <g>` rotates within one
keyflip budget [status|set <acct> --5h N --7d N|clear <acct>]   # usage-% ceilings + breach/near-breach alerts (reads the usage cache)
keyflip notify [status|set --webhook URL --events a,b,c --command PATH|test|off]   # push alerts on quota/switch/fleet-reply/job-lost (webhook, macOS banner, local command)
keyflip import-env [<file>] [--dry-run] [--env]   # import provider endpoints from a .env file / the environment (keys never printed)
keyflip log [--tail N] [--grep S] [--since ISO]   # view the action/audit log
keyflip run-job "<prompt>" [--group g] [--strategy best]   # ORCHESTRATOR: run a prompt headless on the best-headroom account (isolated)
keyflip jobs [list|run|clear] · keyflip fanout "<prompt>" --accounts a,b,c   # job queue + run the same prompt across N accounts
keyflip cost [status|predict <acct>|by-project|rates [model]|prices [--refresh]]   # spend/utilization, time-to-limit prediction, per-repo attribution, rate cards, live price table
keyflip tier [<acct> <tier|auto>]   # each account's plan (free/pro/max/… ) and whether the proxy may route a model to it
keyflip team <publish|pull|members|add-member|remove-member> --dir <shared> --pool <n> --passphrase-file <f>   # ENCRYPTED team pool with roles
keyflip policy <list|allow|deny|remove|default|check> [--cwd D --account A --group G]   # constrain which account a directory may use
keyflip vault <status|use op|bw|vault|off>   # store credentials in 1Password / Bitwarden / HashiCorp Vault
keyflip route <list|explain <model> [--strategy cost|latency|composite]|set <model> <provider>|clear|arbitrage on|off> · keyflip cache <status|purge>   # model routing/arbitrage + response cache
keyflip post --to <webhook> [--status]   # post status/events to Slack/Discord/generic webhook
keyflip swarm <run "<cmd>"|ping <url>|drain --allow-exec|results>   # run a command across YOUR OWN enrolled fleet machines (exec is consent-gated; argv-array, no shell)
keyflip config <list|get <k>|set <k> <v>|unset <k>>   # one validated home for settings (E4)
keyflip ui [--fleet]          # full-screen TUI: accounts · provider usage (u) · fleet (f) · a searchable COMMAND PALETTE (p) so nothing has to be memorized
keyflip codexbar              # bridge to a locally-installed CodexBar usage monitor: align its tracked providers with keyflip's (reads no secrets)
keyflip brain "<intent>"      # OPT-IN: turn plain language into a proposed plan of keyflip steps you approve one-by-one (Gemini; only PROPOSES, never runs on its own)
keyflip surfaces              # detect other AI tools on this machine (Cursor/Gemini/Codex/Copilot/opencode/Aider) — read-only
keyflip license <status|trial|usage|activate <file>|deactivate>   # offline plan (Ed25519-signed, no phone-home)
keyflip run <name> [-- args]  # PARALLEL session: that account in THIS terminal only
keyflip add <name> --token <file|->   # headless import of a raw credential
keyflip mcp [--setup]         # MCP server over stdio so agents can drive keyflip
keyflip panel [--open]         # local web dashboard: key figures, accounts+quotas, activity calendar, memory constellation, sessions
keyflip panel --export <f> [--anon]   # write a share-safe STATIC snapshot (no session content, no secrets)
keyflip menubar [--install]   # menu-bar/tray plugin — macOS xbar/SwiftBar, Linux GNOME Argos/KDE kargos: account+quota at a glance, click-to-switch
keyflip statusline install    # show active account + quota in the Claude Code prompt
keyflip install-skill         # install the keyflip skill into every agent on this machine
keyflip sync [test|push|pull] --url <webdav> --passphrase-file <f> [--allow-partial]
                              # encrypted account backup on WebDAV. push refuses when any
                              # account's credentials could not be read, so a short bundle never
                              # replaces the remote. --allow-partial pushes the rest and names
                              # the skipped accounts; nothing readable is still refused
keyflip export [file|-]       # back up accounts to a file (CONTAINS SECRETS)
keyflip import <file|->       # restore accounts from an export (--force overwrites)
keyflip migrate export <file> # bundle accounts + providers + transcripts + memory + config (MCP + settings)
                              #   select a subset: --sessions <id,id> / --search T / --newer-than 7d / --only-sessions
                              #   add --agents (memory) and/or --agent-config (MCP/settings, redacted) for other AI agents
                              #   or --agent-config-secrets to carry the REAL keys between your own machines (encrypt it!)
keyflip agents                # list other agents' memory + config keyflip can carry (Cursor/Gemini/Codex/Copilot/opencode/Aider; secrets redacted)
keyflip settings [show|get <k>|set <k> <v>]   # view/edit ~/.claude/settings.json (rides `migrate` to other machines)
keyflip retention [--json]    # which apps delete their own chat history, and after how long (Claude Code: 30 days by default)
keyflip retention fix [--confirm]   # Claude Code: set cleanupPeriodDays to 36500 (plan only without --confirm; backup first)
keyflip migrate import <file> # MERGE that bundle into this machine (union; --force overwrites)
                              #   file bundles STREAM (metadata first, then 128 KiB transcript chunks;
                              #   per-record AES-256-GCM with --passphrase-file) — large histories are fine
keyflip migrate push --url <webdav>   # relay the bundle to another machine via WebDAV (encrypted; in-memory, >256 MB refused)
keyflip migrate pull --url <webdav>   # pull + MERGE it on the other machine (--force overwrites; in-memory, >256 MB refused)
keyflip transfer serve [--qr] # LAN: show a one-time code (+ scannable QR) + stream the encrypted bundle to a peer
keyflip transfer pull --code X # LAN: auto-discover the peer, pull + MERGE (or pass <host:port>)
keyflip transfer serve --receive   # LAN: WAIT to receive a pushed bundle (reverse direction)
keyflip transfer push <host> --code X   # LAN: SEND your bundle to a listening machine (with E2 filters)
keyflip transfer serve --relay <dir|url>   # INTERNET: same code UX, bundle goes through a synced folder / WebDAV relay (not the LAN)
keyflip transfer pull --relay <dir|url> --code <rendezvous>-<key>   # INTERNET: pull + MERGE from the relay (one-shot; deleted on pickup)
keyflip transfer relay [--dir D --host H --port P --auth-user U --auth-pass-file f]   # host your OWN zero-dep relay (no server needed)
keyflip fleet init --dir <shared-folder>   # FLEET: link this machine into a control plane (encrypted shared/synced folder)
keyflip fleet discover   # find other keyflip machines on this LAN (UDP multicast; no shared folder needed)
keyflip fleet push [--with-secrets]   # publish this machine's status (accounts+quota+chat state) + apply queued commands
keyflip fleet status | panel   # see EVERY machine on one screen — accounts, quota, "reply arrived?" (panel = web dashboard)
keyflip fleet switch <machine> <account>   # switch a REMOTE machine's account (applied on its next push)
keyflip fleet send-account <acct> --to <machine> [--from <machine>]   # distribute an account (e.g. C's account to B, from A)
keyflip fleet collect         # gather every account published across the fleet onto this machine
keyflip fleet keys            # audit every machine's signing-key fingerprint (ok / CHANGED / unpinned)
keyflip fleet trust <machine> # re-pin a machine's signing key AFTER a legitimate re-key (see "Fleet — origin authentication" below)
keyflip consolidate [--dry-run] [--watch] [--no-instances]  # union every account's + clone's chat index so each shows ALL conversations
                                                 #   --dry-run prints the plan only (works while the app is open)
keyflip remove <name|number>  # delete a saved account: its logins and their backups (confirms; --force to skip)
keyflip logout [--browser] [--desktop]   # sign OUT of the live session(s) — saved accounts are kept
keyflip history | undo | restore <ref>   # git-versioned config: inspect / undo / roll back any change (secrets never committed)
keyflip doctor --history      # is a secret still readable from an OLD commit? (scan every blob; reports kind, never content)
keyflip scrub-history [--apply]  # remove them from history (dry-run first; bundle backup + git-filter-repo; --include-tracked to touch live files)
keyflip secrets list | tolerate <path> [--kind K] | untolerate <path>  # which findings are EXPECTED (a free/rotated/dead key): ends the alarm and the rotation nag, never the clean-up
keyflip reset [--soft]        # FACTORY reset: DELETE all keyflip data (--soft keeps accounts)
keyflip uninstall [--purge]   # remove keyflip from this machine (--purge also deletes data)
keyflip upgrade               # update keyflip itself (detects how it was installed)
```

### Encrypted account sync (`sync`)

`keyflip sync push --url <webdav> --passphrase-file <f>` encrypts saved accounts (AES-256-GCM) and
PUTs them to WebDAV. `sync pull` shows the remote snapshot, writes a local safety backup, then applies
it. `sync test` only checks that the URL answers.

Push refuses, before any network call, when any account's credentials could not be read (locked
keychain, store error) and names those accounts. A short or empty bundle must not replace the remote
backup. `--allow-partial` pushes the accounts that could be read and prints the skipped names; a push
with nothing readable still refuses. The MCP tool `keyflip_sync_push` takes the same opt-in as
`allow_partial`. A scheduled push that used to upload a partial bundle now fails until that flag is set.

### Internet transfer — the relay (zero-knowledge)

`transfer serve`/`pull` also work **across the internet**, keeping the same one-time-code UX. Instead of
a direct LAN socket the encrypted bundle travels through a **relay you control**, auto-detected from
`--relay`: a **synced folder** (Dropbox/iCloud/Drive/Nextcloud) or a **WebDAV URL**. The relay is
**zero-knowledge** — it only ever holds ciphertext. The one-time code is `<rendezvous>-<key>`: the
`rendezvous` half is a public, random lookup handle (the relay slot); the `key` half is the AES
passphrase and **never reaches the relay**, a URL, or a log. The bundle is deleted on pickup (one-shot).

No relay of your own? keyflip can **host one for you** — a self-contained, zero-dependency blob store, no
Docker, no daemon: `keyflip transfer relay --host 0.0.0.0 --auth-user me --auth-pass-file pass.txt` on a
box both machines can reach, then point `--relay http://<that-host>:8788/kf --user me --pass-file pass.txt`
at it from each side. (It refuses to bind a public interface without auth unless you pass `--allow-open`.)

### Fleet — adding a machine (pairing, no silent trust)

A machine is **never trusted on first sight**. Publishing into the folder only makes a peer
_visible_ (`pending` on `push`, `unpinned` in `fleet keys`); its commands are ignored until its key
is pinned. Two ways to pin:

- **`keyflip fleet invite` / `keyflip fleet join <host-id> --code <code>`** — the inviter mints a
  one-time code (shown once, ~15 min) and writes an invite file **encrypted with that code**; the
  joiner opens it with the code, pins the inviter, and writes a code-encrypted join back; the
  inviter's next `fleet push --accept-join <host-id> --code-file <f>` pins the joiner. Both ends pin
  only a key proven by the code — a leaked passphrase alone can't add a machine.
- **`keyflip fleet trust <machine>`** — after comparing the fingerprints by hand (`fleet keys`).

A pinned key that later **CHANGES** is a conflict (possible key-substitution) and is never
overwritten silently.

### Fleet — finding the other machines (LAN discovery)

The rendezvous folder works anywhere, but it needs a path set up on every machine and a sync
round-trip before peers show up. On one network there is a faster way: `keyflip fleet discover`
sends and listens for a **UDP multicast beacon** and lists the keyflip machines that answer — no
shared folder configured yet, no passphrase. It also **announces this machine** while it listens
(ON by default; `keyflip fleet announce off` or `--no-announce` opts out). The beacon carries
**public identity only** (machine id, display name, and the short SHA-256 fingerprint of the Ed25519
signing key) — never the passphrase, a private key, or a command — so the listing is safe to print.
A discovered peer is only _reachable_: acting on one still needs the passphrase AND a pinned key
(pair it as above). If multicast finds nobody, `fleet discover` falls back to `tailscale status
--json` and lists online tailnet peers (marked `[Tailscale]`) — same public-identity rules, useful
for machines that are never on one LAN. If neither transport finds anyone, it says so and the
shared folder stays the fallback.

### Fleet — origin authentication

The fleet coordinates machines through an **encrypted shared folder**, so the passphrase alone can't
prove _who_ queued a command. Each machine therefore owns an **Ed25519 signing key**: the private key
never leaves the machine (`0600`, never the shared folder, never argv); the public key is published in
its status. Every queued command is **signed** and bound to its recipient, and a receiver **rejects**
any command whose signature doesn't verify, is addressed to another machine, or comes from a peer
whose key **changed** (a possible key-substitution attack). A peer's key is pinned only by the
**invite/join pairing** (see above) or an explicit `fleet trust` — never on first sight — so a leaked
passphrase can neither forge a command NOR add a machine. Audit the pins with `keyflip fleet keys`;
after a machine legitimately re-keys (fresh install / reset) re-pin its new key with
`keyflip fleet trust <machine>` (it prints the new key's fingerprint to verify out-of-band first).

Global flags: `--json` (machine-readable stdout — one JSON object, `schemaVersion: 1`,
human text to stderr; ideal for scripts/status lines) and `--debug` (verbose log).
`ccs` works as a short alias. A passive "new version available" notice appears at
most once a day (never blocks a command).

### Reliability guarantees

- Every mutation runs under a **cross-process lock** — two keyflip invocations
  can't interleave a switch.
- A switch is **transactional**: the account pointer is rolled back if the live
  credential write fails, so a half-switched state never survives.
- Stored blobs are **validated** before restore; corrupt profiles are refused
  with a clean re-add message instead of being restored.
- Expiring OAuth tokens are **refreshed automatically** on switch (skipped when a
  live Claude session owns the credential; failures warn loudly).
- A locked macOS Keychain reads as **"keychain locked"** (not "no credentials"),
  with 5s timeouts; profile storage falls back to files so you can keep working.

### Third-party endpoints — providers (`provider`, `use`)

Accounts are your Anthropic **subscriptions** (OAuth). **Providers** point Claude
Code at a _different API endpoint_ — a relay, a corporate gateway, AWS Bedrock,
OpenRouter, anything Anthropic-compatible — by patching the `env` block of
`~/.claude/settings.json`, which Claude Code **hot-reloads, so no restart is
needed**.

```bash
keyflip provider catalog        # 19 presets: Z.AI/GLM, Zhipu, Kimi, DeepSeek, MiniMax, Qwen, Ark,
                                # OpenRouter, OpenAI, Gemini, xAI, Mistral, Groq, Together,
                                # Fireworks, Anthropic and local Ollama / LM Studio / llama.cpp
keyflip provider add zai --key-file -          # a preset needs nothing but the key (catalog picks the URL)
keyflip provider add my-gw --from deepseek --key-file -   # preset under your own name
keyflip provider add openrouter --base-url https://openrouter.ai/api/v1 --key-file -   # any endpoint
keyflip provider fork zai zai-test              # duplicate a provider config (copies key; --no-key skips it)
keyflip use zai                 # route Claude Code to it
keyflip provider off            # back to your subscription (OAuth)
keyflip provider list           # what's saved / active
keyflip provider models zai     # what does the endpoint actually serve? (GET /v1/models)
keyflip speedtest openrouter    # time the endpoints, use the fastest
keyflip test openrouter         # one real request: is auth working?
keyflip test --all              # test every saved provider in parallel (4 at a time; non-zero exit if any fail)
keyflip doctor                  # health check: secrets-in-git + orphans + versioning + config + login + endpoints + desktop app session + is the desktop app really signed in + auto-update state + every background service (installed / loaded / last output)
```

- Each preset records whether it speaks the **Anthropic API** (Claude Code can be
  pointed at it directly) or the **OpenAI chat API** (needs an Anthropic-compatible
  gateway/shim, or is for router/cost use only) — `provider use` warns in the
  latter case instead of silently breaking the CLI. Model names drift, so
  `provider models <id>` queries the live list; `--model default=…` overrides.
- Bare `keyflip provider add` on a terminal opens a numbered, category-grouped picker.
- The **API key is a secret** → stored in the OS credential store, never in the
  metadata file and never on the command line (read it from stdin/a file).
- Switching only touches the keys keyflip manages; your own `settings.json`
  (hooks, plugins, model overrides, other env) is preserved, and `provider off`
  removes _exactly_ what was injected.
- Experimental and unsupported: `keyflip desktop gateway-experimental <provider>` does the same for
  the Claude **desktop app** (restart the app to apply); `keyflip gateway off` restores it.

### The monthly API credit (`api`)

Since 7 Oct 2026 a Claude **Max** or **Team** subscription also carries a monthly
**Claude Platform (Console) API credit**: Max 5x $100, Max 20x $200, Team per seat
(capped at $500). The claude.ai account links exactly **one Console organization**
(claude.ai → Settings → Billing → API credits → _Link organization_); the credit
refreshes each billing cycle, never rolls over, and is spent before prepaid funds.

`keyflip api` follows that credit for every account you save:

```bash
keyflip api add hakkisagdic --plan max20x --cycle-day 8 --admin-key-file -   # Admin key on stdin
keyflip api orgs hakkisagdic      # the orgs that admin key can see (pick the linked one)
keyflip api status                # per org: grant, spent this cycle, what is left
keyflip api status --json --offline
keyflip api set hakkisagdic --balance 137.42   # manual mode: record what the Console shows
keyflip api remove hakkisagdic
```

- The **Admin API key is a secret** (`sk-ant-admin01-…`, Console → Settings → API
  Keys) → stored in the OS credential store (`keyflip:admin-key` / `api:<account>`),
  never in the metadata file, never on the command line. It is sent to exactly one
  host: `api.anthropic.com`.
- The Console shows the true remaining balance, but **no API reads it** — so
  `status` reads the Admin **cost report** for the current cycle and subtracts:
  _the number shown is an estimate_ (grant − spent), labelled as one. Plan grants
  are known (`--plan`); a **Team** org must be told its grant once (`--grant`).
- **Individual orgs have no Admin API at all** ("The Admin API is unavailable for
  individual accounts" — the admin-keys page 404s there), so those accounts run in
  **manual mode**: `api add` without `--admin-key-file`, then read the Credits
  balance in the Console and record it with `api set <account> --balance <usd>`.
  Each reading is one entry in `api-accounts.json` (a number and a timestamp —
  never a secret, capped at 200); `status` prints the last balance, the trend
  since the previous reading and the reset date, no network needed. Re-adding
  the account later (e.g. to attach a key) keeps the readings.
- `--cycle-day` is the day of month the credit lands (default `1`); set it to the
  account's subscription renewal day and the cycle window is always right.

### Find & resume past conversations (`sessions`, `resume`)

Your Claude Code transcripts (`~/.claude/projects`) are account-independent, so
keyflip can browse and search all of them in one place and resume any one in its
original directory.

```bash
keyflip sessions --search "oauth"     # search all Claude Code conversations (preview, cwd, id)
keyflip sessions --here               # only sessions started in this directory
keyflip resume 3                      # print the resume command for list item #3
keyflip resume <id> --run             # launch `claude --resume <id>` in its dir
keyflip sessions rebind <old> <new>   # re-link a project's chat history after you renamed/moved its folder
keyflip sessions assign <id> <account>   # continue a session under another account (resume --run) — without switching profiles
keyflip sessions attribute            # guess each UNASSIGNED session's account from keyflip's own switch timeline (dry run; --apply to write)
keyflip threads                        # ONE name for the sessions that are the same task, ACROSS accounts (pointers, never a copy)
keyflip threads suggest                # find work that is ALREADY split over 2+ accounts — no guessing ids
keyflip threads create <slug> --title "…"   # then: keyflip threads add <slug> <session-id|--chat uuid> [--account <name>]
keyflip threads show <slug> [--timeline] [--md]   # the thread as one merged, chronological view (--md = the document only)
keyflip threads open <slug> [--run]    # resume where the thread last stopped, as the account that owns it
keyflip threads where <id> | remove <slug> <id> | drop <slug> -y   # locate / unlink / forget the NAME (transcripts are untouched)
keyflip threads mirror <slug> | unmirror <slug>   # opt-in: write the merged conversation text to thread-mirror/ (needs `config set threads.mirror true`)
keyflip send <id> "<message>" [--as <account>] [--fork]   # inject a message into a session (steer/continue it headlessly)
keyflip sessions archive <id|--older-than 30d>   # move old transcripts into keyflip (gzipped); unarchive restores them
keyflip sessions distill <id>   # summarize a chat into a durable keepsake (via the chore model — see `keyflip llm`); browse with `keyflip memory`
keyflip sessions compact <id> [--apply]   # shrink a transcript: elide bulky tool output, keep the conversation (dry-run default)
keyflip sessions scrub <id> [--apply] [--categories …] [--llm-url URL]   # redact PII (email/phone/TCKN/card/IBAN/IP/secrets + custom + optional local LLM) — dry-run default, backs up on --apply
keyflip sessions delete <id> [--hard]   # delete a conversation — archives first (recoverable) by default; --hard is a permanent unlink
                                    # refuses a session a running `claude --resume` process holds (--allow-running overrides)
keyflip sessions backups [--apply]  # find rebind's hidden .keyflip-bak duplicates; --apply removes ONLY the ones
                                    # proven redundant (byte-identical in the live key AND the session id re-landed elsewhere)
keyflip sessions empty [--apply]    # list project folders holding zero files; --apply prunes them. memory-only and
                                    # sidecar-only keys are reported by kind and never removed
keyflip sessions edit <id> <delete-message|redact-message|truncate-after> <n> [--apply]   # surgical JSONL edits (backs up; keeps the file valid)
keyflip sessions export <id> [--format md|html|json]   # export a chat as a clean, shareable doc (offline review / archive)
keyflip foreign <session-file> [--format md|html|json]   # normalize ANOTHER agent's session (message-event JSONL — Claude Code/opencode/Gemini/Qoder CLI — / Cursor SQLite / generic JSON / Copilot YAML / Aider MD) into the same view
keyflip handoff [--to claude|cursor|kiro|opencode|windsurf|generic] [--out CONTINUE.md]   # emit a CONTINUE-PROMPT so a NEW AI tool resumes THIS project from .keyflip/ (context, tasks, decisions, rules, last checkpoint) without re-reading everything
keyflip dream [--older-than 30d] [--archive] [--apply]   # "dreaming": distill (+ archive) old chats in one pass; dry-run by default
keyflip recall "<query>" [--answer]   # search ALL your chats (BM25; --semantic=embeddings; --answer = a cited synthesis by the chore model)
keyflip dream schedule [--at 03:00] | unschedule | status   # run the dream nightly, unattended (launchd/cron)
keyflip llm [status|set --provider claude|ollama|openai [--model M] [--base-url U] [--key-env NAME]|test [--timeout ms]|off]   # which model runs those chores — and whose quota it burns
keyflip cowork --search "exam"        # browse Claude desktop Cowork sessions (all accounts)
keyflip chat                          # list claude.ai Chat (experimental) — `--as <acct>` reads another account
keyflip chat get <short-id|title>     # read one cloud conversation (the short id from any listing works)
keyflip chat search "<words>"         # find a cloud chat by title
```

**What can be browsed across accounts:** Claude Code sessions and **Cowork**
sessions are stored locally per account — keyflip reads and (on switch)
consolidates both so every account sees them all. **claude.ai Chat** lives in the
cloud, server-side per account, and `keyflip chat` reads it with a **claude.ai
session cookie**. It is **experimental** (undocumented API) and cookie-bound:

- The session is found for you, and every listing prints where it came from: the
  desktop app's own cookie, else a browser signed into claude.ai (current desktop
  builds keep `sessionKey` in memory and only write analytics cookies, so the app's
  on-disk jar is often _not_ the usable one), else that account's saved snapshot.

**Consolidation spans the base app _and_ its keyflip clones.** Claude Desktop writes
its Recents/Cowork pointers into per-account `<accountUuid>/<orgUuid>/` folders;
each `keyflip instance` clone carries its own copy under
`~/.keyflip-instances/<tool>/<slug>/User Data/`. `consolidate` unions every account
folder across all of those stores, so a chat opened in one clone shows up in the base
app and every other clone. Two accounts can legitimately use the same `local_*.json`
filename for different transcripts: instead of silently dropping one, keyflip falls
back to `local_<cliSessionId>.json`, and a `deleted_<id>` tombstone still wins. A
clone with a live `instance.pid` is skipped (the app owns its index and rewrites it
on exit) and named in the result; `--no-instances` limits the pass to the base app.
The merge only ever adds files, and backs each store up first.

**Kiro and ChatGPT need no consolidation.** Kiro keeps chat state inside one IDE profile,
keyed by workspace (`User/workspaceStorage/<hash>/state.vscdb`, plus
`User/globalStorage/kiro.kiroagent/artifacts/sess_*`), not by account — switching accounts
swaps credentials while the local history stays in place. ChatGPT keeps conversations
server-side per account (like claude.ai Chat) and its local data root
(`~/Library/Application Support/Codex`) is shared, so there is no per-account chat index to
merge. keyflip manages ChatGPT's _login_ (`keyflip chatgpt`), not its chat history.

- `--as <account>` reads ANOTHER saved account's chats from its **captured browser
  session** (`~/.config/keyflip/browser-sessions/<name>__<browser>.sql`, then the
  app snapshot at `app/<name>.cookies`) without switching anything — so you can
  search and read the other account's cloud history from here. If it reports no
  saved session, sign into claude.ai in a browser as that account and run
  `keyflip browser capture <account>` once (`browser sync` is the opposite — it puts a
  saved session back into the browser). Every keyflip switch also refreshes the login
  _and cookie_ of the account it leaves.
- One Chromium **profile** holds exactly one claude.ai account, so two accounts need two
  profiles to be live at once. keyflip sees every profile (`Default` stays `chrome`;
  others appear as `chrome-<ProfileDir>`, e.g. `chrome-Profile-2`), captures and restores
  each one under its own id, and a switch quits/reopens the browser once for all of them.
  `keyflip browser status --browser chrome` covers every profile; pass a full id to
  narrow to one.
- The **Claude in Chrome extension** follows claude.ai by itself, so keyflip moves the cookies and
  leaves the extension alone. It keeps its sign-in only in the memory of the running browser and
  signs in from the browser's claude.ai session; for an account it has not seen before it asks once
  in its side panel. keyflip cannot see whether it is signed in.
- A **403 means the Cloudflare clearance went stale** — not that you are logged out.
  `keyflip chat --flush` closes and reopens the app once, then retries.
- Search matches chat **titles**; message bodies are in your local transcripts — use
  `keyflip recall "<query>"` for full-text.
- Cookies are machine-bound (the browser's own safeStorage key): a snapshot decrypts
  only on the machine and browser that captured it. Use `keyflip transfer` for the
  portable credentials.

(App preferences, `design/`, worktrees etc. are global/empty — nothing per-account to migrate there.)

### Kiro — its CLI and IDE logins are separate (`kiro`, macOS)

Kiro is the first non-Claude surface keyflip manages. It keeps **two unrelated
logins**: the CLI's token + device registration in the macOS Keychain
(`kirocli:odic:*`), and the IDE's `~/.aws/sso/cache/kiro-auth-token.json` plus the
`<clientIdHash>.json` registration next to it. keyflip captures each surface on
its own, so a saved account is a real pair of credentials — not "whatever token
happened to be on screen":

```bash
keyflip kiro status          # live CLI email/expiry + IDE expiry/hash, and saved accounts
keyflip kiro capture [name]  # save both surfaces (--cli-only / --ide-only to narrow; an IDE login of unknown owner needs the name)
keyflip kiro capture <name> --from <folder>   # save a login that a switch kept aside under kept-logins/
keyflip kiro switch <name|n> [--dry-run] [--force] [--no-verify]
keyflip kiro usage [name]    # latest quota block from the IDE's own q-client.log
keyflip kiro list            # saved accounts and each surface's expiry
keyflip kiro import <slug>   # migrate an old keyflip:surface:kiro:<slug>:* capture
keyflip kiro remove <name> --force
keyflip kiro apikey add <account> --keychain-service <service-name>   # record an existing Keychain item (name only)
printf '%s' "$KEY" | keyflip kiro apikey add <account> --key-file -     # or store a key in a keyflip-owned item
keyflip kiro apikey list     # account, service, present yes/no (never the value)
keyflip kiro apikey test <account> [--timeout 60]   # headless kiro-cli check: PASS/FAIL + category
keyflip kiro apikey exec <account> -- <command>   # run it as that account: the key goes only to its KIRO_API_KEY (keyflip-owned keys only)
keyflip kiro apikey remove <account> [--delete-item]  # --delete-item only for keyflip-owned items
keyflip kiro apikey list --length   # also the byte length of keyflip-owned items (off by default: nothing is read)
```

Captures live in `~/.config/keyflip/surfaces/kiro/<account>/` (0600, under the
already git-ignored `surfaces/`), and `meta.json` holds no secrets. The CLI value
never travels through argv: keyflip replaces the item with `security`, the way
`kiro-cli` does, and gives the value on stdin (`docs/KEYCHAIN.md`). The login in
place is replaced only when a saved copy holds it. A switch reads both surfaces back
byte-for-byte; a positive `whoami` mismatch rolls the write back. So does a saved CLI
login that `kiro-cli` refuses: the previous login comes back, the command says so, and
automatic switching leaves the refused one alone for 24 hours or until you capture it
again (`keyflip health` lists it). No answer (offline) is no refusal: the switch stays,
marked as not verified. `--no-verify` skips the question. Quit Kiro first
— a running `Kiro`/`kiro_cli_desktop` holds the session and may rewrite it on
exit, so the command refuses without `--force`.

The surfaces can share one refresh chain: a refresh in the IDE can invalidate the
CLI token and vice versa. keyflip stores each surface's own bytes, but a fully
independent chain per surface still needs one browser login each (#33). An
expired capture is shown as `EXPIRED`; switching to it will need a fresh login.

### Antigravity (`agy`) and Qoder (4 Dec 2026, FAB-2262)

**agy holds one Google login at a time**: the Keychain item `gemini` / `antigravity`, a go-keyring value
(`go-keyring-base64:` + base64 of JSON with the token and `id_token_email`). It has no account switcher and no
login subcommand (sign-in is `/login` inside the TUI), and `agy usage` reads only the account that is signed in.
keyflip therefore keeps one saved copy per Google account and moves the Keychain item between them:

- Add an account: sign in to it inside `agy`, then `keyflip antigravity capture <name>` (one name per Google
  account; a second name for the same e-mail is refused). The e-mail on every row comes from the login itself.
- `keyflip quota` shows each saved account as rows (Gemini, Claude and GPT, credits). The **signed-in** account is
  read live (every agent tick, at most every 10 minutes); the other accounts show their last reading with its age,
  because agy cannot read an account that is not signed in.
- Switching: `keyflip antigravity switch <name>`, or automatically: `autoswitch.surfaces` containing `antigravity`
  (threshold `autoswitch.antigravity.threshold`) and the tool agent (`agent.switchTools`, tool `antigravity`) move
  agy when the active account's Gemini pool is spent, never while `agy` runs (the move waits), never to an account
  whose own last reading is spent. A move saves the live login back first (agy refreshes its token in the
  Keychain), writes the target, reads the Keychain back and compares the e-mail; a miss puts the previous login back.
  A login in place that is not saved stops the switch (`--force` replaces it), and the account that is signed in
  already keeps its live login, which is newer than the saved one.

**Qoder** has a provider slot, not yet a second account. `qodercli` has no usage command and keeps no usage file,
so there is no quota reading and the agent never moves it on its own until a reader exists. To add an account:

    qodercli            # sign in with /login
    keyflip qoder capture <name>

`keyflip qoder list|status|switch|remove` work on the saved accounts. A capture made with the default config is
identity-only (name, e-mail, plan) and a switch says so; once the files that hold the login are known, set
`keyflip config set qoder.authPaths <file>,<file>` (relative to the home folder), sign in again and re-capture:
captures then copy those files (0600), a switch writes them back and reads `qodercli status` to confirm the e-mail.

### ChatGPT + Codex — one shared login (`chatgpt`, all platforms)

ChatGPT.app and the Codex CLI authenticate with the **same file**:
`~/.codex/auth.json` (or `$CODEX_HOME/auth.json`, mode 0600). It holds the OAuth
tokens — and, after an API-key login, `OPENAI_API_KEY`. The id_token carries the
account e-mail, plan and account id, which is what keyflip reads. The app's on-disk
cookies are **not** a credential here: they contain only Cloudflare/analytics entries.

```bash
keyflip chatgpt status          # live e-mail/plan/expiry + saved accounts, never a token value
keyflip chatgpt capture [name]  # save the live login (auto-named from its e-mail)
keyflip chatgpt switch <name|n|email> [--dry-run] [--force] [--no-verify]
keyflip chatgpt refresh [--force]   # rotate now; --force ignores the 24h threshold
keyflip chatgpt list            # saved accounts and each token's expiry
keyflip chatgpt backups         # auth.json snapshots from past switches/refreshes
keyflip chatgpt backups restore <n|file> [--dry-run] [--force]
keyflip chatgpt remove <name> --force
```

`codex` is an alias for `chatgpt`. Captures live under
`~/.config/keyflip/surfaces/codex/<slug>/`: `auth.json` at 0600 plus a secret-free
`meta.json` (e-mail, plan, account id, expiry — never a token). A switch backs up the
live file, captures the outgoing login best-effort, writes the stored bytes, then
reads them back (raw content + e-mail identity). It refuses while ChatGPT/Codex is
running unless `--force`, because the app caches tokens and rewrites the file on exit.

**A bad switch is undoable.** Every switch and token refresh first copies the live
`auth.json` into `~/.config/keyflip/backups/` (newest 10 kept). `keyflip chatgpt backups`
lists them by account e-mail/plan/expiry — never a token — and
`backups restore <n|file>` writes one back, backing up the current live login first, so
the restore is itself reversible. It refuses while ChatGPT/Codex runs unless `--force`
and reads the file back to verify.

**Refresh is live-only and lineage-safe.** Access tokens last about ten days (observed
as short as five). The background refresh daemon (`keyflip refresh --daemon-start`)
checks every five minutes and rotates the **live** file once it is within 24 hours of
expiry — never while ChatGPT/Codex runs. If a saved capture holds the exact refresh
token that was just spent, it is updated too, so a switch back does not replay a dead
token. Dormant captures are never refreshed on their own: one lineage per account, no
two refresh tokens fighting each other. A capture that was already stale before this
feature still needs a fresh sign-in (its old refresh token was spent by the app); a
failed refresh leaves the file untouched and reports the provider error; `refresh`
also says when it deferred (not due / running / no refresh token). The nightly
`refresh --schedule` covers the Claude OAuth tokens; `keyflip chatgpt refresh` is the
one-shot for this login.

### Command Code — one login for the CLI and the VS Code extension (`commandcode`)

Command Code (`cmd`, npm package `command-code`) keeps **one** credential file,
`~/.commandcode/auth.json` (mode 0600), and both the CLI and its shipped VS Code
extension read that same file — so one switch flips both. keyflip stores the whole
file per account, which also carries that account's BYOK provider keys
(`{ <providerId>: { type: 'api', key } }`) beside the login. `userName` is a
username, not an e-mail, and it is the label; the key is never printed.

```bash
keyflip commandcode status            # live login, BYOK providers, model, cmd on PATH?, saved accounts
keyflip commandcode capture [name]    # save the live auth.json (auto-named from userName)
keyflip commandcode switch <name|n|user> [--dry-run] [--no-verify]
keyflip commandcode list
keyflip commandcode backups           # auth.json snapshots from past switches/restores (newest 10)
keyflip commandcode restore <n|file> [--dry-run]
keyflip commandcode remove <name> --force
```

Captures live in `~/.config/keyflip/surfaces/command-code/<slug>/`: `auth.json` at
0600 plus a secret-free `meta.json` (username, user id, key name, provider ids,
timestamps — never a key). A switch backs up the live file, captures the outgoing
login, writes the stored bytes and reads them back (raw bytes + user id/name); a
mismatch reports the backup to roll back to. **Already-running `cmd` sessions keep the
old login until restarted** — the file is read at startup.

Two things keyflip cannot flip for you:

- **The web dashboard** (`commandcode.ai/billing`, `/usage`) is a separate browser-cookie
  login. Sign in there once per account, by hand.
- **`COMMAND_CODE_API_KEY` in your shell** takes precedence over `auth.json`, so a
  switch would look like it did nothing. `status` warns when it is exported.

`cmd` installed under a version-managed Node (fnm/nvm) is only on PATH for that Node
version; `status` reports where it lives and which `fnm use`/`nvm use` fixes it.
Command Code's `~/.commandcode/projects/<slug>/*.jsonl` sessions are also searchable —
see `keyflip conv --app command-code` and `keyflip foreign --list`.

### Which model runs the chores (`llm`)

`dream`, `sessions distill` and `recall --answer` are housekeeping, not the work you are paying a
subscription for — yet by default they shell `claude -p`, which burns the **active account's** quota,
and a nightly `dream schedule` will keep doing that unattended at 03:00. `keyflip llm` makes the
choice explicit and reversible:

```bash
keyflip llm                                   # who runs the chores, and what it costs
keyflip llm set --provider ollama --model qwen2.5:7b-instruct   # local, free, nothing leaves the machine
keyflip llm set --provider openai --base-url https://your-gateway/v1 --key-env GW_KEY --model NAME
keyflip llm test                              # one tiny call, to prove it answers before a batch runs
keyflip llm off                               # back to the default (`claude -p`)
```

- Providers: `claude` (the Claude Code CLI, active-account quota), `ollama` (local, defaults to
  `http://127.0.0.1:11434/v1`), `openai` (any OpenAI-compatible endpoint — a gateway on an API key).
- **An endpoint key is never stored.** `--key-env` takes the _name_ of an environment variable and
  keyflip reads its value from your shell at call time. The state directory is a git repo, so a
  stored key would be a leaked key; a key-shaped value passed to `--key-env` is refused outright.
- Every chore prints `distills via <provider> <model> — <cost>` **before** it spends anything, and
  the keepsakes it writes record which model produced them. `dream schedule` receipts the provider it
  was installed with, and `keyflip doctor` warns if that ever diverges — or if a nightly job is still
  running on the subscription.
- One-off reroute without touching shared state: `KEYFLIP_LLM_PROVIDER=ollama keyflip dream --apply`
  (also `KEYFLIP_LLM_MODEL`, `KEYFLIP_LLM_BASE_URL`, `KEYFLIP_LLM_KEY_ENV`) — what a cron entry uses.
- `ollama pull <model>` first (or point `--model` at one you already have); `keyflip llm test` proves
  the endpoint answers. A cold local model spends minutes loading weights, so the self-test waits 3
  minutes — raise it with `keyflip llm test --timeout 300000` or pick a smaller model.

### Nothing expires on its own (`refresh --schedule`)

A Claude OAuth access token lives about **eight hours**, so an inactive account expires between switches
unless something renews its refresh grant ahead of time. The scheduled refresh keeps every inactive
saved account alive so usage checks, autoswitch, and failover never hit a dead token:

```bash
keyflip refresh --schedule                      # launchd (macOS, every 15m + RunAtLoad) / crontab (Linux, */15)
keyflip refresh --schedule-status               # installed, loaded, interval, last run, per-account results
keyflip refresh --unschedule
keyflip config set refresh.leadMinutes 60       # lead window (5..240 minutes, default 60)
```

- **What is refreshed and how often:** `com.keyflip.refresh` runs `keyflip refresh --all --due` every
  **15 minutes** (and immediately on login/wake via `RunAtLoad`). Any saved OAuth profile whose access
  token is expired or within the lead window (default **60 minutes**, configurable via
  `refresh.leadMinutes`) is refreshed and its rotated refresh token is verified on read-back. Accounts
  with `--long-lived` inference tokens (no refresh token) are reported as `long-lived` and never call
  the token endpoint. It calls **no model and spends no quota**.
- **What is never touched:** The live login (`Claude Code-credentials` / `setLive`), any profile sharing
  the live refresh token's fingerprint, and any account currently held by a running session
  (`inUseAccounts`) are **never** modified (`held`), while all other saved accounts are refreshed even
  when Claude Code is running. Each account refresh serializes with `keyflip switch` under the
  cross-process lock and re-reads the stored blob after acquiring the lock.
- **How failures retry and alert:** Transient errors (`429`, `5xx`, network timeouts) retry twice within
  a run and back off exponentially (`5, 10, 20, 40, 60` min in `refresh-state.json`, overridden after
  5 minutes once a token is already expired). A rejected refresh token (`400/401 invalid_grant` ->
  `dead`), a storage verification failure (`persist-failed`), or the 3rd consecutive transient failure
  sends a de-duplicated `token-refresh` notification (including a macOS desktop banner with
  `keyflip login <name>`) and is flagged by `keyflip doctor`, `keyflip status`, and `keyflip list`.
- **Other tools have their own clocks.** The ChatGPT/Codex access token (~10 days) is rotated by the
  separately installed refresh daemon (`keyflip refresh --daemon-start`, every 5 minutes) within 24
  hours of expiry — never while ChatGPT/Codex runs. `keyflip chatgpt refresh` does it once by hand;
  the nightly schedule above stays Claude-OAuth-only.
- **Expired with nothing to rotate is a doctor failure, not a silent surprise.** A ChatGPT/Codex
  capture whose token has expired with no refresh token left (or apikey mode) will not work at
  switch time; `keyflip doctor`'s **chatgpt/codex captures** row names the slugs, the expiry times
  and the one fix — sign in once, then `keyflip chatgpt capture <slug>`. The daemon also logs that
  dead set once (per set, not per tick) so it surfaces in `~/Library/Logs/`-adjacent daemon output.

### Is anything actually running unattended? (`keyflip doctor`)

A scheduled job is a promise, and promises rot: launchd can be holding a plist one day and not the
next (a logout, a moved repo, an edited file), a laptop that sleeps at 04:30 never runs the nightly
one, and every symptom arrives weeks later as a stale search answer or a dead token. So `doctor`
inventories every unattended job it can install — `dream`, `refresh`, the expiry `daemon`, the
conversation index — and asks three separate questions of each:

```bash
keyflip doctor                    # → "2 of 4 scheduled — dream: off · refresh: nightly at 04:30 · spoke 9 h ago …"
keyflip doctor --json | jq '.checks[] | select(.name=="background services") | .services'
```

- **Installed** (the file keyflip wrote is there), **loaded** (launchd/cron is actually holding it) and
  **spoke** (when its log last changed) are three different facts, and only the last two mean the job
  is working. `installed + NOT LOADED` is a warning with the exact command that re-installs it.
- Silence is judged against the cadence the job was _installed_ with: an index scheduled every 30
  minutes that has said nothing for a day is failing, while one that was installed ten minutes ago is
  simply not due yet. A `KeepAlive` daemon has no cadence, so it is never blamed for being quiet.
- A conversation index older than a day with no job to refresh it is its own warning — that index
  answers questions about yesterday's chats.
- Each job's own view remains available: `keyflip conv index --schedule-status`,
  `keyflip refresh --schedule-status`, `keyflip dream status`, `keyflip refresh --daemon-status`.
  Over MCP, `keyflip_doctor` returns the whole inventory as structured `services` rows.

### How old is each sign-in? (`keyflip freshness`)

The other half of a login cannot be renewed: the claude.ai `sessionKey` that the desktop app and the
browser hold lasts a fixed **28 days from the moment a human signed in**, and claude.ai may refuse an
older one sooner with "Sign in again". No refresh call exists for it. What keyflip can do is measure it
and warn before it bites:

```bash
keyflip freshness            # per account: cli token, app sign-in, each browser sign-in — age + days left
keyflip freshness --json     # the same, machine-readable (alias: keyflip age)
```

- Ages come from the cookie jar's creation/expiry **timestamps** (read from a private copy of the jar);
  no cookie value is ever read or printed.
- When the app answers a restored sign-in with "Sign in again" (`session_stale_relogin` in Claude's
  `main.log`), keyflip notices it right after the switch and in the nightly `refresh` run, records how old
  that sign-in was under `freshness/` in the state dir, and warns from then on at the youngest age that
  was ever refused. The threshold is learned from your own machine, not hardcoded.
- The same measurement appears as a `keyflip doctor` row (**claude.ai sign-in age**) and in the switch
  plan, which warns when the account you are switching to has an aging saved app sign-in.
- The fix is always the same, and only a human can do it: sign in once in Claude as that account, then
  `keyflip add <account> --app`. The app must be signed in as that account: keyflip attaches the login
  to an existing account only when it can confirm it is that account.

### Is a secret still readable in the past? (`doctor --history`, `scrub-history`)

keyflip versions its state directory with git, so every config change is recoverable — and so, once, was
every secret that slipped past an ignore rule. Checking what is tracked **today** is not enough:
`git rm --cached` stops future commits from carrying a file, but the commit that already recorded it
still resolves the old blob in full. That residual is what has to be provably clean before keyflip starts
mirroring chat transcripts, because transcripts are where people paste keys.

```bash
keyflip doctor --history          # scan every blob ever committed; report KIND, never content
keyflip scrub-history             # the plan: which path, which kind, how many commits hold it
keyflip scrub-history --apply     # bundle backup → git-filter-repo → re-scan as proof
keyflip memory audit [--apply]    # the same scan over keyflip's distilled keepsakes
```

- **A report is never a copy.** A finding carries the path, the secret _kind_ (`anthropic-api-key`, `jwt`,
  `private-key-block`…), the blob id, its size and how many commits still hold it — so the terminal, the
  log file and any agent reading the output stay clean.
- **A capture under a secret path counts even when its bytes match no known shape**, because a format the
  scanner does not recognize is still a credential file.
- **A path still tracked today is left alone** unless you pass `--include-tracked`: dropping a live file
  from history also drops it from the working tree. And a match resting only on the generic long-hex
  shape is marked `[weak match]` — a 64-hex `userID` is an identifier, not a reason to destroy a file.
- `--apply` **refuses** if `git-filter-repo` is not installed (a hand-rolled partial rewrite can corrupt
  the repo), writes a `git bundle` of the current history first and refuses to continue if that bundle
  does not verify, then re-scans and says whether the history is provably clean.
- Two things it cannot do for you: the bundle holds the secrets until you move or delete it, and **the
  credentials themselves must be rotated** — a removed secret that is still valid is not a fixed secret.
- `memory audit --apply` redacts in place and keeps each original as `<key>.md.pre-scrub` (0600, and
  `pre-scrub` is a registered secret extension, so that copy is never versioned or backed up). A redacted
  keepsake is still in git history until `scrub-history` runs.
- Over MCP: read-only `keyflip_history_audit` + `keyflip_memory_audit`, and confirm-gated
  `keyflip_history_scrub` + `keyflip_memory_redact`.

#### "I already know about that one" — the toleration policy (`secrets`)

Not every finding is a problem. A free Google AI key, a JWT whose session expired weeks ago, a capture of a
throwaway account — all genuinely secrets, none worth an alarm. And the same ✗ reprinted on every scan for a
thing the user already decided is exactly the noise that trains everyone to skim past the finding that _is_
a problem. `keyflip secrets` is how you say "expected" once, in a file, instead of in every scan.

```bash
keyflip secrets list                 # every finding and every rule, plus what each rule silences
keyflip secrets list --alarms        # only what is still an alarm
keyflip secrets tolerate "surfaces/codex/x/auth.json" --kind jwt --note "session expired"
keyflip secrets tolerate --kind google-api-key   # a kind that is fine wherever it turns up
keyflip secrets untolerate <path>    # the alarm comes back
```

- **A toleration ends the ALARM, never the clean-up.** A tolerated path stays in `scrub-history`'s plan and is
  still removed from history; what stops is the ✗ and the rotation advice. There is deliberately no option that
  means "leave this secret in the past" — that is not a policy, it is a leak with a config file.
- **A rule names a path and a kind, never a value** — matching on a value would put a fingerprint of the secret
  into the git-versioned state repo. `--note` text is redacted before it is stored, and `secrets-policy.json`
  itself is _not_ a secret path, so it travels with `keyflip backup` and is reversible with `keyflip undo`.
- **Refused by design:** an unknown `--kind` (it would silence nothing, and the surviving alarm would look like
  a bug), and a bare `*` with no kind — that is not a policy, that is the scanner being switched off. `*` never
  crosses a directory boundary, and a `*`/trailing-`/` rule is printed with its **reach**, because it also
  covers anything NEW at that path.
- **It fails closed.** A corrupt or unreadable policy applies no rules, says so, and every finding stays an
  alarm; malformed rules are dropped but counted.
- **Keepsakes are never silenced.** `memory audit` has no policy: a distilled "my key is sk-ant-…" is text
  keyflip wrote _about_ you, not a file you chose to keep.
- `doctor --history` counts alarms, not findings, and adds a dim line for what your policy silenced — so a
  clean headline can always be explained. Over MCP: `keyflip_secrets_policy` (read-only) and
  `keyflip_secrets_tolerate` (`action=tolerate|untolerate`, confirm-gated).

### What is one login actually made of? (`chains`)

An account is never one file. It is a live credential **plus every copy keyflip has taken from it**:
an OAuth profile, the desktop app's token cache _and_ its session cookie, a browser cookie snapshot, a
provider API key, a third-party capture under `surfaces/`. Those copies form a graph, and three
properties of that graph decide whether a switch will work — none of which any earlier command could
see, because each looks at one file while the truth lives in the relationships between them:

- **Renewal.** The app's `oauth:tokenCache` is _derived_: the app re-mints it by calling `/authorize`
  with its `sessionKey` cookie. So the cookie is the chain's real root, and nothing renews it but a
  human. A token blob can look perfectly healthy while the account behind it is dead — which is
  exactly what "I switched and the app just shows the sign-in screen" is.
- **Staleness.** A capture is a copy of a store that kept moving. If the source's mtime is newer than
  the capture's, restoring it restores the past.
- **Sharing.** One browser profile, or one app cookie jar, holds exactly **one** account's session.
  Every capture taken from the same store competes with all the others: logging into Chrome as one
  account silently makes that account's snapshot of the others untrue.

```bash
keyflip chains                 # the whole map, plus every structural finding
keyflip chains work            # one account: what it holds, who renews it, where it bottoms out
keyflip chains --tighten       # what is world-readable in the state repo (dry run)
keyflip chains --tighten --apply   # chmod 600 those files, then re-scan as proof
```

- **It never reads a secret.** The map is built from paths and `stat()` results — size, mtime, mode.
  It also never spawns `security … -w`, because printing a Keychain item is the only way to prove it
  exists; those locations are reported as `exists: null` (unprobed) instead. And it writes **nothing**
  into the git-versioned state repo, so it cannot leave a fingerprint of a value in history.
- **Findings, not complaints.** Each risk names its own fix (`re-capture it while that account is
logged in`, `keyflip add <name>`, `keyflip chains --tighten`), and `high` items sort first. Only a
  secret keyflip itself left readable beyond your owner can turn the `doctor` row red — four accounts
  sharing one Chrome profile is structural reality, and a permanent ✗ over it would train you to
  ignore the ✗.
- **`--tighten` is bounded on purpose**: files inside the state repo, in the secret path set only.
  Chrome's own cookie DB being 644 is normal (macOS protects it above the filesystem layer), so it is
  never touched and never warned about.
- The CLI `--json` and the MCP results carry repo-relative or `~/`-relative paths only
  (`publicNode`/`publicRisk` strip the absolute ones), so pasting the map into an agent transcript
  does not map your filesystem for it.
- Over MCP: read-only `keyflip_chains` (+ optional `account`), confirm-gated `keyflip_chains_tighten`.
  `keyflip doctor` gained a **credential chains** row that runs this map on every diagnosis.

### One task across accounts (`threads`)

A quota runs out mid-task, you switch, and the same job is suddenly three objects: a Claude Code
session under gmail, another under yahoo, and a claude.ai chat nobody can point at. `keyflip threads`
gives that work **one name**. A thread is a _pointer file_, `~/.config/keyflip/threads/<slug>.json`,
listing session ids and chat uuids plus the account each belongs to — it is not a container, so
switching accounts stops fragmenting the work, and `keyflip chat`'s piece-by-piece reach becomes one
named task.

```bash
keyflip threads suggest                    # what is ALREADY split over 2+ accounts, per project folder
keyflip threads create dugum-acmak --title "Düğüm açmak" --session 1a2b3c4d
keyflip threads add dugum-acmak 9f8e7d6c --account yahoo   # a prefix is fine — it stores the full id
keyflip threads add dugum-acmak 3b0c…e1a4 --chat            # a claude.ai chat is a member too
keyflip threads show dugum-acmak --timeline                # one chronological conversation, with provenance
keyflip threads open dugum-acmak            # where the work last stopped, as the account that owns it
keyflip threads where 1a2b3c4d              # which threads contain this session
keyflip threads drop dugum-acmak -y    # forgets the NAME; every transcript and assignment stays
```

- **Pointers, never copies.** The transcript stays where Claude wrote it. Nothing duplicates, and
  deleting, corrupting or migrating a thread cannot lose a message — only a name. `keyflip threads
show --md` prints the merged document without writing anything.
- **`[t]` in the menu is the same store, read-only.** The account switcher has a threads screen: every
  thread, its members, which account each belongs to, where its transcript is, how fresh it is, and the
  exact `cd … && claude --resume …` line that continues it — plus `[s]` for split work it can _find_. It
  never reads a transcript body, never writes, never spends quota; naming and un-naming stay on the CLI,
  because a thread is the one thing an account switch can silently fragment.
- **It finds the split instead of making you enumerate it.** `suggest` groups recent sessions per
  project folder and reports the folders where **two or more named accounts** worked, minus what a
  thread already covers — so the list shrinks as you name your work. One account plus unassigned
  sessions is _not_ reported: that is an account nobody assigned, not a switch (assign it with
  `keyflip sessions assign <id> <account>`).
- **`sessions attribute` guesses the account instead of making you assign every session by hand.** It
  reconstructs your switch timeline from keyflip's own action log (account names + timestamps only —
  it reads no transcript) and proposes the account each unassigned session was worked on: `high` when
  the session's whole span sits inside one account's window, `low` and **flagged** when it crosses a
  switch. Nothing is written without `--apply`, and an applied guess is stored as a guess — the
  threads screen shows it as `yahoo (inferred)` until you confirm it with `sessions assign`.
- **The merge says where it stopped being complete.** Each turn keeps its member and account
  (`↪ from yahoo · session 9f8e7d6c`); undated turns stay a front group rather than being sorted
  between decisions; a cloud chat contributes no turns offline and is listed under `unavailable` with
  the `keyflip chat get …` command that would read it; and a member cut off by `threads.mergeMaxMiB`
  (default 8 — transcripts here run to 24 MB) is counted as capped, not silently short.
- **Conversation text on disk is opt-in and doubly gated.** `threads mirror` only writes
  `~/.config/keyflip/thread-mirror/<slug>.md` when `keyflip config set threads.mirror true` **and** the
  call agree; that directory is a registered secret dir (0600, never versioned, never backed up, never
  synced, excluded from `migrate`), and the mirror still refuses if the state repo has a git remote.
  Nothing copies transcript prose into a pointer file, either — the first prompt of a session is where
  a pasted API key lives.
- **Names are filenames, so they are normalized.** `düğüm` → `dugum`, `../secrets/x` cannot escape
  `threads/`, and an ambiguous prefix is refused rather than guessed. A corrupt or hand-edited thread
  is reported by `list` and blocks a write; `keyflip doctor` has a **threads** row for unreadable
  files, members with no resolvable account, and the mirror being on.
- Over MCP: read-only `keyflip_threads` (list / `slug` / `timeline` / `suggest` / reverse `id`) plus
  confirm-gated `keyflip_thread_create|add|remove|drop|mirror`. MCP results **and** every `--json` payload
  come back with paths relative to the state repo or `~/.claude/projects` — never the user's home path,
  because that output is meant to be pasted into an agent transcript. A resume command's `cwd` stays
  absolute (running it needs that, and a working directory is not a secret), and the human output keeps
  real paths so you can open them.

### Every tool's chats, searchable (`conv`)

Claude Code writes `~/.claude/projects` (main sessions plus `<sid>/subagents/agent-*.jsonl`), Claude Desktop Cowork logs `local-agent-mode-sessions/**/audit.jsonl`, Codex writes `~/.codex/sessions` (sometimes zstd-compressed), Kiro writes both `~/.kiro/sessions/cli` and its IDE store, Cursor keeps three separate stores (the editor's `state.vscdb`, the `cursor-agent` CLI's content-addressed `~/.cursor/chats`, and the `agent-transcripts` mirror), opencode writes SQLite `~/.local/share/opencode/opencode.db`, VS Code Copilot Chat writes `User/workspaceStorage/*/chatSessions/*.jsonl` (+ `emptyWindowChatSessions`), Copilot CLI writes `~/.copilot/session-state/*/events.jsonl`, Grok writes `~/.grok/sessions/**/chat_history.jsonl`, Antigravity writes `~/.gemini/antigravity-cli/brain/<UUID>/**/transcript.jsonl` (indexed under `gemini`), Qoder writes `~/.qoder/projects` (main sessions plus `<sid>/subagents/agent-*.jsonl`), Traycer writes `~/.traycer/epic-chat-transcripts/<epic>/*.txt` (strict read-only allow-list; inner format NEEDS-VERIFICATION, `chat-search.db` parked), Factory's Droid CLI writes `~/.factory/sessions/<project>/*.jsonl`, the Warp terminal keeps its newest 200 local agent conversations in `warp.sqlite` (on macOS keyflip reads only its own copy of those chats, made by `keyflip conv pull --app warp`; both new readers follow the published formats and are NEEDS-VERIFICATION on a real install), chats that ran in Warp's or Factory's cloud are on no disk until `keyflip conv pull` copies them, and Command Code/Aider each have their own. Sub-agent transcripts are indexed as separate `surface: "subagent"` conversations carrying `parentId`, counted on their own `<app> (subagent)` lines in `conv status` so parent totals never double-count, and labelled `<app> (subagent)` in `conv search` (included by default; pass `--no-subagents` to hide). `keyflip conv`
reads **all of them** into one canonical shape — id, app, surface, title, cwd, timestamps,
`{role, text, ts, tools}` messages — with the host apps' harness noise stripped:
`<system-reminder>`, `<task-notification>`, `<command-name>` plumbing, environment contexts and
`<pasted_content>` wrappers (including the malformed closing tags some hosts emit) never reach the
index or an export. Sources are read-only; keyflip never writes into any tool's store.

```bash
keyflip conv list --app claude,codex --since 7d   # browse: id prefix, app, age, message count, title
keyflip conv list --account yahoo                 # only the chats that account worked on
keyflip conv index --no-embed                     # parse only into chunks keyflip owns (incremental)
keyflip conv index --embed --embed-batch 8 --embed-pause-ms 500 --max-embed 300   # + local Ollama bge-m3, throttled for shared GPUs
keyflip conv index --schedule --interval 30        # keep it current unattended (launchd on macOS, cron on Linux)
keyflip conv search "database migration"          # BM25 now; hybrid once vectors exist
keyflip conv search "database migration" --account gmail   # …and only that account's chats
keyflip conv search -- git push --force           # after a bare -- everything is the query, dash words too
keyflip conv search "database migration" --mine   # …and only what you typed (no answers, tool output, reminders)
keyflip conv context "database migration"         # a ready-to-paste RAG block with cited sources
keyflip conv show a7dc93d0                        # read one chat, noise stripped
keyflip conv feed --since 21d --min-turns 2       # recent chats as JSON lines for another program: what you typed and the last answer, masked
keyflip conv pull --since 21d                      # copy chats that ran in Warp's or Factory's cloud here, with your WARP_API_KEY / FACTORY_API_KEY; the other conv commands then read them
keyflip conv pull --app warp                       # on a Mac: also copy Warp's own local chats (no key needed; click Allow if macOS asks)
keyflip conv export --all --obsidian --out ~/Documents/Vault
keyflip conv transfer a7dc93d0 --to codex         # a handoff bundle for another AI tool
keyflip conv backup --to /Volumes/Backup          # copy the index and its pictures and files; --check tries it out, conv restore puts it back
keyflip conv index --writes                       # also keep the masked inputs of file-writing tool calls (Write, Edit, heredocs)
keyflip conv writes search "MAVIKEDI-4711"        # which file did an agent write that text into, and when
keyflip conv writes paths                         # every file an agent wrote, with its write count
keyflip conv why HEAD --score                     # which conversations wrote what this commit contains; --score rates each session
keyflip conv file ./notes.md --history            # every recorded write of that file, in time order
keyflip conv file ./notes.md --at 2026-12-01T10:00:00Z --out notes.md   # rebuild it as of a moment
```

- **Cursor: one conversation per composer, never one per database file.** A single `state.vscdb` holds
  every chat on the machine, so the editor store is read chat by chat — the chat list from the
  `composerHeaders` table on recent builds and from `composerData:` KV rows on older ones, each bubble
  from its own `bubbleId:` record. `fullConversationHeadersOnly` is treated as what Cursor actually
  draws: a bubble it marks `isRenderable:false` is not part of the transcript, and a listed bubble whose
  text is gone is **counted**, not invented. Tool cards and thinking steps are kept as tools (from
  `toolFormerData` on new builds, `capabilities` on old) and a tool card whose payload did not survive
  still names a turn, labelled rather than guessed. The `cursor-agent` CLI has its own store
  (`~/.cursor/chats`, content-addressed blobs plus a meta record) and mirrors each session into
  `agent-transcripts/*.jsonl`; the mirror is recognised by session id and indexed once, from the richer
  copy. Cursor is not installed on the machine these readers were written on, so the tests pin the
  contract on fixtures built from the shipped app's own format — not a captured live store.
- **A store that cannot be read never passes for an empty one.** `conv index` names every store it could
  not read (too large, unreadable, gone) as a **skipped source with a reason**, and a store that yielded
  chats but whose `-wal` sidecar could not be replayed as a **warning** — never both, and never silence.
- **Warp on a Mac is read from a copy that only you renew.** Warp keeps its file in its own app container, where
  macOS asks before another program may read it and holds that program until somebody answers. So no scan (index,
  search, feed, MCP, dashboard, scheduled runs) opens it: run `keyflip conv pull --app warp` in a terminal and click
  Allow if macOS asks. It copies the conversations only (what was said, tool names, title, folder, ids, times), one
  small file per chat. Warp's sign-in, its terminal output and the rest of that database are never written to disk by
  keyflip, not even for a moment. The copies stay under `<config dir>/cloud-chats/warp-local/` (`0600`, never
  versioned, backed up or synced), and chats that Warp deletes later stay readable from them. A chat that cannot be
  read is left out and counted; the others are copied. `conv status` says when Warp was never copied or has written
  since. On Linux and Windows the file is read in place.
- **A chunk is a question and the answer it got.** Turns are never cut apart: a user message and
  everything the assistant said before the next question stay in one chunk instead of a fixed
  1,400-character window, so a retrieved answer still carries the question that produced it. On a live
  1864-conversation index that removed the orphaned `Assistant: …` chunks — 15,392 of 122,611 (12.6%)
  before, 15 of 117,033 after. A turn too long to keep whole is split with overlap and every piece keeps
  a short copy of its question, so the middle of a long answer is still findable by what was asked.
- **What a chunk contains — and what it deliberately leaves out.** The index holds the conversation:
  a user turn and the answer it got. Tool calls are kept by **name** (`tools`), and tool results are
  not indexed at all — the Claude/Qoder, Codex, Kiro and Gemini readers drop them, and a turn that
  held nothing but a tool result is skipped. The one exception is Cursor, whose store keeps a tool's
  payload inside the message: it is still exported verbatim (an error string or a path is what you
  search for), but the indexed text is capped at 800 characters, labelled `Tool output:`, and the
  message is marked `machine`, so one `cat` of a large file cannot own dozens of chunks. Measured
  here: of 801 sampled chunks, 6 (0.7%) carry any tool marker — command output is effectively not in
  the vector store, which is the point: it is long, machine-formatted and repeats the prompt.
- **Attached files are kept beside the pictures.** A PDF or another file that you attached to a message of Claude Code,
  Cowork or Codex leaves a label in the text (`[file: application/pdf, 1.2 MB, offer.pdf, #…]`) and its bytes in
  `<config dir>/images/`, like a screenshot. `keyflip conv image <hash>` finds it, and an export links it. The text of a
  project file named with `@` goes masked into the raw layer instead, and a file that the chat only points to (an id, a
  link) is labelled `not embedded`. Chats indexed before get theirs once with `keyflip conv index --force-images`;
  `conv verify` names those that still wait. The same goes for what you paste into Droid, opencode, Cursor, Copilot CLI,
  VS Code chat, Grok CLI, Command Code and Kiro IDE. When a message only names a place, keyflip reads the file there if
  it is the app's own copy, and never a file of your projects. Warp's attachments are not read.
- **The same paragraph is shown once.** Forked and resumed sessions repeat earlier turns verbatim. `conv search`
  keeps one copy, names the other conversations in `alsoIn` and counts the folded copies in `collapsed`
  instead of spending several page slots on one answer.
- **Search that tells the truth about how it ranked.** Lexical is BM25 with a light stemmer and exact
  document frequencies. `--embed` computes vectors with a local Ollama by default (or `KEYFLIP_EMBED_URL`;
  text sent to a remote endpoint is secret-redacted first). Hybrid fuses both lists with reciprocal rank
  fusion, weighted by the embedding model: with the small models the lexical list leads and a vector-only
  hit can never push a BM25 hit off the page, with Qwen3-VL-Embedding the vectors lead (`--json` shows the
  `weights` used) — and when no vectors exist, the result is labelled `lexical` with a note, never
  silently "hybrid". `search` builds the index once on first use so the very first query just works.
- **Deep search is an option (`conv search --rerank`).** A local model reads your question with each of the best 15
  hits (`conv.rerankCandidates`) and the page is ordered by both opinions, the search's and the model's. It is off until
  `conv.rerankUrl` names a server of this machine; `conv.rerankModel` is the model name passed to it. Any server fits
  that takes `{ model, query, documents }` and answers `{ results: [{ index, relevance_score }] }`, a reranker or a
  classifier that says how likely a piece answers the question. No server, or a late one, gives the normal page with a
  line that says why.
- **What the search is actually worth, measured.** A frozen set of 84 developer-style queries (written by
  a local model from a random _message_, never from a chunk, so no chunk boundary is favoured) over this
  machine's 1,869-conversation / 117,503-chunk index: BM25 reaches **hit@1 0.49 · hit@5 0.83 · MRR 0.63**,
  the vector list alone **0.24 · 0.43 · 0.32**. On developer transcripts the rare term beats the meaning,
  so hybrid at the shipped 1:0.25 weight lands exactly on the BM25 numbers, and every heavier semantic
  weight is worse (1:0.5 → hit@1 0.46, 1:1 → 0.45, 1:2 → 0.25). That is the small models; the weight
  depends on the model. Qwen3-VL-Embedding gets 1:2 once at least 99 % of the searched chunks have a
  vector: over 193 questions and about 8,000 chunks the 8B model scores hit@1 0.720 · hit@5 0.917 ·
  hit@10 0.953 · MRR 0.804 that way, against 0.497 · 0.710 · 0.777 · 0.606 at 1:0.25.
  The turn-grouped chunking is ranking-neutral by design — a turn index and a window index differ by one
  or two queries in 84 — and what it buys is the text you get back (the question is always with the
  answer) plus the duplicate folding: without it **9.3 % of page slots repeat a paragraph the page
  already showed** (78 of 840 slots over the same 84 queries), and folding turns every one of those into a
  named `alsoIn` twin instead of a wasted slot. Vectors cost real CPU: a full scan-and-embed of 117,033 chunks took
  **2 h 35 min** here (nomic-embed-text), which is why the index embeds incrementally and keeps the
  semantic list of the small models deliberately light.
- **Which account worked on a chat — and how keyflip knows.** Every conversation row carries an
  `account`, from two sources in strict order: what YOU said (`keyflip sessions assign <session> <account>`)
  wins over what keyflip inferred. The inference is keyflip's own switch timeline — `active -> <profile>`
  for Claude Code, `kiro -> <slug>` and `codex -> <slug>` for those surfaces, read from the action log —
  and a chat's life is placed inside the window of the account that held most of it. Each surface keeps its
  OWN timeline, so a Kiro switch can never relabel a Claude session. The label always travels with the
  answer: `accountSource` is `stated` or `inferred`, `accountConfidence` is `high` (the whole visible life
  sits in one window), `medium` (its opening predates the logged history) or `low` (it spans a switch), and
  `keyflip conv show <id>` prints the reason. A chat older than every logged switch gets **no account**,
  never a guess; a tool keyflip manages no accounts for (Qoder, Gemini) gets none either; and an account
  you deleted is never named. In `conv list` an inferred name carries a `*` and the legend explains it.
- **`conv context` is the RAG entry point.** It returns one portable, char-budgeted block (default
  12,000 chars) with stable headings, source ids, cwds and dates, and `--expand N` pulls in neighbouring
  chunks so a decision is not cut mid-thread. Nothing is uploaded; retrieval runs on your disk.
- **Slack days can be searched next to the agent chats.** `keyflip config set conv.slackDir <folder>` names a
  folder with `<channel>/YYYY-MM-DD.json` (Slack's own export) or `.jsonl` (one message per line, from an
  archive script). Every channel and day becomes one conversation of the app `slack`. Name yourself in
  `conv.slackMe`: only those messages count as yours (`--mine`), all others carry their author's name.
  A file of a message is kept when the export has it (`__uploads/<id>/<name>` or `<channel>/attachments/<id>-<name>`),
  and named otherwise.
  keyflip reads the folder and never talks to Slack; the setting is empty, and the source off, by default.
- **The index keeps itself current.** `keyflip conv index --schedule [--interval N]` puts the index on a
  timer (a launchd agent on macOS, a crontab line on Linux) so `conv search` finds the chat you just had
  instead of a stale one — it runs on an **interval**, not at a nightly hour, because a daily index would
  be a day behind. The pass is incremental: an unchanged transcript costs one `stat()`, and only new or
  changed chunks are embedded, so a tick costs seconds. It runs the **local** embedding model — no cloud
  model, no quota — with GPU-friendly defaults (`conv.embedBatch = 8`, `conv.embedPauseMs = 500`, `conv.maxEmbed = 300`, overridable via `keyflip config set` or `--embed-batch` / `--embed-pause-ms` / `--max-embed`). A run is bounded too: it saves its progress and exits cleanly when it passes `conv.maxRssMb` (2048 MB) or `conv.maxRunMinutes` (120 min) (`--max-rss-mb` / `--max-run-min`, 0 = off), the next tick resumes, and it logs a progress line at least every 5 minutes. It also watches the machine: above `conv.maxLoadFactor` (1.5) x CPU cores of 1-minute load it sleeps before each batch (twice the pause, doubling up to `conv.maxBackoffMs`, 60 s); when the load stays above twice that limit for `conv.loadGiveUpMin` (10) minutes, or the machine booted less than `conv.minUptimeMin` (5) minutes ago, it exits 0 with `backing off: load N, uptime M; next interval resumes` (0 turns each check off). `keyflip conv status` reports remaining pending chunks and token estimates. `--schedule-status` shows the state, `--unschedule` removes it, and `--watch` is the
  foreground equivalent if you would rather keep a terminal open. While a sharded `--embed-only --shard k/n` run is active, normal `conv index --embed` passes only index new chats, and `--wait-lock MIN` lets a shard wait for a concurrent build lock and resume (exiting `75` if the wait expires).
- **Exports redact by default.** MD / self-contained HTML / canonical JSON, and Obsidian notes with YAML
  frontmatter, tags and an index note. Credential-shaped lines are masked unless you pass `--no-redact`.
  Files are `0600`, and `export` refuses to overwrite without `--force`.
- **Obsidian export is ownership-tracked, not a blind sync.** Notes land in
  `<vault>/keyflip/Conversations/` with a hidden manifest of content hashes. A note keyflip wrote is
  updated in place; a note you edited becomes a **conflict copy** (`<name> (conflict <ts>).md`) instead of
  being overwritten; a note whose title changed is removed only while it is still byte-identical to what
  keyflip wrote. Your vault is never reorganized.
- **Transfer is honest about what exists.** `keyflip conv transfer <id> --to claude|codex|kiro|cursor|opencode|windsurf|gemini|copilot|aider|generic`
  writes a 0600 bundle — `conversation.json` (lossless), `CONTINUE.md` (a continuation prompt tuned per
  target) and a README stating the truth: **no target tool has a documented import**, so the bundle is
  context to attach/paste, and nothing in the target's own store is modified.
- **The index is treated like a secret-adjacent artifact.** It lives in
  `~/.config/keyflip/conv-index` (a registered secret dir: never versioned, never backed up, excluded
  from `migrate`), `0600`, incremental by mtime+size+hash: an unchanged transcript is reused by its
  manifest row without being parsed again, and an appended chat re-embeds only its new tail. A token
  sidecar (`tokens/`, also 0600, derived from the chunks) keeps BM25 fast without re-tokenizing text.
  Counts never outrun the disk — a row whose chunk file went missing is re-chunked, a source with no chunks
  is never marked embedded, and a torn chunk file is reconciled before its vector is written. Every row
  also fingerprints its chunk file, so a file that was replaced by another conversation is rebuilt from
  its transcript instead of being reused with a count the disk does not back; two transcripts that
  resolve to one id are kept apart and reported (`id collision(s) kept apart`). Deletes
  are real: a full rebuild drops conversations that are gone; a filtered rebuild (`--app`,
  `--limit-sources`) leaves the rest untouched.
- Over MCP: read-only `keyflip_conv_list`, `_show`, `_search`, `_context`, `_status` (they never build
  the index — that is `keyflip_conv_index`, confirm-gated, like `keyflip_conv_export`). Snippets and
  context blocks are secret-masked before they reach an agent transcript, and the index path is reported
  relative to the state dir, never as your home path.
- **What agents wrote to files: search and recover (`conv writes`, `conv file`).** With
  `conv.writes.enabled` on (default **off**) or `conv index --writes`, keyflip keeps the inputs of
  file-writing tool calls from Claude Code sessions and their sub-agents (Write, Edit, MultiEdit,
  NotebookEdit, and Bash heredocs, `tee`, `sed -i`, `python`/`node` writes) under
  `conv-index/writes/`, secret-masked, capped at 64 KiB per body and never including tool results.
  Skip sensitive projects with `conv.writes.exclude`. Reading it back is read-only and never builds the store:
  `conv writes search "<text>" [--path <fragment>] [--since <ISO|7d>]` matches the masked bodies and the
  one-line summaries ("wrote 120 lines to <path>") and prints path, time, session, a sub-agent mark, tool and
  an excerpt of at most 400 characters; `conv writes paths` and `conv writes status` list the files and the
  store. `conv file <path>` rebuilds a file by replaying its events in order: a Write sets the content, an
  Edit applies old → new, a `>>` appends; `sed -i`, `python` and `node` writes are listed as "not replayable"
  and an edit whose old text is not found is reported as a gap. The answer carries `confidence`: `full` only
  when the chain starts at a Write (or an Edit with an empty old text that creates the file) and every step applied unmasked, otherwise `partial` with the reasons
  (a masked secret, a body cut at the cap, a missing step, a shell heredoc body with `$` or a backtick that an unquoted heredoc would have expanded). `--at <ISO>` rebuilds the file as of that moment,
  `--history` lists every recorded write (time, session, tool, size, sub-agent mark), and `--out <file>`
  writes the result with mode 0600 and refuses to overwrite without `--force`. The text goes to stdout alone;
  the verdict goes to stderr. Secrets are masked in the store and once more on the way out. Over MCP,
  read-only `keyflip_conv_writes` (`action` = `search` or `paths`) returns path, time, session id, tool and an
  excerpt of at most 400 characters, never a full body.
- **Who wrote this: `conv why <file|commit>` and `conv score <id>`.** From the same store and git's own times,
  `conv why` names the sessions that wrote a file, or that wrote a commit's files between their previous commit
  and this one; files no recorded session wrote are listed too. `confidence` is `low` for a write that only fits
  an amend or a removed worktree. The score (0-100) is `0.4 × (1 − failed / all tool calls) + 0.3 × cached / all
  prompt tokens + 0.3 × lines written per 1000 output tokens (full at 50)`, over the parts that can be measured;
  it compares sessions, it does not judge the work. Home folders read `~` and e-mails are redacted. MCP:
  read-only `keyflip_conv_why`.
- **Profanity filter (`conv.profanityFilter`, default `on`).** Before conversation chunks, titles, and
  embeddings are written, `keyflip` replaces Turkish and English profanity locally with `[…]` so RAG
  blocks (`keyflip conv context`) and vectors stay clean without touching your original transcripts on
  disk or sending text anywhere. Search queries themselves are **not** masked (so you can still search
  normally; masked words simply do not match lexically). Customize the word lists in
  `~/.config/keyflip/profanity.json` (`{ "add": [...], "allow": [...] }`), turn the filter off with
  `keyflip config set conv.profanityFilter off`, force a one-time pass over existing chunks with
  `keyflip conv index --embed --rebuild-profanity` (only chunks whose masked text changed are
  re-embedded), and inspect the active setting and masked chunk count via `keyflip conv status` or
  `keyflip_conv_status`.
- **An opencode database outside the known folders** (an agent with its own data folder) is indexed once you
  name it: `keyflip config set conv.extraOpencodeDbs /path/to/opencode.db,~/other/data` (absolute paths, a
  file or its folder). A named place without a database is reported by `conv index`.
- **`conv search --mine`** cuts your own words out of the chunks the index already holds, so no re-index is
  needed. Subagent sessions are left out; a prompt that a script sent through a session of its own still
  counts as typed. In hybrid and semantic mode the vectors stand for the whole turn, the text shown is yours alone.
- **History outlives the chat file (`conv.keepDeleted`, default `on`).** When a source file is deleted,
  its row, chunk text and vectors stay in the index: `conv search`, `list`, `context` and `show` treat it
  like any other conversation. `conv show` / `keyflip_conv_show` / `conv export` rebuild a deleted
  conversation from the stored chunks and say so ("shown from the index", `fromIndex: true`); that copy is
  lossy (turn text only, tool results are not indexed, masked words stay masked). If the file returns it is
  re-parsed as usual. A model change re-embeds it from the stored text. The only way to remove one is
  `keyflip conv forget <id> --confirm` (CLI only; without `--confirm` it prints what it would remove and
  changes nothing; the source file is never touched). It takes the images, tool output and recorded file
  writes (`conv writes`) of that conversation too, to the Trash, and puts the copies `conv pull` made of it aside in
  `<config dir>/cloud-chats/forgotten/`: no later pull makes them again, `--undo` puts them back, and what you delete
  there is gone for good. If it is interrupted, the next `conv index` finishes it. Only the transcript you named is
  forgotten, not another one with the same session id: it stays forgotten when its file is later renamed, moved on the
  same disk or archived with `sessions archive`, but a copy (also the one `sessions rebind` makes) counts as another
  conversation and is indexed until you forget it too.
  `keyflip config set conv.keepDeleted off` restores
  removal for sources that go missing from then on.

- **The index has a backup of its own.** `keyflip backup` and the change history leave conversation text out, so the index
  is one copy on one disk, and for a chat whose own file is deleted it is the only one. Name a folder, best on another
  disk: `keyflip config set conv.backupDir /Volumes/Backup`. Each index run then makes a backup when the last is older
  than a day (`conv.backupEveryHours`): the index with its raw layer and vectors, pictures and attached files, pulled
  chats and archived sessions. Files that did not change are shared between backups (hard links), seven are kept
  (`conv.backupKeep`), and a run that was cut off is continued by the next. It is plain text there too, so do not take a
  folder that a cloud service copies. `keyflip conv backup --check` tries one out without touching anything: every file
  by its sha256, every conversation opened from the backup. Backups do not pass a loss on: a copy that went bad on the
  backup disk is found within seven backups and copied again (`--fresh` copies every file now), and a file that went bad
  in the index does not replace the good copy. When a backup lacks conversations, lines or pictures that an older one
  holds, it says so, `keyflip doctor` does too, and the older one stays until they are back or
  `keyflip conv backup --accept-loss` lets it go. `keyflip conv restore --confirm` puts one back and leaves the
  index it replaces beside it. It takes the newest backup that lost nothing, takes a file that is damaged there from
  another backup or from the index in place, and adds the chats and lines that only newer backups or that index hold;
  what it finds whole nowhere it names. What you forgot since stays forgotten. The word lists are made again by the
  next `conv index`, vectors by the next `--embed`. `keyflip doctor` warns when the backup stopped.

### Will the app delete its own chats? (`retention`)

Claude Code deletes transcripts older than `cleanupPeriodDays` (default **30 days**) from
`~/.claude/projects`. keyflip's index keeps the text of a deleted conversation, but the original
transcript is gone and `claude --resume` cannot reopen it. `keyflip retention` shows where that
happens and fixes the one setting that is documented:

```bash
keyflip retention [--json]            # per app: current value, default, deletes after N days?, doc URL
keyflip retention fix                 # print the plan, write nothing
keyflip retention fix --confirm       # Claude Code: set cleanupPeriodDays to 36500 in ~/.claude/settings.json
```

- **One row per app keyflip reads chats from.** Claude Code reports `deletes after 30 days (default)` or its
  configured value, the user settings file it lives in, any project-level override
  (`<project>/.claude/settings.json`, `settings.local.json`; reported only) and
  `desktopSessionCleanupPeriodDays` when present (reported only; Desktop and Cowork sessions are exempt by
  default). The vendor documents are
  [settings reference](https://code.claude.com/docs/en/settings-reference#cleanupperioddays) and
  [claude directory](https://code.claude.com/docs/en/claude-directory#cleaned-up-automatically).
  Codex, Kiro, Cursor, opencode, Gemini CLI, Copilot, Qoder and Command Code say `no auto-delete known`: no
  documented auto-delete setting was found on 2026-12-03, so they have no fix and no invented key.
- **`fix` writes one key, only with `--confirm`.** It takes the same `claude-settings` lock as
  `keyflip settings`, copies the file to `<config dir>/backups/` first, writes atomically, keeps every other
  key, the indentation, the trailing newline and the file mode, and reads the result back. A settings file
  that is not valid JSON is refused and left untouched. A value that already keeps a year or more is never
  lowered. Claude Code reads the setting at startup; sessions already running keep the old value.
- **keyflip never writes or deletes any app's conversation files here.** `keyflip doctor` warns (`chat
  retention`) while any app will delete history: for Claude Code, the key missing or below 365.
- MCP: read-only `keyflip_retention` (inspect only; there is no fix tool, by design).

## Context Layer — portable project memory (`.keyflip/`)

AI coding tools change; your project memory shouldn't. The Context Layer keeps a small,
tool-independent **`.keyflip/`** folder in your project directory that travels with the repo
across tools, accounts and machines. **Secrets never enter it** — every text field passes
through keyflip's secret scanner before it is written or packaged, and only environment-variable
**names** are carried, never their values. Files are written `0600`.

### Project context (`keyflip context`)

- `project.json` — id, name, description, stack, repositories, active task, last provider
- `context.md` — a freeform project summary for the next AI session
- `decisions.json` — architectural/product decisions (with rationale, alternatives, explicit "do NOT" notes)
- `tasks.json` — tasks with status, related files, done/remaining steps, acceptance criteria, known issues

```bash
keyflip context init                              # create .keyflip/
keyflip context status                            # quick summary
keyflip context decision add "Use Postgres" --rationale "ACID + team familiarity" --do-not "SQLite in prod"
keyflip context task add "Wire the payments webhook"
keyflip context task set <id> in_progress         # todo | in_progress | blocked | done
keyflip context show --json                       # the full, secret-redacted context package
```

MCP: `keyflip_context_read` (read-only), plus `keyflip_context_task_set` and `keyflip_context_decision_add` (mutating — require `confirm: true`).

### Unify AI rule files (`keyflip rules`)

Every AI tool wants its instructions in a different file — `CLAUDE.md`, `.cursorrules`, `.cursor/rules/*`,
`AGENTS.md`, `GEMINI.md`, `.github/copilot-instructions.md`. `keyflip rules` reads whatever is present,
**normalizes** them into one common model (each section classified coding / architecture / security /
workflow / general, provenance kept), and **re-emits** that model as the file any single tool expects.

```bash
keyflip rules show                     # detect rule files + preview the normalized model
keyflip rules import                   # cache the model at .keyflip/rules.json
keyflip rules emit --to claude         # print CLAUDE.md content built from every tool's rules
keyflip rules emit --to cursor --write # write .cursorrules into the project
```

Targets: `claude` (CLAUDE.md), `cursor` (.cursorrules), `agents` (AGENTS.md), `gemini` (GEMINI.md), `generic` (RULES.md). Every imported and emitted line passes through the secret scanner — a key pasted into a rule file is **redacted** before it enters the shared model or any generated file. MCP: `keyflip_rules_show` (read-only), `keyflip_rules_emit` (returns the content; writes the file only with `confirm=true`).

### Checkpoints — git-bound session snapshots

Capture a project at a session boundary so you (or the next agent) can pick up exactly where you left off.
A checkpoint records the git branch, short commit, and dirty (uncommitted) files, plus a human summary,
an optional task snapshot, and the active provider — chained (`parent`) into a history under
`.keyflip/checkpoints/`, so it travels with the repo.

```bash
keyflip checkpoint create --summary "finished auth refactor; tests green"
keyflip checkpoint list             # newest first
keyflip checkpoint latest           # the most recent one
keyflip checkpoint show <id>        # full detail for one checkpoint
```

- **Secret-safe:** every text field (summary, provider, git paths, and every value inside the task snapshot) is scanned and redacted before it is hashed or written — API keys and tokens never enter a checkpoint.
- **Read-only:** `checkpoint show` and the MCP `keyflip_checkpoint_*` tools only _read_ a checkpoint. keyflip never runs git or changes your working tree — you decide what to do with the recorded state.
- **Content hash:** each checkpoint carries a `contentHash` (sha256 of its canonical body) for later conflict detection across machines.

MCP: `keyflip_checkpoint_list`, `keyflip_checkpoint_latest` (read-only), `keyflip_checkpoint_create` (mutating — requires confirmation).

### Handoff — a continue-prompt for the next tool

When a project changes AI tool (Kiro → Cursor → Claude Code → opencode → Windsurf),
`keyflip handoff --to <tool>` turns the portable `.keyflip/` memory into a single markdown prompt:
which tools the project moved across, the files to read, the active task (done / remaining / known
issues), the decisions the new tool must NOT change without explaining, and a target-appropriate
closing instruction. Secret-safe — every field is re-scanned, only env-var **names** travel. Also the
read-only MCP tool `keyflip_handoff`.

### Context-sync privacy modes

The Context Layer can build a shareable `.keyflip/` package for a project. A privacy **mode** decides
what may leave the machine, and **every text field is secret-scanned before it is packed — in every mode**
(defence in depth): a token or key can never enter the shared context.

| Mode        | What ships                                                                    |
| ----------- | ----------------------------------------------------------------------------- |
| `local`     | Nothing — never leaves the machine (default).                                 |
| `git`       | Plain in the repo (the repo carries `.keyflip/`).                             |
| `encrypted` | Passphrase-sealed (AES-256-GCM) for cloud/WebDAV.                             |
| `company`   | Raw conversations + source snippets stripped; only approved providers shared. |

```bash
keyflip context sync status                              # current mode + policy + checkpoint
keyflip context sync mode company                        # switch privacy mode
keyflip context sync export --passphrase-file pass.txt   # emit the sync payload (stdout)
keyflip context sync check --against incoming.json       # dry-run: what ships, secrets scrubbed, conflicts
```

Env-var **values are never carried** — only the variable name and a description. Conflict detection compares a content hash against a parent checkpoint: if two machines edited the same base, `check` flags a conflict and offers `use-new` / `use-old` / `merge` / `two-branches`. Agents read the mode via `keyflip_ctxsync_status` and change it (with confirmation) via `keyflip_ctxsync_mode`.

### Install skills, into every agent you have

One skill, every tool on the machine that reads one:

```bash
keyflip skill agents                  # 72 target dirs; ● = that tool is here
keyflip skill add anthropics/skills   # install from GitHub / ./dir / file.tgz into every agent here
keyflip skill add ./my-skill --agents claude,cursor   # …or only the agents you name
keyflip skill sync                    # re-apply a source change; a copy you edited is left alone
keyflip skill list | keyflip skill remove <name> --yes # only touches what keyflip installed
keyflip install-skill                 # the bundled keyflip skill → Claude + every other detected agent
```

Detection is by the tool's own home (`~/.cursor`, `~/.kiro`, …): keyflip never invents a directory for a tool you don't have, and a shared dir (`~/.agents/skills` serves Codex, Warp, Goose, Zed and more) is written once. Before any write, the skill's text is scanned — **a skill carrying a credential is refused, not redacted** — and every file counts, hidden ones included: a `.env` or an `AWS_SECRET_ACCESS_KEY=` line stops the install just as a token shape does. A skill must also be self-contained: any symlink (to `/etc`, to `~/.ssh`, even one pointing back inside the skill) refuses the install, because a copy would leave a link pointing outside it. `.git` is never copied and never hashed. A manifest (`~/.config/keyflip/installed-skills.json`) keeps a SHA-256 per target and records the fingerprint version, so `sync` tells an untouched copy from one you edited (yours is never overwritten) and hidden-file edits are no longer invisible.

The manifest is a file on disk, so it is not trusted: `sync` and `remove` act only on target directories keyflip itself writes to, and a manifest entry naming anything else (`~/.ssh`, a nested path) is reported as `skipped-unknown-target` rather than followed, and `remove` refuses a name that is not a plain skill name. Because installing and removing write into your agents' own directories, both ask first: on a terminal you get a `[y/N]` prompt, and in a script or from an agent you must pass `--yes`. `--link` symlinks instead of copying; `--dry-run` prints the plan and writes nothing.

### Failover proxy

```bash
keyflip proxy start --wire            # start a localhost failover proxy + wire Claude to it
keyflip proxy status | keyflip proxy stats
keyflip proxy stop                    # stop it (and unwire)
```

The **proxy** is command-started (never an always-on daemon): while running it
routes each API request to your active account and, on a `429`/`5xx` before any
byte reaches the client, **fails over to the next healthy account and retries** —
request-level failover beyond what usage-threshold `autoswitch` can do. It binds
`127.0.0.1` only.

Failover is deliberate, not first-error-wins:

- **`Retry-After` is honored.** If upstream names a wait that fits
  `proxy.maxWaitSeconds` (default 10 s), keyflip waits and retries the **same**
  account once — cheaper than spending another account's quota. A longer wait
  fails over immediately and parks the account for at least that long.
- **A billing 429 is not a rate limit.** When the body says credit/billing/
  org-disabled, the error is returned to you instead of being masked by another
  account; rate-limit 429s still fail over.
- **Per-kind cooldowns.** An account that 429s, 401/403s, 529s or 5xxs is parked
  in `breakers.json` for a kind-specific TTL (`keyflip config`:
  `proxy.cooldownQuotaSeconds`, `…ThrottledSeconds`, `…OverloadedSeconds`,
  `…AuthSeconds`, `…ServerSeconds`; `0` disables one). A parked account is skipped;
  if everything is parked, the one that frees up first is used with a wait.
- **Deterministic order.** `proxy.priority` (comma-separated account names) first,
  then the active account, then least-recently-used.
- **Debug headers** on every proxied response: `x-keyflip-account`,
  `x-keyflip-attempts`, `x-keyflip-failover`, `x-keyflip-error-class`,
  `x-keyflip-cooldown`, `x-keyflip-model`, `x-keyflip-route`
  (`proxy.debugHeaders=false` turns them off).

#### Outbound guard (`proxy.guard`)

Off by default. `keyflip config set proxy.guard mask` checks every request body for
personal data and secrets before it leaves your machine:

- `report` forwards the request unchanged and records what was found, `mask` replaces each
  finding with `[REDACTED:<label>]`, `block` refuses the request with a `400`.
- Labels and counts are all that is ever written down (the ledger's `proxy.guard` rows and the
  `x-keyflip-guard` header), never a value.
- `proxy.guardCategories` picks what to look for; `pii-patterns.json` adds your own patterns. To
  let one kind of secret through: `keyflip secrets tolerate proxy/v1/messages --kind <kind>`.
- Images and attached files are not inspected. A body that cannot be read at all is refused in
  `mask` and `block`. A running proxy picks a change up on the next request.

#### Virtual keys and spend caps (`budget key`)

Give a tool or an agent its own key for the proxy instead of your provider key:

```bash
keyflip budget key create agent-1 --usd 10 --rpm 30   # prints vk_… once; only a hash is stored
keyflip budget key list                               # spent, left, limits
keyflip budget key boost agent-1 --usd 5 --hours 2    # a higher cap that ends by itself
keyflip budget key revoke agent-1
```

The client sends the `vk_…` key as its API key; the proxy replaces it with the real one, books the
answer's list-price cost to it, and answers `402` at the cap and `429` over the request limit. A model
missing from the price table is priced at the higher fallback rate, also on a local server. `--try N`
sets the cap in lira with your own rate (`keyflip config set proxy.usdTryRate 42`; keyflip never fetches
one). `proxy.requireVirtualKey` refuses requests without a key.

Until its answer is in, a request reserves the most it can cost: its input plus its output limit (`max_tokens`,
`max_completion_tokens` or `max_output_tokens`; 32000 tokens when it sets none). A document sent by link or id, or
`previous_response_id`, reserves 1,000,000 input tokens, since its size is not in the request. When a routing rule, a
transform or the model chain sends another model, that model's price is reserved; a chain step that does not fit is
not taken. A key with a cap works only
where the answer says what it cost: messages, `count_tokens`, chat completions, responses without `background`,
and the model list.

Virtual keys work with API-key and local providers (`keyflip provider use <name>`). The proxy never sends
such a request, or an OpenAI-style one, through a Claude subscription login.

#### OpenAI-style clients and providers (`proxy.translate`)

Off by default. `keyflip config set proxy.translate true` lets the two protocols meet in the proxy:

- a client that speaks OpenAI `POST /v1/chat/completions` or `/v1/responses` can use an
  Anthropic-style provider, and
- Claude Code can use an OpenAI-style one: a preset (`ollama`, `openai`, `gemini`, ...) or any endpoint saved
  with `keyflip provider add <name> --base-url <url> --compat openai`. Start the proxy with `--wire`.

Text, images, tool calls and streaming are translated both ways. Settings that only tune an answer
(`seed`, penalties, reasoning effort) are left out and named in `x-keyflip-dropped`; a request that needs
something the other side cannot do (`previous_response_id`, `n` > 1, built-in tools, audio) gets a `400`
that says so. The guard, routing rules and virtual keys apply as usual. Only API-key and local providers are
used: over a Claude subscription login such a request is refused.

#### Answer cache (`proxy.cache`)

Off by default. `keyflip config set proxy.cache true` answers a repeated request from disk instead of paying
for it again (API-key and local providers only):

- Only the same request matches. Key order, line endings, outer blanks and `stream` do not count; every other
  character does. There is no similarity matching, because a cache cannot know which difference matters.
- An answer that holds personal data or a secret is never stored; the prompt is never written down, only its
  hash. Providers and virtual keys do not share entries.
- `proxy.cacheTtlSeconds` (24 h) and `proxy.cacheMaxMegabytes` (50) limit age and size; `keyflip cache purge`
  empties it. A client skips it with `Cache-Control: no-cache`.
- `keyflip cache status` shows what it saved: requests, tokens, USD at list price, and TRY when
  `proxy.usdTryRate` is set. A hit on a local server saves tokens and counts no money.

#### Declarative routing (`proxy-routes.json`)

Everything above is the default. To decide **per request**, create
`~/.config/keyflip/proxy-routes.json` (`keyflip proxy routes init` writes a valid
starter). A running proxy reloads it on the **next request** — no restart:

```json
{
  "fallback": "retry",
  "sticky": { "enabled": true, "ttlSeconds": 1800 },
  "modelChain": ["claude-sonnet-4-5", "claude-haiku-4-5"],
  "rules": [
    { "name": "opus-to-work", "when": { "model": "*opus*" }, "use": { "account": "work" } },
    { "when": { "tokensGt": 120000 }, "use": { "model": "claude-sonnet-4-5" } }
  ],
  "transforms": {
    "setHeaders": { "x-team": "pay" },
    "removeHeaders": ["x-internal"],
    "bodyModel": null,
    "maxTokens": 8192
  }
}
```

- **rules** — first match wins. `when` can test `model`, `path`, `header`
  (name → glob), `tokensGt` (a no-dependency estimate, ~chars/4 — so a rule can
  say "only huge requests"), `account` and `user`; globs use `*` and `?`.
  `use` picks an `account` and/or a `model`. A rule may only name an account that
  is **usable right now**: a cooldown or open breaker always wins, and the reason
  says so instead of quietly doing something else.
- **sticky** — a conversation (`metadata.user_id`, or opt in with the
  `x-keyflip-session` header) that succeeds on an account keeps it for the TTL
  (in-process, bounded at 1000 conversations).
- **fallback** — `off` (commit the first upstream response, never retry),
  `retry` (the failover above; default) or `model-chain` (on 429/529/5xx degrade
  to the next model **on the same account** before spending another account's
  quota — a model problem is not an account failure, so no breaker is tripped).
- **transforms** — set/remove request headers, override the body model, cap
  `max_tokens` (only ever lowered). The body is rewritten only when it is JSON;
  anything else is forwarded untouched.
- **custom router** — `CUSTOM_ROUTER_PATH=/path/router.js` (or `customRouter` in
  the file) gets `{model,path,user,tokens,accounts}` as JSON on stdin and answers
  `{"account":"…","model":"…","reason":"…"}`; 1.5 s timeout, 64 KB cap, and any
  failure falls back to the rules. The hook is never run by the read-only tools.

An invalid file never breaks the proxy: it is ignored, and `keyflip proxy routes`

- `keyflip proxy status` name every problem.

```bash
keyflip proxy routes                  # the file, its errors, the effective policy
keyflip proxy routes init [--force]   # start from a valid template (never clobbers)
keyflip proxy explain --model claude-opus-4 --tokens 200000   # where would this go, and why?
keyflip cooldown                      # route order + each account's breaker/cooldown (seconds left)
keyflip cooldown clear <account>|--all
```

#### Subscription tiers (`keyflip tier`)

Plans differ in what they can serve: a Free account cannot use Opus-class models,
while Sonnet and Haiku route normally. The proxy reads each account's tier from
its captured login (`subscriptionType` + `rateLimitTier`, e.g. `max` +
`default_claude_max_5x`), so on a machine with accounts on different plans an
Opus request is not silently sent to the one that will refuse it.

```bash
keyflip tier                                   # every account: tier, label, source, filter state
keyflip tier work max5x                        # pin an override when the login string is missing/wrong
keyflip tier work auto                         # drop the override, use the captured login again
keyflip proxy explain --model claude-opus-4-8  # lists skipped accounts + why
```

Tiers are `free`, `pro`, `max`, `max5x`, `max20x`, `team`, `enterprise`. Only an
explicitly known lower plan ever blocks a request: an unknown tier, a non-Claude
model and provider-active mode are all permissive, so the filter cannot invent a
refusal. When **every** usable account refuses the model, the proxy answers `503`
with the tier detail before sending anything upstream — the request never burns
against a plan that cannot serve it. `keyflip config set proxy.tierFilter false`
turns the filter off machine-wide. The override lives in that account's existing
meta JSON, so no new state file appears.

#### What it costs (`proxy stats`, `cost rates`)

`keyflip proxy stats` reports, per account: requests, fresh input/output tokens,
cache reads/writes, and an estimated **list-price** cost. The engine bills the
way the invoice does — cache reads at 0.1× the input rate (0.05× on Opus and
Sonnet 5.5 and 5.6, 0.025× on Fable 5.1 and 5.2), 5-minute cache writes at 1.25×,
1-hour writes at 2×, and fast mode at 2× on the 5.x models (6× on the 4.x ones).
Models from 4.6 on cost the same across their whole context. The long-context
tiers that do exist — Haiku 5.5 over **100K tokens**, Sonnet 4.5 over 200K —
bill the whole request (cached tokens count toward the threshold and are uprated
too). Cost is priced **per request** as the proxy records it, so a long-context or fast request is not
averaged away; `keyflip cost by-project` costs each transcript line the same way.

```bash
keyflip cost rates                  # billable table: in/out, cache tiers, long context, fast mode
keyflip cost rates claude-opus-5-6  # one model; an unknown id shows the flagged fallback card
keyflip proxy stats [--json]        # cache tokens + estimated spend per account
```

These are estimates from a dated snapshot (`keyflip cost rates` prints the
revision), not vendor invoices — and `keyflip cost status` still never derives a
dollar figure from a percentage.

#### The price table updates itself (`cost prices`)

List prices drift (models launch, intro pricing lapses), so the bundled snapshot
goes stale. `keyflip cost prices --refresh` fetches the public LiteLLM price
list, keeps the Claude rows, validates them, and caches them in
`~/.config/keyflip/prices-cache.json`; from then on `cost rates`, `cost
by-project` and `proxy stats` price against the fresh numbers (the bundled
snapshot stays as the floor, so nothing becomes unpriced).

```bash
keyflip cost prices                 # what is in use: source, age, sha-256, pin state
keyflip cost prices --refresh       # fetch + validate + cache (the only command that hits the network)
keyflip cost prices --clear         # drop the cache; the bundled snapshot takes over again
```

The network is only touched by an explicit `--refresh`; every other command
reads the cache. The cache is untrusted input, so it is validated as a whole
(fixed shape, bounded size, printable model ids, finite rates) and a corrupt
one is ignored rather than half-applied. **Pinning is opt-in and never
automatic**: set `cost.pricesSha256` (or pass `--pin <sha256>`) and a refresh
whose digest does not match is refused — keyflip never pins what it just
fetched.

A live row may **raise** a rate or add a model the bundle never had, but it
never lowers a rate below the bundled snapshot: a drop in the upstream list is
usually intro pricing or a stale row, and an estimate that understates spend is
worse than one that overstates it.

### Auto-switch on usage (`autoswitch`)

`keyflip autoswitch --threshold 95 --interval 60 --strategy next-available`
watches the active account and, when its 5h/7d utilization crosses the
threshold, **swaps the CLI credential automatically** to the chosen account —
without closing anything (Claude Code picks the new account up on its next
request). It confirms once at start (`-y` for scripts) and never touches the
desktop app. Pair with `keyflip link <name>` to pin directories to accounts:
`keyflip run` with no name uses the nearest linked ancestor directory.

**Run it unattended** so you don't have to keep a terminal open (and so rotation
actually happens while you work in Claude): `keyflip autoswitch install` registers
a background service (launchd `StartInterval` on macOS, cron `*/N` on Linux) that
runs a single `keyflip autoswitch --once` check on an interval. `keyflip autoswitch
status` shows whether it's active; `keyflip autoswitch uninstall` stops it.
Defaults (threshold/strategy/group/interval) come from `keyflip config` if flags
aren't given. `--strategy soonest-reset` (with `autoswitch.soonestMarginHours`) rotates
early to an account whose weekly window resets sooner; `keyflip antigravity switch` swaps
the Antigravity CLI login; `keyflip agent status|rehearse|abort|ab` manages the opt-in
journaled Desktop switch flow and shadow decision replay.
MCP: `keyflip_autoswitch_service` (`action=status|install|remove`), plus read-only
`keyflip_quota` and `keyflip_exceptions` (`open=true`).

**One policy, read on every check.** `install` writes into the job only the flags you give it;
everything else comes from `keyflip config` at each tick, so `keyflip config set autoswitch.threshold 98`
changes the running service. A fully unattended setup: `autoswitch.strategy soonest-reset` (spend the
account whose weekly window resets first), `autoswitch.threshold 99`, `autoswitch.soonestMarginHours 6`,
`autoswitch.warnPoints 2` (one "switch coming" notification at 97 %, naming the target) and
`failover.enabled false`. A threshold move comes back to the account it left once that one has real room
again (the switch-back floor), except under soonest-reset when its window now resets later; an early move
never takes an account that has less than that floor; a dead saved login (expired, refresh refused) is
never a target. `keyflip autoswitch plan [--assume name=pct[@ISO]] [--json]` (MCP
`keyflip_autoswitch_plan`) shows, read-only, what the service would decide now and which account the
threshold move would take. `autoswitch.warmCacheWaitSeconds 120` (default 0 = off) lets a running turn that sits
on a warm prompt cache finish before the CLI account moves; an account at 100% never waits. The wait is checked at
each tick, so it ends at the first tick after that time.

**Local limit signal & API failover (`keyflip failover`).** Even when the OAuth usage
endpoint is throttled (`429`), autoswitch scans recent Claude Code transcripts
(`failover.limitSignalMinutes`, default 15 min, ignoring hits before the last switch/release
in `.live-since.json`) for a subscription rate-limit rejection and either rotates to an
account with headroom or engages the capped `keysmith` API failover as an atomic transaction
(write → live `claude -p` probe → commit or full rollback).

- **Surfaces:** `cli-launcher` (default — writes `.failover-env.json` with no token on disk and
  injects the gateway env only into child `claude` processes spawned by `failover run` / `resume`,
  leaving `~/.claude/settings.json` untouched), `cli-settings` (opt-in via `failover.cliTarget=settings`
  when the gateway serves every entry in `failover.modelIds` and `failover.desktopLeakGuard=true` —
  writes URL + token only, never model keys, and rolls back to `cli-launcher` if a Desktop session
  picks up gateway env). `desktop` and `chrome` never use the gateway (`chrome` is reported with its
  `claude.ai` account as `not rotated`).
- **Launch & resume on the gateway:**
  - `keyflip failover run [--force-gateway] [--print-command] [--] [claude args…]` spawns `claude`
    with the gateway token in the child environment only (never `argv`), adding
    `--strict-mcp-config --mcp-config <path>` when `failover.mcpConfig` is configured.
  - `keyflip failover resume <session-id|--last> [--desktop] [--yes] [--force-gateway] [--print-command]`
    resolves the transcript's `cwd` + `sessionId` (`--last` picks the newest transcript, `--desktop`
    restricts to Desktop sessions) and refuses with exit `3` when that session's PID is still alive
    unless `--yes` is passed.
- **Verify (`keyflip failover verify [--no-spend] [--deep] [--json]`):** read-only preflight over
  `gateway`, `legs` (last 48h of `failover.keysmithUsageLog`), `modelIds`, live `cli-launcher`
  `probe` (skipped with `--no-spend`; `--deep` adds a `Bash` tool probe and a `sonnet` subagent
  probe, reporting metered spend delta), `leftovers`, `processes` (`stillCarrying` env var names
  only), and `toolCount` (`>128` tool rejections in last 7d). Exits `0` (all ok), `2` (any warn),
  or `1` (any fail).
- **Manual control & MCP:** `keyflip failover on` engages a sticky manual failover; `keyflip failover off`
  releases every surface regardless of `failover.enabled` and reports running processes still carrying
  gateway env (`stillCarrying`). MCP exposes `keyflip_failover` (`status|on|off`, including `surface`
  and `exhausted`) and read-only `keyflip_failover_verify`.
- **Failover config keys (`keyflip config set failover.<key> <val>`):** `cliTarget` (`launcher`|`settings`),
  `modelIds` (`claude-opus-5-6,claude-sonnet-5-6,claude-haiku-5-5`), `probeModels` (`sonnet`),
  `probeTimeoutSeconds` (`90`), `probeEnabled` (`true`), `mcpConfig` (`''`), `desktopLeakGuard` (`true`),
  `keysmithUsageLog` (`~/.local/share/keysmith/usage.jsonl`).

### One MCP-server registry, every agent

`keyflip mcpreg add ctx -- npx -y ctx7` stores a server once; `keyflip mcpreg enable ctx`
upserts it into **every agent config keyflip can write on this machine** — Claude Code
(`~/.claude.json`), Claude Desktop (`claude_desktop_config.json`), Cursor
(`~/.cursor/mcp.json`), Kiro (`~/.kiro/settings/mcp.json`), Gemini CLI
(`~/.gemini/settings.json`), Devin Desktop/Windsurf (`mcp_config.json`), opencode
(`opencode.json` or `opencode.jsonc`, under `mcp`, in its own `{type:'local', command:[argv],
environment}` shape) and Codex (`[mcp_servers.<name>]` in `config.toml`). Disable deletes only
the named entry; `--code` / `--desktop` / `--surface <id>` narrows the write, and no flags means
all of them. In opencode's and Codex's files everything outside the entry, comments included,
stays byte for byte.

Two rules keep this from damaging other tools. A config that **exists but does not parse
aborts** the write instead of being replaced by `{}`. And a config is **only created** when
the agent is installed and its path is unambiguous: Windsurf's file moved across the Devin
rename (three plausible locations) and opencode has two file names, so those are edited only
when a file is already there. `keyflip mcpreg surfaces` prints every target, its path, the
servers it carries, and why a target is skipped — agents keyflip cannot write safely are listed
**with the reason**: Continue uses an array under `experimental.mcpServers`, and Copilot's file
is repo-scoped.

To keep write-capable servers scoped to a single agent while sharing read-only servers across every surface, pass `--surfaces <id[,id...]|all>` when registering (`--surfaces all` clears a previous restriction; `mcpreg import` and plain re-adds preserve existing restrictions). Enabling a restricted entry on an unlisted surface exits `3` when requested explicitly (`--surface <id>`), and skips unlisted surfaces when enabling all surfaces. `keyflip mcpreg list --json` prints machine-readable entries (`name`, command basename, `surfaces`, `enabledOn`, `envNames`) without ever printing environment variable values:

```bash
# Read-only entry: project to every detected surface
keyflip mcpreg add my-server -- npx -y @example/my-server
keyflip mcpreg enable my-server

# Write-capable entry: restrict to a single surface (explicit enable elsewhere exits 3)
keyflip mcpreg add my-server-write --surfaces claude-code -- npx -y @example/my-server --write
keyflip mcpreg enable my-server-write --surface claude-code

# Machine-readable summary (env values redacted)
keyflip mcpreg list --json
```

A server can also be a URL, an update keeps what it does not mention (env, headers, other fields), and
Claude Code's narrower scopes can be written too:

```bash
keyflip mcpreg add web --url https://mcp.example.com/mcp --headers-helper ./print-headers   # or --transport sse
keyflip mcpreg add web --surfaces claude-code     # changes the allow-list only
keyflip mcpreg enable web --local                 # this project, this user (~/.claude.json)
keyflip mcpreg enable web --project --dir ~/repo  # <repo>/.mcp.json: env values become ${NAME}, never the value
```

`--project`, and an MCP set for Codex, refuse a server whose URL or arguments hold a secret (`https://user:key@…`,
`?token=…`, `--api-key …`): put an environment variable reference such as `${NAME}` there, or give the value in env.
`.mcp.json` is committed, so `--project` also stops at every argument or URL part that it does not know to be public
(it knows switches, packages, files, ports, plain addresses and references) and names its place. If none of them is a
secret, run it again with `--public-args`.

#### Named MCP sets: one agent, only these servers

```bash
keyflip mcpreg set review keyflip web             # define; also: set list | set show review | set remove review
keyflip run --mcp review -- -p "…"                # Claude on the current login; keyflip run <account> --mcp … works too
keyflip run --owner codex:nightly --mcp review -- codex exec "…"   # a runner job (also with --account)
keyflip run-job "…" --mcp review
```

The agent sees the set's servers and no others, and its own config does not change. Claude gets a temporary
`0600` file through `--strict-mcp-config --mcp-config`, deleted when the run ends (after a crash: by the next
run with `--mcp`). Codex gets `-c mcp_servers.…` overrides that also switch its other servers off; env values
and headers travel in its environment, not in the arguments. Gemini CLI can only filter, so each server must
already be enabled there. Kiro, Antigravity and opencode have no such option: the run is refused with that
reason, never started without the set.

### For agents: MCP server & skill

Agents shouldn't have to guess the CLI — keyflip speaks **MCP**:

```bash
claude mcp add keyflip -- keyflip mcp     # or see: keyflip mcp --setup
```

**Changing the account over MCP** is off by default. `keyflip config set mcp.accountSwitch agent` opens it for keyflip's own
agent only: when an account is over `autoswitch.threshold` (the desktop app: `autoswitch.appThreshold`) the agent calls
`keyflip_switch` through keyflip's MCP server and moves to the account with the most room. It waits while a session works,
does nothing when it cannot tell which account is live, and makes at most two changes in five hours. `keyflip agent switch`
and `keyflip agent ask "switch to work"` do it when you ask. `local` opens it for every program connected on this machine;
together they make three changes in five hours, then `keyflip <account>` and `keyflip agent switch` go on, which are not
counted. HTTP never gets it. Installing the autoswitch service and changing the settings that decide when it moves need
`local` too. The setting is changed in a terminal only: it is in no history and no backup, so `undo`, `restore` and
`backup restore` leave it as it is. It is a rule for the account tools, not a wall: a program that may run commands
(a shell, or `keyflip_run_start`) can run `keyflip <account>`. Reading (`keyflip_status`, `keyflip_list`,
`keyflip_switch_plan`) stays open.

**The full CLI surface is exposed as 160+ MCP tools**, so an agent can do
everything without shelling out — accounts (`keyflip_status/list/switch/next/add/account_remove`),
providers (`keyflip_providers`, `keyflip_provider_use/add/remove`, `keyflip_test_provider`,
`keyflip_speedtest`), the **fleet** control plane (`keyflip_fleet_status/push/switch/send_account/collect/keys/trust`
— `push` publishes this machine's status and processes the inbox, with separate consent flags for
secrets and for applying queued switch/save commands),
sessions (`keyflip_sessions`, `keyflip_resume_command`, archive/distill/compact), **one named task
across accounts** (`keyflip_threads` is read-only: list / `slug` / `timeline` / `suggest` / reverse `id`
lookup; `keyflip_thread_create|add|remove|drop|mirror` mutate and require `confirm`), **switch preflight**
(`keyflip_switch_plan` + `keyflip_verify` are read-only: the exact writes, blockers, quota state and
rollback scope before anything moves), **chore cost** (`keyflip_llm` — which model `dream`/`distill`/
`recall --answer` will use and whose quota that burns; `keyflip_recall` with `answer: true` returns a
cited synthesis), **history hygiene** (`keyflip_history_audit` + `keyflip_memory_audit` are read-only
scans of every blob keyflip ever committed and of its keepsakes; `keyflip_history_scrub` +
`keyflip_memory_redact` mutate, and are confirm-gated; `keyflip_secrets_policy` reads and
`keyflip_secrets_tolerate` writes the value-free "this finding is expected" policy that mutes the alarm
without exempting the path from the scrub), **credential chains** (`keyflip_chains` is a
read-only map of which store each capture was copied from, who can renew each part, and what is stale,
shared or world-readable — paths and stats, never a value; `keyflip_chains_tighten` chmods and is
confirm-gated), migrate + LAN
(`keyflip_migrate_*`, `keyflip_transfer_pull`), WebDAV sync (`keyflip_sync_test/push/pull`),
`keyflip://` links (`keyflip_share/share_apply`), desktop gateway (`keyflip_gateway_*`), MCP-server
registry (`keyflip_mcpreg_*`), directory pins (`keyflip_link/links`), isolated app instances
(`keyflip_instances`, `keyflip_instance_*`), the shared ChatGPT/Codex login
(`keyflip_chatgpt`, `_chatgpt_capture`, `_chatgpt_switch`, `_chatgpt_refresh`, read-only `_chatgpt_backups`, confirm-gated `_chatgpt_restore`), diagnostics
(`keyflip_doctor`, `keyflip_usage_history`), backups, skills (`keyflip_skills` and `keyflip_skill_agents` are read-only;
`keyflip_skill_add`, `keyflip_skill_sync` and `keyflip_skill_remove` write into every detected agent, or only the `agents` you name),
and the failover proxy. Every tool has a proper JSON Schema and read-only/
destructive annotations; **mutating tools require `confirm: true`** and their
descriptions tell the agent to ask the user first. Secrets are never accepted
through MCP — e.g. adding a provider key is deferred to `--key-file` on the CLI.

There's also a bundled **agent skill** that teaches the agent when and
how to use all of this (rate-limit playbook, sentinels, parallel sessions).
`keyflip install-skill` puts it in Claude's skill dir through its own
backup + drift check and fans the same skill out to every other detected
agent (Cursor, Kiro, Codex, Qoder, …); `keyflip skill agents` lists the targets.

```bash
keyflip panel [--open]         # local web dashboard: key figures, accounts+quotas, activity calendar, memory constellation, sessions
keyflip panel --export <f> [--anon]   # write a share-safe STATIC snapshot (no session content, no secrets)
keyflip menubar [--install]   # menu-bar/tray plugin — macOS xbar/SwiftBar, Linux GNOME Argos/KDE kargos: account+quota at a glance, click-to-switch
keyflip statusline install    # show active account + quota in the Claude Code prompt
keyflip install-skill         # bundled skill → ~/.claude/skills/keyflip + other detected agents
```

### Remote MCP over HTTPS (`keyflip mcp --http`)

The same MCP tools can be served over the **Streamable HTTP** transport, for a remote client such as a
Claude custom connector. Login is mandatory: keyflip is its own single-user OAuth 2.1 server (dynamic client
registration, PKCE S256, 1-hour access tokens, rotating refresh tokens, revocation), and CLI clients can use
static bearer tokens. The server binds `127.0.0.1` only; you put an HTTPS tunnel or reverse proxy in front.

```bash
keyflip mcp passwd                                   # login password, read without echo (min 12 chars)
keyflip mcp --http --port 8797 --public-url https://<your-host> --trust-proxy   # --trust-proxy: behind Tailscale Funnel
# tunnel/proxy: https://<your-host>/  ->  http://127.0.0.1:8797/
# connector URL: https://<your-host>/mcp
keyflip mcp token new --name laptop                  # static bearer token for a CLI client (shown once)
keyflip mcp token list
keyflip mcp token revoke <id>
```

By default (`--tools readonly`) only read-only tools that were reviewed for remote use are exposed, not the ones that
touch credentials, read caller-named files or spend a key. What tools were given and what they printed is not sent (only
`--tool-content` on the server's command line changes that), and known secrets and e-mail addresses are masked in every answer. A mutating tool is reachable only when you name
it: `--tools readonly,keyflip_refresh`; one that changes the Claude account is refused over HTTP in any case. `--tools all` adds every mutating tool but still never a denylisted
one; a denylisted tool opens only by its exact name. Host/Origin headers are checked against an allow-list (DNS-rebinding
guard; add hosts with `--allow-host`), wrong passwords back off and lock, and every remote call is written to
the action log (time, client, tool; never arguments). Details and the full denylist with reasons:
[docs/REMOTE-MCP.md](docs/REMOTE-MCP.md).

### Parallel sessions (`run`)

`keyflip run <name>` launches Claude Code as that account **in the current
terminal only** — every other terminal, the desktop app and VS Code keep their
current account, so two accounts can work side by side. Your `~/.claude`
customizations (settings, keybindings, CLAUDE.md, skills, commands, agents)
follow you in via symlinks (`--no-share` for a bare profile); conversation
history stays per-account. Everything after `--` is forwarded to `claude`
(e.g. `keyflip run work -- --resume`). If the session refreshes the token,
keyflip saves it back to the profile on exit.

> ⚠️ **Asks for confirmation first** (skip with `-y`): a token refresh inside a
> parallel session rotates that account's refresh token, which can log out
> _other live copies of the same account_.

### Long jobs outside the session (`run --owner`, `ledger`, `state`)

A background job an agent starts from its session is a child of that session.
When the app quits (an account switch closes Claude Desktop, and the same holds
for Kiro, Antigravity, Qoder, Cursor and the Codex app), the job dies with it.
`keyflip run --owner` hands the job to the **keyflip runner** instead: one
launchd agent (`dev.keyflip.runner`) that starts it in its own process group, so
its parent is the runner, never the session that asked. Nothing in it is
Claude-specific; every tool uses the same commands.

**Rule:** from any tool, use `keyflip run` for any background job over 5 minutes
and for any push or merge done under a lock.

```bash
keyflip run install                     # once: install the launchd agent
keyflip run --owner kiro:nightly --label build --cwd ~/src/app -- make release
keyflip run --owner script:train --critical-lock ~/.local/state/train.lock -- ./train.sh
keyflip run list --running              # owner, tool, label, pid, group, start, cwd, command, critical
keyflip run status|logs|wait|stop <id>  # stop signals only the job's recorded process group
keyflip run critical enter|leave        # inside a job ($KEYFLIP_JOB_ID): "do not cut me now"
keyflip run heavy-wait enter|leave     # inside a job: waiting for a heavy slot, do not count me
keyflip run orphans-at-risk --tool claude-desktop   # read-only: what dies if that app quits
keyflip run service --check             # is the runner serving? exit 1 when it is not
keyflip state --json                    # what is going on now (accounts, jobs, critical, pending switch)
keyflip ledger query --since 2h --kind switch
keyflip ledger calls --days 30          # how often each command and MCP tool was used, by name only
```

- `--owner` is `<tool>:<session-or-name>`, tool one of claude, claude-desktop,
  kiro, agy, qoder, cursor, codex, copilot, chatgpt, script or other. The command returns
  the job id at once; the job table lives in `runner/jobs/` under the keyflip
  config directory and survives a restart of the runner (live jobs are
  re-adopted).
- Jobs run in the launchd class of the job that carries the runner
  (`dev.keyflip.daemon`, or `dev.keyflip.runner` on its own): `Interactive` by
  default, `keyflip config set runner.processType standard|background` for a
  lower priority. It applies at the next `keyflip daemon start` / `keyflip run
  install` (both refuse while runner jobs are running unless `--force`); any job
  that survives keeps running in its old class until it ends, and `keyflip doctor`
  shows when the installed class differs.
- A job is in a **critical section** when it was started with `--critical`, when
  its `--critical-lock` file exists and was made by its process tree (the pid in
  the lock, or created after the job started), or after `run critical enter`.
  `keyflip state` lists them, so an agent can see what a switch would cut.
- A running job waiting for an external heavy slot can release its counted
  `runner.maxJobs` place without restarting via
  `keyflip run heavy-wait enter [<id>] [--pid <pid>]` (setting
  `lightBy: "heavy-wait"` and admitting queued jobs) and restore it with
  `leave` (or automatically when the waiter PID exits). Omitting `--pid`
  defaults to `process.ppid`, which only works when invoked directly from the
  long-lived waiting shell (not inside `$(...)`, a pipeline, or a non-`exec`
  wrapper); scripts should pass `--pid $$`, and callers whose PID stays alive
  after a signal must let `enter` finish before running `leave`.
- The **ledger** (`ledger/YYYY-MM.jsonl`, 12 months kept) records job start,
  exit, stop and critical enter/leave, every switch step (request, wait, quit,
  swap, open, verify, fail), captures, renewals and autoswitch ticks. No token,
  cookie, password or prompt text is written; emails appear as the account slug.
  The human log (`logs/keyflip.log`) is unchanged.
- MCP: `keyflip_state`, `keyflip_run_list`, `keyflip_run_status` and
  `keyflip_ledger_query` are read-only; `keyflip_run_start` and
  `keyflip_run_stop` need `confirm: true`. Register the server in every tool
  with `keyflip mcpreg enable keyflip --all`.
- Claude Code plugin: `plugin/` in this repository is a local marketplace
  (`/plugin marketplace add <checkout>/plugin`, then
  `/plugin install keyflip@keyflip-local`) carrying the MCP server and the skill.
- `keyflip run service` says whether the runner serves and always exits 0. With
  `--check` it exits 1 when no runner serves, or when that cannot be verified,
  so a script or a timer can test it.

**When a job is lost (`job-lost`).** A runner that starts looks at the jobs of
the one before it. Jobs that ended while no runner was up, and left no exit
status, are closed as `lost`, and one `job-lost` notification goes out for all
of them: their count, and for the first five the id, owner, label and the time
the record was closed. It carries no command, directory or log path. `job-lost` is on by default; if
you chose your own list with `keyflip notify set --events`, add it there.

**A command as notification channel.** Beside the webhook and the macOS banner,
`keyflip notify` can run a program of yours for every enabled event:

```bash
keyflip notify set --command /usr/local/bin/my-hook --command-arg --tag --command-arg runner
keyflip notify test                     # sends a test event to every channel that is set
keyflip notify set --no-command         # remove it (`keyflip notify off` clears all channels)
```

The program must be an absolute path, with at most seven arguments. It is started
directly, without a shell, so nothing in the arguments is expanded. It gets one
JSON object on stdin, `{"event": …, "payload": …, "at": …}`, with secret-looking
fields removed. It runs asynchronously, so the runner goes on with its jobs
meanwhile, and it is killed after 5 seconds.

**The switch gate.** Every keyflip switch that quits an app asks the runner
first: Claude Desktop (`keyflip <account> --only app`, the desktop agent, a
`--restart` switch, the menu), and the Kiro, ChatGPT, Cursor and Claude clones
that `keyflip instance launch|kill` closes. While a running job of that tool,
or a job whose process the quit would cut (`orphans-at-risk`), is in a critical
section, the switch waits, up to `desktop.criticalWaitSeconds` (default 1800).

- `keyflip state` shows a waiting gate as `waiting for <job> (<lock>) since <t>,
  up to <limit>`, and after a timeout names the job that blocked it.
- On timeout the switch fails (`switch.fail`) and changes nothing.
- The ledger gets `switch.wait` (job and lock), `switch.quit` with the
  processes the quit cuts (the full list in `runner/cut/`), and one
  `switch.verify` per owner woken after the reopen.
- An owner is woken through the tool's own resume path when it has one
  (Claude Desktop resumes its sessions), otherwise by a notice file
  `runner/notices/<owner>.json` that says "devam".
- `keyflip <account> --only app --dry-run` prints the gate's decision and
  writes nothing. MCP instance launch/kill cannot wait half an hour: a
  critical job refuses the call at once, naming the job.
- A switch that only swaps the Claude Code credential never quits an app and
  is not gated.

Automatic desktop moves (autoswitch, or Desktop following an automatic CLI
move) never undo a desktop someone switched by hand within
`desktop.minSwitchIntervalHours`, and never move it to an account that is fuller
than the one it is on. A live app login without its `sessionKey` cookie never
overwrites a saved capture (the old one is kept and a warning logged).
`keyflip add --app` identifies the app account by the live token (its email or
account uuid) and refuses a slot that holds another email unless
`--as <slot>` is given. It attaches to an existing slot only when the app's login
is confirmed as that account (the slot's account uuid, its organization from a
readable token, or the token's own email); otherwise it refuses. `keyflip sessions share [--dry-run]` (the same as
`keyflip consolidate`) merges each session's title (newest rename wins) and
archive state (sticky: archived anywhere stays archived) across the accounts,
backs up every record it changes and prints how many it changed.

**From a hand-written launchd job to `keyflip run`.** The pattern that already
survived a switch (a gate runner under launchd, parent PID 1) is what the runner
generalizes, without a plist per job:

| launchd job of its own | `keyflip run` |
|---|---|
| a `.plist` per job, `launchctl load` | `keyflip run --owner script:gate -- ./gate_runner.sh` |
| `WorkingDirectory` | `--cwd` |
| `StandardOutPath` / `StandardErrorPath` | `--log` (default: one log per job) |
| `Label` | `--label`, plus the owner |
| `launchctl list` / `kill <pid>` | `keyflip run list` / `keyflip run stop <id>` (its own group only) |
| nothing tells a switch to wait | `--critical`, `--critical-lock`, `run critical enter` |

### Spreading work over the accounts (`pace`, `run --account`, `agent run`)

Several subscription accounts burn out one at a time when all work lands on
the active one, while another account's weekly quota expires unused. The
**pacing model** looks at what each account has left and how long until it
resets, and puts new work where it fits. Every account can take any job: a
headless job runs as one official `claude` process on the picked account, in
that account's own config directory, so nothing is switched and jobs on
different accounts run at the same time. There is no proxy, no per-request
token injection and no request rewriting.

```bash
keyflip pace                 # per account: used, reset in, burn/h, safe rate/h, recommendation
keyflip pace --json          # the same for scripts (also MCP keyflip_pace)
keyflip pace --watch         # a terminal view: quota bars and reset countdowns
keyflip run --account auto -- claude -p "say ok"        # the pacing model picks the account
keyflip run --account auto --strategy use-it-or-lose-it --critical -- claude -p "…"  # soonest weekly reset first
keyflip pace --cached --strategy use-it-or-lose-it --next 3   # which accounts the next 3 jobs would get
keyflip run --account auto --attach -- claude …   # run HERE on the picked account (stdio kept; Agent SDK callers)
keyflip pools history [--weeks 4]   # per account and week: the share burned unused at the weekly reset
keyflip run --account work --model fable -- claude -p "…"  # a named account (refused while it rests)
keyflip run --account auto --fallback keysmith-free -- claude -p "…"  # no account free: a provider profile
keyflip agent install        # once: keyflip's own supervision loop under launchd (dev.keyflip.agent)
keyflip agent run --once     # one pass by hand
keyflip config set mcp.accountSwitch agent   # once: the agent may change the account (off by default)
keyflip agent switch [<account>] [--surface cli|app|all]   # have it change the account now; default: the one with room
keyflip quota --live         # every provider: a reading with source and age, or why there is none
```

- **The model.** For each account: weekly `used` and `left`, `hoursToReset`,
  `burnPerHour` (from the usage history; empty when there are not enough
  samples, never guessed), `safeRatePerHour` (what is left minus a 5 % reserve,
  spread to the reset), `headroom` (what is left at the reset at the current
  rate) and an urgency boost for quota that would expire unused within 48 h.
  The recommendation is **take more**, **normal**, **slow down** or **rest**
  (5 h, weekly or the `--model` pool at 98 %, or inside the reserve).
- **No burst burn.** `--account auto` ranks by remaining quota over time to
  reset, and an account takes only as many concurrent jobs as its safe rate
  carries (`pace.jobBurnPctPerHour`, at least one). Starts in the same second
  are spread through a lock and a short reservation. An account in **rest** is
  never picked; one without a reading is used only after every known account
  is at its rate, one job at a time.
- **Exit codes of `keyflip run --account`.** `75` (EX_TEMPFAIL, try again
  later) means nothing was started: no account has room now, or the pick queue
  stayed full (other starts held the pick lock for the whole wait). The wait is
  `KEYFLIP_PICK_LOCK_WAIT_MS` (default 60000, clamped to 1000..300000; any
  other value gives the default). The lock covers only the read-modify-write of
  `pace-state.json`. With `--attach` every other code is the command's own.
- **use-it-or-lose-it** (`--strategy use-it-or-lose-it`, or config
  `pace.strategy`). Among the accounts with headroom (not resting, below their
  safe-rate job cap) it picks the one whose weekly window resets soonest, so an
  account that resets on Friday is spent before one that resets on Monday. The
  5 h window and the job's model pool (Opus, Sonnet, Fable) still rest an
  account at 98 %, and the desktop app's account is taken only when no other
  fits. The pick and its reason are in the ledger (`pace.pick`).
- **Burned unused.** `keyflip pools history` shows, per account and weekly
  reset, the share that was still unused at the last reading before the reset
  (from `usage-history.jsonl` and `pools-history.jsonl`; week boundaries from
  the known reset time, else a fall in use). It measures only.
- **Two kinds of 429.** A spent pool rests the account so the next job goes
  elsewhere; a per-minute limit only paces new starts on that account for two
  minutes. Both come from the logs of jobs that ended (read by the agent) or
  from the plugin's `StopFailure` hook, and land in the ledger as `pace.limit`.
- **Account directories.** `~/.config/keyflip/accounts/<account>/claude`
  holds that account's CLI login (`0600`). A job runs where the login already
  lives: on the live CLI account it shares `~/.claude`, on an account a
  parallel session uses it shares that session's directory, so one refresh
  token never has two holders. The newer copy wins, keyflip does not renew a
  login while a job runs on it, and a renewed login is written back only to
  the same account. `ANTHROPIC_BASE_URL` never reaches the job, and a
  `settings.json` that routes to a gateway refuses it.
- **The desktop app** stays on one account. `keyflip pace` says when to move it
  and to which account; you or the switch flow make the move.
- **keyflip's agent** (`keyflip agent run`, every 10 minutes) reads health,
  quota and pace, renews logins, keeps the account directories in step, records
  429s, decides the desktop advice and writes `agent.tick` to the ledger and its
  last tick to `keyflip state`. Its short advice comes from a model on keysmith
  (`agent.model`, default the `cheap` alias, through the provider profile in
  `agent.provider`) or a Claude API key, never a subscription login. When the
  model cannot be reached, everything else still runs.
- **Plugin hooks.** The Claude Code plugin adds a `SessionStart` hook (the
  session's account and its pace as context) and a `StopFailure` hook (records
  a 429 by kind). It never swaps the credential of a running session.
- **A session that stopped at a limit goes on after the switch**
  (`keyflip config set pace.resumeAfterSwitch true`, off by default). An open
  terminal session uses the new account from its next request on, but one that
  waits at a usage limit sends none: it ends its wait and stands until you write
  something. With the setting on, the plugin's second `StopFailure` hook waits
  in the background and lets the session go on once keyflip moved the login,
  with one notice. It touches no session that works, goes on at most twice in
  five hours, and never on an account at whose limit the session stopped
  before. A limit that comes in within seconds of a switch wakes it only when it
  was still the old account's; otherwise it waits for the next switch. It goes on only while the session still shows the conversation that
  stopped: after `/clear`, `/resume` or `/rewind` it is left alone, and so it is
  when only a subagent met the limit. Not for the desktop app, an editor,
  `claude -p`, or a session with a config directory or a login of its own
  (`CLAUDE_CODE_OAUTH_TOKEN`). Two saved copies of one account count as one.
  `autoContinueAtUsageLimit: false` turns it off too, in any Claude settings that
  hold for the session, `--settings` included. Sessions that were open before the plugin was
  updated need a restart.
- Settings: `pace.hardStopPct` (98), `pace.reservePct` (5),
  `pace.jobBurnPctPerHour` (2), `pace.takeMorePct` (20), `pace.urgencyHours`
  (48), `pace.burnWindowHours` (24), `agent.intervalMinutes` (10),
  `agent.model`, `agent.provider`, `agent.useModel`.

### keyflipd: one background agent for everything (`keyflip daemon`)

`keyflip daemon start` installs one launchd agent, `dev.keyflip.daemon`, that runs all of keyflip's
background work, so no Claude session has to collect quotas, renew logins or watch accounts:

| part | what it does |
| --- | --- |
| `refresh` | the refresh daemon: watches every login and renews what is about to expire |
| `refresh-due` | `keyflip refresh --all --due` every 15 minutes |
| `runner` | `keyflip run serve`: queued jobs, exits, critical locks |
| `agent` | `keyflip agent run`: health, renewals, quota, pace, advice, the daily summary |
| `usage` | `keyflip quota --all --live` every `daemon.usageMinutes` (30): every provider, CodexBar's CLI included when installed; the Claude usage cache is kept current by `agent` |
| `conv-index` | the conversation index, when it was scheduled before |

A part that exits is restarted with a back-off. `start` unloads the separate jobs it replaces
(`com.keyflip.refresh-daemon`, `com.keyflip.refresh`, `com.keyflip.conv-index`, `dev.keyflip.runner`,
`dev.keyflip.agent`) and `keyflip daemon stop` loads exactly those again. The autoswitch service is left
alone: desktop moves stay with it, behind the switch gate. `keyflip daemon status` shows every part,
`keyflip daemon logs [part]` its log, `keyflip doctor` has a `daemon` line.

The agent's model is its own, never a subscription login: keysmith first (`agent.provider`,
`agent.model`), then a local Ollama (`agent.ollamaModel`), then a Claude API key (`agent.apiProvider`).
Its own decisions in a desktop switch (`agent.decisionModel`) run on the account in
`agent.decisionProvider`, and `keyflip ledger` names the profile that paid.
With no model reachable, renewals, readings and pacing still run; the advice and the daily summary's
wording wait. Its task skills (`skills/agent/`: collect quotas, renew logins, desktop move, daily
summary) are `SKILL.md` folders; a tool outside a skill's `allowed-tools` is denied, and no tool can
spend money. A browser reading that meets a sign-in page, a CAPTCHA or an OAuth consent screen stops
and writes a "needs human" notice (`keyflip daemon notices`). `keyflip daemon ui` prints the read-only
page on `http://127.0.0.1:47821` (data: `GET /api/state`: quota, pace, notices). Why keyflip's own
loop and not an outside harness: [docs/agent-harness.md](docs/agent-harness.md).

### Quota of record: every pool, one tool (`keyflip pools`, MCP `keyflip_pools`)

Agents ask keyflip for quota, not the admin: MCP tool **`keyflip_pools`** (or `keyflip pools --json`) returns
every pool in one reading: the saved Claude accounts (5h, weekly, Fable), the Antigravity (agy) groups and
credits, Kiro credits, Codex, Command Code monthly credits and weekly/five-hour windows, the keysmith gateway
spend caps (Console API keys, the failover key, TokenRouter, DeepSeek, Kilo), Qoder credits and the API credits
somebody read by hand (`keyflip pools record`, exact cents and an expiry date). Every row shows **used first,
then what is left**; credits show their exact number and expiry; Qoder shows no expiry. Pools that end within
7 days with more than 30 % unused are listed under `willExpireUnused`, soonest first. It only measures:
nothing is stopped, throttled or switched.

A keysmith cap whose window is over, or whose source is disabled or closed in keysmith, has the state `ended`
with the reason and nothing left. `keyflip config set pools.allocations '{"console:<account>": "tests only"}'`
notes what an account is for: every row of that account ends with the text (`allocation` in the JSON), and an
account named there that no reader knows gets a row that says so.

keyflip's own agent runs the pass: the refresh daemon (`com.keyflip.refresh`, every 15 minutes) calls the pool
watch at most once an hour, appends a line to `pools-history.jsonl` and raises (or closes) three exceptions in
`keyflip exceptions` and in the notify channel: `pool-expiring-unused` (ends within 48 h with more than 30 %
unused), `pool-burning-fast` (a weekly pool above 80 % used before 60 % of its week has passed) and
`reader-auth-error` (a reader cannot sign in). A Console credit reading taken in with `keyflip pools record --console`
adds two more: `api-promo-expiring` (a promo with any amount left within 72 h) and `api-purchased-dropped` (the
purchased balance fell between two readings, or is no longer on the page); the generic 48 h/30 % rule never fires for a Console promo.
`KEYFLIP_POOLS_WATCH=off` stops the hourly pass.
Qoder is read by `scripts/readers/qoder_usage.py` (drives the interactive qodercli, sends no prompt).

Codex rows come from the reading `keyflip quota` (and the daemon) keep in `tool-usage.json`: the account's own
usage endpoint, no model call, and it measures the whole account, other people's spend included. `keyflip pools`
itself makes no network call; it reads that cache. The local session record under `~/.codex/sessions` only holds
this machine's last rate-limit snapshot, so it is the fallback for a pool the cache has no row for, and a snapshot
whose window has already reset is shown as `unknown`, never as its old percentage.

### Every provider in one panel (`keyflip quota --all`)

`keyflip quota --all [--live] [--json]` lists every provider and account in use: the saved Claude
accounts, Codex, Gemini CLI, Antigravity, Kiro (each account and API key), Qoder, Cursor, Copilot,
opencode, TokenRouter, OpenRouter, Groq, Mistral, Cloudflare, Kilo, DeepSeek (its request count), the Console
API credits, keysmith's spend caps and computing power (Kaggle, Colab, this Mac's GPU). Each row
has used, left, the unit, the reset time, the source and its age, and a state (ok, near, out, unknown),
or the exact reason there is no reading. keyflip's own readers stay where they read best (several Claude
accounts, Codex, Kiro, Antigravity pools, Console credits); [CodexBar](https://github.com/steipete/CodexBar)'s
CLI is a reader for the rest when it is installed (`brew install steipete/tap/codexbar`; without it
those rows say `codexbar not installed`); keysmith's sources give the x-ratelimit rows. keyflipd serves
the same data at `GET /v1/usage` and the pace at `GET /v1/pace`; MCP `keyflip_usage_panel` (read-only).
A SwiftBar / xbar menu-bar plugin is in `menubar/keyflip.2m.sh`. Details: [docs/panel.md](docs/panel.md).

### Headless import (`add --token`)

`keyflip add <name> --token <file|->` saves a raw credentials JSON blob
(`{"claudeAiOauth":{...}}`) as an account without any login flow — for CI or
provisioning. The blob is read from a **file or stdin, never argv**. It asks
for confirmation on a TTY; piped/scripted use must pass `--force`, and
overwriting an existing account always requires `--force`.

### VS Code

The VS Code Claude Code extension shares the CLI's credential store, so every
keyflip switch already applies to it (reload the window to pick it up). A thin
companion extension in [`vscode-keyflip/`](vscode-keyflip/) adds a status-bar
account indicator (with 5h/7d quota in the switcher), a QuickPick account switcher,
a one-click **Open Dashboard** (`keyflip panel`), and a status view — see its
[README](vscode-keyflip/README.md) ([TR](vscode-keyflip/README.tr.md)) for local install.

### Seeing all your sessions after a switch (macOS)

The Claude **desktop app** keeps its "Recents" as a per-account index at
`~/Library/Application Support/Claude/claude-code-sessions/<accountUuid>/<orgUuid>/`,
so by default each account only shows the Code sessions you started under it.

On every switch (while the app is closed), keyflip **consolidates** that index —
copying the Code-session pointers from your other accounts into the active one, so
its Recents shows them all. The same pass covers **Cowork** session pointers, and
also merges the base app with every **instance clone** (`User Data/claude-code-sessions`
and `local-agent-mode-sessions`), so a chat opened in a clone appears everywhere.
Same-name files from different accounts are kept apart by falling back to
`local_<cliSessionId>.json`; a running clone is skipped (quit it and re-run), and
`--no-instances` keeps the pass to the base app. It backs up each store first and
only ever _adds_ files (never deletes).

> Your `~/.claude/projects` transcripts are account-independent already; this just
> makes the app's list surface them. **Cloud "Chat" conversations (claude.ai) are
> not touched** — they live server-side per account and can't be merged locally.

### Switching the desktop app's login too (macOS, experimental)

The Claude **desktop app** has its own login, separate from the CLI. Its _actual_
session is the claude.ai cookie in its `Cookies` DB (the `oauth:tokenCache` blobs
in `config.json` are just a cache the app re-derives from that cookie on launch).
keyflip therefore captures and swaps **both** — so `keyflip <name>` can flip the
CLI _and_ the desktop app to the same account, once each account's desktop login
has been captured.

The desktop app's login is **independent** from the CLI's — they can even be on
different accounts at the same time. `keyflip add` captures **whatever is signed
in right now**: the CLI login and/or the desktop app's (auto-detected). So per
account: sign in (app and/or CLI), run `keyflip add`, done. `keyflip list`
shows what each account has captured (`[cli ✓|— | app ✓|—]`); if the app's account
can't be auto-identified, save it under a new name (`keyflip add <name> --app`).
An existing account is attached only when the app's login can be confirmed as that
account; otherwise sign in in the app as that account and run `keyflip add` again.

After that, `keyflip <name>` (app closed → reopened) swaps the CLI creds **and**
the desktop-app login (token + session cookie), so both come up on the chosen
account — no manual re-login. `config.json` and the cookie DB are backed up first
(`~/.config/keyflip/backups/`).

A saved _capture_ is not the same as a _live login_, and the difference shows: if
claude.ai has rotated or revoked that session since it was captured, the app deletes the
cookie on launch and opens on its **sign-in screen** — even though its token cache is
intact and decryptable. Nothing automated can fix that (only a sign-in mints the
cookie), so keyflip reports it instead of looking healthy: `keyflip list` marks the app
`(signed out on disk…)` while its capture is still `app ✓`, `keyflip doctor` runs a
**desktop app session** check (and shows the cookie's expiry when it is there), and
after a switch that reopens Claude, keyflip waits a few seconds and warns if the app came
back signed out. The fix in every case is one sign-in in the app plus `keyflip add
<name>`; the CLI, the browser session and every other capture stay switched.

One specific and easy-to-blame cause: the app **updated itself**. Squirrel/ShipIt swaps
the bundle and relaunches the app, and on that relaunch Chromium may not have flushed the
`claude.ai` session cookie back to disk yet — so the live jar reads as signed out while
your saved capture is perfectly fine, and it _looks_ like logins stopped working with no
change on keyflip's side. `keyflip doctor` dates the installed bundle and says so
("the app was UPDATED <date> (vX)…) instead of implying a broken capture. `keyflip add
--dry-run` shows what a capture _would_ save and whether the app's jar currently holds a
usable session, without writing anything. On a Mac it opens no Keychain window; add
`--read-keychain` to have it read which account the app is on.

> Experimental: it rewrites the app's `config.json` login while the app is closed.
> If a saved token has fully expired the app may ask you to log in again; just
> re-`add` that account. Restore a backup if anything looks off.

> Switching should happen while Claude is closed, or Claude may overwrite the change on exit.
>
> - **Interactive** (menu, or `keyflip <name>` in a terminal): if Claude is open you're **asked before it's closed** — answer _no_ to cancel.
> - `--restart`: close & reopen Claude without asking (macOS).
> - `--force-after[=<seconds>]`: like `--restart`, for an agent whose turn hangs. The switch waits this long (60 by default) for the sessions that are working, then asks whether to cut them. Yes, or no answer within a minute: they are interrupted, ended if that does not help, and recorded for the resume on the new account. No: the switch waits until they are done. Without a terminal a notification comes instead of the question, and `keyflip agent wait` says no; if nobody could see either, nothing is cut.
> - `--force`: switch without closing Claude — restart it yourself afterward. If the **desktop app** is running on another account it can rewrite the shared login and undo the swap; `--force` warns you and suggests `--restart`.
> - `--dry-run`: prints the plan (which surfaces would be written, what blocks it, whether that account can still authenticate) and writes nothing — safe with Claude open.
> - Every switch then **reads itself back**: it re-checks the account it just moved to (token expiry, the app's session cookie, the CLI identity on disk) and tells you `usable now` / `usable, decaying` / `NOT usable` instead of trusting a clean exit. `--no-verify` skips it; `--rollback-on-fail` additionally puts the previous account back when the read-back says the switch didn't land — opt-in, because a rollback re-writes credential stores and `keyflip undo` cannot help (it only reverts keyflip's metadata repo).
> - Non-interactive (piped/CI) with Claude open and no flag: refuses rather than closing your app unexpectedly.

---

### Multi-instance mode: run several accounts simultaneously (macOS-only)

> **macOS only.** These commands clone a macOS `.app` bundle into `~/Library/Application Support`,
> launch it with `open`, and drive it through AppleScript — none of which exists on Linux/Windows.
> There they fail early with _"`<Tool>.app` not found at `/Applications/...`"_. Use `keyflip switch`
> instead: credential switching works on every platform; only app clones are macOS-only.

Claude Desktop cookies expire every ~30 days, forcing frequent re-logins. keyflip solves this by creating **isolated app clones** — each runs independently with its own user data directory, so sessions persist indefinitely.

**How it works:** Each instance is an APFS copy-on-write clone of the tool's `/Applications/<Tool>.app`, consuming near-zero additional disk space. It uses `--user-data-dir` for complete session isolation. Where the app exposes an auto-update switch, `create` turns it off so an update cannot replace the clone's bundle under a signed-in account: Claude reads `disableAutoUpdates` from the clone's `User Data/config.json`, and ChatGPT gets its Sparkle `Info.plist` feed emptied (best-effort). Because the plist is sealed by the code signature, the clone is then re-signed ad-hoc (Apple's nested helpers are left alone); if signing fails the original plist is restored so the clone still launches. Kiro and Cursor expose no such switch. `keyflip instance harden` re-applies it to existing clones (quit a running clone first — the app owns `config.json` and would rewrite it), and `keyflip doctor` reports the LIVE state — a controllable clone that is still ON is a warning; a tool with no switch is reported plainly, never nagged.

```bash
# Create an isolated instance for a specific account
keyflip instance create claude yahoo@gmail.com

# Launch that instance (closes all other Claude instances first to avoid routing traps)
keyflip instance launch claude yahoo@gmail.com

# List all instances across all tools
keyflip instance list

# Focus a running instance window
keyflip instance focus claude yahoo@gmail.com

# Kill a running instance
keyflip instance kill claude yahoo@gmail.com

# Re-apply the app's auto-update switch (all instances when no target is given)
keyflip instance harden

# Enable all instances (launches all saved accounts as separate instances)
keyflip instance enable-all claude
```

**Supported tools:** `claude`, `kiro`, `chatgpt` (verified against installed apps — Claude.app, Kiro.app, ChatGPT.app) and `cursor` (standard path; defined but not present on the verification machine). All are Electron apps, so `--user-data-dir` gives real cookie/session isolation. Adding another tool is one entry in `TOOL_ADAPTERS` (`src/instances.js`).

**Instance location:** `~/.keyflip-instances/<tool>/<account>/` (a short path on purpose: Kiro opens a Unix socket under its user-data dir, and macOS caps those paths at 103 characters — the old `~/Library/Application Support/keyflip-instances` location made every Kiro clone fail with `listen EINVAL`. Existing instances are moved there automatically on first use.)

- `<Tool>.app` — isolated app clone
- `User Data/` — Chromium user data (cookies, cache, extensions)
- `Config/` — config directory, passed to the app when the adapter defines a config env (Claude: `CLAUDE_CONFIG_DIR`)
- `profile.json` — metadata (creation date, paths, auto-update state read back after the write)
- `instance.pid` — running process ID (if active)

**Disk usage:** APFS clone-on-write means each clone shares physical storage with the original app. Only changed blocks (config files, user data) consume actual space — typically <50 MB per instance.

**Deep link trap avoidance:** When launching a specific instance, keyflip closes ALL other instances of that tool first. This prevents macOS from routing deep links (e.g., `claude://` URLs) to the wrong instance.

**Which logins are actually isolated:** a clone isolates the app's _profile_ (cookies,
caches, window state), not every credential the tool owns. Claude is the only fully
clone-isolated tool: its CLI config (`CLAUDE_CONFIG_DIR`) and desktop user data both
live inside the instance. ChatGPT/Kiro keep their login in a global store
(`~/.codex/auth.json`, the Keychain and `~/.aws/sso/cache`) that every clone shares —
using a clone for a different account still needs `keyflip chatgpt switch` /
`keyflip kiro switch` first. Antigravity (Keychain `gemini/antigravity`) and Qoder
(`~/.qoder/.auth/user`) have no instance adapter and keep their auth in a global
store — cloning would not separate them. Cursor is defined but unverified on the
test machine.

**Troubleshooting:**

- _“No instance found for claude/work”_ — create it first; the slug is the account name, so `yahoo@gmail.com` and `yahoo` are different slugs. `keyflip instance list` prints the exact `tool/slug` pairs.
- _“`<Tool>.app` not found at `/Applications/…`”_ — keyflip clones the app, it does not download it. Install the base app or choose a tool that is installed.
- _The clone opens signed out_ — `create` copies the app, not a login. Restore the account's saved app session **into that clone**: `keyflip <account> --instance claude/<slug>`. A plain `keyflip <account>` only touches the base app.
- _`harden` refuses while the clone is running_ — quit it first (`keyflip instance kill claude/<slug>`). A running app owns `config.json` and rewrites it on exit, so writing underneath it would silently revert.
- _Launching one instance closes the others_ — deliberate; two live copies would make macOS route deep links to the wrong one.
- _`du` reports hundreds of MB per clone_ — expected on APFS: untouched blocks are shared physically. Judge real cost with a before/after `df`.
- _The clone will not launch after `harden` patched `Info.plist`_ — current keyflip re-signs the outer bundle
  ad-hoc immediately after patching and puts the original plist back if signing fails, so this should not
  happen. If a clone created by an older version is stuck, quit it and re-run
  `keyflip instance harden <tool>/<slug>`; as a last resort recreate the clone. Do **not** repair it with
  `codesign --deep`: deep-signing rewrites Apple's nested helpers, which the automated path deliberately
  leaves untouched.

**Backward compatibility:** The old `keyflip claude-profiles` commands still work via a compatibility wrapper that maps them to the generic `keyflip instance` system. Use `keyflip instance --help` for current syntax.

---

## Alternatives & how keyflip compares

The Claude tooling space is crowded, but most tools do **one** of these jobs;
keyflip combines them in a single CLI+MCP tool with **no GUI and no always-on
daemon**, and it's the rare one that also swaps the **desktop app's** login.

| Project                                                                                     | Stars | Type               | What it does                                                        | keyflip also…                                                                         |
| ------------------------------------------------------------------------------------------- | ----- | ------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [farion1231/cc-switch](https://github.com/farion1231/cc-switch)                             | 112k  | Rust/Tauri **GUI** | All-in-one provider + MCP + skills manager for 7 AI CLIs            | …does providers/MCP/skills **in CLI+MCP**, plus OAuth account & desktop-app switching |
| [musistudio/claude-code-router](https://github.com/musistudio/claude-code-router)           | 35k   | TS router          | Routes requests to different models/providers (rules, transformers) | …has a **command-started** failover proxy (not an always-on router)                   |
| [Wei-Shaw/claude-relay-service](https://github.com/Wei-Shaw/claude-relay-service)           | 12k   | Hosted relay       | Self-hosted multi-account relay + dashboard                         | …pools/rotates accounts **locally**, no server to run                                 |
| [realiti4/claude-swap](https://github.com/realiti4/claude-swap)                             | 712   | Python CLI         | Switch Claude Code **accounts** (our original inspiration)          | …+ providers, proxy, desktop app, sessions, MCP                                       |
| [jolehuit/clother](https://github.com/jolehuit/clother)                                     | 371   | Go CLI             | Multi-provider switch                                               | …+ accounts, proxy, sessions, desktop, MCP                                            |
| [guyskk/claude-code-config-switcher](https://github.com/guyskk/claude-code-config-switcher) | 83    | Go CLI             | Provider switch (Kimi/GLM/MiniMax…)                                 | …+ everything above                                                                   |
| [Danielmelody/ccconfig](https://github.com/Danielmelody/ccconfig)                           | 62    | JS CLI             | Quick provider switch                                               | …+ everything above                                                                   |
| [yaakua/cc-copilot](https://github.com/yaakua/cc-copilot.com)                               | 56    | TS GUI             | Desktop GUI: projects + providers + sessions                        | …CLI+MCP, agent-drivable                                                              |

**keyflip's niche:** OAuth **account** switching **+** third-party **provider**
routing **+** a **failover proxy** **+** **desktop-app** login swap **+**
session/Cowork/Chat browsing **+** a full **MCP** surface + agent skill — one
dependency-free tool, tokenless-published with provenance. It's brand new (no
mindshare yet); the giants above have far more users, and keyflip's desktop-app
crypto features are macOS-first (see _Platform scope_ above).

---

## How it works

| Piece                         | macOS                                         | Linux / Windows                              |
| ----------------------------- | --------------------------------------------- | -------------------------------------------- |
| Live login token              | Keychain item `Claude Code-credentials`       | `~/.claude/.credentials.json`                |
| Saved profile tokens          | Keychain items `keyflip:<name>`               | `~/.config/keyflip/creds/<name>.cred` (0600) |
| Account identity              | `oauthAccount` + `userID` in `~/.claude.json` | same                                         |
| Profile metadata (no secrets) | `~/.config/keyflip/<name>.json` (0600)        | same                                         |

The backend is auto-detected: if a credentials **file** already exists it's used (any OS); otherwise macOS uses the Keychain. A switch copies the saved token into the live slot **and** patches the two fields in `~/.claude.json`. When switching _away_, keyflip first re-saves the current account's (possibly refreshed) token so nothing goes stale — including auto-saving a logged-in account you hadn't saved yet, so its token isn't lost.

### Security notes

- **Config integrity:** writes to `~/.claude.json` are atomic and preserve the file's mode; if that file exists but is not valid JSON, keyflip refuses to touch it rather than risk clobbering your settings.
- **macOS Keychain:** tokens are written by feeding `security -i` on **stdin** (hex-encoded), so the secret never appears in the process table; `/usr/bin/security` is invoked by absolute path. (Only blobs too large for the stdin line-length budget fall back to an argv write.)
- **Exports:** `keyflip export` files contain login secrets — they're written `0600` with a loud warning; pipe to `-` and encrypt (e.g. gpg) for transport, and delete after importing.
- Switch while Claude is closed. The macOS app/`--restart` quit and reopen it for you; elsewhere keyflip warns if Claude is running and asks you to restart it after switching.

---

## Testing & CI — how "all versions" is covered

You don't need to own every OS. Two layers:

1. **Hermetic unit tests** (`node --test`, in `test/`). The credential store and `~/.claude.json` are abstracted behind a context object, so tests inject an in-memory store and a temp home directory. The logic is OS/version-independent, so these tests exercise it identically everywhere.

   ```bash
   npm test
   ```

2. **GitHub Actions** (`.github/workflows/ci.yml`) runs the suite on **`ubuntu-latest` + `macos-latest`** with **Node 22** for every pull request and on `main`: two real operating systems, for free. Windows is not in it.

Add more Node versions or OS images by editing the `matrix` in the workflow.

### Code style and `git blame`

`npm run lint` (eslint) and `npm run format:check` (prettier) both gate the
`lint & format` job, and the pre-commit hook runs `eslint --fix` + `prettier
--write` over staged files. Run `npm run format` before pushing if you have
been editing outside the hook.

The repository was brought under prettier in a single sweep, which would
otherwise make `git blame` credit that one commit for most lines in the tree.
The sweep is recorded in `.git-blame-ignore-revs`. GitHub honours that file
automatically; locally you opt in once per clone:

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

---

## Troubleshooting

- **Corporate proxy / TLS interception:** token refresh and usage checks hit
  Anthropic over HTTPS with Node's bundled CAs. Behind a MITM proxy, point Node
  at your CA bundle: `export NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem`.
- **`[throttled]` in `list --usage`:** the usage _endpoint_ throttled that
  token — it does **not** mean the account is rate-limited. Try again later.
- **`[expired]`:** the stored token can't authenticate anymore — log that
  account in once and run `keyflip add`.
- **"keychain locked":** unlock the login keychain; keyflip's own profile
  storage falls back to files automatically so you can keep working.

---

## Reset & uninstall

```bash
keyflip reset                # FACTORY reset — DELETE all keyflip data (accounts,
                             #   providers, backups, history), keeping keyflip installed.
                             #   Your live Claude login is NOT touched; ~/.claude/projects kept.
keyflip reset --soft         # keep accounts; clear only runtime state (history, breakers,
                             #   proxy state, caches, logs) + route Claude Code back to the sub
keyflip reset --logout       # (factory or --soft) also CLOSE + sign OUT every live surface:
                             #   CLI (kills running Claude Codes), browser (quits it + clears
                             #   claude.ai/extension), desktop app (quits, stays closed) — total zero
keyflip reset --logout --no-desktop   # ...but leave the desktop app signed in (e.g.
                             #   when you're using it right now)

keyflip uninstall            # remove keyflip from this machine, keep saved data
keyflip uninstall --purge    # ...and delete saved data + Keychain items too
```

`uninstall` auto-detects how keyflip was installed (the `install.sh` layout or an
npm global) and removes the right things; it never touches your live Claude login
(run `keyflip reset --logout` first if you also want to sign out) or a source
checkout. The shell script still works too:

```bash
./uninstall.sh               # macOS/Linux: remove CLI + apps, keep saved profiles
./uninstall.sh --purge       # also delete saved profiles
npm uninstall -g keyflip     # if installed via npm (any OS)
```

---

## Publishing (maintainers)

Releases publish to npm via **Trusted Publishing (OIDC)** — no `NPM_TOKEN`
secret lives in this repo (GitHub Actions proves its identity to npm with a
short-lived token; provenance is attached automatically).

One-time bootstrap (a package must exist before its trusted publisher can be
configured):

1. **First publish, manually** from your machine — this uses your interactive
   `npm login`, not a stored token:
   ```bash
   npm login
   npm publish --access public        # creates keyflip
   ```
2. On **npmjs.com** → the package → **Settings → Trusted Publisher → GitHub
   Actions**, enter: user `hakkisagdic`, repository `keyflip`, workflow
   `publish.yml`. Save.
3. From then on it's fully automated & tokenless: bump `version` in
   `package.json`, then
   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```
   `.github/workflows/publish.yml` verifies that the tag matches `package.json`,
   runs tests and `npm audit`, publishes `keyflip` to npm over OIDC with
   provenance, and creates the GitHub Release with the tarball (tag → test →
   audit → npm → GitHub Release).

---

## Website

The `/website` directory contains the project's marketing and documentation site, built with Astro. It is a standalone sub-project with its own `package.json`. See [`website/README.md`](website/README.md) for development and deployment instructions.

---

## License

[MIT](LICENSE)

---

_Not affiliated with Anthropic. “Claude” and “Claude Code” are trademarks of Anthropic._
