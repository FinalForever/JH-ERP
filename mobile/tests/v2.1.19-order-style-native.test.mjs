// v2.1.19：开单界面样式保存到原生本机存储 + 开单页样式切换 + 内置界面构建标识（防止打包旧界面）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function memStore(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
}

test('原生偏好：启动时以原生存储为准（WKWebView localStorage 丢失也不回到经典），切换时同步写入原生', async () => {
  const nativeStore = new Map();
  const calls = [];
  globalThis.window = {
    addEventListener() {}, removeEventListener() {},
    erpMobile: {
      getUiPref: async (key) => { calls.push(['get', key]); return nativeStore.get(key) ?? null; },
      setUiPref: async (key, value) => { calls.push(['set', key, value]); nativeStore.set(key, value); return true; },
    },
  };
  const prefs = await import('../app/src/lib/app-prefs.ts');
  const KEY = prefs.ORDER_ENTRY_STYLE_KEY;

  // 1) 老版本只写了 localStorage：启动时迁移到原生
  const local = memStore({ [KEY]: 'compact' });
  assert.equal(await prefs.hydrateOrderEntryStyleFromNative(local), null);
  assert.deepEqual(calls.at(-1), ['set', KEY, 'compact']);
  assert.equal(nativeStore.get(KEY), 'compact');

  // 2) WebView localStorage 被清空 / 未落盘（读回经典）：原生值优先
  const lost = memStore({ [KEY]: 'classic' });
  assert.equal(await prefs.hydrateOrderEntryStyleFromNative(lost), 'compact');
  assert.equal(prefs.readOrderEntryStyle(lost), 'compact');
  assert.equal(lost.m.get(KEY), 'compact', '原生值回写 localStorage');
  assert.equal(prefs.getOrderEntryStylePersistence(lost), 'native');

  // 3) 切换：内存立即生效 + 原生同步保存
  let notified = 0;
  const unsubscribe = prefs.subscribeOrderEntryStyle(() => { notified += 1; });
  prefs.writeOrderEntryStyle('classic', lost);
  assert.equal(prefs.readOrderEntryStyle(lost), 'classic');
  await new Promise((r) => setImmediate(r));
  assert.equal(nativeStore.get(KEY), 'classic');
  assert.ok(notified >= 1);
  // 即使 localStorage 之后又读到旧值，本次运行仍以选择为准
  lost.setItem(KEY, 'compact');
  assert.equal(prefs.readOrderEntryStyle(lost), 'classic');
  unsubscribe();
  assert.equal(prefs.ORDER_ENTRY_STYLE_PERSISTENCE_LABELS.native, '已保存到 App 本机存储');
});

