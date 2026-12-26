import { NextRequest, NextResponse } from 'next/server';
import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';
import { invalidEnumQuery } from '@/lib/query-enum';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import ExcelJS from 'exceljs';
import { OrderStatus, OrderType, PaymentStatus, Prisma, UserRole } from '@/generated/prisma/client';
import { enterTenantSchema, getCurrentTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { getUploadDir } from '@/lib/upload';
import { cleanupOldExports } from '@/lib/export-cleanup';
import { hasPermission, requireAnyPermission, requirePermission } from '@/lib/permissions';
import { canAccessHistoricalExport, type HistoricalExportMetadata } from '@/lib/export-access';
import { buildProductSearchWhere, parseProductSearchFilters } from '@/lib/product-search';
import { isItemMasterFilterTermTooLong, resolveTaxCodeProductIds } from '@/lib/item-master-filters';
import { resolveLineTaxCode } from '@/lib/line-tax-code';
import { formatBusinessDate } from '@/lib/business-date';
import { sanitizeSpreadsheetRow } from '@/lib/spreadsheet-text';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { sumMoney } from '@/lib/money';
import { resolveSalesExportSummaryPlan, SUMMARY_CURRENCY_NUM_FMT } from '@/lib/sales-export-summary';

export interface SalesExportColDef {
  key: string;
  header: string;
  width: number;
  level: 'order' | 'item';
  adminOnly?: boolean;
}

const SALES_EXPORT_COLUMNS: SalesExportColDef[] = [
  { key: 'seq', header: '序号', width: 8, level: 'order' },
  { key: 'orderDate', header: '单据日期', width: 13, level: 'order' },
  { key: 'invoiceStatus', header: '开票状态', width: 10, level: 'order' },
  { key: 'orderNo', header: '单据编号', width: 20, level: 'order' },
  { key: 'orderType', header: '单据类型', width: 10, level: 'order' },
  { key: 'customerName', header: '客户名称', width: 22, level: 'order' },
  { key: 'productName', header: '商品名称', width: 24, level: 'item' },
  { key: 'barcode', header: '条形码', width: 17, level: 'item' },
  { key: 'spec', header: '规格', width: 15, level: 'item' },
  { key: 'skuCode', header: '型号/货号', width: 15, level: 'item' },
  { key: 'brand', header: '品牌', width: 12, level: 'item' },
  { key: 'category', header: '商品类别', width: 14, level: 'item' },
  { key: 'taxCode', header: '税收分类编码', width: 16, level: 'item' },
  { key: 'unit', header: '单位', width: 8, level: 'item' },
  { key: 'qty', header: '数量', width: 10, level: 'item' },
  { key: 'unitPrice', header: '单价', width: 12, level: 'item' },
  { key: 'lineDiscount', header: '单行折扣(%)', width: 12, level: 'item' },
  { key: 'discountedPrice', header: '折后价', width: 12, level: 'item' },
  { key: 'amount', header: '金额', width: 13, level: 'item' },
  { key: 'itemRemark', header: '行备注', width: 16, level: 'item' },
  { key: 'orderDiscount', header: '整单折扣(%)', width: 12, level: 'order' },
  { key: 'discountedAmount', header: '折后金额', width: 13, level: 'order' },
  { key: 'freightAmount', header: '运费', width: 10, level: 'order' },
  { key: 'receivableAmount', header: '本单应收', width: 13, level: 'order' },
  { key: 'receivedAmount', header: '本单实收', width: 13, level: 'order' },
  { key: 'unpaidAmount', header: '待收金额', width: 13, level: 'order' },
  { key: 'grossProfit', header: '估算毛利', width: 13, level: 'order' },
  { key: 'paymentStatus', header: '收款状态', width: 10, level: 'order' },
  { key: 'accountName', header: '结算账户', width: 12, level: 'order' },
  { key: 'orderRemark', header: '单据备注', width: 22, level: 'order' },
  { key: 'salespersonName', header: '业务员', width: 11, level: 'order' },
  { key: 'receiverName', header: '收货人', width: 11, level: 'order' },
  { key: 'receiverPhone', header: '联系电话', width: 15, level: 'order' },
  { key: 'deliveryAddress', header: '配送地址', width: 26, level: 'order' },
];

const DEFAULT_SALES_EXPORT_KEYS = [
  'seq',
  'orderDate',
  'orderNo',
  'customerName',
  'productName',
  'spec',
  'unit',
  'qty',
  'unitPrice',
  'amount',
  'itemRemark',
  'receivableAmount',
  'receivedAmount',
  'unpaidAmount',
  'paymentStatus',
  'invoiceStatus',
  'orderRemark',
];

function getExportDirs(): string[] {
  const schema = getCurrentTenantSchema();
  // v2.2.37：不再降级写入系统共享临时目录 os.tmpdir()，避免明文导出表暴露在公共临时目录
  return [path.join(getUploadDir(), 'exports', schema)];
}

async function persistExportFile(filename: string, buffer: Buffer, metadata: HistoricalExportMetadata): Promise<void> {
  for (const dir of getExportDirs()) {
    try {
      await fs.mkdir(dir, { recursive: true });
      // v2.2.15：独占创建导出文件与元数据，防止同秒并发导出覆盖配对导致越权下载
      await fs.writeFile(path.join(dir, filename), buffer, { flag: 'wx', mode: 0o600 });
      try {
        await fs.writeFile(path.join(dir, `${filename}.meta.json`), JSON.stringify(metadata), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        await fs.unlink(path.join(dir, filename)).catch(() => {});
        throw error;
      }
      await cleanupOldExports(dir);
      return;
    } catch (error) {
      // 若宿主机挂载目录无写权限或磁盘已满，记录告警日志但不阻断当前响应下载
      console.warn('[ERP][EXPORT] 持久化历史导出文件失败:', error instanceof Error ? error.message : error);
    }
  }
}

async function readExportMetadata(dir: string, filename: string): Promise<HistoricalExportMetadata | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, `${filename}.meta.json`), 'utf8')) as Partial<HistoricalExportMetadata>;
    if (typeof parsed.ownerId !== 'string' || !Array.isArray(parsed.sensitivePermissions) || !parsed.sensitivePermissions.every((value) => typeof value === 'string')) return null;
    return { ownerId: parsed.ownerId, sensitivePermissions: parsed.sensitivePermissions };
  } catch {
    return null;
  }
}

