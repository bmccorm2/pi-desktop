# pi-desktop

A Tauri desktop app (macOS first) for organizing and running pi coding-agent sessions. Each chat tab runs its own `pi --mode rpc` process; the sidebar lists folders and their recent sessions.

## Develop

```fish
bun install
bun run tauri dev
```

Tests: `cd src-tauri; and cargo test`
