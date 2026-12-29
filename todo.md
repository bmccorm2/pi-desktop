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

**Progress tracking (required):** As soon as you finish a task, tick its box (`- [x]`) in this file, before you start the next task. Do not save the ticks for the end. The user watches this file to follow your progress.

**Git workflow (required):** Before you start a task, create a new feature branch for it. When the task is done, commit it to that branch. Whether to ask first depends on what the user asked for:
- If the user asked for one task (e.g. "do m3"), ask for approval before committing, and commit only after they approve.
- If the user asked you to implement the whole `todo.md`, commit each task as you finish it without asking.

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
  - [x] Bundled build (m10) asks for permission under its own id; verify there
- [x] **8.** Apply the JHI brand theme (dark): Slate backgrounds, Tangerine accent, Open Sans
  - `src/styles.css` `:root` vars: bg `#1f2227`, panel `#282b32`, border `#393d47`, text `#ffffff`/`#9c9ea3`, accent/warn Tangerine `#f06c00`, running spinner Iris `#00b9e4`, error `#eb9e9b`/`#d63d36`
  - Open Sans bundled via `@fontsource-variable/open-sans` (`@import` in `styles.css`; no network)
- [x] **9.** Support pi slash commands in the prompt box (`/model`, `/thinking`, `/new`, `/name`, `/session`, `/compact`, `/clone`, `/copy`, `/export`, `/quit`), mapped to their RPC commands; extension/template/skill commands pass through as prompts; TUI-only ones (`/tree`, `/fork`, `/settings`, ...) show a note
  - `ChatTab.command()` in `src/chat.ts`. `/model [provider/id]` and `/thinking [level]` switch at once on an exact match, else open `src/picker.ts` (filterable modal); `/hotkeys` opens Settings; `/quit` closes the tab; `/reload` restarts the tab's pi on the same session (no RPC reload); `/export` is HTML only. A TUI-only name that an extension registers (`get_commands`) passes through
  - Typing `/name` shows hints above the prompt (built-ins + `get_commands`, prefix matches first): Up/Down move, Tab or Enter completes, Esc hides
  - Shift+Tab in the prompt cycles the thinking level; Cmd+L (or clicking the footer model) opens the model picker
  - Settings lists the keyboard shortcuts (m4 and this one) and lets each be rebound, with Restore defaults
  - `src/keys.ts`: combos are `Ctrl+Alt+Shift+Cmd+<KeyboardEvent.code>` (localStorage `keys`), also valid menu accelerators; New/Close/Archive stay native menu items, rebound via `set_accelerator` (menu shortcuts are off while recording). Ctrl+W stays a fixed alias for Close tab
- [x] **10.** Package the app as an installable bundle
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
  - `src/terminal.ts` (`@xterm/xterm` + fit addon): one shell per tab, kept while the panel is hidden and killed when the tab closes; the panel shows only on tabs that opened one and follows tab switches (without taking focus); `exit` or the trash button ends that shell and hides the panel; the next toggle starts a new one. Drag the top edge to resize (height persists, double-click resets). ⌘ combos, the toggle, and tab cycling pass through to the app
  - Desktop only (not over web access). Rebindable as "Toggle terminal" in Settings
  - Activity bar: a 36px icon strip below the tab bar on the side opposite the sidebar (`#activity-bar` in `.main-body`); the terminal icon toggles the panel and is Tangerine while it's open. m13's Source Control icon goes here too. Hidden when empty (web access)
  - [x] Verify in `bun run tauri dev`: typing, colors, resize, `exit`, Cmd+C/Cmd+V
