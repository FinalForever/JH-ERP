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
