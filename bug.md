# Code review: pi-desktop-tauri

**What this repo does:** A Tauri desktop app (with an optional browser view) for pi. Each chat tab runs its own `pi --mode rpc` process. A sidebar lists folders and recent sessions, using pi's `.jsonl` session files plus AI-written titles.
**Load assumed:** one user, about 5–20 open folders, a few tabs, and session files that grow to many MB because of tool output.

> Note: the working tree was being edited during this review. `reorder_starred` in `sessions.rs:375` doesn't compile right now (E0502: `next` is borrowed inside its own `extend`), so I couldn't run `cargo test`.

## Must fix

1. **Double-clicking a session opens two pi processes on the same file** (`src/chat.ts` `openSession` ~L1056, `src/main.ts:60`)
   - **What this is:** Clicking a sidebar row resumes that session in a tab.
   - **Problem:** The "already open?" check runs before `await spawn(...)`, and the tab only gets registered after the spawn returns. A second click during that gap starts a second `pi --session <same file>`.
   - **Fix:** Keep a `Map<file, Promise>` of opens in progress and reuse it, or register a placeholder before the await.
   - **If we skip it:** Two processes append to one `.jsonl`, so the session history can get corrupted or tangled.

2. **The web `checks` test contradicts itself** (`src-tauri/src/web.rs:304-305`)
   - **Problem:** It asserts that the same `tunnel` headers return both `FORBIDDEN` and `Ok(())`. The second assert must fail, so `cargo test` is red.
   - **Fix:** Delete L305. Or, if a listed tunnel was meant, add `mac.ts.net` to `hosts` in a second `Web` and assert `Ok` there.
   - **If we skip it:** The security checks have no working test.

3. **A stuck pi process can freeze every tab and app quit** (`src-tauri/src/rpc.rs:145` `write`)
   - **What this is:** Every command is written to the child's stdin.
   - **Problem:** `write_all` runs while holding the global `tabs` mutex. A large pasted image (MBs of base64) or a pi that has stopped reading stdin blocks that write. Meanwhile `list`, `kill`, other tabs' writes, the exit handler (`tabs.lock()`), and `shutdown()` on the main thread all wait for the lock.
   - **Fix:** Store each tab's stdin as `Arc<Mutex<ChildStdin>>`. Clone it out under the map lock, then write after releasing that lock.
   - **If we skip it:** One bad tab hangs the whole app, including Quit.

## Should fix (reading things twice, wasted work)

4. **Every write to a session file re-reads the whole file twice, plus two JSON caches** (`sessions.rs:136 parse`, `summary.rs:62 transcript`, `main.ts:164 summarize`)
   - **What this is:** During a run, pi appends to the session `.jsonl` on each message. The watcher fires `sessions-changed`, then `list_folders`, then `render`, then `summarize`.
   - **Problem:** Each step repeats work:
     - `parse` re-reads the full file because its size changed (the cache only helps when nothing changed).
     - `summarize` sees a new `modified`, so it calls `summary_refresh`, which reads the full file again with `transcript` just to count user messages. The count usually hasn't changed.
     - `snapshot` also re-reads `config.json` and the whole `thread-summaries-v6.json` every time.
     - On `agent_settled`, the tab's `refreshSummary` (long) reads the file a third time.
     Over a session this adds up to O(size²) bytes read.
   - **Fix:** Cache a byte offset plus the parse state (header, first prompt, last name, user count) per file, and only parse the bytes appended since then. Have `sessions.rs` expose the user count so `summary_refresh` can skip `transcript` when the count hasn't changed. Keep `config.json` and the summaries in memory, reloading only when their mtime changes.
   - **If we skip it:** CPU and disk churn grow with session size, and long tool-heavy sessions make the sidebar lag.

5. **First load parses every session file in every folder** (`sessions.rs:209 sessions_in`, `list`)
   - **Problem:** Each folder only shows 5 recent + 10 archived sessions, yet every `.jsonl` in its session dir gets fully read and parsed. A folder with 300 old sessions means 300 full-file reads at startup.
   - **Fix:** Stat all files and sort by mtime first. Then parse newest-first and stop once 5 live + 10 archived are found. Header-only files from other cwds are rare, so this stops early.
   - **If we skip it:** Slow cold start that grows with history.

6. **The sidebar asks for AI summaries it never shows** (`main.ts:164-170`)
   - **Problem:** `summarize` calls `summary_refresh` for every recent session, including named ones. `list()` ignores the summary for named sessions (`!s.named`), so each of those calls spends LLM tokens for nothing. Then `t !== s.title` is always true for a named session, so each one also triggers an extra `refresh()`.
   - **Fix:** Send `named` to the frontend and skip named sessions in `summarize`.
   - **If we skip it:** Wasted API spend and extra sidebar rebuilds.

