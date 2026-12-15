import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { parsePagination } from '@/lib/money';
import { requirePermission } from '@/lib/permissions';
import { AUDIT_CATEGORY_ACTIONS } from '@/lib/audit-categories';
import { lookupIpLocation } from '@/lib/ip-location';
import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';

/**
 * 操作日志查询接口：
 * 仅限管理员（ADMIN）或被管理员在「员工与角色权限」中显式授予 `settings.auditLogs.view` 权限的人员访问。
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  const permissionError0 = requirePermission(auth.user, 'settings.auditLogs.view');
  if (permissionError0) return withNoStore(permissionError0);
  enterTenantSchema(auth.user.tenantSchema);

  const canView =
    auth.user.role === 'ADMIN' ||
    Boolean(auth.user.permissions?.['settings.auditLogs.view']);
  if (!canView) {
    return noStoreJson(
      { error: '无权查看操作日志，仅管理员或经管理员授权的人员可访问' },
      { status: 403 }
    );
  }

  const sp = req.nextUrl.searchParams;
  const { page, pageSize } = parsePagination(sp);
  const action = (sp.get('action') || '').trim();
  const category = (sp.get('category') || '').trim();
  const operatorId = (sp.get('userId') || '').trim();
  const q = (sp.get('q') || '').trim().toLowerCase();
  const startDate = (sp.get('startDate') || '').trim();
  const endDate = (sp.get('endDate') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['startDate', 'endDate'])) return noStoreJson({ error: '日期无效' }, { status: 400 });

  const where: Prisma.AuditLogWhereInput = {};
  if (action) {
    where.action = action;
  } else if (category && AUDIT_CATEGORY_ACTIONS[category]) {
    where.action = { in: AUDIT_CATEGORY_ACTIONS[category] };
  }
  if (operatorId) {
    where.userId = operatorId;
  }
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(`${startDate}T00:00:00+08:00`);
    if (endDate) where.createdAt.lte = new Date(`${endDate}T23:59:59.999+08:00`);
  }

  // 读取当前账套全部人员用于操作人下拉筛选 & 补全操作人姓名
  const tenantUsers = await prisma.user.findMany({
    select: { id: true, username: true, name: true, role: true },
    orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
  });
  const userMap = new Map(tenantUsers.map((u) => [u.id, u]));

  // 当存在关键词搜索时，因为 username/ipAddress/summary 为严格 AES-256-GCM 加密，先按非加密条件拉取后在内存中解密匹配
  if (q) {
    const allMatched = await prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 2000,
    });
    const filtered = allMatched.filter((l) => {
      const u = l.userId ? userMap.get(l.userId) : undefined;
      return (
        l.summary.toLowerCase().includes(q) ||
        l.username.toLowerCase().includes(q) ||
        (u?.name || '').toLowerCase().includes(q) ||
        l.ipAddress.toLowerCase().includes(q) ||
        l.action.toLowerCase().includes(q) ||
        l.entityType.toLowerCase().includes(q)
      );
    });
    const total = filtered.length;
    const start = (page - 1) * pageSize;
    const slice = await Promise.all(filtered.slice(start, start + pageSize).map(async (l) => {
      const u = l.userId ? userMap.get(l.userId) : undefined;
      return {
        ...l,
        operatorName: u?.name || l.username,
        ipLocation: await lookupIpLocation(l.ipAddress).catch(() => '未定位'),
      };
    }));

    return noStoreJson({
      items: slice,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      operators: tenantUsers,
    });
  }

  const skip = (page - 1) * pageSize;
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: pageSize,
    }),
    prisma.auditLog.count({ where }),
  ]);

  return noStoreJson({
    items: await Promise.all(items.map(async (l) => {
      const u = l.userId ? userMap.get(l.userId) : undefined;
      return {
        ...l,
        operatorName: u?.name || l.username,
        ipLocation: await lookupIpLocation(l.ipAddress).catch(() => '未定位'),
      };
    })),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    operators: tenantUsers,
  });
}
