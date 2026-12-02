import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台超级管理员不能撤销账套设备' }, { status: 403 });
  const { id } = await context.params;
  if (!id || id.length > 80) return NextResponse.json({ error: '设备会话编号无效' }, { status: 400 });
  enterTenantSchema(auth.user.tenantSchema || 'public');
  const session = await prisma.deviceSession.findFirst({ where: { id, revokedAt: null, expiresAt: { gt: new Date() } }, include: { user: { select: { username: true } } } });
  if (!session) return NextResponse.json({ error: '该设备已离线或不存在' }, { status: 404 });
  await prisma.deviceSession.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'DEVICE_SESSION_REVOKE', entityType: 'DeviceSession', entityId: id,
    ipAddress: getClientIp(req), summary: `管理员强制踢下线设备：${session.deviceName}，所属用户 ${session.user.username}`,
  });
  return NextResponse.json({ ok: true });
}
