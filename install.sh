#!/usr/bin/env bash
# keyflip installer for macOS / Linux (Windows: use install.ps1).
#
# One-liner (public repo):
#   curl -fsSL https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.sh | bash
# From a clone:
#   ./install.sh            # copy the sources (re-run to pick up changes)
#   ./install.sh --link     # developer mode: link to this checkout, so every edit
#                           # (and `git pull`) is live with no reinstall
#
# It fetches the (dependency-free) sources into ~/.local/share/keyflip, links the
# `keyflip` command into ~/.local/bin, and on macOS builds a launcher app.
set -euo pipefail

LINK=0
for arg in "$@"; do
  case "$arg" in
    --link) LINK=1 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'error: unknown option %s (try --help)\n' "$arg" >&2; exit 2 ;;
  esac
done

REPO_OWNER="${KEYFLIP_OWNER:-hakkisagdic}"
REPO_NAME="${KEYFLIP_REPO:-keyflip}"
REPO_REF="${KEYFLIP_REF:-main}"
GIT_URL="https://github.com/$REPO_OWNER/$REPO_NAME.git"
TARBALL_URL="https://github.com/$REPO_OWNER/$REPO_NAME/archive/refs/heads/$REPO_REF.tar.gz"

INSTALL_DIR="${KEYFLIP_DIR:-$HOME/.local/share/keyflip}"
BIN_DIR="${KEYFLIP_BIN_DIR:-$HOME/.local/bin}"
APP_DIR="${KEYFLIP_APP_DIR:-$HOME/Applications}"
# The menu launcher. "Keyflip.app" is the signed notification app (scripts/build-keyflip-app.sh):
# never delete or build over it here, macOS ties the notification permission to it.
APP_NAME="Keyflip Menu"
NOTIFY_APP="$HOME/Applications/Keyflip.app"

info(){ printf '%s\n' "$*"; }
die(){ printf 'error: %s\n' "$*" >&2; exit 1; }

OS="$(uname -s)"
case "$OS" in
  Darwin|Linux) : ;;
  *) die "Unsupported OS '$OS'. On Windows run install.ps1." ;;
esac
command -v node >/dev/null 2>&1 || die "Node.js (>=20) is required. Install it and re-run."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
  || die "Node.js >=20 is required (found $(node --version)). Upgrade it and re-run."

# Are we running from a checkout (has the sources next to us) or piped from the web?
SELF_DIR=""
if [ -n "${BASH_SOURCE:-}" ] && [ -f "${BASH_SOURCE[0]:-}" ]; then
  SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

HAVE_CHECKOUT=0
if [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/package.json" ] && [ -f "$SELF_DIR/bin/keyflip.js" ]; then
  HAVE_CHECKOUT=1
  SELF_REAL="$(cd "$SELF_DIR" && pwd -P)"
  # Never wipe the tree we're running from (./install.sh run inside the install dir).
  if [ ! -L "$INSTALL_DIR" ] && [ -d "$INSTALL_DIR" ] && [ "$(cd "$INSTALL_DIR" && pwd -P)" = "$SELF_REAL" ]; then
    die "refusing to reinstall over the checkout it runs from ($INSTALL_DIR) — run install.sh from a separate clone."
  fi
fi
[ "$LINK" -eq 0 ] || [ "$HAVE_CHECKOUT" -eq 1 ] || die "--link needs a local checkout: run ./install.sh --link from inside a clone."

info "Installing keyflip ..."
rm -rf "$INSTALL_DIR"   # a previous --link install is a symlink: this removes only the link
mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"

if [ "$LINK" -eq 1 ]; then
  ln -s "$SELF_REAL" "$INSTALL_DIR"
  info "  • source -> linked to $SELF_REAL (live: edits and git pull apply immediately)"
elif [ "$HAVE_CHECKOUT" -eq 1 ]; then
  mkdir -p "$INSTALL_DIR"
  cp -R "$SELF_DIR/bin" "$SELF_DIR/src" "$SELF_DIR/package.json" "$INSTALL_DIR/"
  mkdir -p "$INSTALL_DIR/scripts"
  cp "$SELF_DIR/scripts/build-keyflip-app.sh" "$INSTALL_DIR/scripts/"
  info "  • source -> local checkout"
else
  mkdir -p "$INSTALL_DIR"
  # Remote install: try git, then fall back to a tarball (like nvm). Either works
  # for a public repo without auth.
  fetched=0
  if command -v git >/dev/null 2>&1; then
    if git clone -q --depth 1 --branch "$REPO_REF" "$GIT_URL" "$INSTALL_DIR" 2>/dev/null \
       || { rm -rf "$INSTALL_DIR"; git clone -q --depth 1 "$GIT_URL" "$INSTALL_DIR" 2>/dev/null; }; then
      fetched=1; info "  • source -> git clone"
    fi
  fi
  if [ "$fetched" -eq 0 ] && command -v curl >/dev/null 2>&1; then
    rm -rf "$INSTALL_DIR"; mkdir -p "$INSTALL_DIR"
    if curl -fsSL "$TARBALL_URL" | tar xz -C "$INSTALL_DIR" --strip-components=1; then
      fetched=1; info "  • source -> tarball"
    fi
  fi
  [ "$fetched" -eq 1 ] || die \
"could not fetch keyflip (no network, or the repo is private).
Manual install: gh repo clone $REPO_OWNER/$REPO_NAME && cd $REPO_NAME && ./install.sh"
fi

[ -f "$INSTALL_DIR/bin/keyflip.js" ] || die "install payload is missing bin/keyflip.js"
chmod +x "$INSTALL_DIR/bin/keyflip.js"
ln -sf "$INSTALL_DIR/bin/keyflip.js" "$BIN_DIR/keyflip"
CCS_BIN="$BIN_DIR/keyflip"
info "  • CLI  -> $BIN_DIR/keyflip"

# Put BIN_DIR on PATH for future shells (only touch rc files that already exist).
ensure_path(){   # returns 0 only if it actually appended
  local rc="$1"
  [ -f "$rc" ] || return 1
  grep -q 'keyflip PATH' "$rc" 2>/dev/null && return 1
  grep -qF "$BIN_DIR" "$rc" 2>/dev/null && return 1
  { printf '\n# keyflip PATH\n'; printf 'export PATH="%s:$PATH"\n' "$BIN_DIR"; } >> "$rc"
  info "  • PATH -> added $BIN_DIR to $rc"
  return 0
}
path_done=0
if ensure_path "$HOME/.zshrc"; then path_done=1; fi
if ensure_path "$HOME/.bashrc"; then path_done=1; fi
case ":$PATH:" in
  *":$BIN_DIR:"*) : ;;
  *) [ "$path_done" -eq 1 ] || info "  • Note: add $BIN_DIR to your PATH to run 'keyflip'." ;;
