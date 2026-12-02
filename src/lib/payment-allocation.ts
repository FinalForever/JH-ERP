import { OrderStatus } from '@/generated/prisma/enums';
import type { Prisma } from '@/generated/prisma/client';
import { round2 } from '@/lib/money';

export interface AllocationRequest {
  orderId: string;
  amount: number;
}

export type ValidatedAllocation = AllocationRequest;

export function assertSettlementWithinBalance(
  kind: 'RECEIPT' | 'PAYMENT',
  settledAmount: number,
  outstandingBalance: number,
): void {
  const amount = round2(Number(settledAmount));
  const balance = round2(Number(outstandingBalance));
  const partyLabel = kind === 'RECEIPT' ? '客户当前欠款' : '供应商当前应付欠款';

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('结算金额必须是有效的正数');
  }
  if (!Number.isFinite(balance) || balance < 0) {
    throw new Error(`${partyLabel}余额无效，请先核对往来账`);
  }
  if (amount > balance) {
    throw new Error(`结算金额超过${partyLabel}余额（可结算 ¥${balance.toFixed(2)}）`);
  }
}

export async function lockAllocationOrderRows(
  tx: Prisma.TransactionClient,
  kind: 'RECEIPT' | 'PAYMENT',
  orderIds: readonly string[],
): Promise<void> {
  for (const orderId of [...new Set(orderIds)].sort()) {
    const locked = kind === 'RECEIPT'
      ? await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
      : await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM purchase_orders WHERE id = ${orderId} FOR UPDATE`;
    if (locked.length === 0) throw new Error('核销单据不存在');
  }
}

/**
 * Lock the party first, then allocation orders in deterministic order. Validate ownership,
 * state, uniqueness, outstanding balance, party-level balance, and settlement consistency.
 */
export async function lockAndValidateAllocations(
  tx: Prisma.TransactionClient,
  kind: 'RECEIPT' | 'PAYMENT',
  partyId: string,
  allocations: readonly AllocationRequest[],
  totalSettled: number,
): Promise<ValidatedAllocation[]> {
  const normalized = allocations.map((allocation) => ({
    orderId: allocation.orderId,
    amount: round2(Number(allocation.amount)),
  }));

  const seen = new Set<string>();
  for (const allocation of normalized) {
    if (seen.has(allocation.orderId)) throw new Error('核销单据不能重复');
    seen.add(allocation.orderId);
    if (!Number.isFinite(allocation.amount) || allocation.amount <= 0) {
      throw new Error('核销金额必须大于 0');
    }
  }

  const settled = round2(Number(totalSettled));
  if (normalized.length > 0) {
    const allocatedTotal = round2(normalized.reduce((sum, allocation) => sum + allocation.amount, 0));
    if (allocatedTotal !== settled) {
      throw new Error('存在按单核销时，核销合计必须等于本单结算总额');
    }
  }

  const partyRows = kind === 'RECEIPT'
    ? await tx.$queryRaw<Array<{ id: string; outstanding_balance: number }>>`
        SELECT id, debt_balance::float8 AS outstanding_balance FROM customers WHERE id = ${partyId} FOR UPDATE
      `
    : await tx.$queryRaw<Array<{ id: string; outstanding_balance: number }>>`
        SELECT id, payable_balance::float8 AS outstanding_balance FROM suppliers WHERE id = ${partyId} FOR UPDATE
      `;
  if (partyRows.length === 0) throw new Error(kind === 'RECEIPT' ? '客户不存在' : '供应商不存在');
  assertSettlementWithinBalance(kind, settled, partyRows[0].outstanding_balance);

  await lockAllocationOrderRows(tx, kind, normalized.map((allocation) => allocation.orderId));

  for (const allocation of normalized) {
    if (kind === 'RECEIPT') {
      const order = await tx.salesOrder.findUnique({ where: { id: allocation.orderId } });
      if (!order || order.status !== OrderStatus.COMPLETED || order.orderType !== 'SALE') {
        throw new Error('核销销售单不存在、未完成或不可核销');
      }
      if (order.customerId !== partyId) throw new Error('核销销售单所属客户与收款客户不一致');
      if (allocation.amount > round2(Number(order.unpaidAmount))) throw new Error(`核销金额超过销售单 ${order.orderNo} 的未收余额`);
    } else {
      const order = await tx.purchaseOrder.findUnique({ where: { id: allocation.orderId } });
      if (!order || order.status !== OrderStatus.COMPLETED) {
        throw new Error('核销进货单不存在、未完成或不可核销');
      }
      if (order.supplierId !== partyId) throw new Error('核销进货单所属供应商与付款供应商不一致');
      if (allocation.amount > round2(Number(order.unpaidAmount))) throw new Error(`核销金额超过进货单 ${order.orderNo} 的未付余额`);
    }
  }

  return normalized;
}
