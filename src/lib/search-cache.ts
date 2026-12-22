import { getPrismaForSchema } from '@/lib/prisma';

export const PRODUCT_STRUCTURED_FILTER_FIELDS = [
  'name', 'skuCode', 'barcode', 'spec', 'category', 'supplierName', 'brand', 'weight', 'origin', 'taxCode',
] as const;
export type ProductStructuredFilterField = (typeof PRODUCT_STRUCTURED_FILTER_FIELDS)[number];
export type ProductStructuredFilters = Partial<Record<ProductStructuredFilterField, string>>;

/**
 * 进程内解密搜索索引（v1.36 性能补丁）
 *
 * 背景：商品名称/规格/货号/拼音、客户名称/拼音等字段为 AES-256-GCM 随机 IV 密文，
 * 数据库无法对其做 LIKE/索引检索。旧实现每次搜索都把整张表读出、逐行解密再过滤，
 * 数据量上万后单次搜索需要数秒、内存数 GB。
 *
 * 本模块按账套 Schema 在内存中维护一份「已解密的轻量检索字段」：
 *  - 首次使用时全量加载一次；
 *  - 之后每次查询前只执行一条 `max(updated_at), count(*)` 指纹 SQL（毫秒级），
 *    仅增量加载 updated_at 更新过的行；行数变少（硬删除）或超过 TTL 时全量重载；
 *  - 检索在内存中完成，6 万商品单次检索约 5–20ms。
 * 明文只存在于应用进程内存（与原先请求期间的解密结果同一信任边界），不落盘、不写日志。
 */

const FULL_RELOAD_MS = 5 * 60 * 1000;
/**
 * 单次搜索最多解析成 5000 个明文外键。5000 个 cuid 约 150KB 参数，PostgreSQL 处理良好；
 * 再收紧会让「一个字」这类宽泛关键字静默漏单，因此保持 5000，并在命中上限时置 truncated=true，
 * 由调用方决定提示或回退（见 limitIds 与各路由的 searchTruncated）。
 */
const MAX_MATCH_IDS = 5000;

export interface ProductSearchEntry {
  id: string;
  name: string;
  spec: string;
  pinyin: string;
  skuCode: string;
  barcode: string;
  isActive: boolean;
  updatedAt: Date;
  variants: Array<{ specName: string; skuCode: string; barcode: string; taxCode: string }>;
  haystack: string;
  /** v1.37：加密字段的已解密排序键（列表按这些列排序时不再全表读出解密） */
  sortKeys: Record<string, string>;
}

export interface CustomerSearchEntry {
  id: string;
  name: string;
  pinyin: string;
  phone: string;
  contact: string;
  isActive: boolean;
  updatedAt: Date;
  haystack: string;
  /** v1.37：加密字段的已解密排序键 */
  sortKeys: Record<string, string>;
}

/**
 * v2.1.76：供应商名称/拼音/电话/联系人同样是密文列。采购单综合搜索先用这份索引把
 * 关键字解析成供应商 ID，再走 supplier_id 的明文索引，替代整表解密采购单。
 */
export interface SupplierSearchEntry {
  id: string;
  name: string;
  pinyin: string;
  phone: string;
  contact: string;
  isActive: boolean;
  updatedAt: Date;
  haystack: string;
}

/** v1.37：需要走内存排序键的加密列（其余列是明文，直接 SQL ORDER BY） */
export const PRODUCT_CACHED_SORT_FIELDS = ['name', 'spec', 'skuCode', 'brand', 'category', 'supplierName', 'weight', 'origin', 'taxCode', 'remark'] as const;
export const CUSTOMER_CACHED_SORT_FIELDS = ['name', 'contact', 'phone', 'address', 'paymentTerms', 'remark'] as const;

interface CacheState<T> {
  rows: Map<string, T>;
  maxUpdatedAt: number;
  count: number;
  loadedAt: number;
  /** v2.2.12：前台刷新的单飞句柄；完成时返回是否真的提交到这份 state（false = 期间被代次/归属校验丢弃） */
  refreshing: Promise<boolean> | null;
  /** v2.2.03：前台提交与 invalidate 都会递增；后台全量校正据此丢弃过期快照 */
  generation: number;
  /** v2.2.03：在途的后台全量校正（同一时刻只允许一个） */
  backgroundReload: Promise<void> | null;
}

interface CustomerRankCacheEntry {
  version: string;
  rank: Map<string, number>;
}

