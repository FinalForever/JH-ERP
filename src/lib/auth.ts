import { SignJWT, jwtVerify } from 'jose';
import { createHash, randomUUID } from 'crypto';
import { cookies, headers } from 'next/headers';
import { INTERNAL_CLIENT_IP_HEADER, INTERNAL_HTTPS_HEADER, resolveCookieSecure } from './access-guard';
import { NextRequest, NextResponse } from 'next/server';
import { noStoreJson } from './api-cache';
import { UserRole } from '@/generated/prisma/enums';
import { createGuardrails, generateSecret, generateURI, verifySync } from 'otplib';
import QRCode from 'qrcode';
import { enterTenantSchema, getPrismaForSchema, isValidTenantSchema, publicPrisma } from './prisma';
import { recordLoginAttemptFailure } from './login-attempts';
import { isDecryptionErrorValue } from './crypto-field';
import { isMobileClientId } from './mobile-client';
import {
  SYSTEM_INIT_COOKIE_NAME,
  SYSTEM_INIT_COOKIE_PATH,
  signSystemInitAccessToken,
  verifySystemInitAccessToken,
} from './system-init-access';
import { DEVELOPMENT_JWT_SECRET, isConfiguredJwtSecret } from './jwt-secret-config';
import { sanitizeRolePermissions } from './permissions';

export const SESSION_COOKIE_NAME = 'erp_session';
export const ELEVATED_COOKIE_NAME = 'erp_elevated';
const BROWSER_DEVICE_SESSION_COOKIE_PREFIX = 'erp_browser_device_';
const BROWSER_DEVICE_SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
export const ELEVATED_REAUTH_TTL_SECONDS = 60;
export const MOBILE_ELEVATED_REAUTH_TTL_SECONDS = 15 * 60;
export { SYSTEM_INIT_COOKIE_NAME } from './system-init-access';
/**
 * v2.1.23 登录锁定阈值（固定 15 分钟计数窗口，锁 15 分钟）：
 * - 按账号：15 分钟内失败 5 次锁定该账号；
 * - 按 IP：15 分钟内失败 20 次锁定该 IP（阈值高于按账号，避免公司 / 门店共用出口 IP 时一人输错连累所有人）。
 * 登录成功只清除该账号的计数，IP 计数随 15 分钟窗口自然过期（防止用一个有效账号反复清零 IP 计数绕过）。
 */
export const LOCK_THRESHOLD = 5;
export const IP_LOCK_THRESHOLD = 20;
export const LOCK_MINUTES = 15;
export const LOCK_WINDOW_MINUTES = 15;
const UNTRUSTED_PEER = 'untrusted-peer';

/**
 * v1.36：无法取得可信客户端 IP 时，不再按「IP」维度锁定——否则全部访客共用 ip:untrusted-peer，
 * 任何人在公网连续输错 5 次密码即可让全公司 15 分钟无法登录。此时仅按账号维度锁定。
 */
function lockoutKeys(ip: string, username: string): string[] {
  const userKey = `user:${username.toLowerCase()}`;
  return ip === UNTRUSTED_PEER ? [userKey] : [`ip:${ip}`, userKey];
}

/** v2.1.23：按 key 类型取锁定阈值（ip:* 为 IP 级，其余为账号级） */
export function lockThresholdForKey(key: string): number {
  return key.startsWith('ip:') ? IP_LOCK_THRESHOLD : LOCK_THRESHOLD;
}

export interface SessionUser {
  userId: string;
  username: string;
  name: string;
  role: UserRole;
  roleLabel?: string | null;
  permissions?: Record<string, boolean> | null;
  tenantId?: string;
  tenantSchema: string;
  isSuperAdmin?: boolean;
  sessionVersion?: number;
  deviceSessionId?: string;
  sessionId?: string;
}

export function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!isConfiguredJwtSecret(secret)) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET must be a unique random secret of at least 32 characters; example placeholders are not accepted');
    }
    return new TextEncoder().encode(DEVELOPMENT_JWT_SECRET);
  }
  return new TextEncoder().encode(secret.trim());
}

export async function signSessionToken(payload: SessionUser): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('12h')
    .sign(getJwtSecret());
}

const PLATFORM_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function legacyPlatformAdminSessionId(token: string): string {
  return `legacy:${createHash('sha256').update(token).digest('hex')}`;
}

