mod chat_view;
mod git;
mod notify;
mod pty;
mod rpc;
mod sessions;
mod summary;
mod web;

use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{Emitter, Manager};

// Menu items whose id is emitted as a frontend event.
const TAB_ITEMS: [(&str, &str, &str); 4] = [
    ("new-thread", "New Thread", "CmdOrCtrl+N"),
    ("close-tab", "Close Tab", "CmdOrCtrl+W"),
    ("archive-thread", "Archive Thread", "CmdOrCtrl+X"),
    // Same as /model; a menu item because the page's Cmd+L keydown didn't fire in the app.
    ("model", "Choose Model", "CmdOrCtrl+L"),
];

// Handles to the TAB_ITEMS menu items, so the frontend can rebind their shortcuts.
struct TabMenu(Vec<MenuItem<tauri::Wry>>);

/// Sets (or clears) a TAB_ITEMS shortcut; `accel` is like "Cmd+Shift+KeyX" (unparsable = none).
#[tauri::command]
fn set_accelerator(menu: tauri::State<TabMenu>, id: String, accel: Option<String>) -> Result<(), String> {
    let item = menu.0.iter().find(|i| i.id() == id.as_str()).ok_or("unknown menu item")?;
    item.set_accelerator(accel).map_err(|e| e.to_string())
}

// Default menu, but Cmd+W closes the active tab instead of the (only) window, and Cmd+X archives
// the thread instead of cutting (Cut is removed). Minimize is removed so Cmd+M can preview .md files.
fn menu(app: &tauri::AppHandle) -> tauri::Result<(Menu<tauri::Wry>, TabMenu)> {
    let menu = Menu::default(app)?;
    let mut items = Vec::new();
    let close_window = PredefinedMenuItem::close_window(app, None)?.text()?;
    let cut = PredefinedMenuItem::cut(app, None)?.text()?;
    let minimize = PredefinedMenuItem::minimize(app, None)?.text()?;
    for kind in menu.items()? {
        let MenuItemKind::Submenu(sub) = kind else { continue };
        for item in sub.items()? {
            if let MenuItemKind::Predefined(p) = &item
                && [&close_window, &cut, &minimize].contains(&&p.text()?)
            {
                sub.remove(p)?;
            }
        }
        if sub.text()? == "File" {
            for (i, (id, label, key)) in TAB_ITEMS.into_iter().enumerate() {
                let item = MenuItem::with_id(app, id, label, true, Some(key))?;
                sub.insert(&item, i)?;
                items.push(item);
            }
        }
    }
    Ok((menu, TabMenu(items)))
}

// WKWebView here never fires page keydowns for ⌘ combos without a menu item (⌘↩, ⌘L), so forward every ⌘ keydown
// as (keyCode, shift, alt, ctrl) and src/keys.ts re-dispatches it. The event itself still goes on to the menu.
#[cfg(target_os = "macos")]
fn forward_cmd_keys(app: &tauri::AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags as F};
    let app = app.clone();
    let block = block2::RcBlock::new(move |ev: std::ptr::NonNull<NSEvent>| -> *mut NSEvent {
        let e = unsafe { ev.as_ref() };
        let f = e.modifierFlags();
        if f.contains(F::Command) {
            let _ = app.emit("cmd-key", (e.keyCode(), f.contains(F::Shift), f.contains(F::Option), f.contains(F::Control)));
        }
        ev.as_ptr()
    });
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &block) };
    std::mem::forget(monitor); // installed for the app's lifetime
}

// Current git branch of `cwd` for the chat footer; None outside a repo or on a detached HEAD.
// Reads `.git/HEAD` (or a worktree's `gitdir:`) instead of spawning git.
#[tauri::command(async)]
fn git_branch(cwd: String) -> Option<String> {
    let dot = std::path::Path::new(&cwd).ancestors().map(|d| d.join(".git")).find(|g| g.exists())?;
    let git = if dot.is_dir() {
        dot
    } else {
        let s = std::fs::read_to_string(&dot).ok()?;
        dot.parent()?.join(s.strip_prefix("gitdir:")?.trim())
    };
    let head = std::fs::read_to_string(git.join("HEAD")).ok()?;
    head.trim().strip_prefix("ref: refs/heads/").map(Into::into)
}

