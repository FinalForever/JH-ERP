// v2.1.97 移动端回归：19 项全仓审查清单里的移动端 / 原生部分（第 13、17–19 项）
//
// 13. iOS `printPdfInternal` 的 base64 解码派发到后台队列，解码通过后才回主线程调起打印面板。
// 17. `ImageUploader` 用异步 ref 累计在途上传数，剩余额度把在途张数算进去，计数改成增量更新。
// 18. `ShopEditPage.save()` 补同步 `savingRef`。
// 19. `SalesDetailPage` 的开票标记与作废共用同步 `actionBusyRef`。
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
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const swiftPath = '../ios/App/App/JHNativePlugin.swift';

// ================================================================ 13. iOS 打印解码移出主线程

test('v2.1.97 #13 printPdfInternal 把 PDF 解码放到后台队列，回主线程才调起打印面板（v2.1.98：参数在主线程取出，canPrint 回主线程）', () => {
  const src = codeOnly(read(swiftPath));
  const body = sliceBetween(src, 'private func printPdfInternal(_ call: CAPPluginCall) {', '@objc func printHtml(_ call: CAPPluginCall)');
  // 解码在后台队列里做
  const bg = body.indexOf('DispatchQueue.global(qos: .userInitiated).async');
  const decode = body.indexOf('self.decodeBase64OffMain(base64)');
  assert.ok(bg >= 0, '缺后台队列派发');
  assert.ok(decode > bg, '解码必须在后台队列闭包里执行');
  // v2.1.98：CAPPluginCall 的参数（jobName / base64）必须在主线程提前取出，后台只拿纯 Swift 值
  const jobName = body.indexOf('let jobName = call.getString("jobName")');
  const base64 = body.indexOf('let base64 = call.getString("base64")');
  assert.ok(jobName >= 0 && jobName < bg, 'jobName 要在进后台队列前取好');
  assert.ok(base64 >= 0 && base64 < bg, 'base64 要在进后台队列前取好');
  assert.doesNotMatch(body, /self\.decodeFileDataOffMain\(call\)/, '后台队列不能再读 CAPPluginCall');
  // 后台队列做 %PDF- 头校验
  assert.match(body, /data\.count >= 5, data\.starts\(with: Data\("%PDF-"\.utf8\)\)/, '后台队列要做 %PDF- 头校验');
  // 解码与 canPrint 都不再直接发生在进入函数时的主线程上
  assert.doesNotMatch(body, /guard let data = decodeFile\(call\) else \{ return \}/, '旧的同步解码必须换掉');
  // v2.1.98：canPrint 标注 @MainActor，必须放进 DispatchQueue.main.async 闭包内
  const mainHop = body.indexOf('DispatchQueue.main.async { [weak self] in', decode);
  const canPrint = body.indexOf('guard UIPrintInteractionController.canPrint(data) else {');
  assert.ok(mainHop > decode, '缺回到主线程的派发');
  assert.ok(canPrint > mainHop, 'canPrint 必须在主线程闭包里调用');
  // 真正调起 UIPrintInteractionController 才回主线程
  const present = body.indexOf('self.presentPrint(call, jobName: jobName, ownedWebView: nil)');
  assert.ok(present > canPrint, 'presentPrint 必须在 canPrint 之后的主线程闭包里调用');
  // canPrint 失败也在主线程 resolve
  assert.match(body, /guard UIPrintInteractionController\.canPrint\(data\) else \{\s*call\.resolve\(\["ok": false, "error": "PDF 数据无效，无法打印"\]\)/, 'canPrint 失败要回主线程 resolve');
  // 解码失败也要在主线程 resolve
  assert.match(body, /case \.failure\(let message\):\s*DispatchQueue\.main\.async \{ call\.resolve\(\["ok": false, "error": message\]\) \}/, '解码失败要回主线程 resolve');
  // guard let self 失败时不悬空
  assert.match(body, /guard let self else \{\s*DispatchQueue\.main\.async \{ call\.resolve\(\["ok": false, "error": "打印失败，请重试"\]\) \}\s*return\s*\}/, '后台 self 释放时也要 resolve');
});

test('v2.1.97 #13 新增不回调的解码函数，decodeFile 仍按原语义在失败时 resolve', () => {
  const src = codeOnly(read(swiftPath));
  const helper = sliceBetween(src, 'private func decodeFileDataOffMain(_ call: CAPPluginCall) -> Result<Data, String> {', 'static var appVersion');
  assert.match(helper, /guard let base64 = call\.getString\("base64"\)/, '缺 base64 读取');
  assert.match(helper, /return \.failure\("文件内容为空或格式错误"\)/, '空内容要返回 failure 而不是 resolve');
  assert.match(helper, /guard data\.count <= Self\.maxFileBytes else \{\s*return \.failure\("文件过大（超过 64MB）"\)/, '大小上限要返回 failure');
  assert.match(helper, /return \.success\(data\)/, '成功要返回 success');
  // 旧的 decodeFile 委派给新函数并保留 resolve 语义（其他调用方行为不变）
  const legacy = sliceBetween(src, 'private func decodeFile(_ call: CAPPluginCall) -> Data? {', 'private func decodeFileDataOffMain(_ call: CAPPluginCall) -> Result<Data, String> {');
  assert.match(legacy, /switch decodeFileDataOffMain\(call\) \{/, 'decodeFile 应复用新函数');
  assert.match(legacy, /case \.failure\(let message\):\s*call\.resolve\(\["ok": false, "error": message\]\)/, 'decodeFile 仍要在失败时 resolve');
});

// ================================================================ 17. ImageUploader 在途计数

test('v2.1.97 #17 ImageUploader 剩余额度扣掉在途上传数，计数改增量累加', () => {
  const code = codeOnly(read('../app/src/components/ImageUploader.tsx'));
  assert.match(code, /const uploadingRef = useRef\(0\);/, '缺 uploadingRef');
  const body = sliceBetween(code, 'async function handleFiles(', 'return (');
  // 额度 = max - 已有 - 在途
  assert.match(body, /const remain = Math\.max\(0, max - urlsRef\.current\.length - uploadingRef\.current\);/, '剩余额度没扣在途张数');
  assert.match(body, /const files = Array\.from\(list \|\| \[\]\)\.slice\(0, remain\);/, '应按 remain 截断');
  // 计数同步累加/递减
  assert.match(body, /uploadingRef\.current \+= files\.length;/, '缺在途数累加');
  assert.match(body, /setUploading\(\(count\) => count \+ files\.length\);/, '计数必须增量累加（旧代码直接赋值会冲掉上一批）');
  assert.match(body, /uploadingRef\.current = Math\.max\(0, uploadingRef\.current - 1\);/, '缺在途数递减');
  assert.match(body, /setUploading\(\(count\) => Math\.max\(0, count - 1\)\);/, '缺计数递减');
  // 旧的直接赋值不再出现
  assert.doesNotMatch(body, /setUploading\(files\.length\)/, '旧的整体赋值要换掉');
});

// ================================================================ 18. 店铺信息保存

test('v2.1.97 #18 ShopEditPage.save() 补同步 savingRef', () => {
  const code = codeOnly(read('../app/src/pages/ShopEdit.tsx'));
  assert.match(code, /const savingRef = useRef\(false\);/, '缺 savingRef');
  const body = sliceBetween(code, 'async function save()', 'return (');
  const guard = body.indexOf('if (savingRef.current) return;');
  assert.ok(guard >= 0, '缺入口判定');
  assert.ok(body.indexOf('savingRef.current = true;') > guard, '缺上锁');
  assert.doesNotMatch(body, /if \(saving\) return;/, '旧的 state 判定要换掉');
  assert.match(body, /finally \{\s*savingRef\.current = false;/, '缺 finally 复位');
  // 早退分支（未填名称 / 无改动）在上锁之前，不会把锁留在 true
  assert.ok(body.indexOf("if (!form.shopName.trim())") < body.indexOf('savingRef.current = true;'), '校验必须在上锁之前');
  assert.ok(body.indexOf('if (!dirty)') < body.indexOf('savingRef.current = true;'), '无改动早退必须在上锁之前');
});

// ================================================================ 19. 单据详情动作

test('v2.1.97 #19 SalesDetailPage 的开票标记与作废共用同步 actionBusyRef', () => {
  const code = codeOnly(read('../app/src/pages/SalesDetail.tsx'));
  assert.match(code, /const actionBusyRef = useRef\(false\);/, '缺 actionBusyRef');
  for (const [fn, end] of [
    ['async function toggleInvoice()', 'async function voidOrder()'],
    ['async function voidOrder()', 'if (error) return'],
  ]) {
    const body = sliceBetween(code, fn, end);
    assert.match(body, /if \(actionBusyRef\.current\) return;\s*actionBusyRef\.current = true;/, `${fn} 缺同步闩`);
    assert.doesNotMatch(body, /if \(!order \|\| actionLoading\) return;/, `${fn} 旧的 state 判定要换掉`);
    assert.match(body, /finally \{\s*actionBusyRef\.current = false;/, `${fn} 缺 finally 复位`);
  }
});
