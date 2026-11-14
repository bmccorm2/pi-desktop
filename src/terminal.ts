// Integrated terminal (desktop only): a bottom panel with one login shell per folder, showing the active tab's.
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
// Shown when following a tab switch into a folder with no shell yet; shells only spawn on an explicit open.
const idle = el("button", "terminal-idle link-btn");
idle.type = "button";
idle.onclick = () => show(true);
host.append(idle);
panel.append(resizer, head, host);
main.append(panel);

// Activity bar button (the strip opposite the sidebar); highlighted while the panel is open.
const bar = document.querySelector<HTMLElement>("#activity-bar")!;
const barBtn = btn(SquareTerminal, "", toggle);
const tip = () => {
  barBtn.title = `Terminal (${label(keys.terminal)})`;
  idle.textContent = `Start a terminal here (${label(keys.terminal)})`;
};
tip();
document.addEventListener("keys-changed", tip);
bar.append(barBtn);
bar.hidden = false;

const css = getComputedStyle(document.documentElement);
const v = (name: string) => css.getPropertyValue(name).trim();

// One shell per folder; the panel shows the active tab's ("" = home when no tab is open).
interface Shell { cwd: string; term: Terminal; fit: FitAddon; div: HTMLElement; id?: number; starting?: Promise<void> }
const shells = new Map<string, Shell>();
let cur: Shell | undefined;

// Let app shortcuts (toggle, tab cycling) and every ⌘ combo through to the page instead of the shell.
const isToggle = (ev: KeyboardEvent) =>
  matches(ev, "terminal") || (keys.terminal === "Ctrl+Backquote" && combo(ev) === "Ctrl+Shift+Backquote");

function shellFor(cwd: string): Shell {
  let sh = shells.get(cwd);
  if (sh) return sh;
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
  const div = el("div", "terminal-shell");
  host.append(div);
  term.open(div);
  const s: Shell = { cwd, term, fit, div };
  term.attachCustomKeyEventHandler((ev) => !(ev.metaKey || isToggle(ev) || matches(ev, "nextTab") || matches(ev, "prevTab")));
  term.onData((data) => s.id !== undefined && invoke("pty_write", { id: s.id, data }).catch(console.warn));
  term.onResize(({ cols, rows }) => s.id !== undefined && invoke("pty_resize", { id: s.id, cols, rows }).catch(console.warn));
  shells.set(cwd, s);
  return s;
}

// The folder's own shell, else the deepest open shell whose folder contains it (so previewing docs/x.md or a
// subfolder repo reuses the project's shell instead of spawning one per subfolder).
const near = (cwd: string) =>
  shells.get(cwd) ??
  [...shells.values()]
    .filter((s) => s.cwd && cwd.startsWith(s.cwd + "/"))
    .sort((a, b) => b.cwd.length - a.cwd.length)[0];

const byId = (id: number) => [...shells.values()].find((s) => s.id === id);
// pty.rs can emit output/exit before pty_spawn's reply sets s.id; buffer those while a spawn is pending
// and replay them once the id is known (else the first prompt is lost, or an instant exit leaves a dead shell).
const early = new Map<number, ((s: Shell) => void)[]>();
let spawning = 0;
const route = (id: number, f: (s: Shell) => void) => {
  const s = byId(id);
  if (s) f(s);
  else if (spawning) (early.get(id) ?? early.set(id, []).get(id)!).push(f);
};
listen<{ id: number; data: string }>("pty-output", ({ payload }) => route(payload.id, (s) => s.term.write(payload.data)));
listen<{ id: number }>("pty-exit", ({ payload }) => route(payload.id, exited));

function exited(s: Shell) {
  if (shells.get(s.cwd) !== s) return;
  s.term.dispose();
  s.div.remove();
  shells.delete(s.cwd);
  if (s === cur) {
    cur = undefined;
    show(false);
  }
}

function start(s: Shell) {
  spawning++;
  s.starting = invoke<number>("pty_spawn", { cwd: s.cwd || undefined, cols: s.term.cols, rows: s.term.rows })
    .then((n) => {
      s.id = n;
      const queued = early.get(n) ?? [];
      early.delete(n);
      for (const f of queued) f(s);
    })
    .catch((e) => s.term.write(`\r\n\x1b[31m${e}\x1b[0m\r\n`))
    .finally(() => {
      s.starting = undefined;
      if (!--spawning) early.clear();
    });
}

function show(on: boolean, focus = true) {
  panel.hidden = !on;
  barBtn.classList.toggle("on", on);
  if (!on) {
    // Back to the active thread's prompt.
    document.querySelector<HTMLElement>("#tab-content .pane:not([hidden]) textarea")?.focus();
    return;
  }
  const want = activeTab()?.cwd ?? "";
  // Following a tab (focus=false) only reuses an existing shell, so clicking through tabs doesn't spawn one per folder.
  cur = near(want) ?? (focus ? shellFor(want) : undefined);
  const cwd = cur?.cwd ?? want;
  for (const s of shells.values()) s.div.hidden = s !== cur;
  idle.hidden = !!cur;
  title.textContent = cwd ? cwd.replace(/^\/Users\/[^/]+/, "~") : "Terminal";
  title.title = cwd;
  if (!cur) return;
  cur.fit.fit();
  if (cur.id === undefined && !cur.starting) start(cur);
  if (focus) cur.term.focus();
}

// Follow the active tab's folder while the panel is open.
document.addEventListener("tab-state", () => {
  const cwd = activeTab()?.cwd ?? "";
  if (!panel.hidden && (!cur || (cwd !== cur.cwd && near(cwd) !== cur))) show(true, false);
});

// Open (or start the placeholder's shell) / hide.
function toggle() {
  show(!!panel.hidden || !cur);
}

function kill() {
  if (cur?.id !== undefined) invoke("pty_kill", { id: cur.id }).catch(console.warn);
  else show(false);
}

new ResizeObserver(() => !panel.hidden && cur?.fit.fit()).observe(host);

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
    toggle();
  },
  true,
);
