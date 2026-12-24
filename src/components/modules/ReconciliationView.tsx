'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { sumMoney } from '@/lib/money';
import { buildReportBrowserPrintHtml } from '@/lib/print-layout';
import {
  ArrowLeft,
  ArrowUpDown,
  Copy,
  Download,
  FileDown,
  ImageDown,
  Printer,
  Share2,
  X,
} from 'lucide-react';
import { CurrentUser, SystemSettings, fmtMoney, fmtMaskedMoney } from '@/lib/types';
import { PaginationBar } from '@/components/PaginationBar';
import { copyElementPngToClipboard, saveElementPngToFile } from '@/lib/share-image';
import { exportOrderSheetsToPdf, requestPdfExport } from '@/lib/export-pdf';
import { getDocumentCspNonceAttribute } from '@/lib/csp-policy';
import { getMobileBridge, openApiDownload } from '@/lib/mobile-bridge';
import { appAlert } from '@/lib/app-dialog';
import { hasUserPermission } from '@/lib/ui-permissions';
import { fetchJson } from '@/lib/client-fetch';
import { inlineSameOriginUploadImages } from '@/lib/export-html-images';
import { serializeElementWithComputedStyles } from '@/lib/export-html';
import { currentBusinessMonth } from '@/lib/business-date';

interface SummaryRow {
  id: string;
  name: string;
  category: string;
  contact: string;
  phone: string;
  openingDebt: number;
  periodDebt: number;
  cumulativeDebt: number;
}

interface DetailItemLine {
  productName: string;
  spec: string;
  unit: string;
  qty: number;
  unitPrice: number;
  amount: number;
}

interface LedgerEntry {
  id: string;
  seq: number;
  bizDate: string;
  docNo: string;
  docType: string;
  items: DetailItemLine[];
  freightAmount: number;
  discountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  debtDelta: number;
  cumulativeDebt: number;
  remark: string;
}

interface UnpaidRow {
  id: string;
  orderNo: string;
  orderDate: string;
  receivableAmount: number;
  receivedAmount: number;
  unpaidAmount?: number;
  remark: string;
}

interface PartyDetail {
  party: {
    id: string;
    name: string;
    category: string;
    phone: string;
    openingDebt: number;
    periodDebt: number;
    cumulativeDebt: number;
  };
  dateFrom: string;
  dateTo: string;
  entries: LedgerEntry[];
  totals: {
    qty: number;
    goodsAmount: number;
    freightAmount: number;
    discountAmount: number;
    receivableAmount: number;
    receivedAmount: number;
    debtDelta: number;
  };
  unpaidOrders: UnpaidRow[];
}

interface Props {
  kind: 'CUSTOMER' | 'SUPPLIER';
  currentUser: CurrentUser;
  settings: SystemSettings | null;
  onQuickSettle?: () => void;
}

// v2.1.93：对账默认区间与快捷区间统一按 Asia/Shanghai 业务月（currentBusinessMonth），
// 不再用容器/浏览器本地时区的 new Date().getFullYear()/getMonth()（UTC 月初凌晨会算成上个月）。
function getMonthRange(offsetMonth = 0): { from: string; to: string } {
  const base = currentBusinessMonth();
  const d = new Date(Date.UTC(base.year, base.month - 1 + offsetMonth, 1));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(lastDay).padStart(2, '0')}` };
}

function getPeriodDates(preset: string): { from: string; to: string } {
  const base = currentBusinessMonth();
  const y = base.year;
  if (preset === 'thisMonth') return getMonthRange(0);
  if (preset === 'lastMonth') return getMonthRange(-1);
  if (preset === 'thisQuarter') {
    const qStartMonth = Math.floor((base.month - 1) / 3) * 3;
    const endMonth = qStartMonth + 3;
    const lastDay = new Date(Date.UTC(y, endMonth, 0)).getUTCDate();
    return {
      from: `${y}-${String(qStartMonth + 1).padStart(2, '0')}-01`,
      to: `${y}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
    };
  }
  if (preset === 'thisYear') {
    return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
  return getMonthRange(0);
}

