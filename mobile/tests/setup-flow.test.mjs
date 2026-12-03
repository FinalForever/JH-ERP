import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseServerUrl } = require('../www/server-url.js');
const setupScript = readFileSync(new URL('../www/setup.js', import.meta.url), 'utf8');
const rootDir = new URL('../../', import.meta.url);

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

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('首次填写、测试、保存后重新打开并切换服务器可完成两轮', async () => {
  const saved = [];
  const tested = [];
  const bridge = {
    testServer: async (url) => { tested.push(url); return { ok: true, version: '2.1.13' }; },
    saveServerUrl: async (url) => { saved.push(url); return { ok: true, url: `${url}/` }; },
  };

  const first = mountSetup(null, bridge);
  await settle();
  first.elements.url.value = 'https://first.example';
  first.elements.test.click();
  await settle();
  assert.match(first.elements.msg.textContent, /连接成功/);
  assert.equal(first.elements.test.disabled, false);

  first.elements.save.click();
  await settle();
  assert.deepEqual(saved, ['https://first.example/']);
  assert.equal(first.elements.save.disabled, false);

  // 模拟原生端切回设置页后的全新 WebView：应从已保存地址恢复，并可保存另一个地址。
  const second = mountSetup(saved[0], {
    ...bridge,
    saveServerUrl: async (url) => { saved.push(url); return { ok: true, url: `${url}/` }; },
  });
  await settle();
  assert.equal(second.elements.url.value, 'https://first.example');
  assert.equal(second.elements.return.hidden, false);
  second.elements.url.value = 'https://second.example';
  second.elements.save.click();
  await settle();

  assert.deepEqual(saved, ['https://first.example/', 'https://second.example/']);
  assert.equal(tested.length, 3);
  assert.equal(second.elements.save.disabled, false);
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
