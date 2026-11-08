import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderClosed, FolderOpen, Plus, SquarePen, Star, createElement } from "lucide";
import { openSession, sessionStates } from "./chat";
import { el } from "./dom";

interface Session { id: string; file: string; cwd: string; title: string; modified: number }
interface SessionList { recent: Session[]; archived: Session[] }
interface Folder extends SessionList { path: string; starred: boolean }
interface Snapshot { folders: Folder[]; chats: SessionList }

const foldersEl = document.querySelector<HTMLElement>("#folders")!;

function button(label: string | Node, title: string, onClick: () => Promise<unknown>) {
  const b = el("button", "icon-btn");
  b.append(label);
  b.type = "button";
  b.title = title;
  b.onclick = async (ev) => {
    ev.stopPropagation();
    await onClick().catch(showError);
    refresh();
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

function render(snap: Snapshot) {
  foldersEl.replaceChildren(
    ...snap.folders.map((f) => {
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
      if (!f.starred) head.append(button("×", "Close", () => invoke("close_folder", { path: f.path })));
      setCollapsed(collapsed.has(f.path));
      box.append(head);
      for (const s of f.recent) {
        const row = el("div", "session");
        row.title = s.title;
        row.dataset.id = s.id;
        row.dataset.file = s.file;
        row.append(el("span", "status"), el("span", "session-title", s.title), el("span", "session-age", ago(s.modified)));
        row.onclick = () => openSession(s.cwd, s.file, s.title).catch(showError);
        box.append(row);
      }
      if (!f.recent.length) box.append(el("div", "session empty-row", "No sessions"));
      return box;
    }),
  );
  applyStates();
}

// Mirror open tabs' state onto their sidebar rows.
function applyStates() {
  const states = sessionStates();
  foldersEl.querySelectorAll<HTMLElement>(".session[data-file]").forEach((row) => {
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
  if (pending) return void (again = true);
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

const openBtn = document.querySelector("#open-folder")!;
openBtn.append(createElement(Plus, { class: "icon" }));
openBtn.addEventListener("click", async () => {
  const path = await open({ directory: true });
  if (typeof path === "string") {
    await invoke("open_folder", { path }).catch(showError);
    refresh();
  }
});

listen("sessions-changed", refresh);
refresh();
