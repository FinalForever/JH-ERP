export interface VariantCostInput {
  /** 数字，或 Prisma Decimal 这类可 `Number()` 转换的值（调用方直接传 findMany 结果） */
  stockQty: number | string | { toString(): string };
  initialCost?: number | string | { toString(): string } | null;
  purchasePrice?: number | string | { toString(): string } | null;
}

function effectiveVariantCost(variant: VariantCostInput): number {
  return Number(variant.initialCost) || Number(variant.purchasePrice) || 0;
}

/**
 * Keep a multi-spec parent cost aligned with the purchase path: current inventory
 * value divided by current total stock. If stock is zero, use the caller's
 * latest-purchase fallback (the same zero-stock policy used by purchasing).
 */
function weightedVariantCost(variants: readonly VariantCostInput[], zeroStockFallback: number, decimals: number): number {
  const scale = 10 ** decimals;
  const round = (value: number) => {
    if (!Number.isFinite(value) || value === 0) return 0;
    const sign = value < 0 ? -1 : 1;
    return (sign * Math.round(Math.abs(value) * scale * (1 + Number.EPSILON))) / scale || 0;
  };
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
  if (totalStock <= 0) return round(Number(zeroStockFallback) || 0);

  return round(totalValue / totalStock);
}

/** 2 位小数版本（products.costPrice 为 Decimal(12,2) 的调用方） */
export function calculateWeightedVariantCost(
  variants: readonly VariantCostInput[],
  zeroStockFallback = 0
): number {
  return weightedVariantCost(variants, zeroStockFallback, 2);
}

/**
 * v2.1.99：4 位小数版本，进货改单/作废回滚链路（`purchases/[id]`）用同一个口径——
 * 只对正库存规格加权，全部无正库存时回退到调用方给的最近进货价 / 移动加权成本 / 0。
 */
export function calculateWeightedVariantCost4(
  variants: readonly VariantCostInput[],
  zeroStockFallback = 0
): number {
  return weightedVariantCost(variants, zeroStockFallback, 4);
}
