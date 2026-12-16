// v2.2.07 移动端回归：本批第 6、7、8、11、12、13、14、15 项
//
// 6.  `mobile/app/src/components/WebEntry.tsx`：closeSearch(key) 在「这一行正在搜 / 正有排队回车」时
//     清定时器、递增 seq、清 pendingPick、setSearching(false)（旧写法 220ms 后那次请求照样回来写候选）。
// 7.  `mobile/android/.../JHNativePlugin.java`：主线程维护 pendingPrintHtmlCall，releaseAnyPrintWebView
//     按 "cancelled" 结算在等 onPageFinished 的调用；创建新 printView 时赋值，onPageFinished 里清零。
// 8.  `mobile/ios/App/App/JHNativePlugin.swift`：pendingPrintHtmlCall 覆盖前按 "cancelled" 结算旧调用，
//     installOfflineContentRules 的 then 闭包校验 printWebView 仍是本张，onSettled 与失败回调清理。
// 11. `mobile/app/src/pages/AuditLogs.tsx`：SearchBar 的 onSubmit 直接给 setQ，不再闭包读 draft。
// 12. `mobile/app/src/components/WebEntry.tsx`：search() 入口统一 trim 成 keyword，setTimeout 回调开头
//     把 timer.current 置空（旧写法留着已触发的 id，回车分支会误判「防抖还没发」）。
// 13. `mobile/android/.../JHNativePlugin.java`：startPrint 的 Activity 早退分支按实例回收 WebView。
// 14. `mobile/ios/App/App/JHNativePlugin.swift`：presentPrint 的 isPrintingAvailable 早退分支同样回收。
// 15. `mobile/android/.../JHNativePlugin.java`：handleOnDestroy 在主线程同步回收，并 io.shutdown()。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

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
const auditLogs = '../app/src/pages/AuditLogs.tsx';
const androidPlugin = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';
const iosPlugin = '../ios/App/App/JHNativePlugin.swift';

// ================================================================ 6 / 12. WebEntry 搜索竞态

test('v2.2.07 #6 closeSearch 把属于这一行的在途搜索彻底作废', () => {
  const code = codeOnly(read(webEntry));
  const close = sliceBetween(code, 'function closeSearch(key: string) {', 'function place(');

  // v2.2.08：改用同步 ref 判断当前行（旧写法用渲染闭包里的 activeKey，跨行切焦点会误杀新行搜索）
  assert.match(
    close,
    /if \(activeKeyRef\.current === key\) \{/,
    '只在「这一行仍是当前聚焦行」时才作废搜索与折叠规格面板，别影响别的行',
  );
  const guard = close.indexOf('if (activeKeyRef.current === key)');
  const clearTimer = close.indexOf('window.clearTimeout(timer.current)');
  const bumpSeq = close.indexOf('seq.current += 1;');
  const stopSearching = close.indexOf('setSearching(false);');
  assert.ok(guard >= 0 && clearTimer > guard, '要清掉还没触发的防抖定时器');
  assert.ok(bumpSeq > clearTimer, '要递增 seq（在途请求回来时 id !== seq.current 直接丢弃）');
  assert.ok(stopSearching > bumpSeq, '要把 searching 收掉');
  // 作废必须在真正关掉 activeKey 之前（否则 activeKey 已经变 null，条件永远不成立）
  const deactivate = close.indexOf('setActiveKey((current) => (current === key ? null : current));');
  assert.ok(deactivate > stopSearching, '先按 key 判断作废，再关 activeKey');
  // 排队回车只在属于这一行时清掉，不再无条件清空
  assert.match(close, /if \(pendingPick\.current\?\.key === key\) pendingPick\.current = null;/, '只在待选属于这一行时清 pendingPick');
});

test('v2.2.07 #12 search() 入口统一 trim，防抖回调开头清 timer.current', () => {
  const code = codeOnly(read(webEntry));
  const search = sliceBetween(code, 'function search(key: string, text: string) {', 'async function runSearch(');

  assert.match(search, /const keyword = text\.trim\(\);/, '关键词在入口只去一次空白');
  // 请求与防抖都用 keyword，不再用原始 text
  assert.match(search, /void runSearch\(key, keyword, id\);/, '请求用 trim 后的关键词');
  assert.match(search, /\}, keyword \? 220 : 0\);/, '防抖判断也用同一个值');
  assert.doesNotMatch(search, /runSearch\(key, text, id\)/, '旧写法要改掉');
  assert.doesNotMatch(search, /\}, text \? 220 : 0\)/, '旧写法要改掉');

  const callback = sliceBetween(search, 'timer.current = window.setTimeout(() => {', '}, keyword ? 220 : 0);');
  assert.match(callback, /timer\.current = null;/, '回调一触发就把 ref 置空（旧值会让回车误判「防抖还没发」）');
  const nulled = callback.indexOf('timer.current = null;');
  const sent = callback.indexOf('void runSearch(');
  assert.ok(nulled >= 0 && sent > nulled, '置空要在发请求之前');
});

