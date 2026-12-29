# Notes

- Terminal (`src/terminal.ts`): one shell per tab, keyed by the `Tab` object (not its id, which changes on `/reload`). `sync()` shows the active tab's shell if it is `open`, else hides the panel. It never spawns; only `toggle()` does. Closing a tab kills its shell.
- No test suite in this repo; `bun run build` (tsc + vite) is the check.
- Terminal pty events: `pty-output`/`pty-exit` can arrive before `pty_spawn` resolves. `route()` buffers them in `early` (only while `spawning > 0`) and `start()` replays them once `s.id` is set; `remove()` ignores shells already removed.
- `open_in_codium` (`lib.rs`) uses `output()`, not `spawn()`: `open -a X` exits 1 with "Unable to find application named 'X'" on stderr when the app is missing, and `spawn()` would hide that and leave a zombie. The command is `async` so the wait stays off the main thread.
- `button()` in `main.ts` already wraps `onClick()` with `.catch(errorToast)`; pass the raw promise, don't add another catch.
- Capture-phase shortcuts (skip while a `dialog[open]`, swallow the key) go through `onKey()` in `keys.ts`; don't hand-roll another keydown listener.
