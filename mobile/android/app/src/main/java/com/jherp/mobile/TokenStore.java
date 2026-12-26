package com.jherp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.List;
import javax.crypto.BadPaddingException;
import javax.crypto.Cipher;
import javax.crypto.IllegalBlockSizeException;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 仅保存服务器签发的短期移动 API 令牌（session / elevated / system-init），不保存账号密码。
 * 对应 iOS 的 Keychain：令牌以 Android Keystore 中不可导出的 AES-256-GCM 密钥加密后写入私有 SharedPreferences。
 */
final class TokenStore {

    private static final String PREFS = "jh_tokens";
    private static final String KEY_ALIAS = "jh-erp-mobile-tokens";
    private static final List<String> ACCOUNTS = Arrays.asList("session", "elevated", "system-init");

    private TokenStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static SecretKey key() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        KeyStore.Entry entry = keyStore.getEntry(KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(
            new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return generator.generateKey();
    }

    static synchronized String read(Context context, String account) {
        if (!ACCOUNTS.contains(account)) return null;
        String stored = prefs(context).getString(account, null);
        if (stored == null || stored.isEmpty()) return null;
        try {
            byte[] all = Base64.decode(stored, Base64.NO_WRAP);
            if (all.length <= 12) return null;
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, all, 0, 12));
            byte[] plain = cipher.doFinal(all, 12, all.length - 12);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (BadPaddingException | IllegalBlockSizeException
                | IllegalArgumentException | KeyPermanentlyInvalidatedException e) {
            // 仅在密文损坏、认证标签不匹配或密钥被系统永久失效时丢弃令牌，用户重新登录即可
            prefs(context).edit().remove(account).apply();
            return null;
        } catch (Exception e) {
            // 偶发 Keystore 不可用/锁屏未就绪等瞬时读取异常：保留已存密文，下次重试
            return null;
        }
    }

    static synchronized void write(Context context, String value, String account) {
        if (!ACCOUNTS.contains(account)) return;
        SharedPreferences.Editor editor = prefs(context).edit();
        if (value == null || value.isEmpty()) {
            editor.remove(account).apply();
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = cipher.getIV();
            byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] all = new byte[iv.length + encrypted.length];
            System.arraycopy(iv, 0, all, 0, iv.length);
            System.arraycopy(encrypted, 0, all, iv.length, encrypted.length);
            editor.putString(account, Base64.encodeToString(all, Base64.NO_WRAP)).apply();
        } catch (KeyPermanentlyInvalidatedException e) {
            // 仅在密钥永久失效时清理旧密文；偶发 Keystore 不可用或锁屏异常不抹除既有有效令牌
            editor.remove(account).apply();
        } catch (Exception e) {
            // 瞬时 Keystore 异常保留旧值，避免唤醒瞬间误踢登录态
        }
    }

    static synchronized void clear(Context context) {
        prefs(context).edit().clear().apply();
    }
}
