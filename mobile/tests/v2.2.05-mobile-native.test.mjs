// v2.2.05 移动端回归：本批第 2、3、5 项（原生打印的实例归属与 Activity 生命周期）
//
// 2. `JHNativePlugin.java`：
//    - 把「按实例释放」与「无条件释放」拆开：新增 `releaseAnyPrintWebView()`，只给
//      `printHtmlInternal` 创建新 WebView 之前与 `handleOnDestroy()` 用；
//    - `releasePrintWebView(WebView target)` 在 `target == null || printWebView != target` 时直接返回；
//    - `startPrint` 的三处收尾（manager == null / onFinish 延迟回调 / catch）只在 `ownedPrintView != null`
//      时按实例回收——`printPdfInternal` 传的是 null，旧写法下 null 会无条件把 printHtml 正在打印的
//      WebView destroy 掉（PDF 打印一收尾，另一张正在排版的单据就白屏）。
// 3. `JHNativePlugin.swift`：`presentPrint` 增加 `ownedWebView: WKWebView?`（PDF 传 nil、HTML 传自己的 view），
//    面板关闭 / 离线规则失败回调里只在「当前 printWebView 仍是本次这张」时才置空；覆盖引用前先
//    `stopLoading()` 上一份。
// 5. `JHNativePlugin.java`：`printHtmlInternal` 的 `main.post` 与 `startPrint` 开头校验 Activity
//    （`null || isFinishing()` → 「当前界面不可用，无法打印」），后续统一用局部变量。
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

const javaPath = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';
const swiftPath = '../ios/App/App/JHNativePlugin.swift';

// ================================================================ 2. Android 按实例释放 / 无条件释放分离

test('v2.2.05 #2 Android releasePrintWebView 不再把 null 当「释放当前那份」', () => {
  const java = codeOnly(read(javaPath));

  const byInstance = sliceBetween(java, 'private void releasePrintWebView(WebView target) {', '\n    }\n');
  assert.match(byInstance, /if \(target == null \|\| printWebView != target\) return;/, 'null 目标必须直接返回（PDF 打印收尾传的就是 null）');
  assert.match(byInstance, /WebView view = printWebView;/, '先取出当前引用');
  assert.match(byInstance, /printWebView = null;/, '取出后置空');
  assert.match(byInstance, /view\.stopLoading\(\);[\s\S]*view\.destroy\(\);/, '先 stopLoading() 再 destroy()');

  const unconditional = sliceBetween(java, 'private void releaseAnyPrintWebView() {', '\n    }\n');
  assert.match(unconditional, /WebView view = printWebView;/, '无条件释放也要先取引用');
  assert.match(unconditional, /printWebView = null;/, '置空引用');
  assert.match(unconditional, /view\.stopLoading\(\);[\s\S]*view\.destroy\(\);/, '先 stopLoading() 再 destroy()');

  // 全文件不再有 releasePrintWebView(null)：这是 v2.2.04 的写法，会让 PDF 打印拆掉 HTML 打印的 WebView
  assert.equal(count(java, /releasePrintWebView\(null\)/g), 0, '不允许再出现 releasePrintWebView(null)');
  // 无条件释放只给两处用：创建新 WebView 之前、插件销毁（另有方法定义一处）
  assert.equal(count(java, /releaseAnyPrintWebView\(\)/g), 3, 'releaseAnyPrintWebView() 只能有定义、创建前与 handleOnDestroy 三处');
});

