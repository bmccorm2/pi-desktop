mod rpc;
mod sessions;

use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(sessions::Cache::default())
        .setup(|app| {
            let watcher = sessions::watch(app.handle())?;
            app.manage(watcher);
            let handle = app.handle().clone();
            app.manage(rpc::Rpc::new(move |ev, payload| {
                let _ = handle.emit(ev, payload);
            }));
            Ok(())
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
