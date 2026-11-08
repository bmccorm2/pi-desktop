// Session reader, folder discovery, recent lists, and the sessions-dir watcher.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const RECENT: usize = 5;
const ARCHIVED: usize = 10;

// Shared with the earlier Swift app so starred/opened/archived carry over.
pub fn app_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .data_dir()
        .expect("no data dir")
        .join("pi-desktop")
}

pub fn chat_dir(app: &AppHandle) -> String {
    normalize(&app_dir(app).join("chat").to_string_lossy())
}

pub fn sessions_root() -> PathBuf {
    let agent = std::env::var("PI_CODING_AGENT_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(|s| expand_home(&s))
        .unwrap_or_else(|| expand_home("~/.pi/agent"));
    agent.join("sessions")
}

fn expand_home(p: &str) -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    match p.strip_prefix("~") {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => {
            PathBuf::from(format!("{home}{rest}"))
        }
        _ => PathBuf::from(p),
    }
}

// pi's default per-cwd session dir name: `--<path with / \ : as ->--`.
// shortcut: ignores `sessionDir` / PI_CODING_AGENT_SESSION_DIR overrides.
fn session_dir_for(cwd: &str) -> PathBuf {
    let enc: String = cwd
        .trim_start_matches(['/', '\\'])
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':') {
                '-'
            } else {
                c
            }
        })
        .collect();
    sessions_root().join(format!("--{enc}--"))
}

fn normalize(p: &str) -> String {
    let t = p.trim_end_matches('/');
    if t.is_empty() { "/".into() } else { t.into() }
}

// ---------- config ----------

#[derive(Default, Serialize, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub pinned: Vec<String>,
    #[serde(default)]
    pub open: Vec<String>,
    #[serde(default)]
    pub archived: Vec<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

fn config_path(dir: &Path) -> PathBuf {
    dir.join("config.json")
}

pub fn load_config(dir: &Path) -> Result<Config, String> {
    let path = config_path(dir);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e.to_string()),
    }
}

// Re-reads from disk each time so edits by other writers aren't clobbered.
fn update_config(app: &AppHandle, f: impl FnOnce(&mut Config)) -> Result<(), String> {
    let dir = app_dir(app);
    let mut c = load_config(&dir)?;
    f(&mut c);
    let mut seen = HashSet::new();
    c.pinned = c
        .pinned
        .iter()
        .map(|p| normalize(p))
        .filter(|p| seen.insert(p.clone()))
        .collect();
    c.open = c
        .open
        .iter()
        .map(|p| normalize(p))
        .filter(|p| seen.insert(p.clone()))
        .collect();
    let path = config_path(&dir);
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&c).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

// ---------- session files ----------

#[derive(Clone, Serialize)]
pub struct Session {
    pub id: String,
    pub file: String,
    pub cwd: String,
    pub title: String,
    pub modified: u64, // ms since epoch
    #[serde(skip)]
    named: bool, // title is an explicit session name (beats the AI summary)
}

