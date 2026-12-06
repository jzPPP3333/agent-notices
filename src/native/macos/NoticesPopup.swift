import AppKit
import Foundation
import QuartzCore

struct PopupPayload: Decodable, Sendable {
    let id: String?
    let agent: String?
    let agentLabel: String?
    let kind: String?
    let title: String?
    let message: String?
    let project: String?
    let durationText: String?
    let style: String?
    let cardVariant: String? // "pill" (default, Scheme C) | "glass" (Scheme A)
    let accentPreset: String? // "antigravity" | "tern" | "ego-lite" | ...
    let position: String?
    let durationSeconds: Double?
    let sticky: Bool?
    let theme: String?
    let showFocusButton: Bool?
    let showMuteButton: Bool?
    let focusAppName: String?
    let focusBundleId: String?
    let focusWindowHint: String?
    let focusTernPane: String?
    let focusTernWindow: String?
    let focusEgoTargetId: String?
    let focusEgoCdpPort: Int?
    let cliPath: String?
    let nodePath: String?
}

final class SlotManager {
    private let dir = "/tmp/agent-notices-slots"
    private(set) var slotIndex: Int = 0
    private var slotFilePath: String?

    func acquire(group: String = "top-right", maxSlots: Int = 5) -> Int {
        let fm = FileManager.default
        try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)

        let safeGroup = group.replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
        let prefix = "slot-\(safeGroup)-"

        if let files = try? fm.contentsOfDirectory(atPath: dir) {
            for f in files where f.hasPrefix("slot-") {
                let full = "\(dir)/\(f)"
                if let content = try? String(contentsOfFile: full, encoding: .utf8),
                   let pid = Int32(content.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    if kill(pid, 0) != 0 {
                        try? fm.removeItem(atPath: full)
                    }
                } else {
                    try? fm.removeItem(atPath: full)
                }
            }
        }

        let myPid = "\(ProcessInfo.processInfo.processIdentifier)"
        for idx in 0..<maxSlots {
            let path = "\(dir)/\(prefix)\(idx).lock"
            let fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0o644)
            if fd >= 0 {
                let data = Data(myPid.utf8)
                data.withUnsafeBytes { raw in
                    if let base = raw.baseAddress {
                        _ = write(fd, base, data.count)
                    }
                }
                close(fd)
                self.slotIndex = idx
                self.slotFilePath = path
                return idx
            }
        }
        self.slotIndex = 0
        return 0
    }

    func release() {
        if let p = slotFilePath {
            try? FileManager.default.removeItem(atPath: p)
            slotFilePath = nil
        }
    }
}

final class HoverTrackingView: NSView {
    var onHoverChange: ((Bool) -> Void)?
    private var tracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = tracking {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChange?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChange?(false)
    }
}

/// Top-right circular countdown ring that also acts as the close button.
final class CircularCountdownButton: NSView {
    var onTap: (() -> Void)?
    var accentColor: NSColor = .systemGreen {
        didSet { progressLayer.strokeColor = accentColor.cgColor }
    }
    var isSticky: Bool = false {
        didSet { updateAppearance() }
    }
    var progress: CGFloat = 1.0 {
        didSet {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            progressLayer.strokeEnd = max(0.0, min(1.0, progress))
            CATransaction.commit()
        }
    }

    private let trackLayer = CAShapeLayer()
    private let progressLayer = CAShapeLayer()
    private let hoverBgLayer = CALayer()
    private let glyphLabel = NSTextField(labelWithString: "✕")
    private var tracking: NSTrackingArea?
    private var isHovered = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setup()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setup()
    }

    private func setup() {
        wantsLayer = true
        guard let rootLayer = layer else { return }

        hoverBgLayer.backgroundColor = NSColor.labelColor.withAlphaComponent(0.0).cgColor
        rootLayer.addSublayer(hoverBgLayer)

        trackLayer.fillColor = NSColor.clear.cgColor
        trackLayer.strokeColor = NSColor.labelColor.withAlphaComponent(0.16).cgColor
        trackLayer.lineWidth = 2.2
        rootLayer.addSublayer(trackLayer)

        progressLayer.fillColor = NSColor.clear.cgColor
        progressLayer.strokeColor = accentColor.cgColor
        progressLayer.lineWidth = 2.2
        progressLayer.lineCap = .round
        progressLayer.strokeStart = 0
        progressLayer.strokeEnd = 1.0
        rootLayer.addSublayer(progressLayer)

        glyphLabel.font = NSFont.systemFont(ofSize: 10, weight: .bold)
        glyphLabel.textColor = NSColor.labelColor.withAlphaComponent(0.76)
        glyphLabel.alignment = .center
        glyphLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(glyphLabel)

        NSLayoutConstraint.activate([
            glyphLabel.centerXAnchor.constraint(equalTo: centerXAnchor),
            glyphLabel.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -0.5),
        ])
    }

    private func updateAppearance() {
        if isSticky {
            progressLayer.strokeEnd = 1.0
            progressLayer.lineDashPattern = [3, 3]
            toolTip = "常驻置顶 · 点击关闭"
        } else {
            progressLayer.lineDashPattern = nil
            toolTip = "倒计时 · 悬停暂停 · 点击关闭"
        }
    }

    override func layout() {
        super.layout()
        let rect = bounds
        hoverBgLayer.frame = rect.insetBy(dx: 2, dy: 2)
        hoverBgLayer.cornerRadius = hoverBgLayer.bounds.width / 2.0

        let center = CGPoint(x: rect.midX, y: rect.midY)
        let radius = min(rect.width, rect.height) / 2.0 - 2.0
        // Start at 12 o'clock (pi/2 in non-flipped AppKit coordinates) and go clockwise
        let circlePath = CGMutablePath()
        circlePath.addArc(
            center: center,
            radius: radius,
            startAngle: .pi / 2.0,
            endAngle: .pi / 2.0 - .pi * 2.0,
            clockwise: true
        )
        trackLayer.path = circlePath
        progressLayer.path = circlePath
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = tracking {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override var mouseDownCanMoveWindow: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        return bounds.contains(convert(point, from: superview)) ? self : nil
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        hoverBgLayer.backgroundColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor
        glyphLabel.textColor = .labelColor
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        hoverBgLayer.backgroundColor = NSColor.labelColor.withAlphaComponent(0.0).cgColor
        glyphLabel.textColor = NSColor.labelColor.withAlphaComponent(0.76)
    }

    override func mouseDown(with event: NSEvent) {
        onTap?()
    }
}

/// Soft ambient corner glow view for Apple Liquid Glass card variant (Scheme A).
final class AmbientGlowView: NSView {
    var glowColor: NSColor = .systemGreen {
        didSet { needsDisplay = true }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let colors = [
            glowColor.withAlphaComponent(0.30).cgColor,
            glowColor.withAlphaComponent(0.10).cgColor,
            glowColor.withAlphaComponent(0.0).cgColor,
        ] as CFArray
        let locations: [CGFloat] = [0.0, 0.45, 1.0]
        guard let gradient = CGGradient(colorsSpace: colorSpace, colors: colors, locations: locations) else { return }
        let center = CGPoint(x: 34, y: bounds.height - 18)
        ctx.drawRadialGradient(
            gradient,
            startCenter: center,
            startRadius: 2,
            endCenter: center,
            endRadius: 135,
            options: []
        )
    }
}

final class PillButton: NSButton {
    var bgColor: NSColor = .controlAccentColor
    var gradientBottomColor: NSColor? = nil
    var fgColor: NSColor = .white
    var borderCol: NSColor? = nil
    var topHighlight: Bool = false
    var corner: CGFloat = 10
    private var isPointerInside: Bool = false
    private var isPressed: Bool = false
    private var hoverArea: NSTrackingArea?

    override var mouseDownCanMoveWindow: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea { removeTrackingArea(hoverArea) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        isPointerInside = true
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        isPointerInside = false
        needsDisplay = true
    }

    // Explicitly track mouse clicks so single-click always fires reliably inside a non-activating NSPanel
    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        isPressed = true
        needsDisplay = true

