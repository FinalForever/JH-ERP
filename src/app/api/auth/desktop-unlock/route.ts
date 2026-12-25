import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { NextRequest } from 'next/server';
import { verifyPassword, verifyPasswordForUnknownAccount } from '@/lib/password-hash';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { findTenantByAccount } from '@/lib/tenant';
import { checkLoginLockout, clearLoginFailures, getClientIp, recordLoginFailure, loginLockedMessage, requireAuth } from '@/lib/auth';
import { readJsonBody } from '@/lib/request-json';
import { isLoginAttemptBusyError, loginAttemptBusyResponse } from '@/lib/login-attempts';

export const runtime = 'nodejs';

const unlockSchema = z.object({
  account: z.string().trim().min(1).max(80),
  username: z.string().trim().min(1).max(50),
  password: z.string().min(1).max(128),
});

/**
 * Windows desktop local-lock password check. This verifies a credential only;
 * it does not issue cookies, JWTs, device sessions, or login notifications.
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);

  const ip = getClientIp(req);
  const limited = await enforceAuthRateLimit(ip);
  if (limited) return limited;

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = unlockSchema.safeParse(jsonBody.body);
  if (!parsed.success) return noStoreJson({ error: '账号或密码错误' }, { status: 400 });
  const { account, username, password } = parsed.data;

  try {
    const tenant = await findTenantByAccount(account);
    // A desktop unlock may only re-verify the identity already authenticated by
    // this request's session. Reject mismatches before touching its lockout key
    // or performing any password hash work.
    if (auth.user.isSuperAdmin || !tenant || !tenant.isActive
      || auth.user.tenantSchema !== tenant.schemaName
      || auth.user.username.toLowerCase() !== username.toLowerCase()) {
      return noStoreJson({ error: '当前会话与账套账号不匹配，请重新登录' }, { status: 403 });
    }

    const normalizedUsername = auth.user.username.toLowerCase();
    // v2.1.91 第 13 轮：与账套登录共用同一防爆破计数桶——归一化到 tenant.accountCode
    // （主账号/绑定邮箱两种输入不再各算一套），用户名小写口径与 login 一致。
    const lockKey = `desktop-unlock:${tenant.accountCode.toLowerCase()}:${normalizedUsername}`;
    const lock = await checkLoginLockout(ip, lockKey);
    if (lock.locked) return noStoreJson({ error: `登录失败次数过多，请 ${lock.remainingMin} 分钟后重试` }, { status: 429 });

    enterTenantSchema(tenant.schemaName);
    const user = await prisma.user.findUnique({
      where: { id: auth.user.userId },
      select: { id: true, username: true, passwordHash: true, isActive: true },
    });
    let validPassword = false;
    if (user?.isActive) validPassword = await verifyPassword(password, user.passwordHash);
    else await verifyPasswordForUnknownAccount(password);
    if (!validPassword) {
      const failure = await recordLoginFailure(ip, lockKey);
      return noStoreJson({ error: failure.lockedNow ? loginLockedMessage(failure) : '账号或密码错误' }, { status: 401 });
    }

    await clearLoginFailures(ip, lockKey);
    return noStoreJson({ verified: true });
  } catch (error) {
    if (isLoginAttemptBusyError(error)) return loginAttemptBusyResponse();
    console.error('Desktop unlock password verification failed:', error);
    return noStoreJson({ error: '无法连接账套服务器，请使用本机 PIN/Windows Hello 或稍后重试' }, { status: 503 });
  }
}
