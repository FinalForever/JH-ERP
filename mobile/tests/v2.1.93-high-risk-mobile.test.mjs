// v2.1.93 移动端高危项（第 8、9、11、12、13 项）：库存查询权限、经营分析的 403 风暴、原生打印 HTML 加固与原生桥来源校验
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { orderTextSummary } from '../app/src/lib/order-summary.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const javaPath = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';
const swiftPath = '../ios/App/App/JHNativePlugin.swift';

/** 取出某个 Java 方法（从 @PluginMethod 起，到下一个 @PluginMethod 或文件尾） */
function javaMethod(source, name) {
  const start = source.indexOf(`void ${name}(PluginCall call)`);
  assert.ok(start >= 0, `找不到 Java 方法 ${name}`);
  const next = source.indexOf('@PluginMethod', start);
  return source.slice(start, next === -1 ? source.length : next);
}

/** 取出某个 Swift @objc 方法体 */
function swiftMethod(source, name) {
  const marker = new RegExp(`func ${name}\\(_ call: CAPPluginCall\\)`);
  const found = marker.exec(source);
  assert.ok(found, `找不到 Swift 方法 ${name}`);
  const start = found.index;
  const next = source.indexOf('@objc func', start + 10);
  return source.slice(start, next === -1 ? source.length : next);
}

// ================================================================ 8. 库存查询权限

test('v2.1.93 #8 库存查询入口按 products.view 门控（页面读的是 /api/products）', () => {
  const home = codeOnly(read('../app/src/pages/Home.tsx'));
  const functions = codeOnly(read('../app/src/pages/Functions.tsx'));
  const inventoryEntry = /label: '库存查询', icon: 'stock', path: '\/inventory', color: '#0ea5e9', permission: 'products\.view' \}/;
  assert.match(home, inventoryEntry, '首页入口');
  assert.match(functions, inventoryEntry, '功能列表入口');
  assert.doesNotMatch(home, /label: '库存查询'[^\n]*permission: 'inventory\.view'/, '旧的 inventory.view 门控已移除');
  assert.doesNotMatch(functions, /label: '库存查询'[^\n]*permission: 'inventory\.view'/, '旧的 inventory.view 门控已移除');
});

