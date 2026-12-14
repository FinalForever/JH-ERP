import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { encryptField } from '../src/lib/crypto-field';
import {
  aggregateMatchedIds,
  chunkIds,
  encryptedMatchKey,
  encryptedMatchOrderKey,
  normalizeScanOrderBy,
  plannedMatch,
  scanEncryptedMatchIds,
  stableStringify,
  type EncryptedSearchDelegate,
  type SharedMatchCache,
} from '../src/lib/encrypted-search';

interface FakeRow {
  id: string;
  remark: string | null;
  orderDate: Date;
  amount: number;
}

function makeRows(count: number, matchIndexes: Set<number>): FakeRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `id-${String(index).padStart(5, '0')}`,
    remark: encryptField(matchIndexes.has(index) ? `命中备注-${index}` : `其他备注-${index}`) as string,
    orderDate: new Date(Date.UTC(2026, 0, 1 + (index % 28))),
    amount: index + 1,
  }));
}

interface RecordedCall {
  args: Record<string, unknown>;
}

function cloneArgs(args: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
}

type FakeSortField = 'id' | 'orderDate' | 'amount';

function compareByOrder(a: FakeRow, b: FakeRow, orderBy: Array<Record<string, unknown>>): number {
  for (const entry of orderBy) {
    for (const [field, direction] of Object.entries(entry)) {
      const sign = direction === 'desc' ? -1 : 1;
      const left = a[field as FakeSortField];
      const right = b[field as FakeSortField];
      let cmp: number;
      if (left instanceof Date && right instanceof Date) cmp = left.getTime() - right.getTime();
      else if (typeof left === 'number' && typeof right === 'number') cmp = left - right;
      else cmp = String(left).localeCompare(String(right));
      if (cmp !== 0) return cmp * sign;
    }
  }
  return 0;
}

function fakeDelegate(rows: FakeRow[], options: { pageLimit?: number; honorOrderBy?: boolean } = {}) {
  const calls: RecordedCall[] = [];
  const delegate: EncryptedSearchDelegate = {
    async findMany(args) {
      calls.push({ args: cloneArgs(args) });
      const where = (args.where ?? {}) as Record<string, unknown>;
      const capacity = typeof args.take === 'number' ? args.take : rows.length;
      let pool = rows;
      // 真实数据库按键排序；只有需要核对返回顺序的用例才开启
      if (options.honorOrderBy && Array.isArray(args.orderBy)) {
        const orderBy = args.orderBy as Array<Record<string, unknown>>;
        pool = [...pool].sort((left, right) => compareByOrder(left, right, orderBy));
      }
      // 模拟 keyset 条件 id > lastId
      const keyset = where.id && typeof where.id === 'object' ? (where.id as { gt?: string }).gt : undefined;
      if (keyset !== undefined) {
        const from = rows.findIndex((row) => row.id === keyset);
        pool = from < 0 ? rows : rows.slice(from + 1);
      }
      // 模拟游标 + skip: 1
      const cursor = (args.cursor as { id?: string } | undefined)?.id;
      if (cursor !== undefined) {
        const from = pool.findIndex((row) => row.id === cursor);
        const skip = typeof args.skip === 'number' ? args.skip : 1;
        pool = from < 0 ? pool : pool.slice(from + skip);
      }
      const take = Math.min(capacity, options.pageLimit ?? capacity);
      // 返回密文行（与真实数据库一致，由扫描层解密）
      return pool.slice(0, take).map((row) => ({ id: row.id, remark: row.remark }));
    },
    async aggregate(args) {
      calls.push({ args });
      const where = (args.where ?? {}) as { id?: { in?: string[] } };
      const ids = new Set(where.id?.in ?? []);
      const matched = rows.filter((row) => ids.has(row.id));
      const result: Record<string, unknown> = {};
      if (args._sum) {
        const sums: Record<string, number> = {};
        for (const field of Object.keys(args._sum as Record<string, unknown>)) {
          sums[field] = matched.reduce((acc, row) => acc + Number((row as unknown as Record<string, number>)[field] ?? 0), 0);
        }
        result._sum = sums;
      }
      if (args._count && typeof args._count === 'object') {
        const counts: Record<string, number> = {};
        for (const field of Object.keys(args._count as Record<string, unknown>)) {
          counts[field] = field === '_all' ? matched.length : matched.filter((row) => (row as unknown as Record<string, unknown>)[field] != null).length;
        }
        result._count = counts;
      }
      if (args._min) {
        const mins: Record<string, number | null> = {};
        for (const field of Object.keys(args._min as Record<string, unknown>)) {
          const values = matched.map((row) => Number((row as unknown as Record<string, number>)[field]));
          mins[field] = values.length ? Math.min(...values) : null;
        }
        result._min = mins;
      }
      if (args._max) {
        const maxes: Record<string, number | null> = {};
        for (const field of Object.keys(args._max as Record<string, unknown>)) {
          const values = matched.map((row) => Number((row as unknown as Record<string, number>)[field]));
          maxes[field] = values.length ? Math.max(...values) : null;
        }
        result._max = maxes;
      }
      return result;
    },
  };
  return { delegate, calls };
}

