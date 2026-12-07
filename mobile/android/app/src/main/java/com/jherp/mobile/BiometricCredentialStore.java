package com.jherp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.biometric.BiometricManager;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * App 登录凭据的本机保险库。密文放在私有 SharedPreferences；解密密钥不可导出，且每次加解密
 * 都要求 BIOMETRIC_STRONG 的 BiometricPrompt CryptoObject 授权。生物识别集合改变会使密钥失效。
 */
final class BiometricCredentialStore {
    private static final String PREFS = "jh_biometric_login";
    private static final String KEY_ALIAS_PREF = "key_alias";
    private static final String CREDENTIAL_PREF = "credential";
    private static final String ENABLED_PREF = "enabled";
    private static final String KEY_PREFIX = "jh-erp-biometric-login-";
    private static final int AUTHENTICATORS = BiometricManager.Authenticators.BIOMETRIC_STRONG;

    static final class Operation {
        final String alias;
        final Cipher cipher;
        Operation(String alias, Cipher cipher) { this.alias = alias; this.cipher = cipher; }
    }

    private BiometricCredentialStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static int availability(Context context) {
        try {
            return BiometricManager.from(context).canAuthenticate(AUTHENTICATORS);
        } catch (Exception e) {
            return BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE;
        }
    }

    private static SecretKey key(String alias, boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        KeyStore.Entry entry = store.getEntry(alias, null);
        if (entry instanceof KeyStore.SecretKeyEntry) return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        if (!create) throw new IllegalStateException("生物识别登录密钥不存在");

        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec.Builder builder = new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
        } else {
            // API 26–29：每次操作必须使用 BiometricPrompt CryptoObject；不允许按时间窗解锁密钥。
            builder.setUserAuthenticationValidityDurationSeconds(-1);
        }
        generator.init(builder.build());
        return generator.generateKey();
    }

    static Operation prepareEncrypt(Context context) throws Exception {
        String alias = KEY_PREFIX + UUID.randomUUID().toString();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(alias, true));
        return new Operation(alias, cipher);
    }

    static Operation prepareDecrypt(Context context) throws Exception {
        SharedPreferences prefs = prefs(context);
        String alias = prefs.getString(KEY_ALIAS_PREF, null);
        String encoded = prefs.getString(CREDENTIAL_PREF, null);
        if (alias == null || encoded == null || encoded.isEmpty()) throw new IllegalStateException("没有可用的生物识别登录凭据");
        byte[] all = Base64.decode(encoded, Base64.NO_WRAP);
        if (all.length <= 12) throw new IllegalStateException("本机登录凭据格式无效");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(alias, false), new GCMParameterSpec(128, all, 0, 12));
        return new Operation(alias, cipher);
    }

    static void save(Context context, Operation operation, String plaintext) throws Exception {
        byte[] encrypted = operation.cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        byte[] iv = operation.cipher.getIV();
        byte[] all = new byte[iv.length + encrypted.length];
        System.arraycopy(iv, 0, all, 0, iv.length);
        System.arraycopy(encrypted, 0, all, iv.length, encrypted.length);
        SharedPreferences prefs = prefs(context);
        String oldAlias = prefs.getString(KEY_ALIAS_PREF, null);
        boolean stored = prefs.edit()
            .putString(KEY_ALIAS_PREF, operation.alias)
            .putString(CREDENTIAL_PREF, Base64.encodeToString(all, Base64.NO_WRAP))
            .putBoolean(ENABLED_PREF, true)
            .commit();
        if (!stored) {
            deleteKey(operation.alias);
            throw new IllegalStateException("无法保存本机加密凭据");
        }
        if (oldAlias != null && !oldAlias.equals(operation.alias)) deleteKey(oldAlias);
    }

    static String decrypt(Context context, Operation operation) throws Exception {
        String encoded = prefs(context).getString(CREDENTIAL_PREF, null);
        if (encoded == null || encoded.isEmpty()) throw new IllegalStateException("没有可用的生物识别登录凭据");
        byte[] all = Base64.decode(encoded, Base64.NO_WRAP);
        if (all.length <= 12) throw new IllegalStateException("本机登录凭据格式无效");
        return new String(operation.cipher.doFinal(all, 12, all.length - 12), StandardCharsets.UTF_8);
    }

    static String encryptedCredential(Context context) {
        return prefs(context).getString(CREDENTIAL_PREF, null);
    }

    static boolean enabled(Context context) {
        return prefs(context).getBoolean(ENABLED_PREF, false)
            && prefs(context).getString(CREDENTIAL_PREF, null) != null;
    }

    static void discardOperation(Operation operation) {
        if (operation != null && operation.alias.startsWith(KEY_PREFIX)) deleteKey(operation.alias);
    }

    static void clear(Context context) {
        SharedPreferences prefs = prefs(context);
        String alias = prefs.getString(KEY_ALIAS_PREF, null);
        prefs.edit().remove(KEY_ALIAS_PREF).remove(CREDENTIAL_PREF).putBoolean(ENABLED_PREF, false).commit();
        if (alias != null) deleteKey(alias);
    }

    private static void deleteKey(String alias) {
        try {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            if (store.containsAlias(alias)) store.deleteEntry(alias);
        } catch (Exception ignored) {
            // 没有可恢复的数据时，后续登录会提示重新启用。
        }
    }
}
