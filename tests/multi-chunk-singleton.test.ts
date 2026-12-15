import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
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
  type OrderIndexLoader,
  type PurchaseOrderIndexEntry,
  type SalesOrderIndexEntry,
} from '../src/lib/order-search-cache';
import { invalidateSearchCache } from '../src/lib/search-cache';

/**
 * 多 chunk 单例验证（v2.1.79）
 *
 * Next.js 生产构建会把同一个 `src/lib/*.ts` 打进多个路由 chunk，每个 chunk 是**独立的模块实例**
 * （各自一份模块作用域、各自一份模块级 const）。写入路由与查询路由常常落在不同 chunk：
 * 若登记表 / 索引注册表 / 商品客户缓存是模块级变量，写后失效与 `invalidate*` 就会打在另一份状态上。
 *
 * 本测试用「同一份源码的第二个模块实例」模拟第二个打包 chunk：把源文件复制成另一个模块路径
 * （`.mts`，避免被 tsconfig 的 `**\/*.ts` 收进类型检查），再动态 import。两个实例之间只能通过
 * `globalThis` 共享状态——这正是生产构建里 chunk 之间唯一可靠的共享面。
 *
 * 清理：临时目录在 finally 里删除，不留在仓库里（每次运行都重建，避免拿到上一次的陈旧副本）。
 */

const COPY_DIR = path.resolve('tests/.chunk-instances');

const SOURCES: Record<'orderIndexDirty' | 'orderSearchCache' | 'searchCache', string> = {
  orderIndexDirty: 'src/lib/order-index-dirty.ts',
  orderSearchCache: 'src/lib/order-search-cache.ts',
  searchCache: 'src/lib/search-cache.ts',
};

function prepareSecondChunk(): void {
  rmSync(COPY_DIR, { recursive: true, force: true });
  mkdirSync(COPY_DIR, { recursive: true });
  for (const [key, relative] of Object.entries(SOURCES)) {
    cpSync(relative, path.join(COPY_DIR, `${key}.mts`));
  }
}

async function importSecondChunk(key: keyof typeof SOURCES): Promise<Record<string, unknown>> {
  // 不同的模块路径 = 不同的模块实例（独立模块作用域），等价于第二个打包 chunk
  return (await import(pathToFileURL(path.join(COPY_DIR, `${key}.mts`)).href)) as Record<string, unknown>;
}

