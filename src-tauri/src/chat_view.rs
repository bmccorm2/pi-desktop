// Chat mode: chat-app (a remote web app) in a native child webview (label `chat`) laid over #main.
// Not an iframe: Cloudflare Access refuses framing and its cookie would be third-party.
// The page gets no Tauri IPC: no capability lists a remote URL, so every invoke is rejected.
use std::sync::Mutex;
use tauri::webview::{Color, NewWindowResponse, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};
use tauri_plugin_opener::OpenerExt;

const LABEL: &str = "chat";

// The chat URL from Settings; navigation inside the view is limited to its origin (plus Access login).
#[derive(Default)]
pub struct ChatOrigin(Mutex<Option<Url>>);

fn allowed(home: Option<&Url>, url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => {
            home.is_some_and(|h| h.origin() == url.origin())
                || url.host_str().is_some_and(|h| h.ends_with(".cloudflareaccess.com"))
        }
        // about:blank, data:, blob: frames stay in the view; nothing to open elsewhere.
        _ => true,
    }
}

fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto")
        && let Err(e) = app.opener().open_url(url.as_str(), None::<&str>)
    {
        eprintln!("open {url}: {e}");
    }
}

fn parse(url: &str) -> Result<Url, String> {
    let u = Url::parse(url).map_err(|e| format!("{url}: {e}"))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err(format!("not an http(s) URL: {url}"));
    }
    Ok(u)
}

// Async: add_child waits on the main thread, so a sync (main-thread) command would deadlock.
#[tauri::command]
pub async fn chat_view_show(app: AppHandle, url: String, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let url = parse(&url)?;
    let prev = app.state::<ChatOrigin>().0.lock().unwrap().replace(url.clone());
    let (pos, size) = (LogicalPosition::new(x, y), LogicalSize::new(width, height));
    let err = |e: tauri::Error| e.to_string();
    let view = match app.get_webview(LABEL) {
        Some(v) => {
            // Only when the setting changed: the view may be on the Access login (another origin) mid-sign-in.
            if prev.is_none_or(|p| p.origin() != url.origin()) {
                v.navigate(url).map_err(err)?;
            }
            v.set_position(pos).map_err(err)?;
            v.set_size(size).map_err(err)?;
            v.show().map_err(err)?;
            v
        }
        None => {
            let window = app.get_window("main").ok_or("no main window")?;
            let (nav, popup) = (app.clone(), app.clone());
            let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(url))
                .background_color(Color(0x16, 0x18, 0x1d, 0xff))
                .on_navigation(move |u| {
                    let ok = allowed(nav.state::<ChatOrigin>().0.lock().unwrap().as_ref(), u);
                    if !ok {
                        open_external(&nav, u);
                    }
                    ok
                })
                .on_new_window(move |u, _| {
                    open_external(&popup, &u);
                    NewWindowResponse::Deny
                });
            window.add_child(builder, pos, size).map_err(err)?
        }
    };
    view.set_focus().map_err(err)
}

#[tauri::command]
pub async fn chat_view_bounds(app: AppHandle, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let Some(v) = app.get_webview(LABEL) else { return Ok(()) };
    v.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    v.set_size(LogicalSize::new(width, height)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn chat_view_hide(app: AppHandle) -> Result<(), String> {
    if let Some(v) = app.get_webview(LABEL) {
        v.hide().map_err(|e| e.to_string())?;
    }
    if let Some(main) = app.get_webview("main") {
        main.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_rule() {
        let home = Url::parse("https://chat1.mccormick.sh").unwrap();
        let ok = |u: &str| allowed(Some(&home), &Url::parse(u).unwrap());
        assert!(ok("https://chat1.mccormick.sh/c/123?x=1"));
        assert!(ok("https://team.cloudflareaccess.com/cdn-cgi/access/login"));
        assert!(ok("about:blank"));
        assert!(!ok("http://chat1.mccormick.sh/")); // other scheme = other origin
        assert!(!ok("https://chat1.mccormick.sh:8443/"));
        assert!(!ok("https://example.com/"));
        assert!(!ok("https://evilcloudflareaccess.com/"));
        assert!(!allowed(None, &Url::parse("https://chat1.mccormick.sh").unwrap()));
    }
}
