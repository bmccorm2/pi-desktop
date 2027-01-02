import AppKit
import SwiftUI

/// A tool call, a `!` shell command or an expanded skill, shown as a one-line card that opens on click.
struct ToolCall {
    enum Status { case none, running, ok, error }
    var name: String
    var args: JSON = .null
    var summary = ""
    var output = ""
    var status = Status.none
}

/// One thread's messages in a single text view, so text can be selected across all of it.
final class Transcript: NSObject, NSTextViewDelegate {
    enum Kind {
        case user(String, [NSImage])
        case markdown(String)
        case thinking(String)
        case tool(ToolCall)
        case note(String, NoteLevel, link: URL? = nil)
    }
    enum NoteLevel: String { case info, warning, error }

    final class Item {
        fileprivate let id: String
        var kind: Kind
        fileprivate var pieces: [MarkdownText.Piece] = []
        fileprivate var dirty = true
        fileprivate init(id: Int, kind: Kind) { (self.id, self.kind) = ("\(id)", kind) }

        var tool: ToolCall? {
            get { if case .tool(let t) = kind { t } else { nil } }
            set { if let newValue { kind = .tool(newValue) } }
        }
    }

    let scroll = TranscriptScrollView()
    private let view: TranscriptTextView
    private let storage = NSTextStorage()
    private var items: [Item] = []
    private var expanded: Set<String> = []
    private var nextID = 0
    private var scheduled = false
    private static let maxOutput = 20_000

    init(onCopy: @escaping (String) -> Void, onType: @escaping (NSEvent) -> Void) {
        // TextKit 1: it draws NSTextBlock boxes and tables.
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        view = TranscriptTextView(frame: .zero, textContainer: container)
        super.init()
        view.onCopy = onCopy
        view.onType = onType
        view.delegate = self
        scroll.documentView = view
    }

    // MARK: Items

    @discardableResult func append(_ kind: Kind, open: Bool = false) -> Item {
        nextID += 1
        let item = Item(id: nextID, kind: kind)
        if open { expanded.insert(item.id) }
        items.append(item)
        schedule()
        return item
    }

    func changed(_ item: Item) {
        item.dirty = true
        schedule()
    }

    func note(_ text: String, _ level: NoteLevel = .info, link: URL? = nil) { append(.note(text, level, link: link)) }

    func remove(_ item: Item) {
        guard let i = items.firstIndex(where: { $0 === item }) else { return }
        storage.deleteCharacters(in: NSRange(location: offset(of: i), length: length(item)))
        items.remove(at: i)
    }

    func clear() {
        items = []
        expanded = []
        storage.setAttributedString(NSAttributedString())
        scroll.follow = true
    }

    func follow() {
        scroll.follow = true
        scroll.stick()
    }

    private func length(_ item: Item) -> Int { item.pieces.reduce(0) { $0 + $1.text.length } }
    private func offset(of index: Int) -> Int { items[..<index].reduce(0) { $0 + length($1) } }

