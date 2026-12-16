// v2.2.03 移动端回归：本批 9 项里的移动端与原生部分（第 1、2、7、8、9 项）
//
// 1. `erp-mobile-bridge.js`：新增 `internalImageSrc`（WeakMap）记录桥接自己写入的占位图 / blobUrl；
//    这些值再次进入 `processImage`（MutationObserver 由 src 属性变化触发）时直接放行，不清来源标记；
//    只有外部代码写入非 `/api/uploads` 地址或 URL 解析失败时才清 `dataset.jhMobileImageSource` 与内部记录。
// 2. `DocumentActions.tsx`：抽出 `clearStaleLoading()`，模板已切换时丢弃结果的同时同步摘掉 jobs[key]
//    和仍停在 loading 的预览（等帧 / 渲染或 PDF 阶段 / catch 三处统一调用）。
// 7. `JHNativePlugin.swift` `getBiometricLoginCredential`：校验失败进入 else 时，status == errSecSuccess
//    也清除本机凭据（失效/损坏的凭据）以及 errSecItemNotFound / errSecDecode。
// 8. `JHNativePlugin.swift` `shareFileInternal`：zipTransferQueue.async 块开头调用
//    `cleanupExpiredZipShareTransfers()`。
// 9. `JHNativePlugin.java`：新增主线程 `releasePrintWebView()`（stopLoading + destroy + 置空），
//    在创建新 printWebView 前、onFinish 回调、manager == null 与 catch 分支统一调用。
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

function swiftMethod(source, name) {
  const marker = new RegExp(`func ${name}\\(_ call: CAPPluginCall\\)`);
  const found = marker.exec(source);
  assert.ok(found, `找不到 Swift 方法 ${name}`);
  const start = found.index;
  const next = source.indexOf('@objc func', start + 10);
  return source.slice(start, next === -1 ? source.length : next);
}

// ================================================================ 1. 图片桥接内部写入

test('v2.2.03 #1 图片桥接：桥接自己写入的占位图 / blobUrl 不再清掉来源标记', () => {
  const bridge = codeOnly(read('../www/erp-mobile-bridge.js'));

  assert.match(bridge, /var internalImageSrc = new WeakMap\(\);/, '缺 internalImageSrc WeakMap');

  const setNative = sliceBetween(bridge, 'function setImageSrcNative(image, value) {', 'function processImage(image, value) {');
  const recordAt = setNative.indexOf('internalImageSrc.set(image, String(value || \'\'));');
  const writeAt = setNative.indexOf('imageSrcDescriptor.set.call(image, value)');
  assert.ok(recordAt >= 0, 'setImageSrcNative 写入前必须记录 internalImageSrc');
  assert.ok(writeAt > recordAt, 'internalImageSrc 必须在真正写 src 之前记录');

  const process = sliceBetween(bridge, 'function processImage(image, value) {', 'if (imageSrcDescriptor && imageSrcDescriptor.get');
  const guardAt = process.indexOf('if (internalImageSrc.get(image) === raw) return false;');
  const parseAt = process.indexOf('new URL(raw, window.location.href)');
  assert.ok(guardAt >= 0, 'processImage 入口缺 internalImageSrc 放行');
  assert.ok(parseAt > guardAt, '必须在解析 URL / 清理标记之前放行内部写入值');

  // URL 解析失败分支：清来源标记，同时清掉内部记录
  assert.match(
    process,
    /catch \(e\) \{ delete image\.dataset\.jhMobileImageSource; internalImageSrc\.delete\(image\); return false; \}/,
    'URL 解析失败分支要同时清 dataset 标记与 internalImageSrc',
  );
  const nonUploads = sliceBetween(process, 'if (target.origin !== window.location.origin', 'if (image.dataset.jhMobileImageSource === target.href)');
  assert.match(
    nonUploads,
    /delete image\.dataset\.jhMobileImageSource;\s*internalImageSrc\.delete\(image\);\s*return false;/,
    '非 uploads 分支要同时清 dataset 标记与 internalImageSrc',
  );
});

