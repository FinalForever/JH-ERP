/** 收付款「按单核销」的金额分配。 */
import { round2 } from './format.ts';

export interface UnpaidOrder { id: string; orderNo: string; orderDate: string; totalAmount: number; paidAmount: number; unpaidAmount: number }

/** 自动核销：从最早的未结单据开始分配结算金额（与电脑版「按单核销」口径一致：核销合计 = 实收 + 优惠）。 */
export function autoAllocate(orders: UnpaidOrder[], selected: Set<string>, total: number): Array<{ orderId: string; amount: number }> {
  let remaining = round2(total);
  const result: Array<{ orderId: string; amount: number }> = [];
  for (const order of orders) {
    if (!selected.has(order.id) || remaining <= 0) continue;
    const amount = round2(Math.min(remaining, Number(order.unpaidAmount)));
    if (amount > 0) {
      result.push({ orderId: order.id, amount });
      remaining = round2(remaining - amount);
    }
  }
  return result;
}

