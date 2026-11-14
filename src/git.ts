// Source Control (desktop only), like VS Code's: one tab per repo (changes, commit box, graph). The activity-bar icon (or Ctrl+Shift+G) opens it for the active tab's repo. Backend: src-tauri/src/git.rs.
import { confirm } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Cloud, CloudDownload, CloudUpload, Crosshair, Ellipsis,
  ExternalLink, File, GitBranch, Minus, Plus, RefreshCw, Tag, Undo2, createElement,
} from "lucide";
import { Tab, addView, allTabs, copy, currentTab, nextViewId, showTab } from "./chat";
import { el, plain } from "./dom";
import { keys, label, matches } from "./keys";
import { pick } from "./picker";
import { errorToast } from "./toast";
import { invoke, listen } from "./transport";

interface Change { path: string; orig: string | null; status: string }
interface Status {
  root: string; branch: string | null; head: string | null; upstream: string | null; ahead: number; behind: number;
  staged: Change[]; unstaged: Change[]; untracked: Change[]; conflicts: Change[];
}
interface Commit { hash: string; parents: string[]; author: string; email: string; date: number; refs: string[]; message: string }
interface Branch { name: string; remote: boolean }

type Icon = typeof Check;
const icon = (i: Icon, cls = "icon") => createElement(i, { class: cls });
const changeCount = (s: Status) => s.staged.length + s.unstaged.length + s.untracked.length + s.conflicts.length;
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p: string) => p.slice(0, Math.max(p.lastIndexOf("/"), 0));

function iconBtn(i: Icon, tip: string, fn: () => unknown) {
  const b = el("button", "icon-btn");
  b.type = "button";
  b.title = tip;
  b.append(icon(i));
  b.onclick = (ev) => {
    ev.stopPropagation();
    fn();
  };
  return b;
}

// ---------- popup menu ----------

