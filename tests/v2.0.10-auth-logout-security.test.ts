import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path: string) => readFileSync(path, 'utf8');
const auth = source('src/lib/auth.ts');
const logout = source('src/app/api/auth/logout/route.ts');
const rootPage = source('src/app/page.tsx');
const proxy = source('src/proxy.ts');
const serviceWorker = source('public/sw.js');

test('platform administrators receive an individual server-side session without revoking other devices', () => {
  const schema = source('prisma/schema.prisma');
  const login = source('src/app/api/auth/login/route.ts');
  const setup = source('src/app/api/superadmin/setup/route.ts');

  assert.match(schema, /model PlatformAdminSession[\s\S]*?revokedAt\s+DateTime\?/);
  assert.match(schema, /sessions\s+PlatformAdminSession\[\]/);
  assert.match(auth, /randomUUID\(\)/);
  assert.match(auth, /platformAdminSession\.create\(/);
  assert.match(login, /const sessionId = await createPlatformAdminSession\(sa\.id\)/);
  assert.match(login, /sessionId,/);
  assert.match(setup, /createPlatformAdminSession\(created\.id\)/);
  assert.match(auth, /platformAdminSession\.updateMany\([\s\S]*?id: session\.sessionId[\s\S]*?platformAdminId: session\.userId/);
  assert.match(auth, /legacyPlatformAdminSessionId\(token\)/);
  assert.match(auth, /sessionRecord\.revokedAt[\s\S]*?sessionRecord\.expiresAt <= new Date\(\)/);
  assert.doesNotMatch(auth, /platformAdmin\.update\([\s\S]{0,200}sessionVersion:\s*\{\s*increment/);
});

test('logout revokes the current tenant device session or only the current platform admin session', () => {
  assert.match(logout, /revokePlatformAdminSession\(user, token\)/);
  assert.match(logout, /deviceSession\.updateMany\([\s\S]*?id: user\.deviceSessionId[\s\S]*?revokedAt: new Date\(\)/);
  assert.match(logout, /responseWithClearedCookies/);
  assert.match(logout, /await clearSessionCookie\(response\)/);
  assert.match(logout, /getPrismaForSchema\(user\.tenantSchema \|\| 'public'\)\.auditLog\.create/);
  assert.match(logout, /userId: user\.isSuperAdmin \? null : user\.userId/);
  assert.match(logout, /Cache-Control': 'no-store'/);
  assert.match(logout, /审计存储故障不能阻止/);
});

test('logout clients do not navigate to login unless the server confirms success', () => {
  for (const file of ['src/components/SuperAdminWorkspace.tsx', 'src/components/ErpWorkspace.tsx']) {
    const component = source(file);
    const handler = component.match(/async function handleLogout\(\) \{([\s\S]*?)\n  \}/)?.[1] || '';
    assert.match(handler, /fetch\('\/api\/auth\/logout'.*cache: 'no-store'/, file);
    assert.match(handler, /if \(!res\.ok\)/, file);
    assert.ok(handler.indexOf('if (!res.ok)') < handler.indexOf("navigateWithFullReload('/login')"), file);
    assert.match(handler, /appAlert\(/, file);
  }
});

test('both workspaces recheck auth on mount and BFCache restore; protected documents are non-cacheable', () => {
  for (const file of ['src/components/SuperAdminWorkspace.tsx', 'src/components/ErpWorkspace.tsx']) {
    assert.match(source(file), /useSessionGuard\(/, file);
  }
  const guard = source('src/lib/use-session-guard.ts');
  assert.match(guard, /fetch\('\/api\/auth\/me', \{ cache: 'no-store' \}\)/);
  assert.match(guard, /response\.status === 401 \|\| response\.status === 403/);
  assert.match(guard, /event\.persisted/);
  assert.match(proxy, /private, no-store, max-age=0, must-revalidate/);
  assert.match(rootPage, /const session = await getCurrentUser\(\);[\s\S]*?if \(!session\)[\s\S]*?redirect\('\/login'\)/);
  assert.match(serviceWorker, /req\.mode === 'navigate'/);
});
