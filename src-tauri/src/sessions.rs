// Session reader, folder discovery, recent lists, and the sessions-dir watcher.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const RECENT: usize = 5;
const ARCHIVED: usize = 10;

// Shared with the earlier Swift app so opened/archived folders carry over.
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
    // Legacy starred folders; merged into `open` on load and never written back.
    #[serde(default, skip_serializing)]
    pinned: Vec<String>,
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
        Ok(bytes) => {
            let mut c: Config = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
            let open = std::mem::take(&mut c.open);
            c.open = std::mem::take(&mut c.pinned);
            c.open.extend(open);
            Ok(c)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e.to_string()),
    }
}

fn dedup_open(c: &mut Config) {
    let mut seen = HashSet::new();
    c.open = c.open.iter().map(|p| normalize(p)).filter(|p| seen.insert(p.clone())).collect();
}

// Re-reads from disk each time so edits by other writers aren't clobbered.
fn update_config(app: &AppHandle, f: impl FnOnce(&mut Config)) -> Result<(), String> {
    static LOCK: Mutex<()> = Mutex::new(()); // desktop and web commands can race
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = app_dir(app);
    let mut c = load_config(&dir)?;
    f(&mut c);
    dedup_open(&mut c);
    let path = config_path(&dir);
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&c).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    let _ = app.emit("sessions-changed", ()); // other windows (web access) refresh too
    Ok(())
}

// ---------- session files ----------

#[derive(Clone, Serialize)]
pub struct Session {
    pub id: String,
    pub file: String,
    pub cwd: String,
    pub title: String,
    pub modified: u64, // ms since epoch
    named: bool,       // title is an explicit session name (beats the AI summary)
}

/// A user message record (`summary.rs` counts with this too, so the counts agree).
pub fn user_message(line: &[u8]) -> Option<Value> {
    // Cheap filter before parsing: tool results can be huge.
    if !line.windows(13).any(|w| w == br#""role":"user""#) {
        return None;
    }
    let v: Value = serde_json::from_slice(line).ok()?;
    (v["type"] == "message" && v["message"]["role"] == "user").then_some(v)
}

// Parse state of one file; appended bytes continue from `offset`.
#[derive(Default)]
struct Parsed {
    offset: u64, // bytes of complete lines consumed
    bad: bool,   // not a session file
    header: Option<(String, String)>,
    prompt: Option<String>,
    name: Option<String>,
    users: usize,
}

// Splits on LF only (U+2028 safe). Only lines that can matter get JSON-parsed.
fn parse_more(file: &Path, p: &mut Parsed) {
    let Ok(mut f) = fs::File::open(file) else { return };
    if f.seek(SeekFrom::Start(p.offset)).is_err() {
        return;
    }
    let mut r = BufReader::new(f);
    let mut line = Vec::new();
    loop {
        line.clear();
        match r.read_until(b'\n', &mut line) {
            Ok(n) if n > 0 && line.last() == Some(&b'\n') => p.offset += n as u64,
            _ => break, // EOF, error, or an unterminated final record still being written
        }
        if p.header.is_none() {
            let v: Value = serde_json::from_slice(&line).unwrap_or_default();
            let id = v["id"].as_str().filter(|s| !s.is_empty());
            let cwd = v["cwd"].as_str().filter(|s| s.starts_with('/'));
            match (v["type"] == "session", id, cwd) {
                (true, Some(id), Some(cwd)) => p.header = Some((id.into(), normalize(cwd))),
                _ => p.bad = true,
            }
            if p.bad {
                return;
            }
            continue;
        }
        if line.starts_with(br#"{"type":"session_info""#) {
            if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                p.name = v["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(Into::into);
            }
        } else if let Some(v) = user_message(&line) {
            p.users += 1;
            if p.prompt.is_none() {
                let text = match &v["message"]["content"] {
                    Value::String(t) => t.as_str(),
                    Value::Array(parts) => parts
                        .iter()
                        .find(|p| p["type"] == "text")
                        .and_then(|p| p["text"].as_str())
                        .unwrap_or(""),
                    _ => "",
                };
                let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
                p.prompt = Some(flat.chars().take(200).collect());
            }
        }
    }
}

impl Parsed {
    fn session(&self, file: &Path, modified: u64) -> Option<Session> {
        let (id, cwd) = self.header.clone()?;
        let title = self
            .name
            .clone()
            .or(self.prompt.clone().filter(|p| !p.is_empty()))
            .unwrap_or_else(|| "(untitled)".into());
        Some(Session {
            id,
            file: file.to_string_lossy().into(),
            cwd,
            title,
            modified,
            named: self.name.is_some(),
        })
    }
}

// file -> (mtime ms, size, parse state)
type CacheMap = HashMap<PathBuf, (u64, u64, Parsed)>;

#[derive(Default)]
pub struct Cache(Mutex<CacheMap>);

