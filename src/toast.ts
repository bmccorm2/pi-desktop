// Toasts (setting) when a session finishes or needs input: a native notification while the window is
// unfocused or in Chat mode, an in-app toast while another tab is active. Clicking one focuses that tab.
// In a browser (web access) the native notification is a browser one.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { focusTab, tabInfo, tabStates, type State } from "./chat";
import { chatMode } from "./chat-view";
import { el } from "./dom";
import { settings } from "./settings";
import { TAURI, invoke, listen } from "./transport";

let focused = document.hasFocus();
let prev = tabStates();
const stack = el("div", "toasts");
document.body.append(stack);

function inApp(tab: number, title: string, body: string) {
  const t = el("button", "toast");
  t.type = "button";
  t.dataset.tab = String(tab);
  t.append(el("span", "toast-title", title), el("span", "toast-body", body));
  t.onclick = () => {
    focusTab(tab);
    t.remove();
  };
  stack.querySelector(`[data-tab="${tab}"]`)?.remove(); // newest per tab only
  stack.prepend(t); // newest on top
  setTimeout(() => t.remove(), 6000);
}

// Error from a per-item action (e.g. VSCodium missing), without wiping the folder list.
export function errorToast(e: unknown) {
  console.error(e);
  const t = el("button", "toast");
  t.type = "button";
  t.append(el("span", "toast-title", "Error"), el("span", "toast-body", String(e)));
  t.onclick = () => t.remove();
  stack.prepend(t);
  setTimeout(() => t.remove(), 6000);
}

document.addEventListener("tab-state", () => {
  const now = tabStates();
  for (const [id, s] of now) {
    const was = prev.get(id);
    if (!was || was === s || !settings.toasts) continue;
    const body = s === "needs-input" ? "Needs input" : s === "idle" && was === "running" ? "Finished" : undefined;
    const info = tabInfo(id);
    // In Chat mode the tabs (and in-app toasts) are under the chat view: notify as if unfocused.
    const seen = focused && !chatMode();
    if (!body || !info || (seen && info.active)) continue;
    if (seen) inApp(id, info.title, body);
    else if (TAURI) invoke("notify", { tab: id, title: info.title, body, sound: settings.sound }).catch(console.warn);
    else browserNotify(id, info.title, body);
  }
  prev = new Map<number, State>(now);
});

function browserNotify(tab: number, title: string, body: string) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const n = new Notification(title, { body, tag: String(tab) });
  n.onclick = () => {
    window.focus();
    focusTab(tab);
    n.close();
  };
}

if (TAURI) {
  const win = getCurrentWindow();
  listen<number>("notification-click", ({ payload }) => focusTab(payload));
  win.onFocusChanged(({ payload }) => (focused = payload));
  win.isFocused().then((f) => (focused = f));
} else {
  addEventListener("focus", () => (focused = true));
  addEventListener("blur", () => (focused = false));
  // Permission prompts need a user gesture: ask on the first click while toasts are on.
  const ask = () => {
    if (settings.toasts && "Notification" in window && Notification.permission === "default") Notification.requestPermission();
  };
  document.addEventListener("click", ask, { once: true });
  document.addEventListener("settings-changed", ask);
}
