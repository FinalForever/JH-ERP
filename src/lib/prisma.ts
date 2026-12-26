import { AsyncLocalStorage } from 'async_hooks';
import { sumDecimal4 } from '@/lib/money';
import { PrismaClient } from '@/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { BudgetedPgClient, getPgPoolMax } from './pg-connection-budget';
import { tenantLoginCredentials, tenantRoleName } from './tenant-login-credentials.mjs';
import {
  cloneWriteDataForEncryption,
  collectWhereSelect,
  compareScalars,
  decryptResultDeep,
  encryptWriteData,
  hasEncryptedWhereFilter,
  isEncryptedField,
  matchesDecryptedWhere,
  stripEncryptedWhere,
} from './crypto-field';
import {
  aggregateMatchedIds,
  assertFindManyPageArgs,
  assertFindFirstPageArgs,
  chunkIds,
  DETAIL_FETCH_CHUNK,
  encryptedMatchKey,
  encryptedMatchOrderKey,
  normalizeScanOrderBy,
  plannedMatch,
  scanEncryptedMatchIds,
  sliceMatchPage,
  type SharedMatchCache,
} from './encrypted-search';
import { noteOrderIndexWrite, trackOrderIndexTransaction } from './order-index-dirty';

type ParsedOrderTerm = {
  field: string;
  direction: 'asc' | 'desc';
  nulls?: 'first' | 'last';
};

function parseOrderByTerms(orderBy: unknown): ParsedOrderTerm[] {
  if (!orderBy || typeof orderBy !== 'object') return [];
  const items = Array.isArray(orderBy) ? orderBy : [orderBy];
  const terms: ParsedOrderTerm[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const [field, spec] of Object.entries(item as Record<string, unknown>)) {
      if (spec === 'asc' || spec === 'desc') {
        terms.push({ field, direction: spec });
      } else if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        const obj = spec as { sort?: unknown; nulls?: unknown };
        if (obj.sort === 'asc' || obj.sort === 'desc') {
          terms.push({
            field,
            direction: obj.sort,
            nulls: obj.nulls === 'first' || obj.nulls === 'last' ? obj.nulls : undefined,
          });
        }
      }
    }
  }
  return terms;
}

function hasEncryptedOrderBy(model: string, orderBy: unknown): boolean {
  return parseOrderByTerms(orderBy).some((term) => isEncryptedField(model, term.field));
}

function sortRowsByOrderBy(
  rows: Array<Record<string, unknown>>,
  orderBy: unknown,
): Array<Record<string, unknown>> {
  const terms = parseOrderByTerms(orderBy);
  if (terms.length === 0 || rows.length <= 1) return rows;
  return [...rows].sort((left, right) => {
    for (const term of terms) {
      const a = left[term.field];
      const b = right[term.field];
      const aNull = a === null || a === undefined;
      const bNull = b === null || b === undefined;
      if (aNull && bNull) continue;
      if (aNull || bNull) {
        const nullsFirst = term.nulls ? term.nulls === 'first' : term.direction === 'desc';
        if (aNull) return nullsFirst ? -1 : 1;
        return nullsFirst ? 1 : -1;
      }
      const cmp = compareScalars(a, b);
      if (cmp !== null && cmp !== 0) {
        return term.direction === 'desc' ? -cmp : cmp;
      }
      if (typeof a === 'boolean' && typeof b === 'boolean' && a !== b) {
        const boolCmp = Number(a) - Number(b);
        return term.direction === 'desc' ? -boolCmp : boolCmp;
      }
    }
    return 0;
  });
}

function hasEncryptedAggregateExtreme(model: string, args: Record<string, unknown>): boolean {
  for (const key of ['_min', '_max'] as const) {
    const selected = args[key];
    if (!selected || typeof selected !== 'object') continue;
    for (const [field, enabled] of Object.entries(selected as Record<string, unknown>)) {
      if (enabled === true && isEncryptedField(model, field)) return true;
    }
  }
  return false;
}

function normalizeDistinctFields(distinct: unknown): string[] {
  if (typeof distinct === 'string' && distinct.trim()) return [distinct.trim()];
  if (Array.isArray(distinct)) {
    return distinct.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map((f) => f.trim());
  }
  return [];
}

function serializeDistinctValue(value: unknown): unknown {
  if (value === undefined) return { __t: 'undefined' };
  if (value === null) return { __t: 'null' };
  if (value instanceof Date) return { __t: 'date', v: value.toISOString() };
  if (typeof value === 'bigint') return { __t: 'bigint', v: value.toString() };
  if (Buffer.isBuffer(value)) return { __t: 'bytes', v: value.toString('base64') };
  if (typeof value === 'object' && value !== null) {
    const ctorName = (value as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === 'Decimal') return { __t: 'decimal', v: String(value) };
  }
  return value;
}

