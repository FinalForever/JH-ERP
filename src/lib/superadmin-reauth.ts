import { verifyPassword } from '@/lib/password-hash';
import { NextResponse } from 'next/server';
import { noStoreJson } from '@/lib/api-cache';
import { checkLoginLockout, clearLoginFailures, recordLoginFailure, verifyTotpCode } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { isLoginAttemptBusyError, loginAttemptBusyResponse } from './login-attempts';

/**
 * v1.52：超级管理员危险操作（删除账套、恢复/删除账套备份）前的二次验证：
 * 必须输入超级管理员登录密码；已开启 2FA 时还必须输入动态口令。错误次数与登录共用锁定计数。
 */
export async function verifySuperAdminReauth(opts: {
  userId: string;
  ip: string;
  password: unknown;
  totpCode: unknown;
  actionLabel: string;
}): Promise<NextResponse | null> {
  const password = typeof opts.password === 'string' ? opts.password : '';
  const totpCode = typeof opts.totpCode === 'string' ? opts.totpCode.replace(/\s+/g, '') : '';
  const sa = await publicPrisma.platformAdmin.findUnique({ where: { id: opts.userId } });
  if (!sa || !sa.isActive) {
    return noStoreJson({ error: '超级管理员账号不存在或已停用' }, { status: 403 });
  }
  const lockName = `superadmin:${sa.username.toLowerCase()}`;
  const lock = await checkLoginLockout(opts.ip, lockName);
  if (lock.locked) {
    return noStoreJson({ error: `验证失败次数过多，请 ${lock.remainingMin} 分钟后再试` }, { status: 429 });
  }
  if (!password) {
    return noStoreJson({ error: `${opts.actionLabel}需要输入超级管理员登录密码`, requireReauth: true }, { status: 400 });
  }
  if (sa.totpEnabled && !/^\d{6}$/.test(totpCode)) {
    return noStoreJson({ error: `${opts.actionLabel}需要输入 6 位 2FA 动态口令`, requireReauth: true }, { status: 400 });
  }
  const passwordOk = await verifyPassword(password, sa.passwordHash);
  // 密码未通过时短路跳过 verifyTotpCode，避免错误密码消耗 95 秒 TOTP 防重放槽位导致立即重试被误拒
  const totpOk = !passwordOk
    ? false
    : !sa.totpEnabled || (sa.totpSecret ? verifyTotpCode(totpCode, sa.totpSecret) : false);
  if (!passwordOk || !totpOk) {
    try {
      await recordLoginFailure(opts.ip, lockName);
    } catch (error) {
      if (isLoginAttemptBusyError(error)) return loginAttemptBusyResponse();
      throw error;
    }
    enterTenantSchema('public');
    await writeAuditLog({
      username: sa.username,
      action: 'SUPERADMIN_REAUTH_FAILED',
      entityType: 'PlatformAdmin',
      entityId: sa.id,
      ipAddress: opts.ip,
      summary: `超级管理员「${opts.actionLabel}」二次验证失败（${!passwordOk ? '密码错误' : '2FA 动态口令错误'}）`,
    }).catch(() => {});
    return noStoreJson(
      { error: !passwordOk ? '超级管理员密码不正确' : '2FA 动态口令不正确', requireReauth: true },
      { status: 401 },
    );
  }
  await clearLoginFailures(opts.ip, lockName).catch(() => {});
  return null;
}