export async function createPlatformAdminSession(platformAdminId: string): Promise<string> {
  const now = new Date();
  await publicPrisma.platformAdminSession.deleteMany({ where: { expiresAt: { lte: now } } });
  const sessionId = randomUUID();
  await publicPrisma.platformAdminSession.create({
    data: { id: sessionId, platformAdminId, expiresAt: new Date(now.getTime() + PLATFORM_SESSION_TTL_MS) },
  });
  return sessionId;
}

export async function revokePlatformAdminSession(session: SessionUser, token: string | undefined): Promise<void> {
  const now = new Date();
  if (session.sessionId) {
    await publicPrisma.platformAdminSession.updateMany({
      where: { id: session.sessionId, platformAdminId: session.userId, revokedAt: null },
      data: { revokedAt: now },
    });
    return;
  }
  if (!token) throw new Error('缺少超级管理员会话令牌，无法安全撤销');
  const id = legacyPlatformAdminSessionId(token);
  await publicPrisma.platformAdminSession.upsert({
    where: { id },
    create: {
      id,
      platformAdminId: session.userId,
      expiresAt: new Date(now.getTime() + PLATFORM_SESSION_TTL_MS),
      revokedAt: now,
    },
    update: { revokedAt: now },
  });
}

export async function verifySessionToken(token: string): Promise<SessionUser | null> {
  try {
    const { payload } = await jwtVerify(token, getJwtSecret(), { algorithms: ['HS256'] });
    if (
      typeof payload.userId === 'string' &&
      typeof payload.username === 'string' &&
      typeof payload.name === 'string' &&
      (payload.role === 'ADMIN' || payload.role === 'STAFF')
    ) {
      const hasTenantSchema = Object.prototype.hasOwnProperty.call(payload, 'tenantSchema');
      if (!hasTenantSchema || typeof payload.tenantSchema !== 'string' || !isValidTenantSchema(payload.tenantSchema)) {
        return null;
      }
      const schema = payload.tenantSchema;
      return {
        userId: payload.userId,
        username: payload.username,
        name: payload.name,
        role: payload.role,
        tenantId: typeof payload.tenantId === 'string' ? payload.tenantId : undefined,
        tenantSchema: schema,
        isSuperAdmin: payload.isSuperAdmin === true,
        sessionVersion: typeof payload.sessionVersion === 'number' ? payload.sessionVersion : 0,
        deviceSessionId: typeof payload.deviceSessionId === 'string' ? payload.deviceSessionId : undefined,
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function setSessionCookie(
  response: NextResponse,
  token: string,
  options: { sessionOnly?: boolean } = {},
): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();

  response.cookies.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    ...(options.sessionOnly ? {} : { maxAge: 60 * 60 * 12 }),
  });
}

export function browserDeviceSessionCookieName(tenantSchema: string, userId: string): string {
  const scope = createHash('sha256').update(`${tenantSchema}\0${userId}`).digest('hex');
  return `${BROWSER_DEVICE_SESSION_COOKIE_PREFIX}${scope}`;
}

export async function setBrowserDeviceSessionCookie(
  response: NextResponse,
  tenantSchema: string,
  userId: string,
  deviceSessionId: string,
): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();
  response.cookies.set(browserDeviceSessionCookieName(tenantSchema, userId), deviceSessionId, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: BROWSER_DEVICE_SESSION_COOKIE_MAX_AGE,
  });
}

export async function clearSessionCookie(response: NextResponse): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();
  response.cookies.set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
  response.cookies.set(ELEVATED_COOKIE_NAME, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
  response.cookies.set(SYSTEM_INIT_COOKIE_NAME, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: SYSTEM_INIT_COOKIE_PATH,
    maxAge: 0,
  });
}

export async function signElevatedToken(
  payload: {
    userId: string;
    tenantSchema: string;
    sessionVersion?: number;
    deviceSessionId?: string;
    sessionId?: string;
  },
  ttlSeconds = 15 * 60,
): Promise<string> {
  return new SignJWT({ ...payload, elevated: true })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(getJwtSecret());
}

export async function setElevatedCookie(
  response: NextResponse,
  token: string,
  options: { sessionOnly?: boolean; maxAge?: number } = {},
): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();

  response.cookies.set(ELEVATED_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    ...(options.sessionOnly ? {} : { maxAge: options.maxAge ?? 60 * 15 }),
  });
}

export async function clearElevatedCookie(response: NextResponse): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();
  response.cookies.set(ELEVATED_COOKIE_NAME, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
}

