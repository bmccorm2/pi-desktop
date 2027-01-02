import Foundation

/// A parsed JSON value. pi's wire records are loosely typed, so they are read by key instead of decoded into structs.
nonisolated enum JSON: Sendable, Equatable {
    case null, bool(Bool), number(Double), string(String), array([JSON]), object([String: JSON])

    init(data: Data) throws { self.init(any: try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) }

    private init(any: Any) {
        switch any {
        case let s as String: self = .string(s)
        case let n as NSNumber: self = CFGetTypeID(n) == CFBooleanGetTypeID() ? .bool(n.boolValue) : .number(n.doubleValue)
        case let a as [Any]: self = .array(a.map(JSON.init(any:)))
        case let o as [String: Any]: self = .object(o.mapValues(JSON.init(any:)))
        default: self = .null
        }
    }

    var any: Any {
        switch self {
        case .null: NSNull()
        case .bool(let b): b
        case .number(let n): n == n.rounded() && abs(n) < 1e15 ? Int(n) as Any : n
        case .string(let s): s
        case .array(let a): a.map(\.any)
        case .object(let o): o.mapValues(\.any)
        }
    }

    func text(pretty: Bool = false) -> String {
        let options: JSONSerialization.WritingOptions = pretty ? [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes] : [.sortedKeys, .withoutEscapingSlashes]
        let data = try? JSONSerialization.data(withJSONObject: any, options: options.union(.fragmentsAllowed))
        return data.map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    subscript(key: String) -> JSON { if case .object(let o) = self { o[key] ?? .null } else { .null } }

    var string: String? { if case .string(let s) = self { s } else { nil } }
    var double: Double? { if case .number(let n) = self { n } else { nil } }
    var int: Int? { double.map { Int($0) } }
    var bool: Bool { self == .bool(true) }
    var isNull: Bool { self == .null }
    var array: [JSON] { if case .array(let a) = self { a } else { [] } }
    var object: [String: JSON]? { if case .object(let o) = self { o } else { nil } }
}

nonisolated extension JSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByDictionaryLiteral {
    init(stringLiteral s: String) { self = .string(s) }
    init(booleanLiteral b: Bool) { self = .bool(b) }
    init(dictionaryLiteral pairs: (String, JSON)...) { self = .object(Dictionary(pairs) { $1 }) }
}
