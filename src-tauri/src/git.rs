// Source control (m13): shells out to `git -C <dir>` with the login PATH, so the user's config, hooks, and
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

fn with_paths<'a>(args: &[&'a str], paths: &'a [String]) -> Vec<&'a str> {
    args.iter().copied().chain(["--"]).chain(paths.iter().map(String::as_str)).collect()
}

// ---------- status ----------

#[derive(Serialize, Debug, PartialEq)]
pub struct Change {
    path: String,
    orig: Option<String>, // renamed from
    status: char,         // M A D R T, U = untracked, C = conflict
}

#[derive(Serialize, Default, Debug)]
pub struct Status {
    root: String,
    branch: Option<String>, // None when detached
    head: Option<String>,   // commit id; None before the first commit
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    staged: Vec<Change>,
    unstaged: Vec<Change>,
    untracked: Vec<Change>,
    conflicts: Vec<Change>,
}

fn parse_status(out: &str, root: String) -> Status {
    let mut s = Status { root, ..Default::default() };
    let mut it = out.split('\0').filter(|e| !e.is_empty());
    let change = |path: &str, orig: Option<&str>, c: char| Change {
        path: path.into(),
        orig: orig.map(Into::into),
        status: if c == 'C' { 'A' } else { c }, // copied: a new file
    };
    while let Some(e) = it.next() {
        if let Some(h) = e.strip_prefix("# ") {
            let (k, v) = h.split_once(' ').unwrap_or((h, ""));
            match k {
                "branch.oid" if v != "(initial)" => s.head = Some(v.into()),
                "branch.head" if v != "(detached)" => s.branch = Some(v.into()),
                "branch.upstream" => s.upstream = Some(v.into()),
                "branch.ab" => {
                    for n in v.split(' ') {
                        if let Some(a) = n.strip_prefix('+') {
                            s.ahead = a.parse().unwrap_or(0);
                        } else if let Some(b) = n.strip_prefix('-') {
                            s.behind = b.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let (kind, rest) = e.split_at(1);
        let rest = rest.trim_start();
        match kind {
            "1" | "2" => {
                // 1 XY sub mH mI mW hH hI path / 2 ... Xscore path \0 orig
                let f: Vec<&str> = rest.splitn(if kind == "1" { 8 } else { 9 }, ' ').collect();
                let (Some(xy), Some(path)) = (f.first(), f.last()) else { continue };
                let orig = if kind == "2" { it.next() } else { None };
                let mut xy = xy.chars();
                let (x, y) = (xy.next().unwrap_or('.'), xy.next().unwrap_or('.'));
                if x != '.' {
                    s.staged.push(change(path, orig, x));
                }
                if y != '.' {
                    s.unstaged.push(change(path, None, y));
                }
            }
            "u" => {
                if let Some(path) = rest.splitn(10, ' ').nth(9) {
                    s.conflicts.push(Change { path: path.into(), orig: None, status: 'C' });
                }
            }
            "?" => s.untracked.push(change(rest, None, 'U')),
            _ => {}
        }
    }
    s
}

/// Status of the repo containing `cwd`; None when it isn't in one.
#[tauri::command(async)]
pub fn git_status(cwd: String) -> Result<Option<Status>, String> {
    let o = run(&cwd, ["rev-parse", "--show-toplevel"])?;
    if !o.status.success() {
        let e = err_text(&o);
        return if e.contains("not a git repository") { Ok(None) } else { Err(e) };
    }
    let root = String::from_utf8_lossy(&o.stdout).trim().to_string();
    let out = git(&root, ["status", "--porcelain=v2", "--branch", "-z", "-uall"])?;
    Ok(Some(parse_status(&out, root)))
}

#[tauri::command(async)]
pub fn git_init(cwd: String) -> Result<(), String> {
    git(&cwd, ["init"]).map(drop)
}

// ---------- index and work tree ----------

#[tauri::command(async)]
pub fn git_stage(cwd: String, paths: Vec<String>) -> Result<(), String> {
    git(&cwd, with_paths(&["add", "-A"], &paths)).map(drop)
}

#[tauri::command(async)]
pub fn git_unstage(cwd: String, paths: Vec<String>) -> Result<(), String> {
    // `reset` rather than `restore --staged`: it also works before the first commit.
    git(&cwd, with_paths(&["reset", "-q"], &paths)).map(drop)
}

/// Reverts work-tree changes: tracked files back to the index, untracked files deleted (`git clean`).
#[tauri::command(async)]
pub fn git_discard(cwd: String, paths: Vec<String>) -> Result<(), String> {
    let listed = git(&cwd, with_paths(&["ls-files", "-z"], &paths))?;
    let tracked: Vec<String> = listed.split('\0').filter(|p| !p.is_empty()).map(Into::into).collect();
    let untracked: Vec<String> = paths.iter().filter(|p| !tracked.contains(p)).cloned().collect();
    if !tracked.is_empty() {
        git(&cwd, with_paths(&["restore"], &tracked))?;
    }
    if !untracked.is_empty() {
        git(&cwd, with_paths(&["clean", "-f", "-q"], &untracked))?;
    }
    Ok(())
}

/// `all` commits every tracked change (nothing staged); an empty message on amend keeps the old one.
#[tauri::command(async)]
pub fn git_commit(cwd: String, message: String, amend: Option<bool>, all: Option<bool>) -> Result<(), String> {
    let mut args = vec!["commit"];
    if amend == Some(true) {
        args.push("--amend");
    }
    if all == Some(true) {
        args.push("-a");
    }
    if message.trim().is_empty() {
        args.push("--no-edit");
    } else {
        args.extend(["-m", &message]);
    }
    git(&cwd, args).map(drop)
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

/// Switches to a local branch, or creates a tracking branch for a remote one ("origin/x" → "x").
#[tauri::command(async)]
pub fn git_checkout(cwd: String, branch: String) -> Result<(), String> {
    if branch.starts_with('-') {
        return Err("invalid branch name".into());
    }
    git(&cwd, ["checkout", &branch]).map(drop)
}

// ---------- remotes ----------

#[tauri::command(async)]
pub fn git_fetch(cwd: String) -> Result<(), String> {
    git(&cwd, ["fetch", "--all"]).map(drop)
}

#[tauri::command(async)]
pub fn git_pull(cwd: String) -> Result<(), String> {
    git(&cwd, ["pull"]).map(drop)
}

/// Pushes the current branch; without an upstream, sets one on `origin` (or the only remote).
#[tauri::command(async)]
pub fn git_push(cwd: String) -> Result<(), String> {
    if run(&cwd, ["rev-parse", "--abbrev-ref", "@{u}"])?.status.success() {
        return git(&cwd, ["push"]).map(drop);
    }
    let remotes = git(&cwd, ["remote"])?;
    let remote = remotes.lines().find(|r| *r == "origin").or(remotes.lines().next()).ok_or("No remote to push to")?;
    git(&cwd, ["push", "-u", remote, "HEAD"]).map(drop)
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
    fn parses_porcelain_v2() {
        let out = "# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
            1 .M N... 100644 100644 100644 h1 h2 src/a b.ts\0\
            1 A. N... 000000 100644 100644 h1 h2 new.ts\0\
            2 R. N... 100644 100644 100644 h1 h2 R100 to.ts\0from.ts\0\
            u UU N... 100644 100644 100644 100644 h1 h2 h3 both.ts\0\
            ? notes.md\0";
        let s = parse_status(out, "/r".into());
        assert_eq!((s.branch.as_deref(), s.upstream.as_deref(), s.ahead, s.behind), (Some("main"), Some("origin/main"), 2, 1));
        assert_eq!(s.head.as_deref(), Some("abc"));
        assert_eq!(s.unstaged, [Change { path: "src/a b.ts".into(), orig: None, status: 'M' }]);
        assert_eq!(s.staged[0], Change { path: "new.ts".into(), orig: None, status: 'A' });
        assert_eq!(s.staged[1], Change { path: "to.ts".into(), orig: Some("from.ts".into()), status: 'R' });
        assert_eq!(s.conflicts, [Change { path: "both.ts".into(), orig: None, status: 'C' }]);
        assert_eq!(s.untracked, [Change { path: "notes.md".into(), orig: None, status: 'U' }]);
    }

    #[test]
    fn repo_round_trip() {
        let dir = std::env::temp_dir().join(format!("pi-desktop-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.to_string_lossy().to_string();
        assert!(git_status(d.clone()).unwrap().is_none());
        git_init(d.clone()).unwrap();
        for kv in [["user.name", "T"], ["user.email", "t@t"], ["commit.gpgsign", "false"]] {
            git(&d, ["config", kv[0], kv[1]]).unwrap();
        }
        let root = git_status(d.clone()).unwrap().unwrap().root;
        assert!(git_log(root.clone(), None, None).unwrap().is_empty());
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        let s = git_status(root.clone()).unwrap().unwrap();
        assert_eq!(s.untracked.len(), 1);

        git_stage(root.clone(), vec!["a.txt".into()]).unwrap();
        git_unstage(root.clone(), vec!["a.txt".into()]).unwrap(); // before the first commit
        git_stage(root.clone(), vec!["a.txt".into()]).unwrap();
        assert_eq!(git_status(root.clone()).unwrap().unwrap().staged[0].status, 'A');
        git_commit(root.clone(), "first".into(), None, None).unwrap();

        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(dir.join("b.txt"), "new\n").unwrap();
        git_discard(root.clone(), vec!["a.txt".into(), "b.txt".into()]).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n");
        assert!(!dir.join("b.txt").exists());

        std::fs::write(dir.join("a.txt"), "three\n").unwrap();
        git_commit(root.clone(), "second".into(), None, Some(true)).unwrap(); // smart commit
        git_commit(root.clone(), "second, amended".into(), Some(true), None).unwrap();
        let log = git_log(root.clone(), None, None).unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].message, "second, amended");
        assert_eq!(log[0].parents, [log[1].hash.clone()]);
        assert!(log[0].refs[0].starts_with("HEAD -> refs/heads/"), "{:?}", log[0].refs);
        assert_eq!(git_branches(root.clone()).unwrap().len(), 1);
        assert!(git_push(root.clone()).unwrap_err().contains("No remote"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
