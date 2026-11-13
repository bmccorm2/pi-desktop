# pi-desktop — TODO

A desktop app (first for Mac OS) for organizing and running pi coding-agent sessions.

## Decisions

- **Stack**: Tauri 2, with a Rust backend and a small web UI in a native webview
- **Scope**: The app hosts full pi chats. It starts each session as `pi --mode rpc` and handles prompt input and streamed output.
- **Platform**: macOS first
- **Folders**: The sidebar shows folders opened with the Open button; each has a drag handle to reorder and a Close button. Sessions are matched from `~/.pi/agent/sessions/--<path>--/` by `cwd`
- **Recent list**: The 5 most recent sessions per folder, each titled by its first user prompt
- **Click a recent session**: Resumes it with `pi --mode rpc --session <id>`
- **Concurrency**: Several sessions can run at once, with one tab per session
- **Extras**: A tray icon, autostart, a global hotkey, a model picker, cost/tokens, and session rename/delete are out of scope for v1.

## Technical notes

- **Session reader**: Parse the session JSONL header for `cwd`/id/timestamp, and use the first `message` entry with role `user` as the title. Cache by file mtime and use `notify` to watch for changes.
- **RPC manager**: Run one child process per tab. Split stdout only on LF, not with a generic line reader (U+2028 issue). Read stdout continuously and correlate commands by `id`. Each child is killed when its tab or the app closes.
- **States**:
  - running: from `agent_start` to `agent_settled` (`agent_end` can be followed by retries/compaction/queued work)
  - needs-input: from an `extension_ui_request` whose `method` is a dialog (`select`, `confirm`, `input`, `editor`) until it's answered; `notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text` are fire-and-forget and arrive constantly (extensions emit them at startup)
  - idle: otherwise
- **Dock**: Badge only (`set_badge_label`), no bounce or animation; shows the count of unread finished sessions
- **Notifications**: Use native notifications with a click callback, and only notify when the window or tab is not focused.
- **Open folders**: Store in the app config JSON in the app data folder.

## Milestones

- [x] **1.** Scaffold Tauri 2 with the dark theme and window layout (sidebar + tabs)
  - Use bun as the package manager: `bun create tauri-app`, pick bun and a vanilla TypeScript (Vite) template, then `bun install` and `bun run tauri dev`
  - In `tauri.conf.json`, set `beforeDevCommand` to `bun run dev` and `beforeBuildCommand` to `bun run build` (the scaffold fills these in when you choose bun)
  - The Tauri CLI is a project dev dependency (`bun add -D @tauri-apps/cli`), so no global install is needed
- [x] **2.** Build the session reader, folder discovery, the 5-recent list, and the file watcher
  - [x] Reader, folder discovery, 5-recent list, watcher
  - [x] Archive folder threads: X on hover, per-folder Archived list to restore (session files untouched; ids in `config.json`; the backend already filters `archived`)
  - [x] Chat mode: Chat/Code switch; chats run `pi --no-tools` in the app data `chat` folder with their own recent list (the backend already lists them as `chats`) and archive X
- [x] **3.** Build the RPC process manager: spawn, prompt, stream, stop, and kill on exit
  - `src-tauri/src/rpc.rs`. Commands: `rpc_spawn {cwd, session?} -> tab`, `rpc_send {tab, cmd} -> response data` (id assigned and correlated in Rust; `extension_ui_response` resolves `null` at once), `rpc_kill {tab}` (closes stdin, SIGKILL after 2s). Stop a run with `rpc_send {type:"abort"}`
  - Events: `rpc {tab, msg}` (all non-correlated stdout records), `rpc-stderr {tab, line}`, `rpc-exit {tab, code}`
  - Children get the login shell's PATH (Finder-launched apps lack `~/.bun/bin` and `node`); `PI_BIN` overrides the `pi` binary
