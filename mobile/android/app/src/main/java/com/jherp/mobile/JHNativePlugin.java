package com.jherp.mobile;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ActivityNotFoundException;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintDocumentInfo;
import android.print.PrintJob;
import android.print.PrintManager;
import android.util.Base64;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.fragment.app.FragmentActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.SSLException;
import org.json.JSONObject;

/**
 * 嘉恒进销存 App 内置原生插件（JS 名 JHNative），与 iOS JHNativePlugin.swift 方法签名一致，供 window.erpMobile 调用。
 *
 * | 方法 | 说明 |
 * | --- | --- |
 * | getServerUrl | 读取已保存服务器地址 |
 * | saveServerUrl | 保存地址并进入业务界面（仅 App 内置设置页可调用） |
 * | testServer | 请求 <服务器>/api/health 测试连通（仅内置设置页可调用） |
 * | returnToServer / openServerSettings | 返回服务器 / 打开设置页（切换服务器） |
 * | getAuthContext / saveAuthContext / clearAuthContext | 移动 API 令牌（Android Keystore 加密保存） |
 * | shareFile | Android 系统分享（微信、QQ、保存到文件…） |
 * | printPdf / printHtml | Android 系统打印（PrintManager） |
 * | openExternalUrl | 系统浏览器打开外部链接 |
 * | getAppInfo | 版本号与构建号 |
 * | biometricStatus / biometricAuthenticate | v2.1.16 生物识别解锁：BiometricPrompt 指纹 / 人脸（可回退设备 PIN / 图案 / 密码） |
 * | getBiometricLock / setBiometricLock | v2.1.16 生物识别解锁开关与回到前台的宽限时间（SharedPreferences，本机） |
 */
@CapacitorPlugin(name = "JHNative")
public class JHNativePlugin extends Plugin {

    private static final int MAX_FILE_BYTES = 64 * 1024 * 1024;
    /** v2.1.93：printHtml 的 HTML 上限（打印只排版文字与内联图片，超过这个量级一定不是正常单据） */
    private static final int MAX_PRINT_HTML_CHARS = 1_000_000;
    /**
     * v2.1.96：打印内联图片只认**位图** data URL。
     * `data:image/svg+xml` 是带脚本的文档（SVG 里可以写 <script> 与 on* 事件），
     * 旧写法按 `data:image/` 前缀整类放行，等于把一段可执行内容递给了离屏 WebView。
     * 正则里的白名单与这个前缀表必须同时改（两处都在这一个文件里）。
     */
    private static final String[] INLINE_BITMAP_DATA_URL_PREFIXES = {
        "data:image/png;", "data:image/png,", "data:image/jpeg;", "data:image/jpeg,",
        "data:image/jpg;", "data:image/jpg,", "data:image/gif;", "data:image/gif,",
        "data:image/webp;", "data:image/webp,", "data:image/bmp;", "data:image/bmp,",
    };
    private static final long MAX_ZIP_TRANSFER_BYTES = 1024L * 1024L * 1024L;
    private static final int MAX_ZIP_CHUNK_BYTES = 1024 * 1024;
    /** v2.1.93：同时进行的 ZIP 分享会话上限（每个最多 1 GiB 临时文件） */
    private static final int MAX_CONCURRENT_ZIP_TRANSFERS = 2;
    /** v2.1.93：ZIP 分享会话空闲超时（与 iOS zipTransferIdleTimeout 一致） */
    private static final long ZIP_SHARE_IDLE_TIMEOUT_MS = 5 * 60 * 1000L;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, ZipShareTransfer> zipShareTransfers = new ConcurrentHashMap<>();
    /** printHtml 的离屏 WebView 需在打印期间保持引用，避免被回收 */
    private WebView printWebView;
    /**
     * v2.2.07：还在等这份离屏 WebView 加载完成（onPageFinished 之前）的 printHtml 调用。
     * 旧写法不记调用：下一次 printHtml 把上一张 WebView 直接 destroy，上一张的 onPageFinished 永远不会来，
     * JS 侧的 await 就一直挂着；这里在无条件释放时按现有取消格式结算掉。
     */
    private PluginCall pendingPrintHtmlCall;

    private static final class ZipShareTransfer {
        final String transferId;
        final File directory;
        final File file;
        final String title;
        final long expectedBytes;
        long receivedBytes;
        int nextSequence;
        long lastActivityAt;

        ZipShareTransfer(String transferId, File directory, File file, String title, long expectedBytes) {
            this.transferId = transferId;
            this.directory = directory;
            this.file = file;
            this.title = title;
            this.expectedBytes = expectedBytes;
            this.lastActivityAt = System.currentTimeMillis();
        }
    }

    // ------------------------------------------------------------------ 服务器地址

    @PluginMethod
    public void getServerUrl(PluginCall call) {
        String url = ServerStore.savedServerUrl(getContext());
        JSObject result = new JSObject();
        result.put("url", url == null ? "" : url);
        call.resolve(result);
    }

    @PluginMethod
    public void saveServerUrl(PluginCall call) {
        String url = ServerStore.normalize(call.getString("url"));
        if (url == null) {
            resolveError(call, "服务器地址无效：只允许 http:// 或 https://，且不能包含路径、参数或账号密码");
            return;
        }
        String policy = ServerStore.cleartextPolicyError(url);
        if (policy != null) {
            resolveError(call, policy);
            return;
        }
        requireLocalPage(call, () -> {
            ServerStore.save(getContext(), url);
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("url", url);
            call.resolve(result);
            // 落盘完成再回复 JS，延迟 150ms 切换到业务界面
            main.postDelayed(() -> loadLocal(ServerStore.APP_START_URL), 150);
        });
    }

    @PluginMethod
    public void testServer(PluginCall call) {
        String base = ServerStore.normalize(call.getString("url"));
        if (base == null) {
            resolveError(call, "服务器地址无效");
            return;
        }
        String policy = ServerStore.cleartextPolicyError(base);
        if (policy != null) {
            resolveError(call, policy);
            return;
        }
        requireLocalPage(call, () -> runIo(call, () -> {
            HttpURLConnection connection = null;
            try {
                connection = openHealthConnection(base, false);
                int status = connection.getResponseCode();
                String body = status >= 200 && status < 400 ? readAll(connection.getInputStream(), 64 * 1024) : "";
                boolean healthy = false;
                try {
                    healthy = "ok".equals(new JSONObject(body).optString("status"));
                } catch (Exception ignored) {}
                JSObject result = new JSObject();
                result.put("status", status);
                if (status == 200 && healthy) {
                    result.put("ok", true);
                } else if (status == 200) {
                    result.put("ok", false);
                    result.put("error", "该地址不是嘉恒进销存服务器（/api/health 返回内容不符）");
                } else {
                    result.put("ok", false);
                    result.put("error", "服务器返回 HTTP " + status + "（数据库未就绪或地址不正确）");
                }
                call.resolve(result);
            } catch (Exception e) {
                // v2.1.93：局域网自签名 HTTPS 兜底——公网 HTTPS 不再信任用户安装的 CA（见
                // res/xml/network_security_config.xml），自建服务器的自签名证书只能在这里按主机名放行。
                // 先断开，再只用「局域网专用 SSL 工厂」重试一次；公网地址不会进入这个分支。
                if (connection != null) connection.disconnect();
                connection = null;
                if (isSslTrustFailure(e) && ServerStore.isLocalNetworkHost(Uri.parse(base).getHost())) {
                    try {
                        connection = openHealthConnection(base, true);
                        int status = connection.getResponseCode();
                        String body = status >= 200 && status < 400 ? readAll(connection.getInputStream(), 64 * 1024) : "";
                        boolean healthy = false;
                        try {
                            healthy = "ok".equals(new JSONObject(body).optString("status"));
                        } catch (Exception ignored) {}
                        JSObject result = new JSObject();
                        result.put("status", status);
                        result.put("ok", status == 200 && healthy);
                        if (status != 200 || !healthy) {
                            result.put("error", status == 200 ? "该地址不是嘉恒进销存服务器（/api/health 返回内容不符）" : "服务器返回 HTTP " + status);
                        }
                        call.resolve(result);
                        return;
                    } catch (Exception ignored) {
                        // 兜底也失败：按原始错误上报
                    } finally {
                        if (connection != null) connection.disconnect();
                        connection = null;
                    }
                }
                resolveError(call, describe(e));
            } finally {
                if (connection != null) connection.disconnect();
            }
        }));
    }

