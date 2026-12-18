/**
 * 十万级单据 + 十万级明细的「密文检索」基准（口径 B：进程内单请求等价调用）
 *
 * 两类被测路径：
 *  - before：本轮优化前的生产行为 —— Prisma 扩展把满足明文条件的整表读出、逐行解密过滤
 *    （`findMany` / `count` / `aggregate` 同一请求内共用命中集合）；
 *  - after：新路径 —— 内存解密索引解析命中集合，小命中集合交给 SQL `id IN (...)`，
 *    大命中集合在内存索引上排序分页 + 一次参数化 SUM。
 *
 * 两者都包含「当前页整单（含明细/商品/客户/账户）回查」，因此差值就是密文检索本身的成本。
 * 不包含 HTTP / Next 路由 / 鉴权 / JSON 序列化（这些与本次改动无关）。
 *
 * 用法：
 *   DATABASE_URL=... DATA_ENCRYPTION_KEY=... node --expose-gc --import tsx scripts/bench/order-index-bench.mts
 * 环境变量：
 *   BENCH_ORDERS（默认 100000）  BENCH_ITEMS_PER_ORDER（1）  BENCH_ROUNDS（3）
 *   BENCH_PURCHASES（100000）  BENCH_OUT（JSON 输出路径）  BENCH_SKIP_SEED=1 复用已有数据
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

import { enterTenantSchema, getPrismaForSchema } from '../../src/lib/prisma';
import {
  filterPurchaseOrderIdsByStatus,
  filterSalesOrderIdsByStatus,
  getPurchaseOrderIndexStore,
  getSalesOrderIndexStore,
  invalidateOrderSearchCache,
  resolvePurchaseOrderMatch,
  resolveSalesOrderMatch,
  ORDER_INDEX_INLINE_MAX_IDS,
  sortPurchaseOrderIdsInIndexOrder,
  sortSalesOrderIdsInIndexOrder,
  sumPurchaseOrderAmounts,
  sumSalesOrderAmounts,
  type PurchaseOrderMatchCriteria,
  type SalesOrderMatchCriteria,
} from '../../src/lib/order-search-cache';

const SCHEMA = 'public';
const SALES_TOTAL = Number(process.env.BENCH_ORDERS ?? 100_000);
const PURCHASE_TOTAL = Number(process.env.BENCH_PURCHASES ?? 100_000);
const ITEMS_PER_ORDER = Number(process.env.BENCH_ITEMS_PER_ORDER ?? 1);
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3);
const TOKEN = process.env.BENCH_TOKEN ?? 'bh';

const prisma = getPrismaForSchema(SCHEMA);
const saleInclude = {
  items: { orderBy: { lineNo: 'asc' as const }, include: { product: { select: { name: true, spec: true, skuCode: true, barcode: true } } } },
  customer: { select: { name: true } },
  account: { select: { id: true, name: true } },
};
const purchaseInclude = {
  items: { orderBy: { lineNo: 'asc' as const }, include: { product: { select: { name: true, spec: true } } } },
  supplier: { select: { name: true } },
  account: { select: { id: true, name: true } },
};
const saleOrderBy = [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }] as const;
const purchaseOrderBy = [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }] as const;

function heapMb(): number {
  return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
}

function rssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

function gcIfAvailable(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === 'function') gc();
}

function p50(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[middle - 1] + sorted[middle]) / 2) : Math.round(sorted[middle]);
}

// ---------------------------------------------------------------------------------------------
// 造数
// ---------------------------------------------------------------------------------------------

async function seed() {
  const existing = await prisma.salesOrder.count();
  if (process.env.BENCH_RESET !== '1' && existing >= SALES_TOTAL) {
    console.log(`[seed] 已有 ${existing} 张销售单，跳过造数（BENCH_RESET=1 可强制重建）`);
    return;
  }
  if (process.env.BENCH_RESET === '1') {
    // v2.2.38：BENCH_RESET=1 会清空 DATABASE_URL 所指向库的全部订单。
    // 非测试库（库名不含 bench/test/qa）必须先显式加 BENCH_ALLOW_DESTRUCTIVE=1 才允许执行。
    let dbName = '';
    try { dbName = decodeURIComponent(new URL(process.env.DATABASE_URL || '').pathname.replace(/^\//, '')); } catch { /* ignore */ }
    const looksLikeTestDb = /(bench|test|qa)/i.test(dbName);
    if (!looksLikeTestDb && process.env.BENCH_ALLOW_DESTRUCTIVE !== '1') {
      throw new Error(`拒绝在非测试库「${dbName || '未知'}」上执行 BENCH_RESET=1（会清空全部订单）；如确认请显式设置 BENCH_ALLOW_DESTRUCTIVE=1`);
    }
    console.log('[seed] BENCH_RESET=1：清空重建');
    await prisma.salesOrderItem.deleteMany({});
    await prisma.salesOrder.deleteMany({});
    await prisma.purchaseOrderItem.deleteMany({});
    await prisma.purchaseOrder.deleteMany({});
  }

  const customer = await prisma.customer.upsert({
    where: { id: `${TOKEN}-cust` },
    create: { id: `${TOKEN}-cust`, name: `${TOKEN} 基准客户`, pinyin: 'jz' },
    update: {},
  });
  const user = await prisma.user.upsert({
    where: { id: `${TOKEN}-user` },
    create: { id: `${TOKEN}-user`, username: `${TOKEN}-bench`, name: '基准员', passwordHash: 'x' },
    update: {},
  });
  const supplier = await prisma.supplier.upsert({
    where: { id: `${TOKEN}-sup` },
    create: { id: `${TOKEN}-sup`, name: `${TOKEN} 基准供应商`, pinyin: 'gys' },
    update: {},
  });
  const products: string[] = [];
  for (let index = 0; index < 50; index++) {
    const product = await prisma.product.upsert({
      where: { id: `${TOKEN}-p${index}` },
      create: { id: `${TOKEN}-p${index}`, name: `${TOKEN} 商品 ${index}`, pinyin: 'sp', stockQty: 0 },
      update: {},
    });
    products.push(product.id);
  }

  const started = Date.now();
  for (let start = 0; start < SALES_TOTAL; start += 500) {
    const end = Math.min(start + 500, SALES_TOTAL);
    // 可断点续造：本批已完整存在则跳过（大份额造数要跨越多个 shell 调用）
    const batchIds = Array.from({ length: end - start }, (_, offset) => `${TOKEN}-so-${start + offset}`);
    if (await batchComplete(async (ids) => prisma.salesOrder.count({ where: { id: { in: ids } } }), batchIds)) {
      if (start % 10_000 === 0) console.log(`[seed] 销售单 ${end}/${SALES_TOTAL}（已存在，跳过）`);
      continue;
    }
    const orders: Array<Record<string, unknown>> = [];
    const items: Array<Record<string, unknown>> = [];
    for (let index = start; index < end; index++) {
      const id = `${TOKEN}-so-${index}`;
      const remark = index % 2 === 0
        ? `${TOKEN} 批量备注 全命中`
        : index % 100 === 1
          ? `${TOKEN} 千条备注 分批第${index}单`
          : `${TOKEN} 普通备注 ${index}`;
      orders.push({
        id,
        orderNo: `XSD${String(index).padStart(9, '0')}`,
        orderType: 'SALE',
        status: index % 500 === 0 ? 'VOIDED' : 'COMPLETED',
        orderDate: new Date(Date.UTC(2026, 0, 1) + index * 60_000),
        customerId: customer.id,
        customerName: customer.name,
        salespersonId: user.id,
        salespersonName: user.name,
        creatorId: user.id,
        creatorName: user.name,
        totalQty: 1,
        goodsAmount: (index % 400) + 1,
        receivableAmount: (index % 400) + 1.25,
        receivedAmount: index % 200,
        unpaidAmount: (index % 200) + 1.25,
        grossProfit: (index % 90) + 0.5,
        paymentStatus: index % 3 === 0 ? 'PAID' : index % 3 === 1 ? 'PARTIAL' : 'UNPAID',
        invoiceStatus: index % 2 === 0 ? 'INVOICED' : 'UNINVOICED',
        printStatus: index % 4 === 0 ? 'PRINTED' : 'UNPRINTED',
        trackingNo: index % 1000 === 0 ? `SF${String(index).padStart(10, '0')}` : null,
        remark,
      });
      for (let line = 1; line <= ITEMS_PER_ORDER; line++) {
        items.push({
          id: `${TOKEN}-si-${index}-${line}`,
          orderId: id,
          lineNo: line,
          productId: products[(index + line) % products.length],
          productName: `${TOKEN} 明细商品 ${line}`,
          spec: line === 1 ? `规格-${index % 13}` : '通用规格',
          skuCode: `SKU-${String(index).padStart(8, '0')}-${line}`,
          barcode: `69${String(index).padStart(9, '0')}${line}`,
          unit: '件',
          unitRate: 1,
          qty: 1,
          unitPrice: 10,
          amount: 10,
          remark: index % 4 === 0 ? `${TOKEN} 行备注 批量` : index % 1000 === 3 ? `${TOKEN} 行备注 千条` : null,
        });
      }
    }
    await prisma.salesOrder.createMany({ data: orders as never });
    await prisma.salesOrderItem.createMany({ data: items as never });
    if (start % 10_000 === 0) console.log(`[seed] 销售单 ${end}/${SALES_TOTAL}（${Math.round((Date.now() - started) / 1000)}s）`);
  }

  for (let start = 0; start < PURCHASE_TOTAL; start += 500) {
    const end = Math.min(start + 500, PURCHASE_TOTAL);
    const batchIds = Array.from({ length: end - start }, (_, offset) => `${TOKEN}-po-${start + offset}`);
    if (await batchComplete(async (ids) => prisma.purchaseOrder.count({ where: { id: { in: ids } } }), batchIds)) continue;
    const orders: Array<Record<string, unknown>> = [];
    const items: Array<Record<string, unknown>> = [];
    for (let index = start; index < end; index++) {
      const id = `${TOKEN}-po-${index}`;
      orders.push({
        id,
        orderNo: `JHD${String(index).padStart(9, '0')}`,
        status: 'COMPLETED',
        orderDate: new Date(Date.UTC(2026, 0, 1) + index * 60_000),
        supplierId: supplier.id,
        supplierName: supplier.name,
        creatorId: user.id,
        creatorName: user.name,
        totalQty: 1,
        payableAmount: (index % 400) + 1.5,
        paidAmount: index % 300,
        unpaidAmount: (index % 100) + 1.5,
        paymentStatus: 'PARTIAL',
        remark: index % 2 === 0 ? `${TOKEN} 采购对账 批量` : `${TOKEN} 采购对账 ${index}`,
      });
      items.push({
        id: `${TOKEN}-pi-${index}`,
        orderId: id,
        lineNo: 1,
        productId: products[index % products.length],
        productName: `${TOKEN} 采购商品`,
        spec: `规格-${index % 7}`,
        skuCode: `PKU-${index}`,
        unit: '件',
        unitRate: 1,
        qty: 1,
        unitPrice: 5,
        amount: 5,
        remark: null,
      });
    }
    await prisma.purchaseOrder.createMany({ data: orders as never });
    await prisma.purchaseOrderItem.createMany({ data: items as never });
  }
  console.log(`[seed] 完成，用时 ${Math.round((Date.now() - started) / 1000)}s`);
}

