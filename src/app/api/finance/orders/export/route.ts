import { NextRequest, NextResponse } from 'next/server';
import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';
import ExcelJS from 'exceljs';
import { FundFlowType, OrderStatus, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { round2 } from '@/lib/money';
import { formatBusinessDate } from '@/lib/business-date';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { sanitizeSpreadsheetRow } from '@/lib/spreadsheet-text';
import { noStoreJson, withNoStore } from '@/lib/api-cache';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  // v2.1.94：收付款导出的错误分支同样带账套信息，统一 no-store（旧代码只给成功的大文件写头）
  if (auth.error) return withNoStore(auth.error);
  const permissionError = requirePermission(auth.user, 'finance.export');
  if (permissionError) return withNoStore(permissionError);
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const kind = sp.get('kind') === 'PAYMENT' ? 'PAYMENT' : 'RECEIPT';
  const dateFrom = (sp.get('dateFrom') || '').trim();
  const dateTo = (sp.get('dateTo') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['dateFrom', 'dateTo'])) return noStoreJson({ error: '日期无效' }, { status: 400 });
  const q = (sp.get('q') || '').trim();
  const hideVoided = sp.get('hideVoided') !== 'false';
  const isReceipt = kind === 'RECEIPT';
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');

  const where: Prisma.FundFlowWhereInput = {
    flowType: isReceipt ? FundFlowType.CUSTOMER_RECEIPT : FundFlowType.SUPPLIER_PAYMENT,
    ...(hideVoided ? { status: { not: OrderStatus.VOIDED } } : {}),
    ...(dateFrom || dateTo
      ? {
          bizDate: {
            ...(dateFrom ? { gte: new Date(`${dateFrom}T00:00:00+08:00`) } : {}),
            ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999+08:00`) } : {}),
          },
        }
      : {}),
    ...(q
      ? {
          OR: [
            { flowNo: { contains: q, mode: 'insensitive' } },
            ...(canViewRemark ? [{ remark: { contains: q, mode: 'insensitive' as const } }] : []),
            ...(isReceipt
              ? [{ customer: { name: { contains: q, mode: 'insensitive' as const } } }]
              : [{ supplier: { name: { contains: q, mode: 'insensitive' as const } } }]),
          ],
        }
      : {}),
  };

  const MAX_FINANCE_ORDER_EXPORT_ROWS = 30_000;
  const totalCount = await prisma.fundFlow.count({ where });
  if (totalCount > MAX_FINANCE_ORDER_EXPORT_ROWS) {
    return noStoreJson(
      { error: `导出记录过多（共 ${totalCount} 条，单次上限 ${MAX_FINANCE_ORDER_EXPORT_ROWS} 条），请缩小筛选范围后重试` },
      { status: 400 },
    );
  }

  const rows = await prisma.fundFlow.findMany({
    where,
    take: MAX_FINANCE_ORDER_EXPORT_ROWS + 1,
    include: {
      account: { select: { name: true } },
      customer: { select: { name: true } },
      supplier: { select: { name: true } },
      allocations: {
        include: {
          salesOrder: { select: { orderNo: true } },
          purchaseOrder: { select: { orderNo: true } },
        },
      },
    },
    orderBy: [{ bizDate: 'desc' }, { createdAt: 'desc' }],
  });
  if (rows.length > MAX_FINANCE_ORDER_EXPORT_ROWS) {
    return noStoreJson(
      { error: `导出记录过多（超过单次上限 ${MAX_FINANCE_ORDER_EXPORT_ROWS} 条），请缩小筛选范围后重试` },
      { status: 400 },
    );
  }

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(isReceipt ? '收款单列表' : '付款单列表');

  ws.columns = [
    { header: '序号', key: 'idx', width: 8 },
    { header: '业务日期', key: 'bizDate', width: 14 },
    { header: '单据编号', key: 'flowNo', width: 20 },
    { header: '关联单据', key: 'refOrders', width: 28 },
    { header: '类型', key: 'mode', width: 12 },
    { header: isReceipt ? '客户' : '供应商', key: 'party', width: 22 },
    { header: isReceipt ? '收款金额' : '付款金额', key: 'amount', width: 14 },
    { header: '结算账户', key: 'account', width: 18 },
    { header: '优惠金额', key: 'discount', width: 12 },
    { header: '预存款抵扣', key: 'prepay', width: 12 },
    { header: '业务员', key: 'salesperson', width: 12 },
    { header: '状态', key: 'status', width: 10 },
    { header: '备注', key: 'remark', width: 26 },
  ];

  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F5F9' } };

  let totalAmount = 0;
  let totalDiscount = 0;
  let totalPrepay = 0;

  rows.forEach((r, idx) => {
    const refOrders = r.allocations
      .map((a) => (isReceipt ? a.salesOrder?.orderNo : a.purchaseOrder?.orderNo))
      .filter(Boolean)
      .join(', ');
    const splits = Array.isArray(r.accountSplits)
      ? (r.accountSplits as Array<{ accountName?: string; amount: number }>)
          .filter((s) => Number(s.amount) > 0)
          .map((s) => s.accountName || r.account.name)
          .join(' / ')
      : r.account.name;
    const amt = round2(Number(r.amount));
    const disc = round2(Number(r.discountAmount || 0));
    const prep = round2(Number(r.prepayDeduct || 0));
    if (r.status !== OrderStatus.VOIDED) {
      totalAmount = round2(totalAmount + amt);
      totalDiscount = round2(totalDiscount + disc);
      totalPrepay = round2(totalPrepay + prep);
    }

    ws.addRow(sanitizeSpreadsheetRow({
      idx: idx + 1,
      bizDate: formatBusinessDate(r.bizDate),
      flowNo: r.flowNo,
      refOrders,
      mode: r.receiptMode === 'BY_ORDER' ? (isReceipt ? '按单收款' : '按单付款') : isReceipt ? '直接收款' : '直接付款',
      party: isReceipt ? r.customer?.name || '' : r.supplier?.name || '',
      amount: amt,
      account: splits || r.account.name,
      discount: disc,
      prepay: prep,
      salesperson: r.salespersonName || r.operatorName,
      status: r.status === OrderStatus.VOIDED ? '已作废' : '正常',
      remark: canViewRemark ? r.remark || '' : '',
    }));
  });

  const sumRow = ws.addRow({
    idx: '合计',
    amount: totalAmount,
    discount: totalDiscount,
    prepay: totalPrepay,
  });
  sumRow.font = { bold: true };

  const buf = await wb.xlsx.writeBuffer();
  const filename = encodeURIComponent(`${isReceipt ? '收款单列表' : '付款单列表'}_${formatBusinessDate(new Date())}.xlsx`);
  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'DATA_EXPORT',
    entityType: isReceipt ? 'RECEIPT' : 'PAYMENT',
    ipAddress: getClientIp(req),
    summary: `导出${isReceipt ? '收款单' : '付款单'}列表，共 ${rows.length} 条记录`,
  });

  return new NextResponse(Buffer.from(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
