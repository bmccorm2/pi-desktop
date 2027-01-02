import CoreServices
import Foundation

nonisolated struct Session: Identifiable, Equatable, Sendable {
    let id: String, file: String, cwd: String
    var title: String
    let modified: Date
}

nonisolated struct Folder: Identifiable, Equatable, Sendable {
    let path: String
    var recent: [Session] = [], archived: [Session] = []
    var id: String { path }
    var name: String { path == "/" ? "/" : (path as NSString).lastPathComponent }
}

nonisolated enum Paths {
    static let home = NSHomeDirectory()
    /// Shared with the Tauri app, so open and archived folders carry over.
    static let appDir = home + "/Library/Application Support/pi-desktop"
    static let config = appDir + "/config.json"
    static let titles = appDir + "/thread-summaries-v6.json"
    static let summaries = appDir + "/thread-summaries-long-v1.json"
    static let sessions: String = {
        let dir = ProcessInfo.processInfo.environment["PI_CODING_AGENT_DIR"] ?? ""
        return ((dir.isEmpty ? "~/.pi/agent" : dir) as NSString).expandingTildeInPath + "/sessions"
    }()

    static func normalize(_ path: String) -> String {
        var p = Substring(path)
        while p.count > 1, p.hasSuffix("/") { p.removeLast() }
        return String(p)
    }

    /// pi's session folder for a cwd: `--<path with / \ : as ->--`.
    /// Ignores pi's `sessionDir` setting, like the Tauri app.
    static func sessionDir(for cwd: String) -> String {
        let name = cwd.drop { $0 == "/" || $0 == "\\" }.map { "/\\:".contains($0) ? "-" : String($0) }.joined()
        return "\(sessions)/--\(name)--"
    }

    static func tilde(_ path: String) -> String { (path as NSString).abbreviatingWithTildeInPath }
}

/// `config.json`. Read from disk for every change, so edits by the Tauri app and unknown keys survive.
nonisolated struct Config {
    private var raw: [String: Any] = [:]
    var open: [String] = []
    var archived: [String] = []

    init(path: String = Paths.config) throws {
        guard FileManager.default.fileExists(atPath: path) else { return }
        let data = try Data(contentsOf: URL(filePath: path))
        guard let o = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw PiError("\(path) is not a JSON object") }
        raw = o
        // `pinned` is the old name for starred folders; they became open folders.
        let all = (o["pinned"] as? [String] ?? []) + (o["open"] as? [String] ?? [])
        var seen = Set<String>()
        open = all.map(Paths.normalize).filter { seen.insert($0).inserted }
        archived = o["archived"] as? [String] ?? []
    }

    func save(path: String = Paths.config) throws {
        var o = raw
        o["pinned"] = nil
        o["open"] = open
        o["archived"] = archived
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let data = try JSONSerialization.data(withJSONObject: o, options: [.prettyPrinted, .withoutEscapingSlashes])
        try data.write(to: URL(filePath: path), options: .atomic)
    }

    static func update(_ change: (inout Config) -> Void) throws {
        var c = try Config()
        change(&c)
        try c.save()
    }
}

/// What the sidebar needs from one session file. pi only appends, so a changed file is read on from `offset`.
nonisolated struct ParsedSession {
    private(set) var offset: UInt64 = 0
    private(set) var bad = false  // not a session file
    private(set) var id = "", cwd = ""
    private(set) var name: String?, prompt: String?

    mutating func readMore(_ path: String) {
        guard !bad, let h = FileHandle(forReadingAtPath: path) else { return }
        defer { try? h.close() }
        guard (try? h.seek(toOffset: offset)) != nil, let data = try? h.readToEnd() else { return }
        data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
            guard let base = buf.baseAddress else { return }
            var start = 0
            // An unterminated last line is still being written; leave it for the next read.
            while !bad, start < buf.count, let nl = memchr(base + start, 10, buf.count - start) {
                let length = nl - UnsafeMutableRawPointer(mutating: base + start)
                parse(base + start, length)
                start += length + 1
            }
            offset += UInt64(start)
        }
    }

    private mutating func parse(_ p: UnsafeRawPointer, _ n: Int) {
        func json() -> JSON { (try? JSON(data: Data(bytes: p, count: n))) ?? .null }
        // Only parse lines that can matter: tool results can be huge.
        func contains(_ s: StaticString) -> Bool { memmem(p, n, s.utf8Start, s.utf8CodeUnitCount) != nil }

        if id.isEmpty {
            let v = json()
            guard v["type"] == "session", let i = v["id"].string, !i.isEmpty, let c = v["cwd"].string, c.hasPrefix("/") else {
                bad = true
                return
            }
            (id, cwd) = (i, Paths.normalize(c))
        } else if contains(#"{"type":"session_info""#) {
            let v = json()
            guard v["type"] == "session_info" else { return }
            let s = v["name"].string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            name = s.isEmpty ? nil : s
        } else if prompt == nil, contains(#""role":"user""#) {
            let v = json(), content = v["message"]["content"]
            guard v["type"] == "message", v["message"]["role"] == "user" else { return }
            let text = content.string ?? content.array.first { $0["type"] == "text" }?["text"].string ?? ""
            prompt = String(text.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(200))
        }
    }
}