test('v2.2.07 #12 回车比对的关键词与 search 传下去的关键词同源（都 trim）', () => {
  const code = codeOnly(read(webEntry));
  const enter = sliceBetween(code, "if (e.key !== 'Enter') return;", 'onBlur={() =>');
  assert.match(enter, /const text = \(queries\[key\] \|\| ''\)\.trim\(\);/, '回车分支取 trim 后的文本');
  assert.match(enter, /pendingPick\.current = \{ key, text \};/, '排队记录用同一个值');
  assert.match(enter, /if \(timer\.current\) flushSearch\(key, text\);/, 'flushSearch 也用它');
});

// ================================================================ 11. AuditLogs 搜索框

test('v2.2.07 #11 操作日志的 SearchBar 直接把值交给 setQ', () => {
  const code = codeOnly(read(auditLogs));
  assert.match(code, /<SearchBar value=\{draft\} onChange=\{setDraft\} onSubmit=\{setQ\} /, 'onSubmit 用 SearchBar 给的 trim 值');
  assert.doesNotMatch(code, /onSubmit=\{\(\) => setQ\(draft\.trim\(\)\)\}/, '不再在闭包里读 draft 快照');
});

// ================================================================ 7 / 13 / 15. Android 打印

test('v2.2.07 #7 Android 记录在等 WebView 的 printHtml 调用，无条件释放时按 cancelled 结算', () => {
  const code = codeOnly(read(androidPlugin));

  assert.match(code, /private PluginCall pendingPrintHtmlCall;/, '要有主线程上的排队调用字段');

  const release = sliceBetween(code, 'private void releaseAnyPrintWebView() {', 'protected void handleOnDestroy()');
  const settle = release.indexOf('resolveError(orphaned, "cancelled");');
  const destroy = release.indexOf('view.destroy();');
  assert.match(release, /PluginCall orphaned = pendingPrintHtmlCall;/, '先取出再置空');
  assert.match(release, /pendingPrintHtmlCall = null;/, '字段要清掉');
  assert.ok(settle >= 0, '按 startPrint 收尾的同一格式（"cancelled"）结算');
  assert.ok(destroy > settle, '先结算调用，再 destroy WebView');

  const htmlInternal = sliceBetween(code, 'private void printHtmlInternal(PluginCall call) {', 'private void releasePrintWebView(WebView target) {');
  assert.match(htmlInternal, /printWebView = printView;\s*pendingPrintHtmlCall = call;/, '创建新 printView 时记下这次调用');

  const pageFinished = sliceBetween(code, 'public void onPageFinished(WebView view, String url) {', 'printView.loadDataWithBaseURL');
  assert.match(pageFinished, /if \(pendingPrintHtmlCall == call\) pendingPrintHtmlCall = null;/, '交给 startPrint 前清零');
  const clear = pageFinished.indexOf('pendingPrintHtmlCall = null;');
  const start = pageFinished.indexOf('startPrint(call, jobName');
  assert.ok(clear >= 0 && start > clear, '清零要在 startPrint 之前（之后由 startPrint 自己负责回调）');
});

test('v2.2.07 #13 Android startPrint 的 Activity 早退分支按实例回收 WebView', () => {
  const code = codeOnly(read(androidPlugin));
  const startPrint = sliceBetween(code, 'private void startPrint(PluginCall call, String jobName, PrintDocumentAdapter delegate, WebView ownedPrintView) {', 'PrintAttributes attributes = new PrintAttributes.Builder()');

  const guard = startPrint.indexOf('if (activity == null || activity.isFinishing()) {');
  assert.ok(guard >= 0, '早退分支要在');
  const branch = startPrint.slice(guard, startPrint.indexOf('if (manager == null)'));
  assert.match(
    branch,
    /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/,
    '这条路径以前不回收，离屏 WebView 会一直挂着',
  );
  const release = branch.indexOf('releasePrintWebView(ownedPrintView)');
  const resolve = branch.indexOf('resolveError(call, "当前界面不可用，无法打印");');
  assert.ok(release >= 0 && resolve > release, '先回收再回报');
  // 按实例回收，不能用 releaseAnyPrintWebView（那会把别的打印任务的 WebView 拆掉）
  assert.doesNotMatch(branch, /releaseAnyPrintWebView\(\)/, '收尾一律按实例');
});

