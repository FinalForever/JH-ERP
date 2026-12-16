/**
 * v2.1.93：首页宫格 / 功能列表的入口权限判定。
 *
 * 旧的入口模型只有单个 `permission` 字段，遇到「任一权限即可」的页面（对账页要
 * `sensitive.customerDebt` 或 `sensitive.supplierDebt`；盘点要 `inventory.view` 或
 * `inventory.stocktake`）只能挑一个，另一个权限的员工点进去就是 403。
 * 现在入口可以额外声明 `requiresAny`：主权限满足、且命中其中任意一个才显示。
 */
export interface EntryPermission {
  /** 必须拥有的权限（空字符串 = 不需要权限） */
  permission: string;
  /** 任一即可的附加权限；不声明表示没有附加要求 */
  requiresAny?: readonly string[];
}

export function canSeeEntry(item: EntryPermission, can: (key: string) => boolean): boolean {
  if (item.permission && !can(item.permission)) return false;
  if (item.requiresAny && item.requiresAny.length > 0 && !item.requiresAny.some((key) => can(key))) return false;
  return true;
}
