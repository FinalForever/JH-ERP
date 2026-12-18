import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { toChineseMoney } from '../src/lib/types';

/**
 * v2.2.00 回归单测：本批 10 项全仓审查清单里的 Web 部分（第 1–9 项）
 * （第 10 项移动端 ScanButton 见 mobile/tests/v2.2.00-mobile-native-locks.test.mjs）
 *
 *  1. ReconciliationView：修正 v2.1.99 写反的 selectedPartyId 分支（未选往来方时清理明细并重新加载汇总）。
 *  2. toChineseMoney：先四舍五入到整数分再拆分，消除浮点少 1 分与「负零元整」。
 *  3. ReconciliationView：卸载清理先递增汇总/明细序号，再中止并置空两个 AbortController。
 *  4. InventoryView：卸载清理递增 listSequenceRef 并中止、置空 listRequestRef。
 *  5. PurchasesView.loadEditorBaseData：接收 signal 与 seq，透传两个 fetch，写状态前比对序号，AbortError 静默退出。
 *  6. QuickPriceModal：关闭复位与卸载 cleanup 拆为两个独立 useEffect（卸载 cleanup 始终注册）。
 *  7. PrintOrderModal / FinanceOrderPrintModal / ReconciliationView：打印与导出处理器补 actionBusyRef 同步闩。
 *  8. CustomersView：对账单「高清图片发微信」抽为独立处理函数，useRef 防重入 + try/catch/finally + appAlert。
 *  9. SalesOrderListView：导出记录新增 exportHistoryAbortRef 与 closeExportHistory，关闭按钮与卸载统一调用。
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const count = (source: string, pattern: RegExp) => (source.match(pattern) || []).length;

// ================================================================ 1. 对账汇总分支回归

test('v2.2.00 #1 ReconciliationView 仅在未选往来方时清理明细并加载汇总', () => {
  const code = codeOnly(read('src/components/modules/ReconciliationView.tsx'));
  const partyEffect = sliceBetween(code, '}, [kind]);', '}, [selectedPartyId, loadSummary]);');
  assert.match(partyEffect, /useEffect\(\(\) => \{\s*if \(selectedPartyId\) return;/, '选中往来方时必须直接返回（不能反过来去查汇总）');
  assert.doesNotMatch(partyEffect, /if \(selectedPartyId\) \{[\s\S]*?loadSummary\(\);/, '旧的写反分支必须去掉');
  const cleanupIdx = partyEffect.indexOf('detailSequenceRef.current += 1;');
  const loadIdx = partyEffect.indexOf('void loadSummary();');
  assert.ok(cleanupIdx >= 0 && loadIdx > cleanupIdx, '先作废在途明细，再重新加载汇总');
  assert.match(partyEffect, /setDetail\(null\);/);
  assert.match(partyEffect, /setDetailLoading\(false\);/);
});

// ================================================================ 2. 金额大写

test('v2.2.00 #2 toChineseMoney 按整数分计算，19.99 不少 1 分，-0.001 不出现「负零元整」', () => {
  assert.equal(toChineseMoney(19.99), '壹拾玖元玖角玖分', '19.99 必须完整输出玖角玖分');
  assert.equal(toChineseMoney(-0.001), '零元整', '-0.001 取整到分为 0，不能输出「负零元整」');
  assert.equal(toChineseMoney(0), '零元整');
  assert.equal(toChineseMoney(0.005), '壹分', '四舍五入到分');
  assert.equal(toChineseMoney(0.01), '壹分');
  assert.equal(toChineseMoney(0.1), '壹角');
  assert.equal(toChineseMoney(0.05), '伍分');
  assert.equal(toChineseMoney(1), '壹元整');
  assert.equal(toChineseMoney(1.05), '壹元伍分');
  assert.equal(toChineseMoney(1.5), '壹元伍角');
  assert.equal(toChineseMoney(100), '壹佰元整');
  assert.equal(toChineseMoney(100.05), '壹佰元伍分');
  assert.equal(toChineseMoney(1234.56), '壹仟贰佰叁拾肆元伍角陆分');
  assert.equal(toChineseMoney(-12.34), '负壹拾贰元叁角肆分');
  assert.equal(toChineseMoney(10000.1), '壹万元壹角');
  assert.equal(toChineseMoney(100000000.01), '壹亿元壹分');
  assert.equal(toChineseMoney(0.29), '贰角玖分');
  assert.equal(toChineseMoney(1.15), '壹元壹角伍分');
  assert.equal(toChineseMoney(Number.NaN), '零元整', 'NaN 兜底');
  assert.equal(toChineseMoney(Number.POSITIVE_INFINITY), '零元整', 'Infinity 兜底');
  assert.equal(toChineseMoney(Number.NEGATIVE_INFINITY), '零元整', '-Infinity 兜底');

  const source = codeOnly(read('src/lib/types.ts'));
  const fn = sliceBetween(source, 'export function toChineseMoney(n: number): string {', '\n}');
  assert.match(fn, /if \(!Number\.isFinite\(n\)\) return '零元整';/, '非有限数兜底');
  assert.match(fn, /const cents = Math\.round\(Math\.abs\(n\) \* 100\);/, '统一转整数分');
  assert.match(fn, /if \(cents === 0\) return '零元整';/, '不足 1 分直接返回零元整');
  assert.match(fn, /const jiao = Math\.floor\(cents \/ 10\) % 10;/, '整数拆分角');
  assert.match(fn, /const fen = cents % 10;/, '整数拆自分');
  assert.match(fn, /let yuan = Math\.floor\(cents \/ 100\);/, '整数拆分元');
  assert.doesNotMatch(fn, /Math\.pow\(10, i\)/, '不再用浮点乘幂取分位');
});

// ================================================================ 3. 对账卸载清理

test('v2.2.00 #3 ReconciliationView 卸载时先作废两个序号，再中止并置空两个 AbortController', () => {
  const code = codeOnly(read('src/components/modules/ReconciliationView.tsx'));
  const cleanup = sliceBetween(code, 'useEffect(() => () => {', 'const loadSummary = useCallback(');
  const summarySeq = cleanup.indexOf('summarySequenceRef.current += 1;');
  const detailSeq = cleanup.indexOf('detailSequenceRef.current += 1;');
  const summaryAbort = cleanup.indexOf('summaryRequestRef.current?.controller.abort();');
  const detailAbort = cleanup.indexOf('detailRequestRef.current?.controller.abort();');
  assert.ok(summarySeq >= 0 && detailSeq >= 0, '两个序号都要递增');
  assert.ok(summaryAbort > Math.max(summarySeq, detailSeq), '先作废序号再 abort 汇总请求');
  assert.ok(detailAbort > Math.max(summarySeq, detailSeq), '先作废序号再 abort 明细请求');
  assert.match(cleanup, /summaryRequestRef\.current = null;/, '汇总句柄要置空');
  assert.match(cleanup, /detailRequestRef\.current = null;/, '明细句柄要置空');
});

// ================================================================ 4. 库存卸载清理

test('v2.2.00 #4 InventoryView 卸载时递增 listSequenceRef 并中止、置空 listRequestRef', () => {
  const code = codeOnly(read('src/components/modules/InventoryView.tsx'));
  const cleanup = sliceBetween(code, 'useEffect(() => () => {', '}, []);');
  assert.match(cleanup, /listSequenceRef\.current \+= 1;/, '缺序号作废');
  assert.match(cleanup, /listRequestRef\.current\?\.controller\.abort\(\);/, '缺 abort');
  assert.match(cleanup, /listRequestRef\.current = null;/, '缺置空句柄');
  const seqIdx = cleanup.indexOf('listSequenceRef.current += 1;');
  const abortIdx = cleanup.indexOf('listRequestRef.current?.controller.abort();');
  assert.ok(seqIdx >= 0 && abortIdx > seqIdx, '先递增序号再 abort');
});

// ================================================================ 5. 进货开单/改单基础数据

test('v2.2.00 #5 PurchasesView.loadEditorBaseData 接收 signal 与 seq 并比对序号', () => {
  const code = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  const fn = sliceBetween(code, 'async function loadEditorBaseData(', 'async function loadEditorSuppliers(');
  assert.match(
    fn,
    /async function loadEditorBaseData\(signal: AbortSignal, seq: number, selectSupplierId\?: string, selectAccountId\?: string \| null, selectSupplierName\?: string(?:, preserveAccountSelection = false)?\) \{/,
    '签名要带 signal 与 seq',
  );
  assert.equal(count(fn, /\{ signal \}/g), 2, '供应商与账户两个 fetch 都要透传 signal');
  assert.match(fn, /if \(seq !== orderDetailSeq\.current\) return;/, '写状态前必须比对序号');
  const seqCheckIdx = fn.indexOf('if (seq !== orderDetailSeq.current) return;');
  const firstSetIdx = fn.indexOf('setAllSuppliers(');
  assert.ok(seqCheckIdx >= 0 && firstSetIdx > seqCheckIdx, '序号比对要在任何 setState 之前');
  assert.match(fn, /err\.name === 'AbortError'/, 'AbortError 静默退出');
  assert.match(fn, /catch \(err\) \{\s*if \(err instanceof Error && err\.name === 'AbortError'\) return;/, '外层 catch 吞掉 AbortError');

  const create = sliceBetween(code, 'async function openCreateOrder()', 'async function openViewOrder(');
  assert.match(create, /await loadEditorBaseData\(controller\.signal, seq\);/, '开单要传 controller.signal 与 seq');
  const edit = sliceBetween(code, 'async function openEditOrder(', 'async function handleVoidOrder(');
  assert.match(edit, /await loadEditorBaseData\(controller\.signal, seq, target\.supplierId, target\.accountId, target\.supplierName(?:, true)?\);/, '改单要传 controller.signal 与 seq');
  const saveSupplier = sliceBetween(code, 'async function handleSaveSupplier(', 'async function handleDeleteSupplier(');
  assert.match(saveSupplier, /loadEditorBaseData\(detailController\.signal, orderDetailSeq\.current, createdId, accountId\)/, '新建供应商后重拉基础数据也要带 signal 与序号');
});

// ================================================================ 6. 快速查价卸载 cleanup

test('v2.2.00 #6 QuickPriceModal 关闭复位与卸载 cleanup 拆为两个独立 useEffect', () => {
  const code = codeOnly(read('src/components/QuickPriceModal.tsx'));
  const closeEffect = sliceBetween(code, 'useEffect(() => {\n    if (open) return;', 'useEffect(() => () => {');
  assert.match(closeEffect, /searchSeq\.current \+= 1;/, '关闭缺序号作废');
  assert.match(closeEffect, /searchAbortRef\.current\?\.abort\(\);/, '关闭缺 abort');
  assert.match(closeEffect, /setLoading\(false\);/, '关闭缺 loading 复位');
  assert.match(closeEffect, /\}, \[open\]\);/, '关闭 effect 依赖 [open]');
  assert.doesNotMatch(closeEffect, /return \(\) => \{/, '关闭 effect 不再附带 cleanup（旧写法 open=true 时不会注册）');
  const cleanup = sliceBetween(code, 'useEffect(() => () => {', 'async function submitQuickPriceSearch()');
  assert.match(cleanup, /searchSeq\.current \+= 1;/, '卸载 cleanup 缺序号作废');
  assert.match(cleanup, /searchAbortRef\.current\?\.abort\(\);/, '卸载 cleanup 缺 abort');
  assert.match(cleanup, /searchAbortRef\.current = null;/, '卸载 cleanup 缺置空句柄');
  assert.match(cleanup, /setLoading\(false\);/, '卸载 cleanup 缺 loading 复位');
  assert.match(cleanup, /\}, \[\]\);/, '卸载 cleanup 必须用空依赖数组始终注册');
});

// ================================================================ 7. 打印/导出同步闩

test('v2.2.00 #7 PrintOrderModal 打印与导出 4 个处理器补 actionBusyRef 同步闩', () => {
  const code = codeOnly(read('src/components/PrintOrderModal.tsx'));
  assert.match(code, /const actionBusyRef = useRef\(false\);/, '缺 actionBusyRef');
  for (const [fn, next, stateSetter] of [
    ['async function handlePrint()', 'function getOrderDocLabel()', 'setPrinting(true);'],
    ['async function handleCopyImage()', 'async function handleExportImage()', 'setCopyingImg(true);'],
    ['async function handleExportImage()', 'async function handleExportPdf()', 'setSavingImg(true);'],
    ['async function handleExportPdf()', 'return (', 'setExportingPdf(true);'],
  ] as const) {
    const body = sliceBetween(code, fn, next);
    const guard = body.indexOf('if (actionBusyRef.current) return;');
    const lock = body.indexOf('actionBusyRef.current = true;');
    assert.ok(guard >= 0, `${fn} 缺入口判锁`);
    assert.ok(lock > guard, `${fn} 缺同步上锁`);
    assert.ok(lock < body.indexOf(stateSetter), `${fn} 必须先上锁再置 state`);
    assert.match(body, /finally \{[\s\S]*?actionBusyRef\.current = false;/, `${fn} 缺 finally 复位`);
  }
});

test('v2.2.00 #7 FinanceOrderPrintModal 打印与导出 4 个处理器补 actionBusyRef 同步闩', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderPrintModal.tsx'));
  assert.match(code, /const actionBusyRef = useRef\(false\);/, '缺 actionBusyRef');
  for (const [fn, next] of [
    ['async function handlePrint()', 'async function handleExportPdf()'],
    ['async function handleExportPdf()', 'async function handleCopyImage()'],
    ['async function handleCopyImage()', 'async function handleSaveImage()'],
    ['async function handleSaveImage()', 'return ('],
  ] as const) {
    const body = sliceBetween(code, fn, next);
    const guard = body.indexOf('if (actionBusyRef.current) return;');
    const lock = body.indexOf('actionBusyRef.current = true;');
    assert.ok(guard >= 0, `${fn} 缺入口判锁`);
    assert.ok(lock > guard, `${fn} 缺同步上锁`);
    assert.ok(lock < body.indexOf("setBusy("), `${fn} 必须先上锁再置 state`);
    assert.match(body, /finally \{[\s\S]*?actionBusyRef\.current = false;/, `${fn} 缺 finally 复位`);
  }
});

test('v2.2.00 #7 ReconciliationView 对账单打印与导出 4 个处理器补 actionBusyRef 同步闩', () => {
  const code = codeOnly(read('src/components/modules/ReconciliationView.tsx'));
  assert.match(code, /const actionBusyRef = useRef\(false\);/, '缺 actionBusyRef');
  for (const [fn, next] of [
    ['async function handlePrintStatement()', 'async function handleCopyShareImage()'],
    ['async function handleCopyShareImage()', 'async function handleSaveShareImage()'],
    ['async function handleSaveShareImage()', 'async function handleExportPdf()'],
    ['async function handleExportPdf()', 'return ('],
  ] as const) {
    const body = sliceBetween(code, fn, next);
    const guard = body.indexOf('if (actionBusyRef.current) return;');
    const lock = body.indexOf('actionBusyRef.current = true;');
    assert.ok(guard >= 0, `${fn} 缺入口判锁`);
    assert.ok(lock > guard, `${fn} 缺同步上锁`);
    assert.ok(lock < body.indexOf("setBusy("), `${fn} 必须先上锁再置 state`);
    assert.match(body, /finally \{[\s\S]*?actionBusyRef\.current = false;/, `${fn} 缺 finally 复位`);
  }
});

// ================================================================ 8. 客户对账单高清图片

test('v2.2.00 #8 CustomersView 对账单「高清图片发微信」抽为独立处理函数并防重入', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(code, /const statementShareBusyRef = useRef\(false\);/, '缺同步闩');
  const fn = sliceBetween(code, 'async function handleShareStatementImage()', 'async function handleImportCustomers(');
  const guard = fn.indexOf('if (statementShareBusyRef.current) return;');
  const lock = fn.indexOf('statementShareBusyRef.current = true;');
  assert.ok(guard >= 0 && lock > guard, '入口要判锁并同步上锁');
  assert.ok(lock < fn.indexOf('await exportOrShareHdPng('), '先上锁再导出');
  assert.match(fn, /try \{[\s\S]*?await exportOrShareHdPng\(/, '导出包在 try 内');
  assert.match(fn, /catch \(e\) \{[\s\S]*?appAlert\(/, '失败要 appAlert 提示');
  assert.match(fn, /finally \{\s*statementShareBusyRef\.current = false;/, 'finally 必须复位');
  assert.match(code, /onClick=\{\(\) => \{ void handleShareStatementImage\(\); \}\}[^>]*>[^<]*<Share2/, '按钮要调用独立处理函数');
  assert.doesNotMatch(code, /onClick=\{async \(\) => \{ if \(stmtPrintRef\.current && statementCustomer\)/, '旧的内联 async onClick 必须去掉');
});

// ================================================================ 9. 导出记录关闭与卸载

test('v2.2.00 #9 SalesOrderListView 导出记录补 exportHistoryAbortRef 与 closeExportHistory', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderListView.tsx'));
  assert.match(code, /const exportHistoryAbortRef = useRef<AbortController \| null>\(null\);/, '缺 abort 句柄');
  const close = sliceBetween(code, 'const closeExportHistory = useCallback(() => {', '}, []);');
  assert.match(close, /exportHistorySeq\.current \+= 1;/, '关闭必须作废序号');
  assert.match(close, /exportHistoryAbortRef\.current\?\.abort\(\);/, '关闭必须 abort');
  assert.match(close, /exportHistoryAbortRef\.current = null;/, '关闭必须置空句柄');
  assert.match(close, /setExportHistoryLoading\(false\);/, '关闭必须复位加载态');
  assert.match(close, /setShowExportHistory\(false\);/, '关闭必须关弹窗');
  assert.match(
    code,
    /useEffect\(\(\) => \(\) => \{ closeExportHistory\(\); \}, \[closeExportHistory\]\);/,
    '卸载 cleanup 要调用 closeExportHistory',
  );
  const open = sliceBetween(code, 'async function openExportHistory()', 'async function handleImportSales(');
  assert.match(open, /exportHistoryAbortRef\.current\?\.abort\(\);/, '重新打开前先中止上一个请求');
  assert.match(open, /const controller = new AbortController\(\);/, '缺新的 AbortController');
  assert.match(open, /exportHistoryAbortRef\.current = controller;/, '缺保存 controller');
  assert.match(open, /\{ cache: 'no-store', signal: controller\.signal \}/, 'fetch 必须带 signal');
  assert.match(open, /err\.name === 'AbortError'/, 'AbortError 静默退出');
  assert.equal(count(code, /onClick=\{closeExportHistory\}/g), 1, '关闭按钮要走 closeExportHistory');
  assert.equal(count(code, /setShowExportHistory\(false\)/g), 1, '只剩 closeExportHistory 里的 setShowExportHistory(false)');
  assert.equal(count(code, /setShowExportHistory\(true\)/g), 1, '只有 openExportHistory 打开弹窗');
});