/// Lists folders and their threads. An actor, because a first scan reads many files.
actor SessionScanner {
    private struct Entry { var modified: Date, size: Int, parsed: ParsedSession }
    private static let recentMax = 5, archivedMax = 10

    private var cache: [String: Entry] = [:]

    func scan() throws -> [Folder] {
        let config = try Config()
        let archived = Set(config.archived)
        let titles = Summaries.load(Paths.titles)
        return config.open.map { list($0, archived: archived, titles: titles) }
    }

    private func list(_ cwd: String, archived: Set<String>, titles: [String: String]) -> Folder {
        var folder = Folder(path: cwd)
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        let urls = (try? FileManager.default.contentsOfDirectory(at: URL(filePath: Paths.sessionDir(for: cwd)), includingPropertiesForKeys: keys)) ?? []
        let files = urls.filter { $0.pathExtension == "jsonl" }.compactMap { url -> (path: String, modified: Date, size: Int)? in
            guard let v = try? url.resourceValues(forKeys: Set(keys)), let m = v.contentModificationDate, let s = v.fileSize else { return nil }
            return (url.path(percentEncoded: false), m, s)
        }
        // Newest first, and stop once both lists are full, so old history isn't read.
        for f in files.sorted(by: { ($0.modified, $1.path) > ($1.modified, $0.path) }) {
            if folder.recent.count >= Self.recentMax, folder.archived.count >= Self.archivedMax { break }
            let p = parsed(f.path, f.modified, f.size)
            guard !p.bad, p.cwd == cwd else { continue }
            let prompt = p.prompt.flatMap { $0.isEmpty ? nil : $0 }
            let title = p.name ?? titles[f.path] ?? prompt ?? "(untitled)"
            let s = Session(id: p.id, file: f.path, cwd: cwd, title: title, modified: f.modified)
            if archived.contains(p.id) {
                if folder.archived.count < Self.archivedMax { folder.archived.append(s) }
            } else if folder.recent.count < Self.recentMax {
                folder.recent.append(s)
            }
        }
        return folder
    }

    private func parsed(_ path: String, _ modified: Date, _ size: Int) -> ParsedSession {
        var e = cache[path] ?? Entry(modified: .distantPast, size: -1, parsed: ParsedSession())
        if e.modified != modified || e.size != size {
            if size < e.parsed.offset { e.parsed = ParsedSession() }  // rewritten
            e.parsed.readMore(path)
            (e.modified, e.size) = (modified, size)
            cache[path] = e
        }
        return e.parsed
    }
}

/// AI titles and summaries, `{file: [message count, text]}`. Read only for now: the Tauri app generates them.
nonisolated enum Summaries {
    static func load(_ path: String) -> [String: String] {
        guard let data = try? Data(contentsOf: URL(filePath: path)),
            let o = try? JSONSerialization.jsonObject(with: data) as? [String: [Any]]
        else { return [:] }
        return o.compactMapValues { $0.last as? String }
    }
}

/// Calls `onChange` on the main actor when a session file, the config or a title changes.
final class SessionWatcher {
    private var stream: FSEventStreamRef?
    private let onChange: () -> Void

    init(onChange: @escaping () -> Void) {
        self.onChange = onChange
        for dir in [Paths.sessions, Paths.appDir] { try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true) }
        var context = FSEventStreamContext()
        context.info = Unmanaged.passUnretained(self).toOpaque()  // lives as long as the app
        let callback: FSEventStreamCallback = { _, info, _, paths, _, _ in
            let paths = Unmanaged<CFArray>.fromOpaque(paths).takeUnretainedValue() as? [String] ?? []
            guard paths.contains(where: { $0.hasSuffix(".jsonl") || $0.hasSuffix("/config.json") || $0.hasSuffix("/thread-summaries-v6.json") }) else { return }
            nonisolated(unsafe) let info = info!
            MainActor.assumeIsolated { Unmanaged<SessionWatcher>.fromOpaque(info).takeUnretainedValue().onChange() }
        }
        let flags = kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagUseCFTypes
        stream = FSEventStreamCreate(
            nil, callback, &context, [Paths.sessions, Paths.appDir] as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 0.3,
            FSEventStreamCreateFlags(flags))
        if let stream {
            FSEventStreamSetDispatchQueue(stream, .main)
            FSEventStreamStart(stream)
        }
    }
}

/// Current branch of `cwd`, read from `.git/HEAD` (or a worktree's `gitdir:`) without running git.
nonisolated func gitBranch(_ cwd: String) -> String? {
    var dir = URL(filePath: cwd).standardizedFileURL
    while !FileManager.default.fileExists(atPath: dir.appending(path: ".git").path(percentEncoded: false)) {
        if dir.path() == "/" { return nil }
        dir.deleteLastPathComponent()
    }
    var git = dir.appending(path: ".git")
    if let s = try? String(contentsOf: git, encoding: .utf8), s.hasPrefix("gitdir:") {
        git = URL(filePath: s.dropFirst(7).trimmingCharacters(in: .whitespacesAndNewlines), relativeTo: dir)
    }
    guard let head = try? String(contentsOf: git.appending(path: "HEAD"), encoding: .utf8), head.hasPrefix("ref: refs/heads/") else { return nil }
    return head.dropFirst(16).trimmingCharacters(in: .whitespacesAndNewlines)
}
