# Code review: uncommitted changes (per-folder terminal shells)

Scope: `src/terminal.ts`, `src/styles.css`, `todo.md` (`git diff HEAD`). No untracked files.

**Assumed load:** one person running the desktop app locally (README: Tauri app, terminal is desktop-only, not exposed over web access). That means a handful to a few dozen open tabs/folders, and one window.

## High

1. [x] **`src/terminal.ts:115-117` + `src/markdown.ts:9,17`: previewing a nested markdown file switches the terminal to a new shell in that subfolder.** `MdTab.cwd` is `dirOf(path)`, so if the panel is open and you click Preview on `docs/guide.md`, `tab-state` fires, `activeTab().cwd` is `/proj/docs`, and `shellFor` spawns a new login shell there. Your `/proj` shell is hidden. Every new subfolder you preview spawns another shell. The same happens with a Source Control tab whose repo root differs from the thread's subfolder. Fix: reuse a shell whose folder contains the target before spawning a new one:
   ```ts
   const near = (cwd: string) =>
     shells.get(cwd) ?? [...shells.values()].find((s) => s.cwd && cwd.startsWith(s.cwd + "/"));
   // in show(): cur = near(cwd) ?? shellFor(cwd); and compare against cur.cwd the same way in the tab-state handler
   ```

2. [x] **`src/terminal.ts:75-87,89-93`: output or exit that arrives before `pty_spawn` resolves is dropped.** `pty.rs` starts the reader thread and can emit `pty-output`/`pty-exit` before the invoke reply lands, but `byId` only matches once `.then` sets `s.id`. The likely result is a missing first prompt. If the shell exits immediately (for example, an rc file that runs `exit`), the shell gets stuck: `s.id` is set to a dead pty, writes fail with "terminal closed", the trash button's `pty_kill` does nothing, and no `pty-exit` ever arrives, so it never respawns. This race existed before the diff, and the diff keeps it. Fix: buffer unmatched events by id and replay them in `.then`, as `chat.ts` does with `early`:
   ```ts
   const early = new Map<number, ((s: Shell) => void)[]>();
   const route = (id: number, f: (s: Shell) => void) => {
     const s = byId(id);
     if (s) f(s); else (early.get(id) ?? early.set(id, []).get(id)!).push(f);
   };
   // listeners: route(payload.id, (s) => s.term.write(payload.data)) / route(payload.id, exited)
   // start(): .then((n) => { s.id = n; early.get(n)?.forEach((f) => f(s)); early.delete(n); })
   ```

## Medium

3. [x] **`src/terminal.ts:51-73,115-117`: shells are never cleaned up except on `exit`/trash.** Each one is a login shell process plus an xterm instance with 5000 lines of scrollback. With the panel open, just clicking through tabs spawns a shell for every folder, including home when the last tab closes (`""`). Closing a folder's last tab leaves its shell running, hidden and unreachable until you reopen a tab there. With a few dozen folders over a day, that adds up to dozens of idle shells and DOM terminals. Fix (smallest): when the panel follows a tab switch (`focus === false`), don't spawn a new shell. Show only the existing one, or a "press Ctrl+` to start" placeholder, and spawn on an explicit toggle. Alternatively, kill shells whose folder has no open tabs from the `tab-state` handler.

## Verdict

The per-folder design works for the normal path. The main problem is that following tab switches spawns shells too eagerly (#1, #3). There is also an old spawn/event race (#2) that can leave a terminal stuck.

Top 3: #1 (reuse the parent folder's shell), #2 (buffer early pty events), #3 (don't auto-spawn on tab follow).
