## One named task across accounts (`threads`)

A quota runs out mid-task, the user switches, and the same job becomes three objects: a session under
gmail, a session under yahoo, a claude.ai chat. `keyflip threads` gives them **one name**, and that is
the whole product — use it whenever work is split, instead of narrating ids.

```bash
keyflip threads suggest                    # what is ALREADY split over 2+ named accounts, per project folder
keyflip threads create <slug> --title "…" [--session <id>]   # Turkish titles slugify: "Düğüm açmak" → dugum-acmak
keyflip threads add <slug> <session-id|--chat uuid> [--account <name>]   # one member per call; 8-char prefixes OK
keyflip threads show <slug> [--timeline] [--md]   # merged chronological view / --md = the document only
keyflip threads open <slug> [--run]        # resume where the thread last stopped, as the account that owns it
keyflip threads where <id> | remove <slug> <id> | drop <slug> -y   # locate / unlink / forget the NAME
keyflip threads mirror <slug> | unmirror <slug>   # writes conversation TEXT — needs `config set threads.mirror true`
```

- **Run `suggest` (MCP `keyflip_threads` with `suggest: true`) before asking the user which sessions
  belong together.** It finds folders where two or more *named* accounts worked and drops what a thread
  already covers, so the list shrinks as work gets named. It deliberately ignores "one account plus
  unassigned sessions" — that is a missing `keyflip sessions assign`, not a switch, so offer that
  instead of inventing a thread.
- **A thread is pointers only.** `threads/<slug>.json` holds kind + id + account + project + addedAt and
  NEVER prose: the first prompt of a session is where a pasted API key lives, so copying it into a
  pointer file would put a secret into the git-versioned state repo. Deleting or dropping a thread
  cannot lose a message — `drop` forgets the name and leaves every transcript and assignment alone.
- **Prefixes are expanded at write time** into the full session id, and an ambiguous prefix is refused
  rather than guessed. `--chat`/`--cloud` is REQUIRED for a claude.ai uuid: a local session id and a
  chat uuid are both UUIDs, so the flag is the only honest way to tell them apart. A cloud chat
  contributes no turns offline — `show` lists it under `unavailable` with the `keyflip chat get …`
  command that would read it. Say that rather than presenting a half-empty merge as the whole story.
- **Never enable the mirror on your own.** `threads mirror` writes conversation text to
  `thread-mirror/` and is gated twice: `keyflip config set threads.mirror true` AND the call. That dir
  is a registered secret dir (0600, never versioned/backed up/synced) and the mirror still refuses when
  the state repo has a git remote. Ask the user before turning it on; `show --md` prints the same
  document without writing anything and is the default answer.
- MCP: read-only `keyflip_threads`; `keyflip_thread_create|add|remove|drop|mirror` mutate and require
  `confirm: true`. MCP results AND every `keyflip threads … --json` payload carry state-repo- or
  `~/.claude/projects`-relative paths and no values, so they are safe to keep in a transcript — the one
  absolute path is a resume `cwd`, which needs it. Prefer MCP or `--json` over the human output.
- `keyflip doctor` has a **threads** row: unreadable files, members with no resolvable account, and
  whether the mirror is on. Fix a no-account member with `keyflip sessions assign <id> <account>`.
- **`suggest` returning nothing is usually an assignment gap, not a clean history.** It only reports a
  folder whose sessions belong to **two or more NAMED** accounts; while nothing is assigned, nothing can
  look fragmented. `keyflip doctor`'s **threads** row and the menu's `[t]` header both count the members
  that would resume as the *current* account — if that number is the whole store, say THAT, and offer
  `keyflip sessions assign <id> <account>`, before claiming the work was never split.
- **Before a bulk `sessions assign`, run `keyflip sessions attribute` (MCP `keyflip_sessions_attribute`).**
  It infers each UNASSIGNED session's account from keyflip's own switch timeline — the action log, which
  is secret-free (account names + timestamps, no transcript is read) — and prints the evidence with a
  confidence. Dry-run by default; `--apply` (MCP: `apply:true` + `confirm:true`) fills only the gaps: a
  session the user already assigned is never proposed over, and an account that is no longer a saved
  profile is reported rather than proposed. Treat `medium`/`low`/spanning rows as guesses to confirm,
  not facts — an applied guess is recorded in `session-accounts-source.json` (a reserved state file),
  so the threads screen prints `yahoo (inferred)` until the user confirms it with `sessions assign`.
