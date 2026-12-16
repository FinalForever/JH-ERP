import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import test from 'node:test';
import { DECRYPTION_ERROR_MARKER } from '../src/lib/crypto-field';
import {
  buildSystemInitAccessAuditSummary,
  signSystemInitAccessToken,
  validateSystemInitCredentials,
  verifySystemInitAccessToken,
} from '../src/lib/system-init-access';

const root = process.cwd();
const jwtSecret = new TextEncoder().encode('system-init-test-secret-at-least-32-bytes');

const activeUser = {
  passwordHash: 'stored-hash',
  isActive: true,
  totpEnabled: false,
  totpSecret: null as string | null,
};

const comparePassword = async (password: string, hash: string) => password === 'correct-password' && hash === 'stored-hash';
const verifyTotp = (code: string, secret: string) => code === '123456' && secret === 'totp-secret';

const adminPrincipal = {
  userId: 'admin-1',
  tenantSchema: 'jh_t_tenant_a',
  role: 'ADMIN',
  isSuperAdmin: false,
  sessionVersion: 7,
};

test('新系统初始化二次验证审计摘要准确描述闲置门禁和活动续期且不再写固定 15 分钟', () => {
  const withoutTotp = buildSystemInitAccessAuditSummary(false);
  const withTotp = buildSystemInitAccessAuditSummary(true);
  assert.match(withoutTotp, /闲置 1 分钟后需重新验证/);
  assert.match(withoutTotp, /活跃操作期间自动续期/);
  assert.doesNotMatch(withoutTotp, /15\s*分钟/);
  assert.match(withTotp, /与 2FA 验证/);
  assert.match(withTotp, /活跃操作期间自动续期/);
  assert.doesNotMatch(withTotp, /15\s*分钟/);
});

test('系统初始化入口验证拒绝非活动管理员、空密码和错误密码', async () => {
  assert.equal(
    await validateSystemInitCredentials({ ...activeUser, isActive: false }, 'correct-password', '', comparePassword, verifyTotp),
    'inactive',
  );
  assert.equal(await validateSystemInitCredentials(activeUser, '', '', comparePassword, verifyTotp), 'password_required');
  assert.equal(await validateSystemInitCredentials(activeUser, 'wrong-password', '', comparePassword, verifyTotp), 'invalid_password');
});

test('2FA 未启用时无需 TOTP；启用时必须有密钥并提供有效动态口令', async () => {
  assert.equal(await validateSystemInitCredentials(activeUser, 'correct-password', '', comparePassword, verifyTotp), 'ok');

  const enabled = { ...activeUser, totpEnabled: true, totpSecret: 'totp-secret' };
  assert.equal(await validateSystemInitCredentials(enabled, 'correct-password', '', comparePassword, verifyTotp), 'invalid_totp');
  assert.equal(await validateSystemInitCredentials(enabled, 'correct-password', '000000', comparePassword, verifyTotp), 'invalid_totp');
  assert.equal(await validateSystemInitCredentials(enabled, 'correct-password', '123456', comparePassword, verifyTotp), 'ok');
  assert.equal(
    await validateSystemInitCredentials({ ...enabled, totpSecret: null }, 'correct-password', '123456', comparePassword, verifyTotp),
    'invalid_totp',
  );
});

test('损坏的 TOTP 解密标记必须拒绝系统初始化授权，且不能传入 verifier', async () => {
  let verifierCalled = false;
  const guardedVerifier = () => {
    verifierCalled = true;
    return true;
  };
  assert.equal(
    await validateSystemInitCredentials(
      { ...activeUser, totpEnabled: true, totpSecret: DECRYPTION_ERROR_MARKER },
      'correct-password',
      '123456',
      comparePassword,
      guardedVerifier,
    ),
    'invalid_totp',
  );
  assert.equal(verifierCalled, false);
});

test('系统初始化授权仅对同一管理员、账套、管理员角色和会话版本有效', async () => {
  const token = await signSystemInitAccessToken(adminPrincipal, jwtSecret);
  assert.equal(await verifySystemInitAccessToken(token, adminPrincipal, jwtSecret), true);
  assert.equal(await verifySystemInitAccessToken(token, { ...adminPrincipal, userId: 'other-user' }, jwtSecret), false);
  assert.equal(await verifySystemInitAccessToken(token, { ...adminPrincipal, tenantSchema: 'jh_t_tenant_b' }, jwtSecret), false);
  assert.equal(await verifySystemInitAccessToken(token, { ...adminPrincipal, sessionVersion: 8 }, jwtSecret), false);
  assert.equal(await verifySystemInitAccessToken(token, { ...adminPrincipal, role: 'STAFF' }, jwtSecret), false);
  assert.equal(await verifySystemInitAccessToken(token, { ...adminPrincipal, isSuperAdmin: true }, jwtSecret), false);
  await assert.rejects(
    signSystemInitAccessToken({ ...adminPrincipal, tenantSchema: undefined as unknown as string }, jwtSecret),
    /缺少合法账套上下文/,
  );
});