function batchComplete(countIds: (ids: string[]) => Promise<number>, ids: string[]): Promise<boolean> {
  return countIds(ids).then((count) => count === ids.length);
}

// ---------------------------------------------------------------------------------------------
// 两条路径（与路由里的代码一一对应）
// ---------------------------------------------------------------------------------------------

interface Round { ms: number; heapMb: number }

interface Scenario {
  label: string;
  total: number;
  before: number[];
  after: number[];
  beforeHeap: number[];
  afterHeap: number[];
}

async function timeSales(
  label: string,
  criteria: SalesOrderMatchCriteria,
  legacyWhere: Record<string, unknown>,
): Promise<Scenario> {
  const scenario: Scenario = { label, total: 0, before: [], after: [], beforeHeap: [], afterHeap: [] };
  const baseWhere = { status: { not: 'VOIDED' as const } };

  // 预热 + 取值（before 的命中数即旧路径的总数）
  const warm = await runSalesBefore(baseWhere, legacyWhere);
  scenario.total = warm.total;
  const phases: Record<string, number> = {};
  await runSalesAfter(criteria, baseWhere, phases);
  if (process.env.BENCH_PHASES === '1') {
    console.log(`[phases] ${label}`, Object.fromEntries(Object.entries(phases).map(([key, value]) => [key, Math.round(value)])));
  }

  const indexed = (await resolveSalesOrderMatch(SCHEMA, criteria))?.ids;
  assert.ok(indexed, 'index unavailable');
  assert.equal(
    indexed.length,
    warm.total + warm.voided,
    `${label}: 索引命中数必须等于旧路径（含作废单）命中数`,
  );

  for (let round = 0; round < ROUNDS; round++) {
    const before = await runSalesBefore(baseWhere, legacyWhere);
    scenario.before.push(before.ms);
    scenario.beforeHeap.push(before.heap);
    const after = await runSalesAfter(criteria, baseWhere);
    scenario.after.push(after.ms);
    scenario.afterHeap.push(after.heap);
  }
  // 结果一致性：当前页 id 顺序 + 总数 + 汇总
  const beforeFinal = await runSalesBefore(baseWhere, legacyWhere);
  const afterFinal = await runSalesAfter(criteria, baseWhere);
  assert.deepEqual(afterFinal.pageIds, beforeFinal.pageIds, `${label}: 首页 id 顺序必须与旧路径一致`);
  assert.equal(afterFinal.total, beforeFinal.total, `${label}: 总数必须与旧路径一致`);
  assert.deepEqual(afterFinal.summary, beforeFinal.summary, `${label}: 汇总必须与旧路径一致`);
  return scenario;
}

