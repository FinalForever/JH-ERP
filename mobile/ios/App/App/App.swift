import SwiftUI
import Capacitor

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @ObservedObject private var serverStore = ServerStore.shared

    var body: some Scene {
        WindowGroup {
            CapacitorView()
                // 切换服务器 / 返回服务器时 generation 变化，重建视图控制器与 Capacitor Bridge
                .id(serverStore.generation)
                // 只忽略容器安全区（网页用 env(safe-area-inset-*) 自行避让刘海与底部横条）；
                // 不忽略键盘安全区，键盘弹出时由 SwiftUI 缩小 WebView，输入框不会被遮挡
                .ignoresSafeArea(.container, edges: .all)
                .background(Color(red: 13 / 255, green: 34 / 255, blue: 71 / 255))
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
