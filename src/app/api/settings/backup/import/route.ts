import { NextRequest } from 'next/server';
import { createProtectiveBackupForSchemaUnlocked, withTenantBackupLock } from '@/lib/tenant-backup';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, getCurrentTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { getClientIp, renewSystemInitAccessCookie, requireSystemInitAccess } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { getRestorableBackupSettingsPatch } from '@/lib/backup-restore';
import { validateSettingsPatch } from '@/lib/settings-validation';
import {
  backupMatchesCurrentTenant,
  MAX_FULL_BACKUP_BYTES,
  validateFullBackupPayload,
  type BackupRow,
  type FullBackupPayload,
} from '@/lib/backup-restore';

import { BACKUP_IMPORT_ROUTE_MAX_BODY_BYTES, readFormDataWithLimit, RequestBodyTooLargeError } from '@/lib/request-body-limit';
import { invalidateSearchCache } from '@/lib/search-cache';
import { invalidateOrderSearchCache } from '@/lib/order-search-cache';
import { noStoreJson, withNoStore } from '@/lib/api-cache';

export const runtime = 'nodejs';

const DATE_FIELDS: Record<string, string[]> = {
  systemSettings: ['updatedAt'],
  printTemplates: ['createdAt', 'updatedAt'],
  fundAccounts: ['createdAt'],
  products: ['createdAt', 'updatedAt'],
  customers: ['createdAt', 'updatedAt'],
  customerPrices: ['updatedAt'],
  customerOpeningDebts: ['bizDate', 'createdAt', 'updatedAt'],
  suppliers: ['createdAt', 'updatedAt'],
  salesOrders: ['orderDate', 'createdAt', 'updatedAt', 'voidedAt'],
  purchaseOrders: ['orderDate', 'createdAt', 'updatedAt', 'voidedAt'],
  purchaseReturns: ['orderDate', 'createdAt', 'voidedAt'],
  inventoryLogs: ['createdAt'],
  stocktakeOrders: ['orderDate', 'createdAt'],
  fundFlows: ['bizDate', 'voidedAt', 'createdAt', 'updatedAt'],
  paymentAllocations: ['createdAt'],
};

const JSON_FIELDS: Record<string, string[]> = {
  systemSettings: ['productFieldConfig'],
  printTemplates: ['layoutJson'],
  products: ['customAttrs', 'multiUnits'],
  productVariants: ['subPrices'],
  fundFlows: ['accountSplits'],
};

function prepareRows(
  collection: string,
  rows: BackupRow[],
  options: { omitItems?: boolean; omitAllocations?: boolean; preserveOrgIdentity?: { orgAccount: string; orgEmail: string } } = {},
): BackupRow[] {
  return rows.map((source) => {
    const row: BackupRow = { ...source };
    if (options.omitItems) delete row.items;
    if (options.omitAllocations) delete row.allocations;
    if (collection === 'systemSettings' && options.preserveOrgIdentity) {
      row.orgAccount = options.preserveOrgIdentity.orgAccount;
      row.orgEmail = options.preserveOrgIdentity.orgEmail;
    }
    for (const field of DATE_FIELDS[collection] || []) {
      const value = row[field];
      if (value === null || value === undefined) continue;
      const date = value instanceof Date ? value : new Date(String(value));
      if (!Number.isFinite(date.getTime())) throw new Error(`备份中的 ${collection}.${field} 日期无效`);
      row[field] = date;
    }
    for (const field of JSON_FIELDS[collection] || []) {
      if (row[field] === null) row[field] = Prisma.DbNull;
    }
    return row;
  });
}

async function createManyBatched(delegate: unknown, rows: BackupRow[]): Promise<void> {
  if (!rows.length) return;
  const model = delegate as { createMany: (args: { data: unknown[] }) => Promise<unknown> };
  const batchSize = 500;
  for (let start = 0; start < rows.length; start += batchSize) {
    await model.createMany({ data: rows.slice(start, start + batchSize) });
  }
}

