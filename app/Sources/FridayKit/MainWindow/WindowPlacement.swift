import CoreGraphics

public enum WindowPlacement {
    public static let minimumOverlapFraction: CGFloat = 0.25

    public static func frame(saved: CGRect?, screens: [CGRect], defaultSize: CGSize) -> CGRect {
        guard let main = screens.first else {
            return saved ?? CGRect(origin: .zero, size: defaultSize)
        }
        guard let saved, saved.width > 0, saved.height > 0 else {
            return centred(defaultSize, on: main)
        }
        let best = screens.max { overlap(saved, $0) < overlap(saved, $1) } ?? main
        if overlap(saved, best) >= saved.width * saved.height * minimumOverlapFraction {
            return clamped(saved, to: best)
        }
        return centred(saved.size, on: main)
    }

    public static func parse(savedFrame string: String?) -> CGRect? {
        guard let string else { return nil }
        let numbers = string.split(separator: " ").prefix(4).compactMap { Double($0) }
        guard numbers.count == 4 else { return nil }
        return CGRect(x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3])
    }

    private static func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let i = a.intersection(b)
        return i.isNull ? 0 : i.width * i.height
    }

    private static func clamped(_ rect: CGRect, to screen: CGRect) -> CGRect {
        let width = min(rect.width, screen.width)
        let height = min(rect.height, screen.height)
        let x = min(max(rect.minX, screen.minX), screen.maxX - width)
        let y = min(max(rect.minY, screen.minY), screen.maxY - height)
        return CGRect(x: x, y: y, width: width, height: height)
    }

    private static func centred(_ size: CGSize, on screen: CGRect) -> CGRect {
        let width = min(size.width, screen.width)
        let height = min(size.height, screen.height)
        return CGRect(
            x: screen.midX - width / 2, y: screen.midY - height / 2, width: width, height: height)
    }
}