        var inside = true
        window?.trackEvents(matching: [.leftMouseDragged, .leftMouseUp], timeout: 15.0, mode: .eventTracking) { nextEvent, stop in
            guard let nextEvent else { return }
            let loc = self.convert(nextEvent.locationInWindow, from: nil)
            inside = self.bounds.contains(loc)
            if self.isPressed != inside {
                self.isPressed = inside
                self.needsDisplay = true
            }
            if nextEvent.type == .leftMouseUp {
                stop.pointee = true
            }
        }

        isPressed = false
        needsDisplay = true

        if inside, let action {
            NSApp.sendAction(action, to: target, from: self)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let insetRect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: insetRect, xRadius: corner, yRadius: corner)
        let activePress = isPressed || isHighlighted

        if let bottomCol = gradientBottomColor {
            let topBase = isPointerInside ? (bgColor.blended(withFraction: 0.12, of: .white) ?? bgColor) : bgColor
            let botBase = isPointerInside ? (bottomCol.blended(withFraction: 0.12, of: .white) ?? bottomCol) : bottomCol
            let topCol = activePress ? (topBase.blended(withFraction: 0.20, of: .black) ?? topBase) : topBase
            let botCol = activePress ? (botBase.blended(withFraction: 0.20, of: .black) ?? botBase) : botBase
            let grad = NSGradient(starting: botCol, ending: topCol)
            grad?.draw(in: path, angle: 90)
        } else {
            let base = isPointerInside ? (bgColor.blended(withFraction: 0.10, of: .white) ?? bgColor) : bgColor
            let fill = activePress ? (base.blended(withFraction: 0.20, of: .black) ?? base) : base
            fill.setFill()
            path.fill()
        }

        if topHighlight {
            let hlPath = NSBezierPath(roundedRect: insetRect.insetBy(dx: 0.5, dy: 0.5), xRadius: max(1, corner - 0.5), yRadius: max(1, corner - 0.5))
            NSColor.white.withAlphaComponent(0.24).setStroke()
            hlPath.lineWidth = 0.8
            hlPath.stroke()
        }

        if let borderCol {
            borderCol.setStroke()
            path.lineWidth = 1.0
            path.stroke()
        }

        let para = NSMutableParagraphStyle()
        para.alignment = .center
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font ?? NSFont.systemFont(ofSize: 12, weight: .semibold),
            .foregroundColor: fgColor,
            .paragraphStyle: para,
        ]
        let size = title.size(withAttributes: attrs)
        let textRect = NSRect(
            x: 0,
            y: (bounds.height - size.height) / 2.0 - 0.5,
            width: bounds.width,
            height: size.height
        )
        title.draw(in: textRect, withAttributes: attrs)
    }
}

final class NoticePanel: NSPanel {
    var onEscape: (() -> Void)?
    var onReturn: (() -> Void)?

    // Strictly never take key or main window focus so typing / IME in other apps is never interrupted
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    // Allow off-screen start/end frames so the panel can slide cleanly out from and back into the screen edge
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        return frameRect
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Escape
            onEscape?()
            return
        }
        if event.keyCode == 36 || event.keyCode == 76 { // Return / Enter
            onReturn?()
            return
        }
        super.keyDown(with: event)
    }
}

@MainActor
final class PopupAppDelegate: NSObject, NSApplicationDelegate {
    private let payload: PopupPayload
    private let slotManager = SlotManager()
    private var panel: NoticePanel?
    private var countdownRing: CircularCountdownButton?
    private var timer: Timer?
    private var totalDuration: Double = 10
    private var remaining: Double = 10
    private var isHovered: Bool = false
    private var isSticky: Bool = false
    private var isDismissing: Bool = false
    private var slideExitMode: String = "right"
    private var activeScreenFrame: NSRect = .zero

    init(payload: PopupPayload) {
        self.payload = payload
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        buildAndShowPanel()
    }

    func applicationWillTerminate(_ notification: Notification) {
        slotManager.release()
    }

    private struct AgentVisualProfile {
        let key: String
        let badgeText: String
        let brandColor: NSColor
        let accentTop: NSColor
        let accentBottom: NSColor
        let symbol: String
        let modalSymbol: String
        let edgeStrip: String // "none" | "left" | "top"
        let iconRadius: CGFloat
    }

    private func normalizedAgentKey() -> String {
        let raw = (payload.accentPreset?.isEmpty == false ? payload.accentPreset : payload.agent) ?? ""
        switch raw.lowercased() {
        case "antigravity", "antigravity2", "antigravity2.0", "antigravity-2.0", "antigravity_2.0", "antigravity-app":
            return "antigravity"
        case "agy_cli", "agy-cli", "agycli", "antigravity-cli", "agy":
            return "agy_cli"
        case "tern":
            return "tern"
        case "ego-lite", "ecolite", "egolite", "ego":
            return "ego-lite"
        case "claude", "claude-code":
            return "claude"
        case "codex":
            return "codex"
        case "cursor":
            return "cursor"
        default:
            return raw.lowercased()
        }
    }

    private func resolveVisualProfile(for kind: String, agentLabel: String) -> AgentVisualProfile {
        let key = normalizedAgentKey()
        let baseColors = accentColors(for: kind)

        let errTop = NSColor(calibratedRed: 0.95, green: 0.28, blue: 0.28, alpha: 1.0)
        let errBot = NSColor(calibratedRed: 0.84, green: 0.16, blue: 0.16, alpha: 1.0)

        switch key {
        case "antigravity":
            let brand = NSColor(calibratedRed: 0.23, green: 0.51, blue: 0.96, alpha: 1.0) // 星云蓝
            let sym = kind == "error" ? "xmark" : kind == "attention" ? "exclamationmark" : "sparkles"
            let mSym = kind == "error" ? "xmark.octagon.fill" : kind == "attention" ? "exclamationmark.triangle.fill" : "sparkles"
            return AgentVisualProfile(
                key: key,
                badgeText: "AGY 2.0",
                brandColor: brand,
                accentTop: baseColors.top,
                accentBottom: baseColors.bottom,
                symbol: sym,
                modalSymbol: mSym,
                edgeStrip: "none",
                iconRadius: 14
            )

        case "agy_cli":
            let brand = NSColor(calibratedRed: 0.02, green: 0.71, blue: 0.83, alpha: 1.0) // 极光青 (#06b6d4)
            let colors: (NSColor, NSColor)
            switch kind {
            case "error":
                colors = (errTop, errBot)
            case "attention":
                colors = (
                    NSColor(calibratedRed: 0.96, green: 0.62, blue: 0.04, alpha: 1.0),
                    NSColor(calibratedRed: 0.85, green: 0.47, blue: 0.02, alpha: 1.0)
                )
            default: // done / info
                colors = (
                    NSColor(calibratedRed: 0.02, green: 0.71, blue: 0.83, alpha: 1.0),
                    NSColor(calibratedRed: 0.05, green: 0.52, blue: 0.78, alpha: 1.0)
                )
            }
            let sym = kind == "error" ? "xmark" : kind == "attention" ? "exclamationmark" : "chevron.left.forwardslash.chevron.right"
            let mSym = kind == "error" ? "xmark.octagon.fill" : kind == "attention" ? "exclamationmark.triangle.fill" : "chevron.left.forwardslash.chevron.right"
            return AgentVisualProfile(
                key: key,
                badgeText: "AGY CLI",
                brandColor: brand,
                accentTop: colors.0,
                accentBottom: colors.1,
                symbol: sym,
                modalSymbol: mSym,
                edgeStrip: "left",
                iconRadius: 12
            )

        case "tern":
            let brand = NSColor(calibratedRed: 0.55, green: 0.36, blue: 0.97, alpha: 1.0) // 极客电光紫
            let colors: (NSColor, NSColor)
            switch kind {
            case "error":
                colors = (errTop, errBot)
            case "attention":
                colors = (
                    NSColor(calibratedRed: 0.85, green: 0.27, blue: 0.93, alpha: 1.0),
                    NSColor(calibratedRed: 0.66, green: 0.14, blue: 0.76, alpha: 1.0)
                )
            case "info":
                colors = (
                    NSColor(calibratedRed: 0.40, green: 0.42, blue: 0.96, alpha: 1.0),
                    NSColor(calibratedRed: 0.29, green: 0.28, blue: 0.84, alpha: 1.0)
                )
            default: // done
                colors = (
                    NSColor(calibratedRed: 0.56, green: 0.36, blue: 0.97, alpha: 1.0),
                    NSColor(calibratedRed: 0.42, green: 0.20, blue: 0.85, alpha: 1.0)
                )
            }
            let sym = kind == "error" ? "xmark" : "terminal.fill"
            let mSym = kind == "error" ? "xmark.octagon.fill" : "terminal.fill"
            return AgentVisualProfile(
                key: key,
                badgeText: agentLabel.uppercased().hasPrefix("TERN") ? agentLabel.uppercased() : "TERN",
                brandColor: brand,
                accentTop: colors.0,
                accentBottom: colors.1,
                symbol: sym,
                modalSymbol: mSym,
                edgeStrip: "left",
                iconRadius: 10
            )

        case "ego-lite":
            let brand = NSColor(calibratedRed: 0.98, green: 0.45, blue: 0.09, alpha: 1.0) // 珊瑚亮橙
            let colors: (NSColor, NSColor)
            switch kind {
            case "error":
                colors = (errTop, errBot)
            case "attention":
                colors = (
                    NSColor(calibratedRed: 0.98, green: 0.45, blue: 0.09, alpha: 1.0),
                    NSColor(calibratedRed: 0.86, green: 0.31, blue: 0.04, alpha: 1.0)
                )
            default: // done / info
                colors = (
                    NSColor(calibratedRed: 0.04, green: 0.72, blue: 0.84, alpha: 1.0),
                    NSColor(calibratedRed: 0.03, green: 0.54, blue: 0.68, alpha: 1.0)
                )
            }
            let sym = kind == "error" ? "xmark" : kind == "attention" ? "hand.raised.fill" : "globe"
            let mSym = kind == "error" ? "xmark.octagon.fill" : kind == "attention" ? "hand.raised.fill" : "globe"
            return AgentVisualProfile(
                key: key,
                badgeText: "EGO LITE",
                brandColor: kind == "done" ? colors.0 : brand,
                accentTop: colors.0,
                accentBottom: colors.1,
                symbol: sym,
                modalSymbol: mSym,
                edgeStrip: "top",
                iconRadius: 11
            )

        default:
            return AgentVisualProfile(
                key: key,
                badgeText: agentLabel.uppercased(),
                brandColor: baseColors.top,
                accentTop: baseColors.top,
                accentBottom: baseColors.bottom,
                symbol: symbolName(for: kind),
                modalSymbol: modalSymbolName(for: kind),
                edgeStrip: "none",
                iconRadius: 14
            )
        }
    }

