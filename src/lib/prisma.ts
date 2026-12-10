import { AsyncLocalStorage } from 'async_hooks';
import { PrismaClient } from '@/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { BudgetedPgClient, getPgPoolMax } from './pg-connection-budget';
import {
  collectWhereSelect,
  decryptResultDeep,
  encryptWriteData,
  hasEncryptedWhereFilter,
  matchesDecryptedWhere,
  stripEncryptedWhere,
} from './crypto-field';

const tenantStorage = new AsyncLocalStorage<string>();

const globalForPrisma = globalThis as unknown as {
  __jhErpPrismaPool?: Map<string, PrismaClient>;
};

const prismaPool: Map<string, PrismaClient> =
  globalForPrisma.__jhErpPrismaPool ?? new Map<string, PrismaClient>();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.__jhErpPrismaPool = prismaPool;
} else {
  globalForPrisma.__jhErpPrismaPool = prismaPool;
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
 * v2.1.55：数据库层租户隔离。每个 jh_t_* 账套 schema 对应一个 NOLOGIN 角色 jh_tr_<后缀>，只拥有本 schema 的增删改查；
 * 运行账号本身对任何账套 schema 都没有权限，只能 SET ROLE 到账套角色（不继承）。名称规则须与
 * database/roles/application-roles.sql 中 jh_erp_meta.tenant_role_name() 一致。public（主账套 + 平台表）不使用账套角色。
 */
export function tenantRoleForSchema(schemaName: string): string | null {
  if (schemaName === 'public' || !isValidTenantSchema(schemaName)) return null;
  return `jh_tr_${schemaName.slice('jh_t_'.length)}`;
}

/**
 * 每个账套的连接池独立，连接在握手阶段就以启动参数 `-c role=<账套角色>` 进入该角色：
 * 连接从建立起到关闭都只代表这一个账套，池内归还不会残留其他账套身份；`RESET ROLE` / `RESET ALL`
 * 也只会回到这个启动值。账套角色缺失或运行账号不是其成员时，握手直接失败（fail-closed）。
 */
export function buildTenantSessionOptions(schemaName: string): string {
  const safe = requireValidTenantSchema(schemaName);
  const role = tenantRoleForSchema(safe);
  return role ? `-c search_path="${safe}" -c role=${role}` : `-c search_path="${safe}"`;
}

export function enterTenantSchema(schemaName: string): void {
  const safe = requireValidTenantSchema(schemaName);
  tenantStorage.enterWith(safe);
}

export function getCurrentTenantSchema(): string {
  return tenantStorage.getStore() || 'public';
}

export function buildTenantDatabaseUrl(schemaName: string): string {
  const safe = requireValidTenantSchema(schemaName);
  const raw = process.env.DATABASE_URL || '';
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    u.searchParams.set('schema', safe);
    if (safe !== 'public' && !u.searchParams.has('connection_limit')) {
      u.searchParams.set('connection_limit', '5');
    }
    return u.toString();
  } catch {
    return raw;
  }
}

/**
 * v2.0：给 pg 驱动用的连接串——去掉 Prisma 专用的 schema / connection_limit 等参数
 * （Schema 由适配器的 schema 选项与 search_path 决定，连接数由连接池 max 决定）。
 */
