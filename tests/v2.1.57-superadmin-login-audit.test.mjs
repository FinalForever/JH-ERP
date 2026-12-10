import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (file) => readFileSync(file, 'utf8');

test('v2.1.57 超管登录的成功/失败平台审计前显式绑定 public', () => {
  const login = source('src/app/api/auth/login/route.ts');
  const branchStart = login.indexOf("if (loginType === 'superadmin') {");
  const branchEnd = login.indexOf('// ==================== 分支 B：业务主账号三行登录 ====================', branchStart);
  assert.ok(branchStart >= 0 && branchEnd > branchStart, 'platform login branch must exist');
  const branch = login.slice(branchStart, branchEnd);
  const bindIndex = branch.indexOf("enterTenantSchema('public')");
  const bootstrapIndex = branch.indexOf('await ensurePlatformBootstrap()');
  const auditWrites = [...branch.matchAll(/await writeAuditLog\(/g)].map((match) => match.index);

  assert.ok(bindIndex >= 0, 'platform login must explicitly select public');
  assert.ok(bindIndex < bootstrapIndex, 'public context must be entered before platform work');
  assert.equal(auditWrites.length, 2, 'both failed-credential and successful-login audits must remain');
  assert.ok(auditWrites.every((index) => bindIndex < index), 'every platform login audit must run after explicit public binding');

  const audit = source('src/lib/audit.ts');
  const prisma = source('src/lib/prisma.ts');
  assert.match(audit, /const client = tx \?\? prisma;/, 'audit writes continue through the tenant-aware Prisma proxy');
  assert.match(prisma, /if \(schemaName === undefined\) \{\s*throw new Error\('JH-ERP: 缺少显式账套上下文，拒绝默认路由到 public'\);/, 'missing context must still be rejected, never implicitly routed to public');
});

test('v2.1.57 登录审计 E2E 按未加密 entity ID 计数并覆盖失败登录', () => {
  const e2e = source('scripts/e2e/e2e-superadmin.mjs');

  assert.match(e2e, /select id from platform_admins where username=\$1/, 'platform admin ID must be resolved before login');
  assert.match(e2e, /entity_id=\$3/, 'audit counts must not filter the AES-GCM-encrypted AuditLog.username');
  assert.match(e2e, /loginAuditCount\('SUPERADMIN_LOGIN'\)/, 'successful platform login audit must be asserted');
  assert.match(e2e, /loginAuditCount\('SUPERADMIN_LOGIN_FAILED'\)/, 'failed platform login audit must be asserted');
  assert.match(e2e, /超管密码失败后 public 审计记录恰好新增一条/);
});