const MOBILE_MARKER = 'x-jh-trusted-mobile';
async function trustedMobileHeader(name: string): Promise<string | undefined> {
  try { const h = await headers(); return h.get(MOBILE_MARKER) === '1' ? h.get(name) || undefined : undefined; } catch { return undefined; }
}
export async function verifyElevatedAccess(session: SessionUser): Promise<boolean> {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(ELEVATED_COOKIE_NAME)?.value || await trustedMobileHeader('x-jh-elevated-token');
    if (!token) return false;
    const { payload } = await jwtVerify(token, getJwtSecret(), { algorithms: ['HS256'] });
    if (session.deviceSessionId && payload.deviceSessionId !== session.deviceSessionId) return false;
    if (session.sessionId && payload.sessionId !== session.sessionId) return false;
    return (
      payload.elevated === true &&
      payload.userId === session.userId &&
      payload.tenantSchema === (session.tenantSchema) && payload.sessionVersion === (session.sessionVersion ?? 0)
    );
  } catch {
    return false;
  }
}

export async function signSystemInitToken(session: SessionUser): Promise<string> {
  return signSystemInitAccessToken(
    {
      userId: session.userId,
      tenantSchema: session.tenantSchema,
      role: session.role,
      isSuperAdmin: session.isSuperAdmin,
      sessionVersion: session.sessionVersion,
      deviceSessionId: session.deviceSessionId,
      sessionId: session.sessionId,
    },
    getJwtSecret(),
  );
}

export async function verifySystemInitToken(token: string, session: SessionUser): Promise<boolean> {
  return verifySystemInitAccessToken(
    token,
    {
      userId: session.userId,
      tenantSchema: session.tenantSchema,
      role: session.role,
      isSuperAdmin: session.isSuperAdmin,
      sessionVersion: session.sessionVersion,
      deviceSessionId: session.deviceSessionId,
      sessionId: session.sessionId,
    },
    getJwtSecret(),
  );
}

export async function setSystemInitCookie(response: NextResponse, token: string): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();
  response.cookies.set(SYSTEM_INIT_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: SYSTEM_INIT_COOKIE_PATH,
    maxAge: 60,
  });
}

export async function clearSystemInitCookie(response: NextResponse): Promise<void> {
  const isSecure = await cookieSecureForCurrentRequest();
  response.cookies.set(SYSTEM_INIT_COOKIE_NAME, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: SYSTEM_INIT_COOKIE_PATH,
    maxAge: 0,
  });
}

export async function renewSystemInitAccessCookie(response: NextResponse, session: SessionUser): Promise<NextResponse> {
  const current = await requireAdmin().catch(() => null);
  if (
    !current ||
    current.error ||
    current.user.userId !== session.userId ||
    (current.user.tenantSchema) !== (session.tenantSchema) ||
    current.user.isSuperAdmin
  ) {
    await clearSystemInitCookie(response);
    return response;
  }
  const token = await signSystemInitToken(current.user);
  await setSystemInitCookie(response, token);
  const mobile = await trustedMobileHeader('x-jh-client');
  if (isMobileClientId(mobile)) response.headers.set('X-JH-System-Init-Token', token);
  return response;
}

export async function verifySystemInitAccess(session: SessionUser): Promise<boolean> {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(SYSTEM_INIT_COOKIE_NAME)?.value || await trustedMobileHeader('x-jh-system-init-token');
    if (!token) return false;
    return verifySystemInitToken(token, session);
  } catch {
    return false;
  }
}

export function getClientIp(req: NextRequest): string {
  // v1.37：由中间件根据真实 TCP 来源（或经共享密钥认证的 frpc 转发头）写入，客户端同名头已被覆盖
  const ip = req.headers.get(INTERNAL_CLIENT_IP_HEADER)?.trim();
  return ip && /^[0-9a-zA-Z:._-]+$/.test(ip) ? ip : UNTRUSTED_PEER;
}

/** v1.37：COOKIE_SECURE=auto（默认）时 HTTPS 请求下发 Secure Cookie，白名单内网的明文 http 不加 Secure；true/false 为强制 */
export async function cookieSecureForCurrentRequest(): Promise<boolean> {
  let httpsFlag: string | null = null;
  try {
    httpsFlag = (await headers()).get(INTERNAL_HTTPS_HEADER);
  } catch {
    httpsFlag = null;
  }
  return resolveCookieSecure(httpsFlag, process.env.COOKIE_SECURE);
}