/**
 * 缓存状态必须挂在 `globalThis` 上（与 prisma.ts 的连接池同一做法）：
 * Next.js 生产构建会把本模块打进多个路由 chunk，各自一份模块作用域。若各 chunk 自己 new Map，
 * 写入路由（新增/修改商品、客户、供应商）的写后失效与查询路由的应存数据就会分家：
 * 查询路由按指纹自行同步尚能兜住新鲜度，但 `invalidateSearchCache`（备份恢复 / 账套销毁）
 * 只能清到当前 chunk 那份，其他 chunk 的解密明文会留在进程里继续被返回。
 */
interface SearchCacheRegistry {
  productCaches: Map<string, CacheState<ProductSearchEntry>>;
  customerCaches: Map<string, CacheState<CustomerSearchEntry>>;
  supplierCaches: Map<string, CacheState<SupplierSearchEntry>>;
  customerRankCache: Map<string, CustomerRankCacheEntry>;
}

const globalForSearchCache = globalThis as unknown as {
  __jhErpSearchCache?: SearchCacheRegistry;
};

const searchCacheRegistry = (globalForSearchCache.__jhErpSearchCache ??= {
  productCaches: new Map<string, CacheState<ProductSearchEntry>>(),
  customerCaches: new Map<string, CacheState<CustomerSearchEntry>>(),
  supplierCaches: new Map<string, CacheState<SupplierSearchEntry>>(),
  customerRankCache: new Map<string, CustomerRankCacheEntry>(),
});

const productCaches = searchCacheRegistry.productCaches;
const customerCaches = searchCacheRegistry.customerCaches;
const supplierCaches = searchCacheRegistry.supplierCaches;

/** v2.2.64：基础资料搜索缓存按租户数 LRU 淘汰上限，防止多租户长期运行堆高内存 */
const SEARCH_CACHE_MAX_SCHEMAS = 16;

function touchSchemaCache<V>(map: Map<string, V>, schema: string, value: V): void {
  if (map.has(schema)) map.delete(schema);
  map.set(schema, value);
  while (map.size > SEARCH_CACHE_MAX_SCHEMAS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined || oldestKey === schema) break;
    map.delete(oldestKey);
  }
}

function lower(value: unknown): string {
  return String(value ?? '').trim().toLocaleLowerCase();
}

function emptyState<T>(): CacheState<T> {
  return { rows: new Map(), maxUpdatedAt: 0, count: -1, loadedAt: 0, refreshing: null, generation: 0, backgroundReload: null };
}

/**
 * v2.2.11：事务内刷新用的「脱离副本」。副本不登记在 `productCaches` / `customerCaches` /
 * `supplierCaches` 里，行与水位只活在这一个事务请求里，绝不应该回写进程级共享缓存，
 * 也不该为它排后台全量校正。
 */
const detachedStates = new WeakSet<object>();

function cloneState<T>(state: CacheState<T>): CacheState<T> {
  return {
    rows: new Map(state.rows),
    maxUpdatedAt: state.maxUpdatedAt,
    count: state.count,
    loadedAt: state.loadedAt,
    refreshing: null,
    generation: state.generation,
    backgroundReload: null,
  };
}

/**
 * v2.2.11：刷新入口与每个 `await` 之后的归属 / 代次校验。
 * 旧代码拿到 `state` 就当普通对象写：账套被归档（`invalidateSearchCache` 换了新 state）、
 * 分区被重建，或另一轮刷新已经提交（generation 前进）时，这一轮醒来仍会把这份过期结果
 * 写进已经不在服务流程里的对象（甚至写回共享缓存），共享索引因此被旧快照污染。
 */
function stillCurrent<T>(
  caches: Map<string, CacheState<T>>,
  schema: string,
  state: CacheState<T>,
  generation: number,
): boolean {
  return caches.get(schema) === state && state.generation === generation;
}

/**
 * v2.2.03：后台全量校正（参照 OrderIndexStore.scheduleBackgroundReload）。
 * 同一账套同一时刻只跑一个；启动前记下 generation 与水位，加载完成后只有缓存仍是这份 state、
 * 且期间没有前台提交 / invalidate（generation 未变）时才提交快照并递增 generation；
 * 否则直接丢弃旧快照，避免覆盖更新的数据。
 */
