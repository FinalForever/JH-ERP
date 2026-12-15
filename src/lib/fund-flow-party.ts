import { FundFlowType } from '@/generated/prisma/client';

/**
 * v2.1.85：资金流水的「往来方与类型」匹配规则，单点定义。
 *
 * 背景：`PATCH /api/finance/orders/[id]`（作废）会在 `rollbackFlowEffects` 里拒绝三类流水——
 *   ① 其他收入/其他支出带客户或供应商（「其他收支存在异常往来或核销关联，已拒绝作废」）；
 *   ② 收款单带供应商、付款单带客户（「收付款单关联对象类型异常，已拒绝作废」）。
 * 但 `POST /api/finance` 过去只要 `customerId`/`supplierId` 是合法字符串就原样落库，于是 API 客户端（或将来某个
 * 前端改动）传错字段就能写进一条**永远作废不了**的流水：作废被拒 → 账户余额与客户欠款都退不回来，只能改库。
 *
 * 所以把规则收成一个纯函数：建单前用它拦（400），落库时再用 `normalizeFlowParty` 按类型归零一次，两边共用同一份判断。
 * 返回值是给用户看的完整中文原因，`null` 表示这个组合合法。
 */
export function flowPartyMismatchReason(
  flowType: FundFlowType,
  party: { customerId?: string | null; supplierId?: string | null }
): string | null {
  const hasCustomer = Boolean(party.customerId);
  const hasSupplier = Boolean(party.supplierId);
  if (!hasCustomer && !hasSupplier) return null;
  switch (flowType) {
    case FundFlowType.OTHER_IN:
    case FundFlowType.OTHER_OUT:
      return '其他收入/其他支出不能关联客户或供应商，请清空往来单位后重试';
    case FundFlowType.CUSTOMER_RECEIPT:
      return hasSupplier ? '收款单只能关联客户，不能关联供应商' : null;
    case FundFlowType.SUPPLIER_PAYMENT:
      return hasCustomer ? '付款单只能关联供应商，不能关联客户' : null;
    default:
      // TRANSFER 等由别的路由写入的类型不由这里落库，保守拒绝任何往来方。
      return '该类型的资金单据不能关联客户或供应商';
  }
}

/** 落库前按类型归零：只有收款单写 customer_id、只有付款单写 supplier_id。 */
export function normalizeFlowParty(
  flowType: FundFlowType,
  party: { customerId?: string | null; supplierId?: string | null }
): { customerId: string | null; supplierId: string | null } {
  return {
    customerId: flowType === FundFlowType.CUSTOMER_RECEIPT ? party.customerId || null : null,
    supplierId: flowType === FundFlowType.SUPPLIER_PAYMENT ? party.supplierId || null : null,
  };
}
