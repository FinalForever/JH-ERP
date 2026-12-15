export interface VariantCostInput {
  stockQty: number;
  initialCost?: number | null;
  purchasePrice?: number | null;
}

function effectiveVariantCost(variant: VariantCostInput): number {
  return Number(variant.initialCost) || Number(variant.purchasePrice) || 0;
}

/**
 * Keep a multi-spec parent cost aligned with the purchase path: current inventory
 * value divided by current total stock. If stock is zero, use the caller's
 * latest-purchase fallback (the same zero-stock policy used by purchasing).
 */
export function calculateWeightedVariantCost(
  variants: readonly VariantCostInput[],
  zeroStockFallback = 0
): number {
  // v2.1.91：只对正库存规格加权。负库存规格计入会使分母趋近 0 或分子变负，
  // 父商品 costPrice 算出负数或暴涨；全部无正库存时沿用零库存回退（调用方传入的
  // 最近进货价/原成本），与既有零库存口径一致。
  let totalStock = 0;
  let totalValue = 0;
  for (const variant of variants) {
    const qty = Number(variant.stockQty || 0);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    totalStock += qty;
    totalValue += qty * effectiveVariantCost(variant);
  }
  if (totalStock <= 0) return Math.round((Number(zeroStockFallback) || 0) * 100) / 100;

  return Math.round((totalValue / totalStock) * 100) / 100;
}
