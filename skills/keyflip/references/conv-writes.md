# What agents wrote to files

`keyflip conv writes` and `keyflip conv file` read a masked store of the inputs of file-writing tool calls
(Write, Edit, MultiEdit, NotebookEdit, and Bash heredocs, `tee`, `sed -i`, `python`/`node` writes) from Claude
Code sessions and their sub-agents. Use them for "which file did an agent write that text into, and when" and
"give me that file back as it was at 10:00".

- **The store is off by default.** `keyflip conv index --writes` (or `keyflip config set conv.writes.enabled
true`) builds it under `conv-index/writes/`: secret-masked, 64 KiB per body, no tool results, secret files
  (`.env`, keys) never stored. `conv.writes.exclude` skips sensitive projects. Reads never build it: when a
  command says there is no write index, ask the user before indexing.
- **`keyflip_conv_writes`** (MCP, read-only): `action` `search` (`query`, `path`, `since`, `limit`) or `paths`.
  A hit is path, time, session id, sub-agent mark, tool and an excerpt of at most 400 characters; never a full
  body. Quote the excerpt as a masked fragment, not as the file.
- **CLI**: `keyflip conv writes search "<text>" [--path <fragment>] [--since <ISO|7d>] [--json]`,
  `keyflip conv writes paths`, `keyflip conv writes status`.
- **Who wrote it**: `keyflip conv why <file|commit> [--score]` (MCP `keyflip_conv_why`, read-only: `target`, `cwd`,
  `score`, `limit`) names the sessions behind a file or a commit from recorded writes and git times. `low`
  confidence fits an amend or a removed worktree; `unexplained` files were written outside the recorded sessions.
  `keyflip conv score <id>` rates one session's token use, 0-100: compare sessions with it, never judge the work.
- **Recovery is CLI only**: `keyflip conv file <path> [--history] [--at <ISO>] [--out <file>] [--force]`
  replays the events in order (Write sets, Edit applies old to new, `>>` appends). `confidence` is `full` only
  when the chain starts at a Write (or an Edit with an empty old text that creates the file) and every step applied unmasked; otherwise `partial` with the reasons (a
  masked secret, a body cut at the cap, an edit whose old text was not found, a `sed -i`/`python` write it
  cannot replay, a shell heredoc body containing `$` or a backtick, which an unquoted heredoc would have expanded). Treat `partial` as a draft, never as the file on disk. `--out` writes mode 0600 and refuses to
  overwrite without `--force`.
