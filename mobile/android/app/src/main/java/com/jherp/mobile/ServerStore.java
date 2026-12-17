package com.jherp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * 嘉恒进销存 Android：保存用户自建服务器地址（与 iOS ServerStore.swift 规则一致）。
 *
 * - 地址保存在 SharedPreferences（仅本机）；API 会话令牌由 {@link TokenStore} 用 Android Keystore 加密保存。
 * - showSetup 仅在本次运行内有效：用户点了「切换服务器」或尚未配置时显示 App 内置设置页（www/index.html）。
 * - 服务器地址只作为 API 目的地；业务界面固定从 App 内置的 https://localhost/erp/index.html 加载。
 */
final class ServerStore {

    static final String LOCAL_ORIGIN = "https://localhost";
    static final String APP_START_URL = LOCAL_ORIGIN + "/erp/index.html";
    static final String SETUP_URL = LOCAL_ORIGIN + "/index.html";

    private static final String PREFS = "jh_server";
    private static final String KEY_SERVER = "jh.serverUrl";
    private static volatile boolean showSetup = false;

    private ServerStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static String savedServerUrl(Context context) {
        String value = prefs(context).getString(KEY_SERVER, null);
        return value == null || value.isEmpty() ? null : value;
    }

    /** 只在尚未配置或用户明确打开设置页时允许修改服务器地址。 */
    static boolean canConfigureServerAddress(Context context) {
        return savedServerUrl(context) == null || showSetup;
    }

    /** 当前应加载的本地页面：已配置服务器且不在设置流程中 → 业务界面；否则 → 设置页。 */
    static String startUrl(Context context) {
        return (!showSetup && savedServerUrl(context) != null) ? APP_START_URL : SETUP_URL;
    }

    static void save(Context context, String normalizedUrl) {
        String previous = savedServerUrl(context);
        if (previous == null || !previous.equals(normalizedUrl)) {
            TokenStore.clear(context);
            BiometricCredentialStore.clear(context);
        }
        prefs(context).edit().putString(KEY_SERVER, normalizedUrl).apply();
        showSetup = false;
    }

    static void openSetup() {
        showSetup = true;
    }

    static boolean returnToServer(Context context) {
        if (savedServerUrl(context) == null) return false;
        showSetup = false;
        return true;
    }

