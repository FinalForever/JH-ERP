// v2.1.94 移动端与原生回归：31 项清单第一批里的移动端/原声部分（第 1、2、11、15、16 项）
//
//   1. 八进制前导零 IPv4 绕过（Android 正则 + iOS guard）
//   2. 商品编辑页编辑已有商品必须同时有 products.edit 与 products.view
//  11. iOS 打印内容规则表 Fail-Closed、导航代理 data: 收到 data:image/、双端净化补 object/data/srcset/@import；
//  15. IPv6 ULA/链路本地收紧为完整 4 位首组加冒号
//  16. presentPrint 完成即释放离屏 WebView；shareFile 的 Base64 解码与写盘进分享队列并在失败时清目录
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
const javaDir = '../android/app/src/main/java/com/jherp/mobile/';
const swiftDir = '../ios/App/App/';

/** 从 Java 源码里取出 Pattern.compile("...") 的正则字面量并还原成 JS 正则 */
function javaPattern(source, name) {
  const literal = new RegExp(`Pattern ${name} = Pattern\\.compile\\("((?:[^"\\\\]|\\\\.)*)"\\)`).exec(source);
  assert.ok(literal, `找不到 ${name}`);
  return new RegExp(literal[1].replace(/\\\\/g, '\\'));
}

// ================================================================ 1. 前导零 IPv4

test('v2.1.94-b2 #1 八进制前导零 IPv4 不再被当成局域网地址（Android 正则）', () => {
  const java = codeOnly(read(javaDir + 'ServerStore.java'));
  const ipv4 = javaPattern(java, 'IPV4');
  // 正常私网
  for (const ok of ['192.168.1.1', '10.0.0.1', '172.16.0.1', '100.64.0.1', '169.254.1.1', '0.0.0.0']) {
    assert.equal(ipv4.test(ok), true, ok);
  }
  // 前导零：系统解析器按八进制读成别的地址，不能当成同一台内网机器
  for (const bad of ['0192.168.1.1', '010.0.0.1', '0177.0.0.1', '192.168.01.1', '192.168.1.001']) {
    assert.equal(ipv4.test(bad), false, bad);
  }
  // 超 255 的段由后续 parseInt + > 255 判定拦下（正则本身只收 0–999，与 Android 一致）
  assert.match(java, /for \(int i = 1; i <= 4; i\+\+\) if \(Integer\.parseInt\(m\.group\(i\)\) > 255\) return false;/);
});

test('v2.1.94-b2 #1 iOS 侧拒绝带前导零的 IPv4 段', () => {
  const swift = codeOnly(read(swiftDir + 'ServerStore.swift'));
  assert.match(
    swift,
    /guard part\.count >= 1, part\.count <= 3,\s*\n\s*!\(part\.count > 1 && part\.hasPrefix\("0"\)\),/,
    '带前导零的段直接判否',
  );
  // 与 Android 同一口径：先看前导零，再看全数字与范围
  const guardAt = swift.indexOf('!(part.count > 1 && part.hasPrefix("0"))');
  const digitsAt = swift.indexOf('part.allSatisfy({ $0 >= "0" && $0 <= "9" })', guardAt);
  assert.ok(guardAt > 0 && digitsAt > guardAt, '前导零判定在数字判定之前');
});

// ================================================================ 15. IPv6 前缀

