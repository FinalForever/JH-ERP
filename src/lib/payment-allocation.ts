import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from './order-amount-limits';
import { OrderStatus } from '@/generated/prisma/enums';
import type { Prisma } from '@/generated/prisma/client';
import { round2 } from '@/lib/money';
import { lockCustomers, lockPurchaseOrders, lockSalesOrders, lockSuppliers, sortedUniqueIds } from '@/lib/row-locks';

/**
 * 收付款核销链路的统一锁序（v2.1.82）
 *
 *   1. 核销单据：sales_orders（收款）/ purchase_orders（付款），去重后按 `id` 升序一次锁齐
 *   2. 往来方：customers / suppliers，按 `id` 升序
 *   3. fund_accounts：按 `id` 升序（由调用方在 2 之后、写流水之前取齐）
 *   4. fund_flows：资金单据本身（只在改单/作废时锁，且永远最后）
 *
 * 和 `src/lib/row-locks.ts` 的全库顺序完全一致：销售/进货的改单与作废都是「先锁单据、
 * 再锁往来方、再锁商品/规格、最后锁账户与流水」。核销链路老代码是「先锁往来方、
 * 再锁单据」的反向顺序，同一个客户一边收款核销、一边被改单作废时会互相等待成
 * AB/BA 死锁（40P01），整单回滚。因此这里所有导出函数都只按上面的顺序取锁。
 *
 * 「按日期 FIFO 自动核销」还有一层时序问题：候选单据要先查出来才知道锁哪些行，
 * 而「查」和「锁」之间可能有并发写入。做法是先读候选 → 按 `id` 升序一次锁齐 →
 * 加锁后复查候选集，若集合变大就抛 `AllocationRetryError` 放弃本次事务、由
 * `withAllocationRetry` 重跑一次干净的「单向加锁」，绝不出现「先锁大 id、再锁小 id」
 * 的倒序取锁。
 */

export interface AllocationRequest {
  orderId: string;
  amount: number;
}

export type ValidatedAllocation = AllocationRequest;

/** 核销单据的归属：收款看销售单，付款看进货单 */
export type AllocationKind = 'RECEIPT' | 'PAYMENT';

/** 候选集在「读 → 锁」之间发生变化时的可重试错误（放弃事务后重跑） */
export class AllocationRetryError extends Error {
  constructor(message = '核销单据状态在加锁过程中发生变化，请重试') {
    super(message);
    this.name = 'AllocationRetryError';
  }
}

/** Prisma / PostgreSQL 的可重试并发错误：写冲突、序列化失败、死锁 */
const RETRYABLE_DB_CODES = new Set(['P2034', '40001', '40P01']);

export function isRetryableAllocationError(error: unknown): boolean {
  if (error instanceof AllocationRetryError) return true;
  const record = error as { code?: unknown; meta?: { code?: unknown } } | null;
  for (const code of [record?.code, record?.meta?.code]) {
    if (typeof code === 'string' && RETRYABLE_DB_CODES.has(code)) return true;
  }
  return false;
}

/**
 * 事务级重试：只重跑可重试的并发错误。
 * 事务本身是原子的，重跑不会留下半笔账；默认 3 次，仍失败就把最后一个错误抛给调用方。
 */
export async function withAllocationRetry<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (!isRetryableAllocationError(error) || attempt === attempts - 1) throw error;
    }
  }
  throw lastError;
}

export function assertSettlementWithinBalance(
  kind: AllocationKind,
  settledAmount: number,
  outstandingBalance: number,
): void {
  const rawAmount = Number(settledAmount);
  const rawBalance = Number(outstandingBalance);
  const partyLabel = kind === 'RECEIPT' ? '客户当前欠款' : '供应商当前应付欠款';

  if (!Number.isFinite(rawAmount)) {
    throw new Error('结算金额必须是有效的正数');
  }
  if (!Number.isFinite(rawBalance)) {
    throw new Error(`${partyLabel}余额无效，请先核对往来账`);
  }
  const amount = round2(rawAmount);
  const balance = round2(rawBalance);
  if (amount <= 0) {
    throw new Error('结算金额必须是有效的正数');
  }
  if (balance < 0) {
    throw new Error(`${partyLabel}余额无效，请先核对往来账`);
  }
  if (amount > balance) {
    throw new Error(`结算金额超过${partyLabel}余额（可结算 ¥${balance.toFixed(2)}）`);
  }
}

