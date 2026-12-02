## Contents

- Conversations across every tool (`keyflip conv*`: list, search, context, show, status, index, export)
- Finding & resuming past conversations (`sessions`, `recall`, `dream`, `llm`, `cowork`, `chat`)
- Chore costs, history/memory secret audits & `secrets tolerate`
- Credential chains (`keyflip chains`) & scheduled token renewal (`refresh --schedule`)

## Conversations across every tool (read, search, RAG context)

`keyflip conv*` tools read the LOCAL transcripts of every AI coding tool on this machine —
Claude Code, Codex/ChatGPT, Kiro (CLI + IDE), Gemini/Antigravity, Qoder, Cursor, opencode,
Copilot, Aider — normalized into one shape, harness noise stripped. Use them when the user asks
"what did we decide about X?", "find the chat where Y", or wants a new agent to continue old work.

- **Cursor is native, one conversation per composer.** Its editor keeps every chat in one
  `state.vscdb`; the adapter reads it composer by composer, plus the `cursor-agent` CLI store
  (`~/.cursor/chats`) and its `agent-transcripts` mirror (the same session id is indexed once).
  `fullConversationHeadersOnly` decides what exists — a bubble Cursor marks unrenderable is not a
  message, and a bubble whose text disappeared is counted rather than invented. `keyflip foreign
  <state.vscdb>` remains the one-off path for a DB file. Cursor was not installed on the machine
  these readers were written on: the tests pin the contract on fixtures, not a captured store.

- **`keyflip_conv_list`** — browse (title/`search` filter only, `app`, `cwd`, `since`, `account`, `limit`).
  Instant when the index exists; otherwise it parses live and says `indexed:false`. Each row carries
  `account` + `accountSource` + `accountConfidence`: `stated` means the user assigned it
  (`keyflip sessions assign`), `inferred` means keyflip placed the chat on its own switch timeline.
  **Treat an inferred account as a labelled guess, never as the user's word** — and remember a tool
  keyflip holds no accounts for (Qoder, Gemini) legitimately has `account: null`.
- **`keyflip_conv_search`** — content search, `mode` lexical|semantic|hybrid. It refuses with a
  clear error when there is no index (read-only tools never build one — ask the user, then
  `keyflip_conv_index` with `confirm=true`), and the result honestly says `lexical` + a
  `warning` when no embeddings exist. Snippets are credential-masked by default. `account` narrows
  the ranked list to one account's chats (the filter runs after ranking, so `hits` can come back
  shorter than `limit` — that is expected, not a broken index). A hit is a whole turn (question +
  answer); a chunk labelled `Tool output:` is a tool's payload, not the user's or the assistant's
  words — tool calls are otherwise indexed by name only and tool results not at all (Cursor keeps
  one in the message, so it is capped at 800 chars and labelled). Identical text from a forked or
  resumed session is shown once: the surviving hit lists
  the other conversations in `alsoIn` and `collapsed` counts the folded copies — cite `alsoIn` ids
  too when the user asks "which chat".
  **Measured on a 1,869-conversation index (84 frozen developer-style queries): BM25 hit@1 0.49 ·
  hit@5 0.83 · MRR 0.63, vector-only 0.24 · 0.43 · 0.32, hybrid == BM25.** On developer transcripts
  the rare term beats the meaning, so leave `mode` at `lexical` (or `hybrid`) and reach for
  `semantic` only when the wording genuinely differs from the transcript — identifiers, paths and
  error strings are BM25's home turf.
- **`keyflip_conv_context`** — the RAG block to paste into a prompt: char-budgeted
  (`budget`, default 12000), sources cited with id/app/cwd/date, `expand` pulls neighbouring
  chunks so a decision is not cut mid-thread. Prefer this over dumping a whole transcript.
- **`keyflip_conv_show`** — one conversation rendered md/html/json (`max_chars` caps it). Also the
  way to explain an account: it returns `account`, `accountSource`, `accountConfidence` and
  `accountWhy`, the last one naming the window the chat landed in.
- **`keyflip_conv_status`** — what is indexed, per-app counts, embedding coverage.
- **`keyflip_conv_index` / `keyflip_conv_export`** — confirm-gated writes. The index report names
  every store it could not read as a skipped source with a reason, and every store that yielded
  chats but whose `-wal` could not be replayed as a `warnings` entry — an unreadable history never
  looks like an empty one. A first full
  embedding pass can take many minutes and may outlive an MCP request: for that, tell the user
  to run `keyflip conv index --embed` in a terminal. Export modes: one `id` to a file, `all`
  with `limit`/`offset` paging, `obsidian:true` into a vault (user-edited notes become conflict
  copies, never overwritten), or a `target` handoff bundle for
  claude/codex/kiro/cursor/opencode/windsurf/gemini/copilot/aider/generic — no target tool has a
  native import, the bundle is context to attach.
