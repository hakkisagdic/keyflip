# keyflip — Complete Use-Case & Scenario Catalog

> A comprehensive, self-contained tour of **every** keyflip workflow and its
> variations. Written to be dropped into NotebookLM (or any doc tool) as the source
> for a walkthrough video. Turkish mirror: [`USE-CASES.tr.md`](./USE-CASES.tr.md).

---

## 0. The mental model (read this first)

keyflip operates multiple Anthropic / Claude accounts on one machine. To use it well,
hold four ideas in your head:

**Four login surfaces.** An "account" can be logged in on up to four independent
surfaces, and keyflip's job is to keep them pointing at the same account:

| Surface | Where the login lives | Notes |
|---|---|---|
| **CLI** (Claude Code) | macOS Keychain `Claude Code-credentials`, else `~/.claude/.credentials.json` | The one most switches touch. |
| **Desktop app** (Claude.app) | app's own token + session cookie (machine-bound safeStorage) | Optional; captured separately. |
| **Browser** (claude.ai) | the browser's cookies | The **Claude Chrome extension has no login of its own** — it inherits this. |
| **Extension bridge** | native-messaging host | Refuses to connect if browser account ≠ CLI/desktop account ("user mismatch"). |

**Accounts vs. providers.** An **account** is an OAuth subscription (Pro/Max/Team).
A **provider** is a different *API endpoint* (relay, gateway, Bedrock, OpenRouter, a
custom base URL) that keyflip points Claude Code at by patching `settings.json`.
Switching accounts changes *who is billed*; switching providers changes *where
requests go*.

**Sessions are account-independent.** Chat transcripts live in `~/.claude/projects`
and belong to no account — they are always safe to keep, move, and merge.

**Safety rules keyflip always follows.** Never switches/logs-out/deletes without
consent; secrets go only to the OS credential store and never onto the command line;
mutations are serialized and transactional; `--json` gives machine-readable output.

---

## 1. First run — capturing your accounts

You can only switch between accounts keyflip has *captured*. Capturing reads a live
login and stores it. Pick the path that fits:

### 1.1 The full guided onboarding — `keyflip onboard`
**Goal:** set up several accounts from scratch, hands-off as much as possible.
```bash
keyflip onboard              # per account: sign in → capture (CLI + browser) →
                             # point the live CLI at it → optionally capture the
                             # desktop app → sync chats → "add another?" → repeat
keyflip onboard --manual     # same, but paste a login code/URL (e.g. email-code logins)
```
- Between accounts it signs the browser out of the previous one, so account #2 is a
  clean login (pressing Enter logs the first out).
- Interactive (needs a TTY). Run it in a normal terminal, ideally **not** inside the
  desktop app's own terminal.
- **Variation:** skip the desktop capture when prompted (type `s`) if you only use the CLI.

### 1.2 The lighter wizard — `keyflip setup`
**Goal:** capture the current login, then auto-detect each new one as you sign in.
```bash
keyflip setup                # captures now; then watches for /logout→/login (or the
                             # desktop app) and saves each new account until you type d
```

### 1.3 Capture whatever is logged in right now — `keyflip add`
**Goal:** one-shot, scriptable capture of the *current* login.
```bash
keyflip add                  # save the currently-logged-in account(s): CLI + desktop
keyflip add work             # ...naming it "work"
keyflip add work --app       # capture the DESKTOP APP login only
                             # (an existing "work" only when the app's login is confirmed as it;
                             #  otherwise sign in in the app as that account and run it again, or use a new name)
keyflip add work --token creds.json    # import a raw credential from a file
some-cmd | keyflip add work --token -   # ...or from stdin (secrets never on argv)
```

### 1.4 Official browser sign-in, isolated — `keyflip login`
**Goal:** add an account by signing in fresh, without disturbing your current login.
```bash
keyflip login                        # official `claude auth login` in an isolated dir
keyflip login work --email a@b.com   # pre-fill the email
keyflip login --fresh                # clear claude.ai in every browser first (disconnects the extension)
keyflip login --manual               # paste the code/URL yourself (email-code, SSO)
```
- The only human step is approving in the browser that opens.
- **Gotcha:** OAuth reuses the browser's current claude.ai session. If the browser is
  signed into a *different* account, keyflip captures THAT; with a saved name or
  `--email` it refuses and writes nothing. Fix: `keyflip login <name> --manual`, and
  open the URL it prints in a private window. (`--fresh` signs every browser out of claude.ai.)