function scheduleBackgroundReload<T>(
  caches: Map<string, CacheState<T>>,
  schema: string,
  state: CacheState<T>,
  loadEntries: () => Promise<Array<[string, T]>>,
): void {
  if (state.backgroundReload) return;
  const generation = state.generation;
  const startWatermark = state.maxUpdatedAt;
  // v2.2.12：排定时刻有没有前台刷新在跑。期间新起（或刚结束）的前台刷新意味着
  // 这份全量快照的读取起点与前台已提交的行不是同一个时刻，回来时会把前台刚补的行盖成旧快照。
  const scheduledBy = state.refreshing;
  state.backgroundReload = loadEntries()
    .then((entries) => {
      if (generation !== state.generation || caches.get(schema) !== state) return;
      if (state.refreshing !== null && state.refreshing !== scheduledBy) return;
      state.rows = new Map(entries);
      // 回退增量水位到加载开始前，下一次查询会补齐加载期间发生的修改
      state.maxUpdatedAt = Math.min(state.maxUpdatedAt, startWatermark);
      state.count = entries.length;
      state.generation += 1;
    })
    .catch(() => {
      // 校正失败不影响现有索引：继续用增量结果，下一个周期再试
      if (generation === state.generation && caches.get(schema) === state) state.loadedAt = 0;
    })
    .finally(() => {
      state.backgroundReload = null;
    });
}

type FingerprintRow = { m: Date | null; c: bigint | number };

/** v1.38：可传入事务客户端，持有咨询锁的事务内刷新缓存时不再向连接池借第二个连接（并发时会互相等待直至超时） */
type DbClient = Pick<ReturnType<typeof getPrismaForSchema>, '$queryRawUnsafe' | 'product' | 'customer' | 'supplier'>;

async function fingerprint(schema: string, table: 'products' | 'customers' | 'suppliers', client?: DbClient): Promise<{ m: number; c: number }> {
  const db = client ?? getPrismaForSchema(schema);
  const rows = await db.$queryRawUnsafe<FingerprintRow[]>(`SELECT max(updated_at) AS m, count(*) AS c FROM "${table}"`);
  const row = rows[0];
  return { m: row?.m ? new Date(row.m).getTime() : 0, c: Number(row?.c ?? 0) };
}

/**
 * 是否需要整表重载而不是增量补行（v2.1.80）。
 *
 * 增量路径只读 `updated_at >= 水位` 的行，因此只要指纹的最大 updated_at **比缓存水位更旧**，
 * 变了的那些行就永远读不到——全量备份导入、系统初始化后的回填都可能把旧 updated_at 的行
 * 写回库中，而总行数未必减少（旧值 `fp.c < state.count` 抓不到这种情况）。
 * 同样地：行数变多但最大 updated_at 没有前进时，新行一定带着「不新于水位」的时间戳，
 * 增量查询按 `gte` 也读不全，一并走全量重载。
 *
 * `fp.m` 与 `state.maxUpdatedAt` 都是毫秒时间戳（number），比较类型一致。
 */
function needFullReload(fp: { m: number; c: number }, state: { count: number; maxUpdatedAt: number }): boolean {
  if (state.count < 0) return true;
  if (fp.c < state.count) return true;
  if (fp.m < state.maxUpdatedAt) return true;
  return fp.c > state.count && fp.m <= state.maxUpdatedAt;
}

function toProductEntry(p: {
  id: string; name: string | null; spec: string | null; pinyin: string | null; skuCode: string | null; barcode: string | null;
  brand: string | null; category: string | null; supplierName: string | null; weight: string | null; origin: string | null; taxCode: string | null; remark: string | null;
  isActive: boolean; updatedAt: Date; variants: Array<{ specName: string | null; skuCode: string | null; barcode: string | null; taxCode: string | null }>;
}): ProductSearchEntry {
  const variants = (p.variants || []).map((v) => ({ specName: v.specName || '', skuCode: v.skuCode || '', barcode: v.barcode || '', taxCode: v.taxCode || '' }));
  // v2.2.16：把商品及规格税收编码纳入缓存搜索串，与 buildProductSearchWhere 及界面提示保持一致
  const parts = [p.name, p.spec, p.pinyin, p.skuCode, p.barcode, p.taxCode, ...variants.flatMap((v) => [v.specName, v.skuCode, v.barcode, v.taxCode])];
  return {
    id: p.id,
    name: p.name || '',
    spec: p.spec || '',
    pinyin: p.pinyin || '',
    skuCode: p.skuCode || '',
    barcode: p.barcode || '',
    isActive: p.isActive,
    updatedAt: p.updatedAt,
    variants,
    haystack: parts.map(lower).filter(Boolean).join('\u0001'),
    sortKeys: {
      name: p.name || '', spec: p.spec || '', skuCode: p.skuCode || '', brand: p.brand || '', category: p.category || '',
      supplierName: p.supplierName || '', weight: p.weight || '', origin: p.origin || '', taxCode: p.taxCode || '', remark: p.remark || '',
    },
  };
}

