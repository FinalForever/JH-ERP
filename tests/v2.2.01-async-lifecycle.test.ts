import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';

/**
 * v2.2.01 回归单测：全仓最后 3 项（Web 前端异步请求生命周期清理与错误态隔离）
 *
 *  1. PurchaseReturnManager.tsx：新建表单错误态与列表错误态拆开（`createError` / `error`）；
 *     `startCreate()` 补 AbortController 与请求序号；`closeCreate()` 统一递增序号 + abort + 置空 + 清错误态。
 *  2. 多视图卸载 / 切栏未作废在途请求：CustomersView、ProductsView、PurchasesView、AnalyticsView、
 *     FinanceView、AuditLogsView、SalesOrderListView 的卸载 cleanup 与 PurchasesView 切子标签、
 *     FinanceView 切栏，一律「先递增序号，再 abort，再置空句柄」。
 *  3. PurchaseReturnManager.tsx：两处卸载 cleanup 补齐「先递增序号再 abort 并置空」。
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

/** 断言 `seq += 1` 出现在 `abort()` 之前、`= null` 出现在 `abort()` 之后（卸载/切栏 cleanup 的统一顺序） */
function assertInvalidateOrder(block: string, seq: string, abortCall: string, nullify: string, label: string) {
  const seqIdx = block.indexOf(seq);
  const abortIdx = block.indexOf(abortCall);
  const nullIdx = block.indexOf(nullify);
  assert.ok(seqIdx >= 0, `${label}：缺序号作废 ${seq}`);
  assert.ok(abortIdx >= 0, `${label}：缺 abort ${abortCall}`);
  assert.ok(nullIdx >= 0, `${label}：句柄未置空 ${nullify}`);
  assert.ok(seqIdx < abortIdx, `${label}：必须先递增序号再 abort`);
  assert.ok(nullIdx > abortIdx, `${label}：abort 之后必须置空句柄`);
}

// ================================================================ 1. 采购退货：错误态隔离

