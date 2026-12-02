import UIKit
import WebKit
import Capacitor

/// 嘉恒进销存 Capacitor 视图控制器：
/// 1. 运行时决定加载哪个服务器（Capacitor 的 server.url 本是编译期配置，这里按用户保存的地址覆盖）；
/// 2. 注册 App 内置原生插件 JHNative（打印、分享、服务器设置）；
/// 3. 以 WKUserScript 注入 window.erpMobile 桥（不受服务器 CSP 限制）。
///
/// 导航规则沿用 Capacitor：服务器同源与 App 内置页面在 WebView 内打开，其他域名的顶层导航交给系统浏览器（Safari）。
final class JHBridgeViewController: CAPBridgeViewController {

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        // super 返回默认描述（读取 App/capacitor.config.json）；未配置服务器或用户要求切换时加载内置设置页
        descriptor.serverURL = ServerStore.shared.activeServerURL
        return descriptor
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(JHNativePlugin())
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
