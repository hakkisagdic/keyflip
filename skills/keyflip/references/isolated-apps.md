## Isolated app instances (one desktop app per account, macOS)

`keyflip instance list|create|launch|focus|kill|enable-all|harden` manages APFS
clones of claude / kiro / chatgpt / cursor, each with its own `--user-data-dir`.
MCP: `keyflip_instances` (read) and the `keyflip_instance_*` tools (confirm=true).
A clone that can self-update may replace its bundle under a signed-in account;
`create` writes the app's own switch where one exists (Claude: `disableAutoUpdates`
in `User Data/config.json`; ChatGPT: Sparkle Info.plist), and
`keyflip instance harden` re-applies it. `keyflip doctor` reports the live state —
a controllable clone still ON is a warning; Kiro/Cursor have no switch and are
reported as such. A clone isolates the app *profile* (cookies/cache/window state),
not every credential: Claude is fully clone-isolated (`CLAUDE_CONFIG_DIR` + user
data), but ChatGPT/Codex (`~/.codex/auth.json`), Kiro (Keychain + `~/.aws/sso/cache`),
Antigravity and Qoder keep a global login — switch it first (`keyflip chatgpt` /
`keyflip kiro`) before using that clone for another account.
