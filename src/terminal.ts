// Integrated terminal (desktop only): a bottom panel running a login shell in the active tab's folder.
// Ctrl+` (or Ctrl+~) toggles it. Backend: src-tauri/src/pty.rs.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { SquareTerminal, Trash2, X, createElement } from "lucide";
import { activeTab } from "./chat";
import { el } from "./dom";
import { combo, keys, label, matches } from "./keys";
import { invoke, listen } from "./transport";

const main = document.querySelector<HTMLElement>(".main-col")!;
const panel = el("section", "terminal-panel");
panel.hidden = true;
const resizer = el("div", "terminal-resizer");
const head = el("header", "terminal-head");
const title = el("span", "terminal-title", "Terminal");
const host = el("div", "terminal-host");
const btn = (icon: typeof X, tip: string, fn: () => void) => {
  const b = el("button", "icon-btn");
  b.type = "button";
  b.title = tip;
  b.append(createElement(icon, { class: "icon" }));
  b.onclick = fn;
  return b;
};
head.append(title, btn(Trash2, "Kill terminal", kill), btn(X, "Hide panel", () => show(false)));
panel.append(resizer, head, host);
main.append(panel);

// Activity bar button (the strip opposite the sidebar); highlighted while the panel is open.
const bar = document.querySelector<HTMLElement>("#activity-bar")!;
const barBtn = btn(SquareTerminal, "", () => show(!!panel.hidden));
const tip = () => (barBtn.title = `Terminal (${label(keys.terminal)})`);
tip();
document.addEventListener("keys-changed", tip);
bar.append(barBtn);
bar.hidden = false;

const css = getComputedStyle(document.documentElement);
const v = (name: string) => css.getPropertyValue(name).trim();
const term = new Terminal({
  fontFamily: "ui-monospace, Menlo, monospace",
  fontSize: 12,
  cursorBlink: true,
  macOptionIsMeta: true,
  scrollback: 5000,
  theme: { background: v("--bg"), foreground: v("--text"), cursor: v("--accent"), selectionBackground: "#3a4a63" },
});
const fit = new FitAddon();
term.loadAddon(fit);
let opened = false;
let id: number | undefined;
let starting: Promise<void> | undefined;

// Let app shortcuts (toggle, tab cycling) and every ⌘ combo through to the page instead of the shell.
const isToggle = (ev: KeyboardEvent) =>
  matches(ev, "terminal") || (keys.terminal === "Ctrl+Backquote" && combo(ev) === "Ctrl+Shift+Backquote");
term.attachCustomKeyEventHandler((ev) => !(ev.metaKey || isToggle(ev) || matches(ev, "nextTab") || matches(ev, "prevTab")));
term.onData((data) => id !== undefined && invoke("pty_write", { id, data }).catch(console.warn));
term.onResize(({ cols, rows }) => id !== undefined && invoke("pty_resize", { id, cols, rows }).catch(console.warn));

listen<{ id: number; data: string }>("pty-output", ({ payload }) => payload.id === id && term.write(payload.data));
listen<{ id: number }>("pty-exit", ({ payload }) => {
  if (payload.id !== id) return;
  id = undefined;
  term.reset();
  show(false);
});

function start() {
  const cwd = activeTab()?.cwd;
  title.textContent = cwd ? cwd.replace(/^\/Users\/[^/]+/, "~") : "Terminal";
  title.title = cwd ?? "";
  starting = invoke<number>("pty_spawn", { cwd, cols: term.cols, rows: term.rows })
    .then((n) => void (id = n))
    .catch((e) => term.write(`\r\n\x1b[31m${e}\x1b[0m\r\n`))
    .finally(() => (starting = undefined));
}

function show(on: boolean) {
  panel.hidden = !on;
  barBtn.classList.toggle("on", on);
  if (!on) {
    // Back to the active thread's prompt.
    document.querySelector<HTMLElement>("#tab-content .pane:not([hidden]) textarea")?.focus();
    return;
  }
  if (!opened) {
    term.open(host);
    opened = true;
  }
  fit.fit();
  if (id === undefined && !starting) start();
  term.focus();
}

function kill() {
  if (id !== undefined) invoke("pty_kill", { id }).catch(console.warn);
  else show(false);
}

new ResizeObserver(() => !panel.hidden && fit.fit()).observe(host);

// Drag the top edge to resize; height persists. Double-click resets.
const setHeight = (h: number) => (panel.style.height = `${Math.min(Math.max(h, 80), main.clientHeight - 120)}px`);
const saved = Number(localStorage.getItem("terminalHeight"));
if (saved) setHeight(saved);
resizer.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing-v");
  const move = (ev: PointerEvent) => setHeight(main.getBoundingClientRect().bottom - ev.clientY);
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", () => {
    resizer.removeEventListener("pointermove", move);
    document.body.classList.remove("resizing-v");
    localStorage.setItem("terminalHeight", String(panel.offsetHeight));
  }, { once: true });
});
resizer.addEventListener("dblclick", () => {
  panel.style.height = "";
  localStorage.removeItem("terminalHeight");
});

document.addEventListener(
  "keydown",
  (ev) => {
    if (!isToggle(ev) || document.querySelector("dialog[open]")) return;
    ev.preventDefault();
    ev.stopPropagation();
    show(!!panel.hidden);
  },
  true,
);
