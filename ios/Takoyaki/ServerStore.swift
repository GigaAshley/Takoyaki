import Foundation

/// The Takoyaki instance this app talks to. Every instance is its own server,
/// so the address is asked for on first launch and kept on the device.
enum ServerStore {
    private static let key = "serverURL"

    static var url: URL? {
        get { UserDefaults.standard.url(forKey: key) }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }

    /// Turns what the user typed ("term.example.com", "https://term.example.com/")
    /// into an https origin, or nil if it isn't usable.
    static func normalize(_ input: String) -> URL? {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard var components = URLComponents(string: text),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty
        else { return nil }
        components.path = "/"
        components.query = nil
        components.fragment = nil
        return components.url
    }
}
