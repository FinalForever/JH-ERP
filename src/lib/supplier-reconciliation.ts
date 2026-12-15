import { FundFlowType, OrderStatus, type PrismaClient } from '@/generated/prisma/client';
import { formatBusinessDate } from '@/lib/business-date';
import { round2 } from '@/lib/money';

/**
 * 供应商对账（应付）口径（v2.1.87）
 *
 * 修的是什么：`purchase_returns` 建单时会把「应付」直接写进
 *   · `suppliers.payable_balance`（减 `debt_offset_amount`），
 *   · 被 FIFO 冲抵到的每张 `purchase_orders`（`payable_amount` 与 `unpaid_amount` 同时减 `purchase_return_debt_allocations.amount`）。
 * 所以旧的对账单有两处失真：
 *
 *   1. 汇总/明细把进货单的**当前** `payable_amount` 当成本期应付。若三月进货 ¥1,000、四月退货冲抵 ¥300，
 *      再回看三月对账单，会显示「本期应付 ¥700、期末 ¥700」——那张单历史上就是 ¥1,000，被后面的退货回溯改写了。
 *   2. 采购退货单本身从来没进过对账单：四月的账上一分钱变化都看不到，只有「期初 700、本期 0、期末 700」，
 *      而供应商应付余额实际是 700。期初/本期/累计在任意区间都不闭合。
 *
 * 口径（与 `reconciliation` 客户侧、`rollbackFlowEffects` 保持同一套「单据口径」）：
 *
 *   期初 + 本期 = 累计，累计 = 供应商应付余额 − 期末之后发生的一切变动；
 *   本期 = Σ(本期进货单的**原始应付**) − Σ(本期付款/折让/预抵) − Σ(本期有效采购退货的 `debt_offset_amount`)；
 *   原始应付 = 进货单当前 `payable_amount` + 该单上**未作废**退货的冲抵分摊合计（作废退货单会把这些分摊原样补回，所以只算有效退货）。
 *
 * 采购退货单在对账单上是一行独立单据（`docType: '采购退货单'`）：
 *   应付金额 = −退货总额，实付金额 = −现金退款（钱退回账户 → 负数表示资金流回），欠款金额 = −冲抵应付。
 *   现金退款不改变供应商应付（它退的是钱不是欠款），所以只把 `debt_offset_amount` 计入欠款变动；
 *   退货事实本身（`total_amount`）与现金退款都只作为单据金额展示，不会二次影响余额。
 *
 * 反向对照（修复前）：本期只看 `payable_amount` 且不含退货单，跨月退货时
 *   · 三月对账单 本期 ¥700 / 期末 ¥700（应为 ¥1,000 / ¥1,000）；
 *   · 四月对账单 期初 ¥700 / 本期 ¥0 / 期末 ¥700（应为 期初 ¥1,000 / 本期 −¥300 / 期末 ¥700）。
 * 单测与 PGlite 真库集成测试 `tests/v2.1.87-supplier-reconciliation-*.test.ts` 钉住这两个方向。
 */

/** 对账单明细里的商品行（金额为单据原值，退货行同样取正数，与销售退货单口径一致） */
export interface ReconDetailItemLine {
  productName: string;
  spec: string;
  unit: string;
  qty: number;
  unitPrice: number;
  amount: number;
}

export interface ReconLedgerEntry {
  id: string;
  seq: number;
  bizDate: string;
  docNo: string;
  docType: string;
  items: ReconDetailItemLine[];
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
  cumulativeDebt: number;
  remark: string;
}

export interface SupplierStatementTotals {
  qty: number;
  goodsAmount: number;
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
}

export interface SupplierStatement {
  openingDebt: number;
  periodDebt: number;
  cumulativeDebt: number;
  entries: ReconLedgerEntry[];
  totals: SupplierStatementTotals;
}

/** 只用到这几张表的读操作，路由传 `prisma`，真库测试传同一个客户端 */
export type SupplierReconciliationDb = Pick<
  PrismaClient,
  'purchaseOrder' | 'fundFlow' | 'purchaseReturn' | 'purchaseReturnDebtAllocation'
>;

/** 付款类流水：随单付款/单独付款；采购退款（SUPPLIER_REFUND）不计入，它由退货单那一行体现 */
const PAYMENT_FLOW_TYPES = [FundFlowType.PURCHASE_PAYMENT, FundFlowType.SUPPLIER_PAYMENT];
const NOT_VOIDED = { not: OrderStatus.VOIDED };

/** 去重 + 去掉空值（与 `sortedUniqueIds` 同义，这里只保留非空 id，不需要排序） */
function uniqueIds(ids: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) seen.add(id);
  }
  return [...seen];
}

function addTo(map: Map<string, number>, key: string, delta: number): void {
  if (!delta) return;
  map.set(key, round2((map.get(key) || 0) + delta));
}

