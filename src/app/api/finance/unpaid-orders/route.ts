import { NextRequest, NextResponse } from 'next/server';
import { OrderStatus, OrderType, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { round2 } from '@/lib/money';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';

function filterSortLimitUnpaid<T extends { unpaidAmount: number; orderDate: Date }>(rows: T[], limit = 200): T[] {
  return rows.filter((row) => row.unpaidAmount > 0.005)
    .sort((a, b) => a.orderDate.getTime() - b.orderDate.getTime())
    .slice(0, limit);
}

function parseUnpaidOrderKind(value: string | null): 'PAYMENT' | 'RECEIPT' | null {
  return value === 'PAYMENT' || value === 'RECEIPT' ? value : null;
}

function unpaidOrderPermission(kind: 'PAYMENT' | 'RECEIPT'): 'finance.pay' | 'finance.collect' {
  return kind === 'PAYMENT' ? 'finance.pay' : 'finance.collect';
}

/**
 * GET /api/finance/unpaid-orders
 * 用于收款单/付款单「选择欠款单据」弹窗
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const sp = req.nextUrl.searchParams;
  const kind = parseUnpaidOrderKind(sp.get('kind'));
  if (!kind) return NextResponse.json({ error: '单据类型无效' }, { status: 400 });
  const permissionError = requirePermission(auth.user, unpaidOrderPermission(kind));
  if (permissionError) return permissionError;
  // v2.1.91：待核销单据就是「应收 − 已收」，没有 `sensitive.unpaidAmount` 的人不能借此看欠款明细
  const unpaidPermissionError = requirePermission(auth.user, 'sensitive.unpaidAmount');
  if (unpaidPermissionError) return unpaidPermissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const partyId = sp.get('partyId') || '';
  const orderNo = (sp.get('orderNo') || '').trim();
  const salespersonName = (sp.get('salespersonName') || '').trim();
  const dateFrom = (sp.get('dateFrom') || '').trim();
  const dateTo = (sp.get('dateTo') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['dateFrom', 'dateTo'])) return NextResponse.json({ error: '日期无效' }, { status: 400 });
  const remark = (sp.get('remark') || '').trim();
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');
  const excludeFlowId = sp.get('excludeFlowId') || '';

  if (!partyId) {
    return NextResponse.json({ items: [] });
  }

  // 修改已有收付款单时，需要把本单原本核销掉的金额临时加回未收/未付余额中，便于重新分配
  const existingAllocMap = new Map<string, number>();
  if (excludeFlowId) {
    const allocs = await prisma.paymentAllocation.findMany({
      where: {
        fundFlowId: excludeFlowId,
        // v2.1.91：只把「未作废、且往来方与本次查询一致」的本单核销额加回余额；
        // 已作废单的核销本就不该再抬高未结余额，串到其他往来方的单也不能借此虚高。
        fundFlow: {
          status: { not: OrderStatus.VOIDED },
          ...(kind === 'RECEIPT' ? { customerId: partyId } : { supplierId: partyId }),
        },
      },
    });
    for (const a of allocs) {
      const oid = kind === 'RECEIPT' ? a.salesOrderId : a.purchaseOrderId;
      if (oid) {
        existingAllocMap.set(oid, round2((existingAllocMap.get(oid) || 0) + Number(a.amount)));
      }
    }
  }

  if (kind === 'RECEIPT') {
    const where: Prisma.SalesOrderWhereInput = {
      customerId: partyId,
      orderType: OrderType.SALE,
      status: OrderStatus.COMPLETED,
      ledgerApplied: true,
      ...(orderNo ? { orderNo: { contains: orderNo, mode: 'insensitive' } } : {}),
      ...(salespersonName ? { salespersonName } : {}),
      ...(remark && canViewRemark ? { remark: { contains: remark, mode: 'insensitive' } } : {}),
      ...(dateFrom || dateTo
        ? {
            orderDate: {
              ...(dateFrom ? { gte: new Date(`${dateFrom}T00:00:00+08:00`) } : {}),
              ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999+08:00`) } : {}),
            },
          }
        : {}),
    };

    const orders = await prisma.salesOrder.findMany({
      where,
      orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
    });

    const mapped = orders.map((o) => {
        const back = existingAllocMap.get(o.id) || 0;
        const totalAmount = round2(Number(o.receivableAmount));
        const paidAmount = round2(Math.max(0, Number(o.receivedAmount) - back));
        const unpaidAmount = round2(Math.min(totalAmount, Math.max(0, Number(o.unpaidAmount) + back)));
        return {
          id: o.id,
          orderNo: o.orderNo,
          orderDate: o.orderDate,
          salespersonName: o.salespersonName || o.creatorName,
          totalAmount,
          paidAmount,
          unpaidAmount,
          remark: o.remark || '',
        };
      });
    const total = mapped.filter((row) => row.unpaidAmount > 0.005).length;
    const items = filterSortLimitUnpaid(mapped);

    return NextResponse.json(serializeForRole({ items, total, truncated: total > items.length }, auth.user.role, auth.user.permissions));
  } else {
    const where: Prisma.PurchaseOrderWhereInput = {
      supplierId: partyId,
      status: OrderStatus.COMPLETED,
      ...(orderNo ? { orderNo: { contains: orderNo, mode: 'insensitive' } } : {}),
      ...(salespersonName ? { creatorName: salespersonName } : {}),
      ...(remark && canViewRemark ? { remark: { contains: remark, mode: 'insensitive' } } : {}),
      ...(dateFrom || dateTo
        ? {
            orderDate: {
              ...(dateFrom ? { gte: new Date(`${dateFrom}T00:00:00+08:00`) } : {}),
              ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999+08:00`) } : {}),
            },
          }
        : {}),
    };

    const orders = await prisma.purchaseOrder.findMany({
      where,
      orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
    });

    const mapped = orders.map((o) => {
        const back = existingAllocMap.get(o.id) || 0;
        const totalAmount = round2(Number(o.payableAmount));
        const paidAmount = round2(Math.max(0, Number(o.paidAmount) - back));
        const unpaidAmount = round2(Math.min(totalAmount, Math.max(0, Number(o.unpaidAmount) + back)));
        return {
          id: o.id,
          orderNo: o.orderNo,
          orderDate: o.orderDate,
          salespersonName: o.creatorName,
          totalAmount,
          paidAmount,
          unpaidAmount,
          remark: o.remark || '',
        };
      });
    const total = mapped.filter((row) => row.unpaidAmount > 0.005).length;
    const items = filterSortLimitUnpaid(mapped);

    return NextResponse.json(serializeForRole({ items, total, truncated: total > items.length }, auth.user.role, auth.user.permissions));
  }
}

Object.assign(GET, { filterSortLimitUnpaid, parseUnpaidOrderKind, unpaidOrderPermission });