    // Deltas arrive faster than they need to be drawn: batch them.
    private func schedule() {
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [self] in
            scheduled = false
            flush()
        }
    }

    func flush() {
        guard items.contains(where: \.dirty) else { return }
        view.hideCopyButton()
        storage.beginEditing()
        var at = 0
        for item in items {
            if item.dirty {
                item.dirty = false
                let old = item.pieces, new = render(item)
                // Replace only from the first piece that differs; the rest keeps its layout and selection.
                var same = 0, start = at
                while same < old.count, same < new.count, old[same].text === new[same].text {
                    start += old[same].text.length
                    same += 1
                }
                let text = NSMutableAttributedString()
                new[same...].forEach { text.append($0.text) }
                storage.replaceCharacters(in: NSRange(location: start, length: old[same...].reduce(0) { $0 + $1.text.length }), with: text)
                item.pieces = new
            }
            at += length(item)
        }
        storage.endEditing()
        scroll.stick()
    }

    // MARK: Rendering

    private func render(_ item: Item) -> [MarkdownText.Piece] {
        switch item.kind {
        case .markdown(let s):
            var md = MarkdownText(id: item.id, expanded: expanded)
            return md.pieces(s, reusing: item.pieces)
        case .user(let s, let images): return [.init(key: "", text: user(item, s, images))]
        case .thinking(let s): return [.init(key: "", text: s.isEmpty ? NSAttributedString() : thinking(item, s))]
        case .tool(let t): return [.init(key: "", text: tool(item, t))]
        case .note(let s, let level, let link):
            var a: [NSAttributedString.Key: Any] = [
                .font: Style.font(12), .foregroundColor: level == .error ? Style.error : level == .warning ? Style.warn : Style.dim,
                .paragraphStyle: Style.paragraph(spacing: 8),
            ]
            if let link { (a[.link], a[.foregroundColor]) = (link, Style.link) }
            // Line separators keep a multi-line note one paragraph, without gaps.
            return [.init(key: "", text: NSAttributedString(string: s.replacingOccurrences(of: "\n", with: "\u{2028}") + "\n", attributes: a))]
        }
    }

    private func user(_ item: Item, _ text: String, _ images: [NSImage]) -> NSAttributedString {
        let box = CardBlock(
            fill: NSColor(Theme.callout), bar: NSColor(Theme.accentLine),
            padding: NSEdgeInsets(top: 10, left: 14, bottom: 10, right: 40), margin: NSEdgeInsets(y: 8))
        let style = Style.paragraph([box])
        let out = NSMutableAttributedString()
        if !text.isEmpty {
            out.append(MarkdownText.clipped(
                text, link: "\(item.id)/text", expanded: expanded,
                attributes: [.font: Style.font(14), .foregroundColor: Style.text, .paragraphStyle: style, .copyText: text]))
        }
        for image in images {
            let a = NSTextAttachment()
            a.image = image
            let scale = min(1, 600 / max(image.size.width, 1), 480 / max(image.size.height, 1))
            a.bounds = NSRect(x: 0, y: 0, width: image.size.width * scale, height: image.size.height * scale)
            let line = NSMutableAttributedString(attachment: a)
            line.append(NSAttributedString(string: "\n"))
            line.addAttribute(.paragraphStyle, value: style, range: line.all)
            out.append(line)
        }
        return out
    }

    private func thinking(_ item: Item, _ text: String) -> NSAttributedString {
        let open = expanded.contains(item.id)
        let out = NSMutableAttributedString(
            string: open ? "▾ Thinking\n" : "▸ Thinking\n",
            attributes: [
                .font: Style.font(12), .foregroundColor: Style.dim, .link: MarkdownText.toggleLink(item.id), .paragraphStyle: Style.paragraph(spacing: open ? 2 : 8),
            ])
        if open {
            let box = CardBlock(
                radius: 0, bar: NSColor(Theme.border), padding: NSEdgeInsets(top: 0, left: 12, bottom: 0, right: 0), margin: NSEdgeInsets(top: 2, left: 0, bottom: 8, right: 0))
            out.append(NSAttributedString(
                string: text.trimmingCharacters(in: .newlines) + "\n",
                attributes: [.font: Style.font(12), .foregroundColor: Style.dim, .paragraphStyle: Style.paragraph([box])]))
        }
        return out
    }

    private func tool(_ item: Item, _ t: ToolCall) -> NSAttributedString {
        let border = switch t.status {
        case .none: NSColor(Theme.border)
        case .running: NSColor(Theme.running)
        case .ok: NSColor(Theme.ok)
        case .error: NSColor(Theme.errorBorder)
        }
        let card = CardBlock(
            fill: NSColor(Theme.bgSidebar), border: border, borderWidth: 2, padding: NSEdgeInsets(top: 5, left: 12, bottom: 5, right: 12),
            margin: NSEdgeInsets(y: 4))
        let open = expanded.contains(item.id)
        let name = t.name + (t.status == .running ? " …" : "")
        let summary = t.summary.prefix(400).split(whereSeparator: \.isNewline).joined(separator: " ")
        let out = NSMutableAttributedString(string: open ? "▾ " : "▸ ", attributes: [.font: Style.mono(12), .foregroundColor: Style.dim])
        out.append(NSAttributedString(
            string: name, attributes: [.font: Style.mono(12, .semibold), .foregroundColor: t.status == .error ? Style.error : Style.link]))
        out.append(NSAttributedString(string: "  \(summary)\n", attributes: [.font: Style.mono(12), .foregroundColor: Style.dim]))
        out.addAttributes([.link: MarkdownText.toggleLink(item.id), .paragraphStyle: Style.paragraph([card], truncate: true)], range: out.all)
        guard open else { return out }
        for (text, color) in [(Self.detail(t.args), Style.text), (t.output, Style.dim)] where !text.isEmpty {
            let section = CardBlock(topLine: NSColor(Theme.border), padding: NSEdgeInsets(top: 6, left: 0, bottom: 2, right: 0), margin: NSEdgeInsets(top: 5, left: 0, bottom: 0, right: 0))
            out.append(NSAttributedString(
                string: Self.clip(text) + "\n",
                attributes: [.font: Style.mono(11.5), .foregroundColor: color, .paragraphStyle: Style.paragraph([card, section]), .copyText: text]))
        }
        return out
    }

    private static func clip(_ s: String) -> String {
        let extra = s.utf16.count - maxOutput
        return extra > 0 ? s.prefix(maxOutput) + "\n… (\(extra) more characters)" : s
    }

    /// All arguments, with the ones that name the target first.
    private static func detail(_ args: JSON) -> String {
        let first = ["command", "path", "file_path", "pattern", "query", "url"]
        let rank = { (k: String) in first.firstIndex(of: k) ?? first.count }
        return (args.object ?? [:]).sorted { (rank($0.key), $0.key) < (rank($1.key), $1.key) }
            .map { "\($0.key): \($0.value.string ?? $0.value.text(pretty: true))" }.joined(separator: "\n")
    }

    static func summary(_ args: JSON) -> String {
        for k in ["command", "path", "file_path", "pattern", "query", "url"] { if let s = args[k].string { return s } }
        return args.object?.isEmpty == false ? args.text() : ""
    }

    // MARK: Links

    func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
        if let key = link as? String {
            if expanded.remove(key) == nil { expanded.insert(key) }
            scroll.follow = false  // keep the clicked card where it is
            if let item = items.first(where: { key == $0.id || key.hasPrefix($0.id + "/") }) {
                item.dirty = true
                flush()
            }
            return true
        }
        guard let url = link as? URL else { return true }
        switch url.scheme?.lowercased() {
        case "http", "https", "mailto": NSWorkspace.shared.open(url)
        case "file": NSWorkspace.shared.activateFileViewerSelecting([url])
        default: break  // never open other schemes from model output
        }
        return true
    }
}

