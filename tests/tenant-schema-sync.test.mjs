import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSchemaDatabaseUrl, isTenantSchema } from '../prisma/tenant-schema-sync-utils.mjs';
import { ensureOrderSearchIndexes, ensureOrderUpdatedAtIndexes, ensureTrgmExtension } from '../prisma/order-search-indexes.mjs';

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

test('order search indexes: pg_trgm GIN indexes are schema-qualified and idempotent', async () => {
  const statements = [];
  const client = { async query(sql) { statements.push(sql); return { rows: [] }; } };
  const result = await ensureOrderSearchIndexes(client, 'jh_t_shop_123abc', { trgmReady: true });
  assert.equal(result.warnings.length, 0);
  assert.equal(result.created, 3);
  assert.ok(statements.some((sql) => /CREATE INDEX IF NOT EXISTS "sales_orders_order_no_trgm_idx" ON "jh_t_shop_123abc"\."sales_orders" USING gin \("order_no" gin_trgm_ops\)/.test(sql)), statements.join('\n'));
  assert.ok(statements.some((sql) => sql.includes('"purchase_orders_order_no_trgm_idx"')));
  assert.ok(statements.some((sql) => sql.includes('"fund_flows_flow_no_trgm_idx"')));
  await assert.rejects(ensureOrderSearchIndexes(client, 'public;DROP SCHEMA public', { trgmReady: true }), /非法标识符/);
});

test('order search indexes: a missing pg_trgm extension only warns and creates nothing', async () => {
  const statements = [];
  const client = {
    async query(sql) {
      if (/CREATE EXTENSION/.test(sql)) throw new Error('permission denied to create extension "pg_trgm"');
      statements.push(sql);
      return { rows: [] };
    },
  };
  const ready = await ensureTrgmExtension(client);
  assert.equal(ready, false);
  const result = await ensureOrderSearchIndexes(client, 'public', { trgmReady: ready });
  assert.equal(result.created, 0);
  assert.match(result.warnings.join('\n'), /pg_trgm 不可用/);
  assert.equal(statements.length, 0);
});

test('order search indexes: one failing index does not abort the remaining ones', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('purchase_orders')) throw new Error('canceling statement due to lock timeout');
      return { rows: [] };
    },
  };
  const result = await ensureOrderSearchIndexes(client, 'public', { trgmReady: true });
  assert.equal(result.created, 2);
  assert.match(result.warnings.join('\n'), /purchase_orders_order_no_trgm_idx/);
});

test('startup sync and tenant provisioning both maintain the order search indexes', () => {
  const sync = readFileSync('prisma/sync-tenant-columns.mjs', 'utf8');
  assert.match(sync, /import \{ ensureOrderSearchIndexes, ensureOrderUpdatedAtIndexes, ensureTrgmExtension \} from '\.\/order-search-indexes\.mjs'/);
  assert.match(sync, /for \(const schemaName of \['public', \.\.\.schemaNames\]\)/);
  assert.match(sync, /const result = await ensureOrderSearchIndexes\(indexClient, schemaName, \{ trgmReady \}\)/);

  const provisioner = readFileSync('scripts/schema-provisioner.mjs', 'utf8');
  assert.match(provisioner, /ensureOrderSearchIndexes\(c, schemaName, \{ trgmReady \}\)/);

  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /COPY --from=builder \/app\/prisma\/order-search-indexes\.mjs \.\/prisma\/order-search-indexes\.mjs/);
});

test('order decrypted index: updated_at fingerprint indexes are schema-qualified and idempotent', async () => {
  const statements = [];
  const client = { async query(sql) { statements.push(sql); return { rows: [] }; } };
  const result = await ensureOrderUpdatedAtIndexes(client, 'jh_t_shop_123abc');
  assert.equal(result.warnings.length, 0);
  assert.equal(result.created, 2);
  assert.ok(statements.some((sql) => /CREATE INDEX IF NOT EXISTS "sales_orders_updated_at_idx" ON "jh_t_shop_123abc"\.\"sales_orders" \(\"updated_at"\)/.test(sql)), statements.join('\n'));
  assert.ok(statements.some((sql) => sql.includes('"purchase_orders_updated_at_idx"')));
  await assert.rejects(ensureOrderUpdatedAtIndexes(client, 'public;DROP SCHEMA public'), /非法标识符/);

  // 与 pg_trgm 无关：即使 trgm 不可用，updated_at 索引也要能建
  const failing = { async query(sql) { if (sql.includes('purchase_orders')) throw new Error('lock timeout'); return { rows: [] }; } };
  const partial = await ensureOrderUpdatedAtIndexes(failing, 'public');
  assert.equal(partial.created, 1);
  assert.match(partial.warnings.join('\n'), /purchase_orders_updated_at_idx/);

  // 启动同步与新账套开通都必须建立 updated_at 索引
  const sync = readFileSync('prisma/sync-tenant-columns.mjs', 'utf8');
  assert.match(sync, /ensureOrderUpdatedAtIndexes\(indexClient, schemaName\)/);
  const provisioner = readFileSync('scripts/schema-provisioner.mjs', 'utf8');
  assert.match(provisioner, /ensureOrderUpdatedAtIndexes\(c, schemaName\)/);
});

test('order line tables index product lookups together with their order id', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  const salesItems = schema.slice(schema.indexOf('model SalesOrderItem'), schema.indexOf('model PurchaseOrder '));
  const purchaseItems = schema.slice(schema.indexOf('model PurchaseOrderItem'), schema.indexOf('model InventoryLog'));
  assert.match(salesItems, /@@index\(\[productId, orderId\]\)/);
  assert.match(purchaseItems, /@@index\(\[productId, orderId\]\)/);
});
