// Chat tabs: one `pi --mode rpc` process per tab, prompt input, streamed output.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import DOMPurify from "dompurify";
import { Check, Copy, createElement } from "lucide";
import { marked } from "marked";
import { el } from "./dom";

// pi's wire records are loosely typed; see pi docs json.md / message-types.md.
type Msg = any;

const tabsEl = document.querySelector<HTMLElement>("#tabs")!;
const contentEl = document.querySelector<HTMLElement>("#tab-content")!;
const emptyEl = contentEl.querySelector<HTMLElement>(".empty")!;

const tabs = new Map<number, ChatTab>();
let active: ChatTab | undefined;
let mru: ChatTab[] = []; // most recently activated first
let cycle: { list: ChatTab[]; i: number } | undefined; // Ctrl+Tab in progress

// ---------- markdown ----------

// Re-rendering markdown on every delta is wasteful; batch to one per frame.
const dirty = new Map<HTMLElement, [string, ChatTab]>();
function setMd(div: HTMLElement, text: string, tab: ChatTab) {
  if (!dirty.size) requestAnimationFrame(flushMd);
  dirty.set(div, [text, tab]);
}
function flushMd() {
  const touched = new Set<ChatTab>();
  for (const [div, [text, tab]] of dirty) {
    div.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }), { FORBID_TAGS: ["img"] });
    // Wrap code blocks so the copy button stays put when the code scrolls sideways.
    div.querySelectorAll("pre").forEach((pre) => {
      const wrap = el("div", "code-block");
      pre.replaceWith(wrap);
      wrap.append(pre, copyBtn(pre.textContent ?? "", "Copy code"));
    });
    touched.add(tab);
  }
  dirty.clear();
  touched.forEach((t) => t.stick());
}

// Links open in the system browser, never in the webview.
contentEl.addEventListener("click", (ev) => {
  const a = (ev.target as HTMLElement).closest?.("a");
  if (!a) return;
  ev.preventDefault();
  if (/^(https?|mailto):/i.test(a.href)) openUrl(a.href).catch(console.error);
});

// ---------- helpers ----------

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c.type === "text" ? c.text : c.type === "image" ? "[image]" : "")).join("\n");
}

function argSummary(args: Msg): string {
  if (!args || typeof args !== "object") return "";
  const a = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.query ?? args.url;
  return typeof a === "string" ? a : JSON.stringify(args);
}

