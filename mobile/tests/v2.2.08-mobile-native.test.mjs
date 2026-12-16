// v2.2.08 移动端回归：本批 16 项里的移动端与原生部分（第 2、3、4、5、6、7、8、9 项）
//
// 2. Android `runIo(call, task)` 统一兜底 io.shutdown() 后的 RejectedExecutionException，替换全部 8 处 io.execute。
// 3. Android `printHtml` 的 onPageFinished 校验 `printWebView == view`。
// 4. iOS 覆盖离屏 WebView 前解绑旧导航代理与 onSettled；onSettled guard 校验 printWebView === webView。
// 5. iOS presentPrint 接收 present(...) 返回值，false 时清理上下文并立即回报错误。
// 6. WebEntry 用 activeKeyRef + blurTimer 修复跨行切焦点时 closeSearch 陈旧闭包误杀新行搜索与规格面板。
// 7. 扫码解析新增 no-active-variant，多规格全停用时返回该分支且三处调用方提示并阻止落行。
// 8. 盘点页弹窗选择/扫码按换算率折算主单位数量。
// 9. QuickPrice 切客户/搜索词后发起新请求与请求失败时清掉上一客户价格与高亮。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { matchBarcode } from '../app/src/lib/scan.ts';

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

const count = (source, pattern) => (source.match(pattern) || []).length;

const webEntry = '../app/src/components/WebEntry.tsx';
const androidPlugin = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';
const iosPlugin = '../ios/App/App/JHNativePlugin.swift';
const inventoryPage = '../app/src/pages/Inventory.tsx';
const quickPricePage = '../app/src/pages/QuickPrice.tsx';

// ================================================================ 2 / 3. Android

