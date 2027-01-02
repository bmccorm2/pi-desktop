import AppKit
import Observation

struct SlashCommand: Identifiable, Equatable {
    let name: String, description: String
    var source: String?
    var id: String { name }

    /// Handled by the app. The rest go to pi as prompts: extension commands, templates, skills.
    static let builtin = [
        ("model", "Select a model"), ("thinking", "Set the thinking level"), ("new", "Start a new session"),
        ("name", "Set the session name, or show it"), ("session", "Show session info and stats"),
        ("compact", "Compact the context, optionally with instructions"), ("clone", "Duplicate the session at its current position"),
        ("copy", "Copy the last assistant reply"), ("export", "Export the session as HTML"),
        ("reload", "Reload extensions, skills, prompts, and context files"), ("quit", "Close this tab"),
    ].map { SlashCommand(name: $0.0, description: $0.1) }

    /// pi's interactive-only commands; RPC has no equivalent.
    static let terminalOnly: Set = [
        "settings", "scoped-models", "login", "logout", "llama", "resume", "tree", "fork", "import", "share", "bug", "trust", "mcp", "changelog", "hotkeys",
    ]
}

struct PastedImage: Identifiable {
    let id = UUID()
    let png: Data
    let image: NSImage
}

/// A question from an extension, waiting for an answer.
struct ExtensionDialog: Identifiable {
    enum Method: String { case select, confirm, input, editor }
    let id: String, method: Method
    let title: String, message: String, options: [String], prefill: String, placeholder: String
}

/// One tab: a `pi --mode rpc` process, its transcript and its prompt.
@Observable final class ChatTab: Identifiable {
    enum State { case idle, running, needsInput }

    let id = UUID()
    let cwd: String
    var title: String
    private(set) var file: String?
    private(set) var unread = false
    private(set) var running = false
    private(set) var exited = false
    private(set) var dialogs: [ExtensionDialog] = []
    private(set) var queued: [String] = []
    private(set) var summary: String?
    private(set) var stats = ""
    private(set) var branch: String?
    private(set) var modelText = ""
    private(set) var runStart: Date?
    private(set) var runEnd: Date?
    var images: [PastedImage] = []
    private(set) var hints: [SlashCommand] = []
    private(set) var hintIndex = 0

    var state: State { !dialogs.isEmpty ? .needsInput : running ? .running : .idle }

    @ObservationIgnored private(set) var transcript: Transcript!
    @ObservationIgnored let prompt = PromptView()
    @ObservationIgnored private unowned let app: AppModel

    @ObservationIgnored private var pi: PiProcess?
    @ObservationIgnored private var spawning: Task<Void, Never>?
    @ObservationIgnored private var generation = 0  // drops events of a process replaced by /reload
    @ObservationIgnored private var held: [PiProcess.Event]? = []  // events that wait until history is shown
    @ObservationIgnored private var closed = false
    @ObservationIgnored private var sessionID: String?
    @ObservationIgnored private var model: String?
    @ObservationIgnored private var thinkingLevel = ""
    @ObservationIgnored private var stderr: [String] = []
    @ObservationIgnored private var commands = SlashCommand.builtin

    @ObservationIgnored private var blocks: [Int: (item: Transcript.Item, text: String)] = [:]  // the streaming message, by contentIndex
    @ObservationIgnored private var tools: [String: Transcript.Item] = [:]
    @ObservationIgnored private var bashItem: Transcript.Item?

    @ObservationIgnored private var history: [String] = []  // sent prompts, for Up/Down
    @ObservationIgnored private var historyIndex = 0  // history.count while not recalling
    @ObservationIgnored private var draft = ""
    @ObservationIgnored private var pastes: [(marker: String, text: String)] = []

    private static let newTitle = "New session"
    /// Sent with image-only prompts, because some providers reject an empty text block. Hidden in the thread.
    private static let imageOnly = "(see attached image)"

