import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { isDecryptionErrorValue } from './crypto-field';

export const SYSTEM_INIT_COOKIE_NAME = 'erp_system_init';
export const SYSTEM_INIT_COOKIE_PATH = '/api/settings';
export const SYSTEM_INIT_ACCESS_SCOPE = 'system-init';
export const SYSTEM_INIT_ACCESS_TTL = '60s';
const VALID_TENANT_SCHEMA = /^(public|jh_t_[a-z0-9_]{3,40})$/;

export function buildSystemInitAccessAuditSummary(hasTotp: boolean): string {
  return `管理员通过密码${hasTotp ? '与 2FA ' : ''}验证，解锁系统初始化与全量备份区（闲置 1 分钟后需重新验证，活跃操作期间自动续期）`;
}

export interface SystemInitPrincipal {
  userId: string;
  tenantSchema: string;
  role: string;
  isSuperAdmin?: boolean;
  sessionVersion?: number;
  deviceSessionId?: string;
  sessionId?: string;
}

export interface SystemInitCredentialUser {
  passwordHash: string;
  isActive: boolean;
  totpEnabled: boolean;
  totpSecret: string | null;
}

export type SystemInitCredentialResult =
  | 'ok'
  | 'inactive'
  | 'password_required'
  | 'invalid_password'
  | 'invalid_totp';

export async function validateSystemInitCredentials(
  user: SystemInitCredentialUser | null,
  password: string,
  totpCode: string,
  comparePassword: (password: string, passwordHash: string) => Promise<boolean>,
  verifyTotp: (code: string, secret: string) => boolean,
): Promise<SystemInitCredentialResult> {
  if (!user || !user.isActive) return 'inactive';
  if (!password) return 'password_required';
  if (!(await comparePassword(password, user.passwordHash))) return 'invalid_password';
  if (user.totpEnabled && (!user.totpSecret || isDecryptionErrorValue(user.totpSecret) || !verifyTotp(totpCode, user.totpSecret))) {
    return 'invalid_totp';
  }
  return 'ok';
}

export async function signSystemInitAccessToken(
  principal: SystemInitPrincipal,
  secret: Uint8Array,
): Promise<string> {
  if (typeof principal.tenantSchema !== 'string' || !VALID_TENANT_SCHEMA.test(principal.tenantSchema)) {
    throw new Error('JH-ERP: 系统初始化授权缺少合法账套上下文');
  }
  return new SignJWT({
    userId: principal.userId,
    tenantSchema: principal.tenantSchema,
    sessionVersion: principal.sessionVersion ?? 0,
    ...(principal.deviceSessionId ? { deviceSessionId: principal.deviceSessionId } : {}),
    ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
    scope: SYSTEM_INIT_ACCESS_SCOPE,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(SYSTEM_INIT_ACCESS_TTL)
    .sign(secret);
}

export function isSystemInitGrantPayloadValid(payload: JWTPayload, principal: SystemInitPrincipal): boolean {
  return (
    typeof principal.tenantSchema === 'string' &&
    VALID_TENANT_SCHEMA.test(principal.tenantSchema) &&
    typeof payload.tenantSchema === 'string' &&
    VALID_TENANT_SCHEMA.test(payload.tenantSchema) &&
    typeof payload.exp === 'number' &&
    principal.role === 'ADMIN' &&
    principal.isSuperAdmin !== true &&
    payload.scope === SYSTEM_INIT_ACCESS_SCOPE &&
    payload.userId === principal.userId &&
    payload.tenantSchema === principal.tenantSchema &&
    payload.sessionVersion === (principal.sessionVersion ?? 0) &&
    (!principal.deviceSessionId || payload.deviceSessionId === principal.deviceSessionId) &&
    (!principal.sessionId || payload.sessionId === principal.sessionId)
  );
}

export async function verifySystemInitAccessToken(
  token: string,
  principal: SystemInitPrincipal,
  secret: Uint8Array,
): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    return isSystemInitGrantPayloadValid(payload, principal);
  } catch {
    return false;
  }
}
