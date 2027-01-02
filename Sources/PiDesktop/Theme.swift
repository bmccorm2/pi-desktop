// Bryan's theme for SwiftUI: oxblood (default) or blackcurrant, with cerulean. Dark + light.
// Same values as tokens.css and theme.css in the dark-theme skill. macOS 15+, iOS 18+, Swift 6.

import CoreText
import SwiftUI

// MARK: - Tokens

/// `nonisolated`, because colors can resolve on any thread, also in modules with MainActor as the default.
nonisolated enum Theme {
    enum Palette { case oxblood, blackcurrant }

    /// Change this line for the other palette.
    static let palette = Palette.oxblood

    // Surfaces
    static let bg = color(Hex.bg)
    static let bgSidebar = color(light: 0xf4f5f7, dark: 0x282b32)
    static let bgElev = color(Hex.bgElev)
    static let border = color(light: 0xd5d8de, dark: 0x393d47)

    // Text
    static let text = color(Hex.text)
    static let textDim = color(light: 0x5f636b, dark: 0x9c9ea3)
    static let textFaint = color(light: 0x80848c, dark: 0x6b6e75)

    /// Main color. A fill with white text; too dark for text or thin lines in dark mode.
    static let accent = Color(hex: Hex.accent)
    /// Main color for thin lines.
    static let accentLine = color(Hex.accentLine)
    static let accentEdge = color(light: Hex.accent, dark: mix(Hex.accentLine.dark, 0.60, Hex.accent))
    static let selected = color(Hex.selected)
    /// Dim text on `selected`.
    static let selectedDim = color(
        light: mix(Hex.text.light, 0.80, Hex.selected.light), dark: mix(Hex.text.dark, 0.80, Hex.selected.dark))
    static let callout = color(
        light: mix(Hex.accent, 0.09, Hex.bg.light), dark: mix(Hex.accentLine.dark, 0.11, Hex.bgElev.dark))

    /// Cerulean. A fill with white text.
    static let accent2 = Color(hex: Hex.accent2)
    /// Cerulean for links, focus borders, tag text and the unread dot.
    static let accent2Text = color(light: 0x1f5f7a, dark: 0x7fb8d0)
    static let tag = color(light: mix(Hex.accent2, 0.13, Hex.bg.light), dark: mix(Hex.accent2, 0.40, Hex.bg.dark))

    /// Steel: a switch that is on.
    static let switchOn = color(light: 0x3d424b, dark: 0x686c75)
    static let switchEdge = color(light: 0x3d424b, dark: 0x9c9ea3)

    // Status
    static let warn = color(light: 0x946200, dark: 0xd9a94a)
    static let running = color(Hex.running)
    static let ok = color(Hex.ok)
    static let error = color(light: 0xb42318, dark: 0xeb9e9b)
    static let errorBorder = Color(hex: Hex.errorBorder)

    static let hairline = color(light: .black.opacity(0.06), dark: .white.opacity(0.05))
    static let backdrop = color(light: .black.opacity(0.3), dark: .black.opacity(0.5))
    static let shadow = color(light: .black.opacity(0.12), dark: .black.opacity(0.4))

    static let bannerText = color(light: 0x1e3a8a, dark: 0xbfdbfe)
    static let bannerBg = color(light: 0xdbeafe, dark: 0x172554)
    static let bannerBorder = Color(hex: 0x2563eb)

    // MARK: Fonts

    /// Open Sans. Pass the desktop size: 13 base, 14 prose, 12 secondary, 11 meta.
    /// iOS adds 3 points (16 base) and follows Dynamic Type.
    static func font(_ size: CGFloat = 13) -> Font { .custom("Open Sans", size: size + touchExtra) }
    static func mono(_ size: CGFloat = 12) -> Font { .system(size: size + touchExtra, design: .monospaced) }

    /// Call once in the App's `init`. Without the bundled file, the system font is used.
    static func registerFont(in bundle: Bundle = .main) {
        guard let url = bundle.url(forResource: "OpenSans", withExtension: "woff2") else { return }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
    }

    #if os(macOS)
    private static let touchExtra: CGFloat = 0
    #else
    private static let touchExtra: CGFloat = 3
    #endif

    // MARK: Color math

    fileprivate typealias Pair = (light: UInt32, dark: UInt32)

    /// Values that other tokens are mixed from.
    fileprivate enum Hex {
        static let bg: Pair = (0xffffff, 0x1f2227)
        static let bgElev: Pair = (0xe9ebef, 0x30333b)
        static let text: Pair = (0x1f2227, 0xd4d6d9)
        static let accent: UInt32 = palette == .oxblood ? 0x641626 : 0x4d1d60
        static let accentLine: Pair = palette == .oxblood ? (0xa63a4e, 0xf4587a) : (0x8a4fa3, 0xc86bea)
        static let selected: Pair = (mix(accent, 0.14, bgElev.light), mix(accent, 0.65, bgElev.dark))
        static let accent2: UInt32 = 0x1f5f7a
        static let running: Pair = (0x1d66d0, 0x4d9fff)
        static let ok: Pair = (0x3b7a1e, 0x559440)
        static let errorBorder: UInt32 = 0xd63d36
    }

    /// CSS `color-mix(in srgb, a amount, b)`.
    fileprivate static func mix(_ a: UInt32, _ amount: Double, _ b: UInt32) -> UInt32 {
        [16, 8, 0].reduce(0) { result, shift in
            let x = Double(a >> shift & 0xff), y = Double(b >> shift & 0xff)
            return result | UInt32((x * amount + y * (1 - amount)).rounded()) << shift
        }
    }

    fileprivate static func color(_ pair: Pair) -> Color { color(light: pair.light, dark: pair.dark) }

    private static func color(light: UInt32, dark: UInt32) -> Color {
        color(light: Color(hex: light), dark: Color(hex: dark))
    }

    /// CSS `light-dark()`: follows the system, or `.preferredColorScheme`.
    private static func color(light: Color, dark: Color) -> Color {
        #if os(macOS)
        Color(nsColor: NSColor(name: nil) {
            NSColor($0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light)
        })
        #else
        Color(uiColor: UIColor { UIColor($0.userInterfaceStyle == .dark ? dark : light) })
        #endif
    }
}

