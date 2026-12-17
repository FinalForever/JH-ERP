import ExcelJS from 'exceljs';
import { round2 } from '@/lib/money';
import { sanitizeSpreadsheetText } from '@/lib/spreadsheet-text';

/**
 * 客户/供应商对账单明细的 Excel 渲染（v2.1.87 从 `api/finance/reconciliation/export` 抽出来，
 * 让真库集成测试能拿对账单接口产出的真实数据直接渲染一遍，而不是复制一份渲染代码）。
 *
 * 采购退货单在明细里是一行普通单据：单据类型「采购退货单」，应付金额/实付金额/欠款金额都是负数
 * （应付 −退货总额、实付 −现金退款、欠款 −冲抵应付）。这里所有金额单元格都用 `round2` + `0.00` 数字格式，
 * 负数照常显示为 -300.00，不做取正；金额为空字符串的列（未开单价权限）也不受影响。
 */

export interface ReconExportItemLine {
  productName: string;
  spec: string;
  unit: string;
  qty: number;
  unitPrice: number;
  amount: number;
}

export interface ReconExportEntry {
  seq: number;
  bizDate: string;
  docNo: string;
  docType: string;
  items: ReconExportItemLine[];
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
  cumulativeDebt: number;
  remark: string;
}

export interface ReconExportTotals {
  qty: number;
  goodsAmount: number;
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
}

export interface ReconExportParty {
  name: string;
  openingDebt: number;
  periodDebt: number;
  cumulativeDebt: number;
}

export interface ReconciliationStatementWorkbookInput {
  isCustomer: boolean;
  showItems: boolean;
  canExportUnitPrice: boolean;
  dateFrom: string;
  dateTo: string;
  party: ReconExportParty;
  entries: ReconExportEntry[];
  totals: ReconExportTotals;
}

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  right: { style: 'thin', color: { argb: 'FFD9D9D9' } },
};

/** 单个客户/供应商对账单明细（17 列 + 纵向合并单元格 + 期初/总计/签字栏） */
export function buildReconciliationStatementWorkbook(input: ReconciliationStatementWorkbookInput): ExcelJS.Workbook {
  const { isCustomer, showItems, canExportUnitPrice, dateFrom, dateTo, party, entries, totals } = input;
  const wb = new ExcelJS.Workbook();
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
    sanitizeSpreadsheetText(`${isCustomer ? '客户名称' : '供应商名称'}：${party.name}`),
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
        isFirst ? sanitizeSpreadsheetText(e.docNo) : null,
        isFirst ? e.docType : null,
        hasProduct ? sanitizeSpreadsheetText(it.productName) : '',
        hasProduct ? sanitizeSpreadsheetText(it.spec) : '',
        hasProduct ? sanitizeSpreadsheetText(it.unit) : '',
        hasProduct ? it.qty : '',
        hasProduct && canExportUnitPrice ? round2(it.unitPrice) : '',
        // v2.1.91：供应商对账明细的「行金额」与单价同属进货价口径，无 sensitive.purchasePrice 时不导出
        hasProduct && canExportUnitPrice ? round2(it.amount) : '',
        isFirst ? round2(e.freightAmount) : null,
        isFirst ? round2(e.discountAmount) : null,
        isFirst ? round2(e.receivableAmount) : null,
        isFirst ? round2(e.receivedAmount) : null,
        isFirst ? round2(e.debtDelta) : null,
        isFirst ? round2(e.cumulativeDebt) : null,
        isFirst ? sanitizeSpreadsheetText(e.remark) : null,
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
    showItems && canExportUnitPrice ? round2(totals.goodsAmount) : '',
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

  return wb;
}
