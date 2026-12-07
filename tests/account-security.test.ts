import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '../src/lib/password-policy';

const passwordRoute = readFileSync('src/app/api/auth/password/route.ts', 'utf8');
const totpRoute = readFileSync('src/app/api/auth/2fa/route.ts', 'utf8');
const reauthRoute = readFileSync('src/app/api/auth/reauth/route.ts', 'utf8');
const settingsView = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
const mobileSettings = readFileSync('mobile/app/src/pages/Mine.tsx', 'utf8');
const usersRoute = readFileSync('src/app/api/users/route.ts', 'utf8');
const rolePermissionsManager = readFileSync('src/components/modules/RolePermissionsManager.tsx', 'utf8');
const employeeSecurityManager = readFileSync('src/components/modules/EmployeeAccountSecurityManager.tsx', 'utf8');

test('个人密码修改沿用 8–64 位、至少字母加数字的密码规则', () => {
  assert.equal(isValidAccountPassword('abc12345'), true);
  assert.equal(isValidAccountPassword('abcdefgh'), false);
  assert.equal(isValidAccountPassword('12345678'), false);
  assert.equal(isValidAccountPassword('a1'.repeat(33)), false);
  assert.match(USER_PASSWORD_POLICY_ERROR, /8–64/);
});

test('任一已登录账套用户可修改本人密码，旧密码核验后撤销所有设备会话', () => {
  assert.match(passwordRoute, /requireAuth\(\)/);
  assert.doesNotMatch(passwordRoute, /requireAdmin\(/);
  assert.match(passwordRoute, /bcrypt\.compare\(parsed\.data\.currentPassword, dbUser\.passwordHash\)/);
  assert.match(passwordRoute, /isValidAccountPassword/);
  assert.match(passwordRoute, /confirmPassword/);
  assert.match(passwordRoute, /sessionVersion: \{ increment: 1 \}/);
  assert.match(passwordRoute, /deviceSession\.updateMany[\s\S]*revokedAt: new Date\(\)/);
  assert.match(passwordRoute, /PASSWORD_CHANGE/);
  assert.match(passwordRoute, /clearSessionCookie\(response\)/);
});

test('账套任一用户可管理自己的 TOTP，操作需当前密码；关闭后撤销会话', () => {
  assert.match(totpRoute, /requireAuth\(\)/);
  assert.doesNotMatch(totpRoute, /requireAdmin\(/);
  assert.match(totpRoute, /password: z\.string\(\)/);
  assert.match(totpRoute, /bcrypt\.compare\(parsed\.data\.password, dbUser\.passwordHash\)/);
  assert.match(totpRoute, /verifyTotpCode\(code, secret\)/);
  assert.match(totpRoute, /verifyTotpCode\(code, dbUser\.totpSecret\)/);
  assert.match(totpRoute, /sessionVersion: \{ increment: 1 \}/);
  assert.match(totpRoute, /deviceSession\.updateMany[\s\S]*revokedAt: new Date\(\)/);
  assert.match(totpRoute, /clearSessionCookie\(response\)/);
});

test('所有账套角色可管理个人安全；管理员进入账号与安全时二次验证并与员工权限页共享', () => {
  assert.match(settingsView, /\['security', '账号与安全'\]/);
  assert.match(settingsView, /sub === 'security'/);
  assert.match(settingsView, /修改登录密码/);
  assert.match(settingsView, /TOTP 双重验证（2FA）/);
  assert.match(settingsView, /fetch\('\/api\/auth\/reauth'/);
  assert.match(settingsView, /sub !== 'users' && sub !== 'security'/);
  assert.match(settingsView, /reauthCheckedSub === 'security' && reauthElevated/);
  assert.match(settingsView, /15 分钟内进入「员工与角色权限」免重复验证/);
  assert.match(settingsView, /EmployeeAccountSecurityManager/);
  assert.match(settingsView, /\['users', '员工与角色权限'\]/);
  assert.match(reauthRoute, /const auth = await requireAdmin\(\)/);
  assert.doesNotMatch(settingsView, /管理员 TOTP 双重验证（2FA）/);
  assert.match(mobileSettings, /电脑版「设置 → 账号与安全」/);
});

test('员工密码重设和停用仅可作用于当前账套 STAFF，且不会回传密码哈希', () => {
  assert.match(usersRoute, /const auth = await requireElevatedAdmin\(\)/);
  assert.match(usersRoute, /enterTenantSchema\(auth\.user\.tenantSchema \|\| 'public'\)/);
  assert.match(usersRoute, /targetUser\.role === 'ADMIN'/);
  assert.match(usersRoute, /newPassword && \(id === auth\.user\.userId \|\| targetUser\.role !== 'STAFF' \|\| resultingRole !== 'STAFF'\)/);
  assert.match(usersRoute, /isActive !== undefined && id !== auth\.user\.userId && \(targetUser\.role !== 'STAFF' \|\| resultingRole !== 'STAFF'\)/);
  assert.match(usersRoute, /target\.role !== 'STAFF'/);
  assert.match(usersRoute, /deviceSession\.updateMany[\s\S]*revokedAt: new Date\(\)/);
  assert.match(usersRoute, /publicPrisma\.loginAttempt\.deleteMany/);
  assert.doesNotMatch(usersRoute, /select:\s*\{[^}]*passwordHash/);
  assert.match(employeeSecurityManager, /items\.filter\(\(item\) => item\.role === 'STAFF'\)/);
  assert.match(employeeSecurityManager, /body: JSON\.stringify\(\{ id: user\.id, isActive: !user\.isActive \}\)/);
  assert.match(employeeSecurityManager, /body: JSON\.stringify\(\{ id: target\.id, newPassword \}\)/);
  assert.match(rolePermissionsManager, /u\.role === 'STAFF'/);
});
