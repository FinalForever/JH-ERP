import { BALANCE_SETTLED_EPSILON } from './money';

/**
 * v2.1.85：供应商软删除闸门。
 *
 * 旧代码（`DELETE /api/suppliers`）只判 `payableBalance > 0`：正应付会被拦，**负数应付（已经预付/多付给供应商的钱）
 * 却直接放行**——删档之后这笔多付既没有往来方可以退，也不会再出现在任何列表里，等于把账做没了。
 * 现在与客户欠款同一口径：`Math.abs(payableBalance) <= 0.005` 才算结清，正负两个方向都拦；
 * 并且必须在事务内先 `lockSuppliers` 持锁重读，不能用事务外读到的旧余额判断（收款/进货并发时会把判定做在过期快照上）。
 */
export type SupplierDeleteTarget = {
  payableBalance: unknown;
};

export function supplierSoftDeleteBlockReason(existing: SupplierDeleteTarget): string | null {
  const payable = Number(existing.payableBalance);
  if (!Number.isFinite(payable)) {
    return '该供应商应付数据异常，无法确认是否结清，已拒绝删除';
  }
  if (Math.abs(payable) <= BALANCE_SETTLED_EPSILON) return null;
  return payable > 0
    ? `该供应商尚有 ¥${payable.toFixed(2)} 应付欠款，结清后再删除`
    : `该供应商账面应付为 ¥${payable.toFixed(2)}（预付/多付余额），请先冲平后再删除`;
}
