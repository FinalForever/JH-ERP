import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { DECRYPTION_ERROR_MARKER } from '../src/lib/crypto-field';
import {
  buildPurchaseOrderMatchCriteria,
  buildSalesOrderMatchCriteria,
  filterPurchaseOrderEntries,
  filterPurchaseOrderIdsByStatus,
  filterSalesOrderEntries,
  filterSalesOrderIdsByStatus,
  getSalesOrderIndexStore,
  MAX_FILTER_TERM_LENGTH,
  ORDER_INDEX_MAX_ITEMS,
  ORDER_INDEX_MAX_ORDERS,
  ORDER_INDEX_MAX_SCHEMAS,
  OrderIndexStore,
  orderSearchCacheStats,
  invalidateOrderSearchCache,
  sortPurchaseOrderIdsInIndexOrder,
  sortSalesOrderIdsInIndexOrder,
  toPurchaseOrderIndexEntry,
  toSalesOrderIndexEntry,
  type OrderIndexLoader,
  type PurchaseOrderIndexEntry,
  type SalesOrderIndexEntry,
} from '../src/lib/order-search-cache';
import { buildSalesEncryptedWhereFallback } from '../src/lib/sales-encrypted-where';
import {
  ackOrderIndexDirty,
  beginOrderIndexTransaction,
  clearOrderIndexDirty,
  endOrderIndexTransaction,
  markOrderIndexDirty,
  noteOrderIndexWrite,
  orderIndexDirtySnapshot,
} from '../src/lib/order-index-dirty';

// ---------------------------------------------------------------------------------------------
// 构造合成条目（不依赖数据库）
// ---------------------------------------------------------------------------------------------

function salesEntry(index: number, overrides: Partial<SalesOrderIndexEntry> = {}): SalesOrderIndexEntry {
  const orderNo = `XSD20261215-${String(index).padStart(4, '0')}`;
  // 通过生产用的条目构造函数生成，保证夹具与实际索引的归一化规则一致（小写化、空值处理）
  const entry = toSalesOrderIndexEntry({
    id: `order-${String(index).padStart(5, '0')}`,
    orderNo,
    orderDate: new Date(1_760_000_000_000 + index * 1000),
    createdAt: new Date(1_760_000_000_000 + index),
    status: index % 7 === 0 ? 'DRAFT' : index % 11 === 0 ? 'VOIDED' : 'COMPLETED',
    orderType: 'SALE',
    paymentStatus: index % 3 === 0 ? 'PAID' : index % 3 === 1 ? 'PARTIAL' : 'UNPAID',
    invoiceStatus: index % 2 === 0 ? 'INVOICED' : 'UNINVOICED',
    printStatus: index % 5 === 0 ? 'PRINTED' : 'UNPRINTED',
    receivableAmount: Number((index * 1.37).toFixed(2)),
    receivedAmount: Number((index * 0.37).toFixed(2)),
    unpaidAmount: Number((index * 1.0).toFixed(2)),
    remark: index % 2 === 0 ? `客户催货 第${index}单` : null,
    trackingNo: index % 4 === 0 ? `SF${String(index).padStart(10, '0')}` : null,
    items: [
      {
        productId: `product-${index % 500}`,
        spec: `规格-${index % 20}`,
        skuCode: `SKU-${String(index).padStart(6, '0')}`,
        barcode: `69${String(index).padStart(11, '0')}`,
        remark: index % 3 === 0 ? `行备注 ${index}` : null,
      },
    ],
  });
  // 覆盖 remark 时同步 NULL 标记：夹具里 remark: '' 表示存了空字符串，不是 NULL
  const merged = { ...entry, ...overrides };
  if (overrides.remark !== undefined && overrides.remarkNull === undefined) merged.remarkNull = false;
  return merged;
}

function purchaseEntry(index: number, overrides: Partial<PurchaseOrderIndexEntry> = {}): PurchaseOrderIndexEntry {
  const orderNo = `JHD20261215-${String(index).padStart(4, '0')}`;
  const entry = toPurchaseOrderIndexEntry({
    id: `po-${String(index).padStart(5, '0')}`,
    orderNo,
    orderDate: new Date(1_760_000_000_000 + index * 1000),
    createdAt: new Date(1_760_000_000_000 + index),
    status: 'COMPLETED',
    payableAmount: index,
    paidAmount: index / 2,
    unpaidAmount: index / 2,
    remark: index % 2 === 0 ? `供应商对账 ${index}` : null,
    items: [{ productId: `product-${index % 100}`, spec: `规格-${index % 5}`, skuCode: `SKU-${index}`, remark: null }],
  });
  return { ...entry, ...overrides };
}

// ---------------------------------------------------------------------------------------------
// 条件构造：权限、长度上限、AND 组合
// ---------------------------------------------------------------------------------------------

test('备注/行备注条件在无敏感字段权限时被彻底丢弃（不形成盲注侧信道）', () => {
  const allowed = buildSalesOrderMatchCriteria({ remark: '催货', itemRemark: '行备注', canViewRemark: true });
  assert.ok(allowed && 'criteria' in allowed);
  assert.equal(allowed.criteria.remark, '催货');
  assert.equal(allowed.criteria.item?.remark, '行备注');

  const denied = buildSalesOrderMatchCriteria({ remark: '催货', itemRemark: '行备注', canViewRemark: false });
  // 只有备注类条件时：无权限 → 没有可用条件 → 走原路径的「忽略筛选」而不是「零命中」
  assert.equal(denied, null);

  const deniedWithTracking = buildSalesOrderMatchCriteria({
    remark: '催货',
    itemRemark: '行备注',
    trackingNo: 'SF123',
    canViewRemark: false,
  });
  assert.ok(deniedWithTracking && 'criteria' in deniedWithTracking);
  assert.equal(deniedWithTracking.criteria.remark, undefined);
  assert.equal(deniedWithTracking.criteria.itemRemark, undefined);
  assert.equal(deniedWithTracking.criteria.item, undefined);
  assert.equal(deniedWithTracking.criteria.trackingNo, 'SF123');
});

test('采购备注条件同样受权限约束', () => {
  assert.equal(buildPurchaseOrderMatchCriteria({ remark: '对账', canViewRemark: false }), null);
  const allowed = buildPurchaseOrderMatchCriteria({ remark: '对账', canViewRemark: true });
  assert.ok(allowed && 'criteria' in allowed);
  assert.equal(allowed.criteria.remark, '对账');
});

test('超长条件被拒绝（避免放大匹配成本），空条件返回 null', () => {
  const long = 'x'.repeat(MAX_FILTER_TERM_LENGTH + 1);
  assert.deepEqual(buildSalesOrderMatchCriteria({ remark: long, canViewRemark: true }), { error: 'term-too-long' });
  assert.deepEqual(buildSalesOrderMatchCriteria({ trackingNo: long, canViewRemark: false }), { error: 'term-too-long' });
  assert.deepEqual(buildPurchaseOrderMatchCriteria({ remark: long, canViewRemark: true }), { error: 'term-too-long' });
  assert.equal(buildSalesOrderMatchCriteria({ remark: '   ', canViewRemark: true }), null);
  assert.equal(buildSalesOrderMatchCriteria({ canViewRemark: true }), null);
});

test('商品名称与规格/货号/条码/行备注构成同一行明细的 AND 条件', () => {
  const built = buildSalesOrderMatchCriteria({
    spec: '不锈钢',
    skuCode: 'SKU-1',
    barcode: '6901',
    itemRemark: '划痕',
    productIds: ['p1', 'p2'],
    canViewRemark: true,
  });
  assert.ok(built && 'criteria' in built);
  assert.deepEqual(built.criteria.item, {
    spec: '不锈钢',
    skuCode: 'sku-1',
    barcode: '6901',
    remark: '划痕',
    productIds: ['p1', 'p2'],
  });
});