function toCustomerEntry(c: {
  id: string; name: string | null; pinyin: string | null; phone: string | null; contact: string | null; isActive: boolean; updatedAt: Date;
  address: string | null; paymentTerms: string | null; remark: string | null;
}): CustomerSearchEntry {
  return {
    id: c.id,
    name: c.name || '',
    pinyin: c.pinyin || '',
    phone: c.phone || '',
    contact: c.contact || '',
    isActive: c.isActive,
    updatedAt: c.updatedAt,
    haystack: [c.name, c.pinyin, c.phone, c.contact].map(lower).filter(Boolean).join('\u0001'),
    sortKeys: {
      name: c.name || '', contact: c.contact || '', phone: c.phone || '', address: c.address || '', paymentTerms: c.paymentTerms || '', remark: c.remark || '',
    },
  };
}

function toSupplierEntry(s: {
  id: string; name: string | null; pinyin: string | null; phone: string | null; contact: string | null; isActive: boolean; updatedAt: Date;
}): SupplierSearchEntry {
  return {
    id: s.id,
    name: s.name || '',
    pinyin: s.pinyin || '',
    phone: s.phone || '',
    contact: s.contact || '',
    isActive: s.isActive,
    updatedAt: s.updatedAt,
    haystack: [s.name, s.pinyin, s.phone, s.contact].map(lower).filter(Boolean).join('\u0001'),
  };
}

const productSelect = {
  id: true, name: true, spec: true, pinyin: true, skuCode: true, barcode: true, isActive: true, updatedAt: true,
  brand: true, category: true, supplierName: true, weight: true, origin: true, taxCode: true, remark: true,
  variants: { select: { specName: true, skuCode: true, barcode: true, taxCode: true } },
} as const;

const customerSelect = { id: true, name: true, pinyin: true, phone: true, contact: true, isActive: true, updatedAt: true, address: true, paymentTerms: true, remark: true } as const;

const supplierSelect = { id: true, name: true, pinyin: true, phone: true, contact: true, isActive: true, updatedAt: true } as const;

async function refreshProducts(
  schema: string,
  state: CacheState<ProductSearchEntry>,
  client?: DbClient,
  caches: Map<string, CacheState<ProductSearchEntry>> = productCaches,
): Promise<boolean> {
  const generation = state.generation;
  const current = () => stillCurrent(caches, schema, state, generation);
  if (!current()) return false;
  const db = client ?? getPrismaForSchema(schema);
  const fp = await fingerprint(schema, 'products', client);
  if (!current()) return false;
  const now = Date.now();
  const needFull = needFullReload(fp, state);
  // v2.2.04：先算「这次是否真的要写缓存」，两条前台分支之外不再推进 generation。
  // 旧代码每次查询都 `state.generation += 1`：没有任何数据变化时也把代次往前推，
  // 下游按代次做的记忆化（客户排行缓存、列表结果）每次轮询都失效，等于每查一次全量重算。
  const incremental = !needFull && (fp.m > state.maxUpdatedAt || fp.c !== state.count);
  const changed = needFull || incremental;
  if (needFull) {
    const rows = await db.product.findMany({ select: productSelect });
    if (!current()) return false;
    state.rows = new Map(rows.map((r) => [r.id, toProductEntry(r)]));
    state.loadedAt = now;
  } else if (incremental) {
    // 用 >= 防止同一毫秒内的多次更新被漏掉
    const rows = await db.product.findMany({ where: { updatedAt: { gte: new Date(state.maxUpdatedAt) } }, select: productSelect });
    if (!current()) return false;
    for (const r of rows) state.rows.set(r.id, toProductEntry(r));
  }
  if (changed) state.generation += 1;
  state.maxUpdatedAt = fp.m;
  state.count = fp.c;
  // v2.2.04：定期全量校正挪到前台提交之后调度。旧代码在增量之前启动后台快照，
  // 紧接着前台这一步又把 generation 往前推，后台快照回来时校验不过、被整份丢弃，
  // 于是「定期校正」长期空转。放到最后，后台捕获的已经是本次最新代次与水位。
  if (!needFull && now - state.loadedAt > FULL_RELOAD_MS) {
    state.loadedAt = now;
    // 后台校正用共享客户端池；这里惰性取，避免每次刷新都建一个客户端句柄（也让事务内注入的 client 更干净）
    // v2.2.11：事务内的脱离副本不为它排后台全量校正（没有意义，还会多读一次整表）
    if (!detachedStates.has(state)) {
      scheduleBackgroundReload(caches, schema, state, () =>
        getPrismaForSchema(schema).product.findMany({ select: productSelect })
          .then((rows) => rows.map((r) => [r.id, toProductEntry(r)] as [string, ProductSearchEntry])));
    }
  }
  return true;
}

