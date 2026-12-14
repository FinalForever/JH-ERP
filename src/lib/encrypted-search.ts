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

    const batch = await delegate.findMany(args);
    batches += 1;
    scannedRows += batch.length;
    if (batch.length === 0) break;

    // 就地解密本批，命中判定后只保留 id；批内行对象随后即可被回收
    decryptResultDeep(batch, { model: input.model });
    for (const row of batch) {
      if (!matchesDecryptedWhere(input.model, row, input.where)) continue;
      const id = row.id;
      if (typeof id === 'string' || typeof id === 'number') ids.push(id);
    }

    const tail = batch[batch.length - 1];
    const tailId = tail ? tail.id : undefined;
    if (typeof tailId !== 'string' && typeof tailId !== 'number') break;
    if (lastId !== undefined && String(tailId) === String(lastId)) break;
    lastId = tailId;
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

export function encryptedMatchKey(model: string, sqlWhere: unknown, where: unknown): string {
  return `${model}|${stableStringify(sqlWhere)}|${stableStringify(where)}`;
}

export interface SharedMatchEntry {
  promise: Promise<EncryptedMatchScanResult>;
  ordered: boolean;
}

/** 同一请求内的共享命中集合（Map 由 prisma 扩展按请求上下文创建） */
export type SharedMatchCache = Map<string, SharedMatchEntry>;

/**
 * 复用同一请求里已经（或正在）执行的等价扫描：
 *  - `count` / `aggregate` 不要求顺序，可复用任何一次扫描的命中集合；
 *  - 需要顺序的 `findMany` 只复用按同一排序扫描出的结果；若缓存里是先到的无序扫描，
 *    则重新按调用方排序扫描并替换缓存（并发时最多多一轮扫描，不影响正确性）。
 */
export async function plannedMatch(
  cache: SharedMatchCache | undefined,
  key: string,
  ordered: boolean,
  run: () => Promise<EncryptedMatchScanResult>,
): Promise<EncryptedMatchScanResult> {
  const existing = cache?.get(key);
  if (existing && (existing.ordered || !ordered)) return existing.promise;
  if (!cache) return run();

  if (!ordered) {
    // 同一请求里的 findMany / count / aggregate 在 Promise.all 中几乎同时发起，而有序扫描
    // 只能在 findMany 里注册。让无序请求先等几个事件循环轮次：若有序扫描已注册就直接共用，
    // 否则立即自己扫（延迟仅几次 setImmediate，不进数据库）。
    for (let tick = 0; tick < 4 && !cache.has(key); tick += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const late = cache.get(key);
    if (late) return late.promise;
  }

  const promise = run();
  const entry: SharedMatchEntry = { promise, ordered };
  cache.set(key, entry);
  promise.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return promise;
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
  _min?: Record<string, unknown> | null;
  _max?: Record<string, unknown> | null;
  _count?: Record<string, unknown> | true | null;
}

function pickAggregateSelection(args: Record<string, unknown>): AggregateSelection {
  const selection: AggregateSelection = {};
  const nonEmpty = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && Object.keys(value as Record<string, unknown>).length > 0;
  if (nonEmpty(args._sum)) selection._sum = args._sum;
  if (nonEmpty(args._min)) selection._min = args._min;
  if (nonEmpty(args._max)) selection._max = args._max;
  if (args._count === true) selection._count = true;
  else if (nonEmpty(args._count)) selection._count = args._count;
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

/**
 * 汇总在“命中 id 集合”上分块执行，每块走主键索引，只回传聚合值；
 * 与旧实现（把全部命中行读进内存再累加）结果一致，但不产生整表行对象。
 * `_sum` 按与旧实现相同的两位小数收口，`_min` / `_max` / `_count` 逐块归并。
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
      for (const field of Object.keys(selection._sum)) sums[field] = 0;
      result._sum = sums;
    }
    if (selection._min) {
      const mins: Record<string, null> = {};
      for (const field of Object.keys(selection._min)) mins[field] = null;
      result._min = mins;
    }
    if (selection._max) {
      const maxes: Record<string, null> = {};
      for (const field of Object.keys(selection._max)) maxes[field] = null;
      result._max = maxes;
    }
    if (selection._count && selection._count !== true) {
      const counts: Record<string, number> = {};
      for (const field of Object.keys(selection._count)) counts[field] = 0;
      result._count = counts;
    }
    return result;
  }

  const sums: Record<string, number> = {};
  const mins: Record<string, number> = {};
  const maxes: Record<string, number> = {};
  const counts: Record<string, number> = {};

  for (const chunk of chunkIds(ids, AGGREGATE_ID_CHUNK)) {
    const chunkArgs: Record<string, unknown> = { where: { id: { in: chunk } } };
    if (selection._sum) chunkArgs._sum = selection._sum;
    if (selection._min) chunkArgs._min = selection._min;
    if (selection._max) chunkArgs._max = selection._max;
    if (selection._count && selection._count !== true) chunkArgs._count = selection._count;
    const partial = await delegate.aggregate(chunkArgs);

    if (selection._sum) {
      const partialSums = (partial._sum ?? {}) as Record<string, unknown>;
      for (const field of Object.keys(selection._sum)) {
        sums[field] = (sums[field] ?? 0) + toNumber(partialSums[field] ?? 0);
      }
    }
    if (selection._min) {
      const partialMins = (partial._min ?? {}) as Record<string, unknown>;
      for (const field of Object.keys(selection._min)) {
        const value = partialMins[field];
        if (value === null || value === undefined) continue;
        const numeric = toNumber(value);
        if (Number.isNaN(numeric)) continue;
        mins[field] = mins[field] === undefined ? numeric : Math.min(mins[field], numeric);
      }
    }
    if (selection._max) {
      const partialMaxes = (partial._max ?? {}) as Record<string, unknown>;
      for (const field of Object.keys(selection._max)) {
        const value = partialMaxes[field];
        if (value === null || value === undefined) continue;
        const numeric = toNumber(value);
        if (Number.isNaN(numeric)) continue;
        maxes[field] = maxes[field] === undefined ? numeric : Math.max(maxes[field], numeric);
      }
    }
    if (selection._count && selection._count !== true) {
      const partialCounts = (partial._count ?? {}) as Record<string, unknown>;
      for (const field of Object.keys(selection._count)) {
        counts[field] = (counts[field] ?? 0) + toNumber(partialCounts[field] ?? 0);
      }
    }
  }

  if (selection._sum) {
    const rounded: Record<string, number> = {};
    for (const field of Object.keys(selection._sum)) rounded[field] = Number((sums[field] ?? 0).toFixed(2));
    result._sum = rounded;
  }
  if (selection._min) {
    const out: Record<string, number | null> = {};
    for (const field of Object.keys(selection._min)) out[field] = mins[field] ?? null;
    result._min = out;
  }
  if (selection._max) {
    const out: Record<string, number | null> = {};
    for (const field of Object.keys(selection._max)) out[field] = maxes[field] ?? null;
    result._max = out;
  }
  if (selection._count && selection._count !== true) {
    const out: Record<string, number> = {};
    for (const field of Object.keys(selection._count)) out[field] = counts[field] ?? 0;
    result._count = out;
  }
  return result;
}
