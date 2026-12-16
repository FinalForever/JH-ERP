// v2.1.93 第三批高危第 5 项：双端 printHtml 的 HTML 净化补全与 iOS 离屏 WKWebView 打印
//
// 正则与实现都是原生代码，这里做两件事：
//   1. 从 Java / Swift 源码里把真正随包发布的清理规则抽出来，确认两端规则集一致；
//   2. 用抽出的规则跑一组攻击字符串（无引号属性值、srcset/background/poster、CSS @import、
//      紧跟引号/斜杠的事件属性、嵌套标签），验证真的能删净。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const javaPath = '../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java';
const swiftPath = '../ios/App/App/JHNativePlugin.swift';

/**
 * 扫描源码里的字符串字面量（Java / Swift 的转义规则在这里只有 \\ 与 \"，两边一致）。
 * 不依赖正则，避免在测试里就先把反斜杠数错。
 */
function stringLiterals(source) {
  // 注释里的反引号引文也带 `"`，先按行去掉 // / /// 注释，避免把注释当成字符串起点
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

/** 取出 Java sanitizePrintHtmlPass 里的 (pattern, replacement) 列表 */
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

/** Swift 清理函数里出现的所有正则字面量（含标签数组与各条 of: 规则） */
function swiftPatterns(source) {
  const start = source.indexOf('private static func sanitizePrintHtmlPass(_ html: String) -> String {');
  assert.ok(start >= 0, '找不到 Swift 清理函数');
  const body = source.slice(start, source.indexOf('\n    }', source.indexOf('return cleaned', start)));
  return stringLiterals(body).map(({ raw }) => unescapeLiteral(raw)).filter((value) => value.startsWith('(?'));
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

/** Java 端的整体语义：最多 6 轮，直到不再变化 */
function sanitizeLikeNative(input, rules) {
  let cleaned = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const before = cleaned;
    cleaned = applyRules(cleaned, rules);
    if (cleaned === before) break;
  }
  return cleaned;
}

// ================================================================ 两端规则一致

test('v2.1.93-b3 #5 双端清理规则覆盖同一组分支（脚本/框架/元标签/事件属性/伪协议/URL 属性/@import）', () => {
  const java = read(javaPath);
  const swift = read(swiftPath);
  assert.ok(javaRules(java).length >= 15, `Java 规则条数偏少：${javaRules(java).length}`);
  // 两端都要补到这一组分支（正则写法细节不比较，行为用下面的抽取规则跑真实字符串验证）
  const branches = [
    ['script 标签', /<script/],
    ['iframe/frame 标签', /<iframe/],
    ['meta/link/base 标签', /<meta/],
    ['事件属性', /on\[a-z\]\+/],
    ['伪协议', /javascript\|vbscript/],
    ['srcset/background/poster', /srcset\|background\|poster/],
    ['CSS @import', /@import/],
    ['CSS url()', /url/],
    ['data:image/ 白名单', /data:image\//],
  ];
  for (const [label, pattern] of branches) {
    assert.match(java, pattern, `Java 缺少${label}`);
    assert.match(swift, pattern, `Swift 缺少${label}`);
  }
  // 事件属性的边界必须是非字母数字（旧写法只认空白）
  assert.match(java, /on\[a-z\]\+/, 'Java 事件属性规则在');
  assert.ok(java.includes('(?<![\\w-])on[a-z]+') || java.includes('(?<![\\\\w-])on[a-z]+'), 'Java 事件属性用非单词边界');
  assert.ok(swift.includes('(?<![\\w-])on[a-z]+') || swift.includes('(?<![\\\\w-])on[a-z]+'), 'Swift 事件属性用非单词边界');
  // 两端的规则条数应当一致（同一套清理步骤）
  assert.equal(swiftPatterns(swift).length, javaRules(java).length, '两端清理步骤数一致');
});

// ================================================================ 抽出来的规则真的能删净

test('v2.1.93-b3 #5 净化覆盖无引号属性值、srcset/background/poster、@import 与伪协议', () => {
  const rules = javaRules(read(javaPath));
  const clean = (html) => sanitizeLikeNative(html, rules);

  // 无引号属性值（旧正则只处理带引号的）
  const unquoted = clean('<img src=https://evil.example/x.png onerror=alert(1)>');
  assert.ok(!unquoted.includes('https://evil.example'), `无引号 src 必须清掉：${unquoted}`);
  assert.ok(!/onerror\s*=/.test(unquoted), `无引号 onerror 必须清掉：${unquoted}`);
  assert.ok(!clean('<a href=javascript:alert(1)>x</a>').includes('javascript:'), '无引号伪协议');

  // srcset / background / poster
  assert.ok(!clean('<img srcset="https://evil.example/a.png 1x, https://evil.example/b.png 2x">').includes('evil.example'), 'srcset');
  assert.ok(!clean('<td background="https://evil.example/tile.gif">').includes('evil.example'), 'background 属性');
  assert.ok(!clean('<video poster="https://evil.example/p.jpg"></video>').includes('evil.example'), 'poster 属性');

  // CSS @import 与 url()
  const imported = clean('<style>@import url("https://evil.example/a.css"); @import "https://evil.example/b.css";</style>');
  assert.ok(!/@import/i.test(imported), `@import 必须删掉：${imported}`);
  assert.ok(!imported.includes('evil.example'), `@import 目标必须删掉：${imported}`);
  assert.ok(!clean('<div style="background:url(https://evil.example/x.png)">x</div>').includes('evil.example'), 'CSS url()');

  // 事件属性紧跟引号/斜杠（旧正则只认空白）
  assert.ok(!/onload\s*=/.test(clean('<svg"/onload=alert(1)>')), '斜杠后的事件属性');
  assert.ok(!/onmouseover\s*=/.test(clean('<b"onmouseover=alert(1)>x</b>')), '引号后的事件属性');
  assert.ok(!/onclick\s*=/.test(clean('<i onclick=alert(1)>x</i>')), '常规事件属性');
  // 不是事件属性的词不能被误伤
  assert.ok(clean('<p data-donation=100>x</p>').includes('data-donation=100'), 'donation 不是事件属性');

  // 危险标签与嵌套
  assert.ok(!clean('<script>alert(1)</script>').includes('<script'), 'script 标签');
  assert.ok(!/alert\(1\)/.test(clean('<script>alert(1)</script>')), 'script 内容');
  assert.ok(!clean('<scr<script>ipt>alert(1)</script>').includes('<script'), '嵌套 script 构造');
  assert.ok(!clean('<iframe src="https://evil.example"></iframe>').includes('iframe'), 'iframe');
  assert.ok(!clean('<meta http-equiv="refresh" content="0;url=https://evil.example">').includes('meta'), 'meta refresh');

  // 合法内容必须留下
  const kept = clean('<table><tr><td style="border:1px solid #000">单据</td></tr></table><img src="data:image/png;base64,AAAA"><a href="#top">回到顶部</a>');
  assert.ok(kept.includes('单据') && kept.includes('<table>'), '正常表格与文字保留');
  assert.ok(kept.includes('data:image/png;base64,AAAA'), '内联 data:image 图片保留');
  assert.ok(kept.includes('href="#top"'), '页内锚点保留');
});

test('v2.1.93-b3 #5 清理循环到不动点（单次替换挡不住的嵌套构造）', () => {
  const java = read(javaPath);
  const swift = read(swiftPath);
  assert.match(java, /for \(int pass = 0; pass < 6; pass\+\+\) \{\s*\n\s*String before = cleaned;\s*\n\s*cleaned = sanitizePrintHtmlPass\(cleaned\);\s*\n\s*if \(cleaned\.equals\(before\)\) break;/, 'Java 循环到不动点');
  assert.match(swift, /for _ in 0\.\.<6 \{\s*\n\s*let before = cleaned\s*\n\s*cleaned = sanitizePrintHtmlPass\(cleaned\)\s*\n\s*if cleaned == before \{ break \}/, 'Swift 循环到不动点');

  const rules = javaRules(java);
  // 删掉内层标签后会拼出新标签的构造：多轮清理必须把它清掉
  const nested = '<sv<script>g onload=alert(1)>';
  const once = applyRules(nested, rules);
  const settled = sanitizeLikeNative(nested, rules);
  assert.ok(!/onload\s*=/.test(settled), `多轮后事件属性必须消失：${settled}`);
  assert.ok(!settled.includes('<script'), `多轮后不能残留 script：${settled}`);
  assert.ok(once !== nested, '至少一轮要动过');
});

// ================================================================ iOS 离屏 WKWebView 打印

test('v2.1.93-b3 #5 iOS printHtml 改为禁 JS 的离屏 WKWebView + 导航代理 + 内容规则表', () => {
  const swift = read(swiftPath);
  assert.match(swift, /import WebKit/, '引入 WebKit');
  const start = swift.indexOf('private func printHtmlInternal(_ call: CAPPluginCall)');
  const body = swift.slice(start, swift.indexOf('private func presentPrint(', start));
  assert.doesNotMatch(body.replace(/^\s*\/\/.*$/gm, ''), /UIMarkupTextPrintFormatter/, '不再用会自行加载外链的 UIMarkupTextPrintFormatter');
  assert.match(body, /let webView = WKWebView\(frame:[\s\S]{0,120}?configuration: config\)/, '离屏 WKWebView');
  assert.match(body, /config\.defaultWebpagePreferences\.allowsContentJavaScript = false/, '禁 JavaScript');
  assert.match(body, /config\.websiteDataStore = \.nonPersistent\(\)/, '不落盘、不复用会话');
  assert.match(body, /webView\.navigationDelegate = navGuard/, '挂导航代理');
  assert.match(body, /controller\.printFormatter = webView\.viewPrintFormatter\(\)/, '把排版结果交给打印面板');
  // v2.1.94：data: 收紧为 data:image/；v2.1.96 再收窄到位图白名单（详见 v2.1.96-mobile-native-locks.test.mjs #16）
  assert.match(swift, /final class PrintNavigationGuard: NSObject, WKNavigationDelegate \{[\s\S]*?case \.some\("about"\): return true[\s\S]*?case \.some\("data"\): return JHNativePlugin\.isInlineBitmapDataUrl\(url\.absoluteString\)/, '只放行 about: 与位图 data URL');
  assert.match(swift, /decisionHandler\(isAllowed\(navigationAction\.request\.url\) \? \.allow : \.cancel\)/, '导航决策拒绝其他 scheme');
  assert.match(swift, /decisionHandler\(isAllowed\(navigationResponse\.response\.url\) \? \.allow : \.cancel\)/, '响应决策同样拒绝');
  assert.match(swift, /compileContentRuleList\(forIdentifier: "jh-print-offline"/, '内容规则表拦截 http(s) 子资源');
  assert.match(swift, /private var printWebView: WKWebView\?/, '打印期间保持 WebView 引用');
});
