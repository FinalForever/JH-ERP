// v2.1.15 Android 客户端：原生桥 Android 路径（客户端标识、API 改写、返回键、分享/打印/下载）与 Android 工程配置
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const bridgeSource = read('../www/erp-mobile-bridge.js');
const SERVER = 'http://192.168.1.88:3000';
const flush = () => new Promise((r) => setTimeout(r, 20));

function loadAndroidBridge({ fetchImpl, href = 'https://localhost/erp/index.html', hash = '' } = {}) {
  const nativeCalls = [];
  const callbacks = [];
  const fetchCalls = [];
  const windowListeners = {};
  const history = { backs: 0, back() { this.backs += 1; } };
  class FakeHeaders {
    constructor(init) { this.map = new Map(); if (init) for (const [k, v] of (init instanceof FakeHeaders ? init.map : Object.entries(init))) this.map.set(k.toLowerCase(), v); }
    get(k) { return this.map.get(k.toLowerCase()) ?? null; }
    set(k, v) { this.map.set(k.toLowerCase(), v); }
  }
  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.cancelable = Boolean(init && init.cancelable); this.defaultPrevented = false; }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  }
  const url = new URL(href);
  const window = {
    location: { href, origin: url.origin, pathname: url.pathname, hash },
    history,
    alert: () => {},
    open: () => ({}),
    addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
    dispatchEvent: (event) => { for (const fn of windowListeners[event.type] || []) fn(event); return !event.defaultPrevented; },
    fetch: (u, init) => { fetchCalls.push({ url: u, init }); return Promise.resolve(fetchImpl ? fetchImpl(u, init) : { ok: true, status: 200, headers: { get: () => null }, clone() { return this; }, json: () => Promise.resolve({}) }); },
    Capacitor: {
      getPlatform: () => 'android',
      nativePromise: (plugin, method, options) => {
        nativeCalls.push({ plugin, method, options });
        if (method === 'getServerUrl') return Promise.resolve({ url: SERVER + '/' });
        if (method === 'getAuthContext') return Promise.resolve({ sessionToken: 'tok-android' });
        return Promise.resolve({ ok: true });
      },
      nativeCallback: (plugin, method, options, cb) => { callbacks.push({ plugin, method, options, cb }); return 'cb1'; },
    },
  };
  class FakeFileReader {
    readAsDataURL(blob) { this.result = 'data:' + blob.type + ';base64,' + Buffer.from(blob.text).toString('base64'); setTimeout(() => this.onload(), 0); }
  }
  const context = {
    window, CustomEvent: FakeCustomEvent,
    document: { documentElement: null, querySelector: () => null, addEventListener: () => {} },
    Headers: FakeHeaders, Request: class {}, URL, FileReader: FakeFileReader, Promise, setTimeout, Map, Object, String, Error,
    HTMLImageElement: undefined, Element: function () {}, MutationObserver: undefined,
  };
  context.Element.prototype = { setAttribute() {} };
  vm.createContext(context);
  vm.runInContext(bridgeSource, context);
  return { window, nativeCalls, callbacks, fetchCalls, history };
}

test('Android：客户端标识 jh-mobile-android/2.1.23，/api 请求从 https://localhost 改写到服务器并附 Bearer', async () => {
  const env = loadAndroidBridge();
  const bridge = env.window.erpMobile;
  assert.equal(bridge.platform, 'android');
  assert.equal(bridge.clientId, 'jh-mobile-android/2.1.23');
  assert.equal(bridge.appVersion, JSON.parse(read('../package.json')).version);
  await env.window.fetch('/api/auth/me?x=1');
  const sent = env.fetchCalls[0];
  assert.equal(sent.url, SERVER + '/api/auth/me?x=1');
  assert.equal(sent.init.headers.get('X-JH-Client'), 'jh-mobile-android/2.1.23');
  assert.equal(sent.init.headers.get('Authorization'), 'Bearer tok-android');
  assert.equal(sent.init.mode, 'cors');
  assert.equal(sent.init.credentials, 'omit');
  // 非 /api 与外部地址不改写
  await env.window.fetch('https://localhost/erp/assets/a.js');
  assert.equal(env.fetchCalls[1].url, 'https://localhost/erp/assets/a.js');
});

test('Android：sharePdf / shareImage / shareFile / printPdf 走同名 JHNative 原生方法', async () => {
  const env = loadAndroidBridge();
  const bridge = env.window.erpMobile;
  assert.equal((await bridge.sharePdf({ base64: 'JVBERi0=', filename: '单据.pdf' })).ok, true);
  assert.equal((await bridge.shareImage({ dataUrl: 'data:image/png;base64,iVBOR', filename: '单据.png' })).ok, true);
  assert.equal((await bridge.printPdf({ base64: 'JVBERi0=', jobName: 'XSD001' })).ok, true);
  const calls = env.nativeCalls.filter((c) => c.plugin === 'JHNative' && c.method !== 'getServerUrl');
  assert.deepEqual(calls.map((c) => [c.method, c.options.mimeType || null]), [
    ['shareFile', 'application/pdf'], ['shareFile', 'image/png'], ['printPdf', null],
  ]);
  assert.equal(calls[1].options.base64, 'iVBOR');
  assert.equal(calls[2].options.jobName, 'XSD001');
});

