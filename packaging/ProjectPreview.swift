import AppKit
import WebKit

// No project files, user profile, script execution or remote resources in the preview.
final class Preview: NSObject, WKNavigationDelegate {
    private let page: WKWebView
    private var started = false

    override init() {
        let settings = WKWebViewConfiguration()
        settings.websiteDataStore = .nonPersistent()
        settings.defaultWebpagePreferences.allowsContentJavaScript = false
        page = WKWebView(frame: NSRect(x: 0, y: 0, width: 1024, height: 768), configuration: settings)
        super.init()
        page.navigationDelegate = self
    }

    func render(_ html: String) {
        let policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"
        let rules = #"[{"trigger":{"url-filter":"^https?:"},"action":{"type":"block"}},{"trigger":{"url-filter":"^file:"},"action":{"type":"block"}}]"#
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "OfflineProjectPreview", encodedContentRuleList: rules) { list, _ in
            guard let list else { exit(1) }
            self.page.configuration.userContentController.add(list)
            let prefix = "<!doctype html><meta charset=utf-8><meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\">"
            self.page.loadHTMLString(prefix + html, baseURL: nil)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = !started && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
        started = true
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.takeSnapshot(with: nil) { image, _ in
            guard let data = image?.tiffRepresentation,
                  let bitmap = NSBitmapImageRep(data: data),
                  let png = bitmap.representation(using: .png, properties: [:]) else { exit(1) }
            FileHandle.standardOutput.write(png)
            exit(0)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let renderer = Preview()
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let html = String(data: input, encoding: .utf8) else { exit(1) }
renderer.render(html)
DispatchQueue.main.asyncAfter(deadline: .now() + 10) { exit(1) }
app.run()
