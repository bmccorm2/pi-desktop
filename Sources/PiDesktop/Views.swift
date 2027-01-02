import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 0) {
            Sidebar().frame(width: model.sidebarWidth)
                .overlay(alignment: .trailing) { SidebarResizer() }
                .zIndex(1)
            VStack(spacing: 0) {
                TabBar()
                if let tab = model.active {
                    ChatView(tab: tab).id(tab.id)
                } else {
                    Text("No session open").themeDim().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .overlay(alignment: .topTrailing) { Toasts() }
        .overlay(alignment: .top) { TabSwitcher() }
        .overlay { if model.picker != nil { PickerView() } }
    }
}

// MARK: - Sidebar

private struct SidebarResizer: View {
    @Environment(AppModel.self) private var model
    @State private var start: Double?
    @State private var hovering = false

    var body: some View {
        Rectangle().fill(hovering || start != nil ? Theme.accentLine.opacity(0.5) : .clear)
            .frame(width: 6).offset(x: 3)
            .contentShape(.rect)
            .onHover { hovering = $0 }
            .pointerStyle(.columnResize)
            .onTapGesture(count: 2) { model.sidebarWidth = 240 }
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged {
                    if start == nil { start = model.sidebarWidth }
                    model.sidebarWidth = min(max(start! + $0.translation.width, 180), 480)
                }
                .onEnded { _ in start = nil })
    }
}

private struct Sidebar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                SectionLabel("Folders")
                Spacer()
                Button { model.openFolder() } label: { Image(systemName: "plus") }
                    .buttonStyle(.themeIcon).help("Open folder (⌘O)").accessibilityLabel("Open folder")
            }
            .padding(.horizontal, 12).frame(height: 36)
            .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
            ScrollView {
                VStack(spacing: 0) {
                    if let error = model.folderError { Text(error).foregroundStyle(Theme.error).padding(12) }
                    ForEach(model.folders) { f in
                        if f.id != model.folders.first?.id { Theme.border.frame(height: 2) }
                        FolderView(folder: f)
                    }
                }
                .padding(.vertical, 6)
            }
        }
        .background(Theme.bgSidebar)
        .overlay(alignment: .trailing) { Theme.border.frame(width: 1) }
    }
}

private struct FolderView: View {
    let folder: Folder
    @Environment(AppModel.self) private var model
    @State private var showArchived = false
    @State private var dropTarget = false

    var body: some View {
        let collapsed = model.collapsed.contains(folder.path)
        VStack(spacing: 0) {
            HStack(spacing: 2) {
                Image(systemName: "line.3.horizontal").themeDim().padding(.horizontal, 5).padding(.vertical, 4)
                    .contentShape(.rect).help("Drag to reorder").draggable(folder.path)
                Image(systemName: collapsed ? "folder" : "folder.fill").themeDim().frame(width: 18).padding(.trailing, 4)
                Text(folder.name).fontWeight(.semibold).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                action("square.and.pencil", "New session") { model.newThread(in: folder.path) }
                action("chevron.left.forwardslash.chevron.right", "Open in VSCodium") { model.openInCodium(folder.path) }
                action("xmark", "Close") { model.closeFolder(folder.path) }
            }
            .padding(.leading, 2).padding(.trailing, 8).padding(.vertical, 4)
            .contentShape(.rect)
            .onTapGesture { model.toggleFolder(folder.path) }
            .help(folder.path)
            if !collapsed {
                ForEach(folder.recent) { s in SessionRow(session: s, archived: false, first: s.id == folder.recent.first?.id) }
                if folder.recent.isEmpty {
                    Text("No sessions").italic().foregroundStyle(Theme.textFaint).padding(.leading, 46).padding(.vertical, 3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !folder.archived.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: showArchived ? "chevron.down" : "chevron.right").font(.system(size: 9)).frame(width: 12)
                        Text("Archived").font(Theme.font(12))
                        Spacer()
                    }
                    .foregroundStyle(Theme.textFaint).padding(.leading, 30).padding(.vertical, 3)
                    .contentShape(.rect)
                    .onTapGesture { showArchived.toggle() }
                    if showArchived { ForEach(folder.archived) { SessionRow(session: $0, archived: true, first: false).opacity(0.7) } }
                }
            }
        }
        .padding(.top, 4).padding(.bottom, 8)
        .background(dropTarget ? Theme.bgElev : .clear)
        .dropDestination(for: String.self) { paths, _ in
            paths.first.map { model.moveFolder($0, to: folder.path) }
            return true
        } isTargeted: { dropTarget = $0 }
    }

    private func action(_ icon: String, _ label: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Image(systemName: icon).font(.system(size: 11)).frame(width: 14, height: 14) }
            .buttonStyle(.themeIcon).help(label).accessibilityLabel(label)
    }
}

