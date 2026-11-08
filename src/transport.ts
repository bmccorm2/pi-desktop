// Backend calls and events: Tauri IPC in the app, fetch + WebSocket in a browser (web access, src-tauri/src/web.rs).
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl as tauriOpenUrl } from "@tauri-apps/plugin-opener";

export const TAURI = "__TAURI_INTERNALS__" in window;

// The link from Settings → Web access carries the token in its fragment; keep it, then hide it.
const TOKEN = "webToken";
if (!TAURI) {
  const m = /[#&]token=([0-9a-f]+)/.exec(location.hash);
  if (m) {
    localStorage.setItem(TOKEN, m[1]);
    history.replaceState(null, "", location.pathname + location.search);
  }
}
const token = () => localStorage.getItem(TOKEN) ?? "";

function unauthorized() {
  document.body.replaceChildren(
    Object.assign(document.createElement("div"), {
      className: "web-denied",
      textContent: "Not authorized. Open the link from pi-desktop → Settings → Web access.",
    }),
  );
}

type Handler = (e: { payload: any }) => void;
const handlers = new Map<string, Set<Handler>>();
let wasOpen = false;
let ready: Promise<void> = Promise.resolve();

// Events stream over one socket. After a drop (app restarted, client lagged) the page reloads to resync.
function connect() {
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?token=${token()}`);
  ready = new Promise((done) => {
    sock.onopen = () => {
      if (wasOpen) location.reload();
      wasOpen = true;
      done();
    };
    sock.onclose = () => {
      done(); // never hang calls; they fail on their own
      setTimeout(connect, 2000);
    };
  });
  sock.onmessage = (m) => {
    const { event, payload } = JSON.parse(m.data);
    handlers.get(event)?.forEach((h) => h({ payload }));
  };
}
if (!TAURI) connect();

export async function invoke<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (TAURI) return tauriInvoke<T>(cmd, args);
  await ready; // subscribe before calling, so no event is missed
  const res = await fetch(`/api/${cmd}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token()}` },
    body: JSON.stringify(args),
  });
  if (res.status === 401) unauthorized();
  if (!res.ok) throw (await res.text()) || `${cmd}: HTTP ${res.status}`;
  return res.json();
}

export function listen<T>(event: string, fn: (e: { payload: T }) => void): Promise<() => void> {
  if (TAURI) return tauriListen<T>(event, fn);
  let set = handlers.get(event);
  if (!set) handlers.set(event, (set = new Set()));
  set.add(fn);
  return Promise.resolve(() => void set.delete(fn));
}

export function openUrl(url: string) {
  if (TAURI) return tauriOpenUrl(url);
  window.open(url, "_blank", "noopener");
  return Promise.resolve();
}

// The browser can't show the native folder dialog; type a path instead.
export async function pickFolder(): Promise<string | null> {
  if (TAURI) {
    const p = await open({ directory: true });
    return typeof p === "string" ? p : null;
  }
  return prompt("Folder path (e.g. ~/src/app)")?.trim() || null;
}
