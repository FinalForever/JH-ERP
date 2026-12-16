package com.jherp.mobile;

import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;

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
        // v2.1.93：服务器地址是运行时才确定的，Android 网络安全配置又无法按私网 IP 段限制明文，
        // 所以在 WebView 请求层再拦一次（见 LocalNetworkWebViewClient）。
        bridge.setWebViewClient(new LocalNetworkWebViewClient(bridge));
        WebView webView = bridge.getWebView();
        String start = ServerStore.startUrl(this);
        if (savedInstanceState == null && webView != null && !start.equals(ServerStore.SETUP_URL)) {
            webView.loadUrl(start);
        }
    }

    /**
     * v2.1.93：只放行局域网明文的 WebView 客户端。
     *
     * - 请求层：非局域网 `http://` 的子资源返回空响应、顶层跳转直接拒绝（公网必须 https）；
     * - 证书层：`onReceivedSslError` 只对局域网地址的「自签名 / 未知 CA」（SSL_UNTRUSTED）放行，
     *   过期、域名不符等一律取消——`network_security_config` 已不再把用户安装的 CA 当成公网 HTTPS
     *   的信任锚，这里只补回局域网自建服务器的那一种情况。
     */
    static class LocalNetworkWebViewClient extends BridgeWebViewClient {

        LocalNetworkWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request == null ? null : request.getUrl();
            if (ServerStore.blockedCleartextRequest(url)) return blockedCleartext();
            return super.shouldInterceptRequest(view, request);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request == null ? null : request.getUrl();
            if (ServerStore.blockedCleartextRequest(url)) return true;
            return super.shouldOverrideUrlLoading(view, request);
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // v2.1.94：只放行「证书由本机局域网自签」这一种情况。旧写法只看 primaryError == SSL_UNTRUSTED，
            // 混合错误（同时过期/域名不匹配/尚未生效）也会被放过；现在要求 UNTRUSTED 成立且其它错误一个都没有。
            // 另外 error.getUrl() 可能为 null，旧代码 Uri.parse 前只判了 error，null URL 会被当成空主机名处理。
            if (error == null) {
                handler.cancel();
                return;
            }
            boolean onlyUntrusted = error.hasError(SslError.SSL_UNTRUSTED)
                && !error.hasError(SslError.SSL_EXPIRED)
                && !error.hasError(SslError.SSL_IDMISMATCH)
                && !error.hasError(SslError.SSL_NOTYETVALID)
                && !error.hasError(SslError.SSL_DATE_INVALID)
                && !error.hasError(SslError.SSL_INVALID);
            String rawUrl = error.getUrl();
            String host = null;
            if (rawUrl != null && !rawUrl.isEmpty()) {
                Uri url = Uri.parse(rawUrl);
                host = url == null ? null : url.getHost();
            }
            if (onlyUntrusted && host != null && !host.isEmpty() && ServerStore.isLocalNetworkHost(host)) {
                handler.proceed();
                return;
            }
            handler.cancel();
        }

        private static WebResourceResponse blockedCleartext() {
            return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
        }
    }
}
