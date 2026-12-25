import { toAbsScaledBigInt } from './money';
import { decryptResultDeep, matchesDecryptedWhere } from './crypto-field';

/**
 * 密文字段条件检索（v2.1.77）
 *
 * 加密列（备注、客户名、商品名等）无法在 SQL 层比较，只能读出密文、解密后在应用层过滤。
 * 十万级单据的宽搜会遇到两个问题：
 *  1. 旧实现一次性 `findMany({ where: 明文条件, select: 最小列 })` 把整表行读进内存再解密，
 *     行对象、密文与明文同时在堆上，10 万单的备注搜索堆增量可达数百 MiB，并触发长 GC；
 *  2. 同一请求里的 `findMany` / `count` / `aggregate` 各自触发一次完整扫描与解密，
 *     十万级数据等于把同一份全表解密做三遍。
 *
 * 本模块提供两件事：
 *  - `scanEncryptedMatchIds`：按批（默认 2000 行）用 `id` 游标推进，每批只读 `where` 实际
 *    涉及的列（由 `collectWhereSelect` 生成），解密匹配后只保留命中的 `id`，
 *    因此峰值内存与“一批行 + 命中 id 列表”同阶，而不是整表行对象；
 *  - `plannedMatch`：同一请求内（同一租户上下文）相同条件的扫描只执行一次，
 *    `count` / `aggregate` 共用 `findMany` 已经算出的命中集合，避免重复全表解密。
 *
 * 匹配语义完全复用 `matchesDecryptedWhere`，与旧路径逐字一致（含 OR/AND/NOT、
 * 关联 some/every/none 与 insensitive 比较）。
 */

export type MatchId = string | number;

