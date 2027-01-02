#!/bin/sh
# Build (incremental, debug), quit the running copy and start the new one.
set -eu
cd "$(dirname "$0")/.."
sh scripts/build.sh debug
pkill -x PiDesktop && while pgrep -xq PiDesktop; do sleep 0.1; done || true
open "build/Pi Desktop.app"
