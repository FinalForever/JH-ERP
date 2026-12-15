import { NextResponse } from 'next/server';
import { OrderStatus } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { hasPermission, requireAnyPermission } from '@/lib/permissions';
import { decryptResultDeep } from '@/lib/crypto-field';
import { emptySalesTotals, loadDashboardSalesSummary } from '@/lib/analytics-summary';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requireAnyPermission(auth.user, [
    'analytics.view', 'sales.view', 'inventory.view', 'customers.view', 'finance.view',
  ]);
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const canViewAnalytics = hasPermission(auth.user, 'analytics.view');
  const canViewSales = canViewAnalytics || hasPermission(auth.user, 'sales.view');
  const canViewInventory = canViewAnalytics || hasPermission(auth.user, 'inventory.view');
  const canViewCustomerDebt = hasPermission(auth.user, 'customers.view') && hasPermission(auth.user, 'sensitive.customerDebt');

  const now = new Date();
  // v2.1.90：今日/本月都按 `SALE − RETURN` 净额汇总（与 analytics overview 同一口径），
  // 当天开单 ¥10,000 再退货 ¥10,000，销售与毛利归零，不再显示虚高的 ¥10,000。
  const [salesSummary, topDebtors, lowStockProducts, recentOrders, totalDebtAgg] = await Promise.all([
    canViewSales ? loadDashboardSalesSummary(prisma, now) : Promise.resolve({ today: emptySalesTotals(), month: emptySalesTotals() }),
    canViewCustomerDebt ? prisma.customer.findMany({
      where: { isActive: true, debtBalance: { gt: 0 } },
      orderBy: { debtBalance: 'desc' },
      take: 10,
      select: { id: true, name: true, phone: true, debtBalance: true, creditLimit: true },
    }) : Promise.resolve([]),
    canViewInventory ? prisma.$queryRaw<Array<{ id: string; name: string; barcode: string | null; stock_qty: number; min_stock: number; primary_unit: string }>>`
      SELECT id, name, barcode, stock_qty::float8 AS stock_qty, min_stock::float8 AS min_stock, primary_unit
      FROM products
      WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
      ORDER BY stock_qty ASC
      LIMIT 10
    ` : Promise.resolve([]),
    canViewSales ? prisma.salesOrder.findMany({
      where: { status: OrderStatus.COMPLETED },
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: {
        id: true,
        orderNo: true,
        orderType: true,
        orderDate: true,
        customerName: true,
        receivableAmount: true,
        receivedAmount: true,
        unpaidAmount: true,
        paymentStatus: true,
      },
    }) : Promise.resolve([]),
    canViewCustomerDebt ? prisma.customer.aggregate({
      where: { isActive: true, debtBalance: { gt: 0 } },
      _sum: { debtBalance: true },
      _count: { id: true },
    }) : Promise.resolve({ _sum: { debtBalance: 0 }, _count: { id: 0 } }),
  ]);

  const payload = {
    // `orderCount` 仍是「已完成销售单笔数」（前端与移动端文案都是「N 单销售」），
    // 退货笔数单独给出 `returnOrderCount`，金额四项全部是销售减退货后的净额。
    today: {
      orderCount: salesSummary.today.saleOrderCount,
      returnOrderCount: salesSummary.today.returnOrderCount,
      salesAmount: salesSummary.today.salesAmount,
      receivedAmount: salesSummary.today.receivedAmount,
      unpaidAmount: salesSummary.today.unpaidAmount,
      grossProfit: salesSummary.today.grossProfit,
    },
    month: {
      orderCount: salesSummary.month.saleOrderCount,
      returnOrderCount: salesSummary.month.returnOrderCount,
      salesAmount: salesSummary.month.salesAmount,
      receivedAmount: salesSummary.month.receivedAmount,
      unpaidAmount: salesSummary.month.unpaidAmount,
      grossProfit: salesSummary.month.grossProfit,
    },
    ...(canViewCustomerDebt ? {
      totalReceivableDebt: totalDebtAgg._sum.debtBalance ?? 0,
      debtorCount: totalDebtAgg._count.id,
    } : {}),
    topDebtors,
    lowStockProducts: decryptResultDeep(lowStockProducts),
    recentOrders,
  };

  return NextResponse.json(serializeForRole(payload, auth.user.role, auth.user.permissions));
}