export interface EncryptedSearchDelegate {
  findMany(args: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
  aggregate(args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface EncryptedMatchScanInput {
  model: string;
  /** 原始 where（含加密字段条件），用于解密后精确过滤 */
  where: unknown;
  /** 剔除加密条件后的 where，可在 SQL 层下推的部分 */
  sqlWhere: Record<string, unknown> | undefined;
  /** 本次扫描需要读出的列（必须含 id），由 collectWhereSelect 生成 */
  select: Record<string, unknown>;
  /** 调用方的排序；提供时命中 id 按该顺序返回 */
  orderBy?: unknown;
  batchSize?: number;
}

export interface EncryptedMatchScanResult {
  /** 命中的 id，按扫描顺序（提供 orderBy 时与调用方排序一致） */
  ids: MatchId[];
  /** 是否按调用方排序（false 表示按 id 升序扫描） */
  ordered: boolean;
  /** 实际读取并解密的行数 */
  scannedRows: number;
  /** 执行的批次数 */
  batches: number;
}

export const DEFAULT_SCAN_BATCH_SIZE = 10_000;
/** 扫描列含关联子表（如明细）时每批行对象更大，降低批次以约束峰值内存 */
export const RELATION_SCAN_BATCH_SIZE = 3_000;
const MAX_SCAN_BATCH_SIZE = 10_000;
const DETAIL_ID_CHUNK = 1000;
const AGGREGATE_ID_CHUNK = 5000;

function selectHasRelation(select: Record<string, unknown>): boolean {
  return Object.values(select).some((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const entry = value as Record<string, unknown>;
    return 'select' in entry || 'include' in entry;
  });
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/**
 * 批内推进必须与扫描顺序一致：有调用方排序时用 Prisma 游标（按该排序定位），
 * 否则用主键 keyset（`id > 上一批末行`）。排序字段缺少唯一键时补 `id` 保证可推进。
 */
export function normalizeScanOrderBy(orderBy: unknown): Record<string, unknown>[] | null {
  if (!orderBy) return null;
  const list = (Array.isArray(orderBy) ? orderBy : [orderBy]).filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object',
  );
  if (list.length === 0) return null;
  if (!list.some((entry) => hasOwn(entry, 'id'))) list.push({ id: 'asc' });
  return list;
}

function combineWhere(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  if (!base || Object.keys(base).length === 0) return extra;
  return { AND: [base, extra] };
}

/**
 * 分批扫描并返回命中的 id（不返回行本身，调用方只对当前页回查完整字段）。
 * 每批解密后立即丢弃行对象，命中以外的行不会跨批累积在堆上。
 */
export async function scanEncryptedMatchIds(
  delegate: Pick<EncryptedSearchDelegate, 'findMany'>,
  input: EncryptedMatchScanInput,
): Promise<EncryptedMatchScanResult> {
  const batchSize = Math.min(
    Math.max(
      Math.trunc(input.batchSize ?? (selectHasRelation(input.select) ? RELATION_SCAN_BATCH_SIZE : DEFAULT_SCAN_BATCH_SIZE)),
      1,
    ),
    MAX_SCAN_BATCH_SIZE,
  );
  const orderBy = normalizeScanOrderBy(input.orderBy);
  const ids: MatchId[] = [];
  let lastId: MatchId | undefined;
  let tailIds: MatchId[] = [];
  const seenIds = new Set<string>();
  let scannedRows = 0;
  let batches = 0;

  for (;;) {
    const args: Record<string, unknown> = {
      select: input.select,
      take: batchSize,
    };
    if (orderBy) {
      args.orderBy = orderBy;
      args.where = input.sqlWhere;
      if (lastId !== undefined) {
        args.cursor = { id: lastId };
        args.skip = 1;
      }
    } else {
      args.orderBy = [{ id: 'asc' }];
      args.where = lastId === undefined
        ? input.sqlWhere
        : combineWhere(input.sqlWhere, { id: { gt: lastId } });
    }

    // v2.2.64：排序扫描保留本批末尾若干候选游标 ID。若上一批尾行在翻页间隙被删除导致游标定位失败，
    // 沿原 orderBy 顺次向前退一格重定位并配合 seenIds 去重，绝不错误切换为 `orderBy: id asc` + `id > lastId`。
    const runBatch = async (qArgs: Record<string, unknown>) =>
      (await delegate.findMany(qArgs)) as Array<Record<string, unknown>>;
    let batch: Array<Record<string, unknown>>;
    let cursorErrored = false;
    try {
      batch = await runBatch(args);
    } catch (err) {
      if (!(orderBy && lastId !== undefined)) throw err;
      batch = [];
      cursorErrored = true;
    }
    if (orderBy && lastId !== undefined && batch.length === 0 && (cursorErrored || tailIds.length > 1)) {
      for (let idx = tailIds.length - 2; idx >= 0; idx -= 1) {
        const fallbackId = tailIds[idx];
        const retryArgs: Record<string, unknown> = {
          select: input.select,
          take: batchSize,
          orderBy,
          where: input.sqlWhere,
          cursor: { id: fallbackId },
          skip: 1,
        };
        try {
          const retried = await runBatch(retryArgs);
          const unseen = retried.filter((row) => {
            const rid = row.id;
            return (typeof rid === 'string' || typeof rid === 'number') && !seenIds.has(String(rid));
          });
          if (unseen.length > 0) {
            batch = retried;
            break;
          }
          if (retried.length > 0) {
            // 游标有效但后续全是已访问行，说明已真正到达末尾
            break;
          }
        } catch {
          // 该候选尾行也被并发删除，继续向前退一格
        }
      }
    }
    batches += 1;
    scannedRows += batch.length;
    if (batch.length === 0) break;

    const batchRowIds: MatchId[] = [];
    const newRows: Array<Record<string, unknown>> = [];
    for (const row of batch) {
      const rid = row.id;
      if (typeof rid === 'string' || typeof rid === 'number') {
        batchRowIds.push(rid);
        const key = String(rid);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          newRows.push(row);
        }
      } else {
        newRows.push(row);
      }
    }
    if (newRows.length === 0) break;

    // 就地解密本批未访问行，命中判定后只保留 id；批内行对象随后即可被回收
    decryptResultDeep(newRows, { model: input.model });
    for (const row of newRows) {
      if (!matchesDecryptedWhere(input.model, row, input.where)) continue;
      const id = row.id;
      if (typeof id === 'string' || typeof id === 'number') ids.push(id);
    }

    const tailId = batchRowIds[batchRowIds.length - 1];
    if (tailId === undefined) break;
    if (lastId !== undefined && String(tailId) === String(lastId)) break;
    lastId = tailId;
    tailIds = batchRowIds.slice(-8);
    if (batch.length < batchSize) break;
  }

  return { ids, ordered: Boolean(orderBy), scannedRows, batches };
}

/** 稳定序列化：同一条件的不同对象字面量也命中同一缓存键 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

/**
 * 命中集合的“基础键”：只由 `(model, where)` 决定。同一基础键下的命中集合（id 集合）
 * 与排序无关，`count` / `aggregate` 可复用其中任意一次扫描。
 */
export function encryptedMatchKey(model: string, sqlWhere: unknown, where: unknown): string {
  return `${model}|${stableStringify(sqlWhere)}|${stableStringify(where)}`;
}

/**
 * 有序扫描的“排序键”：`findMany` 返回顺序由 `orderBy` 决定，因此有序扫描必须按
 * 规范化后的 `orderBy` 再分一层，不能与另一排序（或无序扫描）的命中列表互相串用。
 * 传入值应为 `normalizeScanOrderBy` 的结果，缺少唯一键时的补 `id` 已在其中完成。
 */
export function encryptedMatchOrderKey(normalizedOrderBy: unknown): string {
  return stableStringify(normalizedOrderBy);
}

export interface SharedMatchEntry {
  promise: Promise<EncryptedMatchScanResult>;
  /** 是否为按调用方排序扫描的结果（false 表示按 id 升序扫描） */
  ordered: boolean;
}

/**
 * 一个 `(model, where)` 下的命中集合分组：
 *  - `anyOrder`：本组第一次注册的扫描，供 `count` / `aggregate` 这类不关心顺序的读取复用；
 *  - `byOrder`：规范化排序键 → 该排序下的扫描结果，`findMany` 只复用完全相同排序的结果。
 */
export interface SharedMatchBucket {
  anyOrder: SharedMatchEntry | null;
  byOrder: Map<string, SharedMatchEntry>;
}

/** 同一请求内的共享命中集合（Map 由 prisma 扩展按请求上下文创建） */
export type SharedMatchCache = Map<string, SharedMatchBucket>;

/** 读取分组里可供顺序无关读取复用的条目（经函数读取，避免循环条件把属性收窄成 null） */
function anyOrderEntry(bucket: SharedMatchBucket): SharedMatchEntry | null {
  return bucket.anyOrder;
}

function firstRegistered(bucket: SharedMatchBucket): SharedMatchEntry | null {
  for (const entry of bucket.byOrder.values()) return entry;
  return null;
}

/**
 * 复用同一请求里已经（或正在）执行的等价扫描：
 *  - `count` / `aggregate` 不要求顺序（`orderKey === null`），可复用同一 `(model, where)` 下
 *    任意一次已注册的扫描，包括 `findMany` 刚扫出来的结果，避免重复全表解密；
 *  - `findMany` 需要顺序，只复用规范化 `orderBy` 完全相同的扫描。命中集合本身与排序无关，
 *    所以无序读取复用有序扫描是安全的，反向则不行：无序扫描的 id 顺序不等于调用方排序。
 */
export async function plannedMatch(
  cache: SharedMatchCache | undefined,
  key: string,
  orderKey: string | null,
  run: () => Promise<EncryptedMatchScanResult>,
): Promise<EncryptedMatchScanResult> {
  if (!cache) return run();

  const cached = cache.get(key);
  const bucket: SharedMatchBucket = cached ?? { anyOrder: null, byOrder: new Map() };
  if (!cached) cache.set(key, bucket);

  const register = (): Promise<EncryptedMatchScanResult> => {
    const promise = run();
    const entry: SharedMatchEntry = { promise, ordered: orderKey !== null };
    if (orderKey === null) bucket.anyOrder ??= entry;
    else {
      bucket.byOrder.set(orderKey, entry);
      bucket.anyOrder ??= entry;
    }
    promise.catch(() => {
      // 失败不留在缓存里：撤销本次条目，分组空了一并移除，下一次请求重新扫描
      if (orderKey !== null && bucket.byOrder.get(orderKey) === entry) bucket.byOrder.delete(orderKey);
      if (bucket.anyOrder === entry) bucket.anyOrder = firstRegistered(bucket);
      if (cache.get(key) === bucket && !bucket.anyOrder && bucket.byOrder.size === 0) cache.delete(key);
    });
    return promise;
  };

  if (orderKey !== null) {
    const existing = bucket.byOrder.get(orderKey);
    return existing ? existing.promise : register();
  }

  const early = anyOrderEntry(bucket);
  if (early) return early.promise;

  // 同一请求里的 findMany / count / aggregate 在 Promise.all 中几乎同时发起，而有序扫描
  // 只能在 findMany 里注册。让无序请求先等几个事件循环轮次：若有序扫描已注册就直接共用，
  // 否则立即自己扫（延迟仅几次 setImmediate，不进数据库）。
  for (let tick = 0; tick < 4 && !anyOrderEntry(bucket); tick += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const late = anyOrderEntry(bucket);
  return late ? late.promise : register();
}

export interface MatchPageWindow {
  skip?: number | null;
  take?: number | null;
  /** 负数 take 的窗口右端：游标在命中 id 列表中的下标（缺省为列表末尾） */
  cursorIndex?: number;
}

export function assertFindManyPageArgs(args: { skip?: unknown }): void {
  if (typeof args.skip === 'number' && (!Number.isFinite(args.skip) || args.skip < 0)) {
    throw new Error(`Invalid value for skip argument: Value can only be positive, found: ${args.skip}`);
  }
}

/**
 * 按 Prisma 的分页语义从命中列表（命中 id 或命中行）里取当前页，供 `findMany` / `findFirst` 共用：
 *  - `take` 省略：从 `skip` 起取到末尾；
 *  - `take > 0`：从 `skip` 起向后取 `take` 条；
 *  - `take < 0`：从末尾向前取 `|take|` 条（`skip` 把窗口前沿再向前推），
 *    与 Prisma 的负数 take 一致；带游标时窗口右端是 `cursorIndex` 指向的游标行（含游标行）；
 *  - 越界（`skip` 超出命中数、`take = 0`、窗口完全落在列表之外）返回空数组，
 *    `findFirst` 因此按 Prisma 语义返回 `null`。
 */
export function sliceMatchPage<T>(items: T[], window: MatchPageWindow = {}): T[] {
  const { skip, take, cursorIndex } = window;
  assertFindManyPageArgs(window);
  const offset = typeof skip === 'number' ? Math.max(0, Math.trunc(skip)) : 0;
  if (typeof take !== 'number' || !Number.isFinite(take)) return items.slice(offset);
  const size = Math.trunc(take);
  if (size >= 0) return size === 0 ? [] : items.slice(offset, offset + size);
  const end = (typeof cursorIndex === 'number' ? cursorIndex : items.length - 1) - offset;
  const start = end + size + 1;
  if (end < 0 || start > end) return [];
  return items.slice(Math.max(0, start), end + 1);
}

/**
 * `findFirst` 在 Prisma 引擎层只接受 `take: 1 | -1`（也可省略），且 `skip` 必须是非负值；
 * 加密条件改由应用层扫描时引擎不再校验这些参数，这里按同一规则显式校验，
 * 否则「有加密条件」与「无加密条件」两条路径会对同一调用给出不同结果（前者静默返回第一条）。
 */
export function assertFindFirstPageArgs(args: { skip?: unknown; take?: unknown }): void {
  const { take } = args;
  assertFindManyPageArgs(args);
  if (take !== undefined && take !== null && take !== 1 && take !== -1) {
    throw new Error("Input error. The 'findFirst' operation cannot be used with a 'take' argument that isn't 1 or -1");
  }
}

export function chunkIds(ids: MatchId[], size: number): MatchId[][] {
  if (ids.length <= size) return [ids];
  const chunks: MatchId[][] = [];
  for (let index = 0; index < ids.length; index += size) chunks.push(ids.slice(index, index + size));
  return chunks;
}

export const DETAIL_FETCH_CHUNK = DETAIL_ID_CHUNK;

export interface AggregateSelection {
  _sum?: Record<string, unknown> | null;
  _avg?: Record<string, unknown> | null;
  _min?: Record<string, unknown> | null;
  _max?: Record<string, unknown> | null;
  _count?: Record<string, unknown> | true | null;
}

function pickEnabledFields(value: unknown): Record<string, true> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: Record<string, true> = {};
  for (const [field, enabled] of Object.entries(value as Record<string, unknown>)) {
    if (enabled === true) out[field] = true;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pickAggregateSelection(args: Record<string, unknown>): AggregateSelection {
  const selection: AggregateSelection = {};
  // v2.2.14：只保留显式启用的字段（enabled === true），忽略 false/undefined 键
  const sum = pickEnabledFields(args._sum);
  if (sum) selection._sum = sum;
  const avg = pickEnabledFields(args._avg);
  if (avg) selection._avg = avg;
  const min = pickEnabledFields(args._min);
  if (min) selection._min = min;
  const max = pickEnabledFields(args._max);
  if (max) selection._max = max;
  if (args._count === true) selection._count = true;
  else {
    const count = pickEnabledFields(args._count);
    if (count) selection._count = count;
  }
  return selection;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber: () => number }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value);
}

function toComparableExtreme(value: unknown): number | string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof value === 'string') return value;
  const numeric = toNumber(value);
  return Number.isNaN(numeric) ? null : numeric;
}

