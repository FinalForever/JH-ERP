import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import {
  ELEVATED_REAUTH_TTL_SECONDS,
  getClientIp,
  requireSuperAdmin,
  setElevatedCookie,
  signElevatedToken,
} from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema } from '@/lib/prisma';
import { readJsonBody } from '@/lib/request-json';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';

export const dynamic = 'force-dynamic';

/**
 * v2.2.76：超级管理员 60 秒二次验证接口（用于二进制流上传 IP 库等无法在请求体携带密码的高危写操作）。
 */
export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;

  const reauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip: getClientIp(req),
    password: body.password,
    totpCode: body.totpCode,
    actionLabel: '超级管理员二次验证',
  });
  if (reauthError) return withNoStore(reauthError);

  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'SUPERADMIN_REAUTH_SUCCESS',
    entityType: 'PlatformAdmin',
    entityId: auth.user.userId,
    ipAddress: getClientIp(req),
    summary: '超级管理员通过二次验证，解锁 60 秒高危写操作窗口',
  }).catch(() => {});

  const token = await signElevatedToken(
    {
      userId: auth.user.userId,
      tenantSchema: auth.user.tenantSchema,
      sessionVersion: auth.user.sessionVersion,
      sessionId: auth.user.sessionId,
    },
    ELEVATED_REAUTH_TTL_SECONDS,
  );
  const response = noStoreJson({ ok: true, ttlSeconds: ELEVATED_REAUTH_TTL_SECONDS });
  await setElevatedCookie(response, token, { maxAge: ELEVATED_REAUTH_TTL_SECONDS });
  return response;
}
