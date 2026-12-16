// v2.1.93 最后 11 项低危（移动端部分）：#6 图片失败标记清理、#10 Android ZIP 会话回收与并发上限、#11 iOS 明文 HTTP 策略
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

const javaPath = '../android/app/src/main/java/com/jherp/mobile/';
const swiftPath = '../ios/App/App/JHNativePlugin.swift';

function javaMethod(source, name) {
  const start = source.indexOf(`void ${name}(PluginCall call)`);
  assert.ok(start >= 0, `找不到 Java 方法 ${name}`);
  const next = source.indexOf('@PluginMethod', start);
  return source.slice(start, next === -1 ? source.length : next);
}

function swiftMethod(source, name) {
  const marker = new RegExp(`func ${name}\\(_ call: CAPPluginCall\\)`);
  const found = marker.exec(source);
  assert.ok(found, `找不到 Swift 方法 ${name}`);
  const start = found.index;
  const next = source.indexOf('@objc func', start + 10);
  return source.slice(start, next === -1 ? source.length : next);
}

// ================================================================ 6. 移动端图片失败后可重试

test('v2.1.93-低危 #6 移动端桥接：图片加载失败后清掉 dataset 标记，同一个 img 可重试', () => {
  const bridge = codeOnly(read('../www/erp-mobile-bridge.js'));
  const deleteAt = bridge.indexOf('if (imageBlobCache.get(key) === blobPromise) imageBlobCache.delete(key);');
  assert.ok(deleteAt > 0, '失败时仍会摘掉缓存项');
  const catchBlock = bridge.slice(deleteAt, deleteAt + 500);
  assert.match(catchBlock, /image\.removeAttribute\('src'\);\s*delete image\.dataset\.jhMobileImageSource;/, '失败后清除来源标记');
  assert.ok(catchBlock.indexOf("image.removeAttribute('src')") < catchBlock.indexOf('delete image.dataset.jhMobileImageSource'), '先移除 src 再清标记');
});

// ================================================================ 10. Android ZIP 分享会话

test('v2.1.93-低危 #10 Android：ZIP 分享按空闲超时回收内存会话，并限制并发会话最多 2 个', () => {
  const java = codeOnly(read(javaPath + 'JHNativePlugin.java'));
  assert.match(java, /private static final int MAX_CONCURRENT_ZIP_TRANSFERS = 2;/);
  assert.match(java, /private static final long ZIP_SHARE_IDLE_TIMEOUT_MS = 5 \* 60 \* 1000L;/);

  const begin = javaMethod(java, 'beginShareZipTransferInternal');
  const methodStart = java.indexOf('private void beginShareZipTransferInternal(');
  const body = java.slice(methodStart, java.indexOf('@PluginMethod', methodStart));
  assert.match(body, /cleanupOldShares\(\);/);
  assert.match(body, /if \(zipShareTransfers\.size\(\) >= MAX_CONCURRENT_ZIP_TRANSFERS\) \{\s*resolveError\(call, "同时进行的分享会话过多（最多 " \+ MAX_CONCURRENT_ZIP_TRANSFERS \+ " 个），请完成或取消后重试"\);\s*return;\s*\}/);
  assert.ok(body.indexOf('cleanupOldShares();') < body.indexOf('zipShareTransfers.size() >= MAX_CONCURRENT_ZIP_TRANSFERS'), '先回收过期会话再判上限');
  assert.ok(body.indexOf('zipShareTransfers.size() >= MAX_CONCURRENT_ZIP_TRANSFERS') < body.indexOf('String transferId = UUID.randomUUID()'), '上限检查在创建临时目录前');
  assert.ok(begin.length > 0);

  const cleanupStart = java.indexOf('private void cleanupOldShares() {');
  const cleanup = java.slice(cleanupStart, java.indexOf('// ------------------------------------------------------------------ 打印', cleanupStart));
  assert.match(cleanup, /long idleCutoff = now - ZIP_SHARE_IDLE_TIMEOUT_MS;/);
  assert.match(cleanup, /for \(ZipShareTransfer session : new ArrayList<>\(zipShareTransfers\.values\(\)\)\) \{\s*if \(session\.lastActivityAt < idleCutoff\) \{\s*removeZipShareTransfer\(session\.transferId\);/);
  assert.match(cleanup, /Set<String> active = new HashSet<>\(\);/);
  assert.match(cleanup, /if \(active\.contains\(dir\.getAbsolutePath\(\)\)\) continue;/);
});

// ================================================================ 11. iOS 明文 HTTP 策略

test('v2.1.93-低危 #11 iOS：ServerStore 补齐局域网/公网明文策略，saveServerUrl 与 testServer 前置拦截', () => {
  const store = codeOnly(read('../ios/App/App/ServerStore.swift'));
  assert.match(store, /static func isLocalNetworkHost\(_ hostname: String\) -> Bool \{/);
  assert.match(store, /if host == "localhost" \|\| host\.hasSuffix\("\.local"\) \{ return true \}/);
  assert.match(store, /if !host\.contains\("\."\) && !host\.contains\(":"\) \{/);
  // v2.1.94：无点主机名分支不再无条件放行，纯十进制 / 0x 十六进制主机名（IPv4 的另一种写法）被排除
  assert.match(store, /return !isNumericIPv4Host\(host\)/);
  assert.match(store, /private static func isNumericIPv4Host\(_ host: String\) -> Bool \{/);
  assert.match(store, /a == 10 \|\| a == 127 \|\| \(a == 172 && b >= 16 && b <= 31\) \|\| \(a == 192 && b == 168\)/);
  assert.match(store, /a == 100 && b >= 64 && b <= 127/);
  assert.match(store, /a == 169 && b == 254/);
  // v2.1.94：IPv6 ULA/链路本地收紧为完整 4 位首组加冒号（详见 v2.1.94-b2-mobile-native.test.mjs #15）
  assert.match(store, /host\.range\(of: "\^f\[cd\]\[0-9a-f\]\{2\}:", options: \.regularExpression\) != nil/);
  assert.match(store, /host\.range\(of: "\^fe\[89ab\]\[0-9a-f\]:", options: \.regularExpression\) != nil/);
  assert.match(store, /host == "::1"/);
  assert.match(store, /static func cleartextPolicyError\(_ url: URL\) -> String\? \{/);
  assert.match(store, /guard url\.scheme\?\.lowercased\(\) == "http" else \{ return nil \}/);
  assert.match(store, /if isLocalNetworkHost\(host\) \{ return nil \}/);
  assert.match(store, /公网地址请使用 https:\/\//);

  const plugin = codeOnly(read(swiftPath));
  for (const name of ['saveServerUrl', 'testServer']) {
    const body = swiftMethod(plugin, name);
    const policyAt = body.indexOf('ServerStore.cleartextPolicyError(');
    const localAt = body.indexOf('requireLocalPage(call)');
    assert.ok(policyAt > 0, `${name} 必须调用 cleartextPolicyError`);
    assert.ok(localAt > policyAt, `${name} 的策略拦截必须前置在 requireLocalPage 之前`);
    assert.match(body.slice(policyAt - 200, policyAt + 200), /let policyError = ServerStore\.cleartextPolicyError\(/);
  }
  const save = swiftMethod(plugin, 'saveServerUrl');
  assert.match(save, /call\.resolve\(\["ok": false, "error": policyError\]\)/, 'saveServerUrl 返回明确错误');
  const testServer = swiftMethod(plugin, 'testServer');
  assert.match(testServer, /call\.resolve\(\["ok": false, "error": policyError\]\)/, 'testServer 返回明确错误');
});