test('v2.1.93 #8 商品/库存页与商品详情：无 products.view 时不请求、不跳详情', () => {
  const page = codeOnly(read('../app/src/pages/Products.tsx'));
  assert.match(page, /const canViewProducts = can\('products\.view'\);/, '列表页判权限');
  assert.match(page, /if \(!canViewProducts\) return \{ items: \[\], total: 0, totalPages: 1 \};/, '无权限时连列表请求都不发（旧代码拿 403 当错误）');
  assert.match(
    page,
    /function openProductDetail\(productId: string\) \{\s*\n\s*if \(!canViewProducts\) \{\s*\n\s*toast\('没有「查看商品」权限，无法打开商品详情'\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*navigate\(`\/products\/\$\{productId\}`\);/,
    '详情跳转统一走 openProductDetail'
  );
  assert.equal((page.match(/openProductDetail\(/g) || []).length, 4, '扫码命中、列表行、更多菜单都走同一个入口');
  assert.doesNotMatch(page, /onClick=\{\(\) => navigate\(`\/products\/\$\{item\.id\}`\)\}/, '列表行不再无条件跳详情');
  assert.doesNotMatch(page, /navigate\(`\/products\/\$\{menuFor\.id\}`\)/, '更多菜单不再无条件跳详情');
  assert.match(
    page,
    /if \(!canViewProducts\) \{\s*\n\s*return \(\s*\n\s*<Page title=\{mode === 'inventory' \? '库存查询' : '商品'\} backFallback="\/">\s*\n\s*<div className="empty">没有「查看商品」权限/,
    '深链/旧书签直接进来时给提示，不空跑请求'
  );
  assert.match(page, /const canViewProductDetail = can\('products\.view'\);/, '详情页同样判权限');
  assert.match(page, /if \(!canViewProductDetail\) return;\s*\n\s*try \{\s*\n\s*const data = await api\.get<\{ product: ProductRow \}>\(`\/api\/products\/\$\{id\}`\)/, '无权限不发 /api/products/:id');
  assert.match(page, /if \(!canViewProductDetail\) \{\s*\n\s*return <Page title="商品详情" backFallback="\/"><div className="empty">没有「查看商品」权限/, '详情页无权限给提示而不是空白/403');
});

// ================================================================ 9. 经营分析不发 403

test('v2.1.93 #9 经营分析：无 sales.view 时不调用趋势接口（不再连发 /api/sales 403）', () => {
  const page = codeOnly(read('../app/src/pages/Analytics.tsx'));
  assert.match(page, /const canViewSales = can\('sales\.view'\);/, '取 sales.view');
  const effect = page.slice(page.indexOf('useEffect(() => {'), page.indexOf('const overview = data?.overview;'));
  const guardIndex = effect.indexOf('if (!canViewAnalytics || !canViewSales) return');
  // v2.2.62：销售统计改为跟随顶部日期区间，按日/按周统一走 loadSalesTrend
  const callIndex = effect.indexOf('loadSalesTrend(api, dates.startDate, dates.endDate)');
  assert.ok(guardIndex >= 0, 'effect 里有权限早退');
  assert.ok(callIndex > guardIndex, '早退必须在发请求之前');
  assert.match(page, /\{!canViewSales \? \(\s*\n\s*<div className="sub">没有「查看销售」权限，无法显示销售趋势<\/div>/, '无权限时给出说明而不是一直转圈');
  // 依赖里要有 canViewSales，切换账号后重新判断；日期变化同样重新拉取
  assert.match(page, /\}, \[api, dates\.startDate, dates\.endDate, canViewAnalytics, canViewSales\]\);/, 'effect 依赖包含日期与权限');
});

// ================================================================ 11 & 12. Android 原生

test('v2.1.93 #11 Android printHtml：长度上限 + 标签净化 + 禁网 + 只放行 data:image 子资源', () => {
  const java = codeOnly(read(javaPath));
  assert.match(java, /private static final int MAX_PRINT_HTML_CHARS = 1_000_000;/, 'HTML 长度上限');
  const body = javaMethod(java, 'printHtmlInternal');
  assert.match(body, /String html = sanitizePrintHtml\(raw\);/, '先净化再交给 WebView');
  assert.match(body, /if \(html == null\) \{[\s\S]{0,200}?打印内容过大或格式无效/, '超限直接拒绝');
  assert.match(body, /settings\.setJavaScriptEnabled\(false\);/, 'JS 仍然关闭');
  assert.match(body, /settings\.setBlockNetworkLoads\(true\);/, '禁止加载网络资源');
  assert.match(body, /settings\.setBlockNetworkImage\(true\);/, '禁止加载网络图片');
  assert.match(body, /settings\.setAllowFileAccess\(false\);/, '禁止 file:// 访问');
  assert.match(body, /settings\.setAllowContentAccess\(false\);/, '禁止 content:// 访问');
  assert.match(body, /public WebResourceResponse shouldInterceptRequest\(WebView view, WebResourceRequest request\)/, '覆写新签名');
  assert.match(body, /public WebResourceResponse shouldInterceptRequest\(WebView view, String url\)/, '覆写旧签名');
  assert.match(body, /allowInlinePrintResource\(request == null \? null : request\.getUrl\(\)\) \? null : blockedPrintResource\(\)/, '只放行白名单内的子资源');
  assert.match(java, /static String sanitizePrintHtml\(String html\) \{[\s\S]*?<script[\s\S]*?<iframe[\s\S]*?<meta[\s\S]*?<link[\s\S]*?on\[a-z\][\s\S]*?javascript\|vbscript[\s\S]*?data:image\//, '净化覆盖 script/iframe/meta/link/on* 事件/伪协议/外链');
  // v2.1.96：data: 由裸前缀 `data:image/` 收窄到位图白名单（见 v2.1.96-mobile-native-locks.test.mjs #16）
  assert.match(java, /static boolean allowInlinePrintResource\(Uri uri\) \{[\s\S]*?"data"\.equalsIgnoreCase\(scheme\)\) return isInlineBitmapDataUrl\(value\);/, '只承认位图 data URL');
  assert.match(java, /static WebResourceResponse blockedPrintResource\(\) \{[\s\S]*?new WebResourceResponse\("text\/plain", "utf-8", new ByteArrayInputStream\(new byte\[0\]\)\)/, '其余请求返回空响应');
  assert.doesNotMatch(body, /loadDataWithBaseURL\([^)]*ServerStore/, '打印页不再带服务器 baseUrl');
});

test('v2.1.93 #12 Android：8 个敏感原生方法都校验来源页面（requireBundledPage / openServerSettings 本地错误页白名单）', () => {
  const java = codeOnly(read(javaPath));
  const methods = ['shareFile', 'beginShareZipTransfer', 'appendShareZipChunk', 'completeShareZipTransfer', 'cancelShareZipTransfer', 'printPdf', 'printHtml'];
  for (const name of methods) {
    const body = javaMethod(java, name);
    assert.match(body, /requireBundledPage\(call, \(\) -> [\w]+(Internal)?\(call\)\)|requireBundledPage\(call, \(\) -> \{|requireBundledPage\(call, \(\) -> (?:io\.execute|runIo)\(/, `${name} 必须校验来源`);
  }
  // v2.2.13：openServerSettings 额外允许本地内置 /error.html，以便断网离线页的「切换服务器」可用，仍严格限制同源
  const openSettingsBody = javaMethod(java, 'openServerSettings');
  assert.match(openSettingsBody, /String path = currentLocalPath\(\);/, 'openServerSettings 必须经 currentLocalPath() 校验本地 Capacitor 来源');
  assert.match(openSettingsBody, /path\.equals\("\/error\.html"\)/, 'openServerSettings 允许本地 /error.html');
  assert.match(openSettingsBody, /resolveError\(call, "仅 App 内置界面可调用此功能"\)/, 'openServerSettings 非法来源必须明确拒绝');
  // v2.2.08：io 提交统一走 runIo(call, ...)（插件销毁后 io.shutdown 的 RejectedExecutionException 兜底）
  assert.match(javaMethod(java, 'shareFile'), /requireBundledPage\(call, \(\) -> runIo\(call, \(\) -> \{/, 'shareFile 在守卫闭包内的 io 队列里执行');
  for (const name of ['beginShareZipTransfer', 'appendShareZipChunk', 'completeShareZipTransfer', 'cancelShareZipTransfer', 'printPdf', 'printHtml']) {
    const body = javaMethod(java, name);
    assert.match(body, new RegExp(`requireBundledPage\\(call, \\(\\) -> ${name}Internal\\(call\\)\\);`), `${name} 委托给 ${name}Internal`);
    assert.ok(java.includes(`private void ${name}Internal(PluginCall call)`), `${name}Internal 存在`);
  }
  // 校验失败时统一文案，不能静默继续
  assert.match(java, /private void requireBundledPage\(PluginCall call, Runnable action\) \{[\s\S]{0,400}?resolveError\(call, "仅 App 内置界面可调用此功能"\);/, '拒绝时给出明确错误');
});

// ================================================================ 13. iOS 原生

test('v2.1.93 #13 Swift：8 个敏感原生方法都校验来源页面（requireBundledPage / openServerSettings 本地错误页白名单）', () => {
  const swift = codeOnly(read(swiftPath));
  const methods = ['shareFile', 'beginShareZipTransfer', 'appendShareZipChunk', 'completeShareZipTransfer', 'cancelShareZipTransfer', 'printPdf', 'printHtml'];
  for (const name of methods) {
    const body = swiftMethod(swift, name);
    assert.match(body, new RegExp(`requireBundledPage\\(call\\) \\{`), `${name} 必须校验来源`);
  }
  const openSettingsBody = swiftMethod(swift, 'openServerSettings');
  assert.match(openSettingsBody, /path == "\/error\.html"/, 'openServerSettings 允许本地 /error.html');
  assert.match(openSettingsBody, /"仅 App 内置界面可调用此功能"/, 'openServerSettings 非法来源必须明确拒绝');
  for (const name of ['shareFile', 'beginShareZipTransfer', 'appendShareZipChunk', 'completeShareZipTransfer', 'cancelShareZipTransfer', 'printPdf', 'printHtml']) {
    const body = swiftMethod(swift, name);
    assert.match(body, new RegExp(`requireBundledPage\\(call\\) \\{ self\\.${name}Internal\\(call\\) \\}`), `${name} 委托给 ${name}Internal`);
    assert.ok(swift.includes(`private func ${name}Internal(_ call: CAPPluginCall)`), `${name}Internal 存在`);
  }
  assert.match(swift, /private func requireBundledPage\(_ call: CAPPluginCall, then action: @escaping \(\) -> Void\) \{[\s\S]{0,900}?"ok": false, "error": "仅 App 内置界面可调用此功能"/, '拒绝时给出明确错误');
});

test('v2.1.93 #13 Swift printHtml：长度上限、危险标签/外链净化与离屏 WKWebView 打印', () => {
  const swift = codeOnly(read(swiftPath));
  assert.match(swift, /static let maxPrintHtmlChars = 1_000_000/, 'HTML 长度上限');
  const body = swiftMethod(swift, 'printHtmlInternal');
  assert.match(body, /guard let html = Self\.sanitizePrintHtml\(raw\) else \{[\s\S]{0,300}?打印内容过大或格式无效/, '先净化，超限拒绝');
  // v2.1.93（第三批）：不再用 UIMarkupTextPrintFormatter 吃字符串，改离屏 WKWebView + viewPrintFormatter
  assert.doesNotMatch(body, /UIMarkupTextPrintFormatter/, '不再用会自行加载外链的 UIMarkupTextPrintFormatter');
  assert.match(body, /WKWebView\(frame:[\s\S]{0,200}?configuration: config\)/, '离屏 WKWebView 排版');
  assert.match(body, /config\.defaultWebpagePreferences\.allowsContentJavaScript = false/, '关掉 JavaScript');
  assert.match(body, /webView\.navigationDelegate = navGuard/, '挂导航代理');
  assert.match(body, /controller\.printFormatter = webView\.viewPrintFormatter\(\)/, '净化后的页面交给打印');
  // v2.1.94：data: 收紧为 data:image/；v2.1.96 再收窄到位图白名单（剔除 data:image/svg+xml）
  assert.match(swift, /final class PrintNavigationGuard: NSObject, WKNavigationDelegate \{[\s\S]*?case \.some\("about"\): return true[\s\S]*?case \.some\("data"\): return JHNativePlugin\.isInlineBitmapDataUrl\(url\.absoluteString\)[\s\S]*?decisionHandler\(isAllowed[\s\S]*?: \.cancel\)/, '导航只放行 about: 与位图 data URL');
  assert.match(swift, /compileContentRuleList\(forIdentifier: "jh-print-offline"/, '编译离线内容规则表');
  assert.match(swift, /url-filter/, '规则表带 url-filter');
  assert.match(swift, /\[a-zA-Z\]\[a-zA-Z0-9\+\.[-]\]\*:\/\//, '规则表按 scheme 匹配所有 http(s) 资源');
  assert.match(swift, /\\?"action\\?":\{\\?"type\\?":\\?"block\\?"\}/, '规则表动作是 block');
  assert.doesNotMatch(body, /markupText: raw/, '不再把原始 HTML 直接打印');
  assert.match(swift, /static func sanitizePrintHtml\(_ html: String\) -> String\? \{[\s\S]*?maxPrintHtmlChars[\s\S]*?<script[\s\S]*?<iframe[\s\S]*?<meta[\s\S]*?<link[\s\S]*?on\[a-z\][\s\S]*?javascript\|vbscript[\s\S]*?data:image\//, '净化覆盖脚本/框架/元标签/事件/伪协议/外链');
});

// ================================================================ 10. 金额脱敏（行为断言）

test('v2.1.93 #10 进货单打印：无权限/缺失的单价、金额、应付、实付、未付保持缺失语义（源码断言）', () => {
  // documents.ts 依赖 `@/lib` 别名，纯 node 导入不了，这里钉住实现要点；
  // 金额文本函数本身（printMoneyText / isKnownAmount）在 tests/v2.1.93-high-risk-desktop-orders-masking.test.ts 里做行为断言。
  const code = codeOnly(read('../app/src/lib/documents.ts'));
  assert.match(code, /export function purchaseToPrintable\(\s*\n\s*po: any,\s*\n\s*options: \{ canSeeUnitPrice\?: boolean; canSeePayable\?: boolean; canSeeUnpaid\?: boolean \} = \{},\s*\n\): SalesOrderRow \{/, '透传三项敏感权限标记');
  assert.match(code, /const hideUnitPrice = options\.canSeeUnitPrice === false;/, '单价门控');
  assert.match(code, /const payable = hidePayable \? Number\.NaN : Number\(po\.payableAmount\);/, '应付无权 → NaN（缺失语义）');
  assert.match(code, /const paid = hidePayable \? Number\.NaN : Number\(po\.paidAmount\);/, '实付无权 → NaN');
  assert.match(code, /unpaidAmount: hideUnpaid \? Number\.NaN : Number\(po\.unpaidAmount\)/, '未付无权 → NaN');
  assert.match(code, /unitPrice: hideUnitPrice \|\| !isKnownAmount\(it\.unitPrice\) \? Number\.NaN : Number\(it\.unitPrice\),/, '单价：无权或缺失 → NaN');
  assert.match(code, /amount: hideUnitPrice \|\| !isKnownAmount\(it\.amount\) \? Number\.NaN : Number\(it\.amount\),/, '行金额：无权或缺失 → NaN');
  assert.doesNotMatch(code, /unitPrice: Number\(it\.unitPrice\),/, '旧的 Number(undefined)=NaN→0.00 写法已移除');
  // 打印变量与明细金额统一走 printMoneyText / isKnownAmount
  assert.match(code, /receivable_amount: printMoneyText\(order\.receivableAmount\)/, '应收/应付变量');
  assert.match(code, /received_amount: printMoneyText\(order\.receivedAmount\)/, '实收/实付变量');
  assert.match(code, /amount_upper: isKnownAmount\(order\.receivableAmount\) \? toChineseMoney\(Number\(order\.receivableAmount\)\) : '\*\*\*'/, '大写金额同样不能印');
  assert.doesNotMatch(code, /amount_upper: toChineseMoney\(order\.receivableAmount\)/, '旧写法已移除');
  assert.match(code, /import \{ isKnownAmount, printMoneyText \} from '..\/..\/..\/..\/src\/lib\/print-geometry\.ts';/, '复用打印侧共享实现');

  // 调用方：进货详情把三项权限传下去，DocumentActions 的文字分享也收同一组标记
  const purchases = codeOnly(read('../app/src/pages/Purchases.tsx'));
  assert.match(purchases, /purchaseToPrintable\(order, \{\s*\n\s*canSeeUnitPrice: can\('sensitive\.purchasePrice'\),\s*\n\s*canSeePayable: can\('sensitive\.supplierDebt'\),\s*\n\s*canSeeUnpaid: can\('sensitive\.unpaidAmount'\),\s*\n\s*\}\)/, '进货详情按权限传标记');
  assert.match(purchases, /canSeeUnitPrice=\{canSeePurchasePrice\} canSeePayable=\{canSeePayable\} canSeeUnpaid=\{canSeeUnpaid\}/, 'DocumentActions 收同一组标记');
  const actions = codeOnly(read('../app/src/components/DocumentActions.tsx'));
  assert.match(actions, /canSeeUnitPrice = true, canSeePayable = true, canSeeUnpaid = true/, 'DocumentActions 默认可见（销售单口径不变）');
  assert.match(actions, /orderTextSummary\(order, \{ label, shopName: settings\?\.shopName, partyLabel: isPurchase \? '供应商' : '客户', isPurchase, canSeeUnitPrice, canSeePayable, canSeeUnpaid \}\)/, '把标记透传给文字分享');
  const detail = codeOnly(read('../app/src/pages/SalesDetail.tsx'));
  assert.match(detail, /canSeeUnpaid=\{can\('sensitive\.unpaidAmount'\)\}/, '销售详情传未收权限');
});

test('v2.1.93 #10 单据文字分享：无权限/缺失的单价、金额、应付、实付、未付统一 ***', () => {
  const purchase = {
    orderNo: 'JHD1', orderDate: '2026-12-01', customerName: '供应商甲', status: 'COMPLETED',
    totalQty: 2, goodsAmount: 100, receivableAmount: 100, receivedAmount: 40, unpaidAmount: 60,
    items: [{ productName: '螺丝', qty: 2, unit: '个', unitPrice: undefined, amount: undefined }],
  };
  const masked = orderTextSummary(purchase, {
    label: '进货单', partyLabel: '供应商', isPurchase: true,
    canSeeUnitPrice: false, canSeePayable: false, canSeeUnpaid: false,
  });
  assert.ok(masked.includes('2个 × *** = ***'), masked);
  assert.ok(masked.includes('应付：***'), masked);
  assert.ok(masked.includes('实付：***'), masked);
  assert.ok(masked.includes('未付：***'), masked);
  assert.ok(!masked.includes('¥0.00'), '不能出现假 0.00');

  // 字段被剔除（undefined）但调用方没传 mask：仍然 ***，不再 ¥0.00
  const stripped = orderTextSummary({ ...purchase, unpaidAmount: undefined, receivedAmount: undefined }, { label: '进货单', partyLabel: '供应商', isPurchase: true });
  assert.ok(stripped.includes('2个 × *** = ***'), stripped);
  assert.ok(stripped.includes('实付：***'), stripped);
  assert.ok(stripped.includes('未付：***'), '缺失的未付也要明确标出，不再静默省略');

  // 有权限、有值时与旧格式一致
  const visible = orderTextSummary(
    { ...purchase, items: [{ productName: '螺丝', qty: 2, unit: '个', unitPrice: 50, amount: 100 }] },
    { label: '进货单', partyLabel: '供应商', isPurchase: true },
  );
  assert.ok(visible.includes('2个 × ¥50.00 = ¥100.00'), visible);
  assert.ok(visible.includes('应付：¥100.00') && visible.includes('实付：¥40.00') && visible.includes('未付：¥60.00'), visible);

  // 销售单：未结按 sensitive.unpaidAmount 门控，其余金额照常
  const sales = orderTextSummary(
    { ...purchase, orderType: 'SALE', customerName: '张三', items: [{ productName: '可乐', qty: 1, unit: '箱', unitPrice: 60, amount: 60 }] },
    { label: '销售单', canSeeUnpaid: false },
  );
  assert.ok(sales.includes('应收：¥100.00'), sales);
  assert.ok(sales.includes('实收：¥40.00'), sales);
  assert.ok(sales.includes('未结：***'), sales);
  assert.ok(!sales.includes('未结：¥60.00'), '无欠款权限不印真实未结');
});
