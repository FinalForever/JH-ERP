'use client';
import { CspStyled } from '@/lib/csp-nonce';


import { useEffect, useMemo, useRef, useState } from 'react';
import { Printer, Copy, ImageDown, FileDown, X, Minus, Plus } from 'lucide-react';
import { SalesOrderRow, SystemSettings, fmtMoney, toChineseMoney } from '@/lib/types';
import {
  PrintRenderContext,
  PrintTemplateRecord,
  createA4SalesLayout,
  createHalfPaperSalesLayout,
} from '@/lib/print-template';
import { PrintRenderer } from '@/components/print/PrintRenderer';
import {
  copyElementPngToClipboard,
  LEGACY_DESKTOP_PNG_BYTES,
  MAX_TRANSFERABLE_PNG_BYTES,
  pngBlobToDataUrl,
  renderElementToImageExportFile,
  renderElementToHdPngBytes,
  renderElementToHdPngDataUrl,
  saveImageExportBlobToFile,
} from '@/lib/share-image';
import { exportOrderSheetsToPdf, requestPdfExport } from '@/lib/export-pdf';
import { getDocumentCspNonceAttribute } from '@/lib/csp-policy';
import { serializeElementWithComputedStyles } from '@/lib/export-html';
import { inlineSameOriginUploadImages } from '@/lib/export-html-images';
import { waitForPrintRenderReady } from '@/lib/print-render-ready';
import {
  PRINT_BOLD_STORAGE_KEY,
  buildBrowserPrintDocument,
  PRINT_FONT_OPTIONS,
  PRINT_FONT_STORAGE_KEY,
  PrintFontKey,
  normalizePrintFontKey,
  resolvePrintFontFamily,
  PRINT_STROKE_OPTIONS,
  PRINT_STROKE_STORAGE_KEY,
  PRINT_SYSTEM_DIALOG_STORAGE_KEY,
  PrintStrokeKey,
  normalizePrintStrokeKey,
  waitForPrintFonts,
} from '@/lib/print-layout';
import { PaperPrinterMappings, resolvePrinterForTemplate } from '@/lib/printer-routing';
import { blobToBase64, getMobileBridge } from '@/lib/mobile-bridge';
import { buildNativePrintLayout } from '@/lib/print-native-layout';
import { type DesktopPrintEngine, type NativePrintBridge, inlineNativeLayoutImages } from '@/lib/print-native-bridge';
import { resolvePrintDebt } from '@/lib/print-debt';
import { formatBusinessDate } from '@/lib/business-date';
import { resolveLineTaxCode } from '@/lib/line-tax-code';

interface DesktopBridge {
  isDesktop?: boolean;
  getPrinters?: () => Promise<{
    printers: Array<{ name: string; displayName: string; isDefault: boolean }>;
    lastPrinter: string;
    printerMappings?: PaperPrinterMappings;
  }>;
  printHtml?: (payload: {
    html: string;
    styleCss: string;
    deviceName?: string;
    copies?: number;
    widthMm: number;
    heightMm: number;
    landscape?: boolean;
    silent?: boolean;
    /** v2.1.21：旧客户端忽略此字段；新客户端用随安装包内置的字体 + 笔画补强 */
    printFont?: string;
  }) => Promise<{ ok: boolean; error?: string | null; fontReady?: boolean }>;
  /** v2.1.21 Windows 原生（GDI）打印 */
  printNative?: NativePrintBridge['printNative'];
  getPrintOptions?: () => Promise<{ ok: boolean; printOptions?: { engine?: DesktopPrintEngine }; nativeAvailable?: boolean }>;
  exportPdf?: (payload: { html: string; styleCss: string; filename: string; widthMm: number; heightMm: number }) => Promise<{ ok: boolean; filePath?: string; error?: string | null }>;
  copyImagePngBytes?: (bytes: Uint8Array) => Promise<{ ok: boolean; error?: string | null }>;
  saveImagePngBytes?: (payload: { bytes: Uint8Array; filename: string }) => Promise<{ ok: boolean; filePath?: string; error?: string | null }>;
  saveImageZipBytes?: (payload: { bytes: Uint8Array; filename: string }) => Promise<{ ok: boolean; filePath?: string; error?: string | null }>;
  saveImageZipBytesChunked?: (payload: { bytes: Uint8Array; filename: string }) => Promise<{ ok: boolean; filePath?: string; error?: string | null }>;
  copyImagePng?: (dataUrl: string) => Promise<{ ok: boolean; error?: string | null }>;
  saveImagePng?: (payload: { dataUrl: string; filename: string }) => Promise<{ ok: boolean; filePath?: string; error?: string | null }>;
}

interface PrintOrderModalProps {
  order: SalesOrderRow | null;
  settings: SystemSettings | null;
  customerDebt?: number;
  initialMode?: 'print' | 'share' | 'pdf';
  docTypeOverride?: 'PURCHASE_ORDER';
  onClose: () => void;
  onPrinted?: (orderId: string) => void;
}