// ---------------------------------------------------------------------------------------------
// 条目构造与匹配语义
// ---------------------------------------------------------------------------------------------

test('条目构造：密文解密失败标记与 NULL 都归一为空串，永不匹配非空条件', () => {
  const entry = toSalesOrderIndexEntry({
    id: 'o1',
    orderNo: 'XSD1',
    orderDate: new Date('2026-12-15T00:00:00Z'),
    createdAt: new Date('2026-12-15T01:00:00Z'),
    status: 'COMPLETED',
    orderType: 'SALE',
    paymentStatus: 'UNPAID',
    invoiceStatus: 'UNINVOICED',
    printStatus: 'UNPRINTED',
    receivableAmount: { toNumber: () => 12.5 },
    receivedAmount: 0,
    unpaidAmount: 12.5,
    remark: `${DECRYPTION_ERROR_MARKER} enc:v1:broken`,
    trackingNo: null,
    items: [{ productId: 'p1', spec: null, skuCode: 'AB-1', barcode: null, remark: `${DECRYPTION_ERROR_MARKER} 密钥不匹配` }],
  });
  assert.equal(entry.remark, '');
  assert.equal(entry.trackingNo, '');
  assert.equal(entry.items[0].remark, '');
  assert.equal(entry.items[0].skuCode, 'ab-1');
  assert.equal(entry.receivableAmount, 12.5);
  // 解密失败的备注绝不能被任何条件命中（包括「密钥」这类字面量）
  assert.equal(filterSalesOrderEntries([entry], { remark: '密钥' }).length, 0);
  assert.equal(filterSalesOrderEntries([entry], { itemRemark: '密钥' }).length, 0);
});

test('备注/快递单号/行备注匹配：大小写不敏感、AND 语义、空条件不筛选', () => {
  const rows = [salesEntry(0), salesEntry(1), salesEntry(2), salesEntry(3)];
  assert.deepEqual(filterSalesOrderEntries(rows, {}).map((r) => r.id), rows.map((r) => r.id));
  assert.deepEqual(
    filterSalesOrderEntries(rows, { remark: '客户催货' }).map((r) => r.id),
    [rows[0].id, rows[2].id],
    '只有偶数单有备注',
  );
  assert.deepEqual(filterSalesOrderEntries(rows, { remark: '催货 第2' }).map((r) => r.id), [rows[2].id]);
  assert.equal(filterSalesOrderEntries(rows, { remark: '不存在的备注' }).length, 0);
  assert.deepEqual(filterSalesOrderEntries(rows, { trackingNo: 'sf0000000000' }).map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterSalesOrderEntries(rows, { itemRemark: '行备注 0' }).map((r) => r.id), [rows[0].id]);
});

test('明细条件必须在同一行明细上同时成立（等价于 items.some）', () => {
  const entry = salesEntry(10, {
    items: [
      { productId: 'p-a', spec: '红色', skuCode: 'sku-a', barcode: '111', remark: '' },
      { productId: 'p-b', spec: '蓝色', skuCode: 'sku-b', barcode: '222', remark: '有划痕' },
    ],
  });
  const hit = (criteria: Parameters<typeof filterSalesOrderEntries>[1]) => filterSalesOrderEntries([entry], criteria).length === 1;
  assert.equal(hit({ item: { spec: '蓝色' } }), true);
  assert.equal(hit({ item: { spec: '蓝色', barcode: '222' } }), true);
  assert.equal(hit({ item: { spec: '蓝色', barcode: '111' } }), false, '规格与条码不能跨行组合');
  assert.equal(hit({ item: { productIds: ['p-b'], remark: '划痕' } }), true);
  assert.equal(hit({ item: { productIds: ['p-a'], remark: '划痕' } }), false);
  assert.equal(hit({ item: { skuCode: 'sku-b', spec: '蓝' } }), true);
  assert.equal(hit({ item: { barcode: '999' } }), false);
  // 商品名称零命中（空 productIds）必须是零行，不能退化成「不带这个条件」
  assert.equal(hit({ item: { productIds: [], spec: '蓝色' } }), false);
  assert.deepEqual(filterSalesOrderEntries([entry], { item: { productIds: [] } }), []);
  assert.deepEqual(filterPurchaseOrderEntries([purchaseEntry(3)], { item: { productIds: [] } }), []);
});

test('命中集合精确不截断：2 万单全命中/半命中都完整返回', () => {
  const rows = Array.from({ length: 20_000 }, (_, index) => salesEntry(index, {
    remark: '批量备注',
    items: [{ productId: `p-${index % 50}`, spec: '标准规格', skuCode: `sku-${index}`, barcode: '', remark: '' }],
  }));
  assert.equal(filterSalesOrderEntries(rows, { remark: '批量备注' }).length, 20_000);
  assert.equal(filterSalesOrderEntries(rows, { item: { spec: '标准规格' } }).length, 20_000);
  assert.equal(filterSalesOrderEntries(rows, { item: { spec: '标准规格', productIds: ['p-7', 'p-8'] } }).length, 800);
  assert.equal(filterSalesOrderEntries(rows, { remark: '批量备注', item: { skuCode: 'sku-19999' } }).length, 1);
});

test('采购单备注匹配与商品条件', () => {
  const rows = [purchaseEntry(0), purchaseEntry(1), purchaseEntry(2)];
  assert.deepEqual(filterPurchaseOrderEntries(rows, { remark: '对账 0' }).map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterPurchaseOrderEntries(rows, { item: { productIds: ['product-1'] } }).map((r) => r.id), [rows[1].id]);
  assert.equal(filterPurchaseOrderEntries(rows, { remark: '不存在' }).length, 0);
});

// ---------------------------------------------------------------------------------------------
// 排序：与列表 orderBy 语义一致
// ---------------------------------------------------------------------------------------------

class FixedStore extends OrderIndexStore<SalesOrderIndexEntry> {
  constructor(entries: SalesOrderIndexEntry[]) {
    super({ loader: { ...nullLoader(), loadAll: async () => [] } as unknown as OrderIndexLoader<SalesOrderIndexEntry> });
    for (const entry of entries) this.setForTest(entry);
  }

  private setForTest(entry: SalesOrderIndexEntry) {
    (this as unknown as { rows: Map<string, SalesOrderIndexEntry> }).rows.set(entry.id, entry);
  }
}