async function refreshCustomers(
  schema: string,
  state: CacheState<CustomerSearchEntry>,
  client?: DbClient,
  caches: Map<string, CacheState<CustomerSearchEntry>> = customerCaches,
): Promise<boolean> {
  const generation = state.generation;
  const current = () => stillCurrent(caches, schema, state, generation);
  if (!current()) return false;
  const db = client ?? getPrismaForSchema(schema);
  const fp = await fingerprint(schema, 'customers', client);
  if (!current()) return false;
  const now = Date.now();
  const needFull = needFullReload(fp, state);
  // v2.2.04：generation 只在真的写了缓存时推进（见 refreshProducts 的说明）
  const incremental = !needFull && (fp.m > state.maxUpdatedAt || fp.c !== state.count);
  const changed = needFull || incremental;
  if (needFull) {
    const rows = await db.customer.findMany({ select: customerSelect });
    if (!current()) return false;
    state.rows = new Map(rows.map((r) => [r.id, toCustomerEntry(r)]));
    state.loadedAt = now;
  } else if (incremental) {
    const rows = await db.customer.findMany({ where: { updatedAt: { gte: new Date(state.maxUpdatedAt) } }, select: customerSelect });
    if (!current()) return false;
    for (const r of rows) state.rows.set(r.id, toCustomerEntry(r));
  }
  if (changed) state.generation += 1;
  state.maxUpdatedAt = fp.m;
  state.count = fp.c;
  // v2.2.04：定期全量校正放到前台提交之后（见 refreshProducts 的说明）
  if (!needFull && now - state.loadedAt > FULL_RELOAD_MS) {
    state.loadedAt = now;
    if (!detachedStates.has(state)) {
      scheduleBackgroundReload(caches, schema, state, () =>
        getPrismaForSchema(schema).customer.findMany({ select: customerSelect })
          .then((rows) => rows.map((r) => [r.id, toCustomerEntry(r)] as [string, CustomerSearchEntry])));
    }
  }
  return true;
}

async function refreshSuppliers(
  schema: string,
  state: CacheState<SupplierSearchEntry>,
  client?: DbClient,
  caches: Map<string, CacheState<SupplierSearchEntry>> = supplierCaches,
): Promise<boolean> {
  const generation = state.generation;
  const current = () => stillCurrent(caches, schema, state, generation);
  if (!current()) return false;
  const db = client ?? getPrismaForSchema(schema);
  const fp = await fingerprint(schema, 'suppliers', client);
  if (!current()) return false;
  const now = Date.now();
  const needFull = needFullReload(fp, state);
  // v2.2.04：generation 只在真的写了缓存时推进（见 refreshProducts 的说明）
  const incremental = !needFull && (fp.m > state.maxUpdatedAt || fp.c !== state.count);
  const changed = needFull || incremental;
  if (needFull) {
    const rows = await db.supplier.findMany({ select: supplierSelect });
    if (!current()) return false;
    state.rows = new Map(rows.map((r) => [r.id, toSupplierEntry(r)]));
    state.loadedAt = now;
  } else if (incremental) {
    const rows = await db.supplier.findMany({ where: { updatedAt: { gte: new Date(state.maxUpdatedAt) } }, select: supplierSelect });
    if (!current()) return false;
    for (const r of rows) state.rows.set(r.id, toSupplierEntry(r));
  }
  if (changed) state.generation += 1;
  state.maxUpdatedAt = fp.m;
  state.count = fp.c;
  // v2.2.04：定期全量校正放到前台提交之后（见 refreshProducts 的说明）
  if (!needFull && now - state.loadedAt > FULL_RELOAD_MS) {
    state.loadedAt = now;
    if (!detachedStates.has(state)) {
      scheduleBackgroundReload(caches, schema, state, () =>
        getPrismaForSchema(schema).supplier.findMany({ select: supplierSelect })
          .then((rows) => rows.map((r) => [r.id, toSupplierEntry(r)] as [string, SupplierSearchEntry])));
    }
  }
  return true;
}

