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
const setupDeniedMessage = '只能在 App 内置的服务器设置页中修改服务器地址';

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
    // WebView 重建时可能仍报告先前的本地路由，而原生设置状态已更新。
    currentURL: 'capacitor://localhost/',
  };
  const tested = [];
  const saved = [];
  function isAuthorized() {
    const currentURL = new URL(state.currentURL);
    const isLocalCapacitorPage = currentURL.protocol === 'capacitor:' && currentURL.hostname === 'localhost';
    const isNativeSetupActive = state.savedUrl === null || state.setupVisible;
    return isLocalCapacitorPage && isNativeSetupActive;
  }
  return {
    state,
    tested,
    saved,
    isAuthorized,
    getServerUrl: async () => state.savedUrl,
    testServer: async (url) => {
      if (!isAuthorized()) return { ok: false, error: setupDeniedMessage };
      tested.push(url);
      return { ok: true, version: '2.1.13' };
    },
    saveServerUrl: async (url) => {
      if (!isAuthorized()) return { ok: false, error: setupDeniedMessage };
      const normalized = `${new URL(url).origin}/`;
      saved.push(normalized);
      state.savedUrl = normalized;
      state.setupVisible = false;
      return { ok: true, url: normalized };
    },
    openServerSettings: async () => {
      state.setupVisible = true;
      return true;
    },
    returnToServer: async () => {
      state.setupVisible = false;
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

test('原生设置状态未就绪时显示拒绝原因并恢复按钮，重开设置后可再次保存', async () => {
  const bridge = createNativeSettingsBridge('https://current.example/');
  bridge.state.currentURL = 'capacitor://localhost/erp/login';
  const setup = mountSetup(bridge.state.savedUrl, bridge);
  await settle();
  setup.elements.url.value = 'https://next.example';
  setup.elements.save.click();
  await settle();
  assert.match(setup.elements.msg.textContent, /连接失败.*只能在 App 内置的服务器设置页中修改服务器地址.*请检查地址/);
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

test('原生保存授权依赖本地来源与 ServerStore 设置状态，不再依赖固定根路径', () => {
  assert.match(serverStoreSource, /var canConfigureServerAddress:\s*Bool\s*\{\s*savedServerURL == nil \|\| showSetup\s*\}/);
  assert.match(nativePluginSource, /currentURL\.scheme\?\.lowercased\(\) == InstanceDescriptorDefaults\.scheme/);
  assert.match(nativePluginSource, /currentURL\.host\?\.lowercased\(\) == InstanceDescriptorDefaults\.hostname/);
  assert.match(nativePluginSource, /ServerStore\.shared\.canConfigureServerAddress/);
  const serverSettingsGuard = nativePluginSource.split('private func requireLocalPage')[1].split('private func requireBundledPage')[0];
  assert.doesNotMatch(serverSettingsGuard, /let path = currentURL\?\.path/);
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
