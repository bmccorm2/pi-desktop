// Rebindable keyboard shortcuts (localStorage `keys`). A combo is "Ctrl+Alt+Shift+Cmd+<KeyboardEvent.code>"
// (modifiers in that order), which is also a valid Tauri menu accelerator.
import { TAURI, invoke } from "./transport";

export const ACTIONS = {
  send: ["Send prompt (steers while running)", "Enter"],
  queue: ["Queue prompt until the run finishes", "Alt+KeyQ"],
  stop: ["Stop the run", "Escape"],
  prevPrompt: ["Recall earlier prompt", "ArrowUp"],
  nextPrompt: ["Recall later prompt", "ArrowDown"],
  thinking: ["Cycle thinking level", "Shift+Tab"],
  model: ["Choose model", "Cmd+KeyL"],
  nextTab: ["Next tab (recent order)", "Ctrl+Tab"],
  prevTab: ["Previous tab (recent order)", "Ctrl+Shift+Tab"],
  "new-thread": ["New thread", "Cmd+KeyN"],
  "close-tab": ["Close tab", "Cmd+KeyW"],
  "archive-thread": ["Archive thread and close tab", "Cmd+KeyX"],
} as const;
export type Action = keyof typeof ACTIONS;

// Handled by native menu items (src-tauri/src/lib.rs TAB_ITEMS), not keydown.
const MENU: Action[] = ["new-thread", "close-tab", "archive-thread", "model"];

const defaults = () => Object.fromEntries(Object.entries(ACTIONS).map(([a, [, k]]) => [a, k])) as Record<Action, string>;
export const keys: Record<Action, string> = { ...defaults(), ...JSON.parse(localStorage.getItem("keys") ?? "{}") };
if (keys["archive-thread"] === "Cmd+Shift+KeyX") keys["archive-thread"] = "Cmd+KeyX"; // old default, saved with any rebind

export function combo(ev: KeyboardEvent) {
  const mods = [ev.ctrlKey && "Ctrl", ev.altKey && "Alt", ev.shiftKey && "Shift", ev.metaKey && "Cmd"].filter(Boolean);
  return [...mods, ev.code === "NumpadEnter" ? "Enter" : ev.code].join("+");
}

export const isModifier = (ev: KeyboardEvent) => ["Control", "Alt", "Shift", "Meta"].includes(ev.key);

export const matches = (ev: KeyboardEvent, a: Action) => !!keys[a] && combo(ev) === keys[a];

/** True while any non-Shift modifier of `a`'s combo is still held (ends a Ctrl+Tab cycle on release). */
export function held(ev: KeyboardEvent, a: Action) {
  const k = keys[a];
  return (k.includes("Ctrl+") && ev.ctrlKey) || (k.includes("Alt+") && ev.altKey) || (k.includes("Cmd+") && ev.metaKey);
}

const SYM: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Cmd: "⌘" };
const KEY: Record<string, string> = { Enter: "↩", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Backspace: "⌫" };
export function label(c: string) {
  if (!c) return "—";
  const parts = c.split("+");
  const code = parts.pop()!;
  return parts.map((m) => SYM[m]).join("") + (KEY[code] ?? code.replace(/^(Key|Digit)/, ""));
}

/** Pushes menu shortcuts to the native menu; `off` clears them (while recording a new combo). */
export function syncMenu(off = false) {
  if (!TAURI) return; // no native menu in a browser; chat.ts handles these keys
  for (const id of MENU) invoke("set_accelerator", { id, accel: off ? null : keys[id] || null }).catch(console.warn);
}

function save() {
  localStorage.setItem("keys", JSON.stringify(keys));
  syncMenu();
  document.dispatchEvent(new Event("keys-changed"));
}

/** Binds `c` to `a`, unbinding any other action that had it. */
export function setKey(a: Action, c: string) {
  for (const k of Object.keys(keys) as Action[]) if (keys[k] === c) keys[k] = "";
  keys[a] = c;
  save();
}

export function resetKeys() {
  Object.assign(keys, defaults());
  save();
}

syncMenu();