test('Android：downloadFile 拉取附件后交给系统分享（Content-Disposition 文件名）', async () => {
  const env = loadAndroidBridge({
    fetchImpl: () => ({
      ok: true, status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-disposition' ? `attachment; filename*=UTF-8''${encodeURIComponent('客户对账单.xlsx')}` : null) },
      blob: () => Promise.resolve({ type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', text: 'x' }),
      clone() { return this; }, json: () => Promise.resolve({}),
    }),
  });
  const result = await env.window.erpMobile.downloadFile('/api/finance/reconciliation/export');
  assert.equal(result.ok, true);
  const share = env.nativeCalls.find((c) => c.method === 'shareFile');
  assert.equal(share.options.filename, '客户对账单.xlsx');
});

test('Android 返回键：注册 App backButton 监听；弹层拦截 → 子页面后退 → 分析/我的回首页 → 首页退出', async () => {
  const sub = loadAndroidBridge({ hash: '#/sales/12' });
  const listener = sub.callbacks.find((c) => c.plugin === 'App' && c.method === 'addListener');
  assert.ok(listener, '未注册 backButton 监听');
  assert.equal(listener.options.eventName, 'backButton');
  // 子页面：history.back()
  listener.cb({ canGoBack: true });
  assert.equal(sub.history.backs, 1);
  // 弹层拦截（SPA 的 useBackClose 会 preventDefault）
  sub.window.addEventListener('jh-mobile-back', (event) => event.preventDefault());
  assert.equal(sub.window.erpMobile.handleBackButton({ canGoBack: true }), 'handled');
  assert.equal(sub.history.backs, 1);

  const tab = loadAndroidBridge({ hash: '#/mine' });
  assert.equal(tab.window.erpMobile.handleBackButton({ canGoBack: true }), 'home');
  assert.equal(tab.window.location.hash, '#/');

  const home = loadAndroidBridge({ hash: '#/' });
  assert.equal(home.window.erpMobile.handleBackButton({ canGoBack: true }), 'exit');
  await flush();
  assert.ok(home.nativeCalls.some((c) => c.plugin === 'App' && c.method === 'exitApp'));

  const setup = loadAndroidBridge({ href: 'https://localhost/index.html' });
  assert.equal(setup.window.erpMobile.handleBackButton({ canGoBack: true }), 'exit');

  const login = loadAndroidBridge({ hash: '#/login' });
  assert.equal(login.window.erpMobile.handleBackButton({ canGoBack: false }), 'exit');
});

test('iOS 不注册返回键监听（无硬件返回键）', () => {
  const src = bridgeSource;
  assert.match(src, /if \(platform === 'android' && typeof cap\.nativeCallback === 'function'\)/);
});

test('页面通过 <script src="/erp-mobile-bridge.js"> 加载桥（Android），在业务脚本之前', () => {
  for (const rel of ['../www/index.html', '../www/error.html', '../app/index.html']) {
    const html = read(rel);
    const bridgeIdx = html.indexOf('<script src="/erp-mobile-bridge.js"></script>');
    assert.ok(bridgeIdx > 0, rel);
    const firstOther = html.search(/<script (?:type="module" )?src="(?!\/erp-mobile-bridge)/);
    assert.ok(firstOther === -1 || bridgeIdx < firstOther, rel);
  }
  assert.match(bridgeSource, /if \(window\.erpMobile\) return;/, '重复加载自动跳过（iOS 已由 WKUserScript 注入）');
});

test('SPA：抽屉与全屏预览在 Android 返回键时关闭', () => {
  assert.match(read('../app/src/components/ui.tsx'), /useBackClose\(onClose\)/);
  assert.match(read('../app/src/components/ZoomViewer.tsx'), /useBackClose\(onClose\)/);
  assert.match(read('../app/src/lib/back-button.ts'), /jh-mobile-back/);
});

// ------------------------------------------------------------------ Android 工程配置

const javaDir = '../android/app/src/main/java/com/jherp/mobile/';

test('Android 原生插件 JHNative 实现与 iOS 相同的全部方法', () => {
  const swift = read('../ios/App/App/JHNativePlugin.swift');
  const iosMethods = [...swift.matchAll(/CAPPluginMethod\(name: "(\w+)"/g)].map((m) => m[1]).sort();
  const java = read(javaDir + 'JHNativePlugin.java');
  assert.match(java, /@CapacitorPlugin\(name = "JHNative"\)/);
  const androidMethods = [...java.matchAll(/@PluginMethod\s+public void (\w+)\(PluginCall call\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(androidMethods, iosMethods);
  assert.match(java, /"jh-mobile-android\/" \+ appVersion/);
  assert.match(java, /PrintManager/);
  assert.match(java, /FileProvider\.getUriForFile/);
  assert.match(java, /Intent\.ACTION_SEND/);
  assert.match(java, /SERVER_SETTINGS_PAGE_REQUIRED/);
  assert.match(java, /仅 App 内置界面可调用此功能/);
  const main = read(javaDir + 'MainActivity.java');
  assert.match(main, /registerPlugin\(JHNativePlugin\.class\);\s*super\.onCreate/);
  const store = read(javaDir + 'ServerStore.java');
  assert.match(store, /APP_START_URL = LOCAL_ORIGIN \+ "\/erp\/index\.html"/);
  assert.match(store, /LOCAL_ORIGIN = "https:\/\/localhost"/);
  assert.match(read(javaDir + 'TokenStore.java'), /AndroidKeyStore/);
});

test('Android 服务器地址规则与 server-url.js 一致（局域网判定、明文 http 仅限局域网）', async () => {
  const store = read(javaDir + 'ServerStore.java');
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const js = req('../www/server-url.js');
  // Java 中的私网判断条件与 JS 相同
  for (const cond of ['a == 10', 'a == 127', '(a == 172 && b >= 16 && b <= 31)', '(a == 192 && b == 168)', '(a == 100 && b >= 64 && b <= 127)', '(a == 169 && b == 254)']) {
    assert.ok(store.includes(cond), cond);
  }
  assert.equal(js.isLocalNetworkHost('192.168.1.88'), true);
  assert.equal(js.isLocalNetworkHost('erp.example.com'), false);
  assert.match(store, /cleartextPolicyError/);
});

test('AndroidManifest：相机权限、网络安全配置（允许局域网明文 + 用户 CA）、FileProvider 仅缓存目录', () => {
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.match(manifest, /android\.permission\.INTERNET/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /androidx\.core\.content\.FileProvider/);
  const nsc = read('../android/app/src/main/res/xml/network_security_config.xml');
  assert.match(nsc, /cleartextTrafficPermitted="true"/);
  assert.match(nsc, /<certificates src="user" \/>/);
  const paths = read('../android/app/src/main/res/xml/file_paths.xml');
  assert.match(paths, /<cache-path name="jh_share" path="jh-share\/" \/>/);
  assert.doesNotMatch(paths, /external-path/);
  const strings = read('../android/app/src/main/res/values/strings.xml');
  assert.match(strings, /<string name="app_name">嘉恒进销存<\/string>/);
});

test('Capacitor 配置：Android UA 标记、https://localhost、允许局域网 http 混合内容；包名与 iOS Bundle ID 一致', () => {
  const cap = JSON.parse(read('../capacitor.config.json'));
  const version = JSON.parse(read('../package.json')).version;
  assert.equal(cap.appId, 'com.jherp.mobile');
  assert.equal(cap.android.appendUserAgent, `JHERPMobile/${version} (Android)`);
  assert.equal(cap.server.androidScheme, 'https');
  assert.equal(cap.android.allowMixedContent, true);
  assert.equal(cap.android.webContentsDebuggingEnabled, false);
  const gradle = read('../android/app/build.gradle');
  assert.match(gradle, /applicationId "com\.jherp\.mobile"/);
  assert.match(gradle, new RegExp(`versionName "${version.replace(/\./g, '\\.')}"`));
  assert.match(gradle, /jhVersionCode/);
  assert.match(gradle, /targetSdkVersion rootProject\.ext\.targetSdkVersion/);
  const pkg = JSON.parse(read('../package.json'));
  assert.equal(pkg.dependencies['@capacitor/android'].replace(/^\^/, '').split('.')[0], pkg.dependencies['@capacitor/ios'].replace(/^\^/, '').split('.')[0]);
});

test('Android CI 工作流：android-v* 标签与手动触发、JDK 21、构建 UI、cap sync android、签名 APK 发布 Release', () => {
  const wf = read('../../.github/workflows/android.yml');
  assert.match(wf, /tags:\s*\n\s*- 'android-v\*'/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /java-version: '21'/);
  assert.match(wf, /npm run build:mobile-ui/);
  assert.match(wf, /npx cap sync android/);
  assert.match(wf, /assembleRelease/);
  assert.match(wf, /apksigner" verify --print-certs/);
  assert.match(wf, /JH-ERP-Android-v\$\{VERSION\}-\$\{BUILD\}\.apk/);
  assert.doesNotMatch(wf, /jherp-sideload|BEGIN PRIVATE KEY/);
  assert.ok(!existsSync(new URL('../android/keystore', import.meta.url)), '签名密钥不得提交到仓库');
});
