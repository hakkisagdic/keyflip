#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
AD_HOC=0
OUT_APP="${KEYFLIP_APP_OUT:-$HOME/Applications/Keyflip.app}"

usage() {
  cat <<'EOF'
Usage: scripts/build-keyflip-app.sh [--dry-run] [--ad-hoc] [--out <path/Keyflip.app>]

Signs with an own certificate, made once and kept in its own keychain file under
~/.config/keyflip/signing (KEYFLIP_SIGN_DIR), so that macOS keeps the app's permissions after a rebuild.
--ad-hoc signs without it and uses no keychain; macOS then asks for the permissions again after each build.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --ad-hoc)
      AD_HOC=1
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
QUIT_SRC="$SRC_DIR/claude-quit.swift"
PLIST_SRC="$SRC_DIR/Info.plist"
ICNS_SRC="$SRC_DIR/Keyflip.icns"

for req in "$SWIFT_SRC" "$QUIT_SRC" "$PLIST_SRC" "$ICNS_SRC"; do
  if [ ! -f "$req" ]; then
    echo "error: missing source file: $req" >&2
    exit 1
  fi
done

CONTENTS_DIR="$OUT_APP/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
BIN_PATH="$MACOS_DIR/Keyflip"

IDENTIFIER="dev.keyflip.notify"
SIGN_NAME="Keyflip Local Signing"
SIGN_DIR="${KEYFLIP_SIGN_DIR:-${KEYFLIP_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/keyflip}/signing}"
SIGN_KEYCHAIN="$SIGN_DIR/keyflip-signing.keychain-db"
SIGN_PASS_FILE="$SIGN_DIR/keychain-pass"

# macOS ties a permission to the signature. An ad-hoc signature changes with every build and the permission is asked for
# again; one certificate stays the same. It is self-signed and only this app is signed with it. It lives in a keychain file of
# its own: the login keychain, the search list and the trust settings are not touched, and nothing is asked.
# codesign looks an identity up only in the keychains of the search list, so it runs with a home folder of its own, whose list
# holds this one file.
sign_env() { env HOME="$TMP_BUILD/home" "$@"; }

signing_hash() {
  security find-identity -p codesigning "$SIGN_KEYCHAIN" 2>/dev/null |
    awk -v name="\"$SIGN_NAME\"" 'index($0, name) { print $2; exit }'
}

make_identity() (
  set -e
  umask 077
  mkdir -p "$SIGN_DIR"
  work="$(mktemp -d "$SIGN_DIR/new.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  /usr/bin/openssl rand -hex 24 >"$work/pass"
  cat >"$work/cert.conf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $SIGN_NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$work/cert.conf" \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -name "$SIGN_NAME" -inkey "$work/key.pem" -in "$work/cert.pem" \
    -out "$work/id.p12" -passout "file:$work/pass" 2>/dev/null
  pass="$(cat "$work/pass")"
  kc="$work/keyflip-signing.keychain-db"
  security create-keychain -p "$pass" "$kc"
  security set-keychain-settings "$kc"
  security unlock-keychain -p "$pass" "$kc"
  security import "$work/id.p12" -k "$kc" -P "$pass" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$kc" >/dev/null 2>&1
  mv "$kc" "$SIGN_KEYCHAIN"
  mv "$work/pass" "$SIGN_PASS_FILE"
)

sign_app() {
  local hash=""
  if [ "$AD_HOC" -eq 1 ]; then
    codesign --force --sign - --identifier "$IDENTIFIER" "$OUT_APP"
    return
  fi
  if [ ! -f "$SIGN_KEYCHAIN" ] || [ ! -f "$SIGN_PASS_FILE" ]; then make_identity || true; fi
  if [ -f "$SIGN_KEYCHAIN" ] && [ -f "$SIGN_PASS_FILE" ]; then
    security unlock-keychain -p "$(cat "$SIGN_PASS_FILE")" "$SIGN_KEYCHAIN" || true
    mkdir -p "$TMP_BUILD/home/Library/Preferences"
    sign_env security list-keychains -d user -s "$SIGN_KEYCHAIN" || true
    hash="$(signing_hash)"
  fi
  if [ -n "$hash" ] &&
    sign_env codesign --force --sign "$hash" --keychain "$SIGN_KEYCHAIN" --timestamp=none --identifier "$IDENTIFIER" "$OUT_APP"; then
    security lock-keychain "$SIGN_KEYCHAIN" || true
    echo "Signed with: $SIGN_NAME ($hash)"
    return 0
  fi
  echo "warning: could not sign with an own certificate; signing ad hoc. macOS will ask for the app's permissions again after each build." >&2
  codesign --force --sign - --identifier "$IDENTIFIER" "$OUT_APP"
}

# install.sh used to put its AppleScript launcher at this path (now "Keyflip Menu.app"). It goes first, so that
# two programs never end up in one bundle.
OLD_LAUNCHER=0
if [ -e "$MACOS_DIR/applet" ]; then OLD_LAUNCHER=1; fi

if [ "$DRY_RUN" -eq 1 ]; then
  if [ "$OLD_LAUNCHER" -eq 1 ]; then echo "[dry-run] rm -rf \"$OUT_APP\""; fi
  echo "[dry-run] mkdir -p \"$MACOS_DIR\" \"$RESOURCES_DIR\""
  echo "[dry-run] cp \"$PLIST_SRC\" \"$CONTENTS_DIR/Info.plist\""
  echo "[dry-run] cp \"$ICNS_SRC\" \"$RESOURCES_DIR/Keyflip.icns\""
  echo "[dry-run] swiftc -O -framework Cocoa -framework UserNotifications \"$SWIFT_SRC\" \"$QUIT_SRC\" -o \"$BIN_PATH\""
  if [ "$AD_HOC" -eq 1 ]; then
    echo "[dry-run] codesign --force --sign - --identifier $IDENTIFIER \"$OUT_APP\""
  else
    if [ ! -f "$SIGN_KEYCHAIN" ]; then echo "[dry-run] make the certificate \"$SIGN_NAME\" in \"$SIGN_KEYCHAIN\""; fi
    echo "[dry-run] codesign --force --sign \"$SIGN_NAME\" --keychain \"$SIGN_KEYCHAIN\" --identifier $IDENTIFIER \"$OUT_APP\""
  fi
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
swiftc -O -framework Cocoa -framework UserNotifications "$SWIFT_SRC" "$QUIT_SRC" -o "$TMP_BIN"
chmod 0755 "$TMP_BIN"

if [ "$OLD_LAUNCHER" -eq 1 ]; then
  rm -rf "$OUT_APP"
  echo "Removed the old menu launcher: $OUT_APP (install.sh builds it as \"Keyflip Menu.app\")"
fi
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
cp "$PLIST_SRC" "$CONTENTS_DIR/Info.plist"
cp "$ICNS_SRC" "$RESOURCES_DIR/Keyflip.icns"
mv "$TMP_BIN" "$BIN_PATH"

sign_app
codesign --verify --strict "$OUT_APP"
echo "Built and signed: $OUT_APP"
echo "To let keyflip answer Claude's own quit confirmation, switch on \"Keyflip\" once under"
echo "System Settings > Privacy & Security > Accessibility. This puts it on the list:"
echo "  open -n \"$OUT_APP\" --args --claude-access --ask"
