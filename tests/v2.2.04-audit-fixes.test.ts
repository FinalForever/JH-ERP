// v2.2.04 回归：本批 8 项里的服务端与 Web 前端部分（第 1–7 项）
//
// 1. `search-cache.ts`：`refreshProducts / refreshCustomers / refreshSuppliers` 只在真的写了缓存
//    （needFull 或增量分支）时 `generation += 1`，无变更查询不推进代次；定期全量校正的
//    `scheduleBackgroundReload` 调度挪到前台提交（水位 / 行数 / 代次）之后。
// 2. `POST /api/sales` 与 `PUT /api/sales/[id]`：`SALE` 单逐行核 `sensitive.belowPurchase`
//    （折后基础单位成交价 = unitPrice × 行折扣 × 单据折扣 ÷ 换算率），违规 403 且不回传进货价。
// 3. `FinanceView.loadFlows`：`direction` 只在 `section === 'flows'` 时带上。
// 4. `FinanceView`：发起流水请求前与切换 section 时同步清空 flows / total / totalPages / summary。
// 5. `PlatformBackupSettings`：`loaded` 守卫，读取失败时禁用保存并给「重新读取」入口。
// 6. `ReconciliationView`：打印 / 分享账单只在 `detailTab === 'ledger'` 显示，切到 unpaid 关闭分享弹窗。
// 7. `PaperPrinterSettings`：`loaded` 守卫（refresh 成功才置 true），save 入口与按钮同时校验。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { getProductSearchRows } from '../src/lib/search-cache';
import { calculateOrderLineTotals } from '../src/lib/order-units';
import {
  BELOW_PURCHASE_PERMISSION,
  BelowPurchasePriceError,
  belowPurchaseEffectiveUnitPrice,
  firstBelowPurchaseLineNo,
} from '../src/lib/below-purchase-guard';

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

// ================================================================ 1. search-cache 只在写入时推进代次

type RowClient = NonNullable<Parameters<typeof getProductSearchRows>[1]>;

function makeProductClient(rows: Array<{ id: string; updatedAt: Date }>, fingerprint: () => { m: Date | null; c: bigint }) {
  const findMany = async () => rows.map((row) => ({
    id: row.id,
    name: `商品${row.id}`,
    spec: null,
    pinyin: null,
    skuCode: null,
    barcode: null,
    brand: null,
    category: null,
    supplierName: null,
    weight: null,
    origin: null,
    taxCode: null,
    remark: null,
    isActive: true,
    updatedAt: row.updatedAt,
    variants: [],
  }));
  const client = {
    $queryRawUnsafe: async () => [fingerprint()],
    product: { findMany },
    customer: { findMany: async () => [] },
    supplier: { findMany: async () => [] },
  };
  return { client: client as unknown as RowClient, findMany };
}

test('v2.2.04 #1 无变更查询不重复读明细、不推进 generation，只有真的写了缓存才 +1', async () => {
  const schema = 'jh_t_v2204_generation_stable';
  const updatedAt = new Date('2026-12-01T00:00:00.000Z');
  let fp = { m: updatedAt as Date | null, c: 2n };
  const rows = [{ id: 'p1', updatedAt }, { id: 'p2', updatedAt }];
  const { client, findMany } = makeProductClient(rows, () => fp);

  const holder = (globalThis as unknown as {
    __jhErpSearchCache: { productCaches: Map<string, { generation: number; count: number; maxUpdatedAt: number }> };
  }).__jhErpSearchCache;
  assert.ok(holder, '缓存注册表挂在 globalThis.__jhErpSearchCache 上');

  let findManyCalls = 0;
  const countingClient = {
    ...(client as unknown as Record<string, unknown>),
    product: { findMany: async () => { findManyCalls += 1; return findMany(); } },
  } as unknown as RowClient;

  const first = await getProductSearchRows(schema, countingClient);
  assert.equal(first.length, 2, '首次全量加载读到 2 行');
  assert.equal(findManyCalls, 1);

  // v2.2.11：注入事务 client 的刷新只作用于克隆副本，不再回写进程级共享缓存。
  // 这里把这次查询看到的快照登记成共享基线（等价于期间有一次非事务查询刷新过缓存），
  // 后面的调用才会真的以它为增量起点，代次也才有观测对象。
  const baseline = {
    rows: new Map(first.map((entry) => [entry.id, entry])),
    maxUpdatedAt: updatedAt.getTime(),
    count: 2,
    loadedAt: Date.now(),
    refreshing: null,
    generation: 5,
    backgroundReload: null,
  };
  holder.productCaches.set(schema, baseline as unknown as { generation: number; count: number; maxUpdatedAt: number });

  // 指纹没变：仍要读一次指纹，但不得再读明细、不得推进代次
  const unchanged = await getProductSearchRows(schema, countingClient);
  assert.equal(unchanged.length, 2);
  assert.equal(findManyCalls, 1, '无变更时不应重读明细');
  assert.equal(baseline.generation, 5, '无变更查询不能推进 generation（否则下游记忆化每次轮询都失效）');

  // 指纹前进：走增量分支，读一次明细
  fp = { m: new Date('2026-12-02T00:00:00.000Z'), c: 2n };
  rows[0] = { id: 'p1', updatedAt: new Date('2026-12-02T00:00:00.000Z') };
  const incremental = await getProductSearchRows(schema, countingClient);
  assert.equal(findManyCalls, 2, '增量分支要读一次明细');
  assert.ok(incremental.some((entry) => entry.id === 'p1'));
  // v2.2.11：事务内这份结果不回写共享基线，共享缓存的代次只由非事务查询推进
  assert.equal(baseline.generation, 5, '事务内的刷新不能推进共享代次');

  holder.productCaches.delete(schema);
});