private struct SessionRow: View {
    let session: Session
    let archived: Bool, first: Bool
    @Environment(AppModel.self) private var model
    @State private var hovering = false

    var body: some View {
        let tab = model.tab(for: session)
        let current = tab != nil && tab === model.active
        HStack(spacing: 8) {
            Text(session.title).lineLimit(1)
                .fontWeight(tab?.unread == true ? .semibold : nil)
                .foregroundStyle(color(tab, current))
                .frame(maxWidth: .infinity, alignment: .leading)
            if hovering {
                Button {
                    if archived { model.attempt { try model.setArchived(session.id, false) } } else { model.archive(session) }
                } label: { Image(systemName: archived ? "tray.and.arrow.up" : "archivebox").font(.system(size: 11)).frame(height: 14) }
                    .buttonStyle(.themeIcon).padding(.vertical, -2).help(archived ? "Restore" : "Archive")
            } else {
                TimelineView(.everyMinute) { _ in
                    Text(age).font(Theme.font(11)).monospacedDigit().foregroundStyle(current ? Theme.selectedDim : Theme.textFaint)
                }
            }
        }
        .padding(.leading, 46).padding(.trailing, 12).frame(height: 24)
        .background(current ? Theme.selected : hovering ? Theme.bgElev : .clear)
        .overlay(alignment: .leading) { if current { Theme.accentLine.frame(width: 3) } }
        .overlay(alignment: .top) { if !first { Theme.hairline.frame(height: 1).padding(.leading, 46).padding(.trailing, 12) } }
        .overlay(alignment: .leading) { tab.map { TabStatus(tab: $0) }.padding(.leading, 28) }
        .contentShape(.rect)
        .onHover { hovering = $0 }
        .onTapGesture { model.open(session) }
        .help(session.title)
        .accessibilityAddTraits(current ? [.isButton, .isSelected] : .isButton)
    }

    private func color(_ tab: ChatTab?, _ current: Bool) -> Color {
        if tab?.state == .needsInput { return Theme.warn }
        return current || hovering || tab?.state == .running || tab?.unread == true ? Theme.text : Theme.textFaint
    }

    private var age: String {
        let m = max(0, Int((Date.now.timeIntervalSince(session.modified) / 60).rounded()))
        return m < 60 ? "\(m)m" : m < 1440 ? "\(Int((Double(m) / 60).rounded()))h" : "\(Int((Double(m) / 1440).rounded()))d"
    }
}

/// Spinner, amber pulse or unread dot; nothing when idle.
struct TabStatus: View {
    let tab: ChatTab

    var body: some View {
        switch tab.state {
        case .running: StatusDot(.running)
        case .needsInput: StatusDot(.needsInput)
        case .idle: if tab.unread { StatusDot(.unread) }
        }
    }
}

// MARK: - Tabs

private struct TabBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollViewReader { reader in
            ScrollView(.horizontal) {
                HStack(spacing: 0) { ForEach(model.tabs) { TabItem(tab: $0).id($0.id) } }
            }
            .scrollIndicators(.never)
            .onChange(of: model.active?.id) { _, id in if let id { reader.scrollTo(id) } }
        }
        .frame(maxWidth: .infinity, alignment: .leading).frame(height: 36)
        .background(Theme.bgSidebar)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1).zIndex(-1) }
    }
}

