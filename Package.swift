// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "PiDesktop",
    platforms: [.macOS(.v15)],
    dependencies: [.package(url: "https://github.com/swiftlang/swift-markdown.git", from: "0.6.0")],
    targets: [
        .executableTarget(
            name: "PiDesktop",
            dependencies: [.product(name: "Markdown", package: "swift-markdown")],
            swiftSettings: [.defaultIsolation(MainActor.self)]),
        .testTarget(
            name: "PiDesktopTests", dependencies: ["PiDesktop"],
            swiftSettings: [.defaultIsolation(MainActor.self)]),
    ]
)
