#!/bin/sh
# Build "build/Pi Desktop.app". Usage: scripts/build.sh [debug|release]
set -eu
cd "$(dirname "$0")/.."

CONFIG="${1:-release}"
APP="build/Pi Desktop.app"
swift build -c "$CONFIG" --product PiDesktop

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$(swift build -c "$CONFIG" --show-bin-path)/PiDesktop" "$APP/Contents/MacOS/"
cp Resources/Info.plist "$APP/Contents/"
cp Resources/AppIcon.icns Resources/OpenSans.woff2 Resources/OpenSans-LICENSE.txt "$APP/Contents/Resources/"
codesign --force --sign "${SIGN_IDENTITY:-Bryan Local Code Signing}" "$APP"
echo "Built $APP"
