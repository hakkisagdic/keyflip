#!/bin/sh
# <xbar.title>keyflip usage panel</xbar.title>
# <xbar.version>v1</xbar.version>
# <xbar.desc>Every provider's usage, per account, from keyflipd (read-only).</xbar.desc>
# <xbar.dependencies>keyflip</xbar.dependencies>
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
# <swiftbar.hideDisablePlugin>false</swiftbar.hideDisablePlugin>
#
# keyflip's menu-bar panel for SwiftBar or xbar (see docs/panel.md). It only reads: it asks keyflipd's
# loopback endpoint for the rendered menu and, when the daemon is not running, renders the same menu
# from keyflip's caches. No line in the menu runs a command, spends money or switches an account.
# KEYFLIP_PORT and KEYFLIP_BIN override the port (default 47821) and the keyflip program.

PORT="${KEYFLIP_PORT:-47821}"
out=$(curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/v1/usage?format=xbar" 2>/dev/null)
if [ -n "$out" ]; then
  printf '%s\n' "$out"
  exit 0
fi

# SwiftBar and xbar start plugins with a short PATH: look in the usual install places too.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin"
KF="${KEYFLIP_BIN:-$(command -v keyflip 2>/dev/null)}"
if [ -n "$KF" ]; then
  out=$("$KF" quota --all --xbar 2>/dev/null)
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
    exit 0
  fi
fi
echo "kf ? | color=#757575"
echo "---"
echo "keyflipd is not running and keyflip was not found"
echo "Start it with: keyflip daemon start"