private struct TabItem: View {
    let tab: ChatTab
    @Environment(AppModel.self) private var model

    var body: some View {
        let active = tab === model.active
        HStack(spacing: 7) {
            TabStatus(tab: tab)
            Text(tab.title).lineLimit(1).frame(maxWidth: 200)
                .fontWeight(tab.unread ? .semibold : nil)
                .foregroundStyle(tab.state == .needsInput ? Theme.warn : active || tab.unread ? Theme.text : Theme.textDim)
            Button { model.close(tab) } label: { Image(systemName: "xmark").font(.system(size: 9)).frame(height: 13) }
                .buttonStyle(.themeIcon).padding(.trailing, -8).help("Close tab (⌘W)").accessibilityLabel("Close tab")
        }
        .padding(.horizontal, 14).frame(height: 36)
        .background(active ? Theme.bg : .clear)
        .overlay(alignment: .top) { if active { Theme.accentLine.frame(height: 2) } }
        .overlay(alignment: .trailing) { Theme.border.frame(width: 1) }
        .contentShape(.rect)
        .onTapGesture { model.activate(tab) }
        .help(Paths.tilde(tab.cwd))
    }
}

private struct TabSwitcher: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let c = model.cycle {
            VStack(spacing: 0) {
                ForEach(Array(c.tabs.enumerated()), id: \.element.id) { i, tab in
                    HStack(spacing: 7) {
                        TabStatus(tab: tab)
                        Text(tab.title).lineLimit(1)
                        Spacer(minLength: 10)
                        Text(Paths.tilde(tab.cwd)).lineLimit(1).truncationMode(.head).foregroundStyle(i == c.index ? Theme.selectedDim : Theme.textDim)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 5)
                    .background(i == c.index ? Theme.selected : .clear)
                }
            }
            .padding(.vertical, 4).frame(width: 420).themePopover().padding(.top, 140)
        }
    }
}

// MARK: - Chat

/// Hosts a view that the tab keeps, so scroll position and undo survive tab switches.
private struct Hosted<V: NSView>: NSViewRepresentable {
    let view: V
    func makeNSView(context: Context) -> V { view }
    func updateNSView(_ nsView: V, context: Context) {}
}

private struct ChatView: View {
    let tab: ChatTab
    @State private var promptFocused = false

    var body: some View {
        VStack(spacing: 0) {
            if let s = tab.summary {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle")
                    Text(s).lineLimit(1)
                }
                .themeBanner()
            }
            Hosted(view: tab.transcript.scroll).frame(maxWidth: .infinity, maxHeight: .infinity)
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(tab.queued.enumerated()), id: \.offset) { Text($1).font(Theme.font(12)).themeDim().lineLimit(1) }
                ForEach(tab.dialogs) { DialogView(tab: tab, dialog: $0) }
                composer.overlay(alignment: .top) {
                    // Zero height, so the list grows upwards from the prompt.
                    if !tab.hints.isEmpty { HintList(tab: tab).padding(.bottom, 4).frame(height: 0, alignment: .bottom) }
                }
                .zIndex(1)
            }
            .frame(maxWidth: 860).padding(.horizontal, 20).padding(.top, 10).padding(.bottom, 16)
            Footer(tab: tab)
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !tab.images.isEmpty {
                HStack(spacing: 6) {
                    ForEach(tab.images) { im in
                        Image(nsImage: im.image).resizable().scaledToFit().frame(maxWidth: 120, maxHeight: 64)
                            .clipShape(.rect(cornerRadius: 6))
                            .onTapGesture { tab.images.removeAll { $0.id == im.id } }
                            .help("Click to remove").accessibilityLabel("Pasted image")
                    }
                }
                .padding(.horizontal, 10).padding(.top, 8)
            }
            Hosted(view: tab.prompt).fixedSize(horizontal: false, vertical: true)
        }
        .themeBox(Theme.bgElev, border: promptFocused ? Theme.accent2Text : Theme.border, radius: 8)
        .opacity(tab.exited ? 0.5 : 1)
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didUpdateNotification)) { _ in
            let focused = tab.prompt.window?.firstResponder === tab.prompt.text
            if focused != promptFocused { promptFocused = focused }
        }
    }
}

