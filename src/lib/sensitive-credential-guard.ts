import { NextResponse } from 'next/server';
import { checkLoginLockout, clearLoginFailures, LOCK_MINUTES, LOCK_THRESHOLD, LOCK_WINDOW_MINUTES, recordLoginFailure } from '@/lib/auth';
import { isLoginAttemptBusyError, loginAttemptBusyResponse } from '@/lib/login-attempts';

/**
 * v2.1.54：已登录会话内的“再次输入密码 / 动态口令”接口（敏感区二次验证、系统初始化门禁、改密、开关 2FA、
 * 生物识别直登校验、超管安全设置）共用的失败锁定。
 *
 * - 计数存于 public.login_attempts，经事务 advisory lock 原子累加，多 app 实例共享；
 * - 维度：账号（按账套 schema + 用户 ID，15 分钟内失败 5 次锁 15 分钟）+ 可信客户端 IP（与登录共用 20 次阈值）；
 * - 密码错误与动态口令错误都计入；不记录任何明文凭据；
 * - 与登录用的 user:<用户名> 计数分开（键带 reauth: 前缀），偷到会话的人猜不中密码只会锁住敏感操作，不会把真正的用户锁在登录页外。
 */
export function tenantCredentialSubject(user: { tenantSchema: string; userId: string }): string {
  if (typeof user.tenantSchema !== 'string' || !/^(public|jh_t_[a-z0-9_]{3,40})$/.test(user.tenantSchema)) {
    throw new Error('JH-ERP: 重新验证缺少合法账套上下文');
  }
  return `reauth:${user.tenantSchema}:${user.userId}`;
}

/** 与 src/lib/superadmin-reauth.ts 共用同一计数（超管危险操作二次验证）。 */
export function superAdminCredentialSubject(username: string): string {
  return `superadmin:${username.toLowerCase()}`;
}

function lockedResponse(remainingMin: number): NextResponse {
  return NextResponse.json(
    { error: `验证失败次数过多，请 ${Math.max(1, remainingMin)} 分钟后再试`, locked: true },
    { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(Math.max(1, remainingMin) * 60) } },
  );
}

/** 校验前调用：处于锁定期直接返回 429，不再执行 bcrypt / TOTP 校验。 */
export async function checkSensitiveCredentialLock(ip: string, subject: string): Promise<NextResponse | null> {
  const lock = await checkLoginLockout(ip, subject);
  return lock.locked ? lockedResponse(lock.remainingMin) : null;
}

/** 密码或动态口令校验失败时调用；本次失败触发锁定时返回 429，否则返回 null（由调用方返回原来的 401/400）。 */
export async function recordSensitiveCredentialFailure(ip: string, subject: string): Promise<NextResponse | null> {
  let failure: Awaited<ReturnType<typeof recordLoginFailure>>;
  try {
    failure = await recordLoginFailure(ip, subject);
  } catch (error) {
    // v2.1.58：计数事务繁忙（高并发错误口令）时返回 503 + Retry-After，不放行也不 500
    if (isLoginAttemptBusyError(error)) return loginAttemptBusyResponse();
    throw error;
  }
  if (!failure.lockedNow) return null;
  return NextResponse.json(
    {
      error: failure.lockScope === 'ip'
        ? `当前 IP 验证失败次数过多，已锁定 ${LOCK_MINUTES} 分钟`
        : `${LOCK_WINDOW_MINUTES} 分钟内验证失败 ${LOCK_THRESHOLD} 次，已锁定 ${LOCK_MINUTES} 分钟`,
      locked: true,
    },
    { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(LOCK_MINUTES * 60) } },
  );
}

export async function clearSensitiveCredentialFailures(ip: string, subject: string): Promise<void> {
  await clearLoginFailures(ip, subject).catch(() => {});
}
