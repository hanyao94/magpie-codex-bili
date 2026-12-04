import AppKit
import WebKit

func log(_ message: String) {
    FileHandle.standardOutput.write(Data((message + "\n").utf8))
}

final class PluginAssets: NSObject, WKURLSchemeHandler {
    let pageDirectory: URL
    let prefix: String
    let launcher: String
    let bridge: Data
    let contentTypes = [
        "panel.html": "text/html",
        "native-page.js": "text/javascript",
        "app.js": "text/javascript",
        "metrics.js": "text/javascript",
        "style.css": "text/css",
        "_magpie/bridge.js": "text/javascript",
        ".runtime/panel-state.js": "text/javascript"
    ]

    init(pageDirectory: URL, launcher: String, bridge: Data) {
        self.pageDirectory = pageDirectory
        self.launcher = launcher
        self.bridge = bridge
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
            <script src="/_probe/host.js"></script>
            <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow=""
                src="\(launcher)" style="width:100%;height:95vh;border:0"></iframe>
            """.utf8)
            headers["Content-Type"] = "text/html; charset=utf-8"
        } else if url.path == "/_probe/host.js" {
            headers["Content-Type"] = "text/javascript; charset=utf-8"
            data = bridge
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
                data = bridge
            } else {
                guard contentTypes[file] != nil,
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
    var panelFrame: WKFrameInfo?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if !message.frameInfo.isMainFrame {
            panelFrame = message.frameInfo
        }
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

final class OptionsBridge: NSObject, WKScriptMessageHandlerWithReply {
    let endpoint: URL

    init(endpoint: URL) {
        self.endpoint = endpoint
    }

    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame,
              let info = message.body as? [String: Any],
              let method = info["method"] as? String,
              ["options.get", "options.set"].contains(method) else {
            replyHandler(nil, "Unsupported fixture call")
            return
        }
        var request = URLRequest(url: endpoint)
        if method == "options.set" {
            guard let value = info["value"] as? [String: Any],
                  let data = try? JSONSerialization.data(withJSONObject: value) else {
                replyHandler(nil, "Malformed options")
                return
            }
            request.httpMethod = "POST"
            request.httpBody = data
        }
        URLSession.shared.dataTask(with: request) { data, response, _ in
            DispatchQueue.main.async {
                guard (response as? HTTPURLResponse)?.statusCode == 200, let data = data,
                      let value = try? JSONSerialization.jsonObject(with: data) else {
                    replyHandler(nil, "Fixture host rejected options")
                    return
                }
                replyHandler(value, nil)
            }
        }.resume()
    }
}

let arguments = CommandLine.arguments
guard arguments.count == 6, let optionsURL = URL(string: arguments[5]), optionsURL.host == "127.0.0.1",
      optionsURL.scheme == "http", optionsURL.port != nil, optionsURL.path == "/_probe/options" else {
    fatalError("usage: wkwebview-probe page-directory entry-url observer-script bridge-file loopback-options-url")
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let fixtureBridge = try Data(contentsOf: URL(fileURLWithPath: arguments[4]))
let assets = PluginAssets(pageDirectory: URL(fileURLWithPath: arguments[1]), launcher: arguments[2], bridge: fixtureBridge)
configuration.setURLSchemeHandler(assets, forURLScheme: "wails")
let probe = Probe()
configuration.userContentController.add(probe, name: "routeProbe")
let options = OptionsBridge(endpoint: optionsURL)
configuration.userContentController.addScriptMessageHandler(options, contentWorld: .page, name: "probeOptions")
let observer = try String(contentsOfFile: arguments[3], encoding: .utf8)
configuration.userContentController.addUserScript(
    WKUserScript(source: observer, injectionTime: .atDocumentStart, forMainFrameOnly: false)
)

let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 900, height: 750), configuration: configuration)
webView.navigationDelegate = probe
DispatchQueue.global(qos: .userInitiated).async {
    let controls = ["refresh", "connect", "disconnect", "threshold-save"]
    while let id = readLine() {
        guard controls.contains(id) else {
            continue
        }
        DispatchQueue.main.async {
            guard let frame = probe.panelFrame else {
                return
            }
            webView.evaluateJavaScript("document.getElementById('\(id)').click()", in: frame, in: .page) { result in
                if case .failure(let error) = result {
                    log("native control error \(error)")
                }
            }
        }
    }
}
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
