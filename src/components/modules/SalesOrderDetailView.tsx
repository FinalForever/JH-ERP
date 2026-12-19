'use client';
import { CspStyled } from '@/lib/csp-nonce';


import { appAlert, appConfirm } from '@/lib/app-dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';
import {
  Edit2,
  Ban,
  CheckCircle2,
  History,
  Share2,
  Printer,
  Settings,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  X,
} from 'lucide-react';
import { SalesOrderRow, SystemSettings, CurrentUser, fmtMoney } from '@/lib/types';
import { loadDocumentDetailById } from '@/lib/document-navigation';
import { formatBusinessDate } from '@/lib/business-date';
import { hasUserPermission } from '@/lib/ui-permissions';
import { PrintOrderModal } from '@/components/PrintOrderModal';
import { ProductThumb } from '@/components/ProductThumb';
import { resolveLineTaxCode } from '@/lib/line-tax-code';
import {
  SalesGridColumnPref,
  buildDefaultSalesGridColumns,
  loadSalesGridColumns,
  saveSalesGridColumns,
} from '@/lib/sales-grid-prefs';

interface SalesOrderDetailViewProps {
  order: SalesOrderRow;
  settings: SystemSettings;
  /** v2.1.91：按权限控制「修改 / 标记已开票 / 作废」（旧代码全员可见） */
  currentUser: CurrentUser;
  onEdit: (order: SalesOrderRow) => void;
  onCopyToNew?: (order: SalesOrderRow) => void;
  onOpenHistory: () => void;
  onOrderChanged: (updated: SalesOrderRow) => void;
}