nonisolated extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB, red: Double(hex >> 16 & 0xff) / 255, green: Double(hex >> 8 & 0xff) / 255,
            blue: Double(hex & 0xff) / 255)
    }
}

// MARK: - Surfaces

extension View {
    /// Put this on the root view of each window or sheet.
    func themeRoot() -> some View {
        font(Theme.font())
            .foregroundStyle(Theme.text)
            .tint(Theme.accent2Text)
            .background(Theme.bg)
    }

    /// Fill and border in one rounded shape.
    func themeBox(_ fill: Color, border: Color = Theme.border, width: CGFloat = 1, radius: CGFloat = 6) -> some View {
        background(fill, in: .rect(cornerRadius: radius))
            .overlay { RoundedRectangle(cornerRadius: radius).strokeBorder(border, lineWidth: width) }
    }

    func themeCard() -> some View { themeBox(Theme.bgSidebar) }

    /// Card with a colored border and no fill. Put a `StatusLabel` in it, so color is not the only cue.
    func themeCard(_ status: ThemeStatus) -> some View { themeBox(.clear, border: status.color, width: 2) }

    /// Menus and popovers you draw yourself.
    func themePopover() -> some View {
        themeBox(Theme.bgSidebar, radius: 8).compositingGroup().shadow(color: Theme.shadow, radius: 10, y: 6)
    }

    func themeToast() -> some View {
        padding(.horizontal, 14).padding(.vertical, 10)
            .themeBox(Theme.bgElev, radius: 8).compositingGroup().shadow(color: Theme.shadow, radius: 10, y: 6)
    }

    /// Highlighted message, such as the user's own.
    func themeCallout() -> some View {
        font(Theme.font(14))
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Theme.callout)
            .overlay(alignment: .leading) { Theme.accentLine.frame(width: 3) }
            .clipShape(.rect(cornerRadius: 6))
    }

    func themeBanner() -> some View {
        font(Theme.font(12))
            .foregroundStyle(Theme.bannerText)
            .padding(.horizontal, 20).padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.bannerBg)
            .overlay(alignment: .bottom) { Theme.bannerBorder.frame(height: 2) }
    }
}

// MARK: - Text

extension View {
    /// Secondary text, readable on a selected row too. Use it instead of `.secondary`, which is the
    /// inherited color at half opacity.
    func themeDim() -> some View { modifier(ThemeDim()) }
}

private struct ThemeDim: ViewModifier {
    @Environment(\.themeRowSelected) private var selected

    func body(content: Content) -> some View {
        content.foregroundStyle(selected ? Theme.selectedDim : Theme.textDim)
    }
}

extension EnvironmentValues {
    @Entry fileprivate var themeRowSelected = false
}

/// Small uppercase heading.
struct SectionLabel: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).textCase(.uppercase).font(Theme.font(11).weight(.semibold)).kerning(0.55)
            .foregroundStyle(Theme.textDim)
            .accessibilityAddTraits(.isHeader)
    }
}