test('v2.2.05 #2 Android startPrint 三处收尾都先判 ownedPrintView != null', () => {
  const java = codeOnly(read(javaPath));

  const startPrint = sliceBetween(
    java,
    'private void startPrint(PluginCall call, String jobName, PrintDocumentAdapter delegate, WebView ownedPrintView) {',
    'PdfBytesAdapter extends PrintDocumentAdapter',
  );

  const managerBlock = sliceBetween(startPrint, 'if (manager == null) {', 'resolveError(call, "此设备不支持打印");');
  assert.match(managerBlock, /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'manager == null 分支要先判空');

  const finishBlock = sliceBetween(startPrint, 'public void onFinish() {', 'if (!settled.compareAndSet(false, true)) return;');
  assert.match(finishBlock, /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'onFinish 延迟回调要先判空');

  const catchBlock = sliceBetween(startPrint, '} catch (Exception e) {', '无法打开系统打印');
  assert.match(catchBlock, /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'catch 分支要先判空');

  // 四处合计就是全部的按实例释放（v2.2.07 新增 startPrint 的 Activity 早退分支），没有任何裸调用
  assert.equal(count(startPrint, /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/g), 4, '按实例释放共四处');
  assert.equal(
    count(startPrint, /(?<!ownedPrintView != null\) )releasePrintWebView\(ownedPrintView\);/g),
    0,
    '不允许出现未判空的 releasePrintWebView(ownedPrintView)',
  );

  // PDF 打印没有离屏 WebView，仍然传 null（现在 null 是安全的）
  const printPdf = sliceBetween(java, 'private void printPdfInternal(PluginCall call) {', '@PluginMethod\n    public void printHtml(');
  assert.match(printPdf, /startPrint\(call, jobName, new PdfBytesAdapter\(data, jobName\), null\)\);/);
});

test('v2.2.05 #2 Android handleOnDestroy 与创建新 WebView 前用无条件释放', () => {
  const java = codeOnly(read(javaPath));

  const destroy = sliceBetween(java, 'protected void handleOnDestroy() {', '\n    }\n');
  // v2.2.07：主线程同步释放 + 不在主线程时转主线程（旧写法一律 main.post）
  assert.match(destroy, /if \(Looper\.myLooper\(\) == Looper\.getMainLooper\(\)\) releaseAnyPrintWebView\(\);/, '主线程上直接释放');
  assert.match(destroy, /else main\.post\(this::releaseAnyPrintWebView\);/, '别的线程才转主线程');
  assert.match(destroy, /io\.shutdown\(\);/, 'v2.2.07：插件销毁同时关掉 IO 线程池');
  assert.match(destroy, /super\.handleOnDestroy\(\);/, '释放后要 super.handleOnDestroy()');

  const printHtml = sliceBetween(java, 'private void printHtmlInternal(PluginCall call) {', 'private void releasePrintWebView(WebView target) {');
  const releaseAt = printHtml.indexOf('releaseAnyPrintWebView();');
  const createAt = printHtml.indexOf('WebView printView = new WebView(activity);');
  assert.ok(releaseAt > 0 && createAt > releaseAt, '创建新 WebView 前要先无条件释放上一份');
  assert.match(printHtml, /startPrint\(call, jobName, view\.createPrintDocumentAdapter\(jobName\), view\);/, 'printHtml 要把自己的 view 交给 startPrint');
});

// ================================================================ 5. Android：打印前校验 Activity

test('v2.2.05 #5 Android printHtmlInternal / startPrint 先校验 Activity 再动手', () => {
  const java = codeOnly(read(javaPath));

  const printHtml = sliceBetween(java, 'private void printHtmlInternal(PluginCall call) {', 'private void releasePrintWebView(WebView target) {');
  const postAt = printHtml.indexOf('main.post(() -> {');
  const activityAt = printHtml.indexOf('Activity activity = getActivity();', postAt);
  const guardAt = printHtml.indexOf('activity == null || activity.isFinishing()', postAt);
  const resolveAt = printHtml.indexOf('resolveError(call, "当前界面不可用，无法打印");', guardAt);
  const createAt = printHtml.indexOf('WebView printView = new WebView(activity);');
  assert.ok(postAt > 0, 'printHtml 仍在主线程创建离屏 WebView');
  assert.ok(activityAt > postAt, 'main.post 块开头要取局部 Activity');
  assert.ok(guardAt > activityAt, '要判 null / isFinishing');
  assert.ok(resolveAt > guardAt, '不可用时要回报错误（否则调用方永远等不到回调）');
  assert.ok(createAt > resolveAt, '校验通过后才创建 WebView');
  assert.equal(count(printHtml, /new WebView\(getActivity\(\)\)/g), 0, '不能再用 getActivity() 直接建 WebView');
  assert.equal(count(printHtml, /releaseAnyPrintWebView\(\);/g), 1, '创建前只做一次无条件释放');

  const startPrint = sliceBetween(
    java,
    'private void startPrint(PluginCall call, String jobName, PrintDocumentAdapter delegate, WebView ownedPrintView) {',
    'AtomicBoolean settled = new AtomicBoolean(false);',
  );
  const stActivityAt = startPrint.indexOf('Activity activity = getActivity();');
  const stGuardAt = startPrint.indexOf('activity == null || activity.isFinishing()');
  const stResolveAt = startPrint.indexOf('resolveError(call, "当前界面不可用，无法打印");', stGuardAt);
  const serviceAt = startPrint.indexOf('activity.getSystemService(Context.PRINT_SERVICE)');
  assert.ok(stActivityAt > 0, 'startPrint 开头要取局部 Activity');
  assert.ok(stGuardAt > stActivityAt, 'startPrint 要判 null / isFinishing');
  assert.ok(stResolveAt > stGuardAt, '不可用时要回报错误');
  assert.ok(serviceAt > stResolveAt, '校验通过后才取 PrintManager');
  assert.equal(count(java, /getActivity\(\)\.getSystemService\(Context\.PRINT_SERVICE\)/g), 0, '不能再用 getActivity() 直接取服务');
});