export function buildPgConnectionString(): string {
  const raw = process.env.DATABASE_URL || '';
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    for (const key of ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer', 'statement_cache_size']) {
      u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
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
    connectionString: buildPgConnectionString(),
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

            // 2. 查询条件命中加密字段时，自动将非加密条件下推 SQL + 内存中严格解密后精确过滤
            if (
              (operation === 'findMany' || operation === 'findFirst' || operation === 'count' || operation === 'aggregate') &&
              a.where &&
              hasEncryptedWhereFilter(model, a.where)
            ) {
              const originalWhere = a.where;
              const sqlWhere = stripEncryptedWhere(model, originalWhere);
              const delegate = (baseClient as unknown as Record<string, { findMany: (q: unknown) => Promise<unknown[]> }>)[
                model.charAt(0).toLowerCase() + model.slice(1)
              ];

              if (delegate && typeof delegate.findMany === 'function') {
                if (operation === 'count' || operation === 'aggregate') {
                  const scanSelect = collectWhereSelect(model, originalWhere);
                  if (operation === 'aggregate') {
                    for (const key of ['_sum', '_min', '_max', '_count']) {
                      const selected = a[key];
                      if (!selected || typeof selected !== 'object') continue;
                      for (const [field, enabled] of Object.entries(selected as Record<string, unknown>)) {
                        if (field !== '_all' && enabled === true) scanSelect[field] = true;
                      }
                    }
                  }
                  const rawRows = await delegate.findMany({ where: sqlWhere, select: scanSelect });
                  const decRows = decryptResultDeep(rawRows, { model }) as Array<Record<string, unknown>>;
                  const matched = decRows.filter((row) => matchesDecryptedWhere(model, row, originalWhere));

                  if (operation === 'count') {
                    return matched.length;
                  }

                  // aggregate：在解密过滤后的结果集上精确计算 _sum / _count / _min / _max
                  const aggRes: Record<string, unknown> = {};
                  if (a._count) {
                    if (a._count === true) {
                      aggRes._count = matched.length;
                    } else if (typeof a._count === 'object') {
                      const cOut: Record<string, number> = {};
                      for (const k of Object.keys(a._count as Record<string, unknown>)) {
                        cOut[k] = k === '_all' ? matched.length : matched.filter((r) => r[k] !== null && r[k] !== undefined).length;
                      }
                      aggRes._count = cOut;
                    }
                  }
                  if (a._sum && typeof a._sum === 'object') {
                    const sOut: Record<string, number> = {};
                    for (const k of Object.keys(a._sum as Record<string, unknown>)) {
                      sOut[k] = Number(matched.reduce((acc, r) => acc + Number(r[k] ?? 0), 0).toFixed(2));
                    }
                    aggRes._sum = sOut;
                  }
                  if (a._min && typeof a._min === 'object') {
                    const mOut: Record<string, unknown> = {};
                    for (const k of Object.keys(a._min as Record<string, unknown>)) {
                      const vals = matched.map((r) => Number(r[k])).filter((n) => !Number.isNaN(n));
                      mOut[k] = vals.length ? Math.min(...vals) : null;
                    }
                    aggRes._min = mOut;
                  }
                  if (a._max && typeof a._max === 'object') {
                    const mOut: Record<string, unknown> = {};
                    for (const k of Object.keys(a._max as Record<string, unknown>)) {
                      const vals = matched.map((r) => Number(r[k])).filter((n) => !Number.isNaN(n));
                      mOut[k] = vals.length ? Math.max(...vals) : null;
                    }
                    aggRes._max = mOut;
                  }
                  return aggRes;
                } else {
                const origSkip = typeof a.skip === 'number' ? a.skip : 0;
                const origTake = typeof a.take === 'number' ? a.take : undefined;
                const scanArgs: Record<string, unknown> = {
                  where: sqlWhere,
                  select: collectWhereSelect(model, originalWhere),
                };
                if (a.orderBy !== undefined) scanArgs.orderBy = a.orderBy;
                if (a.cursor !== undefined) scanArgs.cursor = a.cursor;
                if (a.distinct !== undefined) scanArgs.distinct = a.distinct;

                const rawRows = await delegate.findMany(scanArgs);
                const decRows = decryptResultDeep(rawRows, { model }) as Array<Record<string, unknown>>;
                const matched = decRows.filter((row) => matchesDecryptedWhere(model, row, originalWhere));
                const pageRows =
                  operation === 'findFirst'
                    ? matched.slice(0, 1)
                    : origTake !== undefined
                    ? matched.slice(origSkip, origSkip + origTake)
                    : matched.slice(origSkip);
                const ids = pageRows
                  .map((row) => row.id)
                  .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number');
                if (ids.length === 0) return operation === 'findFirst' ? null : [];

                const detailArgs: Record<string, unknown> = { ...a, where: { id: { in: ids } } };
                delete detailArgs.skip;
                delete detailArgs.take;
                delete detailArgs.cursor;
                const requestedSelect =
                  detailArgs.select && typeof detailArgs.select === 'object'
                    ? (detailArgs.select as Record<string, unknown>)
                    : null;
                const requestedId = requestedSelect?.id === true;
                if (requestedSelect) detailArgs.select = { ...requestedSelect, id: true };

                const detailRows = await delegate.findMany(detailArgs);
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
          return decryptResultDeep(result, { model });
        },
      },
    },
  }) as unknown as PrismaClient;

  prismaPool.set(safe, client);
  return client;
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
