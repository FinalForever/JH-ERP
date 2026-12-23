'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Printer, X, Minus, Plus, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import { SalesOrderRow, SystemSettings, fmtMoney } from '@/lib/types';
import {
  PrintTemplateRecord,
  createA4SalesLayout,
  createHalfPaperSalesLayout,
} from '@/lib/print-template';
import { PrintRenderer } from '@/components/print/PrintRenderer';
import { requestPdfExport } from '@/lib/export-pdf';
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
  PrintStrokeKey,
  normalizePrintStrokeKey,
  waitForPrintFonts,
} from '@/lib/print-layout';
import { PaperPrinterMappings, resolvePrinterForTemplate } from '@/lib/printer-routing';
import { blobToBase64, getMobileBridge } from '@/lib/mobile-bridge';
import { buildNativePrintLayout } from '@/lib/print-native-layout';
import { type DesktopPrintEngine, type NativePrintBridge, inlineNativeLayoutImages } from '@/lib/print-native-bridge';
import { buildSalesOrderPrintContext } from '@/lib/order-print-context';

interface DesktopBatchPrintBridge {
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
    printFont?: string;
  }) => Promise<{ ok: boolean; error?: string | null; fontReady?: boolean }>;
  printNative?: NativePrintBridge['printNative'];
  getPrintOptions?: () => Promise<{ ok: boolean; printOptions?: { engine?: DesktopPrintEngine }; nativeAvailable?: boolean }>;
}

export interface BatchPrintOrdersModalProps {
  orderIds: string[];
  initialOrders: SalesOrderRow[];
  orderType: 'SALE' | 'RETURN' | 'QUOTE';
  settings: SystemSettings | null;
  onClose: () => void;
  onPrinted?: (orderId: string) => void;
}

type OrderPrintState = 'pending' | 'printing' | 'done' | 'failed';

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

