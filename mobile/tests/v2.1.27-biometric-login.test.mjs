import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { ApiError, createApiClient } from '../app/src/lib/api.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

function createNativeBridge() {
  const calls = [];
  const nativeResults = {
    getServerUrl: { url: 'https://synthetic.example/' },
    getAuthContext: { sessionToken: null },
    biometricLoginStatus: { available: true, enabled: true, biometryType: 'faceId', reason: '' },
    saveBiometricLoginCredential: { ok: true },
    getBiometricLoginCredential: { ok: true, credential: { serverUrl: 'https://synthetic.example/', account: 'synthetic-shop', username: 'qa-user', password: 'synthetic-password' } },
    clearBiometricLoginCredential: { ok: true },
  };
  class HeadersMock {
    constructor(init) { this.values = new Map(Object.entries(init || {}).map(([key, value]) => [key.toLowerCase(), value])); }
    get(key) { return this.values.get(key.toLowerCase()) ?? null; }
    set(key, value) { this.values.set(key.toLowerCase(), value); }
  }
  function Element() {}
  Element.prototype.setAttribute = function () {};
  const window = {
    location: { href: 'https://localhost/erp/index.html', origin: 'https://localhost', pathname: '/erp/index.html' },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, clone() { return this; }, json: async () => ({}) }),
    Capacitor: {
      getPlatform: () => 'ios',
      nativePromise: (plugin, method, options) => {
        calls.push({ plugin, method, options });
        return Promise.resolve(nativeResults[method] || { ok: true });
      },
    },
  };
  const document = { documentElement: { classList: { add() {} } }, querySelector: () => null, addEventListener() {} };
  const context = { window, document, Headers: HeadersMock, Request: class {}, URL, Promise, Map, Object, String, Error, setTimeout, Element, HTMLImageElement: undefined, MutationObserver: undefined };
  vm.createContext(context);
  vm.runInContext(read('../www/erp-mobile-bridge.js'), context);
  return { window, calls, nativeResults };
}

test('原生桥直登接口：状态/保存/解封/清除均直达插件，不把密码写入 Web 存储', async () => {
  const native = createNativeBridge();
  const oldWindow = globalThis.window;
  globalThis.window = native.window;
  try {
    const { loadBiometricLoginStatus, saveBiometricLoginCredential, getBiometricLoginCredential, clearBiometricLoginCredential } = await import('../app/src/lib/biometric-login.ts');
    assert.deepEqual(await loadBiometricLoginStatus(), { available: true, enabled: true, biometryType: 'faceId', reason: '' });
    const credential = { serverUrl: 'https://synthetic.example/', account: 'synthetic-shop', username: 'qa-user', password: 'synthetic-password' };
    assert.equal((await saveBiometricLoginCredential(credential)).ok, true);
    const opened = await getBiometricLoginCredential(credential.serverUrl);
    assert.equal(opened.credential.password, credential.password);
    assert.equal((await clearBiometricLoginCredential()).ok, true);
    assert.deepEqual(native.calls.filter((entry) => entry.method.includes('BiometricLogin') || entry.method === 'biometricLoginStatus').map((entry) => entry.method), [
      'biometricLoginStatus', 'saveBiometricLoginCredential', 'getBiometricLoginCredential', 'clearBiometricLoginCredential',
    ]);
    assert.equal(native.calls.find((entry) => entry.method === 'saveBiometricLoginCredential').options.password, credential.password);
    assert.equal('localStorage' in native.window, false);
    assert.doesNotMatch(read('../app/src/pages/Login.tsx'), /localStorage\.setItem\([^\n]*password/i);
    assert.doesNotMatch(read('../app/src/pages/Mine.tsx'), /localStorage\.setItem\([^\n]*password/i);
  } finally {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
  }
});

test('生物识别登录接口 401 不会被误当成已登录会话失效；TOTP 仍走原生输入后再次登录', async () => {
  const expired = [];
  const api = createApiClient({
    onUnauthorized: (path) => expired.push(path),
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: '当前登录密码不正确', requireTotp: true }) }),
  });
  await assert.rejects(api.post('/api/auth/verify-biometric-login', { password: 'wrong' }), (error) => error instanceof ApiError && error.status === 401);
  assert.deepEqual(expired, []);
  const login = read('../app/src/pages/Login.tsx');
  assert.match(login, /getBiometricLoginCredential\(server\)/);
  assert.match(login, /if \(data\?\.requireTotp\)/);
  assert.match(login, /pendingBiometricLogin\?\.password/);
  assert.match(login, /totpCode\.trim\(\)/);
});

