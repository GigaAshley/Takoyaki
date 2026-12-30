import UIKit
import WebKit

/// The Takoyaki web app, loaded live from the chosen instance. The shell adds
/// nothing to the page beyond what Safari's home-screen mode would give it, so
/// every deploy reaches the app without an app update.
final class WebViewController: UIViewController {
    private let serverURL: URL
    private let onChangeServer: () -> Void
    private var webView: WKWebView!
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]

    init(serverURL: URL, onChangeServer: @escaping () -> Void) {
        self.serverURL = serverURL
        self.onChangeServer = onChangeServer
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "Mobile/15E148 Safari/604.1 TakoyakiApp/\(Self.appVersion)"
        config.userContentController.addUserScript(WKUserScript(
            source: Self.standaloneScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.isInspectable = true
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        // The page lays itself out around the notch and home indicator with
        // env(safe-area-inset-*), as it does on the home screen.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        view = webView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        NSLog("[takoyaki-shell] load server=%@", serverURL.absoluteString)
        webView.load(URLRequest(url: serverURL))
    }

    private static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    /// The web app keys its iOS home-screen behaviour (reconnecting sockets
    /// after the app is backgrounded, saving files) off navigator.standalone,
    /// which WKWebView never sets. This shell behaves like the home-screen app.
    private static let standaloneScript = """
    Object.defineProperty(Navigator.prototype, "standalone", { get: () => true, configurable: true });
    """

    /// The instance itself and its subdomains (serve URLs, app origins) stay
    /// in the app; anything else opens in the user's browser.
    private func isInApp(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), let server = serverURL.host?.lowercased() else { return false }
        return host == server || host.hasSuffix("." + server)
    }

    private func openOutside(_ url: URL) {
        NSLog("[takoyaki-shell] open outside url=%@", url.absoluteString)
        UIApplication.shared.open(url)
    }

    private func showLoadError(_ error: Error) {
        let alert = UIAlertController(
            title: "Can't reach Takoyaki",
            message: "\(serverURL.host ?? serverURL.absoluteString): \(error.localizedDescription)",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Try again", style: .default) { [weak self] _ in
            guard let self else { return }
            self.webView.load(URLRequest(url: self.webView.url ?? self.serverURL))
        })
        alert.addAction(UIAlertAction(title: "Change server", style: .destructive) { [weak self] _ in
            self?.onChangeServer()
        })
        present(alert, animated: true)
    }
}

// MARK: - Navigation

extension WebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if navigationAction.shouldPerformDownload { return decisionHandler(.download) }

        let scheme = url.scheme?.lowercased() ?? ""
        if !["http", "https", "about", "blob", "data"].contains(scheme) {
            // mailto:, tel:, maps: and friends belong to other apps.
            openOutside(url)
            return decisionHandler(.cancel)
        }
        // Frames inside the page (apps, previews) load whatever they need.
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if isMainFrame, scheme.hasPrefix("http"), !isInApp(url) {
            openOutside(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if navigationResponse.canShowMIMEType {
            decisionHandler(.allow)
        } else {
            decisionHandler(.download)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled { return }
        NSLog("[takoyaki-shell] load failed code=%ld %@", nsError.code, nsError.localizedDescription)
        showLoadError(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // iOS reclaims the page's process under memory pressure; bring it back.
        NSLog("[takoyaki-shell] web content process terminated, reloading")
        webView.reload()
    }
}

// MARK: - Page UI (new windows, dialogs, mic and camera)

extension WebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // target=_blank and window.open: one window, so in-app links load here.
        if let url = navigationAction.request.url {
            if isInApp(url) { webView.load(navigationAction.request) } else { openOutside(url) }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        let server = serverURL.host?.lowercased() ?? ""
        let host = origin.host.lowercased()
        let trusted = host == server || host.hasSuffix("." + server)
        decisionHandler(trusted ? .grant : .prompt)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}

// MARK: - Downloads (handed to the share sheet)

extension WebViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            NSLog("[takoyaki-shell] download folder failed %@", error.localizedDescription)
            return completionHandler(nil)
        }
        let destination = folder.appendingPathComponent(suggestedFilename)
        downloadDestinations[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) else { return }
        NSLog("[takoyaki-shell] download finished file=%@", file.lastPathComponent)
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = view
        share.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
        present(share, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        NSLog("[takoyaki-shell] download failed %@", error.localizedDescription)
    }
}
