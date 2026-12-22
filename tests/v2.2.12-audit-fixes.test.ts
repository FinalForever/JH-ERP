// v2.2.12 回归：本批 8 项（1 高危 + 5 中危 + 2 低危）
//
// 1.  `SalesOrderListView`：`canViewSales` 门控收窄到筛选行与高级查询面板；外层工具栏容器改为
//     `canViewSales || canCreateCurrentType || canImportSales`，依赖列表数据的批量操作 / 导出明细 /
//     导出记录补 `canViewSales &&`（v2.2.11 把工具栏一起包进去，只有开单/导入权限的员工看不到任何入口）。
// 2.  `POST /api/sales/import`：低于进货价闸门在持锁重读后（最新 `purchasePrice`）再跑一遍，堵住 TOCTOU。
// 3.  `search-cache.ts`：后台全量校正遇到「排定后新起的」前台刷新直接丢弃；refresh 回报是否提交，
//     `ensureFresh` 对当前 state 补刷一次、仍提交不上再回退脱离副本，绝不把旧/空索引当最新结果。
// 4.  `PurchasesView` / `PurchaseReturnManager`：补 `purchases.view` 校验（初始子标签、列表请求、子标签显隐）。
// 5.  `FinanceView` / `ErpWorkspace`：补 `finance.view` 校验（对账/流水入口、三路查询、筛选区）。
// 6.  `FinanceOrderManager`：补 `finance.view` 校验（列表 / 详情请求、筛选区、空态引导）。
// 7.  `customerNameRanks` 缓存版本键补 `state.generation`。
// 8.  `POST /api/customers/import`：全部批次失败回 400，只有真的提交过批次才回 207。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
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

// ================================================================ 1. SalesOrderListView 工具栏门控

