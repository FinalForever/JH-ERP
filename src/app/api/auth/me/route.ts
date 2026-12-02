import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { enterTenantSchema, prisma, publicPrisma } from '@/lib/prisma';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) {
    auth.error.headers.set('Cache-Control', 'no-store');
    return auth.error;
  }
  enterTenantSchema(auth.user.tenantSchema || 'public');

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

  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });

  return NextResponse.json({ user: user ? { ...user, isSuperAdmin: false } : null, settings }, { headers: { 'Cache-Control': 'no-store' } });
}
