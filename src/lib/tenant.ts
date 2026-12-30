import { execFile } from 'child_process';
import crypto from 'crypto';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'util';
import { hashPassword } from '@/lib/password-hash';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { AccountType, UserRole } from '@/generated/prisma/enums';
import {
  buildTenantDatabaseUrl,
  disconnectTenantPrisma,
  getPrismaForSchema,
  isValidTenantSchema,
  publicPrisma,
} from './prisma';
import {
  buildTenantMigratorDatabaseUrl,
  createTenantSchemaForRuntime,
  ensureTenantRoleAsMigrator,
  archiveTenantSchemaAsMigrator,
  dropTenantSchemaAsMigrator,
} from './prisma-migrator';
import { PRESET_ROLES } from './permissions';
import { resolvePrismaRuntimePaths } from './prisma-cli-path';
import { invalidateSearchCache } from './search-cache';
import { invalidateOrderSearchCache } from './order-search-cache';
import { clearOrderIndexDirty } from './order-index-dirty';
import { getBuiltinDefaultTemplates } from './print-template';
import { ensureAppEncryptionKeyBinding } from './encryption-key-binding';
import {
  provisionTenantSchemaRemote,
  archiveTenantSchemaRemote,
  rollbackTenantSchemaRemote,
  schemaProvisionerEnabled,
} from './schema-provisioner-client';
import { TenantConflictError, TenantInputError, TenantProvisionerUnavailableError, normalizeTenantRegistrationError } from './tenant-registration-errors';

const execFileAsync = promisify(execFile);

/**
 * v2.2.78（M3）：非 provisioner 的本地回退开通路径会拉起 Prisma CLI `db push` 子进程；
 * 用进程内全局信号量限制同时最多 2 个，防止自助注册/并发开通把宿主机 CPU 与连接打满。
 */
const PRISMA_DB_PUSH_MAX_CONCURRENCY = 2;
const prismaDbPushGlobal = globalThis as unknown as {
  __jhErpPrismaDbPushState?: { active: number; waiters: Array<() => void> };
};
function prismaDbPushState() {
  return (prismaDbPushGlobal.__jhErpPrismaDbPushState ??= { active: 0, waiters: [] });
}
async function withPrismaDbPushSlot<T>(fn: () => Promise<T>): Promise<T> {
  const state = prismaDbPushState();
  if (state.active >= PRISMA_DB_PUSH_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => state.waiters.push(resolve));
    // 槽位由释放方直接移交（active 已包含本次），不再自增。
  } else {
    state.active += 1;
  }
  try {
    return await fn();
  } finally {
    const next = state.waiters.shift();
    if (next) next();
    else state.active -= 1;
  }
}

/**
 * 确保平台主租户（public schema）与平台注册开关配置存在
 */

/** 把开通主账号过程中的异常转换为对外安全的提示，内部细节写服务端日志 */
export function publicTenantErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof TenantProvisionerUnavailableError) return err.message;
  if (err instanceof TenantInputError) return err.message;
  console.error('[ERP][TENANT] 开通主账号失败：', err instanceof Error ? err.stack || err.message : err);
  return `${fallback}，请稍后重试；如持续失败请查看服务器日志`;
}

export async function ensurePlatformBootstrap() {
  const existing = await publicPrisma.platformSetting.findUnique({
    where: { id: 1 },
  });
  if (existing) return existing;

  return publicPrisma.platformSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1, allowPublicRegistration: false, registrationInviteCode: '' },
  });
}

/**
 * 根据登录第 1 行（主账号或邮箱）查找对应租户
 */
export async function findTenantByAccount(accountInput: string) {
  await ensurePlatformBootstrap();
  const normalized = accountInput.trim().toLowerCase();
  if (!normalized) return null;

  const tenant = await publicPrisma.tenant.findFirst({
    where: {
      OR: [
        { accountCode: { equals: normalized, mode: 'insensitive' } },
        { email: { equals: normalized, mode: 'insensitive' } },
      ],
    },
  });
  return tenant;
}

export interface ProvisionTenantInput {
  accountCode: string;
  email?: string | null;
  shopName: string;
  adminUsername: string;
  adminName: string;
  adminPassword: string;
}

/**
 * 为新主账号创建物理隔离的独立 PostgreSQL Schema，并自动初始化全套业务表、默认角色、初始管理员、默认散客与打印模板
 */
