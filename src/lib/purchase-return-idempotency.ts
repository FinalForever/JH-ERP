import { createHash } from 'node:crypto';

export type PurchaseReturnIntent = {
  sourcePurchaseOrderId: string;
  accountId?: string | null;
  remark?: string | null;
  items: Array<{ sourcePurchaseOrderItemId: string; qty: number }>;
};

export function normalizePurchaseReturnIntent(intent: PurchaseReturnIntent) {
  return {
    sourcePurchaseOrderId: intent.sourcePurchaseOrderId,
    accountId: intent.accountId || null,
    remark: intent.remark?.trim() || null,
    items: [...intent.items]
      .map((item) => ({
        sourcePurchaseOrderItemId: item.sourcePurchaseOrderItemId,
        qty: Number(item.qty),
      }))
      .sort((a, b) => a.sourcePurchaseOrderItemId.localeCompare(b.sourcePurchaseOrderItemId)),
  };
}

export function hashPurchaseReturnIntent(intent: PurchaseReturnIntent): string {
  return createHash('sha256')
    .update(JSON.stringify(normalizePurchaseReturnIntent(intent)))
    .digest('hex');
}

export function isValidIdempotencyKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{20,100}$/.test(value);
}