- [x] **4.** Build the chat tab UI: input box and streamed messages/tool output
  - `src/chat.ts`: `openSession(cwd, file?)` spawns a tab (or focuses the one already open for `file`), loads history with `get_messages`, then renders `rpc` events live. Sidebar: click a recent session to resume, pen icon for a new session
  - No send button: Enter sends (steers while running), Shift+Enter is a newline, Esc stops a run (`abort`)
  - Dialog `extension_ui_request`s render inline (select/confirm/input/editor + Cancel); `notify` shows as a note
  - [x] One-line AI summary of what the user asked for, above a saved thread's log: the saved one shows at once, cached in `thread-summaries-long-v1.json` (≤15 words, info icon on a dark blue bar) and refreshed in the background when the thread changed; a ≤7-word version (`thread-summaries-v6.json`) is the sidebar thread title (an explicit session name wins), generated for recent threads that lack one
  - [x] Tab shortcuts: Ctrl+Tab / Ctrl+Shift+Tab cycle tabs in MRU order (Cmd+Tab is the OS app switcher), Cmd+N opens a new thread like the active tab, Cmd+W closes the tab, Cmd+Shift+X archives and closes the thread (Cmd+X is Cut; needs the archive item in m2)
  - [x] `!cmd` runs a shell command via RPC `bash` without prompting the model (output streams into a `$` card; Esc sends `abort_bash`); `!!cmd` also keeps it out of the model's context
  - [x] Prompt shortcuts: Up/Down recall earlier prompts, Opt+Q queues the prompt until the current run finishes (Enter steers; Cmd+Q quits the app), Cmd+V pastes a screenshot into the prompt (click a thumbnail to remove it)
- [x] **5.** Add per-session state and animations
  - `ChatTab.state`: needs-input while any dialog is unanswered, else running between `agent_start`/`agent_settled`, else idle. Shown as `data-state` on the tab and its sidebar row (spinner / pulsing amber dot / nothing); `sessionStates()` + the `tab-state` document event keep the sidebar in sync
- [x] **6.** Add the Dock badge for unread agent responses (no bouncing)
  - Settings dialog (gear, bottom-left) with a Notifications group; Badge Dock icon when done (localStorage): the Dock icon shows a badge when a session finishes while the window is unfocused, cleared on focus
  - `src/badge.ts`: the badge counts tabs that finished while unfocused (on by default); `src/settings.ts` holds `settings` (localStorage `settings`, `settings-changed` document event) and the dialog
- [x] **7.** Add toast notifications when a session finishes or needs input; clicking one focuses that tab
  - Settings → Notifications: Allow toast notifications and Play sound (localStorage, both on by default; sound is the macOS default and only plays with native notifications)
  - `src/toast.ts`: window unfocused → native notification (`notify {tab, title, body}` in `src-tauri/src/notify.rs`, `mac-notification-sys` with wait-for-click on a thread; a click focuses the window and emits `notification-click {tab}`); window focused but another tab active → in-app toast bottom-right (6s, click focuses the tab)
  - Dev builds send as Terminal (unbundled binary has no bundle id), so a click there also activates Terminal
  - Not a code bug: usernoted gets each notification but doesn't show it (`log show --predicate 'process == "usernoted"'`). The log shows `authorizationStatus: Denied` for Terminal and an active Focus (`interruptionSuppression: delay`). `send()` blocking is expected: with wait-for-click it returns only on click, or once the notification leaves Notification Center
  - [x] Verify in dev with Terminal notifications allowed and Focus off; verify in-app toasts
  - [ ] Bundled build (m10) asks for permission under its own id; verify there
- [x] **8.** Apply the JHI brand theme (dark): Slate backgrounds, Tangerine accent, Open Sans
  - `src/styles.css` `:root` vars: bg `#1f2227`, panel `#282b32`, border `#393d47`, text `#ffffff`/`#9c9ea3`, accent/warn Tangerine `#f06c00`, running spinner Iris `#00b9e4`, error `#eb9e9b`/`#d63d36`
  - Open Sans bundled via `@fontsource-variable/open-sans` (`@import` in `styles.css`; no network)
- [x] **9.** Support pi slash commands in the prompt box (`/model`, `/thinking`, `/new`, `/name`, `/session`, `/compact`, `/clone`, `/copy`, `/export`, `/quit`), mapped to their RPC commands; extension/template/skill commands pass through as prompts; TUI-only ones (`/tree`, `/fork`, `/settings`, ...) show a note
  - `ChatTab.command()` in `src/chat.ts`. `/model [provider/id]` and `/thinking [level]` switch at once on an exact match, else open `src/picker.ts` (filterable modal); `/hotkeys` opens Settings; `/quit` closes the tab; `/reload` restarts the tab's pi on the same session (no RPC reload); `/export` is HTML only. A TUI-only name that an extension registers (`get_commands`) passes through
  - Typing `/name` shows hints above the prompt (built-ins + `get_commands`, prefix matches first): Up/Down move, Tab or Enter completes, Esc hides
  - Shift+Tab in the prompt cycles the thinking level; Cmd+L (or clicking the footer model) opens the model picker
  - Settings lists the keyboard shortcuts (m4 and this one) and lets each be rebound, with Restore defaults
  - `src/keys.ts`: combos are `Ctrl+Alt+Shift+Cmd+<KeyboardEvent.code>` (localStorage `keys`), also valid menu accelerators; New/Close/Archive stay native menu items, rebound via `set_accelerator` (menu shortcuts are off while recording). Ctrl+W stays a fixed alias for Close tab
