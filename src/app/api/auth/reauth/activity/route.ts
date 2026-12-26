import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import {
  ELEVATED_REAUTH_TTL_SECONDS,
  requireAdmin,
  setElevatedCookie,
  signElevatedToken,
  verifyElevatedAccess,
} from '@/lib/auth';
import { isTrustedMobileRequest } from '@/lib/mobile-client';

/** Renew the web-only elevated credential while the existing credential is still valid. */
export async function POST(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (isTrustedMobileRequest(request.headers)) {
    return noStoreJson({ error: '该续期接口仅供网页账号与安全区使用' }, { status: 403 });
  }
  if (!(await verifyElevatedAccess(auth.user))) {
    return noStoreJson(
      { error: '账号与安全授权已过期，请重新验证管理员身份', requireReauth: true },
      { status: 403 },
    );
  }

  const token = await signElevatedToken({
    userId: auth.user.userId,
    tenantSchema: auth.user.tenantSchema,
    sessionVersion: auth.user.sessionVersion,
    deviceSessionId: auth.user.deviceSessionId,
    sessionId: auth.user.sessionId,
  }, ELEVATED_REAUTH_TTL_SECONDS);
  const response = noStoreJson({ ok: true });
  await setElevatedCookie(response, token, { maxAge: ELEVATED_REAUTH_TTL_SECONDS });
  return response;
}