function deduplicateByDistinct(
  rows: Array<Record<string, unknown>>,
  distinctFields: string[],
): Array<Record<string, unknown>> {
  if (distinctFields.length === 0 || rows.length <= 1) return rows;
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const key = JSON.stringify(distinctFields.map((f) => serializeDistinctValue(row[f])));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

const globalForPrisma = globalThis as unknown as {
  __jhErpPrismaPool?: Map<string, PrismaClient>;
  __jhErpPrismaPgPools?: Map<string, Pool>;
  __jhErpPrismaLastUsedAt?: Map<string, number>;
  __jhErpPrismaInFlightOps?: Map<string, number>;
  __jhErpPrismaEvictTimer?: ReturnType<typeof setInterval>;
  __jhErpAsyncContext?: {
    tenant: AsyncLocalStorage<string>;
    transaction: AsyncLocalStorage<{ schema: string; tx: unknown }>;
    internalScan: AsyncLocalStorage<string>;
    matchCache: AsyncLocalStorage<SharedMatchCache>;
  };
};

/**
 * 请求级异步上下文必须全进程共用一份：Next.js 会为不同路由打包出多个模块实例，
 * 而 Prisma 客户端（带扩展）通过 globalThis 缓存可能由另一个实例创建；
 * 若 AsyncLocalStorage 各自新创建，扩展就看不到路由设置的账套 / 事务 / 命中集合缓存。
 */
const prismaAsyncContext = (globalForPrisma.__jhErpAsyncContext ??= {
  tenant: new AsyncLocalStorage<string>(),
  transaction: new AsyncLocalStorage<{ schema: string; tx: unknown }>(),
  internalScan: new AsyncLocalStorage<string>(),
  matchCache: new AsyncLocalStorage<SharedMatchCache>(),
});

const tenantStorage = prismaAsyncContext.tenant;
const encryptedWhereTransactionStorage = prismaAsyncContext.transaction;
const encryptedWhereInternalScanStorage = prismaAsyncContext.internalScan;
const encryptedMatchCacheStorage = prismaAsyncContext.matchCache;

const MAX_PRISMA_POOL_CLIENTS = 64;
const PRISMA_POOL_EVICT_GRACE_MS = 30_000;
const MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS = 50_000;
const prismaPool: Map<string, PrismaClient> =
  globalForPrisma.__jhErpPrismaPool ?? new Map<string, PrismaClient>();
const prismaPgPools: Map<string, Pool> =
  globalForPrisma.__jhErpPrismaPgPools ?? new Map<string, Pool>();
const prismaLastUsedAt: Map<string, number> =
  globalForPrisma.__jhErpPrismaLastUsedAt ?? new Map<string, number>();
const prismaInFlightOps: Map<string, number> =
  globalForPrisma.__jhErpPrismaInFlightOps ?? new Map<string, number>();

globalForPrisma.__jhErpPrismaPool = prismaPool;
globalForPrisma.__jhErpPrismaPgPools = prismaPgPools;
globalForPrisma.__jhErpPrismaLastUsedAt = prismaLastUsedAt;
globalForPrisma.__jhErpPrismaInFlightOps = prismaInFlightOps;

function beginSchemaOp(schema: string): void {
  prismaInFlightOps.set(schema, (prismaInFlightOps.get(schema) ?? 0) + 1);
  prismaLastUsedAt.set(schema, Date.now());
}

function endSchemaOp(schema: string): void {
  const next = Math.max(0, (prismaInFlightOps.get(schema) ?? 1) - 1);
  if (next === 0) prismaInFlightOps.delete(schema);
  else prismaInFlightOps.set(schema, next);
  prismaLastUsedAt.set(schema, Date.now());
}

function evictIdlePrismaClients(excludeSchema?: string): void {
  if (prismaPool.size <= MAX_PRISMA_POOL_CLIENTS) {
    if (globalForPrisma.__jhErpPrismaEvictTimer) {
      clearInterval(globalForPrisma.__jhErpPrismaEvictTimer);
      globalForPrisma.__jhErpPrismaEvictTimer = undefined;
    }
    return;
  }
  const now = Date.now();
  for (const [candidateKey, candidateClient] of prismaPool.entries()) {
    if (candidateKey === 'public' || candidateKey === excludeSchema) continue;
    if ((prismaInFlightOps.get(candidateKey) ?? 0) > 0) continue;
    const candidatePgPool = prismaPgPools.get(candidateKey);
    if (candidatePgPool && ((candidatePgPool.totalCount - candidatePgPool.idleCount) > 0 || candidatePgPool.waitingCount > 0)) {
      continue;
    }
    const lastUsed = prismaLastUsedAt.get(candidateKey) ?? 0;
    if (now - lastUsed < PRISMA_POOL_EVICT_GRACE_MS) continue;
    prismaPool.delete(candidateKey);
    prismaPgPools.delete(candidateKey);
    prismaLastUsedAt.delete(candidateKey);
    prismaInFlightOps.delete(candidateKey);
    void candidateClient.$disconnect().catch(() => {});
    if (prismaPool.size <= MAX_PRISMA_POOL_CLIENTS) break;
  }
  if (prismaPool.size > MAX_PRISMA_POOL_CLIENTS && !globalForPrisma.__jhErpPrismaEvictTimer) {
    const timer = setInterval(() => evictIdlePrismaClients(), PRISMA_POOL_EVICT_GRACE_MS);
    timer.unref?.();
    globalForPrisma.__jhErpPrismaEvictTimer = timer;
  } else if (prismaPool.size <= MAX_PRISMA_POOL_CLIENTS && globalForPrisma.__jhErpPrismaEvictTimer) {
    clearInterval(globalForPrisma.__jhErpPrismaEvictTimer);
    globalForPrisma.__jhErpPrismaEvictTimer = undefined;
  }
}

const VALID_SCHEMA_RE = /^(public|jh_t_[a-z0-9_]{3,40})$/;

export function isValidTenantSchema(schema: string): boolean {
  return VALID_SCHEMA_RE.test(schema);
}

/**
 * v2.1.55：非法账套 schema 名称一律拒绝（fail-closed），不再静默回退到 public。
 * 旧行为会把格式异常的账套名（理论上只可能来自被篡改的数据或代码缺陷）路由到 public（主账套 + 平台表），
 * 那里运行账号有完整 DML 权限，等于绕过数据库层账套隔离。
 */
export function requireValidTenantSchema(schemaName: string): string {
  if (typeof schemaName !== 'string' || !VALID_SCHEMA_RE.test(schemaName)) {
    throw new Error('JH-ERP: 拒绝使用非法的账套 schema 名称');
  }
  return schemaName;
}

/**
 * v2.1.56：数据库层租户隔离。每个 jh_t_* 账套 schema 对应一个数据库作用域独立 LOGIN 角色 jh_tr_<数据库标签>_<后缀>，只拥有本 schema 的增删改查；
 * 应用按租户角色直接认证，运行账号不属于任何租户角色。名称规则须与
 * database/roles/application-roles.sql 中 jh_erp_meta.tenant_role_name() 一致。public（主账套 + 平台表）不使用账套角色。
 */
export function tenantRoleForSchema(schemaName: string, databaseName?: string): string | null {
  if (schemaName === 'public' || !isValidTenantSchema(schemaName)) return null;
  return tenantRoleName(schemaName, databaseName);
}

/**
 * 每个账套的连接池独立，连接在握手时直接以该账套专属 LOGIN 角色认证，并固定 search_path；
 * 不再使用共享运行账号的 SET ROLE 权限。错误凭据或缺失角色会令握手失败（fail-closed）。
 */
export function buildTenantSessionOptions(schemaName: string): string {
  const safe = requireValidTenantSchema(schemaName);
  return `-c search_path="${safe}"`;
}

export function enterTenantSchema(schemaName: string): void {
  const safe = requireValidTenantSchema(schemaName);
  tenantStorage.enterWith(safe);
  // 请求边界：命中集合缓存只在一个请求内复用，写入时清空，避免跨请求读到旧结果
  encryptedMatchCacheStorage.enterWith(new Map());
}

export function getCurrentTenantSchema(): string {
  const schemaName = tenantStorage.getStore();
  if (schemaName === undefined) {
    throw new Error('JH-ERP: 缺少显式账套上下文，拒绝默认路由到 public');
  }
  return requireValidTenantSchema(schemaName);
}

export function buildTenantDatabaseUrl(schemaName: string): string {
  const safe = requireValidTenantSchema(schemaName);
  // Never hide a missing/invalid tenant secret by returning the shared runtime URL.
  const credentials = safe === 'public' ? null : tenantLoginCredentials(safe);
  const raw = process.env.DATABASE_URL || '';
  if (!raw) {
    if (credentials) throw new Error('JH-ERP: 无法安全构造租户 PostgreSQL 连接串：DATABASE_URL 缺失');
    return raw;
  }
  try {
    const u = new URL(raw);
    u.searchParams.set('schema', safe);
    if (safe !== 'public' && !u.searchParams.has('connection_limit')) {
      u.searchParams.set('connection_limit', '5');
    }
    if (credentials) {
      u.username = credentials.roleName;
      u.password = credentials.password;
    }
    return u.toString();
  } catch {
    if (credentials) throw new Error('JH-ERP: 无法安全构造租户 PostgreSQL 连接串');
    return raw;
  }
}

/**
 * v2.0：给 pg 驱动用的连接串——去掉 Prisma 专用的 schema / connection_limit 等参数
 * （Schema 由适配器的 schema 选项与 search_path 决定，连接数由连接池 max 决定）。
 */
export function buildPgConnectionString(schemaName: string): string {
  const safe = requireValidTenantSchema(schemaName);
  // pg parses connectionString after other config properties, so user/password
  // must be embedded in this URL rather than passed as separate Pool options.
  const raw = safe === 'public' ? process.env.DATABASE_URL || '' : buildTenantDatabaseUrl(safe);
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    for (const key of ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer', 'statement_cache_size']) {
      u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
    if (safe !== 'public') throw new Error('JH-ERP: 无法安全构造租户 PostgreSQL 连接串');
    return raw;
  }
}

export function getPrismaForSchema(schemaName: string): PrismaClient {
  const safe = requireValidTenantSchema(schemaName);
  const existing = prismaPool.get(safe);
  if (existing) {
    // v2.2.73：命中时刷新 LRU 顺序与最近访问时间戳
    prismaPool.delete(safe);
    prismaPool.set(safe, existing);
    prismaLastUsedAt.set(safe, Date.now());
    return existing;
  }

  const poolMax = getPgPoolMax(safe === 'public' ? 'public' : 'tenant');
  // 每个 Schema 仍使用独立池与固定 search_path；public 池仅使用预算的一半，
  // 余量供当前租户池使用。预算为 2 时两池各 max=1，避免并行列表查询因
  // 第二条租户连接被 public 空闲连接占用而卡在全局许可队列。
  const pool = new Pool({
    connectionString: buildPgConnectionString(safe),
    max: poolMax,
    connectionTimeoutMillis: 20_000,
    // A live idle socket still owns a process-wide permit; release it quickly
    // so a different schema pool can acquire capacity when it becomes active.
    idleTimeoutMillis: 1_000,
    options: buildTenantSessionOptions(safe),
    Client: BudgetedPgClient,
  });
  const adapter = new PrismaPg(pool, { schema: safe, disposeExternalPool: true });
  const baseClient = new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

  const client = baseClient.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          beginSchemaOp(safe);
          try {
          if (model && encryptedWhereInternalScanStorage.getStore() === safe) {
            // 内部分批扫描：不再拦截加密条件，也不在这里解密（由扫描 / 回查调用方按批解密，
            // 避免对每批行对象做两次递归遍历）
            return await query(args);
          }

          let queryArgs = args;
          if (model && args && typeof args === 'object') {
            let a = args as Record<string, unknown>;

            // 1. 写入前克隆并全量 AES-256-GCM 加密（含嵌套子表 items/variants；创建操作同步加密 schema @default 默认值）
            // 克隆可避免原地改写调用方传入的 data 对象，防止事务重试复用对象时发生二次加密。
            if (
              operation === 'create' ||
              operation === 'createMany' ||
              operation === 'createManyAndReturn'
            ) {
              if (a.data !== undefined) {
                a = { ...a, data: cloneWriteDataForEncryption(a.data) };
                encryptWriteData(model, a.data, { applyCreateDefaults: true });
                queryArgs = a as unknown as typeof args;
              }
            } else if (
              operation === 'update' ||
              operation === 'updateMany' ||
              operation === 'updateManyAndReturn'
            ) {
              if (a.data !== undefined) {
                a = { ...a, data: cloneWriteDataForEncryption(a.data) };
                encryptWriteData(model, a.data);
                queryArgs = a as unknown as typeof args;
              }
            } else if (operation === 'upsert') {
              const clonedUpsert: Record<string, unknown> = { ...a };
              if (a.create !== undefined) {
                clonedUpsert.create = cloneWriteDataForEncryption(a.create);
                encryptWriteData(model, clonedUpsert.create, { applyCreateDefaults: true });
              }
              if (a.update !== undefined) {
                clonedUpsert.update = cloneWriteDataForEncryption(a.update);
                encryptWriteData(model, clonedUpsert.update);
              }
              a = clonedUpsert;
              queryArgs = a as unknown as typeof args;
            }
            // 写操作前先失效同一请求内的密文命中集合（写完成后再次失效以消除并发读竞态）
            const isWriteOp = /^(create|update|delete|upsert)/.test(operation);
            if (isWriteOp) {
              encryptedMatchCacheStorage.getStore()?.clear();
            }

            // 1.5 v2.2.33：updateMany / updateManyAndReturn / deleteMany 的 where 命中加密字段时，
            // 先按密文扫描定位命中主键，再按 id IN 分块下推写操作，避免直接按明文条件静默匹配 0 行。
            if (
              (operation === 'updateMany' || operation === 'updateManyAndReturn' || operation === 'deleteMany') &&
              a.where &&
              hasEncryptedWhereFilter(model, a.where)
            ) {
              const originalWhere = a.where as Record<string, unknown>;
              const sqlWhere = stripEncryptedWhere(model, originalWhere);
              const transactionContext = encryptedWhereTransactionStorage.getStore();
              const queryClient = transactionContext?.schema === safe ? transactionContext.tx : baseClient;
              const delegate = (queryClient as Record<string, {
                findMany?: (q: unknown) => Promise<unknown[]>;
              }>)[model.charAt(0).toLowerCase() + model.slice(1)];

              if (delegate && typeof delegate.findMany === 'function') {
                const findManyRaw = delegate.findMany.bind(delegate);
                const scanFindMany = async (queryArgs: Record<string, unknown>) =>
                  (await encryptedWhereInternalScanStorage.run(safe, () => findManyRaw(queryArgs))) as Array<Record<string, unknown>>;
                const match = await scanEncryptedMatchIds(
                  { findMany: scanFindMany },
                  {
                    model,
                    where: originalWhere,
                    sqlWhere,
                    select: collectWhereSelect(model, originalWhere),
                  },
                );
                if (match.ids.length === 0) {
                  encryptedMatchCacheStorage.getStore()?.clear();
                  return operation === 'updateManyAndReturn' ? [] : { count: 0 };
                }

                try {
                  if (operation === 'updateManyAndReturn') {
                    const returnedRows: unknown[] = [];
                    for (const chunk of chunkIds(match.ids, DETAIL_FETCH_CHUNK)) {
                      // v2.2.38：写回时保留剥离后的原始 SQL 筛选条件（AND sqlWhere），不再只按 id 下推、
                      // 丢掉原来的筛选条件；扫描后被改到不再满足条件的行不会被误伤。
                      // match.ids 均来自当前模型的 id 回查，按 typeof args 收窄以通过 Prisma 全模型联合参数类型检查
                      const chunkArgs = { ...a, where: { AND: [sqlWhere, { id: { in: chunk } }] } } as unknown as typeof args;
                      const chunkRes = await query(chunkArgs);
                      noteOrderIndexWrite(safe, model, operation, chunkArgs, chunkRes);
                      if (Array.isArray(chunkRes)) returnedRows.push(...chunkRes);
                    }
                    return decryptResultDeep(returnedRows, { model });
                  }
                  let totalCount = 0;
                  for (const chunk of chunkIds(match.ids, DETAIL_FETCH_CHUNK)) {
                    // v2.2.38：同 updateManyAndReturn，写回时保留原始 SQL 筛选条件
                    const chunkArgs = { ...a, where: { AND: [sqlWhere, { id: { in: chunk } }] } } as unknown as typeof args;
                    const chunkRes = await query(chunkArgs);
                    noteOrderIndexWrite(safe, model, operation, chunkArgs, chunkRes);
                    totalCount += Number((chunkRes as { count?: number } | null | undefined)?.count ?? 0);
                  }
                  return { count: totalCount };
                } finally {
                  encryptedMatchCacheStorage.getStore()?.clear();
                }
              }
            }

            // 2. 查询条件、orderBy、distinct 或 aggregate _min/_max 命中加密字段时，内存中严格解密后精确过滤、排序、去重与聚合
            const distinctFields = normalizeDistinctFields(a.distinct);
            const hasEncryptedDistinct = distinctFields.some((f) => isEncryptedField(model, f));
            const hasEncryptedAggExtreme = operation === 'aggregate' && hasEncryptedAggregateExtreme(model, a);
            const isFindFirst = operation === 'findFirst' || operation === 'findFirstOrThrow';
            const hasEncryptedOrder =
              (operation === 'findMany' || isFindFirst || operation === 'count' || operation === 'aggregate') &&
              hasEncryptedOrderBy(model, a.orderBy);
            const throwNotFound = (): never => {
              throw Object.assign(new Error(`No ${model} found`), { name: 'NotFoundError', code: 'P2025' });
            };
            if (
              (operation === 'findMany' || isFindFirst || operation === 'count' || operation === 'aggregate') &&
              ((a.where && hasEncryptedWhereFilter(model, a.where)) || hasEncryptedDistinct || hasEncryptedAggExtreme || hasEncryptedOrder)
            ) {
              const originalWhere = (a.where && typeof a.where === 'object' ? a.where : {}) as Record<string, unknown>;
              const sqlWhere = stripEncryptedWhere(model, originalWhere);
              const transactionContext = encryptedWhereTransactionStorage.getStore();
              const queryClient = transactionContext?.schema === safe ? transactionContext.tx : baseClient;
              const delegate = (queryClient as Record<string, {
                findMany?: (q: unknown) => Promise<unknown[]>;
                findUnique?: (q: unknown) => Promise<Record<string, unknown> | null>;
                aggregate?: (q: unknown) => Promise<unknown>;
              }>)[model.charAt(0).toLowerCase() + model.slice(1)];

              if (delegate && typeof delegate.findMany === 'function') {
                const findManyRaw = delegate.findMany.bind(delegate);
                const findUniqueRaw = typeof delegate.findUnique === 'function' ? delegate.findUnique.bind(delegate) : null;
                const aggregateRaw = typeof delegate.aggregate === 'function' ? delegate.aggregate.bind(delegate) : null;
                const scanFindMany = async (queryArgs: Record<string, unknown>) =>
                  (await encryptedWhereInternalScanStorage.run(safe, () => findManyRaw(queryArgs))) as Array<Record<string, unknown>>;
                const scanAggregate = async (queryArgs: Record<string, unknown>) => {
                  if (!aggregateRaw) throw new Error('JH-ERP: aggregate 不受支持的数据访问对象');
                  return (await encryptedWhereInternalScanStorage.run(safe, () => aggregateRaw(queryArgs))) as Record<string, unknown>;
                };

                // findFirst 的分页参数先按 Prisma 引擎规则校验：加密条件走应用层扫描时引擎不再校验，
                // 不校验会让 take 非法 / skip 为负的调用在两条路径上表现不一致。
                if (operation === 'findMany') assertFindManyPageArgs(a);
                if (isFindFirst) assertFindFirstPageArgs(a);

                // distinct / cursor / count.select / aggregate.skip|take 无法用命中 id 集合等价重建，
                // 这些少数情形继续走原来的单次扫描路径。
                // v2.2.15：count 带 skip/take 时与 aggregate 一致退出分批，避免静默忽略分页参数
                const canBatch =
                  a.distinct === undefined &&
                  a.cursor === undefined &&
                  !hasEncryptedAggExtreme &&
                  !hasEncryptedOrder &&
                  !(operation === 'count' && a.select !== undefined) &&
                  !((operation === 'count' || operation === 'aggregate') && (a.skip !== undefined || a.take !== undefined));

                if (canBatch) {
                  // 按批（游标）只读 where 涉及的列并解密匹配：峰值内存为“一批行 + 命中 id”，
                  // 不再是整表行对象；同一请求内相同条件只扫一次，count / aggregate 共用命中集。
                  // 缓存键分两层：`(model, where)` 决定命中集合，`orderBy` 决定返回顺序。
                  // 只有 findMany / findFirst 的返回顺序受 orderBy 影响；count / aggregate 不关心顺序，
                  // 传 null 以复用同一 (model, where) 下任意一次已注册的扫描（含 findMany 的）。
                  const scanOrder = operation === 'findMany' || isFindFirst ? a.orderBy : undefined;
                  const normalizedOrder = normalizeScanOrderBy(scanOrder);
                  const match = await plannedMatch(
                    encryptedMatchCacheStorage.getStore(),
                    encryptedMatchKey(model, sqlWhere, originalWhere),
                    normalizedOrder ? encryptedMatchOrderKey(normalizedOrder) : null,
                    () => scanEncryptedMatchIds(
                      { findMany: scanFindMany },
                      {
                        model,
                        where: originalWhere,
                        sqlWhere,
                        select: collectWhereSelect(model, originalWhere),
                        orderBy: scanOrder,
                      },
                    ),
                  );

                  if (operation === 'count') return match.ids.length;
                  if (operation === 'aggregate') {
                    return aggregateMatchedIds({ aggregate: scanAggregate }, match.ids, a);
                  }

                  const origSkip = typeof a.skip === 'number' ? a.skip : 0;
                  const origTake = typeof a.take === 'number' ? a.take : undefined;
                  // findFirst 是「跳过 skip 条后的那一条」（take 缺省按 1），不能直接取命中集合首条；
                  // skip 超出命中数时为空页，findFirst 因而返回 null。
                  const pageIds = sliceMatchPage(
                    match.ids,
                    isFindFirst ? { skip: origSkip, take: origTake ?? 1 } : { skip: origSkip, take: origTake },
                  );
                  if (pageIds.length === 0) return operation === 'findFirstOrThrow' ? throwNotFound() : operation === 'findFirst' ? null : [];

                  const detailArgs: Record<string, unknown> = { ...a };
                  delete detailArgs.skip;
                  delete detailArgs.take;
                  delete detailArgs.cursor;
                  const requestedSelect =
                    detailArgs.select && typeof detailArgs.select === 'object'
                      ? (detailArgs.select as Record<string, unknown>)
                      : null;
                  const requestedId = requestedSelect?.id === true;
                  if (requestedSelect) detailArgs.select = { ...requestedSelect, id: true };

                  // 只对当前页回查完整字段；分块避免 id 列表超出 PostgreSQL 参数上限
                  const detailRows: Array<Record<string, unknown>> = [];
                  for (const chunk of chunkIds(pageIds, DETAIL_FETCH_CHUNK)) {
                    const chunkRows = await scanFindMany({ ...detailArgs, where: { id: { in: chunk } } });
                    detailRows.push(...(decryptResultDeep(chunkRows, { model }) as Array<Record<string, unknown>>));
                  }
                  const byId = new Map<string, Record<string, unknown>>();
                  for (const row of detailRows) {
                    if (row.id !== undefined && row.id !== null) byId.set(String(row.id), row);
                  }
                  const orderedRows = pageIds
                    .map((id) => byId.get(String(id)))
                    .filter((row): row is Record<string, unknown> => Boolean(row));
                  if (requestedSelect && !requestedId) orderedRows.forEach((row) => delete row.id);
                  return operation === 'findFirstOrThrow' ? (orderedRows[0] ?? throwNotFound()) : operation === 'findFirst' ? orderedRows[0] ?? null : orderedRows;
                }

                const scan = (queryArgs: Record<string, unknown>) => scanFindMany(queryArgs);
                if (operation === 'count' || operation === 'aggregate') {
                  const scanSelect = collectWhereSelect(model, originalWhere);
                  for (const field of distinctFields) scanSelect[field] = true;
                  if (hasEncryptedOrder) {
                    for (const term of parseOrderByTerms(a.orderBy)) scanSelect[term.field] = true;
                  }
                  if (operation === 'count' && a.select && typeof a.select === 'object') {
                    for (const [field, enabled] of Object.entries(a.select as Record<string, unknown>)) {
                      if (field !== '_all' && enabled === true) scanSelect[field] = true;
                    }
                  }
                  if (operation === 'aggregate') {
                    for (const key of ['_sum', '_avg', '_min', '_max', '_count']) {
                      const selected = a[key];
                      if (!selected || typeof selected !== 'object') continue;
                      for (const [field, enabled] of Object.entries(selected as Record<string, unknown>)) {
                        if (field !== '_all' && enabled === true) scanSelect[field] = true;
                      }
                    }
                  }
                  // v2.2.14：count/aggregate 非分批回退路径与 findMany/findFirst 对齐负数 take 游标与前向过滤游标补偿
                  const origSkip = typeof a.skip === 'number' ? a.skip : 0;
                  const origTake = typeof a.take === 'number' ? a.take : undefined;
                  const negativeTake = origTake !== undefined && origTake < 0;
                  const resolveCursorInMemory = a.cursor !== undefined && (negativeTake || distinctFields.length > 0 || hasEncryptedOrder);
                  let cursorId: string | number | undefined;
                  let forwardCursorMissing = false;
                  if (resolveCursorInMemory) {
                    if (!findUniqueRaw) {
                      throw new Error(
                        negativeTake
                          ? 'JH-ERP: 当前数据模型不支持解析负数 take 的唯一游标'
                          : 'JH-ERP: 当前数据模型不支持解析 distinct 的唯一游标',
                      );
                    }
                    const cursorRow = await encryptedWhereInternalScanStorage.run(safe, () =>
                      findUniqueRaw({ where: a.cursor, select: { id: true } }),
                    );
                    const resolvedCursorId = cursorRow?.id;
                    if (typeof resolvedCursorId !== 'string' && typeof resolvedCursorId !== 'number') {
                      if (negativeTake) {
                        throw new Error('JH-ERP: 密文条件下负数 take 需要一个可解析的 Prisma 唯一游标');
                      }
                      forwardCursorMissing = true;
                    } else {
                      cursorId = resolvedCursorId;
                    }
                  }
                  const scanArgs: Record<string, unknown> = {
                    where: sqlWhere,
                    select: scanSelect,
                    take: MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS + 1,
                  };
                  if (a.orderBy !== undefined && !hasEncryptedOrder) scanArgs.orderBy = a.orderBy;
                  if (a.cursor !== undefined && !resolveCursorInMemory) scanArgs.cursor = a.cursor;
                  const rawRows = forwardCursorMissing ? [] : await scan(scanArgs);
                  if (rawRows.length > MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS) {
                    throw new Error('JH-ERP: 密文条件非分批查询超出单次扫描上限，请先缩小筛选范围后再试');
                  }
                  const decRows = decryptResultDeep(rawRows, { model }) as Array<Record<string, unknown>>;
                  const forwardCursorFilteredOut =
                    a.cursor !== undefined && !resolveCursorInMemory && decRows.length > 0 && !matchesDecryptedWhere(model, decRows[0], originalWhere);
                  const filteredCountRows = decRows.filter((row) => matchesDecryptedWhere(model, row, originalWhere));
                  const orderedCountRows = hasEncryptedOrder
                    ? sortRowsByOrderBy(filteredCountRows, a.orderBy)
                    : filteredCountRows;
                  const matchedAll = deduplicateByDistinct(orderedCountRows, distinctFields);
                  let cursorIndex: number | undefined;
                  let windowSource = matchedAll;
                  if (resolveCursorInMemory && !forwardCursorMissing && cursorId !== undefined) {
                    const foundIdx = matchedAll.findIndex((row) => row.id !== undefined && row.id !== null && String(row.id) === String(cursorId));
                    if (negativeTake) {
                      if (foundIdx < 0) {
                        throw new Error('JH-ERP: 密文条件下负数 take 的游标行不在命中集合中，无法定位分页窗口');
                      }
                      cursorIndex = foundIdx;
                    } else {
                      windowSource = foundIdx < 0 ? [] : matchedAll.slice(foundIdx);
                    }
                  }
                  const effectiveSkip = forwardCursorFilteredOut && origSkip > 0 ? origSkip - 1 : origSkip;
                  const matched =
                    a.skip !== undefined || a.take !== undefined || cursorIndex !== undefined
                      ? sliceMatchPage(windowSource, {
                          skip: effectiveSkip,
                          take: origTake,
                          cursorIndex,
                        })
                      : windowSource;

                  if (operation === 'count') {
                    if (a.select && typeof a.select === 'object') {
                      const cOut: Record<string, number> = {};
                      for (const [k, enabled] of Object.entries(a.select as Record<string, unknown>)) {
                        if (enabled !== true) continue;
                        cOut[k] = k === '_all' ? matched.length : matched.filter((r) => r[k] !== null && r[k] !== undefined).length;
                      }
                      return cOut;
                    }
                    return matched.length;
                  }

                  // aggregate：在解密过滤与分页切片后的结果集上精确计算 _sum / _count / _min / _max
                  const aggRes: Record<string, unknown> = {};
                  if (a._count) {
                    if (a._count === true) {
                      aggRes._count = matched.length;
                    } else if (typeof a._count === 'object') {
                      const cOut: Record<string, number> = {};
                      for (const [k, enabled] of Object.entries(a._count as Record<string, unknown>)) {
                        if (enabled !== true) continue;
                        cOut[k] = k === '_all' ? matched.length : matched.filter((r) => r[k] !== null && r[k] !== undefined).length;
                      }
                      aggRes._count = cOut;
                    }
                  }
                  if (a._sum && typeof a._sum === 'object') {
                    const sOut: Record<string, number | null> = {};
                    for (const [k, enabled] of Object.entries(a._sum as Record<string, unknown>)) {
                      if (enabled !== true) continue;
                      const values = matched.map((r) => r[k]).filter((v) => v !== null && v !== undefined);
                      sOut[k] = values.length === 0 ? null : sumDecimal4(values);
                    }
                    aggRes._sum = sOut;
                  }
                  if (a._avg && typeof a._avg === 'object') {
                    const avgOut: Record<string, number | null> = {};
                    for (const [k, enabled] of Object.entries(a._avg as Record<string, unknown>)) {
                      if (enabled !== true) continue;
                      const values = matched.map((r) => r[k]).filter((v) => v !== null && v !== undefined);
                      avgOut[k] = values.length === 0 ? null : sumDecimal4(values) / values.length;
                    }
                    aggRes._avg = avgOut;
                  }
                  const pickExtreme = (key: string, mode: 'min' | 'max'): unknown => {
                    let best: unknown = null;
                    let bestComp: number | string | null = null;
                    for (const r of matched) {
                      const raw = r[key];
                      if (raw === null || raw === undefined) continue;
                      let comp: number | string;
                      if (raw instanceof Date) {
                        const t = raw.getTime();
                        if (Number.isNaN(t)) continue;
                        comp = t;
                      } else if (typeof raw === 'string') {
                        comp = raw;
                      } else {
                        const n = Number(raw);
                        if (Number.isNaN(n)) continue;
                        comp = n;
                      }
                      if (bestComp === null || (mode === 'min' ? comp < bestComp : comp > bestComp)) {
                        bestComp = comp;
                        best = raw;
                      }
                    }
                    return best;
                  };
                  if (a._min && typeof a._min === 'object') {
                    const mOut: Record<string, unknown> = {};
                    for (const [k, enabled] of Object.entries(a._min as Record<string, unknown>)) {
                      if (enabled !== true) continue;
                      mOut[k] = pickExtreme(k, 'min');
                    }
                    aggRes._min = mOut;
                  }
                  if (a._max && typeof a._max === 'object') {
                    const mOut: Record<string, unknown> = {};
                    for (const [k, enabled] of Object.entries(a._max as Record<string, unknown>)) {
                      if (enabled !== true) continue;
                      mOut[k] = pickExtreme(k, 'max');
                    }
                    aggRes._max = mOut;
                  }
                  return aggRes;
                } else {
                const origSkip = typeof a.skip === 'number' ? a.skip : 0;
                const origTake = typeof a.take === 'number' ? a.take : undefined;
                // 负数 take 或 distinct + cursor 都不能先把游标下推到 SQL（否则会跳过前置去重行或游标前的行）；
                // 统一先扫完整命中集合、解密并去重后，再按唯一游标定位分页窗口。
                const negativeTake = origTake !== undefined && origTake < 0;
                const resolveCursorInMemory = a.cursor !== undefined && (negativeTake || distinctFields.length > 0 || hasEncryptedOrder);
                let cursorId: string | number | undefined;
                let forwardCursorMissing = false;
                if (resolveCursorInMemory) {
                  if (!findUniqueRaw) {
                    throw new Error(
                      negativeTake
                        ? 'JH-ERP: 当前数据模型不支持解析负数 take 的唯一游标'
                        : 'JH-ERP: 当前数据模型不支持解析 distinct 的唯一游标',
                    );
                  }
                  const cursorRow = await encryptedWhereInternalScanStorage.run(safe, () =>
                    findUniqueRaw({ where: a.cursor, select: { id: true } }),
                  );
                  const resolvedCursorId = cursorRow?.id;
                  if (typeof resolvedCursorId !== 'string' && typeof resolvedCursorId !== 'number') {
                    if (negativeTake) {
                      throw new Error('JH-ERP: 密文条件下负数 take 需要一个可解析的 Prisma 唯一游标');
                    }
                    forwardCursorMissing = true;
                  } else {
                    cursorId = resolvedCursorId;
                  }
                }
                const scanSelect = collectWhereSelect(model, originalWhere);
                for (const field of distinctFields) scanSelect[field] = true;
                if (hasEncryptedOrder) {
                  for (const term of parseOrderByTerms(a.orderBy)) scanSelect[term.field] = true;
                }
                const scanArgs: Record<string, unknown> = {
                  where: sqlWhere,
                  select: scanSelect,
                  take: MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS + 1,
                };
                if (a.orderBy !== undefined && !hasEncryptedOrder) scanArgs.orderBy = a.orderBy;
                if (a.cursor !== undefined && !resolveCursorInMemory) scanArgs.cursor = a.cursor;

                const rawRows = forwardCursorMissing ? [] : await scan(scanArgs);
                if (rawRows.length > MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS) {
                  throw new Error('JH-ERP: 密文条件非分批查询超出单次扫描上限，请先缩小筛选范围后再试');
                }
                const decRows = decryptResultDeep(rawRows, { model }) as Array<Record<string, unknown>>;
                const forwardCursorFilteredOut =
                  a.cursor !== undefined && !resolveCursorInMemory && decRows.length > 0 && !matchesDecryptedWhere(model, decRows[0], originalWhere);
                const filteredRows = decRows.filter((row) => matchesDecryptedWhere(model, row, originalWhere));
                const orderedRowsBeforeDistinct = hasEncryptedOrder
                  ? sortRowsByOrderBy(filteredRows, a.orderBy)
                  : filteredRows;
                const matched = deduplicateByDistinct(orderedRowsBeforeDistinct, distinctFields);
                let cursorIndex: number | undefined;
                let windowSource = matched;
                if (resolveCursorInMemory && !forwardCursorMissing && cursorId !== undefined) {
                  const foundIdx = matched.findIndex((row) => row.id !== undefined && row.id !== null && String(row.id) === String(cursorId));
                  if (negativeTake) {
                    if (foundIdx < 0) {
                      throw new Error('JH-ERP: 密文条件下负数 take 的游标行不在命中集合中，无法定位分页窗口');
                    }
                    cursorIndex = foundIdx;
                  } else {
                    windowSource = foundIdx < 0 ? [] : matched.slice(foundIdx);
                  }
                }
                const effectiveSkip = forwardCursorFilteredOut && origSkip > 0 ? origSkip - 1 : origSkip;
                // findFirst 只取一条：按 skip（以及 ±1 的 take）定位，不能直接取首条；越界为空 → null。
                const pageRows = sliceMatchPage(
                  windowSource,
                  isFindFirst
                    ? { skip: effectiveSkip, take: origTake ?? 1, cursorIndex }
                    : { skip: effectiveSkip, take: origTake, cursorIndex },
                );
                const ids = pageRows
                  .map((row) => row.id)
                  .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number');
                if (ids.length === 0) return operation === 'findFirstOrThrow' ? throwNotFound() : operation === 'findFirst' ? null : [];

                const detailBaseArgs: Record<string, unknown> = { ...a };
                delete detailBaseArgs.skip;
                delete detailBaseArgs.take;
                delete detailBaseArgs.cursor;
                delete detailBaseArgs.distinct;
                if (hasEncryptedOrder) delete detailBaseArgs.orderBy;
                const requestedSelect =
                  detailBaseArgs.select && typeof detailBaseArgs.select === 'object'
                    ? (detailBaseArgs.select as Record<string, unknown>)
                    : null;
                const requestedId = requestedSelect?.id === true;
                if (requestedSelect) detailBaseArgs.select = { ...requestedSelect, id: true };

                const detailRows: unknown[] = [];
                for (const chunk of chunkIds(ids, DETAIL_FETCH_CHUNK)) {
                  const chunkRows = await scan({ ...detailBaseArgs, where: { id: { in: chunk } } });
                  detailRows.push(...chunkRows);
                }
                const decryptedDetails = decryptResultDeep(detailRows, { model }) as Array<Record<string, unknown>>;
                const byId = new Map<string, Record<string, unknown>>();
                for (const row of decryptedDetails) {
                  if (row.id !== undefined && row.id !== null) byId.set(String(row.id), row);
                }
                const orderedRows = ids
                  .map((id) => byId.get(String(id)))
                  .filter((row): row is Record<string, unknown> => Boolean(row));
                if (requestedSelect && !requestedId) orderedRows.forEach((row) => delete row.id);
                return operation === 'findFirstOrThrow' ? (orderedRows[0] ?? throwNotFound()) : operation === 'findFirst' ? orderedRows[0] ?? null : orderedRows;
                }
              }
            }
          }

          const isWriteOperation = typeof model === 'string' && /^(create|update|delete|upsert)/.test(operation);
          let result: unknown;
          try {
            result = await query(queryArgs);
          } finally {
            if (isWriteOperation) {
              encryptedMatchCacheStorage.getStore()?.clear();
            }
          }
          // 单据解密检索索引的写后失效：只登记受影响单据主键，不接触任何业务明文
          if (typeof model === 'string') noteOrderIndexWrite(safe, model, operation, queryArgs, result);
          return decryptResultDeep(result, { model });
          } finally {
            endSchemaOp(safe);
          }
        },
      },
    },
  }) as unknown as PrismaClient;

  const rawSqlMethods = new Set<PropertyKey>(['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe']);
  // v2.2.75-fix6：保留原生 SQL 返回的惰性 PrismaPromise（供 $transaction([...]) 批处理解包），仅在独立 await 时追踪在途计数
  const rawPrismaPromiseMap = new WeakMap<object, unknown>();
  const transactionAwareClient = new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (rawSqlMethods.has(property) && typeof value === 'function') {
        return (...args: unknown[]) => {
          const prismaPromise = value.apply(target, args) as unknown;
          if (!prismaPromise || (typeof prismaPromise !== 'object' && typeof prismaPromise !== 'function')) {
            return prismaPromise;
          }
          let trackedPromise: Promise<unknown> | null = null;
          const runTracked = () => {
            if (!trackedPromise) {
              beginSchemaOp(safe);
              try {
                trackedPromise = Promise.resolve(prismaPromise).finally(() => endSchemaOp(safe));
              } catch (error) {
                endSchemaOp(safe);
                throw error;
              }
            }
            return trackedPromise;
          };
          const proxy = new Proxy(prismaPromise as object, {
            get(innerTarget, innerProp) {
              if (innerProp === 'then') {
                return (onFulfilled?: unknown, onRejected?: unknown) =>
                  runTracked().then(
                    onFulfilled as ((v: unknown) => unknown) | undefined,
                    onRejected as ((r: unknown) => unknown) | undefined,
                  );
              }
              if (innerProp === 'catch') {
                return (onRejected?: unknown) =>
                  runTracked().catch(onRejected as ((r: unknown) => unknown) | undefined);
              }
              if (innerProp === 'finally') {
                return (onFinally?: unknown) =>
                  runTracked().finally(onFinally as (() => void) | undefined);
              }
              const innerVal = Reflect.get(innerTarget, innerProp, innerTarget);
              return typeof innerVal === 'function' ? innerVal.bind(innerTarget) : innerVal;
            },
          });
          rawPrismaPromiseMap.set(proxy, prismaPromise);
          return proxy;
        };
      }
      if (property !== '$transaction' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }

      return (firstArgument: unknown, ...remainingArguments: unknown[]) => {
        beginSchemaOp(safe);
        try {
          if (typeof firstArgument !== 'function') {
            const unwrapped = Array.isArray(firstArgument)
              ? firstArgument.map((item) => (item && typeof item === 'object' ? (rawPrismaPromiseMap.get(item) ?? item) : item))
              : firstArgument;
            // 数组形式的事务：提交期间同样不允许并发查询把写后失效登记提前销账
            return Promise.resolve(
              trackOrderIndexTransaction(safe, () =>
                value.call(target, unwrapped, ...remainingArguments),
              ),
            ).finally(() => endSchemaOp(safe));
          }
          // 交互式事务：只把「账套 + 事务客户端」包进异步上下文，不在这里结束事务计数。
          // 回调返回后 Prisma 才发出 COMMIT 并等待数据库确认，提前 endOrderIndexTransaction 会让
          // 并发查询在提交前把登记销账（它读不到未提交的写入），提交后这次写入就再也不会进索引。
          // 计数由 trackOrderIndexTransaction 在整个事务 Promise 结算后释放，
          // 异步建事务被 reject（连接池排队超时等，回调根本没执行）也不会永久泄漏。
          const wrapped = (tx: unknown) =>
            encryptedWhereTransactionStorage.run({ schema: safe, tx }, async () => firstArgument(tx));
          return Promise.resolve(
            trackOrderIndexTransaction(safe, () =>
              value.call(target, wrapped, ...remainingArguments),
            ),
          ).finally(() => endSchemaOp(safe));
        } catch (error) {
          endSchemaOp(safe);
          throw error;
        }
      };
    },
  }) as unknown as PrismaClient;

  const now = Date.now();
  prismaPool.set(safe, transactionAwareClient);
  prismaPgPools.set(safe, pool);
  prismaLastUsedAt.set(safe, now);
  // v2.2.74：限制常驻 PrismaClient 池上限，仅在无在途操作/事务、无 PG 活跃连接且超过宽限期时淘汰非 public 租户客户端，并启动后台定时回收
  evictIdlePrismaClients(safe);
  return transactionAwareClient;
}

export async function disconnectTenantPrisma(schemaName: string): Promise<void> {
  const existing = prismaPool.get(schemaName);
  prismaPgPools.delete(schemaName);
  prismaLastUsedAt.delete(schemaName);
  prismaInFlightOps.delete(schemaName);
  if (existing) {
    prismaPool.delete(schemaName);
    await existing.$disconnect().catch(() => {});
  }
}

/**
 * 始终指向 public schema，仅用于平台级主账号注册表 (tenants / platform_settings)
 */
export const publicPrisma: PrismaClient = getPrismaForSchema('public');

/**
 * 自动路由到当前登录主账号专属 PostgreSQL Schema 的 Prisma Proxy：
 * 不同主账号的数据物理隔离在各自独立的 Schema 中，互不干扰且无法互访。
 */
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = getPrismaForSchema(getCurrentTenantSchema());
    const val = (client as unknown as Record<PropertyKey, unknown>)[prop];
    return typeof val === 'function' ? val.bind(client) : val;
  },
});
