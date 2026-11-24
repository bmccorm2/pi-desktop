import { Archive, ArchiveRestore, ChevronDown, ChevronRight, Code, CodeXml, FolderClosed, FolderOpen, Menu, MessageSquare, Plus, SquarePen, Terminal, X, createElement } from "lucide";
import { activeFile, activeTab, attachTabs, chatActive, closeSession, openSession, sessionStates, showLastChat, syncTitles, unreadFiles } from "./chat";
import { el } from "./dom";
import { matches } from "./keys";
import { setChatMode } from "./chat-view";
import { settings } from "./settings";
import { errorToast } from "./toast";
import "./tooltip";
import { TAURI, invoke, listen, openUrl, pickFolder } from "./transport";

if (TAURI) import("./badge"); // the Dock badge; a browser has none
// Host-only tools, not over web access; loaded in order so their activity-bar icons stack chat, terminal, Source Control, markdown.
if (TAURI) {
  // Chat icon: back to the last thread from a Source Control / preview tab.
  const b = el("button", "icon-btn");
  b.type = "button";
  b.title = "Chat";
  b.append(createElement(MessageSquare, { class: "icon" }));
  b.onclick = () => showLastChat() || errorToast("No thread open.");
  document.querySelector("#activity-bar")!.append(b);
  document.addEventListener("tab-state", () => b.classList.toggle("on", chatActive()));
}
if (TAURI) import("./terminal").then(() => import("./git")).then(() => import("./markdown"));

declare const __BUILD__: string; // set by vite.config.ts
document.querySelector("#build-stamp")!.textContent = __BUILD__;

interface Session { id: string; file: string; cwd: string; title: string; modified: number; named: boolean }
interface SessionList { recent: Session[]; archived: Session[] }
interface Folder extends SessionList { path: string }
interface Snapshot { folders: Folder[] }

const foldersEl = document.querySelector<HTMLElement>("#folders")!;
const openBtn = document.querySelector<HTMLElement>("#open-folder")!;

// Config changes refresh via the backend's `sessions-changed`, so no refresh here.
function button(label: string | Node, title: string, onClick: () => Promise<unknown>) {
  const b = el("button", "icon-btn");
  b.append(label);
  b.type = "button";
  b.title = title;
  b.onclick = async (ev) => {
    ev.stopPropagation();
    await onClick().catch(errorToast);
  };
  return b;
}

