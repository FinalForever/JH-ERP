import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, renewSystemInitAccessCookie, requireSystemInitAccess } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { projectSystemSettingsForBackup, type BackupRow } from '@/lib/backup-restore';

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
  if (auth.error) return auth.error;
  try {
  enterTenantSchema(auth.user.tenantSchema);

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
  ] = await Promise.all([
    prisma.systemSetting.findMany(),
    prisma.printTemplate.findMany(),
    prisma.fundAccount.findMany(),
    prisma.product.findMany(),
    prisma.productVariant.findMany(),
    prisma.customer.findMany(),
    prisma.customerPrice.findMany(),
    prisma.supplier.findMany(),
    prisma.salesOrder.findMany({ include: { items: true } }),
    prisma.purchaseOrder.findMany({ include: { items: true } }),
    prisma.purchaseReturn.findMany({ include: { items: true, allocations: true } }),
    prisma.inventoryLog.findMany(),
    prisma.stocktakeOrder.findMany({ include: { items: true } }),
    prisma.fundFlow.findMany(),
    prisma.paymentAllocation.findMany(),
    prisma.docSequence.findMany(),
    prisma.customerOpeningDebt.findMany(),
  ]);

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
      'X-Content-Type-Options': 'nosniff',
    },
  });
  return renewSystemInitAccessCookie(response, auth.user);
  } catch {
    return renewSystemInitAccessCookie(NextResponse.json(
      { error: '全量备份生成失败，请检查后重试。' },
      { status: 500 },
    ), auth.user);
  }
}