function emptyLoader<E>(): OrderIndexLoader<E> {
  return {
    fingerprint: async () => ({ maxUpdatedAt: 0, count: 0, itemCount: 0 }),
    loadAll: async () => [],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
}

test('登记表 / 事务计数 / 索引注册表 / 商品客户缓存都挂在 globalThis 上（两个 chunk 共享同一份状态）', async () => {
  prepareSecondChunk();
  try {
    const secondDirty = await importSecondChunk('orderIndexDirty');
    const secondCache = await importSecondChunk('orderSearchCache');
    const secondSearch = await importSecondChunk('searchCache');

    // ---------------------------------------------------------------- 1. 写后失效登记表
    const schema = 'jh_t_chunk_probe';
    clearOrderIndexDirty(schema);
    markOrderIndexDirty(schema, 'sales', ['chunk-o1']);
    assert.deepEqual(
      (secondDirty.orderIndexDirtySnapshot as typeof orderIndexDirtySnapshot)(schema, 'sales').ids,
      ['chunk-o1'],
      'A chunk 登记的脏单据必须被 B chunk 看到（否则列表/导出返回修改前的旧命中）',
    );

    // 事务计数：B chunk 里开着的事务，必须让 A chunk 的销账无效
    (secondDirty.beginOrderIndexTransaction as typeof beginOrderIndexTransaction)(schema);
    const snapshot = orderIndexDirtySnapshot(schema, 'sales');
    ackOrderIndexDirty(schema, 'sales', snapshot.version);
    assert.deepEqual(
      orderIndexDirtySnapshot(schema, 'sales').ids,
      ['chunk-o1'],
      '其他 chunk 正在提交的事务同样要挡住销账（提交前读不到未提交写入）',
    );
    (secondDirty.endOrderIndexTransaction as typeof endOrderIndexTransaction)(schema);
    ackOrderIndexDirty(schema, 'sales', snapshot.version);
    assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], '事务结束后可以正常销账');

    // ---------------------------------------------------------------- 2. 单据索引注册表
    const salesStore = await getSalesOrderIndexStore(schema, emptyLoader<SalesOrderIndexEntry>());
    assert.ok(salesStore, '空账套应能建起索引');
    const secondSalesStore = await (
      secondCache.getSalesOrderIndexStore as typeof getSalesOrderIndexStore
    )(schema, emptyLoader<SalesOrderIndexEntry>());
    assert.equal(secondSalesStore, salesStore, '两个 chunk 必须命中同一份 sales 分区，而不是各建一份');

    const purchaseStore = await getPurchaseOrderIndexStore(schema, emptyLoader<PurchaseOrderIndexEntry>());
    assert.ok(purchaseStore, '空账套应能建起采购索引');
    const secondPurchaseStore = await (
      secondCache.getPurchaseOrderIndexStore as typeof getPurchaseOrderIndexStore
    )(schema, emptyLoader<PurchaseOrderIndexEntry>());
    assert.equal(secondPurchaseStore, purchaseStore, '两个 chunk 必须命中同一份 purchase 分区');

    assert.ok(
      orderSearchCacheStats().some((entry) => entry.schema === schema && entry.kind === 'sales'),
      '索引注册表里能看到该账套',
    );
    // 备份恢复 / 账套销毁在任意 chunk 调用都必须清掉真正那份解密索引
    (secondCache.invalidateOrderSearchCache as typeof invalidateOrderSearchCache)(schema);
    assert.equal(
      orderSearchCacheStats().some((entry) => entry.schema === schema),
      false,
      'B chunk 的 invalidateOrderSearchCache 必须清掉 A chunk 建的索引（否则解密明文会留在进程里）',
    );
    assert.equal(salesStore.invalidated, true, '被清掉的分区要标记失效，在途请求据此重试');
    assert.equal(purchaseStore.invalidated, true);    clearOrderIndexDirty(schema);

    // ---------------------------------------------------------------- 3. 商品 / 客户 / 供应商缓存
    const holder = (globalThis as unknown as {
      __jhErpSearchCache?: {
        productCaches: Map<string, unknown>;
        customerCaches: Map<string, unknown>;
        supplierCaches: Map<string, unknown>;
        customerRankCache: Map<string, unknown>;
      };
    }).__jhErpSearchCache;
    assert.ok(holder, '缓存必须挂在 globalThis.__jhErpSearchCache 上');
    assert.equal(
      (secondSearch as unknown as { __probe?: unknown }).__probe,
      undefined,
      '第二个实例确实是另一个模块作用域（没有共享的模块级导出）',
    );
    // 模拟 A chunk 已经加载过该账套的商品/客户/供应商索引
    const seeded = { rows: new Map(), maxUpdatedAt: 0, count: -1, loadedAt: 0, refreshing: null };
    holder.productCaches.set(schema, seeded);
    holder.customerCaches.set(schema, seeded);
    holder.supplierCaches.set(schema, seeded);
    holder.customerRankCache.set(schema, { version: 'seeded', rank: new Map() });
    // B chunk 的 invalidateSearchCache 必须清掉这些条目
    (secondSearch.invalidateSearchCache as typeof invalidateSearchCache)(schema);
    assert.equal(holder.productCaches.has(schema), false, 'B chunk 必须清到 A chunk 的商品解密缓存');
    assert.equal(holder.customerCaches.has(schema), false);
    assert.equal(holder.supplierCaches.has(schema), false);
    assert.equal(holder.customerRankCache.has(schema), false, '客户名次缓存同样要跟着失效');

    // 反过来：A chunk 的 invalidate 也要清掉 B chunk 写入的条目
    holder.productCaches.set(schema, seeded);
    invalidateSearchCache(schema);
    assert.equal(holder.productCaches.has(schema), false, 'A chunk 的 invalidateSearchCache 作用于同一份状态');
  } finally {
    rmSync(COPY_DIR, { recursive: true, force: true });
  }
});

test('三个模块的共享状态都注册在固定的 globalThis 键上（生产构建跨 chunk 唯一共享面）', () => {
  prepareSecondChunk();
  try {
    const holder = globalThis as unknown as Record<string, unknown>;
    assert.ok(holder.__jhErpOrderIndexDirty, 'order-index-dirty 必须挂在 __jhErpOrderIndexDirty');
    assert.ok(holder.__jhErpOrderSearchCache, 'order-search-cache 必须挂在 __jhErpOrderSearchCache');
    assert.ok(holder.__jhErpSearchCache, 'search-cache 必须挂在 __jhErpSearchCache');
    // 与 prisma.ts 的连接池 / 异步上下文同一命名风格，便于运维排查时一处看清
    assert.ok(holder.__jhErpPrismaPool, 'prisma 连接池同样挂在 globalThis（既有行为不变）');
  } finally {
    rmSync(COPY_DIR, { recursive: true, force: true });
  }
});
