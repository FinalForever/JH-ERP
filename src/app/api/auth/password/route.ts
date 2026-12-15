import { NextRequest, NextResponse } from 'next/server';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, tenantCredentialSubject } from '@/lib/sensitive-credential-guard';
import { hashPassword, verifyPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { clearElevatedCookie, clearSessionCookie, clearSystemInitCookie, getClientIp, requireAuth, verifyTotpCode } from '@/lib/auth';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { writeAuditLog } from '@/lib/audit';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { readJsonBody } from '@/lib/request-json';

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码').max(128),
  newPassword: z.string().min(8, USER_PASSWORD_POLICY_ERROR).max(64).refine(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR),
  confirmPassword: z.string().min(1, '请再次输入新密码').max(64),
  totpCode: z.string().trim().max(16).optional(),
}).refine((value) => value.newPassword === value.confirmPassword, {
  path: ['confirmPassword'],
  message: '两次输入的新密码不一致',
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台管理员请使用平台管理台的密码安全设置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = passwordChangeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || USER_PASSWORD_POLICY_ERROR }, { status: 400 });
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, username: true, passwordHash: true, isActive: true, totpEnabled: true, totpSecret: true },
  });
  if (!dbUser || !dbUser.isActive) return NextResponse.json({ error: '用户不存在或已停用' }, { status: 403 });
  const ip = getClientIp(req);
  const credentialSubject = tenantCredentialSubject(auth.user);
  const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
  if (lockedResponse) return lockedResponse;
  if (!(await verifyPassword(parsed.data.currentPassword, dbUser.passwordHash))) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return NextResponse.json({ error: '当前登录密码不正确' }, { status: 401 });
  }
  if (dbUser.totpEnabled && (!dbUser.totpSecret || !parsed.data.totpCode || !verifyTotpCode(parsed.data.totpCode, dbUser.totpSecret))) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return NextResponse.json({ error: '请输入正确的 6 位验证器动态口令' }, { status: 400 });
  }
  await clearSensitiveCredentialFailures(ip, credentialSubject);
  if (await verifyPassword(parsed.data.newPassword, dbUser.passwordHash)) {
    return NextResponse.json({ error: '新密码不能与当前密码相同' }, { status: 400 });
  }

  const passwordHash = await hashPassword(parsed.data.newPassword);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: dbUser.id },
      data: { passwordHash, sessionVersion: { increment: 1 } },
    });
    await tx.deviceSession.updateMany({ where: { userId: dbUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PASSWORD_CHANGE',
      entityType: 'User',
      entityId: auth.user.userId,
      ipAddress: ip,
      summary: '用户修改了自己的登录密码，全部设备会话已撤销',
    }, tx);
  });

  const response = NextResponse.json({ ok: true, requireRelogin: true, message: '密码已修改，请使用新密码重新登录' }, { headers: { 'Cache-Control': 'no-store' } });
  await clearSessionCookie(response);
  // v2.1.91：改密后会话全部失效，提权态与系统初始化授权也必须一起清（否则旧提权 Cookie 仍可改账号安全设置）
  await clearElevatedCookie(response);
  await clearSystemInitCookie(response);
  return response;
}
