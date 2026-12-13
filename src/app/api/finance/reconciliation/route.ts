import { NextRequest, NextResponse } from 'next/server';
import { FundFlowType, OrderStatus, OrderType } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '@/lib/security';
import { round2 } from '@/lib/money';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { businessDateSchema } from '@/lib/input-bounds';

function defaultMonthRange(): { from: string; to: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const lastDay = new Date(y, m, 0).getDate();
  const mm = String(m).padStart(2, '0');
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(lastDay).padStart(2, '0')}` };
}

export interface ReconDetailItemLine {
  productName: string;
  spec: string;
  unit: string;
  qty: number;
  unitPrice: number;
  amount: number;
}

export interface ReconLedgerEntry {
  id: string;
  seq: number;
  bizDate: string;
  docNo: string;
  docType: string;
  items: ReconDetailItemLine[];
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
  cumulativeDebt: number;
  remark: string;
}

/**
 * GET /api/finance/reconciliation
 * - 无 partyId：返回客户/供应商对账汇总（对标图 51：序号、客户名称、客户分类、期初欠款、本期欠款、累计欠款）
 * - 有 partyId：返回单个客户/供应商对账单（对标图 52：期初/本期/累计欠款 + 流水对账明细含商品行 + 欠款单据列表）
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'finance.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const kind = sp.get('kind') === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER';
  const sensitivePermissionError = requirePermission(auth.user, kind === 'SUPPLIER' ? 'sensitive.supplierDebt' : 'sensitive.customerDebt');
  if (sensitivePermissionError) return sensitivePermissionError;
  const partyId = sp.get('partyId') || '';
  const canSearchPartyPhone = hasPermission(auth.user, 'sensitive.customerPhone');
  const def = defaultMonthRange();
  const dateFrom = sp.get('dateFrom') || def.from;
  const dateTo = sp.get('dateTo') || def.to;
  if (!businessDateSchema.safeParse(dateFrom).success || !businessDateSchema.safeParse(dateTo).success) return NextResponse.json({ error: '日期无效' }, { status: 400 });
  const q = (sp.get('q') || '').trim().toLowerCase();
  const category = (sp.get('category') || '').trim();
  const hideZero = sp.get('hideZero') !== 'false';
  const sortBy = sp.get('sortBy') || 'cumulativeDebt';
  const sortDir: 'asc' | 'desc' = sp.get('sortDir') === 'asc' ? 'asc' : 'desc';
  const page = Math.max(1, Number(sp.get('page') || 1));
  const exportAll = sp.get('exportAll') === '1';
  const pageSize = Math.min(200, Math.max(1, Number(sp.get('pageSize') || 20)));

  const startDt = new Date(`${dateFrom}T00:00:00+08:00`);
  const endDt = new Date(`${dateTo}T23:59:59.999+08:00`);

  if (kind === 'CUSTOMER') {
    if (!partyId) {
      const customers = await prisma.customer.findMany({
        where: { isActive: true },
        orderBy: [{ debtBalance: 'desc' }, { createdAt: 'asc' }],
      });

      const categories = Array.from(new Set(customers.map((c) => c.category || '未分类'))).sort();

      const filteredCustomers = customers.filter((c) => {
        if (category && category !== '全部' && (c.category || '未分类') !== category) return false;
        if (q) {
          const hay = `${c.name} ${c.pinyin || ''} ${canSearchPartyPhone ? c.phone || '' : ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const ids = filteredCustomers.map((c) => c.id);

      const [periodSales, afterSales, periodFlows, afterFlows] = ids.length
        ? await Promise.all([
            prisma.salesOrder.findMany({
              where: {
                customerId: { in: ids },
                status: OrderStatus.COMPLETED,
                orderType: { in: [OrderType.SALE, OrderType.RETURN] },
                orderDate: { gte: startDt, lte: endDt },
              },
              select: { customerId: true, orderType: true, receivableAmount: true },
            }),
            prisma.salesOrder.findMany({
              where: {
                customerId: { in: ids },
                status: OrderStatus.COMPLETED,
                orderType: { in: [OrderType.SALE, OrderType.RETURN] },
                orderDate: { gt: endDt },
              },
              select: { customerId: true, orderType: true, receivableAmount: true },
            }),
            prisma.fundFlow.findMany({
              where: {
                customerId: { in: ids },
                status: { not: OrderStatus.VOIDED },
                flowType: { in: [FundFlowType.SALE_RECEIPT, FundFlowType.CUSTOMER_RECEIPT, FundFlowType.SALE_REFUND] },
                bizDate: { gte: startDt, lte: endDt },
              },
              select: { customerId: true, flowType: true, amount: true, discountAmount: true, prepayDeduct: true },
            }),
            prisma.fundFlow.findMany({
              where: {
                customerId: { in: ids },
                status: { not: OrderStatus.VOIDED },
                flowType: { in: [FundFlowType.SALE_RECEIPT, FundFlowType.CUSTOMER_RECEIPT, FundFlowType.SALE_REFUND] },
                bizDate: { gt: endDt },
              },
              select: { customerId: true, flowType: true, amount: true, discountAmount: true, prepayDeduct: true },
            }),
          ])
        : [[], [], [], []];

      const periodMap = new Map<string, number>();
      const afterMap = new Map<string, number>();

      // v1.37：期初欠款单按单据日期计入本期或之后
      const openings = ids.length
        ? await prisma.customerOpeningDebt.findMany({ where: { customerId: { in: ids }, bizDate: { gte: startDt } }, select: { customerId: true, amount: true, bizDate: true } })
        : [];
      for (const o of openings) {
        const target = o.bizDate > endDt ? afterMap : periodMap;
        target.set(o.customerId, round2((target.get(o.customerId) || 0) + Number(o.amount)));
      }

      for (const s of periodSales) {
        const delta = s.orderType === OrderType.RETURN ? -Number(s.receivableAmount) : Number(s.receivableAmount);
        periodMap.set(s.customerId, round2((periodMap.get(s.customerId) || 0) + delta));
      }
      for (const f of periodFlows) {
        if (!f.customerId) continue;
        const settled = Number(f.amount) + Number(f.discountAmount || 0) + Number(f.prepayDeduct || 0);
        const delta = f.flowType === FundFlowType.SALE_REFUND ? settled : -settled;
        periodMap.set(f.customerId, round2((periodMap.get(f.customerId) || 0) + delta));
      }

      for (const s of afterSales) {
        const delta = s.orderType === OrderType.RETURN ? -Number(s.receivableAmount) : Number(s.receivableAmount);
        afterMap.set(s.customerId, round2((afterMap.get(s.customerId) || 0) + delta));
      }
      for (const f of afterFlows) {
        if (!f.customerId) continue;
        const settled = Number(f.amount) + Number(f.discountAmount || 0) + Number(f.prepayDeduct || 0);
        const delta = f.flowType === FundFlowType.SALE_REFUND ? settled : -settled;
        afterMap.set(f.customerId, round2((afterMap.get(f.customerId) || 0) + delta));
      }

      let rows = filteredCustomers.map((c) => {
        const currentDebt = round2(Number(c.debtBalance));
        const afterDelta = round2(afterMap.get(c.id) || 0);
        const cumulativeDebt = round2(currentDebt - afterDelta);
        const periodDebt = round2(periodMap.get(c.id) || 0);
        const openingDebt = round2(cumulativeDebt - periodDebt);
        return {
          id: c.id,
          name: c.name,
          category: c.category || '未分类',
          contact: c.contact || '',
          phone: c.phone || '',
          openingDebt,
          periodDebt,
          cumulativeDebt,
        };
      });

      if (hideZero) {
        rows = rows.filter(
          (r) => Math.abs(r.cumulativeDebt) > 0.005 || Math.abs(r.periodDebt) > 0.005 || Math.abs(r.openingDebt) > 0.005
        );
      }

      rows.sort((a, b) => {
        const mul = sortDir === 'asc' ? 1 : -1;
        if (sortBy === 'periodDebt') return (a.periodDebt - b.periodDebt) * mul;
        if (sortBy === 'openingDebt') return (a.openingDebt - b.openingDebt) * mul;
        return (a.cumulativeDebt - b.cumulativeDebt) * mul;
      });

      const summary = rows.reduce(
        (acc, r) => ({
          openingDebt: round2(acc.openingDebt + r.openingDebt),
          periodDebt: round2(acc.periodDebt + r.periodDebt),
          cumulativeDebt: round2(acc.cumulativeDebt + r.cumulativeDebt),
        }),
        { openingDebt: 0, periodDebt: 0, cumulativeDebt: 0 }
      );

      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const paged = exportAll ? rows : rows.slice((page - 1) * pageSize, page * pageSize);

      return NextResponse.json(
        serializeForRole(
          {
            items: paged,
            total,
            page,
            pageSize,
            totalPages,
            summary,
            categories,
            dateFrom,
            dateTo,
          },
          auth.user.role,
          auth.user.permissions
        )
      );
    }

    // 单个客户对账单详情（对标图 52）
    const customer = await prisma.customer.findUnique({ where: { id: partyId } });
    if (!customer) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

    const [periodOrders, afterOrders, periodFlows, afterFlows, unpaidOrders] = await Promise.all([
      prisma.salesOrder.findMany({
        where: {
          customerId: partyId,
          status: OrderStatus.COMPLETED,
          orderType: { in: [OrderType.SALE, OrderType.RETURN] },
          orderDate: { gte: startDt, lte: endDt },
        },
        include: {
          items: { orderBy: { lineNo: 'asc' } },
          fundFlows: {
            where: {
              status: { not: OrderStatus.VOIDED },
              flowType: { in: [FundFlowType.SALE_RECEIPT, FundFlowType.SALE_REFUND] },
            },
          },
        },
        orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.salesOrder.findMany({
        where: {
          customerId: partyId,
          status: OrderStatus.COMPLETED,
          orderType: { in: [OrderType.SALE, OrderType.RETURN] },
          orderDate: { gt: endDt },
        },
        select: { orderType: true, receivableAmount: true },
      }),
      prisma.fundFlow.findMany({
        where: {
          customerId: partyId,
          status: { not: OrderStatus.VOIDED },
          flowType: FundFlowType.CUSTOMER_RECEIPT,
          bizDate: { gte: startDt, lte: endDt },
        },
        include: { account: { select: { name: true } } },
        orderBy: [{ bizDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.fundFlow.findMany({
        where: {
          customerId: partyId,
          status: { not: OrderStatus.VOIDED },
          flowType: { in: [FundFlowType.SALE_RECEIPT, FundFlowType.CUSTOMER_RECEIPT, FundFlowType.SALE_REFUND] },
          bizDate: { gt: endDt },
        },
        select: { flowType: true, amount: true, discountAmount: true, prepayDeduct: true },
      }),
      prisma.salesOrder.findMany({
        where: {
          customerId: partyId,
          status: OrderStatus.COMPLETED,
          orderType: OrderType.SALE,
          unpaidAmount: { gt: 0 },
        },
        orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }],
      }),
    ]);

    const opening = await prisma.customerOpeningDebt.findUnique({ where: { customerId: partyId } });
    let afterDelta = 0;
    if (opening && opening.bizDate > endDt) afterDelta = round2(afterDelta + Number(opening.amount));
    for (const s of afterOrders) {
      afterDelta = round2(afterDelta + (s.orderType === OrderType.RETURN ? -Number(s.receivableAmount) : Number(s.receivableAmount)));
    }
    for (const f of afterFlows) {
      const settled = Number(f.amount) + Number(f.discountAmount || 0) + Number(f.prepayDeduct || 0);
      afterDelta = round2(afterDelta + (f.flowType === FundFlowType.SALE_REFUND ? settled : -settled));
    }

    const cumulativeDebt = round2(Number(customer.debtBalance) - afterDelta);

    // 合并按时间排序
    const rawEntries: Array<Omit<ReconLedgerEntry, 'seq' | 'cumulativeDebt'> & { sortKey: string }> = [];

    for (const o of periodOrders) {
      const isReturn = o.orderType === OrderType.RETURN;
      const orderImmediatePaid = round2(
        o.fundFlows.reduce((s, fl) => s + Number(fl.amount), 0)
      );
      const goodsTotal = round2(Number(o.goodsAmount));
      const discountedAmt = round2(Number(o.discountedAmount));
      const discountAmt = round2(Math.max(0, goodsTotal - discountedAmt));
      const freightAmt = round2(Number(o.freightAmount));
      const receivable = isReturn ? -round2(Number(o.receivableAmount)) : round2(Number(o.receivableAmount));
      const received = isReturn ? -orderImmediatePaid : orderImmediatePaid;
      const debtDelta = round2(receivable - received);

      rawEntries.push({
        id: o.id,
        sortKey: `${o.orderDate.toISOString()}_${o.createdAt.toISOString()}`,
        bizDate: o.orderDate.toISOString().slice(0, 10),
        docNo: o.orderNo,
        docType: isReturn ? '销售退货单' : '销售单',
        items: o.items.map((it) => ({
          productName: it.productName,
          spec: it.spec || '',
          unit: it.unit,
          qty: Number(it.qty),
          unitPrice: round2(Number(it.unitPrice)),
          amount: round2(Number(it.amount)),
        })),
        freightAmount: freightAmt,
        discountAmount: discountAmt,
        receivableAmount: receivable,
        receivedAmount: received,
        debtDelta,
        remark: o.remark || '',
      });
    }

    for (const f of periodFlows) {
      const disc = round2(Number(f.discountAmount || 0));
      const recv = round2(Number(f.amount));
      const prep = round2(Number(f.prepayDeduct || 0));
      const debtDelta = -round2(recv + disc + prep);
      rawEntries.push({
        id: f.id,
        sortKey: `${f.bizDate.toISOString()}_${f.createdAt.toISOString()}`,
        bizDate: f.bizDate.toISOString().slice(0, 10),
        docNo: f.flowNo,
        docType: '收款单',
        items: [],
        freightAmount: 0,
        discountAmount: disc,
        receivableAmount: 0,
        receivedAmount: recv,
        debtDelta,
        remark: f.remark || `结算账户：${f.account.name}`,
      });
    }

    if (opening && opening.bizDate >= startDt && opening.bizDate <= endDt) {
      const amt = round2(Number(opening.amount));
      rawEntries.push({
        id: opening.id,
        sortKey: `${opening.bizDate.toISOString()}_${opening.createdAt.toISOString()}`,
        bizDate: opening.bizDate.toISOString().slice(0, 10),
        docNo: opening.docNo,
        docType: '期初欠款单',
        items: [],
        freightAmount: 0,
        discountAmount: 0,
        receivableAmount: amt,
        receivedAmount: 0,
        debtDelta: amt,
        remark: opening.remark || '',
      });
    }

    rawEntries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

    const periodDebt = round2(rawEntries.reduce((s, r) => s + r.debtDelta, 0));
    const openingDebt = round2(cumulativeDebt - periodDebt);

    let running = openingDebt;
    const entries: ReconLedgerEntry[] = rawEntries.map((r, idx) => {
      running = round2(running + r.debtDelta);
      return {
        id: r.id,
        seq: idx + 1,
        bizDate: r.bizDate,
        docNo: r.docNo,
        docType: r.docType,
        items: r.items,
        freightAmount: r.freightAmount,
        discountAmount: r.discountAmount,
        receivableAmount: r.receivableAmount,
        receivedAmount: r.receivedAmount,
        debtDelta: r.debtDelta,
        cumulativeDebt: running,
        remark: r.remark,
      };
    });

    const totals = entries.reduce(
      (acc, e) => ({
        qty: round2(acc.qty + e.items.reduce((s, it) => s + it.qty, 0)),
        goodsAmount: round2(acc.goodsAmount + e.items.reduce((s, it) => s + it.amount, 0)),
        freightAmount: round2(acc.freightAmount + e.freightAmount),
        discountAmount: round2(acc.discountAmount + e.discountAmount),
        receivableAmount: round2(acc.receivableAmount + e.receivableAmount),
        receivedAmount: round2(acc.receivedAmount + e.receivedAmount),
        debtDelta: round2(acc.debtDelta + e.debtDelta),
      }),
      { qty: 0, goodsAmount: 0, freightAmount: 0, discountAmount: 0, receivableAmount: 0, receivedAmount: 0, debtDelta: 0 }
    );

    return NextResponse.json(
      serializeForRole(
        {
          party: {
            id: customer.id,
            name: customer.name,
            category: customer.category || '未分类',
            phone: customer.phone || '',
            openingDebt,
            periodDebt,
            cumulativeDebt,
          },
          dateFrom,
          dateTo,
          entries,
          totals,
          unpaidOrders: unpaidOrders.map((u) => ({
            id: u.id,
            orderNo: u.orderNo,
            orderDate: u.orderDate.toISOString().slice(0, 10),
            receivableAmount: round2(Number(u.receivableAmount)),
            receivedAmount: round2(Number(u.receivedAmount)),
            unpaidAmount: round2(Number(u.unpaidAmount)),
            remark: u.remark || '',
          })),
        },
        auth.user.role,
        auth.user.permissions
      )
    );
  } else {
    // 供应商对账（完全对称）
    if (!partyId) {
      const suppliers = await prisma.supplier.findMany({
        where: { isActive: true },
        orderBy: [{ payableBalance: 'desc' }, { createdAt: 'asc' }],
      });

      const categories = Array.from(new Set(suppliers.map((s) => s.category || '未分类'))).sort();

      const filteredSuppliers = suppliers.filter((s) => {
        if (category && category !== '全部' && (s.category || '未分类') !== category) return false;
        if (q) {
          const hay = `${s.name} ${s.pinyin || ''} ${canSearchPartyPhone ? s.phone || '' : ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const ids = filteredSuppliers.map((s) => s.id);
      const [periodPurchases, afterPurchases, periodFlows, afterFlows] = ids.length
        ? await Promise.all([
            prisma.purchaseOrder.findMany({
              where: { supplierId: { in: ids }, status: OrderStatus.COMPLETED, orderDate: { gte: startDt, lte: endDt } },
              select: { supplierId: true, payableAmount: true },
            }),
            prisma.purchaseOrder.findMany({
              where: { supplierId: { in: ids }, status: OrderStatus.COMPLETED, orderDate: { gt: endDt } },
              select: { supplierId: true, payableAmount: true },
            }),
            prisma.fundFlow.findMany({
              where: {
                supplierId: { in: ids },
                status: { not: OrderStatus.VOIDED },
                flowType: { in: [FundFlowType.PURCHASE_PAYMENT, FundFlowType.SUPPLIER_PAYMENT] },
                bizDate: { gte: startDt, lte: endDt },
              },
              select: { supplierId: true, amount: true, discountAmount: true, prepayDeduct: true },
            }),
            prisma.fundFlow.findMany({
              where: {
                supplierId: { in: ids },
                status: { not: OrderStatus.VOIDED },
                flowType: { in: [FundFlowType.PURCHASE_PAYMENT, FundFlowType.SUPPLIER_PAYMENT] },
                bizDate: { gt: endDt },
              },
              select: { supplierId: true, amount: true, discountAmount: true, prepayDeduct: true },
            }),
          ])
        : [[], [], [], []];

      const periodMap = new Map<string, number>();
      const afterMap = new Map<string, number>();

      for (const p of periodPurchases) {
        periodMap.set(p.supplierId, round2((periodMap.get(p.supplierId) || 0) + Number(p.payableAmount)));
      }
      for (const f of periodFlows) {
        if (!f.supplierId) continue;
        const settled = Number(f.amount) + Number(f.discountAmount || 0) + Number(f.prepayDeduct || 0);
        periodMap.set(f.supplierId, round2((periodMap.get(f.supplierId) || 0) - settled));
      }
      for (const p of afterPurchases) {
        afterMap.set(p.supplierId, round2((afterMap.get(p.supplierId) || 0) + Number(p.payableAmount)));
      }
      for (const f of afterFlows) {
        if (!f.supplierId) continue;
        const settled = Number(f.amount) + Number(f.discountAmount || 0) + Number(f.prepayDeduct || 0);
        afterMap.set(f.supplierId, round2((afterMap.get(f.supplierId) || 0) - settled));
      }

      let rows = filteredSuppliers.map((s) => {
        const currentDebt = round2(Number(s.payableBalance));
        const afterDelta = round2(afterMap.get(s.id) || 0);
        const cumulativeDebt = round2(currentDebt - afterDelta);
        const periodDebt = round2(periodMap.get(s.id) || 0);
        const openingDebt = round2(cumulativeDebt - periodDebt);
        return {
          id: s.id,
          name: s.name,
          category: s.category || '未分类',
          contact: s.contact || '',
          phone: s.phone || '',
          openingDebt,
          periodDebt,
          cumulativeDebt,
        };
      });

      if (hideZero) {
        rows = rows.filter(
          (r) => Math.abs(r.cumulativeDebt) > 0.005 || Math.abs(r.periodDebt) > 0.005 || Math.abs(r.openingDebt) > 0.005
        );
      }

      rows.sort((a, b) => {
        const mul = sortDir === 'asc' ? 1 : -1;
        if (sortBy === 'periodDebt') return (a.periodDebt - b.periodDebt) * mul;
        if (sortBy === 'openingDebt') return (a.openingDebt - b.openingDebt) * mul;
        return (a.cumulativeDebt - b.cumulativeDebt) * mul;
      });

      const summary = rows.reduce(
        (acc, r) => ({
          openingDebt: round2(acc.openingDebt + r.openingDebt),
          periodDebt: round2(acc.periodDebt + r.periodDebt),
          cumulativeDebt: round2(acc.cumulativeDebt + r.cumulativeDebt),
        }),
        { openingDebt: 0, periodDebt: 0, cumulativeDebt: 0 }
      );

      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const paged = exportAll ? rows : rows.slice((page - 1) * pageSize, page * pageSize);

      return NextResponse.json(
        serializeForRole({ items: paged, total, page, pageSize, totalPages, summary, categories, dateFrom, dateTo }, auth.user.role, auth.user.permissions)
      );
    }

    const supplier = await prisma.supplier.findUnique({ where: { id: partyId } });
    if (!supplier) return NextResponse.json({ error: '供应商不存在' }, { status: 404 });

    const [periodOrders, afterOrders, periodFlows, afterFlows, unpaidOrders] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where: { supplierId: partyId, status: OrderStatus.COMPLETED, orderDate: { gte: startDt, lte: endDt } },
        include: {
          items: { orderBy: { lineNo: 'asc' } },
          fundFlows: { where: { status: { not: OrderStatus.VOIDED }, flowType: FundFlowType.PURCHASE_PAYMENT } },
        },
        orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.purchaseOrder.findMany({
        where: { supplierId: partyId, status: OrderStatus.COMPLETED, orderDate: { gt: endDt } },
        select: { payableAmount: true },
      }),
      prisma.fundFlow.findMany({
        where: {
          supplierId: partyId,
          status: { not: OrderStatus.VOIDED },
          flowType: FundFlowType.SUPPLIER_PAYMENT,
          bizDate: { gte: startDt, lte: endDt },
        },
        include: { account: { select: { name: true } } },
        orderBy: [{ bizDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.fundFlow.findMany({
        where: {
          supplierId: partyId,
          status: { not: OrderStatus.VOIDED },
          flowType: { in: [FundFlowType.PURCHASE_PAYMENT, FundFlowType.SUPPLIER_PAYMENT] },
          bizDate: { gt: endDt },
        },
        select: { amount: true, discountAmount: true, prepayDeduct: true },
      }),
      prisma.purchaseOrder.findMany({
        where: { supplierId: partyId, status: OrderStatus.COMPLETED, unpaidAmount: { gt: 0 } },
        orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }],
      }),
    ]);

    let afterDelta = 0;
    for (const p of afterOrders) afterDelta = round2(afterDelta + Number(p.payableAmount));
    for (const f of afterFlows) {
      afterDelta = round2(afterDelta - (Number(f.amount) + Number(f.discountAmount || 0) + Number(f.prepayDeduct || 0)));
    }
    const cumulativeDebt = round2(Number(supplier.payableBalance) - afterDelta);

    const rawEntries: Array<Omit<ReconLedgerEntry, 'seq' | 'cumulativeDebt'> & { sortKey: string }> = [];
    for (const o of periodOrders) {
      const immediatePaid = round2(o.fundFlows.reduce((s, fl) => s + Number(fl.amount), 0));
      const payable = round2(Number(o.payableAmount));
      rawEntries.push({
        id: o.id,
        sortKey: `${o.orderDate.toISOString()}_${o.createdAt.toISOString()}`,
        bizDate: o.orderDate.toISOString().slice(0, 10),
        docNo: o.orderNo,
        docType: '进货入库单',
        items: o.items.map((it) => ({
          productName: it.productName,
          spec: it.spec || '',
          unit: it.unit,
          qty: Number(it.qty),
          unitPrice: round2(Number(it.unitPrice)),
          amount: round2(Number(it.amount)),
        })),
        freightAmount: 0,
        discountAmount: 0,
        receivableAmount: payable,
        receivedAmount: immediatePaid,
        debtDelta: round2(payable - immediatePaid),
        remark: o.remark || '',
      });
    }
    for (const f of periodFlows) {
      const disc = round2(Number(f.discountAmount || 0));
      const paid = round2(Number(f.amount));
      const prep = round2(Number(f.prepayDeduct || 0));
      rawEntries.push({
        id: f.id,
        sortKey: `${f.bizDate.toISOString()}_${f.createdAt.toISOString()}`,
        bizDate: f.bizDate.toISOString().slice(0, 10),
        docNo: f.flowNo,
        docType: '付款单',
        items: [],
        freightAmount: 0,
        discountAmount: disc,
        receivableAmount: 0,
        receivedAmount: paid,
        debtDelta: -round2(paid + disc + prep),
        remark: f.remark || `结算账户：${f.account.name}`,
      });
    }
    rawEntries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

    const periodDebt = round2(rawEntries.reduce((s, r) => s + r.debtDelta, 0));
    const openingDebt = round2(cumulativeDebt - periodDebt);
    let running = openingDebt;
    const entries: ReconLedgerEntry[] = rawEntries.map((r, idx) => {
      running = round2(running + r.debtDelta);
      return { ...r, seq: idx + 1, cumulativeDebt: running };
    });

    const totals = entries.reduce(
      (acc, e) => ({
        qty: round2(acc.qty + e.items.reduce((s, it) => s + it.qty, 0)),
        goodsAmount: round2(acc.goodsAmount + e.items.reduce((s, it) => s + it.amount, 0)),
        freightAmount: round2(acc.freightAmount + e.freightAmount),
        discountAmount: round2(acc.discountAmount + e.discountAmount),
        receivableAmount: round2(acc.receivableAmount + e.receivableAmount),
        receivedAmount: round2(acc.receivedAmount + e.receivedAmount),
        debtDelta: round2(acc.debtDelta + e.debtDelta),
      }),
      { qty: 0, goodsAmount: 0, freightAmount: 0, discountAmount: 0, receivableAmount: 0, receivedAmount: 0, debtDelta: 0 }
    );

    return NextResponse.json(
      serializeForRole(
        {
          party: {
            id: supplier.id,
            name: supplier.name,
            category: supplier.category || '未分类',
            phone: supplier.phone || '',
            openingDebt,
            periodDebt,
            cumulativeDebt,
          },
          dateFrom,
          dateTo,
          entries,
          totals,
          unpaidOrders: unpaidOrders.map((u) => ({
            id: u.id,
            orderNo: u.orderNo,
            orderDate: u.orderDate.toISOString().slice(0, 10),
            receivableAmount: round2(Number(u.payableAmount)),
            receivedAmount: round2(Number(u.paidAmount)),
            unpaidAmount: round2(Number(u.unpaidAmount)),
            remark: u.remark || '',
          })),
        },
        auth.user.role,
        auth.user.permissions,
        PURCHASE_SERIALIZATION_OPTIONS
      )
    );
  }
}