export function ReconciliationView({ kind, currentUser, settings, onQuickSettle }: Props) {
  const canExportFinanceRole = (user: CurrentUser) => user.role === 'ADMIN' || user.permissions?.['finance.export'] === true;
  const isCustomer = kind === 'CUSTOMER';
  // v2.1.91：导出要同时具备 finance.export 与对应往来方欠款的敏感权限（导出的是欠款明细）；
  // 快捷键「收款/付款」按 finance.collect / finance.pay（旧代码只要 onQuickSettle 存在就显示）。
  const canExportFinance = canExportFinanceRole(currentUser) && (isCustomer
    ? (currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.customerDebt'] === true)
    : (currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.supplierDebt'] === true));
  const canQuickSettle = currentUser.role === 'ADMIN' || currentUser.permissions?.[isCustomer ? 'finance.collect' : 'finance.pay'] === true;
  const canSeeUnpaidAmount = hasUserPermission(currentUser, 'sensitive.unpaidAmount');
  // v2.1.91：明细页往来方切换下拉走档案接口，后端校验 customers.view / suppliers.view；无权限不拉取（明细本身走对账接口，不受影响）
  const canViewPartyArchive = hasUserPermission(currentUser, isCustomer ? 'customers.view' : 'suppliers.view');
  const partyLabel = isCustomer ? '客户' : '供应商';
  const docTitle = isCustomer ? '客户对账单' : '供应商对账单';

  const initMonth = getMonthRange(0);
  const [periodPreset, setPeriodPreset] = useState<'thisMonth' | 'lastMonth' | 'thisQuarter' | 'thisYear' | 'custom'>('thisMonth');
  const [dateFrom, setDateFrom] = useState(initMonth.from);
  const [dateTo, setDateTo] = useState(initMonth.to);
  const [hideZero, setHideZero] = useState(true);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('全部');
  const [categories, setCategories] = useState<string[]>(['未分类']);
  const [sortBy, setSortBy] = useState<'periodDebt' | 'cumulativeDebt'>('cumulativeDebt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [appliedFilters, setAppliedFilters] = useState({
    dateFrom: initMonth.from,
    dateTo: initMonth.to,
    hideZero: true,
    q: '',
    category: '全部',
    sortBy: 'cumulativeDebt' as 'periodDebt' | 'cumulativeDebt',
    sortDir: 'desc' as 'asc' | 'desc',
  });

  // 汇总列表状态（图 51）
  const [items, setItems] = useState<SummaryRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [summary, setSummary] = useState({ openingDebt: 0, periodDebt: 0, cumulativeDebt: 0 });

  // 单客户对账单状态（图 52）
  const [selectedPartyId, setSelectedPartyId] = useState<string | null>(null);
  const [appliedDetailFilters, setAppliedDetailFilters] = useState({ partyId: '', dateFrom: initMonth.from, dateTo: initMonth.to });
  const [detailTab, setDetailTab] = useState<'ledger' | 'unpaid'>('ledger');
  const [showItems, setShowItems] = useState(true);
  const [detail, setDetail] = useState<PartyDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [allParties, setAllParties] = useState<Array<{ id: string; name: string }>>([]);

  // 分享/打印弹窗
  const [shareOpen, setShareOpen] = useState(false);
  const [shareTip, setShareTip] = useState('');
  const [busy, setBusy] = useState<'print' | 'pdf' | 'copy' | 'save' | null>(null);
  const printSheetRef = useRef<HTMLDivElement>(null);
  /** v2.2.00：打印/导出处理器的同步重入闩——busy 是异步 state，同一 tick 连点会并发跑两遍导出 */
  const actionBusyRef = useRef(false);

  // v2.1.93：汇总与明细加载都加中止/序号守卫。切换客户、翻页、改筛选会并发发出几次请求，
  // 先发的旧请求后到时会把新选择的明细/新一页的汇总覆盖掉（表格与下拉框显示的不是同一个人）。
  const summaryRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const summarySequenceRef = useRef(0);
  const detailRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const detailSequenceRef = useRef(0);
  useEffect(() => () => {
    // v2.2.00：先作废序号，再中止并置空两个 AbortController——卸载后迟到的响应/错误不会再写回
    summarySequenceRef.current += 1;
    detailSequenceRef.current += 1;
    summaryRequestRef.current?.controller.abort();
    detailRequestRef.current?.controller.abort();
    summaryRequestRef.current = null;
    detailRequestRef.current = null;
  }, []);

  const loadSummary = useCallback(async () => {
    summaryRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = ++summarySequenceRef.current;
    summaryRequestRef.current = { controller, sequence };
    setLoading(true);
    try {
      const sp = new URLSearchParams({
        kind,
        dateFrom: appliedFilters.dateFrom,
        dateTo: appliedFilters.dateTo,
        hideZero: String(appliedFilters.hideZero),
        sortBy: appliedFilters.sortBy,
        sortDir: appliedFilters.sortDir,
        page: String(page),
        pageSize: String(pageSize),
      });
      if (appliedFilters.q.trim()) sp.set('q', appliedFilters.q.trim());
      if (appliedFilters.category && appliedFilters.category !== '全部') sp.set('category', appliedFilters.category);
      const res = await fetchJson<{ items?: SummaryRow[]; total?: number; totalPages?: number; summary?: { openingDebt: number; periodDebt: number; cumulativeDebt: number }; categories?: string[] }>(`/api/finance/reconciliation?${sp}`, { signal: controller.signal }, '加载对账单失败');
      if (sequence !== summarySequenceRef.current) return;
      if (!res.ok) {
        appAlert(res.error);
        return;
      }
      const d = res.data;
      setItems(d.items || []);
      setTotal(d.total || 0);
      setTotalPages(d.totalPages || 1);
      setSummary(d.summary || { openingDebt: 0, periodDebt: 0, cumulativeDebt: 0 });
      if (Array.isArray(d.categories) && d.categories.length > 0) setCategories(d.categories);
    } finally {
      if (sequence === summarySequenceRef.current) setLoading(false);
    }
  }, [kind, appliedFilters, page, pageSize]);

  useEffect(() => {
    // v2.1.99：切 kind（客户/供应商）时同时作废在途明细请求，否则旧 kind 的慢响应会把明细写回来
    detailSequenceRef.current += 1;
    detailRequestRef.current?.controller.abort();
    detailRequestRef.current = null;
    setDetailLoading(false);
    setSelectedPartyId(null);
    setDetail(null);
    // v2.2.03：切客户/供应商时同步清空往来方下拉，不能把上一类的客户名单挂在供应商明细下拉里
    setAllParties([]);
  }, [kind]);

  useEffect(() => {
    // v2.2.00：修正 v2.1.99 把分支写反的回归——只有「未选往来方」的对账汇总页才加载汇总；
    // 选中往来方时由下方 effect 加载明细。返回汇总（`selectedPartyId` 变 null）时作废在途明细请求，
    // 再重新加载汇总。
    if (selectedPartyId) return;
    detailSequenceRef.current += 1;
    detailRequestRef.current?.controller.abort();
    detailRequestRef.current = null;
    setDetail(null);
    setDetailLoading(false);
    void loadSummary();
  }, [selectedPartyId, loadSummary]);

  /**
   * v2.1.91：选中往来方就自动加载明细。
   * 旧代码只在「查询」按钮里调 `loadDetail`，从汇总表点「对账」或直接在下拉框换人时，
   * 明细区一直停在「加载对账单中…」，必须再点一次查询才有数据。
   * 已按同一往来方查过就保留原来的明细区间，换人则用上方日期框的当前值，与「查询」按钮同口径。
   */
  useEffect(() => {
    if (!selectedPartyId) return;
    const from = appliedDetailFilters.partyId === selectedPartyId ? appliedDetailFilters.dateFrom : dateFrom;
    const to = appliedDetailFilters.partyId === selectedPartyId ? appliedDetailFilters.dateTo : dateTo;
    setAppliedDetailFilters({ partyId: selectedPartyId, dateFrom: from, dateTo: to });
    void loadDetail(selectedPartyId, from, to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPartyId]);

  const loadDetail = useCallback(
    async (pid: string, from: string, to: string) => {
      // v2.1.99：pid 为空时也要作废在途明细并清状态，不能直接 return（旧写法会把 loading 留着）
      if (!pid) {
        detailSequenceRef.current += 1;
        detailRequestRef.current?.controller.abort();
        detailRequestRef.current = null;
        setDetail(null);
        setDetailLoading(false);
        return;
      }
      detailRequestRef.current?.controller.abort();
      const controller = new AbortController();
      const sequence = ++detailSequenceRef.current;
      detailRequestRef.current = { controller, sequence };
      setDetailLoading(true);
      try {
        const sp = new URLSearchParams({ kind, partyId: pid, dateFrom: from, dateTo: to });
        const res = await fetchJson<PartyDetail>(`/api/finance/reconciliation?${sp}`, { signal: controller.signal }, '加载对账明细失败');
        if (sequence !== detailSequenceRef.current) return;
        if (!res.ok) {
          appAlert(res.error);
          return;
        }
        if (res.data.party) setDetail(res.data);
      } finally {
        if (sequence === detailSequenceRef.current) setDetailLoading(false);
      }
    },
    [kind]
  );

  // v2.2.38：若当前选中的往来方不在前 200 条档案里（或没有档案查看权限），把明细里的往来方补进下拉选项，
  // 避免下拉框显示第一个人、明细却是另一个人。
  useEffect(() => {
    const p = detail?.party;
    if (!p || !p.id) return;
    setAllParties((prev) => (prev.some((x) => x.id === p.id) ? prev : [{ id: p.id, name: p.name }, ...prev]));
  }, [detail]);

  useEffect(() => {
    if (selectedPartyId && canViewPartyArchive) {
      // v2.2.03：换往来方 / 切 kind / 卸载时中止上一份档案请求并丢弃迟到响应，
      // 不能用旧列表覆盖当前下拉选项
      const controller = new AbortController();
      let cancelled = false;
      const endpoint = isCustomer ? '/api/customers?pageSize=200&includeDisabled=1' : '/api/suppliers?pageSize=200';
      fetch(endpoint, { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : { items: [] }))
        .then((d) => {
          if (cancelled) return;
          setAllParties((d.items || []).map((x: { id: string; name: string }) => ({ id: x.id, name: x.name })));
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        controller.abort();
      };
    }
    if (selectedPartyId) {
      // 无档案查看权限：跳过请求且不报错，下拉为空（明细渲染不依赖 allParties）
      setAllParties([]);
    }
    return undefined;
  }, [selectedPartyId, isCustomer, canViewPartyArchive]);

  function handlePresetChange(preset: typeof periodPreset) {
    setPeriodPreset(preset);
    if (preset !== 'custom') {
      const r = getPeriodDates(preset);
      setDateFrom(r.from);
      setDateTo(r.to);
    }
  }

  /**
   * v2.1.91：排序要进 `appliedFilters` 才会真正重查——旧代码只改 `sortBy` / `sortDir` 两个展示态，
   * `loadSummary` 依赖的是 `appliedFilters`，点表头看不出任何变化（表尾合计也不跟着换）。
   */
  function toggleSort(col: 'periodDebt' | 'cumulativeDebt') {
    const nextSortDir = sortBy === col ? (sortDir === 'desc' ? 'asc' : 'desc') : 'desc';
    setSortBy(col);
    setSortDir(nextSortDir);
    setAppliedFilters((prev) => ({ ...prev, sortBy: col, sortDir: nextSortDir }));
    setPage(1);
  }

  function exportSummaryExcel() {
    const sp = new URLSearchParams({
      kind,
      dateFrom: appliedFilters.dateFrom,
      dateTo: appliedFilters.dateTo,
      hideZero: String(appliedFilters.hideZero),
      sortBy: appliedFilters.sortBy,
      sortDir: appliedFilters.sortDir,
    });
    if (appliedFilters.q.trim()) sp.set('q', appliedFilters.q.trim());
    if (appliedFilters.category && appliedFilters.category !== '全部') sp.set('category', appliedFilters.category);
    openApiDownload(`/api/finance/reconciliation/export?${sp}`);
  }

  function exportDetailExcel() {
    if (!detail || !appliedDetailFilters.partyId) return;
    const sp = new URLSearchParams({
      kind,
      partyId: appliedDetailFilters.partyId,
      dateFrom: appliedDetailFilters.dateFrom,
      dateTo: appliedDetailFilters.dateTo,
      showItems: String(showItems),
    });
    openApiDownload(`/api/finance/reconciliation/export?${sp}`);
  }

  async function handlePrintStatement() {
    if (!printSheetRef.current || !detail) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('print');
    setShareTip('');
    try {
      const bridge = getMobileBridge();
      if (bridge) {
        const snapshot = serializeElementWithComputedStyles(printSheetRef.current);
        const pdf = await requestPdfExport({ html: snapshot.html, styleCss: snapshot.styleCss, filename: `${docTitle}-${detail.party.name}.pdf`, widthMm: 297, heightMm: 210 }, undefined, (delayMs) => setShareTip(`PDF 导出繁忙，${Math.ceil(delayMs / 1000)} 秒后稍后重试；系统会自动重试一次。`));
        const { blobToBase64 } = await import('@/lib/mobile-bridge');
        const result = await bridge.printPdf({ base64: await blobToBase64(pdf), jobName: `${docTitle}-${detail.party.name}` });
        if (result.ok) setShareTip('已发送至 AirPrint');
        else if (result.error === 'cancelled') setShareTip('');
        else if (!result.ok) setShareTip(`打印失败：${result.error || '未知错误'}`);
        return;
      }
      // v2.2.16 / v2.2.66：优先走 Windows 桌面客户端打印引擎，浏览器再退回隐藏 iframe
      const snapshot = serializeElementWithComputedStyles(printSheetRef.current);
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
          heightMm: 297,
          landscape: true,
          silent: false,
          printFont: 'template',
          pageMarginMm: 8,
          fitToPageWidth: true,
        });
        if (res.ok) setShareTip('已发送至打印机');
        else if (res.error && res.error !== 'cancelled') setShareTip(`打印失败：${res.error}`);
        return;
      }
      const iframe = document.createElement('iframe');
      iframe.className = 'jh-print-iframe';
      document.body.appendChild(iframe);
      try {
        const doc = iframe.contentDocument;
        if (doc) {
          doc.open();
          doc.write(buildReportBrowserPrintHtml({
            title: `${docTitle}-${detail.party.name}`,
            styleCss: snapshot.styleCss,
            html: snapshot.html,
            nonceAttr: getDocumentCspNonceAttribute(),
            pageMarginMm: 8,
            landscape: true,
          }));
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
    } catch (error) {
      setShareTip(error instanceof Error && error.name === 'AbortError' ? '' : error instanceof Error ? error.message : '打印失败');
    } finally {
      actionBusyRef.current = false;
      setBusy(null);
    }
  }

  async function handleCopyShareImage() {
    if (!printSheetRef.current) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('copy');
    setShareTip('');
    try {
      await copyElementPngToClipboard(printSheetRef.current);
      setShareTip('已复制高清对账单图片到剪贴板，可直接 Ctrl+V 粘贴到微信');
    } catch (e) {
      setShareTip(e instanceof Error ? e.message : '复制图片失败');
    } finally {
      actionBusyRef.current = false;
      setBusy(null);
    }
  }

  async function handleSaveShareImage() {
    if (!printSheetRef.current || !detail) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('save');
    setShareTip('');
    try {
      const res = await saveElementPngToFile(
        printSheetRef.current,
        `${docTitle}-${detail.party.name}-${detail.dateFrom}_${detail.dateTo}.png`
      );
      if (res.saved) setShareTip('高清 PNG 对账单已导出');
    } catch (e) {
      setShareTip(e instanceof Error ? e.message : '导出图片失败');
    } finally {
      actionBusyRef.current = false;
      setBusy(null);
    }
  }

  async function handleExportPdf() {
    if (!printSheetRef.current || !detail) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy('pdf');
    setShareTip('');
    try {
      const res = await exportOrderSheetsToPdf(
        printSheetRef.current,
        `${docTitle}-${detail.party.name}-${detail.dateFrom}_${detail.dateTo}.pdf`,
        297,
        210,
        (delayMs) => setShareTip(`PDF 导出繁忙，${Math.ceil(delayMs / 1000)} 秒后稍后重试；系统会自动重试一次。`)
      );
      if (res.saved) setShareTip('矢量 PDF 对账单已导出');
      else if (res.cancelled) setShareTip('');
    } catch (e) {
      setShareTip(e instanceof Error && e.name === 'AbortError' ? '' : e instanceof Error ? e.message : '导出 PDF 失败');
    } finally {
      actionBusyRef.current = false;
      setBusy(null);
    }
  }

  // ==================== 视图 1：图 51 对账汇总页 ====================
  if (!selectedPartyId) {
    return (
      <div className="flex flex-col h-full bg-white text-xs">
        {/* 筛选区域（严格对标图 51） */}
        <div className="px-4 py-3 border-b border-slate-200 space-y-2.5">
          <div>
            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={hideZero}
                  onChange={(e) => {
                    setHideZero(e.target.checked);
                  }}
                className="accent-brand-500"
              />
              隐藏零欠款
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex items-center gap-1.5">
                <span className="text-slate-600">对账周期</span>
                <select
                  value={periodPreset}
                  onChange={(e) => handlePresetChange(e.target.value as typeof periodPreset)}
                  className="h-7 px-2 border border-slate-300 rounded-sm bg-white text-slate-700"
                >
                  <option value="thisMonth">本月</option>
                  <option value="lastMonth">上月</option>
                  <option value="thisQuarter">本季</option>
                  <option value="thisYear">今年</option>
                  <option value="custom">自定义</option>
                </select>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPeriodPreset('custom');
                    setDateFrom(v);
                    if (v && dateTo && v > dateTo) setDateTo(v);
                    setPage(1);
                  }}
                  onKeyDown={onEnterKeyDown(() => {
                    setAppliedFilters({ dateFrom, dateTo, hideZero, q, category, sortBy, sortDir });
                    setPage(1);
                  })}
                  className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                />
                <input
                  type="date"
                  value={dateTo}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPeriodPreset('custom');
                    setDateTo(v);
                    if (v && dateFrom && v < dateFrom) setDateFrom(v);
                    setPage(1);
                  }}
                  onKeyDown={onEnterKeyDown(() => {
                    setAppliedFilters({ dateFrom, dateTo, hideZero, q, category, sortBy, sortDir });
                    setPage(1);
                  })}
                  className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-slate-600">{partyLabel}名称</span>
                <div className="relative">
                  <input
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onKeyDown={onEnterKeyDown(() => {
                      setAppliedFilters({ dateFrom, dateTo, hideZero, q, category, sortBy, sortDir });
                      setPage(1);
                    })}
                    placeholder="全部"
                    className="h-7 pl-2.5 pr-7 w-36 border border-slate-300 rounded-sm"
                  />
                  <SearchClearButton
                    visible={Boolean(q)}
                    onClear={() => {
                      setQ('');
                      setAppliedFilters({ dateFrom, dateTo, hideZero, q: '', category, sortBy, sortDir });
                      setPage(1);
                    }}
                  />
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-slate-600">{partyLabel}分类</span>
                <select
                  value={category}
                  onChange={(e) => {
                    setCategory(e.target.value);
                  }}
                  className="h-7 px-2 w-28 border border-slate-300 rounded-sm bg-white"
                >
                  <option value="全部">全部</option>
                  {categories.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                setAppliedFilters({ dateFrom, dateTo, hideZero, q, category, sortBy, sortDir });
                setPage(1);
              }}
              className="h-7 px-4 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
            >
              查询
            </button>
          </div>
        </div>

        {/* 导出按钮栏 */}
        <div className="px-4 py-2 border-b border-slate-100 flex justify-end">
          {canExportFinance && <button
            type="button"
            onClick={exportSummaryExcel}
            className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:bg-slate-50 text-slate-700"
          >
            <Download className="w-3.5 h-3.5" /> 导出
          </button>}
        </div>

        {/* 汇总表格 */}
        <div className="flex-1 overflow-auto">
          <table className="erp-list-table w-full text-left border-collapse">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200 sticky top-0 z-10">
              <tr>
                <th className="py-2.5 px-3 w-14 text-center">序号</th>
                <th className="py-2.5 px-3">{partyLabel}名称</th>
                <th className="py-2.5 px-3">{partyLabel}分类</th>
                <th className="py-2.5 px-3 text-right">{isCustomer ? '期初欠款' : '期初应付'}</th>
                <th
                  className="py-2.5 px-3 text-right cursor-pointer hover:text-brand-600 select-none"
                  onClick={() => toggleSort('periodDebt')}
                >
                  <span className="inline-flex items-center gap-1">
                    {isCustomer ? '本期欠款' : '本期应付'} <ArrowUpDown className="w-3 h-3" />
                  </span>
                </th>
                <th
                  className="py-2.5 px-3 text-right cursor-pointer hover:text-brand-600 select-none"
                  onClick={() => toggleSort('cumulativeDebt')}
                >
                  <span className="inline-flex items-center gap-1">
                    {isCustomer ? '累计欠款' : '累计应付'} <ArrowUpDown className="w-3 h-3" />
                  </span>
                </th>
                <th className="py-2.5 px-4 text-center w-24">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-14 text-center text-slate-400">加载对账汇总中...</td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-16 text-center text-slate-400">暂无欠款对账记录</td>
                </tr>
              ) : (
                items.map((row, idx) => (
                  <tr key={row.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-3 text-center text-slate-500">{(page - 1) * pageSize + idx + 1}</td>
                    <td className="py-2.5 px-3 font-medium text-slate-800">{row.name}</td>
                    <td className="py-2.5 px-3 text-slate-500">{row.category || '未分类'}</td>
                    <td className="py-2.5 px-3 text-right font-mono">{fmtMoney(row.openingDebt)}</td>
                    <td className="py-2.5 px-3 text-right font-mono">{fmtMoney(row.periodDebt)}</td>
                    <td className="py-2.5 px-3 text-right font-mono font-semibold text-slate-900">
                      {fmtMoney(row.cumulativeDebt)}
                    </td>
                    <td className="py-2.5 px-3 text-center"><span className="erp-op-actions">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedPartyId(row.id);
                          setDetail(null);
                          setDetailTab('ledger');
                        }}
                        className="text-brand-600 hover:underline font-medium"
                      >
                        对账
                      </button>
                    </span></td>
                  </tr>
                ))
              )}
            </tbody>
            <tfoot className="bg-slate-50 border-t border-slate-200 font-bold text-slate-900 sticky bottom-0">
              <tr>
                <td colSpan={3} className="py-2.5 px-3">合计</td>
                <td className="py-2.5 px-3 text-right font-mono">{fmtMoney(summary.openingDebt)}</td>
                <td className="py-2.5 px-3 text-right font-mono">{fmtMoney(summary.periodDebt)}</td>
                <td className="py-2.5 px-3 text-right font-mono">{fmtMoney(summary.cumulativeDebt)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>

        <PaginationBar
          page={page}
          pageSize={pageSize}
          total={total}
          totalPages={totalPages}
          onPageChange={setPage}
          onPageSizeChange={(s) => {
            setPageSize(s);
            setPage(1);
          }}
        />
      </div>
    );
  }

  // ==================== 视图 2：图 52 单个客户/供应商对账单 ====================
  return (
    <div className="flex flex-col h-full bg-white text-xs">
      {/* 顶部子标签：流水对账 | 欠款单据 */}
      <div className="px-4 pt-2 border-b border-slate-200 flex items-center justify-between">
        <div className="flex items-center gap-5">
          <button
            type="button"
            onClick={() => setDetailTab('ledger')}
            className={`pb-2 font-medium border-b-2 transition ${
              detailTab === 'ledger'
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            流水对账
          </button>
          <button
            type="button"
            onClick={() => {
              setDetailTab('unpaid');
              // v2.2.04：切到「欠款单据」时关掉仍在挂着的分享弹窗（弹窗里的打印/分享都是针对流水对账的）
              setShareOpen(false);
            }}
            className={`pb-2 font-medium border-b-2 transition ${
              detailTab === 'unpaid'
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            欠款单据{detail ? `（${detail.unpaidOrders.length}）` : ''}
          </button>
        </div>

        <button
          type="button"
          onClick={() => setSelectedPartyId(null)}
          className="pb-2 flex items-center gap-1 text-slate-500 hover:text-brand-600"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> 返回{partyLabel}对账汇总
        </button>
      </div>

      {/* 筛选条 */}
      <div className="px-4 py-2.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-slate-600">对账周期</span>
          <select
            value={periodPreset}
            onChange={(e) => handlePresetChange(e.target.value as typeof periodPreset)}
            className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
          >
            <option value="thisMonth">本月</option>
            <option value="lastMonth">上月</option>
            <option value="thisQuarter">本季</option>
            <option value="thisYear">今年</option>
            <option value="custom">自定义</option>
          </select>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => {
              const v = e.target.value;
              setPeriodPreset('custom');
              setDateFrom(v);
              if (v && dateTo && v > dateTo) setDateTo(v);
            }}
            className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
          />
          <input
            type="date"
            value={dateTo}
            onChange={(e) => {
              const v = e.target.value;
              setPeriodPreset('custom');
              setDateTo(v);
              if (v && dateFrom && v < dateFrom) setDateFrom(v);
            }}
            className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
          />

          <span className="text-slate-600 ml-1">{partyLabel}名称</span>
          <select
            value={selectedPartyId}
            onChange={(e) => {
              setSelectedPartyId(e.target.value);
              setDetail(null);
            }}
            className="h-7 px-2 border border-slate-300 rounded-sm bg-white min-w-[160px]"
          >
            {allParties.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>

          {detailTab === 'ledger' && (
            <label className="inline-flex items-center gap-1.5 ml-1 text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showItems}
                onChange={(e) => setShowItems(e.target.checked)}
                className="accent-brand-500"
              />
              显示商品明细
            </label>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            if (!selectedPartyId) return;
            setAppliedDetailFilters({ partyId: selectedPartyId, dateFrom, dateTo });
            loadDetail(selectedPartyId, dateFrom, dateTo);
          }}
          className="h-7 px-4 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
        >
          查询
        </button>
      </div>

      {/* 期初/本期/累计 KPI + 操作按钮（对标图 52） */}
      <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/50">
        <div className="flex flex-wrap items-center gap-5 text-sm">
          <div>
            <span className="text-slate-500 text-xs">{isCustomer ? '期初欠款' : '期初应付'}：</span>
            <span className="font-mono font-bold text-slate-900">¥{fmtMoney(detail?.party.openingDebt ?? 0)}</span>
          </div>
          <div className="text-slate-300">|</div>
          <div>
            <span className="text-slate-500 text-xs">{isCustomer ? '本期欠款' : '本期应付'}：</span>
            <span className="font-mono font-bold text-slate-900">¥{fmtMoney(detail?.party.periodDebt ?? 0)}</span>
          </div>
          <div className="text-slate-300">|</div>
          <div>
            <span className="text-slate-500 text-xs">{isCustomer ? '累计欠款' : '累计应付'}：</span>
            <span className="font-mono font-bold text-rose-600">¥{fmtMoney(detail?.party.cumulativeDebt ?? 0)}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {onQuickSettle && canQuickSettle && (
            <button
              type="button"
              onClick={onQuickSettle}
              className="px-3 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-brand-50 hover:text-brand-600 hover:border-brand-300 text-slate-700"
            >
              {isCustomer ? '收款' : '付款'}
            </button>
          )}
          {/* v2.2.04：打印 / 分享账单都是针对「流水对账」那张纸的（printSheetRef 只在 ledger 分支渲染），
              切到「欠款单据」时按钮一律不显示，避免对着不存在的纸点下去。 */}
          {detailTab === 'ledger' && (
            <>
              <button
                type="button"
                disabled={busy !== null}
                onClick={handlePrintStatement}
                className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-50"
              >
                <Printer className="w-3.5 h-3.5" /> {busy === 'print' ? '正在生成…' : '打印'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShareTip('');
                  setShareOpen(true);
                }}
                className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
              >
                <Share2 className="w-3.5 h-3.5" /> 分享账单
              </button>
            </>
          )}
          {canExportFinance && <button
            type="button"
            onClick={exportDetailExcel}
            className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
          >
            <Download className="w-3.5 h-3.5" /> 导出
          </button>}
        </div>
      </div>

      {/* 主体：流水对账 OR 欠款单据 */}
      <div className="flex-1 overflow-auto p-4">
        {detailLoading || !detail ? (
          <div className="py-16 text-center text-slate-400">加载对账单中...</div>
        ) : detailTab === 'ledger' ? (
          <div ref={printSheetRef} className="bg-white">
            {/* 账单标题 */}
            <div className="text-center mb-3">
              <div className="text-lg font-bold text-slate-900">{docTitle}</div>
              <div className="flex flex-wrap items-center justify-between text-xs text-slate-600 mt-1.5">
                <div>{partyLabel}名称：<span className="font-medium text-slate-800">{detail.party.name}</span></div>
                <div>日期：{detail.dateFrom}至{detail.dateTo}</div>
                <div>单位：元</div>
              </div>
            </div>

            <div className="border border-slate-200 rounded-sm overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-2 text-center border-r border-slate-200 w-10">序号</th>
                    <th className="py-2 px-2 border-r border-slate-200 whitespace-nowrap">业务日期</th>
                    <th className="py-2 px-2 border-r border-slate-200 whitespace-nowrap">单据编号</th>
                    <th className="py-2 px-2 border-r border-slate-200 whitespace-nowrap">单据类型</th>
                    {showItems && (
                      <>
                        <th className="py-2 px-2 border-r border-slate-200 min-w-[130px]">商品</th>
                        <th className="py-2 px-2 border-r border-slate-200">规格</th>
                        <th className="py-2 px-2 border-r border-slate-200 text-center">单位</th>
                        <th className="py-2 px-2 border-r border-slate-200 text-right">数量</th>
                        <th className="py-2 px-2 border-r border-slate-200 text-right">单价</th>
                        <th className="py-2 px-2 border-r border-slate-200 text-right">金额</th>
                      </>
                    )}
                    <th className="py-2 px-2 border-r border-slate-200 text-right">运费</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-right">优惠金额</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-right">{isCustomer ? '应收金额' : '应付金额'}</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-right">{isCustomer ? '实收金额' : '实付金额'}</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-right">欠款金额</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-right">累计欠款</th>
                    <th className="py-2 px-2">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {/* 期初欠款行 */}
                  <tr className="bg-slate-50/70">
                    <td colSpan={3} className="py-2 px-2 border-r border-slate-200" />
                    <td className="py-2 px-2 border-r border-slate-200 font-medium text-slate-700">期初欠款</td>
                    {showItems && <td colSpan={6} className="py-2 px-2 border-r border-slate-200" />}
                    <td colSpan={5} className="py-2 px-2 border-r border-slate-200" />
                    <td className="py-2 px-2 border-r border-slate-200 text-right font-mono font-semibold">
                      {fmtMoney(detail.party.openingDebt)}
                    </td>
                    <td className="py-2 px-2" />
                  </tr>

                  {detail.entries.length === 0 ? (
                    <tr>
                      <td colSpan={showItems ? 17 : 11} className="py-12 text-center text-slate-400">
                        该对账周期内无往来流水
                      </td>
                    </tr>
                  ) : (
                    detail.entries.map((entry) => {
                      const lines =
                        showItems && entry.items.length > 0
                          ? entry.items
                          : [{ productName: '', spec: '', unit: '', qty: 0, unitPrice: 0, amount: 0 }];
                      const span = lines.length;
                      const hasProd = showItems && entry.items.length > 0;

                      return lines.map((it, idx) => (
                        <tr key={`${entry.id}-${idx}`} className="hover:bg-slate-50/60">
                          {idx === 0 && (
                            <>
                              <td rowSpan={span} className="py-2 px-2 text-center border-r border-slate-200 align-middle text-slate-500">
                                {entry.seq}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle whitespace-nowrap">
                                {entry.bizDate}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle font-mono text-brand-600 whitespace-nowrap">
                                {entry.docNo}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle whitespace-nowrap">
                                {entry.docType}
                              </td>
                            </>
                          )}

                          {showItems && (
                            <>
                              <td className="py-1.5 px-2 border-r border-slate-200">{hasProd ? it.productName : ''}</td>
                              <td className="py-1.5 px-2 border-r border-slate-200 text-slate-500">{hasProd ? it.spec : ''}</td>
                              <td className="py-1.5 px-2 border-r border-slate-200 text-center">{hasProd ? it.unit : ''}</td>
                              <td className="py-1.5 px-2 border-r border-slate-200 text-right font-mono">{hasProd ? it.qty : ''}</td>
                              <td className="py-1.5 px-2 border-r border-slate-200 text-right font-mono">
                                {hasProd ? fmtMaskedMoney(it.unitPrice) : ''}
                              </td>
                              <td className="py-1.5 px-2 border-r border-slate-200 text-right font-mono">
                                {hasProd ? fmtMaskedMoney(it.amount) : ''}
                              </td>
                            </>
                          )}

                          {idx === 0 && (
                            <>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle text-right font-mono">
                                {fmtMoney(entry.freightAmount)}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle text-right font-mono">
                                {fmtMoney(entry.discountAmount)}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle text-right font-mono">
                                {fmtMoney(entry.receivableAmount)}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle text-right font-mono text-emerald-700">
                                {fmtMoney(entry.receivedAmount)}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle text-right font-mono">
                                {fmtMoney(entry.debtDelta)}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 border-r border-slate-200 align-middle text-right font-mono font-semibold">
                                {fmtMoney(entry.cumulativeDebt)}
                              </td>
                              <td rowSpan={span} className="py-2 px-2 align-middle text-slate-500">
                                {entry.remark}
                              </td>
                            </>
                          )}
                        </tr>
                      ));
                    })
                  )}
                </tbody>
                <tfoot className="bg-slate-50 border-t border-slate-300 font-bold text-slate-900">
                  <tr>
                    <td colSpan={4} className="py-2.5 px-2 border-r border-slate-200">合计</td>
                    {showItems && (
                      <>
                        <td colSpan={3} className="py-2.5 px-2 border-r border-slate-200" />
                        <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono">{detail.totals.qty}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200" />
                        <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono">
                          {fmtMoney(detail.totals.goodsAmount)}
                        </td>
                      </>
                    )}
                    <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono">
                      {fmtMoney(detail.totals.freightAmount)}
                    </td>
                    <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono">
                      {fmtMoney(detail.totals.discountAmount)}
                    </td>
                    <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono">
                      {fmtMoney(detail.totals.receivableAmount)}
                    </td>
                    <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono text-emerald-700">
                      {fmtMoney(detail.totals.receivedAmount)}
                    </td>
                    <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono">
                      {fmtMoney(detail.totals.debtDelta)}
                    </td>
                    <td className="py-2.5 px-2 border-r border-slate-200 text-right font-mono text-rose-600">
                      {fmtMoney(detail.party.cumulativeDebt)}
                    </td>
                    <td className="py-2.5 px-2" />
                  </tr>
                </tfoot>
              </table>
            </div>

            <div className="mt-3 flex items-center justify-between text-xs text-slate-700">
              <div className="font-semibold">
                累计总欠款：¥{fmtMoney(detail.party.cumulativeDebt)}
                {settings?.shopName ? `（${settings.shopName}）` : ''}
              </div>
              <div>{partyLabel}签字：______________________</div>
            </div>
          </div>
        ) : (
          /* 欠款单据 Tab */
          <div className="border border-slate-200 rounded-sm overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="py-2 px-3 w-12 text-center">序号</th>
                  <th className="py-2 px-3">单据日期</th>
                  <th className="py-2 px-3">单据编号</th>
                  <th className="py-2 px-3 text-right">{isCustomer ? '应收金额' : '应付金额'}</th>
                  <th className="py-2 px-3 text-right">{isCustomer ? '已收金额' : '已付金额'}</th>
                  {canSeeUnpaidAmount && <th className="py-2 px-3 text-right">{isCustomer ? '未收欠款' : '未付欠款'}</th>}
                  <th className="py-2 px-3">备注</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {detail.unpaidOrders.length === 0 ? (
                  <tr>
                    <td colSpan={canSeeUnpaidAmount ? 7 : 6} className="py-12 text-center text-slate-400">当前无未结清欠款单据</td>
                  </tr>
                ) : (
                  detail.unpaidOrders.map((u, i) => (
                    <tr key={u.id} className="hover:bg-slate-50">
                      <td className="py-2 px-3 text-center text-slate-500">{i + 1}</td>
                      <td className="py-2 px-3">{u.orderDate}</td>
                      <td className="py-2 px-3 font-mono text-brand-600">{u.orderNo}</td>
                      <td className="py-2 px-3 text-right font-mono">{fmtMoney(u.receivableAmount)}</td>
                      <td className="py-2 px-3 text-right font-mono text-emerald-600">{fmtMoney(u.receivedAmount)}</td>
                      {canSeeUnpaidAmount && <td className="py-2 px-3 text-right font-mono font-semibold text-rose-600">{u.unpaidAmount === undefined || u.unpaidAmount === null ? '***' : fmtMoney(u.unpaidAmount)}</td>}
                      <td className="py-2 px-3 text-slate-500">{u.remark}</td>
                    </tr>
                  ))
                )}
              </tbody>
              <tfoot className="bg-slate-50 border-t border-slate-200 font-bold">
                <tr>
                  <td colSpan={3} className="py-2 px-3">合计（{detail.unpaidOrders.length} 笔）</td>
                  <td className="py-2 px-3 text-right font-mono">
                    {fmtMoney(sumMoney(detail.unpaidOrders.map((u) => u.receivableAmount)))}
                  </td>
                  <td className="py-2 px-3 text-right font-mono text-emerald-600">
                    {fmtMoney(sumMoney(detail.unpaidOrders.map((u) => u.receivedAmount)))}
                  </td>
                  {canSeeUnpaidAmount && <td className="py-2 px-3 text-right font-mono text-rose-600">
                    {/* v2.1.93：任一行未付金额被脱敏（undefined/null）时合计不能算成 ¥0.00，整格显示 *** */}
                    {detail.unpaidOrders.some((u) => u.unpaidAmount === undefined || u.unpaidAmount === null)
                      ? '***'
                      : fmtMoney(sumMoney(detail.unpaidOrders.map((u) => u.unpaidAmount ?? 0)))}
                  </td>}
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* 分享账单弹窗（复制图片 / 导出图片 / 导出矢量 PDF） */}
      {shareOpen && detail && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm text-slate-800">分享{docTitle}（{detail.party.name}）</h3>
              <button type="button" onClick={() => setShareOpen(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            {shareTip && (
              <div className="px-3 py-2 rounded-sm bg-emerald-50 border border-emerald-200 text-emerald-700">
                {shareTip}
              </div>
            )}
            <div className="grid grid-cols-1 gap-2.5">
              <button
                type="button"
                disabled={busy !== null}
                onClick={handleCopyShareImage}
                className="w-full py-2.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 font-medium flex items-center justify-center gap-2"
              >
                <Copy className="w-4 h-4" /> {busy === 'copy' ? '正在生成图片...' : '复制图片（直接 Ctrl+V 发微信）'}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={handleSaveShareImage}
                className="w-full py-2.5 rounded-lg border border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100 font-medium flex items-center justify-center gap-2"
              >
                <ImageDown className="w-4 h-4" /> {busy === 'save' ? '正在导出...' : '导出高清 PNG 图片'}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={handleExportPdf}
                className="w-full py-2.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100 font-medium flex items-center justify-center gap-2"
              >
                <FileDown className="w-4 h-4" /> {busy === 'pdf' ? '正在生成 PDF...' : '导出矢量 PDF 文件'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
