import { round2 } from '@/lib/money';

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
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}
