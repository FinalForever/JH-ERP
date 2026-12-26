import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, tenantCredentialSubject } from '@/lib/sensitive-credential-guard';
import { verifyPassword } from '@/lib/password-hash';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import {
  clearElevatedCookie,
  ELEVATED_REAUTH_TTL_SECONDS,
  MOBILE_ELEVATED_REAUTH_TTL_SECONDS,
  getClientIp,
  requireAdmin,
  setElevatedCookie,
  signElevatedToken,
  verifyElevatedAccess,
  verifyTotpCode,
} from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isDecryptionErrorValue } from '@/lib/crypto-field';
import { isTrustedMobileRequest } from '@/lib/mobile-client';
import { readJsonBody } from '@/lib/request-json';

/**
 * 查询当前管理员是否已完成敏感权限区二次身份验证（最多 60 秒无活动）以及是否开启了 2FA
 */
export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  const [elevated, dbUser] = await Promise.all([
    verifyElevatedAccess(auth.user),
    prisma.user.findUnique({
      where: { id: auth.user.userId },
      select: { totpEnabled: true },
    }),
  ]);

  return noStoreJson({
    elevated,
    totpEnabled: Boolean(dbUser?.totpEnabled),
  });
}

/**
 * 校验当前管理员登录密码 + 2FA 动态口令（若已开启），签发 60 秒有效的二次验证 HttpOnly Cookie
 */
export async function POST(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const password = typeof body.password === 'string' ? body.password : '';
  const totpCode = String(body.totpCode || '').trim();

  if (!password || password.length > 128) {
    return noStoreJson({ error: '请输入有效的当前管理员登录密码' }, { status: 400 });
  }
  const ip = getClientIp(req);
  const credentialSubject = tenantCredentialSubject(auth.user);
  const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
  if (lockedResponse) return lockedResponse;

  const dbUser = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, passwordHash: true, totpEnabled: true, totpSecret: true, isActive: true },
  });
  if (!dbUser || !dbUser.isActive) {
    return noStoreJson({ error: '管理员账号状态异常' }, { status: 403 });
  }

  const passOk = await verifyPassword(password, dbUser.passwordHash);
  if (!passOk) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return noStoreJson({ error: '管理员密码不正确' }, { status: 401 });
  }

  if (dbUser.totpEnabled && (!dbUser.totpSecret || isDecryptionErrorValue(dbUser.totpSecret))) {
    return noStoreJson({ error: '管理员 2FA 密钥缺失或无法解密，拒绝二次认证；请通过受控恢复流程处理' }, { status: 401 });
  }

  if (dbUser.totpEnabled && dbUser.totpSecret) {
    if (!totpCode) {
      return noStoreJson({ error: '请输入 6 位 2FA 动态口令' }, { status: 400 });
    }
    if (!verifyTotpCode(totpCode, dbUser.totpSecret)) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return nowLocked;
      return noStoreJson({ error: '2FA 动态口令不正确，请核对验证器' }, { status: 401 });
    }
  }

  await clearSensitiveCredentialFailures(ip, credentialSubject);
  const hasMobileBearer = /^Bearer\s+\S+/i.test(req.headers.get('authorization') || '');
  const mobile = isTrustedMobileRequest(req.headers) && hasMobileBearer;
  const ttlSeconds = mobile ? MOBILE_ELEVATED_REAUTH_TTL_SECONDS : ELEVATED_REAUTH_TTL_SECONDS;
  const token = await signElevatedToken({
    userId: auth.user.userId,
    tenantSchema: auth.user.tenantSchema,
    sessionVersion: auth.user.sessionVersion,
    deviceSessionId: auth.user.deviceSessionId,
    sessionId: auth.user.sessionId,
  }, ttlSeconds);

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'SECURITY_REAUTH',
    entityType: 'User',
    entityId: auth.user.userId,
    ipAddress: ip,
    summary: `管理员通过密码${dbUser.totpEnabled ? '与 2FA ' : ''}二次验证，解锁${mobile ? '移动端敏感操作（15 分钟）' : '网页账号与安全区（60 秒无活动失效）'}`,
  });

  const res = noStoreJson(
    { ok: true, elevated: true, ...(mobile ? { mobileElevatedToken: token } : {}) }
  );
  await setElevatedCookie(res, token, { maxAge: ttlSeconds });
  return res;
}

/** Leaving the sensitive settings area immediately revokes browser elevation. */
export async function DELETE() {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  const response = noStoreJson({ ok: true, elevated: false });
  await clearElevatedCookie(response);
  return response;
}
