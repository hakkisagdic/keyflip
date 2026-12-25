# Keyflip Desktop Notification App (`Keyflip.app`)

Keyflip sends macOS desktop notifications through a small signed background app bundle (`~/Applications/Keyflip.app`, bundle identifier `dev.keyflip.notify`) instead of `osascript`. Notifications carry the Keyflip name and icon (`src/native/keyflip-app/Keyflip.icns`), group/replace banners by `--group`, and open validated `--open` links on click via `NSWorkspace.shared.open`.

## Architecture & Transport Choice

- **Bundle**: `src/native/keyflip-app/main.swift` + `src/native/keyflip-app/claude-quit.swift` + `src/native/keyflip-app/Info.plist` + `src/native/keyflip-app/Keyflip.icns`.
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

There is **no fallback to `osascript`**. If the app is missing (`app-missing`), running off macOS (`not-macos`), notification permission is not granted (`not-allowed`), or an argument is refused (`invalid-group`, `invalid-open-url`, `invalid-title`, `invalid-body`), no banner is shown and one sanitized line is appended to `~/.config/keyflip/notify.log` (`0600`, without title/body/secrets):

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

## Answering Claude's quit confirmation

The same app holds the Accessibility permission with which keyflip closes Claude Desktop for a switch, so that your terminal and node do not need it. See [Quitting the app](DESKTOP-SWITCH.md#quitting-the-app-macos).

1. Build the app, then run `open -n ~/Applications/Keyflip.app --args --claude-access --ask`.
2. Switch **Keyflip** on under **System Settings > Privacy & Security > Accessibility**.

It takes four calls and answers each with one JSON line on stdout; `code` in it says what happened. `src/platform.js` starts it with `open`, because macOS counts a program started directly as part of the one that starts it.

| Call | What it does |
| --- | --- |
| `--claude-quit --pid N…` | asks these processes to quit, if they are Claude (`asked`, `not-running`) |
| `--claude-look --pid N… [--limit-ms N]` | lists the dialogs on the screen and presses nothing (`dialog`, `no-dialog`, `foreign-dialog`, `unreadable`). Of another app's dialog only the app's name is given |
| `--claude-press --pid N --window I --kind sheet\|dialog --button TITLE` | presses one button (`pressed`, `press-failed`, `refused`), only in a dialog of Claude without a text field and only a title from its own list of quit and cancel buttons |
| `--claude-access [--ask]` | says whether the permission is there (`trusted`, `needs-accessibility`); `--ask` shows macOS's own question |

## Building & Rebuilding

```sh
# Preview build steps without writing files (works without Xcode)
bash scripts/build-keyflip-app.sh --dry-run

# Build and sign ~/Applications/Keyflip.app
bash scripts/build-keyflip-app.sh
```

- The app is compiled first and only then put in place, so a failed build leaves the installed app as it was.
- `Keyflip.app/Contents/MacOS/Keyflip --self-test --title T --body B [--open URL] [--group GROUP]` prints, as JSON, the request these arguments would post: `identifier`, the delivered banners it `replaces`, `thread`, `title`, `body`, and `clickOpens` (what a click opens, empty for nothing). It shows no banner and asks for no permission.
- **Signature**: macOS ties a permission to the signature. The first build makes a self-signed certificate, "Keyflip Local Signing", in a keychain file of its own under `~/.config/keyflip/signing` (`0600`; `KEYFLIP_SIGN_DIR` for another place), and every later build uses it, so the app's permissions stay. The login keychain, the keychain search list and the trust settings are not touched. `--ad-hoc` signs without it. If the certificate cannot be made, the app is signed ad hoc with a warning, and macOS asks again after each build. Deleting the folder makes a new certificate at the next build, and the permissions are asked for once more.
- An app built before this was signed ad hoc: after the first rebuild macOS asks for its permissions once again.
- Uses `swiftc`, `security` and `codesign --identifier dev.keyflip.notify` (no full Xcode IDE required; Xcode Command Line Tools are sufficient).
- Override the target bundle or executable path for testing with `KEYFLIP_NOTIFY_APP=/path/to/Keyflip.app` (or `KEYFLIP_APP_OUT` for `scripts/build-keyflip-app.sh --out`).
