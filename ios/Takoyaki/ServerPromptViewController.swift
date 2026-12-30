import UIKit

final class ServerPromptViewController: UIViewController, UITextFieldDelegate {
    private let onChoose: (URL) -> Void
    private let field = UITextField()
    private let errorLabel = UILabel()

    init(onChoose: @escaping (URL) -> Void) {
        self.onChoose = onChoose
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let title = UILabel()
        title.text = "Connect to Takoyaki"
        title.font = .preferredFont(forTextStyle: .title2)
        title.adjustsFontForContentSizeCategory = true

        let hint = UILabel()
        hint.text = "Enter the address you use to open Takoyaki in a browser."
        hint.font = .preferredFont(forTextStyle: .subheadline)
        hint.textColor = .secondaryLabel
        hint.numberOfLines = 0

        field.placeholder = "term.example.com"
        field.borderStyle = .roundedRect
        field.keyboardType = .URL
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.returnKeyType = .go
        field.textContentType = .URL
        field.delegate = self

        errorLabel.font = .preferredFont(forTextStyle: .footnote)
        errorLabel.textColor = .systemRed
        errorLabel.numberOfLines = 0

        var config = UIButton.Configuration.filled()
        config.title = "Connect"
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.submit()
        })

        let stack = UIStackView(arrangedSubviews: [title, hint, field, errorLabel, button])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor, constant: -60),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        field.becomeFirstResponder()
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        submit()
        return false
    }

    private func submit() {
        guard let url = ServerStore.normalize(field.text ?? "") else {
            errorLabel.text = "That doesn't look like a web address. It should look like term.example.com."
            return
        }
        onChoose(url)
    }
}