---

## 2. Seeing state (always safe, no consent needed)

```bash
keyflip status               # which account each surface is on (CLI + desktop app)
keyflip status --json        # {"cli":{"email":…},"app":{"name":…,"email":…}}
keyflip list                 # all captured accounts, which is active on each surface
keyflip list --usage         # + each account's 5h / 7d quota utilization
keyflip list --usage --json  # machine-readable usage + headroomPct + usageStatus
keyflip doctor               # config + login + endpoint reachability + a real desktop-app login check
                             # + every background service: installed / held / last output
```
- `list` shows a **web** column and a browser/extension footer, warning on a mismatch.
- `doctor`'s **desktop app session** check reads the app's own cookie jar, so a capture
  that claude.ai no longer accepts is reported instead of looking healthy. `list` marks the
  app `(signed out on disk…)`, and `list --json` carries `appSessionLive` / `appSessionExpires`.
- On a Mac `list` and `status` never open a Keychain dialog. What they could not read they say:
  the app's account is `(not confirmed: …)` (`activeAppUnconfirmed` in `list --json`,
  `appUnconfirmed` in `status --json`) and a browser is `not checked` (`browsersUnread`; its
  `browserSignedIn` stays `false`). `keyflip status --read-keychain` and `keyflip browser status` read them.
- `usageStatus` sentinels: `ok`, `expired` (re-`add` the account), `throttled`
  (**unknown**, not proof of a rate-limit), `error`, `no-creds`/`no-token`.

### Is anything running unattended?

keyflip can put four jobs on a timer, and `keyflip doctor` reports each one as three separate
facts — the file is installed, the system is holding it, and when it last produced output:

```bash
keyflip doctor
#   ✓ background services — 2 of 4 scheduled — dream: off · refresh: nightly at 04:30 ·
#     spoke 9 h ago · daemon: off · conv: every 30 min · spoke 13 min ago

keyflip doctor --json        # every job as a row: installed, loaded, lastRun, cadenceMs, does, install
keyflip refresh --schedule-status     # per job: launchd/cron, held?, last output, the log path
keyflip conv index --schedule-status
keyflip dream status
```

A receipt only proves the promise was made, so the warnings fire on the gap between the promise
and the evidence: a plist launchd never picked up, a job that has been silent past twice the
cadence it was installed with, and a conversation index older than a day that nothing refreshes.
`loaded: null` in `--json` means doctor did not ask the system (no runner available) — it never
means "not running".

---

## 3. Switching accounts (needs consent — it changes billing)

```bash
keyflip work                 # switch to "work" (asks before closing Claude)
keyflip 2                    # switch by list number
keyflip work --force         # swap in place; a running Claude Code picks it up next request
keyflip work --restart       # also close & reopen the desktop app (full switch)
keyflip work --browser       # ALSO align the browser + Chrome extension to this account
keyflip next                 # rotate to the next saved account
keyflip next --strategy best            # pick the account with the most headroom
keyflip next --strategy next-available  # first account that isn't exhausted
```
- **Inside a live Claude Code chat:** prefer `--force` — the session continues on the
  new account without closing anything.
- **`--browser`** restores that account's saved browser session (captured during
  onboard/login), quitting + reopening the browser; the extension follows claude.ai by itself.
- Every switch also re-syncs chats across accounts (deferred if the desktop app is open).
- **After `--restart` keyflip verifies the app** — it waits a few seconds and re-reads the
  desktop app's cookie jar. If Claude came back on its sign-in screen (claude.ai rotated or
  revoked the saved session), it warns rather than claiming a clean switch. The fix is one
  sign-in in the app followed by `keyflip add <name>`; nothing automated can mint that cookie.

---

## 4. Hitting a rate limit / usage cap

```bash
keyflip list --usage --json                 # 1) find candidates with headroomPct > 0
keyflip work --force                         # 2) after consent, switch to a fresh one
keyflip next --strategy best                 # ...or let keyflip choose the best
keyflip autoswitch --threshold 90 -y         # long unattended runs: auto-rotate the CLI
                                             #   credential at 90% (never touches the app)
```
- `autoswitch` skips accounts whose **circuit breaker** is open (repeatedly failing)
  and logs every failover.