class FixedPurchaseStore extends OrderIndexStore<PurchaseOrderIndexEntry> {
  constructor(entries: PurchaseOrderIndexEntry[]) {
    super({ loader: nullLoader() });
    for (const entry of entries) (this as unknown as { rows: Map<string, PurchaseOrderIndexEntry> }).rows.set(entry.id, entry);
  }
}
function nullLoader(): OrderIndexLoader<PurchaseOrderIndexEntry> {
  return {
    fingerprint: async () => ({ maxUpdatedAt: 0, count: 0, itemCount: 0 }),
    loadAll: async () => [],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
}

test('按各排序字段排序：方向、并列时的 createdAt desc / id asc 兜底', () => {
  const rows = [
    salesEntry(0, { createdAt: 5000 }),
    salesEntry(1, { createdAt: 4000 }),
    salesEntry(2, { createdAt: 6000 }),
    salesEntry(3, { createdAt: 7000 }),
  ];
  const store = new FixedStore(rows);
  const ids = rows.map((r) => r.id);

  const byOrderDateDesc = sortSalesOrderIdsInIndexOrder(store, ids, { field: 'orderDate', direction: 'desc' });
  assert.deepEqual(byOrderDateDesc, [rows[3].id, rows[2].id, rows[1].id, rows[0].id]);
  const byOrderDateAsc = sortSalesOrderIdsInIndexOrder(store, ids, { field: 'orderDate', direction: 'asc' });
  assert.deepEqual(byOrderDateAsc, [rows[0].id, rows[1].id, rows[2].id, rows[3].id]);

  // 并列：按 createdAt desc
  const same = [salesEntry(10, { orderDate: 1, createdAt: 300 }), salesEntry(11, { orderDate: 1, createdAt: 100 })];
  const sameStore = new FixedStore(same);
  assert.deepEqual(
    sortSalesOrderIdsInIndexOrder(sameStore, same.map((r) => r.id), { field: 'orderDate', direction: 'desc' }),
    [same[0].id, same[1].id],
  );
  assert.deepEqual(
    sortSalesOrderIdsInIndexOrder(sameStore, same.map((r) => r.id), { field: 'orderDate', direction: 'asc' }),
    [same[0].id, same[1].id],
    '同一天时 createdAt desc 优先于排序方向',
  );
});

test('备注排序：存了空字符串的备注排在最前（不是 NULL），NULL 按 NULLS LAST', () => {
  // PostgreSQL 默认语义：ASC → 空字符串比任何非空文本都小，NULL 最后；DESC 完全相反（NULL 最先）
  const rows = [
    salesEntry(0, { remark: 'b 备注', remarkNull: false }),
    salesEntry(1, { remark: '', remarkNull: false }),
    salesEntry(2, { remark: 'a 备注', remarkNull: false }),
    salesEntry(3, { remark: '', remarkNull: true }),
  ];
  const store = new FixedStore(rows);
  const ids = rows.map((r) => r.id);
  assert.deepEqual(
    sortSalesOrderIdsInIndexOrder(store, ids, { field: 'remark', direction: 'asc' }),
    [rows[1].id, rows[2].id, rows[0].id, rows[3].id],
    '空串 → a → b → NULL',
  );
  assert.deepEqual(
    sortSalesOrderIdsInIndexOrder(store, ids, { field: 'remark', direction: 'desc' }),
    [rows[3].id, rows[0].id, rows[2].id, rows[1].id],
    'NULL → b → a → 空串',
  );

  // 条目构造必须把 NULL 与空串区分开（解密失败视为 NULL，同样永不命中非空条件）
  const nullEntry = toSalesOrderIndexEntry({ ...nullRow(), remark: null });
  const emptyEntry = toSalesOrderIndexEntry({ ...nullRow(), remark: '' });
  assert.equal(nullEntry.remarkNull, true);
  assert.equal(emptyEntry.remarkNull, false);
  assert.equal(nullEntry.remark, '');
  assert.equal(emptyEntry.remark, '');
  const brokenEntry = toSalesOrderIndexEntry({ ...nullRow(), remark: `${DECRYPTION_ERROR_MARKER} enc:v1:bad` });
  assert.equal(brokenEntry.remarkNull, true, '解密失败按 NULL 处理');
});

function nullRow() {
  return {
    id: 'o-null',
    orderNo: 'XSD-NULL',
    orderDate: new Date('2026-12-15T00:00:00Z'),
    createdAt: new Date('2026-12-15T00:00:00Z'),
    status: 'COMPLETED',
    orderType: 'SALE',
    paymentStatus: 'UNPAID',
    invoiceStatus: 'UNINVOICED',
    printStatus: 'UNPRINTED',
    receivableAmount: 0,
    receivedAmount: 0,
    unpaidAmount: 0,
    trackingNo: null,
    items: [],
  };
}

test('枚举字段按定义顺序排序（与 PostgreSQL enum 比较一致）', () => {
  const rows = [
    salesEntry(0, { status: 'VOIDED' }),
    salesEntry(1, { status: 'DRAFT' }),
    salesEntry(2, { status: 'COMPLETED' }),
  ];
  const store = new FixedStore(rows);
  const ids = rows.map((r) => r.id);
  assert.deepEqual(sortSalesOrderIdsInIndexOrder(store, ids, { field: 'status', direction: 'asc' }), [rows[1].id, rows[2].id, rows[0].id]);
  assert.deepEqual(sortSalesOrderIdsInIndexOrder(store, ids, { field: 'status', direction: 'desc' }), [rows[0].id, rows[2].id, rows[1].id]);
});

test('金额排序与客户名次排序', () => {
  const rows = [salesEntry(0, { receivableAmount: 10 }), salesEntry(1, { receivableAmount: 30 }), salesEntry(2, { receivableAmount: 20 })];
  const store = new FixedStore(rows);
  const ids = rows.map((r) => r.id);
  assert.deepEqual(sortSalesOrderIdsInIndexOrder(store, ids, { field: 'receivableAmount', direction: 'desc' }), [rows[1].id, rows[2].id, rows[0].id]);
  const ranks = new Map([[rows[0].id, 2], [rows[1].id, 0], [rows[2].id, 1]]);
  assert.deepEqual(
    sortSalesOrderIdsInIndexOrder(store, ids, { field: 'customerName', direction: 'asc', customerRankOf: (id) => ranks.get(id) }),
    [rows[1].id, rows[2].id, rows[0].id],
  );
});

test('采购单固定排序：业务日期 desc、createdAt desc、id asc', () => {
  const rows = [
    purchaseEntry(0, { orderDate: 1000, createdAt: 10 }),
    purchaseEntry(1, { orderDate: 2000, createdAt: 20 }),
    purchaseEntry(2, { orderDate: 2000, createdAt: 30 }),
  ];
  const store = new FixedPurchaseStore(rows);
  assert.deepEqual(sortPurchaseOrderIdsInIndexOrder(store, rows.map((r) => r.id)), [rows[2].id, rows[1].id, rows[0].id]);
});

test('仅状态条件的内存过滤与 SQL status / status<>VOIDED 语义一致', () => {
  const rows = [
    salesEntry(0, { status: 'COMPLETED' }),
    salesEntry(1, { status: 'VOIDED' }),
    salesEntry(2, { status: 'DRAFT' }),
  ];
  const store = new FixedStore(rows);
  const ids = rows.map((r) => r.id);
  assert.deepEqual(filterSalesOrderIdsByStatus(store, ids, { notEquals: 'VOIDED' }), [rows[0].id, rows[2].id]);
  assert.deepEqual(filterSalesOrderIdsByStatus(store, ids, { equals: 'COMPLETED' }), [rows[0].id]);
  assert.deepEqual(filterSalesOrderIdsByStatus(store, ids, { notEquals: 'VOIDED', equals: 'DRAFT' }), [rows[2].id]);
  assert.deepEqual(filterSalesOrderIdsByStatus(store, ['does-not-exist'], {}), [], '索引里不存在的单据不会出现在结果里');

  const purchases = [purchaseEntry(0, { status: 'VOIDED' }), purchaseEntry(1, { status: 'COMPLETED' })];
  const purchaseStore = new FixedPurchaseStore(purchases);
  assert.deepEqual(
    filterPurchaseOrderIdsByStatus(purchaseStore, purchases.map((r) => r.id), { notEquals: 'VOIDED' }),
    [purchases[1].id],
  );
});

// ---------------------------------------------------------------------------------------------
// 索引存储机制：单飞、增量、写后失效、上限、LRU
// ---------------------------------------------------------------------------------------------

interface FakeRow { id: string; updatedAt: number }

function fakeLoader(initial: FakeRow[], options: { itemsPerRow?: number } = {}) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  const itemsPerRow = options.itemsPerRow ?? 1;
  let itemDelta = 0;
  const calls = { fingerprint: 0, all: 0, since: 0, byIds: 0 };

  const build = (row: FakeRow) => ({ id: row.id, updatedAt: row.updatedAt } as unknown as SalesOrderIndexEntry);

  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      calls.fingerprint += 1;
      let max = 0;
      for (const row of rows.values()) max = Math.max(max, row.updatedAt);
      return { maxUpdatedAt: max, count: rows.size, itemCount: rows.size * itemsPerRow + itemDelta };
    },
    loadAll: async () => {
      calls.all += 1;
      return Array.from(rows.values()).map(build);
    },
    loadSince: async (since: number) => {
      calls.since += 1;
      return Array.from(rows.values()).filter((row) => row.updatedAt >= since).map(build);
    },
    loadByIds: async (ids: readonly string[]) => {
      calls.byIds += 1;
      return ids.filter((id) => rows.has(id)).map((id) => build(rows.get(id)!));
    },
  };

  return { loader, rows, calls, mutate: () => { itemDelta += 1; } };
}

