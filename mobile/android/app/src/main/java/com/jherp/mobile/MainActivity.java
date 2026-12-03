package com.jherp.mobile;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

/**
 * 嘉恒进销存 Android 入口：
 * 1. 注册 App 内置原生插件 JHNative（服务器设置、令牌、分享、打印）；
 * 2. 已保存服务器地址时直接进入内置业务界面 https://localhost/erp/index.html，否则停留在设置页（www/index.html）；
 * 3. window.erpMobile 桥由页面内 <script src="/erp-mobile-bridge.js"> 加载（Capacitor 原生桥之后执行）。
 *
 * 硬件返回键由 erp-mobile-bridge.js 监听 @capacitor/app 的 backButton 事件处理：SPA 内后退，首页时退出 App。
 */
public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(JHNativePlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (bridge == null) return;
        WebView webView = bridge.getWebView();
        String start = ServerStore.startUrl(this);
        if (savedInstanceState == null && webView != null && !start.equals(ServerStore.SETUP_URL)) {
            webView.loadUrl(start);
        }
    }
}