// ================================================================ 2. DocumentActions 清理陈旧 loading

test('v2.2.03 #2 DocumentActions：模板切换丢弃结果时统一 clearStaleLoading 清理 jobs 与 loading 预览', () => {
  const code = codeOnly(read('../app/src/components/DocumentActions.tsx'));
  const generate = sliceBetween(code, 'const generate = useCallback(', 'useEffect(() => {\n    if (!open || !template');

  const helper = sliceBetween(generate, 'const clearStaleLoading = () => {', 'const job = (async () => {');
  assert.match(helper, /delete jobs\.current\[key\];/, 'clearStaleLoading 必须摘掉 jobs[key]');
  assert.match(helper, /if \(!prev\[key\] \|\| prev\[key\]\.status !== 'loading'\) return prev;/, '只移除仍处于 loading 的对应 key');
  assert.match(helper, /const next = \{ \.\.\.prev \};\s*delete next\[key\];\s*return next;/, '要从 previews 中移除 loading 条目');

  // write()：模板不一致 → clearStaleLoading；单据代次不一致 → 仍只丢弃
  const write = sliceBetween(generate, 'const write = (next: PreviewState) => {', '};');
  assert.match(write, /if \(activeTemplateIdRef\.current !== target\.id\) \{\s*clearStaleLoading\(\);\s*return;\s*\}/, 'write 丢模板结果时必须调 clearStaleLoading');
  assert.match(write, /if \(gen !== contextGen\.current\) return;/, 'write 仍要按单据代次丢弃');

  // waitForRender 之后
  const waitAt = generate.indexOf('await waitForRender();');
  const refAt = generate.indexOf('const element = shareRef.current;');
  assert.ok(waitAt > 0 && refAt > waitAt, '找不到 waitForRender / shareRef 位置');
  assert.match(
    generate.slice(waitAt, refAt),
    /if \(activeTemplateIdRef\.current !== target\.id\) \{\s*clearStaleLoading\(\);\s*return;\s*\}/,
    '等帧后发现换模板也要走 clearStaleLoading（旧写法只 delete jobs，loading 预览残留）',
  );

  // catch 分支（渲染 / PDF 阶段抛错且模板已换）
  const catchAt = generate.lastIndexOf('} catch (error) {');
  assert.ok(catchAt > refAt, '找不到 generate 外层 catch');
  const catchBlock = generate.slice(catchAt, generate.indexOf('})();', catchAt));
  assert.match(
    catchBlock,
    /if \(activeTemplateIdRef\.current !== target\.id\) \{\s*clearStaleLoading\(\);\s*return;\s*\}/,
    '渲染/PDF 阶段模板已换时 catch 也要 clearStaleLoading',
  );

  // 三处调用（write / 等帧后 / catch）
  assert.equal(count(generate, /clearStaleLoading\(\);/g), 3, 'generate 内应有 3 处 clearStaleLoading() 调用');
});

// ================================================================ 7. iOS 生物识别凭据校验失败清理

test('v2.2.03 #7 iOS getBiometricLoginCredential：校验失败时 errSecSuccess 也清本机凭据', () => {
  const swift = codeOnly(read(swiftPath));
  const body = swiftMethod(swift, 'getBiometricLoginCredential');
  assert.match(
    body,
    /if status == errSecSuccess \|\| status == errSecItemNotFound \|\| status == errSecDecode \{\s*_ = Self\.clearBiometricLoginCredential\(\)\s*\}/,
    '校验失败的 else 分支要把 status == errSecSuccess（字段缺失/服务器不一致/解码失败）也纳入清理',
  );
});

// ================================================================ 8. iOS shareFile 清理过期 ZIP 会话

