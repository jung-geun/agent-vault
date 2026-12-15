// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "coreai-embed",
    platforms: [.macOS("27.0")],
    dependencies: [
        // Pinned: the bundle format and CoreAIEmbeddings API are versioned together in this repository.
        .package(url: "https://github.com/apple/coreai-models", revision: "505a54a4f578ad91c98be20f0570266178692d77"),
        .package(url: "https://github.com/apple/swift-argument-parser", from: "1.2.0"),
        .package(url: "https://github.com/hummingbird-project/hummingbird", exact: "2.22.0"),
    ],
    targets: [
        .executableTarget(
            name: "coreai-embed",
            dependencies: [
                .product(name: "CoreAIEmbeddings", package: "coreai-models"),
                .product(name: "ArgumentParser", package: "swift-argument-parser"),
                .product(name: "Hummingbird", package: "hummingbird"),
            ]
        ),
    ]
)