    /**
     * 与 mobile/www/server-url.js、iOS ServerStore.normalize 一致：只允许 http/https，
     * 不允许账号密码、查询参数、片段与路径；统一保存为 scheme://host[:port]/（带末尾斜杠）。
     */
    static String normalize(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 2048 || trimmed.contains("?") || trimmed.contains("#")) return null;
        Uri uri;
        try {
            uri = Uri.parse(trimmed);
        } catch (Exception e) {
            return null;
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) return null;
        String host = uri.getHost();
        if (host == null || host.isEmpty() || uri.getUserInfo() != null) return null;
        String path = uri.getEncodedPath();
        if (path != null && !path.isEmpty() && !path.equals("/")) return null;
        int port = uri.getPort();
        if (port != -1 && (port < 1 || port > 65535)) return null;
        String authority = uri.getEncodedAuthority();
        if (port == -1 && authority != null) {
            int colon = authority.lastIndexOf(':');
            int bracket = authority.lastIndexOf(']');
            if (colon > bracket) return null;
        }
        String hostPart = host.toLowerCase(Locale.ROOT);
        if (hostPart.contains(":") && !hostPart.startsWith("[")) hostPart = "[" + hostPart + "]";
        return scheme + "://" + hostPart + (port > 0 ? ":" + port : "") + "/";
    }

    /**
     * v2.1.94：每段一律不带前导零（`0` 或 `1`–`999`）。旧写法 `\d{1,3}` 会放行 `0192.168.1.1`：
     * 我们按十进制读成 192.168.1.1（判为私网、给明文 http 与自签证书豁免），而系统解析器按八进制读成
     * 130.168.1.1（公网）——同一串地址两边指向不同主机，就是绕过。带前导零的形式现在一律不认作局域网地址。
     */
    private static final Pattern IPV4 = Pattern.compile("^(0|[1-9]\\d{0,2})\\.(0|[1-9]\\d{0,2})\\.(0|[1-9]\\d{0,2})\\.(0|[1-9]\\d{0,2})$");
    /** v2.1.94：IPv6 ULA（fc00::/7）与链路本地（fe80::/10）要按完整 4 位首组加冒号判定 */
    private static final Pattern IPV6_ULA = Pattern.compile("^f[cd][0-9a-f]{2}:");
    private static final Pattern IPV6_LINK_LOCAL = Pattern.compile("^fe[89ab][0-9a-f]:");
    /** v2.1.94：纯十进制（2130706433）与十六进制（0x7f000001）主机名不能被当成「无点局域网主机名」 */
    private static final Pattern DECIMAL_HOST = Pattern.compile("^\\d+$");
    private static final Pattern HEX_HOST = Pattern.compile("^0x[0-9a-f]+$");

    /** 与 server-url.js isLocalNetworkHost 一致：私网 IP、.local、localhost、无点主机名、IPv6 ULA/链路本地。 */
    static boolean isLocalNetworkHost(String hostname) {
        if (hostname == null) return false;
        String host = hostname.toLowerCase(Locale.ROOT).replaceAll("^\\[|\\]$", "");
        if (host.isEmpty()) return false;
        if (host.equals("localhost") || host.endsWith(".local")) return true;
        if (!host.contains(".") && !host.contains(":")) {
            // v2.1.94：无点主机名（局域网 DNS）放行，但纯数字/0x 十六进制形式其实是 IPv4 的另一种写法
            // （2130706433 / 0x7f000001 = 127.0.0.1），Uri.parse 不会把它归一化；旧代码一律当内网主机，
            // 于是明文 http 与自签证书都会对「实际指向公网地址」的数字主机名放行。
            return !DECIMAL_HOST.matcher(host).matches() && !HEX_HOST.matcher(host).matches();
        }
        Matcher m = IPV4.matcher(host);
        if (m.matches()) {
            int a = Integer.parseInt(m.group(1));
            int b = Integer.parseInt(m.group(2));
            for (int i = 1; i <= 4; i++) if (Integer.parseInt(m.group(i)) > 255) return false;
            return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
                || (a == 100 && b >= 64 && b <= 127) || (a == 169 && b == 254);
        }
        // v2.1.94：旧写法 startsWith("fd")/startsWith("fe80") 过宽也过窄——`fdzz::1` 这类非地址会被当成
        // 局域网，而 fe90::/fea0::/feb0::（同属链路本地 fe80::/10）反而落不进来。按完整首组加冒号匹配。
        if (host.contains(":")) {
            return IPV6_ULA.matcher(host).find() || IPV6_LINK_LOCAL.matcher(host).find() || host.equals("::1");
        }
        return false;
    }

    /** 与 iOS ATS（NSAllowsLocalNetworking）对齐：明文 http 只允许局域网地址，公网必须 https。 */
    static String cleartextPolicyError(String normalizedUrl) {
        Uri uri = Uri.parse(normalizedUrl);
        if ("http".equals(uri.getScheme()) && !isLocalNetworkHost(uri.getHost())) {
            return "公网地址请使用 https://（明文 http 仅允许局域网 IP、.local 或局域网主机名）";
        }
        return null;
    }

    /**
     * v2.1.93：WebView 请求层的明文策略（与 {@link #cleartextPolicyError} 同口径）。
     * Android 网络安全配置无法按私网 IP 段限制明文，所以「允许明文」必须由请求层再拦一次：
     * 页面里的外链图片 / 脚本 / 表单若是公网 `http://`，一律不发出、返回空响应。
     */
    static boolean blockedCleartextRequest(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme)) return false;
        return !isLocalNetworkHost(uri.getHost());
    }

    private static volatile SSLSocketFactory localSelfSignedSocketFactory;

    /**
     * v2.1.93：局域网自签名 HTTPS 的兼容工厂，**只允许**对手机所在局域网地址使用。
     *
     * v2.1.93 起，网络安全配置不再把「用户安装的 CA」当成公网 HTTPS 的信任锚（见
     * res/xml/network_security_config.xml），自建服务器的自签名证书因此需要在局域网兜底：
     * 根据主机名判定（{@link #isLocalNetworkHost}）后由调用方（JHNativePlugin.testServer）切换到这个工厂，
     * 公网地址永远不会走到这里；HTTPS 主机名校验也只在局域网地址上放宽。
     */
    static SSLSocketFactory localSelfSignedSocketFactory() throws Exception {
        SSLSocketFactory factory = localSelfSignedSocketFactory;
        if (factory != null) return factory;
        synchronized (ServerStore.class) {
            if (localSelfSignedSocketFactory != null) return localSelfSignedSocketFactory;
            TrustManager[] trustManagers = new TrustManager[] {
                new X509TrustManager() {
                    @Override
                    public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                    @Override
                    public void checkServerTrusted(X509Certificate[] chain, String authType) throws java.security.cert.CertificateException {
                        if (chain == null || chain.length == 0 || chain[0] == null) {
                            throw new java.security.cert.CertificateException("Server certificate missing");
                        }
                        chain[0].checkValidity();
                    }

                    @Override
                    public X509Certificate[] getAcceptedIssuers() {
                        return new X509Certificate[0];
                    }
                }
            };
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, trustManagers, new SecureRandom());
            localSelfSignedSocketFactory = context.getSocketFactory();
            return localSelfSignedSocketFactory;
        }
    }
}
