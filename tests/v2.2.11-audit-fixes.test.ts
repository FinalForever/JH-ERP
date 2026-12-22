// v2.2.11 回归：本批 10 项里的服务端 / Web 部分（第 2、3、4、9、10 项）
//
// 2.  `OrderIndexStore`：后台全量校正回调遇到在途前台刷新（refreshing）直接丢弃旧快照；
//     `refresh()` 回报「这一轮是否真的提交」，因代次变化放弃时 `ensure()` 不再误报可用（健康分区补一次）。
// 3.  `search-cache.ts`：事务内刷新只作用在克隆副本上，绝不写回进程级共享缓存；
//     三个 refresh 入口 / 每个 await 之后校验归属与代次；客户排行只回写当前登记的 state。
// 4.  `POST /api/sales/import`：低于进货价权限闸门提前到写库前的预检（命中即 403，一张单都不写），
//     事务内的抛错收窄为「第一批就撞上」，已有批次提交时改走 207 + 审计日志。
// 9.  `SalesOrderDetailView`：无 `sales.view` 不拉详情、不渲染「查看历史单据」。
// 10. `SalesOrderListView`：无 `sales.view` 跳过 fetchOrders 与 facets，隐藏筛选区并给出空态引导。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  OrderIndexStore,
  type OrderIndexLoader,
  type SalesOrderIndexEntry,
} from '../src/lib/order-search-cache';
import { getProductSearchRows, type ProductSearchEntry } from '../src/lib/search-cache';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type FakeRow = { id: string; updatedAt: number };

function row(item: FakeRow): SalesOrderIndexEntry {
  return { id: item.id, updatedAt: item.updatedAt, items: [] } as unknown as SalesOrderIndexEntry;
}

// ================================================================ 2. OrderIndexStore 代次与可用性

test('v2.2.11 #2 后台校正不打断在途前台刷新：旧快照丢弃，前台那一轮照常提交并销账', async () => {
  let clock = 1_000_000;
  let fingerprint: { maxUpdatedAt: number; count: number; itemCount: number } = {
    maxUpdatedAt: 1000,
    count: 1,
    itemCount: 0,
  };
  const backgroundGate = deferred();
  const foregroundGate = deferred();
  const foregroundStarted = deferred();
  let loadAllCalls = 0;
  let fingerprintCalls = 0;
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      fingerprintCalls += 1;
      // 首轮全量与「排后台校正」那一次直接返回；前台增量那一轮先卡住，
      // 等后台校正回来后再放行（模拟两者同时在途）
      if (fingerprintCalls === 3) {
        foregroundStarted.resolve();
        await backgroundGate.promise;
        await foregroundGate.promise;
      }
      return fingerprint;
    },
    loadAll: async () => {
      loadAllCalls += 1;
      // 第二次 loadAll 是周期校正：卡住，等前台刷新在途时再回来
      if (loadAllCalls === 2) await backgroundGate.promise;
      return loadAllCalls === 2 ? [row({ id: 'bg-old', updatedAt: 900 })] : [row({ id: 'a', updatedAt: 1000 })];
    },
    loadSince: async () => [row({ id: 'b', updatedAt: 2000 })],
    loadByIds: async () => [],
  };
  const acked: unknown[] = [];
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader,
    fullReloadMs: 1000,
    now: () => clock,
    dirty: {
      snapshot: () => ({ version: 0, full: false, ids: [], openTransactions: 0 }),
      ack: (snapshot) => {
        acked.push(snapshot);
      },
    },
  });

  // 首轮全量：提交 a，ack 一次
  assert.equal(await store.ensure(), true);
  assert.deepEqual(Array.from(store.values()).map((entry) => entry.id), ['a']);
  assert.equal(acked.length, 1);

  // 越过周期：这一次刷新排后台校正（loadAll #2 卡在 backgroundGate 上）
  clock += 2000;
  assert.equal(await store.ensure(), true);
  assert.equal(acked.length, 2, '周期校正那一轮本身提交成功（未变化），后台校正还没回来');

  // 前台刷新开始（fingerprint #3 卡住），随后后台校正回来
  const foreground = store.ensure();
  await foregroundStarted.promise;
  const refreshing = (store as unknown as { refreshing: Promise<boolean> | null }).refreshing;
  assert.ok(refreshing, '前台刷新必须在途，测试前提不成立');
  backgroundGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  // 数据水位前进：前台这一轮会走增量拿到 b
  fingerprint = { maxUpdatedAt: 2000, count: 2, itemCount: 0 };
  foregroundGate.resolve();

  assert.equal(await foreground, true, '在途的前台刷新必须能提交，不能被后台旧快照顶掉');
  assert.deepEqual(
    Array.from(store.values()).map((entry) => entry.id).sort(),
    ['a', 'b'],
    '后台那份「开始得更早」的快照不能覆盖前台提交的新行',
  );
  assert.equal(acked.length, 3, '前台这一轮提交后必须销账（旧代码被顶掉后不销账，停在 2）');
  assert.equal(store.status().unavailableReason, null);
});

