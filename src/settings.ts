// App settings (localStorage) and the Settings dialog opened from the sidebar gear.
import { Settings, X, createElement } from "lucide";
import { el } from "./dom";
import { ACTIONS, type Action, combo, isModifier, keys, label, resetKeys, setKey, syncMenu } from "./keys";
import { TAURI, invoke, openUrl } from "./transport";

const DEFAULTS = { badgeDone: true, toasts: true, sound: true, sidebarRight: false, chatUrl: "https://chat.mccormick.sh" };
type Key = keyof typeof DEFAULTS;
type BoolKey = { [K in Key]: (typeof DEFAULTS)[K] extends boolean ? K : never }[Key];

export const settings: typeof DEFAULTS = { ...DEFAULTS, ...JSON.parse(localStorage.getItem("settings") ?? "{}") };
// chat-app moved from chat1 to chat.mccormick.sh; a saved old default would load a dead host.
if (settings.chatUrl === "https://chat1.mccormick.sh") settings.chatUrl = DEFAULTS.chatUrl;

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

// Chat mode's URL; saved on blur or Enter, and only when it's an http(s) URL.
function chatUrlInput() {
  const row = el("label", "setting setting-text");
  const input = el("input", "text-input");
  input.type = "url";
  input.spellcheck = false;
  input.value = settings.chatUrl;
  const save = () => {
    const v = input.value.trim();
    let ok = false;
    try {
      ok = ["http:", "https:"].includes(new URL(v).protocol);
    } catch {}
    if (!ok) return void (input.value = settings.chatUrl);
    if (v !== settings.chatUrl) set("chatUrl", v);
  };
  input.onblur = save;
  input.onkeydown = (ev) => ev.key === "Enter" && (ev.preventDefault(), save());
  const text = el("span", "");
  text.append(el("span", "setting-label", "Chat URL"), el("span", "setting-hint", "The chat app shown in Chat mode"), input);
  row.append(text);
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

// Web access (app only): the browser link (token in its fragment).
const webLink = el("div", "web-link"); // truncated; the copy button gives the full URL
let webToken = "";
function copyBtn(text: string, value: () => string) {
  const b = el("button", "btn", text);
  b.type = "button";
  b.onclick = () =>
    navigator.clipboard.writeText(value()).then(() => {
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = text), 1200);
    }, console.warn);
  return b;
}
const webCopy = copyBtn("Copy", () => webLink.textContent ?? "");
// For the browser sign-in form (e.g. saved in a password manager for a home screen app).
const tokenCopy = copyBtn("Copy token", () => webToken);
const webOpen = el("button", "btn", "Open");
webOpen.type = "button";
webOpen.onclick = () => openUrl(webLink.textContent ?? "").catch(console.warn);
const webRow = el("div", "web-row");
webRow.append(webCopy, webOpen, tokenCopy);
const webError = el("div", "setting-hint web-error");
const webGroup = group(
  "Web access",
  el("div", "setting-hint", "Use pi-desktop from a browser while the app runs. Anyone with this link can run commands on this Mac."),
  webLink,
  webRow,
  webError,
);
function loadWeb() {
  invoke<{ url: string; token: string; error?: string }>("web_info").then((w) => {
    webLink.textContent = w.url;
    webToken = w.token;
    webError.textContent = w.error ?? "";
  }, (e) => (webError.textContent = String(e)));
}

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
    // A browser has no Dock badge, and its notifications use the system sound setting.
    ...(TAURI
      ? [
          toggle("sound", "Play sound", "With system notifications while the window is in the background"),
          toggle("badgeDone", "Badge Dock icon when done", "When a session finishes while the window is in the background"),
        ]
      : []),
  ),
  group("Chat", chatUrlInput()),
  ...(TAURI ? [webGroup] : []),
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
export const openSettings = () => {
  if (TAURI) loadWeb();
  dialog.showModal();
};
gear.onclick = openSettings;
