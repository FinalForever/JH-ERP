import { enterTenantSchema } from '@/lib/prisma';
import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import { GET as getReconciliation } from '../route';
import { getClientIp, requireAuth } from '@/lib/auth';
import { withNoStore } from '@/lib/api-cache';
import { writeAuditLog } from '@/lib/audit';
import { round2 } from '@/lib/money';
import { sanitizeSpreadsheetText } from '@/lib/spreadsheet-text';
import { hasPermission, requirePermission } from '@/lib/permissions';
import {
  buildReconciliationStatementWorkbook,
  type ReconExportEntry,
  type ReconExportParty,
  type ReconExportTotals,
} from '@/lib/reconciliation-export';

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
  // v2.1.93：对账单导出里的错误响应也带着账套信息与权限缺口说明，任何一个分支漏写
  // `Cache-Control: no-store`，浏览器/中间代理就可能把 401/403 正文缓存给下一个使用者。
  // 旧代码只给成功的大文件响应写了头，错误分支（auth / 导出权限 / 欠款权限 / 内层对账接口）全裸返回。
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  const permissionError0 = requirePermission(auth.user, 'finance.export');
  if (permissionError0) return withNoStore(permissionError0);
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const kind = sp.get('kind') === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER';
  const isCustomer = kind === 'CUSTOMER';
  const canExportUnitPrice = isCustomer || hasPermission(auth.user, 'sensitive.purchasePrice');
  const sensitivePermissionError = requirePermission(auth.user, isCustomer ? 'sensitive.customerDebt' : 'sensitive.supplierDebt');
  if (sensitivePermissionError) return withNoStore(sensitivePermissionError);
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
  if (!dataRes.ok) return withNoStore(dataRes);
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
        sanitizeSpreadsheetText(it.name),
        sanitizeSpreadsheetText(it.category || '未分类'),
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
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // 单个客户/供应商对账单明细（完全对标 客户对账单-流水明细(那坡县第二小学)-2026-11-01_2026-11-30.xlsx）
  // v2.1.87：渲染逻辑抽到 `src/lib/reconciliation-export.ts`，真库集成测试用同一份代码渲染真实对账单数据。
  const party = data.party as ReconExportParty;
  const entries = (data.entries || []) as ReconExportEntry[];
  const totals = data.totals as ReconExportTotals;
  const statementWorkbook = buildReconciliationStatementWorkbook({
    isCustomer,
    showItems,
    canExportUnitPrice,
    dateFrom,
    dateTo,
    party,
    entries,
    totals,
  });

  const buf = await statementWorkbook.xlsx.writeBuffer();
  const safeName = Array.from(party.name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').trim()).slice(0, 50).join('') || '往来单位';
  const rawFilename = `${isCustomer ? '客户对账单' : '供应商对账单'}-流水明细(${safeName})-${dateFrom}_${dateTo}.xlsx`;
  await writeAuditLog({ userId: auth.user.userId, username: auth.user.username, action: 'DATA_EXPORT', entityType: 'RECONCILIATION', ipAddress: getClientIp(req), summary: `导出${isCustomer ? '客户' : '供应商'}对账明细（${party.name}），共 ${entries.length} 条记录` });

  return new NextResponse(Buffer.from(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rawFilename)}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
