import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { enterTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { serializeSystemSettingsForClient, SYSTEM_SETTINGS_PUBLIC_SELECT } from '@/lib/system-settings-response';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) {
    auth.error.headers.set('Cache-Control', 'no-store');
    return auth.error;
  }
  enterTenantSchema(auth.user.tenantSchema);

  if (auth.user.isSuperAdmin) {
    const admin = await publicPrisma.platformAdmin.findUnique({
      where: { id: auth.user.userId },
      select: { id: true, username: true, name: true, totpEnabled: true },
    });
    return NextResponse.json({
      user: admin ? { ...admin, role: 'ADMIN', isSuperAdmin: true } : null,
      settings: null,
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const user = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, username: true, name: true, role: true, totpEnabled: true },
  });

  // v2.1.90：旧代码 `findUnique({ where: { id: 1 } })` 会把整个 SystemSetting 行解密后原样返回，
  // 里面含 SMTP / Webhook 等通知凭据与投递目标、事件策略、设备上限、数据库标识。
  // 现在跟 `GET /api/settings` 同一口径：只 select 公开字段，再经 serializeSystemSettingsForClient 过滤。
  const rawSettings = await prisma.systemSetting.findUnique({
    where: { id: 1 },
    select: SYSTEM_SETTINGS_PUBLIC_SELECT,
  });
  const settings = rawSettings ? serializeSystemSettingsForClient(rawSettings) : null;

  return NextResponse.json({ user: user ? { ...user, isSuperAdmin: false } : null, settings }, { headers: { 'Cache-Control': 'no-store' } });
}
