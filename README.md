# pi-desktop

A Tauri desktop app (macOS first) for organizing and running pi coding-agent sessions. Each chat tab runs its own `pi --mode rpc` process; the sidebar lists folders and their recent sessions. The same UI is also served to a browser while the app runs (Settings → Web access).

## Develop

```fish
bun install
bun run tauri dev
```

Tests: `cd src-tauri; and cargo test`