/** 旧路径：整表读出 + 逐行解密（Prisma 扩展的密文过滤），同一请求上下文内共用命中集合 */
async function runSalesBefore(baseWhere: Record<string, unknown>, legacyWhere: Record<string, unknown>) {
  enterTenantSchema(SCHEMA);
  const where = { AND: [baseWhere, legacyWhere] };
  gcIfAvailable();
  const heapStart = heapMb();
  const started = performance.now();
  const [rows, count, agg] = await Promise.all([
    prisma.salesOrder.findMany({ where, include: saleInclude, orderBy: [...saleOrderBy], skip: 0, take: 20 }),
    prisma.salesOrder.count({ where }),
    prisma.salesOrder.aggregate({
      where,
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
    }),
  ]);
  const ms = performance.now() - started;
  const heap = Math.max(0, heapMb() - heapStart);
  const voided = (await prisma.salesOrder.count({ where: legacyWhere })) - count;
  return {
    ms,
    heap,
    total: count,
    voided,
    pageIds: rows.map((row) => row.id),
    summary: {
      receivableAmount: Number(agg._sum.receivableAmount ?? 0),
      receivedAmount: Number(agg._sum.receivedAmount ?? 0),
      unpaidAmount: Number(agg._sum.unpaidAmount ?? 0),
      grossProfit: Number(agg._sum.grossProfit ?? 0),
    },
  };
}

