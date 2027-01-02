import AppKit
import SwiftUI

extension NSAttributedString.Key {
    /// Text the hover copy button puts on the clipboard (code blocks, prompts).
    static let copyText = NSAttributedString.Key("pi.copyText")
}

/// Fonts and colors for AppKit text.
enum Style {
    static let text = NSColor(Theme.text), dim = NSColor(Theme.textDim), link = NSColor(Theme.accent2Text)
    static let error = NSColor(Theme.error), warn = NSColor(Theme.warn)

    static func font(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont {
        let d = NSFontDescriptor(fontAttributes: [.family: "Open Sans", .traits: [NSFontDescriptor.TraitKey.weight: weight]])
        return NSFont(descriptor: d, size: size) ?? .systemFont(ofSize: size, weight: weight)
    }

    static func mono(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont { .monospacedSystemFont(ofSize: size, weight: weight) }

    static func paragraph(
        _ blocks: [NSTextBlock] = [], indent: CGFloat = 0, head: CGFloat? = nil, spacing: CGFloat = 0, truncate: Bool = false
    ) -> NSParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.textBlocks = blocks
        p.firstLineHeadIndent = indent
        p.headIndent = head ?? indent
        if let head { p.tabStops = [NSTextTab(textAlignment: .left, location: head)] }
        p.lineSpacing = 2.5
        p.paragraphSpacing = spacing
        if truncate { p.lineBreakMode = .byTruncatingTail }
        return p
    }
}

/// A rounded box behind paragraphs: cards, code blocks, callouts.
nonisolated final class CardBlock: NSTextBlock {
    private var fill: NSColor?, border: NSColor?
    private var borderWidth: CGFloat = 1, radius: CGFloat = 6
    private var bar: NSColor?  // thick left edge
    private var topLine: NSColor?  // only a line above
    private var outer = NSEdgeInsets()

    convenience init(
        fill: NSColor? = nil, border: NSColor? = nil, borderWidth: CGFloat = 1, radius: CGFloat = 6, bar: NSColor? = nil, topLine: NSColor? = nil,
        padding: NSEdgeInsets, margin: NSEdgeInsets = NSEdgeInsets()
    ) {
        self.init()
        (self.fill, self.border, self.borderWidth, self.radius) = (fill, border, borderWidth, radius)
        (self.bar, self.topLine, outer) = (bar, topLine, margin)
        setContentWidth(100, type: .percentageValueType)  // without a width, AppKit ignores the block
        for (edge, p, m) in [
            (NSRectEdge.minX, padding.left, margin.left), (.maxX, padding.right, margin.right),
            (.minY, padding.top, margin.top), (.maxY, padding.bottom, margin.bottom),
        ] {
            setWidth(p, type: .absoluteValueType, for: .padding, edge: edge)
            setWidth(m, type: .absoluteValueType, for: .margin, edge: edge)
        }
    }

    // Never changed after init, so a copy can be the same object.
    override func copy(with zone: NSZone? = nil) -> Any { self }

    override func drawBackground(withFrame frame: NSRect, in view: NSView?, characterRange: NSRange, layoutManager: NSLayoutManager) {
        // `frame` includes the margins.
        let r = NSRect(
            x: frame.minX + outer.left, y: frame.minY + outer.top, width: frame.width - outer.left - outer.right,
            height: frame.height - outer.top - outer.bottom)
        if let topLine {
            topLine.setFill()
            NSRect(x: r.minX, y: r.minY, width: r.width, height: 1).fill()
            return
        }
        let path = NSBezierPath(roundedRect: r.insetBy(dx: borderWidth / 2, dy: borderWidth / 2), xRadius: radius, yRadius: radius)
        if let fill {
            fill.setFill()
            path.fill()
        }
        if let border {
            border.setStroke()
            path.lineWidth = borderWidth
            path.stroke()
        }
        if let bar {
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            bar.setFill()
            NSRect(x: r.minX, y: r.minY, width: 3, height: r.height).fill()
            NSGraphicsContext.restoreGraphicsState()
        }
    }
}

extension NSEdgeInsets {
    init(_ x: CGFloat, _ y: CGFloat) { self.init(top: y, left: x, bottom: y, right: x) }
    init(y: CGFloat) { self.init(top: y, left: 0, bottom: y, right: 0) }
}
