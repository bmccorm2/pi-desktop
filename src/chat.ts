// Chat tabs: one `pi --mode rpc` process per tab, prompt input, streamed output.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { el } from "./dom";

// pi's wire records are loosely typed; see pi docs json.md / message-types.md.
type Msg = any;

const tabsEl = document.querySelector<HTMLElement>("#tabs")!;
const contentEl = document.querySelector<HTMLElement>("#tab-content")!;
const emptyEl = contentEl.querySelector<HTMLElement>(".empty")!;

const tabs = new Map<number, ChatTab>();
let active: ChatTab | undefined;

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

class ChatTab {
  file?: string;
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
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        this.send();
      } else if (ev.key === "Escape" && this.running) {
        ev.preventDefault();
        this.abort();
      }
    };
    const composer = el("div", "composer");
    composer.append(this.input);
    this.pane.append(this.log, composer);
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

  async send() {
    const message = this.input.value.trim();
    if (!message || this.exited) return;
    this.input.value = "";
    try {
      // While a run is going, Enter steers.
      await this.rpc({ type: "prompt", message, ...(this.running && { streamingBehavior: "steer" }) });
    } catch (e) {
      this.note(String(e), "error");
      this.input.value = message;
    }
    this.stick();
  }

  abort() {
    this.rpc({ type: "abort" }).catch((e) => this.note(String(e), "error"));
  }

  close() {
    invoke("rpc_kill", { tab: this.id }).catch(console.error);
    tabs.delete(this.id);
    stateChanged();
    this.btn.remove();
    this.pane.remove();
    if (active === this) activate([...tabs.values()].pop());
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
      card = el("div", "tool");
      const head = el("div", "tool-head");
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

  toolOutput(id: string, result: Msg, isError = false) {
    const card = this.tools.get(id);
    if (!card) return;
    const out = card.querySelector<HTMLElement>(".tool-out")!;
    out.textContent = clip(textOf(result?.content));
    card.classList.toggle("error", isError);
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
        const text = textOf(m.content);
        this.addMsg("user").textContent = text;
        if (this.label.textContent === "New session") this.label.textContent = text.split("\n")[0].slice(0, 40);
        break;
      }
      case "assistant":
        this.renderAssistant(this.addMsg("assistant"), m);
        break;
      case "toolResult":
        this.toolOutput(m.toolCallId, m, m.isError);
        break;
      case "bashExecution": {
        const card = el("div", "tool");
        const head = el("div", "tool-head");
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
        this.toolOutput(msg.toolCallId, msg.result, msg.isError);
        this.tools.get(msg.toolCallId)?.classList.remove("running");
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

function activate(tab?: ChatTab) {
  active = tab;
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
  try {
    const { messages } = await tab.rpc({ type: "get_messages" });
    messages.forEach((m: Msg) => tab.renderMessage(m));
    tab.file ??= (await tab.rpc({ type: "get_state" })).sessionFile;
    stateChanged();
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

// Cmd+W (menu item) and Ctrl+W close the active tab, never the window.
listen("close-tab", () => active?.close());
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === "w") {
    ev.preventDefault();
    active?.close();
  }
});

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
