import { divideBigIntHalfUp, divideRound4, round2, round4, scaledBigIntToNumber, toScaledBigInt } from '@/lib/money';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';

export interface PurchaseInventoryPostingInput {
  beforeQty: number;
  currentCost: number;
  qty: number;
  unitRate: number;
  unitPrice: number;
}

export interface PurchaseInventoryPosting {
  beforeQty: number;
  addQty: number;
  afterQty: number;
  unitBasePrice: number;
  weightedCost: number;
}

/** Calculate the stock and moving weighted cost posted by one purchase-order line. */
export function calculatePurchaseInventoryPosting(input: PurchaseInventoryPostingInput): PurchaseInventoryPosting {
  const beforeQty = Number(input.beforeQty);
  const addQty = round2(Number(input.qty) * Number(input.unitRate));
  // v2.2.78：统一改用 money.ts 的 BigInt 十进制定点除法（half-up 到 4 位小数）。
  const unitBasePrice = divideRound4(Number(input.unitPrice), Number(input.unitRate));
  const afterQty = round2(beforeQty + addQty);
  // 移动加权成本 `(beforeQty * currentCost + addQty * unitBasePrice) / afterQty`
  // 用 8 位定点的 BigInt 分子（数量 4 位 × 成本/单价 4 位）再除以 afterQty，
  // 完全避开浮点乘法与 round(EPSILON) 的半分误差。
  const weightedCost = beforeQty > 0 && afterQty > 0
    ? weightedAverageCost4(beforeQty, Number(input.currentCost), addQty, unitBasePrice, afterQty)
    : unitBasePrice;

  return { beforeQty, addQty, afterQty, unitBasePrice, weightedCost };
}

function weightedAverageCost4(beforeQty: number, currentCost: number, addQty: number, unitBasePrice: number, afterQty: number): number {
  const beforeScaled4 = toScaledBigInt(beforeQty, 4);
  const costScaled4 = toScaledBigInt(currentCost, 4);
  const addScaled4 = toScaledBigInt(addQty, 4);
  const baseScaled4 = toScaledBigInt(unitBasePrice, 4);
  const afterScaled4 = toScaledBigInt(afterQty, 4);
  if (afterScaled4 <= 0n) return unitBasePrice;
  // 分子 = beforeQty*cost + addQty*unitBasePrice，均为 8 位定点（×10^8）。
  // 加权成本 ×10^4 = 分子(×10^8) / afterQty(×10^4)，正好是 divide(分子, afterScaled4)。
  const numerator = beforeScaled4 * costScaled4 + addScaled4 * baseScaled4;
  const sign = numerator < 0n ? -1n : 1n;
  const abs = numerator < 0n ? -numerator : numerator;
  const scaled4 = divideBigIntHalfUp(abs, afterScaled4);
  return scaledBigIntToNumber(sign * scaled4, 4);
}

/** v2.2.78：保留导出别名，统一走 money.ts 的十进制 round4。 */
export function round4Decimal(value: number): number {
  return round4(value);
}

/** v2.1.98：进货入库写库前校验数量与成本列（Decimal(12,2) / Decimal(14,4) 同为 10 位整数上限） */
export function assertPurchasePostingWithinLimit(productLabel: string, posting: PurchaseInventoryPosting): void {
  if (exceedsDecimalLimit(posting.afterQty, MAX_DECIMAL_12_2)) {
    throw new Error(`商品“${productLabel}”本次入库后库存（${posting.afterQty}）超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
  }
  if (exceedsDecimalLimit(posting.unitBasePrice, MAX_DECIMAL_12_2)) {
    throw new Error(`商品“${productLabel}”折算后的进货单价（${posting.unitBasePrice}）超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小进货单价或换算率`);
  }
  if (exceedsDecimalLimit(posting.weightedCost, MAX_DECIMAL_12_2)) {
    throw new Error(`商品“${productLabel}”的移动加权成本（${posting.weightedCost}）超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小进货单价或换算率`);
  }
}
