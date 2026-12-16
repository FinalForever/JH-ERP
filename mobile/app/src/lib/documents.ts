/**
 * 单据打印 / 导出：复用电脑版打印模板（/api/print-templates + src/components/print/PrintRenderer），
 * - 打印：序列化渲染结果 → 服务器 /api/export/pdf 生成矢量 PDF → erpMobile.printPdf（AirPrint）；
 * - 分享 PDF：同一服务器矢量 PDF → erpMobile.sharePdf（存储到「文件」、微信、AirDrop）；
 * - 分享图片：html-to-image 生成 2 倍高清 PNG → erpMobile.shareImage（存储到相册、微信）。
 */
import {
  pngBlobToDataUrl,
  renderElementToHdPngPreview,
  renderElementToImageExportFile,
  type ImageExportFile,
} from '../../../../src/lib/share-image.ts';
import type { ApiClient } from './api.ts';
import { serializeElementWithComputedStyles } from '../../../../src/lib/export-html.ts';
import {
  createA4SalesLayout,
  createHalfPaperSalesLayout,
  type PrintRenderContext,
  type PrintTemplateRecord,
} from '../../../../src/lib/print-template.ts';
import { fmtMoney, toChineseMoney, type SalesOrderRow } from '../../../../src/lib/types.ts';
import { isImageReady } from './image-ready.ts';
import { shanghaiDate } from './format.ts';
import { resolvePrintDebt } from '../../../../src/lib/print-debt.ts';
import { resolveLineTaxCode } from '../../../../src/lib/line-tax-code.ts';
import { isKnownAmount, printMoneyText } from '../../../../src/lib/print-geometry.ts';
import { printPdfBlob, sharePdfBlob, shareImageDataUrl, shareFileBlob, describeMobileResult } from './bridge.ts';

export type DocKind = 'SALES_ORDER' | 'QUOTE' | 'PURCHASE_ORDER';

export const FALLBACK_TEMPLATES: PrintTemplateRecord[] = [
  {
    id: 'fallback_half', name: '二等分（默认）', docType: 'SALES_ORDER', isDefault: true, paperType: 'HALF', widthMm: 241, heightMm: 139.7,
    marginTop: 5, marginBottom: 6, marginLeft: 5, marginRight: 5, repeatHeader: true, repeatFooter: true, footerHeightMm: 8, layoutJson: createHalfPaperSalesLayout(),
  },
  {
    id: 'fallback_a4', name: 'A4 标准送货单', docType: 'SALES_ORDER', isDefault: false, paperType: 'A4', widthMm: 210, heightMm: 297,
    marginTop: 10, marginBottom: 10, marginLeft: 10, marginRight: 10, repeatHeader: true, repeatFooter: true, footerHeightMm: 10, layoutJson: createA4SalesLayout(),
  },
];

/** 与 PrintOrderModal 一致：进货单没有自定义模板时，把销售模板文字替换为进货口径。 */
export function purchaseFallbackTemplates(): PrintTemplateRecord[] {
  return FALLBACK_TEMPLATES.map((template) => ({
    ...template,
    docType: 'PURCHASE_ORDER' as const,
    layoutJson: {
      elements: template.layoutJson.elements.map((element) => (element.type === 'text' && element.text
        ? {
          ...element,
          text: element.text
            .replace('【销售单】', '【进货入库单】')
            .replace('销 售 送 货 单', '进 货 入 库 单')
            .replace('客户名称：', '供应商：')
            .replace('本单应收:', '本单应付:')
            .replace('本单实收:', '本单实付:')
            .replace('本单欠款:', '挂应付:'),
        }
        : element)),
    },
  }));
}

export async function loadTemplates(api: ApiClient, kind: DocKind): Promise<PrintTemplateRecord[]> {
  try {
    const data = await api.get<{ items?: PrintTemplateRecord[] }>('/api/print-templates', { docType: kind });
    // 服务器返回当前保存的模板数据；客户端不再迁移旧持久化格式。
    if (data.items && data.items.length > 0) return data.items;
  } catch {
    // 使用内置默认模板
  }
  return kind === 'PURCHASE_ORDER' ? purchaseFallbackTemplates() : FALLBACK_TEMPLATES;
}

