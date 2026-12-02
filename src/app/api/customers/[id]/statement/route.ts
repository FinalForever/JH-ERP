import { NextRequest, NextResponse } from 'next/server';
import { FundDirection } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { requirePermission } from '@/lib/permissions';

/**
 * 按日期区间生成客户欠款对账单
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'customers.statement');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema || 'public');

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema || 'public');
  const sp = req.nextUrl.searchParams;
  const startDate = sp.get('startDate') ? new Date(sp.get('startDate') + 'T00:00:00+08:00') : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const endDate = sp.get('endDate') ? new Date(sp.get('endDate') + 'T23:59:59+08:00') : new Date();

  const [customer, settings, orders, receipts] = await Promise.all([
    prisma.customer.findUnique({ where: { id } }),
    prisma.systemSetting.findUnique({ where: { id: 1 } }),
    prisma.salesOrder.findMany({
      where: {
        customerId: id,
        status: 'COMPLETED',
        orderType: { in: ['SALE', 'RETURN'] },
        orderDate: { gte: startDate, lte: endDate },
      },
      include: { items: true },
      orderBy: { orderDate: 'asc' },
    }),
    prisma.fundFlow.findMany({
      where: {
        customerId: id,
        flowType: { in: ['CUSTOMER_RECEIPT', 'SALE_RECEIPT'] },
        status: 'COMPLETED',
        direction: FundDirection.IN,
        amount: { gt: 0 },
        bizDate: { gte: startDate, lte: endDate },
      },
      include: { account: { select: { name: true } } },
      orderBy: { bizDate: 'asc' },
    }),
  ]);

  if (!customer) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

  const periodSales = orders
    .filter((o) => o.orderType === 'SALE')
    .reduce((acc, o) => acc + Number(o.receivableAmount), 0);
  const periodReturns = orders
    .filter((o) => o.orderType === 'RETURN')
    .reduce((acc, o) => acc + Number(o.receivableAmount), 0);
  const periodReceived = receipts.reduce((acc, r) => acc + Number(r.amount), 0);

  return NextResponse.json(
    serializeForRole(
      {
        shop: {
          shopName: settings?.shopName || '嘉恒进销存',
          shopAddress: settings?.shopAddress || '',
          shopPhone: settings?.shopPhone || '',
          shopStampUrl: settings?.shopStampUrl || null,
        },
        customer,
        range: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
        summary: {
          periodSales,
          periodReturns,
          periodReceived,
          currentDebtBalance: customer.debtBalance,
        },
        orders,
        receipts,
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}