function ago(ms: number) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return `${Math.max(m, 0)}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

const collapsed = new Set<string>(JSON.parse(localStorage.getItem("collapsed") ?? "[]"));
const showArchived = new Set<string>(); // folder paths with Archived expanded
let last: Snapshot | undefined;
// Chat mode shows chat-app (src/chat-view.ts) over #main; a browser opens it in a new tab instead.
let mode = TAURI && localStorage.getItem("mode") === "chat" ? "chat" : "code";

function sessionRow(s: Session, archived: boolean) {
  const row = el("div", archived ? "session archived" : "session");
  row.title = s.title;
  row.dataset.id = s.id;
  row.dataset.file = s.file;
  row.append(el("span", "status"), el("span", "session-title", s.title), el("span", "session-age", ago(s.modified)));
  row.append(
    archived
      ? button(createElement(ArchiveRestore, { class: "icon" }), "Restore", () => invoke("archive_session", { id: s.id, archived: false }))
      : button(createElement(Archive, { class: "icon" }), "Archive", async () => {
          await invoke("archive_session", { id: s.id, archived: true });
          closeSession(s.file);
        }),
  );
  row.lastElementChild!.classList.add("row-action");
  row.onclick = () => openSession(s.cwd, s.file, s.title).catch(showError);
  return row;
}

// Recent rows, then a collapsible Archived list.
function sessionRows(key: string, list: SessionList, empty: string) {
  const rows = list.recent.map((s) => sessionRow(s, false));
  if (!rows.length) rows.push(el("div", "session empty-row", empty));
  if (list.archived.length) {
    const open = showArchived.has(key);
    const toggle = el("div", "session archived-toggle");
    toggle.append(createElement(open ? ChevronDown : ChevronRight, { class: "icon" }), el("span", "", "Archived"));
    toggle.onclick = () => {
      if (!showArchived.delete(key)) showArchived.add(key);
      if (last) render(last);
    };
    rows.push(toggle);
    if (open) rows.push(...list.archived.map((s) => sessionRow(s, true)));
  }
  return rows;
}

function folderBox(f: Folder) {
  const box = el("section", "folder");
  const head = el("div", "folder-head");
  head.title = f.path;
  let folderIcon = createElement(FolderOpen);
  const setCollapsed = (c: boolean) => {
    box.classList.toggle("collapsed", c);
    const next = createElement(c ? FolderClosed : FolderOpen, { class: "icon folder-icon" });
    folderIcon.replaceWith(next);
    folderIcon = next;
  };
  head.onclick = () => {
    if (!collapsed.delete(f.path)) collapsed.add(f.path);
    localStorage.setItem("collapsed", JSON.stringify([...collapsed]));
    setCollapsed(collapsed.has(f.path));
  };
  head.append(
    folderIcon,
    el("span", "folder-name", f.path.split("/").pop() || f.path),
    button(createElement(SquarePen, { class: "icon" }), "New session", () => openSession(f.path)),
  );
  // VSCodium opens on the host, so only offer it in the app, not over web access.
  if (TAURI) head.append(button(createElement(CodeXml, { class: "icon" }), "Open in VSCodium", () =>
    invoke("open_in_codium", { path: f.path }).catch(errorToast)));
  head.prepend(dragHandle(box));
  head.append(button(createElement(X, { class: "icon" }), "Close", () => invoke("close_folder", { path: f.path })));
  box.dataset.path = f.path;
  setCollapsed(collapsed.has(f.path));
  box.append(head, ...sessionRows(f.path, f, "No sessions"));
  return box;
}

// Drag a folder by its handle to reorder; the new order is saved on drop.
let dragging = false;
function dragHandle(box: HTMLElement) {
  const h = el("span", "icon-btn drag-handle");
  h.title = "Drag to reorder";
  h.append(createElement(Menu, { class: "icon" }));
  h.onclick = (e) => e.stopPropagation();
  h.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    // Window listeners, not pointer capture: moving the box in the DOM would drop the capture.
    dragging = true;
    box.classList.add("dragging");
    document.body.classList.add("reordering");
    const move = (ev: PointerEvent) => {
      const others = [...foldersEl.querySelectorAll<HTMLElement>(".folder")].filter((b) => b !== box);
      const next = others.find((b) => { const r = b.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
      const last = others[others.length - 1];
      if (next) { if (box.nextElementSibling !== next) next.before(box); }
      else if (last && last.nextElementSibling !== box) last.after(box);
    };
    const end = async () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      box.classList.remove("dragging");
      document.body.classList.remove("reordering");
      dragging = false;
      const paths = [...foldersEl.querySelectorAll<HTMLElement>(".folder")].map((b) => b.dataset.path!);
      // Success refreshes via `sessions-changed`; on failure, restore the saved order.
      await invoke("reorder_folders", { paths }).catch((e) => (console.error(e), refresh()));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  });
  return h;
}

function render(snap: Snapshot) {
  last = snap;
  document.querySelectorAll<HTMLElement>(".mode-switch button").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
  openBtn.hidden = mode !== "code";
  // chat-app has its own chat list.
  foldersEl.replaceChildren(...(mode === "chat" ? [] : snap.folders.map(folderBox)));
  applyStates();
  summarize(snap);
}

// Generate AI titles in the background for recent sessions that changed (named ones keep their name).
const summarized = new Map<string, number>(); // file -> modified when last asked
const allRecent = (snap: Snapshot) => snap.folders.flatMap((f) => f.recent);
function summarize(snap: Snapshot) {
  for (const s of allRecent(snap)) {
    if (s.named || summarized.get(s.file) === s.modified) continue;
    summarized.set(s.file, s.modified);
    invoke<string | null>("summary_refresh", { file: s.file })
      .then((t) => t && t !== s.title && refresh(), console.warn);
  }
}

// Mirror open tabs' state onto their sidebar rows (and sidebar titles onto tabs), and highlight the active tab's thread.
function applyStates() {
  const states = sessionStates();
  const current = activeFile();
  const unread = unreadFiles();
  foldersEl.querySelectorAll<HTMLElement>(".session[data-file]").forEach((row) => {
    row.classList.toggle("current", row.dataset.file === current);
    row.classList.toggle("unread", unread.has(row.dataset.file!));
    const s = states.get(row.dataset.file!);
    if (s) row.dataset.state = s;
    else delete row.dataset.state;
  });
  if (last) syncTitles(new Map(allRecent(last).map((s) => [s.file, s.title])));
}
document.addEventListener("tab-state", applyStates);

// Switching to another tab (or clicking a toast for one) shows Code. Tabs re-attached at load don't.
let lastTab: number | undefined;
let following = false;
function followTab() {
  const t = activeTab();
  if (!following || !t || t.id === lastTab) return;
  lastTab = t.id;
  setMode("code");
}
document.addEventListener("tab-state", followTab);
document.addEventListener("tab-focus", () => setMode("code"));

function setMode(m: string) {
  if (m === "chat" && !TAURI) return void openUrl(settings.chatUrl).catch(showError);
  if (m === mode) return;
  mode = m;
  localStorage.setItem("mode", mode);
  setChatMode(mode === "chat");
  if (last) render(last);
}
setChatMode(mode === "chat");

function showError(e: unknown) {
  console.error(e);
  foldersEl.replaceChildren(el("div", "error", String(e)));
}

// One scan at a time; a change during a scan triggers one more.
let pending = false;
let again = false;
async function refresh() {
  if (pending || dragging) return void (again = true);
  pending = true;
  try {
    render(await invoke<Snapshot>("list_folders"));
  } catch (e) {
    showError(e);
  } finally {
    pending = false;
    if (again) {
      again = false;
      refresh();
    }
  }
}

document.querySelector(".sidebar-brand")!.prepend(createElement(Terminal, { class: "icon" }));
openBtn.append(createElement(Plus, { class: "icon" }));
openBtn.addEventListener("click", async () => {
  const path = await pickFolder().catch(showError);
  if (!path) return;
  // Open the folder, then a new session in it.
  await invoke<string>("open_folder", { path }).then((p) => openSession(p)).catch(showError);
});

document.querySelectorAll<HTMLElement>(".mode-switch button").forEach((b) => {
  b.prepend(createElement(b.dataset.mode === "chat" ? MessageSquare : Code, { class: "icon" }));
  b.addEventListener("click", () => setMode(b.dataset.mode!));
});
document.addEventListener(
  "keydown",
  (ev) => {
    const m = matches(ev, "codeMode") ? "code" : matches(ev, "chatMode") ? "chat" : undefined;
    if (!m || document.querySelector("dialog[open]")) return;
    ev.preventDefault();
    ev.stopPropagation();
    setMode(m);
  },
  true,
);

// Drag the sidebar's inner edge to resize; width persists. Double-click resets.
const sidebar = document.querySelector<HTMLElement>("#sidebar")!;
const resizer = el("div", "sidebar-resizer");
sidebar.append(resizer);
const setWidth = (w: number) => (sidebar.style.width = `${Math.min(Math.max(w, 180), 480)}px`);
const savedWidth = Number(localStorage.getItem("sidebarWidth"));
if (savedWidth) setWidth(savedWidth);
resizer.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing");
  const move = (ev: PointerEvent) =>
    setWidth(document.body.classList.contains("sidebar-right") ? window.innerWidth - ev.clientX : ev.clientX);
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", () => {
    resizer.removeEventListener("pointermove", move);
    document.body.classList.remove("resizing");
    localStorage.setItem("sidebarWidth", String(sidebar.offsetWidth));
  }, { once: true });
});
resizer.addEventListener("dblclick", () => {
  sidebar.style.width = "";
  localStorage.removeItem("sidebarWidth");
});

// Narrow screens (phones): the sidebar is a drawer opened from the top bar; opening a thread closes it.
const navBtn = document.querySelector<HTMLElement>("#nav-btn")!;
navBtn.append(createElement(Menu, { class: "icon" }));
const setNav = (open: boolean) => document.body.classList.toggle("nav-open", open);
navBtn.onclick = () => setNav(!document.body.classList.contains("nav-open"));
document.querySelector<HTMLElement>("#nav-backdrop")!.onclick = () => setNav(false);
sidebar.addEventListener("click", (e) => {
  const t = e.target as Element;
  if (t.closest(".row-action")) return; // archive/restore stays in the drawer
  if (t.closest(".session[data-file], [title='New session']")) setNav(false);
}, true); // capture: row buttons stop propagation

listen("sessions-changed", refresh);
refresh();
attachTabs().catch(console.error).finally(() => {
  lastTab = activeTab()?.id;
  following = true;
});
