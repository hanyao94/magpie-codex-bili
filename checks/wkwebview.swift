import AppKit
import WebKit

func log(_ message: String) {
    FileHandle.standardOutput.write(Data((message + "\n").utf8))
}

final class PluginAssets: NSObject, WKURLSchemeHandler {
    let pageDirectory: URL
    let prefix: String
    let launcher: String
    let contentTypes = [
        "index.html": "text/html",
        "boot.js": "text/javascript",
        "launch-url.js": "text/javascript",
        "_magpie/bridge.js": "text/javascript"
    ]

    init(pageDirectory: URL, launcher: String) {
        self.pageDirectory = pageDirectory
        self.launcher = launcher
        self.prefix = URL(string: launcher)!.deletingLastPathComponent().path + "/"
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let url = task.request.url!
        log("native asset \(url.absoluteString)")
        var headers = ["Cache-Control": "no-store"]
        let data: Data
        if url.path == "/" {
            data = Data("""
            <!doctype html><meta charset="utf-8">
            <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow=""
                src="\(launcher)" style="width:100%;height:95vh;border:0"></iframe>
            """.utf8)
            headers["Content-Type"] = "text/html; charset=utf-8"
        } else if url.path.hasPrefix(prefix) {
            let file = String(url.path.dropFirst(prefix.count))
            let source = "wails://localhost" + prefix
            headers["Content-Security-Policy"] = [
                "sandbox allow-scripts",
                "default-src 'none'",
                "script-src \(source)",
                "style-src \(source) 'unsafe-inline'",
                "img-src \(source) data:",
                "font-src \(source)",
                "media-src \(source)",
                "connect-src 'none'",
                "frame-src 'none'",
                "worker-src 'none'",
                "object-src 'none'",
                "form-action 'none'",
                "base-uri 'none'",
                "frame-ancestors 'self'"
            ].joined(separator: "; ")

            if file == "_magpie/bridge.js" {
                data = Data("window.magpie = { ready: Promise.resolve() };".utf8)
            } else {
                let startup = file.range(of: #"^\.runtime/startup-[0-9]+\.js$"#, options: .regularExpression) != nil
                guard (startup || contentTypes[file] != nil),
                      let bytes = try? Data(contentsOf: pageDirectory.appendingPathComponent(file)) else {
                    send(task, url, status: 404, headers: ["Content-Type": "text/plain"], data: Data())
                    return
                }

                data = bytes
            }

            headers["Content-Type"] = (contentTypes[file] ?? "text/javascript") + "; charset=utf-8"
        } else {
            send(task, url, status: 404, headers: ["Content-Type": "text/plain"], data: Data())
            return
        }

        send(task, url, status: 200, headers: headers, data: data)
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    private func send(_ task: WKURLSchemeTask, _ url: URL, status: Int, headers: [String: String], data: Data) {
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }
}

final class Probe: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if let json = try? JSONSerialization.data(withJSONObject: message.body),
           let line = String(data: json, encoding: .utf8) {
            log("route-probe:" + line)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let main = action.targetFrame?.isMainFrame ?? false
        log("native navigation main=\(main) \(action.request.url?.absoluteString ?? "")")
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        log("native navigation error \(error)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        log("native provisional navigation error \(error)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        log("native web content process terminated")
    }
}

let arguments = CommandLine.arguments
guard arguments.count == 4 else {
    fatalError("usage: wkwebview-probe page-directory launch-url observer-script")
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let assets = PluginAssets(pageDirectory: URL(fileURLWithPath: arguments[1]), launcher: arguments[2])
configuration.setURLSchemeHandler(assets, forURLScheme: "wails")
let probe = Probe()
configuration.userContentController.add(probe, name: "routeProbe")
let observer = try String(contentsOfFile: arguments[3], encoding: .utf8)
configuration.userContentController.addUserScript(
    WKUserScript(source: observer, injectionTime: .atDocumentStart, forMainFrameOnly: false)
)

let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 900, height: 750), configuration: configuration)
webView.navigationDelegate = probe
let window = NSWindow(
    contentRect: webView.frame,
    styleMask: [.titled, .closable],
    backing: .buffered,
    defer: false
)
window.contentView = webView
window.orderFrontRegardless()
webView.load(URLRequest(url: URL(string: "wails://localhost/")!))
app.run()
