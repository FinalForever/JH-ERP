import type { Prisma } from '@/generated/prisma/client';
import { round2 } from './money';

/**
 * 列表表尾财务汇总的口径 —— v2.1.91
 *
 * 列表页的表尾金额（应收/实收/待收/毛利、应付/已付/待付）长期直接复用**列表筛选条件**去 aggregate：
 *   · 取消勾选「隐藏已作废」或按状态筛选时，草稿与作废单据被算进金额；
 *   · 混合视图（同时看销售/退货，或包含报价单）里，报价单被算进应收，退货单的金额又被正着加，
 *     表尾于是和「销售 − 退货」的真实口径对不上。
 *
 * 这里把口径固化：
 *   · 汇总永远只算 `status = COMPLETED`（包含 `ledgerApplied = false` 的历史导入已完成销售单，与
 *     `/api/analytics`、`/api/dashboard` 以及移动端「经营分析 → 销售统计」趋势图保持同一销售口径；
 *     应收欠款与对账核销仍在 `reconciliation` / `unpaid-orders` / `customer-statement` 等财务接口中单独过滤 `ledgerApplied = true`）；
 *   · 按 `orderType` 单类型筛选时（QUOTE / RETURN），就按该类型汇总；
 *   · 混合视图排除报价单，销售退货单的金额按负数计入（净额）。
 */
export type SalesListSummaryMode = 'mixed' | 'quote' | 'return' | 'sale-only';

export function resolveSalesListSummaryMode(orderType: string | null | undefined): SalesListSummaryMode {
  if (orderType === 'QUOTE') return 'quote';
  if (orderType === 'RETURN') return 'return';
  if (orderType === 'SALE') return 'sale-only';
  return 'mixed';
}

/** 汇总用的 where：在列表筛选之上固定「已完成」，并按模式约束单据类型。 */
export function salesSummaryWhere(
  base: Prisma.SalesOrderWhereInput,
  mode: SalesListSummaryMode,
): Prisma.SalesOrderWhereInput {
  const and: Prisma.SalesOrderWhereInput[] = [base, { status: 'COMPLETED' }];
  if (mode === 'quote') and.push({ orderType: 'QUOTE' });
  if (mode === 'return') and.push({ orderType: 'RETURN' });
  if (mode === 'sale-only') and.push({ orderType: 'SALE' });
  // 混合视图：报价单不计入金额（退货单另行按负数抵扣，见 netSalesSummary）
  if (mode === 'mixed') and.push({ orderType: { not: 'QUOTE' } });
  return { AND: and };
}

export interface SalesAmountSummary {
  receivableAmount: number;
  receivedAmount: number;
  unpaidAmount: number;
  grossProfit: number;
}

/**
 * 把「非退货单据的合计」与「退货单据的合计」合成净额。
 * 退货单在库里存的是正数金额，净额 = 正向合计 − 退货合计。
 */
export function netSalesSummary(
  positive: SalesAmountSummary,
  returns: SalesAmountSummary,
  mode: SalesListSummaryMode,
): SalesAmountSummary {
  if (mode !== 'mixed') return positive;
  return {
    receivableAmount: round2(positive.receivableAmount - returns.receivableAmount),
    receivedAmount: round2(positive.receivedAmount - returns.receivedAmount),
    unpaidAmount: round2(positive.unpaidAmount - returns.unpaidAmount),
    grossProfit: round2(positive.grossProfit - returns.grossProfit),
  };
}

/** 进货列表汇总：永远排除已作废单据。 */
export function purchaseSummaryWhere(base: Prisma.PurchaseOrderWhereInput): Prisma.PurchaseOrderWhereInput {
  return { AND: [base, { status: { not: 'VOIDED' } }] };
}
