#!/bin/bash
# Vibe Controller setup for macOS. Run it from the project folder:
#
#   ./install.sh               start now and at every login
#   ./install.sh --uninstall   stop it and remove the login item
#
# It installs a per-user LaunchAgent. No admin rights needed.
set -euo pipefail

LABEL="com.vibecontroller.deck"
ROOT="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DECK_DIR="$HOME/Library/Application Support/ClaudeDeck"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "  stopped" || echo "  was not running"
  rm -f "$PLIST" && echo "  removed $PLIST"
  echo "Done. The deck will not start at login any more."
  exit 0
fi

NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || { echo "node not found on PATH. Install Node 20+ first." >&2; exit 1; }
[[ -f "$ROOT/src/main.js" ]] || { echo "src/main.js not found. Run this from the project folder." >&2; exit 1; }
[[ -d "$ROOT/node_modules" ]] || (cd "$ROOT" && npm install)

mkdir -p "$DECK_DIR" "$HOME/Library/LaunchAgents"
# The absolute node path matters: launchd does not load your shell profile, so nvm's node is not on its PATH.
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$ROOT/src/main.js</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DECK_DIR/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$DECK_DIR/launchd.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "  installed $PLIST"
echo "  running $NODE $ROOT/src/main.js"
echo
echo "Grant Accessibility to $NODE in System Settings > Privacy & Security > Accessibility,"
echo "or the action keys cannot press keys in Claude. The log is $DECK_DIR/deck.log."
