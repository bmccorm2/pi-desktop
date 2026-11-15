// Chat mode (desktop): chat-app in a native child webview laid over #chat-host (src-tauri/src/chat_view.rs).
// The view is created on first show and only hidden afterwards, so a streaming answer keeps going.
// A native webview sits above all HTML, so it hides while any <dialog> (Settings, picker) is open.
import { settings } from "./settings";
import { TAURI, invoke } from "./transport";

const host = document.querySelector<HTMLElement>("#chat-host")!;
let on = false; // Chat mode
let visible = false; // what we last asked the backend for

export const chatMode = () => on;

// In order, so a quick show/hide/show can't land out of order.
let queue = Promise.resolve();
function call(cmd: string, args?: Record<string, unknown>) {
  queue = queue.then(() => invoke(cmd, args)).then(
    () => void (host.textContent = ""),
    (e) => void (host.textContent = String(e)), // e.g. a bad Chat URL; shown where the view would be
  );
}

function rect() {
  const r = host.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function sync() {
  const want = on && !document.querySelector("dialog[open]");
  if (want === visible) return;
  visible = want;
  if (want) call("chat_view_show", { url: settings.chatUrl, ...rect() });
  else call("chat_view_hide");
}

const bounds = () => visible && call("chat_view_bounds", rect());

/** Shows (true) or hides the chat view. Desktop only. */
export function setChatMode(v: boolean) {
  if (!TAURI) return;
  on = v;
  host.hidden = !v;
  sync();
}

if (TAURI) {
  new ResizeObserver(bounds).observe(host); // window and sidebar resizes
  // "Sidebar on the right" moves #main without resizing it.
  document.addEventListener("settings-changed", () => requestAnimationFrame(bounds));
  new MutationObserver(sync).observe(document.body, { subtree: true, attributeFilter: ["open"] });
}
