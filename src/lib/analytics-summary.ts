import { OrderStatus, OrderType, type PrismaClient } from '@/generated/prisma/client';
import { round2 } from '@/lib/money';

/**
 * 销售口径的净额汇总与 Top N 榜单 —— v2.1.90
 *
 * 修的是什么（`GET /api/analytics`）：旧实现先对**销售明细** `groupBy(productId)` 加 `take: 15`，
 * 再单独取退货明细去扣减。于是「毛销售第 16 名之后」的商品根本进不了榜单：
 *
 *   1. 某商品毛销售 ¥50,000、退货 ¥49,900（净 ¥100）：旧代码在销售聚合阶段就被 `take: 15` 截掉，
 *      净额与它一起消失，榜单上少一个该有的名字；
 *   2. 某商品毛销售 ¥30,000、退货 ¥60,000（净 −¥30,000）：旧代码同样截掉，
 *      这条真实的负数（退货多于销售）永远不出现在任何报表里；
 *   3. 前 15 名里某商品发生大额退货被第 16 名净额反超：旧代码取的是「毛销售前 15」，
 *      第 16 名即使净额更高也进不来，排序的是毛额而不是净额。
 *
 * 客户榜同病：`groupBy(customerId)` 先 `take: 15` 再扣退货，净额排序同样是错的。
 *
 * 现在的口径：**先取全量（不加 take）→ 按 `SALE − RETURN` 算净额 → 按净额降序 → 再取前 15 名**，
 * 名称反查只针对最终这 15 个 id（加密字段不能按名称分组/排序，只能按 id 聚合后回查解密）。
 * 抽成查询 helper 是为了让 PGlite 真库集成测试直接跑生产代码，而不是复制一份查询。
 *
 * 仪表盘（`GET /api/dashboard`）的今日/本月销售与毛利同样按 `SALE − RETURN` 净额汇总，
 * 与 `analytics` 的 overview 同一口径：当日开单 ¥10,000 + 退货 ¥10,000 之后净销售与毛利归零。
 */

export interface SalesPeriodRange {
  startDate: Date;
  endDate: Date;
}

export interface SalesTotals {
  /** 净销售额 = 销售应收 − 退货应收 */
  salesAmount: number;
  /** 净实收 = 销售实收 − 退货实收 */
  receivedAmount: number;
  /** 净待收 = 销售待收 − 退货待收 */
  unpaidAmount: number;
  /** 净毛利 = 销售毛利 − 退货毛利 */
  grossProfit: number;
  /** 净成本 = 销售成本 − 退货成本 */
  costAmount: number;
  /** 净数量 = 销售数量 − 退货数量 */
  totalQty: number;
  /** 单据笔数 = 销售单 + 退货单（与 analytics `overview.orderCount` 同义） */
  orderCount: number;
  /** 已完成销售单笔数 */
  saleOrderCount: number;
  /** 已完成退货单笔数 */
  returnOrderCount: number;
}

export interface RankedProductSales {
  productId: string;
  /** 净数量 */
  qty: number;
  /** 净销售金额（销售 − 退货，可能为负） */
  amount: number;
  costAmount: number;
  grossProfit: number;
}

export interface RankedCustomerSales {
  customerId: string;
  /** 单据笔数 = 销售单 + 退货单 */
  orderCount: number;
  salesAmount: number;
  receivedAmount: number;
  unpaidAmount: number;
  grossProfit: number;
}

/** 榜单默认取前 15 名 */
export const TOP_RANK_LIMIT = 15;

export function emptySalesTotals(): SalesTotals {
  return {
    salesAmount: 0,
    receivedAmount: 0,
    unpaidAmount: 0,
    grossProfit: 0,
    costAmount: 0,
    totalQty: 0,
    orderCount: 0,
    saleOrderCount: 0,
    returnOrderCount: 0,
  };
}

/** 销售 / 退货聚合共用同一组字段，避免两边的 `_sum` 漏项 */
const SALES_TOTALS_SUM = {
  receivableAmount: true,
  receivedAmount: true,
  unpaidAmount: true,
  costAmount: true,
  grossProfit: true,
  totalQty: true,
} as const;