test('v2.2.07 #15 Android handleOnDestroy 在主线程同步回收并关闭 IO 线程池', () => {
  const code = codeOnly(read(androidPlugin));
  const onDestroy = sliceBetween(code, 'protected void handleOnDestroy() {', 'private void startPrint(');

  assert.match(
    onDestroy,
    /if \(Looper\.myLooper\(\) == Looper\.getMainLooper\(\)\) releaseAnyPrintWebView\(\);\s*else main\.post\(this::releaseAnyPrintWebView\);/,
    '主线程直接同步回收，别的线程才转主线程',
  );
  assert.match(onDestroy, /io\.shutdown\(\);/, '插件实例销毁要把 IO 线程池收掉');
  const release = onDestroy.indexOf('releaseAnyPrintWebView');
  const shutdown = onDestroy.indexOf('io.shutdown();');
  assert.ok(release >= 0 && shutdown > release, '先收打印 WebView，再关线程池');
});

// ================================================================ 8 / 14. iOS 打印

test('v2.2.07 #8 iOS 覆盖前结算旧 printHtml 调用，then 闭包校验实例，onSettled / 失败回调清理', () => {
  const code = codeOnly(read(iosPlugin));

  assert.match(code, /private var pendingPrintHtmlCall: CAPPluginCall\?/, '要有排队调用字段');
  assert.match(
    code,
    /if let superseded = self\.pendingPrintHtmlCall, superseded !== call \{\s*superseded\.resolve\(\["ok": false, "error": "cancelled"\]\)\s*\}/,
    '覆盖前按现有取消格式结算旧调用',
  );
  const supersede = code.indexOf('superseded.resolve(["ok": false, "error": "cancelled"])');
  const assign = code.indexOf('self.pendingPrintHtmlCall = call');
  assert.ok(supersede >= 0 && assign > supersede, '先结算旧的，再记新的');

  const htmlInternal = sliceBetween(code, 'private func printHtmlInternal(_ call: CAPPluginCall) {', 'private static func installOfflineContentRules(');
  // then 闭包：被换掉的 WebView 不再加载自己那页
  assert.match(
    htmlInternal,
    /then: \{ \[weak self, weak webView\] in[\s\S]*?guard let webView, self\?\.printWebView === webView else \{ return \}[\s\S]*?webView\.loadHTMLString\(html, baseURL: nil\)/,
    'then 闭包要先确认 printWebView 仍是本张再 loadHTMLString',
  );
  assert.doesNotMatch(htmlInternal, /then: start/, '旧写法（直接 then: start）要改掉');
  // onSettled 里摘掉排队标记
  assert.match(htmlInternal, /if self\.pendingPrintHtmlCall === call \{ self\.pendingPrintHtmlCall = nil \}/, 'onSettled 清理排队标记');
  // 失败回调：清理 + 只结算仍属于自己的调用
  assert.match(htmlInternal, /if self\?\.pendingPrintHtmlCall === call \{\s*self\?\.pendingPrintHtmlCall = nil\s*call\.resolve\(\["ok": false, "error": message\]\)/, '失败回调清理并结算');
});

test('v2.2.07 #14 iOS presentPrint 的 isPrintingAvailable 早退分支按实例回收', () => {
  const code = codeOnly(read(iosPlugin));
  const present = sliceBetween(code, 'private func presentPrint(_ call: CAPPluginCall, jobName: String, ownedWebView: WKWebView?', 'UIPrintInteractionController.shared');

  const guard = present.indexOf('guard UIPrintInteractionController.isPrintingAvailable else {');
  assert.ok(guard >= 0, '早退分支要在');
  const branch = present.slice(guard, present.indexOf('UIPrintInteractionController.shared'));
  assert.match(branch, /if let owned = ownedWebView, self\?\.printWebView === owned \{/, '按实例判断');
  assert.match(branch, /self\?\.printWebView = nil/, '置空 printWebView');
  assert.match(branch, /self\?\.printNavigationGuard = nil/, '置空导航代理');
  const clean = branch.indexOf('self?.printWebView = nil');
  const resolve = branch.indexOf('call.resolve(["ok": false, "error": "此设备不支持打印"])');
  assert.ok(clean >= 0 && resolve > clean, '先回收再回报');
});

test('v2.2.07 #14 iOS 面板关闭的收尾仍按实例回收（没被本批改坏）', () => {
  const code = codeOnly(read(iosPlugin));
  const completion = sliceBetween(code, 'let completion: UIPrintInteractionController.CompletionHandler', 'if UIDevice.current.userInterfaceIdiom == .pad');
  assert.equal(
    count(completion, /if let owned = ownedWebView, self\?\.printWebView === owned \{/g),
    1,
    'completion 里保持 v2.2.05 的按实例回收',
  );
});
