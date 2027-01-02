import AppKit
import SwiftUI

/// The prompt: a text view that grows with its text, up to a limit.
final class PromptView: NSScrollView {
    let text = PromptTextView.make()
    var onKey: (NSEvent) -> Bool { get { text.onKey } set { text.onKey = newValue } }
    var onChange: () -> Void = {}
    var onPasteImages: ([PastedImage]) -> Void { get { text.onPasteImages } set { text.onPasteImages = newValue } }
    var onPasteText: (String) -> String? { get { text.onPasteText } set { text.onPasteText = newValue } }

    init() {
        super.init(frame: .zero)
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        documentView = text
        text.onEdit = { [unowned self] in
            resize()
            onChange()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    /// Setting this is not a user edit: it does not call `onChange`.
    var string: String {
        get { text.string }
        set {
            text.string = newValue
            text.setSelectedRange(NSRange(location: (newValue as NSString).length, length: 0))
            text.scrollRangeToVisible(text.selectedRange())
            text.needsDisplay = true
            resize()
        }
    }

    func focus() { window?.makeFirstResponder(text) }

    private func resize() { invalidateIntrinsicContentSize() }

    override var intrinsicContentSize: NSSize {
        guard let layout = text.layoutManager, let container = text.textContainer else { return .zero }
        layout.ensureLayout(for: container)
        let line = layout.defaultLineHeight(for: text.font!)
        let most = min(50 * line, (window?.contentView?.bounds.height ?? 800) * 0.6)
        let height = min(max(layout.usedRect(for: container).height, 3 * line), most)
        return NSSize(width: NSView.noIntrinsicMetric, height: ceil(height) + 2 * text.textContainerInset.height)
    }

    override func setFrameSize(_ size: NSSize) {
        let changed = size.width != frame.width
        super.setFrameSize(size)
        if changed { DispatchQueue.main.async { self.resize() } }  // lines wrap differently
    }

    // A tab was shown: type right away.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { DispatchQueue.main.async { self.focus() } }
    }
}

final class PromptTextView: NSTextView {
    var onKey: (NSEvent) -> Bool = { _ in false }
    var onEdit: () -> Void = {}
    var onPasteImages: ([PastedImage]) -> Void = { _ in }
    var onPasteText: (String) -> String? = { _ in nil }
    private static let placeholder = "Message pi… (Enter to send, Shift+Enter for newline, Esc to stop)"

    override init(frame: NSRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        isRichText = false
        allowsUndo = true
        drawsBackground = false
        isVerticallyResizable = true
        autoresizingMask = .width
        maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textContainerInset = NSSize(width: 5, height: 8)
        self.textContainer?.widthTracksTextView = true
        font = Style.font(13)
        textColor = Style.text
        insertionPointColor = Style.text
        isAutomaticQuoteSubstitutionEnabled = false
        isAutomaticDashSubstitutionEnabled = false
        isAutomaticTextReplacementEnabled = false
        isAutomaticSpellingCorrectionEnabled = false
        isAutomaticTextCompletionEnabled = false
        isContinuousSpellCheckingEnabled = false
        isGrammarCheckingEnabled = false
        inlinePredictionType = .no
    }

    static func make() -> PromptTextView {
        // TextKit 1, so the height can be read from the layout manager.
        let storage = NSTextStorage(), layout = NSLayoutManager(), container = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        let view = PromptTextView(frame: .zero, textContainer: container)
        view.ownedStorage = storage
        return view
    }

    private var ownedStorage: NSTextStorage?  // the text system does not retain it

    required init?(coder: NSCoder) { fatalError() }

    override func keyDown(with event: NSEvent) {
        if hasMarkedText() { return super.keyDown(with: event) }  // an input method is composing
        let mods = event.modifierFlags.intersection([.command, .control, .option, .shift])
        if event.keyCode == 9, mods == .control { return paste(nil) }  // Ctrl+V, as in pi's terminal app
        if !onKey(event) { super.keyDown(with: event) }
    }

    override func didChangeText() {
        super.didChangeText()
        needsDisplay = true
        onEdit()
    }

    // Plain text views turn Paste off when the clipboard only has an image.
    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        item.action == #selector(paste(_:)) ? isEditable : super.validateUserInterfaceItem(item)
    }

    override func paste(_ sender: Any?) { paste(from: .general) }

    func paste(from board: NSPasteboard) {
        if let s = board.string(forType: .string), board.types?.contains(.fileURL) != true {
            if let marker = onPasteText(s) { insertText(marker, replacementRange: selectedRange()) } else { insertText(s, replacementRange: selectedRange()) }
            return
        }
        let images = (board.readObjects(forClasses: [NSURL.self, NSImage.self]) ?? []).compactMap { $0 as? NSImage ?? ($0 as? URL).flatMap(NSImage.init(contentsOf:)) }
        let pasted = images.compactMap { image -> PastedImage? in
            guard let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return nil }
            return PastedImage(png: png, image: image)
        }
        if !pasted.isEmpty { onPasteImages(pasted) }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty, !hasMarkedText() else { return }
        let at = NSPoint(x: textContainerOrigin.x + (textContainer?.lineFragmentPadding ?? 0), y: textContainerOrigin.y)
        (Self.placeholder as NSString).draw(at: at, withAttributes: [.font: Style.font(13), .foregroundColor: NSColor(Theme.textFaint)])
    }
}
