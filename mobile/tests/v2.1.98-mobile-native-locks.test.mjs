// v2.1.98 移动端回归：15 项全仓审查清单里的移动端 / 原生部分（第 1、11、13–15 项）
//
//  1. iOS `printPdfInternal` 在主线程取出 base64 等参数，后台队列只做纯 Swift 解码/大小/%PDF- 校验，
//     `@MainActor` 的 `canPrint` 回到主线程；`guard let self` 失败时也 resolve 不悬空。
// 11. 双端打印净化把 `@import\s+` 改为 `@import(?:\s+|(?=['"]))`，覆盖 `@import"https://..."` 写法。
// 13. 移动端 `DocumentActions` 的打印与分享补同步 `printingRef` / `sharingRef`。
// 14. 移动端 `Login` 的 submit / 生物识别共用 `loginBusyRef`，设备恢复撤销用 `revokeBusyRef`。
// 15. 移动端客户列表启用/停用补 `togglingRef`，失败走 `toast(describeError(err, '操作失败'))`。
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
const javaPath = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';

// ================================================================ 1. iOS 打印线程安全

test('v2.1.98 #1 printPdfInternal 参数在主线程读，后台只做纯 Swift 解码与 %PDF- 校验，canPrint 回主线程', () => {
  const src = codeOnly(read(swiftPath));
  const body = sliceBetween(src, 'private func printPdfInternal(_ call: CAPPluginCall) {', '@objc func printHtml(_ call: CAPPluginCall)');
  const bg = body.indexOf('DispatchQueue.global(qos: .userInitiated).async');
  assert.ok(bg >= 0, '缺后台队列派发');
  const jobName = body.indexOf('let jobName = call.getString("jobName")');
  const base64 = body.indexOf('let base64 = call.getString("base64")');
  assert.ok(jobName >= 0 && jobName < bg, 'jobName 必须在主线程提前取好');
  assert.ok(base64 >= 0 && base64 < bg, 'base64 必须在主线程提前取好');
  assert.doesNotMatch(body, /self\.decodeFileDataOffMain\(call\)/, '后台队列不能再读 CAPPluginCall');
  const decode = body.indexOf('self.decodeBase64OffMain(base64)');
  assert.ok(decode > bg, '后台队列必须用纯 Swift 值解码');
  assert.match(body, /guard data\.count >= 5, data\.starts\(with: Data\("%PDF-"\.utf8\)\) else \{/, '后台队列要做 %PDF- 头校验');
  // canPrint 必须回到主线程闭包里
  const mainHop = body.indexOf('DispatchQueue.main.async { [weak self] in', decode);
  const canPrint = body.indexOf('guard UIPrintInteractionController.canPrint(data) else {');
  assert.ok(mainHop > decode, '缺回到主线程的派发');
  assert.ok(canPrint > mainHop, 'canPrint 必须在 DispatchQueue.main.async 闭包里调用');
  assert.match(body, /guard UIPrintInteractionController\.canPrint\(data\) else \{\s*call\.resolve\(\["ok": false, "error": "PDF 数据无效，无法打印"\]\)/, 'canPrint 失败要 resolve');
  const present = body.indexOf('self.presentPrint(call, jobName: jobName, ownedWebView: nil)');
  assert.ok(present > canPrint, 'presentPrint 在主线程 canPrint 之后调用');
  // 后台 guard let self 失败也要 resolve，不能悬空
  assert.match(body, /guard let self else \{\s*DispatchQueue\.main\.async \{ call\.resolve\(\["ok": false, "error": "打印失败，请重试"\]\) \}\s*return\s*\}/, '后台 self 释放时要 resolve');
  assert.match(body, /DispatchQueue\.main\.async \{ call\.resolve\(\["ok": false, "error": message\]\) \}/, '解码失败要回主线程 resolve');
  // 纯 Swift 解码辅助函数不碰 CAPPluginCall
  const helper = sliceBetween(src, 'private func decodeBase64OffMain(_ base64: String) -> Result<Data, String> {', 'static var appVersion');
  assert.doesNotMatch(helper, /CAPPluginCall|call\./, '纯 Swift 解码函数不能读 CAPPluginCall');
  assert.match(helper, /guard let data = Data\(base64Encoded: base64, options: \.ignoreUnknownCharacters\), !data\.isEmpty else \{/, '缺 Base64 解码');
  assert.match(helper, /guard data\.count <= Self\.maxFileBytes else \{\s*return \.failure\("文件过大（超过 64MB）"\)/, '缺大小上限');
});

// ================================================================ 11. @import 无空白引号写法

test('v2.1.98 #11 双端 @import 正则覆盖无空白引号写法', () => {
  const expected = String.raw`@import(?:\\s+|(?=['\"])`;
  const swift = read(swiftPath);
  const java = read(javaPath);
  assert.ok(swift.includes(expected), 'iOS 正则未更新');
  assert.ok(java.includes(expected), 'Android 正则未更新');
  // 用同一语义的规则验证攻击字符串
  const rule = /@import(?:\s+|(?=['"]))(?:url\s*\([^)]*\)|"[^"]*"|'[^']*'|[^;]*)\s*;?/gi;
  for (const input of [
    '<style>@import"https://evil.example/a.css"</style>',
    "<style>@import'https://evil.example/b.css'</style>",
    '<style>@import"https://evil.example/c.css";</style>',
    '<style>@import "https://evil.example/d.css"</style>',
  ]) {
    const cleaned = input.replace(rule, '');
    assert.ok(!/@import/i.test(cleaned) && !cleaned.includes('evil.example'), `未删净：${input} → ${cleaned}`);
  }
});

// ================================================================ 13. DocumentActions

test('v2.1.98 #13 DocumentActions 打印与分享补同步 printingRef / sharingRef', () => {
  const code = codeOnly(read('../app/src/components/DocumentActions.tsx'));
  assert.match(code, /const printingRef = useRef\(false\);/);
  assert.match(code, /const sharingRef = useRef\(false\);/);
  const print = sliceBetween(code, 'async function print()', 'async function share()');
  const printGuard = print.indexOf('if (!template || printingRef.current) return;');
  const printLock = print.indexOf('printingRef.current = true;');
  assert.ok(printGuard >= 0, 'print 入口要判 printingRef');
  assert.ok(printLock > printGuard, 'print 缺同步上锁');
  assert.match(print, /finally \{\s*printingRef\.current = false;\s*setPrinting\(false\);/s, 'print finally 必须复位');
  const share = sliceBetween(code, 'async function share()', 'const tabs:');
  const shareGuard = share.indexOf('if (sharingRef.current) return;');
  const shareLock = share.indexOf('sharingRef.current = true;');
  assert.ok(shareGuard >= 0, 'share 入口要判 sharingRef');
  assert.ok(shareLock > shareGuard, 'share 缺同步上锁');
  assert.match(share, /finally \{\s*sharingRef\.current = false;\s*setSharing\(false\);/s, 'share finally 必须复位');
});

// ================================================================ 14. Login

test('v2.1.98 #14 Login 的 submit 与生物识别共用 loginBusyRef，设备恢复撤销用 revokeBusyRef', () => {
  const code = codeOnly(read('../app/src/pages/Login.tsx'));
  assert.match(code, /const loginBusyRef = useRef\(false\);/);
  assert.match(code, /const revokeBusyRef = useRef\(false\);/);
  const bio = sliceBetween(code, 'async function useBiometricLogin()', 'async function submit(');
  assert.match(bio, /if \(loginBusyRef\.current \|\| !server \|\| !biometricStatus\?\.enabled\) return;/, 'useBiometricLogin 入口要判 loginBusyRef');
  assert.match(bio, /loginBusyRef\.current = true;/, 'useBiometricLogin 缺同步上锁');
  assert.match(bio, /finally \{\s*loginBusyRef\.current = false;\s*setLoading\(false\);/s, 'useBiometricLogin finally 必须复位');
  const submit = sliceBetween(code, 'async function submit(', 'async function revokeRecoverySession(');
  assert.match(submit, /if \(loginBusyRef\.current \|\| deviceRecovery\) return;/, 'submit 入口要判 loginBusyRef');
  const totpCheck = submit.indexOf('请输入 6 位双重验证动态口令');
  const submitLock = submit.indexOf('loginBusyRef.current = true;');
  assert.ok(totpCheck >= 0 && totpCheck < submitLock, '表单校验早退要放在上锁之前');
  assert.match(submit, /finally \{\s*loginBusyRef\.current = false;\s*setLoading\(false\);/s, 'submit finally 必须复位');
  const revoke = sliceBetween(code, 'async function revokeRecoverySession(', 'return (');
  assert.match(revoke, /if \(!deviceRecovery \|\| revokeBusyRef\.current\) return;/, 'revokeRecoverySession 入口要判 revokeBusyRef');
  assert.match(revoke, /revokeBusyRef\.current = true;/, 'revokeRecoverySession 缺同步上锁');
  assert.match(revoke, /finally \{\s*revokeBusyRef\.current = false;\s*setRecoveryActionId\(''\);/s, 'revokeRecoverySession finally 必须复位');
});

// ================================================================ 15. Parties 客户列表

test('v2.1.98 #15 客户列表启用/停用补 togglingRef，并在失败时 toast 原因', () => {
  const code = codeOnly(read('../app/src/pages/Parties.tsx'));
  const page = sliceBetween(code, 'export function CustomersPage()', 'export function CustomerDetailPage()');
  assert.match(page, /const \{ api, navigate, hideAmounts, can, toast \} = useApp\(\);/, 'CustomersPage 要解构 toast');
  assert.match(page, /const togglingRef = useRef\(false\);/, '缺 togglingRef');
  const toggle = sliceBetween(page, 'async function toggleCustomerEnabled(', 'return (');
  const guard = toggle.indexOf('if (togglingRef.current) return;');
  const lock = toggle.indexOf('togglingRef.current = true;');
  assert.ok(guard >= 0 && lock > guard, '入口要判锁并同步上锁');
  assert.match(toggle, /catch \(err\) \{\s*toast\(describeError\(err, '操作失败'\)\);/, '失败要 toast 原因');
  assert.match(toggle, /finally \{\s*togglingRef\.current = false;/s, 'finally 必须复位');
  assert.match(page, /void toggleCustomerEnabled\(target\);/, '启用/停用按钮要走新函数');
  assert.doesNotMatch(page, /\.then\(list\.reload\)\.catch\(\(\) => list\.reload\(\)\)/, '旧的静默 catch 要换掉');
});