test('v2.2.03 #8 iOS shareFileInternal：zipTransferQueue 块开头调用 cleanupExpiredZipShareTransfers', () => {
  const swift = read(swiftPath);
  const start = swift.indexOf('private func shareFileInternal(_ call: CAPPluginCall) {');
  assert.ok(start > 0, '找不到 shareFileInternal');
  const body = swift.slice(start, swift.indexOf('@objc func beginShareZipTransfer', start));
  const queueAt = body.indexOf('zipTransferQueue.async { [weak self] in');
  const selfAt = body.indexOf('guard let self else', queueAt);
  const cleanupAt = body.indexOf('self.cleanupExpiredZipShareTransfers()', queueAt);
  const decodeAt = body.indexOf('guard let data = self.decodeFile(call) else { return }', queueAt);
  assert.ok(queueAt > 0, '必须在分享队列里执行');
  assert.ok(selfAt > queueAt, '先解包 self');
  assert.ok(cleanupAt > selfAt, 'zipTransferQueue.async 块开头（guard let self 之后）要调用 cleanupExpiredZipShareTransfers');
  assert.ok(decodeAt > cleanupAt, '清理过期 ZIP 会话要在解码/写盘之前');
});

// ================================================================ 9. Android 离屏打印 WebView 回收

test('v2.2.03 #9 Android 离屏打印 WebView 回收（v2.2.04 改为按实例校验，v2.2.05 拆出无条件释放）', () => {
  const java = codeOnly(read(javaPath));
  const helper = sliceBetween(java, 'private void releasePrintWebView(WebView target) {', '\n    }\n');
  assert.match(helper, /if \(target == null \|\| printWebView != target\) return;/, '空目标 / 实例不同都要直接返回（v2.2.05）');
  assert.match(helper, /WebView view = printWebView;/, '先取出 printWebView');
  assert.match(helper, /printWebView = null;/, '置空引用');
  assert.match(helper, /if \(view == null\) return;/, '空引用直接返回');
  const stopAt = helper.indexOf('view.stopLoading();');
  const destroyAt = helper.indexOf('view.destroy();');
  assert.ok(stopAt >= 0 && destroyAt > stopAt, '先 stopLoading() 再 destroy()');

  const printHtml = sliceBetween(java, 'private void printHtmlInternal(PluginCall call) {', '\n    }\n');
  const releaseAt = printHtml.indexOf('releaseAnyPrintWebView();');
  const createAt = printHtml.indexOf('WebView printView = new WebView(activity);');
  assert.ok(releaseAt > 0 && releaseAt < createAt, '创建新 printWebView 前要先 releaseAnyPrintWebView()');

  const startPrint = sliceBetween(java, 'private void startPrint(PluginCall call, String jobName, PrintDocumentAdapter delegate, WebView ownedPrintView) {', 'PdfBytesAdapter extends PrintDocumentAdapter');
  const managerBlock = sliceBetween(startPrint, 'if (manager == null) {', 'return;');
  assert.match(managerBlock, /releasePrintWebView\(ownedPrintView\);/, 'manager == null 错误分支要按实例回收');
  const finishBlock = sliceBetween(startPrint, 'public void onFinish() {', 'if (!settled.compareAndSet(false, true)) return;');
  assert.match(finishBlock, /main\.postDelayed\(\(\) -> \{[\s\S]*if \(ownedPrintView != null\) releasePrintWebView\(ownedPrintView\);/, 'onFinish 的 main.postDelayed 回调要按实例回收');
  assert.doesNotMatch(finishBlock, /printWebView = null;/, 'onFinish 不再裸置 null（统一走 helper）');
  const catchBlock = sliceBetween(startPrint, '} catch (Exception e) {', '无法打开系统打印');
  assert.match(catchBlock, /releasePrintWebView\(ownedPrintView\);/, 'catch 错误分支要按实例回收');
  // 打印路径不再有无参调用（无参调用会误杀别的打印任务的 WebView）
  assert.doesNotMatch(java, /releasePrintWebView\(\);/, '不允许再出现无参 releasePrintWebView()');
});