test('冷启动只加载一次：并发请求共享同一个加载 Promise（single-flight）', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1 }, { id: 'b', updatedAt: 2 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  await Promise.all(Array.from({ length: 8 }, () => store.ensure()));
  assert.equal(fake.calls.all, 1);
  assert.equal(store.size, 2);
  assert.equal(store.status().unavailableReason, null);
});

test('增量刷新只读取水位之后变化的数据；行数减少时全量重载', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 2000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  await store.ensure();
  assert.equal(fake.calls.all, 1);

  fake.rows.set('c', { id: 'c', updatedAt: 3000 });
  await store.ensure();
  assert.equal(fake.calls.all, 1, '新增行走增量，不重载全表');
  assert.equal(fake.calls.since, 1);
  assert.equal(store.size, 3);

  fake.rows.delete('a');
  await store.ensure();
  assert.equal(fake.calls.all, 2, '行数减少（硬删除）触发全量重载，避免残留已删除单据');
});

test('明细数量变化触发全量重载（发现只改明细、不动父表的写入）', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  await store.ensure();
  fake.mutate();
  await store.ensure();
  assert.equal(fake.calls.all, 2);
});

test('写后失效：按登记的单据 ID 定点重读，删除的单据从索引移除', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 2000 }]);
  let snapshot = { version: 0, full: false, ids: [] as string[], openTransactions: 0 };
  let acked: number | null = null;
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader: fake.loader,
    dirty: { snapshot: () => snapshot, ack: (snapshotArg) => { acked = snapshotArg.version; } },
  });
  await store.ensure();

  // 只改明细：父表 updated_at 不变，只能靠写后失效发现
  // v2.2.02：夹具原来把 b 的 updated_at 改小到 1500（比原来的 2000 更旧），与「父表 updated_at 不变」
  // 相反；新的全量重载判定把「指纹水位回退」当备份导入正确处理成全量重载，所以这里保持 2000，
  // 只靠登记的单据 ID 定点重读。
  fake.rows.set('b', { id: 'b', updatedAt: 2000 });
  snapshot = { version: 5, full: false, ids: ['b'], openTransactions: 0 };
  await store.ensure();
  assert.equal(fake.calls.byIds, 1);
  assert.equal(fake.calls.all, 1);
  assert.equal(acked, 5);

  // 删除：定点重读拿不到行 → 从索引移除，不再返回已删除单据
  snapshot = { version: 6, full: false, ids: ['a'], openTransactions: 0 };
  fake.rows.delete('a');
  await store.ensure();
  assert.equal(store.get('a'), undefined);
  assert.deepEqual(Array.from(store.values()).map((row) => row.id), ['b']);
});

test('登记为全量时重载全表', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }]);
  let snapshot = { version: 1, full: false, ids: [] as string[], openTransactions: 0 };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader, dirty: { snapshot: () => snapshot, ack: () => {} } });
  await store.ensure();
  snapshot = { version: 2, full: true, ids: [], openTransactions: 0 };
  await store.ensure();
  assert.equal(fake.calls.all, 2);
});

test('刷新期间又有写入（version 变化）时不清账，保留登记到下一次查询', () => {
  clearOrderIndexDirty('t4');
  markOrderIndexDirty('t4', 'sales', ['a']);
  const stale = orderIndexDirtySnapshot('t4', 'sales');
  markOrderIndexDirty('t4', 'sales', ['b']); // 刷新期间的新写入：版本前进
  ackOrderIndexDirty('t4', 'sales', stale.version); // 用旧版本销账：不生效
  assert.deepEqual(orderIndexDirtySnapshot('t4', 'sales').ids.sort(), ['a', 'b']);
  ackOrderIndexDirty('t4', 'sales', orderIndexDirtySnapshot('t4', 'sales').version);
  assert.deepEqual(orderIndexDirtySnapshot('t4', 'sales').ids, []);
  clearOrderIndexDirty('t4');
});

test('容量上限已放宽到 500,000 单 / 1,200,000 明细：15.5 万单不再触发降级', async () => {
  // 旧值 150,000 会让 15.5 万单的账套直接掉回整表逐行解密（数秒级）；现在 20 万单 / 90 万明细仍可建索引
  assert.equal(ORDER_INDEX_MAX_ORDERS, 500_000);
  assert.equal(ORDER_INDEX_MAX_ITEMS, 1_200_000);

  const within: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => ({ maxUpdatedAt: 1, count: 155_000, itemCount: 900_000 }),
    loadAll: async () => [salesEntry(1), salesEntry(2)],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: within });
  assert.equal(await store.ensure(), true, '15.5 万单的账套必须继续使用索引（不再掉回全表解密）');
  assert.equal(store.status().unavailableReason, null);
  assert.equal(store.size, 2, '指纹只用于规模判定，常驻行数仍按实际加载结果');

  // 仍要守住新的上限：超过 500,000 单 / 1,200,000 明细才降级（连全表都不读）
  for (const fingerprint of [
    { maxUpdatedAt: 1, count: 500_001, itemCount: 1 },
    { maxUpdatedAt: 1, count: 1, itemCount: 1_200_001 },
  ]) {
    let loadAllCalls = 0;
    const over: OrderIndexLoader<SalesOrderIndexEntry> = {
      fingerprint: async () => fingerprint,
      loadAll: async () => {
        loadAllCalls += 1;
        return [salesEntry(3)];
      },
      loadSince: async () => [],
      loadByIds: async () => [],
    };
    const capped = new OrderIndexStore<SalesOrderIndexEntry>({ loader: over });
    assert.equal(await capped.ensure(), false);
    assert.equal(capped.status().unavailableReason, 'size-limit');
    assert.equal(capped.size, 0);
    assert.equal(loadAllCalls, 0, '超上限时连全表都不读');
  }
});

test('超出内存预算的账套直接降级（清空并返回不可用），不返回部分索引', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1 }, { id: 'b', updatedAt: 2 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader, maxOrders: 1 });
  const ready = await store.ensure();
  assert.equal(ready, false);
  assert.equal(store.size, 0);
  assert.equal(store.status().unavailableReason, 'size-limit');
  assert.equal(fake.calls.all, 0, '超限时连全表都不读');
});

test('加载失败：清空索引、进入冷却，避免每个请求重复重试', async () => {
  let fail = true;
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => ({ maxUpdatedAt: 1, count: 1, itemCount: 1 }),
    loadAll: async () => {
      if (fail) {
        const error = new Error('db down');
        error.name = 'ProbeError';
        throw error;
      }
      return [{ id: 'a' } as unknown as SalesOrderIndexEntry];
    },
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader, failureCooldownMs: 60_000 });
  assert.equal(await store.ensure(), false);
  assert.match(String(store.status().unavailableReason), /^load-failed:/);
  fail = false;
  assert.equal(await store.ensure(), false, '冷却期内不重试');
  assert.equal(store.size, 0);
});