- [ ] **10.** Package the app as an installable bundle
- [x] **11.** Web access: use the same UI from a browser while the desktop app runs (Settings → Web access shows the link)
  - 11.1 An `axum` HTTP + WebSocket server in the Rust backend (`web.rs`, port 8765 in `web.json`) serves the built UI through Tauri's asset resolver, exposes the browser-safe commands as `POST /api/<command>`, and pushes `rpc`, `rpc-exit`, `rpc-stderr`, and `sessions-changed` over `/ws`
  - 11.2 `src/transport.ts`: Tauri `invoke`/`listen` when `window.__TAURI_INTERNALS__` exists, otherwise fetch/WebSocket
  - 11.3 A browser attaches to running tabs: `rpc_tabs` lists them, and history comes from `get_messages` rather than a replay buffer (bounded memory, and it includes history from before the process started); a message already streaming shows from the next delta
  - 11.4 Web fallbacks: browser notifications instead of toasts, no Dock badge or sound setting, a typed path (`add_folder`) instead of the folder dialog, no Open in VS Code
  - 11.5 Security: binds `127.0.0.1` only; a 256-bit bearer token (in the link's URL fragment, kept in localStorage) is required on every API and socket call; Origin must match Host; a Host or `X-Forwarded-Host` that isn't loopback or listed in `web.json` `hosts` is rejected (no remote-access switch)
  - Done: `src-tauri/src/web.rs` (`web.json`: `port`, `token`, `hosts` = extra accepted host names such as `cave.tailaea63c.ts.net`; mode 600; desktop-only `web_info`), `rpc_tabs` in `rpc.rs`, config changes emit `sessions-changed` so every window refreshes. Socket token goes in `/ws?token=`; a dropped socket reconnects and reloads the page to resync
  - Both windows share processes: closing a tab anywhere kills it (the other shows "pi exited"); a dialog answered in one window stays open in the other. Each window only shows tabs it opened or found at load. Menu shortcuts (new/close/archive) are keydown in the browser, which may keep Cmd+N/Cmd+W
  - Dev builds serve `dist/` (Tauri's resolver reads `frontendDist` when `devUrl` is set): run `bun run build` first
  - [x] Verified in Chrome: link → token stored and stripped, folders, new session, streamed reply, reload re-attaches with history, bad token → notice; curl: rebinding Host 403, no Origin 403, no token 401, `..` 404, `notify` not exposed
  - [x] Verify Settings → Web access (link, Copy/Open) in `bun run tauri dev`
- [x] **12.** Integrated terminal: Ctrl+` (or Ctrl+~) toggles a bottom panel running the default shell, like VS Code
  - `src-tauri/src/pty.rs` (`portable-pty`): `pty_spawn {cwd?, cols, rows} -> id` runs `$SHELL -l` in the active tab's folder (home if none) with the login PATH, `TERM=xterm-256color`, and `LANG=en_US.UTF-8` when unset; `pty_write`, `pty_resize`, `pty_kill`; events `pty-output {id, data}` (split UTF-8 held back), `pty-exit {id}`. Shells are killed on app exit
  - `src/terminal.ts` (`@xterm/xterm` + fit addon): one shell, kept while the panel is hidden; `exit` or the trash button ends it and hides the panel; the next toggle starts a new one. Drag the top edge to resize (height persists, double-click resets). ⌘ combos, the toggle, and tab cycling pass through to the app
  - Desktop only (not over web access). Rebindable as "Toggle terminal" in Settings
  - Activity bar: a 36px icon strip below the tab bar on the side opposite the sidebar (`#activity-bar` in `.main-body`); the terminal icon toggles the panel and is Tangerine while it's open. m13's Source Control icon goes here too. Hidden when empty (web access)
  - [ ] Verify in `bun run tauri dev`: typing, colors, resize, `exit`, Cmd+C/Cmd+V
- [ ] **13.** Source control panel like VS Code's, docked on the side opposite the sidebar

## Open questions (resolve during the build)

- [x] Find which RPC events reliably mark run start/end: `agent_start` → `agent_settled` (confirmed in `rpc::tests::prompt_streams_until_settled`)
- [x] Render markdown in assistant replies: `marked` + `DOMPurify`; images are dropped; http(s)/mailto links open in the system browser