/** 新路径：内存索引命中集合 → 小集合交给 SQL `id IN (...)`，大集合内存排序 + 参数化 SUM */
async function runSalesAfter(criteria: SalesOrderMatchCriteria, baseWhere: Record<string, unknown>, phases?: Record<string, number>) {
  enterTenantSchema(SCHEMA);
  gcIfAvailable();
  const heapStart = heapMb();
  const started = performance.now();
  const mark = () => performance.now() - started;
  const match = await resolveSalesOrderMatch(SCHEMA, criteria);
  assert.ok(match, 'index unavailable');
  const ids = match.ids;
  if (phases) phases.match = mark();
  let pageIds: string[] = [];
  let total = 0;
  let summary: { receivableAmount: number; receivedAmount: number; unpaidAmount: number; grossProfit: number };
  if (ids.length <= ORDER_INDEX_INLINE_MAX_IDS) {
    const where = { AND: [baseWhere, { id: { in: ids } }] };
    const [rows, count, agg] = await Promise.all([
      prisma.salesOrder.findMany({ where, include: saleInclude, orderBy: [...saleOrderBy], skip: 0, take: 20 }),
      prisma.salesOrder.count({ where }),
      prisma.salesOrder.aggregate({
        where,
        _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      }),
    ]);
    pageIds = rows.map((row) => row.id);
    total = count;
    summary = {
      receivableAmount: Number(agg._sum.receivableAmount ?? 0),
      receivedAmount: Number(agg._sum.receivedAmount ?? 0),
      unpaidAmount: Number(agg._sum.unpaidAmount ?? 0),
      grossProfit: Number(agg._sum.grossProfit ?? 0),
    };
    if (phases) phases.inline = mark() - phases.match;
  } else {
    const store = match.store;
    const filtered = filterSalesOrderIdsByStatus(store, ids, { notEquals: 'VOIDED' });
    if (phases) phases.intersect = mark() - (phases.match ?? 0);
    const ordered = sortSalesOrderIdsInIndexOrder(store, filtered, { field: 'orderDate', direction: 'desc' });
    if (phases) phases.sort = mark() - (phases.match ?? 0) - (phases.intersect ?? 0);
    const page = ordered.slice(0, 20);
    const found = await prisma.salesOrder.findMany({ where: { id: { in: page } }, include: saleInclude });
    const byId = new Map(found.map((row) => [row.id, row]));
    pageIds = page.filter((id) => byId.has(id));
    total = filtered.length;
    if (phases) phases.page = mark() - (phases.match ?? 0) - (phases.intersect ?? 0) - (phases.sort ?? 0);
    const sums = await sumSalesOrderAmounts(SCHEMA, filtered);
    summary = {
      receivableAmount: sums.receivableAmount,
      receivedAmount: sums.receivedAmount,
      unpaidAmount: sums.unpaidAmount,
      grossProfit: sums.grossProfit,
    };
    if (phases) phases.sum = mark() - (phases.match ?? 0) - (phases.intersect ?? 0) - (phases.sort ?? 0) - (phases.page ?? 0);
  }
  return { ms: performance.now() - started, heap: Math.max(0, heapMb() - heapStart), total, pageIds, summary };
}

