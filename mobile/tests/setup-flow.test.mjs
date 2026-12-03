import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseServerUrl } = require('../www/server-url.js');
const setupScript = readFileSync(new URL('../www/setup.js', import.meta.url), 'utf8');
const serverStoreSource = readFileSync(new URL('../ios/App/App/ServerStore.swift', import.meta.url), 'utf8');
const nativePluginSource = readFileSync(new URL('../ios/App/App/JHNativePlugin.swift', import.meta.url), 'utf8');
const bridgeControllerSource = readFileSync(new URL('../ios/App/App/JHBridgeViewController.swift', import.meta.url), 'utf8');
const capacitorRouterSource = readFileSync(new URL('../node_modules/@capacitor/ios/Sources/Capacitor/Router.swift', import.meta.url), 'utf8');
const appRouterSource = readFileSync(new URL('../app/src/lib/router.ts', import.meta.url), 'utf8');
const appShellSource = readFileSync(new URL('../app/src/App.tsx', import.meta.url), 'utf8');
const setupDeniedCode = 'SERVER_SETTINGS_PAGE_REQUIRED';
const setupDeniedMessage = '服务器设置页状态已失效，请从 App 内重新打开设置页后再试';

class MockElement {
  constructor(id) {
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.hidden = id === 'return' || id === 'current' || id === 'warn';
    this.disabled = false;
    this.listeners = new Map();
  }

  addEventListener(type, handler) {
    this.listeners.set(type, handler);
  }

  click() {
    if (!this.disabled) this.listeners.get('click')?.({ preventDefault() {} });
  }

  dispatch(type, event = {}) {
    this.listeners.get(type)?.(event);
  }
}

function mountSetup(savedUrl, overrides = {}) {
  const elements = Object.fromEntries(
    ['url', 'msg', 'warn', 'save', 'test', 'return', 'current'].map((id) => [id, new MockElement(id)]),
  );
  const bridge = {
    getServerUrl: () => Promise.resolve(savedUrl),
    testServer: () => Promise.resolve({ ok: true, version: '2.1.13' }),
    saveServerUrl: () => Promise.resolve({ ok: true }),
    returnToServer: () => Promise.resolve(true),
    ...overrides,
  };
  const document = { getElementById: (id) => elements[id] };
  const window = { erpMobile: bridge, JHServerUrl: { parseServerUrl } };
  vm.runInNewContext(setupScript, { document, window, Promise });
  return { elements, bridge };
}

