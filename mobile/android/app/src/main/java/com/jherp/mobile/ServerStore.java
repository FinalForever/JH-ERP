package com.jherp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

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
        String hostPart = host.toLowerCase(Locale.ROOT);
        if (hostPart.contains(":") && !hostPart.startsWith("[")) hostPart = "[" + hostPart + "]";
        return scheme + "://" + hostPart + (port > 0 ? ":" + port : "") + "/";
    }

    private static final Pattern IPV4 = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");

    /** 与 server-url.js isLocalNetworkHost 一致：私网 IP、.local、localhost、无点主机名、IPv6 ULA/链路本地。 */
    static boolean isLocalNetworkHost(String hostname) {
        if (hostname == null) return false;
        String host = hostname.toLowerCase(Locale.ROOT).replaceAll("^\\[|\\]$", "");
        if (host.isEmpty()) return false;
        if (host.equals("localhost") || host.endsWith(".local")) return true;
        if (!host.contains(".") && !host.contains(":")) return true;
        Matcher m = IPV4.matcher(host);
        if (m.matches()) {
            int a = Integer.parseInt(m.group(1));
            int b = Integer.parseInt(m.group(2));
            for (int i = 1; i <= 4; i++) if (Integer.parseInt(m.group(i)) > 255) return false;
            return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
                || (a == 100 && b >= 64 && b <= 127) || (a == 169 && b == 254);
        }
        if (host.contains(":")) return host.startsWith("fd") || host.startsWith("fc") || host.startsWith("fe80") || host.equals("::1");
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
}
