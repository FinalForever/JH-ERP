/**
 * JH-ERP 人工维护 seed（v2.1.25 补回源码包；不随容器自动执行）。
 *
 * 用途：只为 public schema（单账套兼容模式 / 隔离测试库）补齐出厂基础数据：
 *   - 系统设置（默认禁止负库存）、预置角色
 *   - 管理员账号 admin（密码必须由 SEED_ADMIN_PASSWORD 人工提供，至少 12 位）
 *   - 可选销售员账号 sales01（仅在提供 SEED_SALES_PASSWORD 时创建）
 *   - 4 个资金账户、默认「零售客户」/「批发客户」、内置二等分与 A4 打印模板
 *   - 可选示例客户/供应商/商品（SEED_SAMPLE_DATA=1）
 *
 * 安全约束（与 INSTALL「首次启动初始化」一致）：
 *   - 默认拒绝执行：必须显式设置 MANUAL_SEED=1；
 *   - 从项目根目录读取 .env；进程环境变量优先；
 *   - 访问数据库前先要求有效字段加密密钥；第一笔业务写入前只读核验应用建立的 public 指纹绑定，
 *     seed 不会创建或替换绑定；
 *   - 全部写入幂等（已存在的记录不覆盖），不在日志中输出任何密码。
 *
 * 用法（项目根目录）：MANUAL_SEED=1 SEED_ADMIN_PASSWORD='…' npm run db:seed
 */
import fs from 'node:fs';
import path from 'node:path';

function loadProjectEnv(): void {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue; // 显式导出的进程环境变量优先
    let value = rawValue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    process.env[key] = value;
  }
}

