import { enterTenantSchema } from '@/lib/prisma';
import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import { GET as getReconciliation } from '../route';
import { getClientIp, requireAuth } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { round2 } from '@/lib/money';
import { hasPermission, requirePermission } from '@/lib/permissions';

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  right: { style: 'thin', color: { argb: 'FFD9D9D9' } },
};

/**
 * GET /api/finance/reconciliation/export
 * - 无 partyId：导出汇总表 `客户对账单-YYYY-MM-DD_YYYY-MM-DD.xlsx`（完全对标上传模板）
 * - 有 partyId：导出明细表 `客户对账单-流水明细(客户名)-YYYY-MM-DD_YYYY-MM-DD.xlsx`（17 列 + 纵向合并单元格 + 期初/总计/签字栏）
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'finance.export');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const kind = sp.get('kind') === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER';
  const isCustomer = kind === 'CUSTOMER';
  const canExportUnitPrice = isCustomer || hasPermission(auth.user, 'sensitive.purchasePrice');
  const sensitivePermissionError = requirePermission(auth.user, isCustomer ? 'sensitive.customerDebt' : 'sensitive.supplierDebt');
  if (sensitivePermissionError) return sensitivePermissionError;
  const partyId = sp.get('partyId') || '';
  const showItems = sp.get('showItems') !== 'false';

  // 复用主查询接口获取全量数据（汇总时拉取最多 5000 条）
  const cloneUrl = new URL(req.url);
  cloneUrl.pathname = '/api/finance/reconciliation';
  if (!partyId) {
    cloneUrl.searchParams.set('page', '1');
    cloneUrl.searchParams.set('exportAll', '1');
  }
  const innerReq = new NextRequest(cloneUrl, { headers: req.headers });
  const dataRes = await getReconciliation(innerReq);
  if (!dataRes.ok) return dataRes;
  const data = await dataRes.json();

  const dateFrom: string = data.dateFrom;
  const dateTo: string = data.dateTo;
  const wb = new ExcelJS.Workbook();

  if (!partyId) {
    const ws = wb.addWorksheet(isCustomer ? '客户对账单' : '供应商对账单');
    const headers = [
      '序号',
      isCustomer ? '客户名称' : '供应商名称',
      isCustomer ? '客户分类' : '供应商分类',
      isCustomer ? '期初欠款' : '期初应付',
      isCustomer ? '本期欠款' : '本期应付',
      isCustomer ? '累计欠款' : '累计应付',
    ];
    ws.addRow(headers);
    ws.columns = [
      { width: 8 },
      { width: 28 },
      { width: 14 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
    ];

    const headerRow = ws.getRow(1);
    headerRow.font = { bold: true, size: 11 };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F5F9' } };
    headerRow.eachCell((cell, colNumber) => {
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: 'middle', horizontal: colNumber >= 4 ? 'right' : colNumber === 1 ? 'center' : 'left' };
    });

    const items: Array<{ name: string; category: string; openingDebt: number; periodDebt: number; cumulativeDebt: number }> =
      data.items || [];

    items.forEach((it, idx) => {
      const row = ws.addRow([
        idx + 1,
        it.name,
        it.category || '未分类',
        round2(it.openingDebt),
        round2(it.periodDebt),
        round2(it.cumulativeDebt),
      ]);
      row.eachCell((cell, colNumber) => {
        cell.border = THIN_BORDER;
        if (colNumber === 1) cell.alignment = { horizontal: 'center', vertical: 'middle' };
        else if (colNumber >= 4) {
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
          cell.numFmt = '0.00';
        }
      });
    });

    const sumRow = ws.addRow([
      '合计',
      '',
      '',
      round2(data.summary?.openingDebt ?? 0),
      round2(data.summary?.periodDebt ?? 0),
      round2(data.summary?.cumulativeDebt ?? 0),
    ]);
    sumRow.font = { bold: true };
    sumRow.eachCell((cell, colNumber) => {
      cell.border = THIN_BORDER;
      if (colNumber >= 4) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '0.00';
      }
    });

    const buf = await wb.xlsx.writeBuffer();
    const rawFilename = `${isCustomer ? '客户对账单' : '供应商对账单'}-${dateFrom}_${dateTo}.xlsx`;
    await writeAuditLog({ userId: auth.user.userId, username: auth.user.username, action: 'DATA_EXPORT', entityType: 'RECONCILIATION', ipAddress: getClientIp(req), summary: `导出${isCustomer ? '客户' : '供应商'}对账汇总，共 ${items.length} 条记录` });
    return new NextResponse(Buffer.from(buf), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rawFilename)}`,
        'Cache-Control': 'no-store',
      },
    });
  }

  // 单个客户/供应商对账单明细（完全对标 客户对账单-流水明细(那坡县第二小学)-2026-11-01_2026-11-30.xlsx）
  const party = data.party as {
    name: string;
    openingDebt: number;
    periodDebt: number;
    cumulativeDebt: number;
  };
  const entries = (data.entries || []) as Array<{
    seq: number;
    bizDate: string;
    docNo: string;
    docType: string;
    items: Array<{ productName: string; spec: string; unit: string; qty: number; unitPrice: number; amount: number }>;
    freightAmount: number;
    discountAmount: number;
    receivableAmount: number;
    receivedAmount: number;
    debtDelta: number;
    cumulativeDebt: number;
    remark: string;
  }>;
  const totals = data.totals as {
    qty: number;
    goodsAmount: number;
    freightAmount: number;
    discountAmount: number;
    receivableAmount: number;
    receivedAmount: number;
    debtDelta: number;
  };

  const ws = wb.addWorksheet(isCustomer ? '客户对账单明细' : '供应商对账单明细');
  ws.columns = [
    { width: 7 },  // A 序号
    { width: 13 }, // B 业务日期
    { width: 20 }, // C 单据编号
    { width: 11 }, // D 单据类型
    { width: 22 }, // E 商品
    { width: 12 }, // F 规格
    { width: 8 },  // G 单位
    { width: 10 }, // H 数量
    { width: 10 }, // I 单价
    { width: 12 }, // J 金额
    { width: 10 }, // K 运费
    { width: 11 }, // L 优惠金额
    { width: 12 }, // M 应收/应付金额
    { width: 12 }, // N 实收/实付金额
    { width: 12 }, // O 欠款金额
    { width: 13 }, // P 累计欠款
    { width: 18 }, // Q 备注
  ];

  // Row 1: 标题
  ws.addRow([isCustomer ? '客户对账单' : '供应商对账单']);
  ws.mergeCells('A1:Q1');
  const r1 = ws.getRow(1);
  r1.height = 28;
  r1.getCell(1).font = { bold: true, size: 15 };
  r1.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

  // Row 2: 客户名称 / 日期 / 单位
  const r2 = ws.addRow([
    `${isCustomer ? '客户名称' : '供应商名称'}：${party.name}`,
    null,
    `日期：${dateFrom} -- ${dateTo}`,
    null, null, null, null, null, null, null, null, null, null, null, null,
    '单位：元',
    null,
  ]);
  ws.mergeCells('A2:B2');
  ws.mergeCells('C2:O2');
  ws.mergeCells('P2:Q2');
  r2.height = 20;
  r2.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
  r2.getCell(3).alignment = { horizontal: 'center', vertical: 'middle' };
  r2.getCell(16).alignment = { horizontal: 'right', vertical: 'middle' };

  // Row 3: 17 列表头
  const r3 = ws.addRow([
    '序号',
    '业务日期',
    '单据编号',
    '单据类型',
    '商品',
    '规格',
    '单位',
    '数量',
    '单价',
    '金额',
    '运费',
    '优惠金额',
    isCustomer ? '应收金额' : '应付金额',
    isCustomer ? '实收金额' : '实付金额',
    '欠款金额',
    '累计欠款',
    '备注',
  ]);
  r3.height = 22;
  r3.font = { bold: true, size: 10 };
  r3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F5F9' } };
  r3.eachCell((cell) => {
    cell.border = THIN_BORDER;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  // Row 4: 期初欠款
  const r4 = ws.addRow([
    '期初欠款',
    null, null, null,
    '', '', '', '', '', '', '', '', '', '', '',
    round2(party.openingDebt),
    '',
  ]);
  ws.mergeCells('A4:D4');
  r4.eachCell((cell, col) => {
    cell.border = THIN_BORDER;
    if (col === 16) {
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
      cell.numFmt = '0.00';
      cell.font = { bold: true };
    } else {
      cell.alignment = { vertical: 'middle', horizontal: col === 1 ? 'center' : 'left' };
    }
  });

  // 明细行（支持多商品纵向合并 A,B,C,D,K,L,M,N,O,P,Q）
  for (const e of entries) {
    const lines = showItems && e.items.length > 0 ? e.items : [{ productName: '', spec: '', unit: '', qty: 0, unitPrice: 0, amount: 0 }];
    const startRowIdx = ws.rowCount + 1;

    lines.forEach((it, idx) => {
      const isFirst = idx === 0;
      const hasProduct = showItems && e.items.length > 0;
      const row = ws.addRow([
        isFirst ? e.seq : null,
        isFirst ? e.bizDate : null,
        isFirst ? e.docNo : null,
        isFirst ? e.docType : null,
        hasProduct ? it.productName : '',
        hasProduct ? it.spec : '',
        hasProduct ? it.unit : '',
        hasProduct ? it.qty : '',
        hasProduct && canExportUnitPrice ? round2(it.unitPrice) : '',
        hasProduct ? round2(it.amount) : '',
        isFirst ? round2(e.freightAmount) : null,
        isFirst ? round2(e.discountAmount) : null,
        isFirst ? round2(e.receivableAmount) : null,
        isFirst ? round2(e.receivedAmount) : null,
        isFirst ? round2(e.debtDelta) : null,
        isFirst ? round2(e.cumulativeDebt) : null,
        isFirst ? e.remark : null,
      ]);

      row.eachCell((cell, col) => {
        cell.border = THIN_BORDER;
        if (col === 1 || col === 2 || col === 4 || col === 7) {
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        } else if (col >= 8 && col <= 16) {
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
          if (typeof cell.value === 'number' && col !== 8) {
            cell.numFmt = '0.00';
          }
        } else {
          cell.alignment = { horizontal: 'left', vertical: 'middle' };
        }
      });
    });

    const endRowIdx = ws.rowCount;
    if (endRowIdx > startRowIdx) {
      for (const colLetter of ['A', 'B', 'C', 'D', 'K', 'L', 'M', 'N', 'O', 'P', 'Q']) {
        ws.mergeCells(`${colLetter}${startRowIdx}:${colLetter}${endRowIdx}`);
      }
    }
  }

  // 总计行
  const sumRowIdx = ws.rowCount + 1;
  const sumRow = ws.addRow([
    '总计',
    null, null, null,
    '', '', '',
    showItems ? round2(totals.qty) : '',
    '',
    showItems ? round2(totals.goodsAmount) : '',
    round2(totals.freightAmount),
    round2(totals.discountAmount),
    round2(totals.receivableAmount),
    round2(totals.receivedAmount),
    round2(totals.debtDelta),
    round2(party.cumulativeDebt),
    '',
  ]);
  ws.mergeCells(`A${sumRowIdx}:D${sumRowIdx}`);
  sumRow.font = { bold: true };
  sumRow.eachCell((cell, col) => {
    cell.border = THIN_BORDER;
    if (col >= 8 && col <= 16) {
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
      if (typeof cell.value === 'number' && col !== 8) cell.numFmt = '0.00';
    } else {
      cell.alignment = { horizontal: col === 1 ? 'center' : 'left', vertical: 'middle' };
    }
  });

  // 底部签字栏
  const signRowIdx = ws.rowCount + 1;
  const signRow = ws.addRow([
    `累计总欠款：${round2(party.cumulativeDebt).toFixed(2)}`,
    null, null, null, null, null, null, null, null, null, null, null, null, null, null,
    isCustomer ? '客户签字：' : '供应商签字：',
    null,
  ]);
  ws.mergeCells(`A${signRowIdx}:O${signRowIdx}`);
  ws.mergeCells(`P${signRowIdx}:Q${signRowIdx}`);
  signRow.height = 24;
  signRow.font = { bold: true };
  signRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
  signRow.getCell(16).alignment = { horizontal: 'left', vertical: 'middle' };

  const buf = await wb.xlsx.writeBuffer();
  const safeName = party.name.replace(/[\\/:*?"<>|]/g, '_');
  const rawFilename = `${isCustomer ? '客户对账单' : '供应商对账单'}-流水明细(${safeName})-${dateFrom}_${dateTo}.xlsx`;
  await writeAuditLog({ userId: auth.user.userId, username: auth.user.username, action: 'DATA_EXPORT', entityType: 'RECONCILIATION', ipAddress: getClientIp(req), summary: `导出${isCustomer ? '客户' : '供应商'}对账明细（${party.name}），共 ${entries.length} 条记录` });

  return new NextResponse(Buffer.from(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rawFilename)}`,
      'Cache-Control': 'no-store',
    },
  });
}