const remarkWhere = { remark: { contains: '命中备注', mode: 'insensitive' } };
const prismaSource = readFileSync('src/lib/prisma.ts', 'utf8');

test('scan: reads the table in id-cursor batches and only keeps matched ids', async () => {
  const rows = makeRows(5000, new Set([3, 1999, 2000, 4999]));
  const { delegate, calls } = fakeDelegate(rows);
  const result = await scanEncryptedMatchIds(delegate, {
    model: 'SalesOrder',
    where: remarkWhere,
    sqlWhere: undefined,
    select: { id: true, remark: true },
    batchSize: 2000,
  });

  assert.deepEqual(result.ids, ['id-00003', 'id-01999', 'id-02000', 'id-04999']);
  assert.equal(result.scannedRows, 5000, 'every row is scanned exactly once');
  assert.equal(result.batches, 3, '5000 rows / 2000 per batch');
  assert.equal(result.ordered, false);
  // 无排序时按主键 keyset 推进，每批只读 id + 命中判断所需列
  assert.deepEqual(calls[0].args.orderBy, [{ id: 'asc' }]);
  assert.deepEqual(calls[0].args.select, { id: true, remark: true });
  assert.equal(calls[0].args.where, undefined);
  assert.deepEqual(calls[1].args.where, { id: { gt: 'id-01999' } });
  assert.equal(calls[2].args.take, 2000);
});

test('scan: a caller order is preserved and advanced with a cursor', async () => {
  const rows = makeRows(5, new Set([0, 1, 2, 3, 4]));
  const { delegate, calls } = fakeDelegate(rows);
  const orderBy = [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];
  const result = await scanEncryptedMatchIds(delegate, {
    model: 'SalesOrder',
    where: remarkWhere,
    sqlWhere: { status: { not: 'VOIDED' } },
    select: { id: true, remark: true },
    orderBy,
    batchSize: 2,
  });

  assert.equal(result.ordered, true);
  assert.deepEqual(calls[0].args.orderBy, orderBy);
  assert.deepEqual(calls[0].args.where, { status: { not: 'VOIDED' } });
  assert.equal(calls[0].args.cursor, undefined);
  assert.deepEqual(calls[1].args.cursor, { id: 'id-00001' });
  assert.equal(calls[1].args.skip, 1);
  assert.deepEqual(result.ids, ['id-00000', 'id-00001', 'id-00002', 'id-00003', 'id-00004']);
});

test('scan: no match, partial match and full match all stay exact', async () => {
  for (const [label, indexes, expected] of [
    ['无命中', new Set<number>(), 0],
    ['部分命中', new Set([2, 4]), 2],
    ['全命中', new Set(Array.from({ length: 50 }, (_, i) => i)), 50],
  ] as const) {
    const rows = makeRows(50, indexes as Set<number>);
    const { delegate } = fakeDelegate(rows);
    const result = await scanEncryptedMatchIds(delegate, {
      model: 'SalesOrder',
      where: remarkWhere,
      sqlWhere: undefined,
      select: { id: true, remark: true },
      batchSize: 7,
    });
    assert.equal(result.ids.length, expected, label);
  }
});