async function ensureFresh<T>(
  caches: Map<string, CacheState<T>>,
  schema: string,
  refresh: (schema: string, state: CacheState<T>, client?: DbClient, caches?: Map<string, CacheState<T>>) => Promise<boolean>,
  client?: DbClient,
): Promise<CacheState<T>> {
  let state = caches.get(schema);
  if (!state) {
    state = emptyState<T>();
    touchSchemaCache(caches, schema, state);
  } else {
    touchSchemaCache(caches, schema, state);
  }
  if (client) {
    // 事务内：用本事务的连接直接刷新，不等待可能卡在连接池上的共享刷新。
    // v2.2.11：刷新只作用在一份克隆副本上，结果随本次事务请求返回，绝不写回进程级共享缓存。
    // 旧代码直接在这个共享 state 上跑 refresh：事务里读到的行（以及它看到的水位）被留在
    // 全局索引上，事务回滚后缓存里就多了一批「库里并不存在」的行，直到下一次全量重载才纠正；
    // 同时并发的非事务查询会读到只刷新了一半的共享状态。
    const local = cloneState(state);
    detachedStates.add(local);
    const localCaches = new Map<string, CacheState<T>>([[schema, local]]);
    await refresh(schema, local, client, localCaches);
    return local;
  }
  if (!state.refreshing) {
    const s = state;
    s.refreshing = refresh(schema, s, undefined, caches).finally(() => {
      s.refreshing = null;
    });
  }
  const committed = await state.refreshing;
  // v2.2.12：刷新可能没落在这份 state 上——期间账套被归档（`invalidateSearchCache` 换了新 state）
  // 或分区重建时，代次/归属校验会让这轮直接返回 false。旧代码不管结果都 `return state`，
  // 调用方拿到的是已不在服务流程里的旧/空索引（搜索永远空、列表漏行）。
  if (committed && caches.get(schema) === state) return state;

  // 对「当前」的 state 补刷一次（同一账套的并发刷新仍走单飞）
  // v2.2.13：若 invalidateSearchCache 已将 schema 从 caches 删除，必须新建并注册 emptyState，
  // 不能回退到已逐出的旧 state（否则 caches.get(schema) === target 恒为 false，且后续 fallback 会克隆旧数据）。
  let target = caches.get(schema);
  if (!target) {
    target = emptyState<T>();
    touchSchemaCache(caches, schema, target);
  }
  if (!target.refreshing) {
    const s = target;
    s.refreshing = refresh(schema, s, undefined, caches).finally(() => {
      s.refreshing = null;
    });
  }
  const retried = await target.refreshing;
  if (retried && caches.get(schema) === target) return target;

  // 仍有并发刷新在持续改写（或调用方传入的 refresh 无法提交）：放弃共享状态，
  // 回退到脱离副本刷新——本次调用至少读到一份一致快照，且绝不写回进程级缓存。
  const currentShared = caches.get(schema);
  const fallback = currentShared ? cloneState(currentShared) : emptyState<T>();
  detachedStates.add(fallback);
  const fallbackCaches = new Map<string, CacheState<T>>([[schema, fallback]]);
  await refresh(schema, fallback, undefined, fallbackCaches);
  return fallback;
}

export async function getProductSearchRows(schema: string, client?: DbClient): Promise<ProductSearchEntry[]> {
  const state = await ensureFresh(productCaches, schema, refreshProducts, client);
  return Array.from(state.rows.values());
}

export async function getCustomerSearchRows(schema: string, client?: DbClient): Promise<CustomerSearchEntry[]> {
  const state = await ensureFresh(customerCaches, schema, refreshCustomers, client);
  return Array.from(state.rows.values());
}

export async function getSupplierSearchRows(schema: string, client?: DbClient): Promise<SupplierSearchEntry[]> {
  const state = await ensureFresh(supplierCaches, schema, refreshSuppliers, client);
  return Array.from(state.rows.values());
}

/** 名称/规格/拼音/货号/条码（含多规格）包含关键字的商品 */
export async function searchProducts(schema: string, keyword: string, opts: { activeOnly?: boolean } = {}): Promise<ProductSearchEntry[]> {
  const kw = lower(keyword);
  const rows = await getProductSearchRows(schema);
  if (!kw) return rows.filter((r) => !opts.activeOnly || r.isActive);
  return rows.filter((r) => (!opts.activeOnly || r.isActive) && r.haystack.includes(kw));
}

