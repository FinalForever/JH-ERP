'use client';

import { useRef, useState } from 'react';
import { sumMoney } from '@/lib/money';
import { escapeHtmlText } from '@/lib/html-escape';
import Image from 'next/image';
import { Printer, Copy, ImageDown, FileDown, X } from 'lucide-react';
import { SystemSettings, fmtMoney, toChineseMoney } from '@/lib/types';
import { copyElementPngToClipboard, saveElementPngToFile } from '@/lib/share-image';
import { exportOrderSheetsToPdf, requestPdfExport } from '@/lib/export-pdf';
import { getDocumentCspNonceAttribute } from '@/lib/csp-policy';
import { blobToBase64, getMobileBridge } from '@/lib/mobile-bridge';
import { serializeElementWithComputedStyles } from '@/lib/export-html';
import { inlineSameOriginUploadImages } from '@/lib/export-html-images';
import { formatBusinessDate } from '@/lib/business-date';

export interface FinanceOrderDetail {
  id: string;
  flowNo: string;
  flowType: string;
  status: string;
  direction: 'IN' | 'OUT';
  amount: number;
  discountAmount: number;
  prepayDeduct: number;
  receiptMode: string;
  accountSplits?: Array<{ accountId: string; accountName?: string; amount: number }> | null;
  bizDate: string;
  updatedAt?: string;
  createdAt: string;
  salespersonName: string;
  operatorName: string;
  remark: string | null;
  attachments: string[];
  account: { id: string; name: string; type: string };
  customer?: { id: string; name: string; debtBalance?: number; phone?: string | null } | null;
  supplier?: { id: string; name: string; payableBalance?: number; phone?: string | null } | null;
  allocations: Array<{
    id: string;
    amount: number;
    salesOrderId: string | null;
    purchaseOrderId: string | null;
    salesOrder?: {
      id: string;
      orderNo: string;
      orderDate: string;
      receivableAmount: number;
      receivedAmount: number;
      // v2.1.91：无 sensitive.unpaidAmount 时接口序列化会剔除该字段（undefined），不是 0
      unpaidAmount?: number;
    } | null;
    purchaseOrder?: {
      id: string;
      orderNo: string;
      orderDate: string;
      payableAmount: number;
      paidAmount: number;
      unpaidAmount?: number;
    } | null;
  }>;
}

interface Props {
  order: FinanceOrderDetail;
  kind: 'RECEIPT' | 'PAYMENT';
  settings: SystemSettings | null;
  initialMode?: 'print' | 'share' | 'pdf';
  onClose: () => void;
}