/**
 * 把一张资金单据的旧账户拆分「回滚」进调用方锁定好的余额表（改单与作废共用）。
 *
 *  - `IN`（收款/其他收入）回滚：余额要先够退，退不够直接拒绝（message 与调用方一致）；
 *  - `OUT`（付款/其他支出）回滚：旧付款金额**加回**余额。
 *
 * 之后判定新付款是否超余额时，一律只看这张表里的现值：回滚已经加过一次，
 * 绝不能再叠加旧拆分明细。v2.1.82 的 `PUT /api/finance/orders/[id]` 就是在这里叠了两次：
 * 余额 100 + 原付款 80（真实可用 180）改大到 250 被误放行，落库后账户余额成 -70。
 */
export function applyRolledBackSplits(
  balances: Map<string, number>,
  splits: ReadonlyArray<{ accountId: string; amount: number }>,
  direction: 'IN' | 'OUT',
): void {
  // 先在一份副本上算完再一次性写回：IN 退不起时抛错，余额表必须原样不动
  // （调用方随后会因异常整笔回滚，但内存里的锁定余额也不该留下半笔）。
  const working = new Map(balances);
  for (const split of splits) {
    const amount = round2(Number(split.amount));
    if (amount <= 0) continue;
    const current = working.get(split.accountId);
    if (current === undefined) throw new Error('原结算账户不存在，无法回滚');
    if (direction === 'IN') {
      const projected = round2(current - amount);
      if (projected < 0) throw new Error('账户现有余额不足以撤销该入账资金，未回滚任何账目');
      working.set(split.accountId, projected);
    } else {
      const projected = round2(current + amount);
      if (exceedsDecimalLimit(projected, MAX_DECIMAL_12_2)) {
        throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
      }
      working.set(split.accountId, projected);
    }
  }
  for (const [accountId, balance] of working) balances.set(accountId, balance);
}

/**
 * 改单出账前的余额判定：按「已回滚旧流水」的锁定余额逐账户算 `余额 - 本次付款`，不得为负。
 * 传进来的 `balances` 必须是 `applyRolledBackSplits` 处理过的同一张表（同一笔事务内、同一批行锁）。
 */
export function assertLockedBalancesCoverPayments(
  payments: ReadonlyArray<{ accountId: string; amount: number }>,
  balances: Map<string, number>,
): void {
  for (const payment of payments) {
    const amount = round2(Number(payment.amount));
    if (amount <= 0) continue;
    const projected = round2((balances.get(payment.accountId) || 0) - amount);
    if (projected < 0) throw new Error('付款金额超过锁定后的账户可用余额');
  }
}

/**
 * 纯校验（不加锁、不读库）：金额规范化、单据不重复、按单核销合计必须等于结算总额。
 * 放在取锁之前，参数错误不必先去抢占行锁。
 */
export function normalizeAllocations(
  allocations: readonly AllocationRequest[],
  totalSettled: number,
): AllocationRequest[] {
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

  return normalized;
}

/** 锁核销单据（第 1 级）：去重后按 id 升序、分块一次锁齐 */
export async function lockAllocationOrderRows(
  tx: Prisma.TransactionClient,
  kind: AllocationKind,
  orderIds: ReadonlyArray<string | null | undefined>,
): Promise<string[]> {
  const ids = sortedUniqueIds(orderIds);
  if (ids.length === 0) return [];
  return kind === 'RECEIPT' ? lockSalesOrders(tx, ids) : lockPurchaseOrders(tx, ids);
}

/** 锁往来方（第 2 级）：收款的客户 / 付款的供应商 */
export async function lockAllocationParty(
  tx: Prisma.TransactionClient,
  kind: AllocationKind,
  partyIds: ReadonlyArray<string | null | undefined>,
): Promise<string[]> {
  const ids = sortedUniqueIds(partyIds);
  if (ids.length === 0) return [];
  return kind === 'RECEIPT' ? lockCustomers(tx, ids) : lockSuppliers(tx, ids);
}

/**
 * 统一锁序的前两级：核销单据 → 往来方。
 * 只落这两级锁时用它；后面还要锁资金账户的调用方，在它返回之后接着 lockFundAccounts。
 */
export async function lockAllocationTargets(
  tx: Prisma.TransactionClient,
  kind: AllocationKind,
  partyId: string,
  orderIds: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  await lockAllocationOrderRows(tx, kind, orderIds);
  // 往来方不存在时这里锁不到行，交给随后的 validateLockedAllocations 报「客户/供应商不存在」
  await lockAllocationParty(tx, kind, [partyId]);
}