/// Stays at the bottom while new text arrives, until the user scrolls up.
final class TranscriptScrollView: NSScrollView {
    var follow = true
    private var goingDown = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        hasVerticalScroller = true
        drawsBackground = false
        contentView.postsBoundsChangedNotifications = true
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(moved), name: NSView.boundsDidChangeNotification, object: contentView)
        center.addObserver(self, selector: #selector(dragged), name: NSScrollView.didLiveScrollNotification, object: self)
    }

    required init?(coder: NSCoder) { fatalError() }

    private var atBottom: Bool { contentView.bounds.maxY >= (documentView?.frame.height ?? 0) - 40 }

    override func scrollWheel(with event: NSEvent) {
        if event.scrollingDeltaY != 0 {
            goingDown = event.scrollingDeltaY < 0
            if !goingDown { follow = false }
        }
        super.scrollWheel(with: event)
    }

    @objc private func moved() { if goingDown, atBottom { follow = true } }

    @objc private func dragged() { if NSEvent.pressedMouseButtons != 0 { follow = atBottom } }

    override func setFrameSize(_ size: NSSize) {
        super.setFrameSize(size)
        stick()
    }

    func stick() {
        guard follow, let text = documentView as? NSTextView, let container = text.textContainer else { return }
        text.layoutManager?.ensureLayout(for: container)
        let y = max(0, text.frame.height - contentView.bounds.height)
        contentView.scroll(to: NSPoint(x: 0, y: y))
        reflectScrolledClipView(contentView)
    }
}

