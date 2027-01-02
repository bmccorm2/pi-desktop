import AppKit
import SwiftUI

/// AppKit owns the window and the menu, because Cmd+W and Cmd+X act on threads here.
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let model = AppModel()
    private var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        Theme.registerFont()
        NSApp.appearance = NSAppearance(named: .darkAqua)
        NSApp.mainMenu = menu()

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Pi Desktop"
        window.isReleasedWhenClosed = false
        window.backgroundColor = NSColor(Theme.bgSidebar)
        window.titlebarAppearsTransparent = true
        window.contentView = NSHostingView(rootView: RootView().environment(model).themeRoot())
        window.contentMinSize = NSSize(width: 640, height: 400)
        window.center()
        window.setFrameAutosaveName("main")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()

        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .flagsChanged]) { [unowned self] in handleKey($0) ? nil : $0 }
        model.start()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { PiProcess.stopAll() }
    func applicationDidBecomeActive(_ notification: Notification) { model.active?.seen() }
    func applicationDidResignActive(_ notification: Notification) { model.endCycle() }

    private func handleKey(_ e: NSEvent) -> Bool {
        let mods = e.modifierFlags.intersection([.command, .control, .option, .shift])
        if e.type == .flagsChanged {
            if !mods.contains(.control) { model.endCycle() }
            return false
        }
        guard model.picker == nil else { return false }
        switch (e.keyCode, mods) {
        case (48, .control): model.cycleTabs(1)
        case (48, [.control, .shift]): model.cycleTabs(-1)
        case (13, .control): closeTab()
        default: return false
        }
        return true
    }

    // MARK: Menu

    private func menu() -> NSMenu {
        let bar = NSMenu()
        func add(_ title: String, _ items: [NSMenuItem]) {
            let sub = NSMenu(title: title)
            sub.items = items
            let item = NSMenuItem()
            item.submenu = sub
            bar.addItem(item)
        }
        // No target: standard actions go to the focused view.
        func item(_ title: String, _ action: Selector, _ key: String = "", _ mods: NSEvent.ModifierFlags = .command, own: Bool = false) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = mods
            if own { i.target = self }
            return i
        }
        add("Pi Desktop", [
            item("About Pi Desktop", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(),
            item("Hide Pi Desktop", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]), .separator(),
            item("Quit Pi Desktop", #selector(NSApplication.terminate(_:)), "q"),
        ])
        add("File", [
            item("New Thread", #selector(newThread), "n", own: true), item("Open Folder…", #selector(openFolder), "o", own: true), .separator(),
            item("Close Tab", #selector(closeTab), "w", own: true), item("Archive Thread", #selector(archiveThread), "x", own: true), .separator(),
            item("Choose Model", #selector(chooseModel), "l", own: true),
        ])
        add("Edit", [
            item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
            item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        add("Window", [item("Minimize", #selector(NSWindow.performMiniaturize(_:))), item("Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
        return bar
    }

    @objc private func newThread() { model.newThread() }
    @objc private func openFolder() { model.openFolder() }
    @objc private func closeTab() { if let t = model.active { model.close(t) } }
    @objc private func archiveThread() { if let t = model.active { Task { await t.archive() } } }
    @objc private func chooseModel() { if model.picker == nil { model.active?.pickModel() } }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