- **`keyflip_conv_index_schedule`** — keep the index current without the user remembering to
  rebuild it: `action:"install"` puts `keyflip conv index --embed` on a timer (launchd on
  macOS, cron on Linux) every `interval` minutes (default 30), `action:"status"` reads it,
  `action:"remove"` takes it away. It runs the LOCAL embedding model — no cloud model, no
  quota. Propose it when the user asks "how do I keep my chat search up to date?"; ask before
  installing, then `confirm=true`.

Privacy rules that apply to you: nothing is uploaded (embeddings are local Ollama by default or
the user's `KEYFLIP_EMBED_URL`, with remote text redacted first), the index lives in the
secret-dir `conv-index` and its path is reported relative to the state dir, and conversation
text reaches your transcript only after credential-shaped lines are masked (unless the user
explicitly passes `redact:false`).

## Finding & resuming past conversations

Transcripts live in `~/.claude/projects` and are account-independent.

```bash
keyflip sessions [--search "oauth"] [--here]   # list/search conversations, all accounts;
                                       #   --search matches transcript CONTENT + shows a snippet; flags
                                       #   sessions whose folder is gone (⚠) and suggests rebind
keyflip sessions rebind <old> <new>   # re-link a project's chat history after renaming/moving its folder
keyflip sessions assign <id> <account>   # continue a session AS another account (resume --run runs it isolated) — NO profile switch
keyflip sessions attribute [--apply] [--min-confidence high|medium]   # INFER which account each unassigned session was worked on, from keyflip's own switch timeline (dry-run default; --apply fills gaps only)
keyflip resume <id> --as <account>    # ...or one-off: resume this session under another account without switching profiles
keyflip send <id> "<message>" [--as <account>] [--fork]   # inject a message into a session headlessly (steer/continue it; e.g. from another machine)
keyflip sessions archive <id|--older-than 30d>   # move old transcripts into keyflip (gzipped), declutter ~/.claude
keyflip sessions unarchive <id>       # restore an archived transcript (byte-exact); `sessions archived` lists them
keyflip sessions distill <id> [--to-claude]   # summarize a chat into a durable keepsake (by the chore model — see `keyflip llm`)
keyflip sessions compact <id> [--apply]   # shrink a transcript (elide bulky tool output, keep the conversation; dry-run default)
keyflip sessions scrub <id> [--apply] [--categories a,b] [--llm-url URL]   # redact PII from a transcript (incl. assistant THINKING blocks); dry-run default, backs up on --apply
keyflip sessions delete <id> [--hard]   # delete a conversation: archives first (recoverable) by default; --hard = permanent unlink
keyflip sessions edit <id> <delete-message|redact-message|truncate-after> <n> [--apply]   # surgical JSONL edits (backs up; keeps the file valid)
keyflip memory [show <key>|audit [--apply]]   # browse keyflip's own distilled keepsakes (independent of ~/.claude memory); `audit` = secret scan of them (MCP: keyflip_memory_audit/_redact)
keyflip recall "<query>" [--semantic] [--answer]  # recall across ALL your chats (BM25 default; --semantic = embeddings via Ollama/hosted; --answer = a CITED synthesis by the chore model)
keyflip dream [--older-than 30d] [--archive] [--apply]   # "dreaming": distill (+ optionally archive) old chats in one pass; DRY-RUN by default
keyflip dream schedule [--at 03:00] | unschedule | status   # run the dream nightly, unattended (launchd on macOS, cron on Linux)
keyflip llm [status|set --provider claude|ollama|openai [--model M] [--base-url U] [--key-env NAME]|test [--timeout ms]|off]   # which model runs dream/distill/recall, and whose quota it burns
keyflip resume <number|id>            # print the resume command for its original dir
keyflip resume <id> --run             # launch `claude --resume <id>` in that dir
keyflip cowork [--search T]           # browse Claude desktop Cowork sessions (all accounts)
keyflip chat [--as <acct>] [--limit N]  # list claude.ai cloud Chats (EXPERIMENTAL)
keyflip chat get <short-id|title> [--as <acct>]   # read ONE — the short id from any listing works, so does a unique title
keyflip chat search "<words>" [--as <acct>]        # find a cloud chat by TITLE
keyflip handoff [--to claude|cursor|kiro|opencode|windsurf|generic] [--out CONTINUE.md]   # emit a CONTINUE-PROMPT so a NEW AI tool resumes this project from .keyflip/ without re-reading everything
keyflip mcp                              # the same thing as MCP tools for agents: keyflip_chat (id/search/account)
keyflip threads suggest                  # when one TASK is split over 2+ accounts — see "One named task across accounts"
```

**Chores cost something — name the cost before running one.** `dream --apply`, `sessions distill` and
`recall --answer` call a model. On the default provider that is `claude -p`, which spends the **active
account's subscription quota**, so a batch over 40 old transcripts is a real bill on the user's plan —
and a `dream schedule` job repeats it nightly, unattended. Read `keyflip llm` (MCP: `keyflip_llm`,
read-only) and tell the user which provider and which quota the run will use; `ollama` answers locally
for free, and provider `openai` routes any OpenAI-compatible gateway on an API key. To price an
alternative **without** editing shared state, call `keyflip_llm` with `provider`/`model` (plus
`base_url`/`key_env` for a gateway) and optionally `probe:true` for one tiny completion — the result
says `configured_for: one-off probe only — shared config unchanged`. Never pass an endpoint key as a
command or tool argument: `llm.key_env` stores only the **name** of an environment
variable and keyflip reads its value at call time. A local model needs minutes to load cold, so a
probe waits (CLI: `keyflip llm test --timeout 300000`). Each chore prints `distills via …` before its first
call, keepsakes record the model that produced them, and `keyflip doctor` warns when a scheduled job's
provider diverged from its install receipt.

**A secret you untracked is not a secret you removed.** keyflip's state dir is a git repo, so a capture
that predates an ignore rule stays fully readable from the commit that recorded it — and `keyflip doctor`
without `--history` only sees what is tracked *today*. Before mirroring transcripts, carrying state to
another machine, or sharing the config dir, call `keyflip_history_audit` (CLI: `keyflip doctor
--history`): it reports path + secret KIND + blob + how many commits hold it and NEVER the content, so
its output is safe to put in a chat. `keyflip_memory_audit` does the same for the keepsakes that
`distill` wrote (a summary can innocently preserve "my key is sk-ant-…"). To repair: show the user the
dry-run plan (`keyflip scrub-history`), then call `keyflip_history_scrub` with `confirm: true` — it
writes a `git bundle` backup, needs `git-filter-repo`, and re-scans to prove the result. Two things you
must tell the user, because the tool cannot do them: the bundle contains the secrets until they move or
delete it, and the credential itself still has to be rotated. Never scrub a path that is still tracked
(`tracked_paths` in the audit) unless the user accepts that the live file is deleted too — that is
`include_tracked`, not a default. And never print a keepsake's raw text into chat to "show" it;
`keyflip memory audit` gives you the kind without the value.

**Never tolerate a finding on your own initiative (CLI: `keyflip secrets tolerate`; MCP:
`keyflip_secrets_tolerate`).** A toleration is the user's decision that a secret is expected and not worth
an alarm — "this Google AI key is free and I don't care" is that decision, "the scrub is annoying" is not.
So: report every finding once, and only write a rule after the user says, in words, that this one does not
matter. When you do, scope it to the KIND as well as the path (`--kind jwt`, not a bare path), because a
path-only or trailing-`/` rule also silences anything NEW that lands there — and say so. Two properties to
keep straight when you explain it: a toleration ends the **alarm and the rotation advice only**, the path
stays in `keyflip_history_scrub`'s plan and is still removed from history; and it can never touch a keepsake
(`keyflip_memory_audit` has no policy). Don't offer to "skip the scan", and don't treat `alarms: 0` as "no
secrets" — read `tolerated_count` with it; a policy that failed to parse reports `policy_error` and leaves
every finding alarming, which is the intended direction of failure.

**When a switch "succeeded" but the account is not really there, call `keyflip_chains` (CLI:
`keyflip chains [account]`) before asking the user to log in again.** It answers the structural
question the other commands cannot: which store each capture was copied from, who can renew each part,
and what is wrong with the graph. Read the findings this way:

- `stale-snapshot` — the capture is older than the store it came from, so restoring it restores the
  past. Re-capture only while that account is actually logged in; do not "fix" it by switching to it.
- `shared-source` (high) — several captures come from one single-tenant store (a browser profile, the
  desktop app's cookie jar). Only one of those accounts can be live at a time; the others are
  guaranteed stale. Tell the user which one is currently in that store.
- A chain whose roots are `login:claude-web` / `login:claude-app` bottoms out in a human. The app's
  `oauth:tokenCache` is derived from its `sessionKey` cookie, so a healthy-looking token blob does NOT
  mean the account is alive — `refresh` cannot outlive those roots, and neither can you.
- `loose-mode` (high) — a secret inside the state repo is readable beyond its owner. `keyflip_chains`
  reports it; `keyflip_chains_tighten` with `confirm: true` (CLI: `chains --tighten --apply`) chmods
  exactly those files to 600 and re-scans to prove it. Never chmod anything else, and never "inspect" a
  capture by reading it — the map is built from paths and stats, and that is the deal.
- `orphan-capture` / `uncaptured-account` — the file and the profile disagree, so `keyflip list` will
  never show that capture, or switching there has nothing to restore.

`keyflip doctor` runs this map on every diagnosis, so a plain health check already says whether the
account graph is sound.

**Renewal is a calendar problem, so offer the schedule rather than the advice.** A stored token dies
after roughly six days whether or not anyone switches to it, and `refresh` only works while the
credential is idle — "run it when the CLI is free" is not something a user does at 04:30. If `doctor`
says `token renewal … nothing renews their tokens` (or `chains` shows `stale-snapshot` on OAuth
profiles), propose `keyflip refresh --schedule` (MCP: `keyflip_refresh_schedule`, `action:"install"`
with `confirm: true` after you ask). It costs nothing to run: the job calls no model and spends no
quota, unlike the nightly `dream`, which is why it has its own launchd label, crontab marker and
receipt file — installing one job never overwrites the other, and both can coexist. Two rules for
reading it:

- A refusal is normal and means **nothing changed**, not that it failed: `{"refused":
  "claude-code-running","changed":false}` (CLI prints the prose). Never report a refused run as a
  renewal, and never "fix" it by killing the user's session.
- `keyflip refresh --schedule-status` reports what is *scheduled*, `keyflip verify` reports what is
  *alive today*. They can disagree — a job installed yesterday cannot revive a token that died last
  week, and only a human login can do that (`chains` names those roots).
- **Never tell the user a background job is keeping something current from the receipt alone.** Call
  `keyflip_doctor` and read its `services` rows: `installed` (the file keyflip wrote exists), `loaded`
  (launchd/cron actually holds it) and `lastRun` (when it last produced output) are three different
  facts, and a plist that launchd dropped, or a job silent past twice its own cadence, looks exactly
  like a working one. `loaded:false` means re-install it; a missing `lastRun` right after install only
  means its first tick is not due yet.
- The receipts (`dream-schedule.json`, `refresh-schedule.json`) are machine-local and git-ignored; do
  not treat a receipt on a second machine as proof of a job there, and do not commit them.

`cowork` and Claude Code `sessions` are LOCAL and reliable. `chat` reads
claude.ai's CLOUD history — it is experimental and cookie-bound:

- keyflip FINDS the session itself and prints where it read from (`Chrome (live browser
  session)`, `the Claude desktop app`, `saved Chrome session of 'yahoo' (…)`). Current
  desktop builds keep `sessionKey` only in memory, so the app's on-disk jar is often not
  the usable one — a browser signed into claude.ai usually is.
- It needs a *fresh* Cloudflare clearance. A 403 means stale, not
  logged out: `keyflip chat --flush` closes and reopens the app once so Chromium
  writes its cookies out, then retries.
- **`--as <account>` reads ANOTHER saved account's chats without switching anything** —
  from that account's captured browser session
  (`~/.config/keyflip/browser-sessions/<name>__<browser>.sql`), then its app-cookie
  snapshot. So you CAN search and read a non-active account's cloud history. If it says
  there is no saved session, have the user sign into claude.ai in a browser as that
  account and run `keyflip browser capture <account>` once — capture SAVES a session
  under an account, `browser sync` RESTORES one into the browser; never call sync to
  "refresh" a capture. Every `keyflip <name>` switch also refreshes the app login it leaves.
- Cookies are machine-bound (they decrypt with that browser's own key): a snapshot only
  decrypts on the machine + browser that captured it.
  Chats that never went through the desktop app are not in this list — claude.ai cloud
  Chat is server-side per account and cannot be merged across accounts locally.
- `search` matches TITLES only. For message BODIES across all your local transcripts,
  use `keyflip recall "<query>"`.
