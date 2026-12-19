import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stocktakeScanDelta } from '../mobile/app/src/lib/order-lines';
import {
  BARCODE_MAX_ATTEMPTS,
  BARCODE_PREFIX_MAX_LENGTH,
  barcodePrefixOf,
  generateUniqueBarcode,
} from '../src/lib/barcode-generate';
import { validateSettingsPatch } from '../src/lib/settings-validation';

/**
 * v2.1.91 单测（第 59–62 项）：对账单明细自动加载与表头排序、移动端清空实收、
 * 盘点扫辅单位条码按换算率累加、商品条码自动生成防死循环与前缀长度收紧
 *
 *  1. `ReconciliationView` 从汇总表点「对账」或切换往来方后明细一直停在「加载对账单中…」，
 *     两个表头的 `toggleSort` 只改展示态不改已提交筛选，点了一点反应都没有；
 *     `FinanceOrderManager` 的收付款单表头同理。
 *  2. 移动端开单页清空「本次实收」后 `received` 回到 `null`，又被 `received ?? autoReceived` 顶成全额。
 *  3. 盘点页扫辅单位条码（1 箱 = 24 瓶）时固定 +1 主单位，实盘数量少算 24 倍。
 *  4. `ProductEditor` 自动生成条码的 `for (;;)` 在前缀 ≥ 13 位时永远退不出来（编辑页卡死），
 *     设置里前缀上限还是 32 位。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 59. 对账明细自动加载与表头排序

test('v2.1.91 对账汇总：点「对账」/切换往来方立即加载明细，表头排序进已提交筛选并回第 1 页', () => {
  const source = read('src/components/modules/ReconciliationView.tsx');
  const code = codeOnly(source);

  // 选中往来方的副作用必须真的调 loadDetail，而不是只改选中态等用户再点「查询」
  assert.match(code, /if \(!selectedPartyId\) return;\s*\n\s*const from = appliedDetailFilters\.partyId === selectedPartyId/, '只在选中往来方时运行');
  assert.match(code, /setAppliedDetailFilters\(\{ partyId: selectedPartyId, dateFrom: from, dateTo: to \}\);\s*\n\s*void loadDetail\(selectedPartyId, from, to\);/, '同步区间并立即查明细');
  assert.match(code, /void loadDetail\(selectedPartyId, from, to\);\s*\n[\s\S]{0,80}\}, \[selectedPartyId\]\);/, '以 selectedPartyId 为触发条件');

  // 明细加载要防空 id，且失败时不会留下半截 detail
  // v2.1.99：空往来方不发请求，但要同时作废在途明细并复位 loading（旧写法直接 return，loading 卡住）
  assert.match(code, /async \(pid: string, from: string, to: string\) => \{\s*\n\s*if \(!pid\) \{[\s\S]{0,400}?return;\s*\n\s*\}/, '空往来方不发请求');
  assert.doesNotMatch(code, /if \(!pid\) return;/, '空往来方不能再裸 return');
  assert.match(code, /if \(res\.data\.party\) setDetail\(res\.data\);/, '只有拿到 party 才覆盖明细');

  // 汇总表头排序：只改 sortBy / sortDir 不会重查，必须同步 appliedFilters 并回到第 1 页
  const toggle = code.slice(code.indexOf("function toggleSort(col: 'periodDebt' | 'cumulativeDebt')"), code.indexOf('function exportSummaryExcel'));
  assert.match(toggle, /setAppliedFilters\(\(prev\) => \(\{ \.\.\.prev, sortBy: col, sortDir: nextSortDir \}\)\);/, '排序进已提交筛选');
  assert.match(toggle, /setPage\(1\);/, '排序后回第 1 页');
  assert.match(toggle, /setSortDir\(nextSortDir\);/, '展示态同步');

  // 收付款单列表：loadList 依赖 submittedFilters
  const finance = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  const financeToggle = finance.slice(finance.indexOf("function toggleSort(col: 'bizDate' | 'flowNo' | 'amount')"), finance.indexOf('// 重置表单进入新增'));
  assert.match(financeToggle, /setSubmittedFilters\(\(prev\) => \(\{ \.\.\.prev, sortBy: col, sortDir: nextSortDir \}\)\);/, '排序进已提交筛选');
  assert.match(financeToggle, /setPage\(1\);/, '排序后回第 1 页');
});

// ================================================================ 60. 移动端清空「本次实收」

test('v2.1.91 移动端实收：清空按 0 记账，不再回弹全额；未编辑前仍保留 null 初始态', () => {
  const source = read('mobile/app/src/pages/SalesEditor.tsx');
  const code = codeOnly(source);

  // 两处实收入口都不能再把 null 传回 state（null 会被 received ?? autoReceived 顶成全额）
  // Web 样式：WebNumberInput 清空会回 null
  assert.match(
    code,
    /value=\{isQuote \? 0 : walkInSale \? totals\.receivable : received \?\? \(autoReceived \|\| null\)\}\s*\n\s*onChange=\{\(v\) => \{ setReceived\(v \?\? 0\); setDirty\(true\); \}\}/,
    'Web 样式实收清空按 0',
  );
  // 经典样式：PriceInput 已在组件内把空串归 0，onChange 只能是 number，不再是 null 通道
  const receivedLines = code.split('\n').filter((line) => /setReceived\(v\)/.test(line));
  assert.equal(receivedLines.length, 1, '只剩一处实收回调');
  assert.match(receivedLines[0], /<PriceInput value=\{receivedAmount\} onChange=\{\(v\) => \{ setReceived\(v\); setDirty\(true\); \}\} \/>/, '剩下的是 PriceInput（只会给 number）');

  // 初始态语义保留：received 仍是 number | null，未编辑时跟随 autoReceived
  assert.match(code, /const \[received, setReceived\] = useState<number \| null>\(null\);/, '初始态仍是 null');
  assert.match(code, /received \?\? autoReceived/, '未编辑时仍自动带入应收');
});

// ================================================================ 61. 盘点扫辅单位条码

test('v2.1.91 盘点扫码累加量：辅单位按换算率折算主单位，异常换算率安全回退 1', () => {
  assert.equal(stocktakeScanDelta(1), 1, '主单位条码仍是 +1');
  assert.equal(stocktakeScanDelta(24), 24, '1 箱 = 24 瓶，扫一箱 +24 瓶');
  assert.equal(stocktakeScanDelta('12'), 12, '字符串换算率同样生效');
  assert.equal(stocktakeScanDelta(0.5), 0.5, '小包装换算率保留小数');
  assert.equal(stocktakeScanDelta(2.345), 2.35, '换算率按两位小数归一');
  for (const bad of [undefined, null, '', 'abc', 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(stocktakeScanDelta(bad), 1, `异常换算率 ${String(bad)} 回退 1 个主单位`);
  }
});

test('v2.1.91 盘点页：只有扫码命中才按换算率累加，手动选品仍 +1 主单位', () => {
  const code = codeOnly(read('mobile/app/src/pages/Inventory.tsx'));
  assert.match(code, /const delta = fromScan \? stocktakeScanDelta\(line\.unitRate\) : 1;/, '扫码与手动分开取增量');
  assert.match(code, /const scan = useScanAdd\(\{ source: 'products', mode: 'purchase', onAdd: \(line\) => addFromLine\(line, true\) \}\);/, '扫码入口按扫码处理');
  // v2.2.08：弹窗里扫码命中辅单位条码（code 非空）时同样按 unit 换算率折算主单位；手动选择（code 为 null）仍 +1
  assert.match(code, /onPick=\{\(product, variant, code, unit\) => addFromLine\(scan\.make\(product, variant, unit\), Boolean\(code\)\)\}/, '选择商品入口：手动 +1，弹窗内扫码按换算率');
  assert.match(code, /actualQty: delta,/, '新行首笔实盘即为本次增量');
  assert.match(code, /实盘 \+\$\{qty\(delta\)\} \$\{next\[index\]\.unit\}/, '提示带主单位与增量');
});

// ================================================================ 62. 自动生成条码防死循环

test('v2.1.91 条码生成：前缀截 11 位、空值回退 690、结果 13 位且不入已用集合', () => {
  assert.equal(BARCODE_PREFIX_MAX_LENGTH, 11);
  assert.equal(barcodePrefixOf(''), '690');
  assert.equal(barcodePrefixOf(null), '690');
  assert.equal(barcodePrefixOf('   '), '690');
  assert.equal(barcodePrefixOf(' 690 '), '690');
  assert.equal(barcodePrefixOf('123456789012345'), '12345678901', '超长前缀截到 11 位');

  const code = generateUniqueBarcode('690', new Set(), () => 0);
  assert.equal(code, '6900000000007');
  assert.equal(code.length, 13);
  assert.equal(generateUniqueBarcode('123456789012345', new Set(), () => 0.5), '1234567890159', '超长前缀先截 11 位再拼随机位并附带 EAN-13 校验位');

  // 撞到已用编码要换一个，而不是原样返回
  const taken = new Set(['6900000000007']);
  assert.equal(generateUniqueBarcode('690', taken, () => 0.5), '6905000000002');
  // 随机数不变时每个候选都撞车 → 重试到上限后抛错（而不是返回已占用的编码）
  let retries = 0;
  assert.throws(
    () => generateUniqueBarcode('690', taken, () => { retries += 1; return 0; }),
    /可用的编码已用尽/,
  );
  assert.equal(retries, BARCODE_MAX_ATTEMPTS);
});

test('v2.1.91 条码生成：重试封顶 1000 次后抛错，不再 for(;;) 死循环', () => {
  assert.equal(BARCODE_MAX_ATTEMPTS, 1000);
  // 11 位前缀 + 固定随机数 = 只有一种编码；把它占满后必须抛错
  const only = generateUniqueBarcode('ABCDEFGHIJK', new Set(), () => 0);
  let calls = 0;
  assert.throws(
    () => generateUniqueBarcode('ABCDEFGHIJK', new Set([only]), () => { calls += 1; return 0; }),
    /可用的编码已用尽/,
  );
  assert.equal(calls, BARCODE_MAX_ATTEMPTS, '正好尝试 1000 次后放弃');

  const editor = codeOnly(read('src/components/modules/ProductEditor.tsx'));
  assert.doesNotMatch(editor, /for \(;;\)/, '不再无条件死循环');
  assert.match(editor, /generateUniqueBarcode\(settings\.barcodePrefix, used\)/, '走统一生成器');
  assert.match(editor, /catch \(err\) \{\s*\n\s*appAlert\(err instanceof Error \? err\.message : '自动生成条码失败，请手动填写'\);\s*\n\s*return;/, '用尽时提示用户而不是卡死');
  // 生成必须在写状态之前完成（updater 只做查表赋值），失败不会污染表单
  const gen = editor.slice(editor.indexOf('function autoGenerateBarcodes()'), editor.indexOf('function addAuxUnit()'));
  assert.ok(gen.indexOf('assigned.set(') < gen.indexOf('applyToAllRows('), '先算编码再写状态');
});

test('v2.1.91 条码前缀长度收紧到 11 位：服务端校验与设置页输入框对齐', () => {
  const ok = validateSettingsPatch({ barcodePrefix: '12345678901' });
  assert.equal(ok.success, true, '11 位允许保存');
  const tooLong = validateSettingsPatch({ barcodePrefix: '123456789012' });
  assert.equal(tooLong.success, false, '12 位拒绝保存');

  const view = read('src/components/modules/SettingsView.tsx');
  assert.match(view, /value=\{form\.barcodePrefix\} maxLength=\{11\}/, '设置页输入框最多 11 位');
  const schema = read('src/lib/settings-validation.ts');
  assert.match(schema, /barcodePrefix: z\.string\(\)\.max\(11\)/, '服务端 schema 上限 11 位');
  assert.doesNotMatch(schema, /barcodePrefix: z\.string\(\)\.max\(32\)/, '旧的 32 位上限已移除');
});
