// RPC process manager: one `pi --mode rpc` child per tab.
// Events go out as `rpc` {tab, msg}, `rpc-stderr` {tab, line}, `rpc-exit` {tab, code}.
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;
type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct Tab {
    cwd: String,
    child: Child,
    // Own lock so a blocked write never holds the `tabs` map.
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    pending: Pending,
}

pub struct Rpc {
    tabs: Arc<Mutex<HashMap<u64, Tab>>>,
    next: AtomicU64,
    emit: Emit,
}

// Grace period between closing stdin (orderly shutdown) and SIGKILL.
const GRACE: Duration = Duration::from_secs(2);

// GUI apps launched from Finder get a minimal PATH; borrow the login shell's
// so `pi` and its `#!/usr/bin/env node` shebang resolve.
pub(crate) fn login_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let cur = std::env::var("PATH").unwrap_or_default();
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let login = Command::new(shell)
            .args(["-l", "-c", "printenv PATH"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        match (login.is_empty(), cur.is_empty()) {
            (true, _) => cur,
            (false, true) => login,
            (false, false) => format!("{login}:{cur}"),
        }
    })
}

pub(crate) fn pi_bin() -> String {
    std::env::var("PI_BIN").unwrap_or_else(|_| "pi".into())
}

impl Rpc {
    pub fn new(emit: impl Fn(&str, Value) + Send + Sync + 'static) -> Self {
        Rpc {
            tabs: Default::default(),
            next: AtomicU64::new(1),
            emit: Arc::new(emit),
        }
    }

    pub fn spawn(&self, cwd: &str, args: &[String]) -> Result<u64, String> {
        let pi = pi_bin();
        let mut child = Command::new(&pi)
            .args(["--mode", "rpc"])
            .args(args)
            .current_dir(cwd)
            .env("PATH", login_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("spawn {pi} in {cwd}: {e}"))?;
        let tab = self.next.fetch_add(1, Ordering::Relaxed);
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let pending: Pending = Default::default();
        self.tabs.lock().unwrap().insert(
            tab,
            Tab {
                cwd: cwd.into(),
                stdin: child.stdin.take().map(|s| Arc::new(Mutex::new(s))),
                child,
                pending: pending.clone(),
            },
        );

        let emit = self.emit.clone();
        std::thread::spawn(move || {
            let mut r = BufReader::new(stderr);
            let mut line = Vec::new();
            while r.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
                let s = String::from_utf8_lossy(&line);
                emit("rpc-stderr", json!({ "tab": tab, "line": s.trim_end() }));
                line.clear();
            }
        });

        let (emit, tabs) = (self.emit.clone(), self.tabs.clone());
        std::thread::spawn(move || {
            // Split on LF only: U+2028/2029 are valid inside JSON strings.
            let mut r = BufReader::new(stdout);
            let mut line = Vec::new();
            while r.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
                if line.ends_with(b"\n") {
                    line.pop();
                }
                if line.ends_with(b"\r") {
                    line.pop();
                }
                match serde_json::from_slice::<Value>(&line) {
                    Ok(msg) => {
                        let waiter = (msg["type"] == "response")
                            .then(|| msg["id"].as_str())
                            .flatten()
                            .and_then(|id| pending.lock().unwrap().remove(id));
                        match waiter {
                            Some(tx) => drop(tx.send(msg)),
                            None => emit("rpc", json!({ "tab": tab, "msg": msg })),
                        }
                    }
                    Err(e) => {
                        let s = String::from_utf8_lossy(&line);
                        emit("rpc-stderr", json!({ "tab": tab, "line": format!("bad stdout record ({e}): {s}") }));
                    }
                }
                line.clear();
            }
            let entry = tabs.lock().unwrap().remove(&tab);
            pending.lock().unwrap().clear(); // drops waiters -> "process exited"
            let code = entry.and_then(|mut t| t.child.wait().ok()).and_then(|s| s.code());
            emit("rpc-exit", json!({ "tab": tab, "code": code }));
        });
        Ok(tab)
    }

    // Writes one command. Returns a receiver for its response unless the command
    // has none (extension_ui_response).
    fn write(&self, tab: u64, mut cmd: Value) -> Result<Option<oneshot::Receiver<Value>>, String> {
        static IDS: AtomicU64 = AtomicU64::new(1);
        let (stdin, rx) = {
            let tabs = self.tabs.lock().unwrap();
            let t = tabs.get(&tab).ok_or("tab not running")?;
            let stdin = t.stdin.clone().ok_or("tab is stopping")?;
            let rx = if cmd["type"] == "extension_ui_response" {
                None
            } else {
                let id = format!("d{}", IDS.fetch_add(1, Ordering::Relaxed));
                cmd["id"] = id.clone().into();
                let (tx, rx) = oneshot::channel();
                t.pending.lock().unwrap().insert(id, tx);
                Some(rx)
            };
            (stdin, rx)
        };
        let mut buf = serde_json::to_vec(&cmd).map_err(|e| e.to_string())?;
        buf.push(b'\n');
        // A stuck write is freed by kill/shutdown's SIGKILL (EPIPE).
        stdin.lock().unwrap().write_all(&buf).map_err(|e| e.to_string())?;
        Ok(rx)
    }

    // Sends a command and resolves with its response `data` (or the error).
    pub async fn send(&self, tab: u64, cmd: Value) -> Result<Value, String> {
        let Some(rx) = self.write(tab, cmd)? else {
            return Ok(Value::Null);
        };
        let res = rx.await.map_err(|_| "process exited")?;
        if res["success"] == true {
            Ok(res["data"].clone())
        } else {
            Err(res["error"].as_str().unwrap_or("command failed").into())
        }
    }

    // Closes stdin (pi shuts down cleanly), then SIGKILLs after GRACE.
    pub fn kill(&self, tab: u64) {
        if let Some(t) = self.tabs.lock().unwrap().get_mut(&tab) {
            t.stdin = None;
        }
        let tabs = self.tabs.clone();
        std::thread::spawn(move || {
            std::thread::sleep(GRACE);
            if let Some(t) = tabs.lock().unwrap().get_mut(&tab) {
                let _ = t.child.kill();
            }
        });
    }

    // Running tabs as (tab, cwd), oldest first.
    pub fn list(&self) -> Vec<(u64, String)> {
        let mut v: Vec<_> = self.tabs.lock().unwrap().iter().filter(|(_, t)| t.stdin.is_some()).map(|(id, t)| (*id, t.cwd.clone())).collect();
        v.sort();
        v
    }

    // App exit: close every stdin, wait up to GRACE, then SIGKILL stragglers.
    pub fn shutdown(&self) {
        for t in self.tabs.lock().unwrap().values_mut() {
            t.stdin = None;
        }
        let start = Instant::now();
        while start.elapsed() < GRACE && !self.tabs.lock().unwrap().is_empty() {
            std::thread::sleep(Duration::from_millis(50));
        }
        for t in self.tabs.lock().unwrap().values_mut() {
            let _ = t.child.kill();
        }
    }
}

