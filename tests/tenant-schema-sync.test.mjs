import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSchemaDatabaseUrl, isTenantSchema } from '../prisma/tenant-schema-sync-utils.mjs';

test('tenant schema sync: accepts provisioned schema names and rejects injection', () => {
  assert.equal(isTenantSchema('jh_t_shop_123abc'), true);
  assert.equal(isTenantSchema('public'), false);
  assert.equal(isTenantSchema('jh_t_shop_123abc;DROP SCHEMA public'), false);
  assert.equal(isTenantSchema('tenant_legacy'), false);
});

test('tenant schema sync: preserves encoded credentials and sets a bounded pool size', () => {
  const input = 'postgresql://erp:p%40%3A%2F%3F%23%25%24@db:5432/jh_erp?schema=public';
  const built = new URL(buildSchemaDatabaseUrl(input, 'jh_t_shop_123abc'));
  assert.equal(built.searchParams.get('schema'), 'jh_t_shop_123abc');
  assert.equal(built.searchParams.get('connection_limit'), '5');
  assert.equal(decodeURIComponent(built.password), 'p@:/?#%$');
});

test('tenant schema sync: retains an explicitly configured pool size', () => {
  const built = new URL(buildSchemaDatabaseUrl(
    'postgresql://erp:secret@db:5432/jh_erp?connection_limit=12',
    'jh_t_shop_123abc'
  ));
  assert.equal(built.searchParams.get('connection_limit'), '12');
});