- [x] **13.** Source control panel like VS Code's: a Git-branch icon below the terminal icon in the activity bar opens a Source Control tab (in the tab bar, replacing the chat view like any tab) for the active tab's repo
  - Backend `src-tauri/src/git.rs`: shell out to `git -C <cwd>` with the login PATH (uses the user's config, hooks, and credential helpers; no libgit2). Desktop only, like the terminal
    - `git_status {cwd} -> {root, branch, upstream, ahead, behind, staged[], unstaged[], untracked[], conflicts[]}` from `git status --porcelain=v2 --branch -z`; not a repo → `null`
    - `git_stage {cwd, paths}`, `git_unstage {cwd, paths}`, `git_discard {cwd, paths}` (tracked: `git restore`; untracked: delete), `git_commit {cwd, message, amend?, all?}`
    - `git_log {cwd, limit} -> [{hash, parents, subject, author, date, refs}]` (`git log --all --topo-order --format=...`, default 200)
    - `git_fetch`, `git_pull`, `git_push` (sets upstream when missing), `git_checkout {cwd, branch}`, `git_branches {cwd}`, `git_init`; errors return git's stderr
    - `git_watch {root}`: watch the work tree and `.git` with `notify` (debounced 300ms; `.git/objects`, `.git/logs`, `*.lock` ignored) and emit `git-changed {root}`. Every call runs `git --no-optional-locks` so `status` doesn't rewrite the index (would loop the watcher)
  - Frontend `src/git.ts` + styles. One Source Control tab per repo root: the icon focuses the existing tab for the active tab's repo or opens a new one (titled `Source Control: <repo name>`); when a Source Control tab is active, the icon closes it. The tab is bound to its repo and doesn't change when switching tabs. No repo → "The folder isn't a Git repository" + Initialize Repository button (`git init`)
  - Header `SOURCE CONTROL` with ⋯ menu (Pull, Push, Fetch, Checkout to…, Amend last commit)
  - **Changes** section (collapsible): toolbar ✓ Commit, ↻ Refresh, ⋯
    - Message box `Message (⌘Enter to commit on "<branch>")`, grows to 10 lines; ⌘Enter commits
    - Commit button with ▾ (Commit, Commit (Amend), Commit & Push). Nothing staged → commit all tracked changes (VS Code's smart commit); empty message → focus the box with a red outline
    - Groups `Merge Changes`, `Staged Changes`, `Changes` with counts; rows show a file icon, name, dimmed dir, and a status letter colored like VS Code (M amber, A/U green, D red, R blue, C conflict). Hover actions: Open file (VS Code), Discard (confirm), Stage `+` / Unstage `−`; group headers have Stage all / Unstage all / Discard all
    - Later (not in this pass): click a row → diff opens in its own tab (titled `<file> (Working Tree)` / `(Index)`), backed by a `git_diff` command
  - **Graph** section (collapsible, split with a draggable divider): toolbar with branch picker (`Auto` = current branch + upstream), Go to current, Fetch, Pull, Push, Refresh, ⋯
    - One row per commit: lane graph (SVG circles + lines, a color per lane), subject, ref badges (local branch Iris with branch icon, `HEAD` ring on the current one, remote as a cloud badge); hover shows hash, author, date, full message; click copies the hash
  - Activity-bar icon shows a count badge of changed files (like VS Code); tooltip `Source Control (<shortcut>)`; rebindable "Toggle source control" (default Ctrl+Shift+G) in Settings
  - Status: branch name + ↑ahead ↓behind sync button at the bottom of the panel (click = pull then push)
  - Done: `src-tauri/src/git.rs` (tests: porcelain v2 parsing, a temp-repo round trip), `src/git.ts`. Tabs: `Tab` base class in `chat.ts` (`addView`, `nextViewId` = negative ids, `allTabs`, `currentTab`, `showTab`); ChatTab extends it. Discard confirms with the dialog plugin's `confirm` (`dialog:allow-message`). Rendering checked in Chrome with a mocked Tauri bridge (changes groups, commit menu, branchy graph lanes, ref badges, status bar)
  - [x] Verify in `bun run tauri dev` on this repo: stage/unstage/discard, commit, amend, graph with a remote branch, push/pull, non-repo folder, switching tabs between repos
- [x] **14.** Markdown preview tabs (desktop only): see todo.md and other `.md` docs rendered in the app
  - Done: `src/markdown.ts` (`MdTab`, titled with the file name; re-reads the file every 1s while shown, so agent edits appear live; relative `.md` links open their own preview). Backend `read_text_file {path}` in `lib.rs` (`~/` expanded, 5 MB cap; not exposed over web access). `renderMd()` in `chat.ts` is shared with chat replies
  - Open it from the activity-bar file icon (the active tab's `<cwd>/todo.md`; closes when a preview is active) or the eye button on any read/write/edit tool card whose path ends in `.md`
  - [x] Verify in `bun run tauri dev`
- [x] **15.** Chat mode shows chat-app (the web chat on the vps) instead of local pi chats
  - **Goal:** the Chat section of pi-desktop shows the same chats as the chat-app web version and the phone. chat-app (`~/src/chat-app`, SvelteKit + Pi Durable, deployed at `https://chat1.mccormick.sh` behind Cloudflare Access) is the only chat store. pi-desktop embeds it; it does not talk to its API. chat-app needs **no changes**.
  - **Before you start:** run `git status`. If the tree is not clean (Bryan had uncommitted work in 9 files when this was written), stop and ask Bryan. Never commit, stash or discard his changes. Branch: `feat/m15-chat-app-view` from `main`.
  - **Decisions** (final, don't reopen):
    - The view is a native Tauri **child webview** in the main window (label `chat`), not an `<iframe>`. An iframe would break the Cloudflare Access login and its cookie (third-party cookie in WKWebView; the Access login page refuses framing). Child webviews need Tauri's `unstable` cargo feature: `tauri = { version = "2", features = ["unstable"] }` in `src-tauri/Cargo.toml`.
    - Layout in Chat mode: the chat view covers the whole `#main` area (tab bar, open tab, terminal, activity bar). pi-desktop's sidebar shows only the brand, the Code/Chat switch and the footer (Settings, build stamp); `#folders` is empty. chat-app's own sidebar lists the chats. Code tabs keep running in the background, unchanged.
    - Switching to Code hides the view; it is never closed or reloaded, so a streaming answer keeps going and switching back is instant. The view is created the first time Chat mode is shown (also at startup when the saved mode is `chat`).
    - New setting `chatUrl` (string, default `https://chat1.mccormick.sh`), shown in Settings as a text input in a new "Chat" group with the hint "The chat app shown in Chat mode". Saved in the existing `settings` localStorage object. Changing it navigates the existing view to the new URL (on blur or Enter; ignore values that aren't `http:`/`https:` URLs).
    - Navigation inside the view: allowed when the URL's origin is the `chatUrl` origin or the host ends in `.cloudflareaccess.com` (the Access login and logout). Any other navigation, and every new-window request (`target="_blank"` links), opens in the system browser and is blocked in the view.
    - The Access login (email + one-time PIN) happens inside the view the first time. Cookies persist in the app's default WebKit data store, so it stays signed in for the Access session (720h).
    - Remove the local-chat feature entirely: the `#new-chat` button, the chat list, the app data `chat` folder handling, and the `--no-tools` spawn for it. Old chat session files stay on disk untouched; nothing reads them anymore.
    - Web access (browser, `TAURI` false): clicking Chat opens `chatUrl` in a new tab (`openUrl`) and the app stays in Code mode. A saved mode of `chat` loads as `code` in a browser.
    - While any `<dialog>` is open in the main webview (Settings, the picker), the chat view is hidden, since a native webview sits above all HTML. It reappears when the dialog closes, if still in Chat mode.
    - In Chat mode, toasts for code sessions use the native-notification path (as if the window were unfocused), because in-app toasts would be hidden under the view. Clicking such a notification focuses that tab, which switches to Code mode.
    - The native menu items New thread / Close tab / Archive thread (Cmd+N/W/X) and Choose model (Cmd+L) do nothing in Chat mode. Keydown shortcuts (Ctrl+Tab, terminal, etc.) don't reach the main webview while the chat view has focus; that's accepted.
  - **Backend** (new `src-tauri/src/chat_view.rs`, registered in `lib.rs` `generate_handler!`, desktop only: not added to `web.rs` dispatch):
    - `chat_view_show {url, x, y, width, height}` (logical px): first call → `app.get_window("main")` + `add_child(WebviewBuilder::new("chat", WebviewUrl::External(url)).background_color(#16181d).on_navigation(...).on_new_window(...), LogicalPosition, LogicalSize)`. Later calls: if the view's current URL origin differs from `url`'s origin, `navigate(url)`; then `set_position`, `set_size`, `show`, `set_focus`. Keep the allowed origin in shared state (e.g. `Mutex<Option<Url>>` in `app.manage`) so `on_navigation` sees setting changes.
    - `chat_view_bounds {x, y, width, height}`: `set_position` + `set_size` if the view exists, else no-op.
    - `chat_view_hide`: `hide()` if the view exists, then focus the main webview (`app.get_webview("main")`).
    - `on_navigation`: rule from Decisions; for a blocked URL, open it with `tauri_plugin_opener`'s `OpenerExt::opener().open_url(...)` and return `false`. `on_new_window`: always open in the system browser and return `NewWindowResponse::Deny`.
    - The remote page must get **no** Tauri IPC: don't add the `chat` webview or the chat origin to any capability (`src-tauri/capabilities/default.json` stays as is apart from anything the build itself requires).
    - Check signatures against the installed crate (`~/.cargo/registry/src/*/tauri-2.12.5/src/webview/mod.rs`: `on_navigation`, `on_new_window`; `src/window/mod.rs`: `add_child`). If `add_child` on the config-created `main` window misbehaves (main webview resized or hidden), create the main window in `setup` with `WindowBuilder` and add the main webview with `add_child(...).auto_resize()` instead, keeping the label `main` and the size/theme/background from `tauri.conf.json`; note what you did in `notes.md`.
  - **Frontend:**
    - `index.html`: remove `#new-chat`. Add `<div id="chat-host" hidden></div>` inside `#main` that fills it (CSS in `styles.css`: absolute, inset 0, background `--bg` of the theme); in Chat mode, the rest of `#main` stays in the DOM but is covered.
    - New `src/chat-view.ts`: `showChat()` (unhide `#chat-host`, measure `getBoundingClientRect()`, `invoke("chat_view_show", {url: settings.chatUrl, ...rect})`), `hideChat()`. A `ResizeObserver` on `#chat-host` (covers window resize, sidebar resize, `sidebarRight`) sends `chat_view_bounds` while shown. A `MutationObserver` on `document.body` (`subtree`, `attributeFilter: ["open"]`) hides the view while any `dialog[open]` exists and re-shows it after. Desktop only (`TAURI`).
    - `src/main.ts`: `setMode`/`render` call `showChat()`/`hideChat()` (desktop) or `openUrl(settings.chatUrl)` and stay in Code (browser). Drop `newChatBtn`, `Snapshot.chats`/`chat_dir`, the chat branch of `render`, and chats from `allRecent`. `followTab`: activating any tab calls `setMode("code")`.
    - `src/chat.ts`: `newThread()` drops the `#new-chat` branch; the `new-thread`, `close-tab`, `archive-thread` and `model` listeners return early in Chat mode (export a `chatMode()` getter from `main.ts` or `chat-view.ts`; avoid an import cycle).
    - `src/toast.ts`: in Chat mode, take the unfocused (native notification) path.
    - `src/settings.ts`: `DEFAULTS` gets `chatUrl: "https://chat1.mccormick.sh"`; widen `set()` to accept a string; add the "Chat" group (desktop and browser).
  - **Remove from the backend:** `sessions::chat_dir`, the `chats`/`chat_dir` fields and the chat dir in the watched dirs (`snapshot`), and the `--no-tools` branch in `rpc::rpc_spawn`. Keep `--no-tools` in `summary.rs` and the ignored test in `rpc.rs`.
  - **Check:**
    - `bun run build` passes; `cd src-tauri; and cargo test` passes.
    - Local test without Access: in `~/src/chat-app` run `CHAT_FAUX=1 DATA_DIR=/tmp/x bunx vite dev --port 5199` (dev skips Access and fakes the model). Set Chat URL to `http://localhost:5199` in `bun run tauri dev`. Verify: Chat shows chat-app; send a message and see it stream; switch to Code mid-stream and back (answer kept streaming, no reload); resize the window and toggle "Sidebar on the right" (view follows); open Settings from Chat mode (view hides, then returns on close); a link in an answer opens in the system browser; the old New chat button and chat list are gone; Code tabs, terminal and source control still work; a code session finishing while in Chat mode shows a native notification, and clicking it switches to Code on that tab.
    - IPC isolation: in the chat view's devtools (dev build), `window.__TAURI_INTERNALS__` is undefined or every `invoke` is rejected.
    - Web access in a browser: Chat opens the chat URL in a new tab.
    - Bryan checks the real one: default URL, Access login with PIN inside the app, chats match `https://chat1.mccormick.sh` on the phone, still signed in after an app restart.
  - **Out of scope:** changes to chat-app; importing old local chats; a native chat UI using chat-app's API; offline use; the browser (web access) embedding chat-app.
  - **Risks:** child webviews are behind Tauri's `unstable` flag; pin nothing new but note any quirk in `notes.md`. If Bryan's Access login ever uses an identity provider that blocks embedded browsers (e.g. Google), the in-app login fails; one-time PIN works.
  - Done: `src-tauri/src/chat_view.rs` (`ChatOrigin` state, nav rule unit-tested), `src/chat-view.ts` (`chatMode()`, `setChatMode()`), Settings → Chat → Chat URL. `add_child` on the config-created `main` window, no `WindowBuilder` fallback needed so far. Branched from `feat/git` (`main` lacks m12–m14). `bun run build` and `cargo test` pass; `tauri dev` starts clean
  - Still to check by hand in `bun run tauri dev` (GUI only): the local chat-app run from **Check** above, IPC isolation in the view's devtools, web access Chat button, and Bryan's real Access login

## Open questions (resolve during the build)

- [x] Find which RPC events reliably mark run start/end: `agent_start` → `agent_settled` (confirmed in `rpc::tests::prompt_streams_until_settled`)
- [x] Render markdown in assistant replies: `marked` + `DOMPurify`; images are dropped; http(s)/mailto links open in the system browser
