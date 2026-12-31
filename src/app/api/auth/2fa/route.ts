import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, tenantCredentialSubject } from '@/lib/sensitive-credential-guard';
import { verifyPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { generateTotpSetup, generateTotpSetupForSecret, getClientIp, requireAuth, verifyTotpCode, clearSessionCookie, clearElevatedCookie, clearSystemInitCookie } from '@/lib/auth';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { writeAuditLog } from '@/lib/audit';
import { readJsonBody } from '@/lib/request-json';
import { clearTotpSetupTicketCookie, readTotpSetupTicketCookie, setTotpSetupTicketCookie } from '@/lib/totp-setup-ticket';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台管理员不属于账套个人安全设置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);

  const user = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { username: true, totpEnabled: true },
  });
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });

  if (!user) return noStoreJson({ error: '用户不存在' }, { status: 404 });
  if (user.totpEnabled) {
    return noStoreJson({ totpEnabled: true });
  }

  // v2.2.78 L-4：secret 同时绑定到当前用户 + 账套的短时服务端票据 Cookie，POST enable 只认该票据。
  // v2.2.78 R-3：已有有效未过期且同身份的票据时复用其 secret（不重新生成/覆盖旧票据），
  // 避免多标签页或重复 GET 作废用户正在扫的二维码；缺失/过期/身份不符才生成新 secret 并下发新票据。
  const shopName = settings?.shopName || '嘉恒进销存';
  const existingTicket = await readTotpSetupTicketCookie('tenant', auth.user.userId, auth.user.tenantSchema);
  let setup: Awaited<ReturnType<typeof generateTotpSetup>>;
  if (existingTicket) {
    setup = await generateTotpSetupForSecret(user.username, shopName, existingTicket.secret);
  } else {
    setup = await generateTotpSetup(user.username, shopName);
    await setTotpSetupTicketCookie({ kind: 'tenant', userId: auth.user.userId, scopeKey: auth.user.tenantSchema, secret: setup.secret });
  }
  return noStoreJson({
    totpEnabled: false,
    secret: setup.secret,
    qrCodeDataUrl: setup.qrCodeDataUrl,
  });
}

const toggleSchema = z.object({
  action: z.enum(['enable', 'disable']),
  password: z.string().min(1).max(128),
  secret: z.string().max(128).optional(),
  code: z.string().trim().regex(/^\d{6}$/, '请输入有效的 6 位动态验证码'),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台管理员不属于账套个人安全设置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '请输入当前密码和有效的 6 位动态验证码' }, { status: 400 });
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, username: true, passwordHash: true, isActive: true, totpEnabled: true, totpSecret: true },
  });
  if (!dbUser || !dbUser.isActive) return noStoreJson({ error: '用户不存在或已停用' }, { status: 403 });
  const ip = getClientIp(req);
  const credentialSubject = tenantCredentialSubject(auth.user);
  const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
  if (lockedResponse) return lockedResponse;
  if (!(await verifyPassword(parsed.data.password, dbUser.passwordHash))) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return noStoreJson({ error: '当前登录密码不正确' }, { status: 401 });
  }

  const { action, secret: submittedSecret, code } = parsed.data;
  if (action === 'enable') {
    if (dbUser.totpEnabled) return noStoreJson({ error: '双重验证已经开启' }, { status: 409 });
    // v2.2.78 L-4：只采信服务端下发的短时票据里的 secret（缺票据/过期/跨用户/自造 secret 一律 400）
    const setupTicket = await readTotpSetupTicketCookie('tenant', dbUser.id, auth.user.tenantSchema);
    if (!setupTicket) {
      return noStoreJson({ error: '2FA 绑定二维码已过期或未由本页面获取，请刷新页面重新获取二维码后再试' }, { status: 400 });
    }
    const secret = setupTicket.secret;
    if (submittedSecret && submittedSecret !== secret) {
      return noStoreJson({ error: '提交的 2FA 密钥与服务器下发的不一致，请刷新页面重新获取二维码后再试' }, { status: 400 });
    }
    if (!verifyTotpCode(code, secret)) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return nowLocked;
      return noStoreJson({ error: '动态验证码校验失败，请确认验证器已正确添加且手机时间已同步' }, { status: 400 });
    }
    let alreadyEnabled = false;
    await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ totp_enabled: boolean }>>`SELECT totp_enabled FROM users WHERE id = ${dbUser.id} FOR UPDATE`;
      if (lockedRows[0]?.totp_enabled) {
        alreadyEnabled = true;
        return;
      }
      await tx.user.update({ where: { id: dbUser.id }, data: { totpEnabled: true, totpSecret: secret } });
      await tx.deviceSession.updateMany({
        where: {
          userId: dbUser.id,
          revokedAt: null,
          ...(auth.user.deviceSessionId ? { id: { not: auth.user.deviceSessionId } } : {}),
        },
        data: { revokedAt: new Date() },
      });
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PERMISSION_CHANGE',
        entityType: 'User',
        entityId: auth.user.userId,
        ipAddress: ip,
        summary: '用户为自己的账套账号开启了 TOTP 双重验证（2FA）',
      }, tx);
    });
    if (alreadyEnabled) return noStoreJson({ error: '双重验证已经开启' }, { status: 409 });
    await clearSensitiveCredentialFailures(ip, credentialSubject);
    await clearTotpSetupTicketCookie('tenant');
    return noStoreJson({ totpEnabled: true });
  }

  if (!dbUser.totpEnabled || !dbUser.totpSecret || !verifyTotpCode(code, dbUser.totpSecret)) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return noStoreJson({ error: '动态验证码错误，无法关闭双重验证' }, { status: 400 });
  }
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: dbUser.id },
      data: { totpEnabled: false, totpSecret: null, sessionVersion: { increment: 1 } },
    });
    await tx.deviceSession.updateMany({ where: { userId: dbUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PERMISSION_CHANGE',
      entityType: 'User',
      entityId: auth.user.userId,
      ipAddress: ip,
      summary: '用户为自己的账套账号关闭了 TOTP 双重验证，全部设备会话已撤销',
    }, tx);
  });
  await clearSensitiveCredentialFailures(ip, credentialSubject);
  const response = noStoreJson({ totpEnabled: false, requireRelogin: true });
  await clearSessionCookie(response);
  // v2.1.91：与 superadmin/security 的关闭 2FA 分支同口径，提权态与初始化授权一并清掉
  await clearElevatedCookie(response);
  await clearSystemInitCookie(response);
  return response;
}
