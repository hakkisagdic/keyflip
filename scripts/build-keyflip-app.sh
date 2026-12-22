#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
OUT_APP="${KEYFLIP_APP_OUT:-$HOME/Applications/Keyflip.app}"

usage() {
  cat <<'EOF'
Usage: scripts/build-keyflip-app.sh [--dry-run] [--out <path/Keyflip.app>]
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --out)
      if [ "$#" -lt 2 ]; then
        echo "error: --out requires a path" >&2
        exit 2
      fi
      OUT_APP="$2"
      shift 2
      ;;
    --out=*)
      OUT_APP="${1#--out=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown flag: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$OUT_APP" ]; then
  echo "error: output app path must not be empty" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_DIR="$REPO_ROOT/src/native/keyflip-app"

SWIFT_SRC="$SRC_DIR/main.swift"
PLIST_SRC="$SRC_DIR/Info.plist"
ICNS_SRC="$SRC_DIR/Keyflip.icns"

for req in "$SWIFT_SRC" "$PLIST_SRC" "$ICNS_SRC"; do
  if [ ! -f "$req" ]; then
    echo "error: missing source file: $req" >&2
    exit 1
  fi
done

CONTENTS_DIR="$OUT_APP/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
BIN_PATH="$MACOS_DIR/Keyflip"

# install.sh used to put its AppleScript launcher at this path (now "Keyflip Menu.app"). It goes first, so that
# two programs never end up in one bundle.
OLD_LAUNCHER=0
if [ -e "$MACOS_DIR/applet" ]; then OLD_LAUNCHER=1; fi

if [ "$DRY_RUN" -eq 1 ]; then
  if [ "$OLD_LAUNCHER" -eq 1 ]; then echo "[dry-run] rm -rf \"$OUT_APP\""; fi
  echo "[dry-run] mkdir -p \"$MACOS_DIR\" \"$RESOURCES_DIR\""
  echo "[dry-run] cp \"$PLIST_SRC\" \"$CONTENTS_DIR/Info.plist\""
  echo "[dry-run] cp \"$ICNS_SRC\" \"$RESOURCES_DIR/Keyflip.icns\""
  echo "[dry-run] swiftc -O -framework Cocoa -framework UserNotifications \"$SWIFT_SRC\" -o \"$BIN_PATH\""
  echo "[dry-run] codesign --force --sign - --identifier dev.keyflip.notify \"$OUT_APP\""
  echo "[dry-run] codesign --verify --strict \"$OUT_APP\""
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "error: swiftc not found on PATH (install Xcode Command Line Tools)" >&2
  exit 1
fi
if ! command -v codesign >/dev/null 2>&1; then
  echo "error: codesign not found on PATH" >&2
  exit 1
fi

# Compile before anything at the target changes: a failed build leaves what is there as it was.
TMP_BUILD="$(mktemp -d "${TMPDIR:-/tmp}/keyflip-app.XXXXXX")"
trap 'rm -rf "$TMP_BUILD"' EXIT
TMP_BIN="$TMP_BUILD/Keyflip"
swiftc -O -framework Cocoa -framework UserNotifications "$SWIFT_SRC" -o "$TMP_BIN"
chmod 0755 "$TMP_BIN"

if [ "$OLD_LAUNCHER" -eq 1 ]; then
  rm -rf "$OUT_APP"
  echo "Removed the old menu launcher: $OUT_APP (install.sh builds it as \"Keyflip Menu.app\")"
fi
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
cp "$PLIST_SRC" "$CONTENTS_DIR/Info.plist"
cp "$ICNS_SRC" "$RESOURCES_DIR/Keyflip.icns"
mv "$TMP_BIN" "$BIN_PATH"

codesign --force --sign - --identifier dev.keyflip.notify "$OUT_APP"
codesign --verify --strict "$OUT_APP"
echo "Built and signed: $OUT_APP"
