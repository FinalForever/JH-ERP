import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { NextRequest, NextResponse } from 'next/server';
import { verifyPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { findTenantByAccount } from '@/lib/tenant';
import { checkLoginLockout, clearLoginFailures, getClientIp, recordLoginFailure, loginLockedMessage } from '@/lib/auth';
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
  const ip = getClientIp(req);
  const limited = await enforceAuthRateLimit(ip);
  if (limited) return limited;

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = unlockSchema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: '账号或密码错误' }, { status: 400 });
  const { account, username, password } = parsed.data;
  const lockKey = `${account.toLowerCase()}:${username}`;
  const lock = await checkLoginLockout(ip, lockKey);
  if (lock.locked) return NextResponse.json({ error: `登录失败次数过多，请 ${lock.remainingMin} 分钟后重试` }, { status: 429 });

  try {
    const tenant = await findTenantByAccount(account);
    if (!tenant || !tenant.isActive) {
      const failure = await recordLoginFailure(ip, lockKey);
      return NextResponse.json({ error: failure.lockedNow ? loginLockedMessage(failure) : '账号或密码错误' }, { status: 401 });
    }

    enterTenantSchema(tenant.schemaName);
    const user = await prisma.user.findUnique({
      where: { username },
      select: { id: true, username: true, passwordHash: true, isActive: true },
    });
    if (!user || !user.isActive || !(await verifyPassword(password, user.passwordHash))) {
      const failure = await recordLoginFailure(ip, lockKey);
      return NextResponse.json({ error: failure.lockedNow ? loginLockedMessage(failure) : '账号或密码错误' }, { status: 401 });
    }

    await clearLoginFailures(ip, lockKey);
    return NextResponse.json({ verified: true });
  } catch (error) {
    if (isLoginAttemptBusyError(error)) return loginAttemptBusyResponse();
    console.error('Desktop unlock password verification failed:', error);
    return NextResponse.json({ error: '无法连接账套服务器，请使用本机 PIN/Windows Hello 或稍后重试' }, { status: 503 });
  }
}
