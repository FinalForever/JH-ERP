/**
 * 对账单「本期合计」的符号口径 —— v2.1.91
 *
 * 对账单明细里退货单是**反向单据**：单据级 `receivableAmount` / `receivedAmount` / `debtDelta` 在生成条目时
 * 已经取过负号，但明细行的 `qty` / `amount` 与 `freightAmount` / `discountAmount` 仍是正数原值。
 * 旧合计把这些字段正着加，于是「本月退货 ¥300」会把件数、商品金额、运费与折让都往上加，
 * 与同一张对账单上的应收/欠款对不上；网页合计与 Excel 导出又都直接复用这份 totals，两边一起错。
 *
 * 这里把口径收敛到一处：按单据类型决定 `qty` / `goodsAmount` / `freightAmount` / `discountAmount` 的正负，
 * 金额类（应收/实收/欠款变动）本身已带符号，原样累加。
 */
export interface ReconTotalsEntry {
  docType: string;
  items: ReadonlyArray<{ qty: number; amount: number }>;
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
}

export interface ReconTotals {
  qty: number;
  goodsAmount: number;
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
}

const round2 = (value: number): number => {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 100;
  return (sign * Math.round(scaled * (1 + Number.EPSILON))) / 100 || 0;
};

export function sumReconTotals(entries: readonly ReconTotalsEntry[], returnDocTypes: ReadonlySet<string>): ReconTotals {
  return entries.reduce<ReconTotals>((acc, entry) => {
    const sign = returnDocTypes.has(entry.docType) ? -1 : 1;
    return {
      qty: round2(acc.qty + sign * entry.items.reduce((sum, item) => sum + Number(item.qty || 0), 0)),
      goodsAmount: round2(acc.goodsAmount + sign * entry.items.reduce((sum, item) => sum + Number(item.amount || 0), 0)),
      freightAmount: round2(acc.freightAmount + sign * Number(entry.freightAmount || 0)),
      discountAmount: round2(acc.discountAmount + sign * Number(entry.discountAmount || 0)),
      receivableAmount: round2(acc.receivableAmount + Number(entry.receivableAmount || 0)),
      receivedAmount: round2(acc.receivedAmount + Number(entry.receivedAmount || 0)),
      debtDelta: round2(acc.debtDelta + Number(entry.debtDelta || 0)),
    };
  }, { qty: 0, goodsAmount: 0, freightAmount: 0, discountAmount: 0, receivableAmount: 0, receivedAmount: 0, debtDelta: 0 });
}

/** 客户（销售）对账单：`销售退货单` 为反向单据 */
export function sumCustomerReconTotals(entries: readonly ReconTotalsEntry[]): ReconTotals {
  return sumReconTotals(entries, new Set(['销售退货单']));
}

/** 供应商（进货）对账单：`采购退货单` 为反向单据 */
export function sumSupplierReconTotals(entries: readonly ReconTotalsEntry[]): ReconTotals {
  return sumReconTotals(entries, new Set(['采购退货单']));
}
