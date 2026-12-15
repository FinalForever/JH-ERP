import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  loadSavedTenantLogin,
  saveTenantLogin,
  SAVED_TENANT_LOGIN_KEY,
  type LoginCredentialStorage,
} from '../src/lib/login-credentials';

const source = (path: string) => readFileSync(path, 'utf8');
const loginPage = source('src/app/login/page.tsx');
const loginRoute = source('src/app/api/auth/login/route.ts');
const setupRoute = source('src/app/api/superadmin/setup/route.ts');
const reauthRoute = source('src/app/api/auth/reauth/route.ts');
const auth = source('src/lib/auth.ts');
const sessionGuard = source('src/lib/use-session-guard.ts');
const superAdminWorkspace = source('src/components/SuperAdminWorkspace.tsx');
const erpWorkspace = source('src/components/ErpWorkspace.tsx');

class MemoryStorage implements LoginCredentialStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

test('tenant credential storage round-trips only the explicitly saved login and supports removal', () => {
  const storage = new MemoryStorage();
  const credentials = { account: 'store01', username: 'owner', password: 'example-password' };

  assert.equal(loadSavedTenantLogin(storage), null);
  saveTenantLogin(storage, credentials);
  assert.deepEqual(loadSavedTenantLogin(storage), credentials);
  assert.equal(storage.getItem(SAVED_TENANT_LOGIN_KEY)?.includes('example-password'), true);
  saveTenantLogin(storage, null);
  assert.equal(storage.getItem(SAVED_TENANT_LOGIN_KEY), null);
  assert.equal(loadSavedTenantLogin(storage), null);
});

test('only tenant login exposes remember credentials, saves after authentication, and removes them when unchecked', () => {
  assert.match(loginPage, /记住主账号、员工账号和密码/);
  assert.match(loginPage, /密码保存在此浏览器；请勿在公用设备勾选/);
  assert.match(loginPage, /if \(!checked\)[\s\S]*?saveTenantLogin\(localStorage, null\)/);
  assert.match(loginPage, /const savedLogin = loadSavedTenantLogin\(localStorage\)/);

  const tenantHandler = loginPage.match(/async function handleLogin\(e: React\.FormEvent\) \{([\s\S]*?)\n  \}/)?.[1] || '';
  assert.ok(tenantHandler.indexOf('if (!res.ok)') >= 0);
  assert.ok(tenantHandler.indexOf('if (data.requireTotp)') >= 0);
  assert.ok(tenantHandler.indexOf('saveTenantLogin') > tenantHandler.indexOf('if (!res.ok)'));
  assert.ok(tenantHandler.indexOf('saveTenantLogin') > tenantHandler.indexOf('if (data.requireTotp)'));

  const superAdminForm = loginPage.match(/<form onSubmit=\{handleSuperAdminLogin\}([\s\S]*?)<\/form>/)?.[1] || '';
  assert.ok(superAdminForm.length > 0);
  assert.doesNotMatch(superAdminForm, /记住|saveTenantLogin|loadSavedTenantLogin/);
});

test('superadmin login and first-time setup issue session-only cookies and never pre-issue elevation', () => {
  const platformBranch = loginRoute.match(/if \(loginType === 'superadmin'\) \{([\s\S]*?)\/\/ ==================== 分支 B/)?.[1] || '';
  const tenantBranch = loginRoute.match(/\/\/ ==================== 分支 B[\s\S]*$/)?.[0] || '';
  assert.match(platformBranch, /setSessionCookie\(res, token, \{ sessionOnly: true \}\)/);
  assert.match(tenantBranch, /setSessionCookie\(res, token\)/);
  assert.doesNotMatch(tenantBranch, /sessionOnly/);
  assert.match(setupRoute, /setSessionCookie\(res, token, \{ sessionOnly: true \}\)/);

  // F3：登录与初始化不得下发提权令牌；提权只由重认证接口在验证密码（+ TOTP）后签发
  assert.doesNotMatch(platformBranch, /signElevatedToken|setElevatedCookie|mobileElevatedToken/);
  assert.doesNotMatch(loginRoute, /signElevatedToken|setElevatedCookie|mobileElevatedToken/);
  assert.doesNotMatch(setupRoute, /signElevatedToken|setElevatedCookie/);
  assert.match(reauthRoute, /const token = await signElevatedToken\(/);
  assert.match(reauthRoute, /if \(!totpCode\) \{/);
  assert.match(reauthRoute, /setElevatedCookie\(res, token, \{ maxAge: ttlSeconds \}\)/);

  assert.match(auth, /options\.sessionOnly \? \{\} : \{ maxAge: 60 \* 60 \* 12 \}/);
  assert.match(auth, /options\.sessionOnly \? \{\} : \{ maxAge: options\.maxAge \?\? 60 \* 15 \}/);
  assert.match(auth, /platformAdminSession\.updateMany\([\s\S]*?id: session\.sessionId[\s\S]*?revokedAt: now/);
});

test('superadmin page departure revokes the server session and BFCache cannot restore its console', () => {
  assert.match(superAdminWorkspace, /useSessionGuard\(\{ logoutOnPageHide: true \}\)/);
  assert.match(erpWorkspace, /useSessionGuard\(\)/);
  assert.match(sessionGuard, /fetch\('\/api\/auth\/logout'[\s\S]*?method: 'POST'[\s\S]*?keepalive: true/);
  assert.match(sessionGuard, /window\.addEventListener\('pagehide', onPageHide\)/);
  assert.match(sessionGuard, /if \(logoutOnPageHide\) \{\s*navigateWithFullReload\('\/login'\)/);
  assert.match(sessionGuard, /void verify\(\)/);
  assert.match(auth, /sessionRecord\.revokedAt[\s\S]*?sessionRecord\.expiresAt <= new Date\(\)/);
});