test('v2.2.11 #2 因代次变化放弃的一轮不再被 ensure 报成可用：健康分区补一次，补不上就如实回报不可用', async () => {
  let fingerprintCalls = 0;
  let delayNextFingerprint = true;
  const gate = deferred();
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      fingerprintCalls += 1;
      if (delayNextFingerprint) {
        delayNextFingerprint = false;
        await gate.promise;
        // 模拟「另一轮刷新已提交」：代次前进，但没有失效标记
        (store as unknown as { stateGeneration: number }).stateGeneration += 1;
      }
      return { maxUpdatedAt: 1000 + fingerprintCalls, count: 1, itemCount: 0 };
    },
    loadAll: async () => [row({ id: 'a', updatedAt: 1000 + fingerprintCalls })],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader });

  const pending = store.ensure();
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();

  assert.equal(await pending, true, '健康分区被并发提交推进代次后要补一次并回报可用');
  assert.equal(fingerprintCalls, 2, '只允许受限重试一次');
  assert.deepEqual(Array.from(store.values()).map((entry) => entry.id), ['a']);
});

test('v2.2.11 #2 已失效的分区不补试：ensure 直接回报不可用', async () => {
  const gate = deferred();
  const started = deferred();
  let fingerprintCalls = 0;
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      fingerprintCalls += 1;
      started.resolve();
      await gate.promise;
      return { maxUpdatedAt: 1000, count: 1, itemCount: 0 };
    },
    loadAll: async () => [row({ id: 'a', updatedAt: 1000 })],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader });

  const pending = store.ensure();
  await started.promise;
  store.release();
  gate.resolve();

  assert.equal(await pending, false);
  assert.equal(fingerprintCalls, 1, '失效分区不能重试');
});

