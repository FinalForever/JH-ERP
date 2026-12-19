// v2.1.96 移动端回归：21 项全仓审查清单里的移动端 / 原生部分（第 6、14–17、20、21 项）
//
//   6. 双端 `unescapeCssEscapes` 的「反斜杠 + 非十六进制」分支改为输出字面字符（`ur\l(` → `url(`），
//      并在 CSS 清洗前剥离注释（`u/**/rl(` → `url(`）。原生正则没有 JS 运行时，这里做两件事：
//      从 Java 源码抽出真正随包发布的规则，用同一套语义跑攻击字符串验证「真的能删净」。
//  14. 客户编辑页补加载序号（卸载/换 id 作废旧请求）。
//  15. 五个移动端页面的 save() 补同步 savingRef。
//  16. 双端打印内联图片收窄到位图白名单（剔除 data:image/svg+xml）。
//  17. Android shareFile / printPdf 的 base64 解码移入 io 队列。
//  20. 客户/供应商保存后按 view 权限决定跳详情还是回首页。
//  21. ImageUploader 用 urlsRef 读最新列表。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const javaPath = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';
const swiftPath = '../ios/App/App/JHNativePlugin.swift';

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

/** 扫描源码里的字符串字面量（Java / Swift 的转义规则在这里只有 \\ 与 \"，两边一致） */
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

/** 取出 Java sanitizePrintHtmlPass 里的 (pattern, replacement) 列表（与 v2.1.93/v2.1.94 测试同一套抽取） */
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

/** 按 Java 的 replaceAll 语义执行（内联 (?i)/(?is) 转成 JS flags） */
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

/** v2.1.96 语义的 CSS 转义还原：反斜杠 + 非十六进制字符 → 丢掉反斜杠、输出该字符（换行是续行符，整对丢掉） */
function unescapeLikeNative(value) {
  let out = '';
  for (let i = 0; i < value.length;) {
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
    if (digits === 0) {
      const escaped = value[i + 1];
      if (escaped !== '\n' && escaped !== '\r' && escaped !== '\f') out += escaped;
      i += 2;
      continue;
    }
    if (j < value.length && /\s/.test(value[j])) j += 1;
    if (code > 0 && code <= 0x10ffff) out += String.fromCodePoint(code);
    i = j;
  }
  return out;
}

/** v2.2.55：仅对 <style> 块与 style= 属性做 CSS 转义还原与注释剥离 */
function normalizePrintCssLikeNative(html) {
  const norm = (css) => unescapeLikeNative(css).replace(/\/\*[\s\S]*?\*\//g, '');
  const afterTags = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_, a, b, c) => a + norm(b) + c);
  return afterTags.replace(/(?<![\w-])(style\s*=\s*)(?:"([^"]*)"|\'([^\']*)\'|([^\s>"\']+))/gi, (_, prefix, dq, sq, bare) => {
    if (dq !== undefined) return `${prefix}"${norm(dq)}"`;
    if (sq !== undefined) return `${prefix}'${norm(sq)}'`;
    return `${prefix}${norm(bare)}`;
  });
}

/** 双端 pass 的整体语义：CSS 块/属性转义还原与注释剥离 → 规则链，循环到不动点 */
function sanitizeLikeNative(input, rules) {
  let cleaned = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const before = cleaned;
    cleaned = applyRules(normalizePrintCssLikeNative(cleaned), rules);
    if (cleaned === before) break;
  }
  return cleaned;
}

// ================================================================ 6. CSS 转义与注释

