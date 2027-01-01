import { safeErrorMessage } from '@/lib/api-error';
import { round2, sumMoney } from '@/lib/money';
import { NextRequest, NextResponse } from 'next/server';
import { readFormDataWithLimit, RequestBodyTooLargeError, XLSX_IMPORT_MAX_FILE_BYTES, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES } from '@/lib/request-body-limit';
import { assertWorksheetWithinLimits, loadGuardedXlsxWorkbook, XlsxLimitError } from '@/lib/xlsx-guard';
import { addRangeValidation } from '@/lib/import-helpers';
import ExcelJS from 'exceljs';
import { InventoryBizType, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { multiSpecParentKey, productIdentityKey, productIdentityKeys } from '@/lib/product-identity';
import { normalizeBarcode } from '@/lib/barcode-normalize';
import { assertBarcodeValuesReadable, BarcodeDataIntegrityError } from '@/lib/barcode-guard';
import { calculateWeightedVariantCost } from '@/lib/product-cost';
import { hasForbiddenNegativeStock } from '@/lib/product-stock-validation';
import { lockProductVariants, lockProducts } from '@/lib/row-locks';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_4, MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { acquireImportReservation, checkImportJobConcurrency, createImportJob, runImportJob, updateImportJobProgress, type ImportJobProgressPatch } from '@/lib/import-jobs';

function collectBarcodeValues(value: unknown, key = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => collectBarcodeValues(item));
  if (!value || typeof value !== 'object') return key.toLowerCase().includes('barcode') && typeof value === 'string' && value.trim() ? [value.trim()] : [];
  return Object.entries(value as Record<string, unknown>).flatMap(([childKey, child]) => collectBarcodeValues(child, childKey));
}

function assertProductBarcodeValuesReadable(product: {
  barcode?: unknown;
  multiUnits?: unknown;
  variants?: Array<{ barcode?: unknown; subPrices?: unknown }>;
}): void {
  assertBarcodeValuesReadable([
    product.barcode,
    ...collectBarcodeValues(product.multiUnits),
    ...(product.variants || []).flatMap((variant) => [variant.barcode, ...collectBarcodeValues(variant.subPrices)]),
  ]);
}

const MAX_IMPORT_SIZE = XLSX_IMPORT_MAX_FILE_BYTES; // 20MB

function cellText(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('result' in val && val.result !== undefined && val.result !== null) return String(val.result).trim();
    if ('richText' in val && Array.isArray(val.richText)) return val.richText.map((r) => r.text).join('').trim();
  }
  return String(val).trim();
}


/**
 * GET /api/products/import?template=1 -> 下载标准商品导入模板（含单规格与多规格/多单位示例）
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'products.import');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  if (req.nextUrl.searchParams.get('template') !== '1') {
    return NextResponse.json({ error: '无效请求' }, { status: 400 });
  }

  // v1.51：模板与当前商品档案一致——最多 2 个辅单位、开单默认单位、自定义价、预警下限；附填写说明
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('商品导入模板');
  ws.columns = [
    { header: '商品名称（必填）', key: 'name', width: 24 },
    { header: '编号/货号（型号）', key: 'skuCode', width: 16 },
    { header: '税收分类编码', key: 'taxCode', width: 22 },
    { header: '规格', key: 'spec', width: 12 },
    { header: '多规格名称', key: 'specLabel', width: 11 },
    { header: '规格值', key: 'specValue', width: 11 },
    { header: '主单位', key: 'primaryUnit', width: 8 },
    { header: '辅单位', key: 'subUnit', width: 8 },
    { header: '换算率', key: 'unitRate', width: 8 },
    { header: '辅单位2', key: 'subUnit2', width: 8 },
    { header: '换算率2', key: 'unitRate2', width: 8 },
    { header: '默认销售单位', key: 'defaultSalesUnit', width: 12 },
    { header: '默认进货单位', key: 'defaultPurchaseUnit', width: 12 },
    { header: '条形码（主单位）', key: 'barcode', width: 17 },
    { header: '条形码（辅单位）', key: 'barcodeSub', width: 17 },
    { header: '条形码（辅单位2）', key: 'barcodeSub2', width: 17 },
    { header: '进货价（主单位）', key: 'purchasePrice', width: 14 },
    { header: '批发价（主单位）', key: 'wholesalePrice', width: 14 },
    { header: '零售价（主单位）', key: 'retailPrice', width: 14 },
    { header: '自定义价', key: 'customPrice', width: 10 },
    { header: '进货价（辅单位）', key: 'purchasePriceSub', width: 14 },
    { header: '批发价（辅单位）', key: 'wholesalePriceSub', width: 14 },
    { header: '零售价（辅单位）', key: 'retailPriceSub', width: 14 },
    { header: '进货价（辅单位2）', key: 'purchasePriceSub2', width: 15 },
    { header: '批发价（辅单位2）', key: 'wholesalePriceSub2', width: 15 },
    { header: '零售价（辅单位2）', key: 'retailPriceSub2', width: 15 },
    { header: '当前库存', key: 'stockQty', width: 10 },
    { header: '当前成本', key: 'costPrice', width: 10 },
    { header: '预警下限', key: 'minStock', width: 10 },
    { header: '商品类别', key: 'category', width: 12 },
    { header: '品牌', key: 'brand', width: 10 },
    { header: '供应商', key: 'supplierName', width: 14 },
    { header: '重量', key: 'weight', width: 9 },
    { header: '产地', key: 'origin', width: 10 },
    { header: '备注', key: 'remark', width: 22 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF2FA' } };
  ws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE2E2' } };
  ws.views = [{ state: 'frozen', ySplit: 1, xSplit: 1 }];
  for (const key of ['skuCode', 'taxCode', 'barcode', 'barcodeSub', 'barcodeSub2']) ws.getColumn(key).numFmt = '@';

  // 示例 1：单规格 + 1 个辅单位（导入时示例行自动跳过）
  ws.addRow({ name: '小炒锅（单规格示例）', skuCode: 'CG-32', taxCode: '1080424000000000000', spec: '32CM', primaryUnit: '口', subUnit: '箱', unitRate: 10, defaultSalesUnit: '口', defaultPurchaseUnit: '箱', barcode: '2026000000001', barcodeSub: '2026000000018', purchasePrice: 28, wholesalePrice: 42, retailPrice: 55, purchasePriceSub: 270, wholesalePriceSub: 400, stockQty: 20, costPrice: 28, minStock: 5, category: '厨具', brand: '恒昌', remark: '示例行导入时自动跳过' });
  // 示例 2：多规格 + 2 个辅单位（1 套 = 6 节，1 箱 = 24 节）
  const multiExamples = [
    { val: '35CM', bc: '2023040805815', subBc: '2023040805822', pur: 12.5, wh: 25, ret: 35, stock: 10 },
    { val: '40CM', bc: '2023040805839', subBc: '2023040805846', pur: 16, wh: 32, ret: 45, stock: 8 },
  ];
  for (const ex of multiExamples) {
    ws.addRow({ name: '不锈钢蒸笼（多规格示例）', taxCode: '1080424000000000000', specLabel: '尺寸', specValue: ex.val, primaryUnit: '节', subUnit: '套', unitRate: 6, subUnit2: '箱', unitRate2: 24, defaultSalesUnit: '套', defaultPurchaseUnit: '箱', barcode: ex.bc, barcodeSub: ex.subBc, purchasePrice: ex.pur, wholesalePrice: ex.wh, retailPrice: ex.ret, stockQty: ex.stock, costPrice: ex.pur, category: '厨具', brand: '恒昌', remark: '辅单位价格留空 = 按主单位价 × 换算率' });
  }
  // 用区域数据验证，不预先生成空行
  for (const col of ['I', 'K']) addRangeValidation(ws, `${col}2:${col}3000`, { type: 'decimal', operator: 'greaterThan', formulae: [0], allowBlank: true, showErrorMessage: true, errorTitle: '换算率', error: '请输入大于 0 的数字' });
  for (const col of ['Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'AA', 'AB', 'AC']) addRangeValidation(ws, `${col}2:${col}3000`, { type: 'decimal', operator: 'greaterThanOrEqual', formulae: [0], allowBlank: true, showErrorMessage: true, errorTitle: '数字', error: '请输入不小于 0 的数字' });
  const help = wb.addWorksheet('填写说明');
  help.columns = [{ header: '项目', key: 'k', width: 22 }, { header: '说明', key: 'v', width: 96 }];
  help.getRow(1).font = { bold: true };
  [
    ['必填', '只有「商品名称」必填。主单位留空按「件」。'],
    ['单规格商品', '「多规格名称」「规格值」留空，规格写在「规格」列。'],
    ['多规格商品', '一个规格一行，「商品名称」保持一致；「多规格名称」填尺寸 / 型号 / 颜色等，「规格值」填该行的规格。同名多行会合并成一个多规格商品。'],
    ['多单位', '最多 2 个辅单位：「辅单位」+「换算率」（1 辅单位 = 多少主单位），需要第二个时再填「辅单位2」+「换算率2」。换算率也可写成「1套=6节」。填了辅单位就必须填换算率；三个单位不能重名。'],
    ['开单默认单位', '「默认销售单位」「默认进货单位」只能填本行的主单位或辅单位；留空 = 主单位。'],
    ['价格', '价格不能为负数，最多两位小数。辅单位价格留空 = 开单时按「主单位价 × 换算率」自动计算。进货价、成本只有管理员导入时才写入。'],
    ['编号/货号', '「编号/货号（型号）」对应商品编辑页的「编号/货号」。注意：旧版导出表里名为「编号/货号」的列会按税收分类编码导入。'],
    ['库存', '新商品的「当前库存」作为期初库存并记库存流水；选择「覆盖更新」时，已有单规格商品的库存会被改成表里的数并记一笔盘点调整。「预警下限」填写后自动开启库存预警。'],
    ['条形码', '所有条码（主单位、辅单位、辅单位2）在表内和系统里都不能重复，冲突时整份拒绝并提示行号。'],
    ['出错处理', '任何一行有错（数字格式、缺换算率、单位重名、默认单位不对），整份表格都不会导入，并列出出错行号。'],
    ['示例行', '名称带「（单规格示例）」「（多规格示例）」的行导入时自动跳过。'],
  ].forEach(([k, v]) => help.addRow({ k, v }));
  help.getColumn('v').alignment = { wrapText: true, vertical: 'top' };

  const buf = await wb.xlsx.writeBuffer();
  return new NextResponse(Buffer.from(buf), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('商品导入标准模板（支持多规格）.xlsx')}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

interface ParsedMultiSpecRow {
  rowNo: number;
  name: string;
  specLabel: string;
  specName: string;
  skuCode: string | null;
  taxCode: string | null;
  barcode: string | null;
  subBarcode: string | null;
  primaryUnit: string;
  subUnit: string | null;
  subRate: number;
  purchasePrice: number;
  wholesalePrice: number;
  retailPrice: number;
  customPrice: number;
  purchasePriceSub: number;
  wholesalePriceSub: number;
  retailPriceSub: number;
  /** v1.51：第二个辅单位 */
  subUnit2: string | null;
  subRate2: number;
  subBarcode2: string | null;
  purchasePriceSub2: number;
  wholesalePriceSub2: number;
  retailPriceSub2: number;
  defaultSalesUnit: string | null;
  defaultPurchaseUnit: string | null;
  minStock: number | null;
  stockQty: number;
  rawCost: number;
  costPrice: number;
  category: string | null;
  supplierName: string | null;
  brand: string | null;
  weight: string | null;
  origin: string | null;
  remark: string | null;
}