// ---------------------------------------------------------------------------------------------
// P1：增量刷新不再重置全量校正计时（30 分钟）
// ---------------------------------------------------------------------------------------------

test('每 10 分钟查询一次也要跨过 30 分钟触发后台全量校正（增量刷新不得重置计时）', async () => {
  let clock = 1_000_000;
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader: fake.loader,
    now: () => clock,
    fullReloadMs: 30 * 60 * 1000,
  });
  await store.ensure();
  assert.equal(fake.calls.all, 1);
  assert.equal(store.status().lastFullReloadAt, clock);

  // 每 10 分钟查询一次（无变化 → 每次都是增量刷新），前两次都不应该做全量校正
  for (let minutes = 10; minutes <= 20; minutes += 10) {
    clock = 1_000_000 + minutes * 60 * 1000;
    await store.ensure();
    await store.whenIdle();
    assert.equal(fake.calls.all, 1, `${minutes} 分钟时不应全量校正`);
  }

  // 30 分钟整：后台全量校正触发，且计时基准是上一次全量加载
  clock = 1_000_000 + 30 * 60 * 1000;
  await store.ensure();
  await store.whenIdle();
  assert.equal(fake.calls.all, 2, '跨过全量校正间隔必须重新加载全表');
  assert.equal(store.status().lastFullReloadAt, clock, '校正成功后才前进计时');

  // 再跨一个周期：仍然会触发（计时没有被增量刷新重置）
  clock += 31 * 60 * 1000;
  await store.ensure();
  await store.whenIdle();
  assert.equal(fake.calls.all, 3);
});

test('后台全量校正期间有新写入：丢弃过期快照，不覆盖较新的增量状态', async () => {
  let clock = 5_000_000;
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 2000 }]);
  let releaseBackground: (() => void) | null = null;
  let backgroundPending = false;
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    ...fake.loader,
    loadAll: async () => {
      fake.calls.all += 1;
      if (backgroundPending) {
        backgroundPending = false;
        await new Promise<void>((resolve) => { releaseBackground = resolve; });
        return [{ id: 'stale-only', updatedAt: 1 } as unknown as SalesOrderIndexEntry];
      }
      return Array.from(fake.rows.values()).map((row) => ({ id: row.id, updatedAt: row.updatedAt } as unknown as SalesOrderIndexEntry));
    },
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader, now: () => clock, fullReloadMs: 1000 });
  await store.ensure();
  assert.deepEqual(Array.from(store.values()).map((r) => r.id).sort(), ['a', 'b']);

  // 触发后台校正（加载卡住），期间又发生一次增量提交
  clock += 2000;
  backgroundPending = true;
  await store.ensure();
  fake.rows.set('c', { id: 'c', updatedAt: 3000 });
  await store.ensure();
  assert.ok(store.get('c'), '增量写入应已进入索引');

  // 后台快照现在才返回（已过期）：必须丢弃，不能把 c 挤掉、也不能引入 stale-only
  releaseBackground!();
  await store.whenIdle();
  assert.deepEqual(Array.from(store.values()).map((r) => r.id).sort(), ['a', 'b', 'c']);
});

// ---------------------------------------------------------------------------------------------
// P1：接近容量上限时并发新增 / 增量刷新不得突破限制
// ---------------------------------------------------------------------------------------------

test('增量合并后仍守住单据上限：超过上限立即降级并清空', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 2000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader, maxOrders: 2, maxItems: 100 });
  assert.equal(await store.ensure(), true);
  assert.equal(store.size, 2);

  // 指纹尚未看到新行（并发写入发生在指纹之后），但增量重读会带回第三行
  fake.rows.set('c', { id: 'c', updatedAt: 3000 });
  const originalFingerprint = fake.loader.fingerprint;
  fake.loader.fingerprint = async () => ({ ...(await originalFingerprint()), count: 2 });
  assert.equal(await store.ensure(), false, '合并后越限必须降级为不可用');
  assert.equal(store.status().unavailableReason, 'size-limit');
  assert.equal(store.size, 0, '降级时不保留部分索引');
});

test('增量合并后仍守住明细上限', async () => {
  type Row = { id: string; updatedAt: number; items: Array<{ productId: string }> };
  const rows = new Map<string, Row>([['a', { id: 'a', updatedAt: 1000, items: [{ productId: 'p1' }, { productId: 'p2' }] }]]);
  let reportedItems = 2;
  const build = (row: Row) => row as unknown as SalesOrderIndexEntry;
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => ({
      maxUpdatedAt: Math.max(...Array.from(rows.values()).map((row) => row.updatedAt)),
      count: 1,
      itemCount: reportedItems,
    }),
    loadAll: async () => Array.from(rows.values()).map(build),
    loadSince: async (since: number) => Array.from(rows.values()).filter((row) => row.updatedAt >= since).map(build),
    loadByIds: async (ids: readonly string[]) => ids.filter((id) => rows.has(id)).map((id) => build(rows.get(id)!)),
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader, maxOrders: 100, maxItems: 3 });
  assert.equal(await store.ensure(), true);
  assert.equal(store.itemRows, 2);

  // 并发新增一张带 2 行明细的单据：指纹（并发前的快照）还没算进去，合并后会到 4 行 > 3
  rows.set('b', { id: 'b', updatedAt: 3000, items: [{ productId: 'p3' }, { productId: 'p4' }] });
  assert.equal(await store.ensure(), false);
  assert.equal(store.status().unavailableReason, 'size-limit');
  assert.equal(store.itemRows, 0);
  reportedItems = 2;
});

// ---------------------------------------------------------------------------------------------
// P1：多账套 LRU 淘汰必须释放 store 引用，不得在进程内累积
// ---------------------------------------------------------------------------------------------

test(`超过 ${ORDER_INDEX_MAX_SCHEMAS} 个分区时 LRU 淘汰同时释放 store 引用（Map 大小与驻留行数有界）`, async () => {
  invalidateOrderSearchCache();
  const schemas = Array.from({ length: ORDER_INDEX_MAX_SCHEMAS + 3 }, (_, index) => `jh_t_lru_${index}`);
  const loaderFactory = () => fakeLoader([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 2000 }, { id: 'c', updatedAt: 3000 }]).loader;
  const rowsPerSchema = 3;

  // 每个账套只建销售分区：依次访问 MAX+3 个账套，只有最后一个之后累计 MAX 个分区允许常驻
  for (const schema of schemas) {
    await getSalesOrderIndexStore(schema, loaderFactory());
  }
  const stats = orderSearchCacheStats().filter((entry) => entry.kind === 'sales');
  assert.equal(stats.length, ORDER_INDEX_MAX_SCHEMAS, '注册表 / store Map 不得随账套数无限累积');
  assert.ok(stats.every((entry) => entry.rows === rowsPerSchema), '驻留分区只保留自身行数');
  assert.equal(stats.reduce((sum, entry) => sum + entry.rows, 0), ORDER_INDEX_MAX_SCHEMAS * rowsPerSchema, '驻留行数受账套上限约束');
  // 最久未用的 3 个账套已被淘汰，最近 MAX 个仍在
  const resident = new Set(stats.map((entry) => entry.schema));
  for (const evicted of schemas.slice(0, 3)) assert.equal(resident.has(evicted), false, `${evicted} 应被 LRU 淘汰`);
  for (const kept of schemas.slice(3)) assert.equal(resident.has(kept), true, `${kept} 应仍在常驻分区`);

  // 再次访问被淘汰的账套：重新建分区（旧的 store 已不再被 Map 引用），并淘汰最久未用的登记
  const revived = await getSalesOrderIndexStore(schemas[0], loaderFactory());
  assert.ok(revived);
  const after = orderSearchCacheStats().filter((entry) => entry.kind === 'sales');
  assert.equal(after.length, ORDER_INDEX_MAX_SCHEMAS);
  assert.ok(after.some((entry) => entry.schema === schemas[0]), '被淘汰的账套重新使用时会重新注册');

  // 淘汰时在途请求仍持有完整快照（不被中途清空）
  const inFlight = await getSalesOrderIndexStore('jh_t_lru_inflight', loaderFactory());
  for (let index = 0; index < ORDER_INDEX_MAX_SCHEMAS; index += 1) {
    await getSalesOrderIndexStore(`jh_t_lru_pressure_${index}`, loaderFactory());
  }
  assert.equal(orderSearchCacheStats().filter((entry) => entry.kind === 'sales').length, ORDER_INDEX_MAX_SCHEMAS);
  assert.equal(inFlight?.size, rowsPerSchema, '在途请求持有的 store 不能被 LRU 中途清空');
  // v2.1.78：行保留下来是为了让在途请求「读完不崩」，但这个分区已不再被刷新与写后同步维护，
  // 因此必须打上失效标记，让路由选择「重试」而不是相信一个已停止维护的快照
  assert.equal(inFlight?.invalidated, true, '被 LRU 淘汰的分区必须标失效');

  invalidateOrderSearchCache();
  assert.equal(orderSearchCacheStats().length, 0);
});

