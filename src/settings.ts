// App settings (localStorage) and the Settings dialog opened from the sidebar gear.
import { Settings, X, createElement } from "lucide";
import { el } from "./dom";

const DEFAULTS = { badgeDone: true, toasts: true };
type Key = keyof typeof DEFAULTS;

export const settings: typeof DEFAULTS = { ...DEFAULTS, ...JSON.parse(localStorage.getItem("settings") ?? "{}") };

function set(key: Key, value: boolean) {
  settings[key] = value;
  localStorage.setItem("settings", JSON.stringify(settings));
  document.dispatchEvent(new Event("settings-changed"));
}

function toggle(key: Key, label: string, hint: string) {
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
  group(
    "Notifications",
    toggle("toasts", "Allow toast notifications", "When a session finishes or needs input in the background; click to open it"),
    toggle("badgeDone", "Badge Dock icon when done", "When a session finishes while the window is in the background"),
  ),
);
dialog.append(body);
dialog.onclick = (ev) => ev.target === dialog && dialog.close(); // click on the backdrop
document.body.append(dialog);

const gear = document.querySelector<HTMLElement>("#settings-btn")!;
gear.append(createElement(Settings, { class: "icon" }));
gear.onclick = () => dialog.showModal();
