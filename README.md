# Pi Desktop (Swift)

Native Mac app for organizing and running [pi](https://github.com/earendil-works/pi) coding-agent sessions. A port of the Tauri app in `~/src/pi-desktop`. Each tab runs its own `pi --mode rpc` process.

```fish
scripts/run.sh          # incremental debug build, restart the app
scripts/build.sh        # release build at "build/Pi Desktop.app"
swift test
```

It shares `~/Library/Application Support/pi-desktop` (open folders, archived threads, AI titles) with the Tauri app, and both can run at the same time.
