// v2.2.09 移动端回归：本批第 5、7、8 项
//
// 5. `mobile/ios/App/App/JHNativePlugin.swift`：presentShareFile 在视图未进窗口 / 已有弹出控制器时不再
//    静默失败——先做可见性与占用守卫，条件不满足立即删临时目录并回 `ok: false, 当前页面正忙，请稍后重试`。
// 7. `mobile/app/src/components/WebEntry.tsx`：商品搜索行的 blurTimer 在 search() / flushSearch() / byBarcode()
//    入口统一取消（旧写法重新聚焦同一行或点扫码后，那个 180ms 关闭定时器会把刚发起的搜索/刚展开的规格面板关掉）。
// 8. `mobile/app/src/components/WebEntry.tsx`：WebPartyCombo 的 150ms 失焦定时器用 ref 托管，
//    重新聚焦、输入、选中、重新失焦与卸载时先取消（旧写法每次 onBlur 都裸排一个，谁也停不掉）。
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

const webEntry = '../app/src/components/WebEntry.tsx';
const iosPlugin = '../ios/App/App/JHNativePlugin.swift';

// ================================================================ 5. iOS 原生分享

test('v2.2.09 #5 presentShareFile 先校验界面可见且没有别的弹窗，失败即时清理并回错', () => {
  const raw = read(iosPlugin);
  const body = sliceBetween(
    raw,
    'private func presentShareFile(_ call: CAPPluginCall, fileURL: URL, directory: URL, title: String) {',
    '// MARK: - 打印（AirPrint）'
  );

  // 原有「取不到 viewController」守卫保留
  const missingVc = body.indexOf('"界面未就绪"');
  assert.ok(missingVc > 0, '仍要处理 presenter 不存在');

  // 新增守卫：视图已进窗口 + 没有已呈现的控制器
  const guard = body.indexOf('guard presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {');
  assert.ok(guard > missingVc, '可见性/占用守卫要在取到 presenter 之后、present 之前');
  const guardBlock = body.slice(guard, body.indexOf('\n            }\n', guard));
  assert.match(guardBlock, /try\? FileManager\.default\.removeItem\(at: directory\)/, '失败要立刻删掉临时目录');
  assert.match(guardBlock, /call\.resolve\(\["ok": false, "error": "当前页面正忙，请稍后重试"\]\)/, '要回明确错误，不能静默挂住');

  // 守卫必须排在 present 之前
  const presentAt = body.indexOf('presenter.present(activity, animated: true)');
  assert.ok(guard < presentAt, '守卫要在 present 之前');
  // 分享面板仍以 completionWithItemsHandler 结算并清理目录
  assert.match(body, /activity\.completionWithItemsHandler = \{ _, completed, _, error in/, '仍按完成回调结算');
});

// ================================================================ 7. 商品搜索行 blurTimer

test('v2.2.09 #7 search() 与 flushSearch() 入口先取消上一轮的失焦关闭定时器', () => {
  const code = codeOnly(read(webEntry));
  const search = sliceBetween(code, 'function search(key: string, text: string) {', 'async function runSearch(');
  const searchHead = search.slice(0, search.indexOf('const keyword = text.trim();'));
  assert.match(searchHead, /clearBlurTimer\(\);/, 'search() 开头要清掉 blurTimer');
  assert.ok(
    searchHead.indexOf('clearBlurTimer();') < search.indexOf('const id = ++seq.current;'),
    '必须在递增 seq / 设 activeKey 之前清掉，否则那一枪仍会把本次搜索收掉'
  );

  const flush = sliceBetween(code, 'function flushSearch(key: string, text: string) {', 'async function byBarcode(');
  const flushHead = flush.slice(0, flush.indexOf('const id = ++seq.current;'));
  assert.match(flushHead, /clearBlurTimer\(\);/, 'flushSearch() 开头同样要清');

  const byBarcode = sliceBetween(code, 'async function byBarcode(key: string, code: string) {', 'const canSeePurchasePrice = can(');
  const barcodeHead = byBarcode.slice(0, byBarcode.indexOf('try {'));
  assert.match(barcodeHead, /clearBlurTimer\(\);/, '扫码入口要清（点扫码按钮必然先失焦）');
  const clearAt = byBarcode.indexOf('clearBlurTimer();');
  const awaitAt = byBarcode.indexOf('await resolveBarcode');
  const variantAt = byBarcode.indexOf('setVariantOf(');
  assert.ok(awaitAt > clearAt && variantAt > clearAt, '要在展开规格面板（setVariantOf）与任何 await 之前清');
  // 多规格展开分支仍在（守卫不能顺手把功能删掉）
  // v2.2.10 起该分支顺带 `setSuggestError(null)`（清掉上一轮名称搜索的错误态）
  assert.match(byBarcode, /else if \(result\.kind === 'multi-spec-parent'\) \{ activeKeyRef\.current = key; setActiveKey\(key\); setSuggestions\(\[result\.product\]\); setSuggestError\(null\); setVariantOf\(result\.product\.id\); \}/, '多规格仍展开型号选择');
});

// ================================================================ 8. WebPartyCombo 失焦定时器托管

test('v2.2.09 #8 WebPartyCombo 的失焦定时器用 ref 托管，聚焦/输入/选中/重失焦/卸载都先取消', () => {
  const code = codeOnly(read(webEntry));
  const combo = sliceBetween(code, 'export function WebPartyCombo(', 'const BLANK_PREFIX');

  assert.match(combo, /const blurTimer = useRef<number \| null>\(null\);/, '要有 blurTimer ref');
  assert.match(combo, /const clearBlurTimer = useCallback\(\(\) => \{/, '要有统一的 clearBlurTimer');
  assert.match(combo, /useEffect\(\(\) => \(\) => clearBlurTimer\(\), \[clearBlurTimer\]\);/, '卸载时要清理');

  // onFocus / onChange / 选中项 都先取消
  assert.match(combo, /onFocus=\{\(\) => \{ clearBlurTimer\(\); setQ\(''\); setOpen\(true\); \}\}/, 'onFocus 先取消');
  assert.match(combo, /onChange=\{\(e\) => \{ clearBlurTimer\(\); setQ\(e\.target\.value\); setOpen\(true\); \}\}/, 'onChange 先取消');
  assert.match(combo, /onClick=\{\(\) => \{ clearBlurTimer\(\); onPick\(item\); setOpen\(false\); setQ\(''\); \}\}/, '选中项先取消');

  // onBlur 把定时器 id 存进 ref，回调里再置空
  const onBlur = sliceBetween(combo, 'onBlur={() => {', '}} />');
  assert.match(onBlur, /clearBlurTimer\(\);/, '重新失焦要先清旧的');
  assert.match(onBlur, /blurTimer\.current = window\.setTimeout\(\(\) => \{ blurTimer\.current = null; setOpen\(false\); \}, 150\);/, '定时器 id 必须托管到 ref');
  assert.doesNotMatch(combo, /onBlur=\{\(\) => window\.setTimeout\(/, '旧写法（裸 setTimeout，停不掉）要改掉');
});
