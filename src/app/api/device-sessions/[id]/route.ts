import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员不能撤销账套设备' }, { status: 403 });
  const { id } = await context.params;
  if (!id || id.length > 80) return noStoreJson({ error: '设备会话编号无效' }, { status: 400 });
  enterTenantSchema(auth.user.tenantSchema);
  const session = await prisma.deviceSession.findFirst({ where: { id, revokedAt: null, expiresAt: { gt: new Date() } }, include: { user: { select: { username: true } } } });
  if (!session) return noStoreJson({ error: '该设备已离线或不存在' }, { status: 404 });
  // v2.2.15：原子校验未撤销且未过期，并发重复撤销返回 404 且不再重复记审计日志
  const revoked = await prisma.deviceSession.updateMany({ where: { id, revokedAt: null, expiresAt: { gt: new Date() } }, data: { revokedAt: new Date() } });
  if (revoked.count === 0) return noStoreJson({ error: '该设备已离线或不存在' }, { status: 404 });
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'DEVICE_SESSION_REVOKE', entityType: 'DeviceSession', entityId: id,
    ipAddress: getClientIp(req), summary: `管理员强制踢下线设备：${session.deviceName}，所属用户 ${session.user.username}`,
  });
  return noStoreJson({ ok: true });
}
