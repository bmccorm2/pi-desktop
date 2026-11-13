#!/usr/bin/env bash
# Build the release .app and install it to /Applications, then relaunch.
# Usage: bun run deploy
set -euo pipefail
cd "$(dirname "$0")/.."

APP=pi-desktop.app
SRC=src-tauri/target/release/bundle/macos/$APP
DEST=/Applications/$APP

# Build first so a failed build leaves the running app alone.
bun run tauri build --bundles app

# Quit the running app (this ends its pi sessions) and wait for it to exit.
if pgrep -xq pi-desktop; then
  osascript -e 'quit app "pi-desktop"' || true
  for _ in $(seq 50); do pgrep -xq pi-desktop || break; sleep 0.2; done
  pkill -x pi-desktop || true
fi

rm -rf "$DEST.new"
ditto "$SRC" "$DEST.new" # copy first: a failed copy (set -e) leaves the old app in place
rm -rf "$DEST"
mv "$DEST.new" "$DEST"
open "$DEST"
echo "Deployed $DEST"