/**
 * 汇总在“命中 id 集合”上分块执行，每块走主键索引，只回传聚合值；
 * 与旧实现（把全部命中行读进内存再累加）结果一致，但不产生整表行对象。
 * `_sum` / `_avg` 按 4 位小数 BigInt 定点数跨块累加，`_min` / `_max` / `_count` 逐块归并。
 */
export async function aggregateMatchedIds(
  delegate: Pick<EncryptedSearchDelegate, 'aggregate'>,
  ids: MatchId[],
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const selection = pickAggregateSelection(args);
  const result: Record<string, unknown> = {};
  const matched = ids.length;

  if (selection._count !== undefined && selection._count !== null) {
    if (selection._count === true) {
      result._count = matched;
    }
  }

  if (matched === 0) {
    if (selection._sum) {
      const sums: Record<string, number> = {};
      for (const [field, enabled] of Object.entries(selection._sum)) {
        if (enabled === true) sums[field] = 0;
      }
      result._sum = sums;
    }
    if (selection._avg) {
      const avgs: Record<string, null> = {};
      for (const [field, enabled] of Object.entries(selection._avg)) {
        if (enabled === true) avgs[field] = null;
      }
      result._avg = avgs;
    }
    if (selection._min) {
      const mins: Record<string, null> = {};
      for (const [field, enabled] of Object.entries(selection._min)) {
        if (enabled === true) mins[field] = null;
      }
      result._min = mins;
    }
    if (selection._max) {
      const maxes: Record<string, null> = {};
      for (const [field, enabled] of Object.entries(selection._max)) {
        if (enabled === true) maxes[field] = null;
      }
      result._max = maxes;
    }
    if (selection._count && selection._count !== true) {
      const counts: Record<string, number> = {};
      for (const [field, enabled] of Object.entries(selection._count)) {
        if (enabled === true) counts[field] = 0;
      }
      result._count = counts;
    }
    return result;
  }

  // v2.2.15：仅请求 _count: true（或无有效聚合列）时直接返回，避免无意义的分块空查询
  if (!selection._sum && !selection._avg && !selection._min && !selection._max && !(selection._count && selection._count !== true)) {
    return result;
  }

  // v2.2.60：跨分块 _sum / _avg 统一按 4 位小数 BigInt 定点数（×10000n）累计，保留 Decimal(14,4)/Decimal(12,4) 精度并避免超大额跨块溢出
  const scaleDecimal4 = (val: number): bigint => {
    if (!Number.isFinite(val) || val === 0) return 0n;
    const sign = val < 0 ? -1n : 1n;
    return sign * toAbsScaledBigInt(val, 4);
  };
  const sums: Record<string, bigint> = {};
  const avgSums: Record<string, bigint> = {};
  const avgCounts: Record<string, number> = {};
  const mins: Record<string, { raw: unknown; comp: number | string }> = {};
  const maxes: Record<string, { raw: unknown; comp: number | string }> = {};
  const counts: Record<string, number> = {};

  const mergedSumSelect: Record<string, true> | undefined =
    selection._sum || selection._avg
      ? { ...(selection._sum as Record<string, true> | undefined), ...(selection._avg as Record<string, true> | undefined) }
      : undefined;
  const mergedCountSelect: Record<string, true> | undefined =
    (selection._count && selection._count !== true) || selection._avg
      ? {
          ...(selection._count && selection._count !== true ? (selection._count as Record<string, true>) : undefined),
          ...(selection._avg as Record<string, true> | undefined),
        }
      : undefined;

  for (const chunk of chunkIds(ids, AGGREGATE_ID_CHUNK)) {
    const chunkArgs: Record<string, unknown> = { where: { id: { in: chunk } } };
    if (mergedSumSelect) chunkArgs._sum = mergedSumSelect;
    if (selection._min) chunkArgs._min = selection._min;
    if (selection._max) chunkArgs._max = selection._max;
    if (mergedCountSelect) chunkArgs._count = mergedCountSelect;
    const partial = await delegate.aggregate(chunkArgs);

    if (selection._sum) {
      const partialSums = (partial._sum ?? {}) as Record<string, unknown>;
      for (const [field, enabled] of Object.entries(selection._sum)) {
        if (enabled !== true) continue;
        sums[field] = (sums[field] ?? 0n) + scaleDecimal4(toNumber(partialSums[field] ?? 0));
      }
    }
    if (selection._avg) {
      const partialSums = (partial._sum ?? {}) as Record<string, unknown>;
      const partialCounts = (partial._count ?? {}) as Record<string, unknown>;
      for (const [field, enabled] of Object.entries(selection._avg)) {
        if (enabled !== true) continue;
        avgSums[field] = (avgSums[field] ?? 0n) + scaleDecimal4(toNumber(partialSums[field] ?? 0));
        avgCounts[field] = (avgCounts[field] ?? 0) + toNumber(partialCounts[field] ?? 0);
      }
    }
    if (selection._min) {
      const partialMins = (partial._min ?? {}) as Record<string, unknown>;
      for (const [field, enabled] of Object.entries(selection._min)) {
        if (enabled !== true) continue;
        const value = partialMins[field];
        const comp = toComparableExtreme(value);
        if (comp === null) continue;
        const prev = mins[field];
        if (prev === undefined || comp < prev.comp) {
          mins[field] = { raw: value, comp };
        }
      }
    }
    if (selection._max) {
      const partialMaxes = (partial._max ?? {}) as Record<string, unknown>;
      for (const [field, enabled] of Object.entries(selection._max)) {
        if (enabled !== true) continue;
        const value = partialMaxes[field];
        const comp = toComparableExtreme(value);
        if (comp === null) continue;
        const prev = maxes[field];
        if (prev === undefined || comp > prev.comp) {
          maxes[field] = { raw: value, comp };
        }
      }
    }
    if (selection._count && selection._count !== true) {
      const partialCounts = (partial._count ?? {}) as Record<string, unknown>;
      for (const [field, enabled] of Object.entries(selection._count)) {
        if (enabled !== true) continue;
        counts[field] = (counts[field] ?? 0) + toNumber(partialCounts[field] ?? 0);
      }
    }
  }

  if (selection._sum) {
    const rounded: Record<string, number> = {};
    for (const [field, enabled] of Object.entries(selection._sum)) {
      if (enabled === true) {
        const scaled = sums[field] ?? 0n;
        rounded[field] = scaled === 0n ? 0 : Number(scaled) / 10000;
      }
    }
    result._sum = rounded;
  }
  if (selection._avg) {
    const out: Record<string, number | null> = {};
    for (const [field, enabled] of Object.entries(selection._avg)) {
      if (enabled !== true) continue;
      const cnt = avgCounts[field] ?? 0;
      const scaled = avgSums[field] ?? 0n;
      out[field] = cnt > 0 ? (scaled === 0n ? 0 : Number(scaled) / 10000) / cnt : null;
    }
    result._avg = out;
  }
  if (selection._min) {
    const out: Record<string, unknown> = {};
    for (const [field, enabled] of Object.entries(selection._min)) {
      if (enabled === true) out[field] = mins[field]?.raw ?? null;
    }
    result._min = out;
  }
  if (selection._max) {
    const out: Record<string, unknown> = {};
    for (const [field, enabled] of Object.entries(selection._max)) {
      if (enabled === true) out[field] = maxes[field]?.raw ?? null;
    }
    result._max = out;
  }
  if (selection._count && selection._count !== true) {
    const out: Record<string, number> = {};
    for (const [field, enabled] of Object.entries(selection._count)) {
      if (enabled === true) out[field] = counts[field] ?? 0;
    }
    result._count = out;
  }
  return result;
}