    /** 健康检查连接（与旧实现逐项一致）；localSelfSigned=true 时使用局域网自签名 SSL 工厂。 */
    private HttpURLConnection openHealthConnection(String base, boolean localSelfSigned) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(base + "api/health").openConnection();
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(8000);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("X-JH-Client", "jh-mobile-android/" + appVersion(getContext()));
        if (localSelfSigned && connection instanceof javax.net.ssl.HttpsURLConnection) {
            javax.net.ssl.HttpsURLConnection https = (javax.net.ssl.HttpsURLConnection) connection;
            https.setSSLSocketFactory(ServerStore.localSelfSignedSocketFactory());
        }
        return connection;
    }

    /** 证书信任失败（自签名 / 未知 CA）——不含超时、DNS、连接被拒。 */
    private static boolean isSslTrustFailure(Throwable error) {
        Throwable current = error;
        while (current != null) {
            if (current instanceof javax.net.ssl.SSLHandshakeException || current instanceof java.security.cert.CertificateException) return true;
            current = current.getCause();
        }
        return false;
    }

    @PluginMethod
    public void returnToServer(PluginCall call) {
        if (!ServerStore.returnToServer(getContext())) {
            JSObject result = new JSObject();
            result.put("ok", false);
            call.resolve(result);
            return;
        }
        resolveOk(call);
        main.postDelayed(() -> loadLocal(ServerStore.APP_START_URL), 100);
    }

    @PluginMethod
    public void openServerSettings(PluginCall call) {
        // v2.1.93：只允许 App 内置业务界面与内置错误页（/error.html）把 WebView 切到设置页——
        // 服务器页面（远程内容）仍不得引导用户修改服务器地址。
        main.post(() -> {
            String path = currentLocalPath();
            if (path == null || !(path.equals("/erp") || path.startsWith("/erp/") || path.equals("/error.html"))) {
                resolveError(call, "仅 App 内置界面可调用此功能");
                return;
            }
            ServerStore.openSetup();
            resolveOk(call);
            main.postDelayed(() -> loadLocal(ServerStore.SETUP_URL), 100);
        });
    }

    // ------------------------------------------------------------------ 令牌

    @PluginMethod
    public void getAuthContext(PluginCall call) {
        requireBundledPage(call, () -> {
            Context ctx = getContext();
            JSObject result = new JSObject();
            result.put("sessionToken", nz(TokenStore.read(ctx, "session")));
            result.put("elevatedToken", nz(TokenStore.read(ctx, "elevated")));
            result.put("systemInitToken", nz(TokenStore.read(ctx, "system-init")));
            call.resolve(result);
        });
    }

    @PluginMethod
    public void saveAuthContext(PluginCall call) {
        requireBundledPage(call, () -> {
            Context ctx = getContext();
            JSObject data = call.getData();
            if (data.has("sessionToken")) TokenStore.write(ctx, optString(data, "sessionToken"), "session");
            if (data.has("elevatedToken")) TokenStore.write(ctx, optString(data, "elevatedToken"), "elevated");
            if (data.has("systemInitToken")) TokenStore.write(ctx, optString(data, "systemInitToken"), "system-init");
            resolveOk(call);
        });
    }

    @PluginMethod
    public void clearAuthContext(PluginCall call) {
        requireBundledPage(call, () -> {
            TokenStore.clear(getContext());
            resolveOk(call);
        });
    }

    // ------------------------------------------------------------------ 外部链接 / 应用信息

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String raw = call.getString("url");
        Uri uri = raw == null ? null : Uri.parse(raw);
        String scheme = uri == null || uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (uri == null || uri.getHost() == null || (!scheme.equals("http") && !scheme.equals("https"))) {
            resolveError(call, "仅允许在系统浏览器中打开 HTTP(S) 链接");
            return;
        }
        requireBundledPage(call, () -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                resolveOk(call);
            } catch (ActivityNotFoundException e) {
                resolveError(call, "无法打开链接（未找到浏览器）");
            }
        });
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        JSObject result = new JSObject();
        result.put("version", appVersion(getContext()));
        result.put("build", String.valueOf(appBuild(getContext())));
        result.put("platform", "android");
        call.resolve(result);
    }

    // ------------------------------------------------------------------ 生物识别直接登录（v2.1.27）

    @PluginMethod
    public void biometricLoginStatus(PluginCall call) {
        requireBundledPage(call, () -> {
            Context context = getContext();
            int status = BiometricCredentialStore.availability(context);
            boolean available = status == BiometricManager.BIOMETRIC_SUCCESS;
            String reason = "";
            if (!available) {
                if (status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED) reason = "请先在系统设置中录入指纹或面容";
                else if (status == BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE) reason = "设备没有可用的强生物识别硬件";
                else if (status == BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED) reason = "系统需要安全更新后才能使用生物识别直登";
                else reason = "设备暂时无法使用强生物识别直登";
            }
            JSObject result = new JSObject();
            result.put("available", available);
            result.put("enabled", BiometricCredentialStore.enabled(context));
            result.put("biometryType", biometricStatusPayload().optString("biometryType", "none"));
            result.put("reason", reason);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void saveBiometricLoginCredential(PluginCall call) {
        requireBundledPage(call, () -> {
            String serverUrl = ServerStore.normalize(call.getString("serverUrl"));
            String currentServer = ServerStore.savedServerUrl(getContext());
            String account = call.getString("account", "").trim();
            String username = call.getString("username", "").trim();
            String password = call.getString("password", "");
            if (serverUrl == null || !serverUrl.equals(currentServer) || account.isEmpty() || account.length() > 254
                || username.isEmpty() || username.length() > 128 || password.isEmpty() || password.length() > 128) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "INVALID_INPUT");
                result.put("error", "登录信息无效，或服务器地址已变更");
                call.resolve(result);
                return;
            }
            Context context = getContext().getApplicationContext();
            int availability = BiometricCredentialStore.availability(context);
            if (availability != BiometricManager.BIOMETRIC_SUCCESS) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "UNAVAILABLE");
                result.put("error", "当前设备没有可用的强生物识别");
                call.resolve(result);
                return;
            }
            Activity activity = getActivity();
            if (!(activity instanceof FragmentActivity) || activity.isFinishing()) {
                resolveError(call, "当前界面无法发起生物识别");
                return;
            }
            final BiometricCredentialStore.Operation operation;
            try {
                operation = BiometricCredentialStore.prepareEncrypt(context);
            } catch (Exception e) {
                resolveError(call, "无法建立本机安全密钥，请检查系统锁屏设置");
                return;
            }
            final AtomicBoolean settled = new AtomicBoolean(false);
            BiometricPrompt prompt = new BiometricPrompt((FragmentActivity) activity, ContextCompat.getMainExecutor(context),
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult authResult) {
                        if (!settled.compareAndSet(false, true)) return;
                        try {
                            if (authResult.getCryptoObject() == null || authResult.getCryptoObject().getCipher() == null) throw new IllegalStateException("生物识别未授权加密操作");
                            JSONObject payload = new JSONObject();
                            payload.put("serverUrl", serverUrl);
                            payload.put("account", account);
                            payload.put("username", username);
                            payload.put("password", password);
                            BiometricCredentialStore.save(context, new BiometricCredentialStore.Operation(operation.alias, authResult.getCryptoObject().getCipher()), payload.toString());
                            resolveOk(call);
                        } catch (Exception e) {
                            BiometricCredentialStore.discardOperation(operation);
                            JSObject result = new JSObject();
                            result.put("ok", false);
                            result.put("code", "SAVE_FAILED");
                            result.put("error", "无法安全保存本机登录凭据");
                            call.resolve(result);
                        }
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, CharSequence errString) {
                        if (!settled.compareAndSet(false, true)) return;
                        BiometricCredentialStore.discardOperation(operation);
                        boolean cancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED
                            || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON || errorCode == BiometricPrompt.ERROR_CANCELED;
                        JSObject result = new JSObject();
                        result.put("ok", false);
                        result.put("code", cancelled ? "CANCELLED" : "AUTH_FAILED");
                        result.put("error", cancelled ? "cancelled" : String.valueOf(errString));
                        call.resolve(result);
                    }
                });
            BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle("开启生物识别直接登录")
                .setSubtitle("验证以加密保存此设备的登录凭据")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .setNegativeButtonText("取消")
                .setConfirmationRequired(false)
                .build();
            try {
                prompt.authenticate(info, new BiometricPrompt.CryptoObject(operation.cipher));
            } catch (Exception e) {
                if (settled.compareAndSet(false, true)) {
                    BiometricCredentialStore.discardOperation(operation);
                    resolveError(call, "无法发起生物识别：" + e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void getBiometricLoginCredential(PluginCall call) {
        requireBundledPage(call, () -> {
            String serverUrl = ServerStore.normalize(call.getString("serverUrl"));
            if (serverUrl == null || !serverUrl.equals(ServerStore.savedServerUrl(getContext()))) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "SERVER_MISMATCH");
                result.put("error", "服务器地址已变更，请先使用密码登录");
                call.resolve(result);
                return;
            }
            Context context = getContext().getApplicationContext();
            if (!BiometricCredentialStore.enabled(context)) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "NO_CREDENTIAL");
                result.put("error", "没有可用的生物识别登录凭据");
                call.resolve(result);
                return;
            }
            final BiometricCredentialStore.Operation operation;
            try {
                operation = BiometricCredentialStore.prepareDecrypt(context);
            } catch (Exception e) {
                BiometricCredentialStore.clear(context);
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "CREDENTIAL_INVALID");
                result.put("error", "本机凭据已失效，请使用密码登录并重新开启");
                call.resolve(result);
                return;
            }
            Activity activity = getActivity();
            if (!(activity instanceof FragmentActivity) || activity.isFinishing()) {
                resolveError(call, "当前界面无法发起生物识别");
                return;
            }
            final AtomicBoolean settled = new AtomicBoolean(false);
            BiometricPrompt prompt = new BiometricPrompt((FragmentActivity) activity, ContextCompat.getMainExecutor(context),
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult authResult) {
                        if (!settled.compareAndSet(false, true)) return;
                        try {
                            if (authResult.getCryptoObject() == null || authResult.getCryptoObject().getCipher() == null) throw new IllegalStateException("生物识别未授权解密操作");
                            String raw = BiometricCredentialStore.decrypt(context,
                                new BiometricCredentialStore.Operation(operation.alias, authResult.getCryptoObject().getCipher()));
                            JSONObject credential = new JSONObject(raw);
                            if (!serverUrl.equals(ServerStore.normalize(credential.optString("serverUrl")))) {
                                BiometricCredentialStore.clear(context);
                                throw new IllegalStateException("服务器地址已变更");
                            }
                            JSObject value = new JSObject();
                            value.put("serverUrl", serverUrl);
                            value.put("account", credential.getString("account"));
                            value.put("username", credential.getString("username"));
                            value.put("password", credential.getString("password"));
                            JSObject result = new JSObject();
                            result.put("ok", true);
                            result.put("credential", value);
                            call.resolve(result);
                        } catch (Exception e) {
                            BiometricCredentialStore.clear(context);
                            JSObject result = new JSObject();
                            result.put("ok", false);
                            result.put("code", "CREDENTIAL_INVALID");
                            result.put("error", "本机凭据已失效，请使用密码登录并重新开启");
                            call.resolve(result);
                        }
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, CharSequence errString) {
                        if (!settled.compareAndSet(false, true)) return;
                        boolean cancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED
                            || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON || errorCode == BiometricPrompt.ERROR_CANCELED;
                        JSObject result = new JSObject();
                        result.put("ok", false);
                        result.put("code", cancelled ? "CANCELLED" : "AUTH_FAILED");
                        result.put("error", cancelled ? "cancelled" : String.valueOf(errString));
                        call.resolve(result);
                    }
                });
            String reason = call.getString("reason", "验证后直接登录嘉恒进销存");
            BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle("生物识别直接登录")
                .setSubtitle(reason)
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .setNegativeButtonText("取消")
                .setConfirmationRequired(false)
                .build();
            try {
                prompt.authenticate(info, new BiometricPrompt.CryptoObject(operation.cipher));
            } catch (Exception e) {
                if (settled.compareAndSet(false, true)) resolveError(call, "无法发起生物识别：" + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void clearBiometricLoginCredential(PluginCall call) {
        requireBundledPage(call, () -> {
            BiometricCredentialStore.clear(getContext());
            resolveOk(call);
        });
    }

    // ------------------------------------------------------------------ 生物识别解锁（v2.1.16）

    private static final String PREFS = "jh_app_prefs";
    private static final String KEY_BIOMETRIC_LOCK = "biometric_lock_enabled";
    private static final String KEY_BIOMETRIC_GRACE = "biometric_lock_grace_seconds";
    /** 回到前台时的默认宽限时间（秒）：后台不超过该时间回来不再验证 */
    static final int DEFAULT_BIOMETRIC_GRACE_SECONDS = 30;
    private static final int BIOMETRIC = BiometricManager.Authenticators.BIOMETRIC_WEAK;
    private static final int DEVICE_CREDENTIAL = BiometricManager.Authenticators.DEVICE_CREDENTIAL;

    private SharedPreferences appPrefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private boolean isDeviceSecure() {
        KeyguardManager km = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        return km != null && km.isDeviceSecure();
    }

    private JSObject biometricStatusPayload() {
        Context ctx = getContext();
        int code;
        try {
            code = BiometricManager.from(ctx).canAuthenticate(BIOMETRIC);
        } catch (Exception e) {
            code = BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE;
        }
        boolean available = code == BiometricManager.BIOMETRIC_SUCCESS;
        String reason = "";
        if (!available) {
            if (code == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED) reason = "设备尚未录入指纹或人脸，请先在系统「设置 → 安全」中录入";
            else if (code == BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE) reason = "设备没有指纹 / 人脸识别硬件";
            else if (code == BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE) reason = "指纹 / 人脸识别暂时不可用，请稍后再试";
            else if (code == BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED) reason = "系统需要安全更新后才能使用生物识别";
            else reason = "当前设备无法使用指纹 / 人脸解锁";
        }
        PackageManager pm = ctx.getPackageManager();
        boolean face = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && pm.hasSystemFeature(PackageManager.FEATURE_FACE);
        boolean finger = pm.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT);
        String type = finger && face ? "biometric" : finger ? "fingerprint" : face ? "face" : (available ? "biometric" : "none");
        SharedPreferences prefs = appPrefs();
        JSObject result = new JSObject();
        result.put("available", available);
        result.put("biometryType", type);
        result.put("deviceCredential", isDeviceSecure());
        result.put("reason", reason);
        result.put("enabled", prefs.getBoolean(KEY_BIOMETRIC_LOCK, false));
        result.put("graceSeconds", prefs.getInt(KEY_BIOMETRIC_GRACE, DEFAULT_BIOMETRIC_GRACE_SECONDS));
        return result;
    }

    @PluginMethod
    public void biometricStatus(PluginCall call) {
        requireBundledPage(call, () -> call.resolve(biometricStatusPayload()));
    }

    @PluginMethod
    public void getBiometricLock(PluginCall call) {
        requireBundledPage(call, () -> {
            SharedPreferences prefs = appPrefs();
            JSObject result = new JSObject();
            result.put("enabled", prefs.getBoolean(KEY_BIOMETRIC_LOCK, false));
            result.put("graceSeconds", prefs.getInt(KEY_BIOMETRIC_GRACE, DEFAULT_BIOMETRIC_GRACE_SECONDS));
            call.resolve(result);
        });
    }

    @PluginMethod
    public void setBiometricLock(PluginCall call) {
        requireBundledPage(call, () -> {
            SharedPreferences.Editor editor = appPrefs().edit();
            Integer grace = call.getInt("graceSeconds");
            if (grace != null) editor.putInt(KEY_BIOMETRIC_GRACE, Math.max(0, Math.min(3600, grace)));
            Boolean enabled = call.getBoolean("enabled");
            if (enabled != null) {
                if (enabled && !biometricStatusPayload().getBool("available")) {
                    resolveError(call, "当前设备无法使用指纹 / 人脸解锁");
                    return;
                }
                editor.putBoolean(KEY_BIOMETRIC_LOCK, enabled);
            }
            editor.apply();
            JSObject status = biometricStatusPayload();
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("enabled", status.getBool("enabled"));
            result.put("graceSeconds", status.getInteger("graceSeconds"));
            call.resolve(result);
        });
    }

    /** v2.1.19 界面偏好（开单界面样式）保存在 SharedPreferences（commit 同步写入），只接受白名单键与取值。 */
    private static final String UI_PREF_ORDER_ENTRY_STYLE = "jh.mobile.pref.orderEntryStyle";

    private static boolean isAllowedUiPref(String key, String value) {
        if (!UI_PREF_ORDER_ENTRY_STYLE.equals(key)) return false;
        return value == null || "classic".equals(value) || "compact".equals(value);
    }

    @PluginMethod
    public void getUiPref(PluginCall call) {
        requireBundledPage(call, () -> {
            String key = call.getString("key", "");
            JSObject result = new JSObject();
            if (!isAllowedUiPref(key, null)) {
                result.put("ok", false);
                result.put("error", "不支持的界面偏好");
                call.resolve(result);
                return;
            }
            result.put("ok", true);
            result.put("value", appPrefs().getString(key, ""));
            call.resolve(result);
        });
    }

    @PluginMethod
    public void setUiPref(PluginCall call) {
        requireBundledPage(call, () -> {
            String key = call.getString("key", "");
            String value = call.getString("value", "");
            JSObject result = new JSObject();
            if (value == null || value.isEmpty() || !isAllowedUiPref(key, value)) {
                result.put("ok", false);
                result.put("error", "不支持的界面偏好");
                call.resolve(result);
                return;
            }
            boolean ok = appPrefs().edit().putString(key, value).commit();
            result.put("ok", ok);
            result.put("value", value);
            call.resolve(result);
        });
    }

    /** BiometricPrompt 指纹 / 人脸验证；设备设置了锁屏时允许回退到 PIN / 图案 / 密码 */
    @PluginMethod
    public void biometricAuthenticate(PluginCall call) {
        String reason = call.getString("reason", "解锁嘉恒进销存");
        requireBundledPage(call, () -> {
            Activity activity = getActivity();
            if (!(activity instanceof FragmentActivity) || activity.isFinishing()) {
                resolveError(call, "当前界面无法发起身份验证");
                return;
            }
            boolean deviceSecure = isDeviceSecure();
            int authenticators = deviceSecure ? (BIOMETRIC | DEVICE_CREDENTIAL) : BIOMETRIC;
            int can;
            try {
                // 只检查生物识别本身：Android 10 及以下 canAuthenticate(… | DEVICE_CREDENTIAL) 可能返回不支持，但设备已设锁屏时 PromptInfo 仍可回退密码
                can = BiometricManager.from(getContext()).canAuthenticate(BIOMETRIC);
            } catch (Exception e) {
                can = BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE;
            }
            if (can != BiometricManager.BIOMETRIC_SUCCESS && !deviceSecure) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "UNAVAILABLE");
                result.put("error", "设备未录入指纹 / 人脸且未设置锁屏密码，无法验证身份");
                call.resolve(result);
                return;
            }
            final AtomicBoolean settled = new AtomicBoolean(false);
            BiometricPrompt prompt = new BiometricPrompt((FragmentActivity) activity, ContextCompat.getMainExecutor(getContext()),
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                        if (settled.compareAndSet(false, true)) resolveOk(call);
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, CharSequence errString) {
                        if (!settled.compareAndSet(false, true)) return;
                        boolean cancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED
                            || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                            || errorCode == BiometricPrompt.ERROR_CANCELED;
                        resolveError(call, cancelled ? "cancelled" : String.valueOf(errString));
                    }
                    // onAuthenticationFailed：单次未识别，系统对话框保持显示让用户重试，不结束调用
                });
            BiometricPrompt.PromptInfo.Builder info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle("解锁嘉恒进销存")
                .setSubtitle(reason)
                .setAllowedAuthenticators(authenticators)
                .setConfirmationRequired(false);
            if (!deviceSecure) info.setNegativeButtonText("取消");
            try {
                prompt.authenticate(info.build());
            } catch (Exception e) {
                if (settled.compareAndSet(false, true)) resolveError(call, "无法发起身份验证：" + e.getMessage());
            }
        });
    }

    // ------------------------------------------------------------------ 分享

    @PluginMethod
    public void shareFile(PluginCall call) {
        // v2.1.93：分享任意文件到系统分享面板只供 App 内置界面使用（服务器页面不得借此把内容递给任意 App）
        requireBundledPage(call, () -> runIo(call, () -> {
            // v2.1.96：base64 解码（上限 64 MiB）是 CPU 活，旧代码在调用线程上做——分享一张大图
            // 就足以把整个界面卡住。现在与写盘同一条 io 单线程队列，解码完再回主线程调起分享。
            // v2.1.94：写盘与 cleanupOldShares() 也必须在 io 队列里（cleanupOldShares 会淘汰空闲 ZIP 会话
            // 并删临时目录，与分块写入并发时会删掉另一个正在写的 ZIP）。
            byte[] data = decodeFile(call);
            if (data == null) return;
            String mimeType = call.getString("mimeType", "application/octet-stream");
            String filename = safeFilename(call.getString("filename", "单据"), extensionFor(mimeType));
            String title = call.getString("title", filename);
            File directory = new File(new File(getContext().getCacheDir(), "jh-share"), UUID.randomUUID().toString());
            File file = new File(directory, filename);
            try {
                cleanupOldShares();
                if (!directory.mkdirs() && !directory.isDirectory()) throw new IllegalStateException("无法创建临时目录");
                try (OutputStream out = new FileOutputStream(file)) {
                    out.write(data);
                }
            } catch (Exception e) {
                deleteShareDirectory(directory);
                resolveError(call, "写入临时文件失败：" + e.getMessage());
                return;
            }
            presentSharedFile(call, file, directory, mimeType, title);
        }));
    }

    @PluginMethod
    public void beginShareZipTransfer(PluginCall call) {
        // v2.1.93：ZIP 分块上传会写临时文件并最终拉起系统分享，只有 App 内置界面能发起
        requireBundledPage(call, () -> beginShareZipTransferInternal(call));
    }

    private void beginShareZipTransferInternal(PluginCall call) {
        Integer expectedValue = call.getInt("expectedBytes");
        if (expectedValue == null || expectedValue < 22 || expectedValue > MAX_ZIP_TRANSFER_BYTES) {
            resolveError(call, "ZIP 大小无效或超出 1 GiB 安全限制");
            return;
        }
        long expectedBytes = expectedValue.longValue();
        String filename = safeFilename(call.getString("filename", "单据.zip"), "zip");
        String title = call.getString("title", filename);
        runIo(call, () -> {
            cleanupOldShares();
            if (zipShareTransfers.size() >= MAX_CONCURRENT_ZIP_TRANSFERS) {
                resolveError(call, "同时进行的分享会话过多（最多 " + MAX_CONCURRENT_ZIP_TRANSFERS + " 个），请完成或取消后重试");
                return;
            }
            String transferId = UUID.randomUUID().toString();
            File directory = new File(new File(getContext().getCacheDir(), "jh-share"), transferId);
            File file = new File(directory, filename);
            try {
                if (!directory.mkdirs() && !directory.isDirectory()) throw new IllegalStateException("无法创建临时目录");
                if (expectedBytes + 32L * 1024L * 1024L > directory.getUsableSpace()) {
                    deleteShareDirectory(directory);
                    resolveError(call, "设备剩余空间不足，无法安全生成 ZIP 文件");
                    return;
                }
                if (!file.createNewFile()) throw new IllegalStateException("无法创建 ZIP 临时文件");
                zipShareTransfers.put(transferId, new ZipShareTransfer(transferId, directory, file, title, expectedBytes));
                JSObject result = new JSObject();
                result.put("ok", true);
                result.put("transferId", transferId);
                call.resolve(result);
            } catch (Exception e) {
                deleteShareDirectory(directory);
                resolveError(call, "无法创建 ZIP 临时文件：" + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void appendShareZipChunk(PluginCall call) {
        // v2.1.93：ZIP 分块写入只接受 App 内置界面的调用
        requireBundledPage(call, () -> appendShareZipChunkInternal(call));
    }

    private void appendShareZipChunkInternal(PluginCall call) {
        String transferId = call.getString("transferId", "");
        Integer sequenceValue = call.getInt("sequence");
        String base64 = call.getString("base64");
        int maxEncodedChars = ((MAX_ZIP_CHUNK_BYTES + 2) / 3) * 4 + 16;
        if (sequenceValue == null || base64 == null || base64.length() > maxEncodedChars) {
            rejectZipShareTransfer(call, transferId, "ZIP 分块内容为空、格式无效或超过 1 MiB");
            return;
        }
        final byte[] data;
        try {
            data = Base64.decode(base64, Base64.NO_WRAP);
        } catch (IllegalArgumentException e) {
            rejectZipShareTransfer(call, transferId, "ZIP 分块 Base64 格式无效");
            return;
        }
        if (data.length == 0 || data.length > MAX_ZIP_CHUNK_BYTES) {
            rejectZipShareTransfer(call, transferId, "ZIP 分块大小无效");
            return;
        }
        int sequence = sequenceValue;
        runIo(call, () -> {
            ZipShareTransfer session = zipShareTransfers.get(transferId);
            if (session == null) {
                resolveError(call, "ZIP 传输会话无效或已过期");
                return;
            }
            if (sequence != session.nextSequence) {
                removeZipShareTransfer(transferId);
                resolveError(call, "ZIP 分块顺序校验失败，临时文件已清理");
                return;
            }
            if (session.receivedBytes + data.length > session.expectedBytes) {
                removeZipShareTransfer(transferId);
                resolveError(call, "ZIP 分块总长度超出预期，临时文件已清理");
                return;
            }
            if (sequence == 0 && (data.length < 4 || data[0] != 0x50 || data[1] != 0x4b || data[2] != 0x03 || data[3] != 0x04)) {
                removeZipShareTransfer(transferId);
                resolveError(call, "ZIP 文件头无效，临时文件已清理");
                return;
            }
            try (OutputStream out = new FileOutputStream(session.file, true)) {
                out.write(data);
                out.flush();
                session.receivedBytes += data.length;
                session.nextSequence += 1;
                session.lastActivityAt = System.currentTimeMillis();
                session.file.setLastModified(session.lastActivityAt);
                session.directory.setLastModified(session.lastActivityAt);
                resolveOk(call);
            } catch (Exception e) {
                removeZipShareTransfer(transferId);
                resolveError(call, "写入 ZIP 分块失败：" + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void completeShareZipTransfer(PluginCall call) {
        // v2.1.93：ZIP 完成校验并拉起系统分享，只有 App 内置界面能发起
        requireBundledPage(call, () -> completeShareZipTransferInternal(call));
    }

    private void completeShareZipTransferInternal(PluginCall call) {
        String transferId = call.getString("transferId", "");
        Integer totalBytesValue = call.getInt("totalBytes");
        Integer chunkCountValue = call.getInt("chunkCount");
        if (totalBytesValue == null || chunkCountValue == null) {
            rejectZipShareTransfer(call, transferId, "ZIP 完成参数无效，临时文件已清理");
            return;
        }
        long totalBytes = totalBytesValue.longValue();
        int chunkCount = chunkCountValue;
        runIo(call, () -> {
            ZipShareTransfer session = zipShareTransfers.get(transferId);
            if (session == null) {
                resolveError(call, "ZIP 传输会话无效或已过期");
                return;
            }
            if (totalBytes != session.expectedBytes || session.receivedBytes != session.expectedBytes
                    || chunkCount <= 0 || chunkCount != session.nextSequence || session.file.length() != session.expectedBytes) {
                removeZipShareTransfer(transferId);
                resolveError(call, "ZIP 分块数量或总长度校验失败，临时文件已清理");
                return;
            }
            try (RandomAccessFile archive = new RandomAccessFile(session.file, "r")) {
                byte[] header = new byte[4];
                byte[] endRecord = new byte[22];
                archive.readFully(header);
                archive.seek(session.expectedBytes - 22);
                archive.readFully(endRecord);
                if (!Arrays.equals(header, new byte[]{0x50, 0x4b, 0x03, 0x04})
                        || !Arrays.equals(Arrays.copyOfRange(endRecord, 0, 4), new byte[]{0x50, 0x4b, 0x05, 0x06})) {
                    throw new IllegalStateException("ZIP 文件结构校验失败");
                }
                zipShareTransfers.remove(transferId);
                presentSharedFile(call, session.file, session.directory, "application/zip", session.title);
            } catch (Exception e) {
                removeZipShareTransfer(transferId);
                resolveError(call, "ZIP 校验失败：" + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void cancelShareZipTransfer(PluginCall call) {
        // v2.1.93：ZIP 取消会删除临时文件，只有 App 内置界面能发起
        requireBundledPage(call, () -> cancelShareZipTransferInternal(call));
    }

    private void cancelShareZipTransferInternal(PluginCall call) {
        String transferId = call.getString("transferId", "");
        runIo(call, () -> {
            removeZipShareTransfer(transferId);
            resolveOk(call);
        });
    }

    private void rejectZipShareTransfer(PluginCall call, String transferId, String message) {
        runIo(call, () -> {
            removeZipShareTransfer(transferId);
            resolveError(call, message);
        });
    }

    private void removeZipShareTransfer(String transferId) {
        ZipShareTransfer session = zipShareTransfers.remove(transferId);
        if (session != null) deleteShareDirectory(session.directory);
    }

    private void deleteShareDirectory(File directory) {
        File[] children = directory.listFiles();
        if (children != null) for (File child : children) {
            if (child.isDirectory()) deleteShareDirectory(child);
            else //noinspection ResultOfMethodCallIgnored
                child.delete();
        }
        //noinspection ResultOfMethodCallIgnored
        directory.delete();
    }

    private void presentSharedFile(PluginCall call, File file, File directory, String mimeType, String title) {
        main.post(() -> {
            try {
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(mimeType);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.putExtra(Intent.EXTRA_TITLE, title);
                send.putExtra(Intent.EXTRA_SUBJECT, title);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, "分享 " + title);
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getActivity().startActivity(chooser);
                // Android 分享面板不回报用户是否真正发送；已成功拉起即视为完成（临时文件下次分享时清理）
                resolveOk(call);
            } catch (Exception e) {
                deleteShareDirectory(directory);
                resolveError(call, "无法打开系统分享：" + e.getMessage());
            }
        });
    }

    /** 清理 1 小时前的临时分享文件（接收方 App 可能稍后才读取，不能立即删除）。 */
    private void cleanupOldShares() {
        long now = System.currentTimeMillis();
        // v2.1.93：先按空闲超时淘汰内存里的 ZIP 会话（删除会话并清理临时目录），避免只清文件不回收内存。
        long idleCutoff = now - ZIP_SHARE_IDLE_TIMEOUT_MS;
        for (ZipShareTransfer session : new ArrayList<>(zipShareTransfers.values())) {
            if (session.lastActivityAt < idleCutoff) {
                removeZipShareTransfer(session.transferId);
            }
        }
        File root = new File(getContext().getCacheDir(), "jh-share");
        File[] dirs = root.listFiles();
        if (dirs == null) return;
        Set<String> active = new HashSet<>();
        for (ZipShareTransfer session : zipShareTransfers.values()) {
            active.add(session.directory.getAbsolutePath());
        }
        long cutoff = now - 60 * 60 * 1000L;
        for (File dir : dirs) {
            if (active.contains(dir.getAbsolutePath())) continue;
            if (dir.lastModified() >= cutoff) continue;
            deleteShareDirectory(dir);
        }
    }

    // ------------------------------------------------------------------ 打印（PrintManager）

    @PluginMethod
    public void printPdf(PluginCall call) {
        // v2.1.93：打印会把任意 PDF 送到打印机，只有 App 内置界面能发起
        requireBundledPage(call, () -> printPdfInternal(call));
    }

    private void printPdfInternal(PluginCall call) {
        // v2.1.96：base64 解码与 `%PDF-` 头校验都放到 io 线程（旧代码在调用线程上解码最大 64 MiB、逐字节判头），
        // 完成后再回主线程调起打印面板（PrintManager 必须在主线程）。
        runIo(call, () -> {
            byte[] data = decodeFile(call);
            if (data == null) return;
            if (data.length < 5 || !new String(data, 0, 5, StandardCharsets.US_ASCII).equals("%PDF-")) {
                resolveError(call, "PDF 数据无效，无法打印");
                return;
            }
            String jobName = call.getString("jobName", "嘉恒进销存");
            // v2.2.04：PDF 打印不带离屏 WebView，传入 null 表示「释放当时那份」；
            // 之后若同一时刻又开了一份 HTML 打印，它的 onFinish 不会把这份（属于别的打印任务的）WebView 拆掉。
            main.post(() -> startPrint(call, jobName, new PdfBytesAdapter(data, jobName), null));
        });
    }

    @PluginMethod
    public void printHtml(PluginCall call) {
        // v2.1.93：打印只供 App 内置界面调用
        requireBundledPage(call, () -> printHtmlInternal(call));
    }

    /**
     * v2.1.93：printHtml 的离屏 WebView 加固。
     *
     * 旧代码只关了 JavaScript，HTML 原样塞进 WebView：`<script>` 之外还有 `<iframe>`、`<meta http-equiv=refresh>`、
     * `<link rel=preload>`、`on*=` 内联事件与 `http(s)://` 外链图片——打印一张单据就足以把内容外发、甚至跳转。
     * 现在三件事一起做：
     *   1. 长度上限（1,000,000 字符）+ 标签净化（去 script/iframe/frame/object/embed/meta/link/base、on* 事件、
     *      javascript:/vbscript: 与所有非位图 `data:image/(png|jpeg|jpg|gif|webp|bmp)` 的 src/href/url()）；
     *   2. WebView 设置：禁网（setBlockNetworkLoads / setBlockNetworkImage）、禁文件与 content 访问；
     *   3. shouldInterceptRequest 兜底：只放行位图 `data:image/(png|jpeg|jpg|gif|webp|bmp)`（与 about:blank），其余请求一律返回空响应。
     */
    private void printHtmlInternal(PluginCall call) {
        String raw = call.getString("html");
        if (raw == null || raw.isEmpty()) {
            resolveError(call, "没有可打印的内容");
            return;
        }
        String html = sanitizePrintHtml(raw);
        if (html == null) {
            resolveError(call, "打印内容过大或格式无效（上限 " + MAX_PRINT_HTML_CHARS + " 个字符）");
            return;
        }
        String jobName = call.getString("jobName", "嘉恒进销存");
        main.post(() -> {
            // v2.2.05：Activity 可能在调用排队期间进入销毁流程（旋转 / 返回键 / 进程重建），
            // 旧代码直接 new WebView(getActivity())，getActivity() 为 null 时当场 NPE 使调用永不回调。
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing()) {
                resolveError(call, "当前界面不可用，无法打印");
                return;
            }
            // v2.2.73：若上一次打印已交由系统打印面板执行（printWebView 仍在且 pendingPrintHtmlCall 已移交），
            // 拒绝并发调用以免中途销毁正在出纸的 WebView；仍在加载中的旧 WebView 仍允许覆盖取消。
            if (printWebView != null && pendingPrintHtmlCall == null) {
                resolveError(call, "当前已有打印任务正在进行，请稍后再试");
                return;
            }
            // v2.2.05：创建新 WebView 前无条件释放上一次仍在的离屏打印 WebView（只在这里与 handleOnDestroy 用）。
            releaseAnyPrintWebView();
            WebView printView = new WebView(activity);
            printWebView = printView;
            // v2.2.07：这张 WebView 属于本次调用，加载完成（或它被下一次打印覆盖）之前都记着它
            pendingPrintHtmlCall = call;
            WebSettings settings = printView.getSettings();
            settings.setJavaScriptEnabled(false);
            settings.setBlockNetworkLoads(true);
            settings.setBlockNetworkImage(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);
            printView.setWebViewClient(new WebViewClient() {
                private boolean started = false;

                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    return allowInlinePrintResource(request == null ? null : request.getUrl()) ? null : blockedPrintResource();
                }

                @Override
                @SuppressWarnings("deprecation")
                public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                    return allowInlinePrintResource(url == null ? null : Uri.parse(url)) ? null : blockedPrintResource();
                }

                @Override
                public void onPageFinished(WebView view, String url) {
                    // v2.2.08：只认当前离屏打印 WebView 的加载完成，旧实例迟到的回调不能抢先拉起打印
                    if (started || printWebView != view) return;
                    started = true;
                    // v2.2.07：打印面板马上交给 startPrint 接手（它自己负责回调），
                    // 从此这次调用不再算「在排队等 WebView」，不能再被 releaseAnyPrintWebView 当成孤儿结算。
                    if (pendingPrintHtmlCall == call) pendingPrintHtmlCall = null;
                    // v2.2.04：把这张 WebView 作为「本次打印拥有的实例」一路带进 startPrint，
                    // 回收时按实例校验（见 releasePrintWebView(WebView)）。
                    startPrint(call, jobName, view.createPrintDocumentAdapter(jobName), view);
                }
            });
            printView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
        });
    }

    /**
     * v2.2.04：按实例释放离屏打印 WebView（只在主线程调用）。
     *
     * 按实例校验：只有当 `target` 仍是当前 `printWebView` 才回收。旧代码不区分实例，
     * 连续两次 printHtml（A 先、B 后）时，A 的 onFinish 会把 B 正在打印的 WebView 拆掉（B 打印到一半白屏 / 报错）。
     *
     * v2.2.05：`target == null` 不再当作「释放当时那份」——`startPrint` 的收尾（manager == null / onFinish / catch）
     * 对 PDF 打印传的是 null，旧写法下 null 会无条件把 `printHtml` 正在打印的 WebView destroy 掉；
     * 无条件释放改走 `releaseAnyPrintWebView()`，只给「创建新 WebView 前」与「插件销毁」两处用。
     */
    private void releasePrintWebView(WebView target) {
        if (target == null || printWebView != target) return;
        WebView view = printWebView;
        printWebView = null;
        if (view == null) return;
        view.stopLoading();
        view.destroy();
    }

    /**
     * v2.2.05：无条件释放当前离屏打印 WebView（停止加载 + destroy + 置空）。
     * 只给两个地方用：`printHtmlInternal` 创建新 WebView 之前（旧的这份已经没有打印任务在等它），
     * 以及 `handleOnDestroy()` 兜底。打印任务的收尾一律走 `releasePrintWebView(ownedPrintView)` 按实例回收。
     */
    private void releaseAnyPrintWebView() {
        // v2.2.07：这份 WebView 如果还有调用在等它的 onPageFinished，它就永远不会来了（destroy 后不再回调），
        // 按 startPrint 收尾的同一格式（"cancelled"）先结算调用，再拆 WebView。
        PluginCall orphaned = pendingPrintHtmlCall;
        pendingPrintHtmlCall = null;
        if (orphaned != null) resolveError(orphaned, "cancelled");
        WebView view = printWebView;
        printWebView = null;
        if (view == null) return;
        view.stopLoading();
        view.destroy();
    }

    /** v2.2.04：插件销毁（Activity 重建 / WebView 实例销毁）时把仍在的离屏打印 WebView 收掉。 */
    @Override
    protected void handleOnDestroy() {
        // v2.2.07：在主线程上（onDestroy 的正常路径）直接同步收掉——旧写法一律 main.post(...)，
        // 收尾任务排到销毁之后，Activity 已经没了才去 destroy WebView。别的线程才转主线程。
        if (Looper.myLooper() == Looper.getMainLooper()) releaseAnyPrintWebView();
        else main.post(this::releaseAnyPrintWebView);
        // v2.2.07：插件实例销毁就把 IO 线程池收掉（shutdown 让在跑的任务跑完）。
        // 旧写法线程池没有关闭入口，反复重建 Activity 一次就多留一个线程。
        io.shutdown();
        super.handleOnDestroy();
    }

    /** 拉起系统打印对话框；对话框关闭后按打印任务状态回报：已提交 → ok，取消 → cancelled，失败 → error。 */
    private void startPrint(PluginCall call, String jobName, PrintDocumentAdapter delegate, WebView ownedPrintView) {
        // v2.2.05：打印面板只能在存活的 Activity 上拉起。Activity 为空或正在销毁时直接回报错误，
        // 否则 getSystemService 抛 NPE（或拉出一个已销毁窗口），调用方永远等不到回调。
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) {
            // v2.2.07：这条早退路径以前不回收 WebView——调用方拿到错误，离屏 WebView 却一直挂着
            //（有内存与页面内容）。按实例回收，与下面 manager == null / 异常两条路径一致。
            if (ownedPrintView != null) releasePrintWebView(ownedPrintView);
            resolveError(call, "当前界面不可用，无法打印");
            return;
        }
        PrintManager manager = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
        if (manager == null) {
            if (ownedPrintView != null) releasePrintWebView(ownedPrintView);
            resolveError(call, "此设备不支持打印");
            return;
        }
        AtomicBoolean settled = new AtomicBoolean(false);
        final PrintJob[] job = new PrintJob[1];
        PrintDocumentAdapter adapter = new PrintDocumentAdapter() {
            @Override
            public void onStart() {
                delegate.onStart();
            }

            @Override
            public void onLayout(PrintAttributes oldAttributes, PrintAttributes newAttributes, CancellationSignal cancellationSignal, LayoutResultCallback callback, Bundle extras) {
                delegate.onLayout(oldAttributes, newAttributes, cancellationSignal, callback, extras);
            }

            @Override
            public void onWrite(PageRange[] pages, ParcelFileDescriptor destination, CancellationSignal cancellationSignal, WriteResultCallback callback) {
                delegate.onWrite(pages, destination, cancellationSignal, callback);
            }

            @Override
            public void onFinish() {
                delegate.onFinish();
                main.postDelayed(() -> {
                    // v2.2.05：只有本次打印真的拥有离屏 WebView（printHtml）才按实例回收；
                    // PDF 打印传 null，不能顺手把此刻正在打印的另一份 HTML WebView 拆掉。
                    if (ownedPrintView != null) releasePrintWebView(ownedPrintView);
                    if (!settled.compareAndSet(false, true)) return;
                    PrintJob printJob = job[0];
                    if (printJob == null || printJob.isCancelled()) {
                        resolveError(call, "cancelled");
                    } else if (printJob.isFailed()) {
                        resolveError(call, "打印失败，请检查打印机");
                    } else {
                        resolveOk(call);
                    }
                }, 300);
            }
        };
        try {
            PrintAttributes attributes = new PrintAttributes.Builder().build();
            job[0] = manager.print(jobName, adapter, attributes);
        } catch (Exception e) {
            if (ownedPrintView != null) releasePrintWebView(ownedPrintView);
            if (settled.compareAndSet(false, true)) resolveError(call, "无法打开系统打印：" + e.getMessage());
        }
    }

    /** 直接把服务器生成的矢量 PDF 交给打印服务。 */
    private static final class PdfBytesAdapter extends PrintDocumentAdapter {
        private final byte[] data;
        private final String name;

        PdfBytesAdapter(byte[] data, String name) {
            this.data = data;
            this.name = name;
        }

        @Override
        public void onLayout(PrintAttributes oldAttributes, PrintAttributes newAttributes, CancellationSignal cancellationSignal, LayoutResultCallback callback, Bundle extras) {
            if (cancellationSignal.isCanceled()) {
                callback.onLayoutCancelled();
                return;
            }
            PrintDocumentInfo info = new PrintDocumentInfo.Builder(safeFilename(name, "pdf"))
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
                .setPageCount(PrintDocumentInfo.PAGE_COUNT_UNKNOWN)
                .build();
            callback.onLayoutFinished(info, true);
        }

        @Override
        public void onWrite(PageRange[] pages, ParcelFileDescriptor destination, CancellationSignal cancellationSignal, WriteResultCallback callback) {
            try (OutputStream out = new FileOutputStream(destination.getFileDescriptor())) {
                out.write(data);
                callback.onWriteFinished(new PageRange[] { PageRange.ALL_PAGES });
            } catch (Exception e) {
                callback.onWriteFailed(e.getMessage());
            }
        }
    }

    // ------------------------------------------------------------------ 工具

    /**
     * v2.1.93：打印用 HTML 净化（printHtml）。
     * 返回 null 表示超过长度上限；否则返回删掉危险标签/属性与全部外链后的 HTML。
     * 正则不是通用 HTML 解析器，但这里的目标很窄：单据 HTML 只由本 App 的模板渲染器生成，
     * 需要挡的是「有人往模板变量或备注里塞标签」这一种情况，删净比容错重要。
     */
    static String sanitizePrintHtml(String html) {
        if (html == null) return null;
        if (html.length() > MAX_PRINT_HTML_CHARS) return null;
        // v2.1.93：清理循环到不动点。单次替换挡不住 `<scr<script>ipt>` 这类嵌套构造（删掉内层标签后外层残片
        // 会重新拼成完整标签），也挡不住 `onerror=` 紧跟在引号/斜杠后的写法（旧正则只认空白）。
        String cleaned = html;
        for (int pass = 0; pass < 6; pass++) {
            String before = cleaned;
            cleaned = sanitizePrintHtmlPass(cleaned);
            if (cleaned.equals(before)) break;
        }
        return cleaned;
    }

    private static final Pattern PRINT_STYLE_TAG = Pattern.compile("(?is)(<style\\b[^>]*>)(.*?)(</style\\s*>)");
    private static final Pattern PRINT_STYLE_ATTR = Pattern.compile("(?is)(?<![\\w-])(style\\s*=\\s*)(?:\"([^\"]*)\"|'([^']*)'|([^\\s>\"']+))");

    private static String normalizeCssText(String css) {
        // v2.1.94 / v2.1.96：先还原 CSS 转义（`\75rl(...)` / `ur\l(...)`），再剥离 CSS 注释（`u/**/rl(...)`）
        return unescapeCssEscapes(css).replaceAll("(?s)/\\*.*?\\*/", "");
    }

    /** v2.2.53：仅在 `<style>` 块与内联 `style=` 属性内做 CSS 转义还原与注释剥离，避免误伤 HTML 正文中的反斜杠或注释字面量。 */
    private static String normalizePrintCss(String html) {
        StringBuffer sb = new StringBuffer(html.length());
        Matcher tagMatcher = PRINT_STYLE_TAG.matcher(html);
        while (tagMatcher.find()) {
            String replacement = tagMatcher.group(1) + normalizeCssText(tagMatcher.group(2)) + tagMatcher.group(3);
            tagMatcher.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        tagMatcher.appendTail(sb);
        String afterTags = sb.toString();

        StringBuffer sb2 = new StringBuffer(afterTags.length());
        Matcher attrMatcher = PRINT_STYLE_ATTR.matcher(afterTags);
        while (attrMatcher.find()) {
            String prefix = attrMatcher.group(1);
            String replacement;
            if (attrMatcher.group(2) != null) {
                replacement = prefix + "\"" + normalizeCssText(attrMatcher.group(2)) + "\"";
            } else if (attrMatcher.group(3) != null) {
                replacement = prefix + "'" + normalizeCssText(attrMatcher.group(3)) + "'";
            } else {
                replacement = prefix + normalizeCssText(attrMatcher.group(4));
            }
            attrMatcher.appendReplacement(sb2, Matcher.quoteReplacement(replacement));
        }
        attrMatcher.appendTail(sb2);
        return sb2.toString();
    }

    private static String sanitizePrintHtmlPass(String html) {
        String cleaned = normalizePrintCss(html);
        cleaned = cleaned
            .replaceAll("(?is)<script\\b[^>]*>.*?</script\\s*>", "")
            .replaceAll("(?is)<script\\b[^>]*/?>", "")
            .replaceAll("(?is)<iframe\\b[^>]*>.*?</iframe\\s*>", "")
            .replaceAll("(?is)<iframe\\b[^>]*/?>", "")
            .replaceAll("(?is)<frameset\\b[^>]*>.*?</frameset\\s*>", "")
            .replaceAll("(?is)<frame\\b[^>]*/?>", "")
            .replaceAll("(?is)<object\\b[^>]*>.*?</object\\s*>", "")
            // v2.1.94：自闭合/未闭合的 object 也要删（旧写法只认成对标签）
            .replaceAll("(?is)<object\\b[^>]*/?>", "")
            .replaceAll("(?is)<embed\\b[^>]*/?>", "")
            .replaceAll("(?is)<meta\\b[^>]*/?>", "")
            .replaceAll("(?is)<link\\b[^>]*/?>", "")
            .replaceAll("(?is)<base\\b[^>]*/?>", "");
        // 内联事件属性（onload=、onerror=…）：边界改成「前面不是字母/数字/下划线/短横」，
        // 这样 `"onerror=`、`/onerror=` 这些紧跟引号或斜杠的写法也能命中，同时不会误伤 `donation=`。
        cleaned = cleaned.replaceAll("(?i)(?<![\\w-])on[a-z]+\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)", "");
        cleaned = cleaned.replaceAll("(?i)(javascript|vbscript)\\s*:", "");
        // v2.1.94：srcset 直接清空。它是逗号分隔的候选列表，只要第一项是 data:image/，旧规则就把整串留下，
        // 后面的 `, https://evil/2x.png 2x` 照样会被加载。
        cleaned = cleaned.replaceAll("(?i)(?<![\\w-])srcset\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)", "srcset=\"\"");
        // v2.1.94：`<object data=...>` 的 data 属性也是 URL（object 标签已被上面删掉，这里兜住漏网写法）
        cleaned = cleaned.replaceAll("(?i)(?<![\\w-])data\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)", "data=\"\"");
        // 所有 URL 型属性（src/href/srcset/background/poster/action/formaction）只保留锚点与 data:image/，
        // 引号值与无引号值都要覆盖——`src=https://evil/x.png` 不带引号，旧正则完全没碰。
        cleaned = cleaned.replaceAll("(?i)(src|href|srcset|background|poster|action|formaction)\\s*=\\s*(?!\\s*(?:\"\\s*(?:#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])|'\\s*(?:#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])))(\"[^\"]*\"|'[^']*')", "$1=\"\"");
        cleaned = cleaned.replaceAll("(?i)(src|href|srcset|background|poster|action|formaction)\\s*=\\s*(?!#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])([^\\s>\"']+)", "$1=\"\"");
        // CSS：@import 会把外部样式表整份拉进来
        // v2.1.94：尾分号改为可选——`<style>@import "x.css"</style>` 这种末尾不分号的写法旧规则漏掉。
        cleaned = cleaned.replaceAll("(?is)@import(?:\\s+|(?=['\"]))(?:url\\s*\\([^)]*\\)|\"[^\"]*\"|'[^']*'|[^;]*)\\s*;?", "");
        // v2.1.94：image-set() 与 url() 同性质（可带外部地址），一并清掉
        cleaned = cleaned.replaceAll("(?i)image-set\\s*\\([^)]*\\)", "none");
        cleaned = cleaned.replaceAll("(?i)url\\s*\\(\\s*['\"]?(?!#|data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,])[^)]*['\"]?\\s*\\)", "none");
        return cleaned;
    }

    /**
     * v2.1.94：还原 CSS 十六进制转义（`\75` → `u`，可跟一个空白终止符）。
     * 不还原的话，`\75rl(...)` 能绕过按字面 `url(` 匹配的规则，把外链交给 WebView 去取。
     * 只处理「反斜杠 + 1~6 位十六进制」这一种形式，其他反斜杠原样保留。
     */
    private static String unescapeCssEscapes(String value) {
        if (value == null || value.indexOf('\\') < 0) return value;
        StringBuilder out = new StringBuilder(value.length());
        int i = 0;
        while (i < value.length()) {
            char ch = value.charAt(i);
            if (ch != '\\' || i + 1 >= value.length()) {
                out.append(ch);
                i++;
                continue;
            }
            int j = i + 1;
            int digits = 0;
            int code = 0;
            while (j < value.length() && digits < 6) {
                int digit = Character.digit(value.charAt(j), 16);
                if (digit < 0) break;
                code = code * 16 + digit;
                j++;
                digits++;
            }
            if (digits == 0) {
                // v2.1.96：CSS 里反斜杠可以转义**任意**字符（`ur\l(` 就是 `url(`）。旧写法把反斜杠原样输出，
                // 而下面的规则是按字面 `url(` 匹配的，浏览器解转义后拼出的 url( 就绕过了全部清洗。
                // 除换行（CSS 续行符，整对丢掉）外，一律去掉反斜杠、输出它后面的字面字符。
                char escaped = value.charAt(i + 1);
                if (escaped != '\n' && escaped != '\r' && escaped != '\f') out.append(escaped);
                i += 2;
                continue;
            }
            if (j < value.length() && Character.isWhitespace(value.charAt(j))) j++;
            if (code > 0 && code <= 0x10FFFF) out.appendCodePoint(code);
            i = j;
        }
        return out.toString();
    }

    /** v2.1.93：打印离屏页只允许内联位图与 about:blank，其余（http/https/file/content/blob…）一律拒绝。 */
    static boolean allowInlinePrintResource(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (scheme == null) return false;
        String value = uri.toString().toLowerCase(Locale.ROOT);
        // v2.1.96：`data:image/` 收窄到位图白名单（剔除 data:image/svg+xml）
        if ("data".equalsIgnoreCase(scheme)) return isInlineBitmapDataUrl(value);
        if ("about".equalsIgnoreCase(scheme)) return value.startsWith("about:blank");
        return false;
    }

    /** v2.1.96：是否位图 data URL（png/jpeg/jpg/gif/webp/bmp + `;` 或 `,`） */
    static boolean isInlineBitmapDataUrl(String value) {
        String lower = value.toLowerCase(Locale.ROOT);
        for (String prefix : INLINE_BITMAP_DATA_URL_PREFIXES) {
            if (lower.startsWith(prefix)) return true;
        }
        return false;
    }

    /** v2.1.93：被拒绝的打印子资源统一返回空响应（不发起真正的网络/文件读取）。 */
    static WebResourceResponse blockedPrintResource() {
        return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
    }

    /** 仅 App 内置的服务器设置页（https://localhost/ 或 /index.html）且处于设置流程时，才可测试或修改服务器地址。 */
    private void requireLocalPage(PluginCall call, Runnable action) {
        main.post(() -> {
            String path = currentLocalPath();
            boolean onSetupPage = path != null && (path.equals("/") || path.isEmpty() || path.equals("/index.html"));
            boolean setupFlow = ServerStore.canConfigureServerAddress(getContext());
            if (!onSetupPage || !setupFlow) {
                Logger.info("JHNative", "rejected server settings call (setupPage=" + onSetupPage + ", setupFlow=" + setupFlow + ")");
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("code", "SERVER_SETTINGS_PAGE_REQUIRED");
                result.put("error", "服务器设置页状态已失效，请从 App 内重新打开设置页后再试");
                call.resolve(result);
                return;
            }
            action.run();
        });
    }

    /** 敏感原生桥只供 App 内置业务界面（https://localhost/erp/…）使用。 */
    private void requireBundledPage(PluginCall call, Runnable action) {
        main.post(() -> {
            String path = currentLocalPath();
            if (path == null || !(path.equals("/erp") || path.startsWith("/erp/"))) {
                resolveError(call, "仅 App 内置界面可调用此功能");
                return;
            }
            action.run();
        });
    }

    /** 当前 WebView 页面若是 App 内置 https://localhost 页面，返回其路径；否则 null。 */
    private String currentLocalPath() {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        String url = webView == null ? null : webView.getUrl();
        if (url == null) return null;
        Uri uri = Uri.parse(url);
        if (!"https".equals(uri.getScheme()) || !"localhost".equalsIgnoreCase(uri.getHost()) || uri.getPort() != -1) return null;
        String path = uri.getPath();
        return path == null ? "" : path;
    }

    private void loadLocal(String url) {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView != null) webView.loadUrl(url);
    }

    private byte[] decodeFile(PluginCall call) {
        String base64 = call.getString("base64");
        if (base64 != null) {
            int maxEncodedChars = ((MAX_FILE_BYTES + 2) / 3) * 4;
            if (base64.length() > maxEncodedChars) {
                int validCount = 0;
                for (int i = 0; i < base64.length(); i++) {
                    char c = base64.charAt(i);
                    if (c != ' ' && c != '\n' && c != '\r' && c != '\t') validCount++;
                }
                if (validCount > maxEncodedChars) {
                    resolveError(call, "文件过大（超过 64MB）");
                    return null;
                }
            }
        }
        byte[] data;
        try {
            data = base64 == null ? null : Base64.decode(base64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            data = null;
        }
        if (data == null || data.length == 0) {
            resolveError(call, "文件内容为空或格式错误");
            return null;
        }
        if (data.length > MAX_FILE_BYTES) {
            resolveError(call, "文件过大（超过 64MB）");
            return null;
        }
        return data;
    }

    private static void resolveOk(PluginCall call) {
        JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    private static void resolveError(PluginCall call, String message) {
        JSObject result = new JSObject();
        result.put("ok", false);
        result.put("error", message);
        call.resolve(result);
    }

    /**
     * v2.2.08：插件销毁（handleOnDestroy）里 io.shutdown() 之后，主线程再 io.execute 会抛
     * RejectedExecutionException 直接崩掉应用。统一在这里判断/兜底，并把失败回给 JS 调用方。
     */
    private void runIo(PluginCall call, Runnable task) {
        if (io.isShutdown()) {
            resolveError(call, "当前界面不可用，请重试");
            return;
        }
        try {
            io.execute(task);
        } catch (RejectedExecutionException e) {
            resolveError(call, "当前界面不可用，请重试");
        }
    }

    private static String nz(String value) {
        return value == null ? "" : value;
    }

    private static String optString(JSObject data, String key) {
        Object value = data.opt(key);
        return value == null || value == JSONObject.NULL ? null : String.valueOf(value);
    }

    private static String readAll(InputStream in, int limit) throws Exception {
        try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int n;
            while ((n = input.read(buffer)) > 0 && out.size() < limit) out.write(buffer, 0, n);
            return out.toString("UTF-8");
        }
    }

    static String appVersion(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName == null ? "0" : info.versionName;
        } catch (Exception e) {
            return "0";
        }
    }

    static long appBuild(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    static String extensionFor(String mimeType) {
        switch (mimeType == null ? "" : mimeType.toLowerCase(Locale.ROOT)) {
            case "application/zip":
                return "zip";
            case "application/pdf":
                return "pdf";
            case "image/png":
                return "png";
            case "image/jpeg":
                return "jpg";
            case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
                return "xlsx";
            case "application/json":
                return "json";
            default:
                return "bin";
        }
    }

    static String safeFilename(String name, String fallbackExtension) {
        String cleaned = (name == null ? "" : name).replaceAll("[/\\\\:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (cleaned.isEmpty() || cleaned.startsWith(".")) cleaned = "单据" + cleaned;
        if (cleaned.length() > 120) cleaned = cleaned.substring(0, 120);
        if (!"bin".equals(fallbackExtension) && !cleaned.toLowerCase(Locale.ROOT).endsWith("." + fallbackExtension)) {
            cleaned += "." + fallbackExtension;
        }
        return cleaned;
    }

    static String describe(Exception e) {
        if (e instanceof SSLException) return "HTTPS 证书无效或不受信任（自签名证书需先在手机「设置 → 安全 → 加密与凭据」中安装 CA 证书）";
        if (e instanceof SocketTimeoutException) return "连接超时，请检查地址、端口和网络";
        if (e instanceof UnknownHostException) return "找不到该域名（或手机未联网）";
        if (e instanceof ConnectException) return "无法连接到服务器（端口未开放或服务未启动）";
        String message = e.getMessage();
        if (message != null && message.toLowerCase(Locale.ROOT).contains("cleartext")) return "系统不允许明文 http 连接该地址，请改用 https://";
        return message == null ? "连接失败" : message;
    }
}