test('v2.2.12 #1 SalesOrderListView：canViewSales 只包筛选行与高级查询，工具栏给新建/导入留入口', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));

  assert.match(
    code,
    /\{\(canViewSales \|\| canCreateCurrentType \|\| canImportSales\) && \(\s*<div className="p-3 border-b border-slate-200/,
    '外层容器要在「能查看 / 能新建 / 能导入」任一权限下渲染',
  );
  assert.match(
    code,
    /\{canViewSales && \(\s*<div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 text-xs min-w-0">/,
    '筛选行仍只给有 sales.view 的账号',
  );
  assert.match(code, /\{canViewSales && showAdvanced && \(/, '高级查询面板同样要求 sales.view');

  // 工具栏里依赖列表数据的三个入口
  assert.match(code, /\{canViewSales && hasBatchAction && <div className="relative">/, '批量操作依赖列表数据，要 canViewSales');
  const exportDetailAt = code.indexOf('{canViewSales && canExportSales && <button');
  assert.ok(exportDetailAt > 0, '导出明细按钮要带 canViewSales 门控');
  const exportDetail = sliceBetween(code.slice(exportDetailAt), '{canViewSales && canExportSales && <button', '</button>}');
  assert.match(exportDetail, /onClick=\{\(\) => openExportModal\(false\)\}/, '导出明细要 canViewSales');
  const exportHistoryAt = code.indexOf('{canViewSales && canExportSales && <button', exportDetailAt + 1);
  assert.ok(exportHistoryAt > exportDetailAt, '导出记录按钮也要带 canViewSales 门控');
  const exportHistory = sliceBetween(code.slice(exportHistoryAt), '{canViewSales && canExportSales && <button', '</button>}');
  assert.match(exportHistory, /onClick=\{openExportHistory\}/, '导出记录要 canViewSales');
  // 新增与导入不受 canViewSales 限制
  const newButton = sliceBetween(code, '{canCreateCurrentType && (', ')}');
  assert.doesNotMatch(newButton, /canViewSales/, '新增按钮不能依赖查看权限');
  const importButton = sliceBetween(code, '{canImportSales && <button', '</button>}');
  assert.doesNotMatch(importButton, /canViewSales/, '导入按钮不能依赖查看权限');
});

// ================================================================ 2. 销售导入低价闸门 TOCTOU

test('v2.2.12 #2 销售导入：持锁重读 purchasePrice，写单前按最新档案价重跑低价闸门', () => {
  const code = codeOnly(read('../src/app/api/sales/import/route.ts'));

  // 锁后重读的产品/规格查询要带 purchasePrice
  assert.match(
    code,
    /const lockedProducts = batchProductIds\.length > 0\s*\?\s*await tx\.product\.findMany\(\{ where: \{ id: \{ in: batchProductIds \} \}, select: \{ id: true, name: true, isActive: true, purchasePrice: true \} \}\)/,
    '锁后重读商品要带 purchasePrice',
  );
  const lockedVariants = sliceBetween(code, 'const lockedVariants = await tx.productVariant.findMany({', '});');
  assert.match(lockedVariants, /select: \{ id: true, purchasePrice: true \}/, '锁后重读规格也要带 purchasePrice');

  // 第二遍写单据之前的重检
  const recheck = sliceBetween(code, 'if (applyLedger && !canBelowPurchase) {\n            for (const entry of prepared) {', 'const order = await tx.salesOrder.create({');
  assert.match(recheck, /if \(applyLedger && !canBelowPurchase\) \{/, '只在同步扣库存 + 无低价权限时重检');
  assert.match(recheck, /if \(entry\.orderType !== OrderType\.SALE\) continue;/, '退货与报价豁免');
  assert.match(
    recheck,
    /purchasePrice: \(item\.variantId \? lockedVariantPrices\.get\(item\.variantId\) : lockedProductPrices\.get\(item\.productId\)\) \?\? 0,/,
    '多规格取规格价、单规格取商品价，且必须是持锁后的最新值',
  );
  assert.match(recheck, /entry\.group\.discountPercent,/, '整单折扣参与判定');
  assert.match(recheck, /if \(belowLineNo !== null\) throw new BelowPurchasePriceError\(belowLineNo\);/, '命中即拒绝');

  // 锁前的预检仍在（早失败），且重检排在它之后、第一次 salesOrder.create 之前
  const precheckAt = code.indexOf('firstBelowPurchaseLineNo(\n                resolvedItems.map((item, index) => ({');
  const recheckAt = code.indexOf('if (applyLedger && !canBelowPurchase) {\n            for (const entry of prepared) {');
  const firstCreateAt = code.indexOf('const order = await tx.salesOrder.create({');
  assert.ok(precheckAt > 0 && recheckAt > precheckAt, '预检在前、持锁重检在后');
  assert.ok(firstCreateAt > recheckAt, '重检必须在写第一张单之前');

  // 行号用 Excel 行号（报错可定位），不能拿明细下标
  assert.match(recheck, /lineNo: entry\.lineRowNos\[index\] \?\? item\.lineNo,/, '报错行号用 Excel 行号');
  assert.match(code, /lineRowNos: number\[\];/, 'prepared 条目要带 Excel 行号');
});

// ================================================================ 3. search-cache 后台校正与 ensureFresh

test('v2.2.12 #3 search-cache：后台校正丢弃「排定后新起的前台刷新」的旧快照', () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));
  const schedule = sliceBetween(code, 'function scheduleBackgroundReload<T>(', 'async function refreshProducts');

  assert.match(schedule, /const scheduledBy = state\.refreshing;/, '排定时要记下在途刷新句柄');
  assert.match(
    schedule,
    /if \(state\.refreshing !== null && state\.refreshing !== scheduledBy\) return;/,
    '回调里遇到新起的前台刷新要在提交前丢弃',
  );
  const generationGuard = schedule.indexOf('generation !== state.generation');
  const refreshingGuard = schedule.indexOf('state.refreshing !== null && state.refreshing !== scheduledBy');
  assert.ok(generationGuard > 0 && refreshingGuard > generationGuard, '代次校验在前，刷新归属校验紧随其后');
});

test('v2.2.12 #3 search-cache：refresh 回报是否提交，ensureFresh 补刷一次、再回退脱离副本', async () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));

  for (const [name, end] of [
    ['refreshProducts', 'async function refreshCustomers'],
    ['refreshCustomers', 'async function refreshSuppliers'],
    ['refreshSuppliers', 'async function ensureFresh'],
  ] as const) {
    const body = sliceBetween(code, `async function ${name}(`, end);
    assert.match(body, /\): Promise<boolean> \{/, `${name} 要回报是否提交`);
    assert.match(body, /if \(!current\(\)\) return false;/, `${name} 被代次/归属校验丢弃时 returns false`);
    assert.match(body, /\n  return true;\n\}/, `${name} 真正写入后 return true`);
  }

  assert.match(code, /refreshing: Promise<boolean> \| null;/, '单飞句柄的类型要带提交结果');

  const ensure = sliceBetween(code, 'async function ensureFresh<T>(', 'export async function getProductSearchRows');
  assert.match(
    ensure,
    /const committed = await state\.refreshing;/,
    '要读这一轮是否真的提交',
  );
  assert.match(ensure, /if \(committed && caches\.get\(schema\) === state\) return state;/, '提交成功且归属未变才直接返回');
  assert.match(ensure, /let target = caches\.get\(schema\);\s*if \(!target\) \{\s*target = emptyState<T>\(\);\s*touchSchemaCache\(caches, schema, target\);\s*\}/, '否则针对当前登记的 state（被驱逐则新建并注册）补刷');
  assert.match(ensure, /const retried = await target\.refreshing;/, '补刷同样走单飞');
  assert.match(ensure, /const currentShared = caches\.get\(schema\);\s*const fallback = currentShared \? cloneState\(currentShared\) : emptyState<T>\(\);/, '补刷仍不成功就回退脱离副本');
  assert.match(ensure, /detachedStates\.add\(fallback\);/, '回退副本要标脱离，避免排后台校正');
  assert.match(ensure, /await refresh\(schema, fallback, undefined, fallbackCaches\);/, '回退副本用本地的登记表刷新');
  assert.match(ensure, /return fallback;/, '回退副本作为本次调用的结果返回');
  // 不能出现「不管结果都返回旧 state」
  assert.doesNotMatch(ensure, /await state\.refreshing;\s*return state;/, '旧写法（await 后无条件 return state）必须去掉');
});

