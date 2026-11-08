mod notify;
mod rpc;
mod sessions;
mod summary;

use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{Emitter, Manager};

// Menu items whose id is emitted as a frontend event.
const TAB_ITEMS: [(&str, &str, &str); 3] = [
    ("new-thread", "New Thread", "CmdOrCtrl+N"),
    ("close-tab", "Close Tab", "CmdOrCtrl+W"),
    ("archive-thread", "Archive Thread", "CmdOrCtrl+Shift+X"),
];

// Handles to the TAB_ITEMS menu items, so the frontend can rebind their shortcuts.
struct TabMenu(Vec<MenuItem<tauri::Wry>>);

/// Sets (or clears) a TAB_ITEMS shortcut; `accel` is like "Cmd+Shift+KeyX" (unparsable = none).
#[tauri::command]
fn set_accelerator(menu: tauri::State<TabMenu>, id: String, accel: Option<String>) -> Result<(), String> {
    let item = menu.0.iter().find(|i| i.id() == id.as_str()).ok_or("unknown menu item")?;
    item.set_accelerator(accel).map_err(|e| e.to_string())
}

// Default menu, but Cmd+W closes the active tab instead of the (only) window.
fn menu(app: &tauri::AppHandle) -> tauri::Result<(Menu<tauri::Wry>, TabMenu)> {
    let menu = Menu::default(app)?;
    let mut items = Vec::new();
    let close_window = PredefinedMenuItem::close_window(app, None)?.text()?;
    for kind in menu.items()? {
        let MenuItemKind::Submenu(sub) = kind else { continue };
        for item in sub.items()? {
            if let MenuItemKind::Predefined(p) = &item
                && p.text()? == close_window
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

// Current git branch of `cwd` for the chat footer; None outside a repo or on a detached HEAD.
#[tauri::command(async)]
fn git_branch(cwd: String) -> Option<String> {
    let out = std::process::Command::new("git")
        .args(["-C", &cwd, "branch", "--show-current"])
        .output()
        .ok()?;
    let b = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !b.is_empty()).then_some(b)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(sessions::Cache::default())
        .setup(|app| {
            let (m, items) = menu(app.handle())?;
            app.set_menu(m)?;
            app.manage(items);
            let watcher = sessions::watch(app.handle())?;
            app.manage(watcher);
            let handle = app.handle().clone();
            app.manage(rpc::Rpc::new(move |ev, payload| {
                let _ = handle.emit(ev, payload);
            }));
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
            sessions::star_folder,
            sessions::reorder_starred,
            sessions::archive_session,
            rpc::rpc_spawn,
            rpc::rpc_send,
            rpc::rpc_kill,
            notify::notify,
            set_accelerator,
            summary::summary_get,
            summary::summary_refresh,
            git_branch,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                app.state::<rpc::Rpc>().shutdown();
            }
        });
}