/**
 * 服务端强制校验 Session 与账号启用状态：
 * - 独立平台超级管理员：核验 public.platform_admins，与业务主账号完全隔离，不进入进销存开单系统；
 * - 业务主账号用户：核验对应独立 PostgreSQL Schema 下的 users 表，isSuperAdmin 恒为 false。
 */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value || await trustedMobileHeader('authorization').then(v => v?.match(/^Bearer (.+)$/)?.[1]);
  if (!token) return null;

  const parsed = await verifySessionToken(token);
  if (!parsed) return null;

  // 独立超级管理员会话
  if (parsed.isSuperAdmin) {
    enterTenantSchema('public');
    const sa = await publicPrisma.platformAdmin.findUnique({
      where: { id: parsed.userId },
      select: { id: true, username: true, name: true, isActive: true, sessionVersion: true },
    });
    if (!sa || !sa.isActive || sa.sessionVersion !== parsed.sessionVersion) return null;
    if (!parsed.sessionId) return null;
    const sessionRecord = await publicPrisma.platformAdminSession.findUnique({
      where: { id: parsed.sessionId },
      select: { platformAdminId: true, expiresAt: true, revokedAt: true },
    });
    if (!sessionRecord || sessionRecord.platformAdminId !== sa.id || sessionRecord.revokedAt || sessionRecord.expiresAt <= new Date()) return null;
    return {
      userId: sa.id,
      username: sa.username,
      name: sa.name,
      role: UserRole.ADMIN,
      roleLabel: '平台超级管理员',
      permissions: null,
      tenantSchema: 'public',
      isSuperAdmin: true,
      sessionVersion: sa.sessionVersion,
      sessionId: parsed.sessionId,
    };
  }

  // 缺失或非法账套 schema 的会话一律拒绝，绝不回退到 public（主账套）。
  if (!isValidTenantSchema(parsed.tenantSchema)) return null;
  const tenantSchema = parsed.tenantSchema;

  if (tenantSchema !== 'public') {
    const tenant = await publicPrisma.tenant.findUnique({
      where: { schemaName: tenantSchema },
      select: { id: true, isActive: true },
    });
    if (!tenant || !tenant.isActive) return null;
  }

  enterTenantSchema(tenantSchema);
  const tenantDb = getPrismaForSchema(tenantSchema);

  const dbUser = await tenantDb.user.findUnique({
    where: { id: parsed.userId },
    select: {
      id: true,
      username: true,
      name: true,
      role: true,
      roleLabel: true,
      isActive: true,
      sessionVersion: true,
      customRole: { select: { name: true, permissions: true } },
      deviceSessions: parsed.deviceSessionId ? { where: { id: parsed.deviceSessionId }, take: 1, select: { id: true, revokedAt: true, expiresAt: true, lastSeenAt: true } } : false,
    },
  });

  if (!dbUser || !dbUser.isActive || dbUser.sessionVersion !== parsed.sessionVersion) return null;
  // Tenant sessions without a server-side device record are invalid; old cookies must re-authenticate once after this release.
  if (!parsed.deviceSessionId) return null;
  const deviceSession = dbUser.deviceSessions[0];
  const now = new Date();
  if (!deviceSession || deviceSession.revokedAt || deviceSession.expiresAt <= now) return null;
  if (deviceSession.lastSeenAt.getTime() < now.getTime() - 60_000) {
    await tenantDb.deviceSession.updateMany({ where: { id: deviceSession.id, revokedAt: null, expiresAt: { gt: now }, lastSeenAt: { lt: new Date(now.getTime() - 60_000) } }, data: { lastSeenAt: now } });
  }

  return {
    userId: dbUser.id,
    username: dbUser.username,
    name: dbUser.name,
    role: dbUser.role,
    roleLabel: dbUser.customRole?.name || dbUser.roleLabel,
    permissions: dbUser.customRole
      ? sanitizeRolePermissions(
          dbUser.customRole.permissions as Record<string, boolean> | null | undefined,
          dbUser.role
        )
      : null,
    tenantId: parsed.tenantId,
    tenantSchema,
    isSuperAdmin: false,
    sessionVersion: dbUser.sessionVersion,
    deviceSessionId: deviceSession.id,
  };
}

export async function requireAuth(): Promise<
  { user: SessionUser; error: null } | { user: null; error: NextResponse }
