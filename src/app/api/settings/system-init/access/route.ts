import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, tenantCredentialSubject } from '@/lib/sensitive-credential-guard';
import { verifyPassword } from '@/lib/password-hash';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import {
  getClientIp,
  requireAdmin,
  setSystemInitCookie,
  signSystemInitToken,
  verifySystemInitAccess,
  verifyTotpCode,
} from '@/lib/auth';
import { buildSystemInitAccessAuditSummary, validateSystemInitCredentials } from '@/lib/system-init-access';
import { writeAuditLog } from '@/lib/audit';
import { isTrustedMobileRequest } from '@/lib/mobile-client';
import { readJsonBody } from '@/lib/request-json';

export async function GET(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) {
    return noStoreJson({ error: '平台超级管理员不能操作业务账套初始化与备份' }, { status: 403 });
  }
  enterTenantSchema(auth.user.tenantSchema);

  const [authorized, adminUser] = await Promise.all([
    verifySystemInitAccess(auth.user),
    prisma.user.findUnique({ where: { id: auth.user.userId }, select: { totpEnabled: true } }),
  ]);

  const mobile = isTrustedMobileRequest(req.headers);
  const mobileSystemInitToken = authorized && mobile ? await signSystemInitToken(auth.user) : undefined;
  const response = noStoreJson(
    { authorized, totpEnabled: Boolean(adminUser?.totpEnabled), ...(mobileSystemInitToken ? { mobileSystemInitToken } : {}) },
  );
  if (authorized) await setSystemInitCookie(response, await signSystemInitToken(auth.user));
  return response;
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) {
    return noStoreJson({ error: '平台超级管理员不能操作业务账套初始化与备份' }, { status: 403 });
  }
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const password = typeof body?.password === 'string' ? body.password : '';
  const totpCode = typeof body?.totpCode === 'string' ? body.totpCode.trim() : '';
  if (password.length > 128) {
    return noStoreJson({ error: '密码长度无效' }, { status: 400 });
  }
  const ip = getClientIp(req);
  const credentialSubject = tenantCredentialSubject(auth.user);
  if (password) {
    const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
    if (lockedResponse) return lockedResponse;
  }
  const adminUser = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { passwordHash: true, isActive: true, totpEnabled: true, totpSecret: true },
  });

  const result = await validateSystemInitCredentials(
    adminUser,
    password,
    totpCode,
    (candidate, hash) => verifyPassword(candidate, hash),
    verifyTotpCode,
  );
  if (result === 'invalid_password' || result === 'invalid_totp') {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
  }
  if (result !== 'ok') {
    const status = result === 'inactive' ? 403 : result === 'password_required' ? 400 : 401;
    const error = {
      inactive: '管理员账号状态异常',
      password_required: '请输入当前管理员登录密码',
      invalid_password: '管理员密码不正确',
      invalid_totp: '请填写正确的 2FA 动态口令',
    }[result];
    return noStoreJson({ error }, { status });
  }

  await clearSensitiveCredentialFailures(ip, credentialSubject);
  const token = await signSystemInitToken(auth.user);
  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'SECURITY_REAUTH',
    entityType: 'User',
    entityId: auth.user.userId,
    ipAddress: ip,
    summary: buildSystemInitAccessAuditSummary(Boolean(adminUser?.totpEnabled)),
  });

  const mobile = isTrustedMobileRequest(req.headers);
  const response = noStoreJson(
    { ok: true, authorized: true, ...(mobile ? { mobileSystemInitToken: token } : {}) },
  );
  await setSystemInitCookie(response, token);
  return response;
}
