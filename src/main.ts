import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";

interface Session { id: string; file: string; cwd: string; title: string; modified: number }
interface SessionList { recent: Session[]; archived: Session[] }
interface Folder extends SessionList { path: string; starred: boolean }
interface Snapshot { folders: Folder[]; chats: SessionList }

const foldersEl = document.querySelector<HTMLElement>("#folders")!;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

function button(label: string, title: string, onClick: () => Promise<unknown>) {
  const b = el("button", "icon-btn", label);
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

function render(snap: Snapshot) {
  foldersEl.replaceChildren(
    ...snap.folders.map((f) => {
      const box = el("section", "folder");
      const head = el("div", "folder-head");
      head.title = f.path;
      head.append(
        el("span", "folder-name", f.path.split("/").pop() || f.path),
        button(f.starred ? "★" : "☆", f.starred ? "Unstar" : "Star", () =>
          invoke("star_folder", { path: f.path, starred: !f.starred })),
      );
      if (!f.starred) head.append(button("×", "Close", () => invoke("close_folder", { path: f.path })));
      box.append(head);
      for (const s of f.recent) {
        const row = el("div", "session");
        row.title = s.title;
        row.dataset.id = s.id;
        row.append(el("span", "session-title", s.title), el("span", "session-age", ago(s.modified)));
        box.append(row);
      }
      if (!f.recent.length) box.append(el("div", "session empty-row", "No sessions"));
      return box;
    }),
  );
}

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

document.querySelector("#open-folder")!.addEventListener("click", async () => {
  const path = await open({ directory: true });
  if (typeof path === "string") {
    await invoke("open_folder", { path }).catch(showError);
    refresh();
  }
});

listen("sessions-changed", refresh);
refresh();
