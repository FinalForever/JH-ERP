import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAdmin } from '@/lib/auth';
import { resolveDeviceName } from '@/lib/device-sessions';
import { writeAuditLog } from '@/lib/audit';
import { readJsonBody } from '@/lib/request-json';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员没有账套设备会话' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);
  const [settings, sessions] = await Promise.all([
    prisma.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } }),
    prisma.deviceSession.findMany({
      where: { revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
      include: { user: { select: { username: true, name: true } } },
    }),
  ]);
  const rows = sessions.map((session) => ({
    id: session.id, deviceType: session.deviceType, deviceName: resolveDeviceName(session.userAgent, session.deviceName),
    userAgent: session.userAgent || '', ipAddress: session.ipAddress,
    lastSeenAt: session.lastSeenAt, createdAt: session.createdAt,
    username: session.user.username, userName: session.user.name,
  }));
  return noStoreJson({
    sessions: rows,
    limits: { pc: settings.maxPcDevices, mobile: settings.maxMobileDevices },
    counts: { pc: rows.filter((row) => row.deviceType === 'PC').length, mobile: rows.filter((row) => row.deviceType === 'MOBILE').length },
  });
}

const limitSchema = z.object({ pc: z.number().int().min(1).max(100), mobile: z.number().int().min(1).max(100) });
export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员没有账套设备设置' }, { status: 403 });
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const parsed = limitSchema.safeParse(jsonBody.body);
  if (!parsed.success) return noStoreJson({ error: '设备上限须为 1 至 100 的整数' }, { status: 400 });
  enterTenantSchema(auth.user.tenantSchema);
  const saved = await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: { maxPcDevices: parsed.data.pc, maxMobileDevices: parsed.data.mobile },
    create: { id: 1, maxPcDevices: parsed.data.pc, maxMobileDevices: parsed.data.mobile },
  });
  await writeAuditLog({ userId: auth.user.userId, username: auth.user.username, action: 'DEVICE_LIMIT_UPDATE', entityType: 'SystemSetting', entityId: '1', ipAddress: getClientIp(req), summary: `管理员将账套设备上限设为电脑 ${saved.maxPcDevices} 台、手机/平板 ${saved.maxMobileDevices} 台` });
  return noStoreJson({ limits: { pc: saved.maxPcDevices, mobile: saved.maxMobileDevices } });
}
