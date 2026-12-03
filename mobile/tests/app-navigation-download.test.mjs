import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const bridgeSource = readFileSync(new URL('../www/erp-mobile-bridge.js', import.meta.url), 'utf8');
const fullPageNavigation = readFileSync(new URL('../../src/lib/full-page-navigation.ts', import.meta.url), 'utf8');
const switchButton = readFileSync(new URL('../../src/components/MobileServerSwitchButton.tsx', import.meta.url), 'utf8');
const salesList = readFileSync(new URL('../../src/components/modules/SalesOrderListView.tsx', import.meta.url), 'utf8');

const SERVER = 'https://erp.example.com';

function loadBridge({ fetchImpl } = {}) {
  const nativeCalls = [];
  const fetchCalls = [];
  const alerts = [];
  const openCalls = [];
  const clickListeners = [];
  class FakeHeaders {
    constructor(init) { this.map = new Map(); if (init) for (const [k, v] of (init instanceof FakeHeaders ? init.map : Object.entries(init))) this.map.set(k.toLowerCase(), v); }
    get(k) { return this.map.get(k.toLowerCase()) ?? null; }
    set(k, v) { this.map.set(k.toLowerCase(), v); }
  }
  const window = {
    location: { href: 'capacitor://localhost/erp/index.html', origin: new URL('capacitor://localhost/erp/index.html').origin, pathname: '/erp/index.html' },
    alert: (m) => alerts.push(m),
    open: (...args) => { openCalls.push(args); return {}; },
    fetch: (url, init) => {
      fetchCalls.push({ url, init });
      return Promise.resolve(fetchImpl(url, init));
    },
    Capacitor: {
      getPlatform: () => 'ios',
      nativePromise: (plugin, method, options) => {
        nativeCalls.push({ plugin, method, options });
        if (method === 'getServerUrl') return Promise.resolve({ url: SERVER + '/' });
        if (method === 'getAuthContext') return Promise.resolve({ sessionToken: 'tok' });
        return Promise.resolve({ ok: true });
      },
    },
  };
  class FakeFileReader {
    readAsDataURL(blob) { this.result = 'data:' + blob.type + ';base64,' + Buffer.from(blob.text).toString('base64'); setTimeout(() => this.onload(), 0); }
  }
  const context = {
    window,
    document: {
      documentElement: null,
      querySelector: () => null,
      addEventListener: (type, fn) => { if (type === 'click') clickListeners.push(fn); },
    },
    Headers: FakeHeaders,
    Request: class {},
    URL,
    FileReader: FakeFileReader,
    Promise,
    setTimeout,
    Map,
    Object,
    String,
    Error,
    HTMLImageElement: undefined,
    Element: function () {},
    MutationObserver: undefined,
  };
  context.Element.prototype = { setAttribute() {} };
  context.self = context.window;
  vm.createContext(context);
  vm.runInContext(bridgeSource, context);
  return { window, nativeCalls, fetchCalls, alerts, openCalls, clickListeners };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

function fileResponse(name) {
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-disposition' ? `attachment; filename*=UTF-8''${encodeURIComponent(name)}` : null) },
    blob: () => Promise.resolve({ type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', text: 'xlsx-bytes' }),
    json: () => Promise.resolve({}),
    clone() { return this; },
  };
}

test('downloadFile 带 Bearer 令牌请求服务器 API，并以服务器文件名交给原生分享面板', async () => {
  const env = loadBridge({ fetchImpl: () => fileResponse('销售单明细.xlsx') });
  const result = await env.window.erpMobile.downloadFile('/api/export/excel?type=sales');
  assert.equal(result.ok, true);
  assert.equal(env.fetchCalls[0].url, SERVER + '/api/export/excel?type=sales');
  assert.equal(env.fetchCalls[0].init.headers.get('Authorization'), 'Bearer tok');
  const share = env.nativeCalls.find((c) => c.method === 'shareFile');
  assert.equal(share.options.filename, '销售单明细.xlsx');
  assert.equal(Buffer.from(share.options.base64, 'base64').toString(), 'xlsx-bytes');
});

test('window.open 打开 /api 导出地址时不跳走 WebView，改走原生分享；外部地址保持原行为', async () => {
  const env = loadBridge({ fetchImpl: () => fileResponse('对账单.xlsx') });
  assert.equal(env.window.open('/api/finance/reconciliation/export?kind=c', '_blank'), null);
  await flush();
  assert.ok(env.nativeCalls.some((c) => c.method === 'shareFile' && c.options.filename === '对账单.xlsx'));
  env.window.open('https://example.org/', '_blank');
  assert.equal(env.openCalls.length, 1);
});

test('点击 /api 模板链接被拦截，不触发整页跳转', async () => {
  const env = loadBridge({ fetchImpl: () => fileResponse('客户导入模板.xlsx') });
  let prevented = false;
  const anchor = { href: 'capacitor://localhost/api/customers/import?template=1', getAttribute: () => null, hasAttribute: () => false };
  env.clickListeners.forEach((fn) => fn({ target: { closest: () => anchor }, preventDefault() { prevented = true; }, stopPropagation() {} }));
  await flush();
  assert.equal(prevented, true);
  assert.ok(env.nativeCalls.some((c) => c.method === 'shareFile' && c.options.filename === '客户导入模板.xlsx'));
});

test('服务器返回错误时提示真实原因，不调用分享面板', async () => {
  const env = loadBridge({ fetchImpl: () => ({ ok: false, status: 403, headers: { get: () => null }, json: () => Promise.resolve({ error: '无导出权限' }), clone() { return this; } }) });
  const result = await env.window.erpMobile.downloadFile('/api/export/excel');
  assert.equal(result.ok, false);
  assert.deepEqual(env.alerts, ['文件导出失败：无导出权限']);
  assert.equal(env.nativeCalls.some((c) => c.method === 'shareFile'), false);
});

test('移动静态构建的整页跳转补上 /erp basePath，避免登录后落回 App 根设置页', () => {
  assert.match(fullPageNavigation, /NEXT_PUBLIC_MOBILE_APP === '1' \? '\/erp' : ''/);
  assert.match(fullPageNavigation, /path === '\/' \? `\$\{basePath\}\/` : `\$\{basePath\}\$\{path\}\/`/);
  assert.match(fullPageNavigation, /window\.location\.replace\(resolveFullReloadPath\(path\)\)/);
});

test('切换服务器按钮始终保持图标与文字同行；销售单导出不再直接跳转 WebView', () => {
  assert.match(switchButton, /`inline-flex items-center justify-center gap-1 \$\{className/);
  assert.match(salesList, /openApiDownload\(`\/api\/export\/excel\?/);
  assert.doesNotMatch(salesList, /window\.location\.href = `\/api\/export\/excel/);
});