// ================================================================ 4. 进货视图 purchases.view

test('v2.2.12 #4 PurchasesView：补 purchases.view（初始子标签 / 列表请求 / 子标签显隐与切换）', () => {
  const code = codeOnly(read('../src/components/modules/PurchasesView.tsx'));

  assert.match(code, /const canViewPurchases = hasUserPermission\(currentUser, 'purchases\.view'\);/, '要有 purchases.view 开关');
  assert.match(
    code,
    /useState<'orders' \| 'suppliers' \| 'returns'>\(\(\) => \(\s*hasUserPermission\(currentUser, 'purchases\.view'\) \? 'orders' : hasUserPermission\(currentUser, 'suppliers\.view'\) \? 'suppliers' : 'orders'\s*\)\);/,
    '无进货查看权时落到第一个可见子标签（有 suppliers.view 就直接进供应商页）',
  );

  const loadOrders = sliceBetween(code, 'const loadOrders = useCallback(async () => {', 'orderListAbortRef.current?.abort();');
  assert.match(loadOrders, /if \(!canViewPurchases\) return;/, '无权限不发进货单列表请求');
  assert.match(code, /\}, \[page, pageSize, submittedOrderFilters, currentUser, canViewPurchases\]\);/, '权限变化要重跑 loadOrders');

  const switchFn = sliceBetween(code, 'const switchSubTab = useCallback(', 'setSubTab(next);');
  assert.match(switchFn, /if \(next === 'orders' && !\(canViewPurchases \|\| canCreatePurchase\)\) return;/, '无权时拦住进货单子标签');
  assert.match(switchFn, /if \(next === 'returns' && !\(canViewPurchases \|\| canCreatePurchase\)\) return;/, '无权时拦住采购退货子标签');

  assert.match(
    code,
    /\{\(canViewPurchases \|\| canCreatePurchase\) && \(\s*<button[\s\S]*?进货入库单/,
    '进货入库单标签按查看/开单权限显隐',
  );
  assert.match(
    code,
    /\{\(canViewPurchases \|\| canCreatePurchase\) && \(\s*<button[\s\S]*?采购退货/,
    '采购退货标签按查看/开单权限显隐',
  );
});

test('v2.2.12 #4 PurchaseReturnManager：补 purchases.view（列表请求与 loading 初值）', () => {
  const code = codeOnly(read('../src/components/modules/PurchaseReturnManager.tsx'));

  assert.match(code, /const canViewPurchases = hasUserPermission\(currentUser, 'purchases\.view'\);/, '要有 purchases.view 开关');
  assert.match(code, /const \[loading, setLoading\] = useState\(canViewPurchases\);/, '无权限时 loading 初始为 false，不显示假加载态');
  const loadList = sliceBetween(code, 'const loadList = useCallback(async () => {', 'listRequestRef.current?.controller.abort();');
  assert.match(loadList, /if \(!canViewPurchases\) \{ setLoading\(false\); return; \}/, '无权限不发退货列表请求');
  assert.match(code, /\}, \[page, pageSize, canViewPurchases\]\);/, '权限变化要重跑 loadList');
});