/** 付款/预抵/折让的合计口径：金额 + 折让 + 预抵（与 `rollbackFlowEffects`、客户对账一致） */
export function settledPaymentAmount(flow: {
  amount: unknown;
  discountAmount?: unknown;
  prepayDeduct?: unknown;
}): number {
  return round2(
    Number(flow.amount) + Number(flow.discountAmount || 0) + Number(flow.prepayDeduct || 0)
  );
}

/**
 * 进货单的原始应付：当前 `payable_amount` + 该单上未作废退货的冲抵分摊合计。
 * 退货单作废时会把这些分摊金额原样加回 `payable_amount`，所以「有效退货分摊之和」正好等于历史上被冲减掉的额度。
 */
export function originalPurchasePayable(payableAmount: unknown, offsetByReturn: number | undefined): number {
  return round2(Number(payableAmount) + (offsetByReturn || 0));
}

/**
 * 有效退货单在进货单上的冲抵分摊：purchaseOrderId → 累计冲抵额。
 * 必须按 `return.status` 过滤——作废退货单**不删**分摊行，只是状态改成 VOIDED（否则历史上被冲抵过的单永远回不到原始应付）。
 */
export async function loadReturnOffsetByPurchaseOrder(
  db: SupplierReconciliationDb,
  purchaseOrderIds: ReadonlyArray<string | null | undefined>
): Promise<Map<string, number>> {
  const ids = uniqueIds(purchaseOrderIds);
  const result = new Map<string, number>();
  if (!ids.length) return result;
  const rows = await db.purchaseReturnDebtAllocation.findMany({
    where: { purchaseOrderId: { in: ids }, return: { status: NOT_VOIDED } },
    select: { purchaseOrderId: true, amount: true },
  });
  for (const row of rows) addTo(result, row.purchaseOrderId, round2(Number(row.amount)));
  return result;
}

export interface SupplierDebtMovements {
  /** 供应商 id → 区间内应付变动（进货 +，付款 −，退货冲抵 −） */
  period: Map<string, number>;
  /** 供应商 id → 区间结束之后发生的一切变动（用来从「当前画像」反推区间期末） */
  after: Map<string, number>;
}

/**
 * 批量算出一批供应商在 [startDt, endDt] 内的应付变动，以及 endDt 之后的变动。
 * 汇总表用它；期末 = 供应商当前应付 − after，期初 = 期末 − period。
 */
export async function loadSupplierDebtMovements(
  db: SupplierReconciliationDb,
  options: { supplierIds: ReadonlyArray<string | null | undefined>; startDt: Date; endDt: Date }
): Promise<SupplierDebtMovements> {
  const supplierIds = uniqueIds(options.supplierIds);
  const period = new Map<string, number>();
  const after = new Map<string, number>();
  if (!supplierIds.length) return { period, after };

  const { startDt, endDt } = options;
  const [periodOrders, afterOrders, periodPayments, afterPayments, periodReturns, afterReturns] = await Promise.all([
    db.purchaseOrder.findMany({
      where: { supplierId: { in: supplierIds }, status: OrderStatus.COMPLETED, orderDate: { gte: startDt, lte: endDt } },
      select: { id: true, supplierId: true, payableAmount: true },
    }),
    db.purchaseOrder.findMany({
      where: { supplierId: { in: supplierIds }, status: OrderStatus.COMPLETED, orderDate: { gt: endDt } },
      select: { id: true, supplierId: true, payableAmount: true },
    }),
    db.fundFlow.findMany({
      where: {
        supplierId: { in: supplierIds },
        status: NOT_VOIDED,
        flowType: { in: PAYMENT_FLOW_TYPES },
        bizDate: { gte: startDt, lte: endDt },
      },
      select: { supplierId: true, amount: true, discountAmount: true, prepayDeduct: true },
    }),
    db.fundFlow.findMany({
      where: {
        supplierId: { in: supplierIds },
        status: NOT_VOIDED,
        flowType: { in: PAYMENT_FLOW_TYPES },
        bizDate: { gt: endDt },
      },
      select: { supplierId: true, amount: true, discountAmount: true, prepayDeduct: true },
    }),
    db.purchaseReturn.findMany({
      where: { supplierId: { in: supplierIds }, status: NOT_VOIDED, orderDate: { gte: startDt, lte: endDt } },
      select: { supplierId: true, debtOffsetAmount: true },
    }),
    db.purchaseReturn.findMany({
      where: { supplierId: { in: supplierIds }, status: NOT_VOIDED, orderDate: { gt: endDt } },
      select: { supplierId: true, debtOffsetAmount: true },
    }),
  ]);

  const offsetByPurchaseOrder = await loadReturnOffsetByPurchaseOrder(db, [
    ...periodOrders.map((order) => order.id),
    ...afterOrders.map((order) => order.id),
  ]);

  for (const order of periodOrders) {
    addTo(period, order.supplierId, originalPurchasePayable(order.payableAmount, offsetByPurchaseOrder.get(order.id)));
  }
  for (const order of afterOrders) {
    addTo(after, order.supplierId, originalPurchasePayable(order.payableAmount, offsetByPurchaseOrder.get(order.id)));
  }
  for (const flow of periodPayments) {
    if (!flow.supplierId) continue;
    addTo(period, flow.supplierId, -settledPaymentAmount(flow));
  }
  for (const flow of afterPayments) {
    if (!flow.supplierId) continue;
    addTo(after, flow.supplierId, -settledPaymentAmount(flow));
  }
  for (const purchaseReturn of periodReturns) {
    addTo(period, purchaseReturn.supplierId, -round2(Number(purchaseReturn.debtOffsetAmount)));
  }
  for (const purchaseReturn of afterReturns) {
    addTo(after, purchaseReturn.supplierId, -round2(Number(purchaseReturn.debtOffsetAmount)));
  }

  return { period, after };
}