extension Text {
    func themeTag() -> some View {
        font(Theme.font(11).weight(.semibold)).foregroundStyle(Theme.accent2Text)
            .padding(.horizontal, 7).padding(.vertical, 1)
            .background(Theme.tag, in: .rect(cornerRadius: 4))
    }

    func themeCount() -> some View {
        font(Theme.font(11).weight(.semibold)).monospacedDigit().foregroundStyle(.white)
            .padding(.horizontal, 7).padding(.vertical, 1)
            .background(Theme.accent, in: .capsule(style: .circular))
            .overlay { Capsule(style: .circular).strokeBorder(Theme.accentEdge) }
    }

    func themeCode() -> some View {
        font(Theme.mono()).padding(.horizontal, 4).padding(.vertical, 1)
            .background(Theme.bgElev, in: .rect(cornerRadius: 4))
    }
}

// MARK: - Buttons

struct ThemeButtonStyle: ButtonStyle {
    enum Kind { case normal, primary, secondary, danger }
    var kind = Kind.normal
    @Environment(\.isEnabled) private var isEnabled
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        let (text, fill, border): (Color, Color, Color) =
            switch kind {
            case .normal: (Theme.text, Theme.bgElev, Theme.border)
            case .primary: (.white, Theme.accent, Theme.accentEdge)
            case .secondary: (.white, Theme.accent2, Theme.accent2)
            case .danger: (Theme.error, .clear, Theme.errorBorder)
            }
        configuration.label
            .fontWeight(kind == .primary ? .semibold : nil)
            .foregroundStyle(text)
            .padding(.horizontal, TouchSize.buttonX).padding(.vertical, TouchSize.buttonY)
            .themeBox(fill, border: hovering && isEnabled ? Theme.accent2Text : border, radius: 5)
            .contentShape(.rect)
            .opacity(!isEnabled ? 0.5 : configuration.isPressed ? 0.8 : 1)
            .onHover { hovering = $0 }
    }
}

/// Dim icon without a background until hovered.
struct ThemeIconButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        let active = isEnabled && (hovering || configuration.isPressed)
        configuration.label
            .foregroundStyle(active ? Theme.text : Theme.textDim)
            .padding(.horizontal, TouchSize.iconX).padding(.vertical, TouchSize.iconY)
            .background(active ? Theme.bgElev : .clear, in: .rect(cornerRadius: 4))
            .contentShape(.rect)
            .opacity(isEnabled ? 1 : 0.5)
            .onHover { hovering = $0 }
    }
}

extension ButtonStyle where Self == ThemeButtonStyle {
    static var theme: Self { .init() }
    static func theme(_ kind: ThemeButtonStyle.Kind) -> Self { .init(kind: kind) }
}

extension ButtonStyle where Self == ThemeIconButtonStyle {
    static var themeIcon: Self { .init() }
}

private enum TouchSize {
    #if os(macOS)
    static let buttonX: CGFloat = 10, buttonY: CGFloat = 3
    static let iconX: CGFloat = 5, iconY: CGFloat = 2
    static let rowY: CGFloat = 3
    #else
    static let buttonX: CGFloat = 14, buttonY: CGFloat = 9
    static let iconX: CGFloat = 10, iconY: CGFloat = 10
    static let rowY: CGFloat = 9
    #endif
}

// MARK: - Inputs

extension View {
    /// For `TextField`, `SecureField` and `TextEditor`. Color the placeholder yourself, or it looks like a value:
    /// `TextField("Search", text: $text, prompt: Text("Search").foregroundStyle(Theme.textFaint))`.
    func themeInput(invalid: Bool = false) -> some View { modifier(ThemeInput(invalid: invalid)) }
}

private struct ThemeInput: ViewModifier {
    let invalid: Bool
    @FocusState private var focused: Bool

    func body(content: Content) -> some View {
        content
            .textFieldStyle(.plain)
            .scrollContentBackground(.hidden)
            .focused($focused)
            .padding(.horizontal, 10).padding(.vertical, 8)
            .themeBox(
                Theme.bgElev, border: invalid ? Theme.errorBorder : focused ? Theme.accent2Text : Theme.border,
                radius: 8)
    }
}

/// Steel when on, hollow when off.
struct ThemeSwitchStyle: ToggleStyle {
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let on = configuration.isOn
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 8) {
                Capsule(style: .circular).fill(on ? Theme.switchOn : .clear)
                    .overlay { Capsule(style: .circular).strokeBorder(on ? Theme.switchEdge : Theme.textDim, lineWidth: 1.5) }
                    .overlay(alignment: on ? .trailing : .leading) {
                        Circle().fill(on ? .white : Theme.textDim)
                            .frame(width: on ? 14 : 10).padding(.horizontal, on ? 3 : 5)
                    }
                    .frame(width: 36, height: 20)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: on)
                configuration.label
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .opacity(isEnabled ? 1 : 0.45)
        .accessibilityAddTraits(.isToggle)
        .accessibilityValue(on ? "On" : "Off")
    }
}

