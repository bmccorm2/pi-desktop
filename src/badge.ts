// Dock badge (setting): counts sessions that finished while the window was unfocused, until it is focused again.
// Otherwise shows "…" while any session is running.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { tabStates, type State } from "./chat";
import { settings } from "./settings";

const win = getCurrentWindow();
let focused = document.hasFocus();
let prev = new Map<number, State>();
const done = new Set<number>(); // tabs that finished while unfocused, until focus returns
let shown: string | undefined;

function update() {
  const now = tabStates();
  for (const [id, s] of now) {
    const was = prev.get(id);
    if (s === "idle" && was && was !== "idle" && !focused && settings.badgeDone) done.add(id);
  }
  for (const id of done) if (!now.has(id)) done.delete(id);
  prev = now;
  const running = [...now.values()].includes("running");
  const label = done.size ? String(done.size) : running ? "…" : undefined;
  if (label === shown) return;
  shown = label;
  win.setBadgeLabel(label).catch(console.warn);
}

document.addEventListener("tab-state", update);
document.addEventListener("settings-changed", () => {
  if (!settings.badgeDone) done.clear();
  update();
});
win.onFocusChanged(({ payload }) => {
  focused = payload;
  if (focused) done.clear();
  update();
});
win.isFocused().then((f) => (focused = f));
update();
