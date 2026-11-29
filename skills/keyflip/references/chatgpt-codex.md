## ChatGPT + Codex (one shared login)

ChatGPT.app and the Codex CLI authenticate with the same `~/.codex/auth.json`
(or `$CODEX_HOME/auth.json`, mode 0600). The app's cookies are NOT a credential —
they hold only Cloudflare/analytics entries.

```bash
keyflip chatgpt status          # live e-mail/plan/expiry + saved accounts, never a token value
keyflip chatgpt list
keyflip chatgpt capture [name]  # auto-named from the id_token e-mail
keyflip chatgpt switch <name|n|email> [--dry-run] [--force] [--no-verify]
keyflip chatgpt refresh [--force]   # one-shot; --force ignores the 24h threshold
keyflip chatgpt backups             # auth.json snapshots from past switches/refreshes
keyflip chatgpt backups restore <n|file> [--dry-run] [--force]
keyflip chatgpt remove <name> --force
```

`codex` is an alias. Captures live under `~/.config/keyflip/surfaces/codex/<slug>/`
(`auth.json` 0600 + secret-free `meta.json`). A switch refuses while ChatGPT/Codex
runs unless `--force`, backs up the live file, captures the outgoing login
best-effort, writes the stored bytes and verifies by raw read-back + e-mail identity.
The refresh daemon rotates the **live** file within 24 hours of expiry — never while
the app runs — and updates a capture only when it holds the exact refresh token that
was just spent (lineage-safe; dormant captures never refresh independently). A failed
refresh leaves the file untouched. MCP: `keyflip_chatgpt` (read) plus confirm-gated
`keyflip_chatgpt_capture` / `_switch` / `_refresh`, plus read-only `keyflip_chatgpt_backups`
and confirm-gated `keyflip_chatgpt_restore`; none returns a token.
