# Read state details

`usageStatus` sentinels: `ok`, `expired` (token invalid — the account needs a
re-`add`), `throttled` (usage endpoint throttled this token — **unknown**, NOT
proof the account is rate-limited), `error` (network), `no-creds`/`no-token`.
`headroomPct` = remaining % before the binding 5h/7d window; `null` = unknown.

**A saved capture is not a live login.** The Claude desktop app's real session is a
claude.ai `sessionKey` cookie in its own jar, and only a human sign-in can mint it. When
claude.ai rotates or revokes a captured session the app opens on its sign-in screen even
though keyflip's capture is intact, so keyflip reports it rather than looking healthy:
`list` marks the app `(signed out on disk…)`, `list --json` carries `appSessionLive` /
`appSessionExpires`, and `doctor`'s **desktop app session** check warns with the fix.
Do NOT re-switch or re-`add` hoping to repair it — ask the user to sign in once in Claude
(their login, never yours), then `keyflip add <name>` to refresh the capture.

One common cause to name specifically: the app **auto-updated** (Squirrel/ShipIt swapped the
bundle and relaunched it) and Chromium had not flushed the session cookie to disk yet, so the
live jar reads signed-out while the capture is fine. `doctor` dates the installed bundle and
says "the app was UPDATED <date>" in that case — that is a post-update timing gap, still fixed
by one human sign-in, NOT a broken capture. `keyflip add --dry-run` shows whether the jar
currently holds a usable session without writing anything.
