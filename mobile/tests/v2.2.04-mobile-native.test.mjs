// v2.2.04 移动端回归：本批第 8 项（Android 离屏打印 WebView 按实例回收）
//
// 8. `JHNativePlugin.java`：
//    - `releasePrintWebView(WebView target)` 按实例校验（v2.2.05 起 `target == null` 也不再当作「释放当前那份」）；
//    - `startPrint(...)` 第 4 个参数接收本次打印拥有的 WebView（`printHtmlInternal` 传当前 view，
//      `printPdfInternal` 传 null）；
//    - 新增 `handleOnDestroy()`，在主线程调用 `releaseAnyPrintWebView()`（v2.2.05）。
//    旧写法不区分实例：连续两次 printHtml（A 先、B 后）时 A 的 onFinish 会把 B 正在打印的 WebView 拆掉。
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

test('v2.2.04 #8 Android releasePrintWebView 按实例校验，别的打印任务的 WebView 不许动', () => {
  const java = codeOnly(read(javaPath));

  const helper = sliceBetween(java, 'private void releasePrintWebView(WebView target) {', '\n    }\n');
  const guardAt = helper.indexOf('if (target == null || printWebView != target) return;');
  const takeAt = helper.indexOf('WebView view = printWebView;');
  const nullAt = helper.indexOf('printWebView = null;');
  const stopAt = helper.indexOf('view.stopLoading();');
  const destroyAt = helper.indexOf('view.destroy();');
  assert.ok(guardAt > 0, '缺少按实例校验：target 不是当前 printWebView 时必须直接返回');
  assert.ok(takeAt > guardAt, '校验在取引用之前');
  assert.ok(nullAt > takeAt, '取出后置空');
  assert.ok(stopAt > 0 && destroyAt > stopAt, '先 stopLoading() 再 destroy()');
  // 旧的无参签名已不存在
  assert.equal(count(java, /private void releasePrintWebView\(\) \{/g), 0, '无参 releasePrintWebView() 应已移除');
  assert.equal(count(java, /releasePrintWebView\(\);/g), 0, '不允许再出现无参调用（会误杀别的打印任务）');
});

test('v2.2.04 #8 Android startPrint 接收本次打印拥有的 WebView，两处调用分别传 view / null', () => {
  const java = codeOnly(read(javaPath));

  const signature = sliceBetween(java, 'private void startPrint(', ') {');
  assert.match(signature, /WebView ownedPrintView/, 'startPrint 要接收 ownedPrintView');

  const startPrint = sliceBetween(java, 'private void startPrint(PluginCall call, String jobName, PrintDocumentAdapter delegate, WebView ownedPrintView) {', 'PdfBytesAdapter extends PrintDocumentAdapter');
  const managerBlock = sliceBetween(startPrint, 'if (manager == null) {', 'return;');
  assert.match(managerBlock, /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'manager == null 分支要按实例回收');
  const finishBlock = sliceBetween(startPrint, 'public void onFinish() {', 'if (!settled.compareAndSet(false, true)) return;');
  assert.match(finishBlock, /main\.postDelayed\(\(\) -> \{[\s\S]*if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'onFinish 回调要按实例回收');
  const catchBlock = sliceBetween(startPrint, '} catch (Exception e) {', '无法打开系统打印');
  assert.match(catchBlock, /if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'catch 分支要按实例回收');

  // printHtmlInternal：onPageFinished 里把自己的 view 交给 startPrint，创建前无条件释放旧的一份
  const printHtml = sliceBetween(java, 'private void printHtmlInternal(PluginCall call) {', 'private void releasePrintWebView(WebView target) {');
  assert.match(printHtml, /startPrint\(call, jobName, view\.createPrintDocumentAdapter\(jobName\), view\);/, 'printHtml 要把当前 view 作为 ownedPrintView 传出');
  const releaseAt = printHtml.indexOf('releaseAnyPrintWebView();');
  const createAt = printHtml.indexOf('WebView printView = new WebView(activity);');
  assert.ok(releaseAt > 0 && releaseAt < createAt, '创建新 WebView 前要 releaseAnyPrintWebView()');

  // printPdfInternal：PDF 打印没有离屏 WebView，传 null
  const printPdf = sliceBetween(java, 'private void printPdfInternal(PluginCall call) {', '@PluginMethod\n    public void printHtml(');
  assert.match(printPdf, /startPrint\(call, jobName, new PdfBytesAdapter\(data, jobName\), null\)\);/, 'PDF 打印要给 startPrint 传 null');
});

test('v2.2.04 #8 Android handleOnDestroy 在主线程释放离屏打印 WebView', () => {
  const java = codeOnly(read(javaPath));

  const destroy = sliceBetween(java, 'protected void handleOnDestroy() {', '\n    }\n');
  // v2.2.07：主线程上直接同步释放（旧写法一律 main.post，收尾排到 Activity 销毁之后），别的线程才转主线程
  const syncAt = destroy.indexOf('if (Looper.myLooper() == Looper.getMainLooper()) releaseAnyPrintWebView();');
  const postAt = destroy.indexOf('else main.post(this::releaseAnyPrintWebView);');
  const superAt = destroy.indexOf('super.handleOnDestroy();');
  assert.ok(syncAt > 0, '主线程上要同步释放，不能再一律 main.post');
  assert.ok(postAt > syncAt, '不在主线程时才转主线程');
  assert.ok(superAt > postAt, '调完释放后要 super.handleOnDestroy()');
  const body = java.slice(java.lastIndexOf('@Override', java.indexOf('protected void handleOnDestroy() {')), java.indexOf('protected void handleOnDestroy() {') + 200);
  assert.match(body, /@Override/, 'handleOnDestroy 要覆盖 Capacitor Plugin 的同名钩子');
});
