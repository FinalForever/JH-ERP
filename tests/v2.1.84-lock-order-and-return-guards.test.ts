import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { UserRole } from '../src/generated/prisma/enums';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '../src/lib/security';
import { AllocationRetryError, isRetryableAllocationError, withAllocationRetry } from '../src/lib/payment-allocation';

/**
 * v2.1.84 单测：咨询锁与行锁顺序、采购退货锁覆盖复查与幂等脱敏、全表重算只读不锁、前端首载兜底
 *
 *  1. `jh-erp:product-identity-unique` 等全局/表级咨询锁**一律先于行锁**：商品改档不再「先 products FOR UPDATE、
 *     再取咨询锁」，销售开单在锁 customers 之前就把自动建品要用的咨询锁取到；全库巡检钉住「任何一条咨询锁
 *     都不晚于同一文件里的任何一条 `FOR UPDATE`」。
 *  2. `POST /api/purchases/returns` 套 `withAllocationRetry`，并在锁完单据/供应商后重查 FIFO 候选集，
 *     发现未锁单据就抛 `AllocationRetryError` 整笔重跑——不再「持供应商锁反向抢 purchase_orders 行锁」。
 *  3. 幂等快路径与正常返回/异常重放用同一套 `serializeForRole(..., PURCHASE_SERIALIZATION_OPTIONS)`：
 *     员工（无 `sensitive.purchasePrice`）在重放响应里也看不到进货单价。
 *  4. `customers/recalc-debt` 的 `dryRun=1` 不再 `FOR UPDATE OF c`（只读预览不阻塞开单/收款），正式执行按
 *     `ORDER BY c.id` 取锁。
 *  5. `DashboardView` 与 `PurchasesView.loadSuppliers` 改用 `fetchJson`，首载/刷新失败有明确提示与重试，
 *     不再白屏卡在加载中，也不静默清空供应商列表。
 *
 * 锁序正确性只能钉在源码形态上（行为测试测不出 AB/BA），再由 PGlite 真库集成测试
 * `tests/v2.1.84-purchase-return-lock-retry-integration.test.ts` 证明这些语句在真实 PostgreSQL 上可执行、
 * 复查生效且整笔回滚/重试不留下半笔账。
 */

const productDetail = readFileSync('src/app/api/products/[id]/route.ts', 'utf8');
const salesCreate = readFileSync('src/app/api/sales/route.ts', 'utf8');
const salesUpdate = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');
const productAutoCreate = readFileSync('src/lib/sales-product-autocreate.ts', 'utf8');
const purchaseReturn = readFileSync('src/app/api/purchases/returns/route.ts', 'utf8');
const recalcDebt = readFileSync('src/app/api/customers/recalc-debt/route.ts', 'utf8');
const dashboardView = readFileSync('src/components/modules/DashboardView.tsx', 'utf8');
const purchasesView = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

/** 只统计真正发出的 SQL 行锁，注释里提到的 `FOR UPDATE` 不算 */
function sqlForUpdateLines(source: string): number[] {
  return source
    .split('\n')
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .filter(({ line }) => line.includes('FOR UPDATE'))
    .map(({ index }) => index);
}

// ---------------------------------------------------------------- 1. 咨询锁先于行锁

test('商品改档 PATCH：身份咨询锁在 products FOR UPDATE 之前，且是事务里的第一把锁', () => {
  const patchStart = indexOfOrFail(productDetail, 'export async function PATCH', 'PATCH 函数');
  const txStart = indexOfOrFail(productDetail.slice(patchStart), 'await prisma.$transaction(async (tx) => {', '改档事务') + patchStart;
  const advisory = indexOfOrFail(productDetail, 'pg_advisory_xact_lock(hashtext(${identityLockName}))', '身份咨询锁');
  const rowLock = indexOfOrFail(productDetail, 'FROM products WHERE id = ${id} FOR UPDATE', '商品行锁');

  assert.ok(txStart < advisory, '咨询锁必须在改档事务内（pg_advisory_xact_lock 随事务结束释放）');
  assert.ok(advisory < rowLock, '咨询锁必须先于 products FOR UPDATE（旧代码相反，会与开单自动建品 AB/BA 死锁）');
  const patchLines = productDetail.split('\n');
  const advisoryLine = patchLines.findIndex((line) => line.includes('pg_advisory_xact_lock'));
  const firstRowLockLine = patchLines.findIndex((line) => {
    const trimmed = line.trim();
    return !trimmed.startsWith('//') && !trimmed.startsWith('*') && line.includes('FOR UPDATE');
  });
  assert.ok(advisoryLine >= 0 && firstRowLockLine >= 0);
  assert.ok(advisoryLine < firstRowLockLine, '注释里提到 FOR UPDATE 不算，真正的行锁也必须在咨询锁之后');
  assert.equal(
    productDetail.split('pg_advisory_xact_lock').length - 1,
    1,
    '同一事务里只取一次身份咨询锁',
  );
});

