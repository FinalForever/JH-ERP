import { hasAtMostDecimalPlaces, isValidBusinessDate } from '@/lib/input-bounds';
import { readFormDataWithLimit, RequestBodyTooLargeError, XLSX_IMPORT_MAX_FILE_BYTES, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES } from '@/lib/request-body-limit';
import { assertWorksheetWithinLimits, loadGuardedXlsxWorkbook, XlsxLimitError } from '@/lib/xlsx-guard';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import { FundDirection, FundFlowType, InventoryBizType, InvoiceStatus, OrderStatus, OrderType, PaymentStatus, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { chunkArray } from '@/lib/batch';
import { getClientIp, requireAuth } from '@/lib/auth';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { round2, sumMoney } from '@/lib/money';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { generateDocNo } from '@/lib/sequence';
import { calculateSalesSettlement } from '@/lib/sales-settlement';
import { normalizeUniqueName } from '@/lib/name-identity';
import { normalizeProductIdentityPart, productIdentityKey } from '@/lib/product-identity';
import { customerPriceVariantKey, toBaseUnitPrice } from '@/lib/customer-price';
import { getCustomerSearchRows, getProductSearchRows } from '@/lib/search-cache';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, assertDocumentAmountWithinLimit, assertQtyWithinLimit, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { normalizeImportDate, resolveImportUnit } from '@/lib/import-helpers';
import { buildCustomerPriceImportUpserts, CustomerPriceImportWrite, recordCustomerPriceImportWrite } from '@/lib/sales-import-prices';
import { lockCustomers, lockFundAccounts, lockProductVariants, lockProducts, sortedUniqueIds } from '@/lib/row-locks';
import { ledgerCustomerBlockReason, ledgerProductBlockReason } from '@/lib/master-data-write-guards';
import { BELOW_PURCHASE_PERMISSION, BelowPurchasePriceError, firstBelowPurchaseLineNo } from '@/lib/below-purchase-guard';
import { ORDER_DOC_REMARK_MAX, ORDER_ITEM_REMARK_MAX, ORDER_SHORT_TEXT_MAX, ORDER_TINY_TEXT_MAX } from '@/lib/order-text-limits';
import { acquireImportReservation, checkImportJobConcurrency, createImportJob, runImportJob, updateImportJobProgress, type ImportJobProgressPatch } from '@/lib/import-jobs';
import { resolveItemSnapshot } from '@/lib/order-snapshot';

const MAX_IMPORT_SIZE = XLSX_IMPORT_MAX_FILE_BYTES;
const SALES_IMPORT_BATCH_SIZE = 100;
const SALES_IMPORT_TRANSACTION_MAX_WAIT_MS = 15_000;
const SALES_IMPORT_TRANSACTION_TIMEOUT_MS = 30_000;

async function flushCustomerPriceBatch(tx: Prisma.TransactionClient, writes: CustomerPriceImportWrite[]): Promise<void> {
  for (const statement of buildCustomerPriceImportUpserts(writes)) await tx.$executeRaw(statement);
}

function cellText(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('result' in val && val.result !== undefined && val.result !== null) return String(val.result).trim();
    if ('richText' in val && Array.isArray(val.richText)) return val.richText.map((r) => r.text).join('').trim();
  }
  return String(val).trim();
}

function cellNum(val: ExcelJS.CellValue, label = '数值'): number {
  const s = cellText(val).replace(/,/g, '').replace(/%/g, '');
  if (!s) return 0;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`${label}必须是有效数字`);
  return n;
}

// v2.1.91：数量与金额列均为 Decimal(12,2)，导入预校验必须先拦超限值，
// 否则误填的条码/手机号等超长数字会进批量事务触发 numeric overflow 整批 500。
const SALES_IMPORT_MAX_DECIMAL = MAX_DECIMAL_12_2;

function validateSalesImportLine(input: { qty: number; unitPrice: number; discountPercent: number; amount: number }) {
  const { qty, unitPrice, discountPercent, amount } = input;
  if (![qty, unitPrice, discountPercent, amount].every(Number.isFinite)) throw new Error('明细金额包含无效数值');
  if (qty <= 0 || unitPrice < 0 || discountPercent < 0 || discountPercent > 100 || amount < 0) throw new Error('明细数量、单价、折扣或金额超出允许范围');
  for (const [label, value] of [['明细数量', qty], ['明细单价', unitPrice], ['明细金额', amount]] as const) {
    if (value > SALES_IMPORT_MAX_DECIMAL) throw new Error(`${label}超出可处理范围（最大 ${SALES_IMPORT_MAX_DECIMAL}），请检查是否误填条码/手机号等超长数字`);
  }
  if (!hasAtMostDecimalPlaces(qty, 2)) throw new Error('明细数量最多支持两位小数');
  if (!hasAtMostDecimalPlaces(discountPercent, 2)) throw new Error('折扣比例最多支持两位小数');
  if (Math.abs(unitPrice * 100 - Math.round(unitPrice * 100)) > 1e-7 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-7) throw new Error('明细单价和金额最多支持两位小数');
  const calculated = round2(qty * unitPrice * discountPercent / 100);
  if (Math.abs(calculated - amount) > 0.005) throw new Error(`明细金额不一致：应为 ${calculated.toFixed(2)}`);
  return calculated;
}

function validateSalesImportTotals(input: { goodsAmount: number; discountPercent: number; discountedAmount: number; freightAmount: number; receivableAmount: number; receivedAmount: number }) {
  const { goodsAmount, discountPercent, discountedAmount, freightAmount, receivableAmount, receivedAmount } = input;
  if (![goodsAmount, discountPercent, discountedAmount, freightAmount, receivableAmount, receivedAmount].every(Number.isFinite)) throw new Error('单据金额包含无效数值');
  if (discountPercent < 0 || discountPercent > 100 || discountedAmount < 0 || freightAmount < 0 || receivableAmount < 0 || receivedAmount < 0) throw new Error('整单折扣、折后金额、运费、应收及实收必须在有效范围内');
  for (const [label, value] of [['商品金额', goodsAmount], ['折后金额', discountedAmount], ['运费', freightAmount], ['应收金额', receivableAmount], ['实收金额', receivedAmount]] as const) {
    if (value > SALES_IMPORT_MAX_DECIMAL) throw new Error(`${label}超出可处理范围（最大 ${SALES_IMPORT_MAX_DECIMAL}），请检查是否误填条码/手机号等超长数字`);
  }
  if (!hasAtMostDecimalPlaces(discountPercent, 2)) throw new Error('折扣比例最多支持两位小数');
  for (const [label, value] of [['折后金额', discountedAmount], ['运费', freightAmount], ['应收金额', receivableAmount], ['实收金额', receivedAmount]] as const) {
    if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) throw new Error(`${label}最多支持两位小数`);
  }
  const expectedDiscounted = round2(goodsAmount * discountPercent / 100);
  if (Math.abs(discountedAmount - expectedDiscounted) > 0.005) throw new Error(`折后金额不一致：应为 ${expectedDiscounted.toFixed(2)}`);
  const expectedReceivable = round2(expectedDiscounted + freightAmount);
  if (Math.abs(receivableAmount - expectedReceivable) > 0.005) throw new Error(`应收金额不一致：应为 ${expectedReceivable.toFixed(2)}`);
  if (receivedAmount > receivableAmount + 0.005) throw new Error('实收金额不能超过应收金额');
}


interface ParsedOrderGroup {
  orderNo: string;
  orderDate: string;
  invoiceStatus: InvoiceStatus;
  customerName: string;
  discountPercent: number;
  discountedAmount: number;
  freightAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  remark: string | null;
  salespersonName: string;
  firstRow: number;
  items: Array<{
    rowNo: number;
    productName: string;
    barcode: string | null;
    spec: string | null;
    skuCode: string | null;
    unit: string;
    qty: number;
    unitPrice: number;
    discountPercent: number;
    amount: number;
    remark: string | null;
  }>;
}