// ---------------------------------------------------------------------------------------------
// v2.1.78：快照失效标记（invalidated）——清空 / 淘汰 / 加载失败置位，成功提交后解除
// ---------------------------------------------------------------------------------------------

test('invalidated：清空或加载失败后置位，一次成功加载提交后解除', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  assert.equal(store.invalidated, false, '新建的 store 尚未失效');
  assert.equal(await store.ensure(), true);
  assert.equal(store.invalidated, false);

  store.release();
  assert.equal(store.invalidated, true, 'release 后必须置失效（在途请求不能继续相信这份快照）');
  assert.equal(store.size, 0);
  // 同一对象再次加载成功 = 行按指纹重新提交，失效必须解除；否则一次失败/降级后的恢复会永久 503
  assert.equal(await store.ensure(), true);
  assert.equal(store.invalidated, false, '成功提交新行后失效标记必须解除');
  assert.equal(store.size, 1);

  // 加载失败 → 失效；冷却结束后的成功加载 → 解除
  let failOnce = true;
  const flakyLoader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('boom');
      }
      return { maxUpdatedAt: 1000, count: 1, itemCount: 1 };
    },
    loadAll: async () => [{ id: 'a' } as unknown as SalesOrderIndexEntry],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  let clock = 0;
  const flaky = new OrderIndexStore<SalesOrderIndexEntry>({ loader: flakyLoader, now: () => clock, failureCooldownMs: 500 });
  assert.equal(await flaky.ensure(), false);
  assert.equal(flaky.invalidated, true, '加载失败即失效（已解密行也已清空）');
  clock += 600;
  assert.equal(await flaky.ensure(), true);
  assert.equal(flaky.invalidated, false, '冷却后的成功加载必须解除失效，否则恢复后永远 503');
});

test('invalidateOrderSearchCache：在途请求持有的 store 在备份恢复后被标失效', async () => {
  invalidateOrderSearchCache();
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 2000 }]);
  const inFlight = await getSalesOrderIndexStore('jh_t_invalid', fake.loader);
  assert.ok(inFlight);
  assert.equal(inFlight.invalidated, false);
  assert.equal(inFlight.size, 2);

  // 整表覆盖后的备份恢复：注册表清掉、行清空，并且在途请求手里的对象也被标失效
  invalidateOrderSearchCache('jh_t_invalid');
  assert.equal(inFlight.invalidated, true, '在途 store 必须能看出快照已作废');
  assert.equal(inFlight.size, 0);
  assert.equal(orderSearchCacheStats().filter((entry) => entry.schema === 'jh_t_invalid').length, 0);

  // 其他账套不受影响（按 schema 分区）
  const other = await getSalesOrderIndexStore('jh_t_invalid_other', fake.loader);
  assert.ok(other);
  invalidateOrderSearchCache('jh_t_invalid');
  assert.equal(other.invalidated, false, '清理一个账套不得影响其他账套的在途快照');
  invalidateOrderSearchCache();
});

test('v2.1.78：大命中集合只认本次请求的索引快照，快照失效或排序条数不符一律 503', () => {
  const squash = (text: string) => text.replace(/\s+/g, ' ');
  const sales = readFileSync('src/app/api/sales/route.ts', 'utf8');
  const purchases = readFileSync('src/app/api/purchases/route.ts', 'utf8');
  const salesFlat = squash(sales);
  const purchaseFlat = squash(purchases);

  // 销售：只接受 resolveSalesOrderMatch 交回的同一份快照，且已被清空/淘汰也不算数
  assert.ok(
    salesFlat.includes('indexMatch && !indexMatch.store.invalidated && indexMatch.store.size > 0 ? indexMatch.store : null'),
    'bigMatchStore 必须是本次请求的快照，且排除失效/空快照',
  );
  // 列表分支：缺失 / 失效 / 排序条数不符，三条都要 503
  assert.ok(
    salesFlat.includes('if (!bigMatchStore || bigMatchStore.invalidated || ordered.length !== ids.length) {'),
    '列表分支缺少统一的 503 守卫',
  );
  assert.ok(
    salesFlat.includes("error: '检索索引已刷新，请重试' }, { status: 503 });"),
    '列表/导出分支必须返回同一句 503 提示',
  );
  // CSV 导出分支：与列表同一份快照，且不允许「少行的 CSV」
  const csvStart = sales.indexOf("if (sp.get('export') === 'csv')");
  const csvEnd = sales.indexOf('const orderBy: Prisma.SalesOrderOrderByWithRelationInput[] = sortCustomerInMemory');
  assert.ok(csvStart > 0 && csvEnd > csvStart, 'CSV 导出分支必须存在');
  const csv = squash(sales.slice(csvStart, csvEnd));
  assert.ok(csv.includes('if (!bigMatchStore || bigMatchStore.invalidated) {'), 'CSV 导出必须校验快照失效');
  assert.ok(csv.includes('if (ordered.length !== ids.length) {'), 'CSV 导出必须校验排序条数与命中条数一致');
  assert.equal((csv.match(/检索索引已刷新/g) ?? []).length, 2, 'CSV 导出分支的两处异常都必须返回同一句 503 提示');
  assert.ok(csv.includes('exportRows = await fetchRowsInIdOrder('), 'CSV 导出仍走分块回查');

  // 采购：不再重取另一份 store，也不再返回未排序 ids
  const purchaseImportEnd = purchases.indexOf("from '@/lib/order-search-cache'");
  assert.ok(purchaseImportEnd > 0);
  assert.equal(
    purchases.slice(Math.max(0, purchaseImportEnd - 400), purchaseImportEnd).includes('getPurchaseOrderIndexStore'),
    false,
    '采购路由不得再从注册表重取一份索引快照',
  );
  assert.equal(
    purchaseFlat.includes('store ? sortPurchaseOrderIdsInIndexOrder(store, ids) : ids'),
    false,
    '没有 store 时直接返回未排序 ids 的写法必须删掉',
  );
  assert.ok(purchaseFlat.includes('const store = indexMatch?.store ?? null;'));
  assert.ok(purchaseFlat.includes("if (!store || store.invalidated) { return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 }); }"), '采购大命中分支必须在开头校验快照');
  assert.ok(purchaseFlat.includes('if (!store || store.invalidated || ordered.length !== ids.length) {'));
  assert.ok(purchaseFlat.includes('const ordered = sortPurchaseOrderIdsInIndexOrder(store, ids);'), '排序必须无条件在本次快照上完成');
});

