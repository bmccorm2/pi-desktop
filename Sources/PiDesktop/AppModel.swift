import AppKit
import Observation

/// Window state: folders, tabs, and what floats above them.
@Observable final class AppModel {
    struct Toast: Identifiable {
        let id = UUID()
        let title: String, body: String
    }

    struct Picker {
        struct Option: Identifiable { let id: String; var hint = "" }
        let title: String, current: String?, options: [Option]
        var query: String
        let choose: (String) -> Void
    }

    private(set) var folders: [Folder] = []
    private(set) var folderError: String?
    private(set) var tabs: [ChatTab] = []
    private(set) var active: ChatTab?
    private(set) var toasts: [Toast] = []
    private(set) var copied = false
    var picker: Picker?
    /// Ctrl+Tab in progress: the tabs, most recent first, and the highlighted one.
    private(set) var cycle: (tabs: [ChatTab], index: Int)?

    private(set) var collapsed = Set(UserDefaults.standard.stringArray(forKey: "collapsed") ?? []) {
        didSet { UserDefaults.standard.set(Array(collapsed), forKey: "collapsed") }
    }
    var sidebarWidth = UserDefaults.standard.object(forKey: "sidebarWidth") as? Double ?? 240 {
        didSet { UserDefaults.standard.set(sidebarWidth, forKey: "sidebarWidth") }
    }

    @ObservationIgnored private var recent: [ChatTab] = []  // most recently used first
    @ObservationIgnored private let scanner = SessionScanner()
    @ObservationIgnored private var watcher: SessionWatcher?
    @ObservationIgnored private var scanning = false
    @ObservationIgnored private var scanAgain = false
    @ObservationIgnored private var copyTimer: Task<Void, Never>?

    func start() {
        watcher = SessionWatcher { [unowned self] in refresh() }
        refresh()
    }

    // MARK: Folders

    /// One scan at a time; a change during a scan starts one more.
    func refresh() {
        if scanning { return scanAgain = true }
        scanning = true
        Task {
            do {
                let list = try await scanner.scan()
                if list != folders { folders = list }
                folderError = nil
                let titles = Dictionary(list.flatMap(\.recent).map { ($0.file, $0.title) }) { a, _ in a }
                for t in tabs { if let s = t.file.flatMap({ titles[$0] }), t.title != s { t.title = s } }
            } catch { folderError = error.localizedDescription }
            scanning = false
            if scanAgain {
                scanAgain = false
                refresh()
            }
        }
    }

    /// Runs a sidebar action; errors show as a toast.
    func attempt(_ action: () throws -> Void) {
        do { try action() } catch { toast("Error", error.localizedDescription) }
    }

    func openFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let path = Paths.normalize(url.path(percentEncoded: false))
        attempt {
            try Config.update { if !$0.open.contains(path) { $0.open.append(path) } }
            refresh()
            newThread(in: path)
        }
    }

    func closeFolder(_ path: String) {
        attempt { try Config.update { $0.open.removeAll { $0 == path } } }
        refresh()
    }

    /// Puts `path` where `target` is.
    func moveFolder(_ path: String, to target: String) {
        guard path != target, let from = folders.firstIndex(where: { $0.path == path }), let to = folders.firstIndex(where: { $0.path == target }) else { return }
        folders.insert(folders.remove(at: from), at: to)
        let order = folders.map(\.path)
        attempt { try Config.update { c in c.open = order.filter(c.open.contains) + c.open.filter { !order.contains($0) } } }
        refresh()
    }

    func toggleFolder(_ path: String) { if collapsed.remove(path) == nil { collapsed.insert(path) } }

    func setArchived(_ id: String, _ on: Bool) throws {
        try Config.update {
            $0.archived.removeAll { $0 == id }
            if on { $0.archived.append(id) }
        }
        refresh()
    }

    func archive(_ s: Session) {
        attempt {
            try setArchived(s.id, true)
            if let t = tab(for: s) { close(t) }
        }
    }

    func openInCodium(_ path: String) {
        guard let codium = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.vscodium") else { return toast("Error", "VSCodium is not installed") }
        NSWorkspace.shared.open([URL(filePath: path)], withApplicationAt: codium, configuration: NSWorkspace.OpenConfiguration())
    }

    func longSummary(_ file: String) -> String? { Summaries.load(Paths.summaries)[file] }

    // MARK: Tabs

    func tab(for s: Session) -> ChatTab? { tabs.first { $0.file == s.file } }

    func open(_ s: Session) { if let t = tab(for: s) { activate(t) } else { add(ChatTab(app: self, cwd: s.cwd, file: s.file, title: s.title)) } }

    func newThread(in cwd: String? = nil) {
        guard let cwd = cwd ?? active?.cwd else { return }
        add(ChatTab(app: self, cwd: cwd, file: nil, title: nil))
    }

    private func add(_ t: ChatTab) {
        tabs.append(t)
        activate(t)
    }

    func activate(_ t: ChatTab) {
        recent = [t] + recent.filter { $0 !== t }
        collapsed.remove(t.cwd)
        show(t)
    }

    private func show(_ t: ChatTab?) {
        active = t
        t?.seen()
    }

    func close(_ t: ChatTab) {
        t.stop()
        cycle = nil
        tabs.removeAll { $0 === t }
        recent.removeAll { $0 === t }
        if active === t { show(recent.first) }
    }

    /// Ctrl+Tab: shows tabs in most-recent order. The order changes only once Ctrl is released.
    func cycleTabs(_ step: Int) {
        guard !recent.isEmpty else { return }
        var c = cycle ?? (recent, 0)
        c.index = (c.index + step + c.tabs.count) % c.tabs.count
        cycle = c
        show(c.tabs[c.index])
    }

    func endCycle() {
        guard let c = cycle else { return }
        cycle = nil
        activate(c.tabs[c.index])
    }

    // MARK: Overlays

    func pick(title: String, query: String = "", current: String?, options: [Picker.Option], then choose: @escaping (String) -> Void) {
        picker = Picker(title: title, current: current, options: options, query: query, choose: choose)
    }

    func closePicker(_ choice: String? = nil) {
        let p = picker
        picker = nil
        active?.prompt.focus()
        if let choice { p?.choose(choice) }
    }

    func toast(_ title: String, _ body: String) {
        let t = Toast(title: title, body: body)
        toasts.insert(t, at: 0)
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in self?.dismiss(t) }
    }

    func dismiss(_ t: Toast) { toasts.removeAll { $0.id == t.id } }

    func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = true
        copyTimer?.cancel()
        copyTimer = Task {
            try? await Task.sleep(for: .seconds(1.5))
            if !Task.isCancelled { copied = false }
        }
    }
}
