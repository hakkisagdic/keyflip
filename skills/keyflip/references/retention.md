# Chat history retention

`keyflip retention` shows which agent apps delete their own conversation files, and after how long. Use it
when a user asks why an old chat cannot be resumed, or before relying on `claude --resume` for old work.

- **What it reports** (`keyflip retention [--json]`, MCP `keyflip_retention`, read-only): one row per app
  keyflip reads chats from, with the setting, the current value, the default, whether history older than N
  days will be deleted, any project-level override, and the vendor doc URL.
- **Claude Code** deletes transcripts under `~/.claude/projects` older than `cleanupPeriodDays` (default 30
  days). `desktopSessionCleanupPeriodDays` (Desktop and Cowork sessions) is reported, never written.
- **Every other app** (Codex, Kiro, Cursor, opencode, Gemini CLI, Copilot, Qoder, Command Code) says
  `no auto-delete known`: no documented setting as of 2026-12-03, so no fix. Do not invent a key.
- **Fix**: `keyflip retention fix` prints the plan and writes nothing. `keyflip retention fix --confirm` sets
  `cleanupPeriodDays` to 36500 in `~/.claude/settings.json`: backup first, every other key, the indent and the
  file mode kept, invalid JSON refused, a value of 365 or more never lowered. It edits a user settings file, so
  ask the user before running it with `--confirm`. There is no MCP fix tool.
- `keyflip doctor` has a `chat retention` row that warns while Claude Code will delete history.