    private func addBrandEdgeStrip(in root: NSView, profile: AgentVisualProfile) {
        if profile.edgeStrip == "left" {
            let strip = NSView()
            strip.wantsLayer = true
            let grad = CAGradientLayer()
            grad.colors = [profile.accentTop.cgColor, profile.accentBottom.cgColor]
            grad.startPoint = CGPoint(x: 0.5, y: 1.0)
            grad.endPoint = CGPoint(x: 0.5, y: 0.0)
            grad.frame = CGRect(x: 0, y: 0, width: 4, height: root.bounds.height)
            strip.layer?.addSublayer(grad)
            strip.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(strip)
            NSLayoutConstraint.activate([
                strip.leadingAnchor.constraint(equalTo: root.leadingAnchor),
                strip.topAnchor.constraint(equalTo: root.topAnchor),
                strip.bottomAnchor.constraint(equalTo: root.bottomAnchor),
                strip.widthAnchor.constraint(equalToConstant: 4),
            ])
        } else if profile.edgeStrip == "top" {
            let strip = NSView()
            strip.wantsLayer = true
            let grad = CAGradientLayer()
            grad.colors = [profile.accentTop.cgColor, profile.accentBottom.cgColor]
            grad.startPoint = CGPoint(x: 0.0, y: 0.5)
            grad.endPoint = CGPoint(x: 1.0, y: 0.5)
            grad.frame = CGRect(x: 0, y: 0, width: root.bounds.width, height: 3.5)
            strip.layer?.addSublayer(grad)
            strip.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(strip)
            NSLayoutConstraint.activate([
                strip.leadingAnchor.constraint(equalTo: root.leadingAnchor),
                strip.trailingAnchor.constraint(equalTo: root.trailingAnchor),
                strip.topAnchor.constraint(equalTo: root.topAnchor),
                strip.heightAnchor.constraint(equalToConstant: 3.5),
            ])
        }
    }

    private func accentColors(for kind: String) -> (top: NSColor, bottom: NSColor) {
        switch kind {
        case "error":
            return (
                NSColor(calibratedRed: 0.95, green: 0.28, blue: 0.28, alpha: 1.0),
                NSColor(calibratedRed: 0.84, green: 0.16, blue: 0.16, alpha: 1.0)
            )
        case "attention":
            return (
                NSColor(calibratedRed: 0.96, green: 0.63, blue: 0.06, alpha: 1.0),
                NSColor(calibratedRed: 0.85, green: 0.47, blue: 0.03, alpha: 1.0)
            )
        case "info":
            return (
                NSColor(calibratedRed: 0.24, green: 0.53, blue: 0.97, alpha: 1.0),
                NSColor(calibratedRed: 0.15, green: 0.39, blue: 0.88, alpha: 1.0)
            )
        default: // done
            return (
                NSColor(calibratedRed: 0.15, green: 0.78, blue: 0.39, alpha: 1.0),
                NSColor(calibratedRed: 0.09, green: 0.64, blue: 0.29, alpha: 1.0)
            )
        }
    }

    private func symbolName(for kind: String) -> String {
        switch kind {
        case "error": return "xmark"
        case "attention": return "exclamationmark"
        case "info": return "bell.fill"
        default: return "checkmark"
        }
    }

    private func modalSymbolName(for kind: String) -> String {
        switch kind {
        case "error": return "xmark.octagon.fill"
        case "attention": return "exclamationmark.triangle.fill"
        case "info": return "bell.badge.fill"
        default: return "checkmark.circle.fill"
        }
    }

    private func activeScreen() -> NSScreen {
        let mouseLoc = NSEvent.mouseLocation
        for screen in NSScreen.screens where screen.frame.contains(mouseLoc) {
            return screen
        }
        return NSScreen.main ?? NSScreen.screens[0]
    }

    private func resolveAppearance() -> NSAppearance? {
        switch (payload.theme ?? "auto").lowercased() {
        case "dark": return NSAppearance(named: .darkAqua)
        case "light": return NSAppearance(named: .aqua)
        default: return nil
        }
    }