export async function provisionTenantAccount(input: ProvisionTenantInput) {
  await ensurePlatformBootstrap();

  const accountCode = input.accountCode.trim().toLowerCase();
  const email = input.email ? input.email.trim().toLowerCase() : null;
  const shopName = input.shopName.trim();
  const adminUsername = input.adminUsername.trim();
  const adminName = input.adminName.trim() || '管理员';
  const adminPassword = input.adminPassword;

  if (!/^[a-z0-9_.-]{3,32}$/.test(accountCode)) {
    throw new TenantInputError('主账号仅支持 3~32 位小写字母、数字及 _.-');
  }
  if (accountCode === 'superadmin') {
    throw new TenantInputError('主账号不能使用系统保留名称 superadmin');
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new TenantInputError('邮箱格式不正确');
  }
  if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(adminUsername)) {
    throw new TenantInputError('管理员用户名仅支持 2~32 位字母、数字及 _.-');
  }
  if (!isValidAccountPassword(adminPassword)) {
    throw new TenantInputError(USER_PASSWORD_POLICY_ERROR);
  }

  let schemaName = '';
  let schemaCreated = false;
  try {
    const createdTenant = await publicPrisma.$transaction(async (tx) => {
      // Lock the normalized identity values (not field names), so an account code
      // that matches another registration's email is serialized too. Sorted keys
      // prevent lock-order deadlocks when two identities overlap.
      const identityValues = [...new Set([accountCode, ...(email ? [email] : [])])].sort();
      for (const identityValue of identityValues) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('jh-erp-tenant-identity'), hashtext(${identityValue})) IS NOT NULL AS lock_acquired`;
      }

      const dup = await tx.tenant.findFirst({
        where: {
          OR: [
            { accountCode: { equals: accountCode, mode: 'insensitive' } },
            ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
          ],
        },
      });
      if (dup) {
        throw new TenantConflictError(
          dup.accountCode.toLowerCase() === accountCode
            ? '该主账号已被占用，请更换其他主账号'
            : '该邮箱已被其他主账号绑定'
        );
      }

      const slug = accountCode.replace(/[^a-z0-9]/g, '_').slice(0, 18) || 'acc';
      const suffix = crypto.randomBytes(3).toString('hex');
      schemaName = `jh_t_${slug}_${suffix}`;
      if (!isValidTenantSchema(schemaName)) {
        throw new Error('生成独立数据库空间名失败');
      }

      // 1. 由迁移账号创建 Schema，并为迁移后创建的对象配置运行账号默认权限。
      if (schemaProvisionerEnabled()) {
        // v2.1.30：由内部数据库结构服务建 schema 与表结构；app 不持有迁移账号口令。
        await provisionTenantSchemaRemote(schemaName);
        schemaCreated = true;
      } else {
        await createTenantSchemaForRuntime(schemaName);
        schemaCreated = true;
        // 2. 将 Prisma Schema 全部表结构同步到该主账号专属 Schema 中
        const prismaPaths = resolvePrismaRuntimePaths(/*turbopackIgnore: true*/ process.cwd(), existsSync);
        if (!prismaPaths) throw new Error('Prisma CLI or schema was not found in the application directory or its parents');
        // v2.2.78（M3）：新建空 schema 不需要 accept-data-loss 参数，去掉它避免目标库/配置异常时误改数据；
        // 同时通过进程内全局信号量限制并发拉起的 Prisma CLI 子进程数量。
        await withPrismaDbPushSlot(() => execFileAsync(
          process.execPath,
          [prismaPaths.cliPath, 'db', 'push', '--config', prismaPaths.configPath, '--schema', prismaPaths.schemaPath],
          {
            cwd: dirname(prismaPaths.configPath),
            env: {
              ...process.env,
              CI: 'true',
              DATABASE_URL: buildTenantDatabaseUrl(schemaName),
              DATABASE_MIGRATOR_URL: buildTenantMigratorDatabaseUrl(schemaName),
            },
            timeout: 60000,
          }
        ));
        await ensureTenantRoleAsMigrator(schemaName);
      }

      // 3. 在首笔租户业务写入前建立该 schema 的加密密钥绑定
      const tp = getPrismaForSchema(schemaName);
      await ensureAppEncryptionKeyBinding(tp, schemaName);

      // 4. 在新主账号专属 Schema 内初始化基础数据
      await tp.systemSetting.upsert({
        where: { id: 1 },
        update: { orgAccount: accountCode, orgEmail: email || '', shopName },
        create: {
          id: 1,
          orgAccount: accountCode,
          orgEmail: email || '',
          shopName,
        },
      });

      let adminRoleId: string | null = null;
      for (const r of PRESET_ROLES) {
        const createdRole = await tp.roleDefinition.upsert({
          where: { name: r.name },
          update: {},
          create: {
            name: r.name,
            description: r.description,
            isSystem: r.isSystem,
            baseRole: r.baseRole,
            permissions: r.permissions,
          },
        });
        if (r.name === '管理员') adminRoleId = createdRole.id;
      }

      const passwordHash = await hashPassword(adminPassword);
      await tp.user.create({
        data: {
          username: adminUsername,
          passwordHash,
          name: adminName,
          email,
          role: UserRole.ADMIN,
          roleLabel: '管理员',
          customRoleId: adminRoleId,
          isActive: true,
        },
      });

      await tp.fundAccount.createMany({
        data: [
          { name: '现金账户', type: AccountType.CASH, balance: 0, isDefault: true },
          { name: '微信收款', type: AccountType.WECHAT, balance: 0, isDefault: false },
          { name: '支付宝收款', type: AccountType.ALIPAY, balance: 0, isDefault: false },
          { name: '对公银行卡', type: AccountType.BANK, balance: 0, isDefault: false },
        ],
        skipDuplicates: true,
      });

      await tp.customer.create({
        data: {
          name: '零售客户',
          pinyin: 'lskh',
          creditLimit: 0,
          debtBalance: 0,
          isDefaultWalkIn: true,
          isActive: true,
        },
      });

      await tp.printTemplate.createMany({
        data: getBuiltinDefaultTemplates(),
      });

      // 4. 在全局主账号注册表中登记该主账号。锁顺序是身份键后再 schema 键；
      // sweep/rollback 仍使用 schema 键，故不能归档或回滚正在登记的 schema。
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('jh-erp-tenant-lifecycle'), hashtext(${schemaName})) IS NOT NULL AS lock_acquired`;
      const schemaRows = await tx.$queryRaw<Array<{ present: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${schemaName}) AS present`;
      if (!schemaRows[0]?.present) throw new TenantInputError('账套数据库空间已被回滚，请重新发起注册');
      return tx.tenant.create({
        data: { accountCode, email, shopName, schemaName, isOwner: false, isActive: true },
      });
    }, { maxWait: 15_000, timeout: 240_000 });

    // Provisioning is complete; do not retain one idle connection pool per newly created tenant.
    // A later request recreates the client lazily through getPrismaForSchema().
    if (schemaName) await disconnectTenantPrisma(schemaName);
    return createdTenant;
  } catch (err) {
    const registrationError = normalizeTenantRegistrationError(err);
    const registrationConflict = registrationError instanceof TenantConflictError ? registrationError : null;
    // 若建表或初始化失败，回滚并清理残留 Schema
    if (schemaName) await disconnectTenantPrisma(schemaName);
    let cleanupFailed = false;
    let cleanupUnavailable: TenantProvisionerUnavailableError | null = null;
    if (schemaCreated) {
      try {
        if (schemaProvisionerEnabled()) await rollbackTenantSchemaRemote(schemaName);
        else await dropTenantSchemaAsMigrator(schemaName);
      } catch (cleanupError) {
        cleanupFailed = true;
        if (cleanupError instanceof TenantProvisionerUnavailableError) cleanupUnavailable = cleanupError;
        console.error(`[ERP][ERROR] 租户创建失败后清理 Schema ${schemaName} 也失败：`, cleanupError);
      }
    }
    if (cleanupFailed) {
      // A concurrent registry conflict can leave a non-empty schema. Keep the
      // conflict response; rollback correctly refuses physical deletion and
      // the provisioner maintenance sweep archives the unregistered schema.
      if (registrationConflict) throw registrationConflict;
      if (cleanupUnavailable) throw cleanupUnavailable;
      throw new Error('租户创建失败且自动清理未完成；请检查是否残留租户 Schema。', { cause: err });
    }
    if (registrationError instanceof TenantInputError) throw registrationError;
    throw registrationError;
  }
}

export async function archiveTenantSchema(schemaName: string): Promise<void> {
  if (schemaName === 'public' || !isValidTenantSchema(schemaName)) {
    throw new Error('禁止删除主数据库空间');
  }
  await disconnectTenantPrisma(schemaName);
  // 断开连接池之后、归档之前清空该账套在进程内的全部解密缓存（v2.1.80）：
  // 商品/客户/供应商解密索引与单据解密索引都是按 schema 分区常驻的内存明文，归档后
  // schema 已无法再读，但旧索引仍会被列表/搜索/导出命中，并把已归档账套的数据返回给
  // 之后落在同一 schema 名上的请求；写后失效登记表也必须一起清，否则卡住的登记会让
  // 同名的下次开通一直全量重载。
  purgeTenantRuntimeCaches(schemaName);
  // v2.1.30：删除账套 = 归档（数据完整保留，运行账号无权访问）；物理删除只能由维护人员在受信主机上执行。
  if (schemaProvisionerEnabled()) await archiveTenantSchemaRemote(schemaName);
  else await archiveTenantSchemaAsMigrator(schemaName);
}

/**
 * 释放一个账套在本进程内的全部解密缓存与写后失效登记（归档/销毁账套用；测试也直接调它）。
 * `invalidateOrderSearchCache` 内部已经 `clearOrderIndexDirty(schema)`，这里再显式清一次，
 * 避免以后有人单独改其中一个函数时漏掉「登记表也要跟着清」这条约定。
 */
export function purgeTenantRuntimeCaches(schemaName: string): void {
  invalidateSearchCache(schemaName);
  invalidateOrderSearchCache(schemaName);
  clearOrderIndexDirty(schemaName);
}
