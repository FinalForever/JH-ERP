import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  filterSupplierSearchRows,
  getSupplierSearchRows,
  invalidateSearchCache,
  limitIds,
  type SupplierSearchEntry,
} from '../src/lib/search-cache';

const purchaseRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');
const searchCacheSource = readFileSync('src/lib/search-cache.ts', 'utf8');

type SupplierRow = {
  id: string;
  name: string;
  pinyin: string;
  phone: string | null;
  contact: string | null;
  isActive: boolean;
  updatedAt: Date;
};

function row(index: number, overrides: Partial<SupplierRow> = {}): SupplierRow {
  const number = String(index).padStart(4, '0');
  return {
    id: `supplier-${number}`,
    name: `合成供应商-${number}`,
    pinyin: `hcghs-${number}`,
    phone: `1380000${number}`,
    contact: `联系人${number}`,
    isActive: index % 7 !== 0,
    updatedAt: new Date(1_700_000_000_000 + index),
    ...overrides,
  };
}

/**
 * v2.2.11：注入事务 client 的刷新只作用于克隆副本，不再回写进程级共享缓存
 * （事务回滚后未提交的行不能留在全局索引里）。这两个用例验证指纹与增量判定，
 * 所以把「上一次查询看到的快照」登记成共享基线，等价于期间有一次非事务查询刷新过缓存。
 */
function seedSharedBaseline(schema: string, entries: Array<{ id: string }>, maxUpdatedAt: number) {
  const registry = (globalThis as unknown as {
    __jhErpSearchCache: { supplierCaches: Map<string, unknown> };
  }).__jhErpSearchCache;
  registry.supplierCaches.set(schema, {
    rows: new Map(entries.map((entry) => [(entry as { id: string }).id, entry])),
    maxUpdatedAt,
    count: entries.length,
    loadedAt: Date.now(),
    refreshing: null,
    generation: 0,
    backgroundReload: null,
  });
}

function fakeClient(rows: SupplierRow[], changed: SupplierRow[] = []) {
  const calls: Array<{ sql?: string; where?: unknown }> = [];
  return {
    calls,
    client: {
      async $queryRawUnsafe(sql: string) {
        calls.push({ sql });
        const max = rows.reduce((latest, item) => Math.max(latest, item.updatedAt.getTime()), 0);
        return [{ m: new Date(max), c: rows.length }];
      },
      supplier: {
        async findMany(args: { where?: unknown } = {}) {
          calls.push({ where: args.where });
          return args.where ? changed : rows;
        },
      },
    },
  };
}

test('supplier cache loads decrypted supplier rows once and searches name/pinyin/phone/contact', async () => {
  const schema = 'jh_t_supplier_cache_1';
  const { calls, client } = fakeClient([row(1), row(2), row(7)]);
  const all = await getSupplierSearchRows(schema, client as never);
  assert.equal(all.length, 3);
  // 事务内那次刷新不回写共享缓存：先把这份快照登记成共享基线，第二次读取才会真的「只跑指纹」
  seedSharedBaseline(schema, all, 1_700_000_000_007);
  assert.match(calls[0].sql || '', /FROM "suppliers"/);
  assert.equal(all[0].haystack, ['合成供应商-0001', 'hcghs-0001', '13800000001', '联系人0001'].join('\u0001').toLowerCase());

  // 第二次读取只跑一条指纹 SQL，不重复全量加载
  const again = await getSupplierSearchRows(schema, client as never);
  assert.equal(again.length, 3);
  assert.equal(calls.filter((call) => 'where' in call).length, 1, '只有首次那条全量查询，第二次不再查明细');
  assert.equal(calls.filter((call) => call.where !== undefined).length, 0, '指纹未变化时不应再查明细');

  assert.deepEqual(filterSupplierSearchRows(again, 'HCGHS-0002').map((r) => r.id), ['supplier-0002']);
  assert.deepEqual(filterSupplierSearchRows(again, '13800000007').map((r) => r.id), ['supplier-0007']);
  assert.deepEqual(filterSupplierSearchRows(again, '供应商', { activeOnly: true }).map((r) => r.id), ['supplier-0001', 'supplier-0002']);
  assert.deepEqual(filterSupplierSearchRows(again, '').length, 3);
  invalidateSearchCache(schema);
});

test('supplier cache picks up only rows whose updated_at advanced', async () => {
  const schema = 'jh_t_supplier_cache_2';
  const initial = [row(1), row(2)];
  const { calls, client } = fakeClient(initial);
  const first = await getSupplierSearchRows(schema, client as never);
  seedSharedBaseline(schema, first, 1_700_000_000_002);

  const renamed = row(2, { name: '改名后的供应商', updatedAt: new Date(1_700_000_100_000) });
  const incremental = fakeClient([initial[0], renamed], [renamed]);
  const refreshed = await getSupplierSearchRows(schema, incremental.client as never);
  assert.match(JSON.stringify(incremental.calls[1].where), /updatedAt/);
  const cacheEntry = refreshed.find((entry) => entry.id === 'supplier-0002') as SupplierSearchEntry;
  assert.equal(cacheEntry.name, '改名后的供应商');
  assert.deepEqual(filterSupplierSearchRows(refreshed, '改名后').map((r) => r.id), ['supplier-0002']);
  invalidateSearchCache(schema);
});

test('supplier id fan-out is capped and reports truncation instead of silently dropping orders', () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({ id: `s-${index}`, updatedAt: new Date(1_700_000_000_000 + index) }));
  const capped = limitIds(rows, 5);
  assert.equal(capped.ids.length, 5);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.ids, ['s-11', 's-10', 's-9', 's-8', 's-7'], '截断时保留最近更新的匹配');
  assert.equal(limitIds(rows.slice(0, 3), 5).truncated, false);
});

test('search cache registers suppliers in the same fingerprint/incremental scheme as products and customers', () => {
  // v2.1.79：缓存表现在挂在 globalThis 单例上（多 chunk 共享同一份），注册方式不变\n  assert.match(searchCacheSource, /supplierCaches: new Map<string, CacheState<SupplierSearchEntry>>\(\),/);\n  assert.match(searchCacheSource, /const supplierCaches = searchCacheRegistry\.supplierCaches;/);
  assert.match(searchCacheSource, /fingerprint\(schema, 'suppliers', client\)/);
  assert.match(searchCacheSource, /export async function getSupplierSearchRows\(schema: string, client\?: DbClient\)/);
  assert.match(searchCacheSource, /export async function searchSuppliers\(/);
  assert.match(searchCacheSource, /supplierCaches\.delete\(schema\)/);
  assert.match(searchCacheSource, /supplierCaches\.clear\(\)/);
  assert.match(purchaseRoute, /from '@\/lib\/search-cache'/);
});
