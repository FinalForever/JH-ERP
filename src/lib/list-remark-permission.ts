import type { CurrentUser } from '@/lib/types';

/**
 * 「单据备注 / 明细行备注」筛选权限：前端对服务端 `hasPermission(user, 'sensitive.customerAddress')` 的镜像。
 *
 * 备注是 AES-256-GCM 密文列，服务端在构造条件时按该权限丢弃（`canViewRemark`），
 * 列表/导出的备注列也按同一权限裁剪。前端必须与之一致：
 *  - 没有权限时**不渲染**备注输入框：留着只会让用户以为筛选生效（列表其实没过滤）；
 *  - 没有权限时**不下发** `remark` / `itemRemark` 参数：权限撤销后残留的输入状态不会继续发往服务端。
 *
 * 判定与服务端逐字对齐：平台超管不是账套用户（false）、账套 ADMIN 全权、STAFF 只看显式权限；
 * 拿不到用户时按无权限处理（fail-closed）。
 */
export function canFilterSensitiveRemark(
  user?: Pick<CurrentUser, 'role' | 'permissions' | 'isSuperAdmin'> | null,
): boolean {
  if (!user || user.isSuperAdmin) return false;
  if (user.role === 'ADMIN') return true;
  return user.permissions?.['sensitive.customerAddress'] === true;
}

/** 需要按 `sensitive.customerAddress` 门控的列表筛选参数（销售列表与采购列表共用同一组参数名） */
export const SENSITIVE_REMARK_FILTER_KEYS = ['remark', 'itemRemark'] as const;

export type SensitiveRemarkFilterKey = (typeof SENSITIVE_REMARK_FILTER_KEYS)[number];

export function isSensitiveRemarkFilterKey(key: string): key is SensitiveRemarkFilterKey {
  return (SENSITIVE_REMARK_FILTER_KEYS as readonly string[]).includes(key);
}