interface ShopInfo { shopName?: string; shopAddress?: string; shopPhone?: string; shopLogoUrl?: string | null; shopStampUrl?: string | null }

// v2.1.93：金额缺失/无权的判定与占位文字统一在 `src/lib/print-geometry.ts`（打印侧共用，可单测）
export { printMoneyText } from '../../../../src/lib/print-geometry.ts';

/** 与 PrintOrderModal.renderContext 相同的变量映射。 */
export function buildRenderContext(order: SalesOrderRow, settings: ShopInfo | null, customerDebt?: number): PrintRenderContext {
  // v2.1.91：此前欠款/累计欠款/抹零/结算账户与电脑端同一口径（退货单、草稿/报价单、预收款负数都算对）
  const debt = resolvePrintDebt(order, customerDebt);
  // v2.1.91：无 sensitive.unpaidAmount / sensitive.customerDebt 时后端整段剔除
  // unpaidAmount 与 customer.debtBalance（undefined，进货单映射后为 NaN），
  // 打印不能归零印假「0.00」欠款——未知一律输出「—」，真 0 照常印 0.00。
  const unpaidKnown = isKnownAmount(order.unpaidAmount);
  const orderCustomer = (order as SalesOrderRow & { customer?: { debtBalance?: unknown } | null }).customer;
  const customerDebtKnown = isKnownAmount(customerDebt) || isKnownAmount(orderCustomer?.debtBalance);
  // 销售单恒带 customer 对象：对象在而 debtBalance 缺失＝被权限剥离，累计欠款不可反推；
  // 无 customer 对象（进货单映射）才沿用 resolvePrintDebt 按本单欠款反推的回退口径。
  const customerDebtStripped = !customerDebtKnown && orderCustomer != null;
  const previousDebtText = unpaidKnown && !customerDebtStripped ? fmtMoney(debt.prevDebt) : '—';
  const totalDebtText = customerDebtKnown || (unpaidKnown && !customerDebtStripped) ? fmtMoney(debt.totalDebt) : '—';
  const discountAmt = Math.max(0, order.goodsAmount - order.discountedAmount);
  return {
    shopLogoUrl: settings?.shopLogoUrl || null,
    shopStampUrl: settings?.shopStampUrl || null,
    variables: {
      shop_name: settings?.shopName || '嘉恒进销存',
      shop_address: settings?.shopAddress || '',
      shop_phone: settings?.shopPhone || '',
      shop_bank: '',
      shop_bank_account: '',
      customer_name: order.customerName,
      customer_tax_no: '',
      delivery_address: order.deliveryAddress || '',
      receiver_phone: order.receiverPhone || '',
      receiver_name: order.receiverName || '',
      customer_remark: '',
      order_no: order.orderNo,
      order_date: shanghaiDate(order.orderDate),
      salesperson_name: order.salespersonName || '',
      creator_name: order.creatorName || '',
      discount_percent: `${order.discountPercent}%`,
      discount_amount: printMoneyText(discountAmt),
      discounted_amount: printMoneyText(order.discountedAmount),
      freight_amount: printMoneyText(order.freightAmount),
      rounding_amount: fmtMoney(debt.roundingAmount),
      receivable_amount: printMoneyText(order.receivableAmount),
      account_name: debt.accountName,
      received_amount: printMoneyText(order.receivedAmount),
      unpaid_amount: unpaidKnown ? fmtMoney(order.unpaidAmount) : '—',
      previous_debt: previousDebtText,
      total_debt: totalDebtText,
      amount_upper: isKnownAmount(order.receivableAmount) ? toChineseMoney(Number(order.receivableAmount)) : '***',
      order_remark: order.remark || '',
    },
    items: order.items.map((it) => ({
      lineNo: it.lineNo,
      productName: it.productName,
      spec: it.spec || '',
      skuCode: it.skuCode || '',
      barcode: it.barcode || '',
      brand: it.product?.brand || '',
      category: it.product?.category || '',
      supplierName: it.product?.supplierName || '',
      weight: it.product?.weight || '',
      origin: it.product?.origin || '',
      // v2.1.91：多规格单据的税收编码与图片优先取该规格的（与电脑端 PrintOrderModal 同口径；
      // 规格在 product.variants 里按 variantId 匹配，图片字段名为 image），无值回退主商品。
      taxCode: resolveLineTaxCode(it) || it.product?.taxCode || '',
      imageUrl: (it.variantId ? it.product?.variants?.find((v) => v.id === it.variantId)?.image : null) || it.product?.images?.[0] || '',
      customAttrs: it.product?.customAttrs || {},
      unit: it.unit,
      qty: Number(it.qty),
      // v2.1.93：被权限剔除的单价/金额保持「缺失」语义（NaN → 打印器输出 ***），不再变 0.00
      unitPrice: isKnownAmount(it.unitPrice) ? Number(it.unitPrice) : Number.NaN,
      discountPercent: Number(it.discountPercent ?? 100),
      amount: isKnownAmount(it.amount) ? Number(it.amount) : Number.NaN,
      remark: it.remark || '',
    })),
  };
}

