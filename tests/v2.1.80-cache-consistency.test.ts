import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ackOrderIndexDirty,
  beginOrderIndexTransaction,
  clearOrderIndexDirty,
  endOrderIndexTransaction,
  markOrderIndexDirty,
  orderIndexDirtySnapshot,
} from '../src/lib/order-index-dirty';
import {
  getPurchaseOrderIndexStore,
  getSalesOrderIndexStore,
  invalidateOrderSearchCache,
  orderSearchCacheStats,
  OrderIndexStore,
  toSalesOrderIndexEntry,
  type OrderIndexLoader,
  type PurchaseOrderIndexEntry,
  type SalesOrderIndexEntry,
} from '../src/lib/order-search-cache';
import {
  getCustomerSearchRows,
  getProductSearchRows,
  getSupplierSearchRows,
  invalidateSearchCache,
} from '../src/lib/search-cache';
import { purgeTenantRuntimeCaches } from '../src/lib/tenant';

/**
 * v2.1.80：四类「缓存与提交边界」缺陷的回归验证
 *
 * 1. 事务提交窗口：刷新在事务内取快照、在 COMMIT 之后才销账 → 登记被清，写入永远进不了索引；
 * 2. 备份导入 / 系统初始化是整表替换，指纹（max(updated_at) + count）看不出「旧时间戳回填」与
 *    明细级变化 → 路由必须在提交后显式清缓存，refreshProducts/Customers/Suppliers 的 needFull
 *    也要把「最大 updated_at 比水位更旧」算进去（否则增量 gte 永远读不到那些行）；
 * 3. 账套归档后商品/客户/供应商解密索引与单据解密索引仍是常驻内存明文 → 必须一起清；
 * 4. 计划运行时设置与 PDF 渲染调度器是模块级单例 → Next.js 多 chunk 各一份，必须挂 globalThis。
 */

// ---------------------------------------------------------------------------------------------
// 1. 事务提交窗口（endOrderIndexTransaction 与 refresh() 的 ack 交错）
// ---------------------------------------------------------------------------------------------

test('事务内取快照、事务结束后才销账：ack 被拒绝、登记保留（销售与进货各自独立）', () => {
  const schema = 'jh_t_tx_window_registry';

  for (const kind of ['sales', 'purchase'] as const) {
    clearOrderIndexDirty(schema);
    beginOrderIndexTransaction(schema); // Tx1 BEGIN
    markOrderIndexDirty(schema, kind, [`o-${kind}`]);
    const snapshot = orderIndexDirtySnapshot(schema, kind);
    assert.equal(snapshot.openTransactions, 1, `${kind}：快照必须带上取得时的未结束事务数`);
    assert.deepEqual(snapshot.ids, [`o-${kind}`]);

    endOrderIndexTransaction(schema); // COMMIT 确认完成，计数归零
    // 只比版本（旧写法）时这一刻已经看不到未结束事务，登记会被清掉
    ackOrderIndexDirty(schema, kind, snapshot.version, snapshot.openTransactions);
    assert.deepEqual(
      orderIndexDirtySnapshot(schema, kind).ids,
      [`o-${kind}`],
      `${kind}：事务内取得的快照读不到未提交写入，不能为它销账（否则这次写入永远进不了索引）`,
    );

    // 事务外重新取快照 → 读到已提交数据后才能销账
    const fresh = orderIndexDirtySnapshot(schema, kind);
    assert.equal(fresh.openTransactions, 0);
    ackOrderIndexDirty(schema, kind, fresh.version, fresh.openTransactions);
    assert.deepEqual(orderIndexDirtySnapshot(schema, kind).ids, [], `${kind}：事务外可以正常销账`);
  }
  clearOrderIndexDirty(schema);
});