test('v2.2.11 #2 后台校正回调带 refreshing 守卫，refresh 签名回报是否提交', () => {
  const code = codeOnly(read('../src/lib/order-search-cache.ts'));
  assert.match(
    code,
    /if \(generation !== this\.stateGeneration \|\| this\.invalidatedFlag \|\| \(this\.refreshing !== null && this\.refreshing !== scheduledBy\)\) return;/,
    '后台校正遇到在途前台刷新要丢弃旧快照',
  );
  assert.match(code, /private async refresh\(\): Promise<boolean> \{/, 'refresh 要回报是否提交');
  assert.match(code, /return committed === true && this\.unavailableReason === null && !this\.invalidatedFlag;/, 'ensure 只看真正提交的一轮');
  const staleReturns = (code.match(/if \(stale\(\)\) return false;/g) || []).length;
  assert.ok(staleReturns >= 4, `每处 await 之后的代次放弃都要回报 false（实际 ${staleReturns} 处）`);
});

// ================================================================ 3. search-cache 事务副本与归属校验

type Registry = {
  productCaches: Map<string, { rows: Map<string, ProductSearchEntry>; maxUpdatedAt: number; count: number; loadedAt: number; generation: number }>;
};

function productRow(id: string, updatedAt: number) {
  return {
    id,
    name: `商品${id}`,
    spec: '',
    pinyin: '',
    skuCode: '',
    barcode: '',
    isActive: true,
    updatedAt: new Date(updatedAt),
    brand: '',
    category: '',
    supplierName: '',
    weight: '',
    origin: '',
    taxCode: '',
    remark: '',
    variants: [],
  };
}

function fakeTxClient(options: { m: number; c: number; findMany: () => Promise<unknown[]> }) {
  return {
    $queryRawUnsafe: async () => [{ m: new Date(options.m), c: BigInt(options.c) }],
    product: { findMany: options.findMany },
    customer: { findMany: options.findMany },
    supplier: { findMany: options.findMany },
  } as unknown as Parameters<typeof getProductSearchRows>[1];
}

test('v2.2.11 #3 事务内刷新只写克隆副本，进程级共享缓存（行 / 水位 / 代次 / 登记）都不动', async () => {
  const registry = (globalThis as unknown as { __jhErpSearchCache: Registry }).__jhErpSearchCache;
  assert.ok(registry?.productCaches, '检索缓存注册表必须挂在 globalThis 上');

  const schema = `v2211-tx-${Date.now()}`;
  const existing = {
    id: 'shared',
    name: '已有商品',
    spec: '',
    pinyin: '',
    skuCode: '',
    barcode: '',
    isActive: true,
    updatedAt: new Date(100),
    variants: [],
    haystack: '已有商品',
    sortKeys: {},
  } as unknown as ProductSearchEntry;
  const shared = {
    rows: new Map([['shared', existing]]),
    maxUpdatedAt: 100,
    count: 1,
    loadedAt: 1,
    generation: 7,
  };
  registry.productCaches.set(schema, shared as unknown as Registry['productCaches'] extends Map<string, infer V> ? V : never);

  try {
    const rows = await getProductSearchRows(schema, fakeTxClient({
      m: 200,
      c: 2,
      findMany: async () => [productRow('fresh', 200)],
    }));

    assert.deepEqual(rows.map((entry) => entry.id).sort(), ['fresh', 'shared'], '事务内应当看到自己读到的行');
    assert.equal(shared.rows.size, 1, '共享缓存不能被事务写进新行');
    assert.ok(shared.rows.has('shared'));
    assert.equal(shared.maxUpdatedAt, 100, '共享水位不能被事务推进');
    assert.equal(shared.generation, 7, '共享代次不能被事务推进');
    assert.equal(registry.productCaches.get(schema), shared, '登记的分区不能被事务替换');
  } finally {
    registry.productCaches.delete(schema);
  }
});

test('v2.2.11 #3 search-cache：克隆副本、归属 / 代次校验与客户排行回写守卫', () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));

  const ensureFn = sliceBetween(code, 'async function ensureFresh<T>(', 'export async function getProductSearchRows');
  assert.match(ensureFn, /const local = cloneState\(state\);/, '事务内要在克隆副本上刷新');
  assert.match(ensureFn, /detachedStates\.add\(local\);/, '副本要标记为脱离，便于跳过后台校正');
  assert.match(ensureFn, /await refresh\(schema, local, client, localCaches\);/, '刷新只作用于副本');
  assert.match(ensureFn, /return local;/, '结果随本次事务请求返回');
  assert.doesNotMatch(ensureFn, /await refresh\(schema, state, client\);/, '不能在共享 state 上刷新');
  assert.match(ensureFn, /refresh\(schema, s, undefined, caches\)/, '共享刷新要把登记表一起传下去');

  const refreshSignatures: Array<[string, RegExp]> = [
    ['refreshProducts', /caches: Map<string, CacheState<ProductSearchEntry>> = productCaches,/],
    ['refreshCustomers', /caches: Map<string, CacheState<CustomerSearchEntry>> = customerCaches,/],
    ['refreshSuppliers', /caches: Map<string, CacheState<SupplierSearchEntry>> = supplierCaches,/],
  ];
  const bounds: Array<[string, string]> = [
    ['refreshProducts', 'async function refreshCustomers'],
    ['refreshCustomers', 'async function refreshSuppliers'],
    ['refreshSuppliers', 'async function ensureFresh'],
  ];
  for (const [name, signature] of refreshSignatures) {
    const end = bounds.find(([start]) => start === name)?.[1];
    const body = sliceBetween(code, `async function ${name}(`, end);
    assert.match(body, signature, `${name} 要接收登记表以校验归属`);
    assert.match(body, /const current = \(\) => stillCurrent\(caches, schema, state, generation\);/, `${name} 要有归属 / 代次谓词`);
    assert.ok(body.indexOf('if (!current()) return false;') >= 0, `${name} 入口要校验`);
    const guards = (body.match(/if \(!current\(\)\) return false;/g) || []).length;
    assert.ok(guards >= 3, `${name} 每个 await 之后都要校验（实际 ${guards} 处）`);
    // v2.2.12：刷新要把「是否真的提交到这份 state」回报给 ensureFresh（否则无效刷新会被当成可用快照）
    assert.match(body, /\n  return true;\n\}/, `${name} 成功提交要回报 true`);
    assert.match(body, /scheduleBackgroundReload\(caches, schema, state,/, `${name} 的后台校正要用传入的登记表`);
    assert.match(body, /if \(!detachedStates\.has\(state\)\) \{/, `${name} 的脱离副本不排后台校正`);
  }

  const ranks = sliceBetween(code, 'export async function customerNameRanks');
  assert.match(
    ranks,
    /if \(customerCaches\.get\(schema\) === state\) touchSchemaCache\(customerRankCache, schema, \{ version, rank \}\);/,
    '客户排行只回写当前登记的 state',
  );
});