- For request-level failover (mid-request 429/5xx), see the proxy (§10).

---

## 5. Browser & the Claude Chrome extension (macOS)

The extension inherits the browser's claude.ai session; a mismatch blocks it.
```bash
keyflip browser status               # the browser's claude.ai account + mismatch flag
keyflip browser logout               # clear the claude.ai session (reversible; quit browser first)
keyflip browser capture work         # SAVE the browser's claude.ai session under an account
keyflip browser sync                 # print the plan (browser restart!); add --yes to carry it out
keyflip browser sync --for desktop --yes   # follow the desktop app's account instead of the CLI's
keyflip browser sync work --yes      # ...restore a specific account's session
keyflip browser capture --account work   # save the browser's current session under that account
keyflip browser status --browser brave   # target one browser (chrome|brave|edge|arc)
```
- Sessions are captured automatically during `onboard`/`login` while the browser is on
  that account; `browser capture <account>` does it on demand, `browser sync` and
  `<name> --browser` replay them. Capture refuses a browser that is signed into claude.ai
  as a different account — it would file those cookies under the wrong name.
- What is saved here is also what `keyflip chat --as <account>` reads: a captured browser
  session makes that account's cloud Chat history readable without switching to it.

---

## 6. Providers — third-party endpoints (relays, gateways, Bedrock, OpenRouter)

Use when you want a custom base URL / API key instead of the OAuth subscription.
```bash
keyflip provider add relay --base-url https://relay.example --key-file key.txt
cat key.txt | keyflip provider add relay --base-url https://relay.example --key-file -
keyflip provider add relay --base-url … --auth-scheme api-key --model haiku=claude-haiku-4-5
keyflip use relay            # route Claude Code to it (no restart — settings hot-reload)
keyflip provider off         # back to the OAuth subscription
keyflip provider list        # which providers exist / which is active
keyflip speedtest relay      # pick the fastest of a provider's candidate endpoints
keyflip test relay           # one real request → auth ok? (auth/network/4xx/5xx)
keyflip desktop gateway-experimental relay   # experimental: the DESKTOP APP through a provider (restart app)
keyflip gateway off | status
```
- Switching a provider does **not** change the OAuth account; `provider off` restores it.
- Never put a key in argv — always `--key-file <file|->`.

---

## 7. Running a second account in parallel (one terminal)

```bash
keyflip run work -y -- --resume         # run Claude Code as "work" ONLY in this terminal
keyflip run work --share-history -y     # ...sharing conversation history too
keyflip run work --no-share             # isolate history as well
keyflip link work                       # map THIS directory tree to "work";
keyflip run                             #   then plain `run` here uses it
keyflip link --remove                   # unmap
```
- Isolates via `CLAUDE_CONFIG_DIR`; other terminals and the desktop app keep their
  account. **Warning:** an in-session token refresh can log out other live copies of
  the same account.

---

## 8. Finding & resuming past conversations (local, account-independent)

```bash
keyflip sessions                       # list all Claude Code conversations, all accounts
keyflip sessions --search "oauth"      # search transcripts
keyflip sessions --here                # only sessions started in this directory
keyflip resume 3                       # print the resume command for list item 3
keyflip resume <id> --run              # launch `claude --resume <id>` in its original dir
keyflip cowork                         # browse Claude desktop Cowork sessions (all accounts)
keyflip cowork --search T | --all
keyflip chat                           # list claude.ai cloud Chats (EXPERIMENTAL)
keyflip chat get <short-id|title>      # read one conversation (short ids from the listing work)
keyflip chat search "<words>"          # find one by title
keyflip chat --as <account>            # read ANOTHER saved account, no switching
keyflip foreign --list                 # find OTHER agents' session files on this machine
keyflip foreign <file> [--format md|html|json]   # normalize one into the same view
keyflip threads suggest                # one TASK split over 2+ accounts? see §9.1
```
- `resume` is project-scoped — it handles the `cd` to the transcript's original dir.
- `chat` authenticates with a claude.ai session cookie, found automatically and printed
  with every result: the desktop app's cookie, else a browser signed into claude.ai
  (current app builds keep `sessionKey` in memory only), else the account's saved
  snapshot. It needs a fresh Cloudflare clearance: a 403 means stale, not logged out —
  `keyflip chat --flush` closes/reopens the app once and retries. `--as <account>` reads
  that account's saved browser session (`keyflip browser capture <account>` saves it;
  `browser sync` restores it into the browser — they are opposite directions; keyflip also
  refreshes the app login it switches away from) — cookies only decrypt on the
  machine+browser that captured them. Titles only — bodies: `keyflip recall`.
