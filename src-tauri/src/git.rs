// Git graph (m13): shells out to `git -C <dir>` with the login PATH, so the user's config, hooks, and
// credential helpers apply (no libgit2). Desktop only, not exposed over web access. Event: `git-changed` {root}.
// Callers pass the repo root (from `git_status`) as `cwd`; paths are relative to it.
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

fn run<S: AsRef<OsStr>>(dir: &str, args: impl IntoIterator<Item = S>) -> Result<Output, String> {
    Command::new("git")
        // No optional locks: `status` would otherwise rewrite the index, which the watcher reports as a change.
        .args(["--no-optional-locks", "-C", dir])
        .args(args)
        .env("PATH", crate::rpc::login_path())
        .env("GIT_TERMINAL_PROMPT", "0") // no tty to ask on; fail instead of hanging
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("git: {e}"))
}

fn err_text(o: &Output) -> String {
    let e = String::from_utf8_lossy(&o.stderr).trim().to_string();
    if !e.is_empty() {
        return e;
    }
    let out = String::from_utf8_lossy(&o.stdout).trim().to_string();
    if out.is_empty() { format!("git failed ({})", o.status) } else { out }
}

/// Runs git; stdout on success, git's stderr as the error.
fn git<S: AsRef<OsStr>>(dir: &str, args: impl IntoIterator<Item = S>) -> Result<String, String> {
    let o = run(dir, args)?;
    if o.status.success() { Ok(String::from_utf8_lossy(&o.stdout).into_owned()) } else { Err(err_text(&o)) }
}

// ---------- status ----------

#[derive(Serialize, Debug)]
pub struct Status {
    root: String,
    head: Option<String>,     // commit id; None before the first commit
    upstream: Option<String>, // e.g. "origin/main"
    changes: usize,           // changed files (staged, unstaged, untracked, conflicted)
}

fn ok_line(dir: &str, args: &[&str]) -> Result<Option<String>, String> {
    let o = run(dir, args)?;
    Ok(o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|s| !s.is_empty()))
}

/// The repo containing `cwd`; None when it isn't in one.
#[tauri::command(async)]
pub fn git_status(cwd: String) -> Result<Option<Status>, String> {
    let o = run(&cwd, ["rev-parse", "--show-toplevel"])?;
    if !o.status.success() {
        let e = err_text(&o);
        return if e.contains("not a git repository") { Ok(None) } else { Err(e) };
    }
    let root = String::from_utf8_lossy(&o.stdout).trim().to_string();
    let head = ok_line(&root, &["rev-parse", "-q", "--verify", "HEAD"])?;
    let upstream = ok_line(&root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])?;
    // One line per file (renames too; odd paths are quoted, so no embedded newlines).
    let changes = git(&root, ["status", "--porcelain", "-uall"])?.lines().count();
    Ok(Some(Status { root, head, upstream, changes }))
}

// ---------- history ----------

#[derive(Serialize, Debug)]
pub struct Commit {
    hash: String,
    parents: Vec<String>,
    author: String,
    email: String,
    date: i64,         // unix seconds
    refs: Vec<String>, // full names: "HEAD -> refs/heads/main", "refs/remotes/origin/main", "tag: refs/tags/v1", "HEAD"
    message: String,
}

/// Newest first in topological order; `refs` limits it (default: every branch, remote, and tag, plus HEAD).
#[tauri::command(async)]
pub fn git_log(cwd: String, limit: Option<u32>, refs: Option<Vec<String>>) -> Result<Vec<Commit>, String> {
    if !run(&cwd, ["rev-parse", "-q", "--verify", "HEAD"])?.status.success() {
        return Ok(vec![]); // no commits yet
    }
    let n = format!("-n{}", limit.unwrap_or(200));
    let mut args = vec!["log", "--topo-order", "--decorate=full", &n, "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%B%x1e"];
    let refs = refs.unwrap_or_default();
    if refs.is_empty() {
        args.extend(["--branches", "--remotes", "--tags", "HEAD"]);
    } else {
        args.extend(refs.iter().map(String::as_str));
    }
    args.push("--");
    let out = git(&cwd, args)?;
    Ok(out
        .split('\x1e')
        .filter_map(|r| {
            let f: Vec<&str> = r.trim_start_matches('\n').splitn(7, '\x1f').collect();
            let [hash, parents, author, email, date, refs, message] = f[..] else { return None };
            Some(Commit {
                hash: hash.into(),
                parents: parents.split_whitespace().map(Into::into).collect(),
                author: author.into(),
                email: email.into(),
                date: date.parse().unwrap_or(0),
                refs: refs.split(", ").filter(|r| !r.is_empty()).map(Into::into).collect(),
                message: message.trim_end().into(),
            })
        })
        .collect())
}

