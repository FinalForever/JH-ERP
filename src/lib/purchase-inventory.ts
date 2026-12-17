import { round2 } from '@/lib/money';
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
  const unitBasePrice = round4(Number(input.unitPrice) / Number(input.unitRate));
  const afterQty = round2(beforeQty + addQty);
  const weightedCost = beforeQty > 0 && afterQty > 0
    ? round4((beforeQty * Number(input.currentCost) + addQty * unitBasePrice) / afterQty)
    : unitBasePrice;

  return { beforeQty, addQty, afterQty, unitBasePrice, weightedCost };
}

function round4(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 10000;
  return (sign * Math.round(scaled * (1 + Number.EPSILON))) / 10000 || 0;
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
