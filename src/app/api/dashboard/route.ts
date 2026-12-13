import { NextResponse } from 'next/server';
import { OrderStatus, OrderType } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { hasPermission, requireAnyPermission } from '@/lib/permissions';
import { decryptResultDeep } from '@/lib/crypto-field';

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
  const shanghaiOffsetMs = 8 * 60 * 60 * 1000;
  const localNow = new Date(now.getTime() + shanghaiOffsetMs);
  const startOfToday = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - shanghaiOffsetMs);
  const startOfMonth = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), 1) - shanghaiOffsetMs);
  const emptySalesAgg = () => ({
    _sum: { receivableAmount: 0, receivedAmount: 0, unpaidAmount: 0, grossProfit: 0 },
    _count: { id: 0 },
  });

  const [todayAgg, monthAgg, topDebtors, lowStockProducts, recentOrders, totalDebtAgg] = await Promise.all([
    canViewSales ? prisma.salesOrder.aggregate({
      where: {
        orderType: OrderType.SALE,
        status: OrderStatus.COMPLETED,
        orderDate: { gte: startOfToday, lte: now },
      },
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      _count: { id: true },
    }) : Promise.resolve(emptySalesAgg()),
    canViewSales ? prisma.salesOrder.aggregate({
      where: {
        orderType: OrderType.SALE,
        status: OrderStatus.COMPLETED,
        orderDate: { gte: startOfMonth, lte: now },
      },
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      _count: { id: true },
    }) : Promise.resolve(emptySalesAgg()),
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
    today: {
      orderCount: todayAgg._count.id,
      salesAmount: todayAgg._sum.receivableAmount ?? 0,
      receivedAmount: todayAgg._sum.receivedAmount ?? 0,
      unpaidAmount: todayAgg._sum.unpaidAmount ?? 0,
      grossProfit: todayAgg._sum.grossProfit ?? 0,
    },
    month: {
      orderCount: monthAgg._count.id,
      salesAmount: monthAgg._sum.receivableAmount ?? 0,
      receivedAmount: monthAgg._sum.receivedAmount ?? 0,
      unpaidAmount: monthAgg._sum.unpaidAmount ?? 0,
      grossProfit: monthAgg._sum.grossProfit ?? 0,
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
