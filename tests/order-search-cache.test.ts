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
  MAX_FILTER_TERM_LENGTH,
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
import {
  ackOrderIndexDirty,
  clearOrderIndexDirty,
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
  return { ...entry, ...overrides };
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

test('备注排序：空备注按 NULL 处理（asc 在后、desc 在前）', () => {
  const rows = [
    salesEntry(0, { remark: 'b 备注' }),
    salesEntry(1, { remark: '' }),
    salesEntry(2, { remark: 'a 备注' }),
  ];
  const store = new FixedStore(rows);
  const ids = rows.map((r) => r.id);
  assert.deepEqual(sortSalesOrderIdsInIndexOrder(store, ids, { field: 'remark', direction: 'asc' }), [rows[2].id, rows[0].id, rows[1].id]);
  assert.deepEqual(sortSalesOrderIdsInIndexOrder(store, ids, { field: 'remark', direction: 'desc' }), [rows[1].id, rows[0].id, rows[2].id]);
});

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
  let snapshot = { version: 0, full: false, ids: [] as string[] };
  let acked: number | null = null;
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader: fake.loader,
    dirty: { snapshot: () => snapshot, ack: (version) => { acked = version; } },
  });
  await store.ensure();

  // 只改明细：父表 updated_at 不变，只能靠写后失效发现
  fake.rows.set('b', { id: 'b', updatedAt: 1500 });
  snapshot = { version: 5, full: false, ids: ['b'] };
  await store.ensure();
  assert.equal(fake.calls.byIds, 1);
  assert.equal(fake.calls.all, 1);
  assert.equal(acked, 5);

  // 删除：定点重读拿不到行 → 从索引移除，不再返回已删除单据
  snapshot = { version: 6, full: false, ids: ['a'] };
  fake.rows.delete('a');
  await store.ensure();
  assert.equal(store.get('a'), undefined);
  assert.deepEqual(Array.from(store.values()).map((row) => row.id), ['b']);
});

test('登记为全量时重载全表', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }]);
  let snapshot = { version: 1, full: false, ids: [] as string[] };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader, dirty: { snapshot: () => snapshot, ack: () => {} } });
  await store.ensure();
  snapshot = { version: 2, full: true, ids: [] };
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
  assert.match(purchases, /buildPurchaseOrderMatchCriteria\(\{ remark, canViewRemark \}\)/);
  assert.match(purchases, /await resolvePurchaseOrderMatch\(auth\.user\.tenantSchema, encryptedCriteria\)/);
  // 备注条件只能由构造函数产生：路由里不得再把 remark 直接写进密文 where（降级路径除外）
  assert.equal((sales.match(/where\.remark = /g) ?? []).length, 1);
});

test('列表路由的分支守卫：命中集合为空 / 索引不可用 / 仅状态条件', () => {
  const sales = readFileSync('src/app/api/sales/route.ts', 'utf8');
  const purchases = readFileSync('src/app/api/purchases/route.ts', 'utf8');
  const squash = (text: string) => text.replace(/\s+/g, ' ');

  // 命中集合非空且不大时：与明文条件相与后交给 SQL（总数/分页/排序仍是数据库语义）
  assert.ok(squash(sales).includes('matchedOrderIds.length <= ORDER_INDEX_INLINE_MAX_IDS ? { AND: [where, { id: { in: matchedOrderIds } }] }'));
  assert.ok(squash(purchases).includes('{ AND: [baseWhere, { id: { in: matchedOrderIds } }] }'));

  // 索引不可用时必须回到带密文条件的旧 where（不能默默放弃筛选）
  const fallback = sales.slice(sales.indexOf('if (!matchedOrderIds) {'), sales.indexOf('if (!matchedOrderIds) {') + 1200);
  assert.ok(fallback.includes('where.remark = { contains: remark, mode: \'insensitive\' }'));
  assert.ok(fallback.includes('itemConditions.remark = { contains: itemRemark, mode: \'insensitive\' }'));
  assert.ok(squash(purchases).includes('matchedOrderIds === null ? (buildPurchaseRemarkWhere(remark, canViewRemark)'));

  // 「仅状态条件」快捷路径必须把每一条明文条件都排除在外，且不能用于客户名排序
  const statusOnly = squash(sales.slice(sales.indexOf('const plainStatusOnly'), sales.indexOf('const plainStatusOnly') + 500));
  for (const guard of ['!sortCustomerInMemory', '!q', '!startDate', '!endDate', '!customerId', '!customerName', '!salespersonId',
    '!salespersonName', '!creatorId', '!creatorName', '!paymentStatus', '!invoiceStatus', '!orderType']) {
    assert.ok(statusOnly.includes(guard), `仅状态快捷路径缺少守卫 ${guard}`);
  }
  assert.ok(squash(sales).includes("notEquals: !status && hideVoided ? 'VOIDED' : undefined"));
  assert.ok(squash(purchases).includes('if (store && !q && !startDate && !endDate)'));
});