// Splits on LF only (U+2028 safe). Only lines that can matter get JSON-parsed.
fn parse(file: &Path, modified: u64) -> Option<Session> {
    let mut r = BufReader::new(fs::File::open(file).ok()?);
    let mut line = Vec::new();
    let mut header: Option<(String, String)> = None;
    let mut prompt: Option<String> = None;
    let mut name: Option<String> = None;
    loop {
        line.clear();
        if r.read_until(b'\n', &mut line).ok()? == 0 || line.last() != Some(&b'\n') {
            break; // EOF, or an unterminated final record still being written
        }
        if header.is_none() {
            let v: Value = serde_json::from_slice(&line).ok()?;
            if v["type"] != "session" {
                return None;
            }
            let id = v["id"].as_str().filter(|s| !s.is_empty())?;
            let cwd = v["cwd"].as_str().filter(|s| s.starts_with('/'))?;
            header = Some((id.into(), normalize(cwd)));
            continue;
        }
        let s = String::from_utf8_lossy(&line);
        if s.starts_with(r#"{"type":"session_info""#) {
            if let Ok(v) = serde_json::from_str::<Value>(&s) {
                name = v["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(Into::into);
            }
        } else if prompt.is_none()
            && s.starts_with(r#"{"type":"message""#)
            && s.contains(r#""role":"user""#)
            && let Ok(v) = serde_json::from_str::<Value>(&s)
        {
            let m = &v["message"];
            if m["role"] == "user" {
                let text = match &m["content"] {
                    Value::String(t) => t.clone(),
                    Value::Array(parts) => parts
                        .iter()
                        .find(|p| p["type"] == "text")
                        .and_then(|p| p["text"].as_str())
                        .unwrap_or("")
                        .into(),
                    _ => String::new(),
                };
                let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
                prompt = Some(flat.chars().take(200).collect());
            }
        }
    }
    let (id, cwd) = header?;
    let named = name.is_some();
    let title = name
        .or(prompt.filter(|p| !p.is_empty()))
        .unwrap_or_else(|| "(untitled)".into());
    Some(Session {
        id,
        file: file.to_string_lossy().into(),
        cwd,
        title,
        modified,
        named,
    })
}

// file -> (mtime ms, size, parsed)
type CacheMap = HashMap<PathBuf, (u64, u64, Option<Session>)>;

#[derive(Default)]
pub struct Cache(Mutex<CacheMap>);

fn sessions_in(dir: &Path, cache: &mut CacheMap, seen: &mut HashSet<PathBuf>) -> Vec<Session> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let mut out = vec![];
    for e in entries.flatten() {
        let path = e.path();
        if path.extension().is_none_or(|x| x != "jsonl") {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        if !md.is_file() {
            continue;
        }
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        let size = md.len();
        seen.insert(path.clone());
        let meta = match cache.get(&path) {
            Some((m, s, meta)) if *m == mtime && *s == size => meta.clone(),
            _ => {
                let meta = parse(&path, mtime);
                cache.insert(path, (mtime, size, meta.clone()));
                meta
            }
        };
        out.extend(meta);
    }
    out
}

#[derive(Serialize)]
pub struct SessionList {
    recent: Vec<Session>,
    archived: Vec<Session>,
}

#[derive(Serialize)]
pub struct Folder {
    path: String,
    starred: bool,
    #[serde(flatten)]
    sessions: SessionList,
}

#[derive(Serialize)]
pub struct Snapshot {
    folders: Vec<Folder>,
    chats: SessionList,
    chat_dir: String,
}

fn list(
    cwd: &str,
    archived: &HashSet<&str>,
    summaries: &crate::summary::Cache,
    cache: &mut CacheMap,
    seen: &mut HashSet<PathBuf>,
) -> SessionList {
    let mut all: Vec<Session> = sessions_in(&session_dir_for(cwd), cache, seen)
        .into_iter()
        .filter(|s| s.cwd == cwd)
        .collect();
    for s in all.iter_mut().filter(|s| !s.named) {
        if let Some((_, t)) = summaries.get(&s.file) {
            s.title = t.clone();
        }
    }
    all.sort_by(|a, b| {
        b.modified
            .cmp(&a.modified)
            .then_with(|| a.file.cmp(&b.file))
    });
    let (arch, live): (Vec<_>, Vec<_>) = all
        .into_iter()
        .partition(|s| archived.contains(s.id.as_str()));
    SessionList {
        recent: live.into_iter().take(RECENT).collect(),
        archived: arch.into_iter().take(ARCHIVED).collect(),
    }
}

fn snapshot(dir: &Path, cache: &Cache) -> Result<Snapshot, String> {
    let cfg = load_config(dir)?;
    let archived: HashSet<&str> = cfg.archived.iter().map(String::as_str).collect();
    let summaries = crate::summary::load_in(dir);
    let mut cache = cache.0.lock().unwrap();
    let mut seen = HashSet::new();
    let pinned: HashSet<String> = cfg.pinned.iter().map(|p| normalize(p)).collect();
    let mut paths: Vec<String> = cfg
        .pinned
        .iter()
        .chain(&cfg.open)
        .map(|p| normalize(p))
        .collect();
    let mut dedup = HashSet::new();
    paths.retain(|p| dedup.insert(p.clone()));
    let folders = paths
        .into_iter()
        .map(|path| Folder {
            starred: pinned.contains(&path),
            sessions: list(&path, &archived, &summaries, &mut cache, &mut seen),
            path,
        })
        .collect();
    let chat_dir = normalize(&dir.join("chat").to_string_lossy());
    let chats = list(&chat_dir, &archived, &summaries, &mut cache, &mut seen);
    cache.retain(|k, _| seen.contains(k));
    Ok(Snapshot {
        folders,
        chats,
        chat_dir,
    })
}

// ---------- commands ----------

#[tauri::command]
pub async fn list_folders(app: AppHandle) -> Result<Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot(&app_dir(&app), &app.state::<Cache>()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn open_folder(app: AppHandle, path: String) -> Result<(), String> {
    let path = normalize(&path);
    update_config(&app, |c| {
        if !c.pinned.contains(&path) && !c.open.contains(&path) {
            c.open.push(path);
        }
    })
}

#[tauri::command]
pub fn close_folder(app: AppHandle, path: String) -> Result<(), String> {
    let path = normalize(&path);
    update_config(&app, |c| c.open.retain(|p| *p != path))
}

#[tauri::command]
pub fn star_folder(app: AppHandle, path: String, starred: bool) -> Result<(), String> {
    let path = normalize(&path);
    update_config(&app, |c| {
        c.pinned.retain(|p| *p != path);
        c.open.retain(|p| *p != path);
        if starred {
            c.pinned.push(path)
        } else {
            c.open.push(path)
        }
    })
}

// Sets the starred folders' order; unknown paths are ignored, missing ones keep their place at the end.
#[tauri::command]
pub fn reorder_starred(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    update_config(&app, |c| {
        let old: Vec<String> = c.pinned.iter().map(|p| normalize(p)).collect();
        let mut next: Vec<String> = paths.iter().map(|p| normalize(p)).filter(|p| old.contains(p)).collect();
        let rest: Vec<String> = old.into_iter().filter(|p| !next.contains(p)).collect();
        next.extend(rest);
        c.pinned = next;
    })
}

// Hides a session from its recent list (the file is untouched), or restores it.
#[tauri::command]
pub fn archive_session(app: AppHandle, id: String, archived: bool) -> Result<(), String> {
    update_config(&app, |c| {
        c.archived.retain(|a| *a != id);
        if archived {
            c.archived.push(id)
        }
    })
}

// ---------- watcher ----------

pub struct Watcher(#[allow(dead_code)] notify::RecommendedWatcher);

// Emits a debounced `sessions-changed` when any session file changes.
pub fn watch(app: &AppHandle) -> notify::Result<Watcher> {
    use notify::Watcher as _;
    let root = sessions_root();
    let _ = fs::create_dir_all(&root);
    let (tx, rx) = std::sync::mpsc::channel();
    let mut w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res
            && ev
                .paths
                .iter()
                .any(|p| p.extension().is_some_and(|x| x == "jsonl"))
        {
            let _ = tx.send(());
        }
    })?;
    w.watch(&root, notify::RecursiveMode::Recursive)?;
    let app = app.clone();
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            std::thread::sleep(Duration::from_millis(300));
            while rx.try_recv().is_ok() {}
            let _ = app.emit("sessions-changed", ());
        }
    });
    Ok(Watcher(w))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_title_and_skips_partial_line() {
        let f = std::env::temp_dir().join("pi-desktop-parse-test.jsonl");
        fs::write(&f, concat!(
            r#"{"type":"session","id":"abc","cwd":"/tmp/x/"}"#, "\n",
            r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":"  hello\n world \u2028"}]}}"#, "\n",
            r#"{"type":"message","message":{"role":"user","content":"second"}}"#, "\n",
        )).unwrap();
        let s = parse(&f, 1).unwrap();
        assert_eq!(
            (s.id.as_str(), s.cwd.as_str(), s.title.as_str()),
            ("abc", "/tmp/x", "hello world")
        );

        let mut more = fs::read_to_string(&f).unwrap();
        more.push_str(r#"{"type":"session_info","name":"Renamed"}"#);
        fs::write(&f, &more).unwrap();
        assert_eq!(parse(&f, 1).unwrap().title, "hello world"); // unterminated: ignored
        more.push('\n');
        fs::write(&f, &more).unwrap();
        assert_eq!(parse(&f, 1).unwrap().title, "Renamed");
        let _ = fs::remove_file(&f);
        assert_eq!(
            session_dir_for("/Users/bryan/.pi/agent")
                .file_name()
                .unwrap(),
            "--Users-bryan-.pi-agent--"
        );
    }

    #[test]
    #[ignore] // reads the real ~/Library/Application Support/pi-desktop
    fn real_snapshot() {
        let dir = expand_home("~/Library/Application Support/pi-desktop");
        let t = std::time::Instant::now();
        let snap = snapshot(&dir, &Cache::default()).unwrap();
        println!("{:?}", t.elapsed());
        println!("{}", serde_json::to_string_pretty(&snap).unwrap());
    }
}