test('v2.1.94-b2 #15 IPv6 ULA/链路本地按完整 4 位首组加冒号判定', () => {
  const java = codeOnly(read(javaDir + 'ServerStore.java'));
  const ula = javaPattern(java, 'IPV6_ULA');
  const linkLocal = javaPattern(java, 'IPV6_LINK_LOCAL');
  for (const ok of ['fd00::1', 'fc12:3456::1', 'fdff::']) assert.equal(ula.test(ok), true, ok);
  for (const bad of ['fdc::1', 'fd::1', 'fdd0::1'.slice(0, 4) + 'x', 'fe80::1', '::1']) assert.equal(ula.test(bad), false, bad);
  for (const ok of ['fe80::1', 'fe90::1', 'fea0::1', 'febf:ffff::1']) assert.equal(linkLocal.test(ok), true, ok);
  for (const bad of ['fe8::1', 'fec0::1', 'fee0::1', 'fd00::1']) assert.equal(linkLocal.test(bad), false, bad);
  // 两段加起来覆盖原来的 startsWith 语义，并多出 fe90::/fea0::/feb0::
  assert.match(java, /IPV6_ULA\.matcher\(host\)\.find\(\) \|\| IPV6_LINK_LOCAL\.matcher\(host\)\.find\(\) \|\| host\.equals\("::1"\)/);
  assert.doesNotMatch(java, /host\.startsWith\("fd"\)/, '旧的宽松前缀已移除');

  const swift = codeOnly(read(swiftDir + 'ServerStore.swift'));
  assert.match(swift, /host\.range\(of: "\^f\[cd\]\[0-9a-f\]\{2\}:", options: \.regularExpression\) != nil/);
  assert.match(swift, /host\.range\(of: "\^fe\[89ab\]\[0-9a-f\]:", options: \.regularExpression\) != nil/);
  assert.doesNotMatch(swift, /host\.hasPrefix\("fd"\)/, '旧的宽松前缀已移除');
});

test('v2.1.94-b2 #1/#15 设置页的 server-url.js 与原生端同口径', async () => {
  const req = createRequire(import.meta.url);
  const js = req('../www/server-url.js');
  assert.equal(js.isLocalNetworkHost('192.168.1.88'), true);
  assert.equal(js.isLocalNetworkHost('erp.example.com'), false);
  assert.equal(js.isLocalNetworkHost('0192.168.1.1'), false, '前导零按八进制在系统里是别的地址');
  assert.equal(js.isLocalNetworkHost('010.0.0.1'), false);
  assert.equal(js.isLocalNetworkHost('2130706433'), false, '纯整数是 IPv4 的另一种写法');
  assert.equal(js.isLocalNetworkHost('0x7f000001'), false);
  assert.equal(js.isLocalNetworkHost('nas'), false, 'v2.2.55：单标签无点主机名不再豁免');
  assert.equal(js.isLocalNetworkHost('100.64.0.1'), false, 'v2.2.55：CGNAT 100.64.0.0/10 不再豁免');
  assert.equal(js.isLocalNetworkHost('fd00::1'), true);
  assert.equal(js.isLocalNetworkHost('fe90::1'), true, 'fe90:: 同属链路本地 fe80::/10');
  assert.equal(js.isLocalNetworkHost('fdc::1'), false, '首组不是 4 位十六进制');
});

// ================================================================ 2. 商品编辑页