// ---------- commands ----------

// `session` is a session file path or id to resume; omit for a new session.
#[tauri::command]
pub async fn rpc_spawn(
    app: tauri::AppHandle,
    rpc: tauri::State<'_, Rpc>,
    cwd: String,
    session: Option<String>,
) -> Result<u64, String> {
    let mut args: Vec<String> = session.into_iter().flat_map(|s| ["--session".into(), s]).collect();
    // Chats live in the app data `chat` folder and run without tools.
    if cwd.trim_end_matches('/') == crate::sessions::chat_dir(&app) {
        std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
        args.push("--no-tools".into());
    }
    login_path(); // first call runs the login shell; keep it off the main thread
    rpc.spawn(&cwd, &args)
}

#[tauri::command]
pub async fn rpc_send(rpc: tauri::State<'_, Rpc>, tab: u64, cmd: Value) -> Result<Value, String> {
    rpc.send(tab, cmd).await
}

#[tauri::command]
pub fn rpc_kill(rpc: tauri::State<'_, Rpc>, tab: u64) {
    rpc.kill(tab)
}

// Running tabs, so another window (a browser) can attach to them.
#[tauri::command]
pub fn rpc_tabs(rpc: tauri::State<'_, Rpc>) -> Vec<Value> {
    rpc.list().into_iter().map(|(tab, cwd)| json!({ "tab": tab, "cwd": cwd })).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn rpc() -> (Rpc, mpsc::Receiver<(String, Value)>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        (Rpc::new(move |ev, v| drop(tx.lock().unwrap().send((ev.into(), v)))), rx)
    }

    fn wait_for(rx: &mpsc::Receiver<(String, Value)>, f: impl Fn(&str, &Value) -> bool) -> Value {
        loop {
            let (ev, v) = rx.recv_timeout(Duration::from_secs(60)).expect("timed out");
            if f(&ev, &v) {
                return v;
            }
        }
    }

    #[test]
    fn get_state_then_kill() {
        let (rpc, rx) = rpc();
        let tab = rpc.spawn("/tmp", &["--no-session".into()]).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let state = rt.block_on(rpc.send(tab, json!({ "type": "get_state" }))).unwrap();
        assert!(state.is_object(), "{state}");
        let err = rt.block_on(rpc.send(tab, json!({ "type": "nope" })));
        assert!(err.is_err());
        rpc.kill(tab);
        wait_for(&rx, |ev, v| ev == "rpc-exit" && v["tab"] == tab);
        assert!(rt.block_on(rpc.send(tab, json!({ "type": "get_state" }))).is_err());
    }

    #[test]
    #[ignore] // spends tokens
    fn prompt_streams_until_settled() {
        let (rpc, rx) = rpc();
        let tab = rpc.spawn("/tmp", &["--no-session".into(), "--no-tools".into()]).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let cmd = json!({ "type": "prompt", "message": "Reply with just: hi" });
        println!("{}", rt.block_on(rpc.send(tab, cmd)).unwrap());
        wait_for(&rx, |ev, v| {
            println!("{ev} {}", v["msg"]["type"]);
            v["msg"]["type"] == "agent_settled"
        });
        rpc.shutdown();
        wait_for(&rx, |ev, _| ev == "rpc-exit");
    }
}