private struct HintList: View {
    let tab: ChatTab

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(tab.hints.enumerated()), id: \.element.id) { i, c in
                        let on = i == tab.hintIndex
                        HStack(spacing: 12) {
                            Text("/\(c.name)").font(Theme.mono())
                            Text(c.description).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                                .foregroundStyle(on ? Theme.selectedDim : Theme.textDim)
                            if let s = c.source { Text(s).font(Theme.font(11)).foregroundStyle(on ? Theme.selectedDim : Theme.textDim) }
                        }
                        .padding(.horizontal, 12).padding(.vertical, 4)
                        .background(on ? Theme.selected : .clear)
                        .contentShape(.rect)
                        .onTapGesture { tab.complete(c) }
                        .id(c.id)
                    }
                }
                .padding(.vertical, 4)
            }
            .onChange(of: tab.hintIndex) { _, i in if tab.hints.indices.contains(i) { reader.scrollTo(tab.hints[i].id) } }
        }
        .frame(height: min(CGFloat(tab.hints.count) * 26 + 8, 260)).themePopover()
    }
}

private struct DialogView: View {
    let tab: ChatTab
    let dialog: ExtensionDialog
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(dialog.title).fontWeight(.semibold)
            if !dialog.message.isEmpty { Text(dialog.message).themeDim().textSelection(.enabled) }
            switch dialog.method {
            case .select:
                ScrollView { VStack(alignment: .leading, spacing: 6) { ForEach(dialog.options, id: \.self) { o in button(o, ["value": .string(o)]) } } }
                    .frame(maxHeight: min(CGFloat(dialog.options.count) * 32, 240))
            case .confirm: EmptyView()
            case .input:
                TextField("", text: $text, prompt: Text(dialog.placeholder).foregroundStyle(Theme.textFaint)).themeInput().focused($focused).onSubmit(submit)
            case .editor: TextEditor(text: $text).font(Theme.mono()).frame(height: 160).themeInput().focused($focused)
            }
            HStack(spacing: 6) {
                if dialog.method == .confirm {
                    button("Yes", ["confirmed": true])
                    button("No", ["confirmed": false])
                }
                if dialog.method == .input || dialog.method == .editor { Button("OK", action: submit).buttonStyle(.theme(.primary)) }
                button("Cancel", ["cancelled": true])
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .themeBox(.clear, border: Theme.warn, radius: 8)
        .onAppear {
            text = dialog.prefill
            focused = true
        }
    }

    private func submit() { tab.answer(dialog, ["value": .string(text)], text) }

    private func button(_ label: String, _ reply: [String: JSON]) -> some View {
        Button(label) { tab.answer(dialog, reply, label) }.buttonStyle(.theme)
    }
}

private struct Footer: View {
    let tab: ChatTab

    var body: some View {
        HStack(spacing: 16) {
            if let start = tab.runStart {
                TimelineView(.periodic(from: start, by: 1)) { _ in Text(Self.duration((tab.runEnd ?? .now).timeIntervalSince(start))) }
                    .foregroundStyle(tab.running ? Theme.running : Theme.textDim)
            }
            Text(tab.stats)
            Text(Paths.tilde(tab.cwd) + (tab.branch.map { " (\($0))" } ?? "")).truncationMode(.middle).foregroundStyle(Theme.text).frame(maxWidth: .infinity)
            Button(tab.modelText) { tab.pickModel() }.buttonStyle(.plain).help("Choose model (⌘L)")
        }
        .font(Theme.mono(13)).lineLimit(1).themeDim()
        .padding(.horizontal, 20).padding(.vertical, 6)
        .overlay(alignment: .top) { Theme.border.frame(height: 1) }
    }

