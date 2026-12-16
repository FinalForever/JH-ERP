import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, renewSystemInitAccessCookie, requireSystemInitAccess } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { projectSystemSettingsForBackup, type BackupRow } from '@/lib/backup-restore';
import { noStoreJson, withNoStore } from '@/lib/api-cache';

function makeTimestamp(): string {
  const now = new Date();
  const shanghai = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shanghai.getUTCFullYear()}${pad(shanghai.getUTCMonth() + 1)}${pad(shanghai.getUTCDate())}${pad(shanghai.getUTCHours())}${pad(shanghai.getUTCMinutes())}${pad(shanghai.getUTCSeconds())}`;
}

/**
 * 已通过系统初始化页面门禁的管理员生成全量业务数据 JSON 备份并提供下载
 */
export async function POST(req: NextRequest) {
  const auth = await requireSystemInitAccess();
  // v2.1.94：门禁失败与生成失败的分支同样带初始化会话状态，统一 no-store
  if (auth.error) return withNoStore(auth.error);
  try {
  enterTenantSchema(auth.user.tenantSchema);

  /**
   * v2.1.91：17 张表放进**同一个 RepeatableRead 事务**读取，拿到一致快照。
   * 旧写法是 17 个独立查询（还并发发出）：导出期间有人开单/收款，就会出现「销售单读到了、它的明细没读到」
   * 这类悬空外键，备份文件在恢复时直接报错，或者恢复出一份对不上账的数据。
   * 事务内按顺序逐表读取（同一连接），避免并发查询把连接池与锁队列压满。
   */
  const [
    systemSettings,
    printTemplates,
    fundAccounts,
    products,
    productVariants,
    customers,
    customerPrices,
    suppliers,
    salesOrders,
    purchaseOrders,
    purchaseReturns,
    inventoryLogs,
    stocktakeOrders,
    fundFlows,
    paymentAllocations,
    docSequences,
    customerOpeningDebts,
  ] = await prisma.$transaction(async (tx) => [
    await tx.systemSetting.findMany(),
    await tx.printTemplate.findMany(),
    await tx.fundAccount.findMany(),
    await tx.product.findMany(),
    await tx.productVariant.findMany(),
    await tx.customer.findMany(),
    await tx.customerPrice.findMany(),
    await tx.supplier.findMany(),
    await tx.salesOrder.findMany({ include: { items: true } }),
    await tx.purchaseOrder.findMany({ include: { items: true } }),
    await tx.purchaseReturn.findMany({ include: { items: true, allocations: true } }),
    await tx.inventoryLog.findMany(),
    await tx.stocktakeOrder.findMany({ include: { items: true } }),
    await tx.fundFlow.findMany(),
    await tx.paymentAllocation.findMany(),
    await tx.docSequence.findMany(),
    await tx.customerOpeningDebt.findMany(),
  ], {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    maxWait: 15_000,
    timeout: 120_000,
  });

  const backupPayload = {
    meta: {
      app: '嘉恒进销存',
      exportedAt: new Date().toISOString(),
      exportedBy: auth.user.username,
      counts: {
        products: products.length,
        customers: customers.length,
        suppliers: suppliers.length,
        salesOrders: salesOrders.length,
        purchaseOrders: purchaseOrders.length,
        purchaseReturns: purchaseReturns.length,
        fundFlows: fundFlows.length,
        printTemplates: printTemplates.length,
      },
    },
    data: {
      systemSettings: systemSettings.map((setting) => projectSystemSettingsForBackup(setting as unknown as BackupRow)),
      printTemplates,
      fundAccounts,
      products,
      productVariants,
      customers,
      customerPrices,
      suppliers,
      salesOrders,
      purchaseOrders,
      purchaseReturns,
      inventoryLogs,
      stocktakeOrders,
      fundFlows,
      paymentAllocations,
      docSequences,
      customerOpeningDebts,
    },
  };

  const filename = `嘉恒进销存全量备份-${makeTimestamp()}.json`;
  const jsonText = JSON.stringify(backupPayload, null, 2);

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'DATA_BACKUP',
    entityType: 'SYSTEM',
    ipAddress: getClientIp(req),
    summary: `管理员导出系统全量备份：${filename}（商品 ${products.length}、客户 ${customers.length}、销售单 ${salesOrders.length}）`,
  });

  const response = new NextResponse(Buffer.from(jsonText, 'utf-8'), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
  return renewSystemInitAccessCookie(response, auth.user);
  } catch {
    return renewSystemInitAccessCookie(noStoreJson(
      { error: '全量备份生成失败，请检查后重试。' },
      { status: 500 },
    ), auth.user);
  }
}
