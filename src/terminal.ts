// Integrated terminal (desktop only): a bottom panel with one login shell per tab, shown only on tabs that opened one.
// Ctrl+` (or Ctrl+~) toggles it. Backend: src-tauri/src/pty.rs.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { SquareTerminal, Trash2, X, createElement } from "lucide";
import { Tab, allTabs, currentTab } from "./chat";
import { el } from "./dom";
import { combo, keys, label, matches } from "./keys";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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
head.append(title, btn(Trash2, "Kill terminal", () => kill()), btn(X, "Hide panel", hide));
panel.append(resizer, head, host);
main.append(panel);

// Activity bar button (the strip opposite the sidebar); highlighted while the panel is open.
const bar = document.querySelector<HTMLElement>("#activity-bar")!;
const barBtn = btn(SquareTerminal, "", toggle);
const tip = () => (barBtn.title = `Terminal (${label(keys.terminal)})`);
tip();
document.addEventListener("keys-changed", tip);
bar.append(barBtn);
bar.hidden = false;

const css = getComputedStyle(document.documentElement);
const v = (name: string) => css.getPropertyValue(name).trim();

// One shell per tab (undefined = no tab open, in the home folder). `open` is false while the tab's panel is hidden.
interface Shell { tab?: Tab; cwd: string; open: boolean; term: Terminal; fit: FitAddon; div: HTMLElement; id?: number; starting?: Promise<void> }
const shells = new Map<Tab | undefined, Shell>();
let cur: Shell | undefined; // the shell on screen

// Let app shortcuts (toggle, tab cycling) and every ⌘ combo through to the page instead of the shell.
const isToggle = (ev: KeyboardEvent) =>
  matches(ev, "terminal") || (keys.terminal === "Ctrl+Backquote" && combo(ev) === "Ctrl+Shift+Backquote");

function create(tab?: Tab): Shell {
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
  const s: Shell = { tab, cwd: tab?.cwd ?? "", open: true, term, fit, div };
  term.attachCustomKeyEventHandler((ev) => !(ev.metaKey || isToggle(ev) || matches(ev, "nextTab") || matches(ev, "prevTab")));
  term.onData((data) => s.id !== undefined && invoke("pty_write", { id: s.id, data }).catch(console.warn));
  term.onResize(({ cols, rows }) => s.id !== undefined && invoke("pty_resize", { id: s.id, cols, rows }).catch(console.warn));
  shells.set(tab, s);
  return s;
}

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
listen<{ id: number }>("pty-exit", ({ payload }) => route(payload.id, remove));

function remove(s: Shell) {
  if (shells.get(s.tab) !== s) return;
  shells.delete(s.tab);
  const shown = s === cur;
  sync();
  s.term.dispose();
  s.div.remove();
  if (shown) focusPrompt();
}

function kill(s = cur) {
  if (!s) return;
  if (s.id !== undefined) invoke("pty_kill", { id: s.id }).catch(console.warn);
  remove(s); // still spawning: start() kills it once the id is known
}

function start(s: Shell) {
  spawning++;
  s.starting = invoke<number>("pty_spawn", { cwd: s.cwd || undefined, cols: s.term.cols, rows: s.term.rows })
    .then((n) => {
      if (shells.get(s.tab) !== s) return invoke<void>("pty_kill", { id: n }).catch(console.warn);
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

const focusPrompt = () => document.querySelector<HTMLElement>("#tab-content .pane:not([hidden]) textarea")?.focus();

// Shows the active tab's shell if it has one open, else hides the panel.
function sync() {
  const s = shells.get(currentTab());
  const next = s?.open ? s : undefined;
  if (next === cur) return;
  cur = next;
  panel.hidden = !cur;
  barBtn.classList.toggle("on", !!cur);
  for (const o of shells.values()) o.div.hidden = o !== cur;
  if (!cur) return;
  title.textContent = cur.cwd ? cur.cwd.replace(/^\/Users\/[^/]+/, "~") : "Terminal";
  title.title = cur.cwd;
  cur.fit.fit();
}

function hide() {
  if (cur) cur.open = false;
  sync();
  focusPrompt();
}

function toggle() {
  if (cur) return hide();
  panel.hidden = false; // xterm measures its font when created, so the panel must be visible
  const s = shells.get(currentTab()) ?? create(currentTab());
  s.open = true;
  sync();
  if (s.id === undefined && !s.starting) start(s);
  s.term.focus();
}

// Follow tab switches; a closed tab takes its shell with it.
document.addEventListener("tab-state", () => {
  const live = new Set(allTabs());
  for (const s of [...shells.values()]) if (s.tab && !live.has(s.tab)) kill(s);
  sync();
});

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