extension ToggleStyle where Self == ThemeSwitchStyle {
    static var themeSwitch: Self { .init() }
}

struct ThemeSegmented<Value: Hashable>: View {
    @Binding var selection: Value
    let options: [(value: Value, title: String)]

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.value) { option in
                let on = option.value == selection
                Button { selection = option.value } label: {
                    Text(option.title).fontWeight(.medium).lineLimit(1)
                        .foregroundStyle(on ? .white : Theme.textDim)
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        .frame(maxWidth: .infinity)
                        .themeBox(on ? Theme.accent : .clear, border: on ? Theme.accentEdge : .clear)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(3)
        .themeBox(Theme.bg, radius: 8)
    }
}

struct ThemeProgressStyle: ProgressViewStyle {
    func makeBody(configuration: Configuration) -> some View {
        Capsule().fill(Theme.bgElev).frame(height: 6)
            .overlay {
                GeometryReader { space in
                    Theme.accent2Text.frame(width: space.size.width * (configuration.fractionCompleted ?? 0))
                }
            }
            .clipShape(.capsule)
    }
}

extension ProgressViewStyle where Self == ThemeProgressStyle {
    static var theme: Self { .init() }
}

// MARK: - Rows

extension View {
    /// List row. Use `themeDim()` for the dim text in it.
    func themeRow(selected: Bool = false, divider: Bool = true) -> some View {
        modifier(ThemeRow(selected: selected, divider: divider))
    }
}

private struct ThemeRow: ViewModifier {
    let selected: Bool
    let divider: Bool
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .environment(\.themeRowSelected, selected)
            .foregroundStyle(selected || hovering ? Theme.text : Theme.textFaint)
            .padding(.horizontal, 12).padding(.vertical, TouchSize.rowY)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? Theme.selected : hovering ? Theme.bgElev : .clear)
            .overlay(alignment: .leading) { if selected { Theme.accentLine.frame(width: 3) } }
            .overlay(alignment: .top) { if divider { Theme.hairline.frame(height: 1).padding(.horizontal, 12) } }
            .contentShape(.rect)
            .onHover { hovering = $0 }
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// MARK: - Status

enum ThemeStatus {
    case running, ok, error

    var color: Color { Theme.color(pair) }

    /// `color`, shifted for text.
    var textColor: Color {
        Theme.color((Theme.mix(pair.light, 0.85, 0x000000), Theme.mix(pair.dark, 0.75, 0xffffff)))
    }

    private var pair: Theme.Pair {
        switch self {
        case .running: Theme.Hex.running
        case .ok: Theme.Hex.ok
        case .error: (Theme.Hex.errorBorder, Theme.Hex.errorBorder)
        }
    }
}

/// Icon and label for a status card.
struct StatusLabel: View {
    let status: ThemeStatus
    let text: String

    init(_ status: ThemeStatus, _ text: String) {
        self.status = status
        self.text = text
    }

    var body: some View {
        HStack(spacing: 6) {
            switch status {
            case .running: StatusDot(.running)
            case .ok: Image(systemName: "checkmark")
            case .error: Image(systemName: "xmark")
            }
            Text(text)
        }
        .fontWeight(.semibold)
        .foregroundStyle(status.textColor)
    }
}

/// Spinner, amber pulse or unread dot.
struct StatusDot: View {
    enum Kind { case running, needsInput, unread }
    let kind: Kind
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var animating = false

    init(_ kind: Kind) { self.kind = kind }

    var body: some View {
        dot.frame(width: 10, height: 10)
            .onAppear { animating = !reduceMotion }
            .accessibilityLabel(kind == .running ? "Running" : kind == .needsInput ? "Needs input" : "Unread")
    }

    // The animations are scoped to their own effects, so they never move the layout.
    @ViewBuilder private var dot: some View {
        switch kind {
        case .running:
            Circle().inset(by: 1).trim(from: 0, to: 0.75).stroke(Theme.running, lineWidth: 2)
                .animation(animating ? .linear(duration: 0.8).repeatForever(autoreverses: false) : nil) {
                    $0.rotationEffect(.degrees(animating ? 405 : 45))
                }
        case .needsInput:
            Circle().fill(Theme.warn)
                .animation(animating ? .easeInOut(duration: 0.6).repeatForever() : nil) {
                    $0.opacity(animating ? 0.3 : 1).scaleEffect(animating ? 0.7 : 1)
                }
        case .unread:
            Circle().fill(Theme.accent2Text)
        }
    }
}
