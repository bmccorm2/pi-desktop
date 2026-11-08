import { Archive, ArchiveRestore, ChevronDown, ChevronRight, Code, FolderClosed, FolderOpen, Menu, MessageSquare, Plus, SquarePen, Star, createElement } from "lucide";
import { activeFile, attachTabs, closeSession, openSession, sessionStates } from "./chat";
import { el } from "./dom";
import "./settings";
import "./toast";
import "./tooltip";
import { TAURI, invoke, listen, pickFolder } from "./transport";

if (TAURI) import("./badge"); // the Dock badge; a browser has none

interface Session { id: string; file: string; cwd: string; title: string; modified: number; named: boolean }
interface SessionList { recent: Session[]; archived: Session[] }
interface Folder extends SessionList { path: string; starred: boolean }
interface Snapshot { folders: Folder[]; chats: SessionList; chat_dir: string }

const foldersEl = document.querySelector<HTMLElement>("#folders")!;
const openBtn = document.querySelector<HTMLElement>("#open-folder")!;
const newChatBtn = document.querySelector<HTMLElement>("#new-chat")!;

// Config changes refresh via the backend's `sessions-changed`, so no refresh here.
function button(label: string | Node, title: string, onClick: () => Promise<unknown>) {
  const b = el("button", "icon-btn");
  b.append(label);
  b.type = "button";
  b.title = title;
  b.onclick = async (ev) => {
    ev.stopPropagation();
    await onClick().catch(showError);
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
const showArchived = new Set<string>(); // folder paths (or chat dir) with Archived expanded
let last: Snapshot | undefined;
let mode = localStorage.getItem("mode") === "chat" ? "chat" : "code";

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
    button(createElement(Star, { class: f.starred ? "icon star on" : "icon star" }), f.starred ? "Unstar" : "Star", () =>
      invoke("star_folder", { path: f.path, starred: !f.starred })),
  );
  if (f.starred) head.prepend(dragHandle(box));
  else head.append(button("×", "Close", () => invoke("close_folder", { path: f.path })));
  box.dataset.path = f.path;
  box.classList.toggle("starred", f.starred);
  setCollapsed(collapsed.has(f.path));
  box.append(head, ...sessionRows(f.path, f, "No sessions"));
  return box;
}

// Drag a starred folder by its handle to reorder; the new order is saved on drop.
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
      const others = [...foldersEl.querySelectorAll<HTMLElement>(".folder.starred")].filter((b) => b !== box);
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
      const paths = [...foldersEl.querySelectorAll<HTMLElement>(".folder.starred")].map((b) => b.dataset.path!);
      // Success refreshes via `sessions-changed`; on failure, restore the saved order.
      await invoke("reorder_starred", { paths }).catch((e) => (console.error(e), refresh()));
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
  newChatBtn.hidden = mode !== "chat";
  if (mode === "chat") {
    const box = el("section", "folder chats");
    box.append(...sessionRows(snap.chat_dir, snap.chats, "No chats"));
    foldersEl.replaceChildren(box);
  } else foldersEl.replaceChildren(...snap.folders.map(folderBox));
  applyStates();
  summarize(snap);
}

// Generate AI titles in the background for recent sessions that changed (named ones keep their name).
const summarized = new Map<string, number>(); // file -> modified when last asked
function summarize(snap: Snapshot) {
  for (const s of [...snap.folders.flatMap((f) => f.recent), ...snap.chats.recent]) {
    if (s.named || summarized.get(s.file) === s.modified) continue;
    summarized.set(s.file, s.modified);
    invoke<string | null>("summary_refresh", { file: s.file })
      .then((t) => t && t !== s.title && refresh(), console.warn);
  }
}

// Mirror open tabs' state onto their sidebar rows, and highlight the active tab's thread.
function applyStates() {
  const states = sessionStates();
  const current = activeFile();
  foldersEl.querySelectorAll<HTMLElement>(".session[data-file]").forEach((row) => {
    row.classList.toggle("current", row.dataset.file === current);
    const s = states.get(row.dataset.file!);
    if (s) row.dataset.state = s;
    else delete row.dataset.state;
  });
}
document.addEventListener("tab-state", applyStates);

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

openBtn.append(createElement(Plus, { class: "icon" }));
openBtn.addEventListener("click", async () => {
  const path = await pickFolder().catch(showError);
  if (path) await invoke("open_folder", { path }).catch(showError);
});

newChatBtn.append(createElement(SquarePen, { class: "icon" }));
newChatBtn.addEventListener("click", () => last && openSession(last.chat_dir).catch(showError));

document.querySelectorAll<HTMLElement>(".mode-switch button").forEach((b) => {
  b.prepend(createElement(b.dataset.mode === "chat" ? MessageSquare : Code, { class: "icon" }));
  b.addEventListener("click", () => {
    mode = b.dataset.mode!;
    localStorage.setItem("mode", mode);
    if (last) render(last);
  });
});

// Drag the sidebar's right edge to resize; width persists. Double-click resets.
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
  const move = (ev: PointerEvent) => setWidth(ev.clientX);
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
  if (t.closest(".session[data-file], #new-chat, [title='New session']")) setNav(false);
}, true); // capture: row buttons stop propagation

listen("sessions-changed", refresh);
refresh();
attachTabs().catch(console.error);