/**
 * POST /api/products/import
 * 兼容：
 * 1) 本系统标准模板（含单规格与多规格/多单位）
 * 2) 38 列全量商品导出表（支持 5000+ 行批量导入、多规格自动归组，且自动将旧「编号/货号」映射到「税收分类编码」）
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'products.import');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  // 进货价与成本价拆成两个敏感权限（hasPermission 对 ADMIN 恒真，与商品新建/编辑口径一致）：
  // 有 sensitive.purchasePrice 可维护进货价，有 sensitive.costPrice 才可维护成本，互不代偿。
  const canWritePurchasePrice = hasPermission(auth.user, 'sensitive.purchasePrice');
  const canWriteCostPrice = hasPermission(auth.user, 'sensitive.costPrice');
  const ip = getClientIp(req);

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
    const duplicateMode = (formData.get('mode') as string) || 'skip'; // skip | update

    if (!(file instanceof File)) {
      return NextResponse.json({ error: '请先选择要导入的 .xlsx 文件' }, { status: 400 });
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

    // v2.2.62：解析、全表预校验与批量写库抽成可复用执行体；同步模式（默认）与异步模式共用同一套逻辑。
    const runProductsImport = async (reportProgress: (patch: ImportJobProgressPatch) => void): Promise<NextResponse> => {
    try {
    reportProgress({ phase: 'parsing' });
    const wb = new ExcelJS.Workbook();
    await loadGuardedXlsxWorkbook(wb, buffer);
    const ws = wb.getWorksheet('商品导入模板') || wb.getWorksheet('商品') || wb.worksheets[0];
    if (ws) assertWorksheetWithinLimits(ws);
    if (!ws) {
      return NextResponse.json({ error: 'Excel 中未找到有效工作表' }, { status: 400 });
    }
    const stockSettings = await prisma.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
    const allowNegativeStock = stockSettings?.allowNegativeStock ?? true;

    const maxScanCol = Math.min(ws.columnCount || 45, 60);
    let headerRow = 1;
    let dataStartRow = 2;

    const r1Texts: string[] = [];
    const r2Texts: string[] = [];
    const r3Texts: string[] = [];
    for (let c = 1; c <= maxScanCol; c++) {
      r1Texts[c] = cellText(ws.getRow(1).getCell(c).value);
      r2Texts[c] = ws.rowCount >= 2 ? cellText(ws.getRow(2).getCell(c).value) : '';
      r3Texts[c] = ws.rowCount >= 3 ? cellText(ws.getRow(3).getCell(c).value) : '';
    }

    const isMultiRowHeader =
      r2Texts.some((t) => t.includes('商品名称')) ||
      r1Texts.some((t) => t === '基本信息' || t === '商品分类');

    if (isMultiRowHeader) {
      headerRow = 2;
      const hasRow3Sub = r3Texts.some((t) => t === '主单位' || t === '辅单位');
      dataStartRow = hasRow3Sub ? 4 : 3;
    }

    const colIdx: Record<string, number> = {};
    let currentGroupR1 = '';
    let currentGroupR2 = '';

    for (let c = 1; c <= maxScanCol; c++) {
      const h1 = r1Texts[c];
      const h2 = isMultiRowHeader ? r2Texts[c] : h1;
      const h3 = isMultiRowHeader && dataStartRow === 4 ? r3Texts[c] : '';
      if (h1) currentGroupR1 = h1;
      if (h2) currentGroupR2 = h2;

      if (h2.includes('商品名称')) colIdx.name = c;
      else if (h2 === '税收分类编码') colIdx.taxCode = c;
      else if (h2 === '编号/货号（型号）' || h2 === '货号（型号）' || h2 === '型号' || h2 === '商品型号' || h2.toLowerCase() === 'model') colIdx.skuCode = c;
      else if (h2 === '辅单位2') colIdx.subUnit2 = c;
      else if (h2 === '换算率2') colIdx.unitRate2 = c;
      else if (h2 === '条形码（辅单位2）') colIdx.barcodeSub2 = c;
      else if (h2 === '进货价（辅单位2）') colIdx.purchasePriceSub2 = c;
      else if (h2 === '批发价（辅单位2）') colIdx.wholesalePriceSub2 = c;
      else if (h2 === '零售价（辅单位2）') colIdx.retailPriceSub2 = c;
      else if (h2 === '默认销售单位') colIdx.defaultSalesUnit = c;
      else if (h2 === '默认进货单位') colIdx.defaultPurchaseUnit = c;
      else if (h2 === '预警下限' || h2 === '最低库存' || h2 === '库存预警下限') colIdx.minStock = c;
      else if (h2.includes('编号') || h2.includes('货号')) colIdx.legacyCode = c;
      else if (h2 === '规格') colIdx.spec = c;
      else if (h2 === '多规格' || h2 === '多规格名称') colIdx.specLabel = c;
      else if (h2 === '规格值' || h2 === '规格1内容') colIdx.specVal1 = c;
      else if (h2 === '规格2内容') colIdx.specVal2 = c;
      else if (h2 === '规格3内容') colIdx.specVal3 = c;
      else if (h2 === '规格4内容') colIdx.specVal4 = c;
      else if (h2 === '规格5内容') colIdx.specVal5 = c;
      else if (h2 === '条形码（主单位）') colIdx.barcodeMain = c;
      else if (h2 === '条形码（辅单位）') colIdx.barcodeSub = c;
      else if (h2 === '条形码' && !colIdx.barcode) colIdx.barcode = c;
      else if (currentGroupR1 === '条形码' && h2 === '主单位') colIdx.barcodeMain = c;
      else if (currentGroupR1 === '条形码' && h2 === '辅单位') colIdx.barcodeSub = c;
      else if (h2 === '主单位' && currentGroupR1 !== '条形码' && currentGroupR1 !== '价格' && !colIdx.unit) colIdx.unit = c;
      else if (h2 === '单位' && currentGroupR1 !== '条形码' && currentGroupR1 !== '价格' && !colIdx.unit) colIdx.unit = c;
      else if (h2 === '辅单位' && currentGroupR1 !== '条形码' && currentGroupR1 !== '价格') colIdx.subUnit = c;
      else if (h2 === '换算率') colIdx.unitRate = c;
      else if (h2 === '进货价（主单位）') colIdx.purchasePrice = c;
      else if (h2 === '进货价（辅单位）') colIdx.purchasePriceSub = c;
      else if (h2 === '批发价（主单位）') colIdx.wholesalePrice = c;
      else if (h2 === '批发价（辅单位）') colIdx.wholesalePriceSub = c;
      else if (h2 === '零售价（主单位）') colIdx.retailPrice = c;
      else if (h2 === '零售价（辅单位）') colIdx.retailPriceSub = c;
      else if (currentGroupR2 === '进货价') {
        if (h3 === '辅单位') colIdx.purchasePriceSub = c;
        else if (!colIdx.purchasePrice) colIdx.purchasePrice = c;
      } else if (currentGroupR2 === '批发价') {
        if (h3 === '辅单位') colIdx.wholesalePriceSub = c;
        else if (!colIdx.wholesalePrice) colIdx.wholesalePrice = c;
      } else if (currentGroupR2 === '零售价') {
        if (h3 === '辅单位') colIdx.retailPriceSub = c;
        else if (!colIdx.retailPrice) colIdx.retailPrice = c;
      } else if (currentGroupR2.includes('自定义价格1') || h2 === '自定义价') {
        if (h3 !== '辅单位' && !colIdx.customPrice) colIdx.customPrice = c;
      } else if (h2 === '初始库存' || h2 === '当前库存') colIdx.stockQty = c;
      else if (h2 === '初始成本' || h2 === '当前成本' || (h1 === '初始成本' && !h2)) colIdx.costPrice = c;
      else if (h2 === '一级分类' || h2 === '商品类别') colIdx.category = c;
      else if (h2 === '供应商') colIdx.supplierName = c;
      else if (h2 === '重量') colIdx.weight = c;
      else if (h2 === '产地') colIdx.origin = c;
      else if (h2 === '品牌') colIdx.brand = c;
      else if (h2 === '备注') colIdx.remark = c;
    }

    if (!colIdx.name) {
      return NextResponse.json({ error: '未能识别到“商品名称”列，请确认上传的是标准商品导入模板或导出表' }, { status: 400 });
    }
    reportProgress({ phase: 'validating', currentBatch: 0, totalBatches: 0, processed: 0, total: Math.max(0, ws.rowCount - dataStartRow + 1) });

    // 预加载现有商品
    const existingList = await prisma.product.findMany({
      select: { id: true, name: true, spec: true, skuCode: true, brand: true, specLabel: true, barcode: true, hasMultiSpec: true, isActive: true, multiUnits: true, variants: { select: { id: true, specName: true, skuCode: true, barcode: true, subPrices: true } } },
    });
    const byBarcode = new Map<string, string>();
    const barcodeOwners = new Map<string, { id: string; name: string; specName: string | null; skuCode: string | null; brand: string | null; hasMultiSpec: boolean; isVariant: boolean; role: 'main' | 'sub' }>();
    const byIdentity = new Map<string, string>();
    const byMultiParent = new Map<string, string>();
    const usedBarcodes = new Set<string>();

    function registerExistingBarcode(code: string | null | undefined, owner: { id: string; name: string; specName: string | null; skuCode: string | null; brand: string | null; hasMultiSpec: boolean; isVariant: boolean; role: 'main' | 'sub' }) {
      const normalized = String(code || '').trim();
      if (!normalized) return;
      byBarcode.set(normalized, owner.id);
      usedBarcodes.add(normalized);
      if (!barcodeOwners.has(normalized)) barcodeOwners.set(normalized, owner);
    }

    const registerExistingProduct = (p: (typeof existingList)[number]) => {
      for (const identity of productIdentityKeys(p)) byIdentity.set(identity, p.id);
      if (p.hasMultiSpec) byMultiParent.set(multiSpecParentKey(p.name, p.brand, p.specLabel), p.id);
      registerExistingBarcode(p.barcode, { id: p.id, name: p.name.trim(), specName: p.spec?.trim() || null, skuCode: p.skuCode?.trim() || null, brand: p.brand?.trim() || null, hasMultiSpec: p.hasMultiSpec, isVariant: false, role: 'main' });
      for (const code of collectBarcodeValues(p.multiUnits)) registerExistingBarcode(code, { id: p.id, name: p.name.trim(), specName: p.spec?.trim() || null, skuCode: p.skuCode?.trim() || null, brand: p.brand?.trim() || null, hasMultiSpec: p.hasMultiSpec, isVariant: false, role: 'sub' });
      for (const variant of p.variants) {
        const variantSkuCode = variant.skuCode?.trim() || p.skuCode?.trim() || null;
        registerExistingBarcode(variant.barcode, { id: p.id, name: p.name.trim(), specName: variant.specName.trim(), skuCode: variantSkuCode, brand: p.brand?.trim() || null, hasMultiSpec: true, isVariant: true, role: 'main' });
        for (const code of collectBarcodeValues(variant.subPrices)) registerExistingBarcode(code, { id: p.id, name: p.name.trim(), specName: variant.specName.trim(), skuCode: variantSkuCode, brand: p.brand?.trim() || null, hasMultiSpec: true, isVariant: true, role: 'sub' });
      }
    };
    for (const p of existingList) {
      assertProductBarcodeValuesReadable(p);
      registerExistingProduct(p);
    }

    const toCreateSingle: Prisma.ProductCreateManyInput[] = [];
    const toUpdateSingleMap = new Map<string, Prisma.ProductUpdateInput>();
    const multiSpecGroups = new Map<string, ParsedMultiSpecRow[]>();
    const importBarcodeCandidates: Array<{ rowNo: number; name: string; specName: string; skuCode: string | null; brand: string | null; isMultiSpec: boolean; role: 'main' | 'sub'; code: string }> = [];
    const warnings: string[] = [];
    const seenFileIdentities = new Set<string>();
    let skipped = 0;
    // v2.2.38：商品导入若带库存列（「当前库存 / 初始库存」）并填写了数值，会直接改写库存并生成盘点/期初流水；
    // 旧代码只要求 products.import，可绕过 inventory.stocktake。
    let touchesStock = false;

    // v1.51：逐行严格校验，任何一行有错整份拒绝（不再把填错的数字静默当 0、把缺换算率的辅单位静默丢掉）
    const rowErrors: string[] = [];
    const hasValue = (row: ExcelJS.Row, key: string): boolean => Boolean(colIdx[key] && cellText(row.getCell(colIdx[key]).value) !== '');
    // v2.1.96：列上限跟 prisma 的 Decimal(12,2) 对齐。旧写法只判有限与下限，
    // 表格里写 99999999999（11 位）能过校验，一路带到 `product.create` 才由 PostgreSQL 抛 22003 → 整份 500，
    // 而用户看到的只是「导入失败」，不知道是哪一行。
    const num = (row: ExcelJS.Row, key: string, label: string, r: number, min = 0, max = MAX_DECIMAL_12_2): number => {
      if (!colIdx[key]) return 0;
      const raw = cellText(row.getCell(colIdx[key]).value);
      const text = raw.replace(/[,，\s¥￥]/g, '');
      if (!text) return 0;
      const n = Number(text);
      if (!Number.isFinite(n)) { rowErrors.push(`第 ${r} 行「${label}」不是数字：${raw}`); return 0; }
      if (n < min) { rowErrors.push(`第 ${r} 行「${label}」不能小于 ${min}：${raw}`); return 0; }
      // v2.1.97：改成绝对值判定。旧写法 `n > max` 只拦正向溢出，而 `min = Number.NEGATIVE_INFINITY` 的列
      // （库存）能接受 -1e20 这种负向溢出，照样带到 Decimal(12,2) 列上变成 22003 → 整份导入 500。
      if (exceedsDecimalLimit(n, max)) { rowErrors.push(`第 ${r} 行「${label}」超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}）：${raw}`); return 0; }
      return round2(n);
    };
    // v2.1.96：换算率是 Decimal(12,4) 列（上限 99,999,999.9999）。旧写法只判 `n > 0`，
    // `1e12` 这种能进到 `multiUnits` 的 JSON，单位换算一旦参与开单就变成 22003。
    const parseRate = (raw: string) => {
      if (!raw) return 0;
      const m = raw.match(/=\s*([\d.]+)/);
      const n = m ? Number(m[1]) : Number(raw.replace(/[,，\s]/g, ''));
      if (!Number.isFinite(n) || n <= 0) return -1;
      if (exceedsDecimalLimit(n, MAX_DECIMAL_12_4)) return -1;
      return n;
    };

    function parseUnitInfo(row: ExcelJS.Row, r: number) {
      const rawUnit = colIdx.unit ? cellText(row.getCell(colIdx.unit).value) : '';
      const explicitSubUnit = colIdx.subUnit ? cellText(row.getCell(colIdx.subUnit).value) : '';
      const rawRate = colIdx.unitRate ? cellText(row.getCell(colIdx.unitRate).value) : '';
      let primaryUnit = rawUnit || '件';
      let subUnit: string | null = explicitSubUnit || null;
      if (rawUnit.includes('/')) {
        const parts = rawUnit.split('/').map((x) => x.trim()).filter(Boolean);
        primaryUnit = parts[0] || '件';
        if (!subUnit && parts[1]) subUnit = parts[1];
      }
      let subRate = parseRate(rawRate);
      const subUnit2Raw = colIdx.subUnit2 ? cellText(row.getCell(colIdx.subUnit2).value) : '';
      let subUnit2: string | null = subUnit2Raw || null;
      let subRate2 = parseRate(colIdx.unitRate2 ? cellText(row.getCell(colIdx.unitRate2).value) : '');
      if (subRate < 0) rowErrors.push(`第 ${r} 行「换算率」应为大于 0 且不超过 ${MAX_DECIMAL_12_4_TEXT} 的数字（如 6 或 1套=6节）：${rawRate}`);
      if (subUnit && subRate === 0) rowErrors.push(`第 ${r} 行填了辅单位「${subUnit}」但没有填换算率`);
      if (!subUnit && subRate > 0) rowErrors.push(`第 ${r} 行填了换算率但没有填辅单位`);
      if (subRate2 < 0) rowErrors.push(`第 ${r} 行「换算率2」应为大于 0 且不超过 ${MAX_DECIMAL_12_4_TEXT} 的数字`);
      if (subUnit2 && subRate2 === 0) rowErrors.push(`第 ${r} 行填了辅单位2「${subUnit2}」但没有填换算率2`);
      if (subUnit2 && !subUnit) rowErrors.push(`第 ${r} 行填了辅单位2，请先填辅单位（第一个）`);
      const names = [primaryUnit, subUnit, subUnit2].filter(Boolean) as string[];
      if (new Set(names).size !== names.length) rowErrors.push(`第 ${r} 行主单位、辅单位、辅单位2 不能重复：${names.join('、')}`);
      if (!subUnit || subRate <= 0) { subUnit = null; subRate = 0; }
      if (!subUnit2 || subRate2 <= 0) { subUnit2 = null; subRate2 = 0; }
      const units = [primaryUnit, subUnit, subUnit2].filter(Boolean) as string[];
      const pickDefault = (key: string, label: string) => {
        const raw = colIdx[key] ? cellText(row.getCell(colIdx[key]).value) : '';
        if (!raw || raw === primaryUnit) return null;
        if (!units.includes(raw)) { rowErrors.push(`第 ${r} 行「${label}」${raw} 不是本商品的主单位或辅单位`); return null; }
        return raw;
      };
      return { primaryUnit, subUnit, subRate, subUnit2, subRate2, defaultSalesUnit: pickDefault('defaultSalesUnit', '默认销售单位'), defaultPurchaseUnit: pickDefault('defaultPurchaseUnit', '默认进货单位') };
    }

    const buildSubUnits = (x: { subUnit: string | null; subRate: number; subBarcode: string | null; purchasePriceSub: number; wholesalePriceSub: number; retailPriceSub: number; subUnit2: string | null; subRate2: number; subBarcode2: string | null; purchasePriceSub2: number; wholesalePriceSub2: number; retailPriceSub2: number }) => {
      const list: Array<{ unit: string; rate: number; barcode?: string; purchasePrice?: number; wholesalePrice?: number; retailPrice?: number }> = [];
      if (x.subUnit && x.subRate > 0) list.push({ unit: x.subUnit, rate: x.subRate, barcode: x.subBarcode || undefined, purchasePrice: canWritePurchasePrice ? x.purchasePriceSub : undefined, wholesalePrice: x.wholesalePriceSub || undefined, retailPrice: x.retailPriceSub || undefined });
      if (x.subUnit2 && x.subRate2 > 0) list.push({ unit: x.subUnit2, rate: x.subRate2, barcode: x.subBarcode2 || undefined, purchasePrice: canWritePurchasePrice ? x.purchasePriceSub2 : undefined, wholesalePrice: x.wholesalePriceSub2 || undefined, retailPrice: x.retailPriceSub2 || undefined });
      return list;
    };

    const mergeSubUnitPurchasePrices = <T extends { unit?: unknown; purchasePrice?: unknown }>(incoming: T[], existing: unknown, providedUnits: Set<string>, canWritePurchasePrice: boolean): T[] => {
      const oldList = Array.isArray(existing) ? existing as Array<{ unit?: unknown; purchasePrice?: unknown; index?: unknown }> : [];
      return incoming.map((unit) => {
        const name = String(unit.unit ?? '').trim();
        const old = oldList.find((item) => String(item.unit ?? '').trim() === name);
        const explicitlyProvided = canWritePurchasePrice && providedUnits.has(name);
        const purchasePrice = explicitlyProvided
          ? unit.purchasePrice
          : old?.purchasePrice;
        return purchasePrice === undefined ? unit : { ...unit, purchasePrice };
      });
    };

    type SubUnitPriceValues = {
      purchasePriceSub: number;
      wholesalePriceSub: number;
      retailPriceSub: number;
      purchasePriceSub2: number;
      wholesalePriceSub2: number;
      retailPriceSub2: number;
    };
    const mergeSubUnitPricesByIndex = (existing: unknown, values: SubUnitPriceValues, providedFields: Set<string>, canWritePurchasePrice: boolean): unknown[] => {
      const oldList: unknown[] = Array.isArray(existing) ? existing : [];
      const fieldPrefixes = [
        ['purchasePrice', 'purchasePriceSub'],
        ['wholesalePrice', 'wholesalePriceSub'],
        ['retailPrice', 'retailPriceSub'],
      ] as const;
      return oldList.map((item, index) => {
        if (index > 1 || !item || typeof item !== 'object' || Array.isArray(item)) return item;
        const next = { ...(item as Record<string, unknown>) };
        const suffix = index === 0 ? '' : '2';
        for (const [field, prefix] of fieldPrefixes) {
          const key = `${prefix}${suffix}`;
          if (providedFields.has(key) && (field !== 'purchasePrice' || canWritePurchasePrice)) {
            next[field] = values[key as keyof SubUnitPriceValues];
          }
        }
        return next;
      });
    };

    for (let r = dataStartRow; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const name = cellText(row.getCell(colIdx.name).value);
      if (!name) continue;

      const directTax = colIdx.taxCode ? cellText(row.getCell(colIdx.taxCode).value) : '';
      const legacyCode = colIdx.legacyCode ? cellText(row.getCell(colIdx.legacyCode).value) : '';
      const taxCode = directTax || legacyCode || null;
      const skuCode = colIdx.skuCode ? cellText(row.getCell(colIdx.skuCode).value) || null : null;

      const specLabel = colIdx.specLabel ? cellText(row.getCell(colIdx.specLabel).value) : '';
      const specParts = [colIdx.specVal1, colIdx.specVal2, colIdx.specVal3, colIdx.specVal4, colIdx.specVal5]
        .filter((idx): idx is number => Boolean(idx))
        .map((idx) => cellText(row.getCell(idx).value))
        .filter(Boolean);
      const multiSpecVal = specParts.join(' / ');

      const rawBarcode = normalizeBarcode(
        (colIdx.barcodeMain ? cellText(row.getCell(colIdx.barcodeMain).value) : '') ||
        (colIdx.barcode ? cellText(row.getCell(colIdx.barcode).value) : '')
      );
      const subBarcode = normalizeBarcode(colIdx.barcodeSub ? cellText(row.getCell(colIdx.barcodeSub).value) : '');

      const { primaryUnit, subUnit, subRate, subUnit2, subRate2, defaultSalesUnit, defaultPurchaseUnit } = parseUnitInfo(row, r);
      const purchasePrice = canWritePurchasePrice ? num(row, 'purchasePrice', '进货价（主单位）', r) : 0;
      const wholesalePrice = num(row, 'wholesalePrice', '批发价（主单位）', r);
      const retailPrice = num(row, 'retailPrice', '零售价（主单位）', r);
      const customPrice = num(row, 'customPrice', '自定义价', r);
      const purchasePriceSub = canWritePurchasePrice ? num(row, 'purchasePriceSub', '进货价（辅单位）', r) : 0;
      const wholesalePriceSub = num(row, 'wholesalePriceSub', '批发价（辅单位）', r);
      const retailPriceSub = num(row, 'retailPriceSub', '零售价（辅单位）', r);
      const purchasePriceSub2 = canWritePurchasePrice ? num(row, 'purchasePriceSub2', '进货价（辅单位2）', r) : 0;
      const wholesalePriceSub2 = num(row, 'wholesalePriceSub2', '批发价（辅单位2）', r);
      const retailPriceSub2 = num(row, 'retailPriceSub2', '零售价（辅单位2）', r);
      const subBarcode2 = normalizeBarcode(colIdx.barcodeSub2 ? cellText(row.getCell(colIdx.barcodeSub2).value) : '');
      const stockQty = num(row, 'stockQty', '库存', r, Number.NEGATIVE_INFINITY);
      const minStockRaw = colIdx.minStock ? cellText(row.getCell(colIdx.minStock).value) : '';
      const minStock = minStockRaw ? num(row, 'minStock', '预警下限', r) : null;
      const rawCost = canWriteCostPrice ? num(row, 'costPrice', '成本', r) : 0;
      if (/示例.*(可修改|可删除)|（(单|多)规格示例）/.test(name)) continue; // 模板自带示例行
      if (hasValue(row, 'stockQty')) touchesStock = true;
      const costPrice = rawCost || purchasePrice;
      const category = colIdx.category ? cellText(row.getCell(colIdx.category).value) || null : null;
      const supplierName = colIdx.supplierName ? cellText(row.getCell(colIdx.supplierName).value) || null : null;
      const weight = colIdx.weight ? cellText(row.getCell(colIdx.weight).value) || null : null;
      const origin = colIdx.origin ? cellText(row.getCell(colIdx.origin).value) || null : null;
      const brand = colIdx.brand ? cellText(row.getCell(colIdx.brand).value) || null : null;
      const remark = colIdx.remark ? cellText(row.getCell(colIdx.remark).value) || null : null;
      if (category && category.length > 100) rowErrors.push(`第 ${r} 行分类不能超过 100 个字符`);
      if (supplierName && supplierName.length > 100) rowErrors.push(`第 ${r} 行供应商不能超过 100 个字符`);
      if (weight && weight.length > 50) rowErrors.push(`第 ${r} 行重量不能超过 50 个字符`);
      if (origin && origin.length > 100) rowErrors.push(`第 ${r} 行产地不能超过 100 个字符`);
      if (brand && brand.length > 100) rowErrors.push(`第 ${r} 行品牌不能超过 100 个字符`);
      if (remark && remark.length > 500) rowErrors.push(`第 ${r} 行备注不能超过 500 个字符`);
      if (hasForbiddenNegativeStock([stockQty], allowNegativeStock)) rowErrors.push(`第 ${r} 行库存不能为负数`);
      const isMultiSpec = Boolean(specLabel || multiSpecVal);
      const candidateSpecName = isMultiSpec ? (multiSpecVal || (colIdx.spec ? cellText(row.getCell(colIdx.spec).value) : '') || '默认规格') : (colIdx.spec ? cellText(row.getCell(colIdx.spec).value) : '');
      if (isMultiSpec) {
        const multiIdentity = productIdentityKey({ name, spec: candidateSpecName, skuCode, brand });
        if (seenFileIdentities.has(multiIdentity)) {
          skipped++;
          warnings.push(`第 ${r} 行「${name}」的规格、型号和品牌组合在文件中重复，已跳过重复行`);
          continue;
        }
        seenFileIdentities.add(multiIdentity);
      }
      if (rawBarcode) importBarcodeCandidates.push({ rowNo: r, name, specName: candidateSpecName, skuCode, brand, isMultiSpec, role: 'main', code: rawBarcode });
      if (subBarcode) importBarcodeCandidates.push({ rowNo: r, name, specName: candidateSpecName, skuCode, brand, isMultiSpec, role: 'sub', code: subBarcode });
      if (subBarcode2) importBarcodeCandidates.push({ rowNo: r, name, specName: candidateSpecName, skuCode, brand, isMultiSpec, role: 'sub', code: subBarcode2 });

      // 多规格行：归组到 multiSpecGroups
      if (specLabel || multiSpecVal) {
        const groupKey = multiSpecParentKey(name, brand, specLabel || '规格');
        const list = multiSpecGroups.get(groupKey) || [];
        list.push({
          rowNo: r,
          name,
          specLabel: specLabel || '规格',
          specName: candidateSpecName,
          skuCode,
          taxCode,
          barcode: rawBarcode,
          subBarcode,
          primaryUnit,
          subUnit,
          subRate,
          purchasePrice,
          wholesalePrice,
          retailPrice,
          customPrice,
          purchasePriceSub,
          wholesalePriceSub,
          retailPriceSub,
          subUnit2,
          subRate2,
          subBarcode2,
          purchasePriceSub2,
          wholesalePriceSub2,
          retailPriceSub2,
          defaultSalesUnit,
          defaultPurchaseUnit,
          minStock,
          stockQty,
          rawCost,
          costPrice,
          category,
          supplierName,
          brand,
          weight,
          origin,
          remark,
        });
        multiSpecGroups.set(groupKey, list);
        continue;
      }

      // 单规格行
      const spec = colIdx.spec ? cellText(row.getCell(colIdx.spec).value) || null : null;
      const subList = buildSubUnits({ subUnit, subRate, subBarcode, purchasePriceSub, wholesalePriceSub, retailPriceSub, subUnit2, subRate2, subBarcode2, purchasePriceSub2, wholesalePriceSub2, retailPriceSub2 });
      const multiUnits = subList.length ? subList : null;

      const identityKey = productIdentityKey({ name, spec, skuCode, brand });
      if (seenFileIdentities.has(identityKey)) {
        skipped++;
        warnings.push(`第 ${r} 行「${name}」的规格、型号和品牌组合在文件中重复，已跳过重复行`);
        continue;
      }
      seenFileIdentities.add(identityKey);
      const existingId = (rawBarcode ? byBarcode.get(rawBarcode) : undefined) || byIdentity.get(identityKey);

      if (existingId) {
        if (duplicateMode === 'update' && existingId !== 'PENDING') {
          const oldProduct = existingList.find((product) => product.id === existingId);
          // v2.1.90：覆盖更新不得踩到软删除档案与多规格商品（后者会把父表 stockQty 直接改掉，父子恒等式当场破）
          if (oldProduct && oldProduct.isActive === false) {
            rowErrors.push(`第 ${r} 行「${name}」命中已删除的商品档案，不能覆盖更新；请先在商品档案中恢复后再导入`);
            continue;
          }
          if (oldProduct?.hasMultiSpec) {
            rowErrors.push(`第 ${r} 行「${name}」命中同名多规格商品，单规格行不能覆盖多规格商品；请按规格分行导入或先调整商品形态`);
            continue;
          }
          const incomingSubUnits = multiUnits || [];
          const providedSubUnitPrices = new Set<string>();
          if (hasValue(row, 'purchasePriceSub') && subUnit) providedSubUnitPrices.add(subUnit);
          if (hasValue(row, 'purchasePriceSub2') && subUnit2) providedSubUnitPrices.add(subUnit2);
          const preservedMultiUnits = mergeSubUnitPurchasePrices(incomingSubUnits, oldProduct?.multiUnits, providedSubUnitPrices, canWritePurchasePrice);
          const upd: Prisma.ProductUpdateInput = {
            taxCode: taxCode ?? undefined,
            barcode: rawBarcode ?? undefined,
            ...(hasValue(row, 'skuCode') ? { skuCode } : {}),
            ...(hasValue(row, 'spec') ? { spec } : {}),
            ...(hasValue(row, 'unit') ? { primaryUnit } : {}),
            ...(hasValue(row, 'subUnit') || hasValue(row, 'unitRate') || hasValue(row, 'subUnit2') || hasValue(row, 'unitRate2') ? { multiUnits: preservedMultiUnits.length ? (preservedMultiUnits as Prisma.InputJsonValue) : Prisma.JsonNull } : {}),
            // v2.1.91：默认单位为空就存 null（与全库「主单位不重复记录」的约定一致），不再回填主单位——
            // 否则导出再导入会把每件商品都写成「默认单位 = 主单位」，改主单位后默认单位变成过期值。
            ...(hasValue(row, 'defaultSalesUnit') ? { defaultSalesUnit } : {}),
            ...(hasValue(row, 'defaultPurchaseUnit') ? { defaultPurchaseUnit } : {}),
            ...(minStock !== null ? { minStock, stockAlertEnabled: true } : {}),
            ...(hasValue(row, 'wholesalePrice') ? { wholesalePrice } : {}),
            ...(hasValue(row, 'retailPrice') ? { retailPrice } : {}),
            ...(hasValue(row, 'customPrice') ? { customPrice } : {}),
            ...(hasValue(row, 'stockQty') ? { stockQty } : {}),
            ...(hasValue(row, 'category') ? { category } : {}),
            ...(hasValue(row, 'supplierName') ? { supplierName } : {}),
            ...(hasValue(row, 'brand') ? { brand } : {}),
            ...(hasValue(row, 'weight') ? { weight } : {}),
            ...(hasValue(row, 'origin') ? { origin } : {}),
            // v2.1.91：商品备注属 `sensitive.customerAddress` 门禁字段，无权限的员工导入时不得覆盖既有隐藏备注
            ...(hasValue(row, 'remark') && hasPermission(auth.user, 'sensitive.customerAddress') ? { remark } : {}),
          };
          if (canWritePurchasePrice && hasValue(row, 'purchasePrice')) upd.purchasePrice = purchasePrice;
          if (canWriteCostPrice && hasValue(row, 'costPrice')) upd.costPrice = rawCost;
          toUpdateSingleMap.set(existingId, upd);
        } else {
          skipped++;
        }
        continue;
      }

      let safeBarcode: string | null = rawBarcode;
      if (safeBarcode && usedBarcodes.has(safeBarcode)) {
        warnings.push(`第 ${r} 行「${name}」条形码 ${safeBarcode} 重复，已自动清空条码后导入`);
        safeBarcode = null;
      }
      if (safeBarcode) {
        usedBarcodes.add(safeBarcode);
        byBarcode.set(safeBarcode, 'PENDING');
      }
      byIdentity.set(identityKey, 'PENDING');

      toCreateSingle.push({
        name,
        pinyin: toPinyinInitials(name),
        barcode: safeBarcode,
        skuCode,
        taxCode,
        category,
        supplierName,
        brand,
        weight,
        origin,
        remark,
        primaryUnit,
        multiUnits: multiUnits ? (multiUnits as Prisma.InputJsonValue) : Prisma.JsonNull,
        defaultSalesUnit,
        defaultPurchaseUnit,
        ...(minStock !== null ? { minStock, stockAlertEnabled: true } : {}),
        spec,
        hasMultiSpec: false,
        images: [],
        purchasePrice: canWritePurchasePrice ? purchasePrice : 0,
        costPrice: canWriteCostPrice ? costPrice : 0,
        initialCost: canWriteCostPrice ? costPrice : 0,
        wholesalePrice,
        retailPrice,
        customPrice,
        stockQty,
        initialStock: stockQty,
      });
    }

    // v2.1.96：多规格父档案的汇总库存（Decimal(12,2)）要在入库前先算一遍。单行库存各自合规、
    // 合计却能溢出（几十个规格都填接近上限的值）；旧代码到 `product.create` 才由 PostgreSQL 抛 22003，
    // 整份导入 500、也不说哪一行。这里按组汇总，把问题行的行号写进 rowErrors（同一份 400 提示）。
    for (const rows of multiSpecGroups.values()) {
      const groupStock = sumMoney(rows.map((row) => row.stockQty));
      if (exceedsDecimalLimit(groupStock, MAX_DECIMAL_12_2)) {
        rowErrors.push(`第 ${rows[0].rowNo} 行开始的商品「${rows[0].name}」多规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请拆成多个商品或调小库存`);
      }
    }
    if (rowErrors.length) {
      return NextResponse.json({ error: `表格有 ${rowErrors.length} 处问题，未导入任何商品，请修改后重新上传：${rowErrors.slice(0, 20).join('；')}${rowErrors.length > 20 ? '……' : ''}`, rowErrors }, { status: 400 });
    }
    if (touchesStock && !hasPermission(auth.user, 'inventory.stocktake')) {
      return NextResponse.json({ error: '导入表格包含库存列，直接修改库需要「库存盘点」权限；请清空库存列后重试，或联系管理员授予库存盘点权限' }, { status: 403 });
    }
    const fileBarcodeOwners = new Map<string, (typeof importBarcodeCandidates)[number]>();
    for (const candidate of importBarcodeCandidates) {
      const previous = fileBarcodeOwners.get(candidate.code);
      if (previous) return NextResponse.json({ error: `第 ${candidate.rowNo} 行条码 ${candidate.code} 与第 ${previous.rowNo} 行重复；请先修正后再导入` }, { status: 400 });
      fileBarcodeOwners.set(candidate.code, candidate);
      const owner = barcodeOwners.get(candidate.code);
      if (owner) {
        const sameIdentity = productIdentityKey({ name: owner.name, spec: owner.specName, skuCode: owner.skuCode, brand: owner.brand }) ===
          productIdentityKey({ name: candidate.name, spec: candidate.specName, skuCode: candidate.skuCode, brand: candidate.brand });
        const sameOwner = sameIdentity && owner.hasMultiSpec === candidate.isMultiSpec && owner.isVariant === candidate.isMultiSpec && owner.role === candidate.role;
        if (!sameOwner) return NextResponse.json({ error: `第 ${candidate.rowNo} 行条码 ${candidate.code} 已属于商品“${owner.name}”或其他规格，不能重复导入` }, { status: 409 });
      }
    }

    const plannedProductBatches = Math.ceil(toCreateSingle.length / 500) + Math.ceil(toUpdateSingleMap.size / 100) + multiSpecGroups.size;
    const plannedProductItems = toCreateSingle.length + toUpdateSingleMap.size + multiSpecGroups.size;
    let progressBatch = 0;
    let progressProcessed = 0;
    reportProgress({ phase: 'importing', currentBatch: 0, totalBatches: plannedProductBatches, processed: 0, total: plannedProductItems });
    const importResult = await prisma.$transaction(async (tx) => {
    const identityLockName = 'jh-erp:product-identity-unique';
    await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${identityLockName})) IS NULL AS locked`;
    byBarcode.clear();
    barcodeOwners.clear();
    byIdentity.clear();
    byMultiParent.clear();
    usedBarcodes.clear();
    const currentProducts = await tx.product.findMany({
      select: { id: true, name: true, spec: true, skuCode: true, brand: true, specLabel: true, barcode: true, hasMultiSpec: true, isActive: true, multiUnits: true, variants: { select: { id: true, specName: true, skuCode: true, barcode: true, subPrices: true } } },
    });
    for (const product of currentProducts) {
      assertProductBarcodeValuesReadable(product);
      registerExistingProduct(product);
    }
    for (const candidate of importBarcodeCandidates) {
      const owner = barcodeOwners.get(candidate.code);
      if (!owner) continue;
      const sameIdentity = productIdentityKey({ name: owner.name, spec: owner.specName, skuCode: owner.skuCode, brand: owner.brand }) ===
        productIdentityKey({ name: candidate.name, spec: candidate.specName, skuCode: candidate.skuCode, brand: candidate.brand });
      const sameOwner = sameIdentity && owner.hasMultiSpec === candidate.isMultiSpec && owner.isVariant === candidate.isMultiSpec && owner.role === candidate.role;
      if (!sameOwner) throw new Error(`第 ${candidate.rowNo} 行条码 ${candidate.code} 已属于商品“${owner.name}”或其他规格，不能重复导入`);
    }
    const safeToCreateSingle: Prisma.ProductCreateManyInput[] = [];
    for (const item of toCreateSingle) {
      const key = productIdentityKey({ name: item.name, spec: item.spec, skuCode: item.skuCode, brand: item.brand });
      if (byIdentity.has(key)) {
        skipped++;
        warnings.push(`商品“${item.name}”的名称、规格、型号和品牌在写入前已存在，已跳过重复项`);
        continue;
      }
      byIdentity.set(key, 'PENDING');
      safeToCreateSingle.push(item);
    }
    // 1. 批量写入单规格商品（每批 500 条）
    let createdCount = 0;
    for (let i = 0; i < safeToCreateSingle.length; i += 500) {
      const batch = safeToCreateSingle.slice(i, i + 500);
      const res = await tx.product.createManyAndReturn({
        data: batch,
        skipDuplicates: true,
        select: { id: true, name: true, stockQty: true, initialCost: true, purchasePrice: true },
      });
      createdCount += res.length;
      const initialLogs: Prisma.InventoryLogCreateManyInput[] = [];
      for (const product of res) {
        const qty = Number(product.stockQty);
        if (qty !== 0) initialLogs.push({ productId: product.id, changeQty: qty, beforeQty: 0, afterQty: qty, unitCost: canWriteCostPrice ? Number(product.initialCost || product.purchasePrice || 0) : 0, bizType: InventoryBizType.INIT, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `Excel 导入单规格期初库存：${product.name}` });
      }
      for (let j = 0; j < initialLogs.length; j += 500) await tx.inventoryLog.createMany({ data: initialLogs.slice(j, j + 500) });
      progressBatch += 1;
      progressProcessed += batch.length;
      reportProgress({ phase: 'importing', currentBatch: progressBatch, totalBatches: plannedProductBatches, processed: progressProcessed, total: plannedProductItems });
    }

    const toUpdateList = Array.from(toUpdateSingleMap.entries()).map(([id, data]) => ({ id, data }));

    // v2.1.81：统一锁序——products（去重、按 id 升序）→ product_variants（去重、按 id 升序）一次锁齐。
    // 旧代码在更新循环里按 Excel 行序逐条 `FOR UPDATE`，两份行序不同的表格并发导入时会互相等待成死锁。
    const multiExistingIds = new Map<string, string>();
    for (const [groupKey, rows] of multiSpecGroups.entries()) {
      const exactExistingIdentity = rows
        .map((row) => byIdentity.get(productIdentityKey({ name: row.name, spec: row.specName, skuCode: row.skuCode, brand: row.brand })))
        .find((found): found is string => Boolean(found && found !== 'PENDING'));
      const existingProdId = byMultiParent.get(groupKey) || exactExistingIdentity;
      if (existingProdId) multiExistingIds.set(groupKey, existingProdId);
    }
    const lockedProductIds = await lockProducts(tx, [...toUpdateList.map((item) => item.id), ...multiExistingIds.values()]);
    if (lockedProductIds.length > 0) {
      const existingVariants = await tx.productVariant.findMany({ where: { productId: { in: lockedProductIds } }, select: { id: true } });
      await lockProductVariants(tx, existingVariants.map((variant) => variant.id));
    }

    // v2.1.90 覆盖更新前的形态与软删除闸门（在锁齐 products / product_variants 之后、任何写入之前）：
    //   1. 单规格行命中 hasMultiSpec 商品：旧代码只改父表 stockQty，父子库存恒等式当场被破；
    //   2. 多规格分组命中单规格商品：旧代码无守卫把 hasMultiSpec 强行翻成 true，孤儿库存无人可对；
    //   3. 两种情况都可能踩到 is_active = false 的软删除商品：改写价格/库存、新增规格、写库存流水，
    //      全落在一个列表里看不见的档案上。一律整批拒绝（事务回滚，不部分写入）。
    if (duplicateMode === 'update') {
      // v2.1.93：形态与软删除闸门必须在**持锁后**重读。`currentProducts` 是取行锁之前的普通读，
      // 锁前说在用的商品，等锁的过程中可能已被别人软删除（或改成多规格）；按旧快照放行就会把
      // 库存/价格写进一个已删除的档案。这里对真正要写的商品 id 重新读一次当前提交值。
      const lockedStateById = new Map<string, { id: string; name: string; isActive: boolean; hasMultiSpec: boolean }>();
      if (lockedProductIds.length > 0) {
        const freshRows = await tx.product.findMany({
          where: { id: { in: lockedProductIds } },
          select: { id: true, name: true, isActive: true, hasMultiSpec: true },
        });
        for (const row of freshRows) lockedStateById.set(row.id, row);
      }
      const productStateById = lockedStateById;
      for (const item of toUpdateList) {
        const state = productStateById.get(item.id);
        if (!state) continue;
        if (!state.isActive) {
          throw new Error(`商品“${state.name}”已删除，不能覆盖更新；请先在商品档案中恢复后再导入`);
        }
        if (state.hasMultiSpec) {
          throw new Error(`商品“${state.name}”是多规格商品，表格里的单规格行不能覆盖它；请按规格分行导入或先调整商品形态`);
        }
      }
      for (const existingProdId of multiExistingIds.values()) {
        const state = productStateById.get(existingProdId);
        if (!state) continue;
        if (!state.isActive) {
          throw new Error(`商品“${state.name}”已删除，不能覆盖更新；请先在商品档案中恢复后再导入`);
        }
        if (!state.hasMultiSpec) {
          throw new Error(`商品“${state.name}”是单规格商品，表格里的多规格分组不能覆盖它；请先在商品档案中调整形态`);
        }
      }
    }

    let updatedCount = 0;
    for (let i = 0; i < toUpdateList.length; i += 100) {
      const chunk = toUpdateList.slice(i, i + 100);
      const stockLogs: Prisma.InventoryLogCreateManyInput[] = [];
      for (const item of chunk) {
        // 行锁已在统一锁序里取齐（见上面的 lockProducts），这里只读更新前的值
        const before = await tx.product.findUnique({ where: { id: item.id }, select: { name: true, stockQty: true, costPrice: true, purchasePrice: true } });
        if (!before) continue;
        const after = await tx.product.update({ where: { id: item.id }, data: item.data, select: { name: true, stockQty: true } });
        const beforeQty = Number(before.stockQty);
        const afterQty = Number(after.stockQty);
        if (Math.abs(afterQty - beforeQty) > 0.0001) {
          const diffQty = round2(afterQty - beforeQty);
          // v2.1.97：差值写进 `InventoryLog.changeQty`（Decimal(12,2)）。前后库存各自在列上限内，
          // 差值仍可能溢出（+9.9e9 调到 -9.9e9 就是 1.98e10），到 createMany 才 22003 → 整份导入 500。
          if (exceedsDecimalLimit(diffQty, MAX_DECIMAL_12_2)) {
            throw new Error(`商品「${before.name}」本次导入的库存调整量（${diffQty}）超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}），请分次调整`);
          }
          stockLogs.push({ productId: item.id, changeQty: diffQty, beforeQty, afterQty, unitCost: Number(before.costPrice || before.purchasePrice || 0), bizType: InventoryBizType.STOCKTAKE, operatorId: auth.user.userId, operatorName: auth.user.name, remark: 'Excel 商品导入库存调整' });
        }
      }
      if (stockLogs.length) await tx.inventoryLog.createMany({ data: stockLogs });
      updatedCount += chunk.length;
      progressBatch += 1;
      progressProcessed += chunk.length;
      reportProgress({ phase: 'importing', currentBatch: progressBatch, totalBatches: plannedProductBatches, processed: progressProcessed, total: plannedProductItems });
    }

    // 2. 写入多规格商品（每个商品及其所有规格变体在事务内原子落库）
    let createdMultiProducts = 0;
    let createdVariants = 0;
    const multiInitialLogs: Prisma.InventoryLogCreateManyInput[] = [];
    const multiStockLogs: Prisma.InventoryLogCreateManyInput[] = [];
    for (const [groupKey, rows] of multiSpecGroups.entries()) {
      const first = rows[0];
      const prodName = first.name;
      const exactExistingIdentity = rows
        .map((row) => byIdentity.get(productIdentityKey({ name: row.name, spec: row.specName, skuCode: row.skuCode, brand: row.brand })))
        .find((found): found is string => Boolean(found && found !== 'PENDING'));
      const existingProdId = byMultiParent.get(groupKey) || exactExistingIdentity;

      // 合并辅单位定义
      const subUnitRow = rows.find((x) => x.subUnit && x.subRate > 0);
      const productMultiUnits = subUnitRow
        ? buildSubUnits(subUnitRow).map((u) => ({ unit: u.unit, rate: u.rate }))
        : null;
      const groupDefaults = rows.find((x) => x.defaultSalesUnit || x.defaultPurchaseUnit) || first;
      const groupMinStock = rows.find((x) => x.minStock !== null)?.minStock ?? null;

      const totalStock = sumMoney(rows.map((x) => x.stockQty));
      // v2.1.96：入库前的汇总校验外再兜一道（事务内、写库前），保证不会因父档案汇总库存溢出把整份导入变成 500
      if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) {
        throw new Error(`商品「${first.name}」多规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请拆成多个商品或调小库存`);
      }
      const specSummary = Array.from(new Set(rows.map((x) => x.specName))).join(' / ').slice(0, 120);

      const variantPayloads = rows.map((x, idx) => ({
        specName: x.specName,
        skuCode: x.skuCode,
        taxCode: x.taxCode,
        barcode: x.barcode,
        purchasePrice: canWritePurchasePrice ? x.purchasePrice : 0,
        retailPrice: x.retailPrice,
        wholesalePrice: x.wholesalePrice,
        subPrices: buildSubUnits(x).length ? (buildSubUnits(x) as Prisma.InputJsonValue) : Prisma.JsonNull,
        initialStock: x.stockQty,
        initialCost: canWriteCostPrice ? x.costPrice : 0,
        stockQty: x.stockQty,
        isDisabled: false,
        sortOrder: idx,
      }));
      const multiSpecParentCost = calculateWeightedVariantCost(
        variantPayloads.map((variant) => ({
          stockQty: Number(variant.stockQty),
          initialCost: Number(variant.initialCost),
          purchasePrice: Number(variant.purchasePrice),
        })),
        Number(first.costPrice) || Number(first.purchasePrice) || 0
      );

      if (existingProdId) {
        if (duplicateMode === 'update') {
          {
            await tx.product.update({
              where: { id: existingProdId },
              data: {
                hasMultiSpec: true,
                specLabel: first.specLabel,
                spec: specSummary,
                taxCode: first.taxCode ?? undefined,
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'unit')) ? { primaryUnit: first.primaryUnit } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'subUnit') || hasValue(ws.getRow(x.rowNo), 'unitRate') || hasValue(ws.getRow(x.rowNo), 'subUnit2') || hasValue(ws.getRow(x.rowNo), 'unitRate2')) ? { multiUnits: productMultiUnits ? (productMultiUnits as Prisma.InputJsonValue) : Prisma.JsonNull } : {}),
                // v2.1.93：与单规格更新同口径——默认单位为空就写 null，不再回填主单位（否则改主单位后默认单位会变成过期值）。
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'defaultSalesUnit')) ? { defaultSalesUnit: groupDefaults.defaultSalesUnit } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'defaultPurchaseUnit')) ? { defaultPurchaseUnit: groupDefaults.defaultPurchaseUnit } : {}),
                ...(groupMinStock !== null ? { minStock: groupMinStock, stockAlertEnabled: true } : {}),
                ...(canWritePurchasePrice && rows.some((x) => hasValue(ws.getRow(x.rowNo), 'purchasePrice')) ? { purchasePrice: first.purchasePrice } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'wholesalePrice')) ? { wholesalePrice: first.wholesalePrice } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'retailPrice')) ? { retailPrice: first.retailPrice } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'stockQty')) ? { stockQty: totalStock } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'category')) ? { category: first.category } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'brand')) ? { brand: first.brand } : {}),
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'supplierName')) ? { supplierName: first.supplierName } : {}),
                // v2.1.93：商品备注属 `sensitive.customerAddress` 门禁字段——多规格分组覆盖更新与单规格（见上）同口径，
                // 旧代码漏了权限判断：无权限的员工导入即可把既有的隐藏备注覆盖成表里的值。
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'remark')) && hasPermission(auth.user, 'sensitive.customerAddress') ? { remark: first.remark } : {}),
              },
            });
            const oldVariants = await tx.productVariant.findMany({ where: { productId: existingProdId }, select: { id: true, specName: true, skuCode: true, stockQty: true, initialStock: true, purchasePrice: true, wholesalePrice: true, retailPrice: true, initialCost: true, taxCode: true, barcode: true, subPrices: true } });
            for (const v of variantPayloads) {
              const wantedKey = productIdentityKey({ name: prodName, spec: v.specName, skuCode: v.skuCode, brand: first.brand });
              const old = oldVariants.find((candidate) => productIdentityKey({ name: prodName, spec: candidate.specName, skuCode: candidate.skuCode, brand: first.brand }) === wantedKey);
              if (old) {
                const row = rows.find((candidate) => candidate.specName === v.specName && candidate.skuCode === v.skuCode) || first;
                const rowCells = ws.getRow(row.rowNo);
                const subUnitMappingProvided = ['subUnit', 'unitRate', 'subUnit2', 'unitRate2'].some((key) => hasValue(rowCells, key));
                const subUnitPriceKeys = ['purchasePriceSub', 'wholesalePriceSub', 'retailPriceSub', 'purchasePriceSub2', 'wholesalePriceSub2', 'retailPriceSub2'];
                const providedSubUnitPriceFields = new Set(subUnitPriceKeys.filter((key) => hasValue(rowCells, key)));
                const providedSubUnitPrices = new Set<string>();
                if (providedSubUnitPriceFields.has('purchasePriceSub') && row.subUnit) providedSubUnitPrices.add(row.subUnit);
                if (providedSubUnitPriceFields.has('purchasePriceSub2') && row.subUnit2) providedSubUnitPrices.add(row.subUnit2);
                const incomingSubPrices = buildSubUnits(row);
                const preservedSubPrices = subUnitMappingProvided
                  ? mergeSubUnitPurchasePrices(incomingSubPrices, old.subPrices, providedSubUnitPrices, canWritePurchasePrice)
                  : mergeSubUnitPricesByIndex(old.subPrices, row, providedSubUnitPriceFields, canWritePurchasePrice);
                const shouldUpdateSubPrices = subUnitMappingProvided || (providedSubUnitPriceFields.size > 0 && Array.isArray(old.subPrices) && old.subPrices.length > 0);
                const patch = {
                  ...(hasValue(ws.getRow(row.rowNo), 'skuCode') ? { skuCode: v.skuCode } : {}),
                  ...(hasValue(ws.getRow(row.rowNo), 'taxCode') || hasValue(ws.getRow(row.rowNo), 'legacyCode') ? { taxCode: v.taxCode } : {}),
                  ...(hasValue(ws.getRow(row.rowNo), 'barcodeMain') || hasValue(ws.getRow(row.rowNo), 'barcode') ? { barcode: v.barcode } : {}),
                  ...(canWritePurchasePrice && hasValue(ws.getRow(row.rowNo), 'purchasePrice') ? { purchasePrice: v.purchasePrice } : {}),
                  ...(hasValue(ws.getRow(row.rowNo), 'wholesalePrice') ? { wholesalePrice: v.wholesalePrice } : {}),
                  ...(hasValue(ws.getRow(row.rowNo), 'retailPrice') ? { retailPrice: v.retailPrice } : {}),
                  ...(hasValue(ws.getRow(row.rowNo), 'stockQty') ? { stockQty: v.stockQty } : {}),
                  ...(canWriteCostPrice && hasValue(ws.getRow(row.rowNo), 'costPrice') ? { initialCost: row.rawCost } : {}),
                  ...(shouldUpdateSubPrices ? { subPrices: preservedSubPrices.length ? (preservedSubPrices as Prisma.InputJsonValue) : Prisma.JsonNull } : {}),
                };
                const savedVariant = await tx.productVariant.update({ where: { id: old.id }, data: patch, select: { stockQty: true } });
                const beforeQty = Number(old.stockQty);
                const afterQty = Number(savedVariant.stockQty);
                if (hasValue(ws.getRow(row.rowNo), 'stockQty') && Math.abs(afterQty - beforeQty) > 0.0001) {
                  const diffQty = round2(afterQty - beforeQty);
                  // v2.1.97：同上——多规格改库的流水差值也可能是溢出值（前后各自合规、差值超限）。
                  if (exceedsDecimalLimit(diffQty, MAX_DECIMAL_12_2)) {
                    throw new Error(`商品「${prodName}」规格「${v.specName}」本次导入的库存调整量（${diffQty}）超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}），请分次调整`);
                  }
                  multiStockLogs.push({ productId: existingProdId, variantId: old.id, changeQty: diffQty, beforeQty, afterQty, unitCost: Number(old.initialCost || old.purchasePrice || 0), bizType: InventoryBizType.STOCKTAKE, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `Excel 多规格导入库存调整：${v.specName}` });
                }
              } else {
                const row = rows.find((candidate) => candidate.specName === v.specName && candidate.skuCode === v.skuCode) || first;
                const hasImportedStock = hasValue(ws.getRow(row.rowNo), 'stockQty');
                const openingStock = hasImportedStock ? v.stockQty : 0;
                const createdVariant = await tx.productVariant.create({ data: { ...v, productId: existingProdId, stockQty: openingStock, initialStock: openingStock } });
                if (openingStock !== 0) multiInitialLogs.push({ productId: existingProdId, variantId: createdVariant.id, changeQty: openingStock, beforeQty: 0, afterQty: openingStock, unitCost: canWriteCostPrice ? Number(v.initialCost || v.purchasePrice || 0) : 0, bizType: InventoryBizType.INIT, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `Excel 导入新增规格期初库存：${v.specName}` });
              }
            }
            const remaining = await tx.productVariant.findMany({ where: { productId: existingProdId }, select: { stockQty: true, initialCost: true, purchasePrice: true } });
            const remainingStock = sumMoney(remaining.map((v) => Number(v.stockQty)));
            // v2.1.96：覆盖更新多规格时，汇总库存是「库里现有规格 + 本次改后值」的合计，与文件里那几行已经没关系了。
            // 超限时 `product.update` 会在事务里抛 22003；提前拦下才能给出可行动的 400 提示。
            if (exceedsDecimalLimit(remainingStock, MAX_DECIMAL_12_2)) {
              throw new Error(`商品「${prodName}」多规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小各规格库存后再导入`);
            }
            await tx.product.update({
              where: { id: existingProdId },
              data: {
                ...(rows.some((x) => hasValue(ws.getRow(x.rowNo), 'stockQty')) ? { stockQty: remainingStock } : {}),
                ...(canWriteCostPrice && rows.some((x) => hasValue(ws.getRow(x.rowNo), 'costPrice') || (canWritePurchasePrice && hasValue(ws.getRow(x.rowNo), 'purchasePrice'))) ? {
                  costPrice: calculateWeightedVariantCost(
                    remaining.map((variant) => ({
                      stockQty: Number(variant.stockQty),
                      initialCost: Number(variant.initialCost),
                      purchasePrice: Number(variant.purchasePrice),
                    })),
                    Number(first.costPrice) || Number(first.purchasePrice) || 0
                  ),
                } : {}),
              },
            });
          }
          updatedCount++;
          createdVariants += variantPayloads.length;
        } else {
          skipped++;
        }
        continue;
      }

      const made = await tx.product.create({
        data: {
          name: prodName,
          pinyin: toPinyinInitials(prodName),
          barcode: null,
          taxCode: first.taxCode,
          category: first.category,
          supplierName: first.supplierName,
          brand: first.brand,
          weight: first.weight,
          origin: first.origin,
          remark: first.remark,
          primaryUnit: first.primaryUnit,
          multiUnits: productMultiUnits ? (productMultiUnits as Prisma.InputJsonValue) : Prisma.JsonNull,
          defaultSalesUnit: groupDefaults.defaultSalesUnit,
          defaultPurchaseUnit: groupDefaults.defaultPurchaseUnit,
          ...(groupMinStock !== null ? { minStock: groupMinStock, stockAlertEnabled: true } : {}),
          specLabel: first.specLabel,
          spec: specSummary,
          hasMultiSpec: true,
          images: [],
          purchasePrice: canWritePurchasePrice ? first.purchasePrice : 0,
          costPrice: canWriteCostPrice ? multiSpecParentCost : 0,
          initialCost: canWriteCostPrice ? multiSpecParentCost : 0,
          wholesalePrice: first.wholesalePrice,
          retailPrice: first.retailPrice,
          customPrice: first.customPrice,
          stockQty: totalStock,
          initialStock: totalStock,
          variants: { create: variantPayloads },
        },
        include: { variants: true },
      });
      for (const v of made.variants) {
        const qty = Number(v.stockQty);
        if (qty !== 0) {
          multiInitialLogs.push({ productId: made.id, variantId: v.id, changeQty: qty, beforeQty: 0, afterQty: qty, unitCost: canWriteCostPrice ? Number(v.initialCost || v.purchasePrice || 0) : 0, bizType: InventoryBizType.INIT, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `导入多规格期初库存：${v.specName}` });
        }
      }
      createdCount++;
      createdMultiProducts++;
      createdVariants += variantPayloads.length;
      progressBatch += 1;
      progressProcessed += rows.length;
      reportProgress({ phase: 'importing', currentBatch: progressBatch, totalBatches: plannedProductBatches, processed: progressProcessed, total: plannedProductItems });
    }
    for (let i = 0; i < multiInitialLogs.length; i += 500) await tx.inventoryLog.createMany({ data: multiInitialLogs.slice(i, i + 500) });
    for (let i = 0; i < multiStockLogs.length; i += 500) await tx.inventoryLog.createMany({ data: multiStockLogs.slice(i, i + 500) });

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PRODUCT_IMPORT',
      entityType: 'Product',
      ipAddress: ip,
      summary: `Excel 导入商品（${file.name}）：新增 ${createdCount} 条（含多规格商品 ${createdMultiProducts} 个 / ${createdVariants} 个规格），更新 ${updatedCount} 条，跳过 ${skipped} 条`,
    }, tx);

      return { createdCount, createdMultiProducts, createdVariants, updatedCount, skipped, warnings };
    }, { maxWait: 15_000, timeout: 120_000 });
    const { createdCount, createdMultiProducts, createdVariants, updatedCount, skipped: importedSkipped, warnings: importWarnings } = importResult;

    return NextResponse.json({
      created: createdCount,
      createdMultiProducts,
      createdVariants,
      updated: updatedCount,
      skipped: importedSkipped,
      warnings: importWarnings.slice(0, 20),
      headerRow,
    });
  } catch (err) {
    if (err instanceof BarcodeDataIntegrityError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 413 });
    }
    if (err instanceof XlsxLimitError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    console.error('Product import error:', err);
    return NextResponse.json(
      // v2.1.93：原始 err.message 会带出 Excel 解析器/数据库的内部细节，统一过滤后再回给前端。
      { error: `导入失败：${safeErrorMessage(err, 'Excel 解析或导入失败')}` },
      { status: 400 }
    );
  }
    };

    // v2.2.62：`?async=1` 时只做鉴权、权限与文件接收校验，立刻返回 202 + jobId，
    // 解析/全表校验/批量写库在后台继续并实时更新进度；默认仍同步执行以兼容既有调用方与 E2E。
    if (req.nextUrl.searchParams.get('async') === '1') {
      // 同步释放读体窗口预占位并立即做最终并发核验与建任务（无 await 间隙，原子交接）
      importSlot.release();
      importSlot = null;
      const concurrency = checkImportJobConcurrency(auth.user.tenantSchema);
      if (!concurrency.allowed) {
        return NextResponse.json({ error: concurrency.error }, { status: 429, headers: { 'Cache-Control': 'no-store' } });
      }
      const job = createImportJob({
        kind: 'products',
        tenantSchema: auth.user.tenantSchema,
        userId: auth.user.userId,
        fileName: file.name,
      });
      setImmediate(() => {
        void runImportJob(job.jobId, async () => {
          const response = await runProductsImport((patch) => updateImportJobProgress(job.jobId, patch));
          const body = await response.json().catch(() => ({}));
          return { httpStatus: response.status, body };
        });
      });
      return NextResponse.json({ jobId: job.jobId, status: 'queued' }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }

    // 必须在 try 内 await：若直接 return 未 await 的 Promise，finally 会立即执行并在同步导入开始前就释放槽位。
    return await runProductsImport(() => {});
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 413 });
    }
    console.error('Product import request error:', err);
    return NextResponse.json(
      { error: `导入失败：${safeErrorMessage(err, 'Excel 解析或导入失败')}` },
      { status: 400 }
    );
  } finally {
    importSlot?.release();
  }
}