esac

# macOS: build a double-clickable launcher that opens the menu in Terminal.
if [ "$OS" = "Darwin" ] && command -v osacompile >/dev/null 2>&1; then
  mkdir -p "$APP_DIR"
  # The path is embedded inside shell single-quotes AND an AppleScript "..." literal.
  q="'"; esc="'\\''"
  CCS_SH=${CCS_BIN//$q/$esc}      # safe inside shell single quotes
  CCS_AS=${CCS_SH//\\/\\\\}       # AppleScript literal: escape backslashes
  CCS_AS=${CCS_AS//\"/\\\"}       # AppleScript literal: escape double quotes
  TMP_AS="${TMPDIR:-/tmp}/keyflip-build-$$.applescript"
  cat > "$TMP_AS" <<AS
on run
	tell application "Terminal"
		activate
		do script "clear; '$CCS_AS' menu"
	end tell
end run
AS
  rm -rf "$APP_DIR/$APP_NAME.app"
  if osacompile -o "$APP_DIR/$APP_NAME.app" "$TMP_AS" >/dev/null 2>&1; then
    info "  • App  -> $APP_DIR/$APP_NAME.app"
    # The launcher used to be called Keyflip.app. Only that AppleScript applet goes, never the notification app.
    OLD_MACOS="$APP_DIR/Keyflip.app/Contents/MacOS"
    if [ -e "$OLD_MACOS/applet" ] && [ ! -e "$OLD_MACOS/Keyflip" ]; then
      rm -rf "$APP_DIR/Keyflip.app"
      info "  • App  -> removed the old launcher $APP_DIR/Keyflip.app"
    fi
  fi
  rm -f "$TMP_AS"
fi
if [ "$OS" = "Darwin" ]; then
  if [ -x "$NOTIFY_APP/Contents/MacOS/Keyflip" ]; then
    info "  • Notification app -> kept $NOTIFY_APP"
  else
    info "  • Notification app -> not built. For desktop notifications run:"
    info "      bash \"$INSTALL_DIR/scripts/build-keyflip-app.sh\""
  fi
fi

info ""
info "✅ Installed."
info ""
info "Next steps:"
info "  1) Save all your accounts the easy way — just run:       keyflip setup"
info "     (it walks you through logging into each one and captures them for you)"
if [ "$OS" = "Darwin" ]; then
  info "  2) Switch anytime — open \"$APP_NAME\" (Launchpad/Spotlight), or run:  keyflip"
else
  info "  2) Switch anytime:  keyflip   (then restart Claude Code to apply)"
fi
info ""
info "Open a new terminal (or 'export PATH=\"$BIN_DIR:\$PATH\"') to use 'keyflip' now."
