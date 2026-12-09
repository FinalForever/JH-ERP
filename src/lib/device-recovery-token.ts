import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';

export const DEVICE_RECOVERY_SCOPE = 'tenant-device-limit-recovery';
export const DEVICE_RECOVERY_TTL_SECONDS = 5 * 60;
export type RecoveryDeviceType = 'PC' | 'MOBILE';

export interface DeviceRecoveryTokenInput {
  userId: string;
  tenantId: string;
  tenantSchema: string;
  sessionVersion: number;
  deviceType: RecoveryDeviceType;
  limit: number;
  current: number;
}

export interface DeviceRecoveryTokenClaims extends DeviceRecoveryTokenInput {
  jti: string;
  exp: number;
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

export async function signDeviceRecoveryToken(
  input: DeviceRecoveryTokenInput,
  secret: Uint8Array,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    scope: DEVICE_RECOVERY_SCOPE,
    userId: input.userId,
    tenantId: input.tenantId,
    tenantSchema: input.tenantSchema,
    sessionVersion: input.sessionVersion,
    deviceType: input.deviceType,
    limit: input.limit,
    current: input.current,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(now)
    .setExpirationTime(now + DEVICE_RECOVERY_TTL_SECONDS)
    .setJti(randomUUID())
    .sign(secret);
}

function claimsFromPayload(payload: JWTPayload): DeviceRecoveryTokenClaims | null {
  if (
    payload.scope !== DEVICE_RECOVERY_SCOPE
    || !isNonEmptyString(payload.jti, 80)
    || !isNonEmptyString(payload.userId, 100)
    || !isNonEmptyString(payload.tenantId, 100)
    || !isNonEmptyString(payload.tenantSchema, 60)
    || !Number.isSafeInteger(payload.sessionVersion)
    || Number(payload.sessionVersion) < 0
    || (payload.deviceType !== 'PC' && payload.deviceType !== 'MOBILE')
    || !Number.isInteger(payload.limit)
    || Number(payload.limit) < 1
    || Number(payload.limit) > 100
    || !Number.isSafeInteger(payload.current)
    || Number(payload.current) < Number(payload.limit)
    || Number(payload.current) > 1_000_000
    || typeof payload.exp !== 'number'
  ) {
    return null;
  }

  return {
    jti: payload.jti,
    userId: payload.userId,
    tenantId: payload.tenantId,
    tenantSchema: payload.tenantSchema,
    sessionVersion: Number(payload.sessionVersion),
    deviceType: payload.deviceType,
    limit: Number(payload.limit),
    current: Number(payload.current),
    exp: payload.exp,
  };
}

export async function verifyDeviceRecoveryToken(
  token: string,
  secret: Uint8Array,
): Promise<DeviceRecoveryTokenClaims | null> {
  if (!token || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    return claimsFromPayload(payload);
  } catch {
    return null;
  }
}
