import { divideBigIntHalfUp, scaledBigIntToNumber, toScaledBigInt } from '@/lib/money';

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
 *
 * v2.2.78 M-2：不再用浮点累加 + EPSILON 舍入，改为 money.ts 的十进制 BigInt 定点实现：
 * 数量与成本各按 4 位小数（×10^4）定点，乘积为 8 位定点，与 purchase-inventory.ts 的
 * weightedAverageCost4 同口径（半分边界 half-up，大数值不丢精度）。
 */
function weightedVariantCost(variants: readonly VariantCostInput[], zeroStockFallback: number, decimals: number): number {
  let totalStock = 0n;
  let totalValue = 0n;
  for (const variant of variants) {
    // v2.1.91：只对正库存规格加权。负库存规格计入会使分母趋近 0 或分子变负，
    // 父商品 costPrice 算出负数或暴涨；全部无正库存时沿用零库存回退（调用方传入的
    // 最近进货价/原成本），与既有零库存口径一致。
    const qtyRaw = Number(variant.stockQty || 0);
    if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) continue;
    const qty = toScaledBigInt(qtyRaw, 4);
    if (qty <= 0n) continue;
    const cost = toScaledBigInt(effectiveVariantCost(variant), 4);
    totalStock += qty;
    totalValue += qty * cost;
  }
  if (totalStock <= 0n) {
    const fallback = Number(zeroStockFallback) || 0;
    return scaledBigIntToNumber(toScaledBigInt(fallback, decimals), decimals);
  }

  // 结果 ×10^decimals = totalValue(×10^8) / (totalStock(×10^4) × 10^(4-decimals))
  const sign = totalValue < 0n ? -1n : 1n;
  const absValue = totalValue < 0n ? -totalValue : totalValue;
  const divisor = totalStock * 10n ** BigInt(4 - decimals);
  const scaled = sign * divideBigIntHalfUp(absValue, divisor);
  return scaledBigIntToNumber(scaled, decimals);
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