function productFilterValues(row: ProductSearchEntry, field: ProductStructuredFilterField): string[] {
  switch (field) {
    case 'name': return [row.name];
    case 'skuCode': return [row.skuCode, ...row.variants.map((variant) => variant.skuCode)];
    case 'barcode': return [row.barcode, ...row.variants.map((variant) => variant.barcode)];
    case 'spec': return [row.spec, ...row.variants.map((variant) => variant.specName)];
    case 'category':
    case 'supplierName':
    case 'brand':
    case 'weight':
    case 'origin': return [row.sortKeys[field]];
    case 'taxCode': return [row.sortKeys.taxCode, ...row.variants.map((variant) => variant.taxCode)];
  }
}

/** Pure matcher for the case-insensitive substring semantics used by structured product filters. */
export function filterProductSearchRows(
  rows: readonly ProductSearchEntry[],
  keyword: string,
  filters: ProductStructuredFilters = {},
  opts: { activeOnly?: boolean } = {},
): ProductSearchEntry[] {
  const kw = lower(keyword);
  const activeFilters = Object.entries(filters)
    .filter((entry): entry is [ProductStructuredFilterField, string] => Boolean(entry[1]?.trim()))
    .map(([field, value]) => [field, value.trim().toLowerCase()] as const);
  return rows.filter((row) => {
    if (opts.activeOnly && !row.isActive) return false;
    if (kw && !row.haystack.includes(kw)) return false;
    return activeFilters.every(([field, value]) => productFilterValues(row, field)
      .some((actual) => actual.toLowerCase().includes(value)));
  });
}

/** q and structured encrypted-text filters share one decrypted cache read and preserve AND semantics. */
export async function searchProductsByFilters(
  schema: string,
  keyword: string,
  filters: ProductStructuredFilters,
  opts: { activeOnly?: boolean } = {},
): Promise<ProductSearchEntry[]> {
  return filterProductSearchRows(await getProductSearchRows(schema), keyword, filters, opts);
}

/** 名称/拼音/电话/联系人包含关键字的客户 */
export async function searchCustomers(schema: string, keyword: string, opts: { activeOnly?: boolean; fields?: Array<'name' | 'pinyin' | 'phone' | 'contact'> } = {}): Promise<CustomerSearchEntry[]> {
  const kw = lower(keyword);
  const rows = await getCustomerSearchRows(schema);
  const fields = opts.fields;
  return rows.filter((r) => {
    if (opts.activeOnly && !r.isActive) return false;
    if (!kw) return true;
    if (!fields) return r.haystack.includes(kw);
    return fields.some((f) => lower(r[f]).includes(kw));
  });
}

/** 纯匹配器：searchSuppliers 与测试共用（大小写不敏感、去空格；支持按权限限制搜索字段） */
export function filterSupplierSearchRows(
  rows: readonly SupplierSearchEntry[],
  keyword: string,
  opts: { activeOnly?: boolean; fields?: Array<'name' | 'pinyin' | 'phone' | 'contact'> } = {},
): SupplierSearchEntry[] {
  const kw = lower(keyword);
  const fields = opts.fields;
  return rows.filter((r) => {
    if (opts.activeOnly && !r.isActive) return false;
    if (!kw) return true;
    if (!fields) return r.haystack.includes(kw);
    return fields.some((f) => lower(r[f]).includes(kw));
  });
}

/** 名称/拼音/电话/联系人包含关键字的供应商（采购单综合搜索与供应商列表共用） */
export async function searchSuppliers(
  schema: string,
  keyword: string,
  opts: { activeOnly?: boolean; fields?: Array<'name' | 'pinyin' | 'phone' | 'contact'> } = {},
): Promise<SupplierSearchEntry[]> {
  return filterSupplierSearchRows(await getSupplierSearchRows(schema), keyword, opts);
}

/**
 * 返回匹配 ID 列表；匹配数过多时按最近更新截断，避免生成超长 IN 列表。
 * truncated=true 时调用方必须显式处理（例如回退到完整的数据库兼容筛选路径），不得静默丢弃结果。
 */
export function limitIds<T extends { id: string; updatedAt: Date }>(rows: T[], max = MAX_MATCH_IDS): { ids: string[]; truncated: boolean } {
  if (rows.length <= max) return { ids: rows.map((r) => r.id), truncated: false };
  const sorted = [...rows].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  return { ids: sorted.slice(0, max).map((r) => r.id), truncated: true };
}