final class TranscriptTextView: NSTextView {
    var onCopy: (String) -> Void = { _ in }
    var onType: (NSEvent) -> Void = { _ in }
    private static let maxWidth: CGFloat = 860
    private var copyTarget = ""

    private lazy var copyButton: NSButton = {
        let b = NSButton(image: NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "Copy")!, target: self, action: #selector(copyBlock))
        b.isBordered = false
        b.contentTintColor = Style.dim
        b.toolTip = "Copy"
        b.isHidden = true
        b.frame.size = NSSize(width: 24, height: 22)
        addSubview(b)
        return b
    }()

    override init(frame: NSRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        isEditable = false
        isSelectable = true
        drawsBackground = false
        isVerticallyResizable = true
        isHorizontallyResizable = false
        autoresizingMask = .width
        maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        linkTextAttributes = [.cursor: NSCursor.pointingHand]
        selectedTextAttributes = [.backgroundColor: NSColor(Color(hex: 0x2f4f60))]
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    required init?(coder: NSCoder) { fatalError() }

    // Plain text only: the boxes mean nothing to other apps.
    override var writablePasteboardTypes: [NSPasteboard.PasteboardType] { [.string] }

    // Centers the text column.
    override func setFrameSize(_ size: NSSize) {
        let inset = NSSize(width: max(20, ((size.width - Self.maxWidth) / 2).rounded()), height: 16)
        if inset != textContainerInset { textContainerInset = inset }
        super.setFrameSize(size)
    }

    // Centers in the whole pane, so the column lines up with the prompt when the scroll bar takes up space.
    override var textContainerOrigin: NSPoint {
        let bar = max(0, (enclosingScrollView?.frame.width ?? bounds.width) - bounds.width)
        return NSPoint(x: textContainerInset.width + (bar / 2).rounded(), y: textContainerInset.height)
    }

    // Selecting text copies it. super returns when the mouse is released.
    override func mouseDown(with event: NSEvent) {
        super.mouseDown(with: event)
        let range = selectedRange()
        if range.length > 0 { onCopy((string as NSString).substring(with: range)) }
    }

    // Typing after a click in the thread goes to the prompt.
    override func keyDown(with event: NSEvent) {
        let typed = event.characters?.unicodeScalars.first.map { $0.value >= 32 && $0.value != 127 && !(0xF700...0xF8FF).contains($0.value) } ?? false
        if typed, event.modifierFlags.isDisjoint(with: [.command, .control]) { onType(event) } else { super.keyDown(with: event) }
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        guard let layoutManager, let textContainer, let storage = textStorage, storage.length > 0 else { return }
        let p = convert(event.locationInWindow, from: nil), o = textContainerOrigin
        let glyph = layoutManager.glyphIndex(for: NSPoint(x: p.x - o.x, y: p.y - o.y), in: textContainer)
        let char = min(layoutManager.characterIndexForGlyph(at: glyph), storage.length - 1)
        var range = NSRange()
        guard let text = storage.attribute(.copyText, at: char, longestEffectiveRange: &range, in: storage.all) as? String else { return hideCopyButton() }
        let box = layoutManager.boundingRect(forGlyphRange: layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil), in: textContainer)
            .offsetBy(dx: o.x, dy: o.y)
        guard p.y > box.minY - 10, p.y < box.maxY + 10 else { return hideCopyButton() }
        copyTarget = text
        copyButton.frame.origin = NSPoint(x: o.x + textContainer.size.width - 32, y: box.minY - 2)
        copyButton.isHidden = false
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        hideCopyButton()
    }

    func hideCopyButton() { copyButton.isHidden = true }

    @objc private func copyBlock() { onCopy(copyTarget) }
}