// ---------------------------------------------------------------------------------------------
// 写后失效登记表
// ---------------------------------------------------------------------------------------------

test('登记表：单据级写入按主键登记，明细级写入按 order_id 登记', () => {
  clearOrderIndexDirty('t1');
  noteOrderIndexWrite('t1', 'SalesOrder', 'update', { where: { id: 'o1' }, data: {} }, { id: 'o1' });
  assert.deepEqual(orderIndexDirtySnapshot('t1', 'sales').ids, ['o1']);

  noteOrderIndexWrite('t1', 'SalesOrderItem', 'updateMany', { where: { orderId: 'o2' }, data: {} }, { count: 2 });
  assert.deepEqual(orderIndexDirtySnapshot('t1', 'sales').ids.sort(), ['o1', 'o2']);

  // 明细自己的主键不是索引键：不会被误当成父单据 ID
  noteOrderIndexWrite('t1', 'SalesOrderItem', 'update', { where: { id: 'item-x' }, data: {} }, { id: 'item-x', orderId: 'o3' });
  const snapshot = orderIndexDirtySnapshot('t1', 'sales');
  assert.deepEqual(snapshot.ids.sort(), ['o1', 'o2', 'o3']);
  assert.equal(snapshot.ids.includes('item-x'), false);

  // 无法确定受影响单据（按商品批量回写）→ 全量重载
  noteOrderIndexWrite('t1', 'SalesOrderItem', 'updateMany', { where: { productId: 'p1' }, data: {} }, { count: 9 });
  assert.equal(orderIndexDirtySnapshot('t1', 'sales').full, true);
  clearOrderIndexDirty('t1');
});

test('登记表：账套相互隔离，销账只影响本账套本分类', () => {
  clearOrderIndexDirty();
  noteOrderIndexWrite('t1', 'SalesOrder', 'create', {}, { id: 'o1' });
  noteOrderIndexWrite('t2', 'SalesOrder', 'create', {}, { id: 'o2' });
  noteOrderIndexWrite('t1', 'PurchaseOrder', 'create', {}, { id: 'p1' });

  assert.deepEqual(orderIndexDirtySnapshot('t1', 'sales').ids, ['o1']);
  assert.deepEqual(orderIndexDirtySnapshot('t2', 'sales').ids, ['o2']);
  assert.deepEqual(orderIndexDirtySnapshot('t1', 'purchase').ids, ['p1']);

  ackOrderIndexDirty('t1', 'sales', orderIndexDirtySnapshot('t1', 'sales').version);
  assert.deepEqual(orderIndexDirtySnapshot('t1', 'sales').ids, []);
  assert.deepEqual(orderIndexDirtySnapshot('t2', 'sales').ids, ['o2'], 't2 的登记不受影响');
  clearOrderIndexDirty();
});

test('登记表：ID 数量超过上限时降级为全量重载（有界内存）', () => {
  clearOrderIndexDirty('t3');
  const many = Array.from({ length: 5000 }, (_, index) => `o-${index}`);
  noteOrderIndexWrite('t3', 'SalesOrder', 'updateMany', { where: { id: { in: many } } }, { count: many.length });
  const snapshot = orderIndexDirtySnapshot('t3', 'sales');
  assert.equal(snapshot.full, true);
  assert.equal(snapshot.ids.length, 0);
  clearOrderIndexDirty('t3');
});

// ---------------------------------------------------------------------------------------------
// 安全边界：账套名校验、不编译正则、不输出明文
// ---------------------------------------------------------------------------------------------

test('非法账套名被拒绝（fail-closed），不建立任何索引', async () => {
  await assert.rejects(() => invalidateThenMatch('public; DROP SCHEMA public CASCADE'));
  await assert.rejects(() => invalidateThenMatch(''));
  await assert.rejects(() => invalidateThenMatch('jh_t_Bad-Name'));
  await assert.rejects(() => invalidateThenMatch('a'.repeat(200)));
});

async function invalidateThenMatch(schema: string) {
  const { matchSalesOrderIds } = await import('../src/lib/order-search-cache');
  return matchSalesOrderIds(schema, { remark: 'x' });
}

