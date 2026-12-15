// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "Friday",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "Friday", targets: ["Friday"])],
    targets: [
        .target(name: "FridayKit"),
        .executableTarget(name: "Friday", dependencies: ["FridayKit"]),
        .testTarget(name: "FridayKitTests", dependencies: ["FridayKit"]),
    ]
)
