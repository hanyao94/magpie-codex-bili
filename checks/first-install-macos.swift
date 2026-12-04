import Foundation
import XCTest

private struct DesktopRun: Decodable {
    let bundle: URL
    let channel: URL
    let evidence: URL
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

    private func capture(_ app: XCUIApplication, _ stage: String, _ run: DesktopRun) throws {
        try app.debugDescription.write(to: run.evidence.appendingPathComponent(stage + ".txt"), atomically: true,
            encoding: .utf8)
        try XCUIScreen.main.screenshot().pngRepresentation.write(to: run.evidence.appendingPathComponent(stage + ".png"))
        try Data(observation.utf8).write(to: run.channel.appendingPathComponent(stage + ".done"), options: .atomic)
    }

    private func synchronize(_ phase: String, _ run: DesktopRun) throws {
        let file = run.channel.appendingPathComponent(phase + ".go")
        try waitFor("Codex verifier " + phase, seconds: 150) {
            FileManager.default.fileExists(atPath: file.path)
        }
    }

    func testClickCompressionAndDirect() throws {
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
        var finished = false
        defer {
            if !finished && app.state != .notRunning {
                try? capture(app, "native-failure", run)
            }
            app.terminate()
        }

        try waitFor("official Magpie window") { app.windows.firstMatch.exists }
        try capture(app, "00-official-window", run)
        let menu = button("Codex 上下文压缩", in: app)
        try waitFor("official Magpie plugin sidebar button") {
            for title in ["Close", "关闭", "關閉"] {
                let close = app.webViews.buttons.matching(NSPredicate(
                    format: "label == %@ OR title == %@ OR identifier == %@", title, title, title)).firstMatch
                if close.exists && close.isHittable {
                    close.click()
                    break
                }
            }
            return menu.exists && menu.isEnabled
        }
        // WebKit can expose the sidebar button before it is scrolled into view.
        // XCTest scrolls when clicking. Waiting for isHittable first prevents that action.
        try capture(app, "00-official-menu", run)
        menu.click()
        let enable = button("启用上下文压缩", in: app)
        try text("可启用上下文压缩", in: app)
        try waitFor("enabled compression control") { enable.exists && enable.isEnabled }
        try capture(app, "01-before-enable", run)

        try synchronize("enable", run)
        enable.click()
        try text("上下文压缩已启用", in: app)
        try text("正在等待第一个模型请求", in: app)
        try capture(app, "02-enabled-awaiting-request", run)

        try synchronize("compression", run)
        try text("已收到经过上下文压缩服务转发的模型请求", in: app)
        try capture(app, "03-compressed-request-forwarded", run)

        try synchronize("direct", run)
        let direct = button("切到 Magpie 直连", in: app)
        try waitFor("direct route control") { direct.exists && direct.isEnabled }
        direct.click()
        try text("已切到 Magpie 直连", in: app)
        try capture(app, "native-direct-selected", run)

        try synchronize("completed", run)
        try text("已收到直连 Magpie 的模型请求", in: app)
        try capture(app, "04-direct-request-forwarded", run)
        finished = true
    }
}