test('索引模块与登记表：不编译用户输入为正则、不打印业务字段', () => {
  for (const path of ['src/lib/order-search-cache.ts', 'src/lib/order-index-dirty.ts']) {
    const source = readFileSync(path, 'utf8');
    assert.doesNotMatch(source, /new RegExp|RegExp\(/, `${path} 不得把查询条件编译成正则`);
    assert.doesNotMatch(source, /console\.(log|warn|error|info|debug)/, `${path} 不得打印日志（可能含明文）`);
  }
});

test('索引只暴露命中 ID 与汇总金额：不返回明文字段', async () => {
  const { matchSalesOrderIds, sumSalesOrderAmounts } = await import('../src/lib/order-search-cache');
  assert.equal(typeof matchSalesOrderIds, 'function');
  assert.equal(typeof sumSalesOrderAmounts, 'function');
  const stats = orderSearchCacheStats();
  for (const item of stats) {
    assert.deepEqual(Object.keys(item).sort(), ['kind', 'rows', 'schema', 'unavailableReason']);
  }
  invalidateOrderSearchCache();
});

test('路由把敏感权限传入条件构造函数（静态兜底：备注条件不得绕过 canViewRemark）', () => {
  const sales = readFileSync('src/app/api/sales/route.ts', 'utf8');
  assert.match(sales, /buildSalesOrderMatchCriteria\(\{[\s\S]{0,240}?canViewRemark/);
  assert.match(sales, /const indexMatch = encryptedCriteria \? await resolveSalesOrderMatch\(searchSchema, encryptedCriteria\) : null/);
  const purchases = readFileSync('src/app/api/purchases/route.ts', 'utf8');
  assert.match(purchases, /buildPurchaseOrderMatchCriteria\(\{ remark, itemRemark, spec, skuCode, productIds: itemProductIds, canViewRemark \}\)/);
  assert.match(purchases, /await resolvePurchaseOrderMatch\(auth\.user\.tenantSchema, encryptedCriteria\)/);
  // 备注条件只能由构造函数 / 回填函数产生：路由里不得再把 remark 直接写进密文 where
  assert.equal((sales.match(/where\.remark = /g) ?? []).length, 0);
  assert.doesNotMatch(sales, /itemConditions\.remark = /);
  assert.match(sales, /buildSalesEncryptedWhereFallback\(/);
  assert.match(purchases, /buildPurchaseItemWhere\(/);
});

test('索引不可用时完整回填密文条件（P1：明细条件不得被静默丢弃）', () => {
  const full = buildSalesEncryptedWhereFallback({
    remark: ' 催货 ', itemRemark: ' 划痕 ', trackingNo: 'SF1', spec: '不锈钢', skuCode: 'SKU-1', barcode: '6901',
    canViewRemark: true, productIds: ['p1', 'p2'],
  });
  assert.deepEqual(full.order, {
    remark: { contains: '催货', mode: 'insensitive' },
    trackingNo: { contains: 'SF1', mode: 'insensitive' },
  });
  assert.deepEqual(full.item, {
    productId: { in: ['p1', 'p2'] },
    spec: { contains: '不锈钢', mode: 'insensitive' },
    skuCode: { contains: 'SKU-1', mode: 'insensitive' },
    barcode: { contains: '6901', mode: 'insensitive' },
    remark: { contains: '划痕', mode: 'insensitive' },
  });

  // 只看规格 / 货号 / 条码 / 行备注：一个都不能少
  const itemOnly = buildSalesEncryptedWhereFallback({
    remark: '', itemRemark: '行备注', trackingNo: '', spec: '规格', skuCode: 'SKU', barcode: '69', canViewRemark: true,
  });
  assert.deepEqual(Object.keys(itemOnly.item).sort(), ['barcode', 'remark', 'skuCode', 'spec']);
  assert.deepEqual(itemOnly.order, {});

  // 无敏感备注权限：备注 / 行备注条件彻底丢弃（与旧路径「筛选被忽略」一致），其余条件保留
  const denied = buildSalesEncryptedWhereFallback({
    remark: '催货', itemRemark: '行备注', trackingNo: '', spec: '不锈钢', skuCode: '', barcode: '', canViewRemark: false,
  });
  assert.deepEqual(denied.order, {});
  assert.deepEqual(denied.item, { spec: { contains: '不锈钢', mode: 'insensitive' } });

  // 商品名称零命中：必须保留空 IN（退化成「不带这个条件」会多返回数据）
  const noProduct = buildSalesEncryptedWhereFallback({
    remark: '', itemRemark: '', trackingNo: '', spec: '', skuCode: '', barcode: '', canViewRemark: true, productIds: [],
  });
  assert.deepEqual(noProduct.item, { productId: { in: [] } });
  // 没有使用商品名称条件时不生成 productId（否则会被误当成零行）
  assert.deepEqual(buildSalesEncryptedWhereFallback({
    remark: '', itemRemark: '', trackingNo: '', spec: '', skuCode: '', barcode: '', canViewRemark: true,
  }).item, {});
});

test('列表路由的分支守卫：命中集合为空 / 索引不可用 / 仅状态条件', () => {
  const sales = readFileSync('src/app/api/sales/route.ts', 'utf8');
  const purchases = readFileSync('src/app/api/purchases/route.ts', 'utf8');
  const squash = (text: string) => text.replace(/\s+/g, ' ');

  // 命中集合非空且不大时：与明文条件相与后交给 SQL（总数/分页/排序仍是数据库语义）
  assert.ok(squash(sales).includes('matchedOrderIds.length <= ORDER_INDEX_INLINE_MAX_IDS ? { AND: [where, { id: { in: matchedOrderIds } }] }'));
  assert.ok(squash(purchases).includes('{ AND: [baseWhere, { id: { in: matchedOrderIds } }] }'));

  // 索引不可用时必须回到带密文条件的旧 where（不能默默放弃筛选）：
  // 回填的调用点只能由 !matchedOrderIds 守卫，不能再套在「索引未覆盖明细条件」里
  assert.equal(sales.includes('if (!indexCoversItemFilter) {'), false, '回填不得再被 !indexCoversItemFilter 包住');
  const fallbackStart = sales.indexOf('if (!matchedOrderIds) {');
  assert.ok(fallbackStart > 0);
  const fallback = sales.slice(fallbackStart, fallbackStart + 900);
  assert.ok(fallback.includes('buildSalesEncryptedWhereFallback({'));
  assert.ok(fallback.includes('Object.assign(where, fallback.order)'));
  assert.ok(fallback.includes('Object.assign(itemConditions, fallback.item)'));
  assert.ok(squash(purchases).includes('matchedOrderIds === null ? (buildPurchaseRemarkWhere(remark, canViewRemark)'));
  assert.ok(squash(purchases).includes('...(fallbackItemWhere && Object.keys(fallbackItemWhere).length > 0 ? { items: { some: fallbackItemWhere } } : {})'));
  // 商品名称零命中时不用索引，走旧路径得到零行（不得退化成不筛选）
  // 商品名称 / 税收编码 / 条码解析出的商品 ID 与密文条件的组合不变：零命中一律走旧路径得到零行
  assert.ok(squash(sales).includes('const criteriaResult = (productName || taxCode) && itemProductIds?.length === 0 ? null : buildSalesOrderMatchCriteria({'));
  assert.ok(squash(purchases).includes('const criteriaResult = (productName || barcode) && itemProductIds?.length === 0 ? null : buildPurchaseOrderMatchCriteria({'));

  // CSV 导出与列表共用同一个 where（scopedWhere 由 where 派生），条件保留才不会被导出多返回
  assert.ok(squash(sales).includes('const scopedWhere: Prisma.SalesOrderWhereInput | null = matchedOrderIds === null ? where :'));
  assert.ok(squash(sales).includes('exportRows = await prisma.salesOrder.findMany({ where: scopedWhere, orderBy: exportOrderBy })'));

  // 「仅状态条件」快捷路径必须把每一条明文条件都排除在外，且不能用于客户名排序
  const statusOnly = squash(sales.slice(sales.indexOf('const plainStatusOnly'), sales.indexOf('const plainStatusOnly') + 500));
  for (const guard of ['!sortCustomerInMemory', '!q', '!startDate', '!endDate', '!customerId', '!customerName', '!salespersonId',
    '!salespersonName', '!creatorId', '!creatorName', '!paymentStatus', '!invoiceStatus', '!orderType']) {
    assert.ok(statusOnly.includes(guard), `仅状态快捷路径缺少守卫 ${guard}`);
  }
  assert.ok(squash(sales).includes("notEquals: !status && hideVoided ? 'VOIDED' : undefined"));
  // v2.1.78：采购大命中集合的快照已在分支开头校验（缺失/失效直接 503），这里只判明文条件
  assert.ok(squash(purchases).includes('if (!q && !startDate && !endDate)'));
});

test('登记表：超过 8 个账套时被淘汰的未销账登记转为全量重载（不静默丢变更）', () => {
  clearOrderIndexDirty();
  for (let index = 0; index < 9; index += 1) {
    markOrderIndexDirty(`jh_t_dirty_${index}`, 'sales', [`o-${index}`]);
  }
  // 第一个账套的槽位已被淘汰，但它的写入不能就这样消失：下一次查询必须全量重载
  const evicted = orderIndexDirtySnapshot('jh_t_dirty_0', 'sales');
  assert.equal(evicted.full, true);
  assert.deepEqual(evicted.ids, []);
  // 销账后恢复正常（不会永久强制全量）
  ackOrderIndexDirty('jh_t_dirty_0', 'sales', evicted.version);
  assert.equal(orderIndexDirtySnapshot('jh_t_dirty_0', 'sales').full, false);
  // 还在表里的账套不受影响
  assert.deepEqual(orderIndexDirtySnapshot('jh_t_dirty_8', 'sales').ids, ['o-8']);
  clearOrderIndexDirty();
});

test('事务未结束时不允许并发查询把写后失效登记提前销账', () => {
  clearOrderIndexDirty('jh_t_tx');
  markOrderIndexDirty('jh_t_tx', 'sales', ['o1']);
  const snapshot = orderIndexDirtySnapshot('jh_t_tx', 'sales');
  beginOrderIndexTransaction('jh_t_tx');
  ackOrderIndexDirty('jh_t_tx', 'sales', snapshot.version);
  assert.deepEqual(orderIndexDirtySnapshot('jh_t_tx', 'sales').ids, ['o1'], '提交前销账会让这次写入永远进不了索引');
  endOrderIndexTransaction('jh_t_tx');
  ackOrderIndexDirty('jh_t_tx', 'sales', snapshot.version);
  assert.deepEqual(orderIndexDirtySnapshot('jh_t_tx', 'sales').ids, [], '事务结束后可以正常销账');
  clearOrderIndexDirty('jh_t_tx');
});