test('登记槽位被淘汰（只剩 overflow 全量标记）时，快照同样带走提交代次', () => {
  clearOrderIndexDirty();
  // 撑满追踪上限并挤出第一个账套，制造 overflow
  for (let index = 0; index < 10; index += 1) {
    markOrderIndexDirty(`jh_t_overflow_${index}`, 'sales', [`o-${index}`]);
  }
  const schema = 'jh_t_overflow_0';
  const evicted = orderIndexDirtySnapshot(schema, 'sales');
  assert.equal(evicted.full, true, '被淘汰账套的未销账写入降级为「必须全量重载」');
  beginOrderIndexTransaction(schema);
  const during = orderIndexDirtySnapshot(schema, 'sales');
  assert.equal(during.openTransactions, 1, 'overflow 分支同样要带提交代次（没有 state 可以加版本号）');
  endOrderIndexTransaction(schema);
  ackOrderIndexDirty(schema, 'sales', during.version, during.openTransactions);
  assert.equal(
    orderIndexDirtySnapshot(schema, 'sales').full,
    true,
    '事务内取到的 overflow 快照不能把「必须全量重载」清掉',
  );
  clearOrderIndexDirty();
});

type SalesRowFixture = { id: string; updatedAt: number; itemRemark: string };

function salesRow(rows: Map<string, SalesRowFixture>, id: string): SalesOrderIndexEntry {
  const row = rows.get(id)!;
  return toSalesOrderIndexEntry({
    id: row.id,
    orderNo: `XSD-${row.id}`,
    orderDate: new Date(1_760_000_000_000),
    createdAt: new Date(1_760_000_000_000),
    status: 'COMPLETED',
    orderType: 'SALE',
    paymentStatus: 'UNPAID',
    invoiceStatus: 'UNINVOICED',
    printStatus: 'UNPRINTED',
    receivableAmount: 1,
    receivedAmount: 0,
    unpaidAmount: 1,
    remark: null,
    trackingNo: null,
    items: [{ productId: 'p1', spec: '规格', skuCode: 'SKU-1', barcode: '6900000000001', remark: row.itemRemark }],
  });
}

test('并发查询在事务内读到提交前的明细行、COMMIT 之后才销账：索引不能丢掉这次写入', async () => {
  const schema = 'jh_t_tx_window_store';
  clearOrderIndexDirty(schema);

  // 只改明细（SalesOrderItem 没有 updated_at）：父表 updated_at 与行数都不变，指纹看不出任何变化，
  // 唯一能发现它的路径就是写后失效登记 → 按 ID 定点重读。
  const rows = new Map<string, SalesRowFixture>([['o1', { id: 'o1', updatedAt: 5_000, itemRemark: '旧行备注' }]]);
  let commitPending = true;
  const calls = { all: 0, since: 0, byIds: 0 };

  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => ({ maxUpdatedAt: 5_000, count: 1, itemCount: 1 }),
    loadAll: async () => {
      calls.all += 1;
      return Array.from(rows.keys()).map((id) => salesRow(rows, id));
    },
    loadSince: async () => {
      calls.since += 1;
      return [];
    },
    loadByIds: async (ids: readonly string[]) => {
      calls.byIds += 1;
      // 这一次读是在 Tx1 COMMIT 之前发出的：读到的是提交前的行
      const stale = ids.filter((id) => rows.has(id)).map((id) => salesRow(rows, id));
      if (commitPending) {
        commitPending = false;
        // 读取已经返回之后 COMMIT 才落地，Prisma 在此刻释放事务计数 —— 正是竞态的交错点
        rows.set('o1', { id: 'o1', updatedAt: 5_000, itemRemark: '新行备注' });
        endOrderIndexTransaction(schema);
      }
      return stale;
    },
  };

  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader,
    dirty: {
      snapshot: () => orderIndexDirtySnapshot(schema, 'sales'),
      ack: (snapshot) => ackOrderIndexDirty(schema, 'sales', snapshot.version, snapshot.openTransactions),
    },
  });

  await store.ensure(); // 冷启动全量加载
  assert.equal(store.get('o1')?.items[0]?.remark, '旧行备注');

  beginOrderIndexTransaction(schema); // Tx1 BEGIN
  markOrderIndexDirty(schema, 'sales', ['o1']); // 事务内改明细备注

  // Q1：快照在事务内取得，读到的还是提交前的行；随后 COMMIT + 释放计数
  await store.ensure();
  assert.equal(calls.byIds, 1);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, ['o1'], '事务内的快照不能销账');
  assert.equal(store.get('o1')?.items[0]?.remark, '旧行备注', 'Q1 当然读不到未提交的写入');

  // Q2：下一次查询重新取快照，读到已提交的数据后销账
  await store.ensure();
  assert.equal(store.get('o1')?.items[0]?.remark, '新行备注', 'COMMIT 之后必须补齐这次明细写入');
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], '读到已提交数据后才能销账');
  clearOrderIndexDirty(schema);
});

