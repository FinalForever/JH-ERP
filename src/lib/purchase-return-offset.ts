import { OrderStatus, Prisma } from '@/generated/prisma/client';

/**
 * v2.1.86：采购退货 FIFO 冲抵的跨单状态机闸门。
 *
 * 对供应商 S 的某张进货单 A 退货时，退款优先冲减 S 的应付账款：`POST /api/purchases/returns` 按
 * 「orderDate, createdAt, id」取 S 名下所有 `COMPLETED 且 unpaidAmount > 0` 的进货单，逐张把
 * `payableAmount` / `unpaidAmount` 冲小，并为每一笔冲减写一条 `purchaseReturnDebtAllocation`
 * （`returnId` 指向那张退货单，`purchaseOrderId` 指向被冲的进货单）。
 *
 * 于是「一张进货单 B 的应付」可能被**别人**的退货单（来源是 A）改小。而 `PUT` / `PATCH` 旧代码只查
 * `purchaseReturn.sourcePurchaseOrderId = B`（B 自己是不是退货来源），看不到「他单退货冲本单」：
 *
 *  - 改单 B：按新明细重算 `payableAmount`，把冲减抹平；那张退货单里的 allocation 还在，日后作废
 *    退货单又按 allocation.amount 加回 —— 应付凭空多一笔。
 *  - 作废 B：按「已被冲小的」`unpaidAmount` 回减供应商应付，退货单里的 allocation 作废时再补一次。
 *
 * 所以：本单只要还有**有效**（`return.status !== VOIDED`）退货单挂着指向它的冲抵分摊，就必须先作废
 * 那些退货单。已作废退货单留下的 allocation 行不拦（金额已在作废时回补到本单与供应商）。
 *
 * 并发安全：`purchase_orders` 行锁由调用方在事务里先拿到（`SELECT ... FOR UPDATE`）。退货建单在写
 * allocation 之前必然先锁这张进货单（只有 `unpaidAmount > 0` 才进 FIFO 候选集，候选集里每张单都会被
 * `FOR UPDATE` 锁住并在锁后复查），所以本查询不会漏掉「正在提交的冲抵」。
 *
 * 单测：`tests/v2.1.86-purchase-return-offset-guards.test.ts`（源码契约）；
 * 真库：`tests/v2.1.86-purchase-return-offset-guard-integration.test.ts`（PGlite）。
 */

export const PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE = '该进货单已被采购退货冲抵应付，请先作废相关退货单后再操作';

/** 只要有一笔冲抵分摊仍挂在**有效**退货单上，就返回 true */
export async function hasActivePurchaseReturnOffset(
  tx: Prisma.TransactionClient,
  purchaseOrderId: string,
): Promise<boolean> {
  const count = await tx.purchaseReturnDebtAllocation.count({
    where: { purchaseOrderId, return: { status: { not: OrderStatus.VOIDED } } },
  });
  return count > 0;
}