test('v2.2.08 #2 Android runIo 统一兜底 io.shutdown 后的拒绝执行，8 处 io.execute 全部替换', () => {
  const code = codeOnly(read(androidPlugin));

  assert.match(code, /import java\.util\.concurrent\.RejectedExecutionException;/, '要引入 RejectedExecutionException');
  assert.match(
    code,
    /private void runIo\(PluginCall call, Runnable task\) \{\s*if \(io\.isShutdown\(\)\) \{\s*resolveError\(call, "当前界面不可用，请重试"\);\s*return;\s*\}\s*try \{\s*io\.execute\(task\);\s*\} catch \(RejectedExecutionException e\) \{\s*resolveError\(call, "当前界面不可用，请重试"\);\s*\}/,
    'runIo 要同时处理 isShutdown 与捕获 RejectedExecutionException，并统一回报错误',
  );
  assert.equal(count(code, /runIo\(call, \(\) -> \{/g), 8, '8 处 io.execute 全部替换为 runIo(call, ...)');
  assert.doesNotMatch(code, /io\.execute\(\(\) -> \{/, '业务方法里不再直接 io.execute(...)');
});

test('v2.2.08 #3 Android printHtml 的 onPageFinished 只认当前离屏打印 WebView', () => {
  const code = codeOnly(read(androidPlugin));
  const htmlInternal = sliceBetween(code, 'private void printHtmlInternal(PluginCall call) {', 'private void releasePrintWebView(WebView target) {');
  assert.match(htmlInternal, /public void onPageFinished\(WebView view, String url\) \{\s*if \(started \|\| printWebView != view\) return;/, 'onPageFinished 入口要校验 printWebView == view');
  const guard = htmlInternal.indexOf('if (started || printWebView != view) return;');
  const setStarted = htmlInternal.indexOf('started = true;');
  const startPrint = htmlInternal.indexOf('startPrint(call, jobName');
  assert.ok(guard >= 0 && setStarted > guard && startPrint > setStarted, '旧实例回调在 started 置位前就被拦掉');
});

// ================================================================ 4 / 5. iOS

test('v2.2.08 #4 iOS stopLoading 前解绑旧代理与 onSettled，onSettled 校验 printWebView 实例', () => {
  const code = codeOnly(read(iosPlugin));
  const htmlInternal = sliceBetween(code, 'private func printHtmlInternal(_ call: CAPPluginCall) {', 'private static func installOfflineContentRules(');

  const detachGuard = htmlInternal.indexOf('self.printNavigationGuard?.onSettled = nil');
  const detachDelegate = htmlInternal.indexOf('self.printWebView?.navigationDelegate = nil');
  const stop = htmlInternal.indexOf('self.printWebView?.stopLoading()');
  assert.ok(detachGuard >= 0 && detachDelegate >= 0, '停旧页面前要解绑 onSettled 与 navigationDelegate');
  assert.ok(stop > detachGuard && stop > detachDelegate, '解绑必须在 stopLoading() 之前');

  assert.match(
    htmlInternal,
    /navGuard\.onSettled = \{ \[weak self, weak webView\] in\s*guard let self, let webView, self\.printWebView === webView else \{ return \}/,
    'onSettled 里要确认 printWebView 仍是这张 WebView',
  );
});

test('v2.2.08 #5 iOS presentPrint 处理 present 返回 false 并立即清理回报', () => {
  const code = codeOnly(read(iosPlugin));
  const present = sliceBetween(code, 'private func presentPrint(', 'static func sanitizePrintHtml(');

  assert.match(present, /let presented: Bool/, '要接收 present 的返回值');
  assert.match(present, /presented = controller\.present\(from: rect, in: view, animated: true, completionHandler: completion\)/, 'iPad 分支接收返回值');
  assert.match(present, /presented = controller\.present\(animated: true, completionHandler: completion\)/, '非 iPad 分支接收返回值');
  const failBranch = sliceBetween(present, 'if !presented {', 'call.resolve(["ok": false, "error": "无法打开系统打印面板"])');
  assert.match(failBranch, /if let owned = ownedWebView, self\?\.printWebView === owned \{/, '按实例判断是否清理');
  assert.match(failBranch, /self\?\.printWebView = nil/, '置空 printWebView');
  assert.match(failBranch, /self\?\.printNavigationGuard = nil/, '置空 printNavigationGuard');
  assert.match(failBranch, /if self\?\.pendingPrintHtmlCall === call \{ self\?\.pendingPrintHtmlCall = nil \}/, '清理属于本次调用的 pendingPrintHtmlCall');
  const resolveAt = present.indexOf('"error": "无法打开系统打印面板"');
  assert.ok(resolveAt > present.indexOf('if !presented {'), 'present 失败要立即 resolve 错误');
});

// ================================================================ 6. WebEntry 跨行焦点竞态

test('v2.2.08 #6 WebEntry 用 activeKeyRef 同步追踪当前行，blurTimer 托管并清理 onBlur 定时器', () => {
  const code = codeOnly(read(webEntry));

  assert.match(code, /const activeKeyRef = useRef<string \| null>\(null\);/, '要有同步追踪当前聚焦行的 activeKeyRef');
  assert.match(code, /const blurTimer = useRef<number \| null>\(null\);/, '要有统一的 blurTimer');

  const cleanup = sliceBetween(code, 'useEffect(() => () => {', '}, []);');
  assert.match(cleanup, /if \(blurTimer\.current\) \{ window\.clearTimeout\(blurTimer\.current\); blurTimer\.current = null; \}/, '卸载时清掉 blurTimer');
  assert.match(cleanup, /activeKeyRef\.current = null;/, '卸载时清掉 activeKeyRef');

  const close = sliceBetween(code, 'function closeSearch(key: string) {', 'function place(');
  assert.match(close, /if \(activeKeyRef\.current === key\) \{/, '只用同步 ref 判断这一行是否仍是当前行');
  assert.doesNotMatch(close, /if \(activeKey === key/, '不再用渲染闭包里的 activeKey 判断');
  assert.match(close, /if \(pendingPick\.current\?\.key === key\) pendingPick\.current = null;/, '只在待选属于这一行时清 pendingPick');
  const activeBlock = sliceBetween(close, 'if (activeKeyRef.current === key) {', 'if (pendingPick.current?.key === key)');
  assert.match(activeBlock, /setVariantOf\(null\);/, '只有当前行才折叠 variantOf');
  assert.match(activeBlock, /activeKeyRef\.current = null;/, '关闭当前行时同步清 ref');
  assert.match(activeBlock, /setActiveKey\(\(current\) => \(current === key \? null : current\)\);/, '关闭当前行时清 activeKey');

  // 每一处切当前行都要同步 activeKeyRef
  const search = sliceBetween(code, 'function search(key: string, text: string) {', 'async function runSearch(');
  assert.match(search, /activeKeyRef\.current = key;\s*setActiveKey\(key\);/, 'search 切当前行同步 ref');
  const flush = sliceBetween(code, 'function flushSearch(key: string, text: string) {', 'async function byBarcode(');
  assert.match(flush, /activeKeyRef\.current = key;\s*setActiveKey\(key\);/, 'flushSearch 同步 ref');
  assert.match(code, /else if \(result\.kind === 'multi-spec-parent'\) \{ activeKeyRef\.current = key; setActiveKey\(key\);/, '扫码展开规格面板也同步 ref');

  // onBlur 统一走 blurTimer，不再裸 window.setTimeout
  assert.match(
    code,
    /onBlur=\{\(\) => \{\s*clearBlurTimer\(\);\s*blurTimer\.current = window\.setTimeout\(\(\) => \{\s*blurTimer\.current = null;\s*closeSearch\(key\);\s*\}, 180\);\s*\}\}/,
    'onBlur 交给 blurTimer 托管（重复调度先清上一个）',
  );
  assert.doesNotMatch(code, /onBlur=\{\(\) => window\.setTimeout\(\(\) => closeSearch\(key\), 180\)\}/, '旧的内联定时器要改掉');
});

// ================================================================ 7. 多规格全停用扫码拦截

test('v2.2.08 #7 scan.ts 新增 no-active-variant 并在两条匹配路径返回', () => {
  const code = codeOnly(read('../app/src/lib/scan.ts'));
  assert.match(code, /\| \{ kind: 'no-active-variant'; code: string; product: P \}/, 'BarcodeResolution 新增分支');
  const unit = sliceBetween(code, 'function matchUnitBarcode', 'export function matchBarcode');
  assert.match(unit, /if \(product\.hasMultiSpec\) \{\s*if \(activeVariants\.length > 0\) return \{ kind: 'multi-spec-parent', code, product \};\s*return \{ kind: 'no-active-variant', code, product \};/, 'matchUnitBarcode 多规格无启用子规格返回 no-active-variant');
  const match = sliceBetween(code, 'export function matchBarcode', 'export function lookupRequest');
  assert.match(match, /if \(exact\.kind === 'product'\) \{[\s\S]*?hasMultiSpec[\s\S]*?return \{ kind: 'no-active-variant', code, product: exact\.product \};/, 'matchBarcode 精确命中 product 时也要复查多规格是否全停用');
});

test('v2.2.08 #7 matchBarcode：多规格全停用时父条码与辅单位条码都返回 no-active-variant', () => {
  const allDisabled = [{
    id: 'p9', name: '全停用多规格', barcode: '6909999000001', hasMultiSpec: true,
    variants: [
      { id: 'v9', specName: 'M', barcode: '6909999000009', isDisabled: true, subPrices: [{ unit: '包', rate: 10, barcode: '6909999000029' }] },
    ],
    multiUnits: [{ unit: '箱', rate: 24, barcode: '6909999000019' }],
  }];
  const parent = matchBarcode(allDisabled, '6909999000001');
  assert.equal(parent.kind, 'no-active-variant');
  assert.equal(parent.product.id, 'p9');
  const unit = matchBarcode(allDisabled, '6909999000019');
  assert.equal(unit.kind, 'no-active-variant', '辅单位条码也不能落成单规格行');
  assert.equal(unit.product.id, 'p9');
  assert.equal(matchBarcode(allDisabled, '6909999000009').kind, 'none', '停用规格条码本身仍不参与匹配');

  // 有启用子规格时保持原行为
  const active = [{
    id: 'p10', name: '有可用规格', barcode: '6909999000101', hasMultiSpec: true,
    variants: [{ id: 'v10', specName: 'M', barcode: '6909999000109', isDisabled: false }],
    multiUnits: [{ unit: '箱', rate: 24, barcode: '6909999000119' }],
  }];
  assert.equal(matchBarcode(active, '6909999000101').kind, 'multi-spec-parent');
  assert.equal(matchBarcode(active, '6909999000119').kind, 'multi-spec-parent');
});

test('v2.2.08 #7 三处调用方对 no-active-variant 提示并阻止落行', () => {
  const callers = [
    '../app/src/components/LineItems.tsx',
    '../app/src/components/pickers.tsx',
    '../app/src/components/WebEntry.tsx',
  ];
  for (const file of callers) {
    const code = codeOnly(read(file));
    assert.match(
      code,
      /else if \(result\.kind === 'no-active-variant'\) toast\('该多规格商品暂无可用规格'\);\s*\n\s*else toast\(/,
      `${file} 要在未找到之前拦截 no-active-variant 并提示`,
    );
    const block = sliceBetween(code, "else if (result.kind === 'no-active-variant')", 'else toast(');
    assert.doesNotMatch(block, /onAdd\(|choose\(|done\(/, `${file} 命中 no-active-variant 时不能落行`);
  }
});

// ================================================================ 8. 盘点页辅单位折算

test('v2.2.08 #8 盘点页弹窗选择/扫码传 unit 与 Boolean(code) 给 addFromLine', () => {
  const code = codeOnly(read(inventoryPage));
  assert.match(
    code,
    /onPick=\{\(product, variant, code, unit\) => addFromLine\(scan\.make\(product, variant, unit\), Boolean\(code\)\)\}/,
    'onPick 要按 code 判定扫码并保留 unit 换算率',
  );
  const addFromLine = sliceBetween(code, 'function addFromLine(line: OrderLine, fromScan = false) {', 'const scan = useScanAdd');
  assert.match(addFromLine, /const delta = fromScan \? stocktakeScanDelta\(line\.unitRate\) : 1;/, '扫码路径按 unitRate 折算主单位数量');
});

// ================================================================ 9. QuickPrice 清旧客户价格

test('v2.2.08 #9 QuickPrice 新请求前与失败时清空上一客户的 items 与 highlight', () => {
  const code = codeOnly(read(quickPricePage));
  const effect = sliceBetween(code, 'useEffect(() => {\n    if (!canView) return;', '}, [api, q, customer, canView, canViewCustomers]);');

  const newId = effect.indexOf('const id = ++seq.current;');
  const clearItems = effect.indexOf('setItems([]);');
  const clearHighlight = effect.indexOf('setHighlight(null);');
  const requestAt = effect.indexOf("void api.get<{ items: PriceProduct[] }>('/api/products/quick-price'");
  assert.ok(newId >= 0 && clearItems > newId && clearHighlight > clearItems && requestAt > clearHighlight, '发起新请求前同步清掉旧 items 与 highlight');

  const catchBlock = effect.slice(effect.indexOf('.catch((err) => {'));
  const catchCondition = catchBlock.indexOf('if (id === seq.current) {');
  const catchItems = catchBlock.indexOf('setItems([]);');
  const catchHighlight = catchBlock.indexOf('setHighlight(null);');
  const catchError = catchBlock.indexOf('setError(err);');
  assert.ok(catchCondition >= 0 && catchItems > catchCondition && catchHighlight > catchItems && catchError > catchHighlight, '最新请求失败时同样清空 items 与 highlight，再记录错误');
});