    init(app: AppModel, cwd: String, file: String?, title: String?) {
        (self.app, self.cwd, self.file, self.title) = (app, cwd, file, title ?? Self.newTitle)
        transcript = Transcript(
            onCopy: { [unowned app] in app.copy($0) },
            onType: { [unowned prompt] event in
                prompt.focus()
                prompt.text.keyDown(with: event)
            })
        prompt.onKey = { [unowned self] in handleKey($0) }
        prompt.onChange = { [unowned self] in
            historyIndex = history.count
            updateHints()
        }
        prompt.onPasteImages = { [unowned self] in images += $0 }
        prompt.onPasteText = { [unowned self] in marker(for: $0) }
        start(session: file)
    }

    // MARK: Process

    /// The returned task ends once the history is shown.
    @discardableResult private func start(session: String?) -> Task<Void, Never> {
        generation += 1
        let current = generation
        held = []
        let onEvent: @MainActor @Sendable (PiProcess.Event) -> Void = { [weak self] event in
            guard let self, generation == current else { return }
            if held != nil { held!.append(event) } else { handle(event) }
        }
        spawning = Task {
            do {
                let p = try await PiProcess.spawn(cwd: cwd, args: session.map { ["--session", $0] } ?? [], onEvent: onEvent)
                if closed || generation != current { return p.stop() }
                pi = p
            } catch {
                exited = true
                transcript.note("Could not start pi in \(cwd): \(error.localizedDescription)", .error)
            }
        }
        return Task { await load() }
    }

    @discardableResult private func rpc(_ type: String, _ args: [String: JSON] = [:]) async throws -> JSON {
        await spawning?.value
        guard let pi else { throw PiError("pi is not running") }
        return try await pi.send(args.merging(["type": .string(type)]) { a, _ in a })
    }

