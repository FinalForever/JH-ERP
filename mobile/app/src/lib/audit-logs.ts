import { getAuditActionLabel } from '../../../../src/lib/audit-action-labels.ts';

/** 操作日志（GET /api/audit-logs）：服务器仅 ADMIN 或被授予 settings.auditLogs.view 的人员可访问，否则 403。 */
export interface AuditLogRow {
  id: string;
  userId?: string | null;
  username: string;
  operatorName?: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  ipAddress: string;
  ipLocation?: string;
  summary: string;
  createdAt: string;
}

export interface AuditOperator { id: string; username: string; name: string; role: string }

export interface AuditFilters {
  startDate: string;
  endDate: string;
  userId: string;
  category: string;
  q: string;
}

/** 与电脑版「操作日志」的模块筛选一致（服务器 AUDIT_CATEGORY_ACTIONS 的键）。 */
export const AUDIT_CATEGORY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: '全部模块' },
  { value: 'sales', label: '销售单 / 退货 / 报价' },
  { value: 'purchases', label: '进货入库单' },
  { value: 'products', label: '商品档案' },
  { value: 'partners', label: '客户与供应商' },
  { value: 'inventory', label: '库存盘点' },
  { value: 'finance', label: '资金与收付款' },
  { value: 'settings', label: '系统与敏感设置' },
  { value: 'security', label: '账号权限与登录' },
];

/** 服务器 parsePagination 只接受 20 / 50 / 100。 */
export const AUDIT_PAGE_SIZE = 20;

export function auditQuery(filters: AuditFilters, page: number): Record<string, string | number> {
  const query: Record<string, string | number> = { page, pageSize: AUDIT_PAGE_SIZE };
  if (filters.startDate) query.startDate = filters.startDate;
  if (filters.endDate) query.endDate = filters.endDate;
  if (filters.userId) query.userId = filters.userId;
  if (filters.category) query.category = filters.category;
  const q = filters.q.trim();
  if (q) query.q = q;
  return query;
}

export function auditActionLabel(action: string): string {
  return getAuditActionLabel(action);
}

export type AuditTone = 'red' | 'orange' | '';

/** 列表标签颜色：作废/删除/恢复/重置等高风险操作标红，登录失败与权限变更标橙。 */
export function auditActionTone(action: string): AuditTone {
  if (/VOID|DELETE|RESTORE|RESET|SYSTEM_SEED/.test(action)) return 'red';
  if (/FAILED|PERMISSION|ROLE_|REAUTH|UNLOCK/.test(action)) return 'orange';
  return '';
}

export function isAuditForbidden(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { status?: number }).status === 403);
}
