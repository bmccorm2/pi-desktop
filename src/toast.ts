// Toasts (setting) when a session finishes or needs input: a native notification while the window is
// unfocused, an in-app toast while another tab is active. Clicking one focuses that tab.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { focusTab, tabInfo, tabStates, type State } from "./chat";
import { el } from "./dom";
import { settings } from "./settings";

const win = getCurrentWindow();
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
  stack.append(t);
  setTimeout(() => t.remove(), 6000);
}

document.addEventListener("tab-state", () => {
  const now = tabStates();
  for (const [id, s] of now) {
    const was = prev.get(id);
    if (!was || was === s || !settings.toasts) continue;
    const body = s === "needs-input" ? "Needs input" : s === "idle" && was === "running" ? "Finished" : undefined;
    const info = tabInfo(id);
    if (!body || !info || (focused && info.active)) continue;
    if (focused) inApp(id, info.title, body);
    else invoke("notify", { tab: id, title: info.title, body }).catch(console.warn);
  }
  prev = new Map<number, State>(now);
});

listen<number>("notification-click", ({ payload }) => focusTab(payload));
win.onFocusChanged(({ payload }) => (focused = payload));
win.isFocused().then((f) => (focused = f));