    private func makeCountdownRing(accent: NSColor, size: CGFloat = 28) -> CircularCountdownButton {
        let ring = CircularCountdownButton(frame: NSRect(x: 0, y: 0, width: size, height: size))
        ring.accentColor = accent
        ring.isSticky = isSticky
        ring.progress = 1.0
        ring.onTap = { [weak self] in self?.dismiss() }
        ring.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            ring.widthAnchor.constraint(equalToConstant: size),
            ring.heightAnchor.constraint(equalToConstant: size),
        ])
        self.countdownRing = ring
        return ring
    }

    private func makeBadge(text: String, bg: NSColor, fg: NSColor, corner: CGFloat = 999) -> NSView {
        let container = NSView()
        container.wantsLayer = true
        container.layer?.backgroundColor = bg.cgColor
        container.layer?.cornerRadius = corner == 999 ? 9 : corner
        container.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: text)
        label.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        label.textColor = fg
        label.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(label)

        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 7),
            label.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -7),
            label.topAnchor.constraint(equalTo: container.topAnchor, constant: 2.5),
            label.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -2.5),
        ])
        return container
    }

    private func makeActionButton(
        title: String,
        bg: NSColor,
        gradientBottom: NSColor? = nil,
        fg: NSColor,
        border: NSColor? = nil,
        topHighlight: Bool = false,
        action: Selector,
        height: CGFloat = 30,
        corner: CGFloat = 15,
        flexibleWidth: Bool = false
    ) -> PillButton {
        let btn = PillButton(title: title, target: self, action: action)
        btn.isBordered = false
        btn.bgColor = bg
        btn.gradientBottomColor = gradientBottom
        btn.fgColor = fg
        btn.borderCol = border
        btn.topHighlight = topHighlight
        btn.corner = corner
        btn.font = NSFont.systemFont(ofSize: height >= 32 ? 12.5 : 11.8, weight: .semibold)
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.heightAnchor.constraint(equalToConstant: height).isActive = true
        if !flexibleWidth {
            let measured = (title as NSString).size(withAttributes: [.font: btn.font!]).width
            btn.widthAnchor.constraint(greaterThanOrEqualToConstant: measured + 26).isActive = true
        }
        return btn
    }

    private func buildAndShowPanel() {
        let style = (payload.style ?? "card").lowercased()
        let variant = (payload.cardVariant ?? "pill").lowercased() // default: pill (Scheme C), alternate: glass (Scheme A)
        let kind = (payload.kind ?? "done").lowercased()
        let titleText = payload.title ?? "会话任务已完成"
        let bodyText = payload.message ?? "任务已结束，可返回查看。"
        let agentText = payload.agentLabel ?? payload.agent ?? "Agent"
        let projectText = payload.project ?? "Workspace"
        let durationText = payload.durationText ?? ""
        let profile = resolveVisualProfile(for: kind, agentLabel: agentText)
        let accent = profile.accentTop
        let accentBottom = profile.accentBottom
        let showFocus = (payload.showFocusButton ?? true) && !((payload.focusBundleId ?? "").isEmpty && (payload.focusAppName ?? "").isEmpty)
        let showMute = (payload.showMuteButton ?? true) && !(payload.cliPath ?? "").isEmpty

        let durationSec = payload.durationSeconds ?? 10
        self.isSticky = (payload.sticky ?? false) || durationSec <= 0
        self.totalDuration = max(3.0, durationSec)
        self.remaining = self.totalDuration

        let panelWidth: CGFloat
        let panelHeight: CGFloat
        let cornerRadius: CGFloat

        switch style {
        case "modal":
            panelWidth = 468
            panelHeight = bodyText.count > 95 ? 246 : 218
            cornerRadius = 22
        case "banner":
            panelWidth = 456
            panelHeight = 76
            cornerRadius = 22
        default: // card
            if variant == "glass" {
                // Scheme A: Apple Liquid Glass
                panelWidth = 396
                panelHeight = bodyText.count > 75 ? 176 : 158
                cornerRadius = 20
            } else {
                // Scheme C (Default): Compact Dynamic Pill Card
                panelWidth = 360
                panelHeight = bodyText.count > 55 ? 148 : 134
                cornerRadius = 24
            }
        }

        let panel = NoticePanel(
            contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: panelHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = style == "modal" ? .statusBar : .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.worksWhenModal = true
        panel.isFloatingPanel = true
        if let appearance = resolveAppearance() {
            panel.appearance = appearance
        }
        panel.onEscape = { [weak self] in self?.dismiss() }
        panel.onReturn = { [weak self] in self?.handleFocusTap() }
        self.panel = panel

        // Root hover-tracking container
        let root = HoverTrackingView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: panelHeight))
        root.wantsLayer = true
        root.layer?.cornerRadius = cornerRadius
        root.layer?.masksToBounds = true
        root.onHoverChange = { [weak self] hovered in
            self?.isHovered = hovered
        }

        // Frosted glass material
        let blur = NSVisualEffectView(frame: root.bounds)
        blur.autoresizingMask = [.width, .height]
        blur.material = (style == "card" && variant == "glass") ? .popover : .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.wantsLayer = true
        blur.layer?.cornerRadius = cornerRadius
        blur.layer?.borderWidth = profile.edgeStrip == "none" ? 1.0 : 1.15
        blur.layer?.borderColor = (profile.edgeStrip == "none"
            ? NSColor.labelColor.withAlphaComponent(variant == "glass" ? 0.18 : 0.14)
            : profile.brandColor.withAlphaComponent(0.36)).cgColor
        root.addSubview(blur)

        if style == "banner" {
            buildBannerLayout(
                in: root,
                profile: profile,
                accent: accent,
                accentBottom: accentBottom,
                kind: kind,
                agentText: agentText,
                projectText: projectText,
                durationText: durationText,
                titleText: titleText,
                bodyText: bodyText,
                showFocus: showFocus
            )
        } else if style == "modal" {
            buildModalLayout(
                in: root,
                profile: profile,
                accent: accent,
                accentBottom: accentBottom,
                kind: kind,
                agentText: agentText,
                projectText: projectText,
                durationText: durationText,
                titleText: titleText,
                bodyText: bodyText,
                showFocus: showFocus,
                showMute: showMute
            )
        } else if variant == "glass" {
            buildGlassCardLayout(
                in: root,
                profile: profile,
                accent: accent,
                accentBottom: accentBottom,
                kind: kind,
                agentText: agentText,
                projectText: projectText,
                durationText: durationText,
                titleText: titleText,
                bodyText: bodyText,
                showFocus: showFocus,
                showMute: showMute
            )
        } else {
            buildPillCardLayout(
                in: root,
                profile: profile,
                accent: accent,
                accentBottom: accentBottom,
                kind: kind,
                agentText: agentText,
                projectText: projectText,
                durationText: durationText,
                titleText: titleText,
                bodyText: bodyText,
                showFocus: showFocus,
                showMute: showMute
            )
        }

        addBrandEdgeStrip(in: root, profile: profile)

        panel.contentView = root

        // Compute target frame on active screen
        let screen = activeScreen()
        let sf = screen.frame
        let vf = screen.visibleFrame
        self.activeScreenFrame = sf
        let pos = (payload.position ?? (style == "modal" ? "center" : style == "banner" ? "top-center" : "top-right")).lowercased()

        let targetOrigin: NSPoint
        let startOrigin: NSPoint
        let startAlpha: CGFloat

        if style == "modal" || pos == "center" {
            self.slideExitMode = "center"
            let x = vf.midX - panelWidth / 2.0
            let y = vf.midY - panelHeight / 2.0 + vf.height * 0.05
            targetOrigin = NSPoint(x: x, y: y)
            startOrigin = NSPoint(x: x, y: y - 18)
            startAlpha = 0.0
        } else if style == "banner" || pos == "top-center" {
            self.slideExitMode = "top"
            let slot = slotManager.acquire(group: "top-center", maxSlots: 4)
            let x = vf.midX - panelWidth / 2.0
            let y = vf.maxY - panelHeight - 12 - CGFloat(slot) * (panelHeight + 10)
            targetOrigin = NSPoint(x: x, y: y)
            startOrigin = NSPoint(x: x, y: sf.maxY + 10)
            startAlpha = 0.92
        } else if pos == "bottom-right" {
            self.slideExitMode = "right"
            let slot = slotManager.acquire(group: "bottom-right", maxSlots: 4)
            let x = vf.maxX - panelWidth - 14
            let y = vf.minY + 16 + CGFloat(slot) * (panelHeight + 12)
            targetOrigin = NSPoint(x: x, y: y)
            startOrigin = NSPoint(x: sf.maxX + 12, y: y)
            startAlpha = 0.94
        } else {
            // Default top-right: slide out cleanly from the right edge of the screen like native macOS Notification Center
            self.slideExitMode = "right"
            let slot = slotManager.acquire(group: "top-right", maxSlots: 5)
            let x = vf.maxX - panelWidth - 14
            let y = vf.maxY - panelHeight - 12 - CGFloat(slot) * (panelHeight + 12)
            targetOrigin = NSPoint(x: x, y: y)
            startOrigin = NSPoint(x: sf.maxX + 12, y: y)
            startAlpha = 0.94
        }

        let startFrame = NSRect(origin: startOrigin, size: NSSize(width: panelWidth, height: panelHeight))
        let targetFrame = NSRect(origin: targetOrigin, size: NSSize(width: panelWidth, height: panelHeight))

        panel.setFrame(startFrame, display: true)
        panel.alphaValue = startAlpha
        panel.order(.above, relativeTo: 0)

        // Slight runloop yield ensures WindowServer registers the off-screen start frame before animating in
        DispatchQueue.main.async {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = self.slideExitMode == "center" ? 0.24 : 0.36
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1.0, 0.30, 1.0)
                panel.animator().setFrame(targetFrame, display: true)
                panel.animator().alphaValue = 1.0
            }
        }

        if !isSticky {
            startCountdown()
        }
    }

    // MARK: - Scheme C (Default): Compact Dynamic Pill Card
    private func buildPillCardLayout(
        in root: NSView,
        profile: AgentVisualProfile,
        accent: NSColor,
        accentBottom: NSColor,
        kind: String,
        agentText: String,
        projectText: String,
        durationText: String,
        titleText: String,
        bodyText: String,
        showFocus: Bool,
        showMute: Bool
    ) {
        // Solid glowing status circle/squircle badge
        let iconBg = NSView()
        iconBg.wantsLayer = true
        iconBg.layer?.backgroundColor = accent.cgColor
        iconBg.layer?.cornerRadius = profile.iconRadius
        iconBg.layer?.shadowColor = accent.cgColor
        iconBg.layer?.shadowOpacity = 0.45
        iconBg.layer?.shadowRadius = 7
        iconBg.layer?.shadowOffset = .zero
        iconBg.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(iconBg)

        let iconView = NSImageView()
        if let sym = NSImage(systemSymbolName: profile.symbol, accessibilityDescription: nil) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12.5, weight: .bold)
            iconView.image = sym.withSymbolConfiguration(cfg)
            iconView.contentTintColor = .white
        }
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconBg.addSubview(iconView)

        // Title + branded pill badge + compact subtitle
        let titleField = NSTextField(labelWithString: titleText)
        titleField.font = NSFont.systemFont(ofSize: 14, weight: .bold)
        titleField.textColor = .labelColor
        titleField.lineBreakMode = .byTruncatingTail
        titleField.translatesAutoresizingMaskIntoConstraints = false

        let brandBadge = makeBadge(
            text: profile.badgeText,
            bg: profile.brandColor.withAlphaComponent(0.18),
            fg: profile.brandColor,
            corner: 6
        )
        brandBadge.setContentHuggingPriority(.required, for: .horizontal)
        brandBadge.setContentCompressionResistancePriority(.required, for: .horizontal)

        var metaParts = [projectText]
        if !durationText.isEmpty { metaParts.append(durationText) }
        if isSticky { metaParts.append("常驻") }
        let subField = NSTextField(labelWithString: metaParts.joined(separator: " · "))
        subField.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        subField.textColor = .secondaryLabelColor
        subField.lineBreakMode = .byTruncatingTail
        subField.translatesAutoresizingMaskIntoConstraints = false

        let subRow = NSStackView(views: [brandBadge, subField])
        subRow.orientation = .horizontal
        subRow.spacing = 6
        subRow.alignment = .centerY
        subRow.translatesAutoresizingMaskIntoConstraints = false

        let textCol = NSStackView(views: [titleField, subRow])
        textCol.orientation = .vertical
        textCol.spacing = 2.5
        textCol.alignment = .leading
        textCol.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(textCol)

        // Top-right circular countdown close button
        let ring = makeCountdownRing(accent: accent, size: 28)
        root.addSubview(ring)

        // Compact 2-line summary
        let bodyField = NSTextField(wrappingLabelWithString: bodyText)
        bodyField.font = NSFont.systemFont(ofSize: 12.2, weight: .regular)
        bodyField.textColor = NSColor.labelColor.withAlphaComponent(0.84)
        bodyField.maximumNumberOfLines = 2
        bodyField.lineBreakMode = .byTruncatingTail
        bodyField.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(bodyField)

        // Full-width docked dual action bar
        let dock = NSView()
        dock.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(dock)

        if showFocus && showMute {
            let appLabel = payload.focusAppName ?? "原窗口"
            let focusBtn = makeActionButton(
                title: "切回 \(appLabel) ↗",
                bg: accent,
                gradientBottom: accentBottom,
                fg: .white,
                topHighlight: true,
                action: #selector(handleFocusTap),
                height: 32,
                corner: 13,
                flexibleWidth: true
            )
            let muteBtn = makeActionButton(
                title: "静音 30m",
                bg: NSColor.labelColor.withAlphaComponent(0.11),
                fg: .labelColor,
                action: #selector(handleMuteTap),
                height: 32,
                corner: 13,
                flexibleWidth: true
            )
            dock.addSubview(focusBtn)
            dock.addSubview(muteBtn)

            NSLayoutConstraint.activate([
                focusBtn.leadingAnchor.constraint(equalTo: dock.leadingAnchor),
                focusBtn.topAnchor.constraint(equalTo: dock.topAnchor),
                focusBtn.bottomAnchor.constraint(equalTo: dock.bottomAnchor),

                muteBtn.leadingAnchor.constraint(equalTo: focusBtn.trailingAnchor, constant: 8),
                muteBtn.trailingAnchor.constraint(equalTo: dock.trailingAnchor),
                muteBtn.topAnchor.constraint(equalTo: dock.topAnchor),
                muteBtn.bottomAnchor.constraint(equalTo: dock.bottomAnchor),
                muteBtn.widthAnchor.constraint(equalTo: dock.widthAnchor, multiplier: 0.35),
            ])
        } else if showFocus {
            let appLabel = payload.focusAppName ?? "原窗口"
            let focusBtn = makeActionButton(
                title: "切回 \(appLabel) ↗",
                bg: accent,
                gradientBottom: accentBottom,
                fg: .white,
                topHighlight: true,
                action: #selector(handleFocusTap),
                height: 32,
                corner: 13,
                flexibleWidth: true
            )
            dock.addSubview(focusBtn)
            NSLayoutConstraint.activate([
                focusBtn.leadingAnchor.constraint(equalTo: dock.leadingAnchor),
                focusBtn.trailingAnchor.constraint(equalTo: dock.trailingAnchor),
                focusBtn.topAnchor.constraint(equalTo: dock.topAnchor),
                focusBtn.bottomAnchor.constraint(equalTo: dock.bottomAnchor),
            ])
        } else {
            let closeBtn = makeActionButton(
                title: "知道了",
                bg: NSColor.labelColor.withAlphaComponent(0.11),
                fg: .labelColor,
                action: #selector(handleDismissTap),
                height: 32,
                corner: 13,
                flexibleWidth: true
            )
            dock.addSubview(closeBtn)
            NSLayoutConstraint.activate([
                closeBtn.leadingAnchor.constraint(equalTo: dock.leadingAnchor),
                closeBtn.trailingAnchor.constraint(equalTo: dock.trailingAnchor),
                closeBtn.topAnchor.constraint(equalTo: dock.topAnchor),
                closeBtn.bottomAnchor.constraint(equalTo: dock.bottomAnchor),
            ])
        }

        NSLayoutConstraint.activate([
            iconBg.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 14),
            iconBg.topAnchor.constraint(equalTo: root.topAnchor, constant: 14),
            iconBg.widthAnchor.constraint(equalToConstant: 28),
            iconBg.heightAnchor.constraint(equalToConstant: 28),

            iconView.centerXAnchor.constraint(equalTo: iconBg.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            ring.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -13),
            ring.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            textCol.leadingAnchor.constraint(equalTo: iconBg.trailingAnchor, constant: 10),
            textCol.trailingAnchor.constraint(equalTo: ring.leadingAnchor, constant: -8),
            textCol.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            bodyField.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 15),
            bodyField.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -15),
            bodyField.topAnchor.constraint(equalTo: iconBg.bottomAnchor, constant: 10),

            dock.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 14),
            dock.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -14),
            dock.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -13),
            dock.heightAnchor.constraint(equalToConstant: 32),
        ])
    }

    // MARK: - Scheme A: Apple Liquid Glass Card (with top-right circular countdown)
    private func buildGlassCardLayout(
        in root: NSView,
        profile: AgentVisualProfile,
        accent: NSColor,
        accentBottom: NSColor,
        kind: String,
        agentText: String,
        projectText: String,
        durationText: String,
        titleText: String,
        bodyText: String,
        showFocus: Bool,
        showMute: Bool
    ) {
        // Subtle ambient brand/status glow in top-left corner
        let glow = AmbientGlowView(frame: root.bounds)
        glow.glowColor = accent
        glow.autoresizingMask = [.width, .height]
        root.addSubview(glow)

        // Rounded squircle frosted status icon container
        let iconBg = NSView()
        iconBg.wantsLayer = true
        iconBg.layer?.backgroundColor = accent.withAlphaComponent(0.18).cgColor
        iconBg.layer?.cornerRadius = profile.iconRadius
        iconBg.layer?.borderWidth = 1.0
        iconBg.layer?.borderColor = accent.withAlphaComponent(0.42).cgColor
        iconBg.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(iconBg)

        let iconView = NSImageView()
        if let sym = NSImage(systemSymbolName: profile.symbol, accessibilityDescription: nil) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 15.5, weight: .bold)
            iconView.image = sym.withSymbolConfiguration(cfg)
            iconView.contentTintColor = accent
        }
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconBg.addSubview(iconView)

        // Top-right circular countdown close button + optional duration pill
        let ring = makeCountdownRing(accent: accent, size: 28)
        root.addSubview(ring)

        let rightStack = NSStackView()
        rightStack.orientation = .horizontal
        rightStack.spacing = 7
        rightStack.alignment = .centerY
        rightStack.translatesAutoresizingMaskIntoConstraints = false
        if !durationText.isEmpty {
            rightStack.addArrangedSubview(
                makeBadge(
                    text: durationText,
                    bg: NSColor.labelColor.withAlphaComponent(0.10),
                    fg: .secondaryLabelColor
                )
            )
        } else if isSticky {
            rightStack.addArrangedSubview(
                makeBadge(text: profile.key == "ego-lite" ? "需接管" : "常驻", bg: accent.withAlphaComponent(0.18), fg: accent)
            )
        }
        rightStack.addArrangedSubview(ring)
        root.addSubview(rightStack)

        // Title & branded meta row
        let titleField = NSTextField(labelWithString: titleText)
        titleField.font = NSFont.systemFont(ofSize: 14.5, weight: .bold)
        titleField.textColor = .labelColor
        titleField.lineBreakMode = .byTruncatingTail
        titleField.translatesAutoresizingMaskIntoConstraints = false

        let brandBadge = makeBadge(
            text: profile.badgeText,
            bg: profile.brandColor.withAlphaComponent(0.20),
            fg: profile.brandColor,
            corner: 6
        )
        brandBadge.setContentHuggingPriority(.required, for: .horizontal)
        brandBadge.setContentCompressionResistancePriority(.required, for: .horizontal)

        let metaText = isSticky && !durationText.isEmpty ? "\(projectText) · 常驻" : projectText
        let metaField = NSTextField(labelWithString: metaText)
        metaField.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        metaField.textColor = .secondaryLabelColor
        metaField.lineBreakMode = .byTruncatingTail
        metaField.translatesAutoresizingMaskIntoConstraints = false

        let metaRow = NSStackView(views: [brandBadge, metaField])
        metaRow.orientation = .horizontal
        metaRow.spacing = 6
        metaRow.alignment = .centerY
        metaRow.translatesAutoresizingMaskIntoConstraints = false

        let headCol = NSStackView(views: [titleField, metaRow])
        headCol.orientation = .vertical
        headCol.spacing = 3
        headCol.alignment = .leading
        headCol.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(headCol)

        // Airy 3-line summary
        let bodyField = NSTextField(wrappingLabelWithString: bodyText)
        bodyField.font = NSFont.systemFont(ofSize: 12.6, weight: .regular)
        bodyField.textColor = NSColor.labelColor.withAlphaComponent(0.86)
        bodyField.maximumNumberOfLines = 3
        bodyField.lineBreakMode = .byTruncatingTail
        bodyField.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(bodyField)

        // Bottom pill action row (left ghost mute, right gradient focus)
        let actions = NSStackView()
        actions.orientation = .horizontal
        actions.spacing = 8
        actions.alignment = .centerY
        actions.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(actions)

        if showMute {
            actions.addArrangedSubview(
                makeActionButton(
                    title: "静音 30m",
                    bg: NSColor.labelColor.withAlphaComponent(0.08),
                    fg: .labelColor,
                    border: NSColor.labelColor.withAlphaComponent(0.16),
                    action: #selector(handleMuteTap),
                    height: 30,
                    corner: 15
                )
            )
        }

        let spacer = NSView()
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        actions.addArrangedSubview(spacer)

        if showFocus {
            let appLabel = payload.focusAppName ?? "原窗口"
            actions.addArrangedSubview(
                makeActionButton(
                    title: "切回 \(appLabel) ↗",
                    bg: accent,
                    gradientBottom: accentBottom,
                    fg: .white,
                    topHighlight: true,
                    action: #selector(handleFocusTap),
                    height: 30,
                    corner: 15
                )
            )
        } else {
            actions.addArrangedSubview(
                makeActionButton(
                    title: "知道了",
                    bg: NSColor.labelColor.withAlphaComponent(0.10),
                    fg: .labelColor,
                    action: #selector(handleDismissTap),
                    height: 30,
                    corner: 15
                )
            )
        }

        NSLayoutConstraint.activate([
            iconBg.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            iconBg.topAnchor.constraint(equalTo: root.topAnchor, constant: 15),
            iconBg.widthAnchor.constraint(equalToConstant: 36),
            iconBg.heightAnchor.constraint(equalToConstant: 36),

            iconView.centerXAnchor.constraint(equalTo: iconBg.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            rightStack.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -14),
            rightStack.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            headCol.leadingAnchor.constraint(equalTo: iconBg.trailingAnchor, constant: 11),
            headCol.trailingAnchor.constraint(lessThanOrEqualTo: rightStack.leadingAnchor, constant: -8),
            headCol.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            bodyField.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            bodyField.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),
            bodyField.topAnchor.constraint(equalTo: iconBg.bottomAnchor, constant: 11),

            actions.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            actions.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),
            actions.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -14),
        ])
    }

    // MARK: - Modal (Centered Strong Alert with top-right circular countdown)
    private func buildModalLayout(
        in root: NSView,
        profile: AgentVisualProfile,
        accent: NSColor,
        accentBottom: NSColor,
        kind: String,
        agentText: String,
        projectText: String,
        durationText: String,
        titleText: String,
        bodyText: String,
        showFocus: Bool,
        showMute: Bool
    ) {
        let glow = AmbientGlowView(frame: root.bounds)
        glow.glowColor = accent
        glow.autoresizingMask = [.width, .height]
        root.addSubview(glow)

        let iconBg = NSView()
        iconBg.wantsLayer = true
        iconBg.layer?.backgroundColor = accent.withAlphaComponent(0.16).cgColor
        iconBg.layer?.cornerRadius = profile.iconRadius + 4
        iconBg.layer?.borderWidth = 1.0
        iconBg.layer?.borderColor = accent.withAlphaComponent(0.32).cgColor
        iconBg.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(iconBg)

        let iconView = NSImageView()
        if let sym = NSImage(systemSymbolName: profile.modalSymbol, accessibilityDescription: nil) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 21, weight: .bold)
            iconView.image = sym.withSymbolConfiguration(cfg)
            iconView.contentTintColor = accent
        }
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconBg.addSubview(iconView)

        let badge = makeBadge(text: profile.badgeText, bg: profile.brandColor.withAlphaComponent(0.20), fg: profile.brandColor, corner: 6)
        let proj = NSTextField(labelWithString: projectText)
        proj.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        proj.textColor = .secondaryLabelColor
        proj.translatesAutoresizingMaskIntoConstraints = false

        let metaRow = NSStackView(views: [badge, proj])
        metaRow.orientation = .horizontal
        metaRow.spacing = 8
        metaRow.alignment = .centerY
        metaRow.translatesAutoresizingMaskIntoConstraints = false
        if !durationText.isEmpty {
            metaRow.addArrangedSubview(
                makeBadge(text: durationText, bg: NSColor.labelColor.withAlphaComponent(0.08), fg: .secondaryLabelColor)
            )
        }
        if isSticky {
            metaRow.addArrangedSubview(
                makeBadge(text: "等待确认", bg: accent.withAlphaComponent(0.16), fg: accent)
            )
        }

        let titleField = NSTextField(labelWithString: titleText)
        titleField.font = NSFont.systemFont(ofSize: 17.5, weight: .bold)
        titleField.textColor = .labelColor
        titleField.lineBreakMode = .byTruncatingTail
        titleField.translatesAutoresizingMaskIntoConstraints = false

        let ring = makeCountdownRing(accent: accent, size: 30)
        root.addSubview(metaRow)
        root.addSubview(titleField)
        root.addSubview(ring)

        let summaryBox = NSView()
        summaryBox.wantsLayer = true
        summaryBox.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.055).cgColor
        summaryBox.layer?.cornerRadius = 12
        summaryBox.layer?.borderWidth = 0.8
        summaryBox.layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
        summaryBox.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(summaryBox)

        let bodyField = NSTextField(wrappingLabelWithString: bodyText)
        bodyField.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        bodyField.textColor = NSColor.labelColor.withAlphaComponent(0.88)
        bodyField.maximumNumberOfLines = 4
        bodyField.lineBreakMode = .byTruncatingTail
        bodyField.translatesAutoresizingMaskIntoConstraints = false
        summaryBox.addSubview(bodyField)

        let actions = NSStackView()
        actions.orientation = .horizontal
        actions.spacing = 10
        actions.alignment = .centerY
        actions.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(actions)

        if showFocus {
            let appLabel = payload.focusAppName ?? "原窗口"
            actions.addArrangedSubview(
                makeActionButton(
                    title: "切回 \(appLabel) ↩",
                    bg: accent,
                    gradientBottom: accentBottom,
                    fg: .white,
                    topHighlight: true,
                    action: #selector(handleFocusTap),
                    height: 34,
                    corner: 17
                )
            )
        }
        if showMute {
            actions.addArrangedSubview(
                makeActionButton(
                    title: "静音 30 分钟",
                    bg: NSColor.labelColor.withAlphaComponent(0.08),
                    fg: .labelColor,
                    border: NSColor.labelColor.withAlphaComponent(0.14),
                    action: #selector(handleMuteTap),
                    height: 34,
                    corner: 17
                )
            )
        }
        let spacer = NSView()
        spacer.translatesAutoresizingMaskIntoConstraints = false
        actions.addArrangedSubview(spacer)

        actions.addArrangedSubview(
            makeActionButton(
                title: "知道了 Esc",
                bg: NSColor.labelColor.withAlphaComponent(0.08),
                fg: .labelColor,
                border: NSColor.labelColor.withAlphaComponent(0.14),
                action: #selector(handleDismissTap),
                height: 34,
                corner: 17
            )
        )

        NSLayoutConstraint.activate([
            iconBg.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
            iconBg.topAnchor.constraint(equalTo: root.topAnchor, constant: 18),
            iconBg.widthAnchor.constraint(equalToConstant: 40),
            iconBg.heightAnchor.constraint(equalToConstant: 40),

            iconView.centerXAnchor.constraint(equalTo: iconBg.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            ring.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),
            ring.topAnchor.constraint(equalTo: root.topAnchor, constant: 18),

            metaRow.leadingAnchor.constraint(equalTo: iconBg.trailingAnchor, constant: 12),
            metaRow.trailingAnchor.constraint(lessThanOrEqualTo: ring.leadingAnchor, constant: -8),
            metaRow.topAnchor.constraint(equalTo: root.topAnchor, constant: 17),

            titleField.leadingAnchor.constraint(equalTo: iconBg.trailingAnchor, constant: 12),
            titleField.trailingAnchor.constraint(equalTo: ring.leadingAnchor, constant: -8),
            titleField.topAnchor.constraint(equalTo: metaRow.bottomAnchor, constant: 3),

            summaryBox.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
            summaryBox.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -20),
            summaryBox.topAnchor.constraint(equalTo: iconBg.bottomAnchor, constant: 14),
            summaryBox.bottomAnchor.constraint(equalTo: actions.topAnchor, constant: -14),

            bodyField.leadingAnchor.constraint(equalTo: summaryBox.leadingAnchor, constant: 12),
            bodyField.trailingAnchor.constraint(equalTo: summaryBox.trailingAnchor, constant: -12),
            bodyField.topAnchor.constraint(equalTo: summaryBox.topAnchor, constant: 10),
            bodyField.bottomAnchor.constraint(lessThanOrEqualTo: summaryBox.bottomAnchor, constant: -10),

            actions.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
            actions.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -20),
            actions.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -16),
        ])
    }

    // MARK: - Banner (Top Dynamic Capsule with circular countdown)
    private func buildBannerLayout(
        in root: NSView,
        profile: AgentVisualProfile,
        accent: NSColor,
        accentBottom: NSColor,
        kind: String,
        agentText: String,
        projectText: String,
        durationText: String,
        titleText: String,
        bodyText: String,
        showFocus: Bool
    ) {
        let iconBg = NSView()
        iconBg.wantsLayer = true
        iconBg.layer?.backgroundColor = accent.cgColor
        iconBg.layer?.cornerRadius = profile.iconRadius
        iconBg.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(iconBg)

        let iconView = NSImageView()
        if let sym = NSImage(systemSymbolName: profile.symbol, accessibilityDescription: nil) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .bold)
            iconView.image = sym.withSymbolConfiguration(cfg)
            iconView.contentTintColor = .white
        }
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconBg.addSubview(iconView)

        let brandBadge = makeBadge(
            text: profile.badgeText,
            bg: profile.brandColor.withAlphaComponent(0.20),
            fg: profile.brandColor,
            corner: 6
        )
        brandBadge.setContentHuggingPriority(.required, for: .horizontal)
        brandBadge.setContentCompressionResistancePriority(.required, for: .horizontal)

        let subtitlePrefix = durationText.isEmpty ? projectText : "\(projectText) · \(durationText)"
        let titleField = NSTextField(labelWithString: "\(titleText)  ·  \(subtitlePrefix)")
        titleField.font = NSFont.systemFont(ofSize: 13, weight: .bold)
        titleField.textColor = .labelColor
        titleField.lineBreakMode = .byTruncatingTail
        titleField.translatesAutoresizingMaskIntoConstraints = false

        let topRow = NSStackView(views: [brandBadge, titleField])
        topRow.orientation = .horizontal
        topRow.spacing = 6
        topRow.alignment = .centerY
        topRow.translatesAutoresizingMaskIntoConstraints = false

        let bodyField = NSTextField(labelWithString: bodyText)
        bodyField.font = NSFont.systemFont(ofSize: 11.8, weight: .regular)
        bodyField.textColor = .secondaryLabelColor
        bodyField.lineBreakMode = .byTruncatingTail
        bodyField.translatesAutoresizingMaskIntoConstraints = false

        let textCol = NSStackView(views: [topRow, bodyField])
        textCol.orientation = .vertical
        textCol.spacing = 2
        textCol.alignment = .leading
        textCol.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(textCol)

        let ring = makeCountdownRing(accent: accent, size: 28)
        root.addSubview(ring)

        var rightAnchorTarget = ring.leadingAnchor
        if showFocus {
            let focusBtn = makeActionButton(
                title: "切回 ↗",
                bg: accent,
                gradientBottom: accentBottom,
                fg: .white,
                topHighlight: true,
                action: #selector(handleFocusTap),
                height: 28,
                corner: 14
            )
            root.addSubview(focusBtn)
            NSLayoutConstraint.activate([
                focusBtn.centerYAnchor.constraint(equalTo: root.centerYAnchor),
                focusBtn.trailingAnchor.constraint(equalTo: ring.leadingAnchor, constant: -8),
            ])
            rightAnchorTarget = focusBtn.leadingAnchor
        }

        NSLayoutConstraint.activate([
            iconBg.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 14),
            iconBg.centerYAnchor.constraint(equalTo: root.centerYAnchor),
            iconBg.widthAnchor.constraint(equalToConstant: 32),
            iconBg.heightAnchor.constraint(equalToConstant: 32),

            iconView.centerXAnchor.constraint(equalTo: iconBg.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: iconBg.centerYAnchor),

            ring.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -13),
            ring.centerYAnchor.constraint(equalTo: root.centerYAnchor),

            textCol.leadingAnchor.constraint(equalTo: iconBg.trailingAnchor, constant: 11),
            textCol.trailingAnchor.constraint(equalTo: rightAnchorTarget, constant: -10),
            textCol.centerYAnchor.constraint(equalTo: root.centerYAnchor),
        ])
    }

    private func startCountdown() {
        let interval = 0.04
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                if self.isHovered { return }
                self.remaining -= interval
                let ratio = max(0.0, min(1.0, self.remaining / self.totalDuration))
                self.countdownRing?.progress = CGFloat(ratio)
                if self.remaining <= 0 {
                    self.dismiss()
                }
            }
        }
    }

    @objc private func handleDismissTap() {
        dismiss()
    }

    @objc private func handleMuteTap() {
        if let cliPath = payload.cliPath, !cliPath.isEmpty {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: payload.nodePath ?? "/usr/bin/env")
            if payload.nodePath != nil {
                proc.arguments = [cliPath, "dnd", "--minutes", "30"]
            } else {
                proc.arguments = ["node", cliPath, "dnd", "--minutes", "30"]
            }
            try? proc.run()
        }
        dismiss()
    }

    @objc private func handleFocusTap() {
        focusTargetApp()
        dismiss()
    }

    private func focusTargetApp() {
        let bundleId = payload.focusBundleId ?? ""
        let appName = payload.focusAppName ?? ""
        let hint = payload.focusWindowHint ?? ""
        let ternPane = payload.focusTernPane ?? ""
        let ternWindow = payload.focusTernWindow ?? ""
        let egoTargetId = payload.focusEgoTargetId ?? ""
        let egoCdpPort = payload.focusEgoCdpPort ?? 9333

        // 1. Primary activation via LaunchServices (`open -b` / `open -a`), which reliably
        //    brings the target app to the foreground across Spaces even from a non-activating accessory panel on macOS 14+.
        if !bundleId.isEmpty {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-b", bundleId]
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            try? proc.run()
            proc.waitUntilExit()
        } else if !appName.isEmpty {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-a", appName]
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            try? proc.run()
            proc.waitUntilExit()
        }

        // 2. Fallback / reinforcement via NSWorkspace & NSRunningApplication
        if !bundleId.isEmpty {
            if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.activates = true
                NSWorkspace.shared.openApplication(at: appURL, configuration: cfg, completionHandler: nil)
            }
            if let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
                _ = app.activate(options: .activateAllWindows)
            }
        } else if !appName.isEmpty {
            let apps = NSWorkspace.shared.runningApplications.filter {
                $0.localizedName?.caseInsensitiveCompare(appName) == .orderedSame
            }
            if let app = apps.first {
                _ = app.activate(options: .activateAllWindows)
            }
        }

        // 2b. Tern 精准切换至对应窗格/标签页
        if !ternPane.isEmpty {
            let fm = FileManager.default
            let candidates = [
                fm.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/tern").path,
                "/Applications/Tern.app/Contents/MacOS/tern",
                "/opt/homebrew/bin/tern",
                "/usr/local/bin/tern",
            ]
            if let ternBin = candidates.first(where: { fm.fileExists(atPath: $0) }) {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: ternBin)
                var args = ["focus", ternPane]
                if !ternWindow.isEmpty {
                    args.append(contentsOf: ["--window", ternWindow])
                }
                proc.arguments = args
                proc.standardOutput = Pipe()
                proc.standardError = Pipe()
                try? proc.run()
            }
        }

        // 2c. ego lite 通过本地 CDP 激活对应标签页
        if !egoTargetId.isEmpty {
            let encoded = egoTargetId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? egoTargetId
            let urlStr = "http://127.0.0.1:\(egoCdpPort)/json/activate/\(encoded)"
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
            proc.arguments = ["-fsS", "--max-time", "1", urlStr]
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            try? proc.run()
        }

        // 3. Best-effort raise of the specific workspace window matching windowHint
        if !hint.isEmpty && !appName.isEmpty && ternPane.isEmpty {
            let safeApp = appName.replacingOccurrences(of: "\"", with: "\\\"")
            let safeHint = hint.replacingOccurrences(of: "\"", with: "\\\"")
            let script = """
            tell application "System Events"
                if exists process "\(safeApp)" then
                    tell process "\(safeApp)"
                        set frontmost to true
                        repeat with w in windows
                            try
                                if (name of w) contains "\(safeHint)" then
                                    perform action "AXRaise" of w
                                    exit repeat
                                end if
                            end try
                        end repeat
                    end tell
                end if
            end tell
            """
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            proc.arguments = ["-e", script]
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            try? proc.run()
        }
    }

    private func dismiss() {
        if isDismissing { return }
        isDismissing = true
        timer?.invalidate()
        timer = nil

        guard let panel else {
            slotManager.release()
            NSApp.terminate(nil)
            return
        }

        let currentFrame = panel.frame
        var exitFrame = currentFrame
        let exitAlpha: CGFloat
        if slideExitMode == "right" {
            exitFrame.origin.x = activeScreenFrame.maxX + 18
            exitAlpha = 0.85
        } else if slideExitMode == "top" {
            exitFrame.origin.y = activeScreenFrame.maxY + 12
            exitAlpha = 0.85
        } else {
            exitFrame.origin.y -= 12
            exitAlpha = 0.0
        }

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = slideExitMode == "center" ? 0.20 : 0.26
            ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.40, 0.0, 0.85, 0.20)
            panel.animator().setFrame(exitFrame, display: true)
            panel.animator().alphaValue = exitAlpha
        }, completionHandler: { [weak self] in
            Task { @MainActor in
                self?.slotManager.release()
                NSApp.terminate(nil)
            }
        })
    }
}

func parsePayloadFromArgs() -> PopupPayload? {
    let args = CommandLine.arguments
    var filePath: String?
    var inlineJson: String?
    var cleanup = false

    var i = 1
    while i < args.count {
        let a = args[i]
        if a == "--payload", i + 1 < args.count {
            filePath = args[i + 1]
            i += 2
        } else if a == "--json", i + 1 < args.count {
            inlineJson = args[i + 1]
            i += 2
        } else if a == "--cleanup" {
            cleanup = true
            i += 1
        } else {
            i += 1
        }
    }

    var rawData: Data?
    if let p = filePath {
        rawData = try? Data(contentsOf: URL(fileURLWithPath: p))
        if cleanup {
            try? FileManager.default.removeItem(atPath: p)
        }
    } else if let j = inlineJson {
        rawData = Data(j.utf8)
    }

    guard let data = rawData else { return nil }
    return try? JSONDecoder().decode(PopupPayload.self, from: data)
}

guard let payload = parsePayloadFromArgs() else {
    fputs("Usage: NoticesPopup --payload <file.json> [--cleanup] | --json '<json>'\n", stderr)
    exit(2)
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = PopupAppDelegate(payload: payload)
    app.delegate = delegate
    app.run()
}