7. **One global summary lock makes the active tab wait behind every sidebar summary** (`summary.rs:25 LOCK`, `summary_refresh`)
   - **Problem:** `LOCK` is held while `generate` runs an LLM call (up to 60s). At startup, `summarize` queues a call for every recent session (e.g. 50). The open tab's long summary and every cheap "count unchanged" check wait behind all of them, one at a time.
   - **Fix:** Hold the lock only for the cache read-modify-write, not during `transcript` or `generate`. Coalesce duplicate calls with a small in-flight set keyed by `(file, long)`.
   - **If we skip it:** The summary bar can take minutes to appear on first run.

8. **The footer refreshes, including a `git` spawn, after every assistant message** (`chat.ts:288 refreshFooter`, called from `message_end`, `agent_settled`, `compaction_end`, and more)
   - **Problem:** A tool-heavy run has many assistant messages. Each one fires `get_state` + `get_session_stats` + a `git branch` subprocess. The end of a turn fires it twice (`message_end` and then `agent_settled`).
   - **Fix:** Look up the git branch only in `load()` and on `agent_settled`. Refresh the model and thinking level (`get_state`) only after `set_model`, `cycle_thinking`, or `load`. On `message_end`, update stats only.
   - **If we skip it:** Many extra process spawns and RPC calls per run.

9. **Every sidebar action scans twice** (`main.ts:27 button`, `openBtn` handler, `chat.ts archive`, plus `sessions.rs update_config` emitting `sessions-changed`)
   - **Problem:** `update_config` already emits `sessions-changed`, which calls `refresh()`. The button wrapper calls `refresh()` again, and `archive()` also dispatches `sessions-dirty`. Because `refresh` coalesces, this becomes 2 full snapshots per click.
   - **Fix:** Drop the manual `refresh()` calls and the `sessions-dirty` event, and rely on the event.
   - **If we skip it:** Double the work and a visible double re-render.

10. **The sidebar watcher reacts to every pi session on the machine** (`sessions.rs watch`)
    - **Problem:** It watches all of `~/.pi/agent/sessions` recursively. Running `pi` in a terminal in any other project causes a full `list_folders` and sidebar rebuild every 300ms while that session writes.
    - **Fix:** In the callback, ignore paths whose parent dir is not the `session_dir_for` of an open folder or the chat dir. Keep that set updated on config changes.
    - **If we skip it:** Constant background work unrelated to what's on screen.

11. **Config read-modify-write can lose updates** (`sessions.rs:96 update_config`)
    - **Problem:** Desktop commands and web `/api` calls can run at the same time. Both load, change, and write the same `config.json.tmp`. One change is lost, or the tmp file is interleaved.
    - **Fix:** Add a `static CONFIG_LOCK: Mutex<()>` around the function, the same way `summary.rs` does it.
    - **If we skip it:** A star or archive done in the browser and the app at once quietly reverts.

## Nice to have

12. **Streaming markdown re-parses the whole message every frame** (`chat.ts:32 flushMd`). `marked` + `DOMPurify` + rebuilding the copy buttons run on the full text at up to 60Hz, which is O(n²) for long replies. Fix: throttle to about 100ms, or only re-render text after the last finished block.
13. **The picker rebuilds the whole list on mouse hover** (`picker.ts:32`). Every row change on `mousemove` calls `render()`, which re-filters and recreates every model row. Fix: toggle the `sel` class on the old and new row instead.
14. **`transcript` builds a `Vec<char>` of the whole text** (`summary.rs:94`), which uses 4 bytes per char even for short threads. Fix: check `chars().count()` first, and only slice with `char_indices` when the text is over the limit.
15. **The summary caches never shrink** (`thread-summaries-*.json`). Entries for deleted sessions stay forever, and the whole file is parsed on every `list_folders` (see #4). Fix: drop entries whose file no longer exists when saving.
16. **`git_branch` spawns a process** (`lib.rs`). Reading `.git/HEAD` (`ref: refs/heads/<name>`) does the same job without a fork. This is moot if #8 is fixed.
17. **`load()` calls RPCs one after another** (`chat.ts load`). `get_messages` and `get_state` could run together in `Promise.all`. `reload()` → `reloadSession()` → `refreshFooter()` calls `get_state` 3 times.
18. **Template leftovers.** `README.md` is the Tauri template text, and `Cargo.toml` still has `description = "A Tauri App"` and `authors = ["you"]`. Replace or delete them.

**Verdict:** Fix #1 (session corruption) and #3 (app hang) first. Then #4–#7 remove most of the repeated file reading.
**Lean:** about -20 lines possible (#9, #18).
**Not checked:** `styles.css`, the Tauri capabilities and config JSON, and the icons. I didn't run anything: the build currently fails (see the note at the top).
