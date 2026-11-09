// Web access: the same UI in a browser while the app runs. Serves the built UI, the browser-safe
// commands as `POST /api/<command>`, and pushes `rpc`, `rpc-exit`, `rpc-stderr`, `sessions-changed`
// over `/ws`. Binds 127.0.0.1 only; every API/socket call needs the bearer token, an Origin matching
// the Host, and a Host/X-Forwarded-Host that is loopback or listed in `web.json` `hosts` (e.g. a tunnel).
use axum::Router;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Listener, Manager};
use tokio::sync::broadcast;

const EVENTS: [&str; 4] = ["rpc", "rpc-exit", "rpc-stderr", "sessions-changed"];

#[derive(Serialize, Deserialize)]
struct Config {
    port: u16,
    token: String,
    // Extra accepted host names, e.g. a Tailscale Serve name.
    #[serde(default)]
    hosts: Vec<String>,
}

pub struct Web {
    port: u16,
    token: String,
    hosts: Vec<String>,
    error: Mutex<Option<String>>,
}

impl Web {
    // Loads `web.json`, creating it (port 8765, a fresh 256-bit token) on first run.
    pub fn load(app: &AppHandle) -> Result<Web, String> {
        let path = crate::sessions::app_dir(app).join("web.json");
        let cfg = match std::fs::read(&path) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("{}: {e}", path.display()))?,
            Err(_) => {
                let mut b = [0u8; 32];
                getrandom::fill(&mut b).map_err(|e| e.to_string())?;
                let cfg = Config { port: 8765, token: b.iter().map(|x| format!("{x:02x}")).collect(), hosts: vec![] };
                save(&path, &cfg)?;
                cfg
            }
        };
        Ok(Web { port: cfg.port, token: cfg.token, hosts: cfg.hosts, error: Mutex::new(None) })
    }
}

fn save(path: &std::path::Path, cfg: &Config) -> Result<(), String> {
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(cfg).unwrap()).map_err(|e| e.to_string())?;
    // The token is a credential: owner-only.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    tx: broadcast::Sender<String>,
}

/// Starts the server in the background; a bind failure shows in Settings → Web access.
pub fn start(app: &AppHandle) {
    let (tx, _) = broadcast::channel::<String>(4096);
    for ev in EVENTS {
        let tx = tx.clone();
        app.listen_any(ev, move |e| {
            if tx.receiver_count() > 0 {
                let _ = tx.send(format!(r#"{{"event":"{ev}","payload":{}}}"#, e.payload()));
            }
        });
    }
    let ctx = Ctx { app: app.clone(), tx };
    let router = Router::new()
        .route("/ws", get(ws))
        .route("/api/{cmd}", post(api))
        .fallback(get(asset))
        .with_state(ctx.clone());
    tauri::async_runtime::spawn(async move {
        let web = ctx.app.state::<Web>();
        let res = match tokio::net::TcpListener::bind(("127.0.0.1", web.port)).await {
            Ok(l) => axum::serve(l, router).await.map_err(|e| e.to_string()),
            Err(e) => Err(format!("Can't listen on 127.0.0.1:{}: {e}", web.port)),
        };
        if let Err(e) = res {
            eprintln!("web: {e}");
            *web.error.lock().unwrap() = Some(e);
        }
    });
}

// ---------- checks ----------

fn hdr<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name).and_then(|v| v.to_str().ok())
}

fn host_name(host: &str) -> String {
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(""),
        None => host.split(':').next().unwrap_or(""),
    };
    name.to_ascii_lowercase()
}

fn is_loopback(host: &str) -> bool {
    matches!(host_name(host).as_str(), "127.0.0.1" | "localhost" | "::1")
}

// Host the browser thinks it talks to (a tunnel may forward it).
fn public_host(h: &HeaderMap) -> Option<&str> {
    hdr(h, "x-forwarded-host").or_else(|| hdr(h, "host"))
}

