// Chat tabs: one `pi --mode rpc` process per tab, prompt input, streamed output.
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import DOMPurify from "dompurify";
import { ArrowUp, Check, Copy, createElement, Eye, Info, Square } from "lucide";
import { marked } from "marked";
import { chatMode } from "./chat-view";
import { el, plain } from "./dom";
import { held, matches } from "./keys";
import { pick } from "./picker";
import { openSettings } from "./settings";
import { TAURI, invoke, listen, openUrl } from "./transport";

// pi's wire records are loosely typed; see pi docs json.md / message-types.md.
type Msg = any;

const tabsEl = document.querySelector<HTMLElement>("#tabs")!;
const contentEl = document.querySelector<HTMLElement>("#tab-content")!;
const emptyEl = contentEl.querySelector<HTMLElement>(".empty")!;

const tabs = new Map<number, Tab>();
let active: Tab | undefined;
let mru: Tab[] = []; // most recently activated first
let cycle: { list: Tab[]; i: number } | undefined; // Ctrl+Tab in progress

// ---------- markdown ----------

// Re-rendering markdown parses the whole message; batch deltas to at most one render per 100ms.
const dirty = new Map<HTMLElement, [string, ChatTab]>();
let lastFlush = 0;
function setMd(div: HTMLElement, text: string, tab: ChatTab) {
  if (!dirty.size) setTimeout(() => requestAnimationFrame(flushMd), Math.max(0, lastFlush + 100 - performance.now()));
  dirty.set(div, [text, tab]);
}
function flushMd() {
  lastFlush = performance.now();
  const touched = new Set<ChatTab>();
  for (const [div, [text, tab]] of dirty) {
    renderMd(div, text);
    touched.add(tab);
  }
  dirty.clear();
  touched.forEach((t) => t.stick());
}

/** Renders sanitized markdown into `div` (images dropped; code blocks get a copy button). */
export function renderMd(div: HTMLElement, text: string) {
  div.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }), { FORBID_TAGS: ["img"] });
  // Wrap code blocks so the copy button stays put when the code scrolls sideways.
  div.querySelectorAll("pre").forEach((pre) => {
    const wrap = el("div", "code-block");
    pre.replaceWith(wrap);
    wrap.append(pre, copyBtn(pre.textContent ?? "", "Copy code"));
  });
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

// Full arguments for the expanded card body (strings shown raw).
function argDetail(args: Msg): string {
  if (!args || typeof args !== "object") return "";
  return Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v, null, 2)}`)
    .join("\n");
}

const MAX_OUT = 20000;
function clip(s: string) {
  return s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n… (${s.length - MAX_OUT} more chars)` : s;
}

// ---------- tab ----------

interface Block { el: HTMLElement; text: string }
interface Cmd { name: string; description?: string; source?: string }
interface Image { data: string; mimeType: string }

const fmtTokens = (n: number) => (n < 1000 ? `${n}` : n < 1e6 ? `${(n / 1e3).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`);

