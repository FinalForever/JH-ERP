import { Prisma } from '@/generated/prisma/client';
import { publicPrisma } from '@/lib/prisma';
import { decryptField, ENC_PREFIX } from '@/lib/crypto-field';

/**
 * 主账号身份（orgAccount / orgEmail / shopName）跨库同步
 *
 * 主账号标识与绑定邮箱同时存在于两处：
 *  - 账套内 system_settings（业务配置，账套管理员可改，走账套专属数据库角色）；
 *  - public.tenants 全局注册表（登录第一行的查找来源，走运行/迁移账号）。
 *
 * 两处由不同的数据库凭据、不同的连接池写入，无法放进同一个事务。旧实现先提交
 * system_settings，再用 `updateMany(...).catch(() => {})` 静默吞掉 public.tenants 的
 * 唯一约束冲突：界面提示“配置已保存”，但登录仍按旧主账号查找，两库永久分叉。
 *
 * 现在的顺序是“先注册表、后账套”：
 *  1. 在 public 事务内取身份咨询锁 → 查重 → 写 public.tenants（冲突返回 409，账套内不动）；
 *  2. 再执行账套内设置事务；若它失败，把注册表行按写入前的值补偿回滚。
 * 这样任何返回给用户成功的响应，两处都已经是同一份身份。
 */

/** 建账规则（src/lib/tenant.ts provisionTenantAccount）对主账号标识的要求，改主账号时必须一致 */
const TENANT_ACCOUNT_CODE_PATTERN = /^[a-z0-9_.-]{3,32}$/;

export interface TenantRegistryIdentity {
  accountCode: string;
  email: string | null;
  shopName: string;
}

export type TenantRegistryPatch = Partial<TenantRegistryIdentity>;

export interface TenantRegistrySyncInput {
  orgAccount?: string;
  orgEmail?: string;
  shopName?: string;
}

/** 主账号标识格式不符合建账规则：请求本身有误（400） */
export class TenantIdentityInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantIdentityInputError';
  }
}

/** 主账号标识或邮箱已被其他账套占用（409） */
export class TenantIdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantIdentityConflictError';
  }
}

/**
 * 纯函数：只保留真正发生变化的字段。
 * 主账号标识仅在“修改”时校验建账规则——历史账套可能保留建账规则之外的旧标识，
 * 用户保存其他设置时不能因此被卡住。
 */
export function buildTenantRegistryPatch(
  current: TenantRegistryIdentity,
  input: TenantRegistrySyncInput,
): TenantRegistryPatch {
  const patch: TenantRegistryPatch = {};

  if (input.orgAccount !== undefined) {
    const normalized = input.orgAccount.trim().toLowerCase();
    if (normalized && normalized !== current.accountCode.trim().toLowerCase()) {
      if (!TENANT_ACCOUNT_CODE_PATTERN.test(normalized)) {
        throw new TenantIdentityInputError('主账号标识仅支持 3~32 位字母、数字及 _.-，修改后需使用新标识登录');
      }
      if (normalized === 'superadmin') {
        throw new TenantIdentityInputError('主账号不能使用系统保留名称 superadmin');
      }
      patch.accountCode = normalized;
    }
  }

  if (input.orgEmail !== undefined) {
    const normalized = input.orgEmail.trim().toLowerCase() || null;
    if (normalized !== (current.email ?? null)) {
      patch.email = normalized;
    }
  }

  if (input.shopName !== undefined) {
    const normalized = input.shopName.trim();
    if (normalized && normalized !== current.shopName) {
      patch.shopName = normalized;
    }
  }

  return patch;
}

function isUniqueViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return message.includes('23505') || /unique constraint/i.test(message);
}

/** 只依赖 public 注册表的写操：真实实现是 publicPrisma，测试可注入内存替身 */
export interface TenantRegistryTx {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  tenant: {
    findFirst(args: unknown): Promise<{ accountCode: string; email: string | null; shopName: string } | null>;
    findMany(args: unknown): Promise<Array<{ id: string }>>;
    updateMany(args: { where: unknown; data: unknown }): Promise<{ count: number }>;
  };
}

export interface TenantRegistryDb {
  $transaction<T>(fn: (tx: TenantRegistryTx) => Promise<T>, options?: { maxWait?: number; timeout?: number }): Promise<T>;
}

const defaultRegistryDb = publicPrisma as unknown as TenantRegistryDb;

async function findAccountCodeHolder(
  tx: TenantRegistryTx,
  accountCode: string,
  schemaName: string,
): Promise<boolean> {
  const rows = await tx.tenant.findMany({
    where: { schemaName: { not: schemaName }, accountCode: { equals: accountCode, mode: 'insensitive' } },
    select: { id: true },
  });
  return rows.length > 0;
}

async function findEmailHolder(
  tx: TenantRegistryTx,
  email: string,
  schemaName: string,
): Promise<boolean> {
  const rows = await tx.tenant.findMany({
    where: { schemaName: { not: schemaName }, email: { equals: email, mode: 'insensitive' } },
    select: { id: true },
  });
  return rows.length > 0;
}

/**
 * 写全局注册表。返回写入前的身份（用于失败补偿）与本次实际写入的字段；无变化时返回 null。
 * 唯一键冲突在事务内先查重、事务提交时再由数据库兜底，两处都映射为 409。
 */