async function timePurchase(label: string, criteria: PurchaseOrderMatchCriteria, legacyWhere: Record<string, unknown>): Promise<Scenario> {
  const scenario: Scenario = { label, total: 0, before: [], after: [], beforeHeap: [], afterHeap: [] };
  const baseWhere = { status: { not: 'VOIDED' as const } };
  const runBefore = async () => {
    enterTenantSchema(SCHEMA);
    const where = { AND: [baseWhere, legacyWhere] };
    gcIfAvailable();
    const heapStart = heapMb();
    const started = performance.now();
    const [rows, count, agg] = await Promise.all([
      prisma.purchaseOrder.findMany({ where, include: purchaseInclude, orderBy: [...purchaseOrderBy], skip: 0, take: 20 }),
      prisma.purchaseOrder.count({ where }),
      prisma.purchaseOrder.aggregate({ where, _sum: { payableAmount: true, paidAmount: true, unpaidAmount: true } }),
    ]);
    return {
      ms: performance.now() - started,
      heap: Math.max(0, heapMb() - heapStart),
      total: count,
      pageIds: rows.map((row) => row.id),
      summary: {
        payableAmount: Number(agg._sum.payableAmount ?? 0),
        paidAmount: Number(agg._sum.paidAmount ?? 0),
        unpaidAmount: Number(agg._sum.unpaidAmount ?? 0),
      },
    };
  };
  const runAfter = async () => {
    enterTenantSchema(SCHEMA);
    gcIfAvailable();
    const heapStart = heapMb();
    const started = performance.now();
    const match = await resolvePurchaseOrderMatch(SCHEMA, criteria);
    assert.ok(match, 'index unavailable');
    const ids = match.ids;
    let pageIds: string[] = [];
    let total = 0;
    let summary: { payableAmount: number; paidAmount: number; unpaidAmount: number };
    if (ids.length <= ORDER_INDEX_INLINE_MAX_IDS) {
      const where = { AND: [baseWhere, { id: { in: ids } }] };
      const [rows, count, agg] = await Promise.all([
        prisma.purchaseOrder.findMany({ where, include: purchaseInclude, orderBy: [...purchaseOrderBy], skip: 0, take: 20 }),
        prisma.purchaseOrder.count({ where }),
        prisma.purchaseOrder.aggregate({ where, _sum: { payableAmount: true, paidAmount: true, unpaidAmount: true } }),
      ]);
      pageIds = rows.map((row) => row.id);
      total = count;
      summary = {
        payableAmount: Number(agg._sum.payableAmount ?? 0),
        paidAmount: Number(agg._sum.paidAmount ?? 0),
        unpaidAmount: Number(agg._sum.unpaidAmount ?? 0),
      };
    } else {
      const store = match.store;
      const filtered = filterPurchaseOrderIdsByStatus(store, ids, { notEquals: 'VOIDED' });
      const ordered = sortPurchaseOrderIdsInIndexOrder(store, filtered);
      const page = ordered.slice(0, 20);
      const found = await prisma.purchaseOrder.findMany({ where: { id: { in: page } }, include: purchaseInclude });
      const byId = new Map(found.map((row) => [row.id, row]));
      pageIds = page.filter((id) => byId.has(id));
      total = filtered.length;
      summary = await sumPurchaseOrderAmounts(SCHEMA, filtered);
    }
    return { ms: performance.now() - started, heap: Math.max(0, heapMb() - heapStart), total, pageIds, summary };
  };

  const warm = await runBefore();
  scenario.total = warm.total;
  await runAfter();
  for (let round = 0; round < ROUNDS; round++) {
    const before = await runBefore();
    scenario.before.push(before.ms);
    scenario.beforeHeap.push(before.heap);
    const after = await runAfter();
    scenario.after.push(after.ms);
    scenario.afterHeap.push(after.heap);
  }
  const beforeFinal = await runBefore();
  const afterFinal = await runAfter();
  assert.deepEqual(afterFinal.pageIds, beforeFinal.pageIds, `${label}: 首页 id 顺序必须一致`);
  assert.equal(afterFinal.total, beforeFinal.total, `${label}: 总数必须一致`);
  assert.deepEqual(afterFinal.summary, beforeFinal.summary, `${label}: 汇总必须一致`);
  return scenario;
}