// ================================================================ 5. 资金视图 finance.view

test('v2.2.12 #5 FinanceView：补 finance.view（对账/流水入口、三路查询、筛选区）', () => {
  const code = codeOnly(read('../src/components/modules/FinanceView.tsx'));

  assert.match(code, /const canViewFinance = hasUserPermission\(currentUser, 'finance\.view'\);/, '要有 finance.view 开关');
  assert.match(code, /const canViewCustomerRecon = canViewFinance && canViewCustomerDebt;/, '客户对账要同时有 finance.view 与客户欠款权限');
  assert.match(code, /const canViewSupplierRecon = canViewFinance && canViewSupplierDebt;/, '供应商对账同上');

  // 入口
  assert.match(code, /\.\.\.\(canViewCustomerRecon \? \[\{ key: 'customer-recon'/, '客户对账入口按组合权限显隐');
  assert.match(code, /\.\.\.\(canViewSupplierRecon \? \[\{ key: 'supplier-recon'/, '供应商对账入口按组合权限显隐');
  assert.match(code, /\.\.\.\(canViewFinance \? \[\{ key: 'flows' as FinanceSection, label: '资金流水' \}\] : \[\]\)/, '资金流水入口只在能看资金时显示');

  // 渲染条件
  assert.match(code, /\{section === 'customer-recon' && canViewCustomerRecon && \(/, '客户对账渲染同样按组合权限');
  assert.match(code, /\{section === 'supplier-recon' && canViewSupplierRecon && \(/, '供应商对账渲染同样按组合权限');

  // 查询闸门
  const loadTransfers = sliceBetween(code, 'const loadTransfers = useCallback(async () => {', 'const seq = ++transferSeq.current;');
  assert.match(loadTransfers, /if \(!canViewFinance\) return;/, '无权限不发转账列表请求');
  const loadFlows = sliceBetween(code, 'const loadFlows = useCallback(async () => {', 'const id = ++flowSeq.current;');
  assert.match(loadFlows, /if \(!canViewFinance\) return;/, '无权限不发流水请求');

  // 切栏兜底：无权停留在当前子标签时自动回落到首个可见子标签
  assert.match(code, /const isCurrentSectionAllowed = checkFinanceSectionAccess\(section, sectionPerms\);[\s\S]*if \(!isCurrentSectionAllowed\) \{\s*setSection\(firstVisibleSection\);/, '无权时自动回落到首个可见子标签');

  // 筛选区只在能看时渲染，新增按钮保留
  assert.match(code, /\{canViewFinance && \(<>\s*<select\s*value=\{flowAccFilter\}/, '无权限隐藏流水筛选条件');
  const otherInButton = sliceBetween(code, "{section === 'other-in' && canRecordFinance && (", "</button>");
  assert.match(otherInButton, /新增其他收入/, '新增其他收入按钮保留');
  assert.match(code, /canViewFinance \? '暂无资金流水' : canRecordFinance \? '当前账号无查看资金流水权限，可通过上方按钮记一笔收支' : '当前账号无查看资金流水权限'/, '空态给出引导');
  assert.match(code, /canViewFinance \? '暂无转账记录' : canRecordFinance \? '当前账号无查看转账记录权限，可通过上方按钮发起账户转账' : '当前账号无查看转账记录权限'/, '转账空态给出引导');
});

test('v2.2.12 #5 ErpWorkspace：悬浮资金菜单的对账/流水入口按 finance.view 显隐', () => {
  const code = codeOnly(read('../src/components/ErpWorkspace.tsx'));

  assert.match(code, /const canViewFinance = hasUserPermission\(currentUser, 'finance\.view'\);/, '要有 finance.view 开关');
  assert.match(
    code,
    /const canCustomerRecon = canViewFinance && hasUserPermission\(currentUser, 'sensitive\.customerDebt'\);/,
    '客户对账入口要 finance.view + 客户欠款',
  );
  assert.match(
    code,
    /const canSupplierRecon = canViewFinance && hasUserPermission\(currentUser, 'sensitive\.supplierDebt'\);/,
    '供应商对账入口要 finance.view + 供应商欠款',
  );
  assert.match(
    code,
    /\{canViewFinance && \(\s*<button type="button" onClick=\{\(\) => openFinance\('flows'\)\}/,
    '「资金流水」入口只在能看资金时渲染',
  );
});

// ================================================================ 6. 收付款单 finance.view

test('v2.2.12 #6 FinanceOrderManager：补 finance.view（列表/详情请求、筛选区、空态）', () => {
  const code = codeOnly(read('../src/components/modules/FinanceOrderManager.tsx'));

  assert.match(code, /const canViewFinance = hasUserPermission\(currentUser, 'finance\.view'\);/, '要有 finance.view 开关');
  const loadList = sliceBetween(code, 'const loadList = useCallback(async () => {', 'const seq = ++listSeq.current;');
  assert.match(loadList, /if \(!canViewFinance\) return;/, '无权限不发收付款单列表请求');
  const openDetail = sliceBetween(code, 'async function openDetail(id: string) {', 'const seq = ++detailSeq.current;');
  assert.match(openDetail, /if \(!canViewFinance\) return;/, '无权限不发详情请求');

  assert.match(
    code,
    /\{canViewFinance && \(\s*<div className="px-4 py-2\.5 border-b border-slate-200/,
    '无权限隐藏列表筛选区',
  );
  const toolbar = sliceBetween(code, '{canMutate && <button', '<Download');
  assert.match(toolbar, /canMutate && <button/, '新增按钮仍按 finance.collect / finance.pay 控制');
  assert.doesNotMatch(toolbar, /canViewFinance/, '工具栏不能依赖查看权限');
  assert.match(
    code,
    /canViewFinance \? `暂无\$\{docLabel\}数据` : canMutate \? `当前账号无查看\$\{docLabel\}权限，可通过上方按钮新增\$\{docLabel\}` : `当前账号无查看\$\{docLabel\}权限`/,
    '空态按权限给出引导',
  );
});

// ================================================================ 7. 客户排行缓存版本键

test('v2.2.12 #7 customerNameRanks：缓存版本键带上 generation', () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));
  const ranks = sliceBetween(code, 'export async function customerNameRanks');

  assert.match(
    ranks,
    /const version = `\$\{state\.generation\}:\$\{state\.maxUpdatedAt\}:\$\{state\.count\}:\$\{state\.loadedAt\}:\$\{state\.rows\.size\}`;/,
    '版本键必须含 generation（只改代次不变水位的提交也能让旧排行失效）',
  );
  assert.match(
    ranks,
    /if \(customerCaches\.get\(schema\) === state\) touchSchemaCache\(customerRankCache, schema, \{ version, rank \}\);/,
    '仍只回写当前登记的 state',
  );
});

// ================================================================ 8. 客户导入 HTTP 状态

test('v2.2.12 #8 客户导入：全部批次失败回 400，只有真的提交过批次才回 207', () => {
  const code = codeOnly(read('../src/app/api/customers/import/route.ts'));

  assert.match(code, /let committedBatches = 0;/, '要统计真正提交成功的批次数');
  const createBatch = sliceBetween(code, 'createdCount += result.created;', '} catch (err) {');
  assert.match(createBatch, /committedBatches \+= 1;/, '新增批次提交成功后递增');
  const updateBatch = sliceBetween(code, 'updatedCount += batch.length;', '} catch (err) {');
  assert.match(updateBatch, /committedBatches \+= 1;/, '更新批次提交成功后递增');

  assert.match(code, /const partial = failedBatches\.length > 0 && committedBatches > 0;/, '部分成功要有批次真的落库');
  assert.match(code, /const failedEntirely = failedBatches\.length > 0 && committedBatches === 0;/, '全败要单独判定');
  assert.match(code, /status: partial \? 207 : failedEntirely \? 400 : 200/, '全败回 400');
  assert.match(code, /全部批次导入失败，未写入任何客户/, '全败提示要说清一张都没写');
  assert.match(code, /部分批次导入失败（成功批次已保留/, '部分成功的提示保留');
});