function createNativeSettingsBridge(initialUrl = null) {
  const state = {
    savedUrl: initialUrl,
    setupVisible: false,
    appStartPath: initialUrl ? 'erp/index.html' : null,
    // 原生 descriptor 选择 bundled setup 根页后授予本次 bridge 实例；WebView.url 可能仍是旧路由。
    setupBridgeAllowed: initialUrl === null,
    currentURL: 'capacitor://localhost/',
  };
  const tested = [];
  const saved = [];
  function isAuthorized() {
    const isNativeSetupActive = state.savedUrl === null || state.setupVisible;
    return state.setupBridgeAllowed && isNativeSetupActive;
  }
  return {
    state,
    tested,
    saved,
    isAuthorized,
    getServerUrl: async () => state.savedUrl,
    testServer: async (url) => {
      if (!isAuthorized()) return { ok: false, code: setupDeniedCode, error: setupDeniedMessage };
      tested.push(url);
      return { ok: true, version: '2.1.13' };
    },
    saveServerUrl: async (url) => {
      if (!isAuthorized()) return { ok: false, code: setupDeniedCode, error: setupDeniedMessage };
      const normalized = `${new URL(url).origin}/`;
      saved.push(normalized);
      state.savedUrl = normalized;
      state.setupVisible = false;
      state.appStartPath = 'erp/index.html';
      return { ok: true, url: normalized };
    },
    openServerSettings: async () => {
      state.setupVisible = true;
      state.appStartPath = null;
      state.setupBridgeAllowed = true;
      return true;
    },
    returnToServer: async () => {
      state.setupVisible = false;
      state.appStartPath = 'erp/index.html';
      state.setupBridgeAllowed = false;
      return Boolean(state.savedUrl);
    },
  };
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('首次填写、测试、保存进入后再切换服务器并测试保存，旧本地路由不会误拒绝', async () => {
  const bridge = createNativeSettingsBridge();
  const first = mountSetup(null, bridge);
  await settle();
  first.elements.url.value = 'https://first.example';
  first.elements.test.click();
  await settle();
  assert.match(first.elements.msg.textContent, /连接成功/);
  assert.equal(first.elements.test.disabled, false);

  first.elements.save.click();
  await settle();
  assert.deepEqual(bridge.saved, ['https://first.example/']);
  assert.equal(bridge.state.setupVisible, false);
  assert.equal(bridge.state.appStartPath, 'erp/index.html');
  assert.equal(first.elements.save.disabled, false);

  // 业务登录页的旧本地 URL 不应覆盖原生端重新打开设置页的授权状态。
  bridge.state.currentURL = 'capacitor://localhost/erp/login';
  await bridge.openServerSettings();
  const second = mountSetup(bridge.state.savedUrl, bridge);
  await settle();
  assert.equal(second.elements.url.value, 'https://first.example');
  assert.equal(second.elements.return.hidden, false);
  second.elements.url.value = 'https://second.example';
  second.elements.test.click();
  await settle();
  assert.match(second.elements.msg.textContent, /连接成功/);
  second.elements.save.click();
  await settle();

  assert.deepEqual(bridge.saved, ['https://first.example/', 'https://second.example/']);
  assert.deepEqual(bridge.tested, [
    'https://first.example/',
    'https://first.example/',
    'https://second.example/',
    'https://second.example/',
  ]);
  assert.equal(bridge.state.savedUrl, 'https://second.example/');
  assert.equal(bridge.state.setupVisible, false);
  assert.equal(second.elements.save.disabled, false);
  assert.equal(bridge.isAuthorized(), false);
});

test('非设置路由创建的 bridge 被拒绝时不伪报网络失败，重开原生设置后可保存', async () => {
  const bridge = createNativeSettingsBridge('https://current.example/');
  bridge.state.currentURL = 'https://example.invalid/';
  const setup = mountSetup(bridge.state.savedUrl, bridge);
  await settle();
  setup.elements.url.value = 'https://next.example';
  setup.elements.save.click();
  await settle();
  assert.match(setup.elements.msg.textContent, /设置页状态已失效/);
  assert.doesNotMatch(setup.elements.msg.textContent, /连接失败|请检查地址/);
  assert.equal(setup.elements.save.disabled, false);

  await bridge.openServerSettings();
  setup.elements.save.click();
  await settle();
  assert.deepEqual(bridge.saved, ['https://next.example/']);
  assert.equal(bridge.state.setupVisible, false);
  assert.equal(setup.elements.save.disabled, false);
});

test('连接或保存异常会显示错误并重新启用操作按钮', async () => {
  const connection = mountSetup(null, {
    testServer: async () => { throw new Error('网络异常'); },
  });
  connection.elements.url.value = 'https://server.example';
  connection.elements.test.click();
  await settle();
  assert.match(connection.elements.msg.textContent, /连接失败.*网络异常/);
  assert.equal(connection.elements.test.disabled, false);

  const saving = mountSetup(null, {
    saveServerUrl: async () => { throw new Error('保存异常'); },
  });
  saving.elements.url.value = 'https://server.example';
  saving.elements.save.click();
  await settle();
  assert.match(saving.elements.msg.textContent, /连接或保存失败.*保存异常/);
  assert.equal(saving.elements.save.disabled, false);
});

test('首次保存后从显式 ERP 本地启动文件进入登录，不让 CapacitorRouter 回退到根设置页', () => {
  assert.match(serverStoreSource, /var activeAppStartPath:\s*String\?\s*\{[\s\S]*?return "erp\/index\.html"/);
  assert.match(bridgeControllerSource, /descriptor\.serverURL = nil/);
  assert.match(bridgeControllerSource, /descriptor\.appStartPath = appStartPath/);
  assert.match(bridgeControllerSource, /override func router\(\) -> Router\s*\{\s*JHStaticExportRouter\(\)/);
  assert.match(bridgeControllerSource, /routePath\.hasPrefix\("\/erp\/"\)/);
  assert.match(bridgeControllerSource, /return basePath \+ directoryPath \+ "index\.html"/);
  assert.match(capacitorRouterSource, /if pathUrl\.pathExtension\.isEmpty\s*\{\s*return basePath \+ "\/index\.html"/);
  assert.match(capacitorRouterSource, /return basePath \+ path/);
  // 新版内置界面是单页应用：未登录时在 erp/index.html 内用 hash 路由切到 #/login，不再整页跳转目录
  assert.match(appRouterSource, /if \(!loggedIn && normalized !== '\/login'\) return '\/login';/);
  assert.match(appShellSource, /guardRoute\(route\.path, Boolean\(user\)\)/);
});

test('原生设置授权绑定到选定的设置路由实例，不再依赖 WKWebView 当前 URL', () => {
  assert.match(serverStoreSource, /var canConfigureServerAddress:\s*Bool\s*\{\s*savedServerURL == nil \|\| showSetup\s*\}/);
  assert.match(bridgeControllerSource, /isServerSettingsPageInstance = appStartPath == nil/);
  assert.match(bridgeControllerSource, /nativePlugin\.setServerSettingsPageInstance\(isServerSettingsPageInstance\)/);
  assert.match(nativePluginSource, /setupBridgeAllowed = self\?\.isServerSettingsPageInstance \?\? false/);
  assert.match(nativePluginSource, /ServerStore\.shared\.canConfigureServerAddress/);
  const serverSettingsGuard = nativePluginSource.split('private func requireLocalPage')[1].split('private func requireBundledPage')[0];
  assert.doesNotMatch(serverSettingsGuard, /webView\?\.url|InstanceDescriptorDefaults/);
  assert.doesNotMatch(serverSettingsGuard, /let path = currentURL\?\.path/);
  assert.match(setupScript, /SERVER_SETTINGS_PAGE_REQUIRED/);
});

test('设置/错误页固定从站点根路径加载资源，登录页提供原生切换入口', () => {
  const indexHtml = readFileSync(new URL('../www/index.html', import.meta.url), 'utf8');
  const errorHtml = readFileSync(new URL('../www/error.html', import.meta.url), 'utf8');
  assert.match(indexHtml, /href="\/setup\.css"/);
  assert.match(indexHtml, /src="\/server-url\.js"/);
  assert.match(indexHtml, /src="\/setup\.js"/);
  assert.match(errorHtml, /href="\/setup\.css"/);
  assert.match(errorHtml, /src="\/error\.js"/);

  const loginPage = readFileSync(new URL('../../src/app/login/page.tsx', import.meta.url), 'utf8');
  const switchButton = readFileSync(new URL('../../src/components/MobileServerSwitchButton.tsx', import.meta.url), 'utf8');
  assert.match(loginPage, /<MobileServerSwitchButton/);
  assert.match(switchButton, /getMobileBridge\(\) !== null/);
  assert.match(switchButton, /openServerSettings\(\)/);
});
