// Git graph (desktop only): one tab per repo showing the commit graph. The activity-bar icon (or Ctrl+Shift+G) opens it for the active tab's repo. Backend: src-tauri/src/git.rs.
import { ChevronDown, Cloud, Crosshair, GitBranch, RefreshCw, Tag, createElement } from "lucide";
import { Tab, addView, allTabs, copy, currentTab, nextViewId, showTab } from "./chat";
import { el } from "./dom";
import { keys, label, matches } from "./keys";
import { pick } from "./picker";
import { errorToast } from "./toast";
import { invoke, listen } from "./transport";

interface Status { root: string; head: string | null; upstream: string | null; changes: number }
interface Commit { hash: string; parents: string[]; author: string; email: string; date: number; refs: string[]; message: string }
interface Branch { name: string; remote: boolean }

type Icon = typeof GitBranch;
const icon = (i: Icon, cls = "icon") => createElement(i, { class: cls });
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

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

listen<{ root: string }>("git-changed", ({ payload: { root } }) => {
  if (root === badgeRoot) updateBadge();
  for (const t of allTabs()) {
    if (!(t instanceof GraphTab) || t.cwd !== root) continue;
    if (currentTab() === t) t.refresh();
    else t.stale = true;
  }
});

class GraphTab extends Tab {
  st: Status | null = null;
  stale = false;
  loading = false;
  again = false;
  graphRefs = "auto"; // "auto" (current branch + upstream), "all", or a branch name
  logKey = "";
  branches: Branch[] = [];

  graph = el("div", "scm-graph");
  refsBtn = el("button", "icon-btn scm-refs");

  constructor(root: string) {
    super(nextViewId(), root, `Git Graph: ${baseName(root) || root}`);
    this.pane.classList.add("scm");
    const head = el("header", "scm-head");
    this.refsBtn.type = "button";
    this.refsBtn.title = "History Item Reference";
    this.refsBtn.onclick = () => this.pickRefs();
    head.append(
      el("span", "scm-title", "Git Graph"),
      el("span", "scm-repo", root.replace(/^\/Users\/[^/]+/, "~")),
      el("span", "scm-spacer"),
      this.refsBtn,
      iconBtn(Crosshair, "Go to Current History Item", () => this.goToCurrent()),
      iconBtn(RefreshCw, "Refresh", () => this.refresh()),
    );
    this.graph.classList.add("scm-body");
    this.pane.append(head, this.graph);
    this.refresh();
  }

  shown() {
    if (this.stale) this.refresh();
  }

  async refresh() {
    if (this.loading) return void (this.again = true);
    this.loading = true;
    this.stale = false;
    try {
      const st = await invoke<Status | null>("git_status", { cwd: this.cwd });
      this.st = st;
      if (st) {
        invoke("git_watch", { root: st.root }).catch(console.warn);
        const [log, branches] = await Promise.all([
          invoke<Commit[]>("git_log", { cwd: st.root, limit: 200, refs: this.logRefs(st) }),
          invoke<Branch[]>("git_branches", { cwd: st.root }),
        ]);
        this.branches = branches;
        this.render(st, log);
      } else {
        this.logKey = "";
        this.graph.replaceChildren(el("div", "scm-none", "The folder isn't a Git repository."));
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

  async pickRefs() {
    if (!this.st) return;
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

  render(st: Status, log: Commit[]) {
    this.refsBtn.replaceChildren(
      el("span", "", this.graphRefs === "auto" ? "Auto" : this.graphRefs === "all" ? "All" : this.graphRefs),
      icon(ChevronDown),
    );
    const key = log.map((c) => c.hash + c.refs.join()).join() + st.head;
    if (key === this.logKey) return;
    this.logKey = key;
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
}

// ---------- activity bar ----------

const bar = document.querySelector<HTMLElement>("#activity-bar")!;
const badge = el("span", "activity-badge");
const barBtn = iconBtn(GitBranch, "", toggle);
barBtn.append(badge);
badge.hidden = true;
const tip = () => (barBtn.title = `Git Graph (${label(keys.sourceControl)})`);
tip();
document.addEventListener("keys-changed", tip);
bar.append(barBtn);
bar.hidden = false;

/** Opens (or focuses) the graph for the active tab's repo; closes it when it's the active tab. */
async function toggle() {
  const cur = currentTab();
  if (cur instanceof GraphTab) return cur.close();
  if (!cur) return errorToast("Open a thread first: Git Graph shows the active thread's repository.");
  const st = await invoke<Status | null>("git_status", { cwd: cur.cwd }).catch(errorToast);
  if (st === undefined) return;
  const root = st?.root ?? cur.cwd;
  const existing = allTabs().find((t) => t instanceof GraphTab && t.cwd === root);
  if (existing) showTab(existing);
  else addView(new GraphTab(root));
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
    const n = st?.changes ?? 0;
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
  barBtn.classList.toggle("on", cur instanceof GraphTab);
  if (cur?.cwd === badgeCwd) return;
  badgeCwd = cur?.cwd;
  updateBadge();
});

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