function fmtDuration(ms: number) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}h ${m}m ${s % 60}s` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

// Sent for image-only prompts; hidden again when rendering history.
const IMAGE_ONLY = "(see attached image)";
const dataUrl = (im: Image) => `data:${im.mimeType};base64,${im.data}`;
// Brief "Copied" toast in the top-right corner of the active chat log.
let copyToast: HTMLElement | undefined;
let copyTimer = 0;
export function copy(text: string) {
  return navigator.clipboard.writeText(text).then(() => {
    copyToast ??= document.body.appendChild(el("div", "copy-toast", "Copied to clipboard"));
    const r = (active instanceof ChatTab ? active.log : active?.pane)?.getBoundingClientRect();
    copyToast.style.top = `${(r?.top ?? 0) + 12}px`;
    copyToast.style.right = `${innerWidth - (r?.right ?? innerWidth) + 16}px`;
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

// Skill expansions arrive as `<skill name="x" ...>body</skill>` before the user's text; show them as a collapsed card.
function splitSkills(raw: string) {
  const skills: { name: string; body: string }[] = [];
  let text = raw.replace(/^\s*<\/skill>/, "");
  for (let m; (m = text.match(/^\s*<skill name="([^"]+)"[^>]*>([\s\S]*?)<\/skill>\s*/)); ) {
    skills.push({ name: m[1], body: m[2].trim() });
    text = text.slice(m[0].length);
  }
  return { skills, text: text.trim() };
}

function skillCard(name: string, body: string) {
  const card = el("details", "tool ok");
  const head = el("summary", "tool-head");
  head.append(el("span", "tool-name", "skill"), el("span", "tool-args", name));
  card.append(head, el("pre", "tool-out", clip(body)));
  return card;
}

// Slash commands handled here (the rest go to pi as prompts: extension commands, templates, skills).
const BUILTIN = new Map([
  ["model", "Select a model"],
  ["thinking", "Set the thinking level"],
  ["new", "Start a new session"],
  ["name", "Set the session name, or show it"],
  ["session", "Show session info and stats"],
  ["compact", "Compact the context, optionally with instructions"],
  ["clone", "Duplicate the session at its current position"],
  ["copy", "Copy the last assistant reply"],
  ["export", "Export the session as HTML"],
  ["reload", "Reload extensions, skills, prompts, and context files"],
  ["hotkeys", "Show and rebind keyboard shortcuts"],
  ["quit", "Close this tab"],
]);
// pi's interactive-only commands; RPC has no equivalent.
const TUI_ONLY = new Set([
  "settings", "scoped-models", "login", "logout", "llama", "resume", "tree", "fork",
  "import", "share", "bug", "trust", "mcp", "changelog",
]);
const num = (n?: number | null) => (n == null ? "?" : n.toLocaleString());
const modelId = (m: Msg) => `${m.provider}/${m.id}`;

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

/** Session files of open tabs whose last response hasn't been seen yet. */
export function unreadFiles() {
  return new Set([...tabs.values()].filter((t) => t.unread && t.file).map((t) => t.file!));
}

/** Session file of the active tab, if any. */
export function activeFile() {
  return active?.file;
}

/** Id and cwd of the active tab, if any. */
export function activeTab() {
  return active && { id: active.id, cwd: active.cwd };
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

/** Retitles open tabs to match their sidebar rows (`titles`: session file -> title). */
export function syncTitles(titles: Map<string, string>) {
  for (const t of tabs.values()) {
    const s = t.file && titles.get(t.file);
    if (s) t.label.textContent = s;
  }
}

/** Shows tab `id` (from a toast or notification click), switching to Code mode. */
export function focusTab(id: number) {
  const t = tabs.get(id);
  if (!t) return;
  document.dispatchEvent(new Event("tab-focus"));
  activate(t);
}

/** A tab in the tab bar with a pane in #tab-content. ChatTab runs pi; other views (git.ts) extend this directly. */
export class Tab {
  file?: string; // session file (chat tabs)
  unread = false; // finished while not on screen; cleared when the tab is viewed
  btn = el("div", "tab");
  label = el("span", "tab-label");
  status = el("span", "status");
  pane = el("div", "pane");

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
    this.btn.onclick = () => activate(this);
  }

  get state(): State {
    return "idle";
  }

  setUnread(u: boolean) {
    if (this.unread === u) return;
    this.unread = u;
    this.btn.classList.toggle("unread", u);
    stateChanged();
  }

  /** Called when the tab becomes active. */
  shown() {}

  close() {
    tabs.delete(this.id);
    mru = mru.filter((t) => t !== this);
    cycle = undefined;
    switcher.remove();
    stateChanged();
    this.btn.remove();
    this.pane.remove();
    if (active === this) activate(mru[0]);
  }
}

/** Adds a non-chat tab (negative id; see nextViewId) and shows it. */
export function addView(tab: Tab) {
  tabs.set(tab.id, tab);
  tabsEl.append(tab.btn);
  contentEl.append(tab.pane);
  activate(tab);
}

let viewIds = 0;
export const nextViewId = () => --viewIds; // pi tabs use the backend's positive ids

/** Open tabs (any kind). */
export const allTabs = () => [...tabs.values()];

/** The active tab object itself (any kind). */
export const currentTab = () => active;

export { activate as showTab };

/** Shows the most recently used chat tab; false if none is open. */
export function showLastChat() {
  const t = mru.find((t) => t instanceof ChatTab);
  if (t) activate(t);
  return !!t;
}

export const chatActive = () => active instanceof ChatTab;

class ChatTab extends Tab {
  sessionId?: string;
  history: string[] = []; // user prompts, for Up/Down recall
  histIdx = 0; // == history.length when not recalling
  draft = ""; // what was typed before recalling
  images: Image[] = []; // pasted, sent with the next prompt
  pastes = new Map<string, string>(); // marker shown in the prompt -> long pasted text it stands for
  running = false;
  exited = false;
  dialogs = new Set<string>(); // unanswered dialog request ids
  queue?: Msg[]; // events held while history loads (see load)
  follow = true; // auto-scroll while the user is at the bottom
  stderr: string[] = [];
  cur?: HTMLElement; // streaming assistant message
  blocks = new Map<number, Block>(); // its content blocks by contentIndex
  tools = new Map<string, HTMLElement>(); // tool cards by toolCallId
  bashOut?: HTMLElement; // output of the running `!` command
  model?: Msg; // from get_state (showModel)
  thinkingLevel?: string;
  extCommands = new Set<string>(); // from get_commands; these shadow TUI_ONLY
  commands: Cmd[] = [...BUILTIN].map(([name, description]) => ({ name, description })); // + get_commands, for hints
  hintList: Cmd[] = []; // shown while typing `/name`
  hintSel = 0;

  log = el("div", "log");
  inner = el("div", "log-inner");
  // Pending steer/follow-up messages, pinned below the log until pi delivers them.
  queued = el("div", "log-inner queued");
  input = plain(el("textarea", "prompt"));
  attach = el("div", "attachments");
  summary = el("div", "summary");
  summaryText = el("span", "summary-text");
  hints = el("div", "slash-hints");
  footer = el("div", "footer");
  fStats = el("span", "footer-stats");
  fCwd = el("span", "footer-cwd");
  fModel = el("span", "footer-model");
  fTimer = el("span", "footer-timer"); // run time; keeps the last value after the run
  timer?: number;

  constructor(id: number, cwd: string, title: string) {
    super(id, cwd, title);
    this.updateState();

    this.log.append(this.inner, this.queued);
    // Content grows asynchronously (markdown, images, tool output); keep pinned to the bottom while following.
    const ro = new ResizeObserver(() => this.stick());
    ro.observe(this.inner);
    ro.observe(this.queued);
    this.log.onscroll = () => {
      this.follow = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - 40;
    };
    this.input.rows = 3;
    this.input.placeholder = "Message pi… (Enter to send, Shift+Enter for newline, Esc to stop)";
    this.input.onkeydown = (ev) => {
      if (ev.isComposing || this.hintKey(ev)) return;
      if (matches(ev, "send")) {
        ev.preventDefault();
        this.send();
      } else if (matches(ev, "queue")) {
        ev.preventDefault();
        this.send(true);
      } else if (matches(ev, "stop") && this.bashOut) {
        ev.preventDefault();
        this.rpc({ type: "abort_bash" }).catch((e) => this.note(String(e), "error"));
      } else if (matches(ev, "stop") && this.running) {
        ev.preventDefault();
        this.abort();
      } else if (matches(ev, "thinking")) {
        ev.preventDefault();
        this.cycleThinking();
      } else if (matches(ev, "prevPrompt") || matches(ev, "nextPrompt")) {
        if (this.recall(matches(ev, "prevPrompt") ? -1 : 1)) ev.preventDefault();
      }
    };
    this.input.oninput = () => {
      this.fit();
      this.histIdx = this.history.length;
      this.updateHints();
    };
    this.input.onblur = () => this.showHints([]);
    this.hints.hidden = true;
    this.input.onpaste = (ev) => this.paste(ev);
    this.attach.hidden = this.summary.hidden = true;
    const composer = el("div", "composer");
    const box = el("div", "prompt-box"); // pasted images sit inside the box, above the text
    // Send and Stop buttons for phones (no Enter/Esc keys to rely on); CSS shows them only on narrow screens.
    const actions = el("div", "prompt-actions");
    const action = (cls: string, title: string, icon: typeof Square, run: () => void) => {
      const b = el("button", `icon-btn ${cls}`);
      b.type = "button";
      b.title = title;
      b.append(createElement(icon, { class: "icon" }));
      b.onpointerdown = (ev) => ev.preventDefault(); // keep the prompt focused, so the keyboard stays up
      b.onclick = run;
      actions.append(b);
    };
    action("stop-btn", "Stop", Square, () => this.abort());
    action("send-btn", "Send", ArrowUp, () => this.send());
    box.append(this.attach, this.input, actions);
    box.onclick = (ev) => {
      if (ev.target === box) this.input.focus();
    };
    composer.append(this.hints, box);
    this.footer.append(this.fTimer, this.fStats, this.fCwd, this.fModel);
    this.fModel.title = "Choose model";
    this.fModel.onclick = () => this.pickModel();
    this.showCwd(null);
    this.summary.append(createElement(Info, { class: "icon" }), this.summaryText);
    this.pane.append(this.summary, this.log, composer, this.footer);
  }

  // Footer: ↑input ↓output tokens, context %, cost | cwd (branch) | model + thinking level.
  // Each part refreshes only when it can change.
  async refreshStats() {
    try {
      const stats = await this.rpc({ type: "get_session_stats" });
      const pct = stats.contextUsage?.percent;
      // Token counts are hidden on phones (CSS).
      this.fStats.replaceChildren(
        el("span", "stats-tokens", `↑${fmtTokens(stats.tokens?.input ?? 0)} ↓${fmtTokens(stats.tokens?.output ?? 0)}  `),
        `CTX ${pct == null ? "?" : Math.round(pct)}%  $${+(stats.cost ?? 0).toFixed(1)}`,
      );
    } catch (e) {
      console.warn(e);
    }
  }

  async refreshBranch() {
    const branch = await invoke<string | null>("git_branch", { cwd: this.cwd }).catch(console.warn);
    this.showCwd(branch || null);
  }

  // Desktop shows the full path; phones (CSS) show only the last folder.
  showCwd(branch: string | null) {
    const dir = this.cwd.replace(/^\/Users\/[^/]+/, "~");
    const leaf = dir.split("/").filter(Boolean).pop() ?? dir;
    const b = branch ? ` (${branch})` : "";
    this.fCwd.title = dir + b;
    this.fCwd.replaceChildren(el("span", "cwd-full", dir), el("span", "cwd-leaf", leaf), b);
  }

  // `st` is a get_state result.
  showModel(st: Msg) {
    this.model = st.model;
    this.thinkingLevel = st.thinkingLevel;
    if (!st.model) {
      this.fModel.textContent = "no model";
      return;
    }
    // Provider and thinking level are hidden on phones (CSS).
    this.fModel.replaceChildren(
      el("span", "model-extra", `(${st.model.provider}) `),
      st.model.id,
      el("span", "model-extra", st.model.reasoning ? ` think:${st.thinkingLevel}` : ""),
    );
  }

  refreshModel() {
    return this.rpc({ type: "get_state" }).then((st) => this.showModel(st), console.warn);
  }

  // Up on the first line / Down on the last line walk through earlier prompts.
  recall(dir: -1 | 1) {
    const { value, selectionStart: a, selectionEnd: b } = this.input;
    if (a !== b || (dir < 0 ? value.slice(0, a) : value.slice(a)).includes("\n")) return false;
    const i = this.histIdx + dir;
    if (i < 0 || i > this.history.length) return false;
    if (this.histIdx === this.history.length) this.draft = value;
    this.histIdx = i;
    this.setInput(i === this.history.length ? this.draft : this.history[i]);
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
    // Long text pastes show as a one-line marker; send() swaps the full text back in.
    const text = dt?.getData("text/plain") ?? "";
    const lines = text.replace(/\n$/, "").split("\n");
    if (lines.length > 10) {
      ev.preventDefault();
      const marker = `[paste #${this.pastes.size + 1} + ${lines.length - 1} lines]`;
      this.pastes.set(marker, text);
      document.execCommand("insertText", false, marker); // keeps undo and fires input
    }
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
    this.summaryText.textContent = this.summary.title = s ?? "";
    this.summary.hidden = !s;
  }

  // Regenerates the AI summary in the background if the thread changed.
  refreshSummary() {
    const f = this.file;
    if (!f) return;
    invoke<string | null>("summary_refresh", { file: f, long: true })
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

  shown() {
    this.follow = true;
    this.stick();
    // Touch devices: focusing would pop the on-screen keyboard on every tab switch.
    if (!matchMedia("(pointer: coarse)").matches) this.input.focus();
  }

  updateState() {
    const s = this.state;
    if (this.btn.dataset.state === s) return;
    this.btn.dataset.state = this.pane.dataset.state = s;
    this.status.title = STATE_LABEL[s];
    stateChanged();
  }

  setRunning(r: boolean) {
    if (r && !this.running) {
      const start = Date.now();
      const tick = () => (this.fTimer.textContent = fmtDuration(Date.now() - start));
      tick();
      this.timer = window.setInterval(tick, 1000);
      this.fTimer.classList.add("running");
    } else if (!r) {
      clearInterval(this.timer);
      this.fTimer.classList.remove("running");
    }
    if (r) this.setUnread(false);
    else if (this.running && (this !== active || !document.hasFocus())) this.setUnread(true);
    this.running = r;
    this.updateState();
  }

  setInput(value: string) {
    this.input.value = value;
    this.fit();
  }

  /** Grows the prompt with its text; CSS max-height caps it (then it scrolls). */
  fit() {
    const ta = this.input;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight + ta.offsetHeight - ta.clientHeight}px`;
  }

  // While a run is going, Enter steers and Opt+Q (`queue`) waits for the run to finish.
  async send(queue = false) {
    const raw = this.input.value;
    let full = raw;
    for (const [marker, text] of this.pastes) full = full.split(marker).join(text);
    const message = full.trim();
    const saved = this.images;
    if ((!message && !saved.length) || this.exited) return;
    const [, name, arg = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(message) ?? [];
    this.showHints([]);
    if (name && (BUILTIN.has(name) || (TUI_ONLY.has(name) && !this.extCommands.has(name)))) {
      this.setInput("");
      this.pastes.clear();
      this.remember(message);
      return this.command(name, arg.trim());
    }
    // `!cmd` runs in the shell without prompting the model; `!!cmd` also keeps the output out of its context (as in pi).
    const bang = /^(!!?)\s*([\s\S]+)$/.exec(message);
    if (bang && !saved.length) {
      this.pastes.clear();
      return this.bash(bang[2], bang[1] === "!!");
    }
    const behavior = this.running ? (queue ? "followUp" : "steer") : undefined;
    this.follow = true;
    this.setInput("");
    this.setImages([]);
    try {
      await this.rpc({
        type: "prompt",
        // Some providers (pi-sub-anthropic) send pi's empty text block as-is and Anthropic rejects it.
        message: message || IMAGE_ONLY,
        ...(saved.length ? { images: saved.map((im) => ({ type: "image", ...im })) } : {}),
        ...(behavior ? { streamingBehavior: behavior } : {}),
      });
      this.pastes.clear();
    } catch (e) {
      this.note(String(e), "error");
      this.setInput(raw);
      this.setImages(saved);
    }
    this.stick();
  }

  async bash(command: string, excludeFromContext: boolean) {
    if (this.bashOut) return this.note("A shell command is already running (Esc stops it)", "error");
    this.setInput("");
    this.remember(`${excludeFromContext ? "!!" : "!"}${command}`);
    this.follow = true;
    const card = this.bashCard(command, "");
    card.classList.add("running");
    card.open = true;
    const out = (this.bashOut = card.querySelector<HTMLElement>(".tool-out")!);
    this.stick();
    try {
      const r = await this.rpc({ type: "bash", command, ...(excludeFromContext ? { excludeFromContext } : {}) });
      out.textContent = clip(r.output ?? "");
      card.classList.add(r.exitCode || r.cancelled ? "error" : "ok");
    } catch (e) {
      card.classList.add("error");
      this.note(String(e), "error");
    }
    card.classList.remove("running");
    this.bashOut = undefined;
    this.stick();
  }

  bashCard(command: string, output: string) {
    const card = el("details", "tool");
    const head = el("summary", "tool-head");
    head.append(el("span", "tool-name", "$"), el("span", "tool-args", command));
    card.append(head, el("pre", "tool-out", clip(output)));
    this.inner.append(card);
    return card;
  }

  remember(text: string) {
    if (!text || text === this.history[this.history.length - 1]) return;
    const recalling = this.histIdx < this.history.length;
    this.history.push(text);
    if (!recalling) this.histIdx = this.history.length;
  }

  // ---------- model, thinking, slash commands ----------

  // /reload: RPC has no reload, so restart pi on the same session (picks up extensions, skills, templates, context files).
  async reload() {
    if (this.running) return this.note("Stop the run before reloading", "warning");
    const st = await this.rpc({ type: "get_state" });
    const old = this.id;
    const { id, queue } = await spawn(this.cwd, st.messageCount ? st.sessionFile : undefined);
    invoke("rpc_kill", { tab: old }).catch(console.error);
    tabs.delete(old); // its last events and exit are dropped
    this.id = id;
    this.queue = queue;
    tabs.set(id, this);
    this.exited = false;
    this.input.disabled = false;
    this.dialogs.clear();
    this.updateState();
    stateChanged();
    try {
      await this.reloadSession();
      this.loadCommands();
      this.note("Reloaded extensions, skills, prompts, and context files");
    } finally {
      this.flush();
    }
  }

  // Renders history, then the events that arrived meanwhile. Also used to attach to a running tab.
  async load() {
    const known = this.file;
    const summary = (file: string) => invoke<string | null>("summary_get", { file, long: true }).then((s) => this.setSummary(s), console.warn);
    if (known) summary(known);
    try {
      const [{ messages }, st] = await Promise.all([this.rpc({ type: "get_messages" }), this.rpc({ type: "get_state" })]);
      messages.forEach((m: Msg) => this.renderMessage(m));
      this.file ??= st.sessionFile;
      this.sessionId = st.sessionId;
      if (st.sessionName) this.label.textContent = st.sessionName;
      if (st.isStreaming) this.setRunning(true); // attached mid-run: the streaming message shows from its next delta
      if (!known && this.file) summary(this.file);
      stateChanged();
      this.showModel(st);
      this.refreshStats();
      this.refreshBranch();
      this.refreshSummary();
      this.loadCommands();
    } catch (e) {
      this.note(String(e), "error");
    }
    this.flush();
    this.follow = true;
    this.stick();
  }

  flush() {
    const q = this.queue ?? [];
    this.queue = undefined;
    q.forEach((m) => this.onEvent(m));
  }

  loadCommands() {
    this.rpc({ type: "get_commands" }).then(({ commands }: { commands: Cmd[] }) => {
      this.extCommands = new Set(commands.filter((c) => c.source === "extension").map((c) => c.name));
      const builtin = [...BUILTIN].map(([name, description]) => ({ name, description }));
      this.commands = [...builtin, ...commands.filter((c) => !BUILTIN.has(c.name))];
    }, console.warn);
  }

  // ---------- slash command hints ----------

  // Shown while the prompt is just `/` plus a partial name: prefix matches first, then substring.
  updateHints() {
    const m = /^\/(\S*)$/.exec(this.input.value);
    if (!m) return this.showHints([]);
    const q = m[1].toLowerCase();
    const starts = this.commands.filter((c) => c.name.toLowerCase().startsWith(q));
    const has = this.commands.filter((c) => !starts.includes(c) && c.name.toLowerCase().includes(q));
    this.showHints([...starts, ...has]);
  }

  showHints(list: Cmd[], sel = 0) {
    this.hintList = list;
    this.hintSel = sel;
    this.hints.hidden = !list.length;
    this.hints.replaceChildren(
      ...list.map((c, i) => {
        const row = el("div", i === sel ? "slash-hint sel" : "slash-hint");
        row.append(el("span", "slash-name", `/${c.name}`), el("span", "slash-desc", c.description ?? ""));
        if (c.source) row.append(el("span", "slash-src", c.source));
        row.onmousedown = (ev) => ev.preventDefault(); // keep focus in the prompt
        row.onclick = () => this.complete(c);
        return row;
      }),
    );
    this.hints.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }

  complete(c: Cmd) {
    this.setInput(`/${c.name} `);
    this.showHints([]);
    this.input.focus();
  }

  // Up/Down move, Tab completes, Enter completes (or sends when already complete), Esc hides.
  hintKey(ev: KeyboardEvent) {
    if (!this.hintList.length || ev.metaKey || ev.ctrlKey || ev.altKey) return false;
    const n = this.hintList.length;
    const c = this.hintList[this.hintSel];
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") this.showHints(this.hintList, (this.hintSel + (ev.key === "ArrowDown" ? 1 : n - 1)) % n);
    else if (ev.key === "Tab" && !ev.shiftKey) this.complete(c);
    else if (ev.key === "Enter" && !ev.shiftKey && this.input.value !== `/${c.name}`) this.complete(c);
    else if (ev.key === "Escape") this.showHints([]);
    else return false;
    ev.preventDefault();
    return true;
  }

  // After /new or /clone the process is on a different session file.
  async reloadSession() {
    const st = await this.rpc({ type: "get_state" });
    this.file = st.sessionFile;
    this.sessionId = st.sessionId;
    stateChanged();
    this.showModel(st);
    this.refreshStats();
  }

  async cycleThinking() {
    try {
      const r = await this.rpc({ type: "cycle_thinking_level" });
      if (!r) return this.note("This model has no thinking levels");
      this.refreshModel();
    } catch (e) {
      this.note(String(e), "error");
    }
  }

  // An exact `provider/id` or `id` switches at once; otherwise the picker opens, filtered by `query`.
  async pickModel(query = "") {
    try {
      const { models } = await this.rpc({ type: "get_available_models" });
      const m =
        models.find((x: Msg) => query && (modelId(x) === query || x.id === query)) ??
        (await pick<Msg>(models, modelId, {
          title: "Model",
          query,
          current: models.find((x: Msg) => this.model && modelId(x) === modelId(this.model)),
          hint: (x) => x.name ?? "",
        }));
      if (m) {
        await this.rpc({ type: "set_model", provider: m.provider, modelId: m.id });
        this.refreshModel();
      }
    } catch (e) {
      this.note(String(e), "error");
    }
    this.input.focus();
  }

  async setThinking(level: string) {
    const { levels } = await this.rpc({ type: "get_available_thinking_levels" });
    level ||= (await pick<string>(levels, (l) => l, { title: "Thinking level", current: this.thinkingLevel })) ?? "";
    this.input.focus();
    if (!level) return;
    if (!levels.includes(level)) return this.note(`Unknown thinking level "${level}"; this model has: ${levels.join(", ")}`, "error");
    await this.rpc({ type: "set_thinking_level", level });
    this.refreshModel();
  }

  async command(name: string, arg: string) {
    if (TUI_ONLY.has(name)) return this.note(`/${name} is only available in the pi terminal app`);
    try {
      switch (name) {
        case "model":
          return await this.pickModel(arg);
        case "thinking":
          return await this.setThinking(arg);
        case "hotkeys":
          return openSettings();
        case "quit":
          return this.close();
        case "reload":
          return await this.reload();
        case "new": {
          const r = await this.rpc({ type: "new_session" });
          if (r?.cancelled) return this.note("New session cancelled by an extension");
          this.inner.replaceChildren();
          this.tools.clear();
          this.blocks.clear();
          this.cur = undefined;
          this.label.textContent = "New session";
          this.setSummary(null);
          await this.reloadSession();
          break;
        }
        case "clone": {
          const r = await this.rpc({ type: "clone" });
          if (r?.cancelled) return this.note("Clone cancelled by an extension");
          await this.reloadSession();
          this.note("Cloned into a new session");
          break;
        }
        case "name":
          if (!arg) {
            const st = await this.rpc({ type: "get_state" });
            this.note(st.sessionName ? `Session name: ${st.sessionName}` : "No session name; set one with /name <name>");
          } else {
            await this.rpc({ type: "set_session_name", name: arg });
            this.label.textContent = arg;
            this.note(`Session named "${arg}"`);
          }
          break;
        case "session": {
          const [st, s] = await Promise.all([this.rpc({ type: "get_state" }), this.rpc({ type: "get_session_stats" })]);
          const ctx = s.contextUsage;
          this.note(
            [
              st.sessionName && `Name: ${st.sessionName}`,
              `File: ${s.sessionFile ?? "(not saved)"}`,
              `ID: ${s.sessionId}`,
              st.model && `Model: ${modelId(st.model)}, thinking ${st.thinkingLevel}`,
              `Messages: ${s.userMessages} user, ${s.assistantMessages} assistant, ${s.toolCalls} tool calls`,
              `Tokens: ${num(s.tokens?.input)} in, ${num(s.tokens?.output)} out, ${num(s.tokens?.cacheRead)} cache read, ${num(s.tokens?.cacheWrite)} cache write`,
              `Cost: $${(s.cost ?? 0).toFixed(4)}`,
              ctx && `Context: ${num(ctx.tokens)} / ${num(ctx.contextWindow)} tokens (${ctx.percent == null ? "?" : Math.round(ctx.percent)}%)`,
            ]
              .filter(Boolean)
              .join("\n"),
          );
          break;
        }
        case "compact": {
          const r = await this.rpc({ type: "compact", ...(arg ? { customInstructions: arg } : {}) });
          this.note(`Compacted: ${num(r?.tokensBefore)} → ~${num(r?.estimatedTokensAfter)} tokens`);
          break;
        }
        case "copy": {
          const { text } = await this.rpc({ type: "get_last_assistant_text" });
          if (text) await copy(text);
          else this.note("No assistant reply to copy");
          break;
        }
        case "export": {
          if (/\.jsonl$/i.test(arg)) return this.note("JSONL export is only available in the pi terminal app");
          const { path } = await this.rpc({ type: "export_html", ...(arg ? { outputPath: arg } : {}) });
          const n = el("div", "note");
          const link = el("button", "link-btn", path);
          link.type = "button";
          link.title = "Show in Finder";
          link.onclick = () => revealItemInDir(path).catch((e) => this.note(String(e), "error"));
          n.append("Exported to ", TAURI ? link : path);
          this.inner.append(n);
          break;
        }
      }
    } catch (e) {
      this.note(String(e), "error");
    }
    this.stick();
  }

  abort() {
    this.rpc({ type: "abort" }).catch((e) => this.note(String(e), "error"));
  }

  close() {
    invoke("rpc_kill", { tab: this.id }).catch(console.error);
    clearInterval(this.timer);
    super.close();
  }

  // Hides the thread from its recent list, then closes the tab.
  async archive() {
    if (this.sessionId) {
      try {
        await invoke("archive_session", { id: this.sessionId, archived: true });
      } catch (e) {
        return this.note(String(e), "error");
      }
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
      card.append(head, el("pre", "tool-in"), el("pre", "tool-out"));
      this.tools.set(id, card);
    }
    card.querySelector(".tool-name")!.textContent = name;
    const a = card.querySelector<HTMLElement>(".tool-args")!;
    a.textContent = argSummary(args);
    a.title = JSON.stringify(args ?? {}, null, 2);
    card.querySelector(".tool-in")!.textContent = clip(argDetail(args));
    // Markdown files get a Preview button (src/markdown.ts listens; desktop only).
    const p = args?.path ?? args?.file_path;
    if (TAURI && typeof p === "string" && /\.(md|markdown)$/i.test(p) && !card.querySelector(".tool-preview")) {
      const path = /^[/~]/.test(p) ? p : `${this.cwd}/${p.replace(/^\.\//, "")}`;
      const b = el("button", "icon-btn tool-preview");
      b.type = "button";
      b.title = "Preview markdown";
      b.append(createElement(Eye, { class: "icon" }));
      b.onclick = (ev) => {
        ev.preventDefault(); // don't toggle the card
        document.dispatchEvent(new CustomEvent("open-markdown", { detail: path }));
      };
      card.querySelector(".tool-head")!.append(b);
    }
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
        const raw = typeof m.content === "string" ? m.content : parts.filter((c) => c.type === "text").map((c) => c.text).join("\n");
        const { skills, text: withNote } = splitSkills(raw);
        const noted = withNote.replace(/\s*\[Image: original \d+x\d+, displayed at[^\]]*\]/g, "").trim();
        const text = noted === IMAGE_ONLY && parts.some((c) => c.type === "image") ? "" : noted;
        for (const s of skills) this.inner.append(skillCard(s.name, s.body));
        if (!text && skills.length) break;
        const box = this.addMsg("user");
        box.append(el("div", "user-text", text), copyBtn(text));
        const imgs = parts.filter((c) => c.type === "image" && c.data);
        if (imgs.length) {
          const row = el("div", "attachments");
          row.append(...imgs.map(thumb));
          box.append(row);
        }
        this.remember(text);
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
        this.bashCard(m.command, m.output ?? "").classList.add(m.exitCode || m.cancelled ? "error" : "ok");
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

  stream(e: Msg, partial?: Msg) {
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
      case "toolcall_start":
      case "toolcall_delta": {
        // Arguments stream in as JSON; the partial message holds them parsed so far.
        const c = (partial ?? e.partial)?.content?.[e.contentIndex];
        if (c?.type !== "toolCall") break;
        const card = this.toolCard(c.id, c.name, c.arguments ?? {});
        if (!this.blocks.has(e.contentIndex)) {
          card.classList.add("running");
          this.blocks.set(e.contentIndex, { el: card, text: "" });
          box.append(card);
        }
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
      const ta = plain(el("textarea", "prompt"));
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
      case "process_exit": // rpc-exit, queued in order with the events
        return this.onExit(msg.code);
      case "agent_start":
        this.setRunning(true);
        break;
      case "agent_settled":
        this.setRunning(false);
        this.refreshSummary();
        this.refreshStats();
        this.refreshBranch();
        break;
      case "message_start":
        if (msg.message?.role === "assistant") {
          this.cur = this.addMsg("assistant");
          this.blocks.clear();
        }
        break;
      case "message_update":
        this.stream(msg.assistantMessageEvent, msg.message);
        break;
      case "message_end":
        if (msg.message?.role === "assistant") {
          this.renderAssistant(this.cur ?? this.addMsg("assistant"), msg.message);
          this.cur = undefined;
          this.blocks.clear();
          this.refreshStats();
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
      case "bash_execution_update":
        if (this.bashOut) this.bashOut.textContent = clip(this.bashOut.textContent + msg.delta);
        break;
      case "auto_retry_start":
        this.note(`Retrying (${msg.attempt}/${msg.maxAttempts}): ${msg.errorMessage}`, "warning");
        break;
      case "compaction_start":
        this.note("Compacting context…");
        break;
      case "compaction_end":
        if (msg.errorMessage) this.note(`Compaction failed: ${msg.errorMessage}`, "error");
        this.refreshStats();
        break;
      case "extension_error":
        this.note(`Extension error: ${msg.error}`, "error");
        break;
      case "queue_update":
        this.queued.replaceChildren(
          ...msg.steering.map((t: string) => el("div", "note", `Steering: ${t.split("\n")[0]}`)),
          ...msg.followUp.map((t: string) => el("div", "note", `Queued: ${t.split("\n")[0]}`)),
        );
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
    this.queued.replaceChildren();
    this.dialogs.clear();
    this.setRunning(false);
    this.note(`pi exited${code == null ? "" : ` (code ${code})`}`, code ? "error" : "info");
    if (code && this.stderr.length) this.inner.append(el("pre", "tool-out", this.stderr.join("\n")));
    this.stick();
  }
}

// ---------- tab management ----------

// `track` = false while Ctrl+Tab cycles, so MRU order holds until Ctrl is released.
function activate(tab?: Tab, track = true) {
  active = tab;
  if (tab && track) mru = [tab, ...mru.filter((t) => t !== tab)];
  for (const t of tabs.values()) {
    t.btn.classList.toggle("active", t === tab);
    t.pane.hidden = t !== tab;
  }
  emptyEl.hidden = !!tab;
  tab?.setUnread(false);
  stateChanged(); // the sidebar highlights the active thread
  tab?.shown();
}

// The active tab finished while the window was in the background: seen once the window is focused.
window.addEventListener("focus", () => active?.setUnread(false));

/** Closes the tab showing `file`, if any. */
export function closeSession(file: string) {
  [...tabs.values()].find((t) => t.file === file)?.close();
}

// Events can arrive before rpc_spawn resolves; hold them while a spawn is in flight. Events for tabs
// this window doesn't show (opened in another window) are dropped.
const early = new Map<number, Msg[]>();
let spawning = 0;

function deliver(id: number, msg: Msg) {
  const t = tabs.get(id);
  if (!(t instanceof ChatTab)) {
    if (!t && spawning) (early.get(id) ?? early.set(id, []).get(id)!).push(msg);
    return;
  }
  if (t.queue) t.queue.push(msg);
  else t.onEvent(msg);
}

// The caller must register the tab (with `queue`) before its next await.
async function spawn(cwd: string, session?: string) {
  spawning++;
  try {
    const id = await invoke<number>("rpc_spawn", { cwd, session });
    return { id, queue: early.get(id) ?? [] };
  } finally {
    if (!--spawning) early.clear();
  }
}

function addTab(id: number, cwd: string, title: string, queue: Msg[]) {
  const tab = new ChatTab(id, cwd, title);
  tab.queue = queue;
  tabs.set(id, tab);
  tabsEl.append(tab.btn);
  contentEl.append(tab.pane);
  return tab;
}

// Opens a tab for `file` (resume) or a new session in `cwd`. Focuses an existing tab for the same file.
// A second open of a file while the first is still spawning reuses it (never two pi on one file).
const opening = new Map<string, Promise<void>>();
export async function openSession(cwd: string, file?: string, title = "New session") {
  const existing = file && [...tabs.values()].find((t) => t.file === file);
  if (existing) return activate(existing);
  if (file && opening.has(file)) return opening.get(file);
  const run = (async () => {
    try {
      const { id, queue } = await spawn(cwd, file);
      const tab = addTab(id, cwd, title, queue);
      tab.file = file;
      activate(tab);
      await tab.load();
    } finally {
      if (file) opening.delete(file);
    }
  })();
  if (file) opening.set(file, run);
  return run;
}

/** Shows the tabs already running in the backend: opened in the app while this is a browser, or before a reload. */
export async function attachTabs() {
  const list = await invoke<{ tab: number; cwd: string }[]>("rpc_tabs");
  for (const { tab: id, cwd } of list) {
    if (tabs.has(id)) continue;
    const tab = addTab(id, cwd, "New session", []);
    mru.push(tab);
    activate(active ?? tab);
    tab.load();
  }
}

// Menu items: Cmd+N new thread like the active tab, Cmd+W close it (never the window), Cmd+X archive and close,
// Cmd+L pick a model. None of them act in Chat mode (chat-app is on screen, not the tabs).
function newThread() {
  if (active) openSession(active.cwd).catch(console.error);
}
listen("new-thread", () => chatMode() || newThread());
listen("close-tab", () => chatMode() || active?.close());
const chat = () => (active instanceof ChatTab ? active : undefined);
listen("archive-thread", () => chatMode() || (chat() ? chat()!.archive() : active?.close()));
listen("model", () => !chatMode() && !document.querySelector("dialog[open]") && chat()?.pickModel());

// Ctrl+W closes the tab; next/prev tab (Ctrl+Tab / Ctrl+Shift+Tab) cycle tabs in MRU order; Cmd+L picks a model.
// Not while a modal (Settings, picker) is open: Settings may be recording a shortcut.
document.addEventListener(
  "keydown",
  (ev) => {
    if (document.querySelector("dialog[open]")) return;
    if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === "KeyW") {
      ev.preventDefault();
      active?.close();
    } else if (matches(ev, "nextTab") || matches(ev, "prevTab")) {
      ev.preventDefault();
      if (!mru.length) return;
      cycle ??= { list: [...mru], i: 0 };
      const n = cycle.list.length;
      cycle.i = (cycle.i + (matches(ev, "prevTab") ? n - 1 : 1)) % n;
      activate(cycle.list[cycle.i], false);
      showSwitcher();
    } else if (!TAURI && matches(ev, "model")) {
      ev.preventDefault();
      chat()?.pickModel();
    } else if (!TAURI && (matches(ev, "new-thread") || matches(ev, "close-tab") || matches(ev, "archive-thread"))) {
      // Native menu items in the app; the browser may keep some combos (Cmd+W, Cmd+N) for itself.
      ev.preventDefault();
      if (matches(ev, "new-thread")) newThread();
      else if (matches(ev, "close-tab")) active?.close();
      else if (chat()) chat()!.archive();
      else active?.close();
    }
  },
  true,
);
// Overlay listing the tabs being cycled, in MRU order, with the current pick highlighted.
const switcher = el("div", "tab-switcher");
function showSwitcher() {
  if (!cycle) return;
  switcher.replaceChildren(
    ...cycle.list.map((t, i) => {
      const row = el("div", i === cycle!.i ? "tab-switcher-row sel" : "tab-switcher-row");
      // Same state dot as the tab (running, needs input, unread).
      const name = el("span", t.unread ? "tab-switcher-name unread" : "tab-switcher-name");
      name.dataset.state = t.state;
      name.append(el("span", "status"), el("span", "", t.label.textContent ?? ""));
      row.append(name, el("span", "picker-hint", t.cwd.replace(/^\/Users\/[^/]+/, "~")));
      return row;
    }),
  );
  if (!switcher.isConnected) document.body.append(switcher);
  switcher.children[cycle.i]?.scrollIntoView({ block: "nearest" });
}
function endCycle() {
  const t = cycle?.list[cycle.i];
  cycle = undefined;
  switcher.remove();
  if (t && tabs.get(t.id) === t) activate(t);
}
// The cycle commits once the shortcut's modifiers are released.
document.addEventListener("keyup", (ev) => cycle && !held(ev, "nextTab") && !held(ev, "prevTab") && endCycle());
window.addEventListener("blur", endCycle);

listen<{ tab: number; msg: Msg }>("rpc", ({ payload: { tab, msg } }) => deliver(tab, msg));
listen<{ tab: number; line: string }>("rpc-stderr", ({ payload: { tab, line } }) => {
  console.warn(`[tab ${tab}]`, line);
  const t = tabs.get(tab);
  if (t instanceof ChatTab) t.stderr = [...t.stderr.slice(-30), line];
});
listen<{ tab: number; code: number | null }>("rpc-exit", ({ payload: { tab, code } }) => deliver(tab, { type: "process_exit", code }));