export function BatchPrintOrdersModal({
  orderIds,
  initialOrders,
  orderType,
  settings,
  onClose,
  onPrinted,
}: BatchPrintOrdersModalProps) {
  const [orders, setOrders] = useState<SalesOrderRow[]>(initialOrders);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [templates, setTemplates] = useState<PrintTemplateRecord[]>(FALLBACK_TEMPLATES);
  const [templatesReady, setTemplatesReady] = useState(false);
  const [selectedTplId, setSelectedTplId] = useState<string>('fallback_half');
  const [printers, setPrinters] = useState<Array<{ name: string; displayName: string; isDefault: boolean }>>([]);
  const [printerMappings, setPrinterMappings] = useState<PaperPrinterMappings>({});
  const [fallbackPrinter, setFallbackPrinter] = useState<string>('');
  const [selectedPrinter, setSelectedPrinter] = useState<string>('');
  const [copies, setCopies] = useState<number>(1);
  const [landscape, setLandscape] = useState<boolean>(false);
  const [printFont, setPrintFont] = useState<PrintFontKey>(() => {
    try {
      return normalizePrintFontKey(typeof window !== 'undefined' ? window.localStorage.getItem(PRINT_FONT_STORAGE_KEY) : null);
    } catch {
      return 'bundled';
    }
  });
  const [printBold, setPrintBold] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage.getItem(PRINT_BOLD_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [printStroke, setPrintStroke] = useState<PrintStrokeKey>(() => {
    try {
      return normalizePrintStrokeKey(typeof window !== 'undefined' ? window.localStorage.getItem(PRINT_STROKE_STORAGE_KEY) : null);
    } catch {
      return 'off';
    }
  });
  const [desktopEngine, setDesktopEngine] = useState<DesktopPrintEngine>('chromium');
  const [printing, setPrinting] = useState(false);
  const [statusMap, setStatusMap] = useState<Record<string, { state: OrderPrintState; error?: string }>>({});
  const [tip, setTip] = useState<string>('');

  const batchContainerRef = useRef<HTMLDivElement>(null);
  const initialOrdersRef = useRef(initialOrders);
  initialOrdersRef.current = initialOrders;
  const actionBusyRef = useRef(false);
  const cancelRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRef.current = true;
    };
  }, []);

  const desktopBridge: DesktopBatchPrintBridge | null =
    typeof window !== 'undefined' ? ((window as unknown as { erpDesktop?: DesktopBatchPrintBridge }).erpDesktop || null) : null;
  const mobileBridge = getMobileBridge();
  const isElectron = Boolean(desktopBridge?.isDesktop);
  const isNativeDesktop = isElectron && desktopEngine === 'native' && Boolean(desktopBridge?.printNative);
  const printFontFamily = resolvePrintFontFamily(printFont);
  const docType = orderType === 'QUOTE' ? 'QUOTE' : 'SALES_ORDER';
  const docLabel = orderType === 'RETURN' ? '销售退货单' : orderType === 'QUOTE' ? '报价单' : '销售单';
  const orderIdsKey = orderIds.join(',');

  // 补齐跨页勾选而不在当前页列表中的单据详情；仅在选中单据 ID 集合变化时触发，避免父列表刷新 printStatus 重跑
  useEffect(() => {
    const targetIds = orderIdsKey ? orderIdsKey.split(',').filter(Boolean) : [];
    const knownById = new Map(initialOrdersRef.current.map((o) => [o.id, o]));
    const missingIds = targetIds.filter((id) => !knownById.has(id));
    setLoadError('');
    if (missingIds.length === 0) {
      setOrders(targetIds.map((id) => knownById.get(id)).filter((o): o is SalesOrderRow => Boolean(o)));
      return;
    }
    let cancelled = false;
    setLoadingOrders(true);
    void (async () => {
      let failedCount = 0;
      try {
        for (const id of missingIds) {
          if (cancelled) return;
          try {
            const res = await fetch(`/api/sales/${encodeURIComponent(id)}`);
            if (!res.ok) {
              failedCount += 1;
              continue;
            }
            const data = await res.json().catch(() => null);
            const fetchedOrder = (data?.order?.id ? data.order : data?.id ? data : null) as SalesOrderRow | null;
            if (fetchedOrder?.id) {
              knownById.set(fetchedOrder.id, fetchedOrder);
            } else {
              failedCount += 1;
            }
          } catch {
            failedCount += 1;
          }
        }
        if (!cancelled) {
          setOrders(targetIds.map((id) => knownById.get(id)).filter((o): o is SalesOrderRow => Boolean(o)));
          if (failedCount > 0) {
            setLoadError(`有 ${failedCount} 张跨页单据详情加载失败，未列入待打印列表`);
          }
        }
      } finally {
        if (!cancelled) setLoadingOrders(false);
      }
    })();
    return () => { cancelled = true; };
  }, [orderIdsKey]);

  // 加载打印模板
  useEffect(() => {
    let cancelled = false;
    setTemplatesReady(false);
    fetch(`/api/print-templates?docType=${docType}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (cancelled) return;
        const list: PrintTemplateRecord[] = Array.isArray(d.items) && d.items.length > 0 ? d.items : FALLBACK_TEMPLATES;
        setTemplates(list);
        const def = list.find((t) => t.isDefault) || list[0];
        if (def) setSelectedTplId(def.id);
        setTemplatesReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setTemplates(FALLBACK_TEMPLATES);
        setSelectedTplId(FALLBACK_TEMPLATES[0].id);
        setTemplatesReady(true);
      });
    return () => { cancelled = true; };
  }, [docType]);

  // 加载桌面端打印机与引擎设置
  useEffect(() => {
    let cancelled = false;
    if (desktopBridge?.getPrintOptions) {
      desktopBridge.getPrintOptions().then((res) => {
        if (cancelled || !res?.ok) return;
        const eng = res.printOptions?.engine === 'native' && res.nativeAvailable ? 'native' : 'chromium';
        setDesktopEngine(eng);
      }).catch(() => {
        if (!cancelled) setDesktopEngine('chromium');
      });
    }
    if (desktopBridge?.getPrinters) {
      desktopBridge.getPrinters().then((res) => {
        if (cancelled || !res) return;
        const list = res.printers || [];
        setPrinters(list);
        const pick = res.lastPrinter || list.find((p) => p.isDefault)?.name || list[0]?.name || '';
        setPrinterMappings(res.printerMappings || {});
        setFallbackPrinter(pick);
      }).catch(() => {});
    }
    return () => { cancelled = true; };
  }, [desktopBridge]);

  const activeTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTplId) || templates[0],
    [templates, selectedTplId],
  );

  const templateUsesBundledFont = useMemo(() => {
    const els = activeTemplate?.layoutJson?.elements;
    if (!Array.isArray(els)) return false;
    return els.some((el) => typeof el?.fontFamily === 'string' && el.fontFamily.includes('JHPrint Sans SC'));
  }, [activeTemplate]);

  useEffect(() => {
    if (!activeTemplate) return;
    setSelectedPrinter(resolvePrinterForTemplate(activeTemplate, printerMappings, printers, fallbackPrinter));
  }, [activeTemplate, printerMappings, printers, fallbackPrinter]);

  const contexts = useMemo(
    () => orders.map((order) => ({ order, context: buildSalesOrderPrintContext(order, settings) })),
    [orders, settings],
  );

  async function markOrderPrinted(orderId: string): Promise<boolean> {
    try {
      const res = await fetch(`/api/sales/${encodeURIComponent(orderId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ printStatus: 'PRINTED' }),
      });
      if (!res.ok) return false;
      onPrinted?.(orderId);
      return true;
    } catch {
      return false;
    }
  }

  async function handleStartBatchPrint() {
    if (!activeTemplate || !templatesReady || contexts.length === 0 || actionBusyRef.current) return;
    actionBusyRef.current = true;
    cancelRef.current = false;
    setPrinting(true);
    setTip('');
    const initMap: Record<string, { state: OrderPrintState; error?: string }> = {};
    for (const { order } of contexts) initMap[order.id] = { state: 'pending' };
    setStatusMap(initMap);

    let okCount = 0;
    let failCount = 0;

    try {
      // 浏览器 / 移动端路径：整批合并为一次打印任务，避免连续弹出几十次系统打印框
      if (!isElectron) {
        const container = batchContainerRef.current;
        if (!container) throw new Error('打印内容未就绪');
        if (printFont === 'bundled' || (printFont === 'template' && templateUsesBundledFont)) {
          await waitForPrintFonts(document);
        }
        const sheetRoots = Array.from(container.querySelectorAll<HTMLElement>('#erp-print-area'));
        if (sheetRoots.length === 0) throw new Error('打印内容未就绪');
        for (const root of sheetRoots) {
          await waitForPrintRenderReady(root);
        }
        const snapshot = serializeElementWithComputedStyles(container);
        const batchRootCss = [
          'html body .jh-batch-root { position: static !important; left: auto !important; top: auto !important; opacity: 1 !important; width: auto !important; height: auto !important; overflow: visible !important; }',
          'html body .jh-batch-order { width: auto !important; height: auto !important; overflow: visible !important; }',
          'html body .jh-batch-order:not(:last-child) { break-after: page !important; page-break-after: always !important; }',
        ].join('\n');

        if (mobileBridge) {
          setTip(`正在生成 ${contexts.length} 张单据合并 PDF…`);
          const inlinedSnapshot = await inlineSameOriginUploadImages(snapshot, window.location.origin);
          const batchCss = `${inlinedSnapshot.styleCss}\n${batchRootCss}`;
          const pdf = await requestPdfExport({
            html: inlinedSnapshot.html,
            styleCss: batchCss,
            filename: `${docLabel}_批量打印_${contexts.length}张.pdf`,
            widthMm: activeTemplate.widthMm,
            heightMm: activeTemplate.heightMm,
          });
          const res = await mobileBridge.printPdf({
            base64: await blobToBase64(pdf),
            jobName: `${docLabel}_批量打印_${contexts.length}张`,
          });
          if (!res.ok) {
            setTip(res.error === 'cancelled' ? '' : `打印失败：${res.error || '未知错误'}`);
            return;
          }
        } else {
          const batchCss = `${snapshot.styleCss}\n${batchRootCss}`;
          const iframe = document.createElement('iframe');
          iframe.className = 'jh-print-iframe';
          document.body.appendChild(iframe);
          try {
            const doc = iframe.contentDocument || iframe.contentWindow?.document;
            if (!doc) throw new Error('无法创建打印窗口');
            const safeCopies = Math.max(1, Math.min(10, Math.floor(Number(copies) || 1)));
            const multiCopyHtml = safeCopies > 1
              ? Array.from({ length: safeCopies }, (_, idx) => (idx < safeCopies - 1 ? `<div class="jh-copy-page">${snapshot.html}</div>` : `<div>${snapshot.html}</div>`)).join('')
              : snapshot.html;
            const fullCss = safeCopies > 1
              ? `${batchCss}\n.jh-copy-page{break-after:page;page-break-after:always;}`
              : batchCss;
            doc.open();
            doc.write(buildBrowserPrintDocument({
              styleCss: fullCss,
              html: multiCopyHtml,
              widthMm: activeTemplate.widthMm,
              heightMm: activeTemplate.heightMm,
              nonceAttr: getDocumentCspNonceAttribute(),
              printFont,
            }));
            doc.close();
            await waitForPrintFonts(doc);
            await new Promise((r) => setTimeout(r, 150));
            iframe.contentWindow?.focus();
            iframe.contentWindow?.print();
            setTimeout(() => { if (iframe.parentNode) iframe.remove(); }, 1000);
          } catch (err) {
            iframe.remove();
            throw err;
          }
        }

        for (const { order } of contexts) {
          if (cancelRef.current) break;
          await markOrderPrinted(order.id);
          okCount += 1;
          if (mountedRef.current) {
            setStatusMap((prev) => ({ ...prev, [order.id]: { state: 'done' } }));
          }
        }
        if (mountedRef.current) {
          setTip(`已合并发送 ${okCount} 张${docLabel}至打印队列`);
        }
        return;
      }

      // Windows 桌面端路径：逐单静默直发所选打印机（优先原生 GDI，失败自动回退 Chromium）
      if (!isNativeDesktop && (printFont === 'bundled' || (printFont === 'template' && templateUsesBundledFont))) {
        await waitForPrintFonts(document);
      }

      for (let idx = 0; idx < contexts.length; idx += 1) {
        if (cancelRef.current || !mountedRef.current) break;
        const { order, context } = contexts[idx];
        setStatusMap((prev) => ({ ...prev, [order.id]: { state: 'printing' } }));
        setTip(`正在打印第 ${idx + 1} / ${contexts.length} 张：${order.orderNo}…`);

        let sentOk = false;
        let lastErr = '';

        if (isNativeDesktop && desktopBridge?.printNative) {
          try {
            const layout = await inlineNativeLayoutImages(
              buildNativePrintLayout(activeTemplate, context, { mode: 'hardware_print', printFont, bold: printBold }),
            );
            const res = await desktopBridge.printNative({
              layout,
              deviceName: selectedPrinter,
              copies,
              docName: `${docLabel}_${order.orderNo}`,
              landscape,
              showDialog: false,
            });
            if (res.ok) {
              sentOk = true;
            } else {
              lastErr = res.error || '原生打印失败';
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        if (!sentOk && desktopBridge?.printHtml) {
          try {
            const wrapper = batchContainerRef.current?.querySelector<HTMLElement>(`[data-batch-order-id="${CSS.escape(order.id)}"]`);
            const node = wrapper?.querySelector<HTMLElement>('#erp-print-area') || null;
            if (!node) throw new Error('打印节点未就绪');
            await waitForPrintRenderReady(node);
            const snap = serializeElementWithComputedStyles(node);
            const inlined = await inlineSameOriginUploadImages(snap, window.location.origin);
            const res = await desktopBridge.printHtml({
              html: inlined.html,
              styleCss: inlined.styleCss,
              deviceName: selectedPrinter,
              copies,
              widthMm: activeTemplate.widthMm,
              heightMm: activeTemplate.heightMm,
              landscape,
              silent: Boolean(selectedPrinter),
              printFont,
            });
            if (res.ok) {
              sentOk = true;
            } else {
              lastErr = res.error || lastErr || '打印失败';
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        if (sentOk) {
          okCount += 1;
          await markOrderPrinted(order.id);
          if (mountedRef.current) {
            setStatusMap((prev) => ({ ...prev, [order.id]: { state: 'done' } }));
          }
        } else {
          failCount += 1;
          if (mountedRef.current) {
            setStatusMap((prev) => ({ ...prev, [order.id]: { state: 'failed', error: lastErr || '打印失败' } }));
          }
        }
      }

      if (mountedRef.current) {
        const stoppedNote = cancelRef.current ? '（已手动中止）' : '';
        setTip(`批量打印完成${stoppedNote}：成功 ${okCount} 张${failCount > 0 ? `，失败 ${failCount} 张` : ''}`);
      }
    } catch (err) {
      if (mountedRef.current) {
        setTip(`批量打印异常：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      actionBusyRef.current = false;
      if (mountedRef.current) setPrinting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-md shadow-2xl w-full max-w-[680px] max-h-[88vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Printer className="w-4 h-4 text-brand-600" />
            <h3 className="text-sm font-semibold text-slate-800">
              批量打印{docLabel}（已选 {orderIds.length} 张）
            </h3>
          </div>
          <button
            type="button"
            disabled={printing}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 disabled:opacity-40"
            title="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 overflow-y-auto text-xs text-slate-700">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex items-center gap-2">
              <span className="text-slate-500 whitespace-nowrap w-16">打印模板：</span>
              <select
                value={selectedTplId}
                disabled={printing || !templatesReady}
                onChange={(e) => setSelectedTplId(e.target.value)}
                className="flex-1 h-8 px-2 border border-slate-300 rounded-sm bg-white disabled:opacity-50"
              >
                {!templatesReady ? (
                  <option value={selectedTplId}>正在加载打印模板…</option>
                ) : (
                  templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.widthMm}×{t.heightMm}mm)
                    </option>
                  ))
                )}
              </select>
            </label>

            {isElectron && (
              <label className="flex items-center gap-2">
                <span className="text-slate-500 whitespace-nowrap w-16">打印机：</span>
                <select
                  value={selectedPrinter}
                  disabled={printing}
                  onChange={(e) => setSelectedPrinter(e.target.value)}
                  className="flex-1 h-8 px-2 border border-slate-300 rounded-sm bg-white disabled:opacity-50"
                >
                  {printers.length === 0 && <option value="">系统默认打印机</option>}
                  {printers.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.displayName || p.name}{p.isDefault ? ' (默认)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="flex items-center gap-2">
              <span className="text-slate-500 whitespace-nowrap w-16">打印字体：</span>
              <select
                value={printFont}
                disabled={printing}
                onChange={(e) => {
                  const next = normalizePrintFontKey(e.target.value);
                  setPrintFont(next);
                  try { window.localStorage.setItem(PRINT_FONT_STORAGE_KEY, next); } catch {}
                }}
                className="flex-1 h-8 px-2 border border-slate-300 rounded-sm bg-white disabled:opacity-50"
              >
                {PRINT_FONT_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>{opt.label}</option>
                ))}
              </select>
            </label>

            <div className="flex items-center gap-2">
              <span className="text-slate-500 whitespace-nowrap w-16">每单份数：</span>
              <button
                type="button"
                disabled={printing || copies <= 1}
                onClick={() => setCopies((c) => Math.max(1, c - 1))}
                className="w-7 h-7 rounded-full border border-slate-300 flex items-center justify-center hover:bg-slate-50 disabled:opacity-40"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <span className="w-8 text-center font-mono font-medium">{copies}</span>
              <button
                type="button"
                disabled={printing || copies >= 10}
                onClick={() => setCopies((c) => Math.min(10, c + 1))}
                className="w-7 h-7 rounded-full border border-slate-300 flex items-center justify-center hover:bg-slate-50 disabled:opacity-40"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={printBold}
                disabled={printing}
                onChange={(e) => {
                  setPrintBold(e.target.checked);
                  try { window.localStorage.setItem(PRINT_BOLD_STORAGE_KEY, e.target.checked ? '1' : '0'); } catch {}
                }}
              />
              <span>字体加粗</span>
            </label>

            <label className="inline-flex items-center gap-1.5">
              <span className="text-slate-500">笔画补强：</span>
              <select
                value={printStroke}
                disabled={printing}
                onChange={(e) => {
                  const next = normalizePrintStrokeKey(e.target.value);
                  setPrintStroke(next);
                  try { window.localStorage.setItem(PRINT_STROKE_STORAGE_KEY, next); } catch {}
                }}
                className="h-7 px-1.5 border border-slate-300 rounded-sm bg-white disabled:opacity-50"
              >
                {PRINT_STROKE_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>{opt.label}</option>
                ))}
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={landscape}
                disabled={printing}
                onChange={(e) => setLandscape(e.target.checked)}
              />
              <span>横向旋转 90°（针式二等分保持不勾选）</span>
            </label>
          </div>

          {isElectron && (
            <div className="text-[11px] text-brand-700 bg-brand-50 border border-brand-100 rounded-sm px-3 py-1.5">
              {isNativeDesktop
                ? '当前为 Windows 原生 GDI 引擎，将按顺序静默直发所选打印机并自动标记为「已打印」。'
                : '当前为桌面端打印引擎，将按顺序静默直发所选打印机并自动标记为「已打印」。'}
            </div>
          )}

          <div className="border border-slate-200 rounded-sm overflow-hidden">
            <div className="bg-slate-50 px-3 py-2 text-[11px] font-medium text-slate-600 flex items-center justify-between border-b border-slate-200">
              <span>待打印单据列表（{orders.length} 张）</span>
              {loadingOrders && <span className="text-brand-600">正在加载跨页单据详情…</span>}
            </div>
            <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
              {orders.map((o, idx) => {
                const st = statusMap[o.id];
                return (
                  <div key={o.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="text-slate-400 font-mono w-5 text-right">{idx + 1}.</span>
                      <span className="font-mono text-slate-800">{o.orderNo}</span>
                      <span className="text-slate-600 truncate">{o.customerName}</span>
                      {o.status === 'VOIDED' && (
                        <span className="px-1.5 py-0.5 text-[10px] rounded bg-red-50 text-red-600">已作废</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="font-mono text-slate-700">¥{fmtMoney(o.receivableAmount)}</span>
                      {st?.state === 'printing' && (
                        <span className="inline-flex items-center gap-1 text-brand-600">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" /> 打印中
                        </span>
                      )}
                      {st?.state === 'done' && (
                        <span className="inline-flex items-center gap-1 text-emerald-600">
                          <CheckCircle2 className="w-3.5 h-3.5" /> 已发送
                        </span>
                      )}
                      {st?.state === 'failed' && (
                        <span className="inline-flex items-center gap-1 text-red-600" title={st.error}>
                          <AlertCircle className="w-3.5 h-3.5" /> 失败
                        </span>
                      )}
                      {(!st || st.state === 'pending') && (
                        <span className="text-slate-400">待打印</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {loadError && (
            <div role="alert" className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-sm px-3 py-2">
              {loadError}
            </div>
          )}

          {tip && (
            <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-sm px-3 py-2">
              {tip}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 flex items-center justify-end gap-2 bg-slate-50">
          {printing ? (
            <button
              type="button"
              onClick={() => { cancelRef.current = true; }}
              className="px-4 py-1.5 rounded-sm border border-red-300 text-red-600 hover:bg-red-50 text-xs font-medium"
            >
              停止剩余打印
            </button>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-xs text-slate-700"
            >
              关闭
            </button>
          )}
          <button
            type="button"
            disabled={printing || loadingOrders || !templatesReady || orders.length === 0 || !activeTemplate}
            onClick={() => void handleStartBatchPrint()}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 disabled:opacity-50 text-white text-xs font-medium"
          >
            <Printer className="w-3.5 h-3.5" />
            {printing ? '批量打印中…' : `开始批量打印（${orders.length} 张）`}
          </button>
        </div>

        {/* 离屏渲染容器：外层做屏幕外隐藏，内层保持静态可见以便快照序列化与浏览器/PDF分页 */}
        {activeTemplate && contexts.length > 0 && (
          <div
            className="fixed -left-[99999px] top-0 pointer-events-none opacity-0"
            aria-hidden="true"
          >
            <div ref={batchContainerRef} className="jh-batch-root">
              {contexts.map(({ order, context }) => (
                <div key={order.id} data-batch-order-id={order.id} className="jh-batch-order">
                  <PrintRenderer
                    template={activeTemplate}
                    context={context}
                    mode="hardware_print"
                    fontFamilyOverride={printFontFamily}
                    boldOverride={printBold}
                    strokeKey={printStroke}
                  />
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
