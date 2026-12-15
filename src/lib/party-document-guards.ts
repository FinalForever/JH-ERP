/**
 * 单据写入时的往来方（客户/供应商）状态闸门。
 *
 * v2.1.88：软删除（`is_active = false`）与停用（`is_enabled = false`）过去被合并成一个判断，
 * 于是「客户已删除」只在非退货单时被拦，退货单（`RETURN`）可以照常往一个已删除的客户名下写
 * 销售退货与应收冲减——单据挂在一个已删除的档案上，恢复档案前既对不上账，也没人会去看。
 * 现在把两件事拆开：
 *
 *   - 已删除：**任何单据类型都拒绝**（含销售退货单），提示先恢复档案；
 *   - 已停用：保留历史口径——新开销售单/报价单拒绝，退货单放行（处理历史单据要用），
 *     改单时只有原单本身是退货单才放行换到停用客户。
 *
 * 客户不变时改单不拦（历史单据仍可继续编辑），闸门只在「新建」与「切换往来方」这两处生效。
 */

export type SalesPartyOrderType = 'SALE' | 'RETURN' | 'QUOTE';

export interface CustomerPartyState {
  isActive: boolean;
  isEnabled?: boolean | null;
}

export interface SupplierPartyState {
  isActive: boolean;
}

/** `POST /api/sales`：新建销售单/报价单/退货单时对所选客户的闸门 */
export function salesCreateCustomerBlockReason(
  orderType: SalesPartyOrderType | string,
  customer: CustomerPartyState,
): string | null {
  if (!customer.isActive) return '所选客户已删除，不能新建单据；请先恢复客户档案';
  if (orderType !== 'RETURN' && customer.isEnabled === false) return '所选客户已停用，不能新建销售单';
  return null;
}

/** `PUT /api/sales/[id]`：改单切换客户时对新客户的闸门（客户不变时不调用） */
export function salesCustomerSwitchBlockReason(
  orderType: SalesPartyOrderType | string,
  customer: CustomerPartyState,
): string | null {
  if (!customer.isActive) return '所选客户已删除，不能改为该客户；请先恢复客户档案';
  if (orderType !== 'RETURN' && customer.isEnabled === false) return '所选客户已停用，不能改为该客户';
  return null;
}

/** `PUT /api/purchases/[id]`：改单切换供应商时对新供应商的闸门（供应商不变时不调用） */
export function purchaseSupplierSwitchBlockReason(supplier: SupplierPartyState): string | null {
  if (!supplier.isActive) return '所选供应商已停用或删除，不能改为该供应商';
  return null;
}

/**
 * 作废单据时对往来方的闸门 —— v2.1.90
 *
 * 修的是什么：作废历史单据会反向写回 `customers.debt_balance` / `suppliers.payable_balance`。
 * 客户/供应商被软删除（`is_active = false`）后，档案既不在列表里、也不参与对账，
 * 但作废仍会把这笔余额写回去：欠款/应付凭空多出一截，挂在谁都不看的档案上，账就再也对不平。
 *
 * 口径：**只有本次作废真的会改动该往来方余额时**才拦（|变动| > 0.005）。已结清的单据、
 * 全额现金结算且没有欠款变动的单据照常可以作废——不能因为档案被删就把历史单据全锁死。
 * 调用方必须已在事务内锁住往来方并重读 `isActive`，这里只做判定。
 */
export function voidPartyBlockReason(
  kind: 'customer' | 'supplier',
  party: { isActive: boolean } | null | undefined,
  balanceDelta: number,
): string | null {
  if (!party || party.isActive) return null;
  if (Math.abs(Number(balanceDelta) || 0) <= 0.005) return null;
  return kind === 'customer'
    ? '客户已删除，请先恢复客户档案后再作废相关单据'
    : '供应商已删除，请先恢复供应商档案后再作废相关单据';
}

/**
 * 改单时对「当前往来方已软删除」的闸门 —— v2.1.91
 *
 * 修的是什么：`PUT /api/sales/[id]` / `PUT /api/purchases/[id]` 在往来方**未切换**时不拦历史单据（这是对的口径），
 * 但改单会先回滚原单欠款/应付、再按新明细重新挂账。客户/供应商被软删除后，这一步把余额写回一份
 * 列表与对账都看不到的档案：欠款/应付凭空出现，恢复档案前谁也不看。于是「作废」被闸门拦住，
 * 「改金额 / 草稿单转正挂账」却成了绕过去的入口。
 *
 * 口径与 `voidPartyBlockReason` 一致：**只有本次改单真的会改动该往来方余额时**才拦（|净变动| > 0.005），
 * 已结清全现结的单据照常改数量/备注。调用方必须已在事务内锁住往来方并重读 `isActive`。
 */
export function editPartyBalanceBlockReason(
  kind: 'customer' | 'supplier',
  party: { isActive: boolean } | null | undefined,
  balanceDelta: number,
): string | null {
  if (!party || party.isActive) return null;
  if (Math.abs(Number(balanceDelta) || 0) <= 0.005) return null;
  // 客户与供应商同一套文案（提示语按「往来方」统称，前端原样弹）
  return '往来方已删除，请先恢复档案后再修改单据金额或转正挂账';
}