test('v2.2.04 #1 三份索引的 generation 递增都在 changed 守卫里，定期校正挪到前台提交之后', () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));
  for (const fn of ['refreshProducts', 'refreshCustomers', 'refreshSuppliers'] as const) {
    const body = sliceBetween(code, `async function ${fn}(`, '\nasync function ');
    assert.match(body, /const incremental = !needFull && \(fp\.m > state\.maxUpdatedAt \|\| fp\.c !== state\.count\);/, `${fn} 缺增量分支判定`);
    assert.match(body, /const changed = needFull \|\| incremental;/, `${fn} 缺 changed 判定`);
    assert.match(body, /\} else if \(incremental\) \{/, `${fn} 的增量分支要复用同一个判定`);
    const genAt = body.indexOf('if (changed) state.generation += 1;');
    const watermarkAt = body.indexOf('state.maxUpdatedAt = fp.m;');
    const countAt = body.indexOf('state.count = fp.c;');
    const reloadAt = body.indexOf('now - state.loadedAt > FULL_RELOAD_MS');
    assert.ok(genAt > 0, `${fn} 缺 if (changed) state.generation += 1;`);
    assert.ok(watermarkAt > genAt && countAt > genAt, `${fn} 的水位 / 行数要在代次之后提交`);
    assert.ok(reloadAt > countAt, `${fn} 的定期全量校正要挪到前台提交之后调度`);
    // 门前不能再有「先调度后台校正」的老写法
    assert.ok(body.indexOf('scheduleBackgroundReload') > countAt, `${fn} 的后台校正调度必须在 count 之后`);
  }
  assert.doesNotMatch(code, /state\.count = fp\.c;\s*state\.generation \+= 1;/, '旧的「每次都递增」写法应已移除');
});

// ================================================================ 2. 低于进货价开单权限

