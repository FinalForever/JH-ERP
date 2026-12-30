import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { verifyPassword, verifyPasswordForUnknownAccount } from '@/lib/password-hash';
import { z } from 'zod';
import { UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { ensurePlatformBootstrap, findTenantByAccount } from '@/lib/tenant';
import {
  checkLoginLockout,
  clearElevatedCookie,
  clearSystemInitCookie,
  clearLoginFailures,
  browserDeviceSessionCookieName,
  createPlatformAdminSession,
  getClientIp,
  getJwtSecret,
  recordLoginFailure,
  loginLockedMessage,
  setBrowserDeviceSessionCookie,
  setSessionCookie,
  signSessionToken,
  verifyTotpCode,
} from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isDecryptionErrorValue } from '@/lib/crypto-field';
import { sanitizeRolePermissions } from '@/lib/permissions';
import { createTenantDeviceSession, DeviceLimitError, describeDevice } from '@/lib/device-sessions';
import { dispatchPlatformNotification, dispatchTenantNotification } from '@/lib/notifications';
import { lookupIpLocation } from '@/lib/ip-location';
import { isTrustedMobileRequest } from '@/lib/mobile-client';
import { signDeviceRecoveryToken } from '@/lib/device-recovery-token';
import { readJsonBody } from '@/lib/request-json';
import { isLoginAttemptBusyError, loginAttemptBusyResponse } from '@/lib/login-attempts';

export const runtime = 'nodejs';
const loginSchema = z.object({
  loginType: z.enum(['tenant', 'superadmin']).optional().default('tenant'),
  account: z.string().trim().max(80).optional().default(''),
  username: z.string().trim().min(1, '请输入用户名').max(50),
  password: z.string().min(1, '请输入密码').max(128),
  totpCode: z.string().trim().max(12).optional(),
});