test('生产适配器把快照的提交代次交给 ack（写成死代码会让上面的保护静默失效）', () => {
  const source = readFileSync('src/lib/order-search-cache.ts', 'utf8');
  assert.equal(
    [...source.matchAll(/ack: \(snapshot\) => ackOrderIndexDirty\(safe, '(sales|purchase)', snapshot\.version, snapshot\.openTransactions\)/g)].length,
    2,
    '销售与进货两个分区都要把 openTransactions 一起交回',
  );
  assert.equal([...source.matchAll(/this\.options\.dirty\?\.ack\(dirty\)/g)].length, 1, '销账要交回整份快照');
});

// ---------------------------------------------------------------------------------------------
// 2. 指纹更旧的「整表替换」必须全量重载（备份导入 / 系统初始化）
// ---------------------------------------------------------------------------------------------

type AnyRow = { id: string; updatedAt: Date } & Record<string, unknown>;

/** 假客户端：指纹由当前行算（max(updated_at), count），findMany 记录是否带了 where */
function fakeSearchClient(store: { rows: AnyRow[] }) {
  const calls: Array<{ where?: unknown }> = [];
  const delegate = {
    async findMany(args: { where?: unknown } = {}) {
      calls.push({ where: args.where });
      return store.rows;
    },
  };
  return {
    calls,
    store,
    client: {
      async $queryRawUnsafe() {
        const max = store.rows.reduce((latest, row) => Math.max(latest, row.updatedAt.getTime()), 0);
        return [{ m: max > 0 ? new Date(max) : null, c: store.rows.length }];
      },
      product: delegate,
      customer: delegate,
      supplier: delegate,
    },
  };
}

function productRow(id: string, updatedAt: number, name = `商品-${id}`): AnyRow {
  return {
    id,
    name,
    spec: `规格-${id}`,
    pinyin: 'sp',
    skuCode: `SKU-${id}`,
    barcode: `690${id}`,
    brand: '品牌',
    category: '分类',
    supplierName: '供应商',
    weight: '1kg',
    origin: '广东',
    taxCode: 'TAX',
    remark: null,
    isActive: true,
    updatedAt: new Date(updatedAt),
    variants: [],
  };
}

function customerRow(id: string, updatedAt: number, name = `客户-${id}`): AnyRow {
  return {
    id,
    name,
    pinyin: 'kh',
    phone: '13800000000',
    contact: '联系人',
    address: null,
    paymentTerms: null,
    remark: null,
    isActive: true,
    updatedAt: new Date(updatedAt),
  };
}

function supplierRow(id: string, updatedAt: number, name = `供应商-${id}`): AnyRow {
  return {
    id,
    name,
    pinyin: 'gys',
    phone: '13900000000',
    contact: '联系人',
    isActive: true,
    updatedAt: new Date(updatedAt),
  };
}

type SearchCacheCase = {
  label: string;
  schema: string;
  load: (schema: string, client: unknown) => Promise<Array<{ id: string; name: string }>>;
  row: (id: string, updatedAt: number, name?: string) => AnyRow;
};

/**
 * v2.2.11：注入事务 client 的刷新只作用于克隆副本，不再回写进程级共享缓存（事务回滚后，
 * 未提交的行不能留在全局索引里）。这些用例验证的是 needFull / 增量的判定，所以这里手动把
 * 「上一次查询看到的快照」登记成共享基线，等价于期间有一次非事务查询刷新过缓存。
 */
function seedSharedBaseline(
  testCase: SearchCacheCase,
  entries: Array<{ id: string }>,
  maxUpdatedAt: number,
): void {
  const registry = (globalThis as unknown as {
    __jhErpSearchCache: {
      productCaches: Map<string, unknown>;
      customerCaches: Map<string, unknown>;
      supplierCaches: Map<string, unknown>;
    };
  }).__jhErpSearchCache;
  const map = testCase.label === '商品'
    ? registry.productCaches
    : testCase.label === '客户'
      ? registry.customerCaches
      : registry.supplierCaches;
  map.set(testCase.schema, {
    rows: new Map(entries.map((entry) => [(entry as { id: string }).id, entry])),
    maxUpdatedAt,
    count: entries.length,
    loadedAt: Date.now(),
    refreshing: null,
    generation: 0,
    backgroundReload: null,
  });
}

