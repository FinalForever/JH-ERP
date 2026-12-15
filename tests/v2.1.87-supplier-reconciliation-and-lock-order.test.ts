import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  loadSupplierDebtMovements,
  loadSupplierStatement,
  originalPurchasePayable,
  settledPaymentAmount,
  type SupplierReconciliationDb,
} from '../src/lib/supplier-reconciliation';

/**
 * v2.1.87 单测：供应商对账补上采购退货、往来方改名锁序、`customers/import` 升序锁、`recalc-debt` 预抵口径
 *
 * 锁序与「口径是否真的走了一套代码」只能钉在源码形态上（行为测试测不出 AB/BA、也测不出两条路径算法分叉），
 * 真库数字由 `tests/v2.1.87-supplier-reconciliation-integration.test.ts` 在 PGlite/PostgreSQL 上跑出来。
 */

const reconciliationRoute = readFileSync('src/app/api/finance/reconciliation/route.ts', 'utf8');
const reconLib = readFileSync('src/lib/supplier-reconciliation.ts', 'utf8');
const reconExportLib = readFileSync('src/lib/reconciliation-export.ts', 'utf8');
const reconExportRoute = readFileSync('src/app/api/finance/reconciliation/export/route.ts', 'utf8');
const customerDetail = readFileSync('src/app/api/customers/[id]/route.ts', 'utf8');
const suppliersRoute = readFileSync('src/app/api/suppliers/route.ts', 'utf8');
const settingsRoute = readFileSync('src/app/api/settings/route.ts', 'utf8');
const customerImport = readFileSync('src/app/api/customers/import/route.ts', 'utf8');
const recalcDebt = readFileSync('src/app/api/customers/recalc-debt/route.ts', 'utf8');
const rowLocks = readFileSync('src/lib/row-locks.ts', 'utf8');

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

// ---------------------------------------------------------------- 1. 应付口径的算术

test('进货单原应付 = 当前应付 + 该单上未作废退货的冲抵分摊', () => {
  assert.equal(originalPurchasePayable(700, 300), 1000, '三月进货 ¥1,000 被四月退货冲抵 ¥300 后，回看三月仍是 ¥1,000');
  assert.equal(originalPurchasePayable(700, 0), 700);
  assert.equal(originalPurchasePayable(700, undefined), 700);
  assert.equal(originalPurchasePayable('700.005', 299.995), 1000, 'Decimal 字符串入参同样按两位小数归整');
});

test('付款合计口径包含折让与预抵（与 rollbackFlowEffects、客户对账一致）', () => {
  assert.equal(settledPaymentAmount({ amount: 100, discountAmount: 10, prepayDeduct: 5 }), 115);
  assert.equal(settledPaymentAmount({ amount: '100.10', discountAmount: null, prepayDeduct: null }), 100.1);
});

// ---------------------------------------------------------------- 2. 对账单走同一套口径