/** 进货单映射为打印用的单据结构（与 PurchasesView.toPrintableOrder 一致）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function purchaseToPrintable(
  po: any,
  options: { canSeeUnitPrice?: boolean; canSeePayable?: boolean; canSeeUnpaid?: boolean } = {},
): SalesOrderRow {
  // v2.1.93：无 sensitive.purchasePrice 时接口把明细 unitPrice/amount 整个剔除；
  // 无 sensitive.supplierDebt 时前端不展示应付/已付；无 sensitive.unpaidAmount 时未付被剔除。
  // 三种情况都要保持「缺失」语义（NaN / undefined）→ 打印与文字分享输出 ***，不再把缺失印成 ¥0.00。
  const hideUnitPrice = options.canSeeUnitPrice === false;
  const hidePayable = options.canSeePayable === false;
  const hideUnpaid = options.canSeeUnpaid === false;
  const payable = hidePayable ? Number.NaN : Number(po.payableAmount);
  const paid = hidePayable ? Number.NaN : Number(po.paidAmount);
  return {
    id: po.id, orderNo: po.orderNo, orderType: 'SALE', status: po.status, orderDate: po.orderDate,
    customerId: po.supplierId, customerName: po.supplierName, salespersonId: null, salespersonName: po.creatorName || '', creatorName: po.creatorName || '',
    totalQty: Number(po.totalQty), goodsAmount: payable, discountPercent: 100, discountedAmount: payable, freightAmount: 0,
    receivableAmount: payable, receivedAmount: paid, unpaidAmount: hideUnpaid ? Number.NaN : Number(po.unpaidAmount), paymentStatus: po.paymentStatus,
    invoiceStatus: 'UNINVOICED', printStatus: 'UNPRINTED', accountId: po.accountId, deliveryCompany: null, trackingNo: null, deliveryAddress: null,
    receiverName: null, receiverPhone: null, remark: po.remark, attachments: [],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    items: (po.items || []).map((it: any) => ({
      // v2.1.91：带上 variantId，多规格进货行打印才能取该规格的税收编码/图片
      id: it.id, lineNo: it.lineNo, productId: it.productId, variantId: it.variantId ?? null, productName: it.productName, spec: it.spec, skuCode: it.skuCode,
      barcode: it.barcode || it.product?.barcode || null, unit: it.unit, unitRate: Number(it.unitRate || 1), qty: Number(it.qty),
      unitPrice: hideUnitPrice || !isKnownAmount(it.unitPrice) ? Number.NaN : Number(it.unitPrice),
      discountPercent: 100,
      amount: hideUnitPrice || !isKnownAmount(it.amount) ? Number.NaN : Number(it.amount),
      remark: it.remark, product: it.product || null,
    })),
  };
}

/** 原生桥会把受保护图片替换为 blob: 地址；服务器 PDF 渲染需要原始 /api/uploads 路径才能内联印章与商品图。 */
export function restoreProtectedImageSources(html: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const source = /data-jh-mobile-image-source="([^"]+)"/i.exec(tag);
    if (!source) return tag;
    let path: string;
    try {
      const url = new URL(source[1].replace(/&amp;/g, '&'));
      path = `${url.pathname}${url.search}`;
    } catch {
      return tag;
    }
    if (!/^\/api\/uploads\//.test(path)) return tag;
    const safePath = path.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    return /\ssrc="[^"]*"/i.test(tag) ? tag.replace(/\ssrc="[^"]*"/i, ` src="${safePath}"`) : tag.replace(/<img\b/i, `<img src="${safePath}"`);
  });
}