const SEARCH_CACHE_CASES: SearchCacheCase[] = [
  {
    label: '商品',
    schema: 'jh_t_needfull_products',
    load: (schema, client) => getProductSearchRows(schema, client as never),
    row: productRow,
  },
  {
    label: '客户',
    schema: 'jh_t_needfull_customers',
    load: (schema, client) => getCustomerSearchRows(schema, client as never),
    row: customerRow,
  },
  {
    label: '供应商',
    schema: 'jh_t_needfull_suppliers',
    load: (schema, client) => getSupplierSearchRows(schema, client as never),
    row: supplierRow,
  },
];

test('备份导入把旧 updated_at 的行写回（总行数不变）时全量重载，而不是让增量路径漏行', async () => {
  for (const testCase of SEARCH_CACHE_CASES) {
    invalidateSearchCache(testCase.schema);
    const store = {
      rows: [testCase.row('a', 3_000), testCase.row('b', 2_000), testCase.row('c', 1_000)],
    };
    const fake = fakeSearchClient(store);
    const initial = await testCase.load(testCase.schema, fake.client);
    assert.deepEqual(initial.map((entry) => entry.id).sort(), ['a', 'b', 'c'], `${testCase.label}：冷启动全量加载`);
    seedSharedBaseline(testCase, initial, 3_000);

    // 模拟全量备份导入：三行都被替换成「更旧」的版本（行数不变，最大 updated_at 反而变小）
    store.rows = [
      testCase.row('a', 500, `导入-${testCase.label}-a`),
      testCase.row('b', 400, `导入-${testCase.label}-b`),
      testCase.row('c', 300, `导入-${testCase.label}-c`),
    ];
    const refreshed = await testCase.load(testCase.schema, fake.client);
    assert.equal(
      fake.calls[fake.calls.length - 1]?.where,
      undefined,
      `${testCase.label}：最大 updated_at 比水位旧 → 必须整表重载（不能只查 gte 水位）`,
    );
    assert.deepEqual(
      refreshed.map((entry) => entry.name).sort(),
      [`导入-${testCase.label}-a`, `导入-${testCase.label}-b`, `导入-${testCase.label}-c`].sort(),
      `${testCase.label}：导入后的行必须进入索引`,
    );
    seedSharedBaseline(testCase, refreshed, 500);

    // 之后恢复正常增量：新行带着更晚的 updated_at → 只跑增量查询
    const callsBefore = fake.calls.length;
    store.rows = [...store.rows, testCase.row('d', 90_000, `新增-${testCase.label}-d`)];
    const incremental = await testCase.load(testCase.schema, fake.client);
    assert.notEqual(fake.calls[fake.calls.length - 1]?.where, undefined, `${testCase.label}：水位正常前进时走增量`);
    assert.equal(fake.calls.length, callsBefore + 1, `${testCase.label}：增量只发一条明细查询`);
    assert.ok(incremental.some((entry) => entry.name === `新增-${testCase.label}-d`));
    invalidateSearchCache(testCase.schema);
  }
});

test('行数变多但最大 updated_at 没有前进（新增行带着旧时间戳）时同样全量重载', async () => {
  for (const testCase of SEARCH_CACHE_CASES) {
    invalidateSearchCache(testCase.schema);
    const store = { rows: [testCase.row('a', 3_000), testCase.row('b', 2_000)] };
    const fake = fakeSearchClient(store);
    await testCase.load(testCase.schema, fake.client);

    // 例如从旧备份里补回来的行：行数 +1，但它的 updated_at 落在水位之内（gte 水位读不到它）
    store.rows = [...store.rows, testCase.row('z', 1_500, `补回-${testCase.label}-z`)];
    const refreshed = await testCase.load(testCase.schema, fake.client);
    assert.equal(fake.calls[fake.calls.length - 1]?.where, undefined, `${testCase.label}：必须整表重载`);
    assert.ok(
      refreshed.some((entry) => entry.name === `补回-${testCase.label}-z`),
      `${testCase.label}：补回的行必须进入索引（增量 gte 水位会漏掉它）`,
    );
    invalidateSearchCache(testCase.schema);
  }
});