#[derive(Serialize, Debug)]
pub struct Branch {
    name: String, // short: "main", "origin/main"
    remote: bool,
}

#[tauri::command(async)]
pub fn git_branches(cwd: String) -> Result<Vec<Branch>, String> {
    let out = git(&cwd, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"])?;
    Ok(out
        .lines()
        .filter(|r| !r.ends_with("/HEAD"))
        .filter_map(|r| {
            let (name, remote) = match r.strip_prefix("refs/heads/") {
                Some(n) => (n, false),
                None => (r.strip_prefix("refs/remotes/")?, true),
            };
            Some(Branch { name: name.into(), remote })
        })
        .collect())
}

// ---------- watcher ----------

/// One file watcher per repo root, kept for the app's lifetime.
#[derive(Default)]
pub struct Watchers(Mutex<HashMap<String, notify::RecommendedWatcher>>);

// Object writes, reflog, and lock files are noise; HEAD, index, and refs changes are what matter.
fn relevant(p: &Path) -> bool {
    if p.extension().is_some_and(|x| x == "lock") {
        return false;
    }
    let parts: Vec<_> = p.components().map(|c| c.as_os_str()).collect();
    !parts.windows(2).any(|w| w[0] == ".git" && (w[1] == "objects" || w[1] == "logs"))
}

/// Emits a debounced `git-changed` {root} when the work tree or `.git` of `root` changes. Idempotent.
#[tauri::command]
pub fn git_watch(app: AppHandle, watchers: State<Watchers>, root: String) -> Result<(), String> {
    use notify::Watcher as _;
    let mut map = watchers.0.lock().unwrap();
    if map.contains_key(&root) {
        return Ok(());
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let mut w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res
            && ev.paths.iter().any(|p| relevant(p))
        {
            let _ = tx.send(());
        }
    })
    .map_err(|e| e.to_string())?;
    w.watch(Path::new(&root), notify::RecursiveMode::Recursive).map_err(|e| e.to_string())?;
    let r = root.clone();
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            std::thread::sleep(Duration::from_millis(300));
            while rx.try_recv().is_ok() {}
            let _ = app.emit("git-changed", json!({ "root": r }));
        }
    });
    map.insert(root, w);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_round_trip() {
        let dir = std::env::temp_dir().join(format!("pi-desktop-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.to_string_lossy().to_string();
        assert!(git_status(d.clone()).unwrap().is_none());
        git(&d, ["init"]).unwrap();
        for kv in [["user.name", "T"], ["user.email", "t@t"], ["commit.gpgsign", "false"]] {
            git(&d, ["config", kv[0], kv[1]]).unwrap();
        }
        let s = git_status(d.clone()).unwrap().unwrap();
        assert!(s.head.is_none() && s.upstream.is_none() && s.changes == 0);
        std::fs::write(dir.join("a"), "").unwrap();
        assert_eq!(git_status(d.clone()).unwrap().unwrap().changes, 1);
        std::fs::remove_file(dir.join("a")).unwrap();
        let root = s.root;
        assert!(git_log(root.clone(), None, None).unwrap().is_empty());
        for m in ["first", "second"] {
            git(&root, ["commit", "--allow-empty", "-m", m]).unwrap();
        }
        let log = git_log(root.clone(), None, None).unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].message, "second");
        assert_eq!(log[0].parents, [log[1].hash.clone()]);
        assert!(log[0].refs[0].starts_with("HEAD -> refs/heads/"), "{:?}", log[0].refs);
        assert_eq!(git_status(root.clone()).unwrap().unwrap().head, Some(log[0].hash.clone()));
        assert_eq!(git_branches(root.clone()).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
