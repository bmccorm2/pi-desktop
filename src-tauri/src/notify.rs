// Native notifications (macOS). Clicking one focuses the window and emits `notification-click {tab}`.
use tauri::{AppHandle, Emitter, Manager};

#[tauri::command]
pub fn notify(app: AppHandle, tab: u64, title: String, body: String, sound: bool) {
    #[cfg(target_os = "macos")]
    std::thread::spawn(move || {
        use mac_notification_sys::{Notification, NotificationResponse, set_application};
        // Set lazily: it swizzles the main bundle id process-wide. Unbundled dev builds borrow Terminal's.
        let id = if tauri::is_dev() { "com.apple.Terminal".into() } else { app.config().identifier.clone() };
        let _ = set_application(&id); // errors after the first call
        // Blocks until the notification is clicked or dismissed.
        let mut n = Notification::new();
        n.title(&title).message(&body).wait_for_click(true);
        if sound {
            n.default_sound();
        }
        match n.send() {
            Ok(NotificationResponse::Click | NotificationResponse::ActionButton(_)) => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
                let _ = app.emit("notification-click", tab);
            }
            Ok(_) => {}
            Err(e) => eprintln!("notify: {e}"),
        }
    });
    #[cfg(not(target_os = "macos"))]
    let _ = (app, tab, title, body, sound);
}