/**
 * 单个供应商的对账单流水（期初/本期/累计 + 单据明细）。
 *
 * `payableBalance` 传 `suppliers.payable_balance` 的当前值——期末由「当前应付 − 期末之后变动」反推，
 * 这样不管中间哪条路径（改单、付款、退货）改过余额，对账单的累计端点都恒等于账上的应付余额。
 */
export async function loadSupplierStatement(
  db: SupplierReconciliationDb,
  options: { supplierId: string; startDt: Date; endDt: Date; payableBalance: number }
): Promise<SupplierStatement> {
  const { supplierId, startDt, endDt } = options;

  const [periodOrders, afterOrders, periodPayments, afterPayments, periodReturns, afterReturns] = await Promise.all([
    db.purchaseOrder.findMany({
      where: { supplierId, status: OrderStatus.COMPLETED, orderDate: { gte: startDt, lte: endDt } },
      include: {
        items: { orderBy: { lineNo: 'asc' } },
        fundFlows: { where: { status: NOT_VOIDED, flowType: FundFlowType.PURCHASE_PAYMENT } },
      },
      orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
    }),
    db.purchaseOrder.findMany({
      where: { supplierId, status: OrderStatus.COMPLETED, orderDate: { gt: endDt } },
      select: { id: true, payableAmount: true },
    }),
    db.fundFlow.findMany({
      where: {
        supplierId,
        status: NOT_VOIDED,
        flowType: FundFlowType.SUPPLIER_PAYMENT,
        bizDate: { gte: startDt, lte: endDt },
      },
      include: { account: { select: { name: true } } },
      orderBy: [{ bizDate: 'asc' }, { createdAt: 'asc' }],
    }),
    db.fundFlow.findMany({
      where: {
        supplierId,
        status: NOT_VOIDED,
        flowType: { in: PAYMENT_FLOW_TYPES },
        bizDate: { gt: endDt },
      },
      select: { amount: true, discountAmount: true, prepayDeduct: true },
    }),
    db.purchaseReturn.findMany({
      where: { supplierId, status: NOT_VOIDED, orderDate: { gte: startDt, lte: endDt } },
      include: { items: true, sourcePurchaseOrder: { select: { orderNo: true } } },
      orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
    }),
    db.purchaseReturn.findMany({
      where: { supplierId, status: NOT_VOIDED, orderDate: { gt: endDt } },
      select: { debtOffsetAmount: true },
    }),
  ]);

  const offsetByPurchaseOrder = await loadReturnOffsetByPurchaseOrder(db, [
    ...periodOrders.map((order) => order.id),
    ...afterOrders.map((order) => order.id),
  ]);

  // 期末：供应商当前应付扣掉「期末之后」才发生的进货/付款/退货冲抵
  let afterDelta = 0;
  for (const order of afterOrders) {
    afterDelta = round2(afterDelta + originalPurchasePayable(order.payableAmount, offsetByPurchaseOrder.get(order.id)));
  }
  for (const flow of afterPayments) {
    afterDelta = round2(afterDelta - settledPaymentAmount(flow));
  }
  for (const purchaseReturn of afterReturns) {
    afterDelta = round2(afterDelta - Number(purchaseReturn.debtOffsetAmount));
  }
  const cumulativeDebt = round2(options.payableBalance - afterDelta);

  const rawEntries: Array<Omit<ReconLedgerEntry, 'seq' | 'cumulativeDebt'> & { sortKey: string }> = [];

  for (const order of periodOrders) {
    const immediatePaid = round2(order.fundFlows.reduce((sum, flow) => sum + Number(flow.amount), 0));
    const payable = originalPurchasePayable(order.payableAmount, offsetByPurchaseOrder.get(order.id));
    rawEntries.push({
      id: order.id,
      sortKey: `${order.orderDate.toISOString()}_${order.createdAt.toISOString()}`,
      bizDate: formatBusinessDate(order.orderDate),
      docNo: order.orderNo,
      docType: '进货入库单',
      items: order.items.map((item) => ({
        productName: item.productName,
        spec: item.spec || '',
        unit: item.unit,
        qty: Number(item.qty),
        unitPrice: round2(Number(item.unitPrice)),
        amount: round2(Number(item.amount)),
      })),
      freightAmount: 0,
      discountAmount: 0,
      receivableAmount: payable,
      receivedAmount: immediatePaid,
      debtDelta: round2(payable - immediatePaid),
      remark: order.remark || '',
    });
  }

  for (const purchaseReturn of periodReturns) {
    const totalAmount = round2(Number(purchaseReturn.totalAmount));
    const cashRefund = round2(Number(purchaseReturn.cashRefundAmount));
    const debtOffset = round2(Number(purchaseReturn.debtOffsetAmount));
    rawEntries.push({
      id: purchaseReturn.id,
      sortKey: `${purchaseReturn.orderDate.toISOString()}_${purchaseReturn.createdAt.toISOString()}`,
      bizDate: formatBusinessDate(purchaseReturn.orderDate),
      docNo: purchaseReturn.returnNo,
      docType: '采购退货单',
      items: [...purchaseReturn.items]
        .sort((left, right) => left.productName.localeCompare(right.productName))
        .map((item) => ({
          productName: item.productName,
          spec: item.spec || '',
          unit: item.unit,
          qty: Number(item.qty),
          unitPrice: round2(Number(item.unitPrice)),
          amount: round2(Number(item.amount)),
        })),
      freightAmount: 0,
      discountAmount: 0,
      // 退货是「反向」单据：应付为负、按现金退回账户的实付为负，欠款只随冲抵额变化
      receivableAmount: -totalAmount,
      receivedAmount: -cashRefund,
      debtDelta: -debtOffset,
      remark: purchaseReturn.remark || `来源进货单：${purchaseReturn.sourcePurchaseOrder.orderNo}`,
    });
  }

  for (const flow of periodPayments) {
    const discount = round2(Number(flow.discountAmount || 0));
    const paid = round2(Number(flow.amount));
    const prepay = round2(Number(flow.prepayDeduct || 0));
    rawEntries.push({
      id: flow.id,
      sortKey: `${flow.bizDate.toISOString()}_${flow.createdAt.toISOString()}`,
      bizDate: formatBusinessDate(flow.bizDate),
      docNo: flow.flowNo,
      docType: '付款单',
      items: [],
      freightAmount: 0,
      discountAmount: discount,
      receivableAmount: 0,
      receivedAmount: paid,
      debtDelta: -round2(paid + discount + prepay),
      remark: flow.remark || `结算账户：${flow.account.name}`,
    });
  }

  rawEntries.sort((left, right) => left.sortKey.localeCompare(right.sortKey));

  const periodDebt = round2(rawEntries.reduce((sum, entry) => sum + entry.debtDelta, 0));
  const openingDebt = round2(cumulativeDebt - periodDebt);

  let running = openingDebt;
  const entries: ReconLedgerEntry[] = rawEntries.map((entry, index) => {
    running = round2(running + entry.debtDelta);
    return {
      id: entry.id,
      seq: index + 1,
      bizDate: entry.bizDate,
      docNo: entry.docNo,
      docType: entry.docType,
      items: entry.items,
      freightAmount: entry.freightAmount,
      discountAmount: entry.discountAmount,
      receivableAmount: entry.receivableAmount,
      receivedAmount: entry.receivedAmount,
      debtDelta: entry.debtDelta,
      cumulativeDebt: running,
      remark: entry.remark,
    };
  });

  const totals = entries.reduce<SupplierStatementTotals>(
    (acc, entry) => ({
      qty: round2(acc.qty + entry.items.reduce((sum, item) => sum + item.qty, 0)),
      goodsAmount: round2(acc.goodsAmount + entry.items.reduce((sum, item) => sum + item.amount, 0)),
      freightAmount: round2(acc.freightAmount + entry.freightAmount),
      discountAmount: round2(acc.discountAmount + entry.discountAmount),
      receivableAmount: round2(acc.receivableAmount + entry.receivableAmount),
      receivedAmount: round2(acc.receivedAmount + entry.receivedAmount),
      debtDelta: round2(acc.debtDelta + entry.debtDelta),
    }),
    { qty: 0, goodsAmount: 0, freightAmount: 0, discountAmount: 0, receivableAmount: 0, receivedAmount: 0, debtDelta: 0 }
  );

  return { openingDebt, periodDebt, cumulativeDebt, entries, totals };
}
