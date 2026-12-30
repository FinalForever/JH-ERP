import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '../src/lib/password-policy';
import { SETTINGS_FIELD_NAMES, validateSettingsPatch } from '../src/lib/settings-validation';

const passwordRoute = readFileSync('src/app/api/auth/password/route.ts', 'utf8');
const totpRoute = readFileSync('src/app/api/auth/2fa/route.ts', 'utf8');
const reauthRoute = readFileSync('src/app/api/auth/reauth/route.ts', 'utf8');
const reauthActivityRoute = readFileSync('src/app/api/auth/reauth/activity/route.ts', 'utf8');
const settingsView = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
const systemSettingsSchema = readFileSync('prisma/schema.prisma', 'utf8');
const settingsRoute = readFileSync('src/app/api/settings/route.ts', 'utf8');
const customersView = readFileSync('src/components/modules/CustomersView.tsx', 'utf8');
const customerDetailRoute = readFileSync('src/app/api/customers/[id]/route.ts', 'utf8');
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
  assert.match(passwordRoute, /verifyPassword\(parsed\.data\.currentPassword, dbUser\.passwordHash\)/);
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
  assert.match(totpRoute, /verifyPassword\(parsed\.data\.password, dbUser\.passwordHash\)/);
  assert.match(totpRoute, /verifyTotpCode\(code, secret\)/);
  assert.match(totpRoute, /verifyTotpCode\(code, dbUser\.totpSecret\)/);
  assert.match(totpRoute, /sessionVersion: \{ increment: 1 \}/);
  assert.match(totpRoute, /deviceSession\.updateMany[\s\S]*revokedAt: new Date\(\)/);
  assert.match(totpRoute, /clearSessionCookie\(response\)/);
});

