import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { createProtectiveBackupForSchemaUnlocked, withTenantBackupLock } from '@/lib/tenant-backup';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, getCurrentTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { getClientIp, renewSystemInitAccessCookie, requireSystemInitAccess } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { getBuiltinDefaultTemplates } from '@/lib/print-template';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { invalidateSearchCache } from '@/lib/search-cache';
import { invalidateOrderSearchCache } from '@/lib/order-search-cache';

/**
 * 系统初始化（仅当前主账号管理员通过系统初始化页面门禁后可用）：
 * 仅在当前主账号独立隔离的 PostgreSQL Schema 内执行单事务重置：
 * 1. 清空全部业务数据（商品/客户/供应商/单据/库存/资金/盘点/流水号）；
 * 2. 将当前主账号的系统设置恢复为出厂初始设置（保留登录主账号 orgAccount 与绑定邮箱 orgEmail，防止登录解绑）；
 * 3. 将当前主账号的打印模板恢复为默认二等分与 A4 模板（除非显式勾选保留）；
 * 4. 资金账户余额归零、重建默认「零售客户」；
 * 5. 保留当前账号的员工登录账户与角色权限，且绝不影响其他主账号或平台超级管理员配置。
 */
export async function POST(req: NextRequest) {
  const auth = await requireSystemInitAccess();
  if (auth.error) return withNoStore(auth.error);
  try {
  enterTenantSchema(auth.user.tenantSchema);

  if (auth.user.isSuperAdmin) {
    return noStoreJson({ error: '超级管理员控制台不支持业务账套初始化，请登录对应业务主账号操作' }, { status: 403 });
  }

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  // 默认重置打印模板与系统设置（仅当显式传入 keepPrintTemplates === true 时才保留自定义打印模板）
  const keepPrintTemplates = body.keepPrintTemplates === true;

  const currentSchema = getCurrentTenantSchema();
  const existingSetting = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const preservedOrgAccount = existingSetting?.orgAccount?.trim() || 'jiaheng';
  const preservedOrgEmail = existingSetting?.orgEmail?.trim() || '';

  const defaultSettingData = {
    orgAccount: preservedOrgAccount,
    orgEmail: preservedOrgEmail,
    shopName: '嘉恒进销存',
    shopAddress: '',
    shopPhone: '',
    shopLogoUrl: null,
    shopStampUrl: null,
    defaultUnit: '件',
    barcodePrefix: '690',
    enableMultiUnit: true,
    enableMultiSpec: true,
    defaultLowStockAlert: true,
    productFieldConfig: Prisma.JsonNull,
    defaultCustomerName: '零售客户',
    defaultWholesaleCustomerName: '批发客户',
    enableCreditLimitWarn: true,
    defaultPaymentTerms: '月结30天',
    priceRefMode: 'HISTORY_RANGE' as const,
    autoFillCustomerPrice: true,
    allowNegativeStock: false,
    enableLineDiscount: false,
    warnBelowPurchasePrice: true,
    mergeSameProductOnScan: true,
    defaultFullPayment: false,
    showProfitOnSalesOrder: false,
    salesPriceHintFields: ['wholesalePrice', 'retailPrice', 'lastSalePrice', 'historyRange', 'purchasePrice'],
    enableMultiSpecBatch: true,
    roundingRule: 'NONE' as const,
    autoCreateProduct: true,
    priceIncludesTax: true,
    priceDecimals: 2,
    qtyDecimals: 2,
  };

  // v2.2.74：将保护性备份与清空初始化事务合并纳入同一把租户备份锁，防止备份与删表间隙并发写入
  try {
    await withTenantBackupLock(currentSchema, async () => {
      try {
        await createProtectiveBackupForSchemaUnlocked(currentSchema, 'PRE_INIT', auth.user.username, '账套管理员执行系统初始化前');
      } catch (err) {
        console.error('[ERP][TENANT-BACKUP] 初始化前自动备份失败：', err instanceof Error ? err.message : err);
        throw new Error('INIT_PROTECTIVE_BACKUP_FAILED');
      }

      await prisma.$transaction(async (tx) => {
    // 1. 严格按外键依赖顺序清空当前主账号 Schema 内的全部业务表
    await tx.paymentAllocation.deleteMany();
    await tx.fundFlow.deleteMany();
    await tx.purchaseReturnDebtAllocation.deleteMany();
    await tx.purchaseReturnItem.deleteMany();
    await tx.purchaseReturn.deleteMany();
    await tx.salesOrderItem.deleteMany();
    await tx.salesOrder.deleteMany();
    await tx.purchaseOrderItem.deleteMany();
    await tx.purchaseOrder.deleteMany();
    await tx.stocktakeItem.deleteMany();
    await tx.stocktakeOrder.deleteMany();
    await tx.inventoryLog.deleteMany();
    await tx.customerPrice.deleteMany();
    await tx.customerOpeningDebt.deleteMany();
    await tx.productVariant.deleteMany();
    await tx.product.deleteMany();
    await tx.customer.deleteMany();
    await tx.supplier.deleteMany();
    await tx.docSequence.deleteMany();

    // 2. 资金账户余额全部归零
    await tx.fundAccount.updateMany({
      data: { balance: 0 },
    });

    // 3. 系统设置全部恢复出厂默认值（仅保留当前主账号标识 orgAccount 与 orgEmail）
    await tx.systemSetting.upsert({
      where: { id: 1 },
      update: defaultSettingData,
      create: { id: 1, ...defaultSettingData },
    });

    // 4. 重建默认散客，保证初始化后可直接开单
    await tx.customer.create({
      data: {
        name: '零售客户',
        pinyin: 'lskh',
        creditLimit: 0,
        debtBalance: 0,
        isDefaultWalkIn: true,
        isActive: true,
      },
    });

    // 5. 默认将当前主账号的打印模板恢复为内置标准二等分（241×140）与 A4 模板
    if (!keepPrintTemplates) {
      await tx.printTemplate.deleteMany();
      await tx.printTemplate.createMany({
        data: getBuiltinDefaultTemplates(),
      });
      // v2.1.91 第 13 轮：三等分模板与新账套开通时一致，不在初始化事务内直接插入，
      // 而是把种子标记重置为 null，回到「未补建」状态；下次打开打印模板页时
      // GET /api/print-templates 会按既有种子逻辑补建内置三等分模板并写回时间戳。
      // 若不重置，旧 printThirdSeededAt 仍在，thirdAlreadySeeded 恒为 true，三等分模板永久丢失。
      // keepPrintTemplates 时模板未动，种子标记也保持原样，避免把用户已删除的三等分模板加回来。
      await tx.systemSetting.update({
        where: { id: 1 },
        data: { printThirdSeededAt: null },
      });
    }

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'SYSTEM_RESET',
      entityType: 'SYSTEM',
      ipAddress: getClientIp(req),
      summary: `管理员对当前主账号（${preservedOrgAccount}）执行了系统初始化，已清空业务数据、恢复初始系统设置${keepPrintTemplates ? '（已保留自定义打印模板）' : '并恢复默认打印模板'}`,
    }, tx);
      }, { maxWait: 15_000, timeout: 120_000 });
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'INIT_PROTECTIVE_BACKUP_FAILED') {
      return renewSystemInitAccessCookie(noStoreJson(
        { error: '初始化前自动保留数据失败，已取消初始化，当前数据未改动。请联系平台管理员检查备份目录。' },
        { status: 500 },
      ), auth.user);
    }
    if (err instanceof Error && err.message.includes('正在执行另一个备份或恢复操作')) {
      return renewSystemInitAccessCookie(noStoreJson(
        { error: '当前账套正在执行其他备份或恢复操作，请稍后再试' },
        { status: 409 },
      ), auth.user);
    }
    throw err;
  }

  // 事务提交成功后清缓存（v2.1.80）：初始化清空了全部业务表并重建默认散客，商品/客户/供应商
  // 解密索引与单据解密索引里还是清空前的行；指纹（max(updated_at), count(*)）在事务提交后
  // 才发现变小，但首页渲染前的并发请求会先把旧索引行当成命中返回。
  // `invalidateOrderSearchCache` 内部同时清掉该账套的写后失效登记。
  invalidateSearchCache(currentSchema);
  invalidateOrderSearchCache(currentSchema);

  // 同步当前主账号在全局注册表中的店铺名称（仅更新当前 schemaName，绝不影响其他主账号）
  await publicPrisma.tenant
    .updateMany({
      where: { schemaName: currentSchema },
      data: { shopName: defaultSettingData.shopName },
    })
    .catch(() => {});

  void dispatchTenantNotification(auth.user.tenantSchema, 'settings_changed', {
    detail: '已完成系统初始化并恢复默认配置', operator: auth.user.name,
  });
  return renewSystemInitAccessCookie(noStoreJson({
    ok: true,
    message: '当前主账号已完成系统初始化，业务数据、系统设置与打印模板均已恢复初始状态。初始化前的数据已由平台自动保留，如需找回请联系平台管理员。',
  }), auth.user);
  } catch {
    return renewSystemInitAccessCookie(noStoreJson(
      { error: '系统初始化未能完成；当前数据应由事务保持完整，请检查后再重试。' },
      { status: 500 },
    ), auth.user);
  }
}