test('v2.1.96 #6 双端 unescapeCssEscapes 在 digits == 0 分支丢掉反斜杠、输出字面字符', () => {
  const java = codeOnly(read(javaPath));
  const swift = codeOnly(read(swiftPath));
  const javaFn = sliceBetween(java, 'private static String unescapeCssEscapes(String value)', 'static boolean allowInlinePrintResource(Uri uri)');
  assert.match(javaFn, /if \(digits == 0\) \{/, 'Java 缺 digits == 0 分支');
  assert.match(javaFn, /char escaped = value\.charAt\(i \+ 1\);/, 'Java 要取反斜杠后的字符');
  assert.match(javaFn, /if \(escaped != '\\n' && escaped != '\\r' && escaped != '\\f'\) out\.append\(escaped\);/, 'Java 要丢掉反斜杠（换行除外）');
  assert.doesNotMatch(javaFn, /if \(digits == 0\) \{\s*out\.append\(ch\);\s*i\+\+;\s*continue;/, '旧的「原样输出反斜杠」已移除');

  const swiftFn = sliceBetween(swift, 'static func unescapeCssEscapes(_ value: String) -> String', 'private static func cssHexDigit(');
  assert.match(swiftFn, /if digits == 0 \{/, 'Swift 缺 digits == 0 分支');
  assert.match(swiftFn, /let escaped = scalars\[i \+ 1\]/, 'Swift 要取反斜杠后的字符');
  assert.match(swiftFn, /if escaped != "\\n", escaped != "\\r", escaped != "\\u\{0C\}" \{/, 'Swift 要丢掉反斜杠（换行除外）');
  assert.doesNotMatch(swiftFn, /if digits == 0 \{\s*out\.unicodeScalars\.append\(scalar\)\s*\n\s*i \+= 1\s*\n\s*continue/, '旧的「原样输出反斜杠」已移除');
});

test('v2.1.96 #6 / v2.2.55 #68 双端仅在 CSS 块与 style 属性内还原转义并剥离注释', () => {
  const java = codeOnly(read(javaPath));
  const swift = codeOnly(read(swiftPath));
  const javaNorm = sliceBetween(java, 'private static String normalizeCssText(String css)', 'private static String sanitizePrintHtmlPass');
  assert.match(javaNorm, /unescapeCssEscapes\(css\)\.replaceAll\("\(\?s\)\/\\\\\*\.\*\?\\\\\*\/", ""\)/, 'Java 在 normalizeCssText 内先还原转义再剥注释');
  const javaPass = sliceBetween(java, 'private static String sanitizePrintHtmlPass(String html)', 'private static String unescapeCssEscapes');
  const normAt = javaPass.indexOf('String cleaned = normalizePrintCss(html);');
  const firstRuleAt = javaPass.indexOf('<script');
  assert.ok(normAt > 0 && firstRuleAt > normAt, 'Java 必须在标签规则之前调用 normalizePrintCss');

  const swiftNorm = sliceBetween(swift, 'private static func normalizeCssText(_ css: String) -> String', 'private static func sanitizePrintHtmlPass');
  assert.match(swiftNorm, /unescapeCssEscapes\(css\)\.replacingOccurrences\([\s\S]*?"\(\?s\)\/\\\\\*\.\*\?\\\\\*\/"/, 'Swift 在 normalizeCssText 内先还原转义再剥注释');
  const swiftPass = sliceBetween(swift, 'private static func sanitizePrintHtmlPass(_ html: String) -> String', 'static func unescapeCssEscapes');
  const sNorm = swiftPass.indexOf('var cleaned = normalizePrintCss(html)');
  const sFirstRule = swiftPass.indexOf('<script');
  assert.ok(sNorm >= 0 && sFirstRule > sNorm, 'Swift 必须在标签规则之前调用 normalizePrintCss');
});

test('v2.1.96 #6 反斜杠转义与注释拼接出的 url( 都会被清掉，正常内容保留', () => {
  const rules = javaRules(read(javaPath));
  const clean = (html) => sanitizeLikeNative(html, rules);

  // `ur\l(`：CSS 里就是 `url(`，旧代码按字面匹配不到
  const backslash = clean('<div style="background:ur\\l(https://evil.example/a.png)">x</div>');
  assert.ok(!backslash.includes('evil.example'), `反斜杠转义的 url 必须清掉：${backslash}`);
  // `u/**/rl(`：注释在 CSS 里等同于不存在
  const comment = clean('<div style="background:u/**/rl(https://evil.example/b.png)">x</div>');
  assert.ok(!comment.includes('evil.example'), `注释拼接的 url 必须清掉：${comment}`);
  // 十六进制转义照旧（\75 = u）
  const hex = clean('<div style="background:\\75rl(https://evil.example/c.png)">x</div>');
  assert.ok(!hex.includes('evil.example'), `十六进制转义的 url 必须清掉：${hex}`);
  // CSS 注释整段消失
  assert.ok(!clean('<style>/* https://evil.example/d.png */</style>').includes('evil.example'), '注释内容要随注释一起删掉');
  // 正常内容不能被误伤：正文里的反斜杠与 /*...*/ 字面量原样保留
  const kept = clean('<table><tr><td style="border:1px solid #000">单据 100\\50 元 C:\\data /* 备注 */</td></tr></table>');
  assert.ok(kept.includes('单据 100\\50 元 C:\\data /* 备注 */'), `正文反斜杠与注释字面量应原样保留：${kept}`);
  assert.ok(kept.includes('<table>'), '正常表格保留');
});

// ================================================================ 16. 内联图片白名单

test('v2.1.96 #16 双端内联图片白名单收窄到位图，剔除 data:image/svg+xml', () => {
  const java = codeOnly(read(javaPath));
  const swift = codeOnly(read(swiftPath));
  const whitelist = 'data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,]';
  // 三条 URL 规则（带引号属性 / 无引号属性 / CSS url()）都要用位图白名单
  const javaRulesList = javaRules(read(javaPath));
  const urlRules = javaRulesList.filter(([pattern]) => pattern.includes('src|href|srcset'));
  assert.equal(urlRules.length, 2, `Java 的 URL 属性规则应有 2 条，实际 ${urlRules.length}`);
  for (const [pattern] of urlRules) {
    assert.ok(pattern.includes(whitelist), `Java URL 属性规则未用位图白名单：${pattern}`);
    assert.ok(!/(?<!\()data:image\/(?![^)]*\(\?:)/.test(pattern.replace(whitelist, '')), '不能残留裸 data:image/');
  }
  const urlFn = javaRulesList.find(([pattern]) => pattern.startsWith('(?i)url'));
  assert.ok(urlFn, '找不到 CSS url() 规则');
  assert.ok(urlFn[0].includes(whitelist), 'CSS url() 规则未用位图白名单');

  // 直接判定函数两端都要有
  assert.match(java, /static boolean isInlineBitmapDataUrl\(String value\)/, 'Java 缺位图判定函数');
  assert.match(java, /if \("data"\.equalsIgnoreCase\(scheme\)\) return isInlineBitmapDataUrl\(value\);/, 'Java 的 data: 分支要改判位图');
  assert.doesNotMatch(java, /value\.startsWith\("data:image\/"\)/, '旧的裸前缀判定已移除');
  assert.match(swift, /static func isInlineBitmapDataUrl\(_ value: String\) -> Bool/, 'Swift 缺位图判定函数');
  assert.match(swift, /case \.some\("data"\): return JHNativePlugin\.isInlineBitmapDataUrl\(url\.absoluteString\)/, 'Swift 的 data: 分支要改判位图');
  assert.doesNotMatch(swift, /hasPrefix\("data:image\/"\)/, '旧的裸前缀判定已移除');

  // 前缀表两端一致（png/jpeg/jpg/gif/webp/bmp × ';' ','）
  for (const ext of ['png', 'jpeg', 'jpg', 'gif', 'webp', 'bmp']) {
    assert.ok(java.includes(`"data:image/${ext};"`), `Java 前缀表缺 ${ext};`);
    assert.ok(java.includes(`"data:image/${ext},"`), `Java 前缀表缺 ${ext},`);
    assert.ok(swift.includes(`"data:image/${ext};"`), `Swift 前缀表缺 ${ext};`);
    assert.ok(swift.includes(`"data:image/${ext},"`), `Swift 前缀表缺 ${ext},`);
  }
});

test('v2.1.96 #16 位图内联图保留、SVG 内联图被清掉', () => {
  const rules = javaRules(read(javaPath));
  const clean = (html) => sanitizeLikeNative(html, rules);

  // 位图 data URL 必须留着（打印单据里的 logo / 印章就是这种）
  for (const url of ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,AAAA', 'data:image/webp,AAAA', 'data:image/bmp;base64,AAAA']) {
    assert.ok(clean(`<img src="${url}">`).includes(url), `${url} 必须保留`);
  }
  // SVG 是带脚本的文档，按旧前缀会被放行
  const svg = clean('<img src="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+">');
  assert.ok(!svg.includes('data:image/svg'), `SVG data URL 必须清掉：${svg}`);
  // CSS url() 里同样
  const cssSvg = clean('<div style="background:url(data:image/svg+xml;base64,PHN2Zz4=)">x</div>');
  assert.ok(!cssSvg.includes('data:image/svg'), `CSS 里的 SVG 必须清掉：${cssSvg}`);
  // 页内锚点照旧
  assert.ok(clean('<a href="#top">回到顶部</a>').includes('href="#top"'));
});

// ================================================================ 17. 原生后台解码

test('v2.1.96 #17 shareFile 的 base64 解码与写盘都在 io 队列', () => {
  const java = codeOnly(read(javaPath));
  const share = sliceBetween(java, 'public void shareFile(PluginCall call)', 'public void beginShareZipTransfer(PluginCall call)');
  // v2.2.08：io 提交统一走 runIo(call, ...)（插件销毁后 io.shutdown 的 RejectedExecutionException 兜底）
  assert.match(share, /requireBundledPage\(call, \(\) -> runIo\(call, \(\) -> \{/, 'shareFile 要整体进 io 队列');
  const ioAt = share.indexOf('runIo(call, () -> {');
  const decodeAt = share.indexOf('byte[] data = decodeFile(call);');
  assert.ok(ioAt > 0 && decodeAt > ioAt, 'decodeFile 必须在 io 队列里');
  assert.equal((share.match(/runIo\(call, /g) || []).length, 1, '不应再嵌套第二层 io 提交');
  assert.match(share, /cleanupOldShares\(\);/, '清理旧分享目录仍在（同一个 io 线程）');
  assert.match(share, /presentSharedFile\(call, file, directory, mimeType, title\);/, '解码+写盘完成后才调起分享');
});

test('v2.1.96 #17 printPdf 的解码与 %PDF- 头校验也在 io 队列，打印面板回主线程', () => {
  const java = codeOnly(read(javaPath));
  const body = sliceBetween(java, 'private void printPdfInternal(PluginCall call)', 'public void printHtml(PluginCall call)');
  const ioAt = body.indexOf('runIo(call, () -> {');
  const decodeAt = body.indexOf('byte[] data = decodeFile(call);');
  const headerAt = body.indexOf('equals("%PDF-")');
  const mainAt = body.indexOf('main.post(() -> startPrint(');
  assert.ok(ioAt > 0, 'printPdfInternal 要把解码放进 io 队列');
  assert.ok(decodeAt > ioAt, 'decodeFile 必须在 io 队列里');
  assert.ok(headerAt > ioAt, '%PDF- 头校验也在 io 队列里');
  assert.ok(mainAt > headerAt, '校验通过后回主线程调起打印（PrintManager 必须在主线程）');
});

// ================================================================ 14. 客户编辑页加载序号

test('v2.1.96 #14 客户编辑页补加载序号，卸载与换 id 都作废旧请求', () => {
  const src = codeOnly(read('../app/src/pages/Parties.tsx'));
  const body = sliceBetween(src, 'export function CustomerEditorPage()', 'export function SuppliersPage()');
  assert.match(body, /const loadSeq = useRef\(0\);/, '缺加载序号');
  assert.match(body, /useEffect\(\(\) => \(\) => \{ loadSeq\.current \+= 1; \}, \[\]\);/, '卸载时要作废在途请求');
  const load = sliceBetween(body, 'const load = useCallback(async () =>', '}, [api, id, canViewCustomers]);');
  assert.match(load, /const seq = \+\+loadSeq\.current;/, 'load 入口要自增序号');
  assert.match(load, /setLoaded\(false\);\s*\n\s*setLoadError\(null\);/, '入口要立即回到 loading 并清掉旧错误');
  const formAt = load.indexOf('setForm({ name: customer.name');
  assert.ok(load.lastIndexOf('if (seq !== loadSeq.current) return;', formAt) > 0, 'setForm 之前要校验序号');
  const errorAt = load.indexOf('setLoadError(err);');
  assert.ok(load.lastIndexOf('if (seq !== loadSeq.current) return;', errorAt) > 0, 'setLoadError 之前要校验序号');
  assert.match(load, /finally \{\s*if \(seq === loadSeq\.current\) setLoaded\(true\);/s, '只有最新请求能结束 loading');
});

// ================================================================ 15. 移动端 savingRef

test('v2.1.96 #15 五个移动端开单/建档页的 save() 补同步 savingRef', () => {
  const pages = [
    ['../app/src/pages/SalesEditor.tsx', 'async function save(status:'],
    ['../app/src/pages/Purchases.tsx', 'async function save()'],
    ['../app/src/pages/Finance.tsx', 'async function save()'],
    ['../app/src/pages/ProductEditor.tsx', 'async function save()'],
    ['../app/src/pages/Parties.tsx', 'async function save()'],
  ];
  for (const [rel, anchor] of pages) {
    const src = codeOnly(read(rel));
    const count = (src.match(/const savingRef = useRef\(false\);/g) || []).length;
    assert.ok(count >= 1, `${rel} 缺 savingRef`);
    const bodies = src.split(anchor).slice(1);
    assert.ok(bodies.length >= 1, `${rel} 找不到 save()`);
    for (const rest of bodies) {
      const body = rest.slice(0, rest.indexOf('\n  }\n') + 4);
      assert.match(body, /if \(savingRef\.current\) return;/, `${rel} 的 save() 入口没判 ref`);
      assert.match(body, /savingRef\.current = true;/, `${rel} 的 save() 没上锁`);
      assert.match(body, /finally \{\s*savingRef\.current = false;/s, `${rel} 的 save() 没在 finally 复位`);
    }
  }
  // Finance 有两个保存页（收付款单 + 记一笔），各一个闩
  const finance = codeOnly(read('../app/src/pages/Finance.tsx'));
  assert.equal((finance.match(/const savingRef = useRef\(false\);/g) || []).length, 2, 'Finance 的两个保存页各要一个闩');
});

// ================================================================ 20. 保存后跳转按权限

test('v2.1.96 #20 客户/供应商保存后按 view 权限决定跳详情还是回首页', () => {
  const src = codeOnly(read('../app/src/pages/Parties.tsx'));
  const customer = sliceBetween(src, 'async function save() {', 'async function remove()');
  assert.match(customer, /const canViewCustomers = can\('customers\.view'\);/, '客户保存要先取 customers.view');
  assert.match(customer, /if \(canViewCustomers\) navigate\(`\/customers\/\$\{id\}`/, '有权限才跳详情');
  assert.match(customer, /else back\('\/'\);/, '无权限回首页');
  assert.match(customer, /if \(canViewCustomers\) navigate\(`\/customers\/\$\{data\.customer\.id\}`/, '新建后同样判权限');
  const supplierStart = src.indexOf('export function SupplierEditorPage()');
  assert.ok(supplierStart > 0);
  const supplier = src.slice(supplierStart);
  const supplierSave = sliceBetween(supplier, 'async function save() {', 'if (!loaded) return');
  assert.match(supplierSave, /if \(can\('suppliers\.view'\)\) navigate\('\/suppliers'/, '供应商保存后要判 suppliers.view');
  assert.match(supplierSave, /else back\('\/'\);/, '无权限回首页');
});

// ================================================================ 21. ImageUploader

test('v2.1.96 #21 ImageUploader 用 urlsRef 读最新列表（额度与合并都给最新值）', () => {
  const src = codeOnly(read('../app/src/components/ImageUploader.tsx'));
  assert.match(src, /const urlsRef = useRef\(urls\);/, '缺 urlsRef');
  assert.match(src, /urlsRef\.current = urls;/, '每次渲染都要把最新 props 写进 ref');
  assert.match(src, /const remain = Math\.max\(0, max - urlsRef\.current\.length - uploadingRef\.current\)/, '剩余额度要读 urlsRef（并在途数扣掉，v2.1.97）');
  assert.match(src, /const files = Array\.from\(list \|\| \[\]\)\.slice\(0, remain\)/, '按算好的额度截断');
  assert.match(src, /const merged = \[\.\.\.urlsRef\.current, \.\.\.added\]\.slice\(0, max\);/, '合并要基于 urlsRef');
  assert.match(src, /urlsRef\.current = merged;/, '合并后要同步 ref');
  assert.match(src, /onChange\(merged\);/, '最终仍走 onChange');
  assert.doesNotMatch(src, /onChange\(\[\.\.\.urls, \.\.\.added\]/, '旧的闭包 urls 合并已移除');
});
