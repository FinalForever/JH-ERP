// v2.2.11 移动端回归：本批第 1、5、6、7、8 项
//
// 1. 原生桥 `getAuthContext()` 读取失败不再把「全空凭证」缓存进会话（旧写法一次瞬时失败就让本页
//    所有 /api 请求都不带令牌，直到重启 App）；`saveAuthContext()` 只在真的读到上下文时做合并回写，
//    读失败时退化成「只提交本次要改的字段」，不会拿空基线把原生侧持久化的 Token 清成 null。
// 5. iOS `presentPrint`：打印面板前先校验宿主视图可见且没有占用中的模态，否则按实例释放离屏 WebView 并当场结算 call。
// 6. `BiometricGate` 的返回键监听改到捕获阶段：与 back-button.ts 的弹层栈监听器谁先注册无关，锁屏时都先被遮罩吃掉。
// 7. `WebEntry.byBarcode()` 入口同步清掉上一行的候选 / 错误态 / 规格面板，只在命中多规格父件时展开目标行。
// 8. 移动端退货单 / 报价单开单入口补 `sales.create` 门控，与 Web 端及 POST /api/sales 同口径。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

// ================================================================ 1. 原生桥凭证缓存

function createHarness(options = {}) {
  const authScript = options.authScript || [{ sessionToken: null }];
  const headerName = options.headerName || null;
  const headerValue = options.headerValue || null;
  const nativeCalls = [];
  const requests = [];
  let authReads = 0;

  class HeadersMock {
    constructor(init) {
      this.values = new Map();
      if (init instanceof HeadersMock) init.values.forEach((value, key) => this.values.set(key, value));
      else Object.entries(init || {}).forEach(([key, value]) => this.values.set(key.toLowerCase(), value));
    }
    get(key) { return this.values.get(String(key).toLowerCase()) ?? null; }
    set(key, value) { this.values.set(String(key).toLowerCase(), value); }
  }

  const response = (path) => ({
    ok: true,
    status: 200,
    headers: {
      get: (key) => (headerName && String(key).toLowerCase() === headerName.toLowerCase() ? headerValue : null),
    },
    clone() { return this; },
    json: async () => ({}),
    text: async () => '{}',
  });

  const window = {
    location: { href: 'https://localhost/erp/index.html', origin: 'https://localhost', pathname: '/erp/index.html' },
    fetch: async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, headers: init && init.headers });
      return response(new URL(String(input)).pathname);
    },
    Capacitor: {
      getPlatform: () => 'android',
      nativePromise: (plugin, method, payload) => {
        nativeCalls.push({ plugin, method, options: payload });
        if (method === 'getServerUrl') return Promise.resolve({ url: 'https://erp.example' });
        if (method === 'getAuthContext') {
          const step = authScript[Math.min(authReads, authScript.length - 1)];
          authReads += 1;
          return step === 'fail' ? Promise.reject(new Error('keychain locked')) : Promise.resolve(step);
        }
        return Promise.resolve({ ok: true });
      },
    },
    addEventListener() {},
  };
  const document = {
    documentElement: { classList: { add() {} } },
    querySelector: () => null,
    addEventListener() {},
  };
  const context = {
    window,
    document,
    Headers: HeadersMock,
    Request: class {},
    URL,
    Promise,
    Map,
    Object,
    JSON,
    Array,
    String,
    Number,
    Math,
    Date,
    Error,
    setTimeout,
    console,
    Element: class {},
    HTMLImageElement: undefined,
    MutationObserver: undefined,
  };
  vm.createContext(context);
  vm.runInContext(read('../www/erp-mobile-bridge.js'), context);

  return {
    fetch: (path) => window.fetch(path),
    requests,
    authReads: () => authReads,
    saves: () => nativeCalls.filter((entry) => entry.method === 'saveAuthContext'),
    lastSave: () => nativeCalls.filter((entry) => entry.method === 'saveAuthContext').at(-1),
  };
}

test('v2.2.11 #1 读取原生侧凭证失败不缓存空凭证：下一次请求重新读，读到令牌就带上', async () => {
  const harness = createHarness({
    authScript: ['fail', { sessionToken: 'tok-1', elevatedToken: null, systemInitToken: null }],
  });

  await harness.fetch('/api/products/quick-price');
  assert.equal(harness.requests[0].headers.get('Authorization'), null, '这次读失败，只能空手发出去');

  await harness.fetch('/api/products/quick-price');
  assert.equal(harness.authReads(), 2, '失败的结果不能被缓存一辈子，下一次要重新向原生侧读');
  assert.equal(harness.requests[1].headers.get('Authorization'), 'Bearer tok-1', '恢复后立刻带上真实令牌');

  await harness.fetch('/api/products/quick-price');
  assert.equal(harness.authReads(), 2, '读到有效上下文后才做会话内缓存');
});