const integrationDatabaseUrl = process.env.TEST_DATABASE_URL;
const canRunIntegration = Boolean(
  integrationDatabaseUrl && (process.env.DATA_ENCRYPTION_KEY || '').trim().length >= 32,
);

test(
  '真库：整表回填旧 updated_at 后，商品索引必须看到回填后的名称（增量 gte 水位会漏行）',
  { skip: !canRunIntegration },
  async (context) => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = integrationDatabaseUrl;
    const { getPrismaForSchema, disconnectTenantPrisma } = await import('../src/lib/prisma');
    // v2.2.78（F4）：src/lib/prisma.ts 在模块求值时就会按当时的 DATABASE_URL 构造 publicPrisma 连接池；
    // 测试文件顶层静态 import 了 search-cache / order-search-cache / tenant（都会间接 import prisma），
    // 仅设 TEST_DATABASE_URL（不设 DATABASE_URL）时该池拿到的是空连接串（回落到 localhost:5432）。
    // 这里先丢弃按旧环境建好的 public 池，再用刚写入的测试库连接串重建，保证真库用例连到 TEST_DATABASE_URL。
    await disconnectTenantPrisma('public');
    const db = getPrismaForSchema('public');
    const token = `nf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ids = [`${token}-p1`, `${token}-p2`];
    try {
      const others = await db.product.count({ where: { id: { notIn: ids } } });
      if (others > 0) {
        // 只有「整表都被替换」才会让步进阈值比水位旧；共享库里别的行会抬高 max(updated_at)，跳过而不是假通过
        context.skip(`products 表里已有 ${others} 行其它数据，无法构造整表回填场景`);
        return;
      }
      await db.product.createMany({
        data: [
          { id: ids[0], name: `${token} 原商品一`, pinyin: 'sp', stockQty: 0 },
          { id: ids[1], name: `${token} 原商品二`, pinyin: 'sp', stockQty: 0 },
        ],
      });
      invalidateSearchCache('public');
      const before = await getProductSearchRows('public');
      assert.ok(before.some((entry) => entry.id === ids[0] && entry.name === `${token} 原商品一`), '冷启动全量加载');

      // 模拟备份导入：名称被加密写入（走 Prisma 扩展），updated_at 回退到一小时前（行数不变）
      await db.product.updateMany({ where: { id: { in: ids } }, data: { name: `${token} 导入商品` } });
      await db.$executeRawUnsafe(
        'UPDATE products SET updated_at = now() - interval \'1 hour\' WHERE id = ANY($1::text[])',
        ids,
      );

      const after = await getProductSearchRows('public');
      assert.deepEqual(
        after.filter((entry) => entry.id === ids[0] || entry.id === ids[1]).map((entry) => entry.name),
        [`${token} 导入商品`, `${token} 导入商品`],
        '最大 updated_at 比水位旧时必须整表重载，否则回填的行永远读不到（列表搜索会漏行）',
      );
    } finally {
      await db.product.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
      invalidateSearchCache('public');
      const leftover = await db.product.count({ where: { id: { in: ids } } }).catch(() => -1);
      try {
        assert.equal(leftover, 0, '测试数据必须 0 残留');
      } finally {
        // F4：先完成残留校验再恢复环境变量；原值为 undefined 时必须删除，
        // 不能赋值 undefined（Node 会把它转成字符串 "undefined"）。
        if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previousDatabaseUrl;
        await db.$disconnect().catch(() => {});
      }
    }
  },
);

test('备份导入与系统初始化在事务提交后显式清缓存（连同写后失效登记）', () => {
  const routes = [
    { file: 'src/app/api/settings/backup/import/route.ts', lastWriteInTransaction: "action: 'DATA_RESTORE'" },
    { file: 'src/app/api/settings/system-init/route.ts', lastWriteInTransaction: "action: 'SYSTEM_RESET'" },
  ];
  for (const route of routes) {
    const source = readFileSync(route.file, 'utf8');
    assert.match(source, /import \{ invalidateSearchCache \} from '@\/lib\/search-cache';/, `${route.file} 必须引入商品/客户/供应商缓存清理`);
    assert.match(source, /import \{ invalidateOrderSearchCache \} from '@\/lib\/order-search-cache';/, `${route.file} 必须引入单据索引清理`);

    const transactionIndex = source.indexOf('await prisma.$transaction');
    const searchIndex = source.indexOf('invalidateSearchCache(currentSchema)');
    const orderIndex = source.indexOf('invalidateOrderSearchCache(currentSchema)');
    assert.ok(transactionIndex > 0, `${route.file} 必须有恢复/重置事务`);
    assert.ok(searchIndex > transactionIndex, `${route.file}：清缓存必须在事务提交（await 返回）之后`);
    assert.ok(orderIndex > transactionIndex, `${route.file}：清单据索引必须在事务提交之后`);

    // 事务内最后一次写入（审计日志）之后才清：不能写在事务回调里（回滚后索引已白清）
    const lastWriteIndex = source.indexOf(route.lastWriteInTransaction, transactionIndex);
    assert.ok(lastWriteIndex > 0 && searchIndex > lastWriteIndex, `${route.file}：清缓存必须在事务内最后一次写入之后`);
    // 两处清理必须紧靠在一起（商品索引与单据索引不能只清一半）
    assert.equal(orderIndex - searchIndex < 400, true, `${route.file}：两处缓存清理要写在一起`);
  }

  // 导入路由在事务失败分支里先 return：清缓存只落在成功那条路径上
  const importSource = readFileSync('src/app/api/settings/backup/import/route.ts', 'utf8');
  const importTransaction = importSource.indexOf('await prisma.$transaction');
  const firstCatch = importSource.slice(importTransaction).search(/\} catch (\([^)]*\) )?\{/);
  assert.ok(firstCatch > 0, '导入路由应有事务失败分支');
  assert.ok(
    importSource.indexOf('invalidateSearchCache(currentSchema)') > importTransaction + firstCatch,
    '导入失败（已回滚）时不能清缓存，清理要写在失败分支之后',
  );

  // 单据索引清理本身必须连带清掉写后失效登记
  const orderCacheSource = readFileSync('src/lib/order-search-cache.ts', 'utf8');
  const invalidateBody = orderCacheSource.slice(orderCacheSource.indexOf('export function invalidateOrderSearchCache'));
  assert.match(invalidateBody, /clearOrderIndexDirty\(schema\);/, '清单据索引时必须同时清写后失效登记');
});

// ---------------------------------------------------------------------------------------------
// 3. 账套归档清理进程内全部缓存与脏表
// ---------------------------------------------------------------------------------------------

test('归档账套后商品/客户/供应商索引、单据索引与写后失效登记全部清空', async () => {
  const schema = 'jh_t_archive_purge';
  invalidateSearchCache(schema);
  clearOrderIndexDirty(schema);

  const holder = (globalThis as unknown as {
    __jhErpSearchCache?: {
      productCaches: Map<string, unknown>;
      customerCaches: Map<string, unknown>;
      supplierCaches: Map<string, unknown>;
      customerRankCache: Map<string, unknown>;
    };
  }).__jhErpSearchCache;
  assert.ok(holder, '搜索缓存必须挂在 globalThis.__jhErpSearchCache 上');

  const productFake = fakeSearchClient({ rows: [productRow('p1', 1_000)] });
  const customerFake = fakeSearchClient({ rows: [customerRow('c1', 1_000)] });
  const supplierFake = fakeSearchClient({ rows: [supplierRow('s1', 1_000)] });
  await getProductSearchRows(schema, productFake.client as never);
  await getCustomerSearchRows(schema, customerFake.client as never);
  await getSupplierSearchRows(schema, supplierFake.client as never);
  holder.customerRankCache.set(schema, { version: 'seeded', rank: new Map() });
  assert.equal(holder.productCaches.has(schema), true);
  assert.equal(holder.customerCaches.has(schema), true);
  assert.equal(holder.supplierCaches.has(schema), true);

  const emptyLoader = <E>(): OrderIndexLoader<E> => ({
    fingerprint: async () => ({ maxUpdatedAt: 0, count: 0, itemCount: 0 }),
    loadAll: async () => [],
    loadSince: async () => [],
    loadByIds: async () => [],
  });
  const salesStore = await getSalesOrderIndexStore(schema, emptyLoader<SalesOrderIndexEntry>());
  const purchaseStore = await getPurchaseOrderIndexStore(schema, emptyLoader<PurchaseOrderIndexEntry>());
  assert.ok(salesStore && purchaseStore);
  markOrderIndexDirty(schema, 'sales', ['o-1']);
  markOrderIndexDirty(schema, 'purchase', ['p-1']);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, ['o-1']);

  purgeTenantRuntimeCaches(schema);

  assert.equal(holder.productCaches.has(schema), false, '商品解密索引必须清掉（明文不能留在进程里）');
  assert.equal(holder.customerCaches.has(schema), false, '客户解密索引必须清掉');
  assert.equal(holder.supplierCaches.has(schema), false, '供应商解密索引必须清掉');
  assert.equal(holder.customerRankCache.has(schema), false, '客户名次缓存同样要清');
  assert.equal(orderSearchCacheStats().some((entry) => entry.schema === schema), false, '单据索引分区必须移除');
  assert.equal(salesStore.invalidated, true, '被清掉的分区要标记失效，在途请求据此重试');
  assert.equal(purchaseStore.invalidated, true);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], '写后失效登记必须清空');
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'purchase').ids, []);
  assert.equal(orderIndexDirtySnapshot(schema, 'sales').full, false);
});

test('archiveTenantSchema 在断开连接池之后立即清缓存，再执行归档', () => {
  const source = readFileSync('src/lib/tenant.ts', 'utf8');
  const body = source.slice(source.indexOf('export async function archiveTenantSchema'));
  const disconnectIndex = body.indexOf('await disconnectTenantPrisma(schemaName);');
  const purgeIndex = body.indexOf('purgeTenantRuntimeCaches(schemaName);');
  const archiveIndex = body.indexOf('archiveTenantSchemaRemote(schemaName)');
  assert.ok(disconnectIndex > 0 && purgeIndex > disconnectIndex, '断开连接池之后立即清缓存');
  assert.ok(archiveIndex > purgeIndex, '清缓存要在归档之前（归档后 schema 已不可读）');

  // 清理函数本身三处都要清（不依赖 invalidateOrderSearchCache 的内部实现）
  const purgeBody = source.slice(source.indexOf('export function purgeTenantRuntimeCaches'));
  assert.match(purgeBody, /invalidateSearchCache\(schemaName\);/);
  assert.match(purgeBody, /invalidateOrderSearchCache\(schemaName\);/);
  assert.match(purgeBody, /clearOrderIndexDirty\(schemaName\);/);
});

// ---------------------------------------------------------------------------------------------
// 4. 最后两处模块级单例挂到 globalThis（多 chunk 共享同一份状态）
// ---------------------------------------------------------------------------------------------

const COPY_DIR = path.resolve('tests/.chunk-instances-2180');

const CHUNK_SOURCES: Record<'platformRuntimeSettings' | 'pdfRenderLimiter', string> = {
  platformRuntimeSettings: 'src/lib/platform-runtime-settings.ts',
  pdfRenderLimiter: 'src/lib/pdf-render-limiter.ts',
};

/**
 * 复制成第二个模块实例（独立模块作用域 = 第二个打包 chunk）。
 * `platform-runtime-settings` 用的是相对导入，复制到别的目录后要改写成指向源目录。
 */
function prepareSecondChunk(): void {
  rmSync(COPY_DIR, { recursive: true, force: true });
  mkdirSync(COPY_DIR, { recursive: true });
  for (const [key, relative] of Object.entries(CHUNK_SOURCES)) {
    const source = readFileSync(relative, 'utf8').replace(/from '\.\/([A-Za-z0-9._-]+)'/g, "from '../../src/lib/$1'");
    writeFileSync(path.join(COPY_DIR, `${key}.mts`), source);
  }
}

async function importSecondChunk(key: keyof typeof CHUNK_SOURCES): Promise<Record<string, unknown>> {
  // 不同的模块路径 = 不同的模块实例（独立模块作用域），等价于第二个打包 chunk
  return (await import(pathToFileURL(path.join(COPY_DIR, `${key}.mts`)).href)) as Record<string, unknown>;
}

test('平台运行时设置与 PDF 调度器在第二个 chunk 里共享同一份状态', async () => {
  prepareSecondChunk();
  try {
    const secondSettings = await importSecondChunk('platformRuntimeSettings');
    const secondLimiter = await importSecondChunk('pdfRenderLimiter');

    const holder = globalThis as unknown as {
      __jhErpPlatformRuntimeSettings?: { cached: unknown; pending: unknown; generation: number };
      __jhErpPdfRenderScheduler?: unknown;
    };

    // ---------------------------------------------------------------- 平台运行时设置
    assert.ok(holder.__jhErpPlatformRuntimeSettings, '运行时设置缓存必须挂在 __jhErpPlatformRuntimeSettings');
    // A chunk 已经缓存过一份设置（模拟另一条路由 chunk 读到的是旧值）
    holder.__jhErpPlatformRuntimeSettings.cached = {
      expiresAt: Date.now() + 60_000,
      settings: { httpAllowedCidrs: '10.0.0.0/8', proxySharedSecretConfigured: false },
      proxySharedSecretHash: null,
      databaseUnavailable: false,
    };
    const generationBefore = holder.__jhErpPlatformRuntimeSettings.generation;
    (secondSettings.invalidatePlatformRuntimeSettingsCache as () => void)();
    assert.equal(
      holder.__jhErpPlatformRuntimeSettings.cached,
      null,
      'B chunk 的失效必须清掉 A chunk 的缓存（否则 HTTP 白名单 / PDF 参数一直用旧值）',
    );
    assert.equal(holder.__jhErpPlatformRuntimeSettings.generation, generationBefore + 1, '代次要前进（在途加载结果据此丢弃）');
    assert.equal(holder.__jhErpPlatformRuntimeSettings.pending, null);

    // 反过来：A chunk 的失效同样作用于 B chunk 读到的状态
    holder.__jhErpPlatformRuntimeSettings.cached = {
      expiresAt: Date.now() + 60_000,
      settings: {},
      proxySharedSecretHash: null,
      databaseUnavailable: false,
    };
    const { invalidatePlatformRuntimeSettingsCache } = await import('../src/lib/platform-runtime-settings');
    invalidatePlatformRuntimeSettingsCache();
    assert.equal(holder.__jhErpPlatformRuntimeSettings.cached, null, 'A chunk 的失效作用于同一份状态');

    // ---------------------------------------------------------------- PDF 渲染调度器
    type Scheduler = {
      acquire: (identity: { tenantId: string; userId: string }) => Promise<{ release: () => void }>;
      configure: (options: Record<string, number>) => void;
      readonly stats: { running: number; queued: number };
    };
    const { getPdfRenderScheduler } = await import('../src/lib/pdf-render-limiter');
    const fromA = getPdfRenderScheduler() as unknown as Scheduler;
    const fromB = (secondLimiter.getPdfRenderScheduler as () => Scheduler)();
    assert.equal(fromB, fromA, '两个 chunk 必须拿到同一个调度器（否则并发上限与每用户限流各算各的）');
    assert.equal(holder.__jhErpPdfRenderScheduler, fromA, '单例必须注册在 __jhErpPdfRenderScheduler 上');

    // 跨实例的租约计数：B 取得的渲染名额必须计入 A 看到的 stats
    const lease = await fromB.acquire({ tenantId: 'jh_t_chunk_probe', userId: 'u1' });
    assert.equal(fromA.stats.running, 1, '在 B chunk 取得的渲染名额，A chunk 的排队与上限判定必须看得到');
    lease.release();
    assert.equal(fromA.stats.running, 0);
  } finally {
    rmSync(COPY_DIR, { recursive: true, force: true });
  }
});

test('两处单例都注册在固定的 globalThis 键上，且不再有模块级单例变量', () => {
  const holder = globalThis as unknown as Record<string, unknown>;
  assert.ok(holder.__jhErpPlatformRuntimeSettings, 'platform-runtime-settings 必须挂在 __jhErpPlatformRuntimeSettings');
  assert.ok(holder.__jhErpPdfRenderScheduler, 'pdf-render-limiter 必须挂在 __jhErpPdfRenderScheduler');

  const limiterSource = readFileSync('src/lib/pdf-render-limiter.ts', 'utf8');
  assert.equal(/^let sharedScheduler/m.test(limiterSource), false, '不能再留模块级 sharedScheduler（每个 chunk 会各建一份）');

  const settingsSource = readFileSync('src/lib/platform-runtime-settings.ts', 'utf8');
  for (const variable of ['let cachedRuntimeSettings', 'let pendingRuntimeSettings', 'let runtimeSettingsGeneration']) {
    assert.equal(settingsSource.includes(variable), false, `不能再留模块级 ${variable}`);
  }
});