/**
 * 已持有行锁之后的校验：往来方余额、单据归属/状态/未结余额。
 * 必须在 `lockAllocationTargets`（或等价的取锁顺序）之后调用，否则读到的是没锁住的值。
 */
export async function validateLockedAllocations(
  tx: Prisma.TransactionClient,
  kind: AllocationKind,
  partyId: string,
  normalized: readonly AllocationRequest[],
  totalSettled: number,
): Promise<ValidatedAllocation[]> {
  const partyRows = kind === 'RECEIPT'
    ? await tx.$queryRaw<Array<{ id: string; outstanding_balance: number; is_active: boolean }>>`
        SELECT id, is_active, debt_balance::float8 AS outstanding_balance FROM customers WHERE id = ${partyId}
      `
    : await tx.$queryRaw<Array<{ id: string; outstanding_balance: number; is_active: boolean }>>`
        SELECT id, is_active, payable_balance::float8 AS outstanding_balance FROM suppliers WHERE id = ${partyId}
      `;
  if (partyRows.length === 0) throw new Error(kind === 'RECEIPT' ? '客户不存在' : '供应商不存在');
  // v2.1.91：软删除（`is_active = false`）的客户/供应商不在列表里、也不参与对账，
  // 但旧判定只看余额，收款/付款照样能把欠款/应付写回已删除档案（冲出一截谁都不看的余额）。
  if (partyRows[0].is_active === false) {
    throw new Error(kind === 'RECEIPT' ? '客户已删除，请先恢复客户档案后再收款' : '供应商已删除，请先恢复供应商档案后再付款');
  }
  assertSettlementWithinBalance(kind, totalSettled, partyRows[0].outstanding_balance);

  for (const allocation of normalized) {
    if (kind === 'RECEIPT') {
      const order = await tx.salesOrder.findUnique({ where: { id: allocation.orderId } });
      if (!order || order.status !== OrderStatus.COMPLETED || order.orderType !== 'SALE' || order.ledgerApplied === false) {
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

  return normalized.map((allocation) => ({ orderId: allocation.orderId, amount: allocation.amount }));
}

/**
 * 建单路径的便捷入口：纯校验 → 锁单据 → 锁往来方 → 校验。
 * 调用方随后按全库顺序锁 fund_accounts，再写账户、往来账与流水。
 */
export async function lockAndValidateAllocations(
  tx: Prisma.TransactionClient,
  kind: AllocationKind,
  partyId: string,
  allocations: readonly AllocationRequest[],
  totalSettled: number,
): Promise<ValidatedAllocation[]> {
  const normalized = normalizeAllocations(allocations, totalSettled);
  await lockAllocationTargets(tx, kind, partyId, normalized.map((allocation) => allocation.orderId));
  return validateLockedAllocations(tx, kind, partyId, normalized, totalSettled);
}

export interface FifoAllocationPlanItem {
  orderId: string;
  orderNo: string;
  amount: number;
}

export class AllocationPlanError extends Error {}

/**
 * 按单据日期 FIFO 生成核销计划（纯函数，不改库）：
 * 传入的 orders 必须已按「单据日期升序、id 升序」排好，计划逐单吃满未结额直到本次收款用完。
 * 返回的 items 顺序就是写库顺序，合计不会超过 payAmount，也不会超过任一单据的未结额。
 */
export function planFifoAllocations(
  orders: ReadonlyArray<{ id: string; orderNo: string; unpaidAmount: number | { toString(): string } }>,
  payAmount: number,
): { items: FifoAllocationPlanItem[]; allocated: number; remaining: number } {
  let remaining = round2(Number(payAmount));
  if (!Number.isFinite(remaining) || remaining <= 0) throw new AllocationPlanError('收款金额必须是有效的正数');

  const items: FifoAllocationPlanItem[] = [];
  for (const order of orders) {
    if (remaining <= 0) break;
    const unpaid = round2(Number(order.unpaidAmount));
    if (!Number.isFinite(unpaid) || unpaid <= 0) continue;
    const apply = round2(Math.min(remaining, unpaid));
    if (apply <= 0) continue;
    items.push({ orderId: order.id, orderNo: order.orderNo, amount: apply });
    remaining = round2(remaining - apply);
  }

  const allocated = round2(items.reduce((sum, item) => sum + item.amount, 0));
  return { items, allocated, remaining };
}
