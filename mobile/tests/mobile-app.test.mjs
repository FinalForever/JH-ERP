/**
 * App 内置移动端界面（mobile/app）回归测试：API 客户端、扫码流程、路由、开单计算与原生/服务端约束。
 * 直接导入 TypeScript 源文件（Node 22.18+/24 内置类型擦除），不依赖构建产物。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { ApiError, apiPath, buildQuery, createApiClient, errorMessageFrom, filenameFromDisposition } from '../app/src/lib/api.ts';
import { buildHash, guardRoute, isTabRoute, matchPath, parseHash, resolveRoute, ROUTE_PATTERNS } from '../app/src/lib/router.ts';
import { looksLikeBarcode, lookupRequest, matchBarcode, normalizeScanText, resolveBarcode, upcAlternative } from '../app/src/lib/scan.ts';
import { addOrMergeLine, buildLine, changeLineUnit, getUnitOptions, salesTotals, toSalesItemPayload, validateLines } from '../app/src/lib/order-lines.ts';
import { addDays, dayHeading, daysBetween, groupByDay, quickRange, shanghaiDate, weekdayOf } from '../app/src/lib/format.ts';
import { autoAllocate } from '../app/src/lib/allocation.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

function jsonResponse(status, body, headers = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (key) => headers[key.toLowerCase()] ?? null },
    text: async () => text,
    blob: async () => ({ size: text.length, type: headers['content-type'] || '' }),
  };
}

// ---------------------------------------------------------------- API 客户端

test('API 客户端只请求相对 /api 地址，JSON 请求只带 Content-Type（不触发额外 CORS 请求头）', async () => {
  const calls = [];
  const api = createApiClient({ fetchImpl: async (url, init) => { calls.push({ url, init }); return jsonResponse(200, { ok: 1 }); } });
  await api.get('/api/sales', { orderType: 'SALE', q: '', page: 2, hideVoided: undefined, flag: false, on: true });
  await api.post('/api/sales', { a: 1 });
  assert.equal(calls[0].url, '/api/sales?orderType=SALE&page=2&on=1');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers, undefined);
  assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(Object.keys(calls[1].init.headers), ['Content-Type']);
  assert.equal(calls[1].init.body, '{"a":1}');
  assert.throws(() => apiPath('https://evil.example.com/api/x'), /只允许请求服务器 \/api 接口/);
  assert.throws(() => apiPath('/erp/index.html'), /只允许/);
  assert.equal(buildQuery({}), '');
});

test('API 错误：显示服务器中文原因；401 触发会话失效（登录接口除外）；网络错误给出可读提示', async () => {
  const expired = [];
  const api = createApiClient({
    onUnauthorized: (path) => expired.push(path),
    fetchImpl: async (url) => {
      if (url.startsWith('/api/auth/login')) return jsonResponse(401, { error: '主账号/邮箱、用户名或密码错误' });
      if (url.startsWith('/api/products')) return jsonResponse(403, { error: '权限不足' });
      if (url.startsWith('/api/offline')) throw new TypeError('Load failed');
      return jsonResponse(401, { error: '未登录，请先进行身份验证' });
    },
  });
  await assert.rejects(api.post('/api/auth/login', {}), (err) => err instanceof ApiError && err.status === 401 && err.message.includes('密码错误'));
  assert.deepEqual(expired, []);
  await assert.rejects(api.get('/api/sales'), (err) => err.status === 401);
  assert.deepEqual(expired, ['/api/sales']);
  await assert.rejects(api.get('/api/products'), (err) => err.status === 403 && err.message === '权限不足');
  await assert.rejects(api.get('/api/offline'), (err) => err.status === 0 && /无法连接服务器：Load failed/.test(err.message));
  assert.equal(errorMessageFrom(500, null), '服务器暂时异常（HTTP 500）');
  assert.equal(errorMessageFrom(429, {}), '请求过于频繁，请稍后再试');
});

test('二进制下载解析 Content-Disposition 中文文件名，失败时读取 JSON 错误', async () => {
  const api = createApiClient({
    fetchImpl: async (url) => (url === '/api/export/pdf'
      ? jsonResponse(200, 'PDF', { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('销售单_XSD001.pdf')}`, 'content-type': 'application/pdf' })
      : jsonResponse(503, { error: '当前运行环境未检测到 Chromium 渲染引擎' })),
  });
  const ok = await api.blob('/api/export/pdf', { method: 'POST', body: { html: '<div></div>' } });
  assert.equal(ok.filename, '销售单_XSD001.pdf');
  await assert.rejects(api.blob('/api/export/other'), /Chromium/);
  assert.equal(filenameFromDisposition('attachment; filename="a.xlsx"'), 'a.xlsx');
  assert.equal(filenameFromDisposition(null), null);
});

// ---------------------------------------------------------------- 路由

test('hash 路由：解析、构建、参数匹配与登录守卫', () => {
  assert.deepEqual({ ...parseHash('#/sales/abc?tab=RETURN'), query: undefined }, { path: '/sales/abc', query: undefined });
  assert.equal(parseHash('#/sales/abc?tab=RETURN').query.get('tab'), 'RETURN');
  assert.equal(parseHash('').path, '/');
  assert.equal(parseHash('#sales//').path, '/sales');
  assert.equal(buildHash('/sales/new', { type: 'QUOTE', empty: '', none: null }), '#/sales/new?type=QUOTE');
  assert.deepEqual(matchPath('/sales/:id', '/sales/c%E4%B8%AD1'), { id: 'c中1' });
  assert.equal(matchPath('/sales/:id', '/sales/1/edit'), null);
  assert.equal(resolveRoute('#/sales/new').pattern, '/sales/new');
  assert.equal(resolveRoute('#/sales/xyz').pattern, '/sales/:id');
  assert.deepEqual(resolveRoute('#/sales/xyz/edit').params, { id: 'xyz' });
  assert.deepEqual(resolveRoute('#/reconciliation/customer/c1').params, { kind: 'customer', id: 'c1' });
  assert.equal(resolveRoute('#/nope').pattern, null);
  assert.equal(guardRoute('/sales', false), '/login');
  assert.equal(guardRoute('/login', false), null);
  assert.equal(guardRoute('/login', true), '/');
  assert.equal(guardRoute('/sales', true), null);
  assert.ok(isTabRoute('/') && isTabRoute('/analytics') && isTabRoute('/mine') && !isTabRoute('/sales'));
  // 静态路径必须排在同前缀参数路径之前
  assert.ok(ROUTE_PATTERNS.indexOf('/sales/new') < ROUTE_PATTERNS.indexOf('/sales/:id'));
  assert.ok(ROUTE_PATTERNS.indexOf('/products/new') < ROUTE_PATTERNS.indexOf('/products/:id'));
});

test('App 页面表覆盖所有路由；Tab 栏为 首页 / 分析 / 我的', () => {
  const app = read('../app/src/App.tsx');
  for (const pattern of ROUTE_PATTERNS) assert.ok(app.includes(`'${pattern}': () =>`), `缺少页面：${pattern}`);
  const ui = read('../app/src/components/ui.tsx');
  assert.match(ui, /label: '首页'[\s\S]*label: '分析'[\s\S]*label: '我的'/);
});

// ---------------------------------------------------------------- 扫码

const PRODUCTS = [
  { id: 'p1', name: '可乐', barcode: '6901234567892', hasMultiSpec: false, multiUnits: [{ unit: '箱', rate: 24, barcode: '16901234567899' }], variants: [] },
  {
    id: 'p2', name: 'T恤', barcode: '6900000000001', hasMultiSpec: true,
    variants: [
      { id: 'v1', specName: '红/M', barcode: '6900000000018', isDisabled: false, subPrices: [{ unit: '包', rate: 10, barcode: '6900000000025' }] },
      { id: 'v2', specName: '蓝/L', barcode: '6900000000032', isDisabled: true },
    ],
  },
  { id: 'p3', name: '进口零食', barcode: '012345678905', hasMultiSpec: false, variants: [] },
];

test('扫码文本规范化与扫码枪回车判定一致', () => {
  assert.equal(normalizeScanText(' 6901234567892\r\n'), '6901234567892');
  assert.equal(normalizeScanText('\u001d'), null);
  assert.equal(normalizeScanText('x'.repeat(300)), null);
  assert.ok(looksLikeBarcode('69012345') && !looksLikeBarcode('6901234') && !looksLikeBarcode('可乐'));
  assert.equal(upcAlternative('0012345678905'), '012345678905');
  assert.equal(upcAlternative('6901234567892'), null);
});

test('条码匹配：规格条码优先、停用规格不参与、多规格父条码需选规格、辅助单位条码、UPC-A 兜底、未找到不建档', () => {
  assert.equal(matchBarcode(PRODUCTS, '6901234567892').kind, 'product');
  const variant = matchBarcode(PRODUCTS, '6900000000018');
  assert.equal(variant.kind, 'variant');
  assert.equal(variant.variant.id, 'v1');
  assert.equal(matchBarcode(PRODUCTS, '6900000000032').kind, 'none');
  assert.equal(matchBarcode(PRODUCTS, '6900000000001').kind, 'multi-spec-parent');
  const unit = matchBarcode(PRODUCTS, '16901234567899');
  assert.equal(unit.kind, 'product');
  assert.deepEqual(unit.unit, { unit: '箱', rate: 24 });
  const subUnit = matchBarcode(PRODUCTS, '6900000000025');
  assert.equal(subUnit.kind, 'variant');
  assert.deepEqual(subUnit.unit, { unit: '包', rate: 10 });
  const upc = matchBarcode(PRODUCTS, '0012345678905');
  assert.equal(upc.kind, 'product');
  assert.equal(upc.product.id, 'p3');
  assert.equal(matchBarcode(PRODUCTS, '123').kind, 'none');
});

test('扫码查询接口与电脑版同场景一致：销售=联想接口带客户，进货=for=purchase，盘点=商品列表', async () => {
  assert.deepEqual(lookupRequest('sale', '690', 'c1'), { path: '/api/products/quick-price', query: { q: '690', limit: '12', mode: 'suggest', customerId: 'c1' } });
  assert.deepEqual(lookupRequest('purchase', '690'), { path: '/api/products/quick-price', query: { for: 'purchase', q: '690', limit: '15' } });
  assert.deepEqual(lookupRequest('products', '690'), { path: '/api/products', query: { q: '690', page: '1', pageSize: '20' } });

  const calls = [];
  const api = { get: async (path, query) => { calls.push({ path, query }); return { items: query.q === '012345678905' ? [PRODUCTS[2]] : [] }; } };
  const result = await resolveBarcode(api, '0012345678905\n', { source: 'sale', customerId: 'c9' });
  assert.equal(result.kind, 'product');
  assert.equal(calls.length, 2, 'UPC-A 首轮无结果时用 12 位码再查一次');
  assert.equal(calls[0].query.q, '0012345678905');
  assert.equal(calls[1].query.customerId, 'c9');
  const none = await resolveBarcode({ get: async () => ({ items: [PRODUCTS[0]] }) }, '9999999999', { source: 'purchase' });
  assert.equal(none.kind, 'none');
});

test('摄像头扫码：原生桥按全格式识别（hint=17 → OSBarcodeLib unknown = 全部码制，含 EAN-13/8、UPC、Code128/39、QR）', () => {
  const bridge = read('../www/erp-mobile-bridge.js');
  assert.match(bridge, /call\(SCANNER, 'scanBarcode', \{\s*hint: 17,/);
  const defs = read('../node_modules/@capacitor/barcode-scanner/dist/esm/definitions.d.ts');
  assert.match(defs, /ALL = 17/);
  const decoder = read('../node_modules/@capacitor/barcode-scanner/ios/Sources/CapacitorBarcodeScannerPlugin/OSBARCScanParameters+Decodable.swift');
  assert.match(decoder, /OSBARCScannerHint\(rawValue: hintInt\)/);
  const plist = read('../ios/App/App/Info.plist');
  assert.match(plist, /NSCameraUsageDescription/);
  // 扫码结果统一走 resolveBarcode（与扫码枪回车相同的匹配规则）
  for (const file of ['../app/src/components/LineItems.tsx', '../app/src/components/pickers.tsx']) {
    assert.match(read(file), /resolveBarcode/);
  }
  assert.match(read('../app/src/components/LineItems.tsx'), /未找到条码「\$\{result\.code\}」，未创建商品/);
  // Build 7：商品编辑页扫码（扫码录入 / 条形码行）先查重，再规范化填入
  assert.match(read('../app/src/pages/ProductEditor.tsx'), /onScan=\{\(code\) => applyBarcode\(code, 'scan'\)\}/);
  assert.match(read('../app/src/pages/ProductEditor.tsx'), /const code = normalizeScanText\(raw\) \|\| raw\.trim\(\);/);
});

// ---------------------------------------------------------------- 开单计算

const COLA = {
  id: 'p1', name: '可乐', barcode: '690', primaryUnit: '瓶', multiUnits: [{ unit: '箱', rate: 24, wholesalePrice: 60 }], defaultSalesUnit: null,
  wholesalePrice: 3, retailPrice: 3.5, purchasePrice: 2, stockQty: 100, customerPrice: { customPrice: null, lastSalePrice: 2.8, lastDiscount: 95, minSalePrice: 2.5, maxSalePrice: 3 },
};

test('明细行：客户上次价（开启自动带出）> 批发价；切换单位按单位价或换算；扫码合并同条码商品', () => {
  const withHistory = buildLine(COLA, null, 'sale', { autoFillCustomerPrice: true });
  assert.equal(withHistory.unitPrice, 2.8);
  assert.equal(withHistory.discountPercent, 95);
  assert.equal(withHistory.priceFromCustomer, true);
  const plain = buildLine({ ...COLA, customerPrice: null }, null, 'sale', { autoFillCustomerPrice: true });
  assert.equal(plain.unitPrice, 3);
  const box = changeLineUnit(plain, '箱', 'sale');
  assert.equal(box.unitRate, 24);
  assert.equal(box.unitPrice, 60);
  const historyBox = changeLineUnit(withHistory, '箱', 'sale');
  assert.equal(historyBox.unitPrice, 67.2, '客户价按每基本单位折算 × 换算率');
  const purchase = buildLine(COLA, null, 'purchase');
  assert.equal(purchase.unitPrice, 2);
  assert.equal(changeLineUnit(purchase, '箱', 'purchase').unitPrice, 48);
  const scannedUnit = buildLine({ ...COLA, customerPrice: null }, null, 'sale', { unit: { unit: '箱', rate: 24 } });
  assert.equal(scannedUnit.unit, '箱');

  let lines = addOrMergeLine([], plain, '690', true);
  lines = addOrMergeLine(lines, buildLine({ ...COLA, customerPrice: null }, null, 'sale'), '690', true);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].qty, 2);
  lines = addOrMergeLine(lines, buildLine({ ...COLA, customerPrice: null }, null, 'sale'), '690', false);
  assert.equal(lines.length, 2, '未开启合并时追加新行');
  assert.equal(getUnitOptions(COLA, null, false).length, 1, '关闭多单位时只保留主单位');
});

test('单据合计：行折扣、整单折扣、运费、销售单抹零规则；提交前校验与服务端一致', () => {
  const a = { ...buildLine({ ...COLA, customerPrice: null }, null, 'sale'), qty: 3, unitPrice: 3.33, discountPercent: 90 };
  const totals = salesTotals([a], { orderType: 'SALE', discountPercent: 100, freightAmount: 1, enableLineDiscount: true, roundingRule: 'DROP_JIAO' });
  assert.deepEqual(totals, { totalQty: 3, goodsAmount: 8.99, discountedAmount: 8.99, receivable: 9 });
  const quote = salesTotals([a], { orderType: 'QUOTE', freightAmount: 1, roundingRule: 'DROP_JIAO' });
  assert.equal(quote.receivable, 9.99, '抹零只用于销售单');
  assert.equal(validateLines([]), '请至少添加一个商品');
  assert.match(validateLines([{ ...a, qty: 1.234 }]), /最多支持 2 位小数/);
  assert.match(validateLines([{ ...a, qty: 0 }]), /数量必须大于 0/);
  assert.equal(validateLines([a]), null);
  const payload = toSalesItemPayload(a, false);
  assert.equal(payload.discountPercent, 100, '未开启行折扣时提交 100');
  assert.equal(payload.productId, 'p1');
});

test('收款按单核销：从最早单据开始分配，合计不超过结算金额', () => {
  const orders = [
    { id: 'o1', orderNo: 'A', orderDate: '2026-11-01', totalAmount: 100, paidAmount: 0, unpaidAmount: 100 },
    { id: 'o2', orderNo: 'B', orderDate: '2026-11-02', totalAmount: 80, paidAmount: 30, unpaidAmount: 50 },
    { id: 'o3', orderNo: 'C', orderDate: '2026-11-03', totalAmount: 10, paidAmount: 0, unpaidAmount: 10 },
  ];
  assert.deepEqual(autoAllocate(orders, new Set(['o1', 'o2']), 120), [{ orderId: 'o1', amount: 100 }, { orderId: 'o2', amount: 20 }]);
  assert.deepEqual(autoAllocate(orders, new Set(['o3']), 120), [{ orderId: 'o3', amount: 10 }]);
});

test('日期：东八区业务日期、星期、快捷区间与按日分组', () => {
  assert.equal(shanghaiDate('2026-12-02T17:30:00Z'), '2026-12-03');
  assert.equal(weekdayOf('2026-12-03'), '星期四');
  assert.equal(dayHeading('2026-12-03', '2026-12-03'), '2026-12-03 今天');
  assert.equal(dayHeading('2026-12-02', '2026-12-03'), '2026-12-02 昨天');
  assert.deepEqual(quickRange('lastMonth', '2026-01-15'), { startDate: '2025-12-01', endDate: '2025-12-31' });
  assert.deepEqual(quickRange('thisMonth', '2026-03-09'), { startDate: '2026-03-01', endDate: '2026-03-09' });
  assert.deepEqual(quickRange('yesterday', '2026-03-01'), { startDate: '2026-02-28', endDate: '2026-02-28' });
  assert.equal(daysBetween(addDays('2026-12-03', -6), '2026-12-03').length, 7);
  const groups = groupByDay([{ d: '2026-12-03T01:00:00Z' }, { d: '2026-12-03T02:00:00Z' }, { d: '2026-12-01T02:00:00Z' }], (r) => r.d);
  assert.deepEqual(groups.map((g) => [g.day, g.rows.length]), [['2026-12-03', 2], ['2026-12-01', 1]]);
});

// ---------------------------------------------------------------- 原生桥 / 服务端约束

test('原生桥：App 内每个 /api 请求都附带 X-JH-Client 与 Bearer 令牌并改写到服务器地址（新界面沿用同一桥）', async () => {
  const bridgeSource = read('../www/erp-mobile-bridge.js');
  const seen = [];
  class FakeHeaders { constructor(init) { this.map = new Map(Object.entries(init || {}).map(([k, v]) => [k.toLowerCase(), v])); } get(k) { return this.map.get(k.toLowerCase()) ?? null; } set(k, v) { this.map.set(k.toLowerCase(), v); } }
  const window = {
    location: { href: 'capacitor://localhost/erp/index.html#/sales', origin: new URL('capacitor://localhost/erp/index.html').origin, pathname: '/erp/index.html' },
    fetch: (url, init) => { seen.push({ url, init }); return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, clone() { return this; }, json: async () => ({ mobileToken: 'new-token' }) }); },
    Capacitor: {
      getPlatform: () => 'ios',
      nativePromise: (plugin, method) => {
        if (method === 'getServerUrl') return Promise.resolve({ url: 'https://erp.example.com/' });
        if (method === 'getAuthContext') return Promise.resolve({ sessionToken: 'tok' });
        return Promise.resolve({ ok: true });
      },
    },
  };
  const context = { window, document: { documentElement: null, querySelector: () => null, addEventListener() {} }, Headers: FakeHeaders, Request: class {}, URL, Promise, Map, Object, String, Error, setTimeout, HTMLImageElement: undefined, Element: function () {}, MutationObserver: undefined };
  context.Element.prototype = { setAttribute() {} };
  vm.createContext(context);
  vm.runInContext(bridgeSource, context);
  await window.fetch('/api/sales?orderType=SALE', { method: 'GET', cache: 'no-store' });
  await window.fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(seen[0].url, 'https://erp.example.com/api/sales?orderType=SALE');
  assert.equal(seen[0].init.headers.get('X-JH-Client'), 'jh-mobile-ios/2.1.53');
  assert.equal(seen[0].init.headers.get('Authorization'), 'Bearer tok');
  assert.equal(seen[0].init.credentials, 'omit');
  assert.equal(seen[1].init.headers.get('Content-Type'), 'application/json');
  assert.equal(seen[1].init.headers.get('X-JH-Client'), 'jh-mobile-ios/2.1.53');
});

test('手机/平板计数：App 的 UA 标记（含 iPad 移动/桌面两种内容模式）被服务端归为 MOBILE，浏览器与 Windows 不变', () => {
  const deviceSessions = read('../../src/lib/device-sessions.ts');
  const match = /const MOBILE_APP_MARKER = .*;\s*export function classifyDevice[\s\S]*?\n\}/.exec(deviceSessions);
  assert.ok(match, '未找到完整的设备分类实现');
  const classifierCode = match[0].replace('export function classifyDevice(userAgent: string): DeviceType {', 'function classifyDevice(userAgent) {');
  assert.notEqual(classifierCode, match[0], '无法移除 TypeScript 类型标注');
  const classify = vm.runInNewContext(`(() => { ${classifierCode}; return classifyDevice; })()`);
  const marker = 'JHERPMobile/2.1.53 (iOS)';
  assert.equal(classify(`Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ${marker}`), 'MOBILE');
  assert.equal(classify(`Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ${marker}`), 'MOBILE');
  assert.equal(classify(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ${marker}`), 'MOBILE', 'iPad 桌面内容模式（Macintosh UA）仍凭 App 标记计入手机/平板');
  assert.equal(classify('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) JH-ERP-Desktop Chrome/124.0 Safari/537.36'), 'PC');
  assert.equal(classify('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'), 'PC');
  assert.equal(classify('Mozilla/5.0 (Windows NT 10.0) JHERPMobile/not-a-version'), 'PC', '不完整的 App 标记不应把桌面浏览器计为移动设备');

  const capConfig = JSON.parse(read('../capacitor.config.json'));
  assert.equal(capConfig.ios.appendUserAgent, marker);
  assert.equal(capConfig.ios.preferredContentMode, 'mobile');
  const mobileClient = read('../../src/lib/mobile-client.ts');
  assert.match(mobileClient, /MOBILE_APP_VERSION = '2\.1\.53'/);
  assert.match(mobileClient, /MOBILE_IOS_USER_AGENT_MARKER = `JHERPMobile\/\$\{MOBILE_APP_VERSION\} \(iOS\)`/);
  assert.match(mobileClient, /MOBILE_IOS_CLIENT_ID = `jh-mobile-ios\/\$\{MOBILE_APP_VERSION\}`/);
  // Android：WebView UA 自带 Android，App 标记同样命中
  assert.equal(capConfig.android.appendUserAgent, 'JHERPMobile/2.1.53 (Android)');
  assert.equal(classify('Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36 JHERPMobile/2.1.53 (Android)'), 'MOBILE');
  assert.equal(classify('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 JHERPMobile/2.1.53 (Android)'), 'MOBILE', 'Android 平板桌面模式仍凭 App 标记计入手机/平板');
});

test('打印走服务器矢量 PDF + AirPrint，分享走系统面板；受保护图片还原为 /api/uploads 供服务器内联', async () => {
  const docs = read('../app/src/lib/documents.ts');
  const actions = read('../app/src/components/DocumentActions.tsx');
  assert.match(docs, /api\.blob\('\/api\/export\/pdf'/);
  assert.match(docs, /printPdfBlob\(pdf, jobName\)/);
  assert.match(docs, /sharePdfBlob\(pdf, filename\)/);
  assert.match(docs, /shareImageDataUrl\(await pngBlobToDataUrl\(file\.blob\), file\.filename\)/);
  assert.match(docs, /renderDocumentImage\(element: HTMLElement\)[\s\S]*?renderElementToHdPngPreview\(element\)/);
  assert.match(docs, /renderDocumentExportImage\(element: HTMLElement, filename: string\)[\s\S]*?renderElementToImageExportFile\(element, filename\)/);
  assert.match(docs, /shareFileBlob\(file\.blob, file\.filename, file\.mimeType\)/);
  assert.match(actions, /shareDocumentImage\(element, `\$\{baseName\}\.png`\)/);
  const bridge = read('../app/src/lib/bridge.ts');
  assert.match(bridge, /native\.sharePdf\(/);
  assert.match(bridge, /native\.printPdf\(/);
  assert.match(bridge, /native\.shareImage\(/);
  // restoreProtectedImageSources 是纯字符串处理，单独提取执行
  const fn = /export function restoreProtectedImageSources[\s\S]*?\n}\n/.exec(docs)[0]
    .replace('export function', 'function').replace('(html: string): string', '(html)').replace(/let path: string;/, 'let path;');
  const restore = vm.runInNewContext(`${fn}; restoreProtectedImageSources`, { URL });
  const html = '<div><img class="a" src="blob:capacitor://localhost/1" data-jh-mobile-image-source="capacitor://localhost/api/uploads/abc.png?w=128&amp;x=1"><img src="data:x"></div>';
  assert.equal(restore(html), '<div><img class="a" src="/api/uploads/abc.png?w=128&amp;x=1" data-jh-mobile-image-source="capacitor://localhost/api/uploads/abc.png?w=128&amp;x=1"><img src="data:x"></div>');
});

test('平台无关：业务界面只通过 window.erpMobile 调用原生能力，不直接调用 Capacitor 插件', () => {
  const files = ['lib/bridge.ts', 'lib/scan.ts', 'lib/documents.ts', 'lib/app-context.tsx', 'components/ui.tsx', 'pages/Login.tsx', 'pages/Mine.tsx', 'App.tsx'];
  for (const file of files) {
    const source = read(`../app/src/${file}`);
    assert.doesNotMatch(source, /Capacitor\.|nativePromise|@capacitor\//, file);
  }
  assert.match(read('../app/src/pages/Mine.tsx'), /openServerSettings\(\)/);
  assert.match(read('../app/src/pages/Login.tsx'), /openServerSettings\(\)/);
});

test('构建配置：输出 mobile/www/erp、相对资源路径、CI 脚本与 Xcode build 号', () => {
  const vite = read('../app/vite.config.ts');
  assert.match(vite, /base: '\.\/'/);
  assert.match(vite, /outDir: path\.join\(mobileDir, 'www\/erp'\)/);
  const rootPkg = JSON.parse(read('../../package.json'));
  assert.equal(rootPkg.scripts['build:mobile-ui'], 'node mobile/scripts/build-mobile-ui.mjs');
  const workflow = read('../../.github/workflows/ios.yml');
  assert.match(workflow, /npm run build:mobile-ui[\s\S]*npx cap sync ios/);
  const pbx = read('../ios/App/App.xcodeproj/project.pbxproj');
  const buildNumbers = [...pbx.matchAll(/CURRENT_PROJECT_VERSION = ([1-9][0-9]*);/g)].map((match) => match[1]);
  assert.equal(buildNumbers.length, 2);
  assert.equal(new Set(buildNumbers).size, 1);
  assert.equal((pbx.match(/MARKETING_VERSION = 2\.1\.53;/g) || []).length, 2);
  const store = read('../ios/App/App/ServerStore.swift');
  assert.match(store, /return "erp\/index\.html"/);
  const builtIndex = new URL('../www/erp/index.html', import.meta.url);
  if (existsSync(builtIndex)) assert.match(readFileSync(builtIndex, 'utf8'), /src="\.\/assets\/[^\"]+\.js"/);
});
