/**
 * 采购退货的「展示口径」兼容字段 —— v2.1.91
 *
 * `PurchaseReturnManager` 的列表卡片与新建成功弹窗读的是 `returnAmount` / `supplierName` /
 * `sourceOrderNo` / `totalQty`，而 Prisma 模型只给 `totalAmount` / `supplier.name` /
 * `sourcePurchaseOrder.orderNo`（`totalQty` 根本没有）。字段对不上时列表的供应商与来源单号是空的、
 * 件数显示 undefined、新建弹窗金额恒为 ¥0.00。
 *
 * 这里在返回值里补齐这四个字段（原字段保持不变，老前端不受影响），`totalQty` 由明细数量汇总。
 */
export type PurchaseReturnDisplaySource = {
  totalAmount?: unknown;
  supplier?: { name?: string | null } | null;
  sourcePurchaseOrder?: { orderNo?: string | null } | null;
  items?: Array<{ qty?: unknown }> | null;
};

export function withReturnDisplayFields<T extends PurchaseReturnDisplaySource>(row: T) {
  const items = Array.isArray(row.items) ? row.items : [];
  let totalQtyCents = 0;
  for (const item of items) {
    const n = Number(item.qty || 0);
    if (!Number.isFinite(n) || n === 0) continue;
    totalQtyCents += (n < 0 ? -1 : 1) * Math.round(Math.abs(n) * 100 * (1 + Number.EPSILON));
  }
  const totalQty = totalQtyCents === 0 ? 0 : totalQtyCents / 100;
  return {
    ...row,
    returnAmount: row.totalAmount ?? null,
    supplierName: row.supplier?.name ?? '',
    sourceOrderNo: row.sourcePurchaseOrder?.orderNo ?? '',
    totalQty,
  };
}