export function SalesOrderDetailView({
  order: initialOrder,
  settings,
  currentUser,
  onEdit,
  onOpenHistory,
  onOrderChanged,
}: SalesOrderDetailViewProps) {
  const [order, setOrder] = useState<SalesOrderRow>(initialOrder);
  const [printOpen, setPrintOpen] = useState(false);
  const [printMode, setPrintMode] = useState<'print' | 'share' | 'pdf'>('print');
  const [columns, setColumns] = useState<SalesGridColumnPref[]>(() => buildDefaultSalesGridColumns(settings));
  const [showColModal, setShowColModal] = useState(false);
  /** v2.1.94：开票 / 作废的同步防重入锁（同一个 tick 连点两下只能发一次 PATCH） */
  const orderBusyRef = useRef(false);

  const isVoided = order.status === 'VOIDED';
  // v2.1.91：按钮显隐与服务端 403 口径对齐（sales.edit / sales.void）
  const canEditOrder = hasUserPermission(currentUser, 'sales.edit');
  const canVoidOrder = hasUserPermission(currentUser, 'sales.void');
  const canInvoiceOrder = hasUserPermission(currentUser, 'sales.invoice');
  const canPrintOrder = hasUserPermission(currentUser, 'sales.print');
  const canShareOrder = hasUserPermission(currentUser, 'sales.pdf');
  // v2.1.93：本单待收是 `unpaidAmount`，服务端按 `sensitive.unpaidAmount` 剔除（`serializeForRole`），
  // 旧代码直接 `fmtMoney(undefined)` → 无权限的人看到假的「本单待收 ¥0.00」。
  const canSeeUnpaidAmount = hasUserPermission(currentUser, 'sensitive.unpaidAmount');
  // v2.2.11：详情页会拉 `GET /api/sales/[id]`（校验 sales.view）。没有这个权限的账号（比如只靠
  // sale.create 开单、看刚开出的那一单的录入员）旧代码照样拉详情、拿 403 静默失败，还看着他无权使用的
  // 「查看历史单据」入口；无权限时直接用父层传进来的 `initialOrder`，不再发请求。
  const canViewSales = hasUserPermission(currentUser, 'sales.view');
  const titleMap = { SALE: '销售单', RETURN: '销售退货单', QUOTE: '报价单' };
  const hasAnyLineDiscount = order.items.some((i) => Number(i.discountPercent ?? 100) !== 100);

  useEffect(() => {
    let cancelled = false;
    setOrder(initialOrder);
    // 无 sales.view：不拉详情，也不覆盖父层传入的那一单
    if (!canViewSales) return () => { cancelled = true; };
    void loadDocumentDetailById('/api/sales', initialOrder.id, initialOrder).then((detail) => {
      if (!cancelled && detail.orderType === initialOrder.orderType) setOrder(detail);
    });
    return () => {
      cancelled = true;
    };
  }, [initialOrder, canViewSales]);

  useEffect(() => {
    const sync = () => setColumns(loadSalesGridColumns(settings));
    sync();
    window.addEventListener('erp-sales-grid-prefs-changed', sync);
    return () => window.removeEventListener('erp-sales-grid-prefs-changed', sync);
  }, [settings]);

  const visibleColumns = useMemo(
    () =>
      columns.filter((c) => {
        if (c.key === 'discountPercent') return (Boolean(settings.enableLineDiscount) || hasAnyLineDiscount) && c.visible;
        return c.visible;
      }),
    [columns, settings.enableLineDiscount, hasAnyLineDiscount]
  );

  function updateColumns(next: SalesGridColumnPref[]) {
    setColumns(next);
    saveSalesGridColumns(next);
  }

  function moveColumn(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= columns.length) return;
    const next = [...columns];
    [next[idx], next[target]] = [next[target], next[idx]];
    updateColumns(next);
  }

  // 鼠标拖动表头分隔线实时调整列宽（与开单页共用列宽记忆）
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { activeDragCleanupRef.current?.(); activeDragCleanupRef.current = null; }, []);
  function startColResize(colKey: string, e: React.MouseEvent<HTMLSpanElement>) {
    const visIdx = visibleColumns.findIndex((c) => c.key === colKey);
    if (visIdx < 0 || visIdx >= visibleColumns.length - 1) return;
    const rightKey = visibleColumns[visIdx + 1].key;

    // 锁定当前屏幕实际渲染像素宽度，确保拖动时不发生跳变且仅联动相邻两列、其余列纹丝不动
    const tr = e.currentTarget.closest('tr');
    const actualMap = new Map<string, number>();
    if (tr) {
      tr.querySelectorAll<HTMLElement>('th[data-col-key]').forEach((th) => {
        const k = th.dataset.colKey;
        if (k) actualMap.set(k, Math.round(th.getBoundingClientRect().width));
      });
    }

    const leftInit = actualMap.get(colKey) ?? visibleColumns[visIdx].widthPx;
    const rightInit = actualMap.get(rightKey) ?? visibleColumns[visIdx + 1].widthPx;
    const startX = e.clientX;
    const MIN_PX = 48;

    let latestCols = columns.map((c) =>
      actualMap.has(c.key) ? { ...c, widthPx: actualMap.get(c.key)! } : c
    );

    function onMove(ev: MouseEvent) {
      const rawDelta = ev.clientX - startX;
      const clampedDelta = Math.round(Math.max(MIN_PX - leftInit, Math.min(rightInit - MIN_PX, rawDelta)));
      const nextLeft = leftInit + clampedDelta;
      const nextRight = rightInit - clampedDelta;
      latestCols = latestCols.map((c) => {
        if (c.key === colKey) return { ...c, widthPx: nextLeft };
        if (c.key === rightKey) return { ...c, widthPx: nextRight };
        return c;
      });
      setColumns(latestCols);
    }
    activeDragCleanupRef.current?.();
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null;
    };
    function onUp() {
      cleanup();
      saveSalesGridColumns(latestCols);
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
    activeDragCleanupRef.current = cleanup;
  }

  async function toggleInvoice() {
    // v2.1.94：开票状态与作废都是 PATCH 同一张单据，双击/回车连发会发两次请求。
    // `setState` 是异步的，光靠按钮 disabled 拦不住同一个 tick 里的第二次点击，所以用 ref 做同步锁。
    if (orderBusyRef.current) return;
    orderBusyRef.current = true;
    const next = order.invoiceStatus === 'INVOICED' ? 'UNINVOICED' : 'INVOICED';
    try {
      const res = await fetch(`/api/sales/${order.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceStatus: next }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        await appAlert(d.error || '修改开票状态失败');
        return;
      }
      const updated = { ...order, invoiceStatus: next as 'INVOICED' | 'UNINVOICED' };
      setOrder(updated);
      onOrderChanged(updated);
    } catch {
      await appAlert('修改开票状态失败，请检查服务器连接');
    } finally {
      orderBusyRef.current = false;
    }
  }

  async function handleVoid() {
    if (orderBusyRef.current) return;
    orderBusyRef.current = true;
    try {
      if (!(await appConfirm(`确定要作废单据 ${order.orderNo} 吗？系统将在事务中自动回滚库存与客户欠款。`))) return;
      const res = await fetch(`/api/sales/${order.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'void' }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        await appAlert(d.error || '作废失败');
        return;
      }
      const updated = { ...order, status: 'VOIDED' as const };
      setOrder(updated);
      onOrderChanged(updated);
    } catch {
      await appAlert('作废失败，请检查服务器连接');
    } finally {
      orderBusyRef.current = false;
    }
  }

  function renderCellValue(col: SalesGridColumnPref, it: SalesOrderRow['items'][number]) {
    const p = it.product;
    const variantImage = it.variantId ? p?.variants?.find((v) => v.id === it.variantId)?.image : null;
    if (col.key === 'productName') {
      return (
        <div className="flex items-center gap-2 min-w-0">
          <ProductThumb src={variantImage || p?.images?.[0]} alt={it.productName} size="sm" />
          <div className="min-w-0">
            <div className="font-medium text-slate-900 truncate">{it.productName}</div>
            {it.barcode && <div className="text-[11px] leading-tight text-slate-400 font-mono truncate">{it.barcode}</div>}
          </div>
        </div>
      );
    }
    if (col.key === 'spec') return <span className="text-slate-600">{it.spec || '--'}</span>;
    if (col.key === 'skuCode') return <span className="text-slate-600 font-mono">{it.skuCode || '--'}</span>;
    if (col.key === 'barcode') return <span className="text-slate-600 font-mono">{it.barcode || '--'}</span>;
    if (col.key === 'brand') return <span className="text-slate-600">{p?.brand || '--'}</span>;
    if (col.key === 'category') return <span className="text-slate-600">{p?.category || '--'}</span>;
    if (col.key === 'supplierName') return <span className="text-slate-600">{p?.supplierName || '--'}</span>;
    if (col.key === 'weight') return <span className="text-slate-600">{p?.weight || '--'}</span>;
    if (col.key === 'origin') return <span className="text-slate-600">{p?.origin || '--'}</span>;
    if (col.key === 'taxCode') return <span className="text-slate-600 font-mono">{resolveLineTaxCode(it) || '--'}</span>;
    if (col.key === 'unit') return <span>{it.unit}</span>;
    if (col.key === 'qty') return <span className="font-mono">{it.qty}</span>;
    if (col.key === 'unitPrice') return <span className="font-mono">{fmtMoney(it.unitPrice)}</span>;
    if (col.key === 'discountPercent') {
      const d = Number(it.discountPercent ?? 100);
      return <span className={`font-mono ${d < 100 ? 'text-amber-600 font-semibold' : 'text-slate-500'}`}>{d}%</span>;
    }
    if (col.key === 'amount') return <span className="font-mono font-semibold text-slate-900">{fmtMoney(it.amount)}</span>;
    if (col.key === 'remark') return <span className="text-slate-500">{it.remark || ''}</span>;
    if (col.key.startsWith('attr:')) {
      const attrName = col.key.slice(5);
      return <span className="text-slate-600">{p?.customAttrs?.[attrName] || '--'}</span>;
    }
    return '--';
  }

  return (
    <div className="flex flex-col h-full bg-white text-sm">
      {/* 顶部操作栏 */}
      <div className="px-3 sm:px-5 py-2 sm:py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 sm:gap-3 bg-white">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:gap-4 text-slate-700">
          {!isVoided && canEditOrder && (
            <button type="button" onClick={() => onEdit(order)} className="flex items-center gap-1 hover:text-brand-600">
              <Edit2 className="w-4 h-4 text-brand-500" /> 修改
            </button>
          )}
          {!isVoided && canVoidOrder && (
            <button type="button" onClick={handleVoid} className="flex items-center gap-1 hover:text-red-600">
              <Ban className="w-4 h-4 text-brand-500" /> 作废
            </button>
          )}
          {canViewSales && (
            <button type="button" onClick={onOpenHistory} className="flex items-center gap-1 hover:text-brand-600">
              <History className="w-4 h-4 text-brand-500" /> 查看历史单据
            </button>
          )}
          {!isVoided && order.orderType !== 'QUOTE' && canInvoiceOrder && (
            <button type="button" onClick={toggleInvoice} className="flex items-center gap-1 hover:text-brand-600">
              <CheckCircle2 className="w-4 h-4 text-brand-500" />
              {order.invoiceStatus === 'INVOICED' ? '取消开票标记' : '标记已开票'}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2.5">
          {canShareOrder && <button
            type="button"
            onClick={() => {
              setPrintMode('share');
              setPrintOpen(true);
            }}
            className="px-4 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-slate-700 flex items-center gap-1.5"
          >
            <Share2 className="w-4 h-4" /> 分享
          </button>}
          {canPrintOrder && <button
            type="button"
            onClick={() => {
              setPrintMode('print');
              setPrintOpen(true);
            }}
            className="relative px-4 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1.5"
          >
            <Printer className="w-4 h-4" /> 打印/预览
            {order.printStatus === 'PRINTED' && (
              <span className="ml-1 px-1.5 py-0.5 text-[11px] bg-amber-400 text-slate-900 rounded-sm font-semibold">
                已打印
              </span>
            )}
          </button>}
        </div>
      </div>

      {/* 单据正文区域 */}
      <div className="flex-1 overflow-auto p-3 sm:p-6 space-y-4 sm:space-y-5">
        {/* v2.1.16：手机上标题与单据编号上下排列（原单据编号绝对定位在右侧，窄屏会压住标题） */}
        <div className="relative flex flex-col items-center gap-1.5 md:flex-row md:justify-center" data-detail-title>
          <div className="text-center">
            <h1 className="text-xl font-bold text-slate-800">{titleMap[order.orderType]}</h1>
            <div className="mt-1.5">
              {isVoided ? (
                <span className="px-2.5 py-0.5 text-xs rounded-sm border border-slate-300 bg-slate-100 text-slate-500">已作废</span>
              ) : order.orderType === 'QUOTE' ? (
                <span className="px-2.5 py-0.5 text-xs rounded-sm border border-sky-300 bg-sky-50 text-sky-700">报价单（不涉及收款）</span>
              ) : order.paymentStatus === 'PAID' ? (
                <span className="px-2.5 py-0.5 text-xs rounded-sm border border-brand-400 text-brand-600 bg-brand-50">已结清</span>
              ) : order.paymentStatus === 'PARTIAL' ? (
                <span className="px-2.5 py-0.5 text-xs rounded-sm border border-amber-400 text-amber-700 bg-amber-50">部分结清</span>
              ) : (
                <span className="px-2.5 py-0.5 text-xs rounded-sm border border-red-300 text-red-600 bg-red-50">未结清</span>
              )}
            </div>
          </div>
          <div className="max-w-full break-all text-center text-xs sm:text-sm text-slate-600 font-mono md:absolute md:right-0 md:top-1 md:text-right">
            单据编号：{order.orderNo}
          </div>
        </div>

        <div className="grid grid-cols-1 min-[420px]:grid-cols-2 md:grid-cols-4 gap-x-3 gap-y-1.5 sm:gap-3 text-sm text-slate-700 pt-1 sm:pt-2">
          <div>客户名称：<span className="font-medium text-slate-900">{order.customerName}</span></div>
          <div>业务员：<span>{order.salespersonName || '-'}</span></div>
          <div>单据日期：<span className="font-mono">{formatBusinessDate(order.orderDate)}</span></div>
          <div>制单人：<span>{order.creatorName || '-'}</span></div>
        </div>

        {/* 商品明细表：支持齿轮自定义列/顺序（与开单同步）+ 鼠标拖动分隔线调整列宽 */}
        <div className="border border-slate-200 rounded-sm overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm table-fixed">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
              <tr className="divide-x divide-slate-300/80">
                <CspStyled as="th" cssStyle={{ width: '56px' }} className="py-2.5 px-2 text-center">
                  <button
                    type="button"
                    onClick={() => setShowColModal(true)}
                    title="自定义显示列与顺序（与开单表格同步）"
                    className="inline-flex items-center justify-center p-1 rounded-sm text-brand-600 hover:bg-brand-100"
                  >
                    <Settings className="w-4 h-4" />
                  </button>
                </CspStyled>
                {visibleColumns.map((col) => {
                  const isRight = ['qty', 'unitPrice', 'discountPercent', 'amount'].includes(col.key);
                  const isCenter = col.key === 'unit';
                  return (
                    <CspStyled as="th"
                      key={col.key}
                      data-col-key={col.key}
                      cssStyle={{ width: `${col.widthPx}px` }}
                      className={`py-2.5 px-3 relative select-none truncate ${
                        isRight ? 'text-right' : isCenter ? 'text-center' : 'text-left'
                      }`}
                    >
                      {col.label}
                      {/* 可左右拖动的列宽分隔线 */}
                      {visibleColumns[visibleColumns.length - 1]?.key !== col.key && (
                        <span
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            startColResize(col.key, e);
                          }}
                          title="左右拖动调整相邻两列宽度（其他列不动）"
                          className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-brand-500/70 transition"
                        />
                      )}
                    </CspStyled>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {order.items.map((it) => (
                <tr key={it.id} className="hover:bg-slate-50 divide-x divide-slate-100">
                  <td className="py-1.5 px-2 text-center text-slate-500">{it.lineNo}</td>
                  {visibleColumns.map((col) => {
                    const isRight = ['qty', 'unitPrice', 'discountPercent', 'amount'].includes(col.key);
                    const isCenter = col.key === 'unit';
                    return (
                      <td
                        key={col.key}
                        className={`py-1.5 px-3 truncate ${
                          isRight ? 'text-right' : isCenter ? 'text-center' : 'text-left'
                        }`}
                      >
                        {renderCellValue(col, it)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold text-slate-800">
              <tr className="divide-x divide-slate-200">
                <td className="py-2.5 px-2 text-center text-xs text-slate-600">合计</td>
                {visibleColumns.map((col) => {
                  if (col.key === 'qty') {
                    return (
                      <td key={col.key} className="py-2.5 px-3 text-right font-mono text-slate-900">
                        {order.totalQty}
                      </td>
                    );
                  }
                  if (col.key === 'amount') {
                    return (
                      <td key={col.key} className="py-2.5 px-3 text-right font-mono text-slate-900">
                        ¥{fmtMoney(order.goodsAmount)}
                      </td>
                    );
                  }
                  return <td key={col.key} className="py-2.5 px-3" />;
                })}
              </tr>
            </tfoot>
          </table>
          <div className="px-4 py-2 bg-white border-t border-slate-200 flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => setShowColModal(true)}
              className="text-slate-500 hover:text-brand-600 flex items-center gap-1"
            >
              <Settings className="w-3.5 h-3.5" /> 自定义列/顺序（与开单同步）
            </button>
          </div>
        </div>

        {/* 底部结算信息 */}
        <div className="space-y-3 pt-2 border-t border-slate-200 text-sm">
          <div className="flex flex-wrap gap-8 text-slate-700">
            <span>折扣：<b className="font-mono">{order.discountPercent}%</b></span>
            <span>折后金额：<b className="font-mono">{fmtMoney(order.discountedAmount)}</b></span>
            <span>运费：<b className="font-mono">{fmtMoney(order.freightAmount)}</b></span>
          </div>
          <div className="flex flex-wrap items-center gap-8">
            {order.orderType === 'QUOTE' ? (
              <span>报价金额：<b className="text-lg font-mono text-brand-600">¥{fmtMoney(order.receivableAmount)}</b></span>
            ) : (
              <>
                <span>应收金额：<b className="text-lg font-mono text-brand-600">¥{fmtMoney(order.receivableAmount)}</b></span>
                <span>本单实收：<b className="font-mono text-emerald-600">¥{fmtMoney(order.receivedAmount)}</b></span>
                <span>本单待收：<b className="font-mono text-red-600">{canSeeUnpaidAmount && order.unpaidAmount != null ? `¥${fmtMoney(order.unpaidAmount)}` : '***'}</b></span>
              </>
            )}
          </div>
          <div className="text-slate-700">
            开票状态：
            <span className={order.invoiceStatus === 'INVOICED' ? 'text-emerald-600 font-medium' : 'text-red-500'}>
              {order.invoiceStatus === 'INVOICED' ? '已开票' : '未开票'}
            </span>
          </div>
          {(order.deliveryCompany || order.trackingNo || order.deliveryAddress) && (
            <div className="text-slate-600">
              配送信息：{order.deliveryCompany || ''} {order.trackingNo || ''} {order.receiverName || ''} {order.receiverPhone || ''} {order.deliveryAddress || ''}
            </div>
          )}
          <div className="text-slate-700">备注：{order.remark || '无'}</div>

          {order.attachments && order.attachments.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-slate-600">单据附件：</div>
              <div className="flex flex-wrap gap-2">
                {order.attachments.map((url, idx) => {
                  const isPdf = url.toLowerCase().endsWith('.pdf');
                  return (
                    <a key={url + idx} href={url} target="_blank" rel="noreferrer" className="w-20 h-20 border rounded-sm overflow-hidden bg-slate-50 flex items-center justify-center hover:border-brand-500">
                      {isPdf ? (
                        <span className="flex flex-col items-center justify-center text-[11px] font-medium text-rose-600 px-1 text-center">
                          <span className="text-xs font-bold">PDF</span>
                          <span className="text-[10px] text-slate-500 mt-0.5">点击查看</span>
                        </span>
                      ) : (
                        <Image src={getImageVariantUrl(url, 160)} alt="附件" width={80} height={80} unoptimized className="w-full h-full object-cover" />
                      )}
                    </a>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 自定义列显示与顺序弹窗（与开单表格实时同步） */}
      {showColModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">自定义显示列与顺序（开单与查看同步）</span>
              <button type="button" onClick={() => setShowColModal(false)}><X className="w-4 h-4" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div className="divide-y border rounded-sm max-h-80 overflow-auto">
                {columns.map((col, idx) => (
                  <div key={col.key} className="px-3 py-2 flex items-center justify-between hover:bg-slate-50">
                    <label className="inline-flex items-center gap-2 cursor-pointer flex-1">
                      <input
                        type="checkbox"
                        disabled={Boolean(col.locked)}
                        checked={col.locked ? true : col.visible}
                        onChange={(e) =>
                          updateColumns(columns.map((c) => (c.key === col.key ? { ...c, visible: e.target.checked } : c)))
                        }
                        className="accent-brand-500"
                      />
                      <span className={col.locked ? 'font-semibold text-slate-800' : 'text-slate-700'}>
                        {col.label}
                        {col.locked && <span className="ml-1 text-[10px] text-slate-400">(必显)</span>}
                      </span>
                    </label>
                    <div className="flex items-center gap-1">
                      <button type="button" disabled={idx === 0} onClick={() => moveColumn(idx, -1)} className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30">
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button type="button" disabled={idx === columns.length - 1} onClick={() => moveColumn(idx, 1)} className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30">
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between pt-2">
                <button type="button" onClick={() => updateColumns(buildDefaultSalesGridColumns(settings))} className="text-slate-500 hover:text-brand-600 flex items-center gap-1">
                  <RotateCcw className="w-3.5 h-3.5" /> 恢复默认列宽与顺序
                </button>
                <button type="button" onClick={() => setShowColModal(false)} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium">
                  完 成
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {printOpen && (
        <PrintOrderModal
          key={order.id}
          order={order}
          settings={settings}
          initialMode={printMode}
          onClose={() => setPrintOpen(false)}
          onPrinted={() => {
            const updated = { ...order, printStatus: 'PRINTED' as const };
            setOrder(updated);
            onOrderChanged(updated);
          }}
        />
      )}
    </div>
  );
}
