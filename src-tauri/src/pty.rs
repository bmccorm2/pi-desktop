// Integrated terminal: one login shell per pseudo-terminal (desktop only; not exposed over web access).
// Events: `pty-output` {id, data}, `pty-exit` {id}.
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct Ptys {
    map: Arc<Mutex<HashMap<u64, Pty>>>,
    next: AtomicU64,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 }
}

impl Ptys {
    fn spawn(&self, shell: &str, cwd: Option<String>, cols: u16, rows: u16, emit: impl Fn(&str, Value) + Send + 'static) -> Result<u64, String> {
        let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| e.to_string())?;
        let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
        let mut cmd = CommandBuilder::new(shell);
        cmd.arg("-l");
        cmd.cwd(cwd.filter(|d| std::path::Path::new(d).is_dir()).unwrap_or(home));
        cmd.env("PATH", crate::rpc::login_path());
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "pi-desktop");
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8"); // Finder-launched apps have no locale; shells then mangle non-ASCII
        }
        let child = pair.slave.spawn_command(cmd).map_err(|e| format!("spawn {shell}: {e}"))?;
        drop(pair.slave); // the reader hits EOF once the shell exits
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.map.lock().unwrap().insert(id, Pty { master: pair.master, writer, child });

        let map = self.map.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            let mut pending = Vec::new();
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                pending.extend_from_slice(&buf[..n]);
                // Hold back a UTF-8 sequence split across reads.
                let cut = match std::str::from_utf8(&pending) {
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    _ => pending.len(),
                };
                let data = String::from_utf8_lossy(&pending[..cut]).into_owned();
                pending.drain(..cut);
                emit("pty-output", json!({ "id": id, "data": data }));
            }
            if let Some(mut p) = map.lock().unwrap().remove(&id) {
                let _ = p.child.wait();
            }
            emit("pty-exit", json!({ "id": id }));
        });
        Ok(id)
    }

    pub fn shutdown(&self) {
        for (_, mut p) in self.map.lock().unwrap().drain() {
            let _ = p.child.kill();
        }
    }
}

/// Starts `$SHELL -l` in `cwd` (home if missing) and streams its output as `pty-output`.
#[tauri::command(async)]
pub fn pty_spawn(app: AppHandle, ptys: State<Ptys>, cwd: Option<String>, cols: u16, rows: u16) -> Result<u64, String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    ptys.spawn(&shell, cwd, cols, rows, move |ev, payload| drop(app.emit(ev, payload)))
}

#[tauri::command(async)]
pub fn pty_write(ptys: State<Ptys>, id: u64, data: String) -> Result<(), String> {
    let mut map = ptys.map.lock().unwrap();
    let p = map.get_mut(&id).ok_or("terminal closed")?;
    p.writer.write_all(data.as_bytes()).and_then(|_| p.writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn pty_resize(ptys: State<Ptys>, id: u64, cols: u16, rows: u16) -> Result<(), String> {
    let map = ptys.map.lock().unwrap();
    map.get(&id).ok_or("terminal closed")?.master.resize(size(cols, rows)).map_err(|e| e.to_string())
}

/// Kills the shell; `pty-exit` follows once its output closes.
#[tauri::command(async)]
pub fn pty_kill(ptys: State<Ptys>, id: u64) {
    if let Some(p) = ptys.map.lock().unwrap().get_mut(&id) {
        let _ = p.child.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn shell_runs_in_cwd_and_exits() {
        let ptys = Ptys::default();
        let (tx, rx) = mpsc::channel();
        let id = ptys.spawn("/bin/sh", Some("/tmp".into()), 80, 24, move |ev, v| drop(tx.send((ev.to_string(), v)))).unwrap();
        let mut map = ptys.map.lock().unwrap();
        map.get_mut(&id).unwrap().writer.write_all("echo \"u-$PWD-é\"; exit\n".as_bytes()).unwrap();
        drop(map);
        let mut out = String::new();
        while let Ok((ev, v)) = rx.recv_timeout(Duration::from_secs(10)) {
            if ev == "pty-exit" {
                assert!(out.contains("u-/tmp-é") || out.contains("u-/private/tmp-é"), "{out}");
                assert!(ptys.map.lock().unwrap().is_empty());
                return;
            }
            out += v["data"].as_str().unwrap();
        }
        panic!("no exit: {out}");
    }
}
