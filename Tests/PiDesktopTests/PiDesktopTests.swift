import AppKit
import Testing

@testable import PiDesktop

@Test func parsesSessionFilesIncrementally() throws {
    let url = FileManager.default.temporaryDirectory.appending(path: "\(UUID()).jsonl"), path = url.path
    defer { try? FileManager.default.removeItem(at: url) }
    var text = """
        {"type":"session","id":"abc","cwd":"/tmp/x/"}
        {"type":"message","message":{"role":"user","content":[{"type":"text","text":"  hello\\n world"}]}}

        """
    try text.write(to: url, atomically: true, encoding: .utf8)
    var p = ParsedSession()
    p.readMore(path)
    #expect((p.id, p.cwd, p.prompt) == ("abc", "/tmp/x", "hello world"))

    // An unterminated line is left for later.
    text += #"{"type":"session_info","name":"Renamed"}"#
    try text.write(to: url, atomically: true, encoding: .utf8)
    p.readMore(path)
    #expect(p.name == nil)
    text += "\n"
    try text.write(to: url, atomically: true, encoding: .utf8)
    p.readMore(path)
    #expect(p.name == "Renamed" && p.offset == UInt64(text.utf8.count))

    try "{\"type\":\"message\"}\n".write(to: url, atomically: true, encoding: .utf8)
    var other = ParsedSession()
    other.readMore(path)
    #expect(other.bad)
}

@Test func configKeepsUnknownKeysAndMergesPinned() throws {
    let url = FileManager.default.temporaryDirectory.appending(path: "\(UUID()).json")
    defer { try? FileManager.default.removeItem(at: url) }
    try #"{"pinned":["/a"],"open":["/b","/a/"],"archived":["1"],"x":1}"#.write(to: url, atomically: true, encoding: .utf8)
    let c = try Config(path: url.path)
    #expect(c.open == ["/a", "/b"])
    try c.save(path: url.path)
    let o = try JSON(data: Data(contentsOf: url))
    #expect(o["x"].int == 1 && o["pinned"].isNull && o["archived"].array == ["1"])
}

@Test func sessionDirMatchesPi() {
    #expect(Paths.sessionDir(for: "/Users/bryan/.pi/agent").hasSuffix("/--Users-bryan-.pi-agent--"))
}

@Test func streamingReusesUnchangedBlocks() {
    var md = MarkdownText(id: "1", expanded: [])
    let first = md.pieces("# Title\n\nSome **bold** text\n\n- a\n- b", reusing: [])
    let second = md.pieces("# Title\n\nSome **bold** text\n\n- a\n- b\n- c", reusing: first)
    #expect(first.count == 3 && second.count == 3)
    #expect(second[0].text === first[0].text && second[1].text === first[1].text && second[2].text !== first[2].text)
}

@Test func longCodeBlocksAreClipped() {
    let code = "```\n" + (1...30).map { "line \($0)" }.joined(separator: "\n") + "\n```"
    var md = MarkdownText(id: "1", expanded: [])
    let text = md.pieces(code, reusing: [])[0].text.string
    #expect(text.contains("line 10\n") && !text.contains("line 11") && text.contains("Show 20 more lines"))
}

@Test func piAnswersAndStops() async throws {
    var exited = false
    let pi = try await PiProcess.spawn(cwd: "/tmp", args: ["--no-session"]) { if case .exit = $0 { exited = true } }
    #expect(try await pi.send(["type": "get_state"]).object != nil)
    await #expect(throws: PiError.self) { try await pi.send(["type": "nope"]) }
    pi.stop()
    for _ in 0..<100 where !exited { try await Task.sleep(for: .milliseconds(50)) }
    #expect(exited)
}

@Test func pastesImagesAndLongText() {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let prompt = PromptView()
    var images: [PastedImage] = []
    prompt.onPasteImages = { images += $0 }
    prompt.onPasteText = { $0.count > 20 ? "[marker]" : nil }

    let shot = NSImage(size: NSSize(width: 4, height: 4), flipped: false) { NSColor.red.setFill(); $0.fill(); return true }
    board.clearContents()
    board.setData(shot.tiffRepresentation!, forType: .tiff)  // what a screenshot puts there
    prompt.text.paste(from: board)
    #expect(images.count == 1 && images.first?.png.starts(with: [0x89, 0x50]) == true)

    for s in ["short", String(repeating: "x", count: 30)] {
        board.clearContents()
        board.setString(s, forType: .string)
        prompt.text.paste(from: board)
    }
    #expect(prompt.string == "short[marker]")
}
