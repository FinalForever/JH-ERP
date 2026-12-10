import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { disconnectTenantPrisma, enterTenantSchema, getCurrentTenantSchema, prisma } from '../src/lib/prisma';

test('无请求账套上下文时 Prisma 代理 fail-closed，受保护业务路由显式绑定认证账套', async () => {
  assert.throws(() => getCurrentTenantSchema(), /缺少显式账套上下文/);
  assert.throws(() => (prisma as unknown as Record<string, unknown>).user, /缺少显式账套上下文/);

  const route = readFileSync('src/app/api/products/route.ts', 'utf8');
  const requireAuthAt = route.indexOf('const auth = await requireAuth();');
  const checkAuthAt = route.indexOf('if (auth.error) return auth.error;', requireAuthAt);
  const enterTenantAt = route.indexOf('enterTenantSchema(auth.user.tenantSchema);', checkAuthAt);
  assert.ok(requireAuthAt >= 0 && checkAuthAt > requireAuthAt && enterTenantAt > checkAuthAt);
  assert.doesNotMatch(route, /tenantSchema\s*\|\|\s*['"]public['"]/);

  const priorSecret = process.env.ERP_TENANT_LOGIN_SECRET;
  const priorDatabaseUrl = process.env.DATABASE_URL;
  const schema = 'jh_t_context_abc';
  process.env.ERP_TENANT_LOGIN_SECRET = 'ab'.repeat(32);
  process.env.DATABASE_URL = 'postgresql://runtime:runtime-password@127.0.0.1:5432/jh_erp_context?schema=public';
  try {
    enterTenantSchema(schema);
    assert.equal(getCurrentTenantSchema(), schema);
    assert.ok(prisma.user);
  } finally {
    await disconnectTenantPrisma(schema);
    if (priorSecret === undefined) delete process.env.ERP_TENANT_LOGIN_SECRET;
    else process.env.ERP_TENANT_LOGIN_SECRET = priorSecret;
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorDatabaseUrl;
  }
});
