import UIKit

/// Shows the server prompt until an instance is chosen, then the web view.
final class RootViewController: UIViewController {
    private var current: UIViewController?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        if let url = ServerStore.url {
            showWeb(url)
        } else {
            showServerPrompt()
        }
    }

    private func showServerPrompt() {
        let prompt = ServerPromptViewController { [weak self] url in
            ServerStore.url = url
            self?.showWeb(url)
        }
        swap(to: prompt)
    }

    private func showWeb(_ url: URL) {
        let web = WebViewController(serverURL: url) { [weak self] in
            ServerStore.url = nil
            self?.showServerPrompt()
        }
        swap(to: web)
    }

    private func swap(to child: UIViewController) {
        current?.willMove(toParent: nil)
        current?.view.removeFromSuperview()
        current?.removeFromParent()
        addChild(child)
        child.view.frame = view.bounds
        child.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(child.view)
        child.didMove(toParent: self)
        current = child
        setNeedsStatusBarAppearanceUpdate()
    }

    override var childForStatusBarStyle: UIViewController? { current }
}
