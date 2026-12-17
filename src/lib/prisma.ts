import { AsyncLocalStorage } from 'async_hooks';
import { PrismaClient } from '@/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { BudgetedPgClient, getPgPoolMax } from './pg-connection-budget';
import { tenantLoginCredentials, tenantRoleName } from './tenant-login-credentials.mjs';
import {
  collectWhereSelect,
  decryptResultDeep,
  encryptWriteData,
  hasEncryptedWhereFilter,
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

const globalForPrisma = globalThis as unknown as {
  __jhErpPrismaPool?: Map<string, PrismaClient>;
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

const prismaPool: Map<string, PrismaClient> =
  globalForPrisma.__jhErpPrismaPool ?? new Map<string, PrismaClient>();

globalForPrisma.__jhErpPrismaPool = prismaPool;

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
  if (existing) return existing;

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
          if (model && encryptedWhereInternalScanStorage.getStore() === safe) {
            // 内部分批扫描：不再拦截加密条件，也不在这里解密（由扫描 / 回查调用方按批解密，
            // 避免对每批行对象做两次递归遍历）
            return query(args);
          }

          if (model && args && typeof args === 'object') {
            const a = args as Record<string, unknown>;

            // 1. 写入前全量 AES-256-GCM 加密（含嵌套子表 items/variants）
            if (
              operation === 'create' ||
              operation === 'update' ||
              operation === 'createMany' ||
              operation === 'createManyAndReturn' ||
              operation === 'updateMany'
            ) {
              encryptWriteData(model, a.data);
            } else if (operation === 'upsert') {
              encryptWriteData(model, a.create);
              encryptWriteData(model, a.update);
            }
            // 写操作后同一请求内的密文命中集合立即失效
            if (/^(create|update|delete|upsert)/.test(operation)) {
              encryptedMatchCacheStorage.getStore()?.clear();
            }

            // 2. 查询条件命中加密字段时，自动将非加密条件下推 SQL + 内存中严格解密后精确过滤
            if (
              (operation === 'findMany' || operation === 'findFirst' || operation === 'count' || operation === 'aggregate') &&
              a.where &&
              hasEncryptedWhereFilter(model, a.where)
            ) {
              const originalWhere = a.where as Record<string, unknown>;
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
                if (operation === 'findFirst') assertFindFirstPageArgs(a);

                // distinct / cursor / count.select / aggregate.skip|take 无法用命中 id 集合等价重建，
                // 这些少数情形继续走原来的单次扫描路径。
                // v2.2.15：count 带 skip/take 时与 aggregate 一致退出分批，避免静默忽略分页参数
                const canBatch =
                  a.distinct === undefined &&
                  a.cursor === undefined &&
                  !(operation === 'count' && a.select !== undefined) &&
                  !((operation === 'count' || operation === 'aggregate') && (a.skip !== undefined || a.take !== undefined));

                if (canBatch) {
                  // 按批（游标）只读 where 涉及的列并解密匹配：峰值内存为“一批行 + 命中 id”，
                  // 不再是整表行对象；同一请求内相同条件只扫一次，count / aggregate 共用命中集。
                  // 缓存键分两层：`(model, where)` 决定命中集合，`orderBy` 决定返回顺序。
                  // 只有 findMany / findFirst 的返回顺序受 orderBy 影响；count / aggregate 不关心顺序，
                  // 传 null 以复用同一 (model, where) 下任意一次已注册的扫描（含 findMany 的）。
                  const scanOrder = operation === 'findMany' || operation === 'findFirst' ? a.orderBy : undefined;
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
                    operation === 'findFirst' ? { skip: origSkip, take: origTake ?? 1 } : { skip: origSkip, take: origTake },
                  );
                  if (pageIds.length === 0) return operation === 'findFirst' ? null : [];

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
                  return operation === 'findFirst' ? orderedRows[0] ?? null : orderedRows;
                }

                const scan = (queryArgs: Record<string, unknown>) => scanFindMany(queryArgs);
                if (operation === 'count' || operation === 'aggregate') {
                  const scanSelect = collectWhereSelect(model, originalWhere);
                  if (operation === 'count' && a.select && typeof a.select === 'object') {
                    for (const [field, enabled] of Object.entries(a.select as Record<string, unknown>)) {
                      if (field !== '_all' && enabled === true) scanSelect[field] = true;
                    }
                  }
                  if (operation === 'aggregate') {
                    for (const key of ['_sum', '_min', '_max', '_count']) {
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
                  let cursorId: string | number | undefined;
                  if (negativeTake && a.cursor !== undefined) {
                    if (!findUniqueRaw) throw new Error('JH-ERP: 当前数据模型不支持解析负数 take 的唯一游标');
                    const cursorRow = await encryptedWhereInternalScanStorage.run(safe, () =>
                      findUniqueRaw({ where: a.cursor, select: { id: true } }),
                    );
                    const resolvedCursorId = cursorRow?.id;
                    if (typeof resolvedCursorId !== 'string' && typeof resolvedCursorId !== 'number') {
                      throw new Error('JH-ERP: 密文条件下负数 take 需要一个可解析的 Prisma 唯一游标');
                    }
                    cursorId = resolvedCursorId;
                  }
                  const scanArgs: Record<string, unknown> = { where: sqlWhere, select: scanSelect };
                  if (a.orderBy !== undefined) scanArgs.orderBy = a.orderBy;
                  if (a.cursor !== undefined && !negativeTake) scanArgs.cursor = a.cursor;
                  if (a.distinct !== undefined) scanArgs.distinct = a.distinct;
                  const rawRows = await scan(scanArgs);
                  const decRows = decryptResultDeep(rawRows, { model }) as Array<Record<string, unknown>>;
                  const forwardCursorFilteredOut =
                    a.cursor !== undefined && !negativeTake && decRows.length > 0 && !matchesDecryptedWhere(model, decRows[0], originalWhere);
                  const matchedAll = decRows.filter((row) => matchesDecryptedWhere(model, row, originalWhere));
                  let cursorIndex: number | undefined;
                  if (negativeTake && cursorId !== undefined) {
                    cursorIndex = matchedAll.findIndex((row) => row.id !== undefined && row.id !== null && String(row.id) === String(cursorId));
                    if (cursorIndex < 0) {
                      throw new Error('JH-ERP: 密文条件下负数 take 的游标行不在命中集合中，无法定位分页窗口');
                    }
                  }
                  const effectiveSkip = forwardCursorFilteredOut && origSkip > 0 ? origSkip - 1 : origSkip;
                  const matched =
                    a.skip !== undefined || a.take !== undefined || cursorIndex !== undefined
                      ? sliceMatchPage(matchedAll, {
                          skip: effectiveSkip,
                          take: origTake,
                          cursorIndex,
                        })
                      : matchedAll;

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
                    const sOut: Record<string, number> = {};
                    for (const [k, enabled] of Object.entries(a._sum as Record<string, unknown>)) {
                      if (enabled !== true) continue;
                      sOut[k] = Number(matched.reduce((acc, r) => acc + Number(r[k] ?? 0), 0).toFixed(2));
                    }
                    aggRes._sum = sOut;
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
                // 负数 take 要取游标之前的行，但带游标扫描只读到游标之后；因此这类情形去掉游标扫完整命中集合，
                // 再按 Prisma 唯一游标定位出的 id 在命中列表中的位置定位分页窗口（窗口右端含游标行本身）。
                const negativeTake = origTake !== undefined && origTake < 0;
                let cursorId: string | number | undefined;
                if (negativeTake && a.cursor !== undefined) {
                  if (!findUniqueRaw) throw new Error('JH-ERP: 当前数据模型不支持解析负数 take 的唯一游标');
                  const cursorRow = await encryptedWhereInternalScanStorage.run(safe, () =>
                    findUniqueRaw({ where: a.cursor, select: { id: true } }),
                  );
                  const resolvedCursorId = cursorRow?.id;
                  if (typeof resolvedCursorId !== 'string' && typeof resolvedCursorId !== 'number') {
                    throw new Error('JH-ERP: 密文条件下负数 take 需要一个可解析的 Prisma 唯一游标');
                  }
                  cursorId = resolvedCursorId;
                }
                const scanArgs: Record<string, unknown> = {
                  where: sqlWhere,
                  select: collectWhereSelect(model, originalWhere),
                };
                if (a.orderBy !== undefined) scanArgs.orderBy = a.orderBy;
                if (a.cursor !== undefined && !negativeTake) scanArgs.cursor = a.cursor;
                if (a.distinct !== undefined) scanArgs.distinct = a.distinct;

                const rawRows = await scan(scanArgs);
                const decRows = decryptResultDeep(rawRows, { model }) as Array<Record<string, unknown>>;
                const forwardCursorFilteredOut =
                  a.cursor !== undefined && !negativeTake && decRows.length > 0 && !matchesDecryptedWhere(model, decRows[0], originalWhere);
                const matched = decRows.filter((row) => matchesDecryptedWhere(model, row, originalWhere));
                let cursorIndex: number | undefined;
                if (negativeTake && cursorId !== undefined) {
                  cursorIndex = matched.findIndex((row) => row.id !== undefined && row.id !== null && String(row.id) === String(cursorId));
                  if (cursorIndex < 0) {
                    throw new Error('JH-ERP: 密文条件下负数 take 的游标行不在命中集合中，无法定位分页窗口');
                  }
                }
                const effectiveSkip = forwardCursorFilteredOut && origSkip > 0 ? origSkip - 1 : origSkip;
                // findFirst 只取一条：按 skip（以及 ±1 的 take）定位，不能直接取首条；越界为空 → null。
                const pageRows = sliceMatchPage(
                  matched,
                  operation === 'findFirst'
                    ? { skip: effectiveSkip, take: origTake ?? 1, cursorIndex }
                    : { skip: effectiveSkip, take: origTake, cursorIndex },
                );
                const ids = pageRows
                  .map((row) => row.id)
                  .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number');
                if (ids.length === 0) return operation === 'findFirst' ? null : [];

                const detailBaseArgs: Record<string, unknown> = { ...a };
                delete detailBaseArgs.skip;
                delete detailBaseArgs.take;
                delete detailBaseArgs.cursor;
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
                return operation === 'findFirst' ? orderedRows[0] ?? null : orderedRows;
                }
              }
            }
          }

          const result = await query(args);
          // 单据解密检索索引的写后失效：只登记受影响单据主键，不接触任何业务明文
          if (typeof model === 'string') noteOrderIndexWrite(safe, model, operation, args, result);
          return decryptResultDeep(result, { model });
        },
      },
    },
  }) as unknown as PrismaClient;

  const transactionAwareClient = new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property !== '$transaction' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }

      return (firstArgument: unknown, ...remainingArguments: unknown[]) => {
        if (typeof firstArgument !== 'function') {
          // 数组形式的事务：提交期间同样不允许并发查询把写后失效登记提前销账
          return trackOrderIndexTransaction(safe, () =>
            value.call(target, firstArgument, ...remainingArguments),
          );
        }
        // 交互式事务：只把「账套 + 事务客户端」包进异步上下文，不在这里结束事务计数。
        // 回调返回后 Prisma 才发出 COMMIT 并等待数据库确认，提前 endOrderIndexTransaction 会让
        // 并发查询在提交前把登记销账（它读不到未提交的写入），提交后这次写入就再也不会进索引。
        // 计数由 trackOrderIndexTransaction 在整个事务 Promise 结算后释放，
        // 异步建事务被 reject（连接池排队超时等，回调根本没执行）也不会永久泄漏。
        const wrapped = (tx: unknown) =>
          encryptedWhereTransactionStorage.run({ schema: safe, tx }, async () => firstArgument(tx));
        return trackOrderIndexTransaction(safe, () =>
          value.call(target, wrapped, ...remainingArguments),
        );
      };
    },
  }) as unknown as PrismaClient;

  prismaPool.set(safe, transactionAwareClient);
  return transactionAwareClient;
}

export async function disconnectTenantPrisma(schemaName: string): Promise<void> {
  const existing = prismaPool.get(schemaName);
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