test('v2.1.94-b2 #2 编辑商品同时要求 products.edit 与 products.view，加载完成前不渲染表单', () => {
  const src = codeOnly(read('../app/src/pages/ProductEditor.tsx'));
  assert.match(src, /if \(id \? \(!can\('products\.edit'\) \|\| !canViewProducts\) : !can\('products\.create'\)\) \{/);
  assert.match(src, /\n  if \(!loaded\) return /, '详情没加载完一律 Loading');
  assert.doesNotMatch(src, /if \(!loaded && canViewProducts\)/, '旧写法会让编辑页越过 Loading 渲染空表单');
  // 详情请求仍然按权限短路
  assert.match(src, /if \(!id \|\| !canViewProducts\) return;/);
});

// ================================================================ 11. 打印净化与 Fail-Closed

/** 扫描源码里的字符串字面量（Java / Swift 的转义规则在这里只有 \\ 与 \"） */
function stringLiterals(source) {
  const code = source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  const out = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] !== '"') continue;
    let j = i + 1;
    let raw = '';
    while (j < code.length) {
      const ch = code[j];
      if (ch === '\\') { raw += ch + (code[j + 1] ?? ''); j += 2; continue; }
      if (ch === '"') break;
      raw += ch;
      j += 1;
    }
    out.push({ raw, end: j });
    i = j;
  }
  return out;
}
function unescapeLiteral(raw) {
  const backslash = String.fromCharCode(92);
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === backslash && i + 1 < raw.length) { out += raw[i + 1]; i += 1; continue; }
    out += raw[i];
  }
  return out;
}
function javaRules(source) {
  const start = source.indexOf('private static String sanitizePrintHtmlPass(String html)');
  assert.ok(start >= 0, '找不到 Java 清理函数');
  const body = source.slice(start, source.indexOf('\n    }', source.indexOf('return cleaned;', start)));
  const rules = [];
  for (const line of body.split('\n')) {
    if (!line.includes('.replaceAll(')) continue;
    const literals = stringLiterals(line);
    assert.ok(literals.length >= 2, `replaceAll 参数缺失：${line}`);
    rules.push([unescapeLiteral(literals[0].raw), unescapeLiteral(literals[1].raw)]);
  }
  return rules;
}
function swiftPatterns(source) {
  const start = source.indexOf('private static func sanitizePrintHtmlPass(_ html: String) -> String {');
  assert.ok(start >= 0, '找不到 Swift 清理函数');
  const body = source.slice(start, source.indexOf('\n    }', source.indexOf('return cleaned', start)));
  return stringLiterals(body).map(({ raw }) => unescapeLiteral(raw)).filter((value) => value.startsWith('(?'));
}
function applyRules(input, rules) {
  let out = input;
  for (const [pattern, replacement] of rules) {
    const inline = /^\(\?([is]+)\)/.exec(pattern);
    const source = inline ? pattern.slice(inline[0].length) : pattern;
    const flags = inline ? `${inline[1]}g` : 'g';
    out = out.replace(new RegExp(source, flags), replacement);
  }
  return out;
}
function sanitizeLikeNative(input, rules) {
  // 与原生一致：每轮先还原 CSS 十六进制转义，再跑规则
  let cleaned = unescapeCssEscapes(input);
  for (let pass = 0; pass < 6; pass += 1) {
    const before = cleaned;
    cleaned = applyRules(cleaned, rules);
    if (cleaned === before) break;
  }
  return cleaned;
}

/** 与 Java/Swift 的 unescapeCssEscapes 等价：`\75` → `u`，可跟一个空白终止符 */
function unescapeCssEscapes(value) {
  if (!value.includes('\\')) return value;
  let out = '';
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch !== '\\' || i + 1 >= value.length) { out += ch; i += 1; continue; }
    let j = i + 1;
    let digits = 0;
    let code = 0;
    while (j < value.length && digits < 6 && /[0-9a-fA-F]/.test(value[j])) {
      code = code * 16 + parseInt(value[j], 16);
      j += 1;
      digits += 1;
    }
    if (digits === 0) { out += ch; i += 1; continue; }
    if (j < value.length && /\s/.test(value[j])) j += 1;
    if (code > 0 && code <= 0x10ffff) out += String.fromCodePoint(code);
    i = j;
  }
  return out;
}

test('v2.1.94-b2 #11 双端净化规则条数一致，并补上 object/data/srcset/@import 无分号', () => {
  const java = read(javaDir + 'JHNativePlugin.java');
  const swift = read(swiftDir + 'JHNativePlugin.swift');
  const rules = javaRules(java);
  assert.equal(swiftPatterns(swift).length, rules.length, '两端清理步骤数一致');
  for (const branch of ['<object', 'srcset', 'image-set', '@import']) {
    assert.ok(java.includes(branch), `Java 缺少 ${branch}`);
    assert.ok(swift.includes(branch), `Swift 缺少 ${branch}`);
  }
  // 自闭合/未闭合的 object 也要删
  assert.ok(rules.some(([pattern]) => pattern.includes('<object') && !pattern.includes('.*?')), '缺自闭合 object 规则');
  // @import 尾分号可选
  assert.ok(rules.some(([pattern]) => pattern.includes('@import') && pattern.includes(';?')), '@import 必须容忍末尾无分号');
});

