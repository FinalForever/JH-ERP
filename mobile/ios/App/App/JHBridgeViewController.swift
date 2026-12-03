import UIKit
import WebKit
import Capacitor

/// App 内置移动端界面（mobile/app，Vite 构建）入口为 `/erp/index.html`，页面切换使用 hash 路由（#/sales），
/// 资源均为带扩展名的 `/erp/assets/*` 文件。保留目录式路由兼容：无扩展名的 `/erp/...` 仍映射到该目录的 `index.html`，
/// 避免 CapacitorRouter 默认把所有无扩展名路径映射到 App 根目录 index.html（服务器设置页）。
private struct JHStaticExportRouter: Router {
    var basePath = ""

    func route(for path: String) -> String {
        let routePath = URL(fileURLWithPath: path).path
        if routePath == "/erp" || routePath == "/erp/" {
            return basePath + "/erp/index.html"
        }
        if routePath.hasPrefix("/erp/"), URL(fileURLWithPath: routePath).pathExtension.isEmpty {
            let directoryPath = routePath.hasSuffix("/") ? routePath : routePath + "/"
            return basePath + directoryPath + "index.html"
        }
        var capacitorRouter = CapacitorRouter()
        capacitorRouter.basePath = basePath
        return capacitorRouter.route(for: path)
    }
}

/// 嘉恒进销存 Capacitor 视图控制器：
/// 1. 运行时决定加载哪个服务器（Capacitor 的 server.url 本是编译期配置，这里按用户保存的地址覆盖）；
/// 2. 注册 App 内置原生插件 JHNative（打印、分享、服务器设置）；
/// 3. 以 WKUserScript 注入 window.erpMobile 桥（不受服务器 CSP 限制）。
///
/// 导航规则沿用 Capacitor：服务器同源与 App 内置页面在 WebView 内打开，其他域名的顶层导航交给系统浏览器（Safari）。
final class JHBridgeViewController: CAPBridgeViewController {
    private var isServerSettingsPageInstance = false

    override func router() -> Router {
        JHStaticExportRouter()
    }

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        // serverURL 只保留 Capacitor 本地 origin；首次保存服务器后用明确文件路径启动业务 UI。
        // 不能把 capacitor://localhost/erp/ 填进 serverURL：CapacitorRouter 对无扩展名路径会回落到根 index.html。
        let appStartPath = ServerStore.shared.activeAppStartPath
        isServerSettingsPageInstance = appStartPath == nil
        descriptor.serverURL = nil
        descriptor.appStartPath = appStartPath
        CAPLog.print("JHBridgeViewController: startup path=\(appStartPath ?? "/"), settingsPage=\(isServerSettingsPageInstance)")
        return descriptor
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        let nativePlugin = JHNativePlugin()
        // 将服务端地址设置权限绑定到本次原生选中的设置路由，而不是 WKWebView 可能滞后的 url。
        nativePlugin.setServerSettingsPageInstance(isServerSettingsPageInstance)
        bridge?.registerPluginInstance(nativePlugin)
        injectErpMobileBridge()
        // 安全区由网页 CSS（env(safe-area-inset-*)）处理，WebView 本身铺满屏幕
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.allowsBackForwardNavigationGestures = false
    }

    private func injectErpMobileBridge() {
        guard let scriptURL = Bundle.main.url(forResource: "erp-mobile-bridge", withExtension: "js", subdirectory: "public"),
              let source = try? String(contentsOf: scriptURL, encoding: .utf8),
              let controller = webView?.configuration.userContentController else {
            CAPLog.print("⚠️ 嘉恒进销存：未找到 public/erp-mobile-bridge.js，window.erpMobile 不可用")
            return
        }
        // 必须晚于 Capacitor 的 native-bridge（同在 documentStart，按添加顺序执行），以便使用 Capacitor.nativePromise
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }
}