test('v2.2.04 #2 折后基础单位成交价：换算率参与，容差内不算低于，进货价未设置跳过', () => {
  // 按箱开单：单价 120/箱、换算率 12 → 每基本单位 10
  assert.equal(belowPurchaseEffectiveUnitPrice({ unitPrice: 120, unitRate: 12, discountPercent: 100 }, 100), 10);
  // 行折扣 90% + 单据折扣 90% → 120 × 0.9 × 0.9 ÷ 12 = 8.1
  assert.ok(Math.abs(belowPurchaseEffectiveUnitPrice({ unitPrice: 120, unitRate: 12, discountPercent: 90 }, 90) - 8.1) < 1e-9);

  // 单价 10 = 进货价 10：不算低于
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 1, unitPrice: 10, unitRate: 1, discountPercent: 100, purchasePrice: 10 }], 100), null);
  // 单据折扣 90% 把它压到 9 → 低于 10
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 1, unitPrice: 10, unitRate: 1, discountPercent: 100, purchasePrice: 10 }], 90), 1);
  // 进货价 0 / 未设置：跳过
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 1, unitPrice: 0.01, unitRate: 1, discountPercent: 100, purchasePrice: 0 }], 100), null);
  // 返回第一条违规行号（不是最后一条）
  const lines = [
    { lineNo: 1, unitPrice: 20, unitRate: 1, discountPercent: 100, purchasePrice: 10 },
    { lineNo: 2, unitPrice: 5, unitRate: 1, discountPercent: 100, purchasePrice: 10 },
    { lineNo: 3, unitPrice: 1, unitRate: 1, discountPercent: 100, purchasePrice: 10 },
  ];
  assert.equal(firstBelowPurchaseLineNo(lines, 100), 2);
  // 浮点噪声（10 - 1e-9）不判违规
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 1, unitPrice: 9.999999999, unitRate: 1, discountPercent: 100, purchasePrice: 10 }], 100), null);
  assert.equal(BELOW_PURCHASE_PERMISSION, 'sensitive.belowPurchase');
});

test('v2.2.04 #2 403 文案只带行号，不回传进货价数值', () => {
  const err = new BelowPurchasePriceError(3);
  assert.equal(err.message, '第 3 行折后单价低于进货价，您没有低于进货价开单权限');
  assert.equal(err.name, 'BelowPurchasePriceError');
  assert.ok(err instanceof Error);
});

test('v2.2.04 #2 折后基础单位成交价与实际行金额同口径', () => {
  // 行金额 = qty × unitPrice × 行折扣；单据折扣在合计处再乘一次；基本数量 = qty × unitRate。
  // 所以「每基本单位成交价 × 基本数量」必须等于折后的行金额（否则守卫与真正收的钱不是一个口径）。
  const line = calculateOrderLineTotals({ qty: 3, unitRate: 12, unitPrice: 120, discountPercent: 90, lineNo: 1 });
  const effective = belowPurchaseEffectiveUnitPrice({ unitPrice: 120, unitRate: 12, discountPercent: 90 }, 95);
  const orderDiscounted = line.amount * 0.95;
  assert.ok(Math.abs(effective * line.baseQty - orderDiscounted) < 1e-6, '守卫口径必须等于实际折后成交额 ÷ 基本数量');
});

