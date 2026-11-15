// Markdown preview tabs (desktop only): a .md file rendered like chat replies, re-read every second while shown.
// Opened from the activity-bar icon or Cmd+M (cycles the active thread's root .md files, todo.md first) or a tool card's Preview button (`open-markdown`).
import { FileText, createElement } from "lucide";
import { Tab, addView, allTabs, currentTab, nextViewId, renderMd, showTab } from "./chat";
import { el } from "./dom";
import { matches } from "./keys";
import { errorToast } from "./toast";
import { invoke } from "./transport";

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

class MdTab extends Tab {
  body = el("div", "md md-doc");
  text?: string;
  timer: number;

  constructor(public path: string) {
    super(nextViewId(), dirOf(path), path.split("/").pop() || path);
    this.btn.title = path;
    const scroll = el("div", "log");
    const inner = el("div", "log-inner");
    inner.append(this.body);
    scroll.append(inner);
    this.pane.append(scroll);
    // Relative links to other markdown files open in their own preview.
    this.body.addEventListener("click", (ev) => {
      const href = (ev.target as HTMLElement).closest?.("a")?.getAttribute("href");
      if (href && !/^[a-z]+:/i.test(href) && /\.(md|markdown)$/i.test(href)) openMd(href.startsWith("/") ? href : `${this.cwd}/${href}`);
    });
    this.timer = window.setInterval(() => currentTab() === this && !document.hidden && this.load(), 1000);
  }

  async load() {
    let text: string;
    try {
      text = await invoke<string>("read_text_file", { path: this.path });
    } catch (e) {
      text = `> **Can't read this file.** ${String(e)}`;
    }
    if (text === this.text) return;
    this.text = text;
    renderMd(this.body, text);
  }

  /** Shows another file in this tab. */
  setPath(path: string) {
    this.path = path;
    this.btn.title = path;
    this.label.textContent = path.split("/").pop() || path;
    this.text = undefined;
    this.load();
  }

  shown() {
    this.load();
  }

  close() {
    clearInterval(this.timer);
    super.close();
  }
}

/** Opens (or focuses) the preview of `path`. */
export function openMd(path: string) {
  const t = allTabs().find((t) => t instanceof MdTab && t.path === path);
  if (t) showTab(t);
  else addView(new MdTab(path));
}

document.addEventListener("open-markdown", (ev) => openMd((ev as CustomEvent<string>).detail));

// ---------- activity bar ----------

const bar = document.querySelector<HTMLElement>("#activity-bar")!;
const barBtn = el("button", "icon-btn");
barBtn.type = "button";
barBtn.title = "Preview the project's .md files (click again for the next one)";
barBtn.append(createElement(FileText, { class: "icon" }));
bar.append(barBtn);
bar.hidden = false;

// The .md files in `dir`, todo.md first, then alphabetical.
async function mdFiles(dir: string): Promise<string[]> {
  const names = await invoke<string[]>("list_md_files", { dir }).catch(() => [] as string[]);
  const rank = (n: string) => (n.toLowerCase() === "todo.md" ? 0 : 1);
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { sensitivity: "base" }));
  return names.map((n) => `${dir}/${n}`);
}

// Opens the active thread's first root .md file; on a preview, shows the next one, closing after the last.
async function cycle() {
  const cur = currentTab();
  if (!cur) return errorToast("Open a thread first: this previews the active thread's .md files.");
  const files = await mdFiles(cur.cwd);
  if (cur instanceof MdTab) {
    const next = files[files.indexOf(cur.path) + 1];
    return next ? cur.setPath(next) : cur.close();
  }
  if (!files.length) return errorToast(`No .md files in ${cur.cwd}`);
  openMd(files[0]);
}
barBtn.onclick = cycle;

document.addEventListener(
  "keydown",
  (ev) => {
    if (!matches(ev, "markdown") || document.querySelector("dialog[open]")) return;
    ev.preventDefault();
    ev.stopPropagation();
    cycle();
  },
  true,
);

document.addEventListener("tab-state", () => barBtn.classList.toggle("on", currentTab() instanceof MdTab));