/** 仅限已通过系统初始化页面门禁的当前业务账套管理员导入；数据清理和恢复必须在同一事务中原子完成。 */
export async function POST(req: NextRequest) {
  const auth = await requireSystemInitAccess();
  // v2.1.94：导入的所有响应（门禁失败、参数错误、租户不匹配、事务失败、成功）统一 no-store
  if (auth.error) return withNoStore(auth.error);
  try {
  if (auth.user.isSuperAdmin) {
    return noStoreJson({ error: '平台超级管理员不能导入业务账套备份，请登录对应业务主账号操作' }, { status: 403 });
  }
  enterTenantSchema(auth.user.tenantSchema);

  // v2.1.54：先按总字节上限流式读取（不依赖可选的 Content-Length），再解析 multipart
  let form: FormData;
  try {
    form = await readFormDataWithLimit(req, BACKUP_IMPORT_ROUTE_MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return renewSystemInitAccessCookie(noStoreJson({ error: '备份文件超过 100 MB，已拒绝导入' }, { status: 413 }), auth.user);
    }
    return renewSystemInitAccessCookie(noStoreJson({ error: '无法读取上传内容，请选择全量备份 JSON 文件' }, { status: 400 }), auth.user);
  }
  const file = form.get('backupFile');
  if (!(file instanceof File) || file.size === 0) {
    return renewSystemInitAccessCookie(noStoreJson({ error: '请选择需要恢复的全量备份 JSON 文件' }, { status: 400 }), auth.user);
  }
  if (file.size > MAX_FULL_BACKUP_BYTES) {
    return renewSystemInitAccessCookie(noStoreJson({ error: '备份文件超过 100 MB，已拒绝导入' }, { status: 413 }), auth.user);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return renewSystemInitAccessCookie(noStoreJson({ error: 'JSON 文件无法解析，备份可能已损坏' }, { status: 400 }), auth.user);
  }
  const validation = validateFullBackupPayload(parsed);
  if (!validation.ok) {
    return renewSystemInitAccessCookie(noStoreJson({ error: validation.error }, { status: 400 }), auth.user);
  }
  const payload: FullBackupPayload = validation.payload;

  const currentSchema = getCurrentTenantSchema();
  const importedCounts = Object.fromEntries(
    Object.entries(payload.data).map(([key, rows]) => [key, rows.length]),
  );
  // v2.2.74：将保护性备份与删表重建事务合并纳入同一把租户备份锁，避免备份放锁后并发写入或定时备份交错
  try {
    await withTenantBackupLock(currentSchema, async () => {
      try {
        await createProtectiveBackupForSchemaUnlocked(currentSchema, 'PRE_IMPORT', auth.user.username, '账套管理员导入 JSON 备份前');
      } catch (err) {
        console.error('[ERP][TENANT-BACKUP] 导入前自动备份失败：', err instanceof Error ? err.message : err);
        throw new Error('BACKUP_PROTECTIVE_FAILED');
      }
      await prisma.$transaction(async (tx) => {
      const currentSetting = await tx.systemSetting.findUnique({
        where: { id: 1 },
        select: { orgAccount: true, orgEmail: true },
      });
      if (!backupMatchesCurrentTenant(payload, currentSetting)) {
        throw new Error('BACKUP_TENANT_MISMATCH');
      }

      // 先删子表，再删主表；员工、角色、登录设置与审计历史不会被备份导入覆盖。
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
      await tx.fundAccount.deleteMany();
      await tx.docSequence.deleteMany();
      await tx.printTemplate.deleteMany();

      const backupSetting = payload.data.systemSettings[0];
      const restoredOrgIdentity = currentSetting
        ? { orgAccount: currentSetting.orgAccount, orgEmail: currentSetting.orgEmail }
        : {
            orgAccount: String(backupSetting.orgAccount || ''),
            orgEmail: String(backupSetting.orgEmail || ''),
          };
      const settingsValidation = validateSettingsPatch(getRestorableBackupSettingsPatch(backupSetting));
      if (!settingsValidation.success) throw new Error('BACKUP_SETTINGS_INVALID');
      const settingFields: Record<string, unknown> = {
        ...settingsValidation.data,
        orgAccount: restoredOrgIdentity.orgAccount,
        orgEmail: restoredOrgIdentity.orgEmail,
      };
      if (settingFields.productFieldConfig === null) settingFields.productFieldConfig = Prisma.DbNull;
      await tx.systemSetting.upsert({
        where: { id: 1 },
        create: { id: 1, ...settingFields } as Prisma.SystemSettingUncheckedCreateInput,
        update: settingFields as Prisma.SystemSettingUncheckedUpdateInput,
      });

      await createManyBatched(tx.printTemplate, prepareRows('printTemplates', payload.data.printTemplates));
      await createManyBatched(tx.fundAccount, prepareRows('fundAccounts', payload.data.fundAccounts));
      await createManyBatched(tx.product, prepareRows('products', payload.data.products));
      await createManyBatched(tx.productVariant, prepareRows('productVariants', payload.data.productVariants));
      await createManyBatched(tx.customer, prepareRows('customers', payload.data.customers));
      await createManyBatched(tx.customerPrice, prepareRows('customerPrices', payload.data.customerPrices));
      // v1.37：期初欠款单为可选集合，兼容 v1.36 及更早的备份文件
      const openingRows = (payload.data as unknown as { customerOpeningDebts?: BackupRow[] }).customerOpeningDebts;
      if (Array.isArray(openingRows)) await createManyBatched(tx.customerOpeningDebt, prepareRows('customerOpeningDebts', openingRows));
      await createManyBatched(tx.supplier, prepareRows('suppliers', payload.data.suppliers));
      await createManyBatched(tx.salesOrder, prepareRows('salesOrders', payload.data.salesOrders, { omitItems: true }));
      await createManyBatched(tx.purchaseOrder, prepareRows('purchaseOrders', payload.data.purchaseOrders, { omitItems: true }));
      await createManyBatched(tx.salesOrderItem, prepareRows('salesOrderItems', payload.data.salesOrders.flatMap((row) => row.items as BackupRow[])));
      await createManyBatched(tx.purchaseOrderItem, prepareRows('purchaseOrderItems', payload.data.purchaseOrders.flatMap((row) => row.items as BackupRow[])));
      await createManyBatched(tx.purchaseReturn, prepareRows('purchaseReturns', payload.data.purchaseReturns, { omitItems: true, omitAllocations: true }));
      await createManyBatched(tx.purchaseReturnItem, prepareRows('purchaseReturnItems', payload.data.purchaseReturns.flatMap((row) => row.items as BackupRow[])));
      await createManyBatched(tx.purchaseReturnDebtAllocation, prepareRows('purchaseReturnDebtAllocations', payload.data.purchaseReturns.flatMap((row) => row.allocations as BackupRow[])));
      await createManyBatched(tx.inventoryLog, prepareRows('inventoryLogs', payload.data.inventoryLogs));
      await createManyBatched(tx.stocktakeOrder, prepareRows('stocktakeOrders', payload.data.stocktakeOrders, { omitItems: true }));
      await createManyBatched(tx.stocktakeItem, prepareRows('stocktakeItems', payload.data.stocktakeOrders.flatMap((row) => row.items as BackupRow[])));
      await createManyBatched(tx.fundFlow, prepareRows('fundFlows', payload.data.fundFlows));
      await createManyBatched(tx.paymentAllocation, prepareRows('paymentAllocations', payload.data.paymentAllocations));
      await createManyBatched(tx.docSequence, prepareRows('docSequences', payload.data.docSequences));

      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'DATA_RESTORE',
        entityType: 'SYSTEM',
        ipAddress: getClientIp(req),
        summary: `管理员导入全量备份并替换当前账套业务数据（商品 ${importedCounts.products}、客户 ${importedCounts.customers}、销售单 ${importedCounts.salesOrders}、进货单 ${importedCounts.purchaseOrders}、采购退货 ${importedCounts.purchaseReturns}）`,
      }, tx);
      }, { maxWait: 15_000, timeout: 300_000 });
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'BACKUP_PROTECTIVE_FAILED') {
      return renewSystemInitAccessCookie(noStoreJson({ error: '导入前自动保留当前数据失败，已取消导入，请联系平台管理员检查备份目录' }, { status: 500 }), auth.user);
    }
    if (error instanceof Error && error.message.includes('正在执行另一个备份或恢复操作')) {
      return renewSystemInitAccessCookie(noStoreJson({ error: '当前账套正在执行其他备份或恢复操作，请稍后再试' }, { status: 409 }), auth.user);
    }
    const tenantMismatch = error instanceof Error && error.message === 'BACKUP_TENANT_MISMATCH';
    return renewSystemInitAccessCookie(noStoreJson(
      { error: tenantMismatch ? '该备份属于其他账套，与当前账号不匹配，已拒绝恢复' : '全量备份恢复失败，事务已回滚，当前数据未变更。请确认备份完整且兼容当前系统版本。' },
      { status: tenantMismatch ? 403 : 400 },
    ), auth.user);
  }

  // 事务提交成功后才能清缓存（v2.1.80）：导入是整表替换，商品/客户/供应商解密索引与单据解密
  // 索引里还是导入前的行；备份带回来的 updated_at 往往比缓存水位旧，指纹看不出变化，增量刷新
  // 补救不了。`invalidateOrderSearchCache` 内部同时清掉该账套的写后失效登记。
  invalidateSearchCache(currentSchema);
  invalidateOrderSearchCache(currentSchema);

  const restoredShopName = String(payload.data.systemSettings[0].shopName || '嘉恒进销存');
  await publicPrisma.tenant.updateMany({
    where: { schemaName: currentSchema },
    data: { shopName: restoredShopName },
  }).catch(() => {});

  return renewSystemInitAccessCookie(noStoreJson({
    ok: true,
    message: '全量备份恢复成功，当前账套业务数据与系统设置已替换。',
    counts: importedCounts,
  }), auth.user);
  } catch {
    return renewSystemInitAccessCookie(noStoreJson(
      { error: '全量备份处理失败；若恢复事务已经启动，其变更将按事务结果完整提交或回滚。' },
      { status: 500 },
    ), auth.user);
  }
}
