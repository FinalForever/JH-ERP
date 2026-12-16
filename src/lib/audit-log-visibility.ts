import type { Prisma } from '@/generated/prisma/client';

/**
 * 审计日志可见范围（v2.2.10）
 *
 * `public` 主账套里除了本账套自己的日志，还混着平台控制台与跨租户操作的日志：
 * 平台超管登录 / 改密 / 重置 2FA、建账套、删账套、邀请码增删改、平台设置变更、
 * 以及 IP 库这类平台级维护动作。这些行的 `tenantSchema` 也是 `public`，
 * 于是「系统初始化」页里拿到 `settings.auditLogs.view` 的租户管理员能翻到它们的
 * 操作人、来源 IP 与摘要——平台超管与其它账套的运维痕迹不该出现在账套自己的日志里。
 *
 * 这里按动作名前缀收敛：平台级动作一律带下列前缀之一（`TENANT_` 覆盖备份策略/备份/恢复），
 * 外加两条不带独特前缀的组合（平台设置更新、无操作人的登出）。
 */
export const PLATFORM_AUDIT_ACTION_PREFIXES = [
  'SUPERADMIN_',
  'TENANT_',
  'INVITE_',
  'PLATFORM_',
  'IP_DB_',
] as const;

/** 平台级动作名（含前缀其一）判定；仅供前端/测试与文档使用，过滤本身由数据库完成 */
export function isPlatformAuditAction(action: string): boolean {
  const value = String(action || '');
  return PLATFORM_AUDIT_ACTION_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/**
 * 主账套（`public`）下账套管理员可见的审计日志过滤条件。
 *
 * 调用方把它并进 `where.AND`：`AND` 与已有的 `action` / `category` / `userId` / `createdAt`
 * 条件是「与」的关系，且关键词搜索与常规分页两条分支共用同一个 `where`，
 * 因此总数与列表口径一致。
 */
export function tenantAuditLogVisibilityFilters(): Prisma.AuditLogWhereInput[] {
  const filters: Prisma.AuditLogWhereInput[] = PLATFORM_AUDIT_ACTION_PREFIXES.map((prefix) => ({
    NOT: { action: { startsWith: prefix } },
  }));
  // 平台设置变更走通用的 SETTINGS_UPDATE 动作名，只能用实体类型区分
  filters.push({ NOT: { action: 'SETTINGS_UPDATE', entityType: 'PlatformSetting' } });
  // 平台侧的登出没有操作人（账套内登出一定带 userId），排除这类跨租户会话痕迹
  filters.push({ NOT: { action: 'LOGOUT', userId: null } });
  return filters;
}