const MAX_OUT = 20000;
function clip(s: string) {
  return s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n… (${s.length - MAX_OUT} more chars)` : s;
}

// ---------- tab ----------

interface Block { el: HTMLElement; text: string }
interface Image { data: string; mimeType: string }

const dataUrl = (im: Image) => `data:${im.mimeType};base64,${im.data}`;
// Brief "Copied" toast in the top-right corner.
let copyToast: HTMLElement | undefined;
let copyTimer = 0;
function copy(text: string) {
  return navigator.clipboard.writeText(text).then(() => {
    copyToast ??= document.body.appendChild(el("div", "copy-toast", "Copied to clipboard"));
    copyToast.hidden = false;
    clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => (copyToast!.hidden = true), 1500);
  });
}

function copyBtn(text: string, title = "Copy prompt") {
  const b = el("button", "icon-btn copy-btn");
  b.type = "button";
  b.title = title;
  b.append(createElement(Copy, { class: "icon" }));
  b.onclick = () =>
    copy(text).then(() => {
      b.replaceChildren(createElement(Check, { class: "icon" }));
      setTimeout(() => b.replaceChildren(createElement(Copy, { class: "icon" })), 1200);
    }, console.warn);
  return b;
}

// Selecting text in a chat log copies it to the clipboard.
document.addEventListener("mouseup", (ev) => {
  if (!(ev.target as Element).closest?.(".log")) return;
  const text = getSelection()?.toString();
  if (text) copy(text).catch(console.warn);
});

function thumb(im: Image) {
  const img = el("img", "thumb");
  img.src = dataUrl(im);
  return img;
}

export type State = "idle" | "running" | "needs-input";
const STATE_LABEL: Record<State, string> = { idle: "Idle", running: "Running", "needs-input": "Needs input" };

// Fired on document whenever any tab's state (or file) changes; see sessionStates().
function stateChanged() {
  document.dispatchEvent(new Event("tab-state"));
}

/** Live state of each open tab, keyed by session file. */
export function sessionStates() {
  const m = new Map<string, State>();
  for (const t of tabs.values()) if (t.file) m.set(t.file, t.state);
  return m;
}

/** Live state of each open tab, keyed by tab id (includes tabs with no file yet). */
export function tabStates() {
  return new Map([...tabs].map(([id, t]) => [id, t.state]));
}

/** Title, and whether it is the active tab; undefined once closed. */
export function tabInfo(id: number) {
  const t = tabs.get(id);
  return t && { title: t.label.textContent ?? "", active: t === active };
}

export function focusTab(id: number) {
  const t = tabs.get(id);
  if (t) activate(t);
}

class ChatTab {
  file?: string;
  sessionId?: string;
  history: string[] = []; // user prompts, for Up/Down recall
  histIdx = 0; // == history.length when not recalling
  draft = ""; // what was typed before recalling
  images: Image[] = []; // pasted, sent with the next prompt
  running = false;
  exited = false;
  dialogs = new Set<string>(); // unanswered dialog request ids
  follow = true; // auto-scroll while the user is at the bottom
  stderr: string[] = [];
  cur?: HTMLElement; // streaming assistant message
  blocks = new Map<number, Block>(); // its content blocks by contentIndex
  tools = new Map<string, HTMLElement>(); // tool cards by toolCallId

  btn = el("div", "tab");
  label = el("span", "tab-label");
  status = el("span", "status");
  pane = el("div", "pane");
  log = el("div", "log");
  inner = el("div", "log-inner");
  input = el("textarea", "prompt");
  attach = el("div", "attachments");
  summary = el("div", "summary");

  constructor(public id: number, public cwd: string, title: string) {
    this.label.textContent = title;
    this.btn.title = cwd;
    const close = el("button", "icon-btn tab-close", "×");
    close.title = "Close tab";
    close.onclick = (ev) => {
      ev.stopPropagation();
      this.close();
    };
    this.btn.append(this.status, this.label, close);
    this.updateState();
    this.btn.onclick = () => activate(this);

    this.log.append(this.inner);
    this.log.onscroll = () => {
      this.follow = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - 40;
    };
    this.input.rows = 3;
    this.input.placeholder = "Message pi… (Enter to send, Shift+Enter for newline, Esc to stop)";
    this.input.onkeydown = (ev) => {
      if (ev.isComposing) return;
      const plain = !ev.shiftKey && !ev.altKey && !ev.metaKey && !ev.ctrlKey;
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        this.send();
      } else if (ev.altKey && !ev.metaKey && !ev.ctrlKey && ev.code === "KeyQ") {
        ev.preventDefault();
        this.send(true);
      } else if (ev.key === "Escape" && this.running) {
        ev.preventDefault();
        this.abort();
      } else if (plain && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
        if (this.recall(ev.key === "ArrowUp" ? -1 : 1)) ev.preventDefault();
      }
    };
    this.input.oninput = () => (this.histIdx = this.history.length);
    this.input.onpaste = (ev) => this.paste(ev);
    this.attach.hidden = this.summary.hidden = true;
    const composer = el("div", "composer");
    const box = el("div", "prompt-box"); // pasted images sit inside the box, above the text
    box.append(this.attach, this.input);
    box.onclick = (ev) => ev.target === box && this.input.focus();
    composer.append(box);
    this.pane.append(this.summary, this.log, composer);
  }

  // Up on the first line / Down on the last line walk through earlier prompts.
  recall(dir: -1 | 1) {
    const { value, selectionStart: a, selectionEnd: b } = this.input;
    if (a !== b || (dir < 0 ? value.slice(0, a) : value.slice(a)).includes("\n")) return false;
    const i = this.histIdx + dir;
    if (i < 0 || i > this.history.length) return false;
    if (this.histIdx === this.history.length) this.draft = value;
    this.histIdx = i;
    this.input.value = i === this.history.length ? this.draft : this.history[i];
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
    return true;
  }

  setImages(list: Image[]) {
    this.images = list;
    this.attach.replaceChildren(
      ...list.map((im) => {
        const img = thumb(im);
        img.title = "Click to remove";
        img.onclick = () => this.setImages(this.images.filter((x) => x !== im));
        return img;
      }),
    );
    this.attach.hidden = !list.length;
  }

  paste(ev: ClipboardEvent) {
    const dt = ev.clipboardData;
    const files = Array.from(dt?.items ?? [])
      .filter((i) => i.kind === "file" && i.type.startsWith("image/"))
      .map((i) => i.getAsFile())
      .filter((f): f is File => !!f);
    if (!files.length) return;
    if (!dt!.types.includes("text/plain")) ev.preventDefault();
    for (const f of files) {
      const r = new FileReader();
      r.onload = () => {
        const url = r.result as string;
        this.setImages([...this.images, { mimeType: f.type, data: url.slice(url.indexOf(",") + 1) }]);
      };
      r.readAsDataURL(f);
    }
  }

  setSummary(s?: string | null) {
    this.summary.textContent = this.summary.title = s ?? "";
    this.summary.hidden = !s;
  }

  // Regenerates the AI summary in the background if the thread changed.
  refreshSummary() {
    const f = this.file;
    if (!f) return;
    invoke<string | null>("summary_refresh", { file: f })
      .then((s) => this.file === f && s && this.setSummary(s))
      .catch(console.warn);
  }

  rpc(cmd: Msg) {
    return invoke<Msg>("rpc_send", { tab: this.id, cmd });
  }

  stick() {
    if (this.follow) this.log.scrollTop = this.log.scrollHeight;
  }

  note(text: string, kind = "info") {
    this.inner.append(el("div", `note ${kind}`, text));
  }

  get state(): State {
    return this.dialogs.size ? "needs-input" : this.running ? "running" : "idle";
  }

  updateState() {
    const s = this.state;
    if (this.btn.dataset.state === s) return;
    this.btn.dataset.state = s;
    this.status.title = STATE_LABEL[s];
    stateChanged();
  }

  setRunning(r: boolean) {
    this.running = r;
    this.updateState();
  }

  // While a run is going, Enter steers and Opt+Q (`queue`) waits for the run to finish.
  async send(queue = false) {
    const message = this.input.value.trim();
    const saved = this.images;
    if ((!message && !saved.length) || this.exited) return;
    const behavior = this.running ? (queue ? "followUp" : "steer") : undefined;
    this.input.value = "";
    this.setImages([]);
    try {
      await this.rpc({
        type: "prompt",
        message,
        ...(saved.length ? { images: saved.map((im) => ({ type: "image", ...im })) } : {}),
        ...(behavior ? { streamingBehavior: behavior } : {}),
      });
      if (behavior === "followUp") this.note(`Queued: ${message.split("\n")[0]}`);
    } catch (e) {
      this.note(String(e), "error");
      this.input.value = message;
      this.setImages(saved);
    }
    this.stick();
  }

  abort() {
    this.rpc({ type: "abort" }).catch((e) => this.note(String(e), "error"));
  }

  close() {
    invoke("rpc_kill", { tab: this.id }).catch(console.error);
    tabs.delete(this.id);
    mru = mru.filter((t) => t !== this);
    cycle = undefined;
    stateChanged();
    this.btn.remove();
    this.pane.remove();
    if (active === this) activate(mru[0]);
  }

  // Hides the thread from its recent list, then closes the tab.
  async archive() {
    if (this.sessionId) {
      try {
        await invoke("archive_session", { id: this.sessionId, archived: true });
      } catch (e) {
        return this.note(String(e), "error");
      }
      document.dispatchEvent(new Event("sessions-dirty"));
    }
    this.close();
  }

  // ---------- rendering ----------

  addMsg(role: string) {
    const box = el("div", `msg ${role}`);
    this.inner.append(box);
    return box;
  }

  toolCard(id: string, name: string, args: Msg) {
    let card = this.tools.get(id);
    if (!card) {
      card = el("details", "tool");
      const head = el("summary", "tool-head");
      head.append(el("span", "tool-name"), el("span", "tool-args"));
      card.append(head, el("pre", "tool-out"));
      this.tools.set(id, card);
    }
    card.querySelector(".tool-name")!.textContent = name;
    const a = card.querySelector<HTMLElement>(".tool-args")!;
    a.textContent = argSummary(args);
    a.title = JSON.stringify(args ?? {}, null, 2);
    return card;
  }

  toolOutput(id: string, result: Msg) {
    const card = this.tools.get(id);
    if (!card) return;
    const out = card.querySelector<HTMLElement>(".tool-out")!;
    out.textContent = clip(textOf(result?.content));
  }

  // Final result: border turns green (ok) or red (error).
  toolDone(id: string, isError = false) {
    const card = this.tools.get(id);
    card?.classList.remove("running");
    card?.classList.add(isError ? "error" : "ok");
  }

  block(c: Msg): HTMLElement | undefined {
    if (c.type === "text") {
      const div = el("div", "md");
      setMd(div, c.text, this);
      return div;
    }
    if (c.type === "thinking" && c.thinking) return this.thinking(c.thinking);
    if (c.type === "toolCall") return this.toolCard(c.id, c.name, c.arguments);
  }

  thinking(text: string) {
    const d = el("details", "thinking");
    d.append(el("summary", "", "Thinking"), el("div", "thinking-text", text));
    return d;
  }

  renderAssistant(box: HTMLElement, m: Msg) {
    box.replaceChildren(...(m.content ?? []).map((c: Msg) => this.block(c)).filter(Boolean));
    if (m.errorMessage) box.append(el("div", "note error", m.errorMessage));
    else if (m.stopReason === "aborted") box.append(el("div", "note", "Aborted"));
  }

  renderMessage(m: Msg) {
    switch (m.role) {
      case "user": {
        const parts: Msg[] = Array.isArray(m.content) ? m.content : [];
        const text = typeof m.content === "string" ? m.content : parts.filter((c) => c.type === "text").map((c) => c.text).join("\n");
        const box = this.addMsg("user");
        box.append(el("div", "user-text", text), copyBtn(text));
        const imgs = parts.filter((c) => c.type === "image" && c.data);
        if (imgs.length) {
          const row = el("div", "attachments");
          row.append(...imgs.map(thumb));
          box.append(row);
        }
        if (text && text !== this.history[this.history.length - 1]) {
          const recalling = this.histIdx < this.history.length;
          this.history.push(text);
          if (!recalling) this.histIdx = this.history.length;
        }
        if (this.label.textContent === "New session") this.label.textContent = text.split("\n")[0].slice(0, 40);
        break;
      }
      case "assistant":
        this.renderAssistant(this.addMsg("assistant"), m);
        break;
      case "toolResult":
        this.toolOutput(m.toolCallId, m);
        this.toolDone(m.toolCallId, m.isError);
        break;
      case "bashExecution": {
        const card = el("details", `tool ${m.exitCode || m.cancelled ? "error" : "ok"}`);
        const head = el("summary", "tool-head");
        head.append(el("span", "tool-name", "$"), el("span", "tool-args", m.command));
        card.append(head, el("pre", "tool-out", clip(m.output ?? "")));
        this.inner.append(card);
        break;
      }
      case "custom":
        if (m.display) this.note(textOf(m.content));
        break;
      case "compactionSummary":
        this.note("Context compacted");
        break;
      case "branchSummary":
        this.note("Branch summary");
        break;
    }
  }

  stream(e: Msg) {
    const box = (this.cur ??= this.addMsg("assistant"));
    const ensure = (kind: "text" | "thinking") => {
      let b = this.blocks.get(e.contentIndex);
      if (!b) {
        b = { el: kind === "text" ? el("div", "md") : this.thinking(""), text: "" };
        this.blocks.set(e.contentIndex, b);
        box.append(b.el);
      }
      return b;
    };
    switch (e.type) {
      case "text_start":
      case "text_delta":
      case "text_end": {
        const b = ensure("text");
        b.text = e.type === "text_end" ? e.content : b.text + (e.delta ?? "");
        setMd(b.el, b.text, this);
        break;
      }
      case "thinking_start":
      case "thinking_delta":
      case "thinking_end": {
        const b = ensure("thinking");
        b.text = e.type === "thinking_end" ? e.content : b.text + (e.delta ?? "");
        b.el.querySelector(".thinking-text")!.textContent = b.text;
        break;
      }
      case "toolcall_start": {
        const card = this.toolCard(e.id, e.toolName, {});
        card.classList.add("running");
        this.blocks.set(e.contentIndex, { el: card, text: "" });
        box.append(card);
        break;
      }
      case "toolcall_end":
        this.toolCard(e.toolCall.id, e.toolCall.name, e.toolCall.arguments);
        break;
    }
  }

  dialog(req: Msg) {
    const box = el("div", "dialog");
    box.append(el("div", "dialog-title", req.title ?? ""));
    if (req.message) box.append(el("div", "dialog-msg", req.message));
    this.dialogs.add(req.id);
    this.updateState();
    const done = (summary: string) => {
      box.replaceChildren(el("div", "note", `${req.title ?? "Dialog"} → ${summary}`));
      this.dialogs.delete(req.id);
      this.updateState();
    };
    const reply = (r: Msg, summary: string) => {
      this.rpc({ type: "extension_ui_response", id: req.id, ...r }).catch((e) => this.note(String(e), "error"));
      done(summary);
    };
    const btn = (label: string, r: Msg) => {
      const b = el("button", "btn", label);
      b.type = "button";
      b.onclick = () => reply(r, label);
      return b;
    };
    const row = el("div", "dialog-actions");
    if (req.method === "select") row.append(...(req.options ?? []).map((o: string) => btn(o, { value: o })));
    if (req.method === "confirm") row.append(btn("Yes", { confirmed: true }), btn("No", { confirmed: false }));
    if (req.method === "input" || req.method === "editor") {
      const ta = el("textarea", "prompt");
      ta.rows = req.method === "editor" ? 8 : 1;
      ta.value = req.prefill ?? "";
      ta.placeholder = req.placeholder ?? "";
      const ok = el("button", "btn", "OK");
      ok.onclick = () => reply({ value: ta.value }, ta.value);
      box.append(ta);
      row.append(ok);
    }
    row.append(btn("Cancel", { cancelled: true }));
    box.append(row);
    this.inner.append(box);
    if (req.timeout) setTimeout(() => box.isConnected && box.querySelector(".dialog-actions") && done("timed out"), req.timeout);
  }

  onEvent(msg: Msg) {
    switch (msg.type) {
      case "agent_start":
        this.setRunning(true);
        break;
      case "agent_settled":
        this.setRunning(false);
        this.refreshSummary();
        break;
      case "message_start":
        if (msg.message?.role === "assistant") {
          this.cur = this.addMsg("assistant");
          this.blocks.clear();
        }
        break;
      case "message_update":
        this.stream(msg.assistantMessageEvent);
        break;
      case "message_end":
        if (msg.message?.role === "assistant") {
          this.renderAssistant(this.cur ?? this.addMsg("assistant"), msg.message);
          this.cur = undefined;
          this.blocks.clear();
        } else this.renderMessage(msg.message);
        break;
      case "tool_execution_start":
        this.toolCard(msg.toolCallId, msg.toolName, msg.args).classList.add("running");
        break;
      case "tool_execution_update":
        this.toolOutput(msg.toolCallId, msg.partialResult);
        break;
      case "tool_execution_end":
        this.toolOutput(msg.toolCallId, msg.result);
        this.toolDone(msg.toolCallId, msg.isError);
        break;
      case "auto_retry_start":
        this.note(`Retrying (${msg.attempt}/${msg.maxAttempts}): ${msg.errorMessage}`, "warning");
        break;
      case "compaction_start":
        this.note("Compacting context…");
        break;
      case "compaction_end":
        if (msg.errorMessage) this.note(`Compaction failed: ${msg.errorMessage}`, "error");
        break;
      case "extension_error":
        this.note(`Extension error: ${msg.error}`, "error");
        break;
      case "session_info_changed":
        if (msg.name) this.label.textContent = msg.name;
        break;
      case "extension_ui_request":
        if (["select", "confirm", "input", "editor"].includes(msg.method)) this.dialog(msg);
        else if (msg.method === "notify") this.note(msg.message, msg.notifyType ?? "info");
        break;
    }
    this.stick();
  }

  onExit(code: number | null) {
    this.exited = true;
    this.input.disabled = true;
    this.dialogs.clear();
    this.setRunning(false);
    this.note(`pi exited${code == null ? "" : ` (code ${code})`}`, code ? "error" : "info");
    if (code && this.stderr.length) this.inner.append(el("pre", "tool-out", this.stderr.join("\n")));
    this.stick();
  }
}

// ---------- tab management ----------

// `track` = false while Ctrl+Tab cycles, so MRU order holds until Ctrl is released.
function activate(tab?: ChatTab, track = true) {
  active = tab;
  if (tab && track) mru = [tab, ...mru.filter((t) => t !== tab)];
  for (const t of tabs.values()) {
    t.btn.classList.toggle("active", t === tab);
    t.pane.hidden = t !== tab;
  }
  emptyEl.hidden = !!tab;
  tab?.input.focus();
}

/** Closes the tab showing `file`, if any. */
export function closeSession(file: string) {
  [...tabs.values()].find((t) => t.file === file)?.close();
}

// Events can arrive before rpc_spawn resolves; hold them until the tab exists.
const early = new Map<number, Msg[]>();
const pendingExit = new Map<number, number | null>();

// Opens a tab for `file` (resume) or a new session in `cwd`. Focuses an existing tab for the same file.
export async function openSession(cwd: string, file?: string, title = "New session") {
  const existing = file && [...tabs.values()].find((t) => t.file === file);
  if (existing) return activate(existing);
  const id = await invoke<number>("rpc_spawn", { cwd, session: file });
  const tab = new ChatTab(id, cwd, title);
  tab.file = file;
  tabs.set(id, tab);
  tabsEl.append(tab.btn);
  contentEl.append(tab.pane);
  activate(tab);
  if (file) invoke<string | null>("summary_get", { file }).then((s) => tab.setSummary(s), console.warn);
  try {
    const { messages } = await tab.rpc({ type: "get_messages" });
    messages.forEach((m: Msg) => tab.renderMessage(m));
    const st = await tab.rpc({ type: "get_state" });
    tab.file ??= st.sessionFile;
    tab.sessionId = st.sessionId;
    stateChanged();
    tab.refreshSummary();
  } catch (e) {
    tab.note(String(e), "error");
  }
  early.get(id)?.forEach((m) => tab.onEvent(m));
  early.delete(id);
  if (pendingExit.has(id)) tab.onExit(pendingExit.get(id)!);
  pendingExit.delete(id);
  tab.follow = true;
  tab.stick();
}

// Menu items: Cmd+N new thread like the active tab, Cmd+W close it (never the window), Cmd+Shift+X archive and close.
listen("new-thread", () => active && openSession(active.cwd).catch(console.error));
listen("close-tab", () => active?.close());
listen("archive-thread", () => active?.archive());

// Ctrl+W closes the tab; Ctrl+Tab / Ctrl+Shift+Tab cycle tabs in MRU order.
document.addEventListener(
  "keydown",
  (ev) => {
    if (!ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key.toLowerCase() === "w") {
      ev.preventDefault();
      active?.close();
    } else if (ev.key === "Tab") {
      ev.preventDefault();
      if (!mru.length) return;
      cycle ??= { list: [...mru], i: 0 };
      const n = cycle.list.length;
      cycle.i = (cycle.i + (ev.shiftKey ? n - 1 : 1)) % n;
      activate(cycle.list[cycle.i], false);
    }
  },
  true,
);
function endCycle() {
  const t = cycle?.list[cycle.i];
  cycle = undefined;
  if (t && tabs.get(t.id) === t) activate(t);
}
document.addEventListener("keyup", (ev) => ev.key === "Control" && endCycle());
window.addEventListener("blur", endCycle);

listen<{ tab: number; msg: Msg }>("rpc", ({ payload: { tab, msg } }) => {
  const t = tabs.get(tab);
  if (t) t.onEvent(msg);
  else early.set(tab, [...(early.get(tab) ?? []), msg]);
});
listen<{ tab: number; line: string }>("rpc-stderr", ({ payload: { tab, line } }) => {
  console.warn(`[tab ${tab}]`, line);
  const t = tabs.get(tab);
  if (t) t.stderr = [...t.stderr.slice(-30), line];
});
listen<{ tab: number; code: number | null }>("rpc-exit", ({ payload: { tab, code } }) => {
  early.delete(tab);
  const t = tabs.get(tab);
  if (t) t.onExit(code);
  else pendingExit.set(tab, code);
});