test('v2.2.04 #2 开单接口：SALE 单逐行核 sensitive.belowPurchase，违规回 403', () => {
  const code = codeOnly(read('../src/app/api/sales/route.ts'));
  assert.match(code, /import \{ BELOW_PURCHASE_PERMISSION, BelowPurchasePriceError, firstBelowPurchaseLineNo \} from '@\/lib\/below-purchase-guard';/);
  assert.match(code, /const canBelowPurchase = hasPermission\(auth\.user, BELOW_PURCHASE_PERMISSION\);/, '开单要查 sensitive.belowPurchase');

  const guard = sliceBetween(code, "if (d.orderType === 'SALE' && !canBelowPurchase) {", 'const goodsAmount');
  assert.match(guard, /firstBelowPurchaseLineNo\(/, '缺逐行核算');
  assert.match(guard, /purchasePrice: Number\(linePurchasePrices\[idx\] \?\? 0\)/, '进货价要按行取（商品或规格档案）');
  assert.match(guard, /d\.discountPercent,/, '单据折扣要参与核算');
  assert.match(guard, /if \(belowLineNo !== null\) throw new BelowPurchasePriceError\(belowLineNo\);/, '违规要抛出 403 错误');

  // 逐行收集进货价（与 resolvedItems 同下标）
  assert.match(code, /const linePurchasePrices: number\[\] = \[\];/);
  assert.match(code, /linePurchasePrices\.push\(Number\(unitVariant\?\.purchasePrice \?\? unitProduct\?\.purchasePrice \?\? 0\)\);/);

  // 只有 SALE 拦：RETURN 退货单 / QUOTE 报价单沿用原口径（不改销售毛利、不改库存）
  assert.doesNotMatch(code, /if \(d\.orderType !== 'RETURN' && !canBelowPurchase\)/, '不能顺手把退货单也拦掉');
  assert.match(code, /if \(err instanceof BelowPurchasePriceError\) \{\s*return NextResponse\.json\(\{ error: err\.message \}, \{ status: 403 \}\);/, '要回 403 而不是 400');
});

test('v2.2.04 #2 改单接口：SALE 单同样核，违规回 403', () => {
  const code = codeOnly(read('../src/app/api/sales/[id]/route.ts'));
  assert.match(code, /import \{ BELOW_PURCHASE_PERMISSION, BelowPurchasePriceError, firstBelowPurchaseLineNo \} from '@\/lib\/below-purchase-guard';/);
  assert.match(code, /const canBelowPurchase = hasPermission\(auth\.user, BELOW_PURCHASE_PERMISSION\);/, '改单要查 sensitive.belowPurchase');

  const guard = sliceBetween(code, "if (oldOrder.orderType === 'SALE' && !canBelowPurchase) {", 'const freightAmount');
  assert.match(guard, /firstBelowPurchaseLineNo\(/, '缺逐行核算');
  assert.match(guard, /variantMap\.get\(item\.variantId\)\?\.purchasePrice/, '有规格取规格进货价');
  assert.match(guard, /stockMap\.get\(item\.productId\)\?\.unitConfig\.purchasePrice/, '无规格取商品进货价');
  assert.match(guard, /discountPercent,\s*\);\s*if \(belowLineNo !== null\) throw new BelowPurchasePriceError\(belowLineNo\);/, '违规要抛出 403 错误');
  assert.match(code, /if \(err instanceof BelowPurchasePriceError\) \{\s*return NextResponse\.json\(\{ error: err\.message \}, \{ status: 403 \}\);/, '要回 403 而不是 400');
});

// ================================================================ 3. FinanceView 方向筛选只属于资金流水

test('v2.2.04 #3 FinanceView：direction 只在「资金流水」栏带上', () => {
  const code = codeOnly(read('../src/components/modules/FinanceView.tsx'));
  const loadFlows = sliceBetween(code, 'const loadFlows = useCallback(async () => {', 'useEffect(() => {\n    if (section === \'flows\'');
  assert.match(
    loadFlows,
    /if \(section === 'flows' && submittedFlowFilters\.direction\) sp\.set\('direction', submittedFlowFilters\.direction\);/,
    'direction 必须绑在 section === flows 上',
  );
  assert.doesNotMatch(loadFlows, /^\s*if \(submittedFlowFilters\.direction\) sp\.set\('direction'/m, '旧的无条件 direction 已移除');
});

// ================================================================ 4. FinanceView 切栏清空流水

test('v2.2.04 #4 FinanceView：发起流水请求前与切栏时同步清空 flows / total / totalPages / summary', () => {
  const code = codeOnly(read('../src/components/modules/FinanceView.tsx'));
  const loadFlows = sliceBetween(code, 'const loadFlows = useCallback(async () => {', 'useEffect(() => {\n    if (section === \'flows\'');
  const fetchAt = loadFlows.indexOf('const res = await fetchJson<{ items?: FlowItem[]');
  assert.ok(fetchAt > 0, '找不到 /api/finance 流水请求');
  const beforeFetch = loadFlows.slice(0, fetchAt);
  for (const call of [
    'setFlows([]);',
    'setFlowTotal(0);',
    'setFlowTotalPages(1);',
    'setFlowSummary({ totalIn: 0, totalOut: 0, netAmount: 0 });',
  ]) {
    assert.ok(beforeFetch.includes(call), `发起流水请求前缺 ${call}`);
  }

  const navButton = sliceBetween(code, 'const active = section === t.key;', 'className={`min-h-10');
  const setSectionAt = navButton.indexOf('setSection(t.key);');
  assert.ok(setSectionAt > 0, '切栏按钮要 setSection');
  for (const call of ['setFlows([]);', 'setFlowTotal(0);', 'setFlowTotalPages(1);']) {
    const at = navButton.indexOf(call);
    assert.ok(at > 0 && at < setSectionAt, `切栏时要在 setSection 之前清空：${call}`);
  }
  assert.ok(navButton.indexOf('setFlowSummary({ totalIn: 0, totalOut: 0, netAmount: 0 });') < setSectionAt, '切栏时要清空合计');
});

// ================================================================ 5. PlatformBackupSettings loaded 守卫

test('v2.2.04 #5 PlatformBackupSettings：读取成功才 loaded，未读取时禁用保存并给重读入口', () => {
  const code = codeOnly(read('../src/components/superadmin/PlatformBackupSettings.tsx'));
  assert.match(code, /const \[loaded, setLoaded\] = useState\(false\);/, '缺 loaded 状态（初始 false）');

  const load = sliceBetween(code, 'const load = useCallback(async () => {', 'useEffect(() =>');
  const setSettingsAt = load.indexOf('setSettings(data.settings as PlatformRuntimeSettings);');
  const loadedAt = load.indexOf('setLoaded(true);');
  assert.ok(setSettingsAt > 0, 'load 成功要写 settings');
  assert.ok(loadedAt > setSettingsAt, 'setLoaded(true) 必须在成功写 settings 之后');
  const catchBlock = sliceBetween(load, '} catch (cause) {', '} finally {');
  assert.doesNotMatch(catchBlock, /setLoaded\(true\)/, '读取失败不能置 loaded');

  const save = sliceBetween(code, 'async function save(event: FormEvent<HTMLFormElement>) {', 'if (savingBusyRef.current) return;');
  assert.match(save, /if \(!loaded\) \{/, 'save 入口要校验 !loaded');
  assert.match(save, /return;/, '未读取时要直接返回（不能发 PATCH）');

  assert.match(code, /<button type="submit" disabled=\{saving \|\| !loaded\}/, '保存按钮要 disabled 掉 !loaded');
  const banner = sliceBetween(code, '{!loaded && (', ')}');
  assert.match(banner, /重新读取/, '表单区域要展示「重新读取」按钮');
  assert.match(banner, /role="alert"/, '表单区域要展示错误提示');
});

// ================================================================ 6. ReconciliationView 打印 / 分享只在流水对账

test('v2.2.04 #6 ReconciliationView：打印与分享账单只在 ledger 显示，切到 unpaid 关闭分享弹窗', () => {
  const code = codeOnly(read('../src/components/modules/ReconciliationView.tsx'));

  const ledgerButtons = sliceBetween(code, "{detailTab === 'ledger' && (", '{canExportFinance &&');
  assert.match(ledgerButtons, /onClick=\{handlePrintStatement\}/, '打印按钮要在 ledger 条件里');
  assert.match(ledgerButtons, /分享账单/, '分享账单按钮要在 ledger 条件里');

  // 导出按钮不受影响（仍在条件之外）
  const afterLedger = code.slice(code.indexOf('{canExportFinance && <button'));
  assert.match(afterLedger, /导出/, '导出按钮保留');

  const unpaidTab = sliceBetween(code, "setDetailTab('unpaid');", 'className={`pb-2 font-medium border-b-2 transition');
  assert.match(unpaidTab, /setShareOpen\(false\);/, '切到欠款单据要关闭分享弹窗');
});

// ================================================================ 7. PaperPrinterSettings loaded 守卫

test('v2.2.04 #7 PaperPrinterSettings：refresh 成功才 loaded，save 入口与按钮同时校验', () => {
  const code = codeOnly(read('../src/components/print/PaperPrinterSettings.tsx'));
  assert.match(code, /const \[loaded, setLoaded\] = useState\(false\);/, '缺 loaded 状态（初始 false）');

  const refresh = sliceBetween(code, 'const refresh = useCallback(async (activeBridge: DesktopPrinterBridge) => {', 'useEffect(() => {');
  const setMappingsAt = refresh.indexOf('setMappings({ ...EMPTY_MAPPINGS, ...(result.printerMappings || {}) });');
  const loadedAt = refresh.indexOf('setLoaded(true);');
  assert.ok(setMappingsAt > 0, 'refresh 成功要写 mappings');
  assert.ok(loadedAt > setMappingsAt, 'setLoaded(true) 必须在成功写 mappings 之后');
  const catchBlock = sliceBetween(refresh, '} catch (err) {', '} finally {');
  assert.doesNotMatch(catchBlock, /setLoaded\(true\)/, '读取失败不能置 loaded');

  const save = sliceBetween(code, 'async function save() {', 'if (saveBusyRef.current) return;');
  assert.match(save, /if \(!loaded\) \{/, 'save 入口要校验 !loaded');
  assert.match(code, /disabled=\{saving \|\| loading \|\| !loaded\}/, '保存按钮要 disabled 掉 !loaded');
});