function notifyLoginFailureAtLockout(input: {
  lockedNow: boolean;
  failCount: number;
  scope: 'platform' | 'tenant';
  tenantSchema?: string;
  account: string;
  username: string;
  ip: string;
  req: NextRequest;
  reason: string;
  loginMethod: string;
}) {
  if (!input.lockedNow) return;
  const values = {
    account: input.account.slice(0, 80) || '未知主账号',
    username: input.username.slice(0, 50),
    failedCount: input.failCount,
    reason: input.reason,
    ip: input.ip,
    loginMethod: input.loginMethod,
    device: describeDevice(input.req.headers.get('user-agent') || ''),
  };
  void lookupIpLocation(input.ip).then(async (location) => {
    const notificationValues = { ...values, location };
    if (input.scope === 'platform') {
      await dispatchPlatformNotification('login_failed', notificationValues);
      return;
    }
    if (input.tenantSchema) await dispatchTenantNotification(input.tenantSchema, 'login_failed', notificationValues);
  }).catch((error) => console.warn('Login-failure notification location lookup failed:', error));
}

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  // v2.1.23：按 IP 的全局（跨 worker / 实例共享）限流，PostgreSQL 原子计数
  const limited = await enforceAuthRateLimit(ip);
  if (limited) return withNoStore(limited);
  try {
    // v2.1.55：空正文 / 非 JSON（如经反代转发的无 Content-Length POST）按请求格式错误 400 处理，不再落入 500
    const jsonBody = await readJsonBody(req, { errorMessage: '请求格式错误' });
    if (!jsonBody.ok) return withNoStore(jsonBody.response);
    const body: unknown = jsonBody.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return noStoreJson({ error: '请求格式错误' }, { status: 400 });
    }
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      return noStoreJson({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
    }

    const { loginType, account, username, password, totpCode } = parsed.data;

    // ==================== 分支 A：独立平台超级管理员登录 ====================
    if (loginType === 'superadmin') {
      // 平台操作显式绑定 public；不要依赖 Prisma 代理的隐式默认上下文。
      enterTenantSchema('public');
      await ensurePlatformBootstrap();
      const saCount = await publicPrisma.platformAdmin.count();
      if (saCount === 0) {
        return noStoreJson(
          { error: '平台超级管理员尚未初始化，请刷新页面完成首次超管设置' },
          { status: 400 }
        );
      }
      const lockKey = `superadmin:${username.toLowerCase()}`;

      const lock = await checkLoginLockout(ip, lockKey);
      if (lock.locked) {
        return noStoreJson(
          { error: `登录失败次数过多，账号或当前 IP 已被锁定，请 ${lock.remainingMin} 分钟后重试` },
          { status: 429 }
        );
      }

      const sa = await publicPrisma.platformAdmin.findUnique({
        where: { username },
      });

      if (!sa || !sa.isActive) {
        await verifyPasswordForUnknownAccount(password);
        const fail = await recordLoginFailure(ip, lockKey);
        notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'platform', account: '平台超管', username, ip, req, reason: '账号不存在或已停用', loginMethod: totpCode ? '密码 + TOTP 双重验证' : '密码' });
        return noStoreJson(
          { error: fail.lockedNow ? loginLockedMessage(fail) : '超级管理员账号或密码错误' },
          { status: 401 }
        );
      }

      const validPass = await verifyPassword(password, sa.passwordHash);
      if (!validPass) {
        const fail = await recordLoginFailure(ip, lockKey);
        notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'platform', account: '平台超管', username: sa.username, ip, req, reason: '密码错误', loginMethod: '密码' });
        await writeAuditLog({
          username: sa.username,
          action: 'SUPERADMIN_LOGIN_FAILED',
          entityType: 'PlatformAdmin',
          entityId: sa.id,
          ipAddress: ip,
          summary: `超级管理员密码错误，累计失败 ${fail.failCount} 次`,
        });
        return noStoreJson(
          { error: fail.lockedNow ? loginLockedMessage(fail) : '超级管理员账号或密码错误' },
          { status: 401 }
        );
      }

      if (sa.totpEnabled && (!sa.totpSecret || isDecryptionErrorValue(sa.totpSecret))) {
        return noStoreJson(
          { error: '双重验证密钥数据损坏，登录已拒绝，请联系管理员处理。', requireTotp: true },
          { status: 401 },
        );
      }
      if (sa.totpEnabled) {
        if (!totpCode) {
          return noStoreJson({ requireTotp: true, message: '请输入 6 位双重验证动态口令' }, { status: 200 });
        }
        if (!verifyTotpCode(totpCode, sa.totpSecret!)) {
          const fail = await recordLoginFailure(ip, lockKey);
          notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'platform', account: '平台超管', username: sa.username, ip, req, reason: 'TOTP 动态口令错误', loginMethod: '密码 + TOTP 双重验证' });
          return noStoreJson(
            { error: fail.lockedNow ? loginLockedMessage(fail) : '双重验证动态口令错误', requireTotp: true },
            { status: 401 }
          );
        }
      }

      await clearLoginFailures(ip, lockKey);
      const sessionId = await createPlatformAdminSession(sa.id);
      const token = await signSessionToken({
        userId: sa.id,
        username: sa.username,
        name: sa.name,
        role: UserRole.ADMIN,
        tenantSchema: 'public',
        isSuperAdmin: true,
        sessionVersion: sa.sessionVersion,
        sessionId,
      });
      // F3：登录只签发普通会话令牌。提权令牌不在登录时预发，
      // 只在重认证接口校验密码（+ TOTP）通过后下发，避免一次登录就把敏感操作窗口开到会话终点。

      await writeAuditLog({
        username: sa.username,
        action: 'SUPERADMIN_LOGIN',
        entityType: 'PlatformAdmin',
        entityId: sa.id,
        ipAddress: ip,
        summary: `平台超级管理员 ${isDecryptionErrorValue(sa.name) ? sa.username : sa.name} 登录独立管理控制台`,
      });
      // v2.2.73：登录成功通知改为后台异步派发，避免外部通知通道慢响应或超时阻塞登录返回
      const safeSaName = isDecryptionErrorValue(sa.name) ? sa.username : sa.name;
      const saDevice = describeDevice(req.headers.get('user-agent') || '');
      const saLoginMethod = sa.totpEnabled ? '密码 + TOTP 双重验证' : '密码';
      void lookupIpLocation(ip)
        .then((location) => dispatchPlatformNotification('login_success', { username: sa.username, name: safeSaName, ip, location, loginMethod: saLoginMethod, device: saDevice }))
        .catch(() => {});

      const res = noStoreJson({
        ...(isTrustedMobileRequest(req.headers) ? { mobileToken: token } : {}),
        user: {
          id: sa.id,
          username: sa.username,
          name: sa.name,
          role: UserRole.ADMIN,
          isSuperAdmin: true,
          totpEnabled: sa.totpEnabled,
        },
      });
      await setSessionCookie(res, token, { sessionOnly: true });
      // 同时清掉可能残留的旧提权与系统初始化 Cookie：防止同浏览器重登继承旧授权
      await clearElevatedCookie(res);
      await clearSystemInitCookie(res);
      return res;
    }

    // ==================== 分支 B：业务主账号三行登录 ====================
    if (!account) {
      return noStoreJson({ error: '请输入主账号或邮箱' }, { status: 400 });
    }

    // 1. 根据第 1 行「主账号/邮箱」定位独立隔离的 PostgreSQL Schema
    const tenant = await findTenantByAccount(account);

    // v2.1.91 第 13 轮：防爆破 lockKey 归一化到 tenant.accountCode 且用户名统一小写。
    // 主账号与绑定邮箱两种输入定位到同一租户时共用同一计数桶，避免交替输入使
    // 锁定前试错次数翻倍；与 desktop-unlock 的 username 小写口径保持一致。
    // v2.2.78：账套不存在时不再回退原始拼写（换未知账套拼写就会落入不同桶，绕过账号级 5 次锁定），
    // 统一归到常量桶 `__unknown__`（IP 级限流与恒定时间密码校验仍照旧）。
    const lockKey = `tenant:${(tenant?.accountCode || '__unknown__').toLowerCase()}:${username.toLowerCase()}`;

    // 2. 校验防爆破锁定状态（仍在任何密码校验之前，锁定语义与时序防护不变）
    const lock = await checkLoginLockout(ip, lockKey);
    if (lock.locked) {
      return noStoreJson(
        { error: `登录失败次数过多，账号或当前 IP 已被锁定，请 ${lock.remainingMin} 分钟后重试` },
        { status: 429 }
      );
    }
    if (!tenant) {
      await verifyPasswordForUnknownAccount(password);
      const fail = await recordLoginFailure(ip, lockKey);
      notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'platform', account, username, ip, req, reason: '主账号/邮箱或用户名错误', loginMethod: totpCode ? '密码 + TOTP 双重验证' : '密码' });
      return noStoreJson(
        { error: fail.lockedNow ? loginLockedMessage(fail) : '主账号/邮箱、用户名或密码错误' },
        { status: 401 }
      );
    }
    if (!tenant.isActive) {
      await verifyPasswordForUnknownAccount(password);
      const fail = await recordLoginFailure(ip, lockKey);
      notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'platform', account: tenant.accountCode, username, ip, req, reason: '主账号已停用', loginMethod: totpCode ? '密码 + TOTP 双重验证' : '密码' });
      if (fail.lockedNow) {
        return noStoreJson({ error: loginLockedMessage(fail) }, { status: 429 });
      }
      return noStoreJson({ error: '该主账号已被平台超级管理员停用' }, { status: 403 });
    }

    // 切换到该主账号专属 Schema，后续所有数据库操作均物理隔离在该 Schema 内
    enterTenantSchema(tenant.schemaName);

    const user = await prisma.user.findUnique({
      where: { username },
      include: { customRole: { select: { name: true, permissions: true } } },
    });

    if (!user || !user.isActive) {
      await verifyPasswordForUnknownAccount(password);
      const fail = await recordLoginFailure(ip, lockKey);
      notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'tenant', tenantSchema: tenant.schemaName, account: tenant.accountCode, username, ip, req, reason: '用户名不存在或已停用', loginMethod: totpCode ? '密码 + TOTP 双重验证' : '密码' });
      await writeAuditLog({
        username,
        action: 'LOGIN_FAILED',
        entityType: 'User',
        ipAddress: ip,
        summary: `登录失败（账号不存在或已停用），累计失败 ${fail.failCount} 次`,
      });
      return noStoreJson(
        { error: fail.lockedNow ? loginLockedMessage(fail) : '主账号/邮箱、用户名或密码错误' },
        { status: 401 }
      );
    }

    const validPassword = await verifyPassword(password, user.passwordHash);
    if (!validPassword) {
      const fail = await recordLoginFailure(ip, lockKey);
      notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'tenant', tenantSchema: tenant.schemaName, account: tenant.accountCode, username: user.username, ip, req, reason: '密码错误', loginMethod: '密码' });
      await writeAuditLog({
        userId: user.id,
        username: user.username,
        action: 'LOGIN_FAILED',
        entityType: 'User',
        entityId: user.id,
        ipAddress: ip,
        summary: `密码错误，累计失败 ${fail.failCount} 次`,
      });
      return noStoreJson(
        { error: fail.lockedNow ? loginLockedMessage(fail) : '主账号/邮箱、用户名或密码错误' },
        { status: 401 }
      );
    }

    // 3. 若开启了 TOTP 双重验证，要求输入 6 位验证码
    if (user.totpEnabled && (!user.totpSecret || isDecryptionErrorValue(user.totpSecret))) {
      return noStoreJson(
        { error: '双重验证密钥数据损坏，登录已拒绝，请联系管理员处理。', requireTotp: true },
        { status: 401 },
      );
    }
    if (user.totpEnabled) {
      if (!totpCode) {
        return noStoreJson({ requireTotp: true, message: '请输入 6 位双重验证动态口令' }, { status: 200 });
      }
      if (!verifyTotpCode(totpCode, user.totpSecret!)) {
        const fail = await recordLoginFailure(ip, lockKey);
        notifyLoginFailureAtLockout({ lockedNow: fail.lockedNow, failCount: fail.failCount, scope: 'tenant', tenantSchema: tenant.schemaName, account: tenant.accountCode, username: user.username, ip, req, reason: 'TOTP 动态口令错误', loginMethod: '密码 + TOTP 双重验证' });
        await writeAuditLog({
          userId: user.id,
          username: user.username,
          action: 'LOGIN_FAILED',
          entityType: 'User',
          entityId: user.id,
          ipAddress: ip,
          summary: `2FA 动态口令验证失败，累计失败 ${fail.failCount} 次`,
        });
        return noStoreJson(
          { error: fail.lockedNow ? loginLockedMessage(fail) : '双重验证动态口令错误', requireTotp: true },
          { status: 401 }
        );
      }
    }

    // 凭据（含必要 TOTP）已通过；设备上限并非凭据错误，不应累积失败计数。
    await clearLoginFailures(ip, lockKey);

    // 4. 原子校验设备上限并登记本设备，再签发绑定设备会话的 HttpOnly Cookie。
    const isMobileAppLogin = isTrustedMobileRequest(req.headers);
    const browserDeviceCookieName = browserDeviceSessionCookieName(tenant.schemaName, user.id);
    const browserDeviceSessionId = isMobileAppLogin ? null : req.cookies.get(browserDeviceCookieName)?.value;
    let deviceSession;
    try {
      deviceSession = await createTenantDeviceSession(tenant.schemaName, user.id, req, browserDeviceSessionId);
    } catch (err) {
      if (err instanceof DeviceLimitError) {
        await writeAuditLog({ userId: user.id, username: user.username, action: 'LOGIN_DEVICE_LIMIT_REACHED', entityType: 'DeviceSession', ipAddress: ip, summary: `${err.message}；新设备登录被拒绝` });
        const deviceRecoveryToken = user.role === UserRole.ADMIN
          ? await signDeviceRecoveryToken({
              userId: user.id,
              tenantId: tenant.id,
              tenantSchema: tenant.schemaName,
              sessionVersion: user.sessionVersion,
              deviceType: err.deviceType,
              limit: err.limit,
              current: err.current,
            }, getJwtSecret())
          : null;
        return noStoreJson({
          error: err.message,
          deviceType: err.deviceType,
          limit: err.limit,
          current: err.current,
          requiresAdminKick: Boolean(deviceRecoveryToken),
          ...(deviceRecoveryToken ? { deviceRecoveryToken, recoveryExpiresInSeconds: 300 } : {}),
        }, { status: 409 });
      }
      throw err;
    }
    const token = await signSessionToken({
      userId: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      tenantId: tenant.id,
      tenantSchema: tenant.schemaName,
      isSuperAdmin: false,
      sessionVersion: user.sessionVersion,
      deviceSessionId: deviceSession.id,
    });

    await writeAuditLog({
      userId: user.id,
      username: user.username,
      action: 'LOGIN',
      entityType: 'User',
      entityId: user.id,
      ipAddress: ip,
      summary: `${isDecryptionErrorValue(user.name) ? user.username : user.name} (${user.customRole?.name || user.role}) 登录主账号 ${tenant.accountCode}`,
    });
    // v2.2.73：登录成功通知改为后台异步派发，避免外部 Webhook/Telegram/SMTP 超时拖慢登录响应
    const safeUserName = isDecryptionErrorValue(user.name) ? user.username : user.name;
    const tenantLoginMethod = user.totpEnabled ? '密码 + TOTP 双重验证' : '密码';
    const tenantDeviceName = deviceSession.deviceName;
    const tenantSchemaName = tenant.schemaName;
    void lookupIpLocation(ip)
      .then((location) => dispatchTenantNotification(tenantSchemaName, 'login_success', {
        username: user.username, name: safeUserName, ip,
        location, loginMethod: tenantLoginMethod, device: tenantDeviceName,
      }))
      .catch(() => {});

    const res = noStoreJson({
      ...(isMobileAppLogin ? { mobileToken: token } : {}),
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
        // v2.1.91：与 /api/auth/me 同口径下发细粒度权限与角色名，移动端 can(...) 依赖它做门控。
        roleLabel: user.customRole?.name || user.roleLabel || null,
        permissions: user.customRole
          ? sanitizeRolePermissions(
              user.customRole.permissions as Record<string, boolean> | null | undefined,
              user.role
            )
          : null,
        isSuperAdmin: false,
        totpEnabled: user.totpEnabled,
      },
    });
    await setSessionCookie(res, token);
    await clearElevatedCookie(res);
    await clearSystemInitCookie(res);
    if (!isMobileAppLogin) {
      await setBrowserDeviceSessionCookie(res, tenant.schemaName, user.id, deviceSession.id);
    }
    return res;
  } catch (err) {
    // v2.1.58：失败计数事务繁忙 → 503 + Retry-After
    if (isLoginAttemptBusyError(err)) return withNoStore(loginAttemptBusyResponse());
    console.error('Login error:', err);
    return noStoreJson({ error: '登录服务异常，请稍后重试' }, { status: 500 });
  }
}