test('管理员从账号与安全内切换员工权限并共享验证；60 秒无活动后锁定并服务端失效', () => {
  assert.match(settingsView, /key: 'security', label: '账号与安全'/);
  assert.match(settingsView, /sub === 'security'/);
  assert.match(settingsView, /修改登录密码/);
  assert.match(settingsView, /TOTP 双重验证（2FA）/);
  assert.match(settingsView, /fetch\('\/api\/auth\/reauth'/);
  assert.match(settingsView, /const inAccountSecurity = sub === 'security'/);
  assert.match(settingsView, /\[isAdmin, inAccountSecurity\]/);
  assert.match(settingsView, /reauthCheckedSub === 'security' && reauthElevated/);
  assert.match(settingsView, /SECURITY_IDLE_TIMEOUT_MS = 60_000/);
  assert.match(settingsView, /1 分钟无操作/);
  assert.match(settingsView, /fetch\('\/api\/auth\/reauth\/activity'/);
  assert.match(settingsView, /fetch\('\/api\/auth\/reauth', \{ method: 'DELETE' \}\)/);
  assert.match(settingsView, /EmployeeAccountSecurityManager/);
  assert.match(settingsView, /role="tab"[\s\S]*员工与角色权限/);
  assert.match(settingsView, /securityView === 'employees'[\s\S]*RolePermissionsManager[\s\S]*EmployeeAccountSecurityManager/);
  assert.doesNotMatch(settingsView, /key: 'users'|sub === 'users'/);
  assert.match(settingsView, /reauthChecking \|\| reauthCheckedSub !== 'security'/);
  assert.match(reauthRoute, /const auth = await requireAdmin\(\)/);
  assert.match(reauthRoute, /ELEVATED_REAUTH_TTL_SECONDS/);
  assert.match(reauthRoute, /MOBILE_ELEVATED_REAUTH_TTL_SECONDS/);
  assert.match(reauthRoute, /ttlSeconds = mobile \? MOBILE_ELEVATED_REAUTH_TTL_SECONDS : ELEVATED_REAUTH_TTL_SECONDS/);
  assert.match(reauthRoute, /export async function DELETE\(\)/);
  assert.match(reauthActivityRoute, /verifyElevatedAccess\(auth\.user\)/);
  assert.match(reauthActivityRoute, /ELEVATED_REAUTH_TTL_SECONDS/);
  assert.match(reauthActivityRoute, /isTrustedMobileRequest\(request\.headers\)/);
  assert.doesNotMatch(settingsView, /管理员 TOTP 双重验证（2FA）/);
  assert.match(mobileSettings, /电脑版「设置 → 账号与安全」/);
});

test('客户详情默认隐藏未结销售单，设置可显式开启且详情不再载入客户专属商品价', () => {
  assert.match(systemSettingsSchema, /showUnpaidSalesOrders\s+Boolean\s+@default\(false\)/);
  assert.match(settingsView, /checked=\{form\.showUnpaidSalesOrders \?\? false\}/);
  assert.match(settingsRoute, /validateSettingsPatch\(body\)/);
  assert.match(customersView, /settings\?\.showUnpaidSalesOrders === true/);
  assert.match(customerDetailRoute, /showUnpaidSalesOrders/);
  assert.match(customerDetailRoute, /settings\?\.showUnpaidSalesOrders === true && canSeeUnpaidOrders\s*\?\s*await prisma\.salesOrder\.findMany/);
  assert.match(customersView, /api\/finance\/unpaid-orders\?kind=RECEIPT/);
  assert.doesNotMatch(customerDetailRoute, /customerPrices/);
});

test('系统设置 34 个字段均有可执行 schema，且 schema 同时构成唯一 allowlist', () => {
  const patch = {
    orgAccount: 'org_test', orgEmail: '', shopName: '测试店铺', shopAddress: '', shopPhone: '',
    shopLogoUrl: '', shopStampUrl: '', defaultUnit: '件', barcodePrefix: '',
    enableMultiUnit: false, enableMultiSpec: false, defaultLowStockAlert: false, productFieldConfig: null,
    defaultCustomerName: '', defaultWholesaleCustomerName: '', showUnpaidSalesOrders: false,
    enableCreditLimitWarn: false, defaultPaymentTerms: '', priceRefMode: 'LATEST',
    autoFillCustomerPrice: false, allowNegativeStock: false, enableLineDiscount: false,
    warnBelowPurchasePrice: false, mergeSameProductOnScan: false, defaultFullPayment: false,
    showProfitOnSalesOrder: false, salesPriceHintFields: [], enableMultiSpecBatch: false,
    roundingRule: 'NONE', autoCreateProduct: false, priceIncludesTax: false, showPurchasePriceInQuickPrice: true, priceDecimals: 2, qtyDecimals: 2,
  };
  assert.equal(SETTINGS_FIELD_NAMES.length, 34);
  assert.deepEqual([...SETTINGS_FIELD_NAMES].sort(), Object.keys(patch).sort());
  const valid = validateSettingsPatch(patch);
  assert.equal(valid.success, true);
  if (valid.success) assert.deepEqual(Object.keys(valid.data).sort(), Object.keys(patch).sort());
  assert.equal(validateSettingsPatch({ ...patch, showUnpaidSalesOrders: 'false' }).success, false);
  assert.equal(validateSettingsPatch({ ...patch, priceDecimals: 1.5 }).success, false);
  assert.equal(validateSettingsPatch({ unexpectedSetting: true }).success, false);
});

test('员工密码重设和停用仅可作用于当前账套 STAFF，且不会回传密码哈希', () => {
  assert.match(usersRoute, /const auth = await requireElevatedAdmin\(\)/);
  assert.match(usersRoute, /enterTenantSchema\(auth\.user\.tenantSchema\)/);
  assert.match(usersRoute, /targetUser\.role === 'ADMIN'/);
  assert.match(usersRoute, /newPassword && \(id === auth\.user\.userId \|\| targetUser\.role !== 'STAFF' \|\| resultingRole !== 'STAFF'\)/);
  assert.match(usersRoute, /hasOwnProperty\.call\(body, 'password'\)[\s\S]*status: 400/);
  assert.match(usersRoute, /请使用 newPassword/);
  assert.match(usersRoute, /isActive !== undefined && id !== auth\.user\.userId && \(targetUser\.role !== 'STAFF' \|\| resultingRole !== 'STAFF'\)/);
  // v2.1.91：删除路径在事务内 FOR UPDATE 后以 `row.role` 判定（同一语义）
  assert.match(usersRoute, /(?:target|row)\.role !== 'STAFF'/);
  assert.match(usersRoute, /deviceSession\.updateMany[\s\S]*revokedAt: new Date\(\)/);
  assert.match(usersRoute, /publicPrisma\.loginAttempt\.deleteMany/);
  assert.doesNotMatch(usersRoute, /select:\s*\{[^}]*passwordHash/);
  assert.match(employeeSecurityManager, /items\.filter\(\(item\) => item\.role === 'STAFF'\)/);
  assert.match(employeeSecurityManager, /body: JSON\.stringify\(\{ id: user\.id, isActive: !user\.isActive \}\)/);
  assert.match(employeeSecurityManager, /body: JSON\.stringify\(\{ id: target\.id, newPassword \}\)/);
  assert.match(rolePermissionsManager, /u\.role === 'STAFF'/);
});