> {
  const user = await getCurrentUser();
  if (!user) {
    return {
      user: null,
      error: noStoreJson({ error: '未登录或会话已过期，请重新登录' }, { status: 401 }),
    };
  }
  return { user, error: null };
}

export async function requireAdmin(): Promise<
  { user: SessionUser; error: null } | { user: null; error: NextResponse }
> {
  const auth = await requireAuth();
  if (auth.error) return auth;
  if (auth.user.isSuperAdmin) return { user: null, error: noStoreJson({ error: '平台超级管理员不能执行业务账套管理员操作' }, { status: 403 }) };
  if (auth.user.role !== UserRole.ADMIN) {
    return {
      user: null,
      error: noStoreJson({ error: '权限不足：仅管理员（老板）可执行此操作' }, { status: 403 }),
    };
  }
  return auth;
}

/**
 * 防暴力破解：检查 IP 或账号是否处于 15 分钟锁定期
 */
export async function checkLoginLockout(ip: string, username: string): Promise<{ locked: boolean; remainingMin: number }> {
  const keys = lockoutKeys(ip, username);
  const now = new Date();
  const attempts = await publicPrisma.loginAttempt.findMany({
    where: { key: { in: keys } },
  });

  for (const att of attempts) {
    if (att.lockedUntil && att.lockedUntil > now) {
      const remainingMin = Math.ceil((att.lockedUntil.getTime() - now.getTime()) / 60000);
      return { locked: true, remainingMin };
    }
  }
  return { locked: false, remainingMin: 0 };
}

export async function recordLoginFailure(ip: string, username: string): Promise<{ lockedNow: boolean; failCount: number; lockScope: 'user' | 'ip' | null }> {
  const keys = lockoutKeys(ip, username);
  let maxFail = 0;
  let lockedNow = false;
  let lockScope: 'user' | 'ip' | null = null;

  for (const key of keys) {
    const result = await recordLoginAttemptFailure(key, lockThresholdForKey(key), LOCK_MINUTES, LOCK_WINDOW_MINUTES);
    if (result.failCount > maxFail) maxFail = result.failCount;
    if (result.lockedNow) {
      lockedNow = true;
      if (lockScope !== 'user') lockScope = key.startsWith('ip:') ? 'ip' : 'user';
    }
  }

  return { lockedNow, failCount: maxFail, lockScope };
}

/** v2.1.23：本次失败触发锁定时的提示（账号级 5 次 / IP 级 20 次，均为 15 分钟窗口、锁 15 分钟） */
/** 生成租户用户对应的全部登录防爆破锁定键（含 tenant:、desktop-unlock: 及历史无前缀键，供重置密码与人工解锁共用） */
export function buildTenantLoginLockKeys(
  accountCode: string,
  email: string | null | undefined,
  username: string,
): string[] {
  const uname = username.toLowerCase();
  const code = accountCode.toLowerCase();
  const keys = new Set<string>([
    `user:tenant:${code}:${uname}`,
    `user:desktop-unlock:${code}:${uname}`,
    `user:${code}:${uname}`,
  ]);
  if (email) {
    const normalizedEmail = email.toLowerCase();
    keys.add(`user:tenant:${normalizedEmail}:${uname}`);
    keys.add(`user:${normalizedEmail}:${uname}`);
  }
  return Array.from(keys);
}

export function loginLockedMessage(fail: { lockScope?: 'user' | 'ip' | null }): string {
  return fail.lockScope === 'ip'
    ? `当前 IP 在 ${LOCK_WINDOW_MINUTES} 分钟内登录失败 ${IP_LOCK_THRESHOLD} 次，已锁定 ${LOCK_MINUTES} 分钟`
    : `${LOCK_WINDOW_MINUTES} 分钟内连续失败 ${LOCK_THRESHOLD} 次，已锁定 ${LOCK_MINUTES} 分钟`;
}

export async function clearLoginFailures(ip: string, username: string): Promise<void> {
  // v2.1.23：只清除账号计数；IP 计数不随登录成功清零（随 15 分钟窗口过期），见 IP_LOCK_THRESHOLD 注释
  void ip;
  const keys = lockoutKeys(UNTRUSTED_PEER, username);
  await publicPrisma.loginAttempt.deleteMany({ where: { key: { in: keys } } });
}

/**
 * TOTP 2FA 二维码生成与校验
 */