test('scan: a short final batch ends the scan without an extra query', async () => {
  const rows = makeRows(4, new Set([0]));
  const { delegate, calls } = fakeDelegate(rows);
  const result = await scanEncryptedMatchIds(delegate, {
    model: 'SalesOrder',
    where: remarkWhere,
    sqlWhere: undefined,
    select: { id: true, remark: true },
    batchSize: 10,
  });
  assert.equal(calls.length, 1);
  assert.equal(result.ids.length, 1);
});

test('shared match: count/aggregate style requests reuse one scan, ordered readers do not', async () => {
  const rows = makeRows(10, new Set([1, 5]));
  const { delegate, calls } = fakeDelegate(rows);
  const cache: SharedMatchCache = new Map();
  const key = encryptedMatchKey('SalesOrder', undefined, remarkWhere);
  const run = () => scanEncryptedMatchIds(delegate, {
    model: 'SalesOrder',
    where: remarkWhere,
    sqlWhere: undefined,
    select: { id: true, remark: true },
  });

  const [counted, aggregated] = await Promise.all([
    plannedMatch(cache, key, null, run),
    plannedMatch(cache, key, null, run),
  ]);
  assert.equal(calls.length, 1, '同一条请求内的两次扫描只执行一次');
  assert.deepEqual(counted.ids, aggregated.ids);

  // 需要顺序的请求不复用无序结果
  const orderedKey = encryptedMatchOrderKey(normalizeScanOrderBy({ id: 'desc' }));
  const ordered = await plannedMatch(cache, key, orderedKey, async () => ({
    ids: ['id-00005', 'id-00001'],
    ordered: true,
    scannedRows: 10,
    batches: 1,
  }));
  assert.deepEqual(ordered.ids, ['id-00005', 'id-00001']);
  assert.equal(calls.length, 1, '缓存里只有一次真实扫描，有序条目是注入的替身');
});

/**
 * 回归：请求级命中缓存曾只按 `(model, where)` 作键。同一请求内以相同 where、
 * 不同 orderBy 先后执行 findMany 时，第二次会直接拿到第一次排好序的 ids，
 * 列表排序与分页因此错位。现在有序扫描按规范化 orderBy 分桶，无序读取仍共用一次扫描。
 */
test('shared match: the same where with different orderBy never shares an ordered id list (regression)', async () => {
  const matchedIndexes = [0, 3, 4, 7, 9];
  const rows = makeRows(20, new Set(matchedIndexes));
  const { delegate, calls } = fakeDelegate(rows, { honorOrderBy: true });
  const cache: SharedMatchCache = new Map();
  const key = encryptedMatchKey('SalesOrder', undefined, remarkWhere);
  const idOf = (index: number) => `id-${String(index).padStart(5, '0')}`;
  const scan = (orderBy?: unknown) => plannedMatch(
    cache,
    key,
    orderBy === undefined ? null : encryptedMatchOrderKey(normalizeScanOrderBy(orderBy)),
    () => scanEncryptedMatchIds(delegate, {
      model: 'SalesOrder',
      where: remarkWhere,
      sqlWhere: undefined,
      select: { id: true, remark: true },
      orderBy,
    }),
  );

  // amount 随 index 单调递增，所以 asc / desc 是两套完全相反的命中顺序
  const newestFirst = await scan([{ amount: 'desc' }]);
  const oldestFirst = await scan([{ amount: 'asc' }]);
  assert.deepEqual(newestFirst.ids, [...matchedIndexes].sort((a, b) => b - a).map(idOf));
  assert.deepEqual(oldestFirst.ids, [...matchedIndexes].sort((a, b) => a - b).map(idOf));
  assert.equal(calls.length, 2, '两种排序各扫一次，互不串用缓存');

  // 同一排序再次查询复用同一份有序结果
  const newestAgain = await scan([{ amount: 'desc' }]);
  assert.deepEqual(newestAgain.ids, newestFirst.ids);
  assert.equal(calls.length, 2, '相同排序重复查询不再扫表');

  // count / aggregate 不关心顺序：复用本组任意一次扫描，不额外扫表
  const counted = await scan(undefined);
  assert.equal(counted.ids.length, matchedIndexes.length);
  assert.equal(calls.length, 2, 'count 复用 findMany 已扫出的命中集合');
});