function makeTimestamp(): string {
  const now = new Date();
  const shanghai = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${shanghai.getUTCFullYear()}${pad(shanghai.getUTCMonth() + 1)}${pad(shanghai.getUTCDate())}${pad(shanghai.getUTCHours())}${pad(shanghai.getUTCMinutes())}${pad(shanghai.getUTCSeconds())}-${crypto.randomBytes(4).toString('hex')}`;
}

// cleanupOldExports 已抽离至 @/lib/export-cleanup，与全局后台清扫任务共用

/**
 * 统一 Excel (.xlsx) 导出接口：
 * - ?history=1 -> 返回近 7 天导出记录列表
 * - ?download=<filename> -> 重新下载历史导出文件
 * - ?type=sales&ids=...&cols=... -> 导出带明细的销售单 .xlsx（支持勾选单据与自定义导出列）
 * - ?type=products / customers -> 导出商品/客户欠款表
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  // v2.1.94：导出的错误分支同样带着账套/权限缺口说明，统一走 no-store（旧代码只给成功响应写头）
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;

  // 1. 查询导出记录（保留 7 天，同时兼容挂载目录与容器内降级目录）
  if (sp.get('history') === '1') {
    const historyPermissionError = requireAnyPermission(auth.user, ['sales.export', 'products.export', 'customers.export']);
    if (historyPermissionError) return withNoStore(historyPermissionError);
    const seen = new Map<string, { filename: string; exportedAt: string; size: number }>();
    for (const dir of getExportDirs()) {
      try {
        await fs.mkdir(dir, { recursive: true });
        await cleanupOldExports(dir);
        const entries = await fs.readdir(dir);
        for (const name of entries) {
          if (!name.endsWith('.xlsx')) continue;
          const filePermission = name.startsWith('销售单-') ? 'sales.export'
            : name.startsWith('商品列表-') ? 'products.export'
              : name.startsWith('客户欠款表-') ? 'customers.export' : null;
          if (!filePermission || !hasPermission(auth.user, filePermission)) continue;
          const metadata = await readExportMetadata(dir, name);
          if (!canAccessHistoricalExport({ role: auth.user.role, userId: auth.user.userId, permissions: auth.user.permissions, metadata })) continue;
          const st = await fs.stat(path.join(dir, name)).catch(() => null);
          if (!st) continue;
          const existing = seen.get(name);
          const iso = st.mtime.toISOString();
          if (!existing || existing.exportedAt < iso) {
            seen.set(name, { filename: name, exportedAt: iso, size: st.size });
          }
        }
      } catch {
        // 忽略单个目录无权限的情况，继续读取备用目录
      }
    }
    const records = Array.from(seen.values()).sort((a, b) => (a.exportedAt < b.exportedAt ? 1 : -1));
    return noStoreJson(
      { items: records.slice(0, 100) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // 2. 重新下载历史导出文件
  const downloadFile = sp.get('download');
  if (downloadFile) {
    if (!/^[\u4e00-\u9fa5a-zA-Z0-9._-]+\.xlsx$/.test(downloadFile) || downloadFile.includes('..')) {
      return noStoreJson({ error: '非法文件名' }, { status: 400 });
    }
    const filePermission = downloadFile.startsWith('销售单-') ? 'sales.export'
      : downloadFile.startsWith('商品列表-') ? 'products.export'
        : downloadFile.startsWith('客户欠款表-') ? 'customers.export' : null;
    if (!filePermission) return noStoreJson({ error: '无权下载该导出文件' }, { status: 403 });
    const downloadPermissionError = requirePermission(auth.user, filePermission);
    if (downloadPermissionError) return withNoStore(downloadPermissionError);
    let deniedByFileOwner = false;
    for (const dir of getExportDirs()) {
      try {
        const metadata = await readExportMetadata(dir, downloadFile);
        if (!canAccessHistoricalExport({ role: auth.user.role, userId: auth.user.userId, permissions: auth.user.permissions, metadata })) {
          await fs.access(path.join(dir, downloadFile));
          deniedByFileOwner = true;
          continue;
        }
        const buf = await fs.readFile(path.join(dir, downloadFile));
        return new NextResponse(buf, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(downloadFile)}`,
            'Cache-Control': 'private, no-store, max-age=0',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        // 继续尝试下一个目录
      }
    }
    if (deniedByFileOwner) return noStoreJson({ error: '该历史导出文件包含其他操作人的数据或当前账号无权查看其中的敏感字段' }, { status: 403 });
    return noStoreJson({ error: '该导出文件不存在或已超过 7 天被自动清理' }, { status: 404 });
  }

  const type = sp.get('type') || 'sales';
  const modulePermission: Record<string, string> = { sales: 'sales.export', products: 'products.export', customers: 'customers.export' };
  const requiredPermission = modulePermission[type];
  if (!requiredPermission) return noStoreJson({ error: '不支持的导出类型' }, { status: 400 });
  const permissionError = requirePermission(auth.user, requiredPermission);
  if (permissionError) return withNoStore(permissionError);
  const q = (sp.get('q') || '').trim();
  const isAdmin = auth.user.role === UserRole.ADMIN;
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');
  const ip = getClientIp(req);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = auth.user.name;
  workbook.created = new Date();

  let filename = `导出_${makeTimestamp()}.xlsx`;
  let rowCount = 0;
  let sensitivePermissions: string[] = [];

  if (type === 'sales') {
    const startDate = (sp.get('startDate') || '').trim();
    const endDate = (sp.get('endDate') || '').trim();
    if (firstInvalidBusinessDateQueryParam(sp, ['startDate', 'endDate'])) return noStoreJson({ error: '日期无效' }, { status: 400 });
    const hideVoided = sp.get('hideVoided') !== '0';
    const idsParam = (sp.get('ids') || '').trim();
    if (idsParam.length > 40000) return noStoreJson({ error: '勾选单据过多，请分批导出' }, { status: 400 });
    const selectedIds = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (selectedIds.length > 2000) return noStoreJson({ error: '单次最多勾选 2000 条导出，请分批操作' }, { status: 400 });
    const includeSummary = sp.get('summary') === '1';
    const colsParam = (sp.get('cols') || '').trim();
    const requestedKeys = colsParam
      ? colsParam.split(',').map((s) => s.trim()).filter(Boolean)
      : DEFAULT_SALES_EXPORT_KEYS;

    const colMap = new Map(SALES_EXPORT_COLUMNS.map((c) => [c.key, c]));
    const canExportColumn = (c: SalesExportColDef) =>
      (!c.adminOnly || isAdmin)
      && (c.key !== 'grossProfit' || hasPermission(auth.user, 'sensitive.grossProfit'))
      && (c.key !== 'orderRemark' || hasPermission(auth.user, 'sensitive.customerAddress'))
      && (c.key !== 'itemRemark' || canViewRemark)
      && (c.key !== 'unpaidAmount' || hasPermission(auth.user, 'sensitive.unpaidAmount'))
      && (c.key !== 'receivedAmount' || hasPermission(auth.user, 'sensitive.unpaidAmount'))
      && (c.key !== 'receiverPhone' || hasPermission(auth.user, 'sensitive.customerPhone'))
      && (c.key !== 'deliveryAddress' || hasPermission(auth.user, 'sensitive.customerAddress'));
    const activeCols = requestedKeys.map((k) => colMap.get(k)).filter((c): c is SalesExportColDef => Boolean(c && canExportColumn(c)));
    const finalCols = activeCols.length > 0 ? activeCols : SALES_EXPORT_COLUMNS.filter((c) => DEFAULT_SALES_EXPORT_KEYS.includes(c.key) && canExportColumn(c));
    sensitivePermissions = [
      ...(finalCols.some((c) => c.key === 'grossProfit') && hasPermission(auth.user, 'sensitive.grossProfit') ? ['sensitive.grossProfit'] : []),
      ...(finalCols.some((c) => c.key === 'unpaidAmount' || c.key === 'receivedAmount') && hasPermission(auth.user, 'sensitive.unpaidAmount') ? ['sensitive.unpaidAmount'] : []),
      ...(finalCols.some((c) => c.key === 'receiverPhone') && hasPermission(auth.user, 'sensitive.customerPhone') ? ['sensitive.customerPhone'] : []),
      ...(finalCols.some((c) => c.key === 'deliveryAddress' || c.key === 'orderRemark' || c.key === 'itemRemark') && canViewRemark ? ['sensitive.customerAddress'] : []),
    ];

    const advOrderType = sp.get('orderType') as OrderType | null;
    const advCustomerId = (sp.get('customerId') || '').trim();
    const advCustomerName = (sp.get('customerName') || '').trim();
    const advSalespersonName = (sp.get('salespersonName') || '').trim();
    const advCreatorName = (sp.get('creatorName') || '').trim();
    const advPaymentStatus = sp.get('paymentStatus') as PaymentStatus | null;
    const advInvoiceStatus = sp.get('invoiceStatus') as 'UNINVOICED' | 'INVOICED' | null;
    const badEnum = invalidEnumQuery(sp, { orderType: OrderType, paymentStatus: PaymentStatus, invoiceStatus: ['UNINVOICED', 'INVOICED'] });
    if (badEnum) return withNoStore(badEnum);
    const advTrackingNo = (sp.get('trackingNo') || '').trim();
    const advRemark = (sp.get('remark') || '').trim();
    const advProductName = (sp.get('productName') || '').trim();
    const advSpec = (sp.get('spec') || '').trim();
    const advSkuCode = (sp.get('skuCode') || '').trim();
    const advBarcode = (sp.get('barcode') || '').trim();
    const advItemRemark = (sp.get('itemRemark') || '').trim();
    // v2.1.78：税收编码导出条件与列表完全一致——先解析成商品 ID，再按明细 productId 过滤，
    // 否则导出会把列表里已经被筛掉的单据也导出来（条件被静默丢弃）
    const advTaxCode = (sp.get('taxCode') || '').trim();
    if (isItemMasterFilterTermTooLong(advTaxCode)) return noStoreJson({ error: '查询条件过长' }, { status: 400 });

    const filterWhere: Prisma.SalesOrderWhereInput = {
      ...(hideVoided ? { status: { not: OrderStatus.VOIDED } } : {}),
      ...(advOrderType && ['SALE', 'RETURN', 'QUOTE'].includes(advOrderType) ? { orderType: advOrderType } : {}),
      ...(advCustomerId
        ? { customerId: advCustomerId }
        : advCustomerName
          ? { customerName: { contains: advCustomerName, mode: 'insensitive' } }
          : {}),
      ...(advSalespersonName ? { salespersonName: { contains: advSalespersonName, mode: 'insensitive' } } : {}),
      ...(advCreatorName ? { creatorName: { contains: advCreatorName, mode: 'insensitive' } } : {}),
      ...(advPaymentStatus && ['UNPAID', 'PARTIAL', 'PAID'].includes(advPaymentStatus) ? { paymentStatus: advPaymentStatus } : {}),
      ...(advInvoiceStatus && ['UNINVOICED', 'INVOICED'].includes(advInvoiceStatus) ? { invoiceStatus: advInvoiceStatus } : {}),
      ...(advTrackingNo ? { trackingNo: { contains: advTrackingNo, mode: 'insensitive' } } : {}),
      ...(advRemark && canViewRemark ? { remark: { contains: advRemark, mode: 'insensitive' } } : {}),
      ...(startDate || endDate
        ? {
            orderDate: {
              ...(startDate ? { gte: new Date(`${startDate}T00:00:00+08:00`) } : {}),
              ...(endDate ? { lte: new Date(`${endDate}T23:59:59.999+08:00`) } : {}),
            },
          }
        : {}),
      ...(q
        ? {
            OR: [
              { orderNo: { contains: q, mode: 'insensitive' } },
              { customerName: { contains: q, mode: 'insensitive' } },
              ...(canViewRemark ? [{ remark: { contains: q, mode: 'insensitive' as const } }] : []),
              {
                items: {
                  some: {
                    OR: [
                      { productName: { contains: q, mode: 'insensitive' } },
                      { skuCode: { contains: q, mode: 'insensitive' } },
                      { barcode: { contains: q, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const advItemWhere: Prisma.SalesOrderItemWhereInput = {};
    if (advProductName) {
      advItemWhere.OR = [
        { productName: { contains: advProductName, mode: 'insensitive' } },
        { skuCode: { contains: advProductName, mode: 'insensitive' } },
        { product: { pinyin: { contains: advProductName.toLowerCase() } } },
      ];
    }
    if (advSpec) advItemWhere.spec = { contains: advSpec, mode: 'insensitive' };
    if (advSkuCode) advItemWhere.skuCode = { contains: advSkuCode, mode: 'insensitive' };
    if (advBarcode) advItemWhere.barcode = { contains: advBarcode, mode: 'insensitive' };
    if (advItemRemark && canViewRemark) advItemWhere.remark = { contains: advItemRemark, mode: 'insensitive' };
    if (advTaxCode) {
      // 空数组是有意义的（没有任何商品的税收编码命中 → 零行），不能退化成「不带该条件」
      const taxCodeProductIds = await resolveTaxCodeProductIds(auth.user.tenantSchema, advTaxCode);
      advItemWhere.productId = { in: taxCodeProductIds.ids };
    }
    if (Object.keys(advItemWhere).length > 0) {
      filterWhere.items = { some: advItemWhere };
    }

    const SALES_EXPORT_MAX_ORDERS = 10000;
    const orders = await prisma.salesOrder.findMany({
      where: selectedIds.length > 0 ? { AND: [filterWhere, { id: { in: selectedIds } }] } : filterWhere,
      include: {
        items: {
          orderBy: { lineNo: 'asc' },
          include: {
            product: {
              // v2.1.78：税收编码按「规格优先、商品回退」导出（见 src/lib/line-tax-code.ts）。
              // 明细与规格之间只有 variantId，没有 Prisma 关联，所以必须随行带出规格的编码。
              select: {
                brand: true,
                category: true,
                taxCode: true,
                variants: { select: { id: true, taxCode: true } },
              },
            },
          },
        },
        account: { select: { name: true } },
      },
      orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }],
      take: SALES_EXPORT_MAX_ORDERS + 1,
    });
    if (orders.length > SALES_EXPORT_MAX_ORDERS) {
      return noStoreJson({ error: `符合条件的销售单超过 ${SALES_EXPORT_MAX_ORDERS.toLocaleString()} 单，请缩小日期或筛选条件后分批导出` }, { status: 400 });
    }

    const sheet = workbook.addWorksheet('销售单', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = finalCols.map((c) => ({ header: c.header, key: c.key, width: c.width }));

    const payMap = { UNPAID: '未结清', PARTIAL: '部分结清', PAID: '已结清' };
    const typeMap = { SALE: '销售单', RETURN: '退货单', QUOTE: '报价单' };

    const thinBorder: Partial<ExcelJS.Borders> = {
      top: { style: 'thin', color: { argb: 'FFD9E2EC' } },
      left: { style: 'thin', color: { argb: 'FFD9E2EC' } },
      bottom: { style: 'thin', color: { argb: 'FFD9E2EC' } },
      right: { style: 'thin', color: { argb: 'FFD9E2EC' } },
    };

    const itemAmounts: number[] = [];
    const receivableAmounts: number[] = [];
    const discountedAmounts: number[] = [];
    let hasVoidedOrExcluded = false;
    let hasMixedSignOrders = false;
    let orderSeq = 0;
    for (const o of orders) {
      orderSeq++;
      const isExcludedStatus = o.status !== OrderStatus.COMPLETED;
      const isQuote = o.orderType === OrderType.QUOTE;
      const isReturn = o.orderType === OrderType.RETURN;
      if (isExcludedStatus) {
        hasVoidedOrExcluded = true;
      } else if (isQuote && advOrderType !== OrderType.QUOTE) {
        hasVoidedOrExcluded = true;
      } else {
        const sign = isReturn && advOrderType !== OrderType.RETURN ? -1 : 1;
        if (sign < 0) hasMixedSignOrders = true;
        receivableAmounts.push(sign * Number(o.receivableAmount ?? 0));
        discountedAmounts.push(sign * Number(o.discountedAmount ?? 0));
        for (const line of o.items) {
          itemAmounts.push(sign * Number(line.amount ?? 0));
        }
      }
      const orderItems = o.items.length > 0 ? o.items : [null];
      const startRow = sheet.rowCount + 1;

      orderItems.forEach((it, idx) => {
        const isFirstLine = idx === 0;
        const rowObj: Record<string, string | number> = {};

        for (const col of finalCols) {
          if (col.level === 'order') {
            if (!isFirstLine) {
              rowObj[col.key] = '';
              continue;
            }
            switch (col.key) {
              case 'seq': rowObj[col.key] = orderSeq; break;
              case 'orderDate': rowObj[col.key] = formatBusinessDate(o.orderDate); break;
              case 'invoiceStatus': rowObj[col.key] = o.invoiceStatus === 'INVOICED' ? '已开票' : '未开票'; break;
              case 'orderNo': rowObj[col.key] = o.orderNo; break;
              case 'orderType': rowObj[col.key] = typeMap[o.orderType]; break;
              case 'customerName': rowObj[col.key] = o.customerName; break;
              case 'orderDiscount': rowObj[col.key] = Number(o.discountPercent); break;
              case 'discountedAmount': rowObj[col.key] = Number(o.discountedAmount); break;
              case 'freightAmount': rowObj[col.key] = Number(o.freightAmount); break;
              case 'receivableAmount': rowObj[col.key] = Number(o.receivableAmount); break;
              case 'receivedAmount': rowObj[col.key] = hasPermission(auth.user, 'sensitive.unpaidAmount') ? Number(o.receivedAmount) : ''; break;
              case 'unpaidAmount': rowObj[col.key] = hasPermission(auth.user, 'sensitive.unpaidAmount') ? Number(o.unpaidAmount) : ''; break;
              case 'grossProfit': rowObj[col.key] = hasPermission(auth.user, 'sensitive.grossProfit') ? Number(o.grossProfit) : ''; break;
              case 'paymentStatus': rowObj[col.key] = payMap[o.paymentStatus]; break;
              case 'accountName': rowObj[col.key] = o.account?.name || ''; break;
              case 'orderRemark': rowObj[col.key] = hasPermission(auth.user, 'sensitive.customerAddress') ? (o.remark || '') : ''; break;
              case 'salespersonName': rowObj[col.key] = o.salespersonName || ''; break;
              case 'receiverName': rowObj[col.key] = o.receiverName || ''; break;
              case 'receiverPhone': rowObj[col.key] = hasPermission(auth.user, 'sensitive.customerPhone') ? (o.receiverPhone || '') : ''; break;
              case 'deliveryAddress': rowObj[col.key] = hasPermission(auth.user, 'sensitive.customerAddress') ? (o.deliveryAddress || '') : ''; break;
            }
          } else if (it) {
            const unitPrice = Number(it.unitPrice);
            const disc = Number(it.discountPercent ?? 100);
            const discountedPrice = Math.round(unitPrice * (disc / 100) * 100) / 100;
            switch (col.key) {
              case 'productName': rowObj[col.key] = it.productName; break;
              case 'barcode': rowObj[col.key] = it.barcode || ''; break;
              case 'spec': rowObj[col.key] = it.spec || ''; break;
              case 'skuCode': rowObj[col.key] = it.skuCode || ''; break;
              case 'brand': rowObj[col.key] = it.product?.brand || ''; break;
              case 'category': rowObj[col.key] = it.product?.category || ''; break;
              // 规格编码优先、规格没填时回退商品编码（销售明细表没有 taxCode 列，见 line-tax-code.ts）
              case 'taxCode': rowObj[col.key] = resolveLineTaxCode(it); break;
              case 'unit': rowObj[col.key] = it.unit; break;
              case 'qty': rowObj[col.key] = Number(it.qty); break;
              case 'unitPrice': rowObj[col.key] = unitPrice; break;
              case 'lineDiscount': rowObj[col.key] = disc; break;
              case 'discountedPrice': rowObj[col.key] = discountedPrice; break;
              case 'amount': rowObj[col.key] = Number(it.amount); break;
              case 'itemRemark': rowObj[col.key] = canViewRemark ? it.remark || '' : ''; break;
            }
          }
        }
        const addedRow = sheet.addRow(sanitizeSpreadsheetRow(rowObj));
        addedRow.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        addedRow.eachCell({ includeEmpty: true }, (cell) => {
          cell.border = thinBorder;
        });
      });

      const endRow = sheet.rowCount;
      if (endRow > startRow) {
        finalCols.forEach((col, cIdx) => {
          if (col.level === 'order') {
            sheet.mergeCells(startRow, cIdx + 1, endRow, cIdx + 1);
          }
        });
      }
    }

    if (includeSummary) {
      const lastDataRow = sheet.rowCount;
      const plan = resolveSalesExportSummaryPlan(finalCols, lastDataRow, {
        itemAmount: sumMoney(itemAmounts),
        receivableAmount: sumMoney(receivableAmounts),
        discountedAmount: sumMoney(discountedAmounts),
      }, {
        allowSumFormula: !hasVoidedOrExcluded && !hasMixedSignOrders,
      });
      const summaryRow = sheet.addRow(new Array(plan.totalCols).fill(''));
      summaryRow.height = 22;
      summaryRow.alignment = { horizontal: 'center', vertical: 'middle' };

      const amountCellVal = plan.amountFormula
        ? { formula: plan.amountFormula, result: plan.amountValue }
        : plan.amountValue;

      if (plan.layout === 'single-col') {
        const cell = summaryRow.getCell(1);
        cell.value = `合计：${plan.chineseText}（¥${plan.amountValue.toFixed(2)}）`;
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      } else if (plan.layout === 'merged-text') {
        const labelCell = summaryRow.getCell(1);
        labelCell.value = '合计：';
        labelCell.alignment = { horizontal: 'center', vertical: 'middle' };
        const txtCell = summaryRow.getCell(2);
        txtCell.value = `${plan.chineseText}（¥${plan.amountValue.toFixed(2)}）`;
        txtCell.alignment = { horizontal: 'left', vertical: 'middle' };
        if (plan.totalCols > 2) {
          sheet.mergeCells(plan.summaryRow, 2, plan.summaryRow, plan.totalCols);
        }
      } else if (plan.layout === 'amount-first') {
        const amtCell = summaryRow.getCell(1);
        amtCell.value = amountCellVal;
        amtCell.numFmt = SUMMARY_CURRENCY_NUM_FMT;
        amtCell.alignment = { horizontal: 'center', vertical: 'middle' };
        const txtCell = summaryRow.getCell(2);
        txtCell.value = `合计：${plan.chineseText}`;
        txtCell.alignment = { horizontal: 'left', vertical: 'middle' };
        if (plan.totalCols > 2) {
          sheet.mergeCells(plan.summaryRow, 2, plan.summaryRow, plan.totalCols);
        }
      } else if (plan.layout === 'two-col') {
        const txtCell = summaryRow.getCell(1);
        txtCell.value = `合计：${plan.chineseText}`;
        txtCell.alignment = { horizontal: 'left', vertical: 'middle' };
        const amtCell = summaryRow.getCell(2);
        amtCell.value = amountCellVal;
        amtCell.numFmt = SUMMARY_CURRENCY_NUM_FMT;
        amtCell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (plan.layout === 'amount-second') {
        const labelCell = summaryRow.getCell(1);
        labelCell.value = '合计：';
        labelCell.alignment = { horizontal: 'center', vertical: 'middle' };
        const amtCell = summaryRow.getCell(2);
        amtCell.value = amountCellVal;
        amtCell.numFmt = SUMMARY_CURRENCY_NUM_FMT;
        amtCell.alignment = { horizontal: 'center', vertical: 'middle' };
        const upperCell = summaryRow.getCell(3);
        upperCell.value = plan.upperFormula
          ? { formula: plan.upperFormula, result: plan.chineseText }
          : plan.chineseText;
        upperCell.alignment = { horizontal: 'left', vertical: 'middle' };
        if (plan.totalCols > 3) {
          sheet.mergeCells(plan.summaryRow, 3, plan.summaryRow, plan.totalCols);
        }
      } else {
        const labelCell = summaryRow.getCell(1);
        labelCell.value = '合计：';
        labelCell.alignment = { horizontal: 'center', vertical: 'middle' };

        const upperCell = summaryRow.getCell(2);
        upperCell.value = plan.upperFormula
          ? { formula: plan.upperFormula, result: plan.chineseText }
          : plan.chineseText;
        upperCell.alignment = { horizontal: 'left', vertical: 'middle' };
        if (plan.amountCol - 1 > 2) {
          sheet.mergeCells(plan.summaryRow, 2, plan.summaryRow, plan.amountCol - 1);
        }

        const amtCell = summaryRow.getCell(plan.amountCol);
        amtCell.value = amountCellVal;
        amtCell.numFmt = SUMMARY_CURRENCY_NUM_FMT;
        amtCell.alignment = { horizontal: 'center', vertical: 'middle' };
      }

      summaryRow.eachCell({ includeEmpty: true }, (cell) => {
        cell.border = thinBorder;
      });
    }

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6FAFC' } };
    headerRow.alignment = { horizontal: 'center', vertical: 'middle' };
    headerRow.height = 24;
    headerRow.eachCell({ includeEmpty: true }, (cell) => {
      cell.border = thinBorder;
    });
    rowCount = orders.length;
    filename = `销售单-${makeTimestamp()}.xlsx`;
  } else if (type === 'products') {
    const canSearchPurchasePrice = hasPermission(auth.user, 'sensitive.purchasePrice');
    const filters = parseProductSearchFilters(sp, canSearchPurchasePrice);
    if (!filters.brand) filters.brand = (sp.get('brand') || '').trim();
    const where = buildProductSearchWhere(filters, canSearchPurchasePrice) as Prisma.ProductWhereInput;
    // v2.1.91：商品列表勾选后导出只导选中的（与销售单导出的 `ids` 同一口径）；
    // 旧导出接口忽略勾选，全部按筛选条件导出。
    const idsParam = (sp.get('ids') || '').trim();
    if (idsParam.length > 40000) return noStoreJson({ error: '勾选商品过多，请分批导出' }, { status: 400 });
    let targetExportIds: string[] | null = idsParam ? idsParam.split(',').map((value) => value.trim()).filter(Boolean) : null;
    if (targetExportIds && targetExportIds.length > 2000) return noStoreJson({ error: '单次最多勾选 2000 条导出，请分批操作' }, { status: 400 });
    if (targetExportIds && targetExportIds.length === 0) targetExportIds = null;
    const PRODUCTS_EXPORT_MAX_ROWS = 30000;
    if (filters.lowStockOnly) {
      const lowIds = targetExportIds
        ? await prisma.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM products
            WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
              AND id = ANY(${targetExportIds}::text[])
          `
        : await prisma.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM products
            WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
            ORDER BY updated_at DESC, id ASC
            LIMIT 30001
          `;
      if (lowIds.length > PRODUCTS_EXPORT_MAX_ROWS) {
        return noStoreJson({ error: `符合条件的商品超过 ${PRODUCTS_EXPORT_MAX_ROWS.toLocaleString()} 条，请缩小筛选条件后分批导出` }, { status: 400 });
      }
      targetExportIds = lowIds.map((row) => row.id);
    }
    let products: Awaited<ReturnType<typeof prisma.product.findMany>>;
    if (targetExportIds && targetExportIds.length > 5000) {
      const existingAnd = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      const fetched: Awaited<ReturnType<typeof prisma.product.findMany>> = [];
      for (let i = 0; i < targetExportIds.length; i += 5000) {
        const chunk = targetExportIds.slice(i, i + 5000);
        const batch = await prisma.product.findMany({
          where: { ...where, AND: [...existingAnd, { id: { in: chunk } }] },
          orderBy: { updatedAt: 'desc' },
        });
        fetched.push(...batch);
      }
      fetched.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
      products = fetched;
    } else {
      if (targetExportIds) {
        const existingAnd = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
        where.AND = [...existingAnd, { id: { in: targetExportIds } }];
      }
      products = await prisma.product.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        take: PRODUCTS_EXPORT_MAX_ROWS + 1,
      });
      if (products.length > PRODUCTS_EXPORT_MAX_ROWS) {
        return noStoreJson({ error: `符合条件的商品超过 ${PRODUCTS_EXPORT_MAX_ROWS.toLocaleString()} 条，请缩小筛选条件后分批导出` }, { status: 400 });
      }
    }

    const sheet = workbook.addWorksheet('商品档案列表', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: '商品名称', key: 'name', width: 28 },
      { header: '规格', key: 'spec', width: 18 },
      { header: '税收分类编码', key: 'taxCode', width: 16 },
      { header: '条形码', key: 'barcode', width: 18 },
      { header: '商品类别', key: 'category', width: 14 },
      { header: '品牌', key: 'brand', width: 12 },
      { header: '主单位', key: 'primaryUnit', width: 10 },
      { header: '当前库存', key: 'stockQty', width: 12 },
      { header: '预警下限', key: 'minStock', width: 12 },
      ...(hasPermission(auth.user, 'sensitive.purchasePrice') ? [{ header: '进货价', key: 'purchasePrice', width: 12 }] : []),
      ...(hasPermission(auth.user, 'sensitive.costPrice') ? [{ header: '成本价', key: 'costPrice', width: 12 }] : []),
      { header: '批发价', key: 'wholesalePrice', width: 12 },
      { header: '零售价', key: 'retailPrice', width: 12 },
      ...(canViewRemark ? [{ header: '备注', key: 'remark', width: 24 }] : []),
    ];

    sensitivePermissions = [
      ...(hasPermission(auth.user, 'sensitive.purchasePrice') ? ['sensitive.purchasePrice'] : []),
      ...(hasPermission(auth.user, 'sensitive.costPrice') ? ['sensitive.costPrice'] : []),
      ...(canViewRemark ? ['sensitive.customerAddress'] : []),
    ];
    for (const p of products) {
      sheet.addRow(sanitizeSpreadsheetRow({
        name: p.name,
        spec: p.spec || '',
        taxCode: p.taxCode || '',
        barcode: p.barcode || '',
        category: p.category || '',
        brand: p.brand || '',
        primaryUnit: p.primaryUnit,
        stockQty: Number(p.stockQty),
        minStock: Number(p.minStock),
        ...(hasPermission(auth.user, 'sensitive.purchasePrice') ? { purchasePrice: Number(p.purchasePrice) } : {}),
        ...(hasPermission(auth.user, 'sensitive.costPrice') ? { costPrice: Number(p.costPrice) } : {}),
        wholesalePrice: Number(p.wholesalePrice),
        retailPrice: Number(p.retailPrice),
        ...(canViewRemark ? { remark: p.remark || '' } : {}),
      }));
    }

    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6FAFC' } };
    rowCount = products.length;
    filename = `商品列表-${makeTimestamp()}.xlsx`;
  } else if (type === 'customers') {
    const sensitivePermissionError = requirePermission(auth.user, 'sensitive.customerDebt');
    if (sensitivePermissionError) return withNoStore(sensitivePermissionError);
    const canSearchCustomerPhone = hasPermission(auth.user, 'sensitive.customerPhone');
    const onlyDebtors = sp.get('onlyDebtors') === '1';
    const customerIdsParam = (sp.get('ids') || '').trim();
    if (customerIdsParam.length > 40000) return withNoStore(noStoreJson({ error: '勾选客户过多，请分批导出' }, { status: 400 }));
    const exportCustomerIds = customerIdsParam ? customerIdsParam.split(',').map((v) => v.trim()).filter(Boolean) : [];
    if (exportCustomerIds.length > 2000) return withNoStore(noStoreJson({ error: '单次最多勾选 2000 条导出，请分批操作' }, { status: 400 }));
    const CUSTOMERS_EXPORT_MAX_ROWS = 30000;
    const customers = await prisma.customer.findMany({
      where: {
        isActive: true,
        ...(exportCustomerIds.length > 0 ? { id: { in: exportCustomerIds } } : {}),
        ...(onlyDebtors ? { debtBalance: { gt: 0 } } : {}),
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { pinyin: { contains: q.toLowerCase() } },
                ...(canSearchCustomerPhone ? [{ phone: { contains: q } }] : []),
              ],
            }
          : {}),
      },
      orderBy: [{ debtBalance: 'desc' }, { updatedAt: 'desc' }],
      take: CUSTOMERS_EXPORT_MAX_ROWS + 1,
    });
    if (customers.length > CUSTOMERS_EXPORT_MAX_ROWS) {
      return withNoStore(noStoreJson({ error: `符合条件的客户超过 ${CUSTOMERS_EXPORT_MAX_ROWS.toLocaleString()} 条，请缩小筛选条件后分批导出` }, { status: 400 }));
    }

    const sheet = workbook.addWorksheet('客户欠款表', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: '客户名称', key: 'name', width: 24 },
      ...(hasPermission(auth.user, 'sensitive.customerPhone') ? [{ header: '联系人', key: 'contact', width: 14 }] : []),
      ...(hasPermission(auth.user, 'sensitive.customerPhone') ? [{ header: '联系电话', key: 'phone', width: 16 }] : []),
      ...(hasPermission(auth.user, 'sensitive.customerAddress') ? [{ header: '收货地址', key: 'address', width: 32 }] : []),
      { header: '授信额度', key: 'creditLimit', width: 14 },
      ...(hasPermission(auth.user, 'sensitive.customerDebt') ? [{ header: '当前累计欠款', key: 'debtBalance', width: 16 }] : []),
      ...(hasPermission(auth.user, 'sensitive.customerAddress') ? [{ header: '备注', key: 'remark', width: 26 }] : []),
    ];

    sensitivePermissions = [
      // customerDebt is required above for this export; retain it in the sensitive-export audit metadata.
      'sensitive.customerDebt',
      ...(hasPermission(auth.user, 'sensitive.customerPhone') ? ['sensitive.customerPhone'] : []),
      ...(hasPermission(auth.user, 'sensitive.customerAddress') ? ['sensitive.customerAddress'] : []),
    ];
    let totalDebt = 0;
    for (const c of customers) {
      const debt = Number(c.debtBalance);
      totalDebt += debt;
      sheet.addRow(sanitizeSpreadsheetRow({
        name: c.name,
        ...(hasPermission(auth.user, 'sensitive.customerPhone') ? { contact: c.contact || '' } : {}),
        ...(hasPermission(auth.user, 'sensitive.customerPhone') ? { phone: c.phone || '' } : {}),
        ...(hasPermission(auth.user, 'sensitive.customerAddress') ? { address: c.address || '' } : {}),
        creditLimit: Number(c.creditLimit),
        ...(hasPermission(auth.user, 'sensitive.customerDebt') ? { debtBalance: debt } : {}),
        ...(hasPermission(auth.user, 'sensitive.customerAddress') ? { remark: c.remark || '' } : {}),
      }));
    }
    if (hasPermission(auth.user, 'sensitive.customerDebt')) sheet.addRow({ name: '合计', debtBalance: Math.round(totalDebt * 100) / 100 }).font = { bold: true };
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6FAFC' } };
    rowCount = customers.length;
    filename = `客户欠款表-${makeTimestamp()}.xlsx`;
  } else {
    return noStoreJson({ error: '不支持的导出类型' }, { status: 400 });
  }

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  // 持久化保存最近 7 天导出记录，供「导出记录」弹窗随时再次下载
  await persistExportFile(filename, buffer, { ownerId: auth.user.userId, sensitivePermissions });

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'DATA_EXPORT',
    entityType: type.toUpperCase(),
    ipAddress: ip,
    summary: `导出 Excel (.xlsx)：${filename}，共 ${rowCount} 条记录`,
  });

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