// v2.2.78 R-3：用既有 secret 构造绑定二维码（不重新生成密钥，供 GET 复用有效票据时使用）
export async function generateTotpSetupForSecret(username: string, shopName: string, secret: string) {
  const otpauth = generateURI({ issuer: shopName, label: username, secret });
  const qrCodeDataUrl = await QRCode.toDataURL(otpauth);
  return { secret, otpauth, qrCodeDataUrl };
}

export async function generateTotpSetup(username: string, shopName = '嘉恒进销存') {
  // v1.53：otplib 13。新密钥 20 字节（160 位，RFC 推荐长度），与 Google Authenticator 等兼容
  const secret = generateSecret({ length: 20 });
  return generateTotpSetupForSecret(username, shopName, secret);
}

// otplib 12 生成的旧密钥只有 10 字节，13 默认要求至少 16 字节；放宽下限以免已绑定的 2FA 全部失效
const TOTP_GUARDRAILS = createGuardrails({ MIN_SECRET_BYTES: 10 });

const TOTP_REPLAY_TTL_MS = 95_000;
const TOTP_REPLAY_MAX_ENTRIES = 10_000;
const usedTotpCodes: Map<string, number> = (() => {
  const g = globalThis as unknown as { __jhErpUsedTotpCodes?: Map<string, number> };
  if (!g.__jhErpUsedTotpCodes) g.__jhErpUsedTotpCodes = new Map<string, number>();
  return g.__jhErpUsedTotpCodes;
})();

function consumeTotpReplaySlot(secret: string, code: string): boolean {
  // 使用单调时钟避免系统时钟回拨导致重放窗口异常，并全量清理已过期条目
  const now = performance.now();
  for (const [k, exp] of usedTotpCodes) {
    if (exp <= now) usedTotpCodes.delete(k);
  }
  const key = createHash('sha256').update(`${secret}:${code}`).digest('hex');
  const existingExp = usedTotpCodes.get(key);
  if (existingExp && existingExp > now) return false;
  if (usedTotpCodes.size >= TOTP_REPLAY_MAX_ENTRIES) {
    const oldest = usedTotpCodes.keys().next().value;
    if (oldest) usedTotpCodes.delete(oldest);
  }
  usedTotpCodes.set(key, now + TOTP_REPLAY_TTL_MS);
  return true;
}

export function verifyTotpCode(token: string, secret: string): boolean {
  if (isDecryptionErrorValue(secret)) return false;
  const code = token.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  try {
    // 允许前后各 1 个 30 秒时间片，避免手机时间略有偏差或刚好跨过时间片边界时被误判
    const valid = verifySync({ secret, token: code, guardrails: TOTP_GUARDRAILS, epochTolerance: 30 }).valid;
    if (!valid) return false;
    // v2.2.37：同一动态口令在 95 秒重放窗口内仅允许成功使用一次
    return consumeTotpReplaySlot(secret, code);
  } catch {
    return false;
  }
}

export async function requireSuperAdmin(): Promise<
  { user: SessionUser; error: null } | { user: null; error: NextResponse }
> {
  const auth = await requireAuth();
  if (auth.error) return auth;
  if (!auth.user.isSuperAdmin) {
    return {
      user: null,
      error: noStoreJson({ error: '仅独立平台超级管理员可执行此操作' }, { status: 403 }),
    };
  }
  return auth;
}

export async function requireElevatedAdmin(): Promise<
  { user: SessionUser; error: null } | { user: null; error: NextResponse }
> {
  const auth = await requireAdmin();
  if (auth.error) return auth;
  const ok = await verifyElevatedAccess(auth.user);
  if (!ok) {
    return {
      user: null,
      error: noStoreJson(
        { error: '请先验证管理员密码（及 2FA 动态口令）后再查看或操作', requireReauth: true },
        { status: 403 }
      ),
    };
  }
  return auth;
}

export async function requireSystemInitAccess(): Promise<
  { user: SessionUser; error: null } | { user: null; error: NextResponse }
> {
  const auth = await requireAdmin();
  if (auth.error) return auth;
  if (auth.user.isSuperAdmin) {
    return {
      user: null,
      error: noStoreJson({ error: '平台超级管理员不能操作业务账套初始化与备份' }, { status: 403 }),
    };
  }
  if (!(await verifySystemInitAccess(auth.user))) {
    return {
      user: null,
      error: noStoreJson(
        { error: '系统初始化授权已失效，请重新验证管理员身份', requireReauth: true },
        { status: 403 },
      ),
    };
  }
  return auth;
}