// ================================================================ 4. 销售单导入：低价开单权限闸门提前

test('v2.2.11 #4 低价开单在写库前的预检里整表判完，命中即 403 且一张单都不写', () => {
  const code = codeOnly(read('../src/app/api/sales/import/route.ts'));

  assert.match(code, /let belowPurchaseLineNo: number \| null = null;/, '预检要记录第一条低价行');
  const precheck = sliceBetween(code, 'let belowPurchaseLineNo', 'if (preErrors.length) {');
  assert.ok(
    precheck.indexOf('const isSale =') < precheck.indexOf('for (const it of g.items) {'),
    'isSale 要提到明细循环之前（预检里的每一行都要用）',
  );
  assert.match(
    precheck,
    /else if \(applyLedger && isSale && !canBelowPurchase && belowPurchaseLineNo === null\) \{/,
    '只在「同步扣库存/欠款 + 销售单 + 无低价权限」时预检',
  );
  assert.match(precheck, /firstBelowPurchaseLineNo\(\s*\[\{/, '预检用同一份判定函数');
  assert.match(precheck, /unitRate: preUnit\.rate,/, '换算率必须参与判定（按箱开单不能误判）');
  assert.match(precheck, /purchasePrice: match\.purchasePrice,/, '进货价取档案值');
  assert.match(precheck, /g\.discountPercent,/, '整单折扣要参与判定');

  const permission403 = code.indexOf('new BelowPurchasePriceError(belowPurchaseLineNo).message');
  const validation400 = code.indexOf('rowErrors: preErrors }, { status: 400 }');
  assert.ok(permission403 > 0 && permission403 < validation400, '权限 403 要排在数据 400 之前');
  assert.ok(code.indexOf('let createdOrders = 0;') > permission403, '预检必须发生在任何事务之前');
});

test('v2.2.11 #4 事务内的低价抛错只放行「第一批就撞上」，已有批次提交时走 207 + 审计日志', () => {
  const code = codeOnly(read('../src/app/api/sales/import/route.ts'));
  assert.match(
    code,
    /if \(err instanceof BelowPurchasePriceError && committedBatches === 0\) throw err;/,
    '只有一张单都没提交时才能整份 403',
  );
  assert.doesNotMatch(
    code,
    /if \(err instanceof BelowPurchasePriceError\) throw err;/,
    '无条件的整份 403 会把已提交批次藏起来',
  );
  // 走到 failedBatch 分支后：审计日志 + partial=committedBatches>0 + 207
  const afterLoop = sliceBetween(code, 'const auditSummary =', 'if (failedBatch) {');
  assert.match(afterLoop, /await writeAuditLog\(\{/, '任何失败回报前都要写审计日志');
  const partial = sliceBetween(code, 'if (failedBatch) {', 'return NextResponse.json({\n      partial: false,');
  assert.match(partial, /const partial = committedBatches > 0;/, '部分成功要如实回报');
  assert.match(partial, /status: partial \? 207 : 400/, '已提交批次时回 207');
});

// ================================================================ 9. SalesOrderDetailView 权限门控

test('v2.2.11 #9 无 sales.view 不拉详情接口，也不渲染「查看历史单据」', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderDetailView.tsx'));
  assert.match(code, /const canViewSales = hasUserPermission\(currentUser, 'sales\.view'\);/, '要有 sales.view 开关');

  const effect = sliceBetween(code, 'setOrder(initialOrder);', 'const sync = () => setColumns');
  assert.match(effect, /if \(!canViewSales\) return/, '无权限直接返回，不发详情请求');
  const guardAt = effect.indexOf('if (!canViewSales) return');
  const fetchAt = effect.indexOf('loadDocumentDetailById(');
  assert.ok(guardAt >= 0 && fetchAt > guardAt, '闸门要在 fetch 之前');
  assert.match(effect, /\}, \[initialOrder, canViewSales\]\);/, '权限变化要重跑 effect');

  const historyButton = sliceBetween(code, '{canViewSales && (', '查看历史单据');
  assert.match(historyButton, /onClick=\{onOpenHistory\}/, '「查看历史单据」只在有权限时渲染');
});

// ================================================================ 10. SalesOrderListView 权限门控

test('v2.2.11 #10 无 sales.view：跳过列表与 facets 请求、隐藏筛选区、空态给出引导', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));
  assert.match(code, /const canViewSales = hasUserPermission\(currentUser, 'sales\.view'\);/, '要有 sales.view 开关');

  const fetchOrders = sliceBetween(code, 'const fetchOrders = useCallback(async () => {', 'listAbortRef.current?.abort();');
  assert.match(fetchOrders, /if \(!canViewSales\) return;/, '无权限不发列表请求');

  const facets = sliceBetween(code, 'if (!showAdvanced || !canViewSales) return;', '}, [showAdvanced, canViewCustomers, canViewSales]);');
  assert.match(facets, /if \(!showAdvanced \|\| !canViewSales\) return;/, '无权限不拉 facets');
  assert.match(facets, /fetch\('\/api\/sales\?facets=1',\s*\{\s*signal:\s*controller\.signal\s*\}\)/, 'facets 请求要在守卫之后');
  assert.match(
    code,
    /\}, \[showAdvanced, canViewCustomers, canViewSales\]\);/,
    '权限变化要重跑 effect',
  );

  assert.match(code, /\{canViewSales && \(\s*<div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 text-xs min-w-0">/, '无权限隐藏筛选区（外层工具栏容器仍留给新建/导入）');
  assert.match(
    code,
    /'当前账号无查看历史单据权限，可通过上方按钮新增单据'/,
    '空态要给出引导提示',
  );
  assert.match(
    code,
    /canViewSales \? \(loadError \? '加载失败，请点上方的「重试」' : '暂无符合条件的销售单据'\)/,
    '有权限时保持原有空态文案',
  );
});
