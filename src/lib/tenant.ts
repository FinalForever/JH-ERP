import { execFile } from 'child_process';
import { migrateLegacyInviteCode } from '@/lib/registration-invite';
import crypto from 'crypto';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'util';
import { hashPassword } from '@/lib/password-hash';
import { isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR } from '@/lib/password-policy';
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
  const [rawPlatformSetting, ownerTenant, publicUserCount] = await Promise.all([
    publicPrisma.platformSetting.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1, allowPublicRegistration: false, registrationInviteCode: '' },
    }),
    publicPrisma.tenant.findFirst({ where: { schemaName: 'public' } }),
    publicPrisma.user.count(),
  ]);

  // v1.52：旧版单一邀请码迁移到邀请码列表（只执行一次：迁移后旧字段清空）
  const platformSetting = rawPlatformSetting.registrationInviteCode?.trim()
    ? await migrateLegacyInviteCode(rawPlatformSetting)
    : rawPlatformSetting;

  // 仅兼容已有老库（public Schema 已有业务账号时自动补录租户登记）；全新安装不自动生成任何预设业务账号
  if (!ownerTenant && publicUserCount > 0) {
    const sys = await publicPrisma.systemSetting.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1 },
    });
    const code = (sys.orgAccount || 'jiaheng').trim().toLowerCase();
    const email = (sys.orgEmail || '').trim().toLowerCase() || null;
    await publicPrisma.tenant.create({
      data: {
        accountCode: code,
        email,
        shopName: sys.shopName || '嘉恒进销存',
        schemaName: 'public',
        isOwner: true,
        isActive: true,
      },
    });
  }

  return platformSetting;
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
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new TenantInputError('邮箱格式不正确');
  }
  if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(adminUsername)) {
    throw new TenantInputError('管理员用户名仅支持 2~32 位字母、数字及 _.-');
  }
  if (adminPassword.length < 8) {
    throw new TenantInputError('登录密码至少 8 位');
  }
  if (!isPasswordWithinBcryptLimit(adminPassword)) {
    throw new TenantInputError(PASSWORD_TOO_MANY_BYTES_ERROR);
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
        await execFileAsync(
          process.execPath,
          [prismaPaths.cliPath, 'db', 'push', '--config', prismaPaths.configPath, '--schema', prismaPaths.schemaPath, '--accept-data-loss'],
          {
            cwd: dirname(prismaPaths.configPath),
            env: {
              ...process.env,
              DATABASE_URL: buildTenantDatabaseUrl(schemaName),
              DATABASE_MIGRATOR_URL: buildTenantMigratorDatabaseUrl(schemaName),
            },
            timeout: 60000,
          }
        );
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
  // v2.1.30：删除账套 = 归档（数据完整保留，运行账号无权访问）；物理删除只能由维护人员在受信主机上执行。
  if (schemaProvisionerEnabled()) await archiveTenantSchemaRemote(schemaName);
  else await archiveTenantSchemaAsMigrator(schemaName);
}