test('开启直登需当前密码与已启用 TOTP；服务端只验证当前登录账套身份，不签发会话', () => {
  const route = read('../../src/app/api/auth/verify-biometric-login/route.ts');
  assert.match(route, /requireAuth\(\)/);
  assert.match(route, /auth\.user\.isSuperAdmin/);
  assert.match(route, /enterTenantSchema\(auth\.user\.tenantSchema/);
  assert.match(route, /verifyPassword\(parsed\.data\.password, user\.passwordHash\)/);
  assert.match(route, /verifyTotpCode\(parsed\.data\.totpCode, user\.totpSecret\)/);
  // v2.1.94：统一走 noStoreJson（禁缓存头在 @/lib/api-cache 的 NO_STORE_HEADERS 里）
  assert.match(route, /noStoreJson/);
  assert.match(route, /import \{ noStoreJson, withNoStore \} from '@\/lib\/api-cache';/);
  assert.doesNotMatch(route, /setSessionCookie|signSessionToken|mobileToken/);
  const settings = read('../app/src/pages/Mine.tsx');
  assert.match(settings, /<BiometricLoginSettings \/>/);
  assert.match(settings, /verify-biometric-login/);
  assert.match(settings, /saveBiometricLoginCredential\(\{ serverUrl: server, account, username: user\.username, password \}\)/);
  assert.match(settings, /不保存动态验证码/);
});

test('iOS Keychain 使用 biometryCurrentSet 与设备本机不可迁移保护；切换服务器清除直登项', () => {
  const swift = read('../ios/App/App/JHNativePlugin.swift');
  assert.match(swift, /SecAccessControlCreateWithFlags\(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, \.biometryCurrentSet/);
  assert.match(swift, /kSecAttrSynchronizable as String\] = false/);
  for (const method of ['biometricLoginStatus', 'saveBiometricLoginCredential', 'getBiometricLoginCredential', 'clearBiometricLoginCredential']) {
    assert.match(swift, new RegExp(`CAPPluginMethod\\(name: "${method}"`));
  }
  const serverStore = read('../ios/App/App/ServerStore.swift');
  assert.match(serverStore, /\.biometric-login/);
  assert.match(serverStore, /jh\.biometricLogin\.enabled/);
});

test('Android Keystore 每次操作需强生物识别 CryptoObject，生物识别集合变更使密钥失效', () => {
  const store = read('../android/app/src/main/java/com/jherp/mobile/BiometricCredentialStore.java');
  assert.match(store, /setUserAuthenticationRequired\(true\)/);
  assert.match(store, /setUserAuthenticationParameters\(0, KeyProperties\.AUTH_BIOMETRIC_STRONG\)/);
  assert.match(store, /setInvalidatedByBiometricEnrollment\(true\)/);
  assert.match(store, /AES\/GCM\/NoPadding/);
  const plugin = read('../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java');
  assert.match(plugin, /new BiometricPrompt\.CryptoObject\(operation\.cipher\)/);
  assert.match(plugin, /getCryptoObject\(\)\.getCipher\(\)/);
  const serverStore = read('../android/app/src/main/java/com/jherp/mobile/ServerStore.java');
  assert.match(serverStore, /BiometricCredentialStore\.clear\(context\)/);
});
