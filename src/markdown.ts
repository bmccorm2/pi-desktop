// Markdown preview tabs (desktop only): a .md file rendered like chat replies, re-read every second while shown.
// Opened from the activity-bar icon (the active thread's todo.md) or a tool card's Preview button (`open-markdown`).
import { FileText, createElement } from "lucide";
import { Tab, addView, allTabs, currentTab, nextViewId, renderMd, showTab } from "./chat";
import { el } from "./dom";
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
barBtn.title = "Preview todo.md";
barBtn.append(createElement(FileText, { class: "icon" }));
bar.append(barBtn);
bar.hidden = false;

// Opens the active thread's todo.md; closes the preview when it's the active tab.
barBtn.onclick = async () => {
  const cur = currentTab();
  if (cur instanceof MdTab) return cur.close();
  if (!cur) return errorToast("Open a thread first: this previews the active thread's todo.md.");
  const path = `${cur.cwd}/todo.md`;
  if ((await invoke("read_text_file", { path }).catch(() => null)) === null) return errorToast(`No todo.md in ${cur.cwd}`);
  openMd(path);
};

document.addEventListener("tab-state", () => barBtn.classList.toggle("on", currentTab() instanceof MdTab));
