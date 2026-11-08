mod sessions;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(sessions::Cache::default())
        .setup(|app| {
            let watcher = sessions::watch(app.handle())?;
            app.manage(watcher);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sessions::list_folders,
            sessions::open_folder,
            sessions::close_folder,
            sessions::star_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
