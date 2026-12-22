# Keyflip Desktop Notification App (`Keyflip.app`)

Keyflip sends macOS desktop notifications through a small signed background app bundle (`~/Applications/Keyflip.app`, bundle identifier `dev.keyflip.notify`) instead of `osascript`. Notifications carry the Keyflip name and icon (`src/native/keyflip-app/Keyflip.icns`), group/replace banners by `--group`, and open validated `--open` links on click via `NSWorkspace.shared.open`.

## Architecture & Transport Choice

- **Bundle**: `src/native/keyflip-app/main.swift` + `src/native/keyflip-app/Info.plist` + `src/native/keyflip-app/Keyflip.icns`.
- **LSUIElement**: `true` (no Dock icon or menu bar).
- **Invocation**: `src/notify.js` (`sendDesktop`) executes `Keyflip.app/Contents/MacOS/Keyflip` directly with separate `argv` entries (`--title`, `--body`, optional `--group`, optional `--open`), never through a shell or `osascript` string.
- **Why direct binary invocation instead of `open -a` or a Unix socket**:
  - Direct execution returns reliable process exit codes (`0` sent, `2` invalid arguments, `4` permission not allowed) synchronously without needing a long-lived background daemon or socket lifecycle management.
  - Arguments arrive cleanly in `CommandLine.arguments` without shell quoting or AppleScript escaping.
  - Tests can inject a stub executable via `KEYFLIP_NOTIFY_APP` without triggering macOS LaunchServices or real notification banners.
  - When a user clicks a delivered banner, macOS LaunchServices launches `dev.keyflip.notify` with no arguments (click-handler mode), `UNUserNotificationCenterDelegate` handles the response, validates `userInfo["open"]`, opens the URL with `NSWorkspace.shared.open`, and exits.

## `Keyflip.app` and `Keyflip Menu.app`

Two apps live in `~/Applications`:

| App | Made by | What it does when you open it |
| --- | --- | --- |
| `Keyflip.app` | `scripts/build-keyflip-app.sh` | The notification app. Opened by hand it shows nothing and quits after 10 seconds; it is there to show banners and to open their links. |
| `Keyflip Menu.app` | `install.sh` | The launcher. It opens `keyflip menu` in Terminal. |

- `install.sh` (also with `--link`, and when `keyflip upgrade` runs it) never deletes, replaces or rebuilds the notification app: it says whether the app is there and, if not, prints the build command. Bundle identifier, signature and notification permission stay as they were.
- Older versions of `install.sh` put the launcher at `~/Applications/Keyflip.app` and deleted the notification app on every run. Such a launcher (`Contents/MacOS/applet`) is removed by the next `install.sh` run, once the new launcher is built, or by `scripts/build-keyflip-app.sh`.
- `./uninstall.sh` and `keyflip uninstall` (for an `install.sh` layout) remove both apps.
- When the app is missing, `keyflip notify send` names the build command. `keyflip doctor` and `keyflip notify` do too, if desktop banners are on or the app has answered a send before.

## CLI Usage

```sh
keyflip notify send --title "Quota alert" --body "Switched to alice" [--open URL] [--group GROUP] [--json]
```

- `--title`: required, non-empty, control characters replaced with spaces, truncated to `200` characters.
- `--body`: required, non-empty, control characters replaced with spaces, truncated to `600` characters.
- `--group`: optional thread identifier (`[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}`). A new notification with the same `--group` removes and replaces any earlier delivered banner in that group.
- `--open`: optional target URL. Only `http://` and `https://` URLs (including local panel URLs such as `http://127.0.0.1:*` and `http://localhost:*`) without embedded credentials, whitespace, control characters, or backslashes are accepted. All other schemes (`file://`, `javascript:`, `ssh://`, `data:`, etc.) and bare paths are refused with exit code `2`.

## Exit Codes & Fallback Policy

There is **no fallback to `osascript`**. If the app is missing (`app-missing`), running off macOS (`not-macos`), or notification permission is not granted (`not-allowed`), no banner is shown and one sanitized line is appended to `~/.config/keyflip/notify.log` (`0600`, without title/body/secrets):

| Exit code | Meaning |
| --- | --- |
| `0` | Notification scheduled / delivered |
| `1` | Unexpected app error or timeout |
| `2` | Invalid arguments or refused `--open` URL |
| `3` | `Keyflip.app` not built / missing (or non-macOS) |
| `4` | Notification permission denied / not allowed |

## Granting Notification Permission

1. Build the app: `bash scripts/build-keyflip-app.sh`
2. On the first real notification run for a built `Keyflip.app` (before permission is known in `~/.config/keyflip/notify-app-state.json`, `0600`, or after rebuilding / changing the app path), macOS prompts once (or records the app under Notifications). That first call intentionally uses a generous `120 s` timeout (`DESKTOP_FIRST_RUN_TIMEOUT_MS = 120000`, with no shorter wrapper timer) so the owner has plenty of time to notice and answer the system permission dialog even if it appears late or behind another window. Once macOS records a granted (`0`) or denied (`4`) decision, subsequent normal sends use the `5 s` timeout (`DESKTOP_TIMEOUT_MS = 5000`).
3. To enable or change banner permissions manually: open **System Settings > Notifications > Keyflip** and turn on **Allow Notifications**.

## Building & Rebuilding

```sh
# Preview build steps without writing files (works without Xcode)
bash scripts/build-keyflip-app.sh --dry-run

# Build and ad-hoc sign ~/Applications/Keyflip.app
bash scripts/build-keyflip-app.sh
```

- The app is compiled first and only then put in place, so a failed build leaves the installed app as it was.
- `Keyflip.app/Contents/MacOS/Keyflip --self-test --title T --body B [--open URL] [--group GROUP]` prints, as JSON, the request these arguments would post: `identifier`, the delivered banners it `replaces`, `thread`, `title`, `body`, and `clickOpens` (what a click opens, empty for nothing). It shows no banner and asks for no permission.
- Uses `swiftc` and `codesign --force --sign - --identifier dev.keyflip.notify` (no full Xcode IDE required; Xcode Command Line Tools are sufficient).
- Override the target bundle or executable path for testing with `KEYFLIP_NOTIFY_APP=/path/to/Keyflip.app` (or `KEYFLIP_APP_OUT` for `scripts/build-keyflip-app.sh --out`).
