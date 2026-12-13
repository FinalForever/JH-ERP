import { NextRequest, NextResponse } from 'next/server';
import { OrderStatus, OrderType, UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { optionalBusinessDateSchema } from '@/lib/input-bounds';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'analytics.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const startParam = sp.get('startDate') || undefined;
  const endParam = sp.get('endDate') || undefined;
  for (const date of [startParam, endParam]) { if (date && !optionalBusinessDateSchema.safeParse(date).success) return NextResponse.json({ error: '日期无效' }, { status: 400 }); }
  const now = new Date();
  const shanghaiToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now);
  const startDate = sp.get('startDate')
    ? new Date(`${sp.get('startDate')}T00:00:00+08:00`)
    : new Date(`${shanghaiToday.slice(0, 7)}-01T00:00:00+08:00`);
  const endDate = sp.get('endDate')
    ? new Date(`${sp.get('endDate')}T23:59:59+08:00`)
    : now;

  const isAdmin = auth.user.role === UserRole.ADMIN;
  const canViewCustomerDebt = hasPermission(auth.user, 'customers.view') && hasPermission(auth.user, 'sensitive.customerDebt');

  // 注意：全库加密模式下 productName / customerName 均为随机 IV 密文，必须仅按 productId / customerId 分组后再反查解密名称
  const [salesAgg, returnsAgg, topProductsRaw, returnProductsRaw, topCustomersRaw, returnCustomersRaw, debtors] = await Promise.all([
    prisma.salesOrder.aggregate({
      where: {
        orderType: OrderType.SALE,
        status: OrderStatus.COMPLETED,
        orderDate: { gte: startDate, lte: endDate },
      },
      _sum: {
        receivableAmount: true,
        receivedAmount: true,
        unpaidAmount: true,
        costAmount: true,
        grossProfit: true,
        totalQty: true,
      },
      _count: { id: true },
    }),
    prisma.salesOrder.aggregate({
      where: { orderType: OrderType.RETURN, status: OrderStatus.COMPLETED, orderDate: { gte: startDate, lte: endDate } },
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, costAmount: true, grossProfit: true, totalQty: true },
      _count: { id: true },
    }),
    prisma.salesOrderItem.groupBy({
      by: ['productId'],
      where: {
        order: {
          orderType: OrderType.SALE,
          status: OrderStatus.COMPLETED,
          orderDate: { gte: startDate, lte: endDate },
        },
      },
      _sum: { qty: true, amount: true, grossProfit: true, costAmount: true },
      orderBy: { _sum: { amount: 'desc' } },
      take: 15,
    }),
    prisma.salesOrderItem.groupBy({
      by: ['productId'],
      where: { order: { orderType: OrderType.RETURN, status: OrderStatus.COMPLETED, orderDate: { gte: startDate, lte: endDate } } },
      _sum: { qty: true, amount: true, grossProfit: true, costAmount: true },
    }),
    prisma.salesOrder.groupBy({
      by: ['customerId'],
      where: {
        orderType: OrderType.SALE,
        status: OrderStatus.COMPLETED,
        orderDate: { gte: startDate, lte: endDate },
      },
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      _count: { id: true },
      orderBy: { _sum: { receivableAmount: 'desc' } },
      take: 15,
    }),
    prisma.salesOrder.groupBy({
      by: ['customerId'],
      where: { orderType: OrderType.RETURN, status: OrderStatus.COMPLETED, orderDate: { gte: startDate, lte: endDate } },
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
      _count: { id: true },
    }),
    canViewCustomerDebt ? prisma.customer.findMany({
      where: { isActive: true, debtBalance: { gt: 0 } },
      orderBy: { debtBalance: 'desc' },
      take: 15,
      select: { id: true, name: true, phone: true, debtBalance: true, creditLimit: true },
    }) : Promise.resolve([]),
  ]);

  const allProductIds = [...new Set([...topProductsRaw.map((p) => p.productId), ...returnProductsRaw.map((p) => p.productId)])];
  const allCustomerIds = [...new Set([...topCustomersRaw.map((c) => c.customerId), ...returnCustomersRaw.map((c) => c.customerId)])];
  const prodIds = allProductIds;
  const custIds = allCustomerIds;
  const returnProductById = new Map(returnProductsRaw.map((p) => [p.productId, p]));
  const returnCustomerById = new Map(returnCustomersRaw.map((c) => [c.customerId, c]));
  const [prodRows, custRows] = await Promise.all([
    prodIds.length
      ? prisma.product.findMany({ where: { id: { in: prodIds } }, select: { id: true, name: true } })
      : [],
    custIds.length
      ? prisma.customer.findMany({ where: { id: { in: custIds } }, select: { id: true, name: true } })
      : [],
  ]);
  const prodNameMap = new Map(prodRows.map((p) => [p.id, p.name]));
  const custNameMap = new Map(custRows.map((c) => [c.id, c.name]));

  const net = (sales: unknown, returns: unknown) => Number(sales ?? 0) - Number(returns ?? 0);
  const salesTotal = net(salesAgg._sum.receivableAmount, returnsAgg._sum.receivableAmount);
  const profitTotal = net(salesAgg._sum.grossProfit, returnsAgg._sum.grossProfit);
  const shanghaiDate = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date);
  const salesByProductId = new Map(topProductsRaw.map((p) => [p.productId, p]));
  const salesByCustomerId = new Map(topCustomersRaw.map((c) => [c.customerId, c]));

  const payload = {
    range: { startDate: shanghaiDate(startDate), endDate: shanghaiDate(endDate) },
    isAdmin,
    overview: {
      orderCount: salesAgg._count.id + returnsAgg._count.id,
      totalQty: net(salesAgg._sum.totalQty, returnsAgg._sum.totalQty),
      salesAmount: salesTotal,
      receivedAmount: net(salesAgg._sum.receivedAmount, returnsAgg._sum.receivedAmount),
      unpaidAmount: net(salesAgg._sum.unpaidAmount, returnsAgg._sum.unpaidAmount),
      ...(isAdmin
        ? {
            costAmount: net(salesAgg._sum.costAmount, returnsAgg._sum.costAmount),
            grossProfit: profitTotal,
            profitMargin: salesTotal > 0 ? Number(((profitTotal / salesTotal) * 100).toFixed(2)) : 0,
          }
        : {}),
    },
    topProducts: allProductIds.map((productId) => {
      const sold = salesByProductId.get(productId)?._sum;
      const returned = returnProductById.get(productId)?._sum;
      return {
        productId,
        productName: prodNameMap.get(productId) || '未知商品',
        qty: net(sold?.qty, returned?.qty),
        amount: net(sold?.amount, returned?.amount),
        ...(isAdmin ? { costAmount: net(sold?.costAmount, returned?.costAmount), grossProfit: net(sold?.grossProfit, returned?.grossProfit) } : {}),
      };
    }).sort((a, b) => b.amount - a.amount).slice(0, 15),
    topCustomers: allCustomerIds.map((customerId) => {
      const sold = salesByCustomerId.get(customerId);
      const returned = returnCustomerById.get(customerId);
      return {
        customerId,
        customerName: custNameMap.get(customerId) || '未知客户',
        orderCount: (sold?._count.id ?? 0) + (returned?._count.id ?? 0),
        salesAmount: net(sold?._sum.receivableAmount, returned?._sum.receivableAmount),
        receivedAmount: net(sold?._sum.receivedAmount, returned?._sum.receivedAmount),
        unpaidAmount: net(sold?._sum.unpaidAmount, returned?._sum.unpaidAmount),
        ...(isAdmin ? { grossProfit: net(sold?._sum.grossProfit, returned?._sum.grossProfit) } : {}),
      };
    }).sort((a, b) => b.salesAmount - a.salesAmount).slice(0, 15),
    debtors,
  };

  return NextResponse.json(serializeForRole(payload, auth.user.role, auth.user.permissions));
}