async function main(): Promise<void> {
  loadProjectEnv();

  if (process.env.MANUAL_SEED !== '1') {
    throw new Error('[ERP][SEED] 默认拒绝执行。人工审阅后设置 MANUAL_SEED=1 才会运行；不要把 seed 接入容器自动启动。');
  }
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || '';
  if (adminPassword.length < 12) {
    throw new Error('[ERP][SEED] 请通过 SEED_ADMIN_PASSWORD 提供至少 12 位的管理员密码（不会写入日志）。');
  }
  // v2.2.14：与登录校验口径对齐，拒绝超过 bcrypt 72 字节 UTF-8 上限的种子密码
  if (Buffer.byteLength(adminPassword, 'utf8') > 72) {
    throw new Error('[ERP][SEED] SEED_ADMIN_PASSWORD 超过 bcrypt 72 字节上限（UTF-8），请缩短后重试。');
  }
  const salesPassword = process.env.SEED_SALES_PASSWORD || '';
  if (salesPassword && salesPassword.length < 12) {
    throw new Error('[ERP][SEED] SEED_SALES_PASSWORD 至少 12 位；不需要销售员账号时请留空。');
  }
  if (salesPassword && Buffer.byteLength(salesPassword, 'utf8') > 72) {
    throw new Error('[ERP][SEED] SEED_SALES_PASSWORD 超过 bcrypt 72 字节上限（UTF-8），请缩短后重试。');
  }

  // 在任何数据库访问之前确认字段加密密钥有效（拒绝开发回退密钥）
  const { assertSeedEncryptionKeyConfigured } = await import('../src/lib/crypto-field');
  assertSeedEncryptionKeyConfigured();

  const { publicPrisma: prisma } = await import('../src/lib/prisma');
  const { assertSeedEncryptionKeyCompatible } = await import('../src/lib/seed-encryption-check');
  const { hashPassword } = await import('../src/lib/password-hash');
  const { PRESET_ROLES } = await import('../src/lib/permissions');
    const { getBuiltinDefaultTemplates, getBuiltinThirdTemplates } = await import('../src/lib/print-template');
  const { AccountType, UserRole } = await import('../src/generated/prisma/enums');

  try {
    // 只读核验：没有应用建立的绑定、密钥不匹配或绑定记录异常时，在第一笔写入前退出
    await assertSeedEncryptionKeyCompatible(prisma);

    await prisma.systemSetting.upsert({
      where: { id: 1 },
      update: {},
      create: {
        id: 1,
        shopName: '嘉恒进销存',
        defaultUnit: '件',
        defaultCustomerName: '零售客户',
        defaultWholesaleCustomerName: '批发客户',
        allowNegativeStock: false,
      },
    });

    const roleIds = new Map<string, string>();
    for (const role of PRESET_ROLES) {
      const saved = await prisma.roleDefinition.upsert({
        where: { name: role.name },
        update: {},
        create: {
          name: role.name,
          description: role.description,
          isSystem: role.isSystem,
          baseRole: role.baseRole,
          permissions: role.permissions,
        },
      });
      roleIds.set(role.name, saved.id);
    }

    const existingAdmin = await prisma.user.findUnique({ where: { username: 'admin' } });
    if (!existingAdmin) {
      await prisma.user.create({
        data: {
          username: 'admin',
          passwordHash: await hashPassword(adminPassword),
          name: '管理员',
          role: UserRole.ADMIN,
          roleLabel: '管理员',
          customRoleId: roleIds.get('管理员') ?? null,
          isActive: true,
        },
      });
      console.info('[ERP][SEED] 已创建管理员账号 admin。');
    } else {
      console.info('[ERP][SEED] 管理员账号 admin 已存在，未修改其密码或权限。');
    }

    if (salesPassword) {
      const existingSales = await prisma.user.findUnique({ where: { username: 'sales01' } });
      if (!existingSales) {
        const salesRoleId = roleIds.get('销售') ?? null;
        await prisma.user.create({
          data: {
            username: 'sales01',
            passwordHash: await hashPassword(salesPassword),
            name: '销售员',
            role: UserRole.STAFF,
            roleLabel: salesRoleId ? '销售' : '员工',
            customRoleId: salesRoleId,
            isActive: true,
          },
        });
        console.info('[ERP][SEED] 已创建销售员账号 sales01。');
      }
    }

    if ((await prisma.fundAccount.count()) === 0) {
      await prisma.fundAccount.createMany({
        data: [
          { name: '现金账户', type: AccountType.CASH, balance: 0, isDefault: true },
          { name: '微信收款', type: AccountType.WECHAT, balance: 0, isDefault: false },
          { name: '支付宝收款', type: AccountType.ALIPAY, balance: 0, isDefault: false },
          { name: '对公银行卡', type: AccountType.BANK, balance: 0, isDefault: false },
        ],
        skipDuplicates: true,
      });
    }

    if (!(await prisma.customer.findFirst({ where: { isDefaultWalkIn: true } }))) {
      await prisma.customer.create({
        data: { name: '零售客户', pinyin: 'lskh', creditLimit: 0, debtBalance: 0, isDefaultWalkIn: true, isActive: true },
      });
    }
    if (!(await prisma.customer.findFirst({ where: { isDefaultWholesale: true } }))) {
      await prisma.customer.create({
        data: { name: '批发客户', pinyin: 'pfkh', creditLimit: 0, debtBalance: 0, isDefaultWholesale: true, isActive: true },
      });
    }

    if ((await prisma.printTemplate.count()) === 0) {
      // 内置二等分、A4 与每类单据的三等分（241×93.1 mm）模板
      await prisma.printTemplate.createMany({ data: [...getBuiltinDefaultTemplates(), ...getBuiltinThirdTemplates()] });
    }

    if (process.env.SEED_SAMPLE_DATA === '1') {
      if (!(await prisma.customer.findFirst({ where: { name: '示例客户' } }))) {
        await prisma.customer.create({ data: { name: '示例客户', pinyin: 'slkh', creditLimit: 0, debtBalance: 0, isActive: true } });
      }
      if (!(await prisma.supplier.findFirst({ where: { name: '示例供应商' } }))) {
        await prisma.supplier.create({ data: { name: '示例供应商', pinyin: 'slgys', isActive: true } });
      }
      if (!(await prisma.product.findFirst({ where: { name: '示例商品' } }))) {
        await prisma.product.create({
          data: { name: '示例商品', pinyin: 'slsp', primaryUnit: '件', retailPrice: 10, wholesalePrice: 8, purchasePrice: 5, stockQty: 0, isActive: true },
        });
      }
    }

    console.info('[ERP][SEED] public schema 基础数据已就绪（已有数据未被覆盖）。');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
