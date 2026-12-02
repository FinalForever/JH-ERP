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
  const totalStock = variants.reduce((sum, variant) => sum + Number(variant.stockQty || 0), 0);
  if (totalStock <= 0) return Math.round((Number(zeroStockFallback) || 0) * 100) / 100;

  const totalValue = variants.reduce(
    (sum, variant) => sum + Number(variant.stockQty || 0) * effectiveVariantCost(variant),
    0
  );
  return Math.round((totalValue / totalStock) * 100) / 100;
}