function ordersInRange(range: SalesPeriodRange, orderType: OrderType) {
  return {
    orderType,
    status: OrderStatus.COMPLETED,
    orderDate: { gte: range.startDate, lte: range.endDate },
  };
}

/** 区间内「已完成销售 − 已完成退货」的净额汇总（不含报价单/草稿/作废单） */
export async function loadSalesTotals(db: PrismaClient, range: SalesPeriodRange): Promise<SalesTotals> {
  const [sales, returns] = await Promise.all([
    db.salesOrder.aggregate({
      where: ordersInRange(range, OrderType.SALE),
      _sum: SALES_TOTALS_SUM,
      _count: { id: true },
    }),
    db.salesOrder.aggregate({
      where: ordersInRange(range, OrderType.RETURN),
      _sum: SALES_TOTALS_SUM,
      _count: { id: true },
    }),
  ]);

  const net = (sold: unknown, returned: unknown) => round2(Number(sold ?? 0) - Number(returned ?? 0));
  return {
    salesAmount: net(sales._sum.receivableAmount, returns._sum.receivableAmount),
    receivedAmount: net(sales._sum.receivedAmount, returns._sum.receivedAmount),
    unpaidAmount: net(sales._sum.unpaidAmount, returns._sum.unpaidAmount),
    grossProfit: net(sales._sum.grossProfit, returns._sum.grossProfit),
    costAmount: net(sales._sum.costAmount, returns._sum.costAmount),
    totalQty: net(sales._sum.totalQty, returns._sum.totalQty),
    orderCount: sales._count.id + returns._count.id,
    saleOrderCount: sales._count.id,
    returnOrderCount: returns._count.id,
  };
}

function compareRanked(left: { amount: number; qty?: number; id: string }, right: { amount: number; qty?: number; id: string }) {
  if (right.amount !== left.amount) return right.amount - left.amount;
  const leftQty = left.qty ?? 0;
  const rightQty = right.qty ?? 0;
  if (rightQty !== leftQty) return rightQty - leftQty;
  return left.id.localeCompare(right.id);
}

/**
 * 商品销售榜：全量明细按 `productId` 聚合 → 扣退货 → 按净额降序 → 取前 `limit` 名。
 * 不再在销售聚合上提前 `take`，否则毛销售第 16 名之后的商品会被整条丢掉。
 */
export async function loadTopProductSales(
  db: PrismaClient,
  range: SalesPeriodRange & { limit?: number },
): Promise<RankedProductSales[]> {
  const [salesRows, returnRows] = await Promise.all([
    db.salesOrderItem.groupBy({
      by: ['productId', 'unitRate'],
      where: { order: ordersInRange(range, OrderType.SALE) },
      _sum: { qty: true, amount: true, grossProfit: true, costAmount: true },
    }),
    db.salesOrderItem.groupBy({
      by: ['productId', 'unitRate'],
      where: { order: ordersInRange(range, OrderType.RETURN) },
      _sum: { qty: true, amount: true, grossProfit: true, costAmount: true },
    }),
  ]);

  const totals = new Map<string, { qty: number; amount: number; costAmount: number; grossProfit: number }>();
  const accumulate = (rows: typeof salesRows, sign: 1 | -1) => {
    for (const row of rows) {
      const current = totals.get(row.productId) ?? { qty: 0, amount: 0, costAmount: 0, grossProfit: 0 };
      const unitRate = Number(row.unitRate ?? 1);
      const safeRate = Number.isFinite(unitRate) && unitRate > 0 ? unitRate : 1;
      current.qty += sign * Number(row._sum.qty ?? 0) * safeRate;
      current.amount += sign * Number(row._sum.amount ?? 0);
      current.costAmount += sign * Number(row._sum.costAmount ?? 0);
      current.grossProfit += sign * Number(row._sum.grossProfit ?? 0);
      totals.set(row.productId, current);
    }
  };
  accumulate(salesRows, 1);
  accumulate(returnRows, -1);

  return [...totals.entries()]
    .map(([productId, sums]) => ({
      productId,
      qty: round2(sums.qty),
      amount: round2(sums.amount),
      costAmount: round2(sums.costAmount),
      grossProfit: round2(sums.grossProfit),
    }))
    .sort((left, right) => compareRanked({ ...left, id: left.productId }, { ...right, id: right.productId }))
    .slice(0, range.limit ?? TOP_RANK_LIMIT);
}

