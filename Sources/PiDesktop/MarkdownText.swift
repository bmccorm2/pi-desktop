import AppKit
import Markdown
import SwiftUI

/// Renders markdown to attributed text, one piece per top-level block. Unchanged pieces are reused while streaming.
struct MarkdownText {
    struct Piece {
        let key: String
        let text: NSAttributedString
    }

    /// Long code blocks show this many lines until expanded.
    static let maxLines = 10

    let id: String  // prefix for the expand links
    let expanded: Set<String>
    private var codeCount = 0

    private struct Context {
        var blocks: [NSTextBlock] = []
        var indent: CGFloat = 0
        var color = Style.text
    }

    init(id: String, expanded: Set<String>) { (self.id, self.expanded) = (id, expanded) }

    mutating func pieces(_ source: String, reusing old: [Piece]) -> [Piece] {
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false)
        var result: [Piece] = []
        for (i, block) in Document(parsing: source, options: [.disableSmartOpts]).children.enumerated() {
            codeCount = 0
            var key = UUID().uuidString
            if let r = block.range {
                let from = max(r.lowerBound.line - 1, 0), to = min(r.upperBound.line, lines.count)
                let open = expanded.filter { $0.hasPrefix("\(id)/\(i)/") }.sorted().joined(separator: " ")
                key = "\(type(of: block)) [\(open)] \(from < to ? lines[from..<to].joined(separator: "\n") : "")"
            }
            let reuse = i < old.count && old[i].key == key
            result.append(reuse ? old[i] : Piece(key: key, text: render(block, Context(), top: i)))
        }
        return result
    }

    // MARK: Blocks

    private mutating func render(_ block: Markup, _ c: Context, top: Int) -> NSAttributedString {
        let out = NSMutableAttributedString()
        switch block {
        case let h as Heading:
            let size: CGFloat = [20, 17, 15, 14, 13, 13][min(max(h.level, 1), 6) - 1]
            let p = Style.paragraph(c.blocks, indent: c.indent, spacing: 7).mutableCopy() as! NSMutableParagraphStyle
            p.paragraphSpacingBefore = 6
            out.append(inline(h, Inline(size: size, weight: .semibold, color: c.color)))
            out.append(newline)
            out.addAttribute(.paragraphStyle, value: p, range: out.all)
        case is ThematicBreak:
            let line = CardBlock(topLine: NSColor(Theme.border), padding: NSEdgeInsets(), margin: NSEdgeInsets(y: 6))
            out.append(NSAttributedString(string: "\n", attributes: [.font: Style.font(4), .paragraphStyle: Style.paragraph(c.blocks + [line])]))
        case let code as CodeBlock:
            out.append(codeBlock(code.code, c, top: top))
        case let html as HTMLBlock:
            out.append(NSAttributedString(
                string: html.rawHTML.trimmingCharacters(in: .newlines) + "\n",
                attributes: [.font: Style.mono(12), .foregroundColor: Style.dim, .paragraphStyle: Style.paragraph(c.blocks, indent: c.indent, spacing: 8)]))
        case let quote as BlockQuote:
            var inner = c
            inner.blocks.append(CardBlock(
                radius: 0, bar: NSColor(Theme.border), padding: NSEdgeInsets(12, 2), margin: NSEdgeInsets(top: 0, left: c.indent, bottom: 8, right: 0)))
            inner.indent = 0
            inner.color = Style.dim
            for child in quote.children { out.append(render(child, inner, top: top)) }
        case let list as OrderedList:
            out.append(items(list.listItems, c, top: top) { "\(Int(list.startIndex) + $0)." })
        case let list as UnorderedList:
            out.append(items(list.listItems, c, top: top) { _ in "•" })
        case let table as Markdown.Table:
            out.append(self.table(table, c))
        default:
            out.append(inline(block, Inline(color: c.color)))
            out.append(newline)
            out.addAttribute(.paragraphStyle, value: Style.paragraph(c.blocks, indent: c.indent, spacing: 8), range: out.all)
        }
        return out
    }

    private mutating func items(_ items: some Sequence<ListItem>, _ c: Context, top: Int, marker: (Int) -> String) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (i, item) in items.enumerated() {
            var inner = c
            inner.indent += marker(0).count > 1 ? 24 : 18
            let mark = item.checkbox.map { $0 == .checked ? "☑" : "☐" } ?? marker(i)
            var first = true
            for child in item.children {
                if first, child is Paragraph {
                    let line = NSMutableAttributedString(string: mark + "\t", attributes: [.font: Style.font(13), .foregroundColor: Style.dim])
                    line.append(inline(child, Inline(color: c.color)))
                    line.append(newline)
                    line.addAttribute(.paragraphStyle, value: Style.paragraph(c.blocks, indent: c.indent + 2, head: inner.indent, spacing: 3), range: line.all)
                    out.append(line)
                } else {
                    out.append(render(child, inner, top: top))
                }
                first = false
            }
            if first {  // an empty item, or one still streaming
                out.append(NSAttributedString(
                    string: mark + "\n", attributes: [.font: Style.font(13), .foregroundColor: Style.dim, .paragraphStyle: Style.paragraph(c.blocks, indent: c.indent + 2)]))
            }
        }
        return out
    }

    private mutating func codeBlock(_ raw: String, _ c: Context, top: Int) -> NSAttributedString {
        let code = raw.hasSuffix("\n") ? String(raw.dropLast()) : raw
        codeCount += 1
        let box = CardBlock(
            fill: NSColor(Theme.bgSidebar), border: NSColor(Theme.border),
            padding: NSEdgeInsets(top: 8, left: 10, bottom: 8, right: 36), margin: NSEdgeInsets(top: 1, left: c.indent, bottom: 9, right: 0))
        return Self.clipped(
            code, link: "\(id)/\(top)/\(codeCount)", expanded: expanded,
            attributes: [.font: Style.mono(12), .foregroundColor: Style.text, .paragraphStyle: Style.paragraph(c.blocks + [box]), .copyText: code])
    }

    /// The first `maxLines` lines, then a link that shows the rest.
    static func clipped(_ text: String, link: String, expanded: Set<String>, attributes: [NSAttributedString.Key: Any]) -> NSAttributedString {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        let extra = lines.count - maxLines
        let open = expanded.contains(link)
        // One or two hidden lines aren't worth a link.
        let shown = extra > 2 && !open ? lines.prefix(maxLines).joined(separator: "\n") : text
        let out = NSMutableAttributedString(string: shown + "\n", attributes: attributes)
        if extra > 2 {
            var a = attributes
            a[.font] = Style.font(12)
            a[.foregroundColor] = Style.link
            a[.link] = toggleLink(link)
            out.append(NSAttributedString(string: open ? "Show less\n" : "Show \(extra) more lines\n", attributes: a))
        }
        return out
    }

    /// A link that expands or collapses `key`. A plain string, so no URL from a message can look like one.
    static func toggleLink(_ key: String) -> NSString { key as NSString }

    private func table(_ table: Markdown.Table, _ c: Context) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let grid = NSTextTable()
        grid.numberOfColumns = max(table.maxColumnCount, 1)
        grid.collapsesBorders = true
        let rows = [Array(table.head.cells)] + table.body.rows.map { Array($0.cells) }
        for (r, cells) in rows.enumerated() {
            for col in 0..<grid.numberOfColumns {
                let cell = NSTextTableBlock(table: grid, startingRow: r, rowSpan: 1, startingColumn: col, columnSpan: 1)
                cell.setWidth(1, type: .absoluteValueType, for: .border)
                cell.setBorderColor(NSColor(Theme.border))
                for (edge, w) in [(NSRectEdge.minX, 8.0), (.maxX, 8), (.minY, 3), (.maxY, 3)] { cell.setWidth(w, type: .absoluteValueType, for: .padding, edge: edge) }
                let line = NSMutableAttributedString()
                if col < cells.count { line.append(inline(cells[col], Inline(weight: r == 0 ? .semibold : .regular, color: c.color))) }
                line.append(newline)
                line.addAttribute(.paragraphStyle, value: Style.paragraph(c.blocks + [cell]), range: line.all)
                out.append(line)
            }
        }
        out.append(NSAttributedString(string: "\n", attributes: [.font: Style.font(6), .paragraphStyle: Style.paragraph(c.blocks)]))
        return out
    }

    // MARK: Inlines

    private struct Inline {
        var size: CGFloat = 13
        var weight = NSFont.Weight.regular
        var color = Style.text
        var extra: [NSAttributedString.Key: Any] = [:]

        var attributes: [NSAttributedString.Key: Any] { extra.merging([.font: Style.font(size, weight), .foregroundColor: color]) { a, _ in a } }
    }

    private var newline: NSAttributedString { NSAttributedString(string: "\n", attributes: [.font: Style.font(13)]) }

    private func inline(_ parent: Markup, _ s: Inline) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for node in parent.children {
            var next = s
            switch node {
            case let t as Markdown.Text: out.append(NSAttributedString(string: t.string, attributes: s.attributes))
            case is SoftBreak: out.append(NSAttributedString(string: " ", attributes: s.attributes))
            case is LineBreak: out.append(NSAttributedString(string: "\u{2028}", attributes: s.attributes))
            case let code as InlineCode:
                var a = s.attributes
                a[.font] = Style.mono(s.size - 1, s.weight)
                a[.backgroundColor] = NSColor(Theme.bgElev)
                out.append(NSAttributedString(string: code.code, attributes: a))
            case is Strong:
                next.weight = .bold
                out.append(inline(node, next))
            case is Emphasis:
                next.extra[.obliqueness] = 0.18  // Open Sans is bundled without its italic
                out.append(inline(node, next))
            case is Strikethrough:
                next.extra[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                out.append(inline(node, next))
            case let link as Markdown.Link:
                next.color = Style.link
                next.extra[.underlineStyle] = NSUnderlineStyle.single.rawValue
                if let d = link.destination, let url = URL(string: d) { next.extra[.link] = url }
                out.append(inline(node, next))
            case let image as Markdown.Image: out.append(NSAttributedString(string: "[image: \(image.plainText)]", attributes: s.attributes))
            case let html as InlineHTML: out.append(NSAttributedString(string: html.rawHTML, attributes: s.attributes))
            default: out.append(inline(node, s))
            }
        }
        return out
    }
}

extension NSAttributedString {
    var all: NSRange { NSRange(location: 0, length: length) }
}
