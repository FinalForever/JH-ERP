import { NextRequest, NextResponse } from 'next/server';
import { UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { optionalBusinessDateSchema } from '@/lib/input-bounds';
import { loadSalesTotals, loadTopCustomerSales, loadTopProductSales, TOP_RANK_LIMIT } from '@/lib/analytics-summary';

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
    ? new Date(`${sp.get('endDate')}T23:59:59.999+08:00`)
    // v2.1.94：默认到「东八区当日 23:59:59.999」，不用 now。业务日期落库是当日 12:00+08:00，
    // 旧代码在每天 00:00–11:59 用 now 作上界时，今天已开的单据（12:00 口径）比 now 还「晚」，全被漏掉。
    : new Date(`${shanghaiToday}T23:59:59.999+08:00`);
  if (startDate > endDate) return NextResponse.json({ error: '开始日期不能晚于结束日期' }, { status: 400 });

  const isAdmin = auth.user.role === UserRole.ADMIN;
  const canViewCustomerDebt = hasPermission(auth.user, 'customers.view') && hasPermission(auth.user, 'sensitive.customerDebt');
  /**
   * v2.1.91：毛利/毛利率与成本分别按 `sensitive.grossProfit`、`sensitive.costPrice` 判定，
   * 不再只看 `role === 'ADMIN'`——被授了这两个权限的员工也需要看到对应数字，
   * 而未授 `sensitive.costPrice` 的人不能借毛利接口拿到成本。
   */
  const canViewGrossProfit = isAdmin || hasPermission(auth.user, 'sensitive.grossProfit');
  const canViewCost = isAdmin || hasPermission(auth.user, 'sensitive.costPrice');

  // v2.1.90：榜单与汇总都在 `src/lib/analytics-summary.ts` 里完成「全量聚合 → 扣退货 → 净额排序 → 取前 15」。
  // 全库加密模式下 productName / customerName 是随机 IV 密文，只能按 productId / customerId 聚合后回查解密名称。
  const [totals, rankedProducts, rankedCustomers, debtors] = await Promise.all([
    loadSalesTotals(prisma, { startDate, endDate }),
    loadTopProductSales(prisma, { startDate, endDate, limit: TOP_RANK_LIMIT }),
    loadTopCustomerSales(prisma, { startDate, endDate, limit: TOP_RANK_LIMIT }),
    canViewCustomerDebt ? prisma.customer.findMany({
      where: { isActive: true, debtBalance: { gt: 0 } },
      orderBy: { debtBalance: 'desc' },
      take: 15,
      select: { id: true, name: true, phone: true, debtBalance: true, creditLimit: true },
    }) : Promise.resolve([]),
  ]);

  // 名称反查只针对最终入选的 15 个 id，不再把全表商品/客户拉回来解密
  const productIds = rankedProducts.map((row) => row.productId);
  const customerIds = rankedCustomers.map((row) => row.customerId);
  const [prodRows, custRows] = await Promise.all([
    productIds.length
      ? prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, primaryUnit: true } })
      : [],
    customerIds.length
      ? prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, name: true } })
      : [],
  ]);
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));
  const custNameMap = new Map(custRows.map((c) => [c.id, c.name]));

  const salesTotal = totals.salesAmount;
  const profitTotal = totals.grossProfit;
  const shanghaiDate = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date);

  const payload = {
    range: { startDate: shanghaiDate(startDate), endDate: shanghaiDate(endDate) },
    isAdmin,
    canViewGrossProfit,
    canViewCost,
    overview: {
      orderCount: totals.orderCount,
      totalQty: totals.totalQty,
      salesAmount: salesTotal,
      receivedAmount: totals.receivedAmount,
      unpaidAmount: totals.unpaidAmount,
      ...(canViewCost ? { costAmount: totals.costAmount } : {}),
      ...(canViewGrossProfit
        ? {
            grossProfit: profitTotal,
            profitMargin: salesTotal > 0 ? Number(((profitTotal / salesTotal) * 100).toFixed(2)) : 0,
          }
        : {}),
    },
    topProducts: rankedProducts.map((row) => {
      const prod = prodMap.get(row.productId);
      return {
        productId: row.productId,
        productName: prod?.name || '未知商品',
        primaryUnit: prod?.primaryUnit || '件',
        qty: row.qty,
        amount: row.amount,
        ...(canViewCost ? { costAmount: row.costAmount } : {}),
        ...(canViewGrossProfit ? { grossProfit: row.grossProfit } : {}),
      };
    }),
    topCustomers: rankedCustomers.map((row) => ({
      customerId: row.customerId,
      customerName: custNameMap.get(row.customerId) || '未知客户',
      orderCount: row.orderCount,
      salesAmount: row.salesAmount,
      receivedAmount: row.receivedAmount,
      unpaidAmount: row.unpaidAmount,
      ...(canViewGrossProfit ? { grossProfit: row.grossProfit } : {}),
    })),
    debtors,
  };

  return NextResponse.json(serializeForRole(payload, auth.user.role, auth.user.permissions));
}