test('v2.2.01 #1 PurchaseReturnManager 新建表单与列表错误态拆开', () => {
  const code = codeOnly(read('src/components/modules/PurchaseReturnManager.tsx'));
  assert.match(code, /const \[error, setError\] = useState\(''\);/, '缺列表错误态');
  assert.match(code, /const \[createError, setCreateError\] = useState\(''\);/, '缺新建表单错误态');

  // 新建表单分支（`if (creating) return <section ... 新增采购退货`）只渲 createError
  const form = sliceBetween(code, "if (creating) return <section", '<div className="grid gap-3 sm:grid-cols-2">');
  assert.match(form, /\{createError && <div role="alert"/, '新建表单必须只渲染 createError');
  assert.doesNotMatch(form, /\{error && <div role="alert"/, '新建表单不能再渲染列表的 error');

  // 列表分支只渲 error
  const list = sliceBetween(code, 'aria-label="采购退货管理"');
  assert.match(list, /error \? <div role="alert"/, '列表页必须渲染 error');
  assert.doesNotMatch(list, /createError/, '列表页不能出现新建表单的错误');

  // 新建表单的两路加载失败都落到 createError，不再污染列表错误态
  const startCreate = sliceBetween(code, 'async function startCreate()', 'async function chooseSupplier(');
  assert.match(startCreate, /setCreateError\(e instanceof Error \? e\.message : '来源数据加载失败'\)/, '来源数据失败要写 createError');
  assert.doesNotMatch(startCreate, /setError\(/, 'startCreate 不能写列表错误态');
  const chooseSupplier = sliceBetween(code, 'async function chooseSupplier(', 'const source = sources.find(');
  assert.match(chooseSupplier, /setCreateError\(e instanceof Error \? e\.message : '可退采购单加载失败'\)/);
  assert.doesNotMatch(chooseSupplier, /setError\(/);
});

test('v2.2.01 #1 PurchaseReturnManager.startCreate 补 AbortController 与请求序号', () => {
  const code = codeOnly(read('src/components/modules/PurchaseReturnManager.tsx'));
  assert.match(code, /const createRequestRef = useRef<\{ controller: AbortController; sequence: number \} \| null>\(null\);/, '缺 createAbortRef');
  assert.match(code, /const createSeqRef = useRef\(0\);/, '缺 createSeqRef');

  const fn = sliceBetween(code, 'async function startCreate()', 'async function chooseSupplier(');
  assert.match(fn, /createRequestRef\.current\?\.controller\.abort\(\);/, '新一次进入表单要先中止上一轮');
  assert.match(fn, /const sequence = \+\+createSeqRef\.current;/, '序号必须在发请求前取');
  assert.match(fn, /createRequestRef\.current = \{ controller, sequence \};/, '要记下本轮句柄与序号');
  // 两个 fetch 都要接 signal
  assert.equal((fn.match(/\{ signal: controller\.signal \}/g) || []).length, 2, '供应商与来源采购单两个请求都要接 signal');
  // 写状态前比对序号（supplierRes / sourceRes 各一次）
  assert.ok((fn.match(/if \(sequence !== createSeqRef\.current\) return;/g) || []).length >= 2, '写状态前必须比对序号');
  // 主动作废不当成失败
  assert.match(fn, /if \(controller\.signal\.aborted \|\| sequence !== createSeqRef\.current\) return;/, 'abort 后不能写错误态');
});

test('v2.2.01 #1 PurchaseReturnManager.closeCreate 统一递增序号 + abort + 置空 + 清错误态', () => {
  const code = codeOnly(read('src/components/modules/PurchaseReturnManager.tsx'));
  const close = sliceBetween(code, 'const closeCreate = useCallback(() => {', 'async function chooseSupplier(');
  assertInvalidateOrder(close, 'createSeqRef.current += 1;', 'createRequestRef.current?.controller.abort();', 'createRequestRef.current = null;', 'closeCreate 新建表单');
  assertInvalidateOrder(close, 'supplierSequenceRef.current += 1;', 'supplierRequestRef.current?.controller.abort();', 'supplierRequestRef.current = null;', 'closeCreate 供应商');
  assert.match(close, /setCreateError\(''\);/, '返回列表要清掉新建表单错误态');
  assert.match(close, /setCreating\(false\);/, '返回列表要退出表单');

  // 「返回列表」按钮与创建成功后的退出都必须走 closeCreate
  assert.match(code, /<button type="button" onClick=\{closeCreate\} className="h-9 px-3 border rounded-sm">返回列表<\/button>/, '返回列表按钮要用 closeCreate');
  assert.doesNotMatch(code, /onClick=\{\(\) => setCreating\(false\)\}/, '不能再有裸的 setCreating(false) 出口');
  const submit = sliceBetween(code, 'async function submitReturn()', 'async function voidReturn(');
  assert.match(submit, /closeCreate\(\);/, '创建成功后同样要作废新建表单的在途请求');
});

// ================================================================ 3. 采购退货：卸载 cleanup

test('v2.2.01 #3 PurchaseReturnManager 两处卸载 cleanup 先递增序号再 abort 并置空', () => {
  const code = codeOnly(read('src/components/modules/PurchaseReturnManager.tsx'));
  const cleanups = code.split('useEffect(() => () => {').slice(1).map((part) => part.split('}, []);')[0]);
  assert.equal(cleanups.length, 2, '应当正好两处无依赖的卸载 cleanup');
  assertInvalidateOrder(cleanups[0], 'listSequenceRef.current += 1;', 'listRequestRef.current?.controller.abort();', 'listRequestRef.current = null;', '列表卸载');
  assert.ok(cleanups[0].includes('createSeqRef.current += 1;'), '列表卸载一并作废新建表单');
  assertInvalidateOrder(cleanups[0], 'createSeqRef.current += 1;', 'createRequestRef.current?.controller.abort();', 'createRequestRef.current = null;', '新建表单卸载');
  assertInvalidateOrder(cleanups[1], 'supplierSequenceRef.current += 1;', 'supplierRequestRef.current?.controller.abort();', 'supplierRequestRef.current = null;', '供应商卸载');
});

// ================================================================ 2. 各视图卸载 cleanup

test('v2.2.01 #2 CustomersView 卸载时作废主列表请求', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  const cleanup = sliceBetween(code, 'const listAbortRef = useRef<AbortController | null>(null);', 'const loadCustomers = useCallback(');
  assertInvalidateOrder(cleanup, 'listSeq.current += 1;', 'listAbortRef.current?.abort();', 'listAbortRef.current = null;', '客户主列表卸载');
});

test('v2.2.01 #2 ProductsView 卸载时作废商品列表请求', () => {
  const code = codeOnly(read('src/components/modules/ProductsView.tsx'));
  const cleanup = sliceBetween(code, 'const productListAbortRef = useRef<AbortController | null>(null);', 'const [importResult,');
  assertInvalidateOrder(cleanup, 'productListSeq.current += 1;', 'productListAbortRef.current?.abort();', 'productListAbortRef.current = null;', '商品列表卸载');
});

test('v2.2.01 #2 PurchasesView 卸载时作废四路请求并清联想定时器', () => {
  const code = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  const cleanup = sliceBetween(code, 'const searchRequestIdRef = useRef(0);', 'const hasUnsavedCreateContent =');
  assertInvalidateOrder(cleanup, 'orderListSeq.current += 1;', 'orderListAbortRef.current?.abort();', 'orderListAbortRef.current = null;', '进货单列表卸载');
  assertInvalidateOrder(cleanup, 'supplierListSeq.current += 1;', 'supplierListAbortRef.current?.abort();', 'supplierListAbortRef.current = null;', '供应商列表卸载');
  assert.ok(cleanup.includes('editorSupplierSeq.current += 1;'), '开单页供应商搜索序号要递增');
  assert.ok(cleanup.includes('searchRequestIdRef.current += 1;'), '商品联想请求编号要递增');
  assertInvalidateOrder(cleanup, 'searchRequestIdRef.current += 1;', 'searchAbortRef.current?.abort();', 'searchAbortRef.current = null;', '商品联想卸载');
  assert.match(cleanup, /if \(searchTimerRef\.current\) clearTimeout\(searchTimerRef\.current\);/, '待发的联想定时器要清掉');
  assert.match(cleanup, /searchTimerRef\.current = null;/, '定时器句柄要置空');
});

test('v2.2.01 #2 PurchasesView 切子标签时作废上一个子页的在途列表请求', () => {
  const code = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  const fn = sliceBetween(code, 'const switchSubTab = useCallback((next:', 'const supplierBusyRef');
  assertInvalidateOrder(fn, 'orderListSeq.current += 1;', 'orderListAbortRef.current?.abort();', 'orderListAbortRef.current = null;', '切标签 进货单列表');
  assertInvalidateOrder(fn, 'supplierListSeq.current += 1;', 'supplierListAbortRef.current?.abort();', 'supplierListAbortRef.current = null;', '切标签 供应商列表');
  assert.match(fn, /invalidateOrderDetail\(\);/, '切标签也要作废单据详情');
  assert.match(fn, /setSubTab\(next\);/, '最后才切换');

  // 三个子标签按钮与「管理供应商」入口都走 switchSubTab
  assert.doesNotMatch(code, /onClick=\{\(\) => \{ invalidateOrderDetail\(\); setSubTab\(/, '旧的裸切标签写法必须全部替换');
  assert.doesNotMatch(code, /onClick=\{\(\) => setSubTab\('orders'\)\}/, '进货入库单标签也要走 switchSubTab');
  assert.equal((code.match(/onClick=\{\(\) => switchSubTab\('(?:orders|suppliers|returns)'\)\}/g) || []).length, 4, '三个子标签按钮 + 管理供应商按钮共 4 处');
});

test('v2.2.01 #2 AnalyticsView 补中止句柄、序号守卫与卸载 cleanup', () => {
  const code = codeOnly(read('src/components/modules/AnalyticsView.tsx'));
  const cleanup = sliceBetween(code, 'const loadAbortRef = useRef<AbortController | null>(null);', 'const canViewGrossProfit');
  assertInvalidateOrder(cleanup, 'loadSeq.current += 1;', 'loadAbortRef.current?.abort();', 'loadAbortRef.current = null;', '经营分析卸载');

  const fn = sliceBetween(code, 'const load = useCallback(async () => {', 'useEffect(() => {');
  assert.match(fn, /loadAbortRef\.current\?\.abort\(\);/, '新查询要先中止上一轮');
  assert.match(fn, /\{ signal: controller\.signal \}/, 'fetch 必须接 signal');
  assert.match(fn, /if \(controller\.signal\.aborted \|\| id !== loadSeq\.current\) return;/, 'AbortError 与过期响应都要静默丢弃');
});

test('v2.2.01 #2 FinanceView 三路查询都接 AbortController 与序号守卫', () => {
  const code = codeOnly(read('src/components/modules/FinanceView.tsx'));
  const accounts = sliceBetween(code, 'const loadAccounts = useCallback(async () => {', 'useEffect(() => {\n    loadAccounts();');
  assert.match(accounts, /const seq = \+\+accountSeq\.current;/, '账户列表要取序号');
  assert.match(accounts, /accountAbortRef\.current\?\.abort\(\);/, '账户列表要中止上一轮');
  assert.match(accounts, /\{ signal: controller\.signal \}/, '账户列表 fetch 要接 signal');
  assert.match(accounts, /if \(controller\.signal\.aborted \|\| seq !== accountSeq\.current\) return;/, '账户列表写状态前要比对');

  const transfers = sliceBetween(code, 'const loadTransfers = useCallback(async () => {', 'useEffect(() => {\n    if (section === \'transfers\')');
  assert.match(transfers, /transferAbortRef\.current\?\.abort\(\);/, '转账列表要中止上一轮');
  assert.match(transfers, /\{ signal: controller\.signal \}/, '转账列表 fetch 要接 signal');
  assert.match(transfers, /if \(controller\.signal\.aborted \|\| seq !== transferSeq\.current\) return;/, '转账列表写状态前要比对');

  const flows = sliceBetween(code, 'const loadFlows = useCallback(async () => {', 'async function handleCreateOtherFlow(');
  assert.match(flows, /flowAbortRef\.current\?\.abort\(\);/, '流水列表要中止上一轮');
  assert.match(flows, /\{ signal: controller\.signal \}/, '流水 fetch 要接 signal');
  assert.match(flows, /if \(controller\.signal\.aborted \|\| id !== flowSeq\.current\) return;/, '流水写状态前要比对');
});

test('v2.2.01 #2 FinanceView 切栏与卸载都在先递增序号后作废句柄', () => {
  const code = codeOnly(read('src/components/modules/FinanceView.tsx'));
  const unmount = sliceBetween(code, 'const invalidateLoads = useCallback(() => {', 'const invalidateSectionLoads');
  assertInvalidateOrder(unmount, 'accountSeq.current += 1;', 'accountAbortRef.current?.abort();', 'accountAbortRef.current = null;', '卸载 账户');
  assertInvalidateOrder(unmount, 'transferSeq.current += 1;', 'transferAbortRef.current?.abort();', 'transferAbortRef.current = null;', '卸载 转账');
  assertInvalidateOrder(unmount, 'flowSeq.current += 1;', 'flowAbortRef.current?.abort();', 'flowAbortRef.current = null;', '卸载 流水');

  const sectionChange = sliceBetween(code, 'const invalidateSectionLoads = useCallback(() => {', 'useEffect(() => () => {');
  assertInvalidateOrder(sectionChange, 'transferSeq.current += 1;', 'transferAbortRef.current?.abort();', 'transferAbortRef.current = null;', '切栏 转账');
  assertInvalidateOrder(sectionChange, 'flowSeq.current += 1;', 'flowAbortRef.current?.abort();', 'flowAbortRef.current = null;', '切栏 流水');

  // 卸载 cleanup 与切栏 cleanup 都要真的挂上
  assert.match(code, /useEffect\(\(\) => \(\) => \{ invalidateLoads\(\); \}, \[invalidateLoads\]\);/, '卸载 cleanup 未挂上');
  assert.match(code, /useEffect\(\(\) => \(\) => \{ invalidateSectionLoads\(\); \}, \[invalidateSectionLoads, section\]\);/, '切栏 cleanup 未挂上');
});

test('v2.2.01 #2 AuditLogsView 卸载时作废日志请求', () => {
  const code = codeOnly(read('src/components/modules/AuditLogsView.tsx'));
  const cleanup = sliceBetween(code, 'const loadAbortRef = useRef<AbortController | null>(null);', 'const load = useCallback(');
  assertInvalidateOrder(cleanup, 'loadSeq.current += 1;', 'loadAbortRef.current?.abort();', 'loadAbortRef.current = null;', '操作日志卸载');
});

test('v2.2.01 #2 SalesOrderListView 卸载时作废销售单列表请求', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderListView.tsx'));
  const cleanup = sliceBetween(code, 'const listAbortRef = useRef<AbortController | null>(null);', 'const [importResult,');
  assertInvalidateOrder(cleanup, 'listSeq.current += 1;', 'listAbortRef.current?.abort();', 'listAbortRef.current = null;', '销售单列表卸载');
});