// Host / X-Forwarded-Host must be loopback or in `hosts` (blocks DNS rebinding).
fn check_host(web: &Web, h: &HeaderMap) -> Result<(), StatusCode> {
    let ok = |v: Option<&str>| v.is_none_or(|v| is_loopback(v) || web.hosts.iter().any(|x| x.eq_ignore_ascii_case(&host_name(v))));
    if hdr(h, "host").is_some() && ok(hdr(h, "host")) && ok(hdr(h, "x-forwarded-host")) {
        Ok(())
    } else {
        Err(StatusCode::FORBIDDEN)
    }
}

fn eq_ct(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

// Host checks, Origin == Host, and the token.
fn check(web: &Web, h: &HeaderMap, token: Option<&str>) -> Result<(), StatusCode> {
    check_host(web, h)?;
    let origin = hdr(h, "origin").ok_or(StatusCode::FORBIDDEN)?;
    let origin = origin.split_once("://").map_or("", |(_, a)| a);
    if !public_host(h).is_some_and(|host| origin.eq_ignore_ascii_case(host)) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !token.is_some_and(|t| eq_ct(t, &web.token)) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(())
}

// ---------- handlers ----------

async fn asset(State(ctx): State<Ctx>, h: HeaderMap, uri: Uri) -> Response {
    if let Err(s) = check_host(&ctx.app.state::<Web>(), &h) {
        return s.into_response();
    }
    let path = uri.path();
    if path.split('/').any(|p| p == ".." || p.contains('\\')) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = if path == "/" { "/index.html" } else { path };
    match ctx.app.asset_resolver().get(path.into()) {
        Some(a) => (
            [
                (header::CONTENT_TYPE, a.mime_type),
                (header::CACHE_CONTROL, "no-cache".into()),
                (header::X_FRAME_OPTIONS, "DENY".into()),
            ],
            a.bytes,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn api(State(ctx): State<Ctx>, UrlPath(cmd): UrlPath<String>, h: HeaderMap, body: Bytes) -> Response {
    let token = hdr(&h, "authorization").and_then(|v| v.strip_prefix("Bearer "));
    if let Err(s) = check(&ctx.app.state::<Web>(), &h, token) {
        return s.into_response();
    }
    let args: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        }
    };
    match dispatch(&ctx.app, &cmd, &args).await {
        Ok(v) => axum::Json(v).into_response(),
        Err(e) => (StatusCode::UNPROCESSABLE_ENTITY, e).into_response(),
    }
}

fn arg<T: DeserializeOwned>(a: &Value, k: &str) -> Result<T, String> {
    serde_json::from_value(a.get(k).cloned().unwrap_or(Value::Null)).map_err(|e| format!("{k}: {e}"))
}

fn val<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

// The browser-safe commands (no notify, set_accelerator, or web settings).
async fn dispatch(app: &AppHandle, cmd: &str, a: &Value) -> Result<Value, String> {
    use crate::{rpc, sessions, summary};
    let app = app.clone();
    match cmd {
        "list_folders" => val(sessions::list_folders(app).await?),
        "open_folder" => val(sessions::open_folder(app, arg(a, "path")?)?),
        "close_folder" => val(sessions::close_folder(app, arg(a, "path")?)?),
        "star_folder" => val(sessions::star_folder(app, arg(a, "path")?, arg(a, "starred")?)?),
        "reorder_starred" => val(sessions::reorder_starred(app, arg(a, "paths")?)?),
        "archive_session" => val(sessions::archive_session(app, arg(a, "id")?, arg(a, "archived")?)?),
        "rpc_spawn" => val(rpc::rpc_spawn(app.clone(), app.state(), arg(a, "cwd")?, arg(a, "session")?).await?),
        "rpc_send" => rpc::rpc_send(app.state(), arg(a, "tab")?, arg(a, "cmd")?).await,
        "rpc_kill" => {
            rpc::rpc_kill(app.state(), arg(a, "tab")?);
            Ok(Value::Null)
        }
        "rpc_tabs" => val(rpc::rpc_tabs(app.state())),
        "summary_get" => val(summary::summary_get(app, arg(a, "file")?, arg(a, "long")?)),
        "summary_refresh" => val(summary::summary_refresh(app, arg(a, "file")?, arg(a, "long")?).await?),
        "git_branch" => {
            val(crate::git_branch(arg(a, "cwd")?))
        }
        _ => Err(format!("unknown command {cmd}")),
    }
}

async fn ws(State(ctx): State<Ctx>, h: HeaderMap, Query(q): Query<HashMap<String, String>>, up: WebSocketUpgrade) -> Response {
    if let Err(s) = check(&ctx.app.state::<Web>(), &h, q.get("token").map(String::as_str)) {
        return s.into_response();
    }
    let rx = ctx.tx.subscribe();
    up.on_upgrade(move |sock| pump(sock, rx))
}

// Forwards events until either side closes. A lagging client is dropped; it reconnects and reloads.
async fn pump(mut sock: WebSocket, mut rx: broadcast::Receiver<String>) {
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                Ok(text) => if sock.send(Message::Text(text.into())).await.is_err() { break },
                Err(_) => break,
            },
            m = sock.recv() => match m {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
}

// ---------- desktop-only commands ----------

#[derive(Serialize)]
pub struct Info {
    url: String,
    token: String,
    error: Option<String>,
}

#[tauri::command]
pub fn web_info(web: tauri::State<Web>) -> Info {
    Info {
        // Prefer the first extra host (e.g. Tailscale Serve, HTTPS) over loopback.
        url: match web.hosts.first() {
            Some(h) => format!("https://{h}/#token={}", web.token),
            None => format!("http://127.0.0.1:{}/#token={}", web.port, web.token),
        },
        token: web.token.clone(),
        error: web.error.lock().unwrap().clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn web() -> Web {
        Web { port: 0, token: "abc".into(), hosts: vec!["cave.tailaea63c.ts.net".into()], error: Mutex::new(None) }
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn checks() {
        let local = [("host", "127.0.0.1:8765"), ("origin", "http://127.0.0.1:8765")];
        assert_eq!(check(&web(), &headers(&local), Some("abc")), Ok(()));
        assert_eq!(check(&web(), &headers(&local), Some("abd")), Err(StatusCode::UNAUTHORIZED));
        assert_eq!(check(&web(), &headers(&local), None), Err(StatusCode::UNAUTHORIZED));
        let other_origin = [("host", "127.0.0.1:8765"), ("origin", "http://evil.com")];
        assert_eq!(check(&web(), &headers(&other_origin), Some("abc")), Err(StatusCode::FORBIDDEN));
        let no_origin = [("host", "localhost:8765")];
        assert_eq!(check(&web(), &headers(&no_origin), Some("abc")), Err(StatusCode::FORBIDDEN));
        let rebind = [("host", "evil.com:8765"), ("origin", "http://evil.com:8765")];
        assert_eq!(check(&web(), &headers(&rebind), Some("abc")), Err(StatusCode::FORBIDDEN));
        let tunnel = [("host", "127.0.0.1:8765"), ("x-forwarded-host", "mac.ts.net"), ("origin", "https://mac.ts.net")];
        assert_eq!(check(&web(), &headers(&tunnel), Some("abc")), Err(StatusCode::FORBIDDEN));
        let listed = [("host", "127.0.0.1:8765"), ("x-forwarded-host", "Cave.tailaea63c.ts.net"), ("origin", "https://cave.tailaea63c.ts.net")];
        assert_eq!(check(&web(), &headers(&listed), Some("abc")), Ok(()));
        let listed_host = [("host", "cave.tailaea63c.ts.net:443"), ("origin", "https://cave.tailaea63c.ts.net:443")];
        assert_eq!(check(&web(), &headers(&listed_host), Some("abc")), Ok(()));
        assert!(is_loopback("[::1]:8765") && is_loopback("LOCALHOST") && !is_loopback("127.0.0.2"));
    }
}