type Item = [string, () => unknown] | "-";
let openMenu: HTMLElement | undefined;
function closeMenu() {
  openMenu?.remove();
  openMenu = undefined;
}
function menu(anchor: HTMLElement, items: Item[]) {
  closeMenu();
  const m = el("div", "scm-menu");
  for (const it of items) {
    if (it === "-") {
      m.append(el("div", "scm-menu-sep"));
      continue;
    }
    const b = el("button", "scm-menu-item", it[0]);
    b.type = "button";
    b.onclick = () => {
      closeMenu();
      it[1]();
    };
    m.append(b);
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = `${r.bottom + 2}px`;
  m.style.left = `${Math.max(4, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 4))}px`;
  openMenu = m;
}
document.addEventListener("mousedown", (ev) => openMenu && !openMenu.contains(ev.target as Node) && closeMenu(), true);
document.addEventListener("keydown", (ev) => ev.key === "Escape" && closeMenu());

// ---------- graph ----------

const LANE = 12;
const ROW = 24;
const COLORS = ["#00b9e4", "#f06c00", "#4caf50", "#b180d7", "#e2c08d", "#f48fb1", "#4ec9b0", "#eb9e9b"];
const SVG = "http://www.w3.org/2000/svg";

// Seg: [x lane, y (0 top, 1 middle, 2 bottom), to lane, to y, color].
type Seg = [number, number, number, number, number];
interface GraphRow { col: number; color: number; segs: Seg[]; width: number }

/** Lane layout: each lane expects a commit; a commit takes its lane (lanes expecting it merge in), its first parent
 *  continues the lane, and other parents get lanes of their own. */
function layout(commits: Commit[]): GraphRow[] {
  const lanes: (string | null)[] = [];
  const colors: number[] = [];
  let next = 0;
  const free = () => {
    const i = lanes.indexOf(null);
    return i < 0 ? lanes.length : i;
  };
  return commits.map((c) => {
    let col = lanes.indexOf(c.hash);
    if (col < 0) {
      col = free();
      lanes[col] = c.hash;
      colors[col] = next++;
    }
    const color = colors[col];
    const before = lanes.slice();
    const segs: Seg[] = [];
    before.forEach((h, i) => h && segs.push(h === c.hash ? [i, 0, col, 1, colors[i]] : [i, 0, i, 1, colors[i]]));
    before.forEach((h, i) => h === c.hash && (lanes[i] = null));
    const [first, ...rest] = c.parents;
    lanes[col] = first ?? null;
    colors[col] = color;
    for (const p of rest) {
      let j = lanes.indexOf(p);
      if (j < 0) {
        j = free();
        lanes[j] = p;
        colors[j] = next++;
      }
      segs.push([col, 1, j, 2, colors[j]]);
    }
    lanes.forEach((h, i) => {
      if (!h) return;
      if (i === col) segs.push([col, 1, col, 2, color]);
      else if (before[i] === h) segs.push([i, 1, i, 2, colors[i]]);
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const width = Math.max(before.length, lanes.length, col + 1);
    return { col, color, segs, width };
  });
}

function graphSvg(g: GraphRow, head: boolean, merge: boolean) {
  const x = (l: number) => LANE / 2 + l * LANE + 2;
  const y = (v: number) => (v * ROW) / 2;
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("width", String(g.width * LANE + 4));
  svg.setAttribute("height", String(ROW));
  svg.classList.add("scm-lanes");
  for (const [l1, v1, l2, v2, c] of g.segs) {
    const p = document.createElementNS(SVG, "path");
    const [x1, y1, x2, y2] = [x(l1), y(v1), x(l2), y(v2)];
    const ym = (y1 + y2) / 2;
    p.setAttribute("d", x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`);
    p.setAttribute("stroke", COLORS[c % COLORS.length]);
    svg.append(p);
  }
  const dot = document.createElementNS(SVG, "circle");
  dot.setAttribute("cx", String(x(g.col)));
  dot.setAttribute("cy", String(y(1)));
  dot.setAttribute("r", head || merge ? "4" : "3.5");
  const color = COLORS[g.color % COLORS.length];
  // The current commit is a ring; merges are hollow; others solid.
  dot.setAttribute("fill", head || merge ? "var(--bg)" : color);
  dot.setAttribute("stroke", color);
  dot.setAttribute("stroke-width", head ? "2.5" : "1.5");
  svg.append(dot);
  return svg;
}

// "HEAD -> refs/heads/main", "refs/remotes/origin/main", "tag: refs/tags/v1", "HEAD" (detached).
function badges(refs: string[]) {
  const out: HTMLElement[] = [];
  for (const r of refs) {
    const head = r.startsWith("HEAD -> ");
    const name = r.replace(/^HEAD -> /, "");
    let b: HTMLElement;
    if (name === "HEAD") b = el("span", "scm-ref head", "HEAD");
    else if (name.startsWith("refs/heads/")) {
      b = el("span", `scm-ref local${head ? " head" : ""}`);
      b.append(icon(GitBranch), name.slice(11));
    } else if (name.startsWith("refs/remotes/")) {
      if (name.endsWith("/HEAD")) continue;
      b = el("span", "scm-ref remote");
      b.append(icon(Cloud), name.slice(13));
    } else if (name.startsWith("tag: refs/tags/")) {
      b = el("span", "scm-ref tag");
      b.append(icon(Tag), name.slice(15));
    } else continue;
    out.push(b);
  }
  return out;
}

// ---------- tabs ----------

// Repo roots whose tabs need a refresh when next shown.
listen<{ root: string }>("git-changed", ({ payload: { root } }) => {
  for (const t of allTabs()) {
    if (!(t instanceof ScTab) || t.cwd !== root) continue;
    if (currentTab() === t) t.refresh();
    else t.stale = true;
  }
  if (root === badgeRoot) updateBadge();
});

const collapsed = new Set<string>(JSON.parse(localStorage.getItem("scmCollapsed") ?? "[]"));
const saveCollapsed = () => localStorage.setItem("scmCollapsed", JSON.stringify([...collapsed]));

class ScTab extends Tab {
  st: Status | null = null;
  stale = false;
  loading = false;
  again = false;
  busy = 0;
  graphRefs = "auto"; // "auto" (current branch + upstream), "all", or a branch name
  logKey = "";
  branches: Branch[] = [];

  progress = el("div", "scm-progress");
  body = el("div", "scm-body");
  msg = plain(el("textarea", "scm-msg"));
  groups = el("div", "scm-groups");
  graph = el("div", "scm-graph");
  refsBtn = el("button", "icon-btn scm-refs");
  statusBar = el("div", "scm-status");
  changes?: HTMLElement;

  constructor(root: string) {
    super(nextViewId(), root, `Source Control: ${baseName(root) || root}`);
    this.pane.classList.add("scm");
    const head = el("header", "scm-head");
    head.append(
      el("span", "scm-title", "Source Control"),
      el("span", "scm-repo", root.replace(/^\/Users\/[^/]+/, "~")),
      el("span", "scm-spacer"),
    );
    const more = iconBtn(Ellipsis, "More Actions…", () =>
      menu(more, [
        ["Pull", () => this.remote("git_pull")],
        ["Push", () => this.remote("git_push")],
        ["Fetch", () => this.remote("git_fetch")],
        "-",
        ["Checkout to…", () => this.checkout()],
        "-",
        ["Amend last commit", () => this.commit("amend")],
      ]),
    );
    head.append(more);
    this.pane.append(head, this.progress, this.body, this.statusBar);

    this.msg.rows = 1;
    this.msg.onkeydown = (ev) => {
      if (ev.metaKey && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && ev.code === "Enter") {
        ev.preventDefault();
        this.commit("commit");
      }
    };
    this.msg.oninput = () => {
      this.msg.classList.remove("invalid");
      this.fit();
    };
    this.refresh();
  }

  shown() {
    if (this.stale) this.refresh();
    this.msg.focus();
  }

  fit() {
    this.msg.style.height = "auto";
    this.msg.style.height = `${this.msg.scrollHeight + this.msg.offsetHeight - this.msg.clientHeight}px`;
  }

  async refresh() {
    if (this.loading) return void (this.again = true);
    this.loading = true;
    this.stale = false;
    try {
      const st = await invoke<Status | null>("git_status", { cwd: this.cwd });
      if (st) {
        invoke("git_watch", { root: st.root }).catch(console.warn);
        const [log, branches] = await Promise.all([
          invoke<Commit[]>("git_log", { cwd: st.root, limit: 200, refs: this.logRefs(st) }),
          invoke<Branch[]>("git_branches", { cwd: st.root }),
        ]);
        this.branches = branches;
        this.st = st;
        this.render(st, log);
      } else {
        this.st = null;
        this.renderNoRepo();
      }
    } catch (e) {
      errorToast(e);
    } finally {
      this.loading = false;
      if (this.again) {
        this.again = false;
        this.refresh();
      }
    }
  }

  logRefs(st: Status) {
    if (this.graphRefs === "all") return null;
    if (this.graphRefs !== "auto") return [this.graphRefs];
    return st.upstream ? ["HEAD", st.upstream] : ["HEAD"];
  }

  /** Runs a git command with the progress bar showing, then refreshes; errors show as a toast. */
  async op(fn: () => Promise<unknown>) {
    this.busy++;
    this.pane.classList.add("busy");
    try {
      await fn();
      return true;
    } catch (e) {
      errorToast(e);
      return false;
    } finally {
      if (!--this.busy) this.pane.classList.remove("busy");
      this.refresh();
    }
  }

  remote(cmd: "git_pull" | "git_push" | "git_fetch") {
    return this.op(() => invoke(cmd, { cwd: this.cwd }));
  }

  // ---------- actions ----------

  async commit(mode: "commit" | "amend" | "push") {
    const st = this.st;
    if (!st) return;
    const message = this.msg.value;
    if (!message.trim() && mode !== "amend") {
      this.msg.classList.add("invalid");
      this.msg.focus();
      return;
    }
    // Nothing staged: commit every tracked change (VS Code's smart commit).
    const all = !st.staged.length;
    const ok = await this.op(async () => {
      await invoke("git_commit", { cwd: this.cwd, message, amend: mode === "amend", all });
      this.msg.value = "";
      this.fit();
      if (mode === "push") await invoke("git_push", { cwd: this.cwd });
    });
    if (ok) this.msg.focus();
  }

  stage(paths: string[]) {
    return this.op(() => invoke("git_stage", { cwd: this.cwd, paths }));
  }

  unstage(paths: string[]) {
    return this.op(() => invoke("git_unstage", { cwd: this.cwd, paths }));
  }

  async discard(changes: Change[]) {
    if (!changes.length) return;
    const untracked = changes.filter((c) => c.status === "U").length;
    const what = changes.length === 1 ? `'${baseName(changes[0].path)}'` : `${changes.length} files`;
    const ok = await confirm(
      `Are you sure you want to discard changes in ${what}?` +
        (untracked ? `\n\n${untracked === 1 && changes.length === 1 ? "This file is" : `${untracked} untracked files are`} deleted. This can't be undone.` : ""),
      { title: "Discard changes", kind: "warning", okLabel: "Discard", cancelLabel: "Cancel" },
    );
    if (ok) await this.op(() => invoke("git_discard", { cwd: this.cwd, paths: changes.map((c) => c.path) }));
  }

  async checkout() {
    const st = this.st;
    if (!st) return;
    const locals = new Set(this.branches.filter((b) => !b.remote).map((b) => b.name));
    const items = this.branches.filter((b) => !b.remote || !locals.has(b.name.slice(b.name.indexOf("/") + 1)));
    const b = await pick(items, (b) => b.name, {
      title: "Checkout to",
      current: items.find((b) => b.name === st.branch),
      hint: (b) => (b.remote ? "remote branch" : b.name === st.branch ? "current" : ""),
    });
    // A remote branch checks out as a new local branch tracking it.
    if (b) await this.op(() => invoke("git_checkout", { cwd: this.cwd, branch: b.remote ? b.name.slice(b.name.indexOf("/") + 1) : b.name }));
  }

  async pickRefs() {
    const st = this.st;
    if (!st) return;
    const opts = ["auto", "all", ...this.branches.map((b) => b.name)];
    const v = await pick(opts, (o) => (o === "auto" ? "Auto" : o === "all" ? "All branches" : o), {
      title: "Show history for",
      current: this.graphRefs,
      hint: (o) => (o === "auto" ? "current branch and its upstream" : ""),
    });
    if (v === undefined) return;
    this.graphRefs = v;
    this.refresh();
  }

  goToCurrent() {
    const row = this.st?.head && this.graph.querySelector<HTMLElement>(`[data-hash="${this.st.head}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    row.classList.remove("flash");
    void row.offsetWidth; // restart the animation
    row.classList.add("flash");
  }

  // ---------- rendering ----------

  renderNoRepo() {
    this.changes = undefined;
    this.logKey = "";
    const box = el("div", "scm-empty");
    const init = el("button", "btn", "Initialize Repository");
    init.type = "button";
    init.onclick = () => this.op(() => invoke("git_init", { cwd: this.cwd }));
    box.append(el("p", "", "The folder isn't a Git repository."), init);
    this.body.replaceChildren(box);
    this.statusBar.replaceChildren();
  }

  section(key: string, title: string, tools: HTMLElement[], content: HTMLElement) {
    const sec = el("section", `scm-section ${key}`);
    const head = el("div", "scm-section-head");
    const chevron = el("span", "scm-chevron");
    const bar = el("span", "scm-tools");
    bar.append(...tools);
    bar.onclick = (ev) => ev.stopPropagation();
    head.append(chevron, el("span", "scm-section-title", title), bar);
    const sync = () => {
      const c = collapsed.has(key);
      sec.classList.toggle("collapsed", c);
      chevron.replaceChildren(icon(c ? ChevronRight : ChevronDown));
      this.body.classList.toggle(`no-${key}`, c);
    };
    head.onclick = () => {
      if (!collapsed.delete(key)) collapsed.add(key);
      saveCollapsed();
      sync();
    };
    content.classList.add("scm-section-body");
    sec.append(head, content);
    sync();
    return sec;
  }

  // Built once per repo; refreshes only replace the groups, graph rows, and status bar.
  skeleton() {
    const changesMore = iconBtn(Ellipsis, "More Actions…", () =>
      menu(changesMore, [
        ["Stage All Changes", () => this.st && this.stage([...this.st.unstaged, ...this.st.untracked, ...this.st.conflicts].map((c) => c.path))],
        ["Unstage All Changes", () => this.st && this.unstage(this.st.staged.map((c) => c.path))],
        ["Discard All Changes", () => this.st && this.discard([...this.st.unstaged, ...this.st.untracked])],
      ]),
    );
    const box = el("div", "scm-changes");
    const commitRow = el("div", "scm-commit");
    const commitBtn = el("button", "btn primary scm-commit-btn");
    commitBtn.type = "button";
    commitBtn.append(icon(Check), "Commit");
    commitBtn.onclick = () => this.commit("commit");
    const drop = el("button", "btn primary scm-commit-drop");
    drop.type = "button";
    drop.title = "More Commit Actions…";
    drop.append(icon(ChevronDown));
    drop.onclick = () =>
      menu(drop, [
        ["Commit", () => this.commit("commit")],
        ["Commit (Amend)", () => this.commit("amend")],
        ["Commit & Push", () => this.commit("push")],
      ]);
    commitRow.append(commitBtn, drop);
    box.append(this.msg, commitRow, this.groups);
    const changes = this.section("changes", "Changes", [
      iconBtn(Check, "Commit", () => this.commit("commit")),
      iconBtn(RefreshCw, "Refresh", () => this.refresh()),
      changesMore,
    ], box);

    this.refsBtn.type = "button";
    this.refsBtn.title = "History Item Reference";
    this.refsBtn.onclick = () => this.pickRefs();
    const graphMore = iconBtn(Ellipsis, "More Actions…", () =>
      menu(graphMore, [
        ["Checkout to…", () => this.checkout()],
        ["Show All Branches", () => ((this.graphRefs = "all"), this.refresh())],
        ["Show Current Branch (Auto)", () => ((this.graphRefs = "auto"), this.refresh())],
      ]),
    );
    const graph = this.section("graph", "Graph", [
      this.refsBtn,
      iconBtn(Crosshair, "Go to Current History Item", () => this.goToCurrent()),
      iconBtn(CloudDownload, "Fetch", () => this.remote("git_fetch")),
      iconBtn(ArrowDown, "Pull", () => this.remote("git_pull")),
      iconBtn(ArrowUp, "Push", () => this.remote("git_push")),
      iconBtn(RefreshCw, "Refresh", () => this.refresh()),
      graphMore,
    ], this.graph);

    const split = el("div", "scm-split");
    this.splitter(split, changes);
    this.body.replaceChildren(changes, split, graph);
    this.changes = changes;
  }

  // Drag the divider to share the height between Changes and Graph; persists, double-click resets.
  splitter(split: HTMLElement, changes: HTMLElement) {
    const set = (h: number) => (changes.style.flexBasis = `${Math.min(Math.max(h, 60), this.body.clientHeight - 60)}px`);
    const saved = Number(localStorage.getItem("scmSplit"));
    if (saved) set(saved);
    split.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      split.setPointerCapture(e.pointerId);
      document.body.classList.add("resizing-v");
      const move = (ev: PointerEvent) => set(ev.clientY - changes.getBoundingClientRect().top);
      split.addEventListener("pointermove", move);
      split.addEventListener("pointerup", () => {
        split.removeEventListener("pointermove", move);
        document.body.classList.remove("resizing-v");
        localStorage.setItem("scmSplit", String(changes.offsetHeight));
      }, { once: true });
    });
    split.addEventListener("dblclick", () => {
      changes.style.flexBasis = "";
      localStorage.removeItem("scmSplit");
    });
  }

  render(st: Status, log: Commit[]) {
    if (!this.changes) this.skeleton();
    this.msg.placeholder = `Message (⌘Enter to commit on "${st.branch ?? "detached HEAD"}")`;
    this.renderGroups(st);
    this.refsBtn.replaceChildren(
      el("span", "", this.graphRefs === "auto" ? "Auto" : this.graphRefs === "all" ? "All" : this.graphRefs),
      icon(ChevronDown),
    );
    const key = log.map((c) => c.hash + c.refs.join()).join() + st.head;
    if (key !== this.logKey) {
      this.logKey = key;
      this.renderGraph(st, log);
    }
    this.renderStatus(st);
  }

  renderGroups(st: Status) {
    const out: HTMLElement[] = [];
    const all = (cs: Change[]) => cs.map((c) => c.path);
    if (st.conflicts.length)
      out.push(...this.group("merge", "Merge Changes", st.conflicts, [iconBtn(Plus, "Stage All Merge Changes", () => this.stage(all(st.conflicts)))], (c) => [
        iconBtn(Plus, "Stage Changes (mark resolved)", () => this.stage([c.path])),
      ]));
    if (st.staged.length)
      out.push(...this.group("staged", "Staged Changes", st.staged, [iconBtn(Minus, "Unstage All Changes", () => this.unstage(all(st.staged)))], (c) => [
        iconBtn(Minus, "Unstage Changes", () => this.unstage([c.path])),
      ]));
    const work = [...st.unstaged, ...st.untracked].sort((a, b) => a.path.localeCompare(b.path));
    out.push(...this.group("work", "Changes", work, [
      iconBtn(Undo2, "Discard All Changes", () => this.discard(work)),
      iconBtn(Plus, "Stage All Changes", () => this.stage(all(work))),
    ], (c) => [
      iconBtn(Undo2, "Discard Changes", () => this.discard([c])),
      iconBtn(Plus, "Stage Changes", () => this.stage([c.path])),
    ]));
    this.groups.replaceChildren(...out);
  }

  group(key: string, title: string, list: Change[], tools: HTMLElement[], rowTools: (c: Change) => HTMLElement[]) {
    const id = `group:${key}`;
    const shut = collapsed.has(id);
    const head = el("div", "scm-group-head");
    const bar = el("span", "scm-tools");
    bar.append(...(list.length ? tools : []));
    bar.onclick = (ev) => ev.stopPropagation();
    head.append(icon(shut ? ChevronRight : ChevronDown), el("span", "scm-group-title", title), bar, el("span", "scm-count", String(list.length)));
    head.onclick = () => {
      if (!collapsed.delete(id)) collapsed.add(id);
      saveCollapsed();
      if (this.st) this.renderGroups(this.st);
    };
    if (shut) return [head];
    return [head, ...list.map((c) => this.row(c, rowTools(c)))];
  }

  row(c: Change, tools: HTMLElement[]) {
    const row = el("div", "scm-file");
    row.title = `${c.orig ? `${c.orig} → ` : ""}${c.path}`;
    const bar = el("span", "scm-tools");
    bar.append(iconBtn(ExternalLink, "Open in VSCodium", () =>
      invoke("open_in_codium", { path: `${this.cwd}/${c.path}` }).catch(errorToast)), ...tools);
    row.append(
      icon(File, "icon scm-file-icon"),
      el("span", "scm-file-name", baseName(c.path)),
      el("span", "scm-file-dir", dirName(c.path)),
      bar,
      el("span", `scm-letter s-${c.status}`, c.status),
    );
    return row;
  }

  renderGraph(st: Status, log: Commit[]) {
    if (!log.length) return this.graph.replaceChildren(el("div", "scm-none", "No commits yet"));
    const rows = layout(log);
    this.graph.replaceChildren(
      ...log.map((c, i) => {
        const row = el("div", "scm-commit-row");
        row.dataset.hash = c.hash;
        const date = new Date(c.date * 1000).toLocaleString();
        row.title = `${c.hash}\n${c.author} <${c.email}>\n${date}\n\n${c.message}`;
        row.append(
          graphSvg(rows[i], c.hash === st.head, c.parents.length > 1),
          el("span", "scm-subject", c.message.split("\n")[0]),
          ...badges(c.refs),
          el("span", "scm-author", c.author),
        );
        row.onclick = () => copy(c.hash).catch(errorToast);
        return row;
      }),
    );
  }

  renderStatus(st: Status) {
    const branch = el("button", "scm-status-btn");
    branch.type = "button";
    branch.title = "Checkout Branch/Tag…";
    branch.append(icon(GitBranch), st.branch ?? st.head?.slice(0, 8) ?? "detached");
    branch.onclick = () => this.checkout();
    const sync = el("button", "scm-status-btn");
    sync.type = "button";
    if (st.upstream) {
      sync.title = `Synchronize Changes with ${st.upstream} (pull, then push)`;
      sync.append(icon(RefreshCw), `${st.behind}↓ ${st.ahead}↑`);
      sync.onclick = () => this.op(async () => {
        await invoke("git_pull", { cwd: this.cwd });
        await invoke("git_push", { cwd: this.cwd });
      });
    } else {
      sync.title = "Publish Branch";
      sync.append(icon(CloudUpload), "Publish Branch");
      sync.onclick = () => this.remote("git_push");
    }
    if (!st.branch) sync.hidden = true;
    this.statusBar.replaceChildren(branch, sync);
  }
}

// ---------- activity bar ----------

const bar = document.querySelector<HTMLElement>("#activity-bar")!;
const badge = el("span", "activity-badge");
const barBtn = iconBtn(GitBranch, "", toggle);
barBtn.append(badge);
const tip = () => (barBtn.title = `Source Control (${label(keys.sourceControl)})`);
tip();
document.addEventListener("keys-changed", tip);
bar.append(barBtn);
bar.hidden = false;

/** Opens (or focuses) Source Control for the active tab's repo; closes it when it's the active tab. */
async function toggle() {
  const cur = currentTab();
  if (cur instanceof ScTab) return cur.close();
  if (!cur) return errorToast("Open a thread first: Source Control shows the active thread's repository.");
  const st = await invoke<Status | null>("git_status", { cwd: cur.cwd }).catch(errorToast);
  if (st === undefined) return;
  const root = st?.root ?? cur.cwd;
  const existing = allTabs().find((t) => t instanceof ScTab && t.cwd === root);
  if (existing) showTab(existing);
  else addView(new ScTab(root));
}

// The badge counts changed files in the active tab's repo.
let badgeCwd: string | undefined;
let badgeRoot: string | undefined;
let counting = false;
let recount = false;
async function updateBadge() {
  if (counting) return void (recount = true);
  counting = true;
  try {
    const st = badgeCwd ? await invoke<Status | null>("git_status", { cwd: badgeCwd }).catch(() => null) : null;
    badgeRoot = st?.root;
    if (st) invoke("git_watch", { root: st.root }).catch(console.warn);
    const n = st ? changeCount(st) : 0;
    badge.textContent = n > 999 ? "999+" : String(n);
    badge.hidden = !n;
  } finally {
    counting = false;
    if (recount) {
      recount = false;
      updateBadge();
    }
  }
}
document.addEventListener("tab-state", () => {
  const cur = currentTab();
  barBtn.classList.toggle("on", cur instanceof ScTab);
  if (cur?.cwd === badgeCwd) return;
  badgeCwd = cur?.cwd;
  updateBadge();
});
badge.hidden = true;

document.addEventListener(
  "keydown",
  (ev) => {
    if (!matches(ev, "sourceControl") || document.querySelector("dialog[open]")) return;
    ev.preventDefault();
    ev.stopPropagation();
    toggle();
  },
  true,
);
