# Notes

- Terminal (`src/terminal.ts`): `show()` picks a shell via `near(cwd)`: exact folder, else the deepest open shell whose folder contains it (home `""` shell excluded, since `"" + "/"` prefixes every path). Tab-follow compares against `near()` so subfolder tabs (md preview, nested repo) keep the project shell.
- No test suite in this repo; `bun run build` (tsc + vite) is the check.
- Terminal pty events: `pty-output`/`pty-exit` can arrive before `pty_spawn` resolves. `route()` buffers them in `early` (only while `spawning > 0`) and `start()` replays them once `s.id` is set; `exited()` ignores shells already removed.
- Terminal tab-follow (`show(true, false)`) never spawns: it reuses `near()` or shows the `.terminal-idle` placeholder (`cur` undefined). Shells spawn only on an explicit open (toggle key, activity bar, placeholder click); `toggle()` starts a shell when the placeholder is showing instead of hiding the panel.
