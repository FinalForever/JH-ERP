import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SignJWT, jwtVerify } from 'jose';
import test from 'node:test';
import {
  DEVICE_RECOVERY_SCOPE,
  DEVICE_RECOVERY_TTL_SECONDS,
  signDeviceRecoveryToken,
  verifyDeviceRecoveryToken,
} from '../src/lib/device-recovery-token';

const secret = new TextEncoder().encode('v2.1.38-unit-test-secret-that-is-long-enough');
const loginRoute = readFileSync('src/app/api/auth/login/route.ts', 'utf8');
const recoveryRoute = readFileSync('src/app/api/auth/device-recovery/route.ts', 'utf8');
const proxy = readFileSync('src/proxy.ts', 'utf8');
const rateLimit = readFileSync('src/lib/rate-limit-memory.ts', 'utf8');
const webLogin = readFileSync('src/app/login/page.tsx', 'utf8');
const mobileLogin = readFileSync('mobile/app/src/pages/Login.tsx', 'utf8');
const auth = readFileSync('src/lib/auth.ts', 'utf8');

const challengeInput = {
  userId: 'admin-user-id',
  tenantId: 'tenant-id',
  tenantSchema: 'jh_t_demo_a1b2c3',
  sessionVersion: 7,
  deviceType: 'PC' as const,
  limit: 5,
  current: 5,
};

test('device recovery token is short-lived, single-purpose, tenant-bound, and user-version-bound', async () => {
  const token = await signDeviceRecoveryToken(challengeInput, secret);
  const claims = await verifyDeviceRecoveryToken(token, secret);
  assert.ok(claims);
  assert.equal(claims.userId, challengeInput.userId);
  assert.equal(claims.tenantId, challengeInput.tenantId);
  assert.equal(claims.tenantSchema, challengeInput.tenantSchema);
  assert.equal(claims.sessionVersion, challengeInput.sessionVersion);
  assert.equal(claims.deviceType, challengeInput.deviceType);
  assert.equal(claims.limit, challengeInput.limit);
  assert.equal(claims.current, challengeInput.current);

  const { payload, protectedHeader } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
  assert.equal(protectedHeader.typ, 'JWT');
  assert.equal(payload.scope, DEVICE_RECOVERY_SCOPE);
  assert.equal((payload.exp || 0) - (payload.iat || 0), DEVICE_RECOVERY_TTL_SECONDS);
});

test('device recovery verification rejects wrong keys, modified tokens, and ordinary session JWTs', async () => {
  const token = await signDeviceRecoveryToken(challengeInput, secret);
  assert.equal(await verifyDeviceRecoveryToken(token, new TextEncoder().encode('different-secret-also-long-enough')), null);
  const signatureStart = token.lastIndexOf('.') + 1;
  const tamperedToken = `${token.slice(0, signatureStart)}${token[signatureStart] === 'a' ? 'b' : 'a'}${token.slice(signatureStart + 1)}`;
  assert.equal(await verifyDeviceRecoveryToken(tamperedToken, secret), null);

  const regularSession = await new SignJWT({
    userId: challengeInput.userId,
    tenantId: challengeInput.tenantId,
    tenantSchema: challengeInput.tenantSchema,
    role: 'ADMIN',
    sessionVersion: challengeInput.sessionVersion,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('12h').sign(secret);
  assert.equal(await verifyDeviceRecoveryToken(regularSession, secret), null);
});

test('device-limit recovery is offered only after the normal tenant credential and required TOTP checks', () => {
  const totpValidation = loginRoute.indexOf('if (!verifyTotpCode(totpCode, user.totpSecret!))');
  const recoverySigning = loginRoute.indexOf('signDeviceRecoveryToken({');
  assert.ok(totpValidation >= 0 && recoverySigning > totpValidation);
  assert.match(loginRoute, /user\.role === UserRole\.ADMIN\s*\?/);
  assert.match(loginRoute, /requiresAdminKick: Boolean\(deviceRecoveryToken\)/);
  assert.match(loginRoute, /recoveryExpiresInSeconds: 300/);
  assert.match(loginRoute, /await clearLoginFailures\(ip, lockKey\);[\s\S]*createTenantDeviceSession/);
});

test('recovery route rechecks tenant, active admin, session version, current limit, device type, and consumes a challenge atomically once', () => {
  assert.match(recoveryRoute, /verifyDeviceRecoveryToken\(token, getJwtSecret\(\)\)/);
  assert.match(recoveryRoute, /tenant\.schemaName !== claims\.tenantSchema/);
  assert.match(recoveryRoute, /user\.role !== UserRole\.ADMIN/);
  assert.match(recoveryRoute, /!user\.isActive/);
  assert.match(recoveryRoute, /user\.sessionVersion !== claims\.sessionVersion/);
  assert.match(recoveryRoute, /where: \{ deviceType: claims\.deviceType, revokedAt: null, expiresAt: \{ gt: now \} \}/);
  assert.match(recoveryRoute, /const deviceLockKey = `jh-erp:device-session-limit:/);
  assert.match(recoveryRoute, /if \(listing\.current < listing\.limit\)/);
  assert.match(recoveryRoute, /tx\.deviceSession\.count\([\s\S]*deviceType: claims\.deviceType[\s\S]*\)/);
  assert.match(recoveryRoute, /if \(current < limit\) return 'capacity-restored' as const/);
  assert.match(recoveryRoute, /const challengeLockKey = `jh-erp:device-recovery:/);
  assert.match(recoveryRoute, /DEVICE_RECOVERY_CHALLENGE_USED/);
  assert.match(recoveryRoute, /await tx\.deviceSession\.updateMany\([\s\S]*deviceType: claims\.deviceType[\s\S]*revokedAt: now/);
  assert.match(recoveryRoute, /writeAuditLog\([\s\S]*DEVICE_SESSION_REVOKE[\s\S]*, tx\)/);
});

test('recovery endpoint is public only for its self-contained capability and is rate-limited/no-store', () => {
  assert.match(proxy, /'\/api\/auth\/device-recovery'/);
  assert.match(rateLimit, /'\/api\/auth\/device-recovery'/);
  assert.match(recoveryRoute, /enforceAuthRateLimit\(getClientIp\(req\)\)/);
  // v2.1.94：统一走 noStoreJson（Cache-Control: private, no-store, max-age=0 来自 NO_STORE_HEADERS）
  assert.match(recoveryRoute, /import \{ noStoreJson \} from '@\/lib\/api-cache';/);
  assert.match(recoveryRoute, /return noStoreJson\(body, \{ status, headers: \{ Pragma: 'no-cache' \} \}\);/);
  assert.match(auth, /if \(!deviceSession \|\| deviceSession\.revokedAt \|\| deviceSession\.expiresAt <= now\) return null/);
});

test('Web and mobile login present scoped recovery lists and let the admin revoke a selected device', () => {
  for (const source of [webLogin, mobileLogin]) {
    assert.match(source, /\/api\/auth\/device-recovery/);
    assert.match(source, /action: 'list'/);
    assert.match(source, /action: 'revoke'/);
    assert.match(source, /requiresAdminKick/);
    assert.match(source, /踢下线/);
    assert.match(source, /当前账套/);
  }
  assert.match(mobileLogin, /setPendingBiometricLogin\(biometricCredential\)/);
});