export function FinanceOrderPrintModal({ order, kind, settings, initialMode = 'print', onClose }: Props) {
  const sheetRef = useRef<HTMLDivElement>(null);
  /** v2.2.00：打印/导出 PDF/复制/保存图片共用的同步重入闩 */
  const actionBusyRef = useRef(false);
  const [busy, setBusy] = useState<'print' | 'pdf' | 'copy' | 'save' | null>(null);
  const [tip, setTip] = useState('');

  const isReceipt = kind === 'RECEIPT';
  const isShareMode = initialMode === 'share' || initialMode === 'pdf';
  const titleText = isReceipt ? '收 款 单' : '付 款 单';
  const partyLabel = isReceipt ? '客户名称' : '供应商名称';
  const partyName = isReceipt ? order.customer?.name || '-' : order.supplier?.name || '-';
  const amountLabel = isReceipt ? '收款金额' : '付款金额';

  const splits =
    Array.isArray(order.accountSplits) && order.accountSplits.length > 0
      ? order.accountSplits.filter((s) => Number(s.amount) > 0)
      : [{ accountId: order.account.id, accountName: order.account.name, amount: Number(order.amount) }];

  const totalAllocated = sumMoney(order.allocations.map((a) => a.amount || 0));
  // v2.1.91：未结金额被脱敏（字段缺失）时整列隐藏，避免打印假 0.00 误导对账
  const canSeeUnpaidAmount = order.allocations.some((a) => {
    const doc = isReceipt ? a.salesOrder : a.purchaseOrder;
    return doc != null && typeof doc.unpaidAmount === 'number';
  });

  async function handlePrint() {
    if (!sheetRef.current) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('print');
    setTip('');
    try {
      const bridge = getMobileBridge();
      if (bridge) {
        const snapshot = serializeElementWithComputedStyles(sheetRef.current);
        const pdf = await requestPdfExport({ html: snapshot.html, styleCss: snapshot.styleCss, filename: `${titleText}_${order.flowNo}.pdf`, widthMm: 210, heightMm: 148 }, undefined, (delayMs) => setTip(`PDF 导出繁忙，${Math.ceil(delayMs / 1000)} 秒后稍后重试；系统会自动重试一次。`));
        const result = await bridge.printPdf({ base64: await blobToBase64(pdf), jobName: `${titleText}_${order.flowNo}` });
        if (result.ok) setTip('已发送至 AirPrint');
        else if (result.error === 'cancelled') setTip('');
        else if (result.error) setTip(`打印失败：${result.error}`);
        return;
      }
      // v2.2.16 / v2.2.66：优先走 Windows 桌面客户端打印引擎（支持系统弹窗与本机字体），浏览器再退回隐藏 iframe
      const snapshot = serializeElementWithComputedStyles(sheetRef.current);
      const desktopBridge = typeof window !== 'undefined'
        ? (window as unknown as { erpDesktop?: { isDesktop?: boolean; getPrinters?: () => Promise<{ printerMappings?: { A4?: string } }>; printHtml?: (p: Record<string, unknown>) => Promise<{ ok: boolean; error?: string | null }> } }).erpDesktop
        : null;
      if (desktopBridge?.isDesktop && desktopBridge.printHtml) {
        const inlined = await inlineSameOriginUploadImages(snapshot, window.location.origin);
        let deviceName = '';
        try { deviceName = (await desktopBridge.getPrinters?.())?.printerMappings?.A4 || ''; } catch { /* ignore */ }
        const res = await desktopBridge.printHtml({
          html: inlined.html,
          styleCss: inlined.styleCss,
          deviceName,
          widthMm: 210,
          heightMm: 148,
          landscape: false,
          silent: false,
          printFont: 'template',
          pageMarginMm: 5,
          fitToPageWidth: true,
        });
        if (res.ok) setTip('已发送至打印机');
        else if (res.error && res.error !== 'cancelled') setTip(`打印失败：${res.error}`);
        return;
      }
      const iframe = document.createElement('iframe');
      iframe.className = 'jh-print-iframe';
      document.body.appendChild(iframe);
      try {
        const doc = iframe.contentDocument;
        if (doc) {
          doc.open();
          doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtmlText(order.flowNo)}</title><style${getDocumentCspNonceAttribute()}>
          @page{margin:10mm;}
          body{background:#fff;color:#111;margin:0;padding:0;font-family:"Microsoft YaHei","PingFang SC",sans-serif;}
          ${snapshot.styleCss}
        </style></head><body>${snapshot.html}</body></html>`);
          doc.close();
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        }
        setTimeout(() => {
          if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        }, 1500);
      } catch (printErr) {
        iframe.remove();
        throw printErr;
      }
    } catch (e) {
      // v2.1.91：旧代码只写 finally，PDF 导出失败/被拦截时控制台报错但界面没有任何提示，
      // 点击“打印”看着像没反应。
      setTip(e instanceof Error && e.name === 'AbortError' ? '' : e instanceof Error && e.message ? `打印失败：${e.message}` : '打印失败，请重试');
    } finally {
      setBusy(null);
      actionBusyRef.current = false;
    }
  }

  async function handleExportPdf() {
    if (!sheetRef.current) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('pdf');
    setTip('');
    try {
      const res = await exportOrderSheetsToPdf(
        sheetRef.current,
        `${isReceipt ? '收款单' : '付款单'}_${order.flowNo}_${partyName}.pdf`,
        210,
        148,
        (delayMs) => setTip(`PDF 导出繁忙，${Math.ceil(delayMs / 1000)} 秒后稍后重试；系统会自动重试一次。`)
      );
      if (res.saved) setTip('矢量 PDF 已导出成功');
      else if (res.cancelled) setTip('');
    } catch (e) {
      setTip(e instanceof Error && e.name === 'AbortError' ? '' : e instanceof Error ? e.message : 'PDF 导出失败');
    } finally {
      setBusy(null);
      actionBusyRef.current = false;
    }
  }

  async function handleCopyImage() {
    if (!sheetRef.current) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('copy');
    setTip('');
    try {
      await copyElementPngToClipboard(sheetRef.current);
      setTip('已复制高清图片到剪贴板，可直接 Ctrl+V 粘贴到微信');
    } catch (e) {
      setTip(e instanceof Error ? e.message : '复制图片失败');
    } finally {
      setBusy(null);
      actionBusyRef.current = false;
    }
  }

  async function handleSaveImage() {
    if (!sheetRef.current) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('save');
    setTip('');
    try {
      const res = await saveElementPngToFile(
        sheetRef.current,
        `${isReceipt ? '收款单' : '付款单'}_${order.flowNo}_${partyName}.png`
      );
      if (res.saved) setTip('高清 PNG 图片已保存');
    } catch (e) {
      setTip(e instanceof Error ? e.message : '导出图片失败');
    } finally {
      setBusy(null);
      actionBusyRef.current = false;
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* 顶栏 */}
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div className="font-semibold text-slate-800 text-sm">
            {isShareMode ? '单据分享与导出' : '单据打印 / 预览'}
          </div>
          <div className="flex items-center gap-2 text-xs">
            {isShareMode && (
              <>
            <button
              type="button"
              disabled={busy !== null}
              onClick={handleExportPdf}
              className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100 disabled:opacity-50"
            >
              <FileDown className="w-3.5 h-3.5" /> {busy === 'pdf' ? '生成中...' : '导出 PDF'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={handleCopyImage}
              className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
            >
              <Copy className="w-3.5 h-3.5" /> {busy === 'copy' ? '复制中...' : '复制图片'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={handleSaveImage}
              className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100 disabled:opacity-50"
            >
              <ImageDown className="w-3.5 h-3.5" /> {busy === 'save' ? '导出中...' : '导出图片'}
            </button>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-sm hover:bg-slate-200 text-slate-500"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {tip && (
          <div className="px-4 py-2 bg-emerald-50 border-b border-emerald-200 text-emerald-700 text-xs">
            {tip}
          </div>
        )}

        {/* 单据预览画布 */}
        <div className="flex-1 overflow-auto bg-slate-100 p-6 flex justify-center">
          <div
            ref={sheetRef}
            className="bg-white shadow-md border border-slate-200 w-full max-w-[760px] p-8 text-slate-900 relative"
          >
            {/* 头部 */}
            <div className="text-center border-b-2 border-slate-800 pb-3 mb-4 relative">
              <div className="text-lg font-bold tracking-wide">{settings?.shopName || '嘉恒进销存'}</div>
              <div className="text-base font-semibold tracking-[0.4em] mt-1">{titleText}</div>
              {(settings?.shopAddress || settings?.shopPhone) && (
                <div className="text-[11px] text-slate-500 mt-1">
                  {[settings?.shopAddress, settings?.shopPhone ? `电话：${settings.shopPhone}` : ''].filter(Boolean).join('　|　')}
                </div>
              )}
              <div className="absolute right-0 bottom-2 text-xs font-mono text-slate-600">
                单号：{order.flowNo}
              </div>
            </div>

            {/* 基本信息 */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-y-2 gap-x-4 text-xs mb-4">
              <div>
                <span className="text-slate-500">{partyLabel}：</span>
                <span className="font-semibold">{partyName}</span>
              </div>
              <div>
                <span className="text-slate-500">单据日期：</span>
                <span>{formatBusinessDate(order.bizDate)}</span>
              </div>
              <div>
                <span className="text-slate-500">类型：</span>
                <span>
                  {order.receiptMode === 'BY_ORDER'
                    ? isReceipt
                      ? '按单收款'
                      : '按单付款'
                    : isReceipt
                      ? '直接收款'
                      : '直接付款'}
                </span>
              </div>
              <div>
                <span className="text-slate-500">业务员：</span>
                <span>{order.salespersonName || order.operatorName}</span>
              </div>
              <div>
                <span className="text-slate-500">制单人：</span>
                <span>{order.operatorName}</span>
              </div>
              <div>
                <span className="text-slate-500">制单时间：</span>
                <span>{new Date(order.createdAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}</span>
              </div>
            </div>

            {/* 核销单据表格 */}
            {order.allocations.length > 0 && (
              <div className="mb-4">
                <div className="text-xs font-semibold mb-1.5 text-slate-700">核销单据列表</div>
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50">
                      <th className="border border-slate-400 py-1.5 px-2 text-center w-10">序号</th>
                      <th className="border border-slate-400 py-1.5 px-2 text-left">单据日期</th>
                      <th className="border border-slate-400 py-1.5 px-2 text-left">单据编号</th>
                      <th className="border border-slate-400 py-1.5 px-2 text-right">{isReceipt ? '应收金额' : '应付金额'}</th>
                      <th className="border border-slate-400 py-1.5 px-2 text-right">{isReceipt ? '已收金额' : '已付金额'}</th>
                      {canSeeUnpaidAmount && <th className="border border-slate-400 py-1.5 px-2 text-right">{isReceipt ? '未收金额' : '未付金额'}</th>}
                      <th className="border border-slate-400 py-1.5 px-2 text-right">{isReceipt ? '本次收款' : '本次付款'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {order.allocations.map((a, idx) => {
                      const doc = isReceipt ? a.salesOrder : a.purchaseOrder;
                      const totalAmt = isReceipt ? a.salesOrder?.receivableAmount ?? 0 : a.purchaseOrder?.payableAmount ?? 0;
                      const paidAmt = isReceipt ? a.salesOrder?.receivedAmount ?? 0 : a.purchaseOrder?.paidAmount ?? 0;
                      const unpaidAmt = doc?.unpaidAmount;
                      return (
                        <tr key={a.id}>
                          <td className="border border-slate-400 py-1.5 px-2 text-center">{idx + 1}</td>
                          <td className="border border-slate-400 py-1.5 px-2">{doc?.orderDate ? formatBusinessDate(doc.orderDate) : '-'}</td>
                          <td className="border border-slate-400 py-1.5 px-2 font-mono">{doc?.orderNo || '-'}</td>
                          <td className="border border-slate-400 py-1.5 px-2 text-right font-mono">{fmtMoney(totalAmt)}</td>
                          <td className="border border-slate-400 py-1.5 px-2 text-right font-mono">{fmtMoney(paidAmt)}</td>
                          {canSeeUnpaidAmount && <td className="border border-slate-400 py-1.5 px-2 text-right font-mono">{typeof unpaidAmt === 'number' ? fmtMoney(unpaidAmt) : '—'}</td>}
                          <td className="border border-slate-400 py-1.5 px-2 text-right font-mono font-semibold">{fmtMoney(a.amount)}</td>
                        </tr>
                      );
                    })}
                    <tr className="font-semibold bg-slate-50">
                      <td colSpan={canSeeUnpaidAmount ? 6 : 5} className="border border-slate-400 py-1.5 px-2 text-right">核销合计</td>
                      <td className="border border-slate-400 py-1.5 px-2 text-right font-mono">{fmtMoney(totalAllocated)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            {/* 结算汇总 */}
            <div className="border border-slate-400 rounded-sm p-3 text-xs space-y-1.5 bg-slate-50/40">
              <div className="flex flex-wrap justify-between gap-2">
                <div>
                  <span className="text-slate-500">优惠金额：</span>
                  <span className="font-mono font-semibold">¥{fmtMoney(order.discountAmount || 0)}</span>
                </div>
                {Number(order.prepayDeduct || 0) > 0 && (
                  <div>
                    <span className="text-slate-500">预收抵扣：</span>
                    <span className="font-mono font-semibold">¥{fmtMoney(order.prepayDeduct)}</span>
                  </div>
                )}
                <div>
                  <span className="text-slate-500">{amountLabel}：</span>
                  <span className="font-mono font-bold text-sm text-slate-900">¥{fmtMoney(order.amount)}</span>
                </div>
                <div>
                  <span className="text-slate-500">金额大写：</span>
                  <span className="font-semibold">{toChineseMoney(Number(order.amount))}</span>
                </div>
              </div>
              <div className="text-slate-600">
                <span className="text-slate-500">结算账户：</span>
                {splits.map((s) => `${s.accountName || order.account.name}（¥${fmtMoney(s.amount)}）`).join('　+　')}
              </div>
              {order.remark && (
                <div className="text-slate-600">
                  <span className="text-slate-500">备注：</span>
                  {order.remark}
                </div>
              )}
            </div>

            {/* 签字与印章 */}
            <div className="mt-8 flex items-center justify-between text-xs text-slate-600">
              <div>经办人签字：____________________</div>
              <div>{isReceipt ? '交款人签字' : '收款人签字'}：____________________</div>
            </div>

            {settings?.shopStampUrl && (
              <Image
                src={settings.shopStampUrl}
                alt="印章"
                width={96}
                height={96}
                unoptimized
                className="w-24 h-24 object-contain opacity-80 absolute right-10 bottom-6 pointer-events-none"
              />
            )}
          </div>
        </div>

        {/* 底栏 */}
        <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-end gap-2 bg-white">
          <button type="button" onClick={onClose} className="px-4 py-1.5 rounded-sm border border-slate-300 text-xs text-slate-700 hover:bg-slate-50">
            关闭
          </button>
          {!isShareMode && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={handlePrint}
              className="flex items-center gap-1.5 px-5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium"
            >
              <Printer className="w-3.5 h-3.5" /> 打印
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