test('shared match: an ordered findMany rescans instead of reusing an unordered scan', async () => {
  const matchedIndexes = [1, 2, 8, 15];
  const rows = makeRows(20, new Set(matchedIndexes));
  const { delegate, calls } = fakeDelegate(rows, { honorOrderBy: true });
  const cache: SharedMatchCache = new Map();
  const key = encryptedMatchKey('SalesOrder', undefined, remarkWhere);
  const idOf = (index: number) => `id-${String(index).padStart(5, '0')}`;

  // count 先到：拿到的是按 id 升序的命中集合
  const counted = await plannedMatch(cache, key, null, () => scanEncryptedMatchIds(delegate, {
    model: 'SalesOrder',
    where: remarkWhere,
    sqlWhere: undefined,
    select: { id: true, remark: true },
  }));
  assert.deepEqual(counted.ids, [...matchedIndexes].map(idOf));

  // findMany 需要按 amount 倒序，不能把 id 顺序的命中集合当成自己的返回顺序
  const ordered = await plannedMatch(
    cache,
    key,
    encryptedMatchOrderKey(normalizeScanOrderBy({ amount: 'desc' })),
    () => scanEncryptedMatchIds(delegate, {
      model: 'SalesOrder',
      where: remarkWhere,
      sqlWhere: undefined,
      select: { id: true, remark: true },
      orderBy: { amount: 'desc' },
    }),
  );
  assert.deepEqual(ordered.ids, [...matchedIndexes].sort((a, b) => b - a).map(idOf));
  assert.equal(calls.length, 2, '有序读取自带一次扫描，不复用无序结果');
});

test('shared match: a concurrent count waits for the findMany scan started alongside it', async () => {
  const rows = makeRows(30, new Set([2, 5, 29]));
  const { delegate, calls } = fakeDelegate(rows, { honorOrderBy: true });
  const cache: SharedMatchCache = new Map();
  const key = encryptedMatchKey('SalesOrder', undefined, remarkWhere);
  const orderBy = [{ amount: 'desc' }];
  const orderedKey = encryptedMatchOrderKey(normalizeScanOrderBy(orderBy));

  const [ordered, counted] = await Promise.all([
    plannedMatch(cache, key, orderedKey, () => scanEncryptedMatchIds(delegate, {
      model: 'SalesOrder',
      where: remarkWhere,
      sqlWhere: undefined,
      select: { id: true, remark: true },
      orderBy,
    })),
    plannedMatch(cache, key, null, () => scanEncryptedMatchIds(delegate, {
      model: 'SalesOrder',
      where: remarkWhere,
      sqlWhere: undefined,
      select: { id: true, remark: true },
    })),
  ]);
  assert.equal(calls.length, 1, '后到的 count 等到 findMany 的扫描并复用，不重复扫表');
  assert.equal(counted.ids.length, 3);
  assert.deepEqual([...ordered.ids].sort(), [...counted.ids].sort(), '同一 where 的命中集合与排序无关');
});

test('shared match: a failed scan is not cached', async () => {
  const cache: SharedMatchCache = new Map();
  let attempts = 0;
  const failing = () => {
    attempts += 1;
    throw new Error('db down');
  };
  await assert.rejects(plannedMatch(cache, 'k', null, async () => failing()));
  await Promise.resolve();
  assert.equal(cache.size, 0);
  assert.equal(attempts, 1);
});