- `conv` reads Cursor natively — the editor's `state.vscdb` (one chat per composer, not one per DB
  file), the `cursor-agent` CLI store and its `agent-transcripts` mirror — while `foreign` still
  normalizes a Cursor SQLite DB you point at directly (a `-wal` sibling is replayed first so the
  recent chats it holds aren't missed, and keyflip says so when the WAL is there but cannot be
  folded in). `foreign` also reads opencode / Gemini /
  **Qoder CLI** JSONL and Copilot YAML; a file you point at directly may also be a plain-JSON
  log or Aider's `.aider.chat.history.md`. **Command Code** sessions
  (`~/.commandcode/projects/<slug>/*.jsonl`) are read in both on-disk layouts — the flat
  `{role, content}` event log and the v3 `{type:'session'|'message'}` one — with
  `.checkpoints.jsonl` sidecars and thinking/tool-result payloads skipped; their title comes
  from the `<sessionId>.meta.json` sidecar and they appear as `--app command-code`.
  Discovery is newest-first with a per-tool
  file budget, so one chatty tool cannot bury the rest; a tool's non-session folders
  (`log/`, `snapshot/`, `tool-output/`, Qoder's `subagents/`) are skipped, and so is anything
  credential-shaped (`auth.json`, `credentials.json`, `oauth*.json`) — keyflip will never hand a
  live token to the renderer. A file whose format it does not recognize is an error, not an
  empty chat.

---

## 9. Keeping chats in sync across accounts

`consolidate` makes the desktop app's **indexes** agree. It does not make one piece of *work*
addressable — and that is the thing that breaks when a quota runs out mid-task:

```bash
keyflip consolidate                    # every account's chat index shows ALL conversations
keyflip consolidate --watch            # re-sync on an interval whenever the app is closed
keyflip consolidate --watch --interval 60
```
- The desktop app's store is locked while it runs, so a one-shot offers to
  close→sync→reopen the app (`-y` to skip the prompt). Also runs automatically on every switch.
- The union covers Claude Desktop's Recents and Cowork stores in the base app **and in every
  non-running instance clone** (`~/.keyflip-instances/<tool>/<slug>/User Data/`), so a chat opened
  in one clone appears in all of them. A clone with a live `instance.pid` is skipped and named in
  the result; `--no-instances` keeps the pass to the base app only.
- Two accounts can legitimately use the same `local_*.json` filename for different transcripts.
  keyflip then falls back to `local_<cliSessionId>.json` (with a numeric suffix on a true
  collision) instead of silently dropping one.
- Only UUID-named folders count as accounts: the app's own bookkeeping
  (`skills-plugin/<org>/<account>/`) is laid out the same way but is neither read nor written,
  and a session the user deleted in an account (its `deleted_<id>` tombstone) is not copied back
  from elsewhere. `keyflip cowork` shows a consolidated session once — its home account, i.e. the
  one that still has the transcript folder beside the index.

### 9.1 One named task across accounts — `keyflip threads`

The scenario: you are mid-task on gmail, the 5-hour cap hits, you switch to yahoo, and Claude Code
starts a **new** session in the same project. Two sessions, plus the claude.ai chat where you planned
it. Nothing is lost, but nothing is *yours* as one object either — `keyflip chat` reaches the other
account piece by piece, and `keyflip sessions --search` returns rows, not the task.

```bash
keyflip threads suggest                  # what is ALREADY split over 2+ named accounts, per project folder
keyflip threads create fatura --title "Fatura akışı" --session 1a2b3c4d
keyflip threads add fatura 9f8e7d6c --account yahoo   # a prefix is fine; keyflip stores the FULL id
keyflip threads add fatura 3b0c…e1a4 --chat            # a claude.ai chat can be a member too
keyflip threads show fatura              # the members + the merged view
keyflip threads show fatura --timeline    # just the chronological turns, with who said them under which account
keyflip threads show fatura --md         # the merged document, printed — nothing written
keyflip threads open fatura               # where the work last stopped, resumed as the account that owns it
keyflip threads where 1a2b3c4d            # which threads contain this session (reverse lookup)
keyflip threads remove fatura 9f8e7d6c    # unlink one member; the session itself stays
keyflip threads drop fatura -y            # forget the NAME — every transcript and assignment survives
```

- **It is a name, not a container.** `~/.config/keyflip/threads/fatura.json` lists `{kind, id, account,
  project, addedAt}` and no prose. The transcripts never move, so the same session legitimately appears in
  two accounts' listings at once — that is the point, not a bug — and dropping the thread cannot lose a
  message.
- **`suggest` answers "where is my work split?" without you enumerating it.** It needs **two or more
  named accounts** in one project folder, so a folder with one account plus unassigned sessions is not
  reported (assign those: `keyflip sessions assign <id> <account>`), and anything a thread already names
  is excluded — the list shrinks as you name your tasks.
- **The merged view is honest about its edges.** Each turn keeps its member and account; undated turns
  stay a front group instead of being sorted between two decisions; a cloud chat contributes nothing
  offline and shows up under `unavailable` with the `keyflip chat get …` command that would read it; and
  a member larger than `threads.mergeMaxMiB` (default 8 — some transcripts here run to 24 MB) is counted
  as capped rather than silently shortened.
- **Conversation TEXT on disk stays your choice, and it is gated twice.** `keyflip threads mirror
  fatura` writes `thread-mirror/fatura.md` only after `keyflip config set threads.mirror true`, that dir
  is a registered secret dir (0600, never versioned, never backed up, never synced, excluded from
  `migrate`), and the mirror refuses outright if the state repo ever gains a git remote. Until you turn
  it on, `--md` gives you the same document on screen.
- **A thread may name work that is not on this machine, and it says so.** A member is resolved at read
  time: a session with no transcript here comes back `resolved: false` with the reason
  `no transcript on this machine (last seen in <project>)` rather than being quietly dropped, and a cloud
  chat is `unavailable` until someone reads it. **What travels:** `threads/` is ordinary versioned state
  and `keyflip backup` carries it, while `keyflip migrate` / `sync` bundles are curated account data —
  they never include the mirror prose, and no thread pointers ride along, so a thread stays on the
  machine that named it.
- Agents do all of this over MCP: read-only `keyflip_threads` (`slug`, `timeline`, `suggest`, reverse
  `id`) and confirm-gated `keyflip_thread_create|add|remove|drop|mirror`.

---

## 10. Request-level failover proxy (started on demand, never a daemon)

```bash
keyflip proxy start --wire             # start localhost proxy + wire Claude Code to it
keyflip proxy status                   # is it up? on what port? per-account totals
keyflip proxy stats                    # requests, tokens, cache reads/writes, ~list-price spend
keyflip proxy stop                     # stop it and unwire settings.json
keyflip tier                           # each account's plan + whether a model may route to it
keyflip cost rates [model]             # billable card: cache tiers, long context, fast mode
keyflip cost prices [--refresh]        # which price table is in use; refresh it from the public list
```
- While up it routes each request to the active account and **fails over to the next
  healthy account on 429/5xx** before the client sees a byte. Ideal for long unattended
  runs where mid-request limits are likely.
- Optional per-request routing in `~/.config/keyflip/proxy-routes.json` (hot-reloaded on
  the next request): first-match rules on model/path/header/token size, sticky
  conversations, `fallback: off|retry|model-chain`, header/body transforms, and a custom
  router script. A rule can only name an account that is usable now; an invalid file is
  ignored with every problem named.

```bash
keyflip proxy routes [init]            # the routing file, its errors and the policy
keyflip proxy explain --model claude-opus-4 --tokens 200000   # where would it go, why?
```
- **Plan-aware.** Each account's subscription tier is read from its captured login, so a
  Free account is skipped for Opus-class models while Sonnet/Haiku still route. Only a
  known lower plan blocks (unknown tiers, non-Claude models and provider mode are
  permissive); when every account refuses, the proxy answers 503 before sending anything.
  `keyflip tier <acct> <tier|auto>` pins or clears an override; `proxy.tierFilter=false`
  disables the filter.
- **Spend is priced per request.** `proxy stats` adds cache reads/writes and an estimated
  list-price cost, with the cache reads and writes, the long-context tier and the fast mode
  of the model that answered; `keyflip cost rates` prints the card. Estimates from a dated snapshot — never a vendor invoice.
- **The price table refreshes itself.** `keyflip cost prices --refresh` pulls the public
  price list, keeps the Claude rows, validates them and caches them; every later estimate
  uses the fresh numbers while the bundled snapshot stays as the floor. Only `--refresh`
  touches the network, a corrupt cache is ignored whole, and a sha-256 pin
  (`cost.pricesSha256`, `--pin`) refuses a mismatching refresh — keyflip never pins what
  it just fetched. A live row may raise a rate or add a model the bundle never had, but
  it never lowers a rate below the bundled snapshot.

---

## 11. Backup & restore (keyflip's own metadata; no secrets)

```bash
keyflip backup now                     # snapshot keyflip metadata (accounts list, config)
keyflip backup list
keyflip backup restore 1               # restore by number or name (takes a safety backup first)
keyflip backup prune 5                 # keep only the newest 5
```

---

## 12. Moving to another machine (accounts + chats)

Four transports, same encrypted bundle. Pick by what's available:

### 12.1 By file — `keyflip migrate`
```bash
keyflip migrate export bundle.json --passphrase-file pass.txt   # ALL accounts +
                                     # providers + every session transcript, encrypted
keyflip migrate import bundle.json --passphrase-file pass.txt   # MERGE on the new machine
keyflip migrate import bundle.json --force                      # ...overwrite existing entries
keyflip migrate export bundle.json --no-sessions --no-providers # accounts only
```
- **MERGE = union:** anything already on the target is **kept, never clobbered**,
  unless `--force`. So you combine with the sessions already there.
- **The bundle streams, so a large history never has to fit in memory.** Export writes a record
  stream (`KEYFLIP-MIGRATE-STREAM/2`): the small metadata tier first, then each transcript in
  128 KiB chunks; import reads it line by line and renames each session only when its byte count
  agrees. With `--passphrase-file` every record is sealed individually with AES-256-GCM and chained
  to the previous one, so a tampered, reordered or truncated bundle is rejected. Measured peak RSS:
  ~300 MB for a 2 GB (4-session) encrypted set. Older one-string bundles still import below 256 MB;
  above that, re-export on the source machine with a current keyflip.

### 12.2 By cloud relay (no LAN) — WebDAV
```bash
keyflip migrate push --url https://dav.example/kf.enc --passphrase-file pass.txt   # source
keyflip migrate pull --url https://dav.example/kf.enc --passphrase-file pass.txt   # target (previews + merges)
```
`push`/`pull` still build the payload in memory, so they refuse a transcript set above 256 MB; use
the streaming file export in 12.1 for a large history (or add `--no-sessions` and copy transcripts
out of band).

### 12.3 Live, device-to-device over the LAN — `keyflip transfer`
```bash
# On the SOURCE machine:
keyflip transfer serve                 # shows a one-time code + the command to run
# On the TARGET machine (auto-discovers the peer via a UDP beacon):
keyflip transfer pull --code K7Q29FMR
keyflip transfer pull 192.168.1.20:8787 --code K7Q29FMR   # ...or dial the host directly
keyflip transfer serve --ttl 300 --no-discovery           # longer window, no beacon
```
- The bundle is encrypted with the code; the listener is single-shot, rate-limited, and
  auto-expires. No file, no cloud.

### 12.4 Accounts only — `keyflip export/import`
```bash
keyflip export - | gpg -c > accounts.gpg      # accounts + tokens (SECRETS)
gpg -d accounts.gpg | keyflip import -
```
- **Note:** desktop-app and browser logins are machine-bound — re-capture them on the
  new machine with `keyflip onboard`.

---

## 13. Cross-device sync (keep two machines in step)

```bash
keyflip sync test --url https://dav.example/kf --user u --pass-file p.txt
keyflip sync push --url … --passphrase-file pass.txt      # encrypted push
keyflip sync pull --url … --passphrase-file pass.txt      # preview + apply (safety backup first)
# Or, zero-config: point KEYFLIP_CONFIG_DIR at a Dropbox/iCloud folder.
```

---

## 14. Sharing an account/provider pointer

```bash
keyflip share relay                    # → a keyflip:// link (provider, with key)
keyflip share relay --no-secrets       # ...omit the key
keyflip share work                     # account link is POINTER-ONLY (never the token)
keyflip import 'keyflip://…'           # preview + confirm + apply
```

---

## 15. Skills & MCP (teach agents keyflip)

```bash
keyflip install-skill                  # bundled keyflip skill → Claude + every other detected agent
keyflip skill agents                   # the skill targets; ● = that tool is on this machine
keyflip skill add owner/repo           # any skill → every detected agent (or --agents a,b)
keyflip skill sync                     # re-apply sources; a copy you edited is left alone
keyflip skill list | remove <name>     # per-agent state; only removes keyflip-installed copies
keyflip skill remove <name> --yes      # non-interactive scripts must confirm the write
keyflip mcp --setup                    # show how to register keyflip's MCP server
keyflip mcpreg add ctx -- some-server  # register once, project into every agent keyflip can write
keyflip mcpreg list | surfaces | enable | disable | remove | import
keyflip mcpreg set review ctx && keyflip run --mcp review -- -p "…"   # one Claude run with only that set
keyflip mcpreg enable ctx --surface cursor   # or --code / --desktop; no flag = every surface present
```
- **Via MCP tools** (prefer over shelling out): `keyflip_status`, `keyflip_list`,
  `keyflip_switch`, `keyflip_switch_plan`, `keyflip_verify`, `keyflip_refresh`,
  `keyflip_refresh_schedule`, `keyflip_llm`,
  `keyflip_next`, `keyflip_login`, `keyflip_logout`,
  `keyflip_browser_status/_logout`, `keyflip_consolidate`, `keyflip_history_audit`,
  `keyflip_memory_audit`, `keyflip_history_scrub`, `keyflip_memory_redact`, `keyflip_secrets_policy`,
  `keyflip_secrets_tolerate`, `keyflip_chains`,
  `keyflip_chains_tighten`,
  `keyflip_migrate_export/_import`, providers, backups, sessions, proxy… Mutating tools
  require `confirm: true`; `keyflip_switch_plan`/`keyflip_verify`/`keyflip_llm`/`keyflip_history_audit`/
  `keyflip_memory_audit`/`keyflip_secrets_policy`/`keyflip_chains` are read-only, so an agent can check whether a switch would land, whether that
  account can still authenticate, which model + quota a background chore would spend, whether a
  secret is still readable from an old commit, which findings the user already declared expected, and which capture of an account is stale, sharing one
  store with a rival, or world-readable — all before asking for consent.
  `keyflip_refresh_schedule` puts `refresh --all` on a nightly timer (it calls no model and spends no
  quota) and refuses with `changed: false` while a Claude session still holds the credential.
- **Keeping chat search current.** `keyflip conv index --schedule [--interval N]` puts the conversation
  index on a timer (launchd on macOS, cron on Linux) so `keyflip conv search` finds the chat you just had
  rather than a day-old one. It runs on an **interval**, not at a nightly hour, because a daily index
  would be a day behind; the pass is incremental (an unchanged transcript costs one `stat()`) and embeds
  only new or changed chunks with the **local** model — no cloud model, no quota. Over MCP the same job
  is `keyflip_conv_index_schedule` (`action:"status"|"install"|"remove"`, `interval` in minutes).
- **A cheap prefilter, not a second index.** Each indexed space keeps a sign-bit file (`bits.bin`): one
  bit per vector dimension, 128 bytes per chunk, so a semantic search ranks every chunk from bytes it has
  already read instead of opening the float vectors. Entries are valid per source (a short signature over
  the chunk hashes), so a rebuild copies an unchanged source's bits and touches vectors only for sources
  that changed; a search never writes the file, and if more than 1% of its candidates cannot be read it
  falls back to the full scan. `--exact` skips the prefilter and scores every vector.
- **What chat search is worth, measured.** On a live 1,869-conversation / 117,503-chunk index, a frozen
  set of 84 developer-style queries (written from a random *message*, so no chunk boundary is favoured)
  scores BM25 at hit@1 0.49 / hit@5 0.83 / MRR 0.63, the vector list alone 0.24 / 0.43 / 0.32, and
  hybrid — shipped at the 1:0.25 weight — exactly the BM25 numbers. On transcripts the rare term beats
  the meaning, so hybrid is deliberately kept from displacing BM25 (1:0.5 → 0.46, 1:1 → 0.45, 1:2 →
  0.25). That is the small models; the weight depends on the model. Qwen3-VL-Embedding gets 1:2 once at
  least 99 % of the searched chunks have a vector: over 193 questions and about 8,000 chunks the 8B model
  scores hit@1 0.720 / hit@5 0.917 / hit@10 0.953 / MRR 0.804 that way, against 0.497 / 0.710 / 0.777 /
  0.606 at 1:0.25. Turn-grouped chunks are ranking-neutral (one or two queries in 84) and pay off in the text you
  get back: the question always travels with the answer, and the duplicate folding turns the 9.3 % of
  page slots that used to repeat a paragraph the page already showed (78 of 840 slots over those 84
  queries) into named `alsoIn` twins. Vectors cost CPU — a full scan-and-embed of 117,033 chunks took
  2 h 35 min — so the index embeds incrementally and the semantic list of the small models stays light.
- **Sorting two accounts' chats apart.** `keyflip conv list --account yahoo` and
  `keyflip conv search "the release plan" --account gmail` answer "which of my accounts actually wrote
  this?" The account comes from what you stated (`keyflip sessions assign`) first and, only where you
  said nothing, from keyflip's own switch timeline (`active -> <profile>`, `kiro -> <slug>`,
  `codex -> <slug>`) — each surface keeps its own timeline, so a Kiro switch never relabels a Claude
  session. `conv list` marks an inferred name with `*` and `keyflip conv show <id>` prints the reason and
  the confidence. A chat older than every logged switch, a deleted account, or a tool keyflip holds no
  accounts for (Qoder, Gemini) simply shows no account — the honest answer is "unknown", never a guess.