const FALLBACK_TEMPLATES: PrintTemplateRecord[] = [
  {
    id: 'fallback_half',
    name: '二等分（默认）',
    docType: 'SALES_ORDER',
    isDefault: true,
    paperType: 'HALF',
    widthMm: 241,
    heightMm: 139.7,
    marginTop: 5,
    marginBottom: 6,
    marginLeft: 5,
    marginRight: 5,
    repeatHeader: true,
    repeatFooter: true,
    footerHeightMm: 8,
    layoutJson: createHalfPaperSalesLayout(),
  },
  {
    id: 'fallback_a4',
    name: 'A4 标准送货单',
    docType: 'SALES_ORDER',
    isDefault: false,
    paperType: 'A4',
    widthMm: 210,
    heightMm: 297,
    marginTop: 10,
    marginBottom: 10,
    marginLeft: 10,
    marginRight: 10,
    repeatHeader: true,
    repeatFooter: true,
    footerHeightMm: 10,
    layoutJson: createA4SalesLayout(),
  },
];

export function PrintOrderModal({
  order,
  settings,
  customerDebt,
  initialMode = 'print',
  docTypeOverride,
  onClose,
  onPrinted,
}: PrintOrderModalProps) {
  const [templates, setTemplates] = useState<PrintTemplateRecord[]>(FALLBACK_TEMPLATES);
  const [selectedTplId, setSelectedTplId] = useState<string>('fallback_half');
  const [templatesForOrderKey, setTemplatesForOrderKey] = useState<string | null>(null);
  const [printers, setPrinters] = useState<Array<{ name: string; displayName: string; isDefault: boolean }>>([]);
  const [printerMappings, setPrinterMappings] = useState<PaperPrinterMappings>({});
  const [fallbackPrinter, setFallbackPrinter] = useState('');
  const [selectedPrinter, setSelectedPrinter] = useState<string>('');
  const [copies, setCopies] = useState<number>(1);
  const [landscape, setLandscape] = useState<boolean>(false); // 针式二等分严格默认 false（不旋转 90°）
  const [printing, setPrinting] = useState(false);
  // v2.1.19：针式打印字体 / 加粗（按本机浏览器保存；默认模板字体 + 不加粗，输出始终纯黑矢量文字）
  const [printFont, setPrintFont] = useState<PrintFontKey>(() => {
    try { return normalizePrintFontKey(typeof window !== 'undefined' ? window.localStorage.getItem(PRINT_FONT_STORAGE_KEY) : null); } catch { return 'bundled'; }
  });
  const [useSystemDialog, setUseSystemDialog] = useState<boolean>(() => {
    try { return typeof window !== 'undefined' && window.localStorage.getItem(PRINT_SYSTEM_DIALOG_STORAGE_KEY) === '1'; } catch { return false; }
  });
  function changeUseSystemDialog(next: boolean) {
    setUseSystemDialog(next);
    try { window.localStorage.setItem(PRINT_SYSTEM_DIALOG_STORAGE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  }
  const [printBold, setPrintBold] = useState<boolean>(() => {
    try { return typeof window !== 'undefined' && window.localStorage.getItem(PRINT_BOLD_STORAGE_KEY) === '1'; } catch { return false; }
  });
  // v2.1.21：笔画补强（默认关闭；内置字体仍缺点时再调高）
  const [printStroke, setPrintStroke] = useState<PrintStrokeKey>(() => {
    try { return normalizePrintStrokeKey(typeof window !== 'undefined' ? window.localStorage.getItem(PRINT_STROKE_STORAGE_KEY) : null); } catch { return 'off'; }
  });
  function changePrintStroke(next: PrintStrokeKey) {
    setPrintStroke(next);
    try { window.localStorage.setItem(PRINT_STROKE_STORAGE_KEY, next); } catch { /* 存储不可用时仅本次生效 */ }
  }
  const printFontFamily = resolvePrintFontFamily(printFont);
  function changePrintFont(next: PrintFontKey) {
    setPrintFont(next);
    try { window.localStorage.setItem(PRINT_FONT_STORAGE_KEY, next); } catch { /* 存储不可用时仅本次生效 */ }
  }
  function changePrintBold(next: boolean) {
    setPrintBold(next);
    try { window.localStorage.setItem(PRINT_BOLD_STORAGE_KEY, next ? '1' : '0'); } catch { /* 存储不可用时仅本次生效 */ }
  }
  // v2.1.21：Windows 客户端打印引擎（设置 → 打印机 → 打印引擎；旧客户端 / 非 Windows = chromium）
  const [desktopEngine, setDesktopEngine] = useState<DesktopPrintEngine>('chromium');
  const [copyingImg, setCopyingImg] = useState(false);
  const [savingImg, setSavingImg] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [tip, setTip] = useState('');
  const renderRef = useRef<HTMLDivElement>(null);
  const hardwarePrintRef = useRef<HTMLDivElement>(null);
  const shareImageRef = useRef<HTMLDivElement>(null);
  /** v2.2.00：打印/复制/导出图片/导出 PDF 共用的同步重入闩——各 busy state 是异步的，同一 tick 连点会并发跑两遍 */
  const actionBusyRef = useRef(false);

  const desktopBridge =
    typeof window !== 'undefined'
      ? ((window as unknown as { erpDesktop?: DesktopBridge }).erpDesktop ?? null)
      : null;
  const isElectron = Boolean(desktopBridge?.isDesktop && desktopBridge?.printHtml);
  const isNativeDesktop = isElectron && desktopEngine === 'native' && Boolean(desktopBridge?.printNative);
  const mobileBridge = typeof window !== 'undefined' ? getMobileBridge() : null;
  const isShareMode = initialMode === 'share' || initialMode === 'pdf';
  const orderId = order?.id ?? null;
  const docType = docTypeOverride || (order?.orderType === 'QUOTE' ? 'QUOTE' : 'SALES_ORDER');
  const templateKey = orderId ? `${docType}:${orderId}` : null;
  const fallbackTemplates = useMemo<PrintTemplateRecord[]>(() => {
    if (docTypeOverride !== 'PURCHASE_ORDER') return FALLBACK_TEMPLATES;
    return FALLBACK_TEMPLATES.map((t) => ({
      ...t,
      docType: 'PURCHASE_ORDER' as const,
      layoutJson: {
        elements: t.layoutJson.elements.map((el) =>
          el.type === 'text' && el.text
            ? {
                ...el,
                text: el.text
                  .replace('【销售单】', '【进货入库单】')
                  .replace('销 售 送 货 单', '进 货 入 库 单')
                  .replace('客户名称：', '供应商：')
                  .replace('本单应收:', '本单应付:')
                  .replace('本单实收:', '本单实付:')
                  .replace('本单欠款:', '挂应付:'),
              }
            : el
        ),
      },
    }));
  }, [docTypeOverride]);

  useEffect(() => {
    // v2.2.08：常驻挂载下切单时重置上一单留下的提示与份数
    setTip('');
    setCopies(1);
    if (!orderId) {
      setTemplates(fallbackTemplates);
      setSelectedTplId(fallbackTemplates.find((t) => t.isDefault)?.id || fallbackTemplates[0]?.id || '');
      setTemplatesForOrderKey(null);
      return;
    }
    const controller = new AbortController();
    setTemplatesForOrderKey(null);
    fetch(`/api/print-templates?docType=${docType}`, { signal: controller.signal })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((d) => {
        const list: PrintTemplateRecord[] = d.items && d.items.length > 0
          ? d.items
          : fallbackTemplates;
        if (controller.signal.aborted) return;
        setTemplates(list);
        const def = list.find((t) => t.isDefault) || list[0];
        setSelectedTplId(def?.id || '');
        setTemplatesForOrderKey(templateKey);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setTemplates(fallbackTemplates);
        const def = fallbackTemplates.find((t) => t.isDefault) || fallbackTemplates[0];
        setSelectedTplId(def?.id || '');
        setTemplatesForOrderKey(templateKey);
      });

    return () => controller.abort();
  }, [orderId, templateKey, docType, fallbackTemplates]);

  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    if (desktopBridge?.getPrintOptions && desktopBridge.printNative) {
      desktopBridge.getPrintOptions().then((res) => {
        if (cancelled) return;
        setDesktopEngine(res?.nativeAvailable ? (res.printOptions?.engine || 'native') : 'chromium');
      }).catch(() => {
        if (!cancelled) setDesktopEngine('chromium');
      });
    }
    if (desktopBridge?.getPrinters) {
      desktopBridge.getPrinters().then((res) => {
        if (cancelled || !res) return;
        const list = res.printers || [];
        setPrinters(list);
        const pick =
          res.lastPrinter ||
          list.find((p) => p.isDefault)?.name ||
          list[0]?.name ||
          '';
        setPrinterMappings(res.printerMappings || {});
        setFallbackPrinter(pick);
      }).catch(() => {});
    }
    return () => { cancelled = true; };
  }, [orderId, desktopBridge]);

  const activeTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTplId) || templates[0],
    [templates, selectedTplId]
  );
  const templateUsesBundledFont = useMemo(() => {
    const els = activeTemplate?.layoutJson?.elements;
    if (!Array.isArray(els)) return false;
    return els.some((el) => typeof el?.fontFamily === 'string' && el.fontFamily.includes('JHPrint Sans SC'));
  }, [activeTemplate]);
  const previewFontFamily = isNativeDesktop && (printFont === 'bundled' || (printFont === 'template' && templateUsesBundledFont))
    ? '"SimSun", "宋体", serif'
    : printFontFamily;

  useEffect(() => {
    if (!activeTemplate) return;
    setSelectedPrinter(resolvePrinterForTemplate(activeTemplate, printerMappings, printers, fallbackPrinter));
  }, [activeTemplate, printerMappings, printers, fallbackPrinter]);

  const renderContext = useMemo<PrintRenderContext | null>(() => {
    if (!order) return null;
    // v2.1.91：此前欠款/累计欠款/抹零/结算账户统一走 `resolvePrintDebt`（与移动端同一口径）
    const debt = resolvePrintDebt(order, customerDebt);
    // 无 sensitive.unpaidAmount / sensitive.customerDebt 时服务端把 unpaidAmount / debtBalance
    // 整体剔除（undefined），与「字段为 0＝真无欠款」不同：未知就印「—」，绝不能经
    // resolvePrintDebt / fmtMoney 归零成假的 0.00 欠款。模板欠款栏是复合文本行
    // （如「本单欠款:{{unpaid_amount}} 累计欠款:{{total_debt}}」），变量置空只会留下
    // 光秃秃的标签，故未知值统一输出「—」。
    // 注意 customerDebt 是可选 prop：列表/详情/进货等调用方不传时与被剥离同为 undefined，
    // 无法区分，此时只要 unpaidAmount 已知就保留 resolvePrintDebt 的既有反推口径；
    // 只有两者都未知时累计/此前欠款才算未知。unpaidAmount 被剥离而实时欠款已知时，
    // 累计照实印、本单与此前欠款印「—」（此前＝累计−本单，本单未知则此前也未知）。
    const isKnownMoney = (value: unknown) =>
      value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
    const unpaidKnown = isKnownMoney(order.unpaidAmount);
    const liveDebtKnown = isKnownMoney(
      customerDebt ?? (order as { customer?: { debtBalance?: unknown } | null }).customer?.debtBalance
    );
    const totalDebtKnown = liveDebtKnown || unpaidKnown;
    const prevDebtKnown = unpaidKnown || (order.status !== 'COMPLETED' && liveDebtKnown);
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
        order_date: formatBusinessDate(order.orderDate),
        salesperson_name: order.salespersonName || '',
        creator_name: order.creatorName || '',
        discount_percent: `${order.discountPercent}%`,
        discount_amount: fmtMoney(discountAmt),
        discounted_amount: fmtMoney(order.discountedAmount),
        freight_amount: fmtMoney(order.freightAmount),
        rounding_amount: fmtMoney(debt.roundingAmount),
        receivable_amount: fmtMoney(order.receivableAmount),
        account_name: debt.accountName,
        received_amount: fmtMoney(order.receivedAmount),
        unpaid_amount: unpaidKnown ? fmtMoney(order.unpaidAmount) : '—',
        previous_debt: prevDebtKnown ? fmtMoney(debt.prevDebt) : '—',
        total_debt: totalDebtKnown ? fmtMoney(debt.totalDebt) : '—',
        amount_upper: toChineseMoney(order.receivableAmount),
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
        // v2.1.91：多规格单据的税收编码与图片要优先取**该规格**的（旧代码一律用主商品级字段）
        taxCode: resolveLineTaxCode(it) || it.product?.taxCode || '',
        imageUrl: (it.variantId ? it.product?.variants?.find((v) => v.id === it.variantId)?.image : null) || it.product?.images?.[0] || '',
        customAttrs: it.product?.customAttrs || {},
        unit: it.unit,
        qty: it.qty,
        unitPrice: it.unitPrice,
        discountPercent: it.discountPercent ?? 100,
        amount: it.amount,
        remark: it.remark || '',
      })),
    };
  }, [order, settings, customerDebt]);

  if (!order || !activeTemplate || !renderContext) return null;
  const templatesReady = templatesForOrderKey === templateKey;

  /** 标记已打印：只有服务端确认成功才回调 onPrinted，失败返回 false 让调用方提示，不伪造已打印状态 */
  async function markPrinted(): Promise<boolean> {
    if (!order || docTypeOverride === 'PURCHASE_ORDER') return true;
    try {
      const res = await fetch(`/api/sales/${order.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ printStatus: 'PRINTED' }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        console.warn('标记已打印失败', d?.error || `HTTP ${res.status}`);
        return false;
      }
      onPrinted?.(order.id);
      return true;
    } catch (err) {
      console.warn('标记已打印失败', err);
      return false;
    }
  }

  /**
   * 精确打印：
   * - 在 Windows Electron 客户端中：通过离屏窗口 + 微米级 pageSize + landscape:false 直发所选打印机（如 Jolimark FP-630KII Pro），彻底不旋转 90°！
   * - 在普通网页浏览器中：通过干净的隔离 iframe 打印，避免主界面布局干扰。
   */
  async function handlePrint() {
    const printNode = hardwarePrintRef.current || renderRef.current;
    if (!printNode || !activeTemplate) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setPrinting(true);
    setTip('');
    try {
      // v2.1.21 / v2.2.66：仅在确实需要内置清晰字体时等待 3MB woff2 加载（原生 GDI 或系统字体路径直接跳过）
      if (!isNativeDesktop && (printFont === 'bundled' || (printFont === 'template' && templateUsesBundledFont))) {
        await waitForPrintFonts(document);
      }
      await waitForPrintRenderReady(printNode);
      const exportSnapshot = serializeElementWithComputedStyles(printNode);
      const sheetHtml = exportSnapshot.html;
      if (mobileBridge) {
        const pdf = await requestPdfExport({ html: exportSnapshot.html, styleCss: exportSnapshot.styleCss, filename: `${getOrderDocLabel()}_${order!.orderNo}.pdf`, widthMm: activeTemplate.widthMm, heightMm: activeTemplate.heightMm }, undefined, (delayMs) => setTip(`PDF 导出繁忙，${Math.ceil(delayMs / 1000)} 秒后稍后重试；系统会自动重试一次。`));
        const result = await mobileBridge.printPdf({ base64: await blobToBase64(pdf), jobName: `${getOrderDocLabel()}_${order!.orderNo}` });
        if (result.ok) { const marked = await markPrinted(); setTip(marked ? '已发送至 AirPrint' : '已发送至 AirPrint，但「已打印」标记保存失败，单据仍显示未打印'); }
        else if (result.error === 'cancelled') setTip('');
        else if (result.error) setTip(`打印失败：${result.error}`);
        return;
      }
      let nativeFallbackNote = '';
      if (isElectron && desktopEngine === 'native' && desktopBridge?.printNative) {
        // v2.1.21 / v2.2.66 Windows 原生（GDI）打印：透传横向与系统打印弹窗选项，并检测驱动走纸高度偏差
        try {
          const layout = await inlineNativeLayoutImages(buildNativePrintLayout(activeTemplate, renderContext!, { mode: 'hardware_print', printFont, bold: printBold }));
          const res = await desktopBridge.printNative({
            layout,
            deviceName: selectedPrinter,
            copies,
            docName: `${getOrderDocLabel()}_${order!.orderNo}`,
            landscape,
            showDialog: useSystemDialog,
          });
          if (res.ok) {
            const marked = await markPrinted();
            const mismatchNote = res.paperMismatch && res.actualHeightMm
              ? `；检测到驱动实际纸高 ${res.actualHeightMm}mm，若连续纸走偏请到「设置 → 打印机」点击「一键注册常用针打纸型」`
              : '';
            setTip(`已用 Windows 原生打印发送至「${res.printer || selectedPrinter || '默认打印机'}」（${copies} 份）${marked ? '' : '，但「已打印」标记保存失败，单据仍显示未打印'}${mismatchNote}`);
            return;
          }
          if (res.error === 'cancelled') {
            setTip('');
            return;
          }
          if (useSystemDialog && res.timedOut) {
            setTip('系统打印对话框停留超时，已取消本次打印，请重新点击打印。');
            return;
          }
          nativeFallbackNote = `Windows 原生打印失败（${res.error || '未知错误'}），已改用浏览器（Chromium）打印。`;
        } catch (err) {
          nativeFallbackNote = `Windows 原生打印失败（${err instanceof Error ? err.message : String(err)}），已改用浏览器（Chromium）打印。`;
        }
        setTip(nativeFallbackNote);
      }
      if (isElectron && desktopBridge?.printHtml) {
        const htmlSnapshot = await inlineSameOriginUploadImages(exportSnapshot, window.location.origin);
        const res = await desktopBridge.printHtml({
          html: htmlSnapshot.html,
          styleCss: htmlSnapshot.styleCss,
          deviceName: selectedPrinter,
          copies,
          widthMm: activeTemplate.widthMm,
          heightMm: activeTemplate.heightMm,
          landscape,
          silent: useSystemDialog ? false : Boolean(selectedPrinter),
          printFont,
        });
        if (res.ok) {
          const marked = await markPrinted();
          setTip(`${nativeFallbackNote}已发送至打印机「${selectedPrinter || '默认打印机'}」（${copies} 份）${marked ? '' : '，但「已打印」标记保存失败，单据仍显示未打印'}`);
        } else if (res.error && res.error !== 'cancelled') {
          setTip(`${nativeFallbackNote}打印失败：${res.error}`);
        }
        return;
      }

      // 浏览器端隔离 iframe 打印（无 @page size 自动 90° 旋转冲突）
      const iframe = document.createElement('iframe');
      iframe.className = 'jh-print-iframe';
      document.body.appendChild(iframe);
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc) {
          const safeCopies = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
          const multiCopyHtml = safeCopies > 1
            ? Array.from({ length: safeCopies }, (_, idx) => (idx < safeCopies - 1 ? `<div class="jh-copy-page">${sheetHtml}</div>` : `<div>${sheetHtml}</div>`)).join('')
            : sheetHtml;
          const multiCopyCss = safeCopies > 1
            ? `${exportSnapshot.styleCss}\n.jh-copy-page{break-after:page;page-break-after:always;}`
            : exportSnapshot.styleCss;
          doc.open();
          doc.write(buildBrowserPrintDocument({ styleCss: multiCopyCss, html: multiCopyHtml, widthMm: activeTemplate.widthMm, heightMm: activeTemplate.heightMm, nonceAttr: getDocumentCspNonceAttribute(), printFont }));
          doc.close();
          // v2.1.21：等 iframe 内的内置字体真正就绪后再打印（否则首次打印可能用回退字体）
          await waitForPrintFonts(doc);
          await new Promise((r) => setTimeout(r, 120));
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
          const marked = await markPrinted();
          if (!marked) setTip('已打开打印，但「已打印」标记保存失败，单据仍显示未打印');
        }
        setTimeout(() => { if (iframe.parentNode) iframe.remove(); }, 1000);
      } catch (printErr) {
        iframe.remove();
        throw printErr;
      }
    } catch (err) {
      setTip(err instanceof Error ? err.message : '打印预览未就绪，请重试');
    } finally {
      actionBusyRef.current = false;
      setPrinting(false);
    }
  }

  async function handlePrintViaPdf() {
    const printNode = hardwarePrintRef.current || renderRef.current;
    if (!printNode || !order || !templatesReady) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setPrinting(true);
    setTip('');
    try {
      if (printFont === 'bundled' || (printFont === 'template' && templateUsesBundledFont)) {
        await waitForPrintFonts(document);
      }
      await waitForPrintRenderReady(printNode);
      const exportSnapshot = await inlineSameOriginUploadImages(serializeElementWithComputedStyles(printNode), window.location.origin);
      const pdf = await requestPdfExport(
        {
          html: exportSnapshot.html,
          styleCss: exportSnapshot.styleCss,
          filename: `${getOrderDocLabel()}_${order.orderNo}.pdf`,
          widthMm: activeTemplate.widthMm,
          heightMm: activeTemplate.heightMm,
        },
        undefined,
        (delayMs) => setTip(`PDF 生成繁忙，${Math.ceil(delayMs / 1000)} 秒后自动重试…`),
      );
      const blobUrl = URL.createObjectURL(pdf);
      const opened = window.open(blobUrl, '_blank');
      if (opened) {
        opened.opener = null;
      } else {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = `${getOrderDocLabel()}_${order.orderNo}.pdf`;
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      const marked = await markPrinted();
      setTip(`已生成精确尺寸矢量 PDF（${activeTemplate.widthMm}×${activeTemplate.heightMm}mm），请在 PDF 预览中选择「实际大小」打印${marked ? '' : '（已打印标记保存失败）'}`);
    } catch (err) {
      setTip(err instanceof Error ? `PDF 打印准备失败：${err.message}` : 'PDF 打印准备失败，请重试');
    } finally {
      actionBusyRef.current = false;
      setPrinting(false);
    }
  }

  function getOrderDocLabel(): string {
    if (!order) return '单据';
    if (docTypeOverride === 'PURCHASE_ORDER') return '进货单';
    if (order.status === 'DRAFT') return '预订单';
    if (order.orderType === 'QUOTE') return '报价单';
    if (order.orderType === 'RETURN') return '销售退货单';
    return '销售单';
  }

  async function handleCopyImage() {
    const targetNode = shareImageRef.current || renderRef.current;
    if (!targetNode || !order) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setCopyingImg(true);
    setTip('');
    try {
      await waitForPrintRenderReady(targetNode);
      if (isElectron && (desktopBridge?.copyImagePngBytes || desktopBridge?.copyImagePng)) {
        const res = desktopBridge.copyImagePngBytes
          ? await desktopBridge.copyImagePngBytes(await renderElementToHdPngBytes(targetNode))
          : await desktopBridge.copyImagePng!(await renderElementToHdPngDataUrl(targetNode, LEGACY_DESKTOP_PNG_BYTES));
        if (res.ok) {
          setTip('已复制高清图片到剪贴板，可直接 Ctrl+V 粘贴到微信或任意聊天窗口！');
        } else {
          setTip(`复制图片失败：${res.error || '未知错误'}`);
        }
        return;
      }
      await copyElementPngToClipboard(targetNode);
      setTip('已复制高清图片到剪贴板，可直接 Ctrl+V 粘贴到微信或任意聊天窗口！');
    } catch (err) {
      setTip(err instanceof Error ? err.message : '复制图片失败，请改用「导出图片」');
    } finally {
      actionBusyRef.current = false;
      setCopyingImg(false);
    }
  }

  async function handleExportImage() {
    const targetNode = shareImageRef.current || renderRef.current;
    if (!targetNode || !order) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setSavingImg(true);
    setTip('');
    const docLabel = getOrderDocLabel();
    const filename = `${docLabel}_${order.orderNo}_${order.customerName}.png`;
    try {
      await waitForPrintRenderReady(targetNode);
      const file = await renderElementToImageExportFile(targetNode, filename);
      if (isElectron && file.format === 'zip' && file.blob.size > MAX_TRANSFERABLE_PNG_BYTES) {
        if (!desktopBridge?.saveImageZipBytesChunked) {
          throw new Error('当前 Windows 客户端不支持大文件分块导出，请升级到 v2.1.52。未降低图片清晰度。');
        }
        const res = await desktopBridge.saveImageZipBytesChunked({ bytes: new Uint8Array(await file.blob.arrayBuffer()), filename: file.filename });
        if (res.ok) {
          setTip(`已导出分段 PNG ZIP：${file.filename}（${file.pageCount} 页，每段最多6页）`);
        } else if (res.error && res.error !== 'cancelled') {
          setTip(`导出图片失败：${res.error}`);
        }
        return;
      }
      if (isElectron && file.format === 'zip' && desktopBridge?.saveImageZipBytes) {
        const res = await desktopBridge.saveImageZipBytes({ bytes: new Uint8Array(await file.blob.arrayBuffer()), filename: file.filename });
        if (res.ok) {
          setTip(`已导出分段 PNG ZIP：${file.filename}（${file.pageCount} 页，每段最多6页）`);
        } else if (res.error && res.error !== 'cancelled') {
          setTip(`导出图片失败：${res.error}`);
        }
        return;
      }
      if (isElectron && file.format === 'png' && (desktopBridge?.saveImagePngBytes || desktopBridge?.saveImagePng)) {
        const res = desktopBridge.saveImagePngBytes
          ? await desktopBridge.saveImagePngBytes({ bytes: new Uint8Array(await file.blob.arrayBuffer()), filename: file.filename })
          : await desktopBridge.saveImagePng!({ dataUrl: await pngBlobToDataUrl(file.blob, LEGACY_DESKTOP_PNG_BYTES), filename: file.filename });
        if (res.ok) setTip(`已成功导出图片：${file.filename}`);
        else if (res.error && res.error !== 'cancelled') setTip(`导出图片失败：${res.error}`);
        return;
      }
      const res = await saveImageExportBlobToFile(file.blob, file.filename, file.mimeType);
      if (res.saved) {
        setTip(file.format === 'zip'
          ? `已导出分段 PNG ZIP：${file.filename}（${file.pageCount} 页，每段最多6页）`
          : `已成功导出图片：${file.filename}`);
      } else if (res.error && !res.cancelled) {
        setTip(`导出图片失败：${res.error}`);
      }
    } catch (err) {
      setTip(err instanceof Error ? err.message : '导出图片失败，请重试');
    } finally {
      actionBusyRef.current = false;
      setSavingImg(false);
    }
  }

  async function handleExportPdf() {
    const targetNode = shareImageRef.current || renderRef.current;
    if (!targetNode || !order || !activeTemplate) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setExportingPdf(true);
    setTip('');
    const docLabel = getOrderDocLabel();
    const filename = `${docLabel}_${order.orderNo}_${order.customerName}.pdf`;
    try {
      await waitForPrintRenderReady(targetNode);
      if (isElectron && desktopBridge?.exportPdf) {
        const serializedSnapshot = serializeElementWithComputedStyles(targetNode);
        const exportSnapshot = await inlineSameOriginUploadImages(serializedSnapshot, window.location.origin);
        const res = await desktopBridge.exportPdf({
          html: exportSnapshot.html,
          styleCss: exportSnapshot.styleCss,
          filename,
          widthMm: activeTemplate.widthMm,
          heightMm: activeTemplate.heightMm,
        });
        if (res.ok) {
          setTip(`已成功导出矢量 PDF：${filename}`);
        } else if (res.error && res.error !== 'cancelled') {
          setTip(`导出 PDF 失败：${res.error}`);
        }
        return;
      }

      const res = await exportOrderSheetsToPdf(targetNode, filename, activeTemplate.widthMm, activeTemplate.heightMm, (delayMs) => setTip(`PDF 导出繁忙，${Math.ceil(delayMs / 1000)} 秒后稍后重试；系统会自动重试一次。`));
      if (res.saved) {
        setTip(`已成功导出矢量 PDF：${filename}`);
      } else if (res.cancelled) {
        setTip('');
      }
    } catch (err) {
      setTip(err instanceof Error && err.name === 'AbortError' ? '' : err instanceof Error ? err.message : '导出矢量 PDF 失败，请重试');
    } finally {
      actionBusyRef.current = false;
      setExportingPdf(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-3">
      <div className="bg-white rounded-lg shadow-2xl w-[96vw] max-w-[1060px] overflow-hidden flex flex-col max-h-[94vh]">
        {/* 顶部标题栏（对标截图6打印预览） */}
        <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between bg-white shrink-0">
          <div className="w-6" />
          <h2 className="text-base font-semibold text-slate-800">
            {isShareMode ? '单据分享与导出' : '单据打印 / 预览'}
          </h2>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 模板选择栏 */}
        <div className="px-5 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-white text-sm shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-slate-600">{isShareMode ? '模板：' : '打印模板：'}</span>
            {templatesReady ? (
              <select
                value={selectedTplId}
                onChange={(e) => setSelectedTplId(e.target.value)}
                className="h-8 px-2.5 rounded-sm border border-slate-300 bg-white text-slate-800 focus:border-brand-500 focus:outline-hidden"
              >
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.widthMm}×{t.heightMm}mm)
                  </option>
                ))}
              </select>
            ) : (
              <span role="status" className="text-xs text-slate-500">正在加载默认模板…</span>
            )}
          </div>
          {isShareMode && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!templatesReady || exportingPdf}
                onClick={handleExportPdf}
                className="flex items-center gap-1.5 px-3 py-1 rounded-sm border border-red-500 text-red-600 hover:bg-red-50 text-xs font-medium disabled:opacity-50"
              >
                <FileDown className="w-3.5 h-3.5" />
                {exportingPdf ? '生成矢量 PDF 中...' : '导出 PDF'}
              </button>
              <button
                type="button"
                disabled={!templatesReady || copyingImg}
                onClick={handleCopyImage}
                className="flex items-center gap-1.5 px-3 py-1 rounded-sm border border-brand-500 text-brand-700 hover:bg-brand-50 text-xs font-medium disabled:opacity-50"
              >
                <Copy className="w-3.5 h-3.5" />
                {copyingImg ? '复制中...' : '复制图片'}
              </button>
              <button
                type="button"
                disabled={!templatesReady || savingImg}
                onClick={handleExportImage}
                className="flex items-center gap-1.5 px-3 py-1 rounded-sm border border-emerald-500 text-emerald-700 hover:bg-emerald-50 text-xs font-medium disabled:opacity-50"
              >
                <ImageDown className="w-3.5 h-3.5" />
                {savingImg ? '导出中...' : '导出图片'}
              </button>
            </div>
          )}
        </div>

        {tip && (
          <div className="px-5 py-2 bg-emerald-50 border-b border-emerald-200 text-emerald-700 text-xs shrink-0">
            {tip}
          </div>
        )}

        {/* 中部 1:1 真实二等分纸张预览（带定位孔装饰，绝不裁剪） */}
        <div className="p-5 bg-[#dcdfe6] overflow-auto flex-1">
          {templatesReady ? (
            <>
              <div className="mx-auto w-fit">
                <PrintRenderer
                  ref={isShareMode ? shareImageRef : renderRef}
                  template={activeTemplate}
                  context={renderContext}
                  showTractorHoles={!isShareMode}
                  mode={isShareMode ? 'image' : 'print'}
                  fontFamilyOverride={isShareMode ? null : previewFontFamily}
                  boldOverride={isShareMode ? false : printBold}
                  strokeKey={isShareMode ? null : printStroke}
                />
              </div>
              {/* 硬件打印需要独立物理边距映射；分享模式直接复用可见的 image 渲染结果 */}
              {!isShareMode && (
                <CspStyled as="div" cssStyle={{ position: 'fixed', left: '-99999px', top: 0, pointerEvents: 'none' }} aria-hidden="true">
                  <PrintRenderer
                    ref={hardwarePrintRef}
                    template={activeTemplate}
                    context={renderContext}
                    showTractorHoles={false}
                    mode="hardware_print"
                    fontFamilyOverride={printFontFamily}
                    boldOverride={printBold}
                    strokeKey={printStroke}
                  />
                </CspStyled>
              )}
            </>
          ) : (
            <div role="status" className="min-h-48 flex items-center justify-center text-sm text-slate-600">
              正在加载默认打印模板…
            </div>
          )}
          {!isShareMode && (
            <div className="text-center text-[11px] text-slate-500 mt-3">
              不同打印机边距可能略有差异，请以实际出纸效果为准（针式二等分纸请在 Windows 打印机首选项中设置纸张为「241×140mm 纵向」）
            </div>
          )}
        </div>

        {/* 底部控制栏：分享模式仅显示关闭；打印模式专职打印机与份数控制 */}
        {isShareMode ? (
          <div className="px-5 py-3 border-t border-slate-200 bg-white flex justify-end shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-6 py-1.5 rounded-sm border border-slate-300 text-slate-700 hover:bg-slate-50 text-sm"
            >
              关 闭
            </button>
          </div>
        ) : (
        <div className="px-5 py-3 border-t border-slate-200 bg-white space-y-3 text-sm shrink-0">
          <div className="flex flex-wrap items-center gap-6">
            <div className="flex items-center gap-2">
              <span className="text-slate-600">当前打印机：</span>
              {isElectron && printers.length > 0 ? (
                <select
                  value={selectedPrinter}
                  onChange={(e) => setSelectedPrinter(e.target.value)}
                  className="h-8 min-w-[220px] px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                >
                  {printers.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.displayName} {p.isDefault ? '(默认)' : ''}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="text-xs text-slate-500">
                  浏览器打印（安装 Windows 客户端后可直选针式打印机静默打印）
                </span>
              )}
            </div>

            <div className="flex items-center gap-2" data-print-font-settings>
              <span className="text-slate-600">打印字体：</span>
              <select
                value={printFont}
                onChange={(e) => changePrintFont(normalizePrintFontKey(e.target.value))}
                data-print-font-select
                className="h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
              >
                {PRINT_FONT_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>{o.label}</option>
                ))}
              </select>
              <label className="flex items-center gap-1 text-slate-600 cursor-pointer select-none">
                <input type="checkbox" checked={printBold} onChange={(e) => changePrintBold(e.target.checked)} data-print-bold-toggle />
                字体加粗
              </label>
              <span className="text-slate-600 ml-2">笔画补强：</span>
              <select
                value={printStroke}
                onChange={(e) => changePrintStroke(normalizePrintStrokeKey(e.target.value))}
                data-print-stroke-select
                title="内置字体仍有缺点时再调高（会让字变粗）"
                className="h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
              >
                {PRINT_STROKE_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>{o.label}</option>
                ))}
              </select>
            </div>
            {!isNativeDesktop && printFont === 'simsun' && (
              <div className="text-xs text-amber-700" data-print-font-warning>
                系统宋体横笔很细，针式打印机（180/360dpi）上容易整段缺点、像草稿字；建议改用「内置清晰字体」。
              </div>
            )}
            {isNativeDesktop && printFont === 'bundled' && (
              <div className="text-xs text-sky-700" data-native-font-hint>
                当前为 Windows 原生 GDI 引擎，将使用系统宋体真文字输出（不会缺点），预览已同步按宋体显示。
              </div>
            )}

            <div className="flex items-center gap-2">
              <span className="text-slate-600">打印份数：</span>
              <button
                type="button"
                onClick={() => setCopies((c) => Math.max(1, c - 1))}
                className="w-6 h-6 rounded-full bg-brand-500 text-white flex items-center justify-center hover:bg-brand-600"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <input
                type="number"
                min={1}
                max={20}
                value={copies}
                onChange={(e) => setCopies(Math.min(20, Math.max(1, Math.trunc(Number(e.target.value) || 1))))}
                className="w-12 h-7 border border-slate-300 rounded-sm text-center font-mono"
              />
              <button
                type="button"
                onClick={() => setCopies((c) => Math.min(20, c + 1))}
                className="w-6 h-6 rounded-full bg-brand-500 text-white flex items-center justify-center hover:bg-brand-600"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {isElectron && (
              <>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={landscape}
                    onChange={(e) => setLandscape(e.target.checked)}
                    className="accent-brand-500"
                  />
                  <span>横向旋转 90°（针式二等分保持不勾选）</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer" data-print-system-dialog>
                  <input
                    type="checkbox"
                    checked={useSystemDialog}
                    onChange={(e) => changeUseSystemDialog(e.target.checked)}
                    className="accent-brand-500"
                  />
                  <span>弹出系统打印框</span>
                </label>
              </>
            )}
          </div>

          <div className="flex justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-6 py-1.5 rounded-sm border border-slate-300 text-slate-600 hover:bg-slate-50"
            >
              取 消
            </button>
            {!isElectron && !mobileBridge && activeTemplate.widthMm > activeTemplate.heightMm && (
              <button
                type="button"
                disabled={!templatesReady || printing}
                onClick={handlePrintViaPdf}
                data-browser-pdf-print
                title="浏览器直接打印二等分易被自动横转，用精确尺寸 PDF 打印可避免走纸错位"
                className="px-4 py-1.5 rounded-sm border border-brand-500 text-brand-700 hover:bg-brand-50 font-medium flex items-center gap-1.5 disabled:opacity-60"
              >
                <FileDown className="w-4 h-4" />
                PDF 打印（防横转）
              </button>
            )}
            <button
              type="button"
              disabled={!templatesReady || printing}
              onClick={handlePrint}
              className="px-8 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1.5 disabled:opacity-60"
            >
              <Printer className="w-4 h-4" />
              {printing ? '发送打印中...' : '打 印'}
            </button>
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