test('v2.1.94-b2 #11 净化能删净 object/data/srcset/image-set/CSS 反斜杠转义，且保住正常内容', () => {
  const rules = javaRules(read(javaDir + 'JHNativePlugin.java'));
  const clean = (html) => sanitizeLikeNative(html, rules);

  // object（含 data 属性）与自闭合写法
  assert.ok(!clean('<object data="https://evil.example/a.swf"></object>').includes('evil.example'), 'object 成对标签');
  assert.ok(!clean('<object data=https://evil.example/a.swf>').includes('evil.example'), 'object 自闭合/未闭合');
  assert.ok(!/data\s*=\s*"https?:/.test(clean('<div data="https://evil.example/x"></div>')), 'data 属性');

  // srcset：第一项是 data:image/ 也不能把后面的外链留下
  const srcset = clean('<img srcset="data:image/png;base64,AAAA 1x, https://evil.example/2x.png 2x">');
  assert.ok(!srcset.includes('evil.example'), `srcset 必须整串清空：${srcset}`);
  assert.ok(!/srcset\s*=\s*"[^"]+"/.test(srcset), 'srcset 直接置空');

  // @import 末尾没有分号
  const noSemicolon = clean('<style>@import "https://evil.example/a.css"</style>');
  assert.ok(!/@import/i.test(noSemicolon), `无分号 @import 必须删掉：${noSemicolon}`);
  assert.ok(!noSemicolon.includes('evil.example'), '无分号 @import 目标必须删掉');

  // image-set()
  assert.ok(!clean('<div style="background:image-set(\'https://evil.example/x.png\' 1x)">x</div>').includes('evil.example'), 'image-set');
  assert.ok(!clean('<div style="background:-webkit-image-set(url(https://evil.example/y.png) 1x)">x</div>').includes('evil.example'), '-webkit-image-set');

  // CSS 反斜杠转义：\75 = u，\75rl(...) 即 url(...)
  const escaped = clean('<div style="background:\\75rl(https://evil.example/z.png)">x</div>');
  assert.ok(!escaped.includes('evil.example'), `转义 url() 必须清掉：${escaped}`);
  assert.ok(!/url\s*\(/.test(escaped.replace(/\\/g, '')), '不残留可解析的 url(');

  // 合法内容保留
  const kept = clean('<table><tr><td style="border:1px solid #000">单据</td></tr></table><img src="data:image/png;base64,AAAA"><a href="#top">回到顶部</a>');
  assert.ok(kept.includes('单据') && kept.includes('<table>'), '正常表格与文字保留');
  assert.ok(kept.includes('data:image/png;base64,AAAA'), '内联 data:image 图片保留');
  assert.ok(kept.includes('href="#top"'), '页内锚点保留');
  assert.ok(clean('<p data-donation=100>x</p>').includes('data-donation=100'), 'data-* 自定义属性不受影响');
});

test('v2.1.94-b2 #11 iOS 打印规则表 Fail-Closed，导航代理只放行 data:image/', () => {
  const swift = codeOnly(read(swiftDir + 'JHNativePlugin.swift'));
  // 规则表拿不到 / 编译失败时必须报错返回，不再继续 load()
  const installStart = swift.indexOf('private static func installOfflineContentRules(');
  assert.ok(installStart > 0);
  const install = swift.slice(installStart, swift.indexOf('private func presentPrint(', installStart));
  assert.match(install, /onFailure: @escaping \(String\) -> Void/);
  assert.match(install, /guard let store = WKContentRuleListStore\.default\(\) else \{\s*\n\s*onFailure\("离线内容规则不可用，已取消打印"\)\s*\n\s*return\s*\n\s*\}/);
  assert.match(install, /guard let list else \{\s*\n\s*onFailure\("离线内容规则编译失败，已取消打印：\\\(error\?\.localizedDescription \?\? "未知错误"\)"\)\s*\n\s*return\s*\n\s*\}/);
  assert.equal(install.match(/load\(\)/g)?.length, 1, '只有全部成功后才 load');
  // 调用方把失败变成错误响应并清掉打印上下文
  // v2.2.05：失败回调按实例校验（只清本次这张，不摘别的打印刚换上来的引用）
  // v2.2.07：then 闭包改成内联（先确认 printWebView 仍是本张再加载），失败回调额外只结算仍属于自己的排队调用
  assert.match(
    swift,
    /Self\.installOfflineContentRules\(on: config, then: \{ \[weak self, weak webView\] in[\s\S]*?\}\) \{ \[weak self, weak webView\] message in\s*\n\s*if let owned = webView, self\?\.printWebView === owned \{\s*\n\s*self\?\.printWebView = nil\s*\n\s*self\?\.printNavigationGuard = nil\s*\n\s*\}\s*\n\s*if self\?\.pendingPrintHtmlCall === call \{\s*\n\s*self\?\.pendingPrintHtmlCall = nil\s*\n\s*call\.resolve\(\["ok": false, "error": message\]\)/,
  );
  // 导航代理：data: 只放位图 data URL（v2.1.96 从 data:image/ 再收窄，剔除 data:image/svg+xml）
  assert.match(swift, /case \.some\("data"\): return JHNativePlugin\.isInlineBitmapDataUrl\(url\.absoluteString\)/);
  assert.doesNotMatch(swift, /case \.some\("about"\), \.some\("data"\): return true/, '旧的整个 data: 放行已移除');
});

// ================================================================ 16. 打印上下文释放与分享队列

test('v2.1.94-b2 #16 presentPrint 完成即释放离屏 WebView 与导航代理', () => {
  const swift = codeOnly(read(swiftDir + 'JHNativePlugin.swift'));
  const start = swift.indexOf('private func presentPrint(');
  const body = swift.slice(start, swift.indexOf('// MARK: - 打印 HTML 净化', start));
  assert.match(
    body,
    // v2.2.05：只在「当前 printWebView 仍是本次这张」时才置空（ownedWebView 为 nil 的 PDF 打印不动 HTML 那份）
    /let completion: UIPrintInteractionController\.CompletionHandler = \{ \[weak self\] _, completed, error in\s*\n\s*DispatchQueue\.main\.async \{\s*\n\s*if let owned = ownedWebView, self\?\.printWebView === owned \{\s*\n\s*self\?\.printWebView = nil\s*\n\s*self\?\.printNavigationGuard = nil\s*\n\s*\}/,
  );
});

test('v2.1.94-b2 #16 shareFile 的解码与写盘在分享队列，失败清掉临时目录', () => {
  // 这段含中文注释，用原文件（codeOnly 会去掉注释行）
  const swift = read(swiftDir + 'JHNativePlugin.swift');
  const start = swift.indexOf('private func shareFileInternal(_ call: CAPPluginCall) {');
  assert.ok(start > 0);
  const body = swift.slice(start, swift.indexOf('@objc func beginShareZipTransfer', start));
  const queueAt = body.indexOf('zipTransferQueue.async { [weak self] in');
  const decodeAt = body.indexOf('switch self.decodeBase64OffMain(base64)');
  const writeAt = body.indexOf('try data.write(to: fileURL, options: [.atomic, .completeFileProtection])');
  assert.ok(queueAt > 0, '必须在分享队列里执行');
  assert.ok(decodeAt > queueAt, 'Base64 解码在队列内');
  assert.ok(writeAt > decodeAt, '写盘在解码之后');
  assert.match(body, /catch \{\s*\n\s*\/\/ 写盘失败时把刚建的临时目录一起删掉，不留半成品\s*\n\s*try\? FileManager\.default\.removeItem\(at: directory\)/, '失败要清临时目录');
  assert.match(body, /self\.presentShareFile\(call, fileURL: fileURL, directory: directory, title: title\)/);
});
