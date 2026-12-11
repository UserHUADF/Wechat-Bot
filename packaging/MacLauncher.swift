import AppKit
import WebKit
import Darwin

@MainActor
final class CompanionApplication: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var backend: Process?
    private var backendURL: URL?
    private var standardOutput: Pipe?
    private var standardError: Pipe?
    private var outputBuffer = Data()
    private var lastError = ""
    private var quitPending = false
    private let demo = ProcessInfo.processInfo.arguments.contains("--demo")

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        createWindow()
        showWindow()
        showStatus("正在启动微信陪聊…", loading: true)
        launchBackend()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let backend, backend.isRunning else { return .terminateNow }
        guard !quitPending else { return .terminateLater }
        quitPending = true
        backend.terminate()
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [weak self] in
            guard let backend = self?.backend, backend.isRunning else { return }
            kill(backend.processIdentifier, SIGKILL)
        }
        return .terminateLater
    }

    @objc private func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func reloadWindow() {
        guard let backendURL else { return }
        window.contentView = webView
        webView.load(URLRequest(url: backendURL))
    }

    private func installMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出微信陪聊", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSResponder.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "显示主窗口", action: #selector(showWindow), keyEquivalent: "0").target = self
        windowMenu.addItem(withTitle: "重新加载", action: #selector(reloadWindow), keyEquivalent: "r").target = self
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.mainMenu = main
        NSApp.windowsMenu = windowMenu
    }

    private func createWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 780),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        window.title = demo ? "微信陪聊 · 演示" : "微信陪聊"
        window.minSize = NSSize(width: 520, height: 500)
        window.isReleasedWhenClosed = false
        window.center()

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    private func showStatus(_ message: String, loading: Bool = false) {
        let body = NSView()
        let label = NSTextField(wrappingLabelWithString: message)
        label.alignment = .center
        let stack = NSStackView(views: [label])
        stack.orientation = .vertical
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        if loading {
            let progress = NSProgressIndicator()
            progress.style = .spinning
            progress.controlSize = .small
            progress.startAnimation(nil)
            stack.insertArrangedSubview(progress, at: 0)
        }
        body.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: body.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: body.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: body.widthAnchor, constant: -48),
            label.widthAnchor.constraint(lessThanOrEqualToConstant: 500),
        ])
        window.contentView = body
    }

    private func launchBackend() {
        guard let resources = Bundle.main.resourceURL else {
            showStatus("缺少运行文件。请重新解压应用安装包。")
            return
        }
        let source = resources.appendingPathComponent("companion", isDirectory: true)
        let runtime = resources.appendingPathComponent("runtime/node")
        let stdout = Pipe()
        let stderr = Pipe()
        standardOutput = stdout
        standardError = stderr
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async { self?.readOutput(data) }
        }
        stderr.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async {
                guard let self else { return }
                self.lastError = String((self.lastError + String(decoding: data, as: UTF8.self)).suffix(800))
            }
        }

        let child = Process()
        child.executableURL = runtime
        child.currentDirectoryURL = source
        child.arguments = [source.appendingPathComponent("server.mjs").path, "--port", demo ? "0" : "43721", "--no-open"]
        if demo { child.arguments?.append("--demo") }
        var environment = ProcessInfo.processInfo.environment
        environment["WECHAT_COMPANION_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        child.environment = environment
        child.standardOutput = stdout
        child.standardError = stderr
        child.terminationHandler = { [weak self] child in
            let status = child.terminationStatus
            DispatchQueue.main.async { self?.backendExited(status) }
        }
        do {
            backend = child
            try child.run()
        } catch {
            backend = nil
            showStatus("微信陪聊无法启动。请重新解压适用于此 Mac 的应用包。")
            return
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
            guard let self, backendURL == nil, backend?.isRunning == true else { return }
            showStatus("启动时间比预期长。可以按 Command–Q 退出，再重新打开。")
        }
    }

    private func readOutput(_ data: Data) {
        guard backendURL == nil else { return }
        outputBuffer.append(data)
        while let newline = outputBuffer.firstIndex(of: 0x0a) {
            let line = String(decoding: outputBuffer[..<newline], as: UTF8.self)
            outputBuffer.removeSubrange(...newline)
            guard line.hasPrefix("READY "), let url = URL(string: String(line.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)),
                  url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
                  url.user == nil, url.password == nil else { continue }
            backendURL = url
            window.contentView = webView
            webView.load(URLRequest(url: url))
            return
        }
        if outputBuffer.count > 8192 { outputBuffer.removeAll() }
    }

    private func backendExited(_ status: Int32) {
        backend = nil
        standardOutput?.fileHandleForReading.readabilityHandler = nil
        standardError?.fileHandleForReading.readabilityHandler = nil
        if quitPending {
            NSApp.reply(toApplicationShouldTerminate: true)
        } else if status == 0 && backendURL != nil {
            NSApp.terminate(nil)
        } else {
            let error = lastError.trimmingCharacters(in: .whitespacesAndNewlines)
            let message = error.isEmpty ? "微信陪聊已停止（状态码 \(status)）。" : error
            showStatus("\(message)\n\n请退出后重新打开。")
            showWindow()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "http", url.host == backendURL?.host, url.port == backendURL?.port,
           url.user == nil, url.password == nil {
            decisionHandler(.allow)
        } else {
            if action.navigationType == .linkActivated, url.scheme == "https" {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.navigationType == .linkActivated, let url = action.request.url, url.scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        showStatus("暂时无法加载陪聊窗口。请按 Command–R 重新加载，或退出后重启。")
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确认")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }
}

@main
struct Launcher {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let controller = CompanionApplication()
        app.delegate = controller
        app.setActivationPolicy(.regular)
        withExtendedLifetime(controller) { app.run() }
    }
}