    private static func duration(_ t: TimeInterval) -> String {
        let s = max(0, Int(t)), h = s / 3600, m = s / 60 % 60
        return h > 0 ? "\(h)h \(m)m \(s % 60)s" : m > 0 ? "\(m)m \(s % 60)s" : "\(s)s"
    }
}

// MARK: - Overlays

private struct Toasts: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .trailing, spacing: 8) {
            if model.copied {
                Text("Copied to clipboard").padding(.horizontal, 12).padding(.vertical, 6).themeBox(Theme.bgElev, border: Theme.ok)
            }
            ForEach(model.toasts) { t in
                VStack(alignment: .leading, spacing: 2) {
                    Text(t.title).fontWeight(.semibold)
                    Text(t.body).font(Theme.font(12)).themeDim()
                }
                .frame(maxWidth: 320, alignment: .leading).fixedSize().themeToast()
                .onTapGesture { model.dismiss(t) }
            }
        }
        .padding(.top, 48).padding(.trailing, 20)
    }
}

/// Type to filter, Up/Down to move, Return or click to choose, Esc to cancel.
private struct PickerView: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""
    @State private var index = 0
    @FocusState private var focused: Bool

    private var shown: [AppModel.Picker.Option] {
        let words = query.lowercased().split(separator: " ")
        return (model.picker?.options ?? []).filter { o in words.allSatisfy { "\(o.id) \(o.hint)".lowercased().contains($0) } }
    }

    var body: some View {
        let list = shown
        ZStack(alignment: .top) {
            Theme.backdrop.contentShape(.rect).onTapGesture { model.closePicker() }
            VStack(spacing: 0) {
                TextField("", text: $query, prompt: Text("\(model.picker?.title ?? "")…").foregroundStyle(Theme.textFaint))
                    .textFieldStyle(.plain).autocorrectionDisabled().focused($focused)
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .background(Theme.bgElev)
                    .onKeyPress(keys: [.upArrow, .downArrow]) { key in
                        index = min(max(index + (key.key == .upArrow ? -1 : 1), 0), max(list.count - 1, 0))
                        return .handled
                    }
                    .onKeyPress(.escape) {
                        model.closePicker()
                        return .handled
                    }
                    .onSubmit { if list.indices.contains(index) { model.closePicker(list[index].id) } }
                    .onChange(of: query) { index = 0 }
                Theme.border.frame(height: 1)
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(list.enumerated()), id: \.element.id) { i, o in row(o, on: i == index) }
                            if list.isEmpty { Text("No matches").italic().themeDim().padding(5) }
                        }
                        .padding(.vertical, 4)
                    }
                    .frame(height: min(CGFloat(max(list.count, 1)) * 28 + 8, 400))
                    .onChange(of: index) { _, i in if list.indices.contains(i) { reader.scrollTo(list[i].id) } }
                    .onAppear { if list.indices.contains(index) { reader.scrollTo(list[index].id, anchor: .center) } }
                }
            }
            .frame(width: 480).background(Theme.bgSidebar).clipShape(.rect(cornerRadius: 8)).themePopover()
            .padding(.top, 90)
        }
        .onAppear {
            query = model.picker?.query ?? ""
            if query.isEmpty { index = list.firstIndex { $0.id == model.picker?.current } ?? 0 }
            focused = true
        }
    }

    private func row(_ o: AppModel.Picker.Option, on: Bool) -> some View {
        HStack(spacing: 10) {
            Text(o.id).lineLimit(1).foregroundStyle(o.id == model.picker?.current ? Theme.accent2Text : Theme.text)
            Spacer()
            Text(o.hint).lineLimit(1).foregroundStyle(on ? Theme.selectedDim : Theme.textDim)
        }
        .padding(.horizontal, 12).frame(height: 28)
        .background(on ? Theme.selected : .clear)
        .contentShape(.rect)
        .onTapGesture { model.closePicker(o.id) }
        .id(o.id)
    }
}
