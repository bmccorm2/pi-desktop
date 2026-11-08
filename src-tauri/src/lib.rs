mod rpc;
mod sessions;

use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{Emitter, Manager};

// Default menu, but Cmd+W closes the active tab instead of the (only) window.
fn menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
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
            sub.prepend(&MenuItem::with_id(app, "close-tab", "Close Tab", true, Some("CmdOrCtrl+W"))?)?;
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(sessions::Cache::default())
        .setup(|app| {
            app.set_menu(menu(app.handle())?)?;
            let watcher = sessions::watch(app.handle())?;
            app.manage(watcher);
            let handle = app.handle().clone();
            app.manage(rpc::Rpc::new(move |ev, payload| {
                let _ = handle.emit(ev, payload);
            }));
            Ok(())
        })
        .on_menu_event(|app, ev| {
            if ev.id() == "close-tab" {
                let _ = app.emit("close-tab", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            sessions::list_folders,
            sessions::open_folder,
            sessions::close_folder,
            sessions::star_folder,
            sessions::archive_session,
            rpc::rpc_spawn,
            rpc::rpc_send,
            rpc::rpc_kill,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                app.state::<rpc::Rpc>().shutdown();
            }
        });
}