test('销售开单/改单：需要自动建品时，身份咨询锁在锁主单据/customers 之前取到，SQL 只在共享 helper 里发一次', () => {
  // v2.1.88：开单与改单共用 `src/lib/sales-product-autocreate.ts`，咨询锁语句随之下移到那儿；
  // 两个路由只剩「有 !productId 的行 → 取锁」这一句，顺序不变量照旧钉住。
  const putStart = indexOfOrFail(salesUpdate, 'export async function PUT', 'PUT 函数');
  const cases: Array<[string, string, string]> = [
    ['开单', salesCreate, 'FROM customers WHERE id = ${d.customerId} FOR UPDATE'],
    // 改单文件里 PATCH（作废）也有同一句子句，必须从 PUT 函数体内找
    ['改单', salesUpdate.slice(putStart), 'SELECT id FROM sales_orders WHERE id = ${id} FOR UPDATE'],
  ];
  for (const [label, source, rowLockNeedle] of cases) {
    const guard = indexOfOrFail(source, 'if (hasNewProductRows(d.items)) await acquireProductIdentityLock(tx);', `${label}的自动建品前置咨询锁`);
    const rowLock = indexOfOrFail(source, rowLockNeedle, `${label}的第一把行锁`);
    assert.ok(guard < rowLock, `${label}：咨询锁必须在任何行锁之前发出`);
    assert.equal(
      source.includes('pg_advisory_xact_lock'),
      false,
      `${label}：咨询锁 SQL 只在共享 helper 里发一次，路由里不得再写一份（否则又会出现两套顺序）`,
    );
  }
  for (const [label, source] of [['开单', salesCreate], ['改单', salesUpdate]] as Array<[string, string]>) {
    assert.match(source, /import \{[^}]*acquireProductIdentityLock[^}]*\} from '@\/lib\/sales-product-autocreate'/, `${label}：必须走共享 helper`);
  }
  assert.equal(
    productAutoCreate.split('pg_advisory_xact_lock').length - 1,
    1,
    '共享 helper 里只有一处咨询锁语句（事务级、随事务结束释放）',
  );
  assert.match(productAutoCreate, /export const PRODUCT_IDENTITY_LOCK_NAME = 'jh-erp:product-identity-unique'/, '锁名只定义一次');
});

/** 递归收集 src 下的 ts/tsx 源码，用于全库咨询锁巡检 */
function collectSources(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSources(full, found);
    else if (/\.(ts|tsx)$/.test(entry.name)) found.push(full);
  }
  return found;
}

test('全库巡检：任何一条 pg_advisory_xact_lock 都不晚于同一文件里的任何一条 FOR UPDATE', () => {
  const violations: string[] = [];
  for (const file of collectSources('src')) {
    const lines = readFileSync(file, 'utf8').split('\n');
    const advisoryLines: number[] = [];
    const rowLockLines: number[] = [];
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      if (line.includes('pg_advisory_xact_lock')) advisoryLines.push(index + 1);
      if (line.includes('FOR UPDATE')) rowLockLines.push(index + 1);
    });
    if (advisoryLines.length === 0 || rowLockLines.length === 0) continue;
    const lastAdvisory = Math.max(...advisoryLines);
    const firstRowLock = Math.min(...rowLockLines);
    if (lastAdvisory > firstRowLock) {
      violations.push(`${file}: 咨询锁第 ${lastAdvisory} 行晚于行锁第 ${firstRowLock} 行`);
    }
  }
  assert.deepEqual(violations, [], '咨询锁必须先取；晚于行锁的写法会在并发下形成 AB/BA 死锁');
});