/**
 * GET /api/sales/import?template=1 -> 下载销售单导入标准示例模板 (.xlsx)
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'sales.import');
  if (permissionError) return permissionError;
  if (req.nextUrl.searchParams.get('template') !== '1') {
    return NextResponse.json({ error: '无效请求' }, { status: 400 });
  }

  // v1.51：模板与导入规则一致；示例单号以 EXAMPLE 开头，导入时自动跳过
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('销售单');
  ws.columns = [
    { header: '单据编号', key: 'orderNo', width: 18 },
    { header: '单据日期', key: 'orderDate', width: 12 },
    { header: '开票状态', key: 'invoiceStatus', width: 9 },
    { header: '客户名称', key: 'customerName', width: 18 },
    { header: '商品名称', key: 'productName', width: 18 },
    { header: '条形码', key: 'barcode', width: 16 },
    { header: '规格', key: 'spec', width: 10 },
    { header: '编号/货号', key: 'skuCode', width: 12 },
    { header: '单位', key: 'unit', width: 7 },
    { header: '数量', key: 'qty', width: 8 },
    { header: '单价', key: 'unitPrice', width: 9 },
    { header: '单行折扣(%)', key: 'lineDiscount', width: 11 },
    { header: '金额', key: 'amount', width: 10 },
    { header: '备注', key: 'itemRemark', width: 12 },
    { header: '整单折扣(%)', key: 'orderDiscount', width: 11 },
    { header: '折后金额', key: 'discountedAmount', width: 10 },
    { header: '运费', key: 'freightAmount', width: 8 },
    { header: '应收金额', key: 'receivableAmount', width: 10 },
    { header: '实收金额', key: 'receivedAmount', width: 10 },
    { header: '单据备注', key: 'orderRemark', width: 16 },
    { header: '业务员', key: 'salespersonName', width: 10 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF2FA' } };
  for (const c of ['A1', 'E1']) ws.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE2E2' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.getColumn('orderNo').numFmt = '@';
  ws.getColumn('barcode').numFmt = '@';
  ws.getColumn('skuCode').numFmt = '@';
  ws.getColumn('orderDate').numFmt = 'yyyy-mm-dd';

  const base = { orderDate: '2026-11-01', invoiceStatus: '未开票', lineDiscount: 100, orderDiscount: 100, freightAmount: 0, salespersonName: '管理员' };
  // 示例 1：一张单两行商品，第二行用辅单位「箱」（商品档案须有「箱」这个单位），已全额收款
  ws.addRow({ ...base, orderNo: 'EXAMPLE001', invoiceStatus: '已开票', customerName: '示例批发客户', productName: '不锈钢圆盘', barcode: '2023040810758', spec: '18CM', unit: '个', qty: 10, unitPrice: 3.5, amount: 35, discountedAmount: 155, receivableAmount: 155, receivedAmount: 155, orderRemark: '示例单（导入时自动跳过）' });
  ws.addRow({ ...base, orderNo: 'EXAMPLE001', invoiceStatus: '已开票', customerName: '示例批发客户', productName: '不锈钢圆盘', barcode: '2023040810758', spec: '18CM', unit: '箱', qty: 1, unitPrice: 120, amount: 120, discountedAmount: 155, receivableAmount: 155, receivedAmount: 155, orderRemark: '示例单（导入时自动跳过）' });
  // 示例 2：挂账（部分收款）必须是具体客户，不能用默认「零售客户」
  ws.addRow({ ...base, orderNo: 'EXAMPLE002', customerName: '示例批发客户', productName: '大锅灶', spec: '70cm', unit: '台', qty: 2, unitPrice: 260, lineDiscount: 95, amount: 494, itemRemark: '保修一年', discountedAmount: 494, freightAmount: 30, receivableAmount: 524, receivedAmount: 200, orderRemark: '挂账示例：应收 524，已收 200' });

  const help = wb.addWorksheet('填写说明');
  help.columns = [{ header: '项目', key: 'k', width: 22 }, { header: '说明', key: 'v', width: 96 }];
  help.getRow(1).font = { bold: true };
  [
    ['必填', '「单据编号」「商品名称」必填。单据编号只能用字母、数字、横线、下划线，最多 40 位；以 XST 开头导入为销售退货单，BJD 开头为报价单，其余为销售单。系统里已有的单号自动跳过。'],
    ['一张单多行商品', '多行填相同的单据编号即可（也兼容合并单元格，或第一行填单号、后面几行留空）。单据日期、客户、整单金额以该单第一行为准。'],
    ['单据日期', '必填；写成 2026-11-01、2026/11/1 或 Excel 日期格式；留空或无法识别的日期会报错，不会自动改成今天。'],
    ['客户', '按名称匹配，找不到会自动新建客户。客户名称留空 = 默认「零售客户」。零售客户的销售单必须全额收款，挂账请写具体客户名称。'],
    ['商品匹配', '先按条形码匹配；没填条码时按「商品名称 + 规格 + 编号/货号」匹配，没填货号也能匹配到档案里唯一的同名同规格商品；可能对应多个商品或规格时会报错，请补条码、规格或货号。都找不到时自动新建商品，并以该行的单位作为主单位。'],
    ['单位', '留空 = 商品主单位；填写时必须是该商品档案里的主单位或辅单位（如「箱」），系统按档案换算率扣库存、记成本和客户历史价。档案里没有的单位会报错，避免按 1 换算扣错库存。'],
    ['金额勾稽', '金额 = 数量 × 单价 × 单行折扣%（单价、金额最多两位小数）；折后金额 = 全部明细金额合计 × 整单折扣%；应收金额 = 折后金额 + 运费；实收不能超过应收。金额相关列留空时自动计算。'],
    ['同步库存与欠款', '导入页勾选「同步扣库存/欠款」时才会扣库存、加客户欠款和记收款流水（迁移历史单据时一般不勾）。'],
    ['出错处理', '写入前先整体检查：任何一行有错（数字、日期、单位、金额、零售客户未结清），整份表格都不导入，并列出单号和行号。'],
    ['示例行', '单号以 EXAMPLE 开头的示例单导入时自动跳过。'],
  ].forEach(([k, v]) => help.addRow({ k, v }));
  help.getColumn('v').alignment = { wrapText: true, vertical: 'top' };

  const buf = await wb.xlsx.writeBuffer();
  return new NextResponse(Buffer.from(buf), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('销售单导入标准示例模板.xlsx')}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * POST /api/sales/import
 * 兼容常见进销存导出的多行合并销售单 Excel（如《销售单-20261123161159944.xlsx》）：
 * - 自动按“单据编号”归组后续空单号明细行
 * - 自动匹配或创建客户与商品，并自动学习写入客户历史成交价 (CustomerPrice)
 * - 可选开关 applyLedger：默认关闭（历史单据迁移不重复扣库存/欠款），勾选则同步更新客户欠款与库存
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'sales.import');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const ip = getClientIp(req);
  // v2.2.05：低于进货价开单要看 `sensitive.belowPurchase`（与 `POST /api/sales` 同一口径）。
  const canBelowPurchase = hasPermission(auth.user, BELOW_PURCHASE_PERMISSION);

  // 第三轮审查 A-01：同步与异步（?async=1）统一在读取上传体之前占用导入并发槽位（单租户 2 / 全局 6）。
  // 同步模式槽位覆盖读体、预检、ExcelJS 解析与写库，由 finally 释放；异步模式读完体后原子交接为后台任务。
  let importSlot: { release: () => void; pin: () => void } | null = null;
  try {
    const busy = acquireImportReservation(auth.user.tenantSchema);
    if (!busy.allowed) return NextResponse.json({ error: busy.error }, { status: 429 });
    importSlot = busy;
    const formData = await readFormDataWithLimit(req, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES);
    enterTenantSchema(auth.user.tenantSchema);
    const file = formData.get('file');
    const applyLedger = formData.get('applyLedger') === '1';

    if (!(file instanceof File)) {
      return NextResponse.json({ error: '请先选择要导入的销售单 .xlsx 文件' }, { status: 400 });
    }
    if (file.size === 0 || file.size > MAX_IMPORT_SIZE) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 400 });
    }

    const arrayBuf = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
      return NextResponse.json({ error: '仅支持真实 .xlsx 格式的 Excel 文件' }, { status: 400 });
    }
    // 读体完成：后续解析/写库阶段不再按读体占位超时回收槽位（仍由 finally 释放）
    importSlot.pin();

    // v2.2.62：解析、预校验与分批写库抽成可复用执行体；同步模式（默认）与异步模式共用同一套逻辑。
    const runSalesImport = async (reportProgress: (patch: ImportJobProgressPatch) => void): Promise<NextResponse> => {
    try {
    reportProgress({ phase: 'parsing' });
    const wb = new ExcelJS.Workbook();
    await loadGuardedXlsxWorkbook(wb, buffer);
    const ws = wb.getWorksheet('销售单') || wb.worksheets[0];
    if (ws) assertWorksheetWithinLimits(ws);
    if (!ws) return NextResponse.json({ error: 'Excel 中未找到有效工作表' }, { status: 400 });

    const colCount = Math.min(ws.columnCount || 40, 60);
    let headerRow = 1;
    for (let r = 1; r <= Math.min(4, ws.rowCount); r++) {
      for (let c = 1; c <= colCount; c++) {
        if (cellText(ws.getRow(r).getCell(c).value).includes('单据编号')) {
          headerRow = r;
          break;
        }
      }
      if (headerRow > 1) break;
    }

    const colIdx: Record<string, number> = {};
    for (let c = 1; c <= colCount; c++) {
      const h = cellText(ws.getRow(headerRow).getCell(c).value);
      if (h === '单据编号') colIdx.orderNo = c;
      else if (h === '单据日期' || h === '业务日期') colIdx.orderDate = c;
      else if (h === '开票状态') colIdx.invoiceStatus = c;
      else if (h === '客户名称' || h === '客户') colIdx.customerName = c;
      else if (h === '商品名称') colIdx.productName = c;
      else if (h === '条形码') colIdx.barcode = c;
      else if (h === '规格') colIdx.spec = c;
      else if (h === '编号/货号' || h === '货号') colIdx.skuCode = c;
      else if (h === '单位') colIdx.unit = c;
      else if (h === '数量') colIdx.qty = c;
      else if (h === '原价' || h === '单价') { if (!colIdx.unitPrice) colIdx.unitPrice = c; }
      else if (h.includes('单行折扣')) colIdx.lineDiscount = c;
      else if (h === '金额') colIdx.amount = c;
      else if (h === '备注') colIdx.itemRemark = c;
      else if (h.includes('整单折扣')) colIdx.orderDiscount = c;
      else if (h === '折后金额') colIdx.discountedAmount = c;
      else if (h === '运费') colIdx.freightAmount = c;
      else if (h === '本单应收' || h === '应收金额') colIdx.receivableAmount = c;
      else if (h === '本单实收' || h === '实收金额') colIdx.receivedAmount = c;
      else if (h === '单据备注') colIdx.orderRemark = c;
      else if (h === '业务员') colIdx.salespersonName = c;
    }

    if (!colIdx.orderNo || !colIdx.productName) {
      return NextResponse.json({ error: '未识别到“单据编号”或“商品名称”列，请确认上传的是销售单导出表' }, { status: 400 });
    }

    // 1. 解析并归组多行合并单据（同时兼容：纵向合并单元格、每行重复填同单号、以及首行填单号后续行留空）
    const groups: ParsedOrderGroup[] = [];
    const groupMap = new Map<string, ParsedOrderGroup>();
    let current: ParsedOrderGroup | null = null;
    const parseErrors: string[] = [];

    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const orderNo = cellText(row.getCell(colIdx.orderNo).value);
      const productName = cellText(row.getCell(colIdx.productName).value);

      // 跳过完全空白行或合计行
      if (!orderNo && !productName) continue;
      if (/^EXAMPLE/i.test(orderNo)) { current = null; continue; } // 模板示例单
      if (orderNo === '合计' || productName === '合计') continue;

      try {
      if (orderNo) {
        const existingGroup = groupMap.get(orderNo);
        if (existingGroup) {
          // 关键修复：ExcelJS 读取纵向合并单元格时，合并区域内每一行都会返回主单元格的 orderNo；
          // 同一单据编号必须归入同一张单据，绝不能拆成多张单导致丢行！
          current = existingGroup;
        } else {
          const invText = colIdx.invoiceStatus ? cellText(row.getCell(colIdx.invoiceStatus).value) : '';
          const rawDate = colIdx.orderDate ? cellText(row.getCell(colIdx.orderDate).value) : '';
          const normalizedDate = normalizeImportDate(rawDate);
          if (!normalizedDate || !isValidBusinessDate(normalizedDate)) parseErrors.push(`第 ${r} 行单据 ${orderNo} 的日期「${rawDate || '（留空）'}」无效或超过允许的未来日期范围`);
          if (!/^[A-Za-z0-9_-]{1,40}$/.test(orderNo)) parseErrors.push(`第 ${r} 行单据编号「${orderNo}」只能包含字母、数字、横线和下划线，最多 40 位`);
          const customerName = (colIdx.customerName ? cellText(row.getCell(colIdx.customerName).value) : '') || '零售客户';
          const orderRemark = colIdx.orderRemark ? cellText(row.getCell(colIdx.orderRemark).value) || null : null;
          const salespersonName = (colIdx.salespersonName ? cellText(row.getCell(colIdx.salespersonName).value) : '') || auth.user.name;
          if (customerName.length > ORDER_SHORT_TEXT_MAX) parseErrors.push(`第 ${r} 行客户名称不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`);
          if (orderRemark && orderRemark.length > ORDER_DOC_REMARK_MAX) parseErrors.push(`第 ${r} 行整单备注不能超过 ${ORDER_DOC_REMARK_MAX} 个字符`);
          if (salespersonName.length > ORDER_TINY_TEXT_MAX) parseErrors.push(`第 ${r} 行业务员名称不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`);
          current = {
            orderNo,
            firstRow: r,
            orderDate: normalizedDate || '',
            invoiceStatus: invText.includes('已开票') ? InvoiceStatus.INVOICED : InvoiceStatus.UNINVOICED,
            customerName,
            discountPercent: colIdx.orderDiscount && cellText(row.getCell(colIdx.orderDiscount).value) ? cellNum(row.getCell(colIdx.orderDiscount).value, '整单折扣') : 100,
            discountedAmount: colIdx.discountedAmount && cellText(row.getCell(colIdx.discountedAmount).value) ? cellNum(row.getCell(colIdx.discountedAmount).value, '折后金额') : -1,
            freightAmount: colIdx.freightAmount && cellText(row.getCell(colIdx.freightAmount).value) ? cellNum(row.getCell(colIdx.freightAmount).value, '运费') : 0,
            receivableAmount: colIdx.receivableAmount && cellText(row.getCell(colIdx.receivableAmount).value) ? cellNum(row.getCell(colIdx.receivableAmount).value, '应收金额') : -1,
            receivedAmount: colIdx.receivedAmount && cellText(row.getCell(colIdx.receivedAmount).value) ? cellNum(row.getCell(colIdx.receivedAmount).value, '实收金额') : 0,
            remark: orderRemark,
            salespersonName,
            items: [],
          };
          groupMap.set(orderNo, current);
          groups.push(current);
        }
      }

      if (current && productName) {
        const qty = colIdx.qty ? cellNum(row.getCell(colIdx.qty).value, '数量') : 1;
        const safeQty = qty;
        const unitPrice = colIdx.unitPrice ? cellNum(row.getCell(colIdx.unitPrice).value, '单价') : 0;
        const lineDisc = colIdx.lineDiscount && cellText(row.getCell(colIdx.lineDiscount).value) ? cellNum(row.getCell(colIdx.lineDiscount).value, '单行折扣') : 100;
        const calcLineAmt = round2(safeQty * unitPrice * (lineDisc / 100));
        const rawAmt = colIdx.amount && cellText(row.getCell(colIdx.amount).value) ? cellNum(row.getCell(colIdx.amount).value, '明细金额') : calcLineAmt;
        validateSalesImportLine({ qty: safeQty, unitPrice, discountPercent: lineDisc, amount: rawAmt });

        const barcode = colIdx.barcode ? cellText(row.getCell(colIdx.barcode).value) || null : null;
        const spec = colIdx.spec ? cellText(row.getCell(colIdx.spec).value) || null : null;
        const skuCode = colIdx.skuCode ? cellText(row.getCell(colIdx.skuCode).value) || null : null;
        const unit = colIdx.unit ? cellText(row.getCell(colIdx.unit).value) : '';
        const itemRemark = colIdx.itemRemark ? cellText(row.getCell(colIdx.itemRemark).value) || null : null;
        if (productName.length > 200) parseErrors.push(`第 ${r} 行商品名称不能超过 200 个字符`);
        if (barcode && barcode.length > ORDER_SHORT_TEXT_MAX) parseErrors.push(`第 ${r} 行条码不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`);
        if (spec && spec.length > ORDER_SHORT_TEXT_MAX) parseErrors.push(`第 ${r} 行规格不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`);
        if (skuCode && skuCode.length > ORDER_SHORT_TEXT_MAX) parseErrors.push(`第 ${r} 行货号不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`);
        if (unit.length > ORDER_TINY_TEXT_MAX) parseErrors.push(`第 ${r} 行单位不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`);
        if (itemRemark && itemRemark.length > ORDER_ITEM_REMARK_MAX) parseErrors.push(`第 ${r} 行明细备注不能超过 ${ORDER_ITEM_REMARK_MAX} 个字符`);
        current.items.push({
          rowNo: r,
          productName,
          barcode,
          spec,
          skuCode,
          // v1.51：单位留空 = 商品主单位（导入时按档案解析），不再默认写成「件」
          unit,
          qty: safeQty,
          unitPrice,
          discountPercent: lineDisc,
          amount: rawAmt,
          remark: itemRemark,
        });
      }
      } catch (err) {
        parseErrors.push(`第 ${r} 行：${err instanceof Error ? err.message : '数据格式错误'}`);
      }
    }

    if (parseErrors.length) {
      return NextResponse.json({ error: `表格有 ${parseErrors.length} 处问题，未导入任何单据，请修改后重新上传：${parseErrors.slice(0, 20).join('；')}${parseErrors.length > 20 ? '……' : ''}`, rowErrors: parseErrors }, { status: 400 });
    }
    if (groups.length === 0) {
      return NextResponse.json({ error: '表格中未解析到任何有效销售单记录' }, { status: 400 });
    }
    const totalSalesBatches = Math.ceil(groups.length / SALES_IMPORT_BATCH_SIZE);
    reportProgress({ phase: 'validating', currentBatch: 0, totalBatches: totalSalesBatches, processed: 0, total: groups.length });

    // 2. 预加载现有单号、客户、商品
    // v2.2.34：10 万级商品/客户库下，旧代码每次导入都全表 findMany + 逐行 AES-GCM 解密，
    // 叠加批内条码刷新全表重扫，极易超过 HTTPS 反向代理超时（HTTP 504）。
    // 改为先通过进程内已解密的增量检索索引（getCustomerSearchRows / getProductSearchRows）
    // 定位本次表格实际涉及的 ID，再按 id IN 分块回表加载完整字段。
    const productImportSelect = {
      id: true, name: true, spec: true, skuCode: true, brand: true, barcode: true, costPrice: true, purchasePrice: true, hasMultiSpec: true, primaryUnit: true, multiUnits: true,
      variants: { select: { id: true, specName: true, skuCode: true, barcode: true, initialCost: true, purchasePrice: true, subPrices: true } },
    } as const;
    const wantedInitialCustomerKeys = new Set(groups.map((g) => normalizeUniqueName(g.customerName)));
    const wantedInitialProductNames = new Set(groups.flatMap((g) => g.items.map((item) => normalizeProductIdentityPart(item.productName))));
    const wantedInitialBarcodes = new Set(groups.flatMap((g) => g.items.map((item) => item.barcode?.trim() || '').filter(Boolean)));
    const [existingOrders, customerSearchRows, productSearchRows] = await Promise.all([
      prisma.salesOrder.findMany({ where: { orderNo: { in: groups.map((g) => g.orderNo) } }, select: { orderNo: true } }),
      // v2.1.91：已软删除客户/商品不能进入导入的匹配集合
      getCustomerSearchRows(auth.user.tenantSchema),
      getProductSearchRows(auth.user.tenantSchema),
    ]);
    const initialCustomerIds = customerSearchRows
      .filter((row) => row.isActive === true && wantedInitialCustomerKeys.has(normalizeUniqueName(row.name)))
      .map((row) => row.id);
    // v2.2.73：记录已软删除客户名称，预校验阶段阻止同名自动新建造成主档重复
    const inactiveCustomerNames = new Map<string, string>();
    for (const row of customerSearchRows) {
      if (row.isActive !== true && row.name && row.name.trim()) {
        inactiveCustomerNames.set(normalizeUniqueName(row.name), row.name);
      }
    }
    const inactiveBarcodeOwner = new Map<string, string>();
    for (const row of productSearchRows) {
      if (row.isActive !== true && row.barcode && row.barcode.trim()) {
        inactiveBarcodeOwner.set(row.barcode.trim(), row.name);
      }
    }
    const initialProductIds = productSearchRows
      .filter((row) => row.isActive === true && (
        wantedInitialProductNames.has(normalizeProductIdentityPart(row.name))
        || (row.barcode && wantedInitialBarcodes.has(row.barcode.trim()))
        || row.variants.some((v) => v.barcode && wantedInitialBarcodes.has(v.barcode.trim()))
      ))
      .map((row) => row.id);
    const [existingCustomers, existingProducts] = await Promise.all([
      initialCustomerIds.length > 0
        ? Promise.all(
            chunkArray(initialCustomerIds, 1000).map((ids) =>
              prisma.customer.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, name: true, isDefaultWalkIn: true } }),
            ),
          ).then((chunks) => chunks.flat())
        : Promise.resolve([] as Array<{ id: string; name: string; isDefaultWalkIn: boolean }>),
      initialProductIds.length > 0
        ? Promise.all(
            chunkArray(initialProductIds, 1000).map((ids) =>
              prisma.product.findMany({ where: { id: { in: ids }, isActive: true }, select: productImportSelect }),
            ),
          ).then((chunks) => chunks.flat())
        : Promise.resolve([] as Array<Prisma.ProductGetPayload<{ select: typeof productImportSelect }>>),
    ]);

    const existingOrderNos = new Set(existingOrders.map((o) => o.orderNo));
    // v2.2.05：勾选「同步扣库存/欠款」（applyLedger）时，导入会真的建销售单、扣库存、加客户欠款并记收款流水，
    // 因此必须与手工开单同一套权限：单据编号前缀决定单据类型（XST 退货 / BJD 报价 / 其余销售）。
    // 旧代码只查了 `sales.import`——只有导入权限的账号可以拿一份 Excel 绕开 `sales.create`
    // 批量生成任意金额的销售单（并直接扣库存、挂欠款、记流水）。纯历史归档（applyLedger = false）
    // 不动库存与欠款，保持原口径不额外要求开单权限。
    if (applyLedger) {
      const requiredPermissions = new Set<string>();
      for (const g of groups) {
        if (existingOrderNos.has(g.orderNo) || g.items.length === 0) continue;
        requiredPermissions.add(
          g.orderNo.startsWith('XST') ? 'sales.return.create'
            : g.orderNo.startsWith('BJD') ? 'sales.quote.create'
              : 'sales.create',
        );
      }
      for (const permission of requiredPermissions) {
        const permissionError = requirePermission(auth.user, permission);
        if (permissionError) return permissionError;
      }
    }
    let customerMapCache = new Map<string, string>(existingCustomers.map((c) => [normalizeUniqueName(c.name), c.id]));
    let customerWalkInCache = new Map<string, boolean>(existingCustomers.map((c) => [c.id, c.isDefaultWalkIn]));
    // v2.2.05：`purchasePrice`（基本单位进货价）随匹配结果一起带出，供「低于进货价」闸门逐行核算；
    // 0 表示档案没填进货价（不参与校验），与开单 / 改单同一口径。
    // v2.2.78（N8）：命中已有商品/规格时，snapshot 用库内真值（resolveItemSnapshot）覆盖导入行快照字段
    type ProductImportInfo = { id: string; cost: number; purchasePrice: number; variantId: string | null; hasMultiSpec: boolean; name: string; spec: string; skuCode: string | null; brand: string | null; primaryUnit: string; units: Record<string, number>; snapshot: { productName: string; spec: string | null; skuCode: string | null; barcode: string | null } };
    const unitMapOf = (primaryUnit: string | null | undefined, multiUnits: unknown, subPrices?: unknown): Record<string, number> => {
      const primary = (primaryUnit || '件').trim() || '件';
      const map: Record<string, number> = { [primary]: 1 };
      for (const list of [multiUnits, subPrices]) {
        if (!Array.isArray(list)) continue;
        for (const u of list) {
          if (u && typeof u === 'object' && typeof (u as { unit?: unknown }).unit === 'string') {
            const name = String((u as { unit: string }).unit).trim();
            const rate = Number((u as { rate?: unknown }).rate);
            if (name && rate > 0) map[name] = rate;
          }
        }
      }
      return map;
    };
    let productByIdentityCache = new Map<string, ProductImportInfo>();
    let productByBarcodeCache = new Map<string, ProductImportInfo>();
    // v1.51：宽松匹配索引（名称+规格 / 仅名称）。导入行没填货号或品牌时，档案里唯一的同名同规格商品也能匹配上，不再重复建档
    let productLooseCache = new Map<string, ProductImportInfo[]>();
    const looseKeys = (name: string, spec: string) => [`ns:${normalizeProductIdentityPart(name)}|${normalizeProductIdentityPart(spec)}`, `n:${normalizeProductIdentityPart(name)}`];
    const registerLoose = (info: ProductImportInfo, map = productLooseCache) => {
      for (const key of looseKeys(info.name, info.spec)) {
        const list = map.get(key) || [];
        if (!list.some((x) => x.id === info.id && x.variantId === info.variantId)) list.push(info);
        map.set(key, list);
      }
    };
    const findLoose = (name: string, spec: string | null, map = productLooseCache): { match?: ProductImportInfo; ambiguous?: number } => {
      const [nsKey, nKey] = looseKeys(name, spec || '');
      const list = (spec ? map.get(nsKey) : map.get(nKey)) || [];
      if (list.length === 1) return { match: list[0] };
      if (list.length > 1) return { ambiguous: list.length };
      return {};
    };
    const registerBarcode = (barcode: string, info: ProductImportInfo, barcodeMap = productByBarcodeCache) => {
      const key = barcode.trim();
      if (!key) return;
      const existing = barcodeMap.get(key);
      if (existing && (existing.id !== info.id || existing.variantId !== info.variantId)) throw new Error(`商品档案中条码“${key}”重复，无法安全导入`);
      barcodeMap.set(key, info);
    };

    const registerExistingProduct = (
      p: (typeof existingProducts)[number],
      identityMap = productByIdentityCache,
      barcodeMap = productByBarcodeCache,
      looseMap = productLooseCache,
    ) => {
      if (p.hasMultiSpec) {
        for (const variant of p.variants) {
          const info: ProductImportInfo = {
            id: p.id, cost: Number(variant.initialCost || variant.purchasePrice || 0), purchasePrice: Number(variant.purchasePrice || 0), variantId: variant.id, hasMultiSpec: true,
            name: p.name.trim(), spec: variant.specName.trim(), skuCode: variant.skuCode?.trim() || p.skuCode?.trim() || null, brand: p.brand?.trim() || null,
            primaryUnit: (p.primaryUnit || '件').trim(), units: unitMapOf(p.primaryUnit, p.multiUnits, variant.subPrices),
            snapshot: resolveItemSnapshot(
              { name: p.name, spec: p.spec ?? null, skuCode: p.skuCode, barcode: p.barcode },
              { specName: variant.specName, skuCode: variant.skuCode, barcode: variant.barcode },
            ),
          };
          identityMap.set(productIdentityKey({ name: p.name, spec: variant.specName, skuCode: info.skuCode, brand: p.brand }), info);
          registerLoose(info, looseMap);
          if (variant.barcode) registerBarcode(variant.barcode, info, barcodeMap);
          if (Array.isArray(variant.subPrices)) {
            for (const unit of variant.subPrices) {
              if (unit && typeof unit === 'object' && 'barcode' in unit && typeof unit.barcode === 'string' && unit.barcode.trim()) registerBarcode(unit.barcode, info, barcodeMap);
            }
          }
        }
      } else {
        const info: ProductImportInfo = {
          id: p.id, cost: Number(p.costPrice || p.purchasePrice || 0), purchasePrice: Number(p.purchasePrice || 0), variantId: null, hasMultiSpec: false,
          name: p.name.trim(), spec: (p.spec || '').trim(), skuCode: p.skuCode?.trim() || null, brand: p.brand?.trim() || null,
          primaryUnit: (p.primaryUnit || '件').trim(), units: unitMapOf(p.primaryUnit, p.multiUnits),
          snapshot: resolveItemSnapshot({ name: p.name, spec: p.spec ?? null, skuCode: p.skuCode, barcode: p.barcode }),
        };
        identityMap.set(productIdentityKey({ name: p.name, spec: p.spec || '', skuCode: p.skuCode, brand: p.brand }), info);
        registerLoose(info, looseMap);
        if (p.barcode) registerBarcode(p.barcode, info, barcodeMap);
      }
    };
    for (const p of existingProducts) registerExistingProduct(p);

    // v1.51：写库前整体预检（单位、多规格、金额勾稽、零售客户结清），有问题整份拒绝并列出单号/行号
    const preErrors: string[] = [];
    const walkInIds = new Set(existingCustomers.filter((c) => c.isDefaultWalkIn).map((c) => c.id));
    /**
     * v2.2.11：低于进货价的权限闸门挪到写库前的预检里。归代码只在事务内逐单校验：
     * 超过一批（SALES_IMPORT_BATCH_SIZE）的表格，前几批已经落库、库存与欠款已扣，
     * 后面那批才碰到低价行——这时抛 403，用户看到的是「整份导入被拒」，
     * 但前面那几批既没有审计日志也没有部分成功提示，只能自己重传再被拦。
     * 预检阶段就把整个表格判完，有低价行直接 403，一张单都不写；事务内那道校验保留，
     * 防并发调价（预检之后、提交之前别人改了进货价）。
     */
    let belowPurchaseLineNo: number | null = null;
    for (const g of groups) {
      if (existingOrderNos.has(g.orderNo) || g.items.length === 0) continue;
      const isSale = !g.orderNo.startsWith('XST') && !g.orderNo.startsWith('BJD');
      let goods = 0;
      for (const it of g.items) {
        goods = round2(goods + it.amount);
        const key = productIdentityKey({ name: it.productName, spec: it.spec || '', skuCode: it.skuCode, brand: null });
        let match = (it.barcode ? productByBarcodeCache.get(it.barcode) : undefined) || productByIdentityCache.get(key);
        if (!match && !it.barcode) {
          const loose = findLoose(it.productName, it.spec);
          if (loose.ambiguous) { preErrors.push(`第 ${it.rowNo} 行「${it.productName}${it.spec ? ' ' + it.spec : ''}」在商品档案里有 ${loose.ambiguous} 个可能的商品/规格，请填写条形码、规格或编号/货号加以区分`); continue; }
          match = loose.match;
        }
        if (!match) continue; // 新商品会以该行单位为主单位自动建档
        if (match.hasMultiSpec && !match.variantId) preErrors.push(`第 ${it.rowNo} 行「${it.productName}」是多规格商品，请填写规格或规格条码`);
        const preUnit = resolveImportUnit(match.units, match.primaryUnit, it.unit);
        if (!preUnit) {
          preErrors.push(`第 ${it.rowNo} 行「${it.productName}」的单位「${it.unit}」不在商品档案里（可用：${Object.keys(match.units).join('、')}）`);
        } else if (applyLedger && isSale && !canBelowPurchase && belowPurchaseLineNo === null) {
          // 与事务内同一口径：折后基础单位成交价 < 档案进货价（进货价 0 / 未设置不参与判断）
          belowPurchaseLineNo = firstBelowPurchaseLineNo(
            [{
              lineNo: it.rowNo,
              unitPrice: it.unitPrice,
              unitRate: preUnit.rate,
              discountPercent: it.discountPercent,
              purchasePrice: match.purchasePrice,
            }],
            g.discountPercent,
          );
        }
      }
      try {
        const discounted = g.discountedAmount < 0 ? round2(goods * g.discountPercent / 100) : g.discountedAmount;
        const receivable = g.receivableAmount < 0 ? round2(discounted + g.freightAmount) : g.receivableAmount;
        validateSalesImportTotals({ goodsAmount: goods, discountPercent: g.discountPercent, discountedAmount: discounted, freightAmount: g.freightAmount, receivableAmount: receivable, receivedAmount: g.receivedAmount });
        const normalizedCustName = normalizeUniqueName(g.customerName);
        const custId = customerMapCache.get(normalizedCustName);
        if (!custId && inactiveCustomerNames.has(normalizedCustName)) {
          throw new Error(`客户「${g.customerName}」已删除，不能在导入时重复新建同名客户，请先恢复原客户或改用其他客户名称`);
        }
        if (isSale && custId && walkInIds.has(custId) && Math.abs(round2(g.receivedAmount) - receivable) > 0.005) {
          throw new Error(`客户「${g.customerName}」是默认零售客户，必须全额收款（实收应为 ${receivable.toFixed(2)}）；挂账请填写具体客户名称`);
        }
      } catch (err) {
        preErrors.push(`单据 ${g.orderNo}（第 ${g.firstRow} 行起）：${err instanceof Error ? err.message : '金额校验失败'}`);
      }
    }
    // 权限问题优先于数据问题回报：即使表格里还有别的格式错误，没有低价开单权限的账号
    // 改完价格也会被 403 挡住，先告诉他真正的原因（只带行号，不回传进货价）。
    if (belowPurchaseLineNo !== null) {
      return NextResponse.json({ error: new BelowPurchasePriceError(belowPurchaseLineNo).message }, { status: 403 });
    }
    if (preErrors.length) {
      return NextResponse.json({ error: `表格有 ${preErrors.length} 处问题，未导入任何单据，请修改后重新上传：${preErrors.slice(0, 20).join('；')}${preErrors.length > 20 ? '……' : ''}`, rowErrors: preErrors }, { status: 400 });
    }

    let createdOrders = 0;
    let createdItems = 0;
    let skippedOrders = 0;
    let createdCustomers = 0;
    let createdProducts = 0;
    let committedBatches = 0;
    let failedBatch: { index: number; firstOrderNo: string; lastOrderNo: string; error: string } | null = null;
    const warnings: string[] = [];

    for (const [batchIndex, batch] of chunkArray(groups, SALES_IMPORT_BATCH_SIZE).entries()) {
      reportProgress({ phase: 'importing', currentBatch: batchIndex + 1, totalBatches: totalSalesBatches, processed: Math.min(batchIndex * SALES_IMPORT_BATCH_SIZE, groups.length), total: groups.length });
      try {
        const batchResult = await prisma.$transaction(async (tx) => {
          const customerMap = new Map(customerMapCache);
          const customerWalkInMap = new Map(customerWalkInCache);
          const productByIdentity = new Map(productByIdentityCache);
          const productByBarcode = new Map(productByBarcodeCache);
          const productLoose = new Map(Array.from(productLooseCache.entries()).map(([k, v]) => [k, [...v]]));
          const customerPriceWrites = new Map<string, CustomerPriceImportWrite>();
          let batchCreatedOrders = 0;
          let batchCreatedItems = 0;
          let batchSkippedOrders = 0;
          let batchCreatedCustomers = 0;
          let batchCreatedProducts = 0;

          const customerLockName = 'jh-erp:customer-name-unique';
          await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${customerLockName})) IS NULL AS locked`;
          const productLockName = 'jh-erp:product-identity-unique';
          await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${productLockName})) IS NULL AS locked`;

          const batchCustomerNames = Array.from(new Set(batch.map((group) => group.customerName)));
          // v1.38：客户名为密文，`where: { name: { in } }` 会被拦截器改为连接池上的全表解密（每批一次），改为在本事务内经检索索引解析 ID
          // v2.1.91：批内刷新按归一化客户名匹配（与全流程 `customerMap` / 撞库键同一口径）。
          // 旧写法拿原始字符串比：表格里「客户A 」与系统里已提交的「客户A」大小写/首尾空格不同时匹配不上，
          // 这一批就会按「新客户」再建一份同名档案（`normalizeUniqueName` 查重之后才把它当作重复）。
          const wantedKeys = new Set(batchCustomerNames.map(normalizeUniqueName));
          const txCustomerSearchRows = await getCustomerSearchRows(auth.user.tenantSchema, tx);
          const txInactiveCustomerNames = new Set(
            txCustomerSearchRows
              .filter((row) => row.isActive !== true && wantedKeys.has(normalizeUniqueName(row.name)))
              .map((row) => normalizeUniqueName(row.name)),
          );
          const matchedCustomerIds = txCustomerSearchRows
            .filter((row) => row.isActive === true && wantedKeys.has(normalizeUniqueName(row.name)))
            .map((row) => row.id);
          const currentCustomers = matchedCustomerIds.length
            ? await tx.customer.findMany({ where: { id: { in: matchedCustomerIds }, isActive: true }, select: { id: true, name: true, isDefaultWalkIn: true } })
            : [];
          for (const customer of currentCustomers) {
            const key = normalizeUniqueName(customer.name);
            if (!customerMap.has(key)) customerMap.set(key, customer.id);
            customerWalkInMap.set(customer.id, customer.isDefaultWalkIn);
          }

          // v2.2.34：持咨询锁后在事务内重查本批单号，防止 HTTPS 代理超时重试或并发导入
          // 命中已由前一请求提交的单号而抛出 P2002 (sales_orders_order_no_key)。
          const batchOrderNos = batch.map((group) => group.orderNo).filter((no) => !existingOrderNos.has(no));
          const txExistingOrderNos = new Set<string>(existingOrderNos);
          if (batchOrderNos.length > 0) {
            const existingInTx = await tx.salesOrder.findMany({
              where: { orderNo: { in: batchOrderNos } },
              select: { orderNo: true },
            });
            for (const row of existingInTx) txExistingOrderNos.add(row.orderNo);
          }

          const batchBarcodes = Array.from(new Set(batch.flatMap((group) => group.items.map((item) => item.barcode).filter((barcode): barcode is string => Boolean(barcode)))))
            .filter((barcode) => !productByBarcode.has(barcode));
          if (batchBarcodes.length > 0) {
            // Product/variant barcodes are randomized AES-GCM ciphertext. Never filter them in SQL;
            // resolve matching product IDs via the decrypted in-memory search index in this transaction,
            // then load only those matched active rows by ID instead of full-table scanning 100k+ products per batch.
            const wantedBatchBarcodes = new Set(batchBarcodes);
            const matchedBarcodeProductIds = (await getProductSearchRows(auth.user.tenantSchema, tx))
              .filter((row) => row.isActive === true && (
                (row.barcode && wantedBatchBarcodes.has(row.barcode.trim()))
                || row.variants.some((v) => v.barcode && wantedBatchBarcodes.has(v.barcode.trim()))
              ))
              .map((row) => row.id);
            const loadBarcodeChunk = (ids: string[]) => tx.product.findMany({
              where: { id: { in: ids }, isActive: true },
              select: productImportSelect,
            });
            const barcodeProducts: Awaited<ReturnType<typeof loadBarcodeChunk>> = [];
            for (const ids of chunkArray(matchedBarcodeProductIds, 1000)) {
              barcodeProducts.push(...(await loadBarcodeChunk(ids)));
            }
            for (const product of barcodeProducts) registerExistingProduct(product, productByIdentity, productByBarcode, productLoose);
          }

          // ===== v2.1.81 第一遍：只做准备（客户/商品建档 + 整单数据），不写业务表 =====
          // 旧实现一边按 Excel 行序逐条锁 products、一边在同一循环里隐式写 customers（欠款），
          // 与「先锁往来方、再锁商品」的其它路由顺序相反，并发导入/开单会互相等待成死锁。
          // 现在先把本批涉及的客户和商品全部建档、算好整单数据，再统一按全库锁序一次锁齐。
          interface PreparedImportItem {
            lineNo: number;
            productId: string;
            variantId: string | null;
            productName: string;
            spec: string | null;
            skuCode: string | null;
            barcode: string | null;
            unit: string;
            unitRate: number;
            qty: number;
            unitPrice: number;
            discountPercent: number;
            amount: number;
            unitCost: number;
            costAmount: number;
            grossProfit: number;
            remark: string | null;
          }
          const importSetting = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { autoCreateProduct: true } });
          const allowAutoCreateProduct = importSetting?.autoCreateProduct ?? true;

          const prepared: Array<{
            group: ParsedOrderGroup;
            customerId: string;
            orderType: OrderType;
            resolvedItems: PreparedImportItem[];
            /** 与 `resolvedItems` 同下标：Excel 行号（低价闸门报错定位用，不进 Prisma 写入） */
            lineRowNos: number[];
            totalQty: number;
            goodsAmount: number;
            discountedAmount: number;
            receivableAmount: number;
            receivedAmount: number;
            unpaidAmount: number;
            totalCost: number;
            grossProfit: number;
            paymentStatus: PaymentStatus;
            orderDate: Date;
            ledgerAccountId: string | null;
          }> = [];

          for (const g of batch) {
            if (txExistingOrderNos.has(g.orderNo) || g.items.length === 0) {
              batchSkippedOrders++;
              continue;
            }
            txExistingOrderNos.add(g.orderNo);

            // 确保客户存在（持咨询锁后再次核对停用客户，消除预检到写库窗口的 TOCTOU）
            const customerKey = normalizeUniqueName(g.customerName);
            let customerId = customerMap.get(customerKey);
            if (!customerId) {
              if (txInactiveCustomerNames.has(customerKey)) {
                throw new Error(`客户「${g.customerName}」已删除，不能在导入时重复新建同名客户，请先恢复原客户或改用其他客户名称`);
              }
              const newCust = await tx.customer.create({
                data: {
                  name: g.customerName,
                  pinyin: toPinyinInitials(g.customerName),
                  debtBalance: 0,
                },
              });
              customerId = newCust.id;
              customerMap.set(customerKey, customerId);
              customerWalkInMap.set(customerId, false);
              batchCreatedCustomers++;
            }

            const orderType = g.orderNo.startsWith('XST') ? OrderType.RETURN : g.orderNo.startsWith('BJD') ? OrderType.QUOTE : OrderType.SALE;
            // 确保每个明细商品存在
            const resolvedItems: PreparedImportItem[] = [];
            // v2.2.05：与 `resolvedItems` 同下标，逐行记下进货价与 Excel 行号。
            // 这两个值只给「低于进货价」闸门用，不能加进 `PreparedImportItem`——
            // 那个对象最后整份交给 `salesOrderItem.create`，多一个字段 Prisma 就会报 Unknown argument。
            const linePurchasePrices: number[] = [];
            const lineRowNos: number[] = [];
            for (let i = 0; i < g.items.length; i++) {
              const it = g.items[i];
              const identityKey = productIdentityKey({ name: it.productName, spec: it.spec || '', skuCode: it.skuCode, brand: null });
              const barcodeMatch = it.barcode ? productByBarcode.get(it.barcode) : undefined;
              const identityMatch = productByIdentity.get(identityKey);
              if (barcodeMatch && normalizeProductIdentityPart(barcodeMatch.name) !== normalizeProductIdentityPart(it.productName)) throw new Error(`导入行“${it.productName}”的条码“${it.barcode}”属于商品“${barcodeMatch.name}”，已拒绝错配`);
              if (barcodeMatch && it.spec && barcodeMatch.spec && normalizeProductIdentityPart(barcodeMatch.spec) !== normalizeProductIdentityPart(it.spec)) throw new Error(`导入行商品“${it.productName}”的规格“${it.spec}”与条码“${it.barcode}”对应规格“${barcodeMatch.spec}”不一致`);
              if (barcodeMatch && it.skuCode && barcodeMatch.skuCode && normalizeProductIdentityPart(barcodeMatch.skuCode) !== normalizeProductIdentityPart(it.skuCode)) throw new Error(`导入行商品“${it.productName}”的型号与条码“${it.barcode}”对应型号不一致`);
              if (barcodeMatch && identityMatch && (barcodeMatch.id !== identityMatch.id || barcodeMatch.variantId !== identityMatch.variantId)) throw new Error(`导入行商品“${it.productName}”的条码与商品身份匹配结果冲突`);
              let prodInfo = barcodeMatch || identityMatch;
              if (!prodInfo && !it.barcode) {
                const loose = findLoose(it.productName, it.spec, productLoose);
                if (loose.ambiguous) throw new Error(`第 ${it.rowNo} 行「${it.productName}」匹配到多个商品/规格，请填写条形码、规格或编号/货号`);
                prodInfo = loose.match;
              }

              if (!prodInfo) {
                if (!allowAutoCreateProduct) {
                  throw new Error(`第 ${it.rowNo} 行商品「${it.productName}」不存在，系统已关闭自动建档，请先在商品管理中建档后再导入`);
                }
                if (it.barcode && !productByBarcode.has(it.barcode) && inactiveBarcodeOwner.has(it.barcode)) {
                  throw new Error(`第 ${it.rowNo} 行条形码「${it.barcode}」已被停用商品「${inactiveBarcodeOwner.get(it.barcode)}」占用，请先恢复该商品或清空其条形码`);
                }
                const safeBarcode = it.barcode && !productByBarcode.has(it.barcode) ? it.barcode : null;
                const newProd = await tx.product.create({
                  data: {
                    name: it.productName,
                    pinyin: toPinyinInitials(it.productName),
                    spec: it.spec,
                    skuCode: it.skuCode,
                    barcode: safeBarcode,
                    primaryUnit: it.unit.trim() || '件',
                    retailPrice: it.unitPrice,
                    wholesalePrice: it.unitPrice,
                    stockQty: 0,
                  },
                });
                const newUnit = it.unit.trim() || '件';
                // v2.2.05：本次新建档的商品还没有进货价，按 0 处理（不参与低于进货价校验）。
                // 本次自动新建的商品：快照沿用导入行输入值（落库值即输入值）
                prodInfo = { id: newProd.id, cost: 0, purchasePrice: 0, variantId: null, hasMultiSpec: false, name: it.productName.trim(), spec: (it.spec || '').trim(), skuCode: it.skuCode?.trim() || null, brand: null, primaryUnit: newUnit, units: { [newUnit]: 1 }, snapshot: { productName: it.productName, spec: it.spec, skuCode: it.skuCode, barcode: it.barcode } };
                productByIdentity.set(identityKey, prodInfo);
                registerLoose(prodInfo, productLoose);
                if (safeBarcode) registerBarcode(safeBarcode, prodInfo, productByBarcode);
                batchCreatedProducts++;
              }

              if (prodInfo.hasMultiSpec && !prodInfo.variantId) throw new Error(`多规格商品“${it.productName}”必须在导入行中提供可匹配的规格或条码`);

              const resolvedUnit = resolveImportUnit(prodInfo.units, prodInfo.primaryUnit, it.unit);
              if (!resolvedUnit) throw new Error(`第 ${it.rowNo} 行「${it.productName}」的单位「${it.unit}」不在商品档案里（可用：${Object.keys(prodInfo.units).join('、')}）`);
              const baseQty = round2(it.qty * resolvedUnit.rate);
              if (applyLedger && orderType !== OrderType.QUOTE && baseQty <= 0) {
                throw new Error(`第 ${it.rowNo} 行「${it.productName}」换算后出/入库数量必须大于 0`);
              }
              const costAmount = round2(baseQty * prodInfo.cost);
              const grossProfit = round2(it.amount - costAmount);
              // v2.1.97：行级成本与毛利也是 Decimal(12,2) 列（`costAmount` / `grossProfit`）。
              // 数量与单价各自合规、相乘后仍可溢出（间接创建的商品成本从档案带出），
              // 旧代码到 `salesOrderItem.createMany` 才 22003 → 整份导入 500 且不说是哪一行。
              if (exceedsDecimalLimit(costAmount, MAX_DECIMAL_12_2) || exceedsDecimalLimit(grossProfit, MAX_DECIMAL_12_2)) {
                throw new Error(`第 ${it.rowNo} 行「${it.productName}」的成本金额或毛利超出可处理范围（单行上限 ${MAX_DECIMAL_12_2_TEXT}），请拆单或调小数量/单价`);
              }
              resolvedItems.push({
                lineNo: i + 1,
                productId: prodInfo.id,
                variantId: prodInfo.variantId,
                // v2.2.78（N8）：命中已有商品/规格时使用库内真值快照，避免宽松匹配下空白/未登记条码污染快照
                productName: prodInfo.snapshot.productName,
                spec: prodInfo.snapshot.spec,
                skuCode: prodInfo.snapshot.skuCode,
                barcode: prodInfo.snapshot.barcode,
                unit: resolvedUnit.unit,
                unitRate: resolvedUnit.rate,
                qty: it.qty,
                unitPrice: it.unitPrice,
                discountPercent: it.discountPercent,
                amount: it.amount,
                unitCost: prodInfo.cost,
                costAmount,
                grossProfit,
                remark: it.remark,
              });
              linePurchasePrices.push(prodInfo.purchasePrice);
              lineRowNos.push(it.rowNo);
            }

            const totalQty = round2(resolvedItems.reduce((s, x) => s + x.qty, 0));
            // v2.1.98：行数量各自合规，合计仍可能溢出 SalesOrder.totalQty（Decimal(12,2)）
            assertQtyWithinLimit(totalQty, '销售单总数量');
            const goodsAmount = round2(resolvedItems.reduce((s, x) => s + x.amount, 0));
            // v2.2.05：低于进货价开单的权限闸门（与 `POST /api/sales` 共用 `src/lib/below-purchase-guard.ts`）。
            // 勾选「同步扣库存/欠款」时导入的 SALE 单会真的产生销售毛利，逐行核算
            // 「折后基础单位成交价 = 单价 × 行折扣% × 整单折扣% ÷ 换算率」；没有 `sensitive.belowPurchase`
            // 且低于档案进货价（> 0 才比）就整份拒绝。提示里的行号是 Excel 行号，用户能直接定位要改的那行。
            if (applyLedger && orderType === OrderType.SALE && !canBelowPurchase) {
              const belowLineNo = firstBelowPurchaseLineNo(
                resolvedItems.map((item, index) => ({
                  lineNo: lineRowNos[index] ?? item.lineNo,
                  unitPrice: item.unitPrice,
                  unitRate: item.unitRate,
                  discountPercent: item.discountPercent,
                  purchasePrice: linePurchasePrices[index] ?? 0,
                })),
                g.discountPercent,
              );
              if (belowLineNo !== null) throw new BelowPurchasePriceError(belowLineNo);
            }
            const calcDiscounted = round2(goodsAmount * (g.discountPercent / 100));
            const discountedAmount = g.discountedAmount < 0 ? calcDiscounted : g.discountedAmount;
            const calcReceivable = round2(discountedAmount + g.freightAmount);
            const receivableAmount = g.receivableAmount < 0 ? calcReceivable : g.receivableAmount;
            validateSalesImportTotals({ goodsAmount, discountPercent: g.discountPercent, discountedAmount, freightAmount: g.freightAmount, receivableAmount, receivedAmount: g.receivedAmount });
            const isDefaultWalkIn = customerWalkInMap.get(customerId);
            if (isDefaultWalkIn === undefined) throw new Error(`客户不存在：${g.customerName}`);
            const settlement = calculateSalesSettlement({ orderType, status: 'COMPLETED', isDefaultWalkIn, receivableAmount, requestedReceivedAmount: g.receivedAmount });
            if (orderType === OrderType.SALE && isDefaultWalkIn && Math.abs(settlement.receivedAmount - round2(g.receivedAmount)) > 0.005) throw new Error('默认零售客户销售单必须全额结清，导入实收金额与应收金额不一致');
            const receivedAmount = settlement.receivedAmount;
            const unpaidAmount = settlement.unpaidAmount;
            const totalCost = round2(resolvedItems.reduce((s, x) => s + x.costAmount, 0));
            const grossProfit = round2(receivableAmount - g.freightAmount - totalCost);
            // v2.1.97：单行合规、合计仍可能溢出（Decimal(12,2)），落库前再拦一道。
            assertDocumentAmountWithinLimit(totalCost, '成本金额合计');
            assertDocumentAmountWithinLimit(grossProfit, '毛利合计');
            const paymentStatus = settlement.paymentStatus;
            const orderDate = new Date(`${g.orderDate}T12:00:00+08:00`);
            if (Number.isNaN(orderDate.getTime())) throw new Error(`单据 ${g.orderNo} 日期无效`);
            let ledgerAccountId: string | null = null;
            if (applyLedger && orderType !== OrderType.QUOTE && receivedAmount > 0) {
              const account = await tx.fundAccount.findFirst({ where: { isDefault: true, isActive: true }, select: { id: true } });
              if (!account) throw new Error('同步实收/退款流水需要一个有效的默认资金账户');
              ledgerAccountId = account.id;
            }

            prepared.push({
              group: g,
              customerId,
              orderType,
              resolvedItems,
              lineRowNos,
              totalQty,
              goodsAmount,
              discountedAmount,
              receivableAmount,
              receivedAmount,
              unpaidAmount,
              totalCost,
              grossProfit,
              paymentStatus,
              orderDate,
              ledgerAccountId,
            });
          }

          // ===== 统一锁序：主单据（本批不锁，单号唯一由业务保证）→ customers → products → product_variants → fund_accounts =====
          await lockCustomers(tx, prepared.map((entry) => entry.customerId));
          const batchProductIds = sortedUniqueIds(prepared.flatMap((entry) => entry.resolvedItems.map((item) => item.productId)));
          await lockProducts(tx, batchProductIds);
          const batchVariantIds = sortedUniqueIds(prepared.flatMap((entry) => entry.resolvedItems.map((item) => item.variantId)));
          await lockProductVariants(tx, batchVariantIds);
          const batchAccountIds = await lockFundAccounts(tx, prepared.map((entry) => entry.ledgerAccountId));

          // v2.1.89：勾选「同步扣库存/欠款」时，本批落的单据会真的动库存与客户欠款，
          // 因此不允许挂到已软删除（is_active = false）的客户/商品档案上——
          // 档案在列表与对账里都看不到，账就凭空少一笔。持锁后重读 is_active 再判定。
          // 纯历史归档（applyLedger = false）不扣库存/欠款，保持兼容，仍可导入已删除品项。
          // v2.2.12：低价闸门要拿持锁后的最新进货价复核（见第二遍之前的重检）
          const lockedProductPrices = new Map<string, number>();
          const lockedVariantPrices = new Map<string, number>();
          const customerDebtById = new Map<string, number>();
          if (applyLedger) {
            const lockedCustomers = prepared.length > 0
              ? await tx.customer.findMany({
                  where: { id: { in: sortedUniqueIds(prepared.map((entry) => entry.customerId)) } },
                  select: { id: true, name: true, isActive: true, debtBalance: true },
                })
              : [];
            for (const customer of lockedCustomers) {
              const blockReason = ledgerCustomerBlockReason(customer);
              if (blockReason) throw new Error(blockReason);
              customerDebtById.set(customer.id, Number(customer.debtBalance));
            }
            const lockedProducts = batchProductIds.length > 0
              ? await tx.product.findMany({ where: { id: { in: batchProductIds } }, select: { id: true, name: true, isActive: true, purchasePrice: true } })
              : [];
            for (const product of lockedProducts) {
              const blockReason = ledgerProductBlockReason(product);
              if (blockReason) throw new Error(blockReason);
            }
            // v2.2.12：低于进货价闸门要拿持锁后的最新进货价复核（见下方第二遍之前的重检），
            // 这里把 product / product_variants 的 purchasePrice 一并读出来。
            for (const product of lockedProducts) lockedProductPrices.set(product.id, Number(product.purchasePrice ?? 0));
            if (batchVariantIds.length > 0) {
              const lockedVariants = await tx.productVariant.findMany({
                where: { id: { in: batchVariantIds } },
                select: { id: true, purchasePrice: true },
              });
              for (const variant of lockedVariants) lockedVariantPrices.set(variant.id, Number(variant.purchasePrice ?? 0));
            }
          }

          // 锁后一次性读出库存与账户余额，第二遍全部基于内存值推进（不再逐行取锁）
          const ledgerSetting = applyLedger
            ? await tx.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } })
            : null;
          const stockByProduct = new Map<string, { qty: number; hasMultiSpec: boolean }>();
          if (batchProductIds.length > 0) {
            const rows = await tx.product.findMany({ where: { id: { in: batchProductIds } }, select: { id: true, stockQty: true, hasMultiSpec: true } });
            for (const row of rows) stockByProduct.set(row.id, { qty: Number(row.stockQty), hasMultiSpec: row.hasMultiSpec });
          }
          const stockByVariant = new Map<string, { productId: string; qty: number; isDisabled: boolean }>();
          if (batchVariantIds.length > 0) {
            const rows = await tx.productVariant.findMany({ where: { id: { in: batchVariantIds } }, select: { id: true, productId: true, stockQty: true, isDisabled: true } });
            for (const row of rows) stockByVariant.set(row.id, { productId: row.productId, qty: Number(row.stockQty), isDisabled: row.isDisabled });
          }
          const accountById = new Map<string, { id: string; isActive: boolean; balance: number }>();
          if (batchAccountIds.length > 0) {
            const rows = await tx.fundAccount.findMany({ where: { id: { in: batchAccountIds } }, select: { id: true, isActive: true, balance: true } });
            for (const row of rows) accountById.set(row.id, { id: row.id, isActive: row.isActive, balance: Number(row.balance) });
          }

          // v2.2.12：低于进货价闸门必须在持锁、按最新档案价重跑一遍。
          // 旧代码只在第一遍（锁前）用预加载的 purchasePrice 判过一次：预加载到锁之间别人改了进货价，
          // 无 `sensitive.belowPurchase` 的账号就能拿旧的低价把单据导进去（TOCTOU）。
          // 多规格取持锁后读到的 `variant.purchasePrice`，单规格取 `product.purchasePrice`。
          if (applyLedger && !canBelowPurchase) {
            for (const entry of prepared) {
              if (entry.orderType !== OrderType.SALE) continue;
              const belowLineNo = firstBelowPurchaseLineNo(
                entry.resolvedItems.map((item, index) => ({
                  lineNo: entry.lineRowNos[index] ?? item.lineNo,
                  unitPrice: item.unitPrice,
                  unitRate: item.unitRate,
                  discountPercent: item.discountPercent,
                  purchasePrice: (item.variantId ? lockedVariantPrices.get(item.variantId) : lockedProductPrices.get(item.productId)) ?? 0,
                })),
                entry.group.discountPercent,
              );
              if (belowLineNo !== null) throw new BelowPurchasePriceError(belowLineNo);
            }
          }

          // ===== 第二遍：创建单据并应用库存/欠款/资金流水 =====
          // v2.2.63 (L1): 导入业务员姓名按本账套启用账号匹配，未命中回退为当前导入人，保证 ID 与姓名一致
          const activeSalespeople = await tx.user.findMany({
            where: { isActive: true },
            select: { id: true, name: true, username: true },
          });
          const salespersonByName = new Map<string, { id: string; name: string }>();
          for (const u of activeSalespeople) {
            const n = u.name.trim();
            if (n && !salespersonByName.has(n)) salespersonByName.set(n, { id: u.id, name: u.name });
            const un = u.username.trim();
            if (un && !salespersonByName.has(un)) salespersonByName.set(un, { id: u.id, name: u.name });
          }

          for (const entry of prepared) {
            const { group: g, customerId, orderType, resolvedItems, totalQty, goodsAmount, discountedAmount, receivableAmount, receivedAmount, unpaidAmount, totalCost, grossProfit, paymentStatus, orderDate, ledgerAccountId } = entry;
            const matchedSp = g.salespersonName ? salespersonByName.get(g.salespersonName.trim()) : undefined;

            const order = await tx.salesOrder.create({
              data: {
                orderNo: g.orderNo,
                orderType,
                status: OrderStatus.COMPLETED,
                ledgerApplied: applyLedger,
                orderDate,
                customerId,
                customerName: g.customerName,
                salespersonId: matchedSp?.id ?? auth.user.userId,
                salespersonName: matchedSp?.name ?? auth.user.name,
                creatorId: auth.user.userId,
                creatorName: auth.user.name,
                totalQty,
                goodsAmount,
                discountPercent: g.discountPercent,
                discountedAmount,
                freightAmount: g.freightAmount,
                receivableAmount,
                receivedAmount,
                unpaidAmount,
                costAmount: totalCost,
                grossProfit,
                paymentStatus,
                accountId: ledgerAccountId,
                invoiceStatus: g.invoiceStatus,
                remark: g.remark,
                items: { create: resolvedItems },
              },
            });

            // 在内存中合并本批同一客户/商品组合，事务末尾用一次批量 upsert 写入历史价。
            for (const it of (orderType === OrderType.SALE ? resolvedItems : [])) {
              const basePrice = toBaseUnitPrice(it.unitPrice, it.unitRate);
              recordCustomerPriceImportWrite(customerPriceWrites, {
                customerId,
                productId: it.productId,
                variantKey: customerPriceVariantKey(it.variantId),
                lastSalePrice: basePrice,
                lastDiscount: it.discountPercent,
                minSalePrice: basePrice,
                maxSalePrice: basePrice,
              });
            }

            if (applyLedger && orderType !== OrderType.QUOTE) {
              const stockSign = orderType === OrderType.RETURN ? 1 : -1;
              for (const item of resolvedItems) {
                const productState = stockByProduct.get(item.productId);
                if (!productState) throw new Error(`商品不存在：${item.productId}`);
                if (productState.hasMultiSpec && !item.variantId) throw new Error(`多规格商品“${item.productName}”缺少规格 ID`);
                if (!productState.hasMultiSpec && item.variantId) throw new Error(`单规格商品“${item.productName}”不能关联规格 ID`);
                const changeQty = round2(round2(item.qty * item.unitRate) * stockSign);
                if (changeQty === 0) throw new Error(`商品“${item.productName}”换算后出/入库数量必须大于 0`);
                // v2.1.97：`InventoryLog.changeQty` 是 Decimal(12,2)；数量与换算率各自合规、相乘后仍可溢出。
                if (exceedsDecimalLimit(changeQty, MAX_DECIMAL_12_2)) {
                  throw new Error(`商品“${item.productName}”的本次出/入库数量（${changeQty}）超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
                }
                if (item.variantId) {
                  const variantState = stockByVariant.get(item.variantId);
                  if (!variantState || variantState.productId !== item.productId || variantState.isDisabled) throw new Error(`商品“${item.productName}”对应的规格不存在或已停用`);
                  const beforeQty = round2(variantState.qty);
                  const afterQty = round2(beforeQty + changeQty);
                  if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${item.spec || item.productName}”入库后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
                  if (stockSign < 0 && ledgerSetting?.allowNegativeStock === false && afterQty < 0) throw new Error(`规格“${item.spec || item.productName}”库存不足，不能导入出库`);
                  await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });
                  stockByVariant.set(item.variantId, { ...variantState, qty: afterQty });
                  await tx.inventoryLog.create({ data: { productId: item.productId, variantId: item.variantId, changeQty, beforeQty, afterQty, unitCost: item.unitCost, bizType: orderType === OrderType.RETURN ? InventoryBizType.RETURN : InventoryBizType.SALE, bizId: order.id, bizNo: g.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `导入${orderType === OrderType.RETURN ? '退货入库' : '销售出库'} (${g.customerName})` } });
                  const variants = await tx.productVariant.findMany({ where: { productId: item.productId }, select: { stockQty: true } });
                  const parentQty = sumMoney(variants.map((row) => row.stockQty));
                  // v2.1.97：多规格父档案库存是各规格之和，合计也可能是溢出值。
                  if (exceedsDecimalLimit(parentQty, MAX_DECIMAL_12_2)) {
                    throw new Error(`多规格商品“${item.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小各规格库存后再导入`);
                  }
                  await tx.product.update({ where: { id: item.productId }, data: { stockQty: parentQty } });
                  stockByProduct.set(item.productId, { ...productState, qty: parentQty });
                } else {
                  const beforeQty = round2(productState.qty);
                  const afterQty = round2(beforeQty + changeQty);
                  if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`商品“${item.productName}”入库后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
                  if (stockSign < 0 && ledgerSetting?.allowNegativeStock === false && afterQty < 0) throw new Error(`商品“${item.productName}”库存不足，不能导入出库`);
                  await tx.product.update({ where: { id: item.productId }, data: { stockQty: afterQty } });
                  stockByProduct.set(item.productId, { ...productState, qty: afterQty });
                  await tx.inventoryLog.create({ data: { productId: item.productId, changeQty, beforeQty, afterQty, unitCost: item.unitCost, bizType: orderType === OrderType.RETURN ? InventoryBizType.RETURN : InventoryBizType.SALE, bizId: order.id, bizNo: g.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `导入${orderType === OrderType.RETURN ? '退货入库' : '销售出库'} (${g.customerName})` } });
                }
              }

              const debtDelta = orderType === OrderType.RETURN ? -unpaidAmount : unpaidAmount;
              if (debtDelta !== 0) {
                const currentDebt = customerDebtById.get(customerId);
                if (currentDebt !== undefined) {
                  const nextDebt = round2(currentDebt + debtDelta);
                  if (exceedsDecimalLimit(nextDebt, MAX_DECIMAL_12_2)) {
                    throw new Error(`客户“${g.customerName}”累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
                  }
                  customerDebtById.set(customerId, nextDebt);
                }
                await tx.customer.update({ where: { id: customerId }, data: { debtBalance: { increment: debtDelta } } });
              }

              if (receivedAmount > 0) {
                if (!ledgerAccountId) throw new Error('同步实收/退款流水需要一个有效的默认资金账户');
                const account = accountById.get(ledgerAccountId);
                if (!account?.isActive) throw new Error('默认资金账户不存在或已停用');
                const isReturn = orderType === OrderType.RETURN;
                const nextBalance = round2(account.balance + (isReturn ? -receivedAmount : receivedAmount));
                if (isReturn && nextBalance < 0) throw new Error('默认资金账户余额不足，不能同步退货退款');
                if (!isReturn && exceedsDecimalLimit(nextBalance, MAX_DECIMAL_12_2)) throw new Error(`默认资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
                accountById.set(account.id, { ...account, balance: nextBalance });
                await tx.fundAccount.update({ where: { id: account.id }, data: { balance: isReturn ? { decrement: receivedAmount } : { increment: receivedAmount } } });
                await tx.fundFlow.create({
                  data: {
                    flowNo: await generateDocNo(tx, isReturn ? 'FKD' : 'SKD', orderDate),
                    flowType: isReturn ? FundFlowType.SALE_REFUND : FundFlowType.SALE_RECEIPT,
                    status: OrderStatus.COMPLETED,
                    direction: isReturn ? FundDirection.OUT : FundDirection.IN,
                    accountId: account.id,
                    amount: receivedAmount,
                    customerId,
                    salesOrderId: order.id,
                    bizDate: orderDate,
                    operatorId: auth.user.userId,
                    operatorName: auth.user.name,
                    remark: `${g.orderNo} 导入随单${isReturn ? '退款' : '收款'}`,
                  },
                });
              }
            }

            batchCreatedOrders++;
            batchCreatedItems += resolvedItems.length;
          }

          await flushCustomerPriceBatch(tx, Array.from(customerPriceWrites.values()));
          return {
            createdOrders: batchCreatedOrders,
            createdItems: batchCreatedItems,
            skippedOrders: batchSkippedOrders,
            createdCustomers: batchCreatedCustomers,
            createdProducts: batchCreatedProducts,
            customerMap,
            customerWalkInMap,
            productByIdentity,
            productByBarcode,
            productLoose,
          };
        }, {
          maxWait: SALES_IMPORT_TRANSACTION_MAX_WAIT_MS,
          timeout: SALES_IMPORT_TRANSACTION_TIMEOUT_MS,
        });

        createdOrders += batchResult.createdOrders;
        createdItems += batchResult.createdItems;
        skippedOrders += batchResult.skippedOrders;
        createdCustomers += batchResult.createdCustomers;
        createdProducts += batchResult.createdProducts;
        customerMapCache = batchResult.customerMap;
        customerWalkInCache = batchResult.customerWalkInMap;
        productByIdentityCache = batchResult.productByIdentity;
        productByBarcodeCache = batchResult.productByBarcode;
        productLooseCache = batchResult.productLoose;
        for (const group of batch) existingOrderNos.add(group.orderNo);
        committedBatches++;
        reportProgress({ phase: 'importing', currentBatch: batchIndex + 1, totalBatches: totalSalesBatches, processed: Math.min((batchIndex + 1) * SALES_IMPORT_BATCH_SIZE, groups.length), total: groups.length });
      } catch (err) {
        // v2.2.05：低于进货价属于权限问题——整份表格都不该写入，也不能报告成「第 N 批失败、重传即可」（重传还是同样结果）。
        // v2.2.11：只有「第一批就撞上」时才整份 403（那时确实一张单都没落库）。
        // 预检之后、提交之前有人把进货价调上去了（并发调价）这种窄窗口里，前面已经有批次提交过——
        // 这时抛 403 就会把已落库的批次藏起来（既没有审计日志也没有部分成功回报），
        // 改走下面的 failedBatch 分支：207 + 审计日志如实交代已提交几批、哪批失败。
        if (err instanceof BelowPurchasePriceError && committedBatches === 0) throw err;
        failedBatch = {
          index: batchIndex + 1,
          firstOrderNo: batch[0]?.orderNo || '',
          lastOrderNo: batch[batch.length - 1]?.orderNo || '',
          error: safeErrorMessage(err, '未知数据库错误'),
        };
        break;
      }
    }

    const auditSummary = `Excel 导入销售单（${file.name}）：导入 ${createdOrders} 单（共 ${createdItems} 行明细），跳过重复 ${skippedOrders} 单（自动新建客户 ${createdCustomers} 家、商品 ${createdProducts} 个，同步扣库存/欠款=${applyLedger}），已提交 ${committedBatches} 批${failedBatch ? `，第 ${failedBatch.index} 批失败` : ''}`;
    try {
      await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'SALES_IMPORT',
      entityType: 'SalesOrder',
      ipAddress: ip,
        summary: auditSummary,
      });
    } catch (auditErr) {
      console.error('Sales import audit log error:', auditErr);
    }

    if (failedBatch) {
      const partial = committedBatches > 0;
      return NextResponse.json({
        partial,
        created: createdOrders,
        createdItems,
        skipped: skippedOrders,
        createdCustomers,
        createdProducts,
        committedBatches,
        failedBatch,
        remainingOrders: Math.max(0, groups.length - (failedBatch.index - 1) * SALES_IMPORT_BATCH_SIZE),
        retryable: true,
        retryHint: '已成功批次保留；重新上传同一文件时，重复单据编号会自动跳过。请先处理失败原因后重传。',
        error: `第 ${failedBatch.index} 批（${failedBatch.firstOrderNo} 至 ${failedBatch.lastOrderNo}）导入失败：${failedBatch.error}`,
      }, { status: partial ? 207 : 400 });
    }

    return NextResponse.json({
      partial: false,
      created: createdOrders,
      createdItems,
      skipped: skippedOrders,
      createdCustomers,
      createdProducts,
      committedBatches,
      warnings: warnings.slice(0, 20),
    });
  } catch (err) {
    // v2.2.05：低于进货价的权限闸门 → 403（与 `POST /api/sales` 一致），文案只带行号、不回传进货价。
    if (err instanceof BelowPurchasePriceError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 413 });
    }
    if (err instanceof XlsxLimitError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    console.error('Sales import error:', err);
    return NextResponse.json(
      // v2.1.93：原始 err.message 会带出 Excel 解析器/数据库的内部细节，统一过滤后再回给前端。
      { error: `导入失败：${safeErrorMessage(err, '销售单 Excel 解析失败')}` },
      { status: 400 }
    );
  }
    };

    // v2.2.62：`?async=1` 时只做鉴权、权限与文件接收校验，立刻返回 202 + jobId，
    // 解析/预校验/分批写库在后台继续并实时更新任务进度；默认仍同步执行以兼容既有调用方与 E2E。
    if (req.nextUrl.searchParams.get('async') === '1') {
      // 同步释放读体窗口预占位并立即做最终并发核验与建任务（无 await 间隙，原子交接）
      importSlot.release();
      importSlot = null;
      const concurrency = checkImportJobConcurrency(auth.user.tenantSchema);
      if (!concurrency.allowed) {
        return NextResponse.json({ error: concurrency.error }, { status: 429, headers: { 'Cache-Control': 'no-store' } });
      }
      const job = createImportJob({
        kind: 'sales',
        tenantSchema: auth.user.tenantSchema,
        userId: auth.user.userId,
        fileName: file.name,
      });
      setImmediate(() => {
        void runImportJob(job.jobId, async () => {
          const response = await runSalesImport((patch) => updateImportJobProgress(job.jobId, patch));
          const body = await response.json().catch(() => ({}));
          return { httpStatus: response.status, body };
        });
      });
      return NextResponse.json({ jobId: job.jobId, status: 'queued' }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }

    // 必须在 try 内 await：若直接 return 未 await 的 Promise，finally 会立即执行并在同步导入开始前就释放槽位。
    return await runSalesImport(() => {});
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 413 });
    }
    console.error('Sales import request error:', err);
    return NextResponse.json(
      { error: `导入失败：${safeErrorMessage(err, '销售单 Excel 解析失败')}` },
      { status: 400 }
    );
  } finally {
    importSlot?.release();
  }
}