/**
 * 客户销售榜：全量单据按 `customerId` 聚合 → 扣退货 → 按净销售额降序 → 取前 `limit` 名。
 * `orderCount` 仍是「销售单 + 退货单」的笔数，与旧字段语义一致。
 */
export async function loadTopCustomerSales(
  db: PrismaClient,
  range: SalesPeriodRange & { limit?: number },
): Promise<RankedCustomerSales[]> {
  const [salesRows, returnRows] = await Promise.all([
    db.salesOrder.groupBy({
      by: ['customerId'],
      where: ordersInRange(range, OrderType.SALE),
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      _count: { id: true },
    }),
    db.salesOrder.groupBy({
      by: ['customerId'],
      where: ordersInRange(range, OrderType.RETURN),
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      _count: { id: true },
    }),
  ]);

  const totals = new Map<string, {
    orders: number;
    receivable: number;
    received: number;
    unpaid: number;
    grossProfit: number;
  }>();
  const accumulate = (rows: typeof salesRows, sign: 1 | -1) => {
    for (const row of rows) {
      const current = totals.get(row.customerId) ?? { orders: 0, receivable: 0, received: 0, unpaid: 0, grossProfit: 0 };
      current.orders += row._count.id;
      current.receivable += sign * Number(row._sum.receivableAmount ?? 0);
      current.received += sign * Number(row._sum.receivedAmount ?? 0);
      current.unpaid += sign * Number(row._sum.unpaidAmount ?? 0);
      current.grossProfit += sign * Number(row._sum.grossProfit ?? 0);
      totals.set(row.customerId, current);
    }
  };
  accumulate(salesRows, 1);
  accumulate(returnRows, -1);

  return [...totals.entries()]
    .map(([customerId, sums]) => ({
      customerId,
      orderCount: sums.orders,
      salesAmount: round2(sums.receivable),
      receivedAmount: round2(sums.received),
      unpaidAmount: round2(sums.unpaid),
      grossProfit: round2(sums.grossProfit),
    }))
    .sort((left, right) => compareRanked(
      { amount: left.salesAmount, id: left.customerId },
      { amount: right.salesAmount, id: right.customerId },
    ))
    .slice(0, range.limit ?? TOP_RANK_LIMIT);
}

/** 北京时间的「今日 00:00」「今日 23:59:59.999」与「本月 1 日 00:00」（用 UTC 运算，不依赖服务器时区） */
export function businessPeriodStarts(now: Date): { startOfToday: Date; endOfToday: Date; startOfMonth: Date } {
  const offsetMs = 8 * 60 * 60 * 1000;
  const local = new Date(now.getTime() + offsetMs);
  const startOfToday = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs);
  return {
    startOfToday,
    endOfToday: new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000 - 1),
    startOfMonth: new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - offsetMs),
  };
}

export interface DashboardSalesSummary {
  today: SalesTotals;
  month: SalesTotals;
}

/**
 * 仪表盘今日/本月摘要：销售与退货分别聚合后做 `SALE − RETURN` 净额。
 * 旧实现只取 `orderType: SALE`，当天开单 ¥10,000 再退货 ¥10,000，仪表盘仍显示销售额与毛利 ¥10,000。
 */
export async function loadDashboardSalesSummary(db: PrismaClient, now: Date = new Date()): Promise<DashboardSalesSummary> {
  const { startOfToday, endOfToday, startOfMonth } = businessPeriodStarts(now);
  const [today, month] = await Promise.all([
    loadSalesTotals(db, { startDate: startOfToday, endDate: endOfToday }),
    loadSalesTotals(db, { startDate: startOfMonth, endDate: endOfToday }),
  ]);
  return { today, month };
}
