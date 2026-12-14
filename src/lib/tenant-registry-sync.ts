import { Prisma } from '@/generated/prisma/client';
import { publicPrisma } from '@/lib/prisma';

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
 * 账套内设置事务失败时，把主账号注册表按写入前的值补偿回滚，
 * 避免注册表已经改名而账套配置仍是旧值（登录与界面分叉）。
 */
export async function revertTenantRegistryIdentity(
  schemaName: string,
  sync: { previous: TenantRegistryIdentity; applied: TenantRegistryPatch },
  db: TenantRegistryDb = defaultRegistryDb,
): Promise<void> {
  const data: TenantRegistryPatch = {};
  if (sync.applied.accountCode !== undefined) data.accountCode = sync.previous.accountCode;
  if (sync.applied.email !== undefined) data.email = sync.previous.email;
  if (sync.applied.shopName !== undefined) data.shopName = sync.previous.shopName;
  if (Object.keys(data).length === 0) return;

  try {
    await db.$transaction(async (tx) => {
      await tx.tenant.updateMany({ where: { schemaName }, data });
    });
  } catch (err) {
    console.error(`[ERP][ERROR] 账套 ${schemaName} 设置保存失败后，主账号注册表回滚未完成：`, err);
  }
}
