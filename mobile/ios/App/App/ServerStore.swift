import Foundation
import Security
import SwiftUI

/// 嘉恒进销存：保存用户自建服务器地址，并在切换服务器时让 SwiftUI 重新创建 Capacitor 视图控制器。
///
/// - 地址保存在 UserDefaults（仅本机）；API 会话令牌放在 iOS Keychain，不使用跨站 Cookie。
/// - `generation` 变化会让 `CapacitorView().id(generation)` 重建，从而用新的 InstanceDescriptor（新 serverURL）启动 Bridge。
/// - 所有读写都在主线程进行（插件回调里通过 DispatchQueue.main 调用）。
final class ServerStore: ObservableObject {
    static let shared = ServerStore()

    private let serverKey = "jh.serverUrl"
    @Published private(set) var generation = UUID()
    /// 本次运行是否显示本地设置页（用户点了「切换服务器」或尚未配置）
    private(set) var showSetup = false

    var savedServerURL: String? {
        guard let value = UserDefaults.standard.string(forKey: serverKey), !value.isEmpty else { return nil }
        return value
    }

    /// Server URL edits are allowed only before initial configuration or while the native app has explicitly opened setup.
    var canConfigureServerAddress: Bool {
        savedServerURL == nil || showSetup
    }

    /// 服务器地址仅作为 API 目的地。业务首页必须用带文件名的本地启动路径，避免 CapacitorRouter
    /// 将无扩展名的 `/erp/` 解析回 App 根目录 `/index.html`（也就是服务器设置页）。
    var activeAppStartPath: String? {
        guard !showSetup, savedServerURL != nil else { return nil }
        return "erp/index.html"
    }

    func save(_ url: URL) {
        persistServerUrl(url)
        reload()
    }

    func persistServerUrl(_ url: URL) {
        if savedServerURL != url.absoluteString {
            MobileTokenStore.clear()
            let credentialQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "com.jherp.mobile") + ".biometric-login",
                kSecAttrAccount as String: "credential",
            ]
            SecItemDelete(credentialQuery as CFDictionary)
            UserDefaults.standard.set(false, forKey: "jh.biometricLogin.enabled")
        }
        UserDefaults.standard.set(url.absoluteString, forKey: serverKey)
        showSetup = false
    }

    func openSetup() {
        showSetup = true
        reload()
    }

    @discardableResult
    func returnToServer() -> Bool {
        guard savedServerURL != nil else { return false }
        showSetup = false
        reload()
        return true
    }

    func reload() {
        generation = UUID()
    }

    /// 与 Android ServerStore.isLocalNetworkHost / server-url.js 一致：私网 IP、.local、localhost、无点主机名、IPv6 ULA/链路本地。
    static func isLocalNetworkHost(_ hostname: String) -> Bool {
        var host = hostname.lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if host.isEmpty { return false }
        if host == "localhost" || host.hasSuffix(".local") { return true }
        if !host.contains(".") && !host.contains(":") {
            // v2.1.94：纯十进制（2130706433）与 0x 十六进制（0x7f000001）主机名是 IPv4 的另一种写法，
            // Foundation 的 URL 不会把它归一化；旧代码当「无点局域网主机名」一律放行，实际指向公网地址的
            // 数字主机名因此拿到明文 http 与自签证书的豁免（Android 侧同改）。
            return !isNumericIPv4Host(host)
        }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 4 {
            var numbers: [Int] = []
            for part in parts {
                // v2.1.94：带前导零的段（`0192`）系统解析器按八进制读成别的地址，而我们按十进制读到的是私网
                // 段——两边指向不同主机，等于给「实际是公网」的地址发了明文 http 与自签证书豁免。一律不认。
                guard part.count >= 1, part.count <= 3,
                      !(part.count > 1 && part.hasPrefix("0")),
                      part.allSatisfy({ $0 >= "0" && $0 <= "9" }),
                      let value = Int(part), value >= 0, value <= 255 else { return false }
                numbers.append(value)
            }
            let a = numbers[0]
            let b = numbers[1]
            return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
                || (a == 100 && b >= 64 && b <= 127) || (a == 169 && b == 254)
        }
        if host.contains(":") {
            // v2.1.94：按完整 4 位首组加冒号匹配——`hasPrefix("fd")` 会把 `fdzz::1` 这类非地址当成局域网，
            // 又漏掉 fe90::/fea0::/feb0::（同属链路本地 fe80::/10）。
            return host.range(of: "^f[cd][0-9a-f]{2}:", options: .regularExpression) != nil
                || host.range(of: "^fe[89ab][0-9a-f]:", options: .regularExpression) != nil
                || host == "::1"
        }
        return false
    }

    /// v2.1.94：纯十进制（`^\d+$`）或十六进制（`^0x[0-9a-f]+$`）主机名——IPv4 的另一种写法，不算局域网主机名。
    private static func isNumericIPv4Host(_ host: String) -> Bool {
        if !host.isEmpty && host.allSatisfy({ $0 >= "0" && $0 <= "9" }) { return true }
        guard host.hasPrefix("0x") else { return false }
        let body = host.dropFirst(2)
        return !body.isEmpty && body.allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
    }

    /// 明文 HTTP 仅允许局域网地址；公网必须 HTTPS（与 Android ServerStore.cleartextPolicyError 同口径）。
    static func cleartextPolicyError(_ url: URL) -> String? {
        guard url.scheme?.lowercased() == "http" else { return nil }
        let host = url.host ?? ""
        if isLocalNetworkHost(host) { return nil }
        return "公网地址请使用 https://（明文 http 仅允许局域网 IP、.local 或局域网主机名）"
    }

    /// 规则与 mobile/www/server-url.js、Windows 客户端 parseServerUrl 一致：
    /// 只允许 http/https，不允许账号密码、查询参数、片段与路径；统一保存为 `scheme://host[:port]/`（带末尾斜杠，
    /// 避免 Capacitor 按前缀判断应用内导航时把 example.com.evil.com 当成同一服务器）。
    static func normalize(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2048,
              !trimmed.contains("?"), !trimmed.contains("#"),
              var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.path.isEmpty || components.path == "/" else {
            return nil
        }
        components.scheme = scheme
        components.host = host.lowercased()
        components.path = "/"
        return components.url
    }
}

/// 仅保存服务器签发的短期移动 API 令牌；不保存账号密码。
enum MobileTokenStore {
    private static let service = Bundle.main.bundleIdentifier ?? "com.jherp.mobile"
    private static let accounts = ["session", "elevated", "system-init"]

    static func read(_ account: String) -> String? {
        guard accounts.contains(account) else { return nil }
        var result: CFTypeRef?
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func write(_ value: String?, account: String) {
        guard accounts.contains(account) else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        guard let value, !value.isEmpty else { return }
        var item = query
        item[kSecValueData as String] = Data(value.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        SecItemAdd(item as CFDictionary, nil)
    }

    static func clear() {
        for account in accounts { write(nil, account: account) }
    }
}