    /// Runs an action and shows its error in the thread.
    private func attempt(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { transcript.note(error.localizedDescription, .error) }
        }
    }

    private func load() async {
        if let file { summary = app.longSummary(file) }
        await spawning?.value
        guard pi != nil else { return }
        do {
            let messages = try await rpc("get_messages")["messages"].array
            messages.forEach(show)
            transcript.flush()
            // Opened mid-run. Only checked here, where events wait: later, a late reply could undo `agent_settled`.
            if try await refreshState()["isStreaming"].bool { setRunning(true) }
            refreshStats()
            loadCommands()
        } catch {
            if !closed { transcript.note(error.localizedDescription, .error) }
        }
        refreshBranch()
        let events = held ?? []
        held = nil
        events.forEach(handle)
    }

    /// Stops pi. The app removes the tab.
    func stop() {
        closed = true
        generation += 1
        pi?.stop()
    }

    func archive() async {
        if let sessionID {
            do { try app.setArchived(sessionID, true) } catch { return transcript.note(error.localizedDescription, .error) }
        }
        app.close(self)
    }

    /// RPC has no reload, so this restarts pi on the same session.
    private func reload() async throws {
        if running { return transcript.note("Stop the run before reloading", .warning) }
        let st = try await rpc("get_state")
        let session = (st["messageCount"].int ?? 0) > 0 ? st["sessionFile"].string : nil
        pi?.stop()
        pi = nil
        (exited, dialogs, queued) = (false, [], [])
        resetThread()
        await start(session: session).value
        transcript.note("Reloaded extensions, skills, prompts, and context files")
    }

    private func resetThread() {
        transcript.clear()
        tools = [:]
        blocks = [:]
    }

    // MARK: Footer and state

    /// Also picks up a session switched by /new, /clone or an extension.
    @discardableResult private func refreshState() async throws -> JSON {
        let st = try await rpc("get_state")
        file = st["sessionFile"].string
        sessionID = st["sessionId"].string
        if let name = st["sessionName"].string { title = name }
        let m = st["model"]
        thinkingLevel = st["thinkingLevel"].string ?? ""
        model = m["id"].string.map { "\(m["provider"].string ?? "")/\($0)" }
        modelText = m["id"].string.map { "(\(m["provider"].string ?? "")) \($0)" + (m["reasoning"].bool ? " think:\(thinkingLevel)" : "") } ?? "no model"
        return st
    }

    private func refreshStats() {
        Task {
            guard let s = try? await rpc("get_session_stats") else { return }
            let context = s["contextUsage"]["percent"].double.map { "\(Int($0.rounded()))" } ?? "?"
            let cost = (s["cost"].double ?? 0).formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US")))
            stats = "↑\(Self.tokens(s["tokens"]["input"])) ↓\(Self.tokens(s["tokens"]["output"]))  CTX \(context)%  $\(cost)"
        }
    }

    private func refreshBranch() {
        Task { branch = await Task.detached { [cwd] in gitBranch(cwd) }.value }
    }

    private static func tokens(_ v: JSON) -> String {
        let n = v.double ?? 0
        return n < 1000 ? "\(Int(n))" : n < 1e6 ? String(format: "%.1fk", n / 1e3) : String(format: "%.1fM", n / 1e6)
    }

    private func setRunning(_ on: Bool) {
        if on, !running { (runStart, runEnd) = (.now, nil) }
        if !on, running {
            runEnd = .now
            if app.active !== self || !NSApp.isActive { unread = true }
        }
        if on { unread = false }
        running = on
    }

    func seen() { if unread { unread = false } }

    private func loadCommands() {
        Task {
            guard let list = try? await rpc("get_commands")["commands"].array else { return }
            let own = Set(SlashCommand.builtin.map(\.name))
            commands = SlashCommand.builtin + list.compactMap { c in
                guard let name = c["name"].string, !own.contains(name) else { return nil }
                return SlashCommand(name: name, description: c["description"].string ?? "", source: c["source"].string)
            }
        }
    }

    // MARK: Prompt

    private func handleKey(_ e: NSEvent) -> Bool {
        let mods = e.modifierFlags.intersection([.command, .control, .option, .shift])
        let returnKey = e.keyCode == 36 || e.keyCode == 76
        if !hints.isEmpty, mods.isEmpty {
            let hint = hints[hintIndex]
            switch e.keyCode {
            case 125: hintIndex = (hintIndex + 1) % hints.count; return true
            case 126: hintIndex = (hintIndex + hints.count - 1) % hints.count; return true
            case 48: complete(hint); return true
            case 53: hints = []; return true
            case 36, 76: if prompt.string != "/\(hint.name)" { complete(hint); return true }
            default: break
            }
        }
        switch (e.keyCode, mods) {
        case (_, []) where returnKey: send()
        case (12, .option): send(queue: true)  // Option+Q
        case (53, []):
            if bashItem != nil { attempt { [self] in try await rpc("abort_bash") } } else if running { attempt { [self] in try await rpc("abort") } } else { return false }
        case (48, .shift): cycleThinking()
        case (126, []): return recall(-1)
        case (125, []): return recall(1)
        default: return false
        }
        return true
    }

    /// Up on the first line and Down on the last walk through earlier prompts.
    private func recall(_ step: Int) -> Bool {
        let value = prompt.string as NSString, range = prompt.text.selectedRange()
        let outside = step < 0 ? value.substring(to: range.location) : value.substring(from: range.location)
        let i = historyIndex + step
        guard range.length == 0, !outside.contains("\n"), (0...history.count).contains(i) else { return false }
        if historyIndex == history.count { draft = prompt.string }
        historyIndex = i
        prompt.string = i == history.count ? draft : history[i]
        return true
    }

    private func remember(_ text: String) {
        guard !text.isEmpty, text != history.last else { return }
        let recalling = historyIndex < history.count
        history.append(text)
        if !recalling { historyIndex = history.count }
    }

    /// Long pastes show as a one-line marker; `send` puts the text back.
    private func marker(for text: String) -> String? {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).count - (text.hasSuffix("\n") ? 1 : 0)
        guard lines > 10 else { return nil }
        let marker = "[paste #\(pastes.count + 1) + \(lines - 1) lines]"
        pastes.append((marker, text))
        return marker
    }

    private func updateHints() {
        let s = prompt.string
        guard s.hasPrefix("/"), !s.contains(where: \.isWhitespace) else { return hints = [] }
        let q = s.dropFirst().lowercased()
        let starts = commands.filter { $0.name.lowercased().hasPrefix(q) }
        hints = starts + commands.filter { c in !starts.contains(c) && c.name.lowercased().contains(q) }
        hintIndex = 0
    }

    func complete(_ c: SlashCommand) {
        prompt.string = "/\(c.name) "
        hints = []
        prompt.focus()
    }

    /// While a run is going, Return steers it and `queue` waits until it ends.
    private func send(queue: Bool = false) {
        let raw = prompt.string, sent = images
        let message = pastes.reduce(raw) { $0.replacingOccurrences(of: $1.marker, with: $1.text) }.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty || !sent.isEmpty, !exited else { return }
        hints = []
        transcript.follow()
        if let m = message.wholeMatch(of: /\/(\S+)\s*([\s\S]*)/) {
            let name = String(m.1)
            let known = commands.first { $0.name == name }
            if known?.source == nil, known != nil || SlashCommand.terminalOnly.contains(name) {
                prompt.string = ""
                pastes = []
                remember(message)
                return attempt { [self] in try await run(name, String(m.2).trimmingCharacters(in: .whitespacesAndNewlines)) }
            }
        }
        // `!cmd` runs in the shell without prompting the model; `!!cmd` also keeps its output out of the context.
        if sent.isEmpty, let m = message.wholeMatch(of: /(!!?)\s*([\s\S]+)/) {
            if bashItem != nil { return transcript.note("A shell command is already running (Esc stops it)", .error) }
            prompt.string = ""
            pastes = []
            remember(message)
            return bash(String(m.2), hidden: m.1 == "!!")
        }
        prompt.string = ""
        images = []
        var args: [String: JSON] = ["message": .string(message.isEmpty ? Self.imageOnly : message)]
        if !sent.isEmpty {
            args["images"] = .array(sent.map { ["type": "image", "mimeType": "image/png", "data": .string($0.png.base64EncodedString())] })
        }
        if running { args["streamingBehavior"] = queue ? "followUp" : "steer" }
        Task {
            do {
                try await rpc("prompt", args)
                pastes = []
            } catch {
                transcript.note(error.localizedDescription, .error)
                if prompt.string.isEmpty { prompt.string = raw }
                images = sent + images
            }
        }
    }

    private func bash(_ command: String, hidden: Bool) {
        let item = transcript.append(.tool(ToolCall(name: "$", summary: command, status: .running)), open: true)
        bashItem = item
        Task {
            do {
                let r = try await rpc("bash", ["command": .string(command), "excludeFromContext": .bool(hidden)])
                item.tool?.output = r["output"].string ?? ""
                item.tool?.status = (r["exitCode"].int ?? 0) != 0 || r["cancelled"].bool ? .error : .ok
            } catch {
                item.tool?.status = .error
                transcript.note(error.localizedDescription, .error)
            }
            bashItem = nil
            transcript.changed(item)
        }
    }

    // MARK: Commands

    private func cycleThinking() {
        attempt { [self] in
            if try await rpc("cycle_thinking_level").isNull { return transcript.note("This model has no thinking levels") }
            try await refreshState()
        }
    }

    /// An exact `provider/id` or `id` switches at once; otherwise the picker opens.
    func pickModel(_ query: String = "") {
        attempt { [self] in
            let models = try await rpc("get_available_models")["models"].array
            let id = { (m: JSON) in "\(m["provider"].string ?? "")/\(m["id"].string ?? "")" }
            let exact = models.first { !query.isEmpty && (id($0) == query || $0["id"].string == query) }
            if let exact { return try await setModel(exact) }
            app.pick(title: "Model", query: query, current: model, options: models.map { .init(id: id($0), hint: $0["name"].string ?? "") }) { [self] choice in
                if let m = models.first(where: { id($0) == choice }) { attempt { try await self.setModel(m) } }
            }
        }
    }

    private func setModel(_ m: JSON) async throws {
        try await rpc("set_model", ["provider": m["provider"], "modelId": m["id"]])
        try await refreshState()
    }

    private func setThinking(_ level: String) async throws {
        let levels = try await rpc("get_available_thinking_levels")["levels"].array.compactMap(\.string)
        let set = { [self] (l: String) in
            attempt { [self] in
                try await rpc("set_thinking_level", ["level": .string(l)])
                try await refreshState()
            }
        }
        if level.isEmpty {
            app.pick(title: "Thinking level", current: thinkingLevel, options: levels.map { .init(id: $0) }, then: set)
        } else if levels.contains(level) {
            set(level)
        } else {
            transcript.note("Unknown thinking level \"\(level)\"; this model has: \(levels.joined(separator: ", "))", .error)
        }
    }

    private func run(_ name: String, _ arg: String) async throws {
        switch name {
        case "model": pickModel(arg)
        case "thinking": try await setThinking(arg)
        case "quit": app.close(self)
        case "reload": try await reload()
        case "new":
            if try await rpc("new_session")["cancelled"].bool { return transcript.note("New session cancelled by an extension") }
            resetThread()
            (title, summary) = (Self.newTitle, nil)
            try await refreshState()
            refreshStats()
        case "clone":
            if try await rpc("clone")["cancelled"].bool { return transcript.note("Clone cancelled by an extension") }
            try await refreshState()
            transcript.note("Cloned into a new session")
        case "name":
            if arg.isEmpty {
                let current = try await rpc("get_state")["sessionName"].string
                transcript.note(current.map { "Session name: \($0)" } ?? "No session name; set one with /name <name>")
            } else {
                try await rpc("set_session_name", ["name": .string(arg)])
                title = arg
                transcript.note("Session named \"\(arg)\"")
            }
        case "session": try await showSession()
        case "compact":
            let r = try await rpc("compact", arg.isEmpty ? [:] : ["customInstructions": .string(arg)])
            transcript.note("Compacted: \(Self.number(r["tokensBefore"])) → ~\(Self.number(r["estimatedTokensAfter"])) tokens")
        case "copy":
            if let text = try await rpc("get_last_assistant_text")["text"].string, !text.isEmpty { app.copy(text) } else { transcript.note("No assistant reply to copy") }
        case "export":
            if arg.lowercased().hasSuffix(".jsonl") { return transcript.note("JSONL export is only available in the pi terminal app") }
            guard let path = try await rpc("export_html", arg.isEmpty ? [:] : ["outputPath": .string(arg)])["path"].string else { return }
            transcript.note("Exported to \(path)", link: URL(filePath: path, relativeTo: URL(filePath: cwd)).absoluteURL)
        default: transcript.note("/\(name) is only available in the pi terminal app")
        }
    }

    private static func number(_ v: JSON) -> String { v.int.map { $0.formatted() } ?? "?" }

    private func showSession() async throws {
        let st = try await rpc("get_state"), s = try await rpc("get_session_stats")
        let t = s["tokens"], c = s["contextUsage"], n = Self.number
        var lines = [
            "File: \(s["sessionFile"].string ?? "(not saved)")", "ID: \(s["sessionId"].string ?? "?")",
            "Model: \(model ?? "none"), thinking \(thinkingLevel)",
            "Messages: \(n(s["userMessages"])) user, \(n(s["assistantMessages"])) assistant, \(n(s["toolCalls"])) tool calls",
            "Tokens: \(n(t["input"])) in, \(n(t["output"])) out, \(n(t["cacheRead"])) cache read, \(n(t["cacheWrite"])) cache write",
            String(format: "Cost: $%.4f", s["cost"].double ?? 0),
        ]
        if let name = st["sessionName"].string { lines.insert("Name: \(name)", at: 0) }
        if !c.isNull { lines.append("Context: \(n(c["tokens"])) / \(n(c["contextWindow"])) tokens (\(c["percent"].double.map { "\(Int($0.rounded()))" } ?? "?")%)") }
        transcript.note(lines.joined(separator: "\n"))
    }

    // MARK: Messages

    private static func text(_ content: JSON) -> String {
        content.string ?? content.array.map { $0["type"] == "text" ? $0["text"].string ?? "" : $0["type"] == "image" ? "[image]" : "" }.joined(separator: "\n")
    }

    /// Shows a finished message, from history or from `message_end`.
    private func show(_ m: JSON) {
        switch m["role"].string {
        case "user": showUser(m["content"])
        case "assistant": finishAssistant(m)
        case "toolResult": updateTool(m["toolCallId"], output: m, status: m["isError"].bool ? .error : .ok)
        case "bashExecution":
            let failed = (m["exitCode"].int ?? 0) != 0 || m["cancelled"].bool
            transcript.append(.tool(ToolCall(name: "$", summary: m["command"].string ?? "", output: m["output"].string ?? "", status: failed ? .error : .ok)))
        case "custom": if m["display"].bool { transcript.note(Self.text(m["content"])) }
        case "compactionSummary": transcript.note("Context compacted")
        case "branchSummary": transcript.note("Branch summary")
        default: break
        }
    }

    private func showUser(_ content: JSON) {
        var text = content.string ?? content.array.filter { $0["type"] == "text" }.compactMap { $0["text"].string }.joined(separator: "\n")
        // Skills arrive expanded as `<skill name="x" …>body</skill>` before the user's own text.
        var skills = 0
        while let m = text.prefixMatch(of: /\s*<skill name="([^"]+)"[^>]*>([\s\S]*?)<\/skill>\s*/) {
            transcript.append(.tool(ToolCall(name: "skill", summary: String(m.1), output: m.2.trimmingCharacters(in: .whitespacesAndNewlines), status: .ok)))
            text.removeSubrange(m.range)
            skills += 1
        }
        text = text.replacing(/\s*\[Image: original \d+x\d+, displayed at[^\]]*\]/, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        let images = content.array.filter { $0["type"] == "image" }.compactMap { $0["data"].string.flatMap { Data(base64Encoded: $0) }.flatMap(NSImage.init(data:)) }
        if !images.isEmpty, text == Self.imageOnly { text = "" }
        guard !text.isEmpty || !images.isEmpty else { return }
        transcript.append(.user(text, images))
        remember(text)
        if title == Self.newTitle, let line = text.split(separator: "\n").first { title = String(line.prefix(40)) }
    }

    private func updateTool(_ id: JSON, output: JSON, status: ToolCall.Status? = nil) {
        guard let item = id.string.flatMap({ tools[$0] }) else { return }
        item.tool?.output = Self.text(output["content"])
        if let status { item.tool?.status = status }
        transcript.changed(item)
    }

    @discardableResult private func tool(_ id: String, _ name: String, _ args: JSON, running: Bool = false) -> Transcript.Item {
        let item = tools[id] ?? transcript.append(.tool(ToolCall(name: name)))
        tools[id] = item
        item.tool?.name = name
        item.tool?.args = args
        item.tool?.summary = Transcript.summary(args)
        if running { item.tool?.status = .running }
        transcript.changed(item)
        return item
    }

    /// Replaces the streamed blocks with the final message.
    private func finishAssistant(_ m: JSON) {
        for (i, c) in m["content"].array.enumerated() {
            let streamed = blocks.removeValue(forKey: i)?.item
            let kind: Transcript.Kind
            switch c["type"].string {
            case "text": kind = .markdown(c["text"].string ?? "")
            case "thinking": kind = .thinking(c["thinking"].string ?? "")
            case "toolCall":
                tool(c["id"].string ?? "", c["name"].string ?? "", c["arguments"])
                continue
            default: continue
            }
            if let streamed {
                streamed.kind = kind
                transcript.changed(streamed)
            } else {
                transcript.append(kind)
            }
        }
        for (_, b) in blocks where b.item.tool == nil { transcript.remove(b.item) }
        blocks = [:]
        if let e = m["errorMessage"].string { transcript.note(e, .error) } else if m["stopReason"] == "aborted" { transcript.note("Aborted") }
    }

    private func stream(_ e: JSON) {
        guard let type = e["type"].string, let i = e["contentIndex"].int else { return }
        switch type {
        case "text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end":
            let thinking = type.hasPrefix("thinking")
            var b = blocks[i] ?? (transcript.append(thinking ? .thinking("") : .markdown("")), "")
            b.text = e["content"].string ?? b.text + (e["delta"].string ?? "")
            b.item.kind = thinking ? .thinking(b.text) : .markdown(b.text)
            blocks[i] = b
            transcript.changed(b.item)
        case "toolcall_start":
            if let id = e["id"].string { blocks[i] = (tool(id, e["toolName"].string ?? "", .null, running: true), "") }
        case "toolcall_end":
            let c = e["toolCall"]
            if let id = c["id"].string { blocks[i] = (tool(id, c["name"].string ?? "", c["arguments"], running: true), "") }
        default: break
        }
    }

    // MARK: Events

    private func handle(_ event: PiProcess.Event) {
        switch event {
        case .message(let m): handle(m)
        case .stderr(let line): stderr = stderr.suffix(30) + [line]
        case .exit(let code):
            pi = nil
            (exited, dialogs, queued) = (true, [], [])
            setRunning(false)
            transcript.note("pi exited" + (code == 0 ? "" : " (code \(code))"), code == 0 ? .info : .error)
            if code != 0, !stderr.isEmpty { transcript.note(stderr.joined(separator: "\n"), .error) }
        }
    }

    private func handle(_ m: JSON) {
        switch m["type"].string {
        case "agent_start":
            setRunning(true)
            // Extensions can switch sessions without an event, so check which file this run writes to.
            Task { try? await refreshState() }
        case "agent_settled":
            setRunning(false)
            refreshStats()
            refreshBranch()
        case "message_start": if m["message"]["role"] == "assistant" { blocks = [:] }
        case "message_update": stream(m["assistantMessageEvent"])
        case "message_end":
            show(m["message"])
            if m["message"]["role"] == "assistant" { refreshStats() }
        case "tool_execution_start": tool(m["toolCallId"].string ?? "", m["toolName"].string ?? "", m["args"], running: true)
        case "tool_execution_update": updateTool(m["toolCallId"], output: m["partialResult"])
        case "tool_execution_end": updateTool(m["toolCallId"], output: m["result"], status: m["isError"].bool ? .error : .ok)
        case "bash_execution_update":
            if let bashItem {
                bashItem.tool?.output += m["delta"].string ?? ""
                transcript.changed(bashItem)
            }
        case "auto_retry_start":
            transcript.note("Retrying (\(m["attempt"].int ?? 0)/\(m["maxAttempts"].int ?? 0)): \(m["errorMessage"].string ?? "")", .warning)
        case "compaction_start": transcript.note("Compacting context…")
        case "compaction_end":
            if let e = m["errorMessage"].string { transcript.note("Compaction failed: \(e)", .error) }
            refreshStats()
        case "extension_error": transcript.note("Extension error: \(m["error"].string ?? "")", .error)
        case "queue_update":
            let line = { (prefix: String) in { (t: JSON) in "\(prefix): \(t.string?.split(separator: "\n").first ?? "")" } }
            queued = m["steering"].array.map(line("Steering")) + m["followUp"].array.map(line("Queued"))
        case "session_info_changed": if let name = m["name"].string { title = name }
        case "extension_ui_request":
            if let method = m["method"].string.flatMap(ExtensionDialog.Method.init), let id = m["id"].string {
                dialogs.append(ExtensionDialog(
                    id: id, method: method, title: m["title"].string ?? "", message: m["message"].string ?? "",
                    options: m["options"].array.compactMap(\.string), prefill: m["prefill"].string ?? "", placeholder: m["placeholder"].string ?? ""))
                if let ms = m["timeout"].double, ms > 0 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) { [weak self] in self?.closeDialog(id, "timed out") }
                }
            } else if m["method"] == "notify" {
                transcript.note(m["message"].string ?? "", m["notifyType"].string.flatMap(Transcript.NoteLevel.init) ?? .info)
            }
        default: break
        }
    }

    func answer(_ dialog: ExtensionDialog, _ reply: [String: JSON], _ shown: String) {
        pi?.post(reply.merging(["type": "extension_ui_response", "id": .string(dialog.id)]) { $1 })
        closeDialog(dialog.id, shown)
        prompt.focus()
    }

    private func closeDialog(_ id: String, _ shown: String) {
        guard let i = dialogs.firstIndex(where: { $0.id == id }) else { return }
        let title = dialogs.remove(at: i).title
        transcript.note("\(title.isEmpty ? "Dialog" : title) → \(shown)")
    }
}