export async function syncTenantRegistryIdentity(
  schemaName: string,
  input: TenantRegistrySyncInput,
  db: TenantRegistryDb = defaultRegistryDb,
): Promise<{ previous: TenantRegistryIdentity; applied: TenantRegistryPatch } | null> {
  const identityKeys = [input.orgAccount, input.orgEmail]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
    .sort();

  let previous: TenantRegistryIdentity | null = null;
  let applied: TenantRegistryPatch = {};

  try {
    await db.$transaction(async (tx) => {
      // 与建账使用同一把身份咨询锁：同一主账号标识/邮箱的注册与改名互相串行。
      for (const identityValue of identityKeys) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('jh-erp-tenant-identity'), hashtext(${identityValue})) IS NOT NULL AS lock_acquired`;
      }

      const current = await tx.tenant.findFirst({
        where: { schemaName },
        select: { accountCode: true, email: true, shopName: true },
      });
      if (!current) throw new Error('当前账套未在全局主账号注册表中登记');

      previous = { accountCode: current.accountCode, email: current.email ?? null, shopName: current.shopName };
      applied = buildTenantRegistryPatch(previous, input);
      if (Object.keys(applied).length === 0) return;

      if (applied.accountCode !== undefined && await findAccountCodeHolder(tx, applied.accountCode, schemaName)) {
        throw new TenantIdentityConflictError('该主账号标识已被其他账套使用，请更换其他标识');
      }
      if (applied.email !== undefined && applied.email && await findEmailHolder(tx, applied.email, schemaName)) {
        throw new TenantIdentityConflictError('该邮箱已被其他账套绑定，请更换其他邮箱');
      }

      await tx.tenant.updateMany({ where: { schemaName }, data: applied });
    }, { maxWait: 15_000, timeout: 30_000 });
  } catch (err) {
    if (err instanceof TenantIdentityConflictError || err instanceof TenantIdentityInputError) throw err;
    if (isUniqueViolation(err)) {
      throw new TenantIdentityConflictError('该主账号标识或邮箱已被其他账套使用，请更换后重试');
    }
    throw err;
  }

  if (!previous || Object.keys(applied).length === 0) return null;
  return { previous, applied };
}

/**
 * 注册表行的当前身份（加锁读取）。租户库 shop_name 以密文存储，比较前需还原明文；
 * 这里只用于“是否仍是本请求写入的值”的比较，不参与任何业务返回。
 */
async function readTenantIdentityForUpdate(
  tx: TenantRegistryTx,
  schemaName: string,
): Promise<TenantRegistryIdentity | null> {
  const rows = await tx.$queryRaw<Array<{ account_code: string; email: string | null; shop_name: string }>>`
    SELECT account_code, email, shop_name FROM public.tenants WHERE schema_name = ${schemaName} FOR UPDATE
  `;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row) return null;
  const shopName = typeof row.shop_name === 'string' && row.shop_name.startsWith(ENC_PREFIX)
    ? (decryptField(row.shop_name) as string)
    : row.shop_name;
  return { accountCode: row.account_code, email: row.email ?? null, shopName };
}

/** 主账号标识/邮箱写入前已归一为小写；比较时同样归一，店名按原值精确比较 */
function sameIdentityValue(field: keyof TenantRegistryIdentity, current: string | null, applied: string | null): boolean {
  if (field === 'shopName') return current === applied;
  return (current ?? '').trim().toLowerCase() === (applied ?? '').trim().toLowerCase();
}

/**
 * 账套内设置事务失败时，把主账号注册表按写入前的值补偿回滚，
 * 避免注册表已经改名而账套配置仍是旧值（登录与界面分叉）。
 *
 * 并发安全（compare-and-set）：补偿回滚只在“注册表里该字段当前仍是本次失败请求写入的值”时生效。
 * 请求 A 写入注册表后账套事务失败，期间请求 B 已写入更新的身份并成功提交（200）时，
 * A 的补偿必须跳过已被 B 覆盖的字段，绝不能把 B 的新身份改回 A 的旧值。
 * 读取与写入在同一事务内、并用 SELECT ... FOR UPDATE 锁住该行，因此比较与回滚是原子的：
 * 正在提交的并发写要么在加锁前已可见（比较失败→跳过），要么等本事务提交后再写入（B 的值最终生效）。
 */
export async function revertTenantRegistryIdentity(
  schemaName: string,
  sync: { previous: TenantRegistryIdentity; applied: TenantRegistryPatch },
  db: TenantRegistryDb = defaultRegistryDb,
): Promise<void> {
  const fields = (['accountCode', 'email', 'shopName'] as const).filter(
    (field) => sync.applied[field] !== undefined,
  );
  if (fields.length === 0) return;

  try {
    await db.$transaction(async (tx) => {
      const current = await readTenantIdentityForUpdate(tx, schemaName);
      if (!current) return;

      const data: TenantRegistryPatch = {};
      for (const field of fields) {
        // 只回滚仍由本次失败请求持有（未被并发请求改写）的字段
        if (!sameIdentityValue(field, current[field], sync.applied[field] ?? null)) continue;
        (data as Record<string, string | null>)[field] = sync.previous[field];
      }
      if (Object.keys(data).length === 0) return;

      await tx.tenant.updateMany({ where: { schemaName }, data });
    });
  } catch (err) {
    console.error(`[ERP][ERROR] 账套 ${schemaName} 设置保存失败后，主账号注册表回滚未完成：`, err);
  }
}
