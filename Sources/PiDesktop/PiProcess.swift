import Foundation
import Synchronization

nonisolated struct PiError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// One `pi --mode rpc` child. Records are LF-separated JSON; responses are matched to commands by `id`.
nonisolated final class PiProcess: Sendable {
    enum Event: Sendable { case message(JSON), stderr(String), exit(Int32) }

    private struct State {
        var pending: [String: CheckedContinuation<JSON, Error>] = [:]
        var nextID = 0
        var closed = false
    }

    /// Time between closing stdin (orderly shutdown) and SIGKILL.
    private static let grace = 2.0
    private static let running = Mutex<[ObjectIdentifier: PiProcess]>([:])

    private let state = Mutex(State())
    private let process = Process()  // set up in init, then only signalled
    private let stdin = Pipe()
    private let writer = DispatchQueue(label: "pi.stdin")  // a full pipe must not block the main thread

    /// Apps launched from Finder get a minimal PATH; take the login shell's, so `pi` and `node` resolve.
    static let loginPath: String = {
        let env = ProcessInfo.processInfo.environment
        let current = env["PATH"] ?? "/usr/bin:/bin"
        let p = Process(), out = Pipe()
        p.executableURL = URL(filePath: env["SHELL"] ?? "/bin/zsh")
        p.arguments = ["-l", "-c", "printenv PATH"]
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return current }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let login = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return login.isEmpty ? current : "\(login):\(current)"
    }()

    /// Starts pi off the main thread (the first call runs the login shell). Events arrive on the main actor, in order.
    static func spawn(cwd: String, args: [String], onEvent: @escaping @MainActor @Sendable (Event) -> Void) async throws -> PiProcess {
        try await Task.detached { try PiProcess(cwd: cwd, args: args, onEvent: onEvent) }.value
    }

    private init(cwd: String, args: [String], onEvent: @escaping @MainActor @Sendable (Event) -> Void) throws {
        let stdout = Pipe(), stderr = Pipe()
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = Self.loginPath
        process.executableURL = URL(filePath: "/usr/bin/env")
        process.arguments = [env["PI_BIN"] ?? "pi", "--mode", "rpc"] + args
        process.currentDirectoryURL = URL(filePath: cwd)
        process.environment = env
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = stderr
        // Writing to a dead child must fail with EPIPE, not kill the app.
        _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        try process.run()
        Self.running.withLock { $0[ObjectIdentifier(self)] = self }

        let emit: @Sendable (Event) -> Void = { event in
            DispatchQueue.main.async { MainActor.assumeIsolated { onEvent(event) } }
        }
        Thread.detachNewThread {
            Self.readLines(stderr.fileHandleForReading) { emit(.stderr(String(decoding: $0, as: UTF8.self))) }
        }
        Thread.detachNewThread { [self] in
            Self.readLines(stdout.fileHandleForReading) { line in
                guard let msg = try? JSON(data: line) else {
                    return emit(.stderr("bad stdout record: \(String(decoding: line.prefix(500), as: UTF8.self))"))
                }
                if msg["type"] == "response", let id = msg["id"].string,
                    let waiter = state.withLock({ $0.pending.removeValue(forKey: id) })
                {
                    waiter.resume(returning: msg)
                } else {
                    emit(.message(msg))
                }
            }
            let waiters = state.withLock { s in
                s.closed = true
                defer { s.pending = [:] }
                return s.pending.values.map { $0 }
            }
            waiters.forEach { $0.resume(throwing: PiError("pi exited")) }
            process.waitUntilExit()
            _ = Self.running.withLock { $0.removeValue(forKey: ObjectIdentifier(self)) }
            emit(.exit(process.terminationStatus))
        }
    }

    // Splits on LF only: U+2028/2029 are valid inside JSON strings.
    private static func readLines(_ handle: FileHandle, _ body: (Data) -> Void) {
        var line = Data()
        var open = true
        while open {
            autoreleasepool {
                let chunk = handle.availableData
                open = !chunk.isEmpty
                var rest = chunk[...]
                while let nl = rest.firstIndex(of: 10) {
                    line.append(rest[..<nl])
                    if !line.isEmpty { body(line) }
                    line = Data()
                    rest = rest[(nl + 1)...]
                }
                line.append(rest)
            }
        }
        if !line.isEmpty { body(line) }
    }

    private func write(_ command: JSON, onError: @escaping @Sendable (Error) -> Void) {
        let data = Data((command.text() + "\n").utf8)
        writer.async { [stdin] in
            do { try stdin.fileHandleForWriting.write(contentsOf: data) } catch { onError(error) }
        }
    }

    /// Sends a command and returns its response's `data`.
    func send(_ command: [String: JSON]) async throws -> JSON {
        let response = try await withCheckedThrowingContinuation { (c: CheckedContinuation<JSON, Error>) in
            let id: String? = state.withLock { s in
                guard !s.closed else { return nil }
                s.nextID += 1
                s.pending["d\(s.nextID)"] = c
                return "d\(s.nextID)"
            }
            guard let id else { return c.resume(throwing: PiError("pi is not running")) }
            write(.object(command.merging(["id": .string(id)]) { $1 })) { [self] error in
                state.withLock { $0.pending.removeValue(forKey: id) }?.resume(throwing: error)
            }
        }
        guard response["success"].bool else { throw PiError(response["error"].string ?? "command failed") }
        return response["data"]
    }

    /// Sends a record that gets no response (`extension_ui_response`).
    func post(_ record: [String: JSON]) { write(.object(record)) { _ in } }

    /// Closes stdin so pi shuts down cleanly, then SIGKILLs it if it is still there.
    func stop() {
        state.withLock { $0.closed = true }
        writer.async { [stdin] in try? stdin.fileHandleForWriting.close() }
        DispatchQueue.global().asyncAfter(deadline: .now() + Self.grace) { [self] in kill() }
    }

    private func kill() { if process.isRunning { Darwin.kill(process.processIdentifier, SIGKILL) } }

    /// App exit: stops every child and waits for them, at most the grace period.
    static func stopAll() {
        let all = running.withLock { Array($0.values) }
        all.forEach { $0.stop() }
        let end = Date.now + grace
        while Date.now < end, all.contains(where: { $0.process.isRunning }) { usleep(20_000) }
        all.forEach { $0.kill() }
    }
}