test('全库巡检：商品身份咨询锁先于统一的 lock* 行锁 helper', () => {
  const violations: string[] = [];
  for (const file of collectSources('src')) {
    const source = readFileSync(file, 'utf8');
    if (!source.includes('jh-erp:product-identity-unique')) continue;
    const advisory = source.indexOf('pg_advisory_xact_lock');
    const helper = source.search(/await lock(Products|ProductVariants|Customers|SalesOrders)\(tx/);
    if (helper >= 0 && advisory > helper) {
      violations.push(`${file}: 身份咨询锁在 lock* helper 之后`);
    }
  }
  assert.deepEqual(violations, []);
});

// ---------------------------------------------------------------- 2. 采购退货：重试包装 + 锁覆盖复查

test('采购退货：POST 套 withAllocationRetry，并在锁完供应商后复查 FIFO 候选集全部落在已锁集合内', () => {
  const postStart = indexOfOrFail(purchaseReturn, 'export async function POST', 'POST 函数');
  const wrapped = indexOfOrFail(purchaseReturn, 'withAllocationRetry(() => prisma.$transaction(async (tx) => {', '重试包装');
  const orderLock = indexOfOrFail(purchaseReturn, 'SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE', '进货单行锁');
  const lockedSet = indexOfOrFail(purchaseReturn, 'const lockedOrderIds = new Set(purchaseOrderIds);', '已锁集合');
  const supplierLock = indexOfOrFail(purchaseReturn, 'FROM suppliers WHERE id = ${header.supplierId} FOR UPDATE', '供应商行锁');
  const recheck = indexOfOrFail(
    purchaseReturn,
    'if (debtOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError();',
    '候选集复查',
  );
  // v2.1.90：锁商品时一并读 is_active / has_multi_spec（软删除与形态闸门要用锁后的值）
  const productLock = indexOfOrFail(purchaseReturn, 'SELECT id, is_active, has_multi_spec FROM products WHERE id = ${id} FOR UPDATE', '商品行锁（含 is_active / has_multi_spec）');
  const variantLock = indexOfOrFail(purchaseReturn, 'SELECT id FROM product_variants WHERE id = ${id} FOR UPDATE', '规格行锁');
  const accountLock = indexOfOrFail(purchaseReturn, 'FROM fund_accounts WHERE id = ${data.accountId} FOR UPDATE', '资金账户行锁');

  assert.ok(postStart < wrapped, '重试包装必须整体包住建退货单事务');
  assert.ok(orderLock < lockedSet && lockedSet < supplierLock, '先按 id 升序锁齐进货单、记下已锁集合，再锁供应商');
  assert.ok(supplierLock < recheck, '复查必须在锁完供应商之后（此时候选集才稳定）');
  assert.ok(recheck < productLock && productLock < variantLock && variantLock < accountLock, '复查要早于商品/规格/账户行锁');
  assert.equal(
    purchaseReturn.split('for (const id of purchaseOrderIds)').length - 1,
    1,
    '候选单据只在事务开头锁一遍，不再逐处补锁',
  );
  const recheckBlock = purchaseReturn.slice(supplierLock, productLock);
  assert.doesNotMatch(recheckBlock, /purchaseOrder\.update|purchaseOrder\.findUnique\(\{ where: \{ id: data\.sourcePurchaseOrderId \}\}/s, '复查阶段只读，不得写单');
});

test('采购退货：幂等快路径补齐 serializeForRole(..., PURCHASE_SERIALIZATION_OPTIONS)', () => {
  const fastPath = indexOfOrFail(purchaseReturn, 'if (replay) {', '幂等快路径');
  const fastPathBlock = purchaseReturn.slice(fastPath, fastPath + 400);

  assert.match(fastPathBlock, /serializeForRole\(\{ order: replay, replayed: true \}, auth\.user\.role, auth\.user\.permissions, PURCHASE_SERIALIZATION_OPTIONS\)/);
  assert.doesNotMatch(purchaseReturn, /NextResponse\.json\(\{ order: replay, replayed: true \}\)/, '不得再直接回传未脱敏记录');
  assert.equal(
    purchaseReturn.split('PURCHASE_SERIALIZATION_OPTIONS)').length - 1,
    5,
    'GET(2 处) + 幂等快路径 + 正常返回 + 异常重放共 5 处都走同一套进货脱敏选项',
  );
});

test('采购退货幂等重放：员工看不到进货单价（与正常返回同一套脱敏）', () => {
  const record = {
    id: 'pr-1',
    returnNo: 'PDD-1',
    totalAmount: 200,
    debtOffsetAmount: 120,
    cashRefundAmount: 80,
    remark: '退回残次品',
    items: [{ id: 'item-1', productName: '验收商品', qty: 10, unitPrice: 20, amount: 200 }],
    allocations: [{ purchaseOrderId: 'po-1', amount: 120 }],
  };
  const staff = serializeForRole({ order: record, replayed: true }, UserRole.STAFF, {}, PURCHASE_SERIALIZATION_OPTIONS);
  const admin = serializeForRole({ order: record, replayed: true }, UserRole.ADMIN, {}, PURCHASE_SERIALIZATION_OPTIONS);
  const leaked = serializeForRole({ order: record, replayed: true }, UserRole.STAFF, {});

  assert.equal('unitPrice' in (leaked.order.items[0] as Record<string, unknown>), true, '不传 PURCHASE_SERIALIZATION_OPTIONS 时单价会漏出——正是旧幂等快路径的漏洞');

  assert.equal('unitPrice' in staff.order.items[0], false, '员工在重放响应里不能看到进货单价');
  assert.equal('remark' in staff.order, false, '备注同样按员工角色剔除');
  assert.equal(admin.order.items[0].unitPrice, 20, '管理员照常看到单价');
  assert.deepEqual(
    serializeForRole({ order: record, replayed: true }, UserRole.STAFF, {}, PURCHASE_SERIALIZATION_OPTIONS),
    staff,
    '快路径与正常返回对同一记录必须给出完全一致的脱敏结果',
  );
  assert.equal(JSON.stringify(staff).includes('退回残次品'), false, '脱敏后的响应体里不应残留备注原文');
});

// ---------------------------------------------------------------- 3. 重试策略本身

test('withAllocationRetry：AllocationRetryError 与 40P01 可重试，业务错误原样抛出', async () => {
  let attempts = 0;
  const result = await withAllocationRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw new AllocationRetryError();
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(attempts, 3, '候选集变化要整笔重跑，直到拿到干净的单向加锁');

  const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
  assert.equal(isRetryableAllocationError(deadlock), true);
  assert.equal(isRetryableAllocationError(Object.assign(new Error('x'), { meta: { code: '40001' } })), true);
  assert.equal(isRetryableAllocationError(new Error('退货数量超过可退数量')), false);

  let businessAttempts = 0;
  await assert.rejects(
    withAllocationRetry(async () => {
      businessAttempts += 1;
      throw new Error('仅可对有效的已完成进货单退货');
    }),
    /仅可对有效的已完成进货单退货/,
  );
  assert.equal(businessAttempts, 1, '业务校验失败不重试');

  let exhausted = 0;
  await assert.rejects(
    withAllocationRetry(async () => {
      exhausted += 1;
      throw new AllocationRetryError();
    }),
    /核销单据状态在加锁过程中发生变化/,
  );
  assert.equal(exhausted, 3, '默认 3 次后把最后一个错误抛给调用方');
});

// ---------------------------------------------------------------- 4. recalc-debt

test('客户欠款重算：dryRun 预览不带 FOR UPDATE，正式执行先按 id 升序取锁再开新快照聚合', () => {
  assert.match(recalcDebt, /if \(!dryRun\) \{\s*await tx\.\$queryRaw`SELECT id FROM customers ORDER BY id FOR UPDATE`;\s*\}/);
  const forUpdateLines = sqlForUpdateLines(recalcDebt);
  assert.equal(forUpdateLines.length, 1, '整个文件只有一条 FOR UPDATE，且只出现在 !dryRun 独立加锁语句里');
  assert.match(
    recalcDebt.split('\n')[forUpdateLines[0]],
    /SELECT id FROM customers ORDER BY id FOR UPDATE/,
    'FOR UPDATE 必须在 !dryRun 的独立锁表语句里，不能写在公共聚合查询里',
  );
  assert.match(recalcDebt, /await tx\.\$queryRaw<Array<\{ id: string; current_debt: number; target_debt: number \}>>\(Prisma\.sql`/, '查询走 Prisma.sql 拼接，参数化不变');
  assert.ok(
    recalcDebt.indexOf('SELECT id FROM customers ORDER BY id FOR UPDATE') < recalcDebt.indexOf('SELECT c.id, c.debt_balance::float8 AS current_debt'),
    '必须先锁齐全部 customers 行，再用下一条语句在 READ COMMITTED 新快照下聚合，避免 EPQ 过期快照',
  );
  assert.match(recalcDebt, /if \(dryRun\) \{\s*return \{ dryRun: true as const, changes \};/, '预览分支仍然只读返回改动清单');
  assert.doesNotMatch(recalcDebt, /^\s*FOR UPDATE OF c\s*$/m, '不能再有无条件 FOR UPDATE');
});

// ---------------------------------------------------------------- 5. 前端首载兜底

test('DashboardView：首载走 fetchJson，失败时报错并给「重试」，不再永久卡在加载中', () => {
  assert.match(dashboardView, /fetchJson<DashboardData>\('\/api\/dashboard', undefined, '经营数据加载失败'\)/);
  assert.doesNotMatch(dashboardView, /fetch\('\/api\/dashboard'\)\s*\n?\s*\.then\(\(r\) => r\.json\(\)\)/, '旧写法会让 5xx/HTML 错误页抛未捕获异常');
  assert.match(dashboardView, /const \[error, setError\] = useState<string \| null>\(null\)/);
  assert.match(dashboardView, /const \[reloadToken, setReloadToken\] = useState\(0\)/);
  assert.match(dashboardView, /setReloadToken\(\(token\) => token \+ 1\)/, '「重试」按钮必须能重新发请求');
  assert.match(dashboardView, /if \(error \|\| !data\) \{/, '失败时渲染错误面板，而不是把 null 当「加载中」');
  assert.match(dashboardView, /role="alert"/);
  assert.doesNotMatch(dashboardView, /if \(loading \|\| !data\) \{/, '加载中与失败必须区分开（旧代码把两者并成一件事，失败即永挂）');
});

test('PurchasesView.loadSuppliers：走 fetchJson，失败时提示错误并保留原列表', () => {
  const loaderStart = indexOfOrFail(purchasesView, 'const loadSuppliers = useCallback(async () => {', 'loadSuppliers');
  const loaderEnd = indexOfOrFail(purchasesView.slice(loaderStart), '}, [supPage, supPageSize, submittedSupQ, canViewSuppliers]);', 'loadSuppliers 结束') + loaderStart;
  const loader = purchasesView.slice(loaderStart, loaderEnd);

  assert.match(loader, /fetchJson<\{\s*items\?: SupplierItem\[\];/, '供应商列表走 fetchJson');
  const failure = indexOfOrFail(loader, 'if (!result.ok) {', '失败分支');
  const alertCall = indexOfOrFail(loader, 'appAlert(result.error);', '错误提示');
  // v2.1.95：loadSuppliers 前面多了「序号不匹配就丢弃过期响应」的 return，这里只在失败分支之后找 return
  const bail = indexOfOrFail(loader.slice(failure), 'return;', '失败即返回') + failure;
  const firstSetter = indexOfOrFail(loader, 'setSuppliers(d.items || []);', '写列表');
  assert.ok(failure < alertCall && alertCall < bail && bail < firstSetter, '失败必须先提示再返回，不能走到清空列表的 setter');
  assert.doesNotMatch(loader, /await res\.json\(\)/, '不再直接 res.json()');
  assert.match(loader, /setTotalPayable\(Number\(d\.totalPayable \|\| 0\)\)/, '成功路径仍刷新应付合计');
});