export function docLabel(kind: DocKind, order: { status?: string; orderType?: string }): string {
  if (kind === 'PURCHASE_ORDER') return '进货单';
  if (order.status === 'DRAFT') return '预订单';
  if (order.orderType === 'QUOTE') return '报价单';
  if (order.orderType === 'RETURN') return '销售退货单';
  return '销售单';
}

export async function renderServerPdf(api: ApiClient, element: HTMLElement, template: PrintTemplateRecord, filename: string): Promise<Blob> {
  await waitForImages(element);
  const snapshot = serializeElementWithComputedStyles(element);
  const { blob } = await api.blob('/api/export/pdf', {
    method: 'POST',
    body: { html: restoreProtectedImageSources(snapshot.html), styleCss: snapshot.styleCss, filename, widthMm: template.widthMm, heightMm: template.heightMm },
  });
  return blob;
}

export async function printDocument(api: ApiClient, element: HTMLElement, template: PrintTemplateRecord, jobName: string) {
  const pdf = await renderServerPdf(api, element, template, `${jobName}.pdf`);
  return describeMobileResult(await printPdfBlob(pdf, jobName), '已发送至打印机', '打印失败');
}

export async function shareDocumentPdf(api: ApiClient, element: HTMLElement, template: PrintTemplateRecord, filename: string) {
  const pdf = await renderServerPdf(api, element, template, filename);
  return describeMobileResult(await sharePdfBlob(pdf, filename), '已导出 PDF', '分享 PDF 失败');
}

/** 等待离屏模板中的图片（Logo、印章、商品图）加载完成，最多等待 timeoutMs，超时按现状导出。 */
export async function waitForImages(element: HTMLElement, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const images = Array.from(element.querySelectorAll('img'));
    if (images.every((image) => isImageReady(image))) return;
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** 生成2倍高清预览；超过6页时只捕获前6页，避免超长画布占用浏览器资源。 */
export async function renderDocumentImage(element: HTMLElement): Promise<{
  dataUrl: string;
  totalPages: number;
  previewPageCount: number;
}> {
  await waitForImages(element);
  const preview = await renderElementToHdPngPreview(element);
  return { dataUrl: preview.dataUrl, totalPages: preview.pageCount, previewPageCount: preview.previewPageCount };
}

/** 与桌面端共用克隆画布路径：短单据输出 PNG，长单据输出分段 PNG ZIP。 */
export async function renderDocumentExportImage(element: HTMLElement, filename: string): Promise<ImageExportFile> {
  await waitForImages(element);
  return renderElementToImageExportFile(element, filename);
}

export async function shareDocumentImage(element: HTMLElement, filename: string) {
  const file = await renderDocumentExportImage(element, filename);
  const result = file.format === 'png'
    ? await shareImageDataUrl(await pngBlobToDataUrl(file.blob), file.filename)
    : await shareFileBlob(file.blob, file.filename, file.mimeType);
  const success = file.format === 'zip'
    ? `已导出分段 PNG ZIP（${file.pageCount}页，每段最多6页）`
    : '已导出图片';
  return describeMobileResult(result, success, '分享图片失败');
}
