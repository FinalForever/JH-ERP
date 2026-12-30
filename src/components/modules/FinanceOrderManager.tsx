'use client';

import { appAlert, appConfirm } from '@/lib/app-dialog';
import { sumMoney } from '@/lib/money';
import { fetchJson } from '@/lib/client-fetch';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { AdvancedSearchInput } from '@/components/AdvancedSearchInput';
import { uploadFilesToServer } from '@/lib/upload-client';
import { openApiDownload } from '@/lib/mobile-bridge';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';
import {
  Plus,
  Search,
  Download,
  ArrowLeft,
  Pencil,
  Ban,
  Share2,
  Printer,
  Trash2,
  Upload,
  X,
  ArrowUpDown,
  Check,
} from 'lucide-react';
import { CurrentUser, SystemSettings, fmtMoney } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';
import { formatBusinessDate, currentBusinessMonth } from '@/lib/business-date';
import { ConflictCompareBanner, ConflictResolutionModal } from '@/components/ConflictResolutionModal';
import { PaginationBar } from '@/components/PaginationBar';
import { FinanceOrderDetail, FinanceOrderPrintModal } from '@/components/modules/FinanceOrderPrintModal';

interface AccountItem {
  id: string;
  name: string;
  type: string;
  /** 无 sensitive.accountBalance 时接口剥离 balance（undefined） */
  balance?: number;
  isDefault?: boolean;
}

interface PartyItem {
  id: string;
  name: string;
  phone?: string | null;
  debtBalance?: number;
  payableBalance?: number;
}

interface UnpaidDocItem {
  id: string;
  orderNo: string;
  orderDate: string;
  salespersonName: string;
  totalAmount: number;
  paidAmount: number;
  unpaidAmount: number;
  remark: string;
}

interface SelectedAlloc extends UnpaidDocItem {
  allocateAmount: string;
  /** 无 sensitive.unpaidAmount 时接口剥离 unpaidAmount：标记缺失，余额推算展示 *** 而非假 0 */
  unpaidAmountMissing?: boolean;
}

interface Props {
  kind: 'RECEIPT' | 'PAYMENT';
  accounts: AccountItem[];
  currentUser: CurrentUser;
  settings: SystemSettings | null;
  initialView?: 'list' | 'create';
  onAccountsChanged?: () => void;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
}

// v2.1.93：默认日期与快捷区间统一按 Asia/Shanghai 业务日期（formatBusinessDate / currentBusinessMonth），
// 不用浏览器本地时区——海外/异地设备在北京时间凌晨会差一天。
function getTodayStr() {
  return formatBusinessDate(new Date());
}

function getDateRange(preset: string): { from: string; to: string } {
  const today = getTodayStr();
  const [year, month, day] = today.split('-').map(Number);
  const shiftDays = (days: number) => formatBusinessDate(new Date(Date.UTC(year, month - 1, day + days)));
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'week') {
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
    return { from: shiftDays(-(weekday - 1)), to: today };
  }
  if (preset === 'month') {
    return { from: currentBusinessMonth().from, to: today };
  }
  if (preset === 'last30') {
    return { from: shiftDays(-29), to: today };
  }
  return { from: '', to: '' };
}