// Brings `path`'s entry up to date, reading only appended bytes.
// shortcut: assumes pi only appends; a rewrite is caught only if the file shrank.
fn parsed<'a>(cache: &'a mut CacheMap, path: &Path, mtime: u64, size: u64) -> &'a Parsed {
    let e = cache.entry(path.into()).or_default();
    if (e.0, e.1) != (mtime, size) {
        if size < e.2.offset {
            e.2 = Parsed::default();
        }
        if !e.2.bad {
            parse_more(path, &mut e.2);
        }
        (e.0, e.1) = (mtime, size);
    }
    &e.2
}

fn mtime_ms(md: &fs::Metadata) -> u64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

/// User message count of a session file (0 if unreadable), from the parse cache.
pub fn user_count(app: &AppHandle, file: &str) -> usize {
    let path = Path::new(file);
    let Ok(md) = fs::metadata(path) else { return 0 };
    let cache = app.state::<Cache>();
    let mut c = cache.0.lock().unwrap();
    parsed(&mut c, path, mtime_ms(&md), md.len()).users
}

// Parsed files stay in memory; small ones (config, summaries) reload only when their mtime/size change.
type Stamp = Option<(Option<SystemTime>, u64)>;
pub struct FileCache<T>(Mutex<Vec<(PathBuf, Stamp, Arc<T>)>>);

impl<T> FileCache<T> {
    pub const fn new() -> Self {
        FileCache(Mutex::new(Vec::new()))
    }

    pub fn get(&self, path: &Path, load: impl FnOnce() -> Result<T, String>) -> Result<Arc<T>, String> {
        let stamp = fs::metadata(path).ok().map(|m| (m.modified().ok(), m.len()));
        let mut v = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, s, t)) = v.iter().find(|e| e.0 == path)
            && *s == stamp
        {
            return Ok(t.clone());
        }
        let t = Arc::new(load()?);
        v.retain(|e| e.0 != path);
        v.push((path.into(), stamp, t.clone()));
        Ok(t)
    }
}

#[derive(Serialize)]
pub struct SessionList {
    recent: Vec<Session>,
    archived: Vec<Session>,
}

#[derive(Serialize)]
pub struct Folder {
    path: String,
    #[serde(flatten)]
    sessions: SessionList,
}

#[derive(Serialize)]
pub struct Snapshot {
    folders: Vec<Folder>,
    chats: SessionList,
    chat_dir: String,
}

// Parses newest-first and stops once both lists are full, so old history isn't read.
fn list(
    cwd: &str,
    archived: &HashSet<&str>,
    summaries: &crate::summary::Cache,
    cache: &mut CacheMap,
    seen: &mut HashSet<PathBuf>,
) -> SessionList {
    let mut files: Vec<(u64, u64, PathBuf)> = fs::read_dir(session_dir_for(cwd))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if path.extension().is_none_or(|x| x != "jsonl") {
                return None;
            }
            let md = e.metadata().ok().filter(|m| m.is_file())?;
            Some((mtime_ms(&md), md.len(), path))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.2.cmp(&b.2)));
    let (mut recent, mut arch) = (vec![], vec![]);
    for (mtime, size, path) in files {
        seen.insert(path.clone());
        if recent.len() >= RECENT && arch.len() >= ARCHIVED {
            continue; // still marked seen so its cache entry survives
        }
        let Some(mut s) = parsed(cache, &path, mtime, size).session(&path, mtime) else { continue };
        if s.cwd != cwd {
            continue;
        }
        if !s.named
            && let Some((_, t)) = summaries.get(&s.file)
        {
            s.title = t.clone();
        }
        let (list, max) = if archived.contains(s.id.as_str()) { (&mut arch, ARCHIVED) } else { (&mut recent, RECENT) };
        if list.len() < max {
            list.push(s);
        }
    }
    SessionList { recent, archived: arch }
}