test('原生桥与 iOS / Android 插件：getUiPref / setUiPref 白名单（只允许开单界面样式 classic / compact）', () => {
  const bridge = read('../www/erp-mobile-bridge.js');
  assert.match(bridge, /getUiPref: function \(key\)/);
  assert.match(bridge, /setUiPref: function \(key, value\)/);
  const swift = read('../ios/App/App/JHNativePlugin.swift');
  assert.match(swift, /CAPPluginMethod\(name: "getUiPref"/);
  assert.match(swift, /CAPPluginMethod\(name: "setUiPref"/);
  assert.match(swift, /"jh\.mobile\.pref\.orderEntryStyle": \["classic", "compact"\]/);
  assert.match(swift, /UserDefaults\.standard\.set\(value, forKey: key\)/);
  const java = read('../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java');
  assert.match(java, /public void getUiPref\(PluginCall call\)/);
  assert.match(java, /public void setUiPref\(PluginCall call\)/);
  assert.match(java, /putString\(key, value\)\.commit\(\)/);
  assert.match(java, /"classic"\.equals\(value\) \|\| "compact"\.equals\(value\)/);
  assert.match(read('../app/src/main.tsx'), /hydrateOrderEntryStyleFromNative\(\)/);
});

test('开单页显示并可切换当前明细样式；设置页显示当前生效样式与界面构建标识', () => {
  const lines = read('../app/src/components/LineItems.tsx');
  assert.match(lines, /data-entry-style-switch data-effective-style=\{style\}/);
  assert.match(lines, /onClick=\{\(\) => writeOrderEntryStyle\(option\.value\)\}/);
  const mine = read('../app/src/pages/Mine.tsx');
  assert.match(mine, /data-order-entry-style-effective=\{entryStyle\}/);
  assert.match(mine, /当前生效：/);
  assert.match(mine, /data-ui-build=\{UI_BUILD\.version\}/);
  assert.match(mine, /data-ui-build-mismatch/);
  assert.match(mine, /App 版本/);
  assert.match(mine, /api\.get<\{ version: string \}>\('\/api\/version'\)/);
  assert.match(mine, /服务端版本/);
  assert.match(mine, /内置界面构建/);
  assert.match(mine, /电脑版「设置 → 账号与安全」/);
});

test('界面构建标识：UI 代码版本可独立于 App，目标 App 不匹配才提示旧产物', async () => {
  const { uiBuildMatchesApp, describeUiBuild } = await import('../app/src/lib/ui-build.ts');
  const ui = { version: '2.1.27', appVersion: '2.1.27', commit: 'abcdef123456', builtAt: '2026-12-05T08:00:00.000Z', builtAtMs: Date.UTC(2026, 11, 5, 8) };
  assert.equal(uiBuildMatchesApp('2.1.27', ui), true);
  assert.equal(uiBuildMatchesApp('2.1.27', ui), true, '内嵌 UI 目标 App 版本正确');
  assert.equal(uiBuildMatchesApp('2.1.26', ui), false, '目标 App 版本不同应提示重新构建');
  assert.equal(uiBuildMatchesApp('', ui), true, '浏览器预览无 App 版本时不误报');
  assert.match(describeUiBuild(ui), /^abcdef1 · /);
  assert.doesNotMatch(describeUiBuild(ui), /2\.1\.27/, '界面构建行不重复显示第三个版本号');
});

test('构建流水线保证 App 内置界面为本次新构建：vite 写 build-info.json、Gradle preBuild 校验、CI 校验 APK / IPA', () => {
  const vite = read('../app/vite.config.ts');
  assert.match(vite, /fileName: 'build-info\.json'/);
  assert.match(vite, /appVersion: String\(JSON\.parse\(readFileSync\(path\.join\(mobileDir, 'package\.json'\)/);
  assert.match(vite, /__JH_UI_BUILD__: JSON\.stringify\(uiBuild\)/);
  const mobileBuilder = read('../scripts/build-mobile-ui.mjs');
  assert.match(mobileBuilder, /build-info\.json 版本/);
  assert.match(mobileBuilder, /buildInfo\.appVersion !== appVersion/);
  const gradle = read('../android/app/build.gradle');
  assert.match(gradle, /tasks\.register\('verifyBundledMobileUi'\)/);
  assert.match(gradle, /tasks\.named\('preBuild'\) \{ dependsOn 'verifyBundledMobileUi' \}/);
  assert.match(gradle, /src\/main\/assets\/public\/erp\/build-info\.json/);
  assert.match(gradle, /info\.appVersion != jhExpectedAppVersion/);
  const android = read('../../.github/workflows/android.yml');
  assert.match(android, /unzip -p "\$\{SRC\}" assets\/public\/erp\/build-info\.json/);
  assert.match(android, /appVersion.*\$\{VERSION\}/);
  assert.ok(android.indexOf('npm run build:mobile-ui') < android.indexOf('npx cap sync android'));
  const ios = read('../../.github/workflows/ios.yml');
  assert.match(ios, /Payload\/App\.app\/public\/erp\/build-info\.json/);
  assert.match(ios, /appVersion.*steps\.version\.outputs\.version/);
  assert.ok(ios.indexOf('npm run build:mobile-ui') < ios.indexOf('npx cap sync ios'));
});