---

## 16. Cleanup, reset & uninstall (destructive — always confirmed)

```bash
keyflip reset --soft                   # clear ONLY runtime state (usage history, breakers,
                                       # proxy state, caches, logs); KEEPS accounts
keyflip reset                          # FACTORY reset: DELETE all keyflip data (accounts,
                                       # providers, backups). App stays installed.
keyflip reset --logout                 # ...also sign out the live surfaces
keyflip reset --force --logout         # TOTAL zero: close all Claude Codes + logout, close
                                       # Chrome + extension logout, close desktop app + logout,
                                       # delete all backups + all auth
keyflip reset --logout --no-desktop    # log out CLI + browser but leave the desktop app alone
keyflip uninstall                      # remove keyflip from this machine (keeps your data)
keyflip uninstall --purge              # ...also delete all keyflip data
```
- `reset`/`uninstall` never touch `~/.claude/projects` (your transcripts). `uninstall`
  won't delete a source checkout. They prompt unless `--force`.

---

## 17. Cross-cutting variations

- **`--json`** on read commands → exactly one JSON object on stdout (`schemaVersion: 1`),
  human text on stderr, errors as `{"error":{…}}` with exit 1. Use it for scripting.
- **`-y` / `--yes`** → skip confirmation prompts (for automation).
- **`--force`** → skip a destructive command's prompt, or overwrite on import/merge.
- **`KEYFLIP_CONFIG_DIR`** → relocate keyflip's config (e.g. onto a synced folder).
- **`CLAUDE_CONFIG_DIR`** → what `run` isolates per-terminal.
- **Secrets** → always via `--key-file`/`--token`/`--pass-file`/`--passphrase-file`
  (a file or `-` for stdin); never as a command-line argument.

---

## 18. Suggested video arc (for NotebookLM)

1. **The problem** — one machine, many Claude accounts, four surfaces that drift apart.
2. **Capture** — `keyflip onboard` sets up two accounts hands-off.
3. **See** — `keyflip list --usage` shows who's active and who has quota left.
4. **Switch** — hit a rate limit → `keyflip next --strategy best` → back to work.
5. **Full alignment** — `keyflip work --browser` lines up CLI + app + browser + extension.
6. **Never lose a chat** — `keyflip consolidate` and `keyflip resume` across accounts.
7. **Move machines** — `keyflip transfer serve` / `pull` carries everything over the LAN
   and MERGES with what's already there.
8. **Clean exit** — `keyflip reset --soft` vs the factory `reset` vs `uninstall`.

---

*Every command has `--help`-level usage baked in; run it with no/invalid args to see
the exact flags. This catalog reflects keyflip's full surface as of this writing.*
