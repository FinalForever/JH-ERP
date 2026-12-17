import type { CurrentUser } from '@/lib/types';

/**
 * v2.1.91：浏览器端（Client Component）用的权限判定。
 *
 * 服务端的 `hasPermission` 在 `src/lib/permissions.ts` 里，那个文件还带着 `next/server` 的 `NextResponse`，
 * 不该被前端组件拖进客户端包。这里保持同一套语义（ADMIN 全通、超管不算业务权限、员工按 permissions 白名单），
 * 让详情页的按钮显隐与接口的 403 判定完全一致——旧代码写死 `role === 'ADMIN'`，有 `sales.edit`
 * 权限的店员看不到「修改」按钮，而老板没有 `sensitive.purchasePrice` 时反而能看到进货价。
 */
// 与 src/lib/permissions.ts 中 adminOnly: true 权限项保持同步（避免在客户端包中引入 next/server）
const ADMIN_ONLY_PERMISSION_KEYS = new Set<string>([
  'settings.users.manage',
  'settings.init.manage',
]);

export function hasUserPermission(user: Pick<CurrentUser, 'role' | 'permissions' | 'isSuperAdmin'> | null | undefined, key: string): boolean {
  if (!user) return false;
  if (user.isSuperAdmin) return false;
  if (user.role === 'ADMIN') return true;
  if (ADMIN_ONLY_PERMISSION_KEYS.has(key)) return false;
  return user.permissions?.[key] === true;
}

export function hasAnyUserPermission(
  user: Pick<CurrentUser, 'role' | 'permissions' | 'isSuperAdmin'> | null | undefined,
  keys: readonly string[],
): boolean {
  return keys.some((key) => hasUserPermission(user, key));
}