fn snapshot(dir: &Path, cache: &Cache) -> Result<Snapshot, String> {
    static CONFIG: FileCache<Config> = FileCache::new();
    let cfg = CONFIG.get(&config_path(dir), || load_config(dir))?;
    let archived: HashSet<&str> = cfg.archived.iter().map(String::as_str).collect();
    let summaries = crate::summary::load_in(dir);
    let mut cache = cache.0.lock().unwrap();
    let mut seen = HashSet::new();
    let mut paths: Vec<String> = cfg.open.iter().map(|p| normalize(p)).collect();
    let mut dedup = HashSet::new();
    paths.retain(|p| dedup.insert(p.clone()));
    let folders = paths
        .into_iter()
        .map(|path| Folder {
            sessions: list(&path, &archived, &summaries, &mut cache, &mut seen),
            path,
        })
        .collect();
    let chat_dir = normalize(&dir.join("chat").to_string_lossy());
    let chats = list(&chat_dir, &archived, &summaries, &mut cache, &mut seen);
    cache.retain(|k, _| seen.contains(k));
    // The watcher only reacts to these dirs.
    let dirs = cfg.open.iter().map(String::as_str).chain([chat_dir.as_str()]);
    *WATCHED.lock().unwrap() = dirs.map(|p| dir_name(&session_dir_for(&normalize(p)))).collect();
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
pub fn open_folder(app: AppHandle, path: String) -> Result<String, String> {
    let p = expand_home(path.trim()); // web access types the path
    if !p.is_absolute() {
        return Err(format!("Use an absolute or ~ path: {}", p.display()));
    }
    let path = normalize(&p.to_string_lossy());
    if !Path::new(&path).is_dir() {
        return Err(format!("Not a folder: {path}"));
    }
    update_config(&app, |c| {
        if !c.open.contains(&path) {
            c.open.push(path.clone());
        }
    })?;
    Ok(path) // normalized, so the caller can open a session there
}

#[tauri::command]
pub fn close_folder(app: AppHandle, path: String) -> Result<(), String> {
    let path = normalize(&path);
    update_config(&app, |c| c.open.retain(|p| normalize(p) != path))
}

// Sets the folders' order; unknown paths are ignored, missing ones keep their place at the end.
#[tauri::command]
pub fn reorder_folders(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    update_config(&app, |c| {
        let old: Vec<String> = c.open.iter().map(|p| normalize(p)).collect();
        let mut next: Vec<String> = paths.iter().map(|p| normalize(p)).filter(|p| old.contains(p)).collect();
        let rest: Vec<String> = old.into_iter().filter(|p| !next.contains(p)).collect();
        next.extend(rest);
        c.open = next;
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

// Session dir names of the listed folders and chats; set by `snapshot`.
static WATCHED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn dir_name(p: &Path) -> String {
    p.file_name().map_or(String::new(), |n| n.to_string_lossy().into())
}

// Emits a debounced `sessions-changed` when a session file of a listed folder changes.
pub fn watch(app: &AppHandle) -> notify::Result<Watcher> {
    use notify::Watcher as _;
    let root = sessions_root();
    let _ = fs::create_dir_all(&root);
    let (tx, rx) = std::sync::mpsc::channel();
    let mut w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res
            && ev.paths.iter().any(|p| {
                p.extension().is_some_and(|x| x == "jsonl")
                    && p.parent().is_some_and(|d| WATCHED.lock().unwrap().contains(&dir_name(d)))
            })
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
    fn migrates_pinned_into_open() {
        let dir = std::env::temp_dir().join("pi-desktop-config-test");
        fs::create_dir_all(&dir).unwrap();
        fs::write(config_path(&dir), r#"{"pinned":["/a"],"open":["/b","/a/"],"x":1}"#).unwrap();
        let mut c = load_config(&dir).unwrap();
        dedup_open(&mut c);
        assert_eq!(c.open, ["/a", "/b"]);
        let out: Value = serde_json::to_value(&c).unwrap();
        assert!(out.get("pinned").is_none());
        assert_eq!(out["x"], 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_title_and_skips_partial_line() {
        let f = std::env::temp_dir().join("pi-desktop-parse-test.jsonl");
        fs::write(&f, concat!(
            r#"{"type":"session","id":"abc","cwd":"/tmp/x/"}"#, "\n",
            r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":"  hello\n world \u2028"}]}}"#, "\n",
            r#"{"type":"message","message":{"role":"user","content":"second"}}"#, "\n",
        )).unwrap();
        let mut p = Parsed::default();
        parse_more(&f, &mut p);
        let s = p.session(&f, 1).unwrap();
        assert_eq!(
            (s.id.as_str(), s.cwd.as_str(), s.title.as_str(), p.users),
            ("abc", "/tmp/x", "hello world", 2)
        );

        // Appends continue from the offset.
        let mut more = fs::read_to_string(&f).unwrap();
        more.push_str(r#"{"type":"session_info","name":"Renamed"}"#);
        fs::write(&f, &more).unwrap();
        parse_more(&f, &mut p);
        assert_eq!(p.session(&f, 1).unwrap().title, "hello world"); // unterminated: ignored
        more.push_str("\n");
        more.push_str(r#"{"type":"message","message":{"role":"user","content":"third"}}"#);
        more.push_str("\n");
        fs::write(&f, &more).unwrap();
        parse_more(&f, &mut p);
        assert_eq!((p.session(&f, 1).unwrap().title.as_str(), p.users), ("Renamed", 3));
        assert_eq!(p.offset, more.len() as u64);

        fs::write(&f, "{\"type\":\"message\"}\n").unwrap();
        let mut p = Parsed::default();
        parse_more(&f, &mut p);
        assert!(p.bad && p.session(&f, 1).is_none());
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