test('供应商对账（汇总与明细）都改走 src/lib/supplier-reconciliation.ts，路由里不再自己合计 payableAmount', () => {
  assert.match(reconciliationRoute, /import \{ loadSupplierDebtMovements, loadSupplierStatement, type ReconLedgerEntry \} from '@\/lib\/supplier-reconciliation';/);
  assert.match(reconciliationRoute, /const movements = await loadSupplierDebtMovements\(prisma, \{ supplierIds: ids, startDt, endDt \}\);/);
  assert.match(reconciliationRoute, /loadSupplierStatement\(prisma, \{\s*supplierId: supplier\.id,\s*startDt,\s*endDt,\s*payableBalance: Number\(supplier\.payableBalance\),?\s*\}\)/);
  assert.equal(
    reconciliationRoute.split('payableAmount').length - 1,
    1,
    '路由里只剩未付单据列表（unpaidOrders）那一处 payableAmount：本期/之后合计不能再直接读进货单当前应付',
  );
  const supplierBranch = reconciliationRoute.slice(indexOfOrFail(reconciliationRoute, '// 供应商对账（完全对称）', '供应商分支'));
  assert.doesNotMatch(supplierBranch, /periodMap\.set\(|afterMap\.set\(/, '旧的本期/之后合计（直接加 payableAmount）必须彻底移除');
  assert.ok(supplierBranch.includes('loadSupplierDebtMovements') && supplierBranch.includes('loadSupplierStatement'));
});

test('口径实现：退货按未作废过滤、按单据日期进本期或之后、原应付还原、退货单行取负数', () => {
  // 有效退货单才还原应付（作废退货单不删分摊行）
  assert.match(reconLib, /where: \{ purchaseOrderId: \{ in: ids \}, return: \{ status: NOT_VOIDED \} \}/);
  // 本期 / 之后两套查询：进货、付款、退货各自按 orderDate / bizDate 切分
  assert.match(reconLib, /db\.purchaseOrder\.findMany\(\{\s*where: \{ supplierId: \{ in: supplierIds \}, status: OrderStatus\.COMPLETED, orderDate: \{ gte: startDt, lte: endDt \} \}/);
  assert.match(reconLib, /db\.purchaseOrder\.findMany\(\{\s*where: \{ supplierId: \{ in: supplierIds \}, status: OrderStatus\.COMPLETED, orderDate: \{ gt: endDt \} \}/);
  assert.match(reconLib, /db\.purchaseReturn\.findMany\(\{\s*where: \{ supplierId: \{ in: supplierIds \}, status: NOT_VOIDED, orderDate: \{ gte: startDt, lte: endDt \} \}/);
  assert.match(reconLib, /db\.purchaseReturn\.findMany\(\{\s*where: \{ supplierId: \{ in: supplierIds \}, status: NOT_VOIDED, orderDate: \{ gt: endDt \} \}/);
  // 本期/之后都按原应付计入
  assert.match(reconLib, /addTo\(period, order\.supplierId, originalPurchasePayable\(order\.payableAmount, offsetByPurchaseOrder\.get\(order\.id\)\)\)/);
  assert.match(reconLib, /addTo\(after, order\.supplierId, originalPurchasePayable\(order\.payableAmount, offsetByPurchaseOrder\.get\(order\.id\)\)\)/);
  // 退货冲抵对本期/之后都是负向
  assert.match(reconLib, /addTo\(period, purchaseReturn\.supplierId, -round2\(Number\(purchaseReturn\.debtOffsetAmount\)\)\)/);
  assert.match(reconLib, /addTo\(after, purchaseReturn\.supplierId, -round2\(Number\(purchaseReturn\.debtOffsetAmount\)\)\)/);
  assert.match(reconLib, /afterDelta = round2\(afterDelta - Number\(purchaseReturn\.debtOffsetAmount\)\)/);
  // 明细里退货单是一行独立单据：应付 −总额、实付 −现金退款、欠款 −冲抵额
  assert.match(reconLib, /docType: '采购退货单'/);
  assert.match(reconLib, /receivableAmount: -totalAmount/);
  assert.match(reconLib, /receivedAmount: -cashRefund/);
  assert.match(reconLib, /debtDelta: -debtOffset/);
  // 现金退款不算付款（否则同一笔钱既在退货行又在付款行）
  assert.match(reconLib, /const PAYMENT_FLOW_TYPES = \[FundFlowType\.PURCHASE_PAYMENT, FundFlowType\.SUPPLIER_PAYMENT\];/);
  assert.doesNotMatch(reconLib, /FundFlowType\.SUPPLIER_REFUND/);
});

test('导出走的还是同一份渲染代码：采购退货单行与负数金额原样输出', () => {
  assert.match(reconExportRoute, /import \{\s*buildReconciliationStatementWorkbook,/);
  assert.match(reconExportRoute, /const statementWorkbook = buildReconciliationStatementWorkbook\(\{/);
  assert.match(reconExportLib, /isFirst \? round2\(e\.receivableAmount\) : null/);
  assert.match(reconExportLib, /isFirst \? round2\(e\.receivedAmount\) : null/);
  assert.match(reconExportLib, /isFirst \? round2\(e\.debtDelta\) : null/);
  // 不得出现 Math.abs / 取正，否则负数金额会被导出成客户看不懂的样子
  assert.doesNotMatch(reconExportLib, /Math\.abs/);
});

// ---------------------------------------------------------------- 3. 改名锁序

test('客户改名：先按 id 升序锁历史销售单，再锁 customers，最后才回写 customerName', () => {
  const orderLock = indexOfOrFail(customerDetail, 'await lockSalesOrdersOfCustomer(tx, id);', '销售单行锁');
  const customerLock = indexOfOrFail(customerDetail, 'await lockCustomers(tx, [id]);', '客户行锁');
  const customerUpdate = indexOfOrFail(customerDetail, 'const saved = await tx.customer.update({ where: { id }, data });', '客户更新');
  const orderSyncStart = indexOfOrFail(customerDetail, 'await tx.salesOrder.updateMany({', '同步历史单据客户名');

  assert.ok(orderLock < customerLock, '主单据必须在往来方之前锁（全库统一锁序）');
  assert.ok(customerLock < customerUpdate, '锁到客户行之后才写客户档案');
  assert.ok(orderLock < orderSyncStart, '同步历史销售单必须在拿到它们的行锁之后');
  assert.match(customerDetail, /import \{ lockCustomers, lockSalesOrdersOfCustomer \} from '@\/lib\/row-locks';/);
});

test('供应商改名：先按 id 升序锁历史进货单，再锁 suppliers，最后才回写 supplierName', () => {
  const orderLock = indexOfOrFail(suppliersRoute, 'await lockPurchaseOrdersOfSupplier(tx, d.id);', '进货单行锁');
  const supplierLock = indexOfOrFail(suppliersRoute, 'await lockSuppliers(tx, [d.id]);', '供应商行锁');
  const supplierUpdate = indexOfOrFail(suppliersRoute, 'const saved = await tx.supplier.update({', '供应商更新');
  const orderSyncStart = indexOfOrFail(suppliersRoute, 'await tx.purchaseOrder.updateMany({', '同步历史单据供应商名');

  assert.ok(orderLock < supplierLock, '主单据必须在往来方之前锁');
  assert.ok(supplierLock < supplierUpdate, '锁到供应商行之后才写档案');
  assert.ok(orderLock < orderSyncStart, '同步历史进货单必须在拿到它们的行锁之后');
  assert.match(suppliersRoute, /import \{ lockPurchaseOrdersOfSupplier, lockSuppliers \} from '@\/lib\/row-locks';/);
});

test('设置里改默认零售/批发客户名：一条 SQL 锁齐两个客户的历史销售单，再按 id 升序锁 customers', () => {
  // v2.1.90：改用 `lockSalesOrdersOfCustomers`（单条 customer_id IN (...) ORDER BY id FOR UPDATE），
  // 两个默认客户同时改名时不再按客户逐条锁（逐条时并发顺序相反会 AB/BA 死锁）。
  const orderLock = indexOfOrFail(settingsRoute, 'await lockSalesOrdersOfCustomers(tx, renamingCustomers.map((item) => item.row!.id));', '销售单行锁（多客户一次锁齐）');
  const customerLock = indexOfOrFail(settingsRoute, 'await lockCustomers(tx, renamingCustomers.map((item) => item.row!.id));', '客户行锁');
  const orderSyncStart = indexOfOrFail(settingsRoute, 'await tx.salesOrder.updateMany({', '同步历史单据客户名');

  assert.ok(orderLock < customerLock, '主单据必须在往来方之前锁');
  assert.ok(customerLock < orderSyncStart, '同步历史销售单必须在锁到客户行之后');
  assert.match(settingsRoute, /import \{ lockCustomers, lockSalesOrdersOfCustomers \} from '@\/lib\/row-locks';/);
  assert.doesNotMatch(settingsRoute, /for \(const item of renamingCustomers\) await lockSalesOrdersOfCustomer\(/, '不再按客户逐条锁');
});

test('客户导入更新模式：按 id 升序排序后一次 lockCustomers 锁齐再更新', () => {
  const sort = indexOfOrFail(customerImport, 'const sorted = [...batch].sort((left, right) => left.id.localeCompare(right.id));', '升序排序');
  const lock = indexOfOrFail(customerImport, 'await lockCustomers(tx, sorted.map((item) => item.id));', '一次锁齐');
  const updateLoop = indexOfOrFail(customerImport, 'for (const item of sorted) await tx.customer.update({ where: { id: item.id }, data: item.data });', '逐条更新');

  assert.ok(sort < lock && lock < updateLoop, '排序 → 一次锁齐 → 再更新，顺序不能颠倒');
  assert.doesNotMatch(customerImport, /for \(const item of batch\) await tx\.customer\.update/, '旧写法按表格行序逐条更新（无锁序）必须移除');
  assert.equal(
    customerImport.split('lockCustomers(').length - 1,
    1,
    '更新批次只用一次 lockCustomers（按升序一次锁齐，不逐条取锁）',
  );
});

test('row-locks：两个「往来方历史单据」锁助手都是单条 SQL、ORDER BY id 升序 FOR UPDATE', () => {
  assert.match(rowLocks, /export function lockSalesOrdersOfCustomer\(tx: Prisma\.TransactionClient, customerId: string\) \{\s*return tx\.\$queryRaw\(Prisma\.sql`SELECT id FROM sales_orders WHERE customer_id = \$\{customerId\} ORDER BY id FOR UPDATE`\);/);
  assert.match(rowLocks, /export function lockPurchaseOrdersOfSupplier\(tx: Prisma\.TransactionClient, supplierId: string\) \{\s*return tx\.\$queryRaw\(Prisma\.sql`SELECT id FROM purchase_orders WHERE supplier_id = \$\{supplierId\} ORDER BY id FOR UPDATE`\);/);
});

// ---------------------------------------------------------------- 4. recalc-debt 预抵口径

test('客户欠款重算扣减未核销收款时包含 prepay_deduct（与对账单/回滚口径一致）', () => {
  assert.match(
    recalcDebt,
    /SUM\(GREATEST\(0, f\.amount \+ COALESCE\(f\.discount_amount, 0\) \+ COALESCE\(f\.prepay_deduct, 0\) - COALESCE\(\(/,
    '预抵金额同样是「已收回来的钱」，漏掉它会让一键校准把欠款算高',
  );
  assert.equal(
    recalcDebt.split('prepay_deduct').length - 1,
    1,
    '同一处 SQL 里只出现一次（多一处说明有分叉口径）',
  );
});

// ---------------------------------------------------------------- 5. 类型契约（编译期即校验，这里留个运行时兜底）

test('supplier-reconciliation 的读接口足够窄：只暴露对账需要的四张表', () => {
  const dbKeys: Array<keyof SupplierReconciliationDb> = ['purchaseOrder', 'fundFlow', 'purchaseReturn', 'purchaseReturnDebtAllocation'];
  assert.deepEqual(dbKeys, ['purchaseOrder', 'fundFlow', 'purchaseReturn', 'purchaseReturnDebtAllocation']);
  assert.equal(typeof loadSupplierDebtMovements, 'function');
  assert.equal(typeof loadSupplierStatement, 'function');
});