// ================================================================ 3. iOS：presentPrint 带上本次拥有的 WebView

test('v2.2.05 #3 iOS presentPrint 接收 ownedWebView，PDF 传 nil、HTML 传自己的 view', () => {
  const swift = codeOnly(read(swiftPath));

  assert.match(
    swift,
    /private func presentPrint\(_ call: CAPPluginCall, jobName: String, ownedWebView: WKWebView\?, configure: @escaping \(UIPrintInteractionController\) -> Void\) \{/,
    'presentPrint 要接收本次打印拥有的 WebView',
  );

  const printPdf = sliceBetween(swift, 'private func printPdfInternal(_ call: CAPPluginCall) {', '@objc func printHtml(');
  assert.match(printPdf, /self\.presentPrint\(call, jobName: jobName, ownedWebView: nil\) \{ controller in/, 'PDF 打印没有离屏 WebView，传 nil');

  const printHtml = sliceBetween(swift, 'private func printHtmlInternal(_ call: CAPPluginCall) {', 'private static func installOfflineContentRules(');
  assert.match(printHtml, /self\.presentPrint\(call, jobName: jobName, ownedWebView: webView\) \{ controller in/, 'HTML 打印要把自己的 view 传进去');

  // 覆盖 printWebView 之前先停掉上一份还在加载的页面
  const stopAt = printHtml.indexOf('self.printWebView?.stopLoading()');
  const assignAt = printHtml.indexOf('self.printWebView = webView');
  assert.ok(stopAt > 0 && assignAt > stopAt, '覆盖引用前要先 stopLoading() 上一份');

  // 失败回调也按实例置空，不能把另一次打印刚换上来的 WebView 摘掉
  // v2.2.07：调用方改成内联 then 闭包（不再用 then: start）
  const failure = sliceBetween(printHtml, 'Self.installOfflineContentRules(on: config, then: {', 'call.resolve(["ok": false, "error": message])');
  assert.match(failure, /if let owned = webView, self\?\.printWebView === owned \{/, '失败回调要按实例校验');
  assert.match(failure, /self\?\.printWebView = nil/, '只清本次这张');
  assert.match(failure, /self\?\.printNavigationGuard = nil/, '代理引用一起清');
});

test('v2.2.05 #3 iOS 打印面板关闭只清本次持有的 WebView', () => {
  const swift = codeOnly(read(swiftPath));

  const presentPrint = sliceBetween(swift, 'private func presentPrint(_ call: CAPPluginCall, jobName: String, ownedWebView: WKWebView?, configure:', 'static func sanitizePrintHtml(');
  const completion = sliceBetween(presentPrint, 'let completion: UIPrintInteractionController.CompletionHandler', 'if let error = error {');
  assert.match(completion, /if let owned = ownedWebView, self\?\.printWebView === owned \{/, 'completion 要按实例校验');
  assert.match(completion, /self\?\.printWebView = nil/, '命中才置空 printWebView');
  assert.match(completion, /self\?\.printNavigationGuard = nil/, '命中才置空导航代理');
  assert.equal(count(completion, /self\?\.printWebView = nil/g), 1, '不能留一份无条件置空');
});