// ---------------------------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------------------------

async function main() {
  await seed();
  const salesCount = await prisma.salesOrder.count();
  const itemCount = await prisma.salesOrderItem.count();
  const purchaseCount = await prisma.purchaseOrder.count();
  console.log(`[bench] 数据规模：销售单 ${salesCount} / 明细 ${itemCount} / 进货单 ${purchaseCount}`);
  console.log(`[bench] 环境：${(await prisma.$queryRawUnsafe<Array<{ v: string }>>('SELECT version() AS v'))[0]?.v}`);
  if (process.env.BENCH_SEED_ONLY === '1') {
    await prisma.$disconnect();
    return;
  }

  // 冷启动 + 常驻内存（用「建索引前 / 建索引后 / 释放后」三次 GC 后的堆差估算）
  invalidateOrderSearchCache();
  gcIfAvailable();
  gcIfAvailable();
  const heapBefore = heapMb();
  const rssBefore = rssMb();
  const coldStarted = performance.now();
  const salesStore = await getSalesOrderIndexStore(SCHEMA);
  const salesColdMs = performance.now() - coldStarted;
  const coldStartedPurchase = performance.now();
  const purchaseStore = await getPurchaseOrderIndexStore(SCHEMA);
  const purchaseColdMs = performance.now() - coldStartedPurchase;
  gcIfAvailable();
  const heapAfterIndex = heapMb();
  const rssAfterIndex = rssMb();
  assert.ok(salesStore && purchaseStore);
  console.log(`[bench] 冷启动：销售单索引 ${Math.round(salesColdMs)}ms（${salesStore.size} 单），进货单索引 ${Math.round(purchaseColdMs)}ms（${purchaseStore.size} 单）`);
  console.log(`[bench] 建索引后：heap ${heapBefore}→${heapAfterIndex} MB，rss ${rssBefore}→${rssAfterIndex} MB`);
  const measuredHeapDelta = heapAfterIndex - heapBefore;

  // 释放索引后再测一次：indexMemory = 建索引后 - 释放后
  invalidateOrderSearchCache();
  gcIfAvailable();
  gcIfAvailable();
  const heapAfterRelease = heapMb();
  const indexMemoryMb = Math.max(0, heapAfterIndex - heapAfterRelease);
  console.log(`[bench] 索引常驻堆：约 ${indexMemoryMb} MB（释放后 heap ${heapAfterRelease} MB）`);

  // 重新建索引用于热请求
  const rebuilt = await getSalesOrderIndexStore(SCHEMA);
  assert.ok(rebuilt);
  assert.ok(await getPurchaseOrderIndexStore(SCHEMA));

  // 热请求：一次指纹同步（无变化时只跑一条指纹 SQL）：先预热一次再计时
  await resolveSalesOrderMatch(SCHEMA, { remark: `${TOKEN} 不存在` });
  const hotStarted = performance.now();
  await resolveSalesOrderMatch(SCHEMA, { remark: `${TOKEN} 不存在` });
  const hotspotMs = performance.now() - hotStarted;

  const scenarios: Scenario[] = [];
  const only = (process.env.BENCH_ONLY ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const selected: Array<{ label: string; run: () => Promise<Scenario> }> = [
    {
      label: 'sales-remark-all',
      run: () => timeSales(`remark=${TOKEN} 批量备注（全命中）`, { remark: `${TOKEN} 批量备注` }, { remark: { contains: `${TOKEN} 批量备注`, mode: 'insensitive' } }),
    },
    {
      label: 'sales-remark-1000',
      run: () => timeSales(`remark=${TOKEN} 千条备注`, { remark: `${TOKEN} 千条备注` }, { remark: { contains: `${TOKEN} 千条备注`, mode: 'insensitive' } }),
    },
    {
      label: 'sales-remark-none',
      run: () => timeSales(`remark=${TOKEN} 无命中`, { remark: `${TOKEN} 不存在` }, { remark: { contains: `${TOKEN} 不存在`, mode: 'insensitive' } }),
    },
    {
      label: 'sales-itemRemark-all',
      run: () => timeSales(
        `itemRemark=${TOKEN} 行备注 批量`,
        { itemRemark: `${TOKEN} 行备注 批量` },
        { items: { some: { remark: { contains: `${TOKEN} 行备注 批量`, mode: 'insensitive' } } } },
      ),
    },
    {
      label: 'sales-itemRemark-1000',
      run: () => timeSales(
        `itemRemark=${TOKEN} 行备注 千条`,
        { itemRemark: `${TOKEN} 行备注 千条` },
        { items: { some: { remark: { contains: `${TOKEN} 行备注 千条`, mode: 'insensitive' } } } },
      ),
    },
    {
      label: 'sales-spec',
      run: () => timeSales('spec=规格-7', { item: { spec: '规格-7' } }, { items: { some: { spec: { contains: '规格-7', mode: 'insensitive' } } } }),
    },
    {
      label: 'sales-skuCode',
      run: () => timeSales('skuCode=SKU-00000123-1', { item: { skuCode: 'SKU-00000123-1' } }, { items: { some: { skuCode: { contains: 'SKU-00000123-1', mode: 'insensitive' } } } }),
    },
    {
      label: 'sales-trackingNo',
      run: () => timeSales('trackingNo=SF0000001000', { trackingNo: 'SF0000001000' }, { trackingNo: { contains: 'SF0000001000', mode: 'insensitive' } }),
    },
    {
      label: 'sales-remark-token-all',
      run: () => timeSales(`remark=${TOKEN} （前缀令牌命中全部单据）`, { remark: `${TOKEN} ` }, { remark: { contains: `${TOKEN} `, mode: 'insensitive' } }),
    },
    {
      label: 'purchase-remark-all',
      run: () => timePurchase(`purchase remark=${TOKEN} 采购对账 批量`, { remark: `${TOKEN} 采购对账 批量` }, { remark: { contains: `${TOKEN} 采购对账 批量`, mode: 'insensitive' } }),
    },
    {
      label: 'purchase-remark-single',
      run: () => timePurchase(`purchase remark=${TOKEN} 采购对账 12345`, { remark: `${TOKEN} 采购对账 12345` }, { remark: { contains: `${TOKEN} 采购对账 12345`, mode: 'insensitive' } }),
    },
  ];
  for (const entry of selected) {
    if (only.length > 0 && !only.some((pattern) => entry.label.includes(pattern))) continue;
    scenarios.push(await entry.run());
  }

  const rows = scenarios.map((scenario) => ({
    label: scenario.label,
    hits: scenario.total,
    beforeMs: p50(scenario.before),
    afterMs: p50(scenario.after),
    speedup: Number((p50(scenario.before) / Math.max(1, p50(scenario.after))).toFixed(1)),
    beforeHeapMb: Math.max(...scenario.beforeHeap),
    afterHeapMb: Math.max(...scenario.afterHeap),
  }));

  console.log('\n| 场景 | 命中单数 | 旧路径 p50 (ms) | 新路径 p50 (ms) | 提速 | 旧路径堆增量 (MB) | 新路径堆增量 (MB) |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of rows) {
    console.log(`| ${row.label} | ${row.hits} | ${row.beforeMs} | ${row.afterMs} | ${row.speedup}x | ${row.beforeHeapMb} | ${row.afterHeapMb} |`);
  }
  console.log(`\n[bench] 索引指纹同步（热请求、无写入）${hotspotMs.toFixed(1)}ms；索引常驻堆约 ${indexMemoryMb} MB（建索引前后堆差 ${measuredHeapDelta} MB）`);

  const payload = {
    environment: {
      database: (await prisma.$queryRawUnsafe<Array<{ v: string }>>('SELECT version() AS v'))[0]?.v ?? 'unknown',
      salesOrders: salesCount,
      salesItems: itemCount,
      purchaseOrders: purchaseCount,
      itemsPerOrder: ITEMS_PER_ORDER,
      rounds: ROUNDS,
      inlineMaxIds: ORDER_INDEX_INLINE_MAX_IDS,
      node: process.version,
    },
    coldStart: { salesMs: Math.round(salesColdMs), purchaseMs: Math.round(purchaseColdMs) },
    memory: { heapBeforeMb: heapBefore, heapAfterIndexMb: heapAfterIndex, heapAfterReleaseMb: heapAfterRelease, indexMemoryMb, measuredHeapDeltaMb: measuredHeapDelta, rssBeforeMb: rssBefore, rssAfterIndexMb: rssAfterIndex },
    fingerprintMs: Number(hotspotMs.toFixed(1)),
    rows,
    raw: scenarios,
  };
  if (process.env.BENCH_OUT) {
    writeFileSync(process.env.BENCH_OUT, JSON.stringify(payload, null, 2));
    console.log(`[bench] 原始结果写入 ${process.env.BENCH_OUT}`);
  }
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('[bench] 失败', err);
  process.exitCode = 1;
});
