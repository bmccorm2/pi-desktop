// App settings (localStorage) and the Settings dialog opened from the sidebar gear.
import { Settings, X, createElement } from "lucide";
import { el } from "./dom";
import { ACTIONS, type Action, combo, isModifier, keys, label, resetKeys, setKey, syncMenu } from "./keys";

const DEFAULTS = { badgeDone: true, toasts: true, sound: true, sidebarRight: false };
type Key = keyof typeof DEFAULTS;
type BoolKey = { [K in Key]: (typeof DEFAULTS)[K] extends boolean ? K : never }[Key];

export const settings: typeof DEFAULTS = { ...DEFAULTS, ...JSON.parse(localStorage.getItem("settings") ?? "{}") };

function set<K extends Key>(key: K, value: (typeof DEFAULTS)[K]) {
  settings[key] = value;
  localStorage.setItem("settings", JSON.stringify(settings));
  document.dispatchEvent(new Event("settings-changed"));
}

const applyLayout = () => document.body.classList.toggle("sidebar-right", settings.sidebarRight);
applyLayout();
document.addEventListener("settings-changed", applyLayout);

function toggle(key: BoolKey, label: string, hint: string) {
  const row = el("label", "setting");
  const box = el("input", "");
  box.type = "checkbox";
  box.checked = settings[key];
  box.onchange = () => set(key, box.checked);
  const text = el("span", "");
  text.append(el("span", "setting-label", label), el("span", "setting-hint", hint));
  row.append(box, text);
  return row;
}

function group(title: string, ...rows: HTMLElement[]) {
  const g = el("section", "settings-group");
  g.append(el("h3", "", title), ...rows);
  return g;
}

// Click a shortcut, then press the new combo; clicking away cancels. Native menu shortcuts are
// switched off while recording so the combo reaches the webview.
const keyBtns = new Map<Action, HTMLButtonElement>();
const showKeys = () => keyBtns.forEach((b, a) => b.classList.contains("recording") || (b.textContent = label(keys[a])));
document.addEventListener("keys-changed", showKeys);

function shortcut(a: Action) {
  const row = el("div", "setting shortcut");
  const b = el("button", "key-btn");
  b.type = "button";
  b.title = "Click, then press the new shortcut";
  b.onclick = () => {
    b.focus(); // WebKit doesn't focus buttons on click, so keydowns would never reach it
    b.classList.add("recording");
    b.textContent = "Press keys…";
    syncMenu(true);
  };
  b.onkeydown = (ev) => {
    if (!b.classList.contains("recording")) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (isModifier(ev)) return;
    b.classList.remove("recording");
    setKey(a, combo(ev));
  };
  b.onblur = () => {
    if (!b.classList.contains("recording")) return;
    b.classList.remove("recording");
    syncMenu();
    showKeys();
  };
  keyBtns.set(a, b);
  row.append(el("span", "setting-label", ACTIONS[a][0]), b);
  return row;
}

const restore = el("button", "btn", "Restore defaults");
restore.type = "button";
restore.onclick = resetKeys;
const shortcuts = group("Keyboard shortcuts", ...(Object.keys(ACTIONS) as Action[]).map(shortcut), restore);
shortcuts.append(el("div", "setting-hint", "⌃W also closes the tab; Shift+Enter adds a new line; ⌘V pastes a screenshot."));
showKeys();

const dialog = el("dialog", "settings");
const close = el("button", "icon-btn");
close.type = "button";
close.title = "Close";
close.append(createElement(X, { class: "icon" }));
close.onclick = () => dialog.close();
const head = el("header", "settings-head");
head.append(el("h2", "", "Settings"), close);
const body = el("div", "settings-body"); // fills the dialog, so only backdrop clicks hit `dialog`
body.append(
  head,
  group("Layout", toggle("sidebarRight", "Sidebar on the right", "Show the sidebar on the right side of the window")),
  group(
    "Notifications",
    toggle("toasts", "Allow toast notifications", "When a session finishes or needs input in the background; click to open it"),
    toggle("sound", "Play sound", "With system notifications while the window is in the background"),
    toggle("badgeDone", "Badge Dock icon when done", "When a session finishes while the window is in the background"),
  ),
  shortcuts,
);
dialog.append(body);
dialog.onclick = (ev) => {
  if (ev.target === dialog) dialog.close(); // braces: returning false would cancel clicks inside
}; // click on the backdrop
dialog.oncancel = (ev) => document.querySelector(".key-btn.recording") && ev.preventDefault(); // Esc is being recorded
document.body.append(dialog);

const gear = document.querySelector<HTMLElement>("#settings-btn")!;
gear.append(createElement(Settings, { class: "icon" }));
export const openSettings = () => dialog.showModal();
gear.onclick = openSettings;
