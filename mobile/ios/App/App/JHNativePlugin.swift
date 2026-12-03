import Foundation
import UIKit
import Capacitor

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
        CAPPluginMethod(name: "printPdf", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "printHtml", returnType: CAPPluginReturnPromise)
    ]
    private var isServerSettingsPageInstance = false

    func setServerSettingsPageInstance(_ isSettingsPage: Bool) {
        isServerSettingsPageInstance = isSettingsPage
    }

    /// 单个分享/打印文件上限（单据 PDF/PNG 通常远小于此值）
    private static let maxFileBytes = 50 * 1024 * 1024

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
        requireLocalPage(call) {
            call.resolve(["ok": true, "url": url.absoluteString])
            // 先回复 JS，再重建视图控制器（旧 WebView 会被销毁）
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                ServerStore.shared.save(url)
            }
        }
    }

    @objc func testServer(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let base = ServerStore.normalize(raw),
              let healthURL = URL(string: "api/health", relativeTo: base)?.absoluteURL else {
            call.resolve(["ok": false, "error": "服务器地址无效"])
            return
        }
        requireLocalPage(call) {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 8
            configuration.timeoutIntervalForResource = 10
            configuration.waitsForConnectivity = false
            let session = URLSession(configuration: configuration)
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

    // MARK: - 分享 / 保存

    @objc func shareFile(_ call: CAPPluginCall) {
        guard let data = decodeFile(call) else { return }
        let filename = Self.safeFilename(call.getString("filename") ?? "单据", fallbackExtension: Self.extensionFor(call.getString("mimeType")))
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("jh-share", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let fileURL = directory.appendingPathComponent(filename)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
        } catch {
            call.resolve(["ok": false, "error": "写入临时文件失败：\(error.localizedDescription)"])
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let presenter = self?.bridge?.viewController else {
                try? FileManager.default.removeItem(at: directory)
                call.resolve(["ok": false, "error": "界面未就绪"])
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
        guard let data = decodeFile(call) else { return }
        guard UIPrintInteractionController.canPrint(data) else {
            call.resolve(["ok": false, "error": "PDF 数据无效，无法打印"])
            return
        }
        presentPrint(call, jobName: call.getString("jobName") ?? "嘉恒进销存") { controller in
            controller.printingItem = data
        }
    }

    @objc func printHtml(_ call: CAPPluginCall) {
        guard let html = call.getString("html"), !html.isEmpty else {
            call.resolve(["ok": false, "error": "没有可打印的内容"])
            return
        }
        presentPrint(call, jobName: call.getString("jobName") ?? "嘉恒进销存") { controller in
            controller.printFormatter = UIMarkupTextPrintFormatter(markupText: html)
        }
    }

    private func presentPrint(_ call: CAPPluginCall, jobName: String, configure: @escaping (UIPrintInteractionController) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard UIPrintInteractionController.isPrintingAvailable else {
                call.resolve(["ok": false, "error": "此设备不支持打印"])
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
            let completion: UIPrintInteractionController.CompletionHandler = { _, completed, error in
                if let error = error {
                    call.resolve(["ok": false, "error": error.localizedDescription])
                } else {
                    call.resolve(completed ? ["ok": true] : ["ok": false, "error": "cancelled"])
                }
            }
            if UIDevice.current.userInterfaceIdiom == .pad, let view = self?.bridge?.viewController?.view {
                let rect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
                controller.present(from: rect, in: view, animated: true, completionHandler: completion)
            } else {
                controller.present(animated: true, completionHandler: completion)
            }
        }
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
        guard let base64 = call.getString("base64"),
              let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters), !data.isEmpty else {
            call.resolve(["ok": false, "error": "文件内容为空或格式错误"])
            return nil
        }
        guard data.count <= Self.maxFileBytes else {
            call.resolve(["ok": false, "error": "文件过大（超过 50MB）"])
            return nil
        }
        return data
    }

    static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    static func extensionFor(_ mimeType: String?) -> String {
        switch (mimeType ?? "").lowercased() {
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