// Open `path` in VSCodium. GUI apps don't inherit the shell PATH, so on macOS go through `open -a`.
// Waits for the launcher so a missing VSCodium (`open` exits 1) reaches the error toast; async keeps it off the main thread.
#[tauri::command(async)]
fn open_in_codium(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "macos")]
    cmd.args(["-a", "VSCodium"]);
    #[cfg(not(target_os = "macos"))]
    let mut cmd = std::process::Command::new("codium");
    let out = cmd.arg(&path).output().map_err(|e| format!("open VSCodium: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("open VSCodium: {}", String::from_utf8_lossy(&out.stderr).trim()))
    }
}

// A text file for the markdown preview (src/markdown.ts); `~/` expands to home. Desktop only.
#[tauri::command(async)]
fn read_text_file(path: String) -> Result<String, String> {
    let path = match path.strip_prefix("~/") {
        Some(rest) => std::path::Path::new(&std::env::var("HOME").map_err(|e| e.to_string())?).join(rest),
        None => path.into(),
    };
    let len = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?.len();
    if len > 5 << 20 {
        return Err(format!("{} is too large to preview ({len} bytes)", path.display()));
    }
    std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))
}

// Names of the .md/.markdown files directly in `dir` (the markdown preview's activity-bar icon cycles through them).
#[tauri::command(async)]
fn list_md_files(dir: String) -> Result<Vec<String>, String> {
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("{dir}: {e}"))?;
    Ok(entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file() || t.is_symlink()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| {
            let l = n.to_lowercase();
            l.ends_with(".md") || l.ends_with(".markdown")
        })
        .collect())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // No injected link-click script: it calls IPC, which the chat view (chat_view.rs) lacks, so it
        // swallowed target="_blank" clicks there. on_new_window handles those; chat.ts handles the main webview.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(sessions::Cache::default())
        .manage(pty::Ptys::default())
        .manage(git::Watchers::default())
        .manage(chat_view::ChatOrigin::default())
        .setup(|app| {
            let (m, items) = menu(app.handle())?;
            app.set_menu(m)?;
            app.manage(items);
            #[cfg(target_os = "macos")]
            forward_cmd_keys(app.handle());
            let watcher = sessions::watch(app.handle())?;
            app.manage(watcher);
            let handle = app.handle().clone();
            app.manage(rpc::Rpc::new(move |ev, payload| {
                let _ = handle.emit(ev, payload);
            }));
            match web::Web::load(app.handle()) {
                Ok(w) => {
                    app.manage(w);
                    web::start(app.handle());
                }
                Err(e) => eprintln!("web access off: {e}"),
            }
            Ok(())
        })
        .on_menu_event(|app, ev| {
            if let Some((id, ..)) = TAB_ITEMS.iter().find(|(id, ..)| ev.id() == *id) {
                let _ = app.emit(id, ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            sessions::list_folders,
            sessions::open_folder,
            sessions::close_folder,
            sessions::reorder_folders,
            sessions::archive_session,
            rpc::rpc_spawn,
            rpc::rpc_send,
            rpc::rpc_kill,
            rpc::rpc_tabs,
            web::web_info,
            notify::notify,
            set_accelerator,
            summary::summary_get,
            summary::summary_refresh,
            git_branch,
            open_in_codium,
            read_text_file,
            list_md_files,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            git::git_status,
            git::git_log,
            git::git_branches,
            git::git_watch,
            chat_view::chat_view_show,
            chat_view::chat_view_bounds,
            chat_view::chat_view_hide,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                app.state::<rpc::Rpc>().shutdown();
                app.state::<pty::Ptys>().shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn git_branch_matches_git() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
        let out = std::process::Command::new("git").args(["-C", dir, "branch", "--show-current"]).output().unwrap();
        let want = String::from_utf8(out.stdout).unwrap().trim().to_string();
        assert_eq!(super::git_branch(dir.into()), (!want.is_empty()).then_some(want));
        assert_eq!(super::git_branch("/".into()), None);
    }
}