/** 测试/运维用：清空指定账套缓存（客户名次缓存的键也含账套，必须一起清，否则备份恢复后可能命中旧名次） */
export function invalidateSearchCache(schema?: string) {
  if (schema) {
    // v2.2.03：作废在途的后台全量校正（其 .then 校验 generation 与 caches.get(schema) === state）
    const productState = productCaches.get(schema);
    if (productState) productState.generation = (productState.generation ?? 0) + 1;
    const customerState = customerCaches.get(schema);
    if (customerState) customerState.generation = (customerState.generation ?? 0) + 1;
    const supplierState = supplierCaches.get(schema);
    if (supplierState) supplierState.generation = (supplierState.generation ?? 0) + 1;
    productCaches.delete(schema);
    customerCaches.delete(schema);
    supplierCaches.delete(schema);
    customerRankCache.delete(schema);
  } else {
    productCaches.forEach((state) => { state.generation = (state.generation ?? 0) + 1; });
    customerCaches.forEach((state) => { state.generation = (state.generation ?? 0) + 1; });
    supplierCaches.forEach((state) => { state.generation = (state.generation ?? 0) + 1; });
    productCaches.clear();
    customerCaches.clear();
    supplierCaches.clear();
    customerRankCache.clear();
  }
}

/** 名称完全相等的商品 ID（替代对密文字段 `where: { name }` 的全表解密扫描） */
export async function findProductIdsByExactName(schema: string, name: string, client?: DbClient): Promise<string[]> {
  const rows = await getProductSearchRows(schema, client);
  return rows.filter((r) => r.name === name).map((r) => r.id);
}

/** 全部客户名称（含停用），用于重名校验 */
export async function listCustomerNames(schema: string, client?: DbClient): Promise<string[]> {
  return (await getCustomerSearchRows(schema, client)).map((r) => r.name);
}

/**
 * v1.37：按加密列排序时只在内存索引上比较已解密排序键。
 * 调用方先用 SQL 取出满足筛选条件的 ID（只取 id 一列，无需解密），这里按排序键稳定排序后返回本页 ID。
 */
export async function pageIdsBySortKey(
  kind: 'product' | 'customer',
  schema: string,
  ids: readonly string[],
  field: string,
  direction: 'asc' | 'desc',
  skip: number,
  take: number,
): Promise<string[]> {
  const state = kind === 'product'
    ? await ensureFresh(productCaches, schema, refreshProducts)
    : await ensureFresh(customerCaches, schema, refreshCustomers);
  const rows = state.rows as Map<string, { sortKeys: Record<string, string> }>;
  const sign = direction === 'asc' ? 1 : -1;
  const keyed = ids.map((id, index) => ({ id, index, key: rows.get(id)?.sortKeys[field] ?? '' }));
  keyed.sort((a, b) => {
    const aEmpty = a.key === '';
    const bEmpty = b.key === '';
    if (aEmpty || bEmpty) return aEmpty === bEmpty ? a.index - b.index : aEmpty ? 1 : -1;
    const c = sortCollator.compare(a.key, b.key);
    return c === 0 ? a.index - b.index : c * sign;
  });
  return keyed.slice(skip, skip + take).map((row) => row.id);
}

const sortCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/** v1.37：客户名称排名（销售单按客户名排序用），按缓存版本惰性重建 */
const customerRankCache = searchCacheRegistry.customerRankCache;
export async function customerNameRanks(schema: string): Promise<Map<string, number>> {
  const state = await ensureFresh(customerCaches, schema, refreshCustomers);
  const version = `${state.generation}:${state.maxUpdatedAt}:${state.count}:${state.loadedAt}:${state.rows.size}`;
  const cached = customerRankCache.get(schema);
  if (cached && cached.version === version) return cached.rank;
  const sorted = Array.from(state.rows.values()).sort((a, b) => sortCollator.compare(a.sortKeys.name, b.sortKeys.name) || a.id.localeCompare(b.id));
  const rank = new Map(sorted.map((row, index) => [row.id, index]));
  // v2.2.11：只缓存「当前登记的这份 state」算出来的排行。旧代码无条件写回：刷新期间账套被归档 /
  // 分区被重建时，一份来自废弃 state 的排行会占着 schema 位置，后续查询按新 state 的版本号
  // 才发现不匹配、白算一遍；更糟的是它包含的行已经不是库里应有的行。
  if (customerCaches.get(schema) === state) touchSchemaCache(customerRankCache, schema, { version, rank });
  return rank;
}
