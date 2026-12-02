import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { generateTotpSetup, getClientIp, requireAdmin, verifyTotpCode } from '@/lib/auth';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { writeAuditLog } from '@/lib/audit';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema || 'public');

  const user = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { username: true, totpEnabled: true },
  });
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });

  if (!user) return NextResponse.json({ error: '用户不存在' }, { status: 404 });

  if (user.totpEnabled) {
    return NextResponse.json({ totpEnabled: true });
  }

  const setup = await generateTotpSetup(user.username, settings?.shopName || '嘉恒进销存');
  return NextResponse.json({
    totpEnabled: false,
    secret: setup.secret,
    qrCodeDataUrl: setup.qrCodeDataUrl,
  });
}

const toggleSchema = z.object({
  action: z.enum(['enable', 'disable']),
  secret: z.string().optional(),
  code: z.string().min(6).max(10),
});

export async function POST(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema || 'public');

  const body = await req.json();
  enterTenantSchema(auth.user.tenantSchema || 'public');
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: '请输入有效的 6 位动态验证码' }, { status: 400 });
  }

  const ip = getClientIp(req);
  const { action, secret, code } = parsed.data;

  if (action === 'enable') {
    if (!secret || !verifyTotpCode(code, secret)) {
      return NextResponse.json({ error: '动态验证码校验失败，请确认手机时间已同步后重试' }, { status: 400 });
    }
    await prisma.user.update({
      where: { id: auth.user.userId },
      data: { totpEnabled: true, totpSecret: secret },
    });
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PERMISSION_CHANGE',
      entityType: 'User',
      entityId: auth.user.userId,
      ipAddress: ip,
      summary: '管理员开启了 TOTP 双重验证（2FA）',
    });
    return NextResponse.json({ totpEnabled: true });
  } else {
    const dbUser = await prisma.user.findUnique({ where: { id: auth.user.userId } });
    if (!dbUser?.totpSecret || !verifyTotpCode(code, dbUser.totpSecret)) {
      return NextResponse.json({ error: '动态验证码错误，无法关闭双重验证' }, { status: 400 });
    }
    await prisma.user.update({
      where: { id: auth.user.userId },
      data: { totpEnabled: false, totpSecret: null, sessionVersion: { increment: 1 } },
    });
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PERMISSION_CHANGE',
      entityType: 'User',
      entityId: auth.user.userId,
      ipAddress: ip,
      summary: '管理员关闭了 TOTP 双重验证（2FA）',
    });
    return NextResponse.json({ totpEnabled: false });
  }
}
