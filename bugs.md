# Code review: uncommitted changes

**Assumed load:** one person using a desktop Tauri app on macOS, plus optional web access from their own browser (README). No multi-user or high-concurrency paths are involved.

**Scope:** `git diff HEAD`. This covers the Cmd+1/Cmd+2 mode shortcuts, the re-added "Open in VSCodium" folder button, the removed "…" running badge, the chat1 → chat URL move with its migration, and the opener plugin no longer injecting its link-click script. There are no untracked files.

**Checked and found OK:**
- Turning off the opener link script is safe. Every main-webview tab pane lives in `#tab-content`, so the `chat.ts:57` click handler also covers markdown previews, and `on_new_window` handles the chat view.
- `badge.ts` has no dead code left after removing "…".
- `open_in_codium` is not reachable through web access (`web.rs:211`).
- Cmd+1/Cmd+2 still reach the main webview while the chat view has focus, because the app-wide `forward_cmd_keys` monitor forwards them.

## High

1. [x] **`src-tauri/src/lib.rs:94-103`**: On macOS, `open_in_codium` calls `spawn()` on `open -a VSCodium` and treats the spawn as success. If VSCodium isn't installed, `open` exits 1 later, but the new button (`src/main.ts:121`) never shows the error toast that `toast.ts:30` describes. The click silently does nothing. The child is also never waited on, so each click leaves a zombie `open` process until the app quits. Fix: run it off the main thread and check the exit status:
   ```rust
   #[tauri::command(async)]
   fn open_in_codium(path: String) -> Result<(), String> {
       // ...same cmd setup...
       let out = cmd.arg(&path).output().map_err(|e| format!("open VSCodium: {e}"))?;
       if out.status.success() { Ok(()) }
       else { Err(format!("open VSCodium: {}", String::from_utf8_lossy(&out.stderr).trim())) }
   }
   ```

## Medium

2. [x] **`src/main.ts:122`**: `.catch(errorToast)` is redundant because `button()` (`main.ts:43`) already runs `onClick().catch(errorToast)`. The inner catch swallows the error first, so the outer one never fires. Fix: `() => invoke("open_in_codium", { path: f.path })`.

## Low

3. [x] **`src/main.ts:267-277`**: This new keydown block copies the same capture-listener pattern a third time (match the key, skip if a dialog is open, then `preventDefault` + `stopPropagation`). The other two copies are `src/markdown.ts:105-114` and `src/git.ts:329-338`. Fix: add one helper in `keys.ts` and use it in all three places:
   ```ts
   export function onKey(a: Action | Action[], fn: (a: Action) => void) {
     document.addEventListener("keydown", (ev) => {
       const hit = [a].flat().find((x) => matches(ev, x));
       if (!hit || document.querySelector("dialog[open]")) return;
       ev.preventDefault(); ev.stopPropagation(); fn(hit);
     }, true);
   }
   // main.ts: onKey(["codeMode", "chatMode"], (a) => setMode(a === "codeMode" ? "code" : "chat"));
   ```

---

**Verdict:** The diff is small and mostly sound. The one real bug is that the re-added VSCodium button fails silently on macOS when VSCodium is missing.
**Top 3:** #1 (check `open`'s exit status), #2 (drop the duplicate catch), #3 (shared `onKey` helper).
Lean: -12 lines possible.