test('aggregate over matched ids: exact sums, counts, min and max without loading the rows', async () => {
  const rows = makeRows(12_000, new Set());
  const { delegate, calls } = fakeDelegate(rows);
  const ids = rows.map((row) => row.id);
  const result = await aggregateMatchedIds({ aggregate: delegate.aggregate }, ids, {
    _sum: { amount: true },
    _count: { _all: true },
    _min: { amount: true },
    _max: { amount: true },
  });

  assert.deepEqual(result._sum, { amount: (12_000 * 12_001) / 2 });
  assert.deepEqual(result._count, { _all: 12_000 });
  assert.deepEqual(result._min, { amount: 1 });
  assert.deepEqual(result._max, { amount: 12_000 });
  assert.equal(calls.length, 3, '12000 ids split into 3 chunks of 5000');
  assert.equal((calls[0].args.where as { id: { in: string[] } }).id.in.length, 5000);
});

test('aggregate over matched ids: empty result matches the legacy zero/null shape', async () => {
  const { delegate } = fakeDelegate([]);
  const result = await aggregateMatchedIds({ aggregate: delegate.aggregate }, [], {
    _sum: { amount: true },
    _count: true,
    _min: { amount: true },
    _max: { amount: true },
  });
  assert.deepEqual(result, { _count: 0, _sum: { amount: 0 }, _min: { amount: null }, _max: { amount: null } });
});

test('scan order normalisation appends id only when the caller order has no unique key', () => {
  assert.equal(normalizeScanOrderBy(undefined), null);
  assert.deepEqual(normalizeScanOrderBy({ orderDate: 'desc' }), [{ orderDate: 'desc' }, { id: 'asc' }]);
  assert.deepEqual(normalizeScanOrderBy([{ orderDate: 'desc' }, { id: 'desc' }]), [{ orderDate: 'desc' }, { id: 'desc' }]);
});

test('chunkIds and stableStringify keep ids intact and ignore key order', () => {
  assert.deepEqual(chunkIds(['a', 'b', 'c'], 2), [['a', 'b'], ['c']]);
  assert.equal(stableStringify({ a: 1, b: [2] }), stableStringify({ b: [2], a: 1 }));
  assert.equal(
    encryptedMatchKey('SalesOrder', { status: 'PAID' }, { remark: { contains: 'x' } }),
    encryptedMatchKey('SalesOrder', { status: 'PAID' }, { remark: { contains: 'x' } }),
  );
});

test('scan: a relation select (nested items) uses a smaller batch to bound peak heap', async () => {
  const rows = makeRows(7000, new Set([6999]));
  const { delegate, calls } = fakeDelegate(rows);
  const result = await scanEncryptedMatchIds(delegate, {
    model: 'SalesOrder',
    where: remarkWhere,
    sqlWhere: undefined,
    select: { id: true, remark: true, items: { select: { id: true, remark: true } } },
  });
  assert.equal(calls[0].args.take, 3000, '含关联子表的扫描按 3000 行分批');
  assert.ok(calls.length >= 3);
  assert.deepEqual(result.ids, ['id-06999']);
});

test('prisma extension: the request context is process-wide so the extension sees the route context', () => {
  // Next.js 会为不同路由产出多个模块实例，Prisma 客户端又经 globalThis 共享；
  // 请求上下文（账套 / 事务 / 命中集合缓存）必须挂在 globalThis 上，否则扩展读到空上下文
  assert.match(prismaSource, /__jhErpAsyncContext\?: \{/);
  assert.match(prismaSource, /globalForPrisma\.__jhErpAsyncContext \?\?= \{/);
  assert.doesNotMatch(prismaSource, /const tenantStorage = new AsyncLocalStorage/);
  assert.doesNotMatch(prismaSource, /const encryptedMatchCacheStorage = new AsyncLocalStorage/);
  // 加密条件查询默认走分批扫描；只有 distinct / cursor 等无法等价重建的情形才回退单次扫描
  assert.match(prismaSource, /const canBatch =/);
  assert.match(prismaSource, /const match = await plannedMatch\(/);
  // 命中缓存必须按排序分桶：findMany 传规范化 orderBy 的键，count/aggregate 传 null 以复用
  assert.match(prismaSource, /normalizedOrder \? encryptedMatchOrderKey\(normalizedOrder\) : null/);
  assert.match(prismaSource, /return aggregateMatchedIds\(\{ aggregate: scanAggregate \}, match\.ids, a\)/);
});