export function FinanceOrderManager({
  kind,
  accounts,
  currentUser,
  settings,
  initialView = 'list',
  onAccountsChanged,
  onUnsavedChangesChange,
}: Props) {
  const isReceipt = kind === 'RECEIPT';
  // v2.2.12：收付款单据列表 / 详情接口都按 `finance.view` 拦；无该权限时只保留新增入口
  const canViewFinance = hasUserPermission(currentUser, 'finance.view');
  const canExportFinance = currentUser.role === 'ADMIN' || currentUser.permissions?.['finance.export'] === true;
  // v2.1.91：收款单按 finance.collect、付款单按 finance.pay 控制「新增 / 修改 / 作废」
  const canMutate = currentUser.role === 'ADMIN' || currentUser.permissions?.[kind === 'RECEIPT' ? 'finance.collect' : 'finance.pay'] === true;
  // v2.1.91：按单核销要读「应收/已收/待核销」，与 GET /api/finance/unpaid-orders 的权限口径对齐
  const canPickUnpaidDocs = currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.unpaidAmount'] === true;
  // v2.1.91：未结金额按 sensitive.unpaidAmount、往来欠款按 sensitive.customerDebt/supplierDebt 展示（无权限/字段缺失不显示假 0.00）
  const canViewUnpaidAmount = hasUserPermission(currentUser, 'sensitive.unpaidAmount');
  const canViewPartyDebt = hasUserPermission(currentUser, isReceipt ? 'sensitive.customerDebt' : 'sensitive.supplierDebt');
  const canViewPartyArchive = hasUserPermission(currentUser, isReceipt ? 'customers.view' : 'suppliers.view');
  const docLabel = isReceipt ? '收款单' : '付款单';
  const partyLabel = isReceipt ? '客户' : '供应商';
  const amountLabel = isReceipt ? '收款金额' : '付款金额';
  const unpaidLabel = isReceipt ? '未收金额' : '未付金额';
  const paidLabel = isReceipt ? '已收金额' : '已付金额';
  const totalDocLabel = isReceipt ? '应收金额' : '应付金额';
  const thisPayLabel = isReceipt ? '本次收款金额' : '本次付款金额';

  // 视图模式：list | detail | form
  // v2.1.93：没有 finance.collect / finance.pay 的员工，从「收款 + / 付款 +」进来会直接落在空白表单上。
  // 只有真正能新建的人（canMutate）才初始化为 form，其余一律先进列表。
  const [mode, setMode] = useState<'list' | 'detail' | 'form'>(initialView === 'create' && canMutate ? 'form' : 'list');
  const [voidingId, setVoidingId] = useState<string | null>(null);
  /** v2.1.95：作废的同步防重入闩（锁必须在 appConfirm 之前拿）与列表请求序号（丢过期响应） */
  // v2.2.08：PersistentTabPanes 下后台标签页用 hidden 保留挂载，全局快捷键必须只看当前可见实例
  const containerRef = useRef<HTMLDivElement>(null);
  const voidingRef = useRef(false);
  /** v2.1.97：附件上传与详情行内备注的同步闩。两处旧代码只判 `uploading` / `savingDetailRemark` state，
   *  同一 tick 内双击/回车连发都能进去：附件会被上传两遍并各写一次 PATCH（第二遍基于同一个旧数组，
   *  前一次上传的文件被覆盖丢失），备注则白写一次。 */
  const uploadBusyRef = useRef(false);
  const detailRemarkBusyRef = useRef(false);
  const listSeq = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  // v2.1.96：打开详情/编辑共用一组序号与中止控制器。旧代码两处都是裸 `fetch`，在单据列表里
  // 先点 A 再马上点 B，A 的慢响应后回来会把面板写成 A——编辑 B 时改的其实是 A 的数据。
  const detailSeq = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  // v2.1.96：待核销单据弹窗与往来单位列表也各自需要序号守卫（旧代码后到先写的竞态同上）
  const unpaidSeq = useRef(0);
  const unpaidAbortRef = useRef<AbortController | null>(null);
  const partiesSeq = useRef(0);
  const partiesAbortRef = useRef<AbortController | null>(null);
  const [savingDetailRemark, setSavingDetailRemark] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBaseUpdatedAt, setEditingBaseUpdatedAt] = useState<string>('');
  const [conflictState, setConflictState] = useState<{
    open: boolean;
    message: string;
    latestUpdatedAt: string;
    latestOrder: FinanceOrderDetail | null;
    pendingPrint: boolean;
  } | null>(null);
  const [comparePhase, setComparePhase] = useState<'viewing_latest' | 'restored_mine' | null>(null);
  const [myFinSnapshot, setMyFinSnapshot] = useState<{
    selectedParty: PartyItem | null;
    partySearch: string;
    salespersonName: string;
    bizDate: string;
    discountAmount: string;
    remark: string;
    attachments: string[];
    splits: Array<{ accountId: string; amount: string }>;
    selectedAllocs: SelectedAlloc[];
  } | null>(null);
  const [latestFinCache, setLatestFinCache] = useState<FinanceOrderDetail | null>(null);
  const [detailOrder, setDetailOrder] = useState<FinanceOrderDetail | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const detailOrderIdRef = useRef<string | null>(null);
  detailOrderIdRef.current = detailOrder?.id ?? null;
  const [printModal, setPrintModal] = useState<{ order: FinanceOrderDetail; mode: 'print' | 'share' | 'pdf' } | null>(null);

  // 列表状态
  const [items, setItems] = useState<FinanceOrderDetail[]>([]);
  const [loading, setLoading] = useState(false);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [summary, setSummary] = useState({ totalAmount: 0, totalDiscount: 0, totalPrepay: 0 });
  const [datePreset, setDatePreset] = useState<'all' | 'today' | 'week' | 'month' | 'last30' | 'custom'>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [hideVoided, setHideVoided] = useState(true);
  const [q, setQ] = useState('');
  const [sortBy, setSortBy] = useState<'bizDate' | 'flowNo' | 'amount'>('bizDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [submittedFilters, setSubmittedFilters] = useState({
    dateFrom: '',
    dateTo: '',
    hideVoided: true,
    q: '',
    sortBy: 'bizDate' as 'bizDate' | 'flowNo' | 'amount',
    sortDir: 'desc' as 'asc' | 'desc',
  });

  // 表单状态（对标 47.png - 50.png）
  const [parties, setParties] = useState<PartyItem[]>([]);
  const [partySearch, setPartySearch] = useState('');
  const [partyDropdownOpen, setPartyDropdownOpen] = useState(false);
  const [selectedParty, setSelectedParty] = useState<PartyItem | null>(null);
  const [salespersonName, setSalespersonName] = useState(currentUser.name);
  const [bizDate, setBizDate] = useState(getTodayStr());
  const initialCreateBizDate = useRef(getTodayStr());
  const initialCreateAccountId = useRef(accounts[0]?.id || '');
  const [selectedAllocs, setSelectedAllocs] = useState<SelectedAlloc[]>([]);
  const [discountAmount, setDiscountAmount] = useState('0.00');
  const [splits, setSplits] = useState<Array<{ accountId: string; amount: string }>>([
    { accountId: accounts[0]?.id || '', amount: '0.00' },
  ]);
  const [remark, setRemark] = useState('');
  const [attachments, setAttachments] = useState<string[]>([]);
  const [continueAfterSave, setContinueAfterSave] = useState(false);
  const [saving, setSaving] = useState(false);
  // v2.1.93：同步防重锁——Alt+S / Alt+D 不看按钮的 disabled，保存请求返回前再按会重复建单
  const savingRef = useRef(false);
  const onAccountsChangedRef = useRef(onAccountsChanged);
  onAccountsChangedRef.current = onAccountsChanged;
  const openCreateFormRef = useRef<() => void>(() => {});
  const [formError, setFormError] = useState('');
  const [uploading, setUploading] = useState(false);

  // 详情页行内修改备注
  const [editingDetailRemark, setEditingDetailRemark] = useState(false);
  const [detailRemarkDraft, setDetailRemarkDraft] = useState('');

  // 「选择欠款单据」弹窗状态（对标 49.png）
  const [pickerOpen, setPickerOpen] = useState(false);
  const [unpaidDocs, setUnpaidDocs] = useState<UnpaidDocItem[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerOrderNo, setPickerOrderNo] = useState('');
  const [pickerDateFrom, setPickerDateFrom] = useState('');
  const [pickerDateTo, setPickerDateTo] = useState('');
  const [pickerRemark, setPickerRemark] = useState('');
  const [pickerChecked, setPickerChecked] = useState<Set<string>>(new Set());

  const fileInputRef = useRef<HTMLInputElement>(null);

  const hasUnsavedCreateContent = mode === 'form' && !editingId && (
    Boolean(selectedParty) || Boolean(partySearch.trim()) || selectedAllocs.length > 0 ||
    Number(discountAmount) !== 0 || splits.length > 1 ||
    splits.some((split) => Number(split.amount) !== 0) ||
    Boolean(splits[0]?.accountId && initialCreateAccountId.current && splits[0].accountId !== initialCreateAccountId.current) ||
    Boolean(salespersonName.trim() && salespersonName !== currentUser.name) ||
    Boolean(bizDate && initialCreateBizDate.current && bizDate !== initialCreateBizDate.current) ||
    Boolean(remark.trim()) || attachments.length > 0
  );

  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedCreateContent);
  }, [hasUnsavedCreateContent, onUnsavedChangesChange]);

  // v2.1.98：卸载时作废单据详情/编辑在途请求
  // v2.1.99：列表、待核销单据、往来单位三路在途请求也一并作废（切模块后回来的响应不再写回已卸载组件）
  useEffect(() => () => {
    detailSeq.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    listSeq.current += 1;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    unpaidSeq.current += 1;
    unpaidAbortRef.current?.abort();
    unpaidAbortRef.current = null;
    partiesSeq.current += 1;
    partiesAbortRef.current?.abort();
    partiesAbortRef.current = null;
  }, []);

  const prevKindRef = useRef(kind);

  // 同步默认账户
  useEffect(() => {
    if (accounts.length > 0 && splits.length === 1 && !splits[0].accountId) {
      initialCreateAccountId.current = accounts[0].id;
      setSplits([{ accountId: accounts[0].id, amount: splits[0].amount }]);
    }
  }, [accounts, splits]);

  // 加载列表
  const loadList = useCallback(async () => {
    // v2.2.12：无 finance.view 时列表接口必 403，不发这次请求
    if (!canViewFinance) return;
    // v2.1.95：改页/改筛选/改排序时，先发的慢响应后回来会把新条件的列表与汇总覆盖成旧条件的
    const seq = ++listSeq.current;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    try {
      const sp = new URLSearchParams({
        kind,
        page: String(page),
        pageSize: String(pageSize),
        hideVoided: String(submittedFilters.hideVoided),
        sortBy: submittedFilters.sortBy,
        sortDir: submittedFilters.sortDir,
      });
      if (submittedFilters.dateFrom) sp.set('dateFrom', submittedFilters.dateFrom);
      if (submittedFilters.dateTo) sp.set('dateTo', submittedFilters.dateTo);
      if (submittedFilters.q) sp.set('q', submittedFilters.q);

      const res = await fetchJson<{ items?: FinanceOrderDetail[]; total?: number; totalPages?: number; summary?: { totalAmount: number; totalDiscount: number; totalPrepay: number } }>(`/api/finance/orders?${sp}`, { signal: controller.signal }, '加载收付款单据失败');
      if (seq !== listSeq.current) return;
      if (!res.ok) {
        appAlert(res.error);
        return;
      }
      const d = res.data;
      setItems(d.items || []);
      setTotal(d.total || 0);
      setTotalPages(d.totalPages || 1);
      setSummary(d.summary || { totalAmount: 0, totalDiscount: 0, totalPrepay: 0 });
    } finally {
      if (seq === listSeq.current) setLoading(false);
    }
  }, [kind, page, pageSize, submittedFilters, canViewFinance]);

  useEffect(() => {
    if (prevKindRef.current !== kind) return;
    if (mode === 'list') {
      loadList();
    }
  }, [kind, mode, loadList]);

  // v2.2.59：置于拉取 effect 之后，切换收款单 / 付款单类型时先跳过旧筛选拉取，再完整复位状态触发一次干净请求
  useEffect(() => {
    if (prevKindRef.current === kind) return;
    prevKindRef.current = kind;
    setPage(1);
    setDatePreset('all');
    setDateFrom('');
    setDateTo('');
    setQ('');
    setHideVoided(true);
    setSortBy('bizDate');
    setSortDir('desc');
    setSubmittedFilters({
      dateFrom: '',
      dateTo: '',
      hideVoided: true,
      q: '',
      sortBy: 'bizDate',
      sortDir: 'desc',
    });
  }, [kind]);

  // 加载客户/供应商列表
  const loadParties = useCallback(async (search = '') => {
    if (!canViewPartyArchive) {
      setParties([]);
      return;
    }
    const endpoint = isReceipt
      ? `/api/customers?pageSize=100&includeDisabled=1&q=${encodeURIComponent(search)}`
      : `/api/suppliers?pageSize=100&q=${encodeURIComponent(search)}`;
    const seq = ++partiesSeq.current;
    partiesAbortRef.current?.abort();
    const controller = new AbortController();
    partiesAbortRef.current = controller;
    const res = await fetchJson<{ items?: PartyItem[] }>(endpoint, { signal: controller.signal }, isReceipt ? '加载客户列表失败' : '加载供应商列表失败');
    if (seq !== partiesSeq.current) return;
    if (!res.ok) {
      appAlert(res.error);
      return;
    }
    setParties(res.data.items || []);
  }, [isReceipt, canViewPartyArchive]);

  useEffect(() => {
    if (mode === 'form') {
      loadParties('');
    }
  }, [mode, loadParties]);

  // 切换日期预设
  function handleDatePreset(preset: typeof datePreset) {
    setDatePreset(preset);
    if (preset === 'all') {
      setDateFrom('');
      setDateTo('');
    } else if (preset !== 'custom') {
      const r = getDateRange(preset);
      setDateFrom(r.from);
      setDateTo(r.to);
    }
  }

  /**
   * v2.1.91：`loadList` 依赖的是 `submittedFilters`，所以表头排序必须同步进去并回到第 1 页，
   * 否则点表头只改了展示态图标，列表顺序一条都不动。
   */
  function toggleSort(col: 'bizDate' | 'flowNo' | 'amount') {
    const nextSortDir = sortBy === col ? (sortDir === 'desc' ? 'asc' : 'desc') : 'desc';
    setSortBy(col);
    setSortDir(nextSortDir);
    setSubmittedFilters((prev) => ({ ...prev, sortBy: col, sortDir: nextSortDir }));
    setPage(1);
  }

  /** v2.1.98：离开详情/表单时统一作废在途详情请求（返回列表、重新开单、卸载） */
  function invalidateDetail() {
    detailSeq.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
  }

  // 重置表单进入新增
  openCreateFormRef.current = openCreateForm;
  function openCreateForm() {
    invalidateDetail();
    setEditingId(null);
    setEditingBaseUpdatedAt('');
    setConflictState(null);
    setComparePhase(null);
    setSelectedParty(null);
    setPartySearch('');
    setSalespersonName(currentUser.name);
    const today = getTodayStr();
    initialCreateBizDate.current = today;
    initialCreateAccountId.current = accounts[0]?.id || '';
    setBizDate(today);
    setSelectedAllocs([]);
    setDiscountAmount('0.00');
    setSplits([{ accountId: accounts[0]?.id || '', amount: '0.00' }]);
    setRemark('');
    setAttachments([]);
    setFormError('');
    setMode('form');
  }

  // 打开详情
  async function openDetail(id: string) {
    // v2.2.12：无 finance.view 时详情接口必 403
    if (!canViewFinance) return;
    const seq = ++detailSeq.current;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    try {
      const res = await fetch(`/api/finance/orders/${id}`, { signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (seq !== detailSeq.current) return;
      if (!res.ok || !d.order) {
        appAlert(d.error || '加载单据详情失败，请重试');
        return;
      }
      setDetailOrder(d.order);
      setDetailRemarkDraft(d.order.remark || '');
      setEditingDetailRemark(false);
      setMode('detail');
    } catch (err) {
      if (seq !== detailSeq.current || (err instanceof Error && err.name === 'AbortError')) return;
      appAlert('加载单据详情失败，请检查服务器连接');
    }
  }

  // 打开编辑（无 finance.view 时复用新建返回/详情里的内存单据，避免回查 GET /api/finance/orders/[id] 触发 403）
  async function openEditForm(id: string, preloaded?: FinanceOrderDetail) {
    let ord: FinanceOrderDetail;
    const seq = ++detailSeq.current;
    detailAbortRef.current?.abort();
    if (preloaded && !canViewFinance) {
      ord = preloaded;
    } else {
      const controller = new AbortController();
      detailAbortRef.current = controller;
      try {
        const res = await fetch(`/api/finance/orders/${id}`, { signal: controller.signal });
        const d = await res.json().catch(() => ({}));
        if (seq !== detailSeq.current) return;
        if (!res.ok || !d.order) {
          appAlert(d.error || '加载单据详情失败，请重试');
          return;
        }
        ord = d.order;
      } catch (err) {
        if (seq !== detailSeq.current || (err instanceof Error && err.name === 'AbortError')) return;
        appAlert('加载单据详情失败，请检查服务器连接');
        return;
      }
      if (seq !== detailSeq.current) return;
    }
    if (ord.status === 'VOIDED') {
      appAlert('已作废单据不可修改');
      return;
    }

    setEditingId(ord.id);
    setEditingBaseUpdatedAt(ord.updatedAt || '');
    setConflictState(null);
    setComparePhase(null);
    const party = isReceipt ? ord.customer : ord.supplier;
    setSelectedParty(
      party
        ? {
            id: party.id,
            name: party.name,
            phone: party.phone,
            debtBalance: isReceipt ? ord.customer?.debtBalance : undefined,
            payableBalance: !isReceipt ? ord.supplier?.payableBalance : undefined,
          }
        : null
    );
    setPartySearch(party?.name || '');
    setSalespersonName(ord.salespersonName || currentUser.name);
    setBizDate(formatBusinessDate(ord.bizDate));
    setDiscountAmount(Number(ord.discountAmount || 0).toFixed(2));
    setRemark(ord.remark || '');
    setAttachments(ord.attachments || []);

    const loadedSplits =
      Array.isArray(ord.accountSplits) && ord.accountSplits.length > 0
        ? ord.accountSplits.map((s) => ({ accountId: s.accountId, amount: Number(s.amount || 0).toFixed(2) }))
        : [{ accountId: ord.account.id, amount: Number(ord.amount || 0).toFixed(2) }];
    setSplits(loadedSplits);

    const loadedAllocs: SelectedAlloc[] = (ord.allocations || []).map((a) => {
      const doc = isReceipt ? a.salesOrder : a.purchaseOrder;
      const totalAmt = isReceipt ? Number(a.salesOrder?.receivableAmount ?? 0) : Number(a.purchaseOrder?.payableAmount ?? 0);
      const paidAfter = isReceipt ? Number(a.salesOrder?.receivedAmount ?? 0) : Number(a.purchaseOrder?.paidAmount ?? 0);
      const unpaidAmountMissing = doc?.unpaidAmount == null;
      const unpaidAfter = unpaidAmountMissing ? 0 : Number(doc?.unpaidAmount ?? 0);
      const allocAmt = Number(a.amount || 0);
      return {
        id: (isReceipt ? a.salesOrderId : a.purchaseOrderId) || a.id,
        orderNo: doc?.orderNo || '-',
        orderDate: doc?.orderDate || ord.bizDate,
        salespersonName: ord.salespersonName || '',
        totalAmount: totalAmt,
        paidAmount: Math.max(0, paidAfter - allocAmt),
        unpaidAmount: unpaidAfter + allocAmt,
        unpaidAmountMissing,
        remark: '',
        allocateAmount: allocAmt.toFixed(2),
      };
    });
    setSelectedAllocs(loadedAllocs);
    setFormError('');
    setMode('form');
  }

  // 加载欠款单据弹窗
  async function openUnpaidPicker() {
    if (!selectedParty) return;
    setPickerOpen(true);
    setPickerChecked(new Set(selectedAllocs.map((a) => a.id)));
    // v2.2.02：先清空上一个往来方的欠款单。旧代码在请求返回前弹窗里还挂着上一次打开的客户/供应商的单据，
    // 切换往来方后一眼看过去像是「这个客户欠这几单」，勾选确认就把核销金额挂到了别人的单上。
    setUnpaidDocs([]);
    await fetchUnpaidDocs(selectedParty.id, pickerOrderNo, pickerDateFrom, pickerDateTo, pickerRemark);
  }

  async function fetchUnpaidDocs(
    partyId: string,
    orderNo = '',
    df = '',
    dt = '',
    rmk = ''
  ) {
    const seq = ++unpaidSeq.current;
    unpaidAbortRef.current?.abort();
    const controller = new AbortController();
    unpaidAbortRef.current = controller;
    setPickerLoading(true);
    try {
      const sp = new URLSearchParams({ kind, partyId });
      if (orderNo.trim()) sp.set('orderNo', orderNo.trim());
      if (df) sp.set('dateFrom', df);
      if (dt) sp.set('dateTo', dt);
      if (rmk.trim()) sp.set('remark', rmk.trim());
      if (editingId) sp.set('excludeFlowId', editingId);

      const res = await fetchJson<{ items?: UnpaidDocItem[] }>(`/api/finance/unpaid-orders?${sp}`, { signal: controller.signal }, '加载待核销单据失败');
      if (seq !== unpaidSeq.current) return;
      if (!res.ok) {
        appAlert(res.error);
        return;
      }
      setUnpaidDocs(res.data.items || []);
    } finally {
      if (seq === unpaidSeq.current) setPickerLoading(false);
    }
  }

  /** v2.1.99：关闭待核销单据弹窗（右上角 ×、取消）统一走这里：作废序号 + 中止在途请求 + 复位加载态
   *  旧代码只 `setPickerOpen(false)`，慢响应回来后还在往已关闭的弹窗写列表、`pickerLoading` 永远停在 true。 */
  function closeUnpaidPicker() {
    unpaidSeq.current += 1;
    unpaidAbortRef.current?.abort();
    unpaidAbortRef.current = null;
    setPickerLoading(false);
    // v2.2.02：关闭时清空单据列表（与 openUnpaidPicker 的清空成对），不再把本往来方的欠款单留在 state 里
    setUnpaidDocs([]);
    setPickerOpen(false);
  }

  // 根据已选核销单据 + 优惠金额，自动同步收付款金额
  function syncPayAmountFromAllocs(nextAllocs: SelectedAlloc[], nextDiscountStr: string) {
    if (nextAllocs.length === 0) {
      setSplits((prev) =>
        prev.length === 0
          ? [{ accountId: accounts[0]?.id || '', amount: '0.00' }]
          : prev.map((sp) => ({ ...sp, amount: '0.00' }))
      );
      return;
    }
    const sumAlloc = sumMoney(nextAllocs.map((a) => a.allocateAmount || 0));
    const disc = Number(nextDiscountStr) || 0;
    const pay = Math.max(0, Number((sumAlloc - disc).toFixed(2)));
    setSplits((prev) => {
      if (prev.length === 0) return [{ accountId: accounts[0]?.id || '', amount: pay.toFixed(2) }];
      const otherSum = sumMoney(prev.slice(1).map((sp) => sp.amount || 0));
      if (otherSum <= pay) {
        const firstAmt = Number((pay - otherSum).toFixed(2));
        return [{ ...prev[0], amount: firstAmt.toFixed(2) }, ...prev.slice(1)];
      }
      let remaining = pay;
      return prev.map((sp) => {
        const cur = Math.max(0, Number(sp.amount) || 0);
        const keep = Math.min(cur, remaining);
        remaining = Number((remaining - keep).toFixed(2));
        return { ...sp, amount: keep.toFixed(2) };
      });
    });
  }

  function confirmPickerSelection() {
    const existingMap = new Map(selectedAllocs.map((a) => [a.id, a]));
    const next: SelectedAlloc[] = [];
    for (const doc of unpaidDocs) {
      if (pickerChecked.has(doc.id)) {
        const old = existingMap.get(doc.id);
        next.push({
          ...doc,
          allocateAmount: old ? old.allocateAmount : doc.unpaidAmount.toFixed(2),
        });
      }
    }
    // 保留之前已选但未在当前筛选页出现的项
    for (const old of selectedAllocs) {
      if (pickerChecked.has(old.id) && !next.some((n) => n.id === old.id)) {
        next.push(old);
      }
    }
    setSelectedAllocs(next);
    syncPayAmountFromAllocs(next, discountAmount);
    closeUnpaidPicker();
  }

  // 快捷优惠（抹零：抹去角分，或抹去核销合计与实付金额的差额）
  function handleQuickDiscount() {
    const sumAlloc = sumMoney(selectedAllocs.map((a) => a.allocateAmount || 0));
    if (sumAlloc > 0) {
      const floored = Math.floor(sumAlloc);
      const diff = Number((sumAlloc - floored).toFixed(2));
      const nextDisc = diff > 0 ? diff.toFixed(2) : (sumAlloc % 10).toFixed(2);
      setDiscountAmount(nextDisc);
      syncPayAmountFromAllocs(selectedAllocs, nextDisc);
    } else {
      const totalPay = sumMoney(splits.map((sp) => sp.amount || 0));
      const diff = Number((totalPay - Math.floor(totalPay)).toFixed(2));
      if (diff > 0) {
        setDiscountAmount(diff.toFixed(2));
        setSplits((prev) => {
          let toDeduct = diff;
          return prev.map((sp) => {
            if (toDeduct <= 0) return sp;
            const cur = Math.max(0, Number(sp.amount) || 0);
            const cut = Math.min(cur, toDeduct);
            toDeduct = Number((toDeduct - cut).toFixed(2));
            return { ...sp, amount: Number((cur - cut).toFixed(2)).toFixed(2) };
          });
        });
      }
    }
  }

  // 上传附件（支持点击、拖拽、Ctrl+V）
  async function uploadFiles(files: FileList | File[], target: 'form' | 'detail') {
    // v2.1.93：详情页附件写回是 PATCH 收付款单，只有 finance.collect / finance.pay 的用户才能改。
    // 旧代码只有渲染层控制入口，`uploadFiles('detail')` 本身不拦——只读用户（仅 finance.view）
    // 若通过拖拽/粘贴触发，文件会先落到上传目录、写回才 403，留下没人引用的孤儿文件。
    if (target === 'detail' && !canMutate) {
      await appAlert('没有修改该收付款单的权限，无法上传附件');
      return;
    }
    // v2.1.97：同步闩——`uploading` 是 state，拖两批文件、点两次「添加附件」或拖拽与粘贴同时触发时，
    // 两次都会看到 uploading=false 而并行上传，各自的 PATCH 又都用自己那份旧 attachments 数组，后写的那次把先写的文件丢掉。
    if (uploadBusyRef.current) return;
    uploadBusyRef.current = true;
    const current = target === 'form' ? attachments : detailOrder?.attachments || [];
    const remain = 5 - current.length;
    if (remain <= 0) {
      uploadBusyRef.current = false;
      appAlert('最多只能上传 5 个附件');
      return;
    }
    setUploading(true);
    try {
      const uploadedUrls: string[] = [];
      for (const file of Array.from(files).slice(0, remain)) {
        if (file.size > 10 * 1024 * 1024) {
          appAlert(`文件 ${file.name} 超过 10MB 限制`);
          continue;
        }
        const result = await uploadFilesToServer([file]);
        if (result.ok) uploadedUrls.push(...result.urls);
        else appAlert(`「${file.name}」上传失败：${result.error}`);
      }
      if (uploadedUrls.length > 0) {
        if (target === 'form') {
          setAttachments((prev) => [...prev, ...uploadedUrls].slice(0, 5));
        } else if (detailOrder) {
          const targetId = detailOrder.id;
          const nextAtt = [...(detailOrder.attachments || []), ...uploadedUrls].slice(0, 5);
          const res = await fetch(`/api/finance/orders/${targetId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ attachments: nextAtt }),
          });
          // v2.1.91：旧代码不看 res.ok，保存附件失败（无权限/已作废/超限）时界面什么都不说，
          // 缩略图也不出现，用户只能反复重传。
          const d = await res.json().catch(() => ({}));
          if (!res.ok) {
            await appAlert(d.error || '保存附件失败');
            return;
          }
          if (d.order && modeRef.current === 'detail' && detailOrderIdRef.current === targetId) {
            setDetailOrder(d.order);
          }
        }
      }
    } catch (err) {
      // v2.1.93：上传失败（网络中断、上传接口抛错）时旧代码没有任何提示，文件没上去用户也看不出来
      await appAlert(err instanceof Error && err.message ? `上传附件失败：${err.message}` : '上传附件失败，请检查服务器连接');
    } finally {
      uploadBusyRef.current = false;
      setUploading(false);
    }
  }

  function applyFinanceOrderToForm(ord: FinanceOrderDetail) {
    const party = isReceipt ? ord.customer : ord.supplier;
    setSelectedParty(
      party
        ? {
            id: party.id,
            name: party.name,
            phone: party.phone,
            debtBalance: isReceipt ? ord.customer?.debtBalance : undefined,
            payableBalance: !isReceipt ? ord.supplier?.payableBalance : undefined,
          }
        : null
    );
    setPartySearch(party?.name || '');
    setSalespersonName(ord.salespersonName || currentUser.name);
    setBizDate(formatBusinessDate(ord.bizDate));
    setDiscountAmount(Number(ord.discountAmount || 0).toFixed(2));
    setRemark(ord.remark || '');
    setAttachments(ord.attachments || []);
    const loadedSplits =
      Array.isArray(ord.accountSplits) && ord.accountSplits.length > 0
        ? ord.accountSplits.map((s) => ({ accountId: s.accountId, amount: Number(s.amount || 0).toFixed(2) }))
        : [{ accountId: ord.account.id, amount: Number(ord.amount || 0).toFixed(2) }];
    setSplits(loadedSplits);
    const loadedAllocs: SelectedAlloc[] = (ord.allocations || []).map((a) => {
      const doc = isReceipt ? a.salesOrder : a.purchaseOrder;
      const totalAmt = isReceipt ? Number(a.salesOrder?.receivableAmount ?? 0) : Number(a.purchaseOrder?.payableAmount ?? 0);
      const paidAfter = isReceipt ? Number(a.salesOrder?.receivedAmount ?? 0) : Number(a.purchaseOrder?.paidAmount ?? 0);
      const unpaidAmountMissing = doc?.unpaidAmount == null;
      const unpaidAfter = unpaidAmountMissing ? 0 : Number(doc?.unpaidAmount ?? 0);
      const allocAmt = Number(a.amount || 0);
      return {
        id: (isReceipt ? a.salesOrderId : a.purchaseOrderId) || a.id,
        orderNo: doc?.orderNo || '-',
        orderDate: doc?.orderDate || ord.bizDate,
        salespersonName: ord.salespersonName || '',
        totalAmount: totalAmt,
        paidAmount: Math.max(0, paidAfter - allocAmt),
        unpaidAmount: unpaidAfter + allocAmt,
        unpaidAmountMissing,
        remark: '',
        allocateAmount: allocAmt.toFixed(2),
      };
    });
    setSelectedAllocs(loadedAllocs);
  }

  function restoreMyFinanceSnapshot() {
    if (!myFinSnapshot) return;
    setSelectedParty(myFinSnapshot.selectedParty);
    setPartySearch(myFinSnapshot.partySearch);
    setSalespersonName(myFinSnapshot.salespersonName);
    setBizDate(myFinSnapshot.bizDate);
    setDiscountAmount(myFinSnapshot.discountAmount);
    setRemark(myFinSnapshot.remark);
    setAttachments([...myFinSnapshot.attachments]);
    setSplits(myFinSnapshot.splits.map((s) => ({ ...s })));
    setSelectedAllocs(myFinSnapshot.selectedAllocs.map((a) => ({ ...a })));
    setComparePhase('restored_mine');
  }

  // 保存单据
  const handleSave = useCallback(
    async (andPrint = false, forceOverwrite = false) => {
      // v2.1.93：同步防重入——Alt+S / Alt+D 直接调用 handleSave，绕过按钮的 disabled；
      // 第一次请求还没返回时再按一次会再发一次 POST（两张收付款单、两次核销）。
      if (savingRef.current) return;
      if (!selectedParty) {
        setFormError(`请先选择${partyLabel}`);
        return;
      }
      const validSplits = splits
        .filter((s) => s.accountId)
        .map((s) => ({ accountId: s.accountId, amount: Number(s.amount) || 0 }));
      const totalPay = sumMoney(validSplits.map((x) => x.amount));
      const disc = Number(discountAmount) || 0;
      if (totalPay + disc <= 0) {
        setFormError(`${amountLabel}与优惠金额不能同时为 0`);
        return;
      }

      savingRef.current = true;
      setSaving(true);
      setFormError('');
      try {
        const payload = {
          kind,
          customerId: isReceipt ? selectedParty.id : null,
          supplierId: !isReceipt ? selectedParty.id : null,
          bizDate,
          salespersonName,
          discountAmount: disc,
          prepayDeduct: 0,
          accountSplits: validSplits,
          allocations: selectedAllocs
            .filter((a) => Number(a.allocateAmount) > 0)
            .map((a) => ({ orderId: a.id, amount: Number(a.allocateAmount) })),
          remark,
          attachments,
          ...(editingId ? { expectedUpdatedAt: editingBaseUpdatedAt || undefined, forceOverwrite } : {}),
        };

        const url = editingId ? `/api/finance/orders/${editingId}` : '/api/finance/orders';
        const res = await fetch(url, {
          method: editingId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await res.json().catch(() => ({}));
        if (res.status === 409 && d.conflict) {
          setMyFinSnapshot({
            selectedParty,
            partySearch,
            salespersonName,
            bizDate,
            discountAmount,
            remark,
            attachments: [...attachments],
            splits: splits.map((s) => ({ ...s })),
            selectedAllocs: selectedAllocs.map((a) => ({ ...a })),
          });
          setLatestFinCache(d.latestOrder || null);
          setConflictState({
            open: true,
            message: d.error || '该单据已被其他设备修改',
            latestUpdatedAt: d.latestUpdatedAt || '',
            latestOrder: d.latestOrder || null,
            pendingPrint: andPrint,
          });
          return;
        }
        if (!res.ok) {
          setFormError(d.error || `保存失败（HTTP ${res.status}）`);
          return;
        }
        setConflictState(null);
        setComparePhase(null);

        onAccountsChangedRef.current?.();
        const savedOrder: FinanceOrderDetail | undefined = d.order;
        if (andPrint && savedOrder) {
          setPrintModal({ order: savedOrder, mode: 'print' });
        }

        if (continueAfterSave && !editingId) {
          openCreateFormRef.current();
        } else if (savedOrder) {
          setDetailOrder(savedOrder);
          setDetailRemarkDraft(savedOrder.remark || '');
          setMode('detail');
        } else {
          invalidateDetail();
          setMode('list');
        }
      } catch (err) {
        // v2.1.93：旧代码只有 finally，网络中断 / 响应不是 JSON 时异常被吞掉：表单停在原处、按钮恢复，
        // 用户以为没保存成功但其实请求可能已入库。这里必须弹提示。
        setFormError(err instanceof Error && err.message ? `保存失败：${err.message}` : '保存失败，请检查服务器连接');
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedParty, splits, discountAmount, kind, isReceipt, bizDate, salespersonName, selectedAllocs, remark, attachments, editingId, editingBaseUpdatedAt, partySearch, continueAfterSave]
  );

  // 快捷键 Alt+S 保存 / Alt+D 保存并打印
  useEffect(() => {
    if (mode !== 'form') return;
    function onKeyDown(e: KeyboardEvent) {
      if (!containerRef.current || containerRef.current.closest('[hidden]')) return;
      if (e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        handleSave(false);
      } else if (e.altKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        handleSave(true);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, handleSave]);

  // 作废单据
  async function handleVoid(id: string, flowNo: string) {
    if (voidingRef.current) return;
    // v2.1.95：锁必须在 appConfirm 之前拿。旧代码 `if (voidingId) return` 之后先 await 确认框，
    // 确认框还开着时再点一次作废会弹出第二个框，两个都确认就是两次作废（第二次回滚再回滚）。
    voidingRef.current = true;
    try {
      if (!(await appConfirm(`确认作废${docLabel} ${flowNo}？\n作废后将自动回滚结算账户余额、${partyLabel}欠款及关联单据的核销状态。`))) {
        return;
      }
      setVoidingId(id);
      try {
        const res = await fetch(`/api/finance/orders/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'VOID' }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '作废失败');
          return;
        }
        onAccountsChanged?.();
        if (modeRef.current === 'detail' && detailOrderIdRef.current === id) {
          if (canViewFinance) {
            await openDetail(id);
          } else {
            setDetailOrder((prev) => (prev?.id === id ? (d.order || { ...prev, status: 'VOIDED' }) : prev));
          }
        } else if (modeRef.current === 'list') {
          await loadList();
        }
      } catch {
        appAlert('作废失败，请检查服务器连接');
      } finally {
        setVoidingId(null);
      }
    } finally {
      voidingRef.current = false;
    }
  }

  // 详情页保存行内备注
  async function saveDetailRemark() {
    if (!detailOrder || !canMutate) return;
    // v2.1.97：`savingDetailRemark` 是 state——回车连发或双击「保存」会在同一 tick 里发两次 PATCH
    if (detailRemarkBusyRef.current) return;
    detailRemarkBusyRef.current = true;
    const targetId = detailOrder.id;
    setSavingDetailRemark(true);
    try {
      const res = await fetch(`/api/finance/orders/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remark: detailRemarkDraft }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.order) {
        appAlert(d.error || '保存备注失败');
        return;
      }
      if (modeRef.current === 'detail' && detailOrderIdRef.current === targetId) {
        setDetailOrder(d.order);
        setEditingDetailRemark(false);
      }
    } catch {
      appAlert('保存备注失败，请检查服务器连接');
    } finally {
      detailRemarkBusyRef.current = false;
      setSavingDetailRemark(false);
    }
  }

  // 导出 Excel
  function handleExportExcel() {
    const sp = new URLSearchParams({ kind, hideVoided: String(submittedFilters.hideVoided) });
    if (submittedFilters.dateFrom) sp.set('dateFrom', submittedFilters.dateFrom);
    if (submittedFilters.dateTo) sp.set('dateTo', submittedFilters.dateTo);
    if (submittedFilters.q) sp.set('q', submittedFilters.q);
    openApiDownload(`/api/finance/orders/export?${sp}`);
  }

  const filteredParties = useMemo(() => {
    const kw = partySearch.trim().toLowerCase();
    if (!kw) return parties.slice(0, 30);
    return parties.filter((p) => p.name.toLowerCase().includes(kw) || (p.phone || '').includes(kw)).slice(0, 30);
  }, [parties, partySearch]);

  const allocTotals = useMemo(() => ({
    totalAmount: sumMoney(selectedAllocs.map((a) => a.totalAmount)),
    paidAmount: sumMoney(selectedAllocs.map((a) => a.paidAmount)),
    unpaidAmount: sumMoney(selectedAllocs.map((a) => a.unpaidAmount)),
    allocateAmount: sumMoney(selectedAllocs.map((a) => a.allocateAmount)),
    unpaidAmountMissing: selectedAllocs.some((a) => a.unpaidAmountMissing),
  }), [selectedAllocs]);

  const partyDebtValue = selectedParty
    ? (isReceipt ? selectedParty.debtBalance : selectedParty.payableBalance)
    : undefined;

  // ==================== 视图 1：列表页（对标 44.png & 45.png） ====================
  if (mode === 'list') {
    return (
      <div className="flex flex-col h-full bg-white">
        {/* 筛选栏（v2.2.12：无 finance.view 时隐藏——查询必 403，筛选结果永远是空的） */}
        {canViewFinance && (
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-slate-600">单据日期</span>
            <select
              value={datePreset}
              onChange={(e) => handleDatePreset(e.target.value as typeof datePreset)}
              className="h-7 px-2 border border-slate-300 rounded-sm bg-white text-slate-700"
            >
              <option value="all">全部日期</option>
              <option value="today">今日</option>
              <option value="week">本周</option>
              <option value="month">本月</option>
              <option value="last30">近30天</option>
              <option value="custom">自定义</option>
            </select>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                const v = e.target.value;
                setDatePreset('custom');
                setDateFrom(v);
                if (v && dateTo && v > dateTo) setDateTo(v);
                setPage(1);
              }}
              onKeyDown={onEnterKeyDown(() => {
                setSubmittedFilters({ dateFrom, dateTo, hideVoided, q: q.trim(), sortBy, sortDir });
                setPage(1);
              })}
              className="h-7 px-2 border border-slate-300 rounded-sm bg-white text-slate-700"
            />
            <span className="text-slate-400">至</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                const v = e.target.value;
                setDatePreset('custom');
                setDateTo(v);
                if (v && dateFrom && v < dateFrom) setDateFrom(v);
                setPage(1);
              }}
              onKeyDown={onEnterKeyDown(() => {
                setSubmittedFilters({ dateFrom, dateTo, hideVoided, q: q.trim(), sortBy, sortDir });
                setPage(1);
              })}
              className="h-7 px-2 border border-slate-300 rounded-sm bg-white text-slate-700"
            />
            <label className="flex items-center gap-1.5 ml-2 text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={hideVoided}
                onChange={(e) => setHideVoided(e.target.checked)}
                className="accent-brand-500"
              />
              隐藏作废单据
            </label>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="flex items-center border border-slate-300 rounded-sm overflow-hidden">
              <div className="relative">
                <input
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={onEnterKeyDown(() => {
                    setSubmittedFilters({ dateFrom, dateTo, hideVoided, q: q.trim(), sortBy, sortDir });
                    setPage(1);
                  })}
                  placeholder={`${partyLabel}/单据编号/备注`}
                  className="h-7 pl-2.5 pr-7 w-48 outline-hidden text-xs"
                />
                <SearchClearButton
                  visible={Boolean(q)}
                  onClear={() => {
                    setQ('');
                    setSubmittedFilters({ dateFrom, dateTo, hideVoided, q: '', sortBy, sortDir });
                    setPage(1);
                  }}
                />
              </div>
              <button
                type="button"
                onClick={() => {
                  setSubmittedFilters({ dateFrom, dateTo, hideVoided, q: q.trim(), sortBy, sortDir });
                  setPage(1);
                }}
                className="h-7 px-2.5 bg-brand-500 hover:bg-brand-600 text-white"
              >
                <Search className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
        )}

        {/* 操作按钮栏 */}
        <div className="px-4 py-2 border-b border-slate-200 flex items-center justify-between text-xs">
          {canMutate && <button
            type="button"
            onClick={openCreateForm}
            className="flex items-center gap-1 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" /> 新增{docLabel}
          </button>}

          {canExportFinance && <button
            type="button"
            onClick={handleExportExcel}
            className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:bg-slate-50 text-slate-700"
          >
            <Download className="w-3.5 h-3.5" /> 导出 (.xlsx)
          </button>}
        </div>

        {/* 表格 */}
        <div className="flex-1 overflow-auto">
          <table className="erp-list-table w-full text-left border-collapse text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200 sticky top-0 z-10">
              <tr>
                <th className="py-2 px-3 w-12 text-center">#</th>
                <th className="py-2 px-2 cursor-pointer hover:text-brand-600 select-none" onClick={() => toggleSort('bizDate')}>
                  <span className="inline-flex items-center gap-1">业务日期 <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-2 px-2 cursor-pointer hover:text-brand-600 select-none" onClick={() => toggleSort('flowNo')}>
                  <span className="inline-flex items-center gap-1">单据编号 <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-2 px-2">关联单据</th>
                <th className="py-2 px-2">类型</th>
                <th className="py-2 px-2">{partyLabel}</th>
                <th className="py-2 px-2 text-right cursor-pointer hover:text-brand-600 select-none" onClick={() => toggleSort('amount')}>
                  <span className="inline-flex items-center gap-1">{amountLabel} <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-2 px-2">结算账户</th>
                <th className="py-2 px-2 text-right">优惠金额</th>
                <th className="py-2 px-2 text-right">预存款抵扣</th>
                <th className="py-2 px-2">备注</th>
                <th className="py-2 px-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={12} className="py-12 text-center text-slate-400">加载中...</td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={12} className="py-16 text-center text-slate-400">{canViewFinance ? `暂无${docLabel}数据` : canMutate ? `当前账号无查看${docLabel}权限，可通过上方按钮新增${docLabel}` : `当前账号无查看${docLabel}权限`}</td>
                </tr>
              ) : (
                items.map((item, idx) => {
                  const isVoided = item.status === 'VOIDED';
                  const refNos = item.allocations
                    .map((a) => (isReceipt ? a.salesOrder?.orderNo : a.purchaseOrder?.orderNo))
                    .filter(Boolean) as string[];
                  const accountText =
                    Array.isArray(item.accountSplits) && item.accountSplits.length > 0
                      ? item.accountSplits
                          .filter((s) => Number(s.amount) > 0)
                          .map((s) => s.accountName || item.account?.name)
                          .join('、')
                      : item.account?.name || '-';
                  return (
                    <tr key={item.id} className={`hover:bg-slate-50 ${isVoided ? 'opacity-50 line-through' : ''}`}>
                      <td className="py-2 px-3 text-center text-slate-500">{(page - 1) * pageSize + idx + 1}</td>
                      <td className="py-2 px-2 whitespace-nowrap">{formatBusinessDate(item.bizDate)}</td>
                      <td className="py-2 px-2 font-mono whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openDetail(item.id)}
                          className="text-brand-600 hover:underline"
                        >
                          {item.flowNo}
                        </button>
                        {isVoided && (
                          <span className="ml-1.5 px-1 py-0.5 text-[10px] rounded-sm bg-slate-200 text-slate-600 no-underline inline-block">
                            已作废
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2 font-mono text-brand-600 max-w-[180px] truncate" title={refNos.join(', ')}>
                        {refNos.length > 0 ? refNos.join(', ') : ''}
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap text-slate-600">
                        {item.receiptMode === 'BY_ORDER'
                          ? isReceipt
                            ? '按单收款'
                            : '按单付款'
                          : isReceipt
                            ? '直接收款'
                            : '直接付款'}
                      </td>
                      <td className="py-2 px-2 max-w-[160px] truncate">
                        {isReceipt ? item.customer?.name || '-' : item.supplier?.name || '-'}
                      </td>
                      <td className="py-2 px-2 text-right font-mono font-semibold text-slate-800">
                        {fmtMoney(item.amount)}
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap text-slate-600">{accountText}</td>
                      <td className="py-2 px-2 text-right font-mono text-slate-600">
                        {fmtMoney(item.discountAmount || 0)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-slate-500">
                        {fmtMoney(item.prepayDeduct || 0)}
                      </td>
                      <td className="py-2 px-2 max-w-[140px] truncate text-slate-500" title={item.remark || ''}>
                        {item.remark || ''}
                      </td>
                      <td className="py-2 px-2 text-right"><span className="erp-op-actions">
                        <button type="button" onClick={() => openDetail(item.id)} className="text-brand-600 hover:underline">
                          查看
                        </button>
                        {!isVoided && (
                          <>
                            {canMutate && <button type="button" onClick={() => openEditForm(item.id)} className="text-brand-600 hover:underline">
                              修改
                            </button>}
                            <button
                              type="button"
                              onClick={() => setPrintModal({ order: item, mode: 'share' })}
                              className="text-brand-600 hover:underline"
                            >
                              分享
                            </button>
                            {canMutate && <button
                              type="button"
                              disabled={voidingId === item.id}
                              onClick={() => handleVoid(item.id, item.flowNo)}
                              className="text-rose-600 hover:underline disabled:opacity-50"
                            >
                              {voidingId === item.id ? '作废中...' : '作废'}
                            </button>}
                          </>
                        )}
                      </span></td>
                    </tr>
                  );
                })
              )}
            </tbody>
            {canViewFinance && (
              <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold text-slate-800 sticky bottom-0">
                <tr>
                  <td colSpan={6} className="py-2 px-3">合计（当前筛选条件，不含已作废）</td>
                  <td className="py-2 px-2 text-right font-mono">{fmtMoney(summary.totalAmount)}</td>
                  <td />
                  <td className="py-2 px-2 text-right font-mono">{fmtMoney(summary.totalDiscount)}</td>
                  <td className="py-2 px-2 text-right font-mono">{fmtMoney(summary.totalPrepay)}</td>
                  <td />
                  <td />
                </tr>
              </tfoot>
            )}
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

        {printModal && (
          <FinanceOrderPrintModal
            order={printModal.order}
            kind={kind}
            settings={settings}
            initialMode={printModal.mode}
            onClose={() => setPrintModal(null)}
          />
        )}
      </div>
    );
  }

  // ==================== 视图 2：详情页（对标 46.png） ====================
  if (mode === 'detail' && detailOrder) {
    const isVoided = detailOrder.status === 'VOIDED';
    const splitsList =
      Array.isArray(detailOrder.accountSplits) && detailOrder.accountSplits.length > 0
        ? detailOrder.accountSplits.filter((s) => Number(s.amount) > 0)
        : [{ accountId: detailOrder.account.id, accountName: detailOrder.account.name, amount: Number(detailOrder.amount) }];
    const allocSum = {
      total: sumMoney(detailOrder.allocations.map((a) => (isReceipt ? a.salesOrder?.receivableAmount ?? 0 : a.purchaseOrder?.payableAmount ?? 0))),
      paid: sumMoney(detailOrder.allocations.map((a) => (isReceipt ? a.salesOrder?.receivedAmount ?? 0 : a.purchaseOrder?.paidAmount ?? 0))),
      unpaid: sumMoney(detailOrder.allocations.map((a) => {
        const doc = isReceipt ? a.salesOrder : a.purchaseOrder;
        return typeof doc?.unpaidAmount === 'number' ? doc.unpaidAmount : 0;
      })),
      unpaidMissing: detailOrder.allocations.some((a) => (isReceipt ? a.salesOrder : a.purchaseOrder)?.unpaidAmount == null),
      alloc: sumMoney(detailOrder.allocations.map((a) => a.amount)),
    };

    return (
      <div className="flex flex-col h-full bg-white">
        {/* 顶栏操作 */}
        <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs bg-slate-50/70">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => { invalidateDetail(); setMode('list'); }}
              className="flex items-center gap-1 text-slate-600 hover:text-brand-600"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> 返回列表
            </button>
            {!isVoided && canMutate && (
              <>
                <button
                  type="button"
                  onClick={() => openEditForm(detailOrder.id, detailOrder)}
                  className="flex items-center gap-1 text-slate-700 hover:text-brand-600"
                >
                  <Pencil className="w-3.5 h-3.5" /> 修改
                </button>
                <button
                  type="button"
                  disabled={voidingId === detailOrder.id}
                  onClick={() => handleVoid(detailOrder.id, detailOrder.flowNo)}
                  className="flex items-center gap-1 text-slate-700 hover:text-rose-600 disabled:opacity-50"
                >
                  <Ban className="w-3.5 h-3.5" /> {voidingId === detailOrder.id ? '作废中...' : '作废'}
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPrintModal({ order: detailOrder, mode: 'share' })}
              className="flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
            >
              <Share2 className="w-3.5 h-3.5" /> 分享
            </button>
            <button
              type="button"
              onClick={() => setPrintModal({ order: detailOrder, mode: 'print' })}
              className="flex items-center gap-1 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
            >
              <Printer className="w-3.5 h-3.5" /> 打印/预览
            </button>
          </div>
        </div>

        {/* 详情主体 */}
        <div className="flex-1 overflow-auto p-6 space-y-5 text-xs">
          <div className="relative text-center">
            <h2 className="text-lg font-semibold text-slate-800 inline-flex items-center gap-2">
              {docLabel}
              {isVoided && (
                <span className="px-2 py-0.5 rounded-sm bg-rose-100 text-rose-600 text-xs font-medium">已作废</span>
              )}
            </h2>
            <div className="sm:absolute right-0 top-1 text-slate-500 font-mono mt-1 sm:mt-0">
              单据编号：{detailOrder.flowNo}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-100 text-slate-700">
            <div>
              <span className="text-slate-500">{partyLabel}名称：</span>
              <span className="font-medium">{isReceipt ? detailOrder.customer?.name : detailOrder.supplier?.name}</span>
            </div>
            <div>
              <span className="text-slate-500">单据日期：</span>
              <span>{formatBusinessDate(detailOrder.bizDate)}</span>
            </div>
            <div>
              <span className="text-slate-500">业务员：</span>
              <span>{detailOrder.salespersonName || detailOrder.operatorName}</span>
            </div>
            <div>
              <span className="text-slate-500">制单时间：</span>
              <span>{new Date(detailOrder.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}</span>
            </div>
            <div>
              <span className="text-slate-500">制单人：</span>
              <span>{detailOrder.operatorName}</span>
            </div>
          </div>

          {/* 核销单据列表 */}
          {detailOrder.allocations.length > 0 && (
            <div className="space-y-2">
              <div className="font-medium text-slate-700">核销单据列表</div>
              <div className="border border-slate-200 rounded-sm overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-3 w-12 text-center">序号</th>
                      <th className="py-2 px-3">单据日期</th>
                      <th className="py-2 px-3">单据编号</th>
                      <th className="py-2 px-3 text-right">{totalDocLabel}</th>
                      <th className="py-2 px-3 text-right">{paidLabel}</th>
                      <th className="py-2 px-3 text-right">{unpaidLabel}</th>
                      <th className="py-2 px-3 text-right">{thisPayLabel}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {detailOrder.allocations.map((a, idx) => {
                      const doc = isReceipt ? a.salesOrder : a.purchaseOrder;
                      const tot = isReceipt ? Number(a.salesOrder?.receivableAmount ?? 0) : Number(a.purchaseOrder?.payableAmount ?? 0);
                      const paid = isReceipt ? Number(a.salesOrder?.receivedAmount ?? 0) : Number(a.purchaseOrder?.paidAmount ?? 0);
                      return (
                        <tr key={a.id}>
                          <td className="py-2 px-3 text-center text-slate-500">{idx + 1}</td>
                          <td className="py-2 px-3">{doc?.orderDate ? formatBusinessDate(doc.orderDate) : '-'}</td>
                          <td className="py-2 px-3 font-mono text-slate-800">{doc?.orderNo || '-'}</td>
                          <td className="py-2 px-3 text-right font-mono">{fmtMoney(tot)}</td>
                          <td className="py-2 px-3 text-right font-mono">{fmtMoney(paid)}</td>
                          <td className="py-2 px-3 text-right font-mono">{canViewUnpaidAmount && doc?.unpaidAmount != null ? fmtMoney(doc.unpaidAmount) : '***'}</td>
                          <td className="py-2 px-3 text-right font-mono font-semibold text-slate-900">{fmtMoney(a.amount)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold">
                    <tr>
                      <td colSpan={3} className="py-2 px-3">合计</td>
                      <td className="py-2 px-3 text-right font-mono">{fmtMoney(allocSum.total)}</td>
                      <td className="py-2 px-3 text-right font-mono">{fmtMoney(allocSum.paid)}</td>
                      <td className="py-2 px-3 text-right font-mono">{canViewUnpaidAmount && !allocSum.unpaidMissing ? fmtMoney(allocSum.unpaid) : '***'}</td>
                      <td className="py-2 px-3 text-right font-mono">{fmtMoney(allocSum.alloc)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* 金额与账户 */}
          <div className="space-y-2.5 pt-2">
            <div>
              <span className="text-slate-500">优惠金额：</span>
              <span className="font-mono text-slate-800">{fmtMoney(detailOrder.discountAmount || 0)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <div>
                <span className="text-slate-500">{amountLabel}：</span>
                <span className="font-mono font-bold text-sm text-slate-900">{fmtMoney(detailOrder.amount)}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {splitsList.map((s, i) => (
                  <span key={i} className="px-2 py-0.5 rounded-sm bg-slate-100 text-slate-600">
                    {s.accountName || detailOrder.account.name}
                    {splitsList.length > 1 ? ` ¥${fmtMoney(s.amount)}` : ''}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* 备注与附件 */}
          <div className="space-y-3 pt-2 border-t border-slate-100">
            <div className="flex items-center gap-2">
              <span className="text-slate-500">备注：</span>
              {editingDetailRemark ? (
                <div className="flex items-center gap-2">
                  <input
                    value={detailRemarkDraft}
                    onChange={(e) => setDetailRemarkDraft(e.target.value)}
                    className="h-7 px-2 border border-slate-300 rounded-sm w-72"
                  />
                  <button
                    type="button"
                    disabled={savingDetailRemark}
                    onClick={saveDetailRemark}
                    className="px-2.5 py-1 rounded-sm bg-brand-500 text-white disabled:opacity-50"
                  >
                    {savingDetailRemark ? '保存中...' : '保存'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingDetailRemark(false)}
                    className="px-2.5 py-1 rounded-sm border border-slate-300 text-slate-600"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <>
                  <span className="text-slate-700">{detailOrder.remark || '无'}</span>
                  {/* v2.1.93：备注属于 sensitive.customerAddress（服务端按该权限脱敏），
                      没有该权限的人不该看到「修改备注」入口——点开只能看到空值，保存还会把真实备注清空。 */}
                  {!isVoided && canMutate && hasUserPermission(currentUser, 'sensitive.customerAddress') && (
                    <button
                      type="button"
                      onClick={() => {
                        setDetailRemarkDraft(detailOrder.remark || '');
                        setEditingDetailRemark(true);
                      }}
                      className="text-brand-600 hover:underline"
                    >
                      修改
                    </button>
                  )}
                </>
              )}
            </div>

            <div className="flex flex-wrap items-start gap-3">
              {(detailOrder.attachments || []).map((url, idx) => {
                const isPdf = url.toLowerCase().endsWith('.pdf');
                return (
                  <a
                    key={idx}
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="w-20 h-20 rounded-sm border border-slate-200 overflow-hidden bg-slate-50 flex items-center justify-center hover:border-brand-400"
                  >
                    {isPdf ? (
                      <span className="flex flex-col items-center justify-center text-[11px] font-medium text-rose-600 px-1 text-center">
                        <span className="text-xs font-bold">PDF</span>
                        <span className="text-[10px] text-slate-500 mt-0.5">点击查看</span>
                      </span>
                    ) : (
                      <Image src={getImageVariantUrl(url, 160)} alt={`附件${idx + 1}`} width={80} height={80} unoptimized className="w-full h-full object-cover" />
                    )}
                  </a>
                );
              })}
              {!isVoided && canMutate && (detailOrder.attachments || []).length < 5 && (
                <label className="w-20 h-20 rounded-sm border border-dashed border-slate-300 bg-slate-50 hover:border-brand-400 flex flex-col items-center justify-center gap-1 text-slate-500 cursor-pointer">
                  <Upload className="w-4 h-4" />
                  <span className="text-[11px]">{uploading ? '上传中' : '上传附件'}</span>
                  <input
                    type="file"
                    multiple
                    accept="image/*,.pdf"
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) uploadFiles(e.target.files, 'detail');
                      e.target.value = '';
                    }}
                  />
                </label>
              )}
              <div className="text-[11px] text-slate-400 self-center">
                最多上传 5 个附件，每个附件最大 10MB
              </div>
            </div>
          </div>
        </div>

        {printModal && (
          <FinanceOrderPrintModal
            order={printModal.order}
            kind={kind}
            settings={settings}
            initialMode={printModal.mode}
            onClose={() => setPrintModal(null)}
          />
        )}
      </div>
    );
  }

  // ==================== 视图 3：新增 / 修改页（对标 47.png - 50.png） ====================
  return (
    <div
      ref={containerRef}
      className="flex flex-col h-full bg-white"
      onPaste={(e) => {
        const files = e.clipboardData?.files;
        if (files && files.length > 0) {
          uploadFiles(files, 'form');
        }
      }}
    >
      <div className="flex-1 overflow-auto p-6 space-y-5 text-xs">
        <div className="text-center">
          <h2 className="text-lg font-semibold text-slate-800">
            {editingId ? `修改${docLabel}` : `新增${docLabel}`}
          </h2>
        </div>

        <ConflictCompareBanner
            phase={comparePhase}
            latestUpdatedAt={conflictState?.latestUpdatedAt || editingBaseUpdatedAt}
            saving={saving}
            onRestoreMine={restoreMyFinanceSnapshot}
            onViewLatestAgain={() => {
              if (latestFinCache) {
                applyFinanceOrderToForm(latestFinCache);
                if (conflictState?.latestUpdatedAt) setEditingBaseUpdatedAt(conflictState.latestUpdatedAt);
                setComparePhase('viewing_latest');
              }
            }}
            onForceOverwrite={() => handleSave(conflictState?.pendingPrint || false, true)}
            onDismiss={() => setComparePhase(null)}
          />
          <ConflictResolutionModal
            open={Boolean(conflictState?.open)}
            latestUpdatedAt={conflictState?.latestUpdatedAt || ''}
            message={conflictState?.message || ''}
            saving={saving}
            onLoadLatest={() => {
              if (conflictState?.latestOrder) {
                applyFinanceOrderToForm(conflictState.latestOrder);
                if (conflictState.latestUpdatedAt) setEditingBaseUpdatedAt(conflictState.latestUpdatedAt);
                setComparePhase('viewing_latest');
              }
              setConflictState((prev) => (prev ? { ...prev, open: false } : null));
            }}
            onForceOverwrite={() => {
              const p = conflictState?.pendingPrint || false;
              setConflictState((prev) => (prev ? { ...prev, open: false } : null));
              handleSave(p, true);
            }}
            onCancel={() => setConflictState((prev) => (prev ? { ...prev, open: false } : null))}
          />
          {formError && (
          <div className="px-3 py-2 rounded-sm bg-rose-50 border border-rose-200 text-rose-600">{formError}</div>
        )}

        {/* 第一行：客户/供应商名称 + 欠款提示 | 业务员 + 单据日期 */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-slate-600 w-16 shrink-0">{partyLabel}名称</label>
            <div className="relative">
              <input
                value={partySearch}
                onFocus={() => setPartyDropdownOpen(true)}
                onBlur={() => setTimeout(() => setPartyDropdownOpen(false), 180)}
                onChange={(e) => {
                  setPartySearch(e.target.value);
                  setPartyDropdownOpen(true);
                  loadParties(e.target.value);
                }}
                placeholder={`请输入${partyLabel}搜索`}
                className="h-8 px-2.5 w-56 border border-brand-400 rounded-sm outline-hidden focus:ring-2 focus:ring-brand-100"
              />
              {partyDropdownOpen && (
                <div className="absolute left-0 top-9 z-30 w-72 max-h-60 overflow-auto bg-white border border-slate-200 rounded-lg shadow-lg py-1">
                  {filteredParties.length === 0 ? (
                    <div className="px-3 py-2 text-slate-400">未找到匹配{partyLabel}</div>
                  ) : (
                    filteredParties.map((p) => {
                      const balRaw = isReceipt ? p.debtBalance : p.payableBalance;
                      const bal = canViewPartyDebt && typeof balRaw === 'number' ? balRaw : 0;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            const partyChanged = selectedParty?.id !== p.id;
                            setSelectedParty(p);
                            setPartySearch(p.name);
                            setPartyDropdownOpen(false);
                            setSelectedAllocs([]);
                            if (partyChanged) {
                              setDiscountAmount('');
                              setSplits((prev) =>
                                prev.length === 0
                                  ? [{ accountId: accounts[0]?.id || '', amount: '' }]
                                  : prev.map((sp) => ({ ...sp, amount: '' }))
                              );
                            }
                          }}
                          className="w-full px-3 py-1.5 text-left hover:bg-brand-50 flex items-center justify-between gap-2"
                        >
                          <span className="truncate font-medium text-slate-700">{p.name}</span>
                          {bal > 0 && (
                            <span className="text-[11px] font-mono text-rose-600 shrink-0">欠 ¥{fmtMoney(bal)}</span>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {selectedParty && (
              <div className="text-slate-700">
                <span className="text-slate-500">{isReceipt ? '客户欠款：' : '应付欠款：'}</span>
                <span className="font-mono font-semibold text-rose-600">{canViewPartyDebt && typeof partyDebtValue === 'number' ? fmtMoney(partyDebtValue) : '—'}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="text-slate-600">业务员</span>
              <input
                value={salespersonName}
                onChange={(e) => setSalespersonName(e.target.value)}
                className="h-8 px-2.5 w-32 border border-slate-300 rounded-sm"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-slate-600">单据日期</span>
              <input
                type="date"
                value={bizDate}
                onChange={(e) => setBizDate(e.target.value)}
                className="h-8 px-2.5 border border-slate-300 rounded-sm"
              />
            </div>
          </div>
        </div>

        {/* 选中客户/供应商后：选择欠款单据按钮 + 核销单据列表（对标 48.png & 50.png） */}
        {selectedParty && (
          <div className="space-y-2.5">
            <div>
              {canPickUnpaidDocs && <button
                type="button"
                onClick={openUnpaidPicker}
                className="px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium shadow-xs"
              >
                选择欠款单据
              </button>}
            </div>

            <div className="border border-slate-200 rounded-sm overflow-hidden">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3 w-12 text-center">序号</th>
                    <th className="py-2 px-3">单据日期</th>
                    <th className="py-2 px-3">单据编号</th>
                    <th className="py-2 px-3 text-right">{totalDocLabel}</th>
                    <th className="py-2 px-3 text-right">{paidLabel}</th>
                    <th className="py-2 px-3 text-right">{unpaidLabel}</th>
                    <th className="py-2 px-3 text-right w-40">{thisPayLabel}</th>
                    <th className="py-2 px-2 w-10" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {selectedAllocs.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-slate-400">
                        暂无选择核销单据（不选单据保存将记为「{isReceipt ? '直接收款' : '直接付款'}」）
                      </td>
                    </tr>
                  ) : (
                    selectedAllocs.map((row, idx) => (
                      <tr key={row.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 text-center text-slate-500">{idx + 1}</td>
                        <td className="py-2 px-3">{formatBusinessDate(row.orderDate)}</td>
                        <td className="py-2 px-3 font-mono text-slate-800">{row.orderNo}</td>
                        <td className="py-2 px-3 text-right font-mono">{fmtMoney(row.totalAmount)}</td>
                        <td className="py-2 px-3 text-right font-mono">{fmtMoney(row.paidAmount)}</td>
                        <td className="py-2 px-3 text-right font-mono">{canViewUnpaidAmount && !row.unpaidAmountMissing ? fmtMoney(row.unpaidAmount) : '***'}</td>
                        <td className="py-1.5 px-3 text-right">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            max={canViewUnpaidAmount && !row.unpaidAmountMissing ? row.unpaidAmount : undefined}
                            value={row.allocateAmount}
                            onChange={(e) => {
                              const val = e.target.value;
                              const next = selectedAllocs.map((a) =>
                                a.id === row.id ? { ...a, allocateAmount: val } : a
                              );
                              setSelectedAllocs(next);
                              syncPayAmountFromAllocs(next, discountAmount);
                            }}
                            className="h-7 w-32 px-2 border border-slate-300 rounded-sm text-right font-mono"
                          />
                        </td>
                        <td className="py-2 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => {
                              const next = selectedAllocs.filter((a) => a.id !== row.id);
                              setSelectedAllocs(next);
                              syncPayAmountFromAllocs(next, discountAmount);
                            }}
                            className="text-slate-400 hover:text-rose-500"
                            title="移除"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
                <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold">
                  <tr>
                    <td colSpan={3} className="py-2 px-3">合计</td>
                    <td className="py-2 px-3 text-right font-mono">{fmtMoney(allocTotals.totalAmount)}</td>
                    <td className="py-2 px-3 text-right font-mono">{fmtMoney(allocTotals.paidAmount)}</td>
                    <td className="py-2 px-3 text-right font-mono">{canViewUnpaidAmount && !allocTotals.unpaidAmountMissing ? fmtMoney(allocTotals.unpaidAmount) : '***'}</td>
                    <td className="py-2 px-3 text-right font-mono">{fmtMoney(allocTotals.allocateAmount)}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="text-right text-slate-500">
              已选择 <span className="font-semibold text-brand-600">{selectedAllocs.length}</span> 条
            </div>
          </div>
        )}

        {/* 优惠金额 + 快捷优惠 */}
        {selectedParty && (
          <div className="flex items-center gap-3">
            <label className="text-slate-600 w-16 shrink-0">优惠金额</label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={discountAmount}
              onChange={(e) => {
                setDiscountAmount(e.target.value);
                syncPayAmountFromAllocs(selectedAllocs, e.target.value);
              }}
              className="h-8 px-2.5 w-36 border border-slate-300 rounded-sm font-mono"
            />
            <button
              type="button"
              onClick={handleQuickDiscount}
              className="px-2.5 py-1 rounded-sm border border-brand-400 text-brand-600 hover:bg-brand-50"
            >
              快捷优惠
            </button>
          </div>
        )}

        {/* 收款/付款金额 + 多账户拆分（+ 添加） */}
        <div className="space-y-2">
          {splits.map((sp, idx) => (
            <div key={idx} className="flex flex-wrap items-center gap-3">
              <label className="text-slate-600 w-16 shrink-0">{idx === 0 ? amountLabel : ''}</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={sp.amount}
                onChange={(e) =>
                  setSplits((prev) => prev.map((item, i) => (i === idx ? { ...item, amount: e.target.value } : item)))
                }
                className="h-8 px-2.5 w-36 border border-slate-300 rounded-sm font-mono"
              />
              <select
                value={sp.accountId}
                onChange={(e) =>
                  setSplits((prev) => prev.map((item, i) => (i === idx ? { ...item, accountId: e.target.value } : item)))
                }
                className="h-8 px-2.5 w-44 border border-slate-300 rounded-sm bg-white"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              {idx === 0 ? (
                <button
                  type="button"
                  onClick={() =>
                    setSplits((prev) => [...prev, { accountId: accounts[0]?.id || '', amount: '0.00' }])
                  }
                  className="text-brand-600 hover:underline font-medium"
                >
                  添加
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setSplits((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-rose-500 hover:underline"
                >
                  删除
                </button>
              )}
            </div>
          ))}
        </div>

        {/* 备注 */}
        <div className="flex items-start gap-3">
          <label className="text-slate-600 w-16 shrink-0 pt-1.5">备注</label>
          <textarea
            rows={3}
            value={remark}
            onChange={(e) => setRemark(e.target.value)}
            placeholder="请输入备注"
            className="w-full max-w-md px-2.5 py-2 border border-slate-300 rounded-sm outline-hidden focus:border-brand-400"
          />
        </div>

        {/* 上传附件（支持点击、拖拽、复制粘贴） */}
        <div className="flex items-start gap-3">
          <div className="w-16 shrink-0" />
          <div
            className="flex flex-wrap items-center gap-3"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files, 'form');
            }}
          >
            {attachments.map((url, idx) => {
              const isPdf = url.toLowerCase().endsWith('.pdf');
              return (
              <div key={idx} className="relative w-20 h-20 rounded-sm border border-slate-200 overflow-hidden bg-slate-50 flex items-center justify-center">
                {isPdf ? (
                  <a href={url} target="_blank" rel="noreferrer" className="flex flex-col items-center justify-center text-[11px] font-medium text-rose-600 px-1 text-center">
                    <span className="text-xs font-bold">PDF</span>
                    <span className="text-[10px] text-slate-500 mt-0.5">附件{idx + 1}</span>
                  </a>
                ) : (
                  <Image src={getImageVariantUrl(url, 160)} alt={`附件${idx + 1}`} width={80} height={80} unoptimized className="w-full h-full object-cover" />
                )}
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/60 text-white flex items-center justify-center"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
              );
            })}
            {attachments.length < 5 && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-20 h-20 rounded-sm border border-dashed border-slate-300 bg-slate-50 hover:border-brand-400 flex flex-col items-center justify-center gap-1 text-slate-500"
              >
                <Plus className="w-4 h-4" />
                <span className="text-[11px]">{uploading ? '上传中...' : '上传附件'}</span>
              </button>
            )}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.pdf"
              className="hidden"
              onChange={(e) => {
                if (e.target.files) uploadFiles(e.target.files, 'form');
                e.target.value = '';
              }}
            />
            <div className="text-[11px] text-slate-400 leading-relaxed">
              <div>最多上传 5 个附件，每个附件最大 10MB</div>
              <div>支持“拖拽上传”和“复制粘贴上传”</div>
            </div>
          </div>
        </div>
      </div>

      {/* 底部操作栏（对标 47.png - 50.png） */}
      <div className="px-6 py-3 border-t border-slate-200 bg-white flex items-center justify-between text-xs shrink-0">
        <label className="flex items-center gap-1.5 text-slate-600 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={continueAfterSave}
            onChange={(e) => setContinueAfterSave(e.target.checked)}
            disabled={Boolean(editingId)}
            className="accent-brand-500"
          />
          保存后继续开单
        </label>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => { invalidateDetail(); setMode('list'); }}
            className="px-5 py-1.5 rounded-sm border border-slate-300 text-slate-700 hover:bg-slate-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => handleSave(true)}
            className="px-4 py-1.5 rounded-sm border border-brand-500 text-brand-600 hover:bg-brand-50 disabled:opacity-50"
          >
            保存并打印(Alt+D)
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => handleSave(false)}
            className="px-5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium disabled:opacity-50"
          >
            {saving ? '保存中...' : '保存(Alt+S)'}
          </button>
        </div>
      </div>

      {/* 选择欠款单据弹窗（对标 49.png） */}
      {pickerOpen && selectedParty && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[85vh] flex flex-col overflow-hidden text-xs">
            <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
              <div className="font-semibold text-sm text-slate-800">选择欠款单据</div>
              <button type="button" onClick={closeUnpaidPicker} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3 border-b border-slate-100 bg-slate-50/50">
              <div className="font-semibold text-slate-700">核销单据</div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">{isReceipt ? '销售单据编号' : '进货单据编号'}</span>
                  <AdvancedSearchInput
                    value={pickerOrderNo}
                    onChange={(e) => setPickerOrderNo(e.target.value)}
                    onClear={() => setPickerOrderNo('')}
                    clearLabel="清除单据编号"
                    placeholder="请输入单据编号"
                    inputClassName="h-7"
                    wrapperClassName="relative w-40"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">单据日期</span>
                  <input
                    type="date"
                    value={pickerDateFrom}
                    onChange={(e) => { const v = e.target.value; setPickerDateFrom(v); if (v && pickerDateTo && v > pickerDateTo) setPickerDateTo(v); }}
                    className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                  />
                  <span className="text-slate-400">至</span>
                  <input
                    type="date"
                    value={pickerDateTo}
                    onChange={(e) => { const v = e.target.value; setPickerDateTo(v); if (v && pickerDateFrom && v < pickerDateFrom) setPickerDateFrom(v); }}
                    className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">备注</span>
                  <AdvancedSearchInput
                    value={pickerRemark}
                    onChange={(e) => setPickerRemark(e.target.value)}
                    onClear={() => setPickerRemark('')}
                    clearLabel="清除备注"
                    placeholder="请输入备注"
                    inputClassName="h-7"
                    wrapperClassName="relative w-36"
                  />
                </div>
                <button
                  type="button"
                  onClick={() =>
                    fetchUnpaidDocs(selectedParty.id, pickerOrderNo, pickerDateFrom, pickerDateTo, pickerRemark)
                  }
                  className="h-7 px-4 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
                >
                  查询
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-4">
              <table className="w-full text-left border-collapse text-xs border border-slate-200">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3 w-10 text-center">
                      <input
                        type="checkbox"
                        checked={unpaidDocs.length > 0 && unpaidDocs.every((d) => pickerChecked.has(d.id))}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setPickerChecked(new Set(unpaidDocs.map((d) => d.id)));
                          } else {
                            setPickerChecked(new Set());
                          }
                        }}
                        className="accent-brand-500"
                      />
                    </th>
                    <th className="py-2 px-2 w-12 text-center">序号</th>
                    <th className="py-2 px-2">单据日期</th>
                    <th className="py-2 px-2">单据编号</th>
                    <th className="py-2 px-2 text-right">{totalDocLabel}</th>
                    <th className="py-2 px-2 text-right">{paidLabel}</th>
                    <th className="py-2 px-2 text-right">{unpaidLabel}</th>
                    <th className="py-2 px-2">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pickerLoading ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-slate-400">加载欠款单据中...</td>
                    </tr>
                  ) : unpaidDocs.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-slate-400">该{partyLabel}当前没有未结清的欠款单据</td>
                    </tr>
                  ) : (
                    unpaidDocs.map((doc, idx) => {
                      const checked = pickerChecked.has(doc.id);
                      return (
                        <tr
                          key={doc.id}
                          onClick={() => {
                            const next = new Set(pickerChecked);
                            if (checked) next.delete(doc.id);
                            else next.add(doc.id);
                            setPickerChecked(next);
                          }}
                          className={`cursor-pointer hover:bg-brand-50/50 ${checked ? 'bg-brand-50/40' : ''}`}
                        >
                          <td className="py-2 px-3 text-center">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {}}
                              className="accent-brand-500 pointer-events-none"
                            />
                          </td>
                          <td className="py-2 px-2 text-center text-slate-500">{idx + 1}</td>
                          <td className="py-2 px-2">{formatBusinessDate(doc.orderDate)}</td>
                          <td className="py-2 px-2 font-mono text-slate-800">{doc.orderNo}</td>
                          <td className="py-2 px-2 text-right font-mono">{fmtMoney(doc.totalAmount)}</td>
                          <td className="py-2 px-2 text-right font-mono">{fmtMoney(doc.paidAmount)}</td>
                          <td className="py-2 px-2 text-right font-mono font-semibold text-rose-600">{fmtMoney(doc.unpaidAmount)}</td>
                          <td className="py-2 px-2 text-slate-500">{doc.remark}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold">
                  <tr>
                    <td colSpan={4} className="py-2 px-3">已选合计</td>
                    <td className="py-2 px-2 text-right font-mono">
                      {fmtMoney(sumMoney(unpaidDocs.filter((d) => pickerChecked.has(d.id)).map((d) => d.totalAmount)))}
                    </td>
                    <td className="py-2 px-2 text-right font-mono">
                      {fmtMoney(sumMoney(unpaidDocs.filter((d) => pickerChecked.has(d.id)).map((d) => d.paidAmount)))}
                    </td>
                    <td className="py-2 px-2 text-right font-mono text-rose-600">
                      {fmtMoney(sumMoney(unpaidDocs.filter((d) => pickerChecked.has(d.id)).map((d) => d.unpaidAmount)))}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 flex items-center justify-end gap-2.5 bg-white">
              <button
                type="button"
                onClick={closeUnpaidPicker}
                className="px-4 py-1.5 rounded-sm border border-slate-300 text-slate-700 hover:bg-slate-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmPickerSelection}
                className="flex items-center gap-1 px-4 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
              >
                <Check className="w-3.5 h-3.5" /> 已选择（{pickerChecked.size}）条
              </button>
            </div>
          </div>
        </div>
      )}

      {printModal && (
        <FinanceOrderPrintModal
          order={printModal.order}
          kind={kind}
          settings={settings}
          initialMode={printModal.mode}
          onClose={() => setPrintModal(null)}
        />
      )}
    </div>
  );
}
