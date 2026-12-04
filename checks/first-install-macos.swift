import Foundation
import XCTest

private struct DesktopRun: Decodable {
    let bundle: URL
    let channel: URL
    let environment: [String: String]
}

final class MagpieDesktopUITests: XCTestCase {
    private var observation = ""

    private func fail(_ message: String) -> NSError {
        NSError(domain: "MagpieDesktopUITests", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func waitFor(_ description: String, seconds: TimeInterval = 90, _ ready: () -> Bool) throws {
        let deadline = Date().addingTimeInterval(seconds)
        while !ready() {
            if Date() >= deadline {
                throw fail("Timed out waiting for " + description)
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    private func button(_ name: String, in app: XCUIApplication) -> XCUIElement {
        let matches = NSPredicate(format: "label == %@ OR title == %@ OR identifier == %@", name, name, name)
        return app.buttons.matching(matches).firstMatch
    }

    private func text(_ phrase: String, in app: XCUIApplication) throws {
        let visibleText = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@ OR title CONTAINS %@",
            phrase, phrase, phrase)
        let element = app.descendants(matching: .any).matching(visibleText).firstMatch
        try waitFor(phrase) { element.exists }
        observation = [element.label, element.value as? String ?? "", element.title]
            .first(where: { $0.contains(phrase) }) ?? phrase
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ stage: String, _ run: DesktopRun) async throws {
        let screenshot = XCUIScreen.main.screenshot()
        let tree = app.debugDescription
        XCTContext.runActivity(named: stage) { activity in
            let image = XCTAttachment(screenshot: screenshot)
            image.name = stage
            image.lifetime = .keepAlways
            activity.add(image)
        }
        let destination = run.channel.appendingPathComponent("observation").appendingPathComponent(stage)
        var request = URLRequest(url: destination, timeoutInterval: 12)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["tree": tree, "observation": observation,
            "screenshot": screenshot.pngRepresentation.base64EncodedString()])
        let (_, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else {
            throw fail("The fixture could not record desktop stage " + stage)
        }
    }

    private func synchronize(_ phase: String, _ run: DesktopRun) async throws {
        let command = run.channel.appendingPathComponent("command").appendingPathComponent(phase)
        let deadline = Date().addingTimeInterval(150)
        while Date() < deadline {
            let (_, response) = try await URLSession.shared.data(from: command)
            let status = (response as? HTTPURLResponse)?.statusCode
            if status == 200 {
                return
            }
            guard status == 202 else {
                throw fail("The fixture could not read desktop command " + phase)
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        throw fail("Timed out waiting for Codex verifier " + phase)
    }

    @MainActor
    func testClickCompressionAndDirect() async throws {
        continueAfterFailure = false
        guard let settings = Bundle(for: Self.self).url(forResource: "desktop-run", withExtension: "json") else {
            throw fail("Missing desktop-run.json in the XCTest bundle")
        }
        let run = try JSONDecoder().decode(DesktopRun.self, from: Data(contentsOf: settings))
        let app = XCUIApplication(url: run.bundle)
        app.launchArguments = ["app"]
        app.launchEnvironment = run.environment
        app.launch()
        app.activate()
        defer { app.terminate() }
        do {
            try await exercise(app, run)
        } catch {
            if app.state != .notRunning {
                try? await capture(app, "native-failure", run)
            }
            throw error
        }
    }

    @MainActor
    private func exercise(_ app: XCUIApplication, _ run: DesktopRun) async throws {
        try waitFor("official Magpie window") { app.windows.firstMatch.exists }
        try await capture(app, "00-official-window", run)
        let window = app.windows.firstMatch
        let fullscreen = window.buttons["_XCUI:FullScreenWindow"]
        if window.frame.width < 820 && fullscreen.exists && fullscreen.isHittable {
            let initialWidth = window.frame.width
            fullscreen.click()
            try waitFor("expanded desktop window", seconds: 12) { window.frame.width > initialWidth }
        }
        let menu = button("Codex 上下文压缩", in: app)
        let sidebarNames = ["Show sidebar", "显示侧边栏", "顯示側邊欄"]
        let sidebar = app.checkBoxes.matching(NSPredicate(format: "label IN %@ OR title IN %@",
            sidebarNames, sidebarNames)).firstMatch
        let navigation = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ OR title == %@", "Main navigation", "Main navigation")).firstMatch
        var openedSidebar = false
        try waitFor("official Magpie plugin sidebar button") {
            for title in ["Close", "关闭", "關閉"] {
                let close = app.webViews.buttons.matching(NSPredicate(
                    format: "label == %@ OR title == %@ OR identifier == %@", title, title, title)).firstMatch
                if close.exists && close.isHittable {
                    close.click()
                    return false
                }
            }
            if menu.exists && menu.isEnabled && menu.isHittable {
                return true
            }
            if !openedSidebar && sidebar.exists && sidebar.isHittable {
                app.typeKey("s", modifierFlags: [.control, .command])
                openedSidebar = true
                return false
            }
            if navigation.exists && menu.exists && menu.frame.midX > navigation.frame.maxX {
                let center = navigation.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                center.scroll(byDeltaX: -240, deltaY: 0)
            }
            return false
        }
        try await capture(app, "00-official-menu", run)
        menu.click()
        let enable = button("启用上下文压缩", in: app)
        try text("可启用上下文压缩", in: app)
        try waitFor("enabled compression control") { enable.exists && enable.isEnabled }
        try await capture(app, "01-before-enable", run)

        try await synchronize("enable", run)
        enable.click()
        try text("上下文压缩已启用", in: app)
        try text("正在等待第一个模型请求", in: app)
        try await capture(app, "02-enabled-awaiting-request", run)

        try await synchronize("compression", run)
        try text("已收到经过上下文压缩服务转发的模型请求", in: app)
        try await capture(app, "03-compressed-request-forwarded", run)

        try await synchronize("direct", run)
        let direct = button("切到 Magpie 直连", in: app)
        try waitFor("direct route control") { direct.exists && direct.isEnabled }
        direct.click()
        try text("已切到 Magpie 直连", in: app)
        try await capture(app, "native-direct-selected", run)

        try await synchronize("completed", run)
        try text("已收到直连 Magpie 的模型请求", in: app)
        try await capture(app, "04-direct-request-forwarded", run)
    }
}
