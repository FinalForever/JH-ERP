import Foundation
import UIKit
import WebKit
import Capacitor
import LocalAuthentication
import Security

/// 嘉恒进销存 App 内置原生插件（JS 名 JHNative），供 window.erpMobile 调用。
///
/// | 方法 | 说明 |
/// | --- | --- |
/// | getServerUrl | 读取已保存服务器地址 |
/// | saveServerUrl | 保存地址并重载（仅 App 内置设置页可调用） |
/// | testServer | 请求 <服务器>/api/health 测试连通（仅内置设置页可调用） |
/// | returnToServer / openServerSettings | 返回服务器 / 打开设置页（切换服务器） |
/// | shareFile | 系统分享面板（存储到「文件」、存储图像、微信、AirDrop…） |
/// | printPdf / printHtml | 系统打印（AirPrint） |
/// | getAppInfo | 版本号与构建号 |
/// | biometricStatus / biometricAuthenticate | v2.1.16 生物识别解锁：Face ID / Touch ID 可用性与验证（失败可回退设备密码） |
/// | getBiometricLock / setBiometricLock | v2.1.16 生物识别解锁开关与回到前台的宽限时间（UserDefaults，本机） |
///
/// Android 预留：Android 壳实现同名插件与同样的方法签名即可，Web 端与 erp-mobile-bridge.js 无需改动。
@objc(JHNativePlugin)
public class JHNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "JHNativePlugin"
    public let jsName = "JHNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getServerUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveServerUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "testServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "returnToServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openServerSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAuthContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveAuthContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearAuthContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternalUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAppInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "beginShareZipTransfer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "appendShareZipChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "completeShareZipTransfer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelShareZipTransfer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "printPdf", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "printHtml", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "biometricStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "biometricAuthenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBiometricLock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBiometricLock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "biometricLoginStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveBiometricLoginCredential", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBiometricLoginCredential", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearBiometricLoginCredential", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getUiPref", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setUiPref", returnType: CAPPluginReturnPromise)
    ]
    private var isServerSettingsPageInstance = false

    func setServerSettingsPageInstance(_ isSettingsPage: Bool) {
        isServerSettingsPageInstance = isSettingsPage
    }

    /// 单个分享/打印文件上限（单据 PDF/PNG 通常远小于此值）
    private static let maxFileBytes = 64 * 1024 * 1024
    private static let maxZipTransferBytes = 1024 * 1024 * 1024
    private static let maxZipChunkBytes = 1024 * 1024
    /// v2.1.93：同时进行的 ZIP 分享会话上限。每个会话都会占一个 1 GiB 上限的临时文件，
    /// 旧代码不限并发，连点几次就能把设备临时目录吃满（或被当成存储型 DoS 手段）
    private static let maxConcurrentZipTransfers = 2
    private static let zipTransferIdleTimeout: TimeInterval = 5 * 60
    /// v2.1.96：打印内联图片只认**位图** data URL（png/jpeg/jpg/gif/webp/bmp + `;` 或 `,`）。
    /// `data:image/svg+xml` 是带脚本的文档（SVG 里可以写 <script> 与 on* 事件），
    /// 按 `data:image/` 前缀放行等于把一段可执行内容递给离屏 WebView。
    /// 下面的正则白名单与这张前缀表必须同时改。
    static let inlineBitmapDataUrlPrefixes = [
        "data:image/png;", "data:image/png,", "data:image/jpeg;", "data:image/jpeg,",
        "data:image/jpg;", "data:image/jpg,", "data:image/gif;", "data:image/gif,",
        "data:image/webp;", "data:image/webp,", "data:image/bmp;", "data:image/bmp,",
    ]

    static func isInlineBitmapDataUrl(_ value: String) -> Bool {
        let lower = value.lowercased()
        return inlineBitmapDataUrlPrefixes.contains { lower.hasPrefix($0) }
    }

    /// v2.1.93：printHtml 的 HTML 上限（打印只排版文字与内联图片，超过这个量级一定不是正常单据）
    static let maxPrintHtmlChars = 1_000_000
    /// v2.1.93：printHtml 的离屏排版 WebView 需在打印面板存活期间保持强引用，否则会被回收
    private var printWebView: WKWebView?
    private var printNavigationGuard: PrintNavigationGuard?
    /// v2.2.07：还在等这张离屏 WebView 加载完成（导航 settle 之前）的 printHtml 调用。
    /// 旧写法不记调用：下一次 printHtml 直接把 printWebView 换掉（并停掉上一张），上一张的导航永远不会 settle，
    /// 它的 CAPPluginCall 就一直挂着；覆盖时在这里按现有取消格式结算掉。
    private var pendingPrintHtmlCall: CAPPluginCall?

    /// 打印用离屏页的导航守卫：只放行 about:blank / data:（loadHTMLString 的初始加载），其余一律取消。
    private final class PrintNavigationGuard: NSObject, WKNavigationDelegate {
        var onSettled: (() -> Void)?
        private var settled = false

        private func settle() {
            guard !settled else { return }
            settled = true
            onSettled?()
        }

        private func isAllowed(_ url: URL?) -> Bool {
            guard let url else { return true }
            switch url.scheme?.lowercased() {
            case .some("about"): return true
            // v2.1.94：`data:` 收窄到 `data:image/`——data:text/html 或 data:image/svg+xml 这种带脚本的文档
            // 不再被导航代理放行（旧写法整个 data: 都放过）。
            // v2.1.96：再收窄到**位图**白名单（png/jpeg/jpg/gif/webp/bmp）。`data:image/` 这个前缀
            // 仍然包含 `data:image/svg+xml`——SVG 是带脚本的文档，按前缀放行等于把可执行内容递给离屏 WebView。
            case .some("data"): return JHNativePlugin.isInlineBitmapDataUrl(url.absoluteString)
            default: return false
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(isAllowed(navigationAction.request.url) ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            decisionHandler(isAllowed(navigationResponse.response.url) ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { settle() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { settle() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { settle() }
    }
    private let zipTransferQueue = DispatchQueue(label: "com.jherp.mobile.zip-share-transfer")
    private var zipShareTransfers: [String: ZipShareTransfer] = [:]

    private struct ZipShareTransfer {
        let transferId: String
        let directory: URL
        let fileURL: URL
        let filename: String
        let title: String
        let expectedBytes: Int
        var receivedBytes: Int
        var nextSequence: Int
        var lastActivityAt: Date
    }

    // MARK: - 服务器地址

    @objc func getServerUrl(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["url": ServerStore.shared.savedServerURL ?? ""])
        }
    }

    @objc func saveServerUrl(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = ServerStore.normalize(raw) else {
            call.resolve(["ok": false, "error": "服务器地址无效：只允许 http:// 或 https://，且不能包含路径、参数或账号密码"])
            return
        }
        // v2.1.93：公网明文 HTTP 前置拦截（与 Android saveServerUrl 同口径）
        if let policyError = ServerStore.cleartextPolicyError(url) {
            call.resolve(["ok": false, "error": policyError])
            return
        }
        requireLocalPage(call) {
            ServerStore.shared.persistServerUrl(url)
            call.resolve(["ok": true, "url": url.absoluteString])
            // 落盘完成再回复 JS，延迟 150ms 重建视图控制器（旧 WebView 会被销毁）
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                ServerStore.shared.reload()
            }
        }
    }

    @objc func testServer(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let base = ServerStore.normalize(raw),
              let healthURL = URL(string: "api/health", relativeTo: base)?.absoluteURL else {
            call.resolve(["ok": false, "error": "服务器地址无效"])
            return
        }
        // v2.1.93：公网明文 HTTP 前置拦截（与 Android testServer 同口径）
        if let policyError = ServerStore.cleartextPolicyError(base) {
            call.resolve(["ok": false, "error": policyError])
            return
        }
        requireLocalPage(call) {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 8
            configuration.timeoutIntervalForResource = 10
            configuration.waitsForConnectivity = false
            // v2.1.91 第 13 轮：与 Android setInstanceFollowRedirects(false) 一致，禁用 HTTP
            // 重定向跟随，避免反代 301/302/307 跳转到其他域名/路径时误判为可用服务器，
            // 也避免把 X-JH-Client 请求头带到跳转目标。delegate 由 session 强引用，
            // 任务结束时 finishTasksAndInvalidate 释放，不会提前销毁。
            let session = URLSession(configuration: configuration, delegate: NoRedirectDelegate.shared, delegateQueue: nil)
            var request = URLRequest(url: healthURL)
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            request.setValue("jh-mobile-ios/\(Self.appVersion)", forHTTPHeaderField: "X-JH-Client")
            session.dataTask(with: request) { data, response, error in
                defer { session.finishTasksAndInvalidate() }
                if let error = error {
                    call.resolve(["ok": false, "error": Self.describe(error)])
                    return
                }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                var healthy = false
                if let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   (json["status"] as? String) == "ok" {
                    healthy = true
                }
                if status == 200 && healthy {
                    call.resolve(["ok": true, "status": status])
                } else if status == 200 {
                    call.resolve(["ok": false, "status": status, "error": "该地址不是嘉恒进销存服务器（/api/health 返回内容不符）"])
                } else {
                    call.resolve(["ok": false, "status": status, "error": "服务器返回 HTTP \(status)（数据库未就绪或地址不正确）"])
                }
            }.resume()
        }
    }

    @objc func returnToServer(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard ServerStore.shared.savedServerURL != nil else {
                call.resolve(["ok": false])
                return
            }
            call.resolve(["ok": true])
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                ServerStore.shared.returnToServer()
            }
        }
    }

    @objc func openServerSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            let currentURL = self?.bridge?.webView?.url
            guard currentURL?.scheme?.lowercased() == InstanceDescriptorDefaults.scheme,
                  currentURL?.host?.lowercased() == "localhost",
                  let path = currentURL?.path,
                  path == "/erp" || path.hasPrefix("/erp/") || path == "/error.html" else {
                call.resolve(["ok": false, "error": "仅 App 内置界面可调用此功能"])
                return
            }
            self?.openServerSettingsInternal(call)
        }
    }

    private func openServerSettingsInternal(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["ok": true])
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                ServerStore.shared.openSetup()
            }
        }
    }

    @objc func getAuthContext(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            call.resolve([
                "sessionToken": MobileTokenStore.read("session") ?? "",
                "elevatedToken": MobileTokenStore.read("elevated") ?? "",
                "systemInitToken": MobileTokenStore.read("system-init") ?? ""
            ])
        }
    }

    @objc func saveAuthContext(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            let options = call.options ?? [:]
            if options["sessionToken"] != nil { MobileTokenStore.write(call.getString("sessionToken"), account: "session") }
            if options["elevatedToken"] != nil { MobileTokenStore.write(call.getString("elevatedToken"), account: "elevated") }
            if options["systemInitToken"] != nil { MobileTokenStore.write(call.getString("systemInitToken"), account: "system-init") }
            call.resolve(["ok": true])
        }
    }

    @objc func clearAuthContext(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            MobileTokenStore.clear()
            call.resolve(["ok": true])
        }
    }

    @objc func openExternalUrl(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              url.host != nil else {
            call.resolve(["ok": false, "error": "仅允许在系统浏览器中打开 HTTP(S) 链接"])
            return
        }
        requireBundledPage(call) {
            UIApplication.shared.open(url, options: [:]) { opened in
                var result: [String: Any] = ["ok": opened]
                if !opened { result["error"] = "无法打开链接" }
                call.resolve(result)
            }
        }
    }

    @objc func getAppInfo(_ call: CAPPluginCall) {
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
        call.resolve(["version": Self.appVersion, "build": build, "platform": "ios"])
    }

    // MARK: - 生物识别直接登录（v2.1.27）

    private static let biometricLoginService = (Bundle.main.bundleIdentifier ?? "com.jherp.mobile") + ".biometric-login"
    private static let biometricLoginAccount = "credential"
    private static let biometricLoginEnabledKey = "jh.biometricLogin.enabled"

    private static func biometricLoginQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: biometricLoginService,
            kSecAttrAccount as String: biometricLoginAccount
        ]
    }

    private static func clearBiometricLoginCredential() -> OSStatus {
        let status = SecItemDelete(biometricLoginQuery() as CFDictionary)
        UserDefaults.standard.set(false, forKey: biometricLoginEnabledKey)
        return status == errSecItemNotFound ? errSecSuccess : status
    }

    @objc func biometricLoginStatus(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            let context = LAContext()
            var error: NSError?
            let available = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
            let type: String
            switch context.biometryType {
            case .faceID: type = "faceId"
            case .touchID: type = "touchId"
            case .none: type = "none"
            @unknown default: type = "biometric"
            }
            let reason: String
            if available {
                reason = ""
            } else {
                switch error.flatMap({ LAError.Code(rawValue: $0.code) }) {
                case .some(.biometryNotEnrolled): reason = "设备尚未录入面容或指纹，请先在系统设置中录入"
                case .some(.passcodeNotSet): reason = "设备未设置锁屏密码，无法保护登录凭据"
                case .some(.biometryNotAvailable): reason = "设备不支持面容或指纹，或系统暂不允许使用"
                case .some(.biometryLockout): reason = "生物识别已锁定，请先在系统设置中解锁"
                default: reason = "当前设备无法使用生物识别直接登录"
                }
            }
            call.resolve(["available": available, "enabled": UserDefaults.standard.bool(forKey: Self.biometricLoginEnabledKey), "biometryType": type, "reason": reason])
        }
    }

    @objc func saveBiometricLoginCredential(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            guard let rawServer = call.getString("serverUrl"),
                  let server = ServerStore.normalize(rawServer)?.absoluteString,
                  server == ServerStore.shared.savedServerURL,
                  let account = call.getString("account")?.trimmingCharacters(in: .whitespacesAndNewlines), !account.isEmpty, account.count <= 254,
                  let username = call.getString("username")?.trimmingCharacters(in: .whitespacesAndNewlines), !username.isEmpty, username.count <= 128,
                  let password = call.getString("password"), !password.isEmpty, password.count <= 128 else {
                call.resolve(["ok": false, "error": "登录信息无效，或服务器地址已变更"])
                return
            }
            let context = LAContext()
            context.localizedCancelTitle = "取消"
            guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
                call.resolve(["ok": false, "error": "当前设备没有可用的面容或指纹", "code": "UNAVAILABLE"])
                return
            }
            context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "验证以开启生物识别直接登录") { success, error in
                DispatchQueue.main.async {
                    guard success else {
                        let code = (error as NSError?)?.code
                        let cancelled = code == LAError.userCancel.rawValue || code == LAError.systemCancel.rawValue || code == LAError.appCancel.rawValue
                        call.resolve(["ok": false, "error": cancelled ? "cancelled" : (error?.localizedDescription ?? "生物识别验证失败"), "code": cancelled ? "CANCELLED" : "AUTH_FAILED"])
                        return
                    }
                    let payload: [String: String] = ["serverUrl": server, "account": account, "username": username, "password": password]
                    guard let data = try? JSONSerialization.data(withJSONObject: payload),
                          let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .biometryCurrentSet, nil) else {
                        call.resolve(["ok": false, "error": "无法创建受生物识别保护的凭据"])
                        return
                    }
                    let query = Self.biometricLoginQuery()
                    let deleteStatus = SecItemDelete(query as CFDictionary)
                    guard deleteStatus == errSecSuccess || deleteStatus == errSecItemNotFound else {
                        call.resolve(["ok": false, "error": "无法更新本机登录凭据"])
                        return
                    }
                    var item = query
                    item[kSecValueData as String] = data
                    item[kSecAttrAccessControl as String] = access
                    item[kSecAttrSynchronizable as String] = false
                    let status = SecItemAdd(item as CFDictionary, nil)
                    guard status == errSecSuccess else {
                        call.resolve(["ok": false, "error": "Keychain 保存失败（\(status)）"])
                        return
                    }
                    UserDefaults.standard.set(true, forKey: Self.biometricLoginEnabledKey)
                    call.resolve(["ok": true])
                }
            }
        }
    }

    @objc func getBiometricLoginCredential(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            guard let rawServer = call.getString("serverUrl"),
                  let expectedServer = ServerStore.normalize(rawServer)?.absoluteString,
                  expectedServer == ServerStore.shared.savedServerURL else {
                call.resolve(["ok": false, "error": "服务器地址已变更，请使用密码登录并重新开启生物识别直登", "code": "SERVER_MISMATCH"])
                return
            }
            // v2.1.93：`SecItemCopyMatching` + `kSecUseOperationPrompt` 是同步调用——它会一直阻塞到用户完成
            // 指纹/人脸验证（或被系统超时），在主线程上等就是 Watchdog 0x8badf00d 的来源。
            // 只把 Keychain 读取与验证派发到后台队列；URL 校验（requireBundledPage + savedServerURL）已在主线程先做完；
            // 结果用同一个 `call` 回报。
            let reason = call.getString("reason") ?? "验证后直接登录嘉恒进销存"
            DispatchQueue.global(qos: .userInitiated).async {
                let context = LAContext()
                context.localizedCancelTitle = "取消"
                context.localizedFallbackTitle = ""
                var query = Self.biometricLoginQuery()
                query[kSecReturnData as String] = true
                query[kSecMatchLimit as String] = kSecMatchLimitOne
                query[kSecUseAuthenticationContext as String] = context
                query[kSecUseOperationPrompt as String] = reason
                var result: CFTypeRef?
                let status = SecItemCopyMatching(query as CFDictionary, &result)
                guard status == errSecSuccess, let data = result as? Data,
                      let value = try? JSONSerialization.jsonObject(with: data) as? [String: String],
                      value["serverUrl"] == expectedServer,
                      let account = value["account"], let username = value["username"], let password = value["password"] else {
                    // v2.2.03：status == errSecSuccess 但凭据内容校验失败（字段缺失 / 服务器地址不一致 /
                    // 反序列化失败）说明本机存的是失效或损坏的凭据，同样清掉，不能每次直登都拿它重试
                    if status == errSecSuccess || status == errSecItemNotFound || status == errSecDecode {
                        _ = Self.clearBiometricLoginCredential()
                    }
                    let cancelled = status == errSecUserCanceled
                    let missing = status == errSecItemNotFound
                    let payload: [String: Any] = ["ok": false, "error": cancelled ? "cancelled" : (missing ? "没有可用的生物识别登录凭据" : "生物识别验证失败或凭据已失效，请使用密码登录"), "code": cancelled ? "CANCELLED" : (missing ? "NO_CREDENTIAL" : "CREDENTIAL_INVALID")]
                    DispatchQueue.main.async { call.resolve(payload) }
                    return
                }
                let payload: [String: Any] = ["ok": true, "credential": ["serverUrl": expectedServer, "account": account, "username": username, "password": password]]
                DispatchQueue.main.async { call.resolve(payload) }
            }
        }
    }

    @objc func clearBiometricLoginCredential(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            let status = Self.clearBiometricLoginCredential()
            call.resolve(["ok": status == errSecSuccess, "error": status == errSecSuccess ? "" : "无法清除本机登录凭据"])
        }
    }

    // MARK: - 生物识别解锁（v2.1.16）

    private static let biometricLockKey = "jh.biometricLock.enabled"
    private static let biometricGraceKey = "jh.biometricLock.graceSeconds"
    /// 回到前台时的默认宽限时间（秒）：后台不超过该时间回来不再验证
    static let defaultBiometricGraceSeconds = 30

    static func biometricStatusPayload() -> [String: Any] {
        let context = LAContext()
        var error: NSError?
        let canBiometric = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        let code: LAError.Code? = error.flatMap { LAError.Code(rawValue: $0.code) }
        // 多次失败被锁定时 Face ID / Touch ID 暂不可用，但 deviceOwnerAuthentication 仍可用设备密码解锁
        let lockedOut = code == .biometryLockout
        var type = "none"
        switch context.biometryType {
        case .faceID: type = "faceId"
        case .touchID: type = "touchId"
        case .none: type = "none"
        @unknown default: type = "biometric"
        }
        var reason = ""
        if !canBiometric && !lockedOut {
            switch code {
            case .some(.biometryNotEnrolled): reason = "设备尚未录入面容或指纹，请先在系统「设置」中录入"
            case .some(.passcodeNotSet): reason = "设备未设置锁屏密码，无法使用面容 / 指纹"
            case .some(.biometryNotAvailable): reason = "设备不支持面容 / 指纹，或已在系统设置中禁止本 App 使用"
            default: reason = "当前设备无法使用面容 / 指纹解锁"
            }
        }
        let passcodeContext = LAContext()
        let deviceCredential = passcodeContext.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        let defaults = UserDefaults.standard
        let grace = defaults.object(forKey: biometricGraceKey) as? Int ?? defaultBiometricGraceSeconds
        return [
            "available": canBiometric || lockedOut,
            "biometryType": type,
            "deviceCredential": deviceCredential,
            "reason": reason,
            "enabled": defaults.bool(forKey: biometricLockKey),
            "graceSeconds": grace
        ]
    }

    @objc func biometricStatus(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            call.resolve(Self.biometricStatusPayload())
        }
    }

    @objc func getBiometricLock(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            let status = Self.biometricStatusPayload()
            call.resolve(["enabled": status["enabled"] ?? false, "graceSeconds": status["graceSeconds"] ?? Self.defaultBiometricGraceSeconds])
        }
    }

    @objc func setBiometricLock(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            let defaults = UserDefaults.standard
            if let grace = call.getInt("graceSeconds") {
                defaults.set(max(0, min(3600, grace)), forKey: Self.biometricGraceKey)
            }
            if let enabled = call.getBool("enabled") {
                if enabled && !(Self.biometricStatusPayload()["available"] as? Bool ?? false) {
                    call.resolve(["ok": false, "error": "当前设备无法使用面容 / 指纹解锁"])
                    return
                }
                defaults.set(enabled, forKey: Self.biometricLockKey)
            }
            let status = Self.biometricStatusPayload()
            call.resolve(["ok": true, "enabled": status["enabled"] ?? false, "graceSeconds": status["graceSeconds"] ?? Self.defaultBiometricGraceSeconds])
        }
    }

    /// v2.1.19 界面偏好（开单界面样式）保存在 UserDefaults：WKWebView localStorage 异步落盘，
    /// 切换后很快退出 App 可能丢失；UserDefaults 由原生同步保存。只接受白名单键与取值。
    private static let uiPrefAllowed: [String: Set<String>] = [
        "jh.mobile.pref.orderEntryStyle": ["classic", "compact"]
    ]

    @objc func getUiPref(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            guard let key = call.getString("key"), Self.uiPrefAllowed[key] != nil else {
                call.resolve(["ok": false, "error": "不支持的界面偏好"])
                return
            }
            let value = UserDefaults.standard.string(forKey: key) ?? ""
            call.resolve(["ok": true, "value": value])
        }
    }

    @objc func setUiPref(_ call: CAPPluginCall) {
        requireBundledPage(call) {
            guard let key = call.getString("key"), let allowed = Self.uiPrefAllowed[key],
                  let value = call.getString("value"), allowed.contains(value) else {
                call.resolve(["ok": false, "error": "不支持的界面偏好"])
                return
            }
            UserDefaults.standard.set(value, forKey: key)
            call.resolve(["ok": UserDefaults.standard.string(forKey: key) == value, "value": value])
        }
    }

    /// 面容 / 指纹验证；多次失败或不可用时由系统回退到设备密码（deviceOwnerAuthentication）
    @objc func biometricAuthenticate(_ call: CAPPluginCall) {
        let reason = call.getString("reason") ?? "解锁嘉恒进销存"
        requireBundledPage(call) {
            let context = LAContext()
            context.localizedCancelTitle = "取消"
            context.localizedFallbackTitle = "输入密码"
            guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
                call.resolve(["ok": false, "error": "设备未设置锁屏密码或不支持身份验证", "code": "UNAVAILABLE"])
                return
            }
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
                DispatchQueue.main.async {
                    if success {
                        call.resolve(["ok": true])
                        return
                    }
                    let code: LAError.Code? = (error as NSError?).flatMap { LAError.Code(rawValue: $0.code) }
                    switch code {
                    case .some(.userCancel), .some(.systemCancel), .some(.appCancel):
                        call.resolve(["ok": false, "error": "cancelled"])
                    case .some(.passcodeNotSet):
                        call.resolve(["ok": false, "error": "设备未设置锁屏密码", "code": "UNAVAILABLE"])
                    default:
                        call.resolve(["ok": false, "error": error?.localizedDescription ?? "验证失败"])
                    }
                }
            }
        }
    }

    // MARK: - 分享 / 保存

    @objc func shareFile(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.shareFileInternal(call) }
    }

    private func shareFileInternal(_ call: CAPPluginCall) {
        let filename = Self.safeFilename(call.getString("filename") ?? "单据", fallbackExtension: Self.extensionFor(call.getString("mimeType")))
        let title = call.getString("title") ?? filename
        guard let base64 = call.getString("base64") else {
            call.resolve(["ok": false, "error": "文件内容为空或格式错误"])
            return
        }
        // v2.1.94：Base64 解码与写盘挪进分享队列（与 ZIP 分享共用同一条串行队列）。旧代码在 Capacitor 的
        // 调用线程上解一个最大 64MB 的 Base64 并写盘，UI 会卡住；失败分支也没清掉已经建好的临时目录。
        zipTransferQueue.async { [weak self] in
            guard let self else {
                call.resolve(["ok": false, "error": "原生分享服务不可用"])
                return
            }
            // v2.2.03：与 ZIP 分享共用同一串行队列，顺手清掉过期的 ZIP 分享临时目录（旧代码只在
            // beginShareZipTransferInternal 里清理，普通 shareFile 永远不回收）
            self.cleanupExpiredZipShareTransfers()
            let data: Data
            switch self.decodeBase64OffMain(base64) {
            case .success(let decoded):
                data = decoded
            case .failure(let message):
                call.resolve(["ok": false, "error": message])
                return
            }
            let directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("jh-share", isDirectory: true)
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            let fileURL = directory.appendingPathComponent(filename)
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
            } catch {
                // 写盘失败时把刚建的临时目录一起删掉，不留半成品
                try? FileManager.default.removeItem(at: directory)
                call.resolve(["ok": false, "error": "写入临时文件失败：\(error.localizedDescription)"])
                return
            }
            self.presentShareFile(call, fileURL: fileURL, directory: directory, title: title)
        }
    }

    @objc func beginShareZipTransfer(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.beginShareZipTransferInternal(call) }
    }

    private func beginShareZipTransferInternal(_ call: CAPPluginCall) {
        guard let expectedBytes = call.getInt("expectedBytes"), expectedBytes >= 22,
              expectedBytes <= Self.maxZipTransferBytes else {
            call.resolve(["ok": false, "error": "ZIP 大小无效或超出 1 GiB 安全限制"])
            return
        }
        let filename = Self.safeFilename(call.getString("filename") ?? "单据.zip", fallbackExtension: "zip")
        let title = call.getString("title") ?? filename
        zipTransferQueue.async { [weak self] in
            guard let self else {
                call.resolve(["ok": false, "error": "原生分享服务不可用"])
                return
            }
            self.cleanupExpiredZipShareTransfers()
            // v2.1.93：并发会话上限（见 maxConcurrentZipTransfers）
            guard self.zipShareTransfers.count < Self.maxConcurrentZipTransfers else {
                call.resolve(["ok": false, "error": "同时进行的分享会话过多（最多 \(Self.maxConcurrentZipTransfers) 个），请完成或取消后重试"])
                return
            }
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("jh-share", isDirectory: true)
            let transferId = UUID().uuidString
            let directory = root.appendingPathComponent(transferId, isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                if let attributes = try? FileManager.default.attributesOfFileSystem(forPath: root.path),
                   let freeBytes = (attributes[.systemFreeSize] as? NSNumber)?.int64Value,
                   freeBytes < Int64(expectedBytes) + 32 * 1024 * 1024 {
                    try? FileManager.default.removeItem(at: directory)
                    call.resolve(["ok": false, "error": "设备剩余空间不足，无法安全生成 ZIP 文件"])
                    return
                }
                let fileURL = directory.appendingPathComponent(filename)
                // v2.1.93：ZIP 中转的是整张单据/对账单（客户名称、金额、欠款），临时文件必须与 shareFile 同口径
                // 用 `.completeFileProtection`：设备锁屏后连已经解锁过的旧文件也读不到。
                // `createFile` 的 attributes 只在文件新建时生效，所以在这里就带上，后续 append 不动它。
                guard FileManager.default.createFile(atPath: fileURL.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete]) else {
                    throw NSError(domain: "JHNativePlugin", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法创建 ZIP 临时文件"])
                }
                self.zipShareTransfers[transferId] = ZipShareTransfer(
                    transferId: transferId,
                    directory: directory,
                    fileURL: fileURL,
                    filename: filename,
                    title: title,
                    expectedBytes: expectedBytes,
                    receivedBytes: 0,
                    nextSequence: 0,
                    lastActivityAt: Date()
                )
                call.resolve(["ok": true, "transferId": transferId])
            } catch {
                try? FileManager.default.removeItem(at: directory)
                call.resolve(["ok": false, "error": "无法创建 ZIP 临时文件：\(error.localizedDescription)"])
            }
        }
    }

    @objc func appendShareZipChunk(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.appendShareZipChunkInternal(call) }
    }

    private func appendShareZipChunkInternal(_ call: CAPPluginCall) {
        let transferId = call.getString("transferId") ?? ""
        guard let sequence = call.getInt("sequence"), let base64 = call.getString("base64"),
              base64.utf8.count <= ((Self.maxZipChunkBytes + 2) / 3) * 4 + 16,
              let data = Data(base64Encoded: base64), !data.isEmpty, data.count <= Self.maxZipChunkBytes else {
            rejectZipShareTransfer(call, transferId: transferId, message: "ZIP 分块内容为空、格式无效或超过 1 MiB")
            return
        }
        zipTransferQueue.async { [weak self] in
            guard let self, var session = self.zipShareTransfers[transferId] else {
                call.resolve(["ok": false, "error": "ZIP 传输会话无效或已过期"])
                return
            }
            guard sequence == session.nextSequence else {
                self.removeZipShareTransfer(transferId)
                call.resolve(["ok": false, "error": "ZIP 分块顺序校验失败，临时文件已清理"])
                return
            }
            guard session.receivedBytes + data.count <= session.expectedBytes else {
                self.removeZipShareTransfer(transferId)
                call.resolve(["ok": false, "error": "ZIP 分块总长度超出预期，临时文件已清理"])
                return
            }
            if sequence == 0 && Array(data.prefix(4)) != [0x50, 0x4b, 0x03, 0x04] {
                self.removeZipShareTransfer(transferId)
                call.resolve(["ok": false, "error": "ZIP 文件头无效，临时文件已清理"])
                return
            }
            do {
                let handle = try FileHandle(forWritingTo: session.fileURL)
                do {
                    try handle.seekToEnd()
                    try handle.write(contentsOf: data)
                    try handle.close()
                } catch {
                    try? handle.close()
                    throw error
                }
                session.receivedBytes += data.count
                session.nextSequence += 1
                session.lastActivityAt = Date()
                self.zipShareTransfers[transferId] = session
                call.resolve(["ok": true])
            } catch {
                self.removeZipShareTransfer(transferId)
                call.resolve(["ok": false, "error": "写入 ZIP 分块失败：\(error.localizedDescription)"])
            }
        }
    }

    @objc func completeShareZipTransfer(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.completeShareZipTransferInternal(call) }
    }

    private func completeShareZipTransferInternal(_ call: CAPPluginCall) {
        let transferId = call.getString("transferId") ?? ""
        guard let totalBytes = call.getInt("totalBytes"), let chunkCount = call.getInt("chunkCount") else {
            rejectZipShareTransfer(call, transferId: transferId, message: "ZIP 完成参数无效，临时文件已清理")
            return
        }
        zipTransferQueue.async { [weak self] in
            guard let self, let session = self.zipShareTransfers[transferId] else {
                call.resolve(["ok": false, "error": "ZIP 传输会话无效或已过期"])
                return
            }
            guard totalBytes == session.expectedBytes, session.receivedBytes == session.expectedBytes,
                  chunkCount > 0, chunkCount == session.nextSequence else {
                self.removeZipShareTransfer(transferId)
                call.resolve(["ok": false, "error": "ZIP 分块数量或总长度校验失败，临时文件已清理"])
                return
            }
            do {
                let attributes = try FileManager.default.attributesOfItem(atPath: session.fileURL.path)
                let fileSize = (attributes[.size] as? NSNumber)?.intValue ?? -1
                guard fileSize == session.expectedBytes, fileSize >= 22 else {
                    throw NSError(domain: "JHNativePlugin", code: 2, userInfo: [NSLocalizedDescriptionKey: "ZIP 文件长度校验失败"])
                }
                let handle = try FileHandle(forReadingFrom: session.fileURL)
                let header = handle.readData(ofLength: 4)
                try handle.seek(toOffset: UInt64(fileSize - 22))
                let endRecord = handle.readData(ofLength: 22)
                try handle.close()
                guard Array(header) == [0x50, 0x4b, 0x03, 0x04],
                      Array(endRecord.prefix(4)) == [0x50, 0x4b, 0x05, 0x06] else {
                    throw NSError(domain: "JHNativePlugin", code: 3, userInfo: [NSLocalizedDescriptionKey: "ZIP 文件结构校验失败"])
                }
                self.zipShareTransfers.removeValue(forKey: transferId)
                self.presentShareFile(call, fileURL: session.fileURL, directory: session.directory, title: session.title)
            } catch {
                self.removeZipShareTransfer(transferId)
                call.resolve(["ok": false, "error": "ZIP 校验失败：\(error.localizedDescription)"])
            }
        }
    }

    @objc func cancelShareZipTransfer(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.cancelShareZipTransferInternal(call) }
    }

    private func cancelShareZipTransferInternal(_ call: CAPPluginCall) {
        let transferId = call.getString("transferId") ?? ""
        zipTransferQueue.async { [weak self] in
            self?.removeZipShareTransfer(transferId)
            call.resolve(["ok": true])
        }
    }

    private func rejectZipShareTransfer(_ call: CAPPluginCall, transferId: String, message: String) {
        zipTransferQueue.async { [weak self] in
            self?.removeZipShareTransfer(transferId)
            call.resolve(["ok": false, "error": message])
        }
    }

    private func removeZipShareTransfer(_ transferId: String) {
        guard let session = zipShareTransfers.removeValue(forKey: transferId) else { return }
        try? FileManager.default.removeItem(at: session.directory)
    }

    private func cleanupExpiredZipShareTransfers() {
        let cutoff = Date().addingTimeInterval(-Self.zipTransferIdleTimeout)
        for session in Array(zipShareTransfers.values) where session.lastActivityAt < cutoff {
            removeZipShareTransfer(session.transferId)
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("jh-share", isDirectory: true)
        guard let directories = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey]) else { return }
        let active = Set(zipShareTransfers.values.map { $0.directory.standardizedFileURL.path })
        let staleCutoff = Date().addingTimeInterval(-60 * 60)
        for directory in directories where !active.contains(directory.standardizedFileURL.path) {
            let values = try? directory.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
            if values?.isDirectory == true, let modified = values?.contentModificationDate, modified < staleCutoff {
                try? FileManager.default.removeItem(at: directory)
            }
        }
    }

    private func presentShareFile(_ call: CAPPluginCall, fileURL: URL, directory: URL, title: String) {
        DispatchQueue.main.async { [weak self] in
            guard let presenter = self?.bridge?.viewController else {
                try? FileManager.default.removeItem(at: directory)
                call.resolve(["ok": false, "error": "界面未就绪"])
                return
            }
            // v2.2.09：视图还没进窗口（启动中 / 切后台回不来）或页面上已有别的弹出控制器时，
            // present() 会静默失败：分享面板不出现，completionWithItemsHandler 也不会回调，
            // JS 侧就一直等不到 resolve、按钮卡住无反应。这里先做可见性与占用守卫，
            // 条件不满足就立即清掉临时目录并回一个明确错误，让前端能提示稍后重试。
            guard presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
                try? FileManager.default.removeItem(at: directory)
                call.resolve(["ok": false, "error": "当前页面正忙，请稍后重试"])
                return
            }
            let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
            activity.completionWithItemsHandler = { _, completed, _, error in
                try? FileManager.default.removeItem(at: directory)
                if let error = error {
                    call.resolve(["ok": false, "error": error.localizedDescription])
                } else {
                    call.resolve(completed ? ["ok": true] : ["ok": false, "error": "cancelled"])
                }
            }
            if let popover = activity.popoverPresentationController {
                // iPad 必须指定弹出锚点
                popover.sourceView = presenter.view
                popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
                popover.permittedArrowDirections = []
            }
            presenter.present(activity, animated: true)
        }
    }

    // MARK: - 打印（AirPrint）

    @objc func printPdf(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.printPdfInternal(call) }
    }

    private func printPdfInternal(_ call: CAPPluginCall) {
        // v2.1.98：CAPPluginCall 的参数只在主线程读；后台队列只做纯 Swift 的 Base64 解码、大小与 %PDF- 头校验。
        // UIPrintInteractionController.canPrint 标注 @MainActor，必须在 DispatchQueue.main.async 里调用。
        let jobName = call.getString("jobName") ?? "嘉恒进销存"
        let base64 = call.getString("base64") ?? ""
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else {
                DispatchQueue.main.async { call.resolve(["ok": false, "error": "打印失败，请重试"]) }
                return
            }
            switch self.decodeBase64OffMain(base64) {
            case .failure(let message):
                DispatchQueue.main.async { call.resolve(["ok": false, "error": message]) }
            case .success(let data):
                guard data.count >= 5, data.starts(with: Data("%PDF-".utf8)) else {
                    DispatchQueue.main.async { call.resolve(["ok": false, "error": "PDF 数据无效，无法打印"]) }
                    return
                }
                DispatchQueue.main.async { [weak self] in
                    guard UIPrintInteractionController.canPrint(data) else {
                        call.resolve(["ok": false, "error": "PDF 数据无效，无法打印"])
                        return
                    }
                    guard let self else {
                        call.resolve(["ok": false, "error": "打印失败，请重试"])
                        return
                    }
                    self.presentPrint(call, jobName: jobName, ownedWebView: nil) { controller in
                        controller.printingItem = data
                    }
                }
            }
        }
    }

    @objc func printHtml(_ call: CAPPluginCall) {
        requireBundledPage(call) { self.printHtmlInternal(call) }
    }

    /// v2.1.93：printHtml 的 HTML 上限与净化。旧代码把 web 层传进来的 HTML 原样交给
    /// UIMarkupTextPrintFormatter：`<script>`、`<iframe>`、`<meta http-equiv=refresh>`、`<link>`、
    /// `on*=` 内联事件与外链图片都能在「打印」这个动作里被触发（外发内容 / 跳转 / 打印出别的东西）。
    /// 单据 HTML 只由本 App 的模板渲染器生成，所以这里按黑名单删净：危险标签、内联事件、伪协议与非内联外链。
    private func printHtmlInternal(_ call: CAPPluginCall) {
        guard let raw = call.getString("html"), !raw.isEmpty else {
            call.resolve(["ok": false, "error": "没有可打印的内容"])
            return
        }
        guard let html = Self.sanitizePrintHtml(raw) else {
            call.resolve(["ok": false, "error": "打印内容过大或格式无效（上限 \(Self.maxPrintHtmlChars) 个字符）"])
            return
        }
        let jobName = call.getString("jobName") ?? "嘉恒进销存"
        // v2.1.93：不再用 UIMarkupTextPrintFormatter 直接吃字符串——那个排版器会自己决定加载 HTML 里的
        // 外链图片/样式/框架，净化漏一个就等于把内容发出去。改为离屏 WKWebView：关 JavaScript、离线内容规则表
        // 拦截所有 http(s) 子资源、导航代理只放行 about:blank 与 data:，排版完成后把 viewPrintFormatter() 交给
        // UIPrintInteractionController。
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["ok": false, "error": "打印模块已释放"])
                return
            }
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.defaultWebpagePreferences.allowsContentJavaScript = false
            let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 595, height: 842), configuration: config)
            webView.isOpaque = false
            webView.backgroundColor = .clear
            webView.scrollView.isScrollEnabled = false
            let navGuard = PrintNavigationGuard()
            webView.navigationDelegate = navGuard
            // v2.2.05：覆盖 self.printWebView 之前先停掉上一张单据还在加载的页面——
            // 旧代码直接赋值，上一份离屏 WebView 的 loadHTMLString 继续跑，页面加载完会再触发一次导航回
            //（同一个 navGuard 已 settle，不重复打印，但会白白占内存与 CPU）。
            // v2.2.08：停掉旧页面前先摘掉它的代理与 onSettled，防止 stopLoading 触发的回调干扰新一次打印
            self.printNavigationGuard?.onSettled = nil
            self.printWebView?.navigationDelegate = nil
            self.printWebView?.stopLoading()
            self.printWebView = webView
            self.printNavigationGuard = navGuard
            // v2.2.07：正准备接手的这次调用；上一张还在排队的调用已经不可能再走到 presentPrint 了
            //（它的页面被停掉、下面的 then 闭包也不再给它加载），先按取消结算，不让调用方永远等。
            if let superseded = self.pendingPrintHtmlCall, superseded !== call {
                superseded.resolve(["ok": false, "error": "cancelled"])
            }
            self.pendingPrintHtmlCall = call
            navGuard.onSettled = { [weak self, weak webView] in
                guard let self, let webView, self.printWebView === webView else { return }
                // v2.2.07：打印面板接手后这次调用由 presentPrint 的 completion 负责结算，这里只摘掉排队标记。
                if self.pendingPrintHtmlCall === call { self.pendingPrintHtmlCall = nil }
                // v2.2.05：把这张 WebView 作为「本次打印拥有的实例」带进 presentPrint，
                // 面板关闭时按实例置空（见 presentPrint 的 completion）。
                self.presentPrint(call, jobName: jobName, ownedWebView: webView) { controller in
                    controller.printFormatter = webView.viewPrintFormatter()
                }
            }
            // v2.1.94：Fail-Closed——拿不到 WKContentRuleListStore 或规则编译失败时直接放弃打印。
            // 旧写法在两种失败下都继续 load()，等于把「没有任何子资源拦截」的页面当打印内容排版。
            // v2.2.05：失败回调里只在 printWebView 仍是本次这张时才置空——旧写法无条件置空，
            // 失败回来时另一次打印已经把 printWebView 换成新的，它就被顺手摘掉了引用（打印到一半被回收）。
            Self.installOfflineContentRules(on: config, then: { [weak self, weak webView] in
                // v2.2.07：规则表编译回来时这张 WebView 已经被下一次打印换掉的话，不要再用它 loadHTMLString——
                // 旧写法会白白加载一整张已废弃的页（内存 + CPU），加载完还会再弹一个打印面板。
                // 被换掉的那次调用已在上面按 cancelled 结算。
                guard let webView, self?.printWebView === webView else { return }
                webView.loadHTMLString(html, baseURL: nil)
            }) { [weak self, weak webView] message in
                if let owned = webView, self?.printWebView === owned {
                    self?.printWebView = nil
                    self?.printNavigationGuard = nil
                }
                // v2.2.07：失败回调用完就摘掉排队标记；已被下一次打印顶掉（已按 cancelled 结算）的旧调用不再重复 resolve。
                if self?.pendingPrintHtmlCall === call {
                    self?.pendingPrintHtmlCall = nil
                    call.resolve(["ok": false, "error": message])
                }
            }
        }
    }

    /// 离线内容规则表：打印页里任何 http(s) 子资源（图片、样式、字体、接口）一律拦截，只留 data:/about:。
    /// v2.1.94：规则表不可用或编译失败时走 `onFailure`，不继续加载页面（Fail-Closed）。
    private static func installOfflineContentRules(
        on config: WKWebViewConfiguration,
        then load: @escaping () -> Void,
        onFailure: @escaping (String) -> Void
    ) {
        let json = "[{\"trigger\":{\"url-filter\":\"^[a-zA-Z][a-zA-Z0-9+.-]*://\"},\"action\":{\"type\":\"block\"}}]"
        guard let store = WKContentRuleListStore.default() else {
            onFailure("离线内容规则不可用，已取消打印")
            return
        }
        store.compileContentRuleList(forIdentifier: "jh-print-offline", encodedContentRuleList: json) { list, error in
            DispatchQueue.main.async {
                guard let list else {
                    onFailure("离线内容规则编译失败，已取消打印：\(error?.localizedDescription ?? "未知错误")")
                    return
                }
                config.userContentController.add(list)
                load()
            }
        }
    }

    /// v2.2.05：`ownedWebView` 是本次打印真正拥有的离屏 WebView（`printHtml` 传自己的 `webView`，
    /// `printPdf` 传 `nil`）。面板关闭 / 失败时只有「当前 `printWebView` 仍是本次这张」才置空，
    /// 否则会把同一时刻另一次打印刚换上来的 WebView 摘掉引用（打印面板还开着，WebView 被回收）。
    private func presentPrint(_ call: CAPPluginCall, jobName: String, ownedWebView: WKWebView?, configure: @escaping (UIPrintInteractionController) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard UIPrintInteractionController.isPrintingAvailable else {
                // v2.2.07：这条早退路径以前只回报错误，离屏 WebView 与导航代理留在引用上；
                // 按实例与上面面板关闭的收尾同口径置空。
                if let owned = ownedWebView, self?.printWebView === owned {
                    self?.printWebView = nil
                    self?.printNavigationGuard = nil
                }
                call.resolve(["ok": false, "error": "此设备不支持打印"])
                return
            }
            // v2.2.11：面板必须有可见的宿主视图，且宿主身上不能已经挂着别的模态。
            // 旧代码直接拿 `UIPrintInteractionController.shared` 就 present：页面在后台 / App 刚被
            // 切走（viewIfLoaded?.window 为 nil）、或另一个模态（分享面板、生物识别遮罩）正开着时，
            // `present` 没有任何地方可展示，iOS 只打一行控制台警告、completion 永不回调，
            // 离屏 WebView 与 printNavigationGuard 还留在引用上，JS 那句 Promise 永久挂起。
            // 与下面的 `present` 返回 false 同一口径：按实例释放并当场结算。
            guard let presenter = self?.bridge?.viewController,
                  presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil else {
                if let owned = ownedWebView, self?.printWebView === owned {
                    self?.printWebView = nil
                    self?.printNavigationGuard = nil
                    if self?.pendingPrintHtmlCall === call { self?.pendingPrintHtmlCall = nil }
                }
                call.resolve(["ok": false, "error": "当前页面不在前台或正在显示其他面板，已取消打印"])
                return
            }
            let controller = UIPrintInteractionController.shared
            let info = UIPrintInfo(dictionary: nil)
            info.outputType = .general
            info.jobName = jobName
            controller.printInfo = info
            controller.printingItem = nil
            controller.printFormatter = nil
            configure(controller)
            let completion: UIPrintInteractionController.CompletionHandler = { [weak self] _, completed, error in
                // v2.1.94：打印面板一关就释放离屏 WKWebView 与导航代理。旧代码一直挂着这两个引用，
                // 下次打印只覆盖引用，上一张单据的 HTML 与 WebView 留在内存里（切到后台也不释放）。
                // v2.2.05：只在本次持有的 WebView 仍是当前引用时才置空（PDF 打印传 nil，不动 HTML 打印的那份）。
                DispatchQueue.main.async {
                    if let owned = ownedWebView, self?.printWebView === owned {
                        self?.printWebView = nil
                        self?.printNavigationGuard = nil
                    }
                }
                if let error = error {
                    call.resolve(["ok": false, "error": error.localizedDescription])
                } else {
                    call.resolve(completed ? ["ok": true] : ["ok": false, "error": "cancelled"])
                }
            }
            let presented: Bool
            if UIDevice.current.userInterfaceIdiom == .pad, let view = presenter.view {
                let rect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
                presented = controller.present(from: rect, in: view, animated: true, completionHandler: completion)
            } else {
                presented = controller.present(animated: true, completionHandler: completion)
            }
            // v2.2.08：present 返回 false 时 completion 不会回调，必须当场清理并结算调用，否则 JS 永远等
            if !presented {
                if let owned = ownedWebView, self?.printWebView === owned {
                    self?.printWebView = nil
                    self?.printNavigationGuard = nil
                    if self?.pendingPrintHtmlCall === call { self?.pendingPrintHtmlCall = nil }
                }
                call.resolve(["ok": false, "error": "无法打开系统打印面板"])
            }
        }
    }

    // MARK: - 打印 HTML 净化（v2.1.93）

    /// 打印用 HTML 净化：返回 nil 表示超过长度上限；否则返回删掉危险标签/属性与全部外链后的 HTML。
    /// 正则不是通用 HTML 解析器，但目标很窄——单据 HTML 只由本 App 的模板渲染器生成，
    /// 要挡的是「有人往备注等变量里塞标签」这一种情况，删净比容错重要。
    /// v2.1.93：清理循环到不动点。单次替换挡不住 `<scr<script>ipt>` 这类嵌套构造（删掉内层标签后外层残片
    /// 会重新拼成完整标签），也挡不住 `onerror=` 紧跟在引号/斜杠后的写法（旧正则只认空白）。
    static func sanitizePrintHtml(_ html: String) -> String? {
        guard html.count <= maxPrintHtmlChars else { return nil }
        var cleaned = html
        for _ in 0..<6 {
            let before = cleaned
            cleaned = sanitizePrintHtmlPass(cleaned)
            if cleaned == before { break }
        }
        return cleaned
    }

    private static let printStyleTagRegex = try! NSRegularExpression(
        pattern: "(?is)(<style\\b[^>]*>)(.*?)(</style\\s*>)",
        options: []
    )
    private static let printStyleAttrRegex = try! NSRegularExpression(
        pattern: "(?is)(?<![\\w-])(style\\s*=\\s*)(?:\"([^\"]*)\"|'([^']*)'|([^\\s>\"']+))",
        options: []
    )

    private static func normalizeCssText(_ css: String) -> String {
        // v2.1.94 / v2.1.96：先还原 CSS 转义（`\75rl(...)` / `ur\l(...)`），再剥离 CSS 注释（`u/**/rl(...)`）
        return unescapeCssEscapes(css).replacingOccurrences(
            of: "(?s)/\\*.*?\\*/",
            with: "",
            options: .regularExpression
        )
    }

    /// v2.2.53：仅在 `<style>` 块与内联 `style=` 属性内做 CSS 转义还原与注释剥离，避免误伤 HTML 正文中的反斜杠或注释字面量。
    private static func normalizePrintCss(_ html: String) -> String {
        var out = html
        let styleMatches = printStyleTagRegex.matches(in: out, range: NSRange(out.startIndex..., in: out))
        for match in styleMatches.reversed() {
            guard let fullRange = Range(match.range, in: out),
                  let openRange = Range(match.range(at: 1), in: out),
                  let bodyRange = Range(match.range(at: 2), in: out),
                  let closeRange = Range(match.range(at: 3), in: out) else { continue }
            let replacement = String(out[openRange]) + normalizeCssText(String(out[bodyRange])) + String(out[closeRange])
            out.replaceSubrange(fullRange, with: replacement)
        }
        let attrMatches = printStyleAttrRegex.matches(in: out, range: NSRange(out.startIndex..., in: out))
        for match in attrMatches.reversed() {
            guard let fullRange = Range(match.range, in: out),
                  let prefixRange = Range(match.range(at: 1), in: out) else { continue }
            let prefix = String(out[prefixRange])
            if let dqRange = Range(match.range(at: 2), in: out) {
                out.replaceSubrange(fullRange, with: prefix + "\"" + normalizeCssText(String(out[dqRange])) + "\"")
            } else if let sqRange = Range(match.range(at: 3), in: out) {
                out.replaceSubrange(fullRange, with: prefix + "'" + normalizeCssText(String(out[sqRange])) + "'")
            } else if let bareRange = Range(match.range(at: 4), in: out) {
                out.replaceSubrange(fullRange, with: prefix + normalizeCssText(String(out[bareRange])))
            }
        }
        return out
    }

    private static func sanitizePrintHtmlPass(_ html: String) -> String {
        var cleaned = normalizePrintCss(html)
        let tagPatterns = [
            "(?is)<script\\b[^>]*>.*?</script\\s*>",
            "(?is)<script\\b[^>]*/?>",
            "(?is)<iframe\\b[^>]*>.*?</iframe\\s*>",
            "(?is)<iframe\\b[^>]*/?>",
            "(?is)<frameset\\b[^>]*>.*?</frameset\\s*>",
            "(?is)<frame\\b[^>]*/?>",
            "(?is)<object\\b[^>]*>.*?</object\\s*>",
            // v2.1.94：自闭合/未闭合的 object 也要删（旧写法只认成对标签）
            "(?is)<object\\b[^>]*/?>",
            "(?is)<embed\\b[^>]*/?>",
            "(?is)<meta\\b[^>]*/?>",
            "(?is)<link\\b[^>]*/?>",
            "(?is)<base\\b[^>]*/?>",
        ]
        for pattern in tagPatterns {
            cleaned = cleaned.replacingOccurrences(of: pattern, with: "", options: .regularExpression)
        }
        // 内联事件属性（onload=、onerror=…）：边界改成「前面不是字母/数字/下划线/短横」，
        // 这样 `"onerror=`、`/onerror=` 这些紧跟引号或斜杠的写法也能命中，同时不会误伤 `donation=`。
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)(?<![\\w-])on[a-z]+\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)",
            with: "", options: .regularExpression
        )
        cleaned = cleaned.replacingOccurrences(of: "(?i)(javascript|vbscript)\\s*:", with: "", options: .regularExpression)
        // v2.1.94：srcset 直接清空。它是逗号分隔的候选列表，只要第一项是 data:image/，旧规则就把整串留下，
        // 后面的 `, https://evil/2x.png 2x` 照样会被加载。
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)(?<![\\w-])srcset\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)",
            with: "srcset=\"\"", options: .regularExpression
        )
        // v2.1.94：`<object data=...>` 的 data 属性也是 URL（object 标签已被上面删掉，这里兜住漏网写法）
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)(?<![\\w-])data\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)",
            with: "data=\"\"", options: .regularExpression
        )
        // 所有 URL 型属性（src/href/srcset/background/poster/action/formaction）只保留锚点与 data:image/，
        // 引号值与无引号值都要覆盖——`src=https://evil/x.png` 不带引号，旧正则完全没碰。
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)(src|href|srcset|background|poster|action|formaction)\\s*=\\s*(?!\\s*(?:\"\\s*(?:#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])|'\\s*(?:#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])))(\"[^\"]*\"|'[^']*')",
            with: "$1=\"\"", options: .regularExpression
        )
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)(src|href|srcset|background|poster|action|formaction)\\s*=\\s*(?!#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])([^\\s>\"']+)",
            with: "$1=\"\"", options: .regularExpression
        )
        // CSS：@import 会把外部样式表整份拉进来（还能再 @import 与被拦截的 url() 之外的东西）。
        // v2.1.94：尾分号改为可选——`<style>@import "x.css"</style>` 这种末尾不分号的写法旧规则漏掉。
        cleaned = cleaned.replacingOccurrences(
            of: "(?is)@import(?:\\s+|(?=['\"]))(?:url\\s*\\([^)]*\\)|\"[^\"]*\"|'[^']*'|[^;]*)\\s*;?",
            with: "", options: .regularExpression
        )
        // v2.1.94：image-set() 与 url() 同性质（可带外部地址），一并清掉
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)image-set\\s*\\([^)]*\\)",
            with: "none", options: .regularExpression
        )
        cleaned = cleaned.replacingOccurrences(
            of: "(?i)url\\s*\\(\\s*[\"']?(?!#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])[^)]*[\"']?\\s*\\)",
            with: "none", options: .regularExpression
        )
        return cleaned
    }

    /// v2.1.94：还原 CSS 十六进制转义（`\75` → `u`，可跟一个空白终止符）。
    /// 不还原的话，`\75rl(...)` 能绕过按字面 `url(` 匹配的规则，把外链交给 WebView 去取。
    /// 只处理「反斜杠 + 1~6 位十六进制」这一种形式，其他反斜杠原样保留。
    static func unescapeCssEscapes(_ value: String) -> String {
        guard value.contains("\\") else { return value }
        let scalars = Array(value.unicodeScalars)
        var out = ""
        var i = 0
        while i < scalars.count {
            let scalar = scalars[i]
            if scalar != "\\" || i + 1 >= scalars.count {
                out.unicodeScalars.append(scalar)
                i += 1
                continue
            }
            var j = i + 1
            var code: UInt32 = 0
            var digits = 0
            while j < scalars.count, digits < 6, let digit = cssHexDigit(scalars[j]) {
                code = code * 16 + digit
                j += 1
                digits += 1
            }
            if digits == 0 {
                // v2.1.96：CSS 里反斜杠可以转义**任意**字符（`ur\l(` 就是 `url(`）。旧写法把反斜杠原样输出，
                // 而下面的规则是按字面 `url(` 匹配的，浏览器解转义后拼出的 url( 就绕过了全部清洗。
                // 除换行（CSS 续行符，整对丢掉）外，一律去掉反斜杠、输出它后面的字面字符。
                let escaped = scalars[i + 1]
                if escaped != "\n", escaped != "\r", escaped != "\u{0C}" {
                    out.unicodeScalars.append(escaped)
                }
                i += 2
                continue
            }
            if j < scalars.count, isCssWhitespace(scalars[j]) { j += 1 }
            if code > 0, code <= 0x10FFFF, let restored = UnicodeScalar(code) {
                out.unicodeScalars.append(restored)
            }
            i = j
        }
        return out
    }

    private static func cssHexDigit(_ scalar: Unicode.Scalar) -> UInt32? {
        let value = scalar.value
        if value >= 0x30 && value <= 0x39 { return value - 0x30 }
        if value >= 0x61 && value <= 0x66 { return value - 0x61 + 10 }
        if value >= 0x41 && value <= 0x46 { return value - 0x41 + 10 }
        return nil
    }

    private static func isCssWhitespace(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return value == 0x20 || value == 0x09 || value == 0x0A || value == 0x0C || value == 0x0D
    }

    // MARK: - 工具

    /// 仅允许由原生设置路由创建的 bridge 实例测试或修改服务器地址。
    /// 不以 WKWebView.url 作第二次授权判断：SwiftUI 重建 Bridge 时该属性可能仍反映旧页面。
    private func requireLocalPage(_ call: CAPPluginCall, then action: @escaping () -> Void) {
        DispatchQueue.main.async { [weak self] in
            let setupBridgeAllowed = self?.isServerSettingsPageInstance ?? false
            let setupFlowStillActive = ServerStore.shared.canConfigureServerAddress
            guard setupBridgeAllowed, setupFlowStillActive else {
                CAPLog.print("JHNativePlugin: rejected server settings call (setupBridge=\(setupBridgeAllowed), setupFlow=\(setupFlowStillActive))")
                call.resolve([
                    "ok": false,
                    "code": "SERVER_SETTINGS_PAGE_REQUIRED",
                    "error": "服务器设置页状态已失效，请从 App 内重新打开设置页后再试"
                ])
                return
            }
            action()
        }
    }

    /// 敏感原生桥只供 App 内置 UI 使用；服务器内容不得读取 Keychain 中的 Bearer 会话令牌。
    private func requireBundledPage(_ call: CAPPluginCall, then action: @escaping () -> Void) {
        DispatchQueue.main.async { [weak self] in
            let currentURL = self?.bridge?.webView?.url
            guard currentURL?.scheme?.lowercased() == InstanceDescriptorDefaults.scheme,
                  currentURL?.host?.lowercased() == "localhost",
                  let path = currentURL?.path,
                  path == "/erp" || path.hasPrefix("/erp/") else {
                call.resolve(["ok": false, "error": "仅 App 内置界面可调用此功能"])
                return
            }
            action()
        }
    }

    private func decodeFile(_ call: CAPPluginCall) -> Data? {
        switch decodeFileDataOffMain(call) {
        case .success(let data): return data
        case .failure(let message):
            call.resolve(["ok": false, "error": message])
            return nil
        }
    }

    /// Swift 的标准 Result<Success, Failure> 要求 Failure 遵循 Error（String 不符合 Error），
    /// 使用专用枚举避免全局扩展 String: Error 并在 Swift 6 下保持零警告。
    private enum FileDecodeResult {
        case success(Data)
        case failure(String)
    }

    /// v2.1.97：只做解码、不回调的版本，供 `printPdfInternal` 在后台队列使用
    /// （`decodeFile` 会在失败时直接 resolve，放在后台线程调不安全）。
    private func decodeFileDataOffMain(_ call: CAPPluginCall) -> FileDecodeResult {
        guard let base64 = call.getString("base64") else {
            return .failure("文件内容为空或格式错误")
        }
        return decodeBase64OffMain(base64)
    }

    /// v2.1.98：纯 Swift 的 Base64 解码与大小校验（不读 CAPPluginCall、不碰 UI，可在后台队列调用）
    private func decodeBase64OffMain(_ base64: String) -> FileDecodeResult {
        let maxEncodedBytes = ((Self.maxFileBytes + 2) / 3) * 4
        if base64.utf8.count > maxEncodedBytes {
            let validCount = base64.utf8.reduce(0) { acc, b in
                (b == 0x20 || b == 0x0A || b == 0x0D || b == 0x09) ? acc : acc + 1
            }
            if validCount > maxEncodedBytes {
                return .failure("文件过大（超过 64MB）")
            }
        }
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters), !data.isEmpty else {
            return .failure("文件内容为空或格式错误")
        }
        guard data.count <= Self.maxFileBytes else {
            return .failure("文件过大（超过 64MB）")
        }
        return .success(data)
    }

    static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    static func extensionFor(_ mimeType: String?) -> String {
        switch (mimeType ?? "").lowercased() {
        case "application/zip": return "zip"
        case "application/pdf": return "pdf"
        case "image/png": return "png"
        case "image/jpeg": return "jpg"
        case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": return "xlsx"
        default: return "bin"
        }
    }

    static func safeFilename(_ name: String, fallbackExtension: String) -> String {
        let forbidden = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters)
        var cleaned = name.components(separatedBy: forbidden).joined(separator: "_").trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned.hasPrefix(".") { cleaned = "单据" + cleaned }
        if cleaned.count > 120 { cleaned = String(cleaned.prefix(120)) }
        if !cleaned.lowercased().hasSuffix("." + fallbackExtension) && fallbackExtension != "bin" {
            cleaned += "." + fallbackExtension
        }
        return cleaned
    }

    static func describe(_ error: Error) -> String {
        guard let urlError = error as? URLError else { return error.localizedDescription }
        switch urlError.code {
        case .appTransportSecurityRequiresSecureConnection:
            return "iOS 不允许用明文 http 连接公网地址，请改用 https://（局域网 IP 可用 http）"
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
             .serverCertificateHasUnknownRoot, .secureConnectionFailed, .clientCertificateRejected:
            return "HTTPS 证书无效或不受信任（自签名证书需先在 iPhone 上安装并信任）"
        case .timedOut:
            return "连接超时，请检查地址、端口和网络"
        case .cannotFindHost, .dnsLookupFailed:
            return "找不到该域名"
        case .cannotConnectToHost, .networkConnectionLost:
            return "无法连接到服务器（端口未开放、服务未启动，或未允许本地网络权限）"
        case .notConnectedToInternet:
            return "手机未联网"
        default:
            return urlError.localizedDescription
        }
    }
}

/// 禁用 HTTP 重定向跟随的 URLSession 任务代理（testServer 连通测试专用）。
/// 返回 completionHandler(nil) 表示不跟随 301/302/307，原始 3xx 响应直接交给
/// completion handler，与 Android 端 setInstanceFollowRedirects(false) 行为一致。
/// 无状态单例，可被并发 session 安全共用。
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    static let shared = NoRedirectDelegate()

    func urlSession(_ session: URLSession,
                    task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