test('系统初始化授权过期后不能继续访问', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiredToken = await new SignJWT({
    userId: adminPrincipal.userId,
    tenantSchema: adminPrincipal.tenantSchema,
    sessionVersion: adminPrincipal.sessionVersion,
    scope: 'system-init',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(nowSeconds - 120)
    .setExpirationTime(nowSeconds - 60)
    .sign(jwtSecret);

  assert.equal(await verifySystemInitAccessToken(expiredToken, adminPrincipal, jwtSecret), false);
});

test('全量导出、恢复与系统初始化 API 都强制要求服务端页面授权且不再接收重复凭据', () => {
  const exportRoute = readFileSync(join(root, 'src/app/api/settings/backup/route.ts'), 'utf8');
  const importRoute = readFileSync(join(root, 'src/app/api/settings/backup/import/route.ts'), 'utf8');
  const initRoute = readFileSync(join(root, 'src/app/api/settings/system-init/route.ts'), 'utf8');

  for (const route of [exportRoute, importRoute, initRoute]) {
    assert.match(route, /requireSystemInitAccess\(\)/);
    assert.doesNotMatch(route, /bcrypt\.compare|verifyPassword\(/);
  }
  assert.doesNotMatch(exportRoute, /req\.json\(|password/);
  assert.doesNotMatch(importRoute, /form\.get\('(password|totpCode)'\)/);
  assert.doesNotMatch(initRoute, /body\.password|passwordHash/);

  assert.match(importRoute, /validateFullBackupPayload\(parsed\)/);
  assert.match(importRoute, /backupMatchesCurrentTenant\(payload, currentSetting\)/);
  assert.match(importRoute, /await prisma\.\$transaction\(async \(tx\)/);
  assert.match(importRoute, /action: 'DATA_RESTORE'/);
  assert.match(initRoute, /await prisma\.\$transaction\(async \(tx\)/);
  assert.match(initRoute, /action: 'SYSTEM_RESET'/);
});

test('页面入口由管理员密码和按需 TOTP 解锁；页面不持久化凭据，恢复与初始化保留误触确认', () => {
  const accessRoute = readFileSync(join(root, 'src/app/api/settings/system-init/access/route.ts'), 'utf8');
  const authSource = readFileSync(join(root, 'src/lib/auth.ts'), 'utf8');
  const accessHelpers = readFileSync(join(root, 'src/lib/system-init-access.ts'), 'utf8');
  const view = readFileSync(join(root, 'src/components/modules/SettingsView.tsx'), 'utf8');
  const usersRoute = readFileSync(join(root, 'src/app/api/users/route.ts'), 'utf8');
  const rolesRoute = readFileSync(join(root, 'src/app/api/roles/route.ts'), 'utf8');
  const tenantUsersRoute = readFileSync(join(root, 'src/app/api/tenants/[id]/users/route.ts'), 'utf8');
  const logoutRoute = readFileSync(join(root, 'src/app/api/auth/logout/route.ts'), 'utf8');
  const activityRoute = readFileSync(join(root, 'src/app/api/settings/system-init/access/activity/route.ts'), 'utf8');
  const exportRoute = readFileSync(join(root, 'src/app/api/settings/backup/route.ts'), 'utf8');
  const importRoute = readFileSync(join(root, 'src/app/api/settings/backup/import/route.ts'), 'utf8');
  const initRoute = readFileSync(join(root, 'src/app/api/settings/system-init/route.ts'), 'utf8');

  assert.match(accessRoute, /summary: buildSystemInitAccessAuditSummary\(Boolean\(adminUser\?\.totpEnabled\)\)/);
  assert.match(accessRoute, /requireAdmin\(\)/);
  assert.match(accessRoute, /validateSystemInitCredentials\(/);
  assert.match(accessRoute, /signSystemInitToken\(auth\.user\)/);
  assert.match(accessRoute, /setSystemInitCookie\(response, token\)/);
  // v2.1.94：禁缓存头统一由 noStoreJson 携带
  assert.match(accessRoute, /import \{ noStoreJson, withNoStore \} from '@\/lib\/api-cache';/);
  assert.match(accessRoute, /const response = noStoreJson\(/);
  assert.match(accessHelpers, /payload\.sessionVersion === \(principal\.sessionVersion \?\? 0\)/);
  assert.match(accessHelpers, /payload\.scope === SYSTEM_INIT_ACCESS_SCOPE/);
  assert.match(accessHelpers, /setExpirationTime\(SYSTEM_INIT_ACCESS_TTL\)/);
  assert.match(accessHelpers, /SYSTEM_INIT_ACCESS_TTL = '60s'/);
  assert.match(accessHelpers, /typeof payload\.exp === 'number'/);
  assert.match(authSource, /SYSTEM_INIT_COOKIE_PATH,[\s\S]*maxAge: 60,/);
  assert.match(authSource, /renewSystemInitAccessCookie[\s\S]*requireAdmin\(\)/);
  assert.match(authSource, /SYSTEM_INIT_COOKIE_NAME, ''[\s\S]*maxAge: 0/);
  assert.match(authSource, /export async function requireSystemInitAccess[\s\S]*requireAdmin\(\)[\s\S]*verifySystemInitAccess/);
  assert.match(logoutRoute, /responseWithClearedCookies/);
  assert.match(logoutRoute, /clearSessionCookie\(response\)/);
  assert.match(tenantUsersRoute, /isActive: body\.isActive, sessionVersion: \{ increment: 1 \}/);
  assert.match(activityRoute, /requireSystemInitAccess\(\)/);
  assert.match(exportRoute, /renewSystemInitAccessCookie\(response, auth\.user\)/);
  assert.match(importRoute, /renewSystemInitAccessCookie\([\s\S]*auth\.user\)/);
  assert.match(initRoute, /renewSystemInitAccessCookie\([\s\S]*auth\.user\)/);

  assert.match(view, /fetch\('\/api\/settings\/system-init\/access', \{ cache: 'no-store' \}\)/);
  assert.match(view, /!initAuthorized/);
  assert.match(view, /handleSystemInitReauthSubmit/);
  assert.match(view, /totpCode: initReauthTotp\.trim\(\)/);
  assert.match(view, /setTimeout\(\(\) => \{[\s\S]*?\}, 60_000\)/);
  assert.match(view, /闲置 1 分钟后需重新验证/);
  assert.match(view, /initWorking \|\| backupWorking \|\| restoreWorking/);
  assert.match(view, /access\/activity/);
  assert.match(view, /pointermove/);
  assert.match(view, /now - lastInitActivityRenewedAt\.current < 1_000/);
  assert.doesNotMatch(view, /localStorage\.(setItem|getItem)\([^\n]*(?:initReauth|restoreTotp|initPassword)/);
  assert.doesNotMatch(view, /payload\.append\('(password|totpCode)'/);
  assert.match(view, /setShowRestoreConfirmModal\(true\)/);
  assert.match(view, /我已确认导入会覆盖当前账套/);
  assert.match(view, /setShowInitConfirmModal\(true\)/);
  assert.match(view, /我已确认：仅初始化当前主账号/);

  assert.match(usersRoute, /accessChanged[\s\S]*sessionVersion = \{ increment: 1 \}/);
  assert.match(rolesRoute, /accessChanged[\s\S]*sessionVersion: \{ increment: 1 \}/);
});

test('所有数据库 TOTP 消费路径都经由拒绝损坏密文标记的共享 verifier', () => {
  const authSource = readFileSync(join(root, 'src/lib/auth.ts'), 'utf8');
  const reauthRoute = readFileSync(join(root, 'src/app/api/auth/reauth/route.ts'), 'utf8');
  const userTwoFactorRoute = readFileSync(join(root, 'src/app/api/auth/2fa/route.ts'), 'utf8');
  const superAdminSecurityRoute = readFileSync(join(root, 'src/app/api/superadmin/security/route.ts'), 'utf8');

  assert.match(authSource, /if \(isDecryptionErrorValue\(secret\)\) return false/);
  assert.match(reauthRoute, /totpEnabled && \(!dbUser\.totpSecret \|\| isDecryptionErrorValue\(dbUser\.totpSecret\)\)/);
  for (const route of [reauthRoute, userTwoFactorRoute, superAdminSecurityRoute]) {
    assert.match(route, /verifyTotpCode\(/);
  }
});