test('v2.2.11 #1 读取失败时只提交本次要改的字段，不拿空基线清掉已持久化的令牌', async () => {
  const harness = createHarness({
    authScript: ['fail'],
    headerName: 'X-JH-System-Init-Token',
    headerValue: 'sys-1',
  });

  await harness.fetch('/api/orders');
  const save = harness.lastSave();
  assert.ok(save, '续期的 system-init 令牌仍要落盘');
  assert.deepEqual(Object.keys(save.options), ['systemInitToken'], '只能带本次真正要改的字段');
  assert.equal(save.options.systemInitToken, 'sys-1');
});

test('v2.2.11 #1 读到上下文后照常合并回写：真实令牌 + 本次补丁一起落盘', async () => {
  const harness = createHarness({
    authScript: [{ sessionToken: 'tok-1', elevatedToken: 'e-1', systemInitToken: null }],
    headerName: 'X-JH-System-Init-Token',
    headerValue: 'sys-1',
  });

  await harness.fetch('/api/orders');
  const save = harness.lastSave();
  assert.ok(save);
  assert.deepEqual(
    { ...save.options },
    { sessionToken: 'tok-1', elevatedToken: 'e-1', systemInitToken: 'sys-1' },
    '合并回写要保留原有令牌',
  );
});

test('v2.2.11 #1 桥接源码：catch 里清在途 promise，不回写全空对象', () => {
  const source = read('../www/erp-mobile-bridge.js');
  const getAuthContext = sliceBetween(source, 'function getAuthContext() {', 'function saveAuthContext(patch) {');
  const catchBlock = sliceBetween(getAuthContext, '}).catch(function () {', '});');
  assert.match(catchBlock, /authContextPromise = null;/, '失败要清掉在途 promise，下一次重新读');
  assert.doesNotMatch(catchBlock, /authContext = \{/, '不能把全空凭证写进会话缓存');

  const save = sliceBetween(source, 'function saveAuthContext(patch) {', 'function clearAuthContext() {');
  assert.match(save, /var base = authContext;/, '只有成功读到的上下文才能当合并基线');
  assert.match(save, /var next = base \? Object\.assign\(\{\}, base, changes\) : changes;/, '读失败时只提交补丁');
  assert.match(save, /return call\(NATIVE, 'saveAuthContext', next\);/, '落盘的必须是合并后的安全值');
});

// ================================================================ 5. iOS 打印面板的可见性守卫

test('v2.2.11 #5 presentPrint 在拿共享面板前校验宿主可见且无占用中的模态，失败按实例释放并结算', () => {
  const swift = read('../ios/App/App/JHNativePlugin.swift');
  const fn = sliceBetween(swift, 'private func presentPrint(', '// MARK: - 打印 HTML 净化');

  const availableAt = fn.indexOf('guard UIPrintInteractionController.isPrintingAvailable');
  const presenterAt = fn.indexOf('let presenter = self?.bridge?.viewController');
  const sharedAt = fn.indexOf('let controller = UIPrintInteractionController.shared');
  assert.ok(availableAt >= 0, '保留「设备不支持打印」早退');
  assert.ok(presenterAt > availableAt, '可见性守卫要排在 isPrintingAvailable 之后');
  assert.ok(sharedAt > presenterAt, '可见性守卫要在访问 UIPrintInteractionController.shared 之前');

  const guard = sliceBetween(fn, 'let presenter = self?.bridge?.viewController', 'let controller = UIPrintInteractionController.shared');
  assert.match(guard, /presenter\.viewIfLoaded\?\.window != nil/, '要确认宿主视图在当前窗口上');
  assert.match(guard, /presenter\.presentedViewController == nil/, '宿主身上不能已经挂着别的模态');
  assert.match(guard, /else \{/, '不满足时要走早退分支');

  // 早退分支：按实例释放 ownedWebView / printNavigationGuard / pendingPrintHtmlCall，并立即结算 call
  assert.match(guard, /if let owned = ownedWebView, self\?\.printWebView === owned \{/, '按实例归属释放');
  assert.match(guard, /self\?\.printWebView = nil/);
  assert.match(guard, /self\?\.printNavigationGuard = nil/);
  assert.match(guard, /if self\?\.pendingPrintHtmlCall === call \{ self\?\.pendingPrintHtmlCall = nil \}/, '排队标记要一起摘掉');
  assert.match(guard, /call\.resolve\(\["ok": false, .*\]\)/, '必须当场结算，否则 JS 永久挂起');

  // iPad 分支也复用同一个 presenter（不再自己去取 viewController）
  assert.match(fn, /if UIDevice\.current\.userInterfaceIdiom == \.pad, let view = presenter\.view \{/);
});

// ================================================================ 6. 锁屏返回键的捕获阶段

test('v2.2.11 #6 BiometricGate 的返回键监听注册在捕获阶段，与弹层栈监听器的注册顺序无关', () => {
  const gate = codeOnly(read('../app/src/components/BiometricGate.tsx'));
  assert.match(gate, /window\.addEventListener\('jh-mobile-back', onBack, true\);/, '要用捕获阶段');
  assert.match(gate, /window\.removeEventListener\('jh-mobile-back', onBack, true\);/, '卸载时同参数移除');
  assert.doesNotMatch(gate, /addEventListener\('jh-mobile-back', onBack\);/, '冒泡阶段会被先注册的弹层栈监听器抢先');
  assert.doesNotMatch(gate, /removeEventListener\('jh-mobile-back', onBack\);/, '移除也要带捕获标记，否则监听器残留');

  const body = sliceBetween(gate, 'const onBack = (event: Event) => {', '};');
  assert.match(body, /if \(!checkingRef\.current && !controllerRef\.current\.locked\) return;/, '未检测且未锁屏时放行');
  assert.match(body, /event\.preventDefault\(\);/, '锁屏时阻止桥做页面后退 / 退出 App');
  assert.match(body, /event\.stopImmediatePropagation\(\);/, '锁屏时不让弹层栈关掉遮罩下层');

  // 弹层栈监听器仍是冒泡阶段（两种阶段分开，捕获先行）
  const stack = codeOnly(read('../app/src/lib/back-button.ts'));
  assert.match(stack, /window\.addEventListener\('jh-mobile-back', \(event\) => \{/, '栈监听器保持原样');
  assert.match(stack, /if \(event\.defaultPrevented\) return;/, '栈监听器仍要认 defaultPrevented');
});

// ================================================================ 7. 扫码入口的状态清理

test('v2.2.11 #7 byBarcode 入口同步清掉候选 / 错误态 / 规格面板，只认本次条码结果', () => {
  const raw = read('../app/src/components/WebEntry.tsx');
  const body = sliceBetween(raw, 'async function byBarcode(key: string, code: string) {', '// v2.1.91：采购单价按 sensitive.purchasePrice');

  const clearTimerAt = body.indexOf('if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }');
  const clearPendingAt = body.indexOf('pendingPick.current = null;');
  const clearSearchingAt = body.indexOf('setSearching(false);');
  const clearSuggestionsAt = body.indexOf('setSuggestions([]);');
  const clearErrorAt = body.indexOf('setSuggestError(null);');
  const clearVariantAt = body.indexOf('setVariantOf(null);');
  const clearActiveAt = body.indexOf('setActiveKey(null);');
  const newSeqAt = body.indexOf('const id = ++seq.current;');
  const awaitAt = body.indexOf('await resolveBarcode');

  assert.ok(clearTimerAt > 0 && clearPendingAt > clearTimerAt && clearSearchingAt > clearPendingAt, '保留防抖 / 回车待办的清理');
  assert.ok(clearSuggestionsAt > clearSearchingAt, '入口要清掉上一行的候选');
  assert.ok(clearErrorAt > clearSuggestionsAt, '入口要清掉上一轮的错误态');
  assert.ok(clearVariantAt > clearErrorAt, '入口要折回规格面板');
  assert.ok(clearActiveAt > clearVariantAt, '入口要清掉当前搜索行');
  assert.ok(newSeqAt > clearActiveAt, '清完状态再取新序号');
  assert.ok(awaitAt > newSeqAt, '取序号后才能发条码请求');

  // 只有多规格父件才展开目标行面板
  const multiSpec = sliceBetween(body, "else if (result.kind === 'multi-spec-parent')", 'else if (result.kind ===');
  assert.match(multiSpec, /activeKeyRef\.current = key; setActiveKey\(key\); setSuggestions\(\[result\.product\]\);/, '命中多规格父件才展开');
  const variantBranch = sliceBetween(body, "if (result.kind === 'variant')", "else if (result.kind === 'product')");
  assert.doesNotMatch(variantBranch, /setActiveKey\(/, '单规格 / 规格命中直接落行，不再展开面板');
});

// ================================================================ 8. 退货单 / 报价单开单权限

test('v2.2.11 #8 移动端开单入口先要 sales.create，再叠 RETURN / QUOTE 细分权限', () => {
  const editor = codeOnly(read('../app/src/pages/SalesEditor.tsx'));
  assert.match(editor, /const canCreateAny = can\('sales\.create'\);/, '开单页要有 sales.create 开关');
  assert.match(
    editor,
    /const allowedTypes = canCreateAny \? \(\['SALE', 'RETURN', 'QUOTE'\] as const\)\.filter\(\(t\) => can\(TYPE_CREATE_PERMISSIONS\[t\]\)\) : \[\];/,
    '无 sales.create 时一个开单类型都不给',
  );
  // 录入页的准入也走同一个集合（没权限连账号/业务员都不拉）
  assert.match(editor, /const canAccessEditor = editId \? can\('sales\.edit'\) && can\('sales\.view'\) : allowedTypes\.length > 0;/, '新单页准入取决于 allowedTypes');

  const list = codeOnly(read('../app/src/pages/SalesList.tsx'));
  assert.match(
    list,
    /\{can\('sales\.create'\) && can\(tab === 'RETURN' \? 'sales\.return\.create' : tab === 'QUOTE' \? 'sales\.quote\.create' : 'sales\.create'\) && <Fab label="开单"/,
    '列表页的「开单」按钮同样先要 sales.create',
  );
  // 与后端 POST /api/sales 同口径：先 sales.create，再叠细分权限
  const api = codeOnly(read('../../src/app/api/sales/route.ts'));
  assert.match(api, /const createPermissionError = requirePermission\(auth\.user, 'sales\.create'\);/, '后端先校验 sales.create');
});
