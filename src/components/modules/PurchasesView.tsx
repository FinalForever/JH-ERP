'use client';
import { CspStyled } from '@/lib/csp-nonce';
import { formatBusinessDate } from '@/lib/business-date';


import { appAlert, appConfirm } from '@/lib/app-dialog';
import { fetchJson } from '@/lib/client-fetch';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { AdvancedSearchInput } from '@/components/AdvancedSearchInput';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Minus,
  Search,
  Trash2,
  ArrowLeft,
  CheckCircle2,
  Building2,
  FileText,
  Edit2,
  Ban,
  ChevronDown,
  ChevronUp,
  Settings,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  Share2,
  Printer,
  X,
} from 'lucide-react';
import { ProductItem, ProductVariantItem, SalesOrderRow, SystemSettings, fmtMaskedMoney, fmtMoney } from '@/lib/types';
import type { CurrentUser } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';
import { resolveLineTaxCode } from '@/lib/line-tax-code';
import {
  buildPurchaseListParams,
  canFilterPurchaseItemRemark,
  emptyPurchaseListFilterState,
  EMPTY_PURCHASE_LIST_ADVANCED_FILTERS,
  type PurchaseListFilterState,
} from '@/lib/purchase-list-filters';
import { PaginationBar } from '@/components/PaginationBar';
import { MobileScanButton } from '@/components/MobileScanButton';
import { PrintOrderModal } from '@/components/PrintOrderModal';
import { ConflictCompareBanner, ConflictResolutionModal } from '@/components/ConflictResolutionModal';
import { ProductThumb } from '@/components/ProductThumb';
import { getProductOrderUnitOptions, getPurchaseUnitPrice, pickDefaultUnitOption, withHistoricalOrderUnit, type ProductOrderUnitOption, type ProductOrderUnitSource } from '@/lib/order-units';
import { round2 } from '@/lib/money';
import { ensureBlankRowImmediatelyBelow, ensureMinimumRowsAndTrailingBlank, insertBlankRowImmediatelyBelow } from '@/lib/line-editor-rows';
import { loadDocumentDetailById } from '@/lib/document-navigation';
import { PurchaseReturnManager } from '@/components/modules/PurchaseReturnManager';
import {
  SalesGridColumnPref,
  buildDefaultPurchaseGridColumns,
  loadPurchaseGridColumns,
  savePurchaseGridColumns,
} from '@/lib/sales-grid-prefs';

interface PurchaseOrderItemRow {
  id: string;
  lineNo: number;
  productId: string;
  variantId?: string | null;
  productName: string;
  spec: string | null;
  skuCode: string | null;
  barcode?: string | null;
  unit: string;
  unitRate: number;
  qty: number;
  unitPrice: number;
  amount: number;
  remark: string | null;
  product?: {
    barcode?: string | null;
    brand?: string | null;
    category?: string | null;
    supplierName?: string | null;
    weight?: string | null;
    origin?: string | null;
    taxCode?: string | null;
    images?: string[];
    customAttrs?: Record<string, string> | null;
    hasMultiSpec?: boolean;
    primaryUnit?: string;
    multiUnits?: ProductItem['multiUnits'];
    purchasePrice?: number;
    variants?: ProductVariantItem[];
  } | null;
}

interface PurchaseRow {
  id: string;
  orderNo: string;
  status: 'DRAFT' | 'COMPLETED' | 'VOIDED';
  orderDate: string;
  updatedAt?: string;
  supplierId: string;
  supplierName: string;
  creatorName: string;
  totalQty: number;
  payableAmount: number;
  paidAmount: number;
  unpaidAmount: number;
  paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  accountId: string | null;
  account?: { id: string; name: string } | null;
  remark: string | null;
  items: PurchaseOrderItemRow[];
}

interface SupplierItem {
  id: string;
  name: string;
  contact: string | null;
  phone: string | null;
  address: string | null;
  payableBalance: number;
  remark: string | null;
}

interface PurchaseGridRow {
  rowKey: string;
  productId: string | null;
  variantId: string | null;
  hasMultiSpec: boolean;
  variantOptions: ProductVariantItem[];
  productName: string;
  spec: string;
  skuCode: string;
  barcode: string;
  brand: string;
  category: string;
  supplierName: string;
  weight: string;
  origin: string;
  taxCode: string;
  productTaxCode: string;
  customAttrs: Record<string, string>;
  primaryUnit: string;
  multiUnits: ProductItem['multiUnits'];
  /** v1.39：商品档案的开单默认进货单位 */
  defaultPurchaseUnit?: string | null;
  unit: string;
  unitRate: number;
  unitOptions: ProductOrderUnitOption[];
  basePurchasePrice: number;
  qty: string;
  unitPrice: string;
  remark: string;
}

function makeBlankRow(idx: number): PurchaseGridRow {
  return {
    rowKey: `prow_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    productId: null,
    variantId: null,
    hasMultiSpec: false,
    variantOptions: [],
    productName: '',
    spec: '',
    skuCode: '',
    barcode: '',
    brand: '',
    category: '',
    supplierName: '',
    weight: '',
    origin: '',
    taxCode: '',
    productTaxCode: '',
    customAttrs: {},
    primaryUnit: '',
    multiUnits: null,
    unit: '',
    unitRate: 1,
    unitOptions: [],
    basePurchasePrice: 0,
    qty: '',
    unitPrice: '',
    remark: '',
  };
}

function makeDefaultRows(): PurchaseGridRow[] {
  return Array.from({ length: 8 }, (_, i) => makeBlankRow(i));
}

function isBlankPurchaseGridRow(row: PurchaseGridRow): boolean {
  return !row.productId && !row.variantId && !row.productName.trim() && !row.spec.trim()
    && !row.skuCode.trim() && !row.barcode.trim() && !row.brand.trim() && !row.category.trim()
    && !row.supplierName.trim() && !row.weight.trim() && !row.origin.trim() && !row.taxCode.trim()
    && !Object.values(row.customAttrs).some((value) => value.trim()) && !row.unit.trim()
    && !row.qty.trim() && !row.unitPrice.trim() && !row.remark.trim();
}

function ensureAtLeastSixRows(rows: PurchaseGridRow[]): PurchaseGridRow[] {
  return ensureMinimumRowsAndTrailingBlank(rows, 6, isBlankPurchaseGridRow, makeBlankRow);
}

function buildPurchaseRowUnitOptions(
  product: ProductOrderUnitSource | null | undefined,
  variantId: string | null | undefined,
  unit: string,
  unitRate: number,
  enableMultiUnit = true
) {
  const source = product || { primaryUnit: unit || '件', multiUnits: null };
  const variants = (product as { variants?: ProductVariantItem[] } | null | undefined)?.variants || [];
  const variant = variants.find((item) => item.id === variantId);
  return withHistoricalOrderUnit(getProductOrderUnitOptions(source, variant, enableMultiUnit), unit, unitRate);
}

function toPrintableOrder(po: PurchaseRow): SalesOrderRow {
  return {
    id: po.id,
    orderNo: po.orderNo,
    orderType: 'SALE',
    status: po.status,
    orderDate: po.orderDate,
    customerId: po.supplierId,
    customerName: po.supplierName,
    salespersonId: null,
    salespersonName: po.creatorName || '',
    creatorName: po.creatorName || '',
    totalQty: po.totalQty,
    goodsAmount: po.payableAmount,
    discountPercent: 100,
    discountedAmount: po.payableAmount,
    freightAmount: 0,
    receivableAmount: po.payableAmount,
    receivedAmount: po.paidAmount,
    unpaidAmount: po.unpaidAmount,
    paymentStatus: po.paymentStatus,
    invoiceStatus: 'UNINVOICED',
    printStatus: 'UNPRINTED',
    accountId: po.accountId,
    deliveryCompany: null,
    trackingNo: null,
    deliveryAddress: null,
    receiverName: null,
    receiverPhone: null,
    remark: po.remark,
    attachments: [],
    items: (po.items || []).map((it) => ({
      id: it.id,
      lineNo: it.lineNo,
      productId: it.productId,
      variantId: it.variantId ?? null,
      productName: it.productName,
      spec: it.spec,
      skuCode: it.skuCode,
      // v2.1.91：多规格明细优先打印**该规格**的条码（旧代码一律取主商品条码，子规格对不上）
      barcode: it.product?.variants?.find((v) => v.id === it.variantId)?.barcode || it.barcode || it.product?.barcode || null,
      unit: it.unit,
      unitRate: it.unitRate || 1,
      qty: it.qty,
      unitPrice: it.unitPrice,
      discountPercent: 100,
      amount: it.amount,
      remark: it.remark,
      product: it.product || null,
    })),
  };
}

export function PurchasesView({
  settings,
  currentUser,
  onUnsavedChangesChange,
}: {
  settings?: SystemSettings;
  /** 当前登录用户：仅用于按权限决定是否展示「行备注」筛选（与服务端 canViewRemark 同一判定） */
  currentUser?: CurrentUser;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
}) {
  const [subTab, setSubTab] = useState<'orders' | 'suppliers' | 'returns'>(() => (
    hasUserPermission(currentUser, 'purchases.view') ? 'orders' : hasUserPermission(currentUser, 'suppliers.view') ? 'suppliers' : 'orders'
  ));
  const [mode, setMode] = useState<'list' | 'view' | 'create' | 'edit'>('list');

  // 自定义列显示、顺序与拖动列宽（开单与查看同步，对标图 41）
  const [columns, setColumns] = useState<SalesGridColumnPref[]>(() => buildDefaultPurchaseGridColumns(settings));
  const [showColModal, setShowColModal] = useState(false);

  // 打印 / 导出 PDF / 分享弹窗
  const [printTarget, setPrintTarget] = useState<PurchaseRow | null>(null);
  const [printMode, setPrintMode] = useState<'print' | 'share' | 'pdf'>('print');

  useEffect(() => {
    const sync = () => setColumns(loadPurchaseGridColumns(settings));
    sync();
    window.addEventListener('erp-purchase-grid-prefs-changed', sync);
    return () => window.removeEventListener('erp-purchase-grid-prefs-changed', sync);
  }, [settings]);

  const visibleColumns = useMemo(() => columns.filter((c) => c.visible), [columns]);

  // v2.1.91：进货单据的新增/修改/作废与供应商维护按权限显示；应付欠款与进货价按敏感权限显示。
  // v2.2.12：查看权限本身也要判——旧代码只看具体动作位，没有 purchases.view 的账号进来就无条件
  // 请求 `/api/purchases`（403 或空列表），筛选条与列表看起来像「库里没单」。
  const canViewPurchases = hasUserPermission(currentUser, 'purchases.view');
  const canCreatePurchase = hasUserPermission(currentUser, 'purchases.create');
  const canEditPurchase = hasUserPermission(currentUser, 'purchases.edit');
  const canVoidPurchase = hasUserPermission(currentUser, 'purchases.void');
  const canManageSuppliers = hasUserPermission(currentUser, 'suppliers.manage');
  const canViewSuppliers = hasUserPermission(currentUser, 'suppliers.view');
  const canSeeSupplierDebt = hasUserPermission(currentUser, 'sensitive.supplierDebt');
  // 单据未付金额 unpaidAmount 服务端按 sensitive.unpaidAmount 剥离（与供应商应付余额 payableBalance 的 sensitive.supplierDebt 是两个键）
  const canSeeUnpaidAmount = hasUserPermission(currentUser, 'sensitive.unpaidAmount');
  const canSeePurchasePrice = hasUserPermission(currentUser, 'sensitive.purchasePrice');
  // v2.1.93：没有「查看进货价」权限的账号不能进改单——接口按 sensitive.purchasePrice 剔除明细 unitPrice/amount，
  // 表单拿到的是空值，旧代码 String(undefined) → 保存时 Number('') || 0 把整单单价写成 0，进货价被静默清零。
  const canEditPurchaseOrder = canEditPurchase && canSeePurchasePrice;
  const [voidingOrderId, setVoidingOrderId] = useState<string | null>(null);
  /** v2.1.95：作废的同步防重入闩（锁在 appConfirm 之前拿）
   *  与三路列表查询的请求序号（只让最新一次请求写回列表） */
  // v2.2.08：PersistentTabPanes 下后台标签页用 hidden 保留挂载，全局快捷键必须只看当前可见实例
  const containerRef = useRef<HTMLDivElement>(null);
  const voidingOrderRef = useRef(false);
  const orderListSeq = useRef(0);
  const orderListAbortRef = useRef<AbortController | null>(null);
  const supplierListSeq = useRef(0);
  const supplierListAbortRef = useRef<AbortController | null>(null);
  const editorSupplierSeq = useRef(0);
  /** v2.2.06：开单页供应商边打边查的中止句柄（新关键词 / 返回列表 / 切子标签 / 卸载时 abort） */
  const editorSupplierAbortRef = useRef<AbortController | null>(null);
  // v2.1.97：开单/查看/改单三共用同一组「单据详情序号 + 中止句柄」。三者都会先把表单清空（`setRows(makeDefaultRows())`
  // 或新明细）再去拉基础数据与单据详情；旧代码没有序号，快速连点「查看 A → 查看 B」时 A 的慢响应会把 B 的
  // 表单/单据盖掉（标题是 B、明细是 A，改完保存就写到 A 上）；开单后马上点查看也一样。
  const orderDetailSeq = useRef(0);
  const orderDetailAbortRef = useRef<AbortController | null>(null);
  /** v2.1.98：返回列表 / 切换子标签 / 卸载时作废在途的单据详情请求 */
  const invalidateOrderDetail = useCallback(() => {
    orderDetailSeq.current += 1;
    orderDetailAbortRef.current?.abort();
    orderDetailAbortRef.current = null;
    // v2.2.06：退出/重置编辑页时，开单页供应商搜索的在途响应也要作废——
    // 旧写法只递增 `orderDetailSeq`，慢回来的供应商列表仍会写进已经离开的编辑页（返回列表后又弹一次提示）。
    editorSupplierSeq.current += 1;
    editorSupplierAbortRef.current?.abort();
    editorSupplierAbortRef.current = null;
  }, []);
  useEffect(() => () => { invalidateOrderDetail(); }, [invalidateOrderDetail]);
  /**
   * v2.2.01：切子标签时一并作废上一个子页的在途列表请求（进货单列表 / 供应商列表 / 单据详情）。
   * 旧代码切走后请求仍会跑完：从供货商页返回进货单页时，上一页的慢响应会写回列表与汇总；
   * 反过来在进货单页翻页途中切去供货商，迟到的汇总也会写到已经看不到的页上。
   * 先递增序号再 abort——已发出的请求即使 abort 后仍进 catch，也不会被当成网络异常提示。
   */
  const switchSubTab = useCallback((next: 'orders' | 'suppliers' | 'returns') => {
    // v2.2.08：没有 suppliers.view 时直接拦住供应商子标签（入口按钮也已隐藏）
    if (next === 'suppliers' && !canViewSuppliers) return;
    // v2.2.12：单据子标签（进货单 / 采购退货）需要查看或开单权限，两者皆无时不允许切入
    if (next === 'orders' && !(canViewPurchases || canCreatePurchase)) return;
    if (next === 'returns' && !(canViewPurchases || canCreatePurchase)) return;
    // 点当前已选中的标签：state 不会变、列表 effect 也不会重跑，此时作废在途请求只会把这次加载白扔
    if (next === subTab) return;
    orderListSeq.current += 1;
    orderListAbortRef.current?.abort();
    orderListAbortRef.current = null;
    supplierListSeq.current += 1;
    supplierListAbortRef.current?.abort();
    supplierListAbortRef.current = null;
    invalidateOrderDetail();
    setSubTab(next);
    if (next === 'orders') setPage(1);
    if (next === 'suppliers') setSupPage(1);
  }, [canViewPurchases, canViewSuppliers, canCreatePurchase, invalidateOrderDetail, subTab]);
  // v2.1.96：供应商建档/修改/删除共用的同步闩（见 handleSaveSupplier / handleDeleteSupplier）
  const supplierBusyRef = useRef(false);
  const [savingSupplier, setSavingSupplier] = useState(false);
  const [deletingSupplierId, setDeletingSupplierId] = useState<string | null>(null);

  function updateColumns(next: SalesGridColumnPref[]) {
    setColumns(next);
    savePurchaseGridColumns(next);
  }

  function moveColumn(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= columns.length) return;
    const next = [...columns];
    [next[idx], next[target]] = [next[target], next[idx]];
    updateColumns(next);
  }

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
      savePurchaseGridColumns(latestCols);
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
    activeDragCleanupRef.current = cleanup;
  }

  // 进货单列表
  const [items, setItems] = useState<PurchaseRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [summary, setSummary] = useState({ payableAmount: 0, paidAmount: 0, unpaidAmount: 0 });
  const [orderQ, setOrderQ] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [hideVoided, setHideVoided] = useState(true);
  // v2.1.77：采购列表补齐明细行筛选（商品名称 / 规格 / 货号 / 行备注），
  // 与销售列表一致：输入框只改草稿状态，点「查询」才提交到 submittedOrderFilters。
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [adv, setAdv] = useState({ ...EMPTY_PURCHASE_LIST_ADVANCED_FILTERS });
  const canViewRemark = canFilterPurchaseItemRemark(currentUser);
  const [submittedOrderFilters, setSubmittedOrderFilters] = useState<PurchaseListFilterState>(() => emptyPurchaseListFilterState());

  const [selectedOrder, setSelectedOrder] = useState<PurchaseRow | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [viewingOrder, setViewingOrder] = useState<PurchaseRow | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const viewingOrderIdRef = useRef<string | null>(null);
  viewingOrderIdRef.current = viewingOrder?.id ?? null;
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editingOrderNo, setEditingOrderNo] = useState<string>('');
  const [editingBaseUpdatedAt, setEditingBaseUpdatedAt] = useState<string>('');
  const [conflictState, setConflictState] = useState<{
    open: boolean;
    message: string;
    latestUpdatedAt: string;
    latestOrder: PurchaseRow | null;
  } | null>(null);
  const [comparePhase, setComparePhase] = useState<'viewing_latest' | 'restored_mine' | null>(null);
  const [myPurchaseSnapshot, setMyPurchaseSnapshot] = useState<{
    supplierId: string;
    orderDate: string;
    paidInput: string;
    accountId: string;
    remark: string;
    rows: PurchaseGridRow[];
  } | null>(null);
  const [latestPurchaseCache, setLatestPurchaseCache] = useState<PurchaseRow | null>(null);

  // 供应商列表
  const [suppliers, setSuppliers] = useState<SupplierItem[]>([]);
  const [supTotal, setSupTotal] = useState(0);
  const [supPage, setSupPage] = useState(1);
  const [supPageSize, setSupPageSize] = useState(20);
  const [supTotalPages, setSupTotalPages] = useState(1);
  const [supQ, setSupQ] = useState('');
  const [submittedSupQ, setSubmittedSupQ] = useState('');
  const [totalPayable, setTotalPayable] = useState(0);

  const [supModal, setSupModal] = useState<{
    mode: 'create' | 'edit';
    id?: string;
    name: string;
    contact: string;
    phone: string;
    address: string;
    remark: string;
  } | null>(null);

  // 类 Excel 进货入库单编辑状态
  const [allSuppliers, setAllSuppliers] = useState<SupplierItem[]>([]);
  const [editorSupplierQ, setEditorSupplierQ] = useState('');
  const [editorSupplierPage, setEditorSupplierPage] = useState(1);
  const [editorSupplierTotalPages, setEditorSupplierTotalPages] = useState(1);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }>>([]);
  const [supplierId, setSupplierId] = useState('');
  // v2.1.93：新建进货单的默认日期走业务日（UTC+8）。浏览器本地时区日期在设备时区不是东八区时，
  // 凌晨开单会默认成「前一天」，与服务端按北京时间解析 orderDate 的口径不一致。
  const [orderDate, setOrderDate] = useState(() => formatBusinessDate(new Date()));
  const [rows, setRows] = useState<PurchaseGridRow[]>(() => makeDefaultRows());
  /** v2.1.17 手机明细卡：显示的空行数（电脑表格预置多行空行，手机只露 1 行，点「添加一行商品」再加） */
  const [mobileBlankRows, setMobileBlankRows] = useState(1);
  const [paidInput, setPaidInput] = useState('');
  const [accountId, setAccountId] = useState('');
  const [remark, setRemark] = useState('');
  const initialCreateSupplierId = useRef('');
  const initialCreateOrderDate = useRef('');
  const [saving, setSaving] = useState(false);
  // v2.1.93：同步防重锁——Alt+S 直接调用 handleSavePurchase，绕过了按钮的 disabled，
  // 保存请求返回前连按两次会重复入库（两张进货单、两倍库存与应付）。
  const savingRef = useRef(false);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  // 列表加载失败（503 检索索引已刷新 / 400 条件超长等）：保留当前列表并如实提示，不能静默清空
  const [listError, setListError] = useState<string | null>(null);

  const [activeRowIdx, setActiveRowIdx] = useState<number | null>(null);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<ProductItem[]>([]);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(-1);
  const [variantPicker, setVariantPicker] = useState<{ rowIdx: number; product: ProductItem } | null>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 商品名称输入框失焦后延迟关闭下拉的定时器；新行获得焦点/增删行时必须清掉旧定时器
  const blurCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  /**
   * v2.2.01：卸载时统一作废四路在途请求：进货单列表 / 供应商列表 / 开单页供应商搜索序号 / 商品联想。
   * 旧代码卸载只作废了单据详情，这四路请求切模块或登出后还会跑完并写回已卸载的组件
   * （联想结果、汇总合计、错误提示都会落到已经不在的页面上）。先递增序号再 abort 并置空句柄，
   * 顺手清掉还在等待的 150ms 联想定时器。
   */
  useEffect(() => () => {
    orderListSeq.current += 1;
    orderListAbortRef.current?.abort();
    orderListAbortRef.current = null;
    supplierListSeq.current += 1;
    supplierListAbortRef.current?.abort();
    supplierListAbortRef.current = null;
    editorSupplierSeq.current += 1;
    searchRequestIdRef.current += 1;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = null;
    if (blurCloseTimerRef.current) clearTimeout(blurCloseTimerRef.current);
    blurCloseTimerRef.current = null;
  }, []);

  const hasUnsavedCreateContent = mode === 'create' && (
    rows.some((row) =>
      Boolean(row.productId) || Boolean(row.productName.trim()) || Boolean(row.spec.trim()) ||
      Boolean(row.qty.trim()) || Boolean(row.unitPrice.trim()) || Boolean(row.remark.trim())
    ) || Boolean(paidInput.trim()) || Boolean(remark.trim()) ||
    Boolean(orderDate && initialCreateOrderDate.current && orderDate !== initialCreateOrderDate.current) ||
    Boolean(supplierId && initialCreateSupplierId.current && supplierId !== initialCreateSupplierId.current)
  );

  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedCreateContent);
  }, [hasUnsavedCreateContent, onUnsavedChangesChange]);

  const loadOrders = useCallback(async () => {
    // v2.2.12：没有 purchases.view 时后端必然 403，不该发出这次请求（也不该把错误顶在列表上）
    if (!canViewPurchases) return;
    // v2.1.95：改页/改筛选/改排序时，先发的慢响应后回来会把新条件的列表与汇总覆盖成旧条件的
    const seq = ++orderListSeq.current;
    orderListAbortRef.current?.abort();
    const controller = new AbortController();
    orderListAbortRef.current = controller;
    const params = buildPurchaseListParams({
      page,
      pageSize,
      filters: submittedOrderFilters,
      canViewRemark: canFilterPurchaseItemRemark(currentUser),
    });
    try {
      const res = await fetch(`/api/purchases?${params}`, { signal: controller.signal });
      const d = await res.json().catch(() => null);
      if (seq !== orderListSeq.current) return;
      // 非 2xx 一律如实告知并保留已加载的列表：
      // 503「检索索引已刷新，请重试」/ 400「筛选条件超长」/ 403 都不等于「没有符合条件的单据」
      if (!res.ok) {
        setListError(d?.error || '加载失败，请重试');
        return;
      }
      setListError(null);
      const nextItems: PurchaseRow[] = d?.items || [];
      setItems(nextItems);
      // v2.2.07：底部「商品明细」抽屉的 selectedOrder 同样是旧快照，刷新 / 翻页 / 重新筛选后
      // 数量、付款状态与明细行都不对。每次列表落地按 id 换成新行，不在本页则关掉抽屉。
      setSelectedOrder((prev) => (prev ? nextItems.find((x) => x.id === prev.id) ?? null : null));
      setTotal(d?.total || 0);
      setTotalPages(d?.totalPages || 1);
      setSummary(d?.summary || { payableAmount: 0, paidAmount: 0, unpaidAmount: 0 });
    } catch {
      // 主动 abort 的那次已被后一次请求接管，不当成网络异常
      if (seq !== orderListSeq.current) return;
      setListError('网络异常，加载失败，请重试');
    }
  }, [page, pageSize, submittedOrderFilters, currentUser, canViewPurchases]);

  /** 提交当前草稿条件（顶部搜索框与高级查询面板共用；只读已提交条件，不随输入即时请求） */
  const submitOrderFilters = useCallback(() => {
    setPage(1);
    setSubmittedOrderFilters({ q: orderQ, startDate, endDate, hideVoided, adv: { ...adv } });
  }, [orderQ, startDate, endDate, hideVoided, adv]);

  /** 清空：草稿与已提交条件一起归零，并立即重新加载列表 */
  const resetOrderFilters = useCallback(() => {
    setOrderQ('');
    setStartDate('');
    setEndDate('');
    setHideVoided(true);
    setAdv({ ...EMPTY_PURCHASE_LIST_ADVANCED_FILTERS });
    setPage(1);
    setSubmittedOrderFilters(emptyPurchaseListFilterState());
  }, []);

  const loadSuppliers = useCallback(async () => {
    // v2.2.59：无 suppliers.view 时不发起供应商列表请求，避免 403 弹窗
    if (!canViewSuppliers) return;
    // v2.1.95：供应商列表分页/搜索的请求序号——先发的慢响应后回来会把新页与应付合计盖成旧页
    const seq = ++supplierListSeq.current;
    supplierListAbortRef.current?.abort();
    const controller = new AbortController();
    supplierListAbortRef.current = controller;
    const params = new URLSearchParams({ page: String(supPage), pageSize: String(supPageSize) });
    if (submittedSupQ.trim()) params.set('q', submittedSupQ.trim());
    // v2.1.84：接口报错（5xx / HTML 错误页 / 网络中断）时提示错误并保留当前列表，
    // 不再把 d.items 读成 undefined 而静默清空供应商表与应付合计。
    const result = await fetchJson<{
      items?: SupplierItem[];
      total?: number;
      totalPages?: number;
      totalPayable?: number;
    }>(`/api/suppliers?${params}`, { signal: controller.signal }, '供应商列表加载失败');
    if (seq !== supplierListSeq.current) return;
    if (!result.ok) {
      appAlert(result.error);
      return;
    }
    const d = result.data;
    setSuppliers(d.items || []);
    setSupTotal(d.total || 0);
    setSupTotalPages(d.totalPages || 1);
    setTotalPayable(Number(d.totalPayable || 0));
  }, [supPage, supPageSize, submittedSupQ, canViewSuppliers]);

  useEffect(() => {
    if (subTab === 'orders' && mode === 'list') loadOrders();
  }, [subTab, mode, loadOrders]);

  useEffect(() => {
    if (subTab === 'suppliers' && canViewSuppliers) loadSuppliers();
  }, [subTab, canViewSuppliers, loadSuppliers]);

  async function loadEditorBaseData(signal: AbortSignal, seq: number, selectSupplierId?: string, selectAccountId?: string | null, selectSupplierName?: string, preserveAccountSelection = false) {
    // v2.2.00：开单/改单的基础数据（供应商 + 结算账户）也纳入 orderDetail 的序号与中止句柄。
    // 旧代码两个 fetch 既不接 signal 也不比序号：点了改单又马上查看另一张单时，旧的供应商/账户列表
    // 后回来会把新单的下拉框与默认账户覆盖掉。
    // v2.2.06：全量供应商列表要盖掉开单页的搜索结果，所以一并作废旧序号与在途请求。
    editorSupplierSeq.current += 1;
    editorSupplierAbortRef.current?.abort();
    editorSupplierAbortRef.current = null;
    const ignoreAbort = (err: unknown) => {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return { items: [] };
    };
    try {
      const [supRes, finRes] = await Promise.all([
        // v2.1.91：无 suppliers.view 时不拉供应商（接口 403）；请求失败兜底为空列表，不拖垮结算账户加载
        canViewSuppliers
          ? fetch('/api/suppliers?page=1&pageSize=100', { signal }).then((r) => (r.ok ? r.json() : { items: [] })).catch(ignoreAbort)
          : Promise.resolve({ items: [] }),
        // v2.1.91：仓管没有 `finance.view`，旧的 `/api/finance` 会 403，结算账户下拉框为空
        fetch('/api/finance/accounts?options=1', { signal }).then((r) => (r.ok ? r.json() : { items: [] })).catch(ignoreAbort),
      ]);
      if (seq !== orderDetailSeq.current) return;
      const rawSupList: SupplierItem[] = supRes.items || [];
      const supList: SupplierItem[] =
        selectSupplierId && !rawSupList.some((s) => s.id === selectSupplierId)
          ? [
              ...rawSupList,
              {
                id: selectSupplierId,
                name: selectSupplierName || '当前供应商',
                phone: null,
                contact: null,
                address: null,
                payableBalance: undefined as unknown as number,
                remark: null,
              } as SupplierItem,
            ]
          : rawSupList;
      const accList: Array<{ id: string; name: string }> = finRes.items || [];
      setAllSuppliers(supList);
      setEditorSupplierQ('');
      setEditorSupplierPage(1);
      setEditorSupplierTotalPages(supRes.totalPages || 1);
      setAccounts(accList);
      if (selectSupplierId) {
        setSupplierId(selectSupplierId);
      } else {
        setSupplierId('');
      }
      if (preserveAccountSelection) {
        // v2.2.38：编辑历史进货单时，旧单没有付款账户（accountId=null）就保持“不指定”，
        // 不再自动选中第一个账户，避免保存时凭空产生资金流水。
        setAccountId(selectAccountId || '');
      } else if (selectAccountId) {
        setAccountId(selectAccountId);
      } else if (accList[0]) {
        setAccountId(accList[0].id);
      }
    } catch (err) {
      // 主动 abort（切换/返回列表/卸载）时静默退出，不当成加载失败
      if (err instanceof Error && err.name === 'AbortError') return;
      throw err;
    }
  }

  async function loadEditorSuppliers(q: string, page: number) {
    if (!canViewSuppliers) return;
    // v2.1.95：开单页的供应商搜索框边打边查，旧关键词的响应后回来会把新关键词的下拉框覆盖掉
    // v2.2.06：除了序号再给上一路请求发 abort——旧写法只有序号，请求照样跑完；
    // 离开编辑页（返回列表 / 切子标签 / 卸载）后迟到的响应没人要，还可能弹一个已经无关的失败提示。
    editorSupplierAbortRef.current?.abort();
    const controller = new AbortController();
    editorSupplierAbortRef.current = controller;
    const seq = ++editorSupplierSeq.current;
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: '100' });
      if (q.trim()) params.set('q', q.trim());
      const res = await fetch(`/api/suppliers?${params}`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (seq !== editorSupplierSeq.current) return;
      if (!res.ok) {
        // 加载失败保留原供应商列表，只提示，不清空下拉框
        setToast({ type: 'err', text: data.error || '供应商列表加载失败，请重试' });
        return;
      }
      setAllSuppliers(data.items || []);
      setEditorSupplierPage(data.page || page);
      setEditorSupplierTotalPages(data.totalPages || 1);
    } catch (err) {
      // 主动 abort（新关键词 / 返回列表 / 切标签 / 卸载）时静默退出，不当成加载失败
      if (err instanceof Error && err.name === 'AbortError') return;
      if (seq !== editorSupplierSeq.current) return;
      setToast({ type: 'err', text: '供应商列表加载失败，请检查服务器连接' });
    } finally {
      if (editorSupplierAbortRef.current === controller) editorSupplierAbortRef.current = null;
    }
  }

  async function openCreateOrder() {
    // v2.1.97：开单入口也拿序号——点完开单立刻去查看另一张单时，开单的基础数据加载晚回来不能把查看页改回「开单」模式
    const seq = ++orderDetailSeq.current;
    orderDetailAbortRef.current?.abort();
    const controller = new AbortController();
    orderDetailAbortRef.current = controller;
    setToast(null);
    setFocusedRowKey(null);
    setMobileBlankRows(1);
    setVariantPicker(null);
    setActiveRowIdx(null);
    setSuggestions([]);
    setActiveSuggestionIdx(-1);
    setEditingOrderId(null);
    setEditingOrderNo('');
    setEditingBaseUpdatedAt('');
    setConflictState(null);
    setComparePhase(null);
    setMyPurchaseSnapshot(null);
    setLatestPurchaseCache(null);
    setRows(makeDefaultRows());
    setPaidInput('');
    setRemark('');
    const today = formatBusinessDate(new Date());
    initialCreateOrderDate.current = today;
    initialCreateSupplierId.current = '';
    setOrderDate(today);
    await loadEditorBaseData(controller.signal, seq);
    if (seq !== orderDetailSeq.current) return;
    setMode('create');
  }

  async function openViewOrder(order: PurchaseRow) {
    // v2.1.97：查看与改单同样只让最新一次请求写回
    const seq = ++orderDetailSeq.current;
    orderDetailAbortRef.current?.abort();
    const controller = new AbortController();
    orderDetailAbortRef.current = controller;
    try {
      const res = await fetch(`/api/purchases/${order.id}`, { signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (seq !== orderDetailSeq.current) return;
      if (!res.ok || !d.order) {
        appAlert(d.error || '加载进货单详情失败，请重试');
        return;
      }
      setViewingOrder(d.order);
      setMode('view');
    } catch {
      if (seq !== orderDetailSeq.current) return;
      appAlert('加载进货单详情失败，请检查服务器连接');
    }
  }

  async function openEditOrder(order: PurchaseRow) {
    // v2.1.93：无进货价权限的账号不进改单（接口不下发明细单价，保存会把单价清成 0）
    if (!canSeePurchasePrice) {
      appAlert('没有「查看进货价」权限，不能修改进货单；请联系管理员授予权限');
      return;
    }
    // v2.1.97：改单是把详情写进表单的写操作入口，同样只让最新一次拼接结果生效
    const seq = ++orderDetailSeq.current;
    orderDetailAbortRef.current?.abort();
    const controller = new AbortController();
    orderDetailAbortRef.current = controller;
    setToast(null);
    setFocusedRowKey(null);
    setMobileBlankRows(1);
    setVariantPicker(null);
    setActiveRowIdx(null);
    setSuggestions([]);
    setActiveSuggestionIdx(-1);
    let target: PurchaseRow;
    if (!canViewPurchases) {
      target = order;
    } else {
      try {
        const res = await fetch(`/api/purchases/${order.id}`, { signal: controller.signal });
        const d = await res.json().catch(() => ({}));
        if (seq !== orderDetailSeq.current) return;
        if (!res.ok || !d.order) {
          appAlert(d.error || '加载进货单详情失败，请重试');
          return;
        }
        target = d.order;
      } catch {
        if (seq !== orderDetailSeq.current) return;
        appAlert('加载进货单详情失败，请检查服务器连接');
        return;
      }
    }
    if (target.status === 'VOIDED') {
      appAlert('已作废的进货单不可修改');
      return;
    }
    setEditingOrderId(target.id);
    setEditingOrderNo(target.orderNo);
    setEditingBaseUpdatedAt(target.updatedAt || '');
    setConflictState(null);
    setComparePhase(null);
    setOrderDate(formatBusinessDate(target.orderDate));
    setPaidInput(Number(target.paidAmount) > 0 ? String(target.paidAmount) : '');
    setRemark(target.remark || '');

    const loadedRows: PurchaseGridRow[] = (target.items || []).map((it, idx) => ({
      rowKey: `edit_${it.id}_${idx}`,
      productId: it.productId,
      variantId: it.variantId || null,
      hasMultiSpec: Boolean(it.product?.hasMultiSpec),
      variantOptions: it.product?.variants || [],
      productName: it.productName,
      spec: it.spec || '',
      skuCode: it.skuCode || '',
      barcode: it.product?.variants?.find((v) => v.id === it.variantId)?.barcode || it.product?.barcode || '',
      brand: it.product?.brand || '',
      category: it.product?.category || '',
      supplierName: it.product?.supplierName || '',
      weight: it.product?.weight || '',
      origin: it.product?.origin || '',
      taxCode: resolveLineTaxCode(it),
      productTaxCode: it.product?.taxCode || '',
      customAttrs: (it.product?.customAttrs as Record<string, string>) || {},
      primaryUnit: it.product?.primaryUnit || it.unit || '件',
      multiUnits: it.product?.multiUnits || null,
      unit: it.unit || '件',
      unitRate: Number(it.unitRate || 1),
      unitOptions: buildPurchaseRowUnitOptions(it.product, it.variantId, it.unit || '件', Number(it.unitRate || 1), settings?.enableMultiUnit ?? true),
      basePurchasePrice: Number(it.product?.variants?.find((v) => v.id === it.variantId)?.purchasePrice ?? it.product?.purchasePrice ?? 0),
      qty: String(it.qty),
      // v2.1.93：无 sensitive.purchasePrice 时接口不下发 unitPrice（undefined）→ 判空，不留 "undefined" / 假 0
      unitPrice: String(it.unitPrice ?? ''),
      remark: it.remark || '',
    }));
    setRows(ensureAtLeastSixRows(loadedRows));
    await loadEditorBaseData(controller.signal, seq, target.supplierId, target.accountId, target.supplierName, true);
    if (seq !== orderDetailSeq.current) return;
    setMode('edit');
  }

  async function handleVoidOrder(order: PurchaseRow) {
    if (voidingOrderRef.current) return;
    // v2.1.95：锁在 appConfirm 之前拿——确认框还开着时再点一次作废会弹出第二个框，
    // 两个都确认就是两次作废（库存与应付被回滚两遍）。
    voidingOrderRef.current = true;
    try {
      if (!(await appConfirm(`确定要作废进货单 ${order.orderNo} 吗？系统将在事务中自动回滚入库库存、供应商应付账款与付款资金流水。`))) return;
      setVoidingOrderId(order.id);
      try {
        const res = await fetch(`/api/purchases/${order.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'void' }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '作废进货单失败');
          return;
        }
        if (modeRef.current === 'view' && viewingOrderIdRef.current === order.id) {
          setMode('list');
        }
        loadOrders();
      } catch {
        appAlert('作废进货单失败，请检查服务器连接');
      } finally {
        setVoidingOrderId(null);
      }
    } finally {
      voidingOrderRef.current = false;
    }
  }

  function searchProductsForRow(idx: number, keyword: string) {
    setActiveRowIdx(idx);
    setVariantPicker(null);
    setActiveSuggestionIdx(-1);
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    // v1.38：与销售开单一致——请求编号 + AbortController，弱网下旧关键词的结果不会覆盖新结果
    searchAbortRef.current?.abort();
    const requestId = ++searchRequestIdRef.current;
    const trimmed = keyword.trim();
    searchTimerRef.current = setTimeout(async () => {
      const controller = new AbortController();
      searchAbortRef.current = controller;
      try {
        // v1.50：改用轻量联想接口（只取开单需要的列），选中后行内已有完整的单位/规格/价格信息
        const res = await fetch(`/api/products/quick-price?for=purchase&q=${encodeURIComponent(trimmed)}&limit=15`, { signal: controller.signal });
        const d = await res.json();
        if (requestId !== searchRequestIdRef.current) return;
        setSuggestions(res.ok ? d.items || [] : []);
        setActiveSuggestionIdx(-1);
      } catch {
        if (requestId === searchRequestIdRef.current) {
          setSuggestions([]);
          setActiveSuggestionIdx(-1);
        }
      }
    }, 150);
  }

  function applyProductToRow(idx: number, prod: ProductItem, variant?: ProductVariantItem) {
    // 选中后作废仍在路上的联想请求
    searchRequestIdRef.current += 1;
    searchAbortRef.current?.abort();
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    if (prod.hasMultiSpec && !variant) {
      setVariantPicker({ rowIdx: idx, product: prod });
      return;
    }
    const variantOptions = prod.hasMultiSpec ? (prod.variants || []) : [];
    const basePurchasePrice = Number(variant?.purchasePrice ?? prod.purchasePrice ?? 0);
    const primaryUnit = prod.primaryUnit || '件';
    const unitOptions = getProductOrderUnitOptions(prod, variant, settings?.enableMultiUnit ?? true);
    // v1.39：按商品档案的「开单默认进货单位」带出单位与价格
    const primaryOption = pickDefaultUnitOption(unitOptions, prod.defaultPurchaseUnit);
    setRows((prev) => {
      const next = [...prev];
      next[idx] = {
        ...next[idx],
        productId: prod.id,
        variantId: variant?.id || null,
        hasMultiSpec: Boolean(prod.hasMultiSpec),
        variantOptions,
        productName: prod.name,
        spec: variant?.specName || prod.spec || '',
        skuCode: variant?.skuCode || prod.skuCode || '',
        barcode: primaryOption?.barcode || variant?.barcode || prod.barcode || '',
        brand: prod.brand || '',
        category: prod.category || '',
        supplierName: prod.supplierName || '',
        weight: prod.weight || '',
        origin: prod.origin || '',
        taxCode: variant?.taxCode || prod.taxCode || '',
        productTaxCode: prod.taxCode || '',
        customAttrs: (prod.customAttrs as Record<string, string>) || {},
        primaryUnit,
        multiUnits: prod.multiUnits || null,
        defaultPurchaseUnit: prod.defaultPurchaseUnit || null,
        unit: primaryOption?.unit || primaryUnit,
        unitRate: primaryOption?.rate || 1,
        unitOptions,
        basePurchasePrice,
        qty: next[idx].qty || '1',
        unitPrice: String(getPurchaseUnitPrice(primaryOption, basePurchasePrice)),
      };
      return ensureBlankRowImmediatelyBelow(next, idx, isBlankPurchaseGridRow, makeBlankRow);
    });
    setActiveRowIdx(null);
    setSuggestions([]);
    setActiveSuggestionIdx(-1);
    setVariantPicker(null);
  }

  function choosePurchaseSuggestion(idx: number, prod: ProductItem) {
    if (prod.hasMultiSpec) {
      setVariantPicker({ rowIdx: idx, product: prod });
      return;
    }
    applyProductToRow(idx, prod);
  }

  function handlePurchaseSuggestionKeyDown(event: React.KeyboardEvent<HTMLInputElement>, idx: number) {
    if (suggestions.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveSuggestionIdx((current) => Math.min(current + 1, suggestions.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveSuggestionIdx((current) => Math.max(0, current - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const selected = suggestions[activeSuggestionIdx >= 0 ? activeSuggestionIdx : 0];
      if (selected) choosePurchaseSuggestion(idx, selected);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setActiveRowIdx(null);
      setSuggestions([]);
      setActiveSuggestionIdx(-1);
      setVariantPicker(null);
    }
  }

  function applyVariantToRow(idx: number, variant: ProductVariantItem) {
    const row = rows[idx];
    const basePurchasePrice = Number(variant.purchasePrice ?? row?.basePurchasePrice ?? 0);
    const productSource = { primaryUnit: row?.primaryUnit || '件', multiUnits: row?.multiUnits, purchasePrice: basePurchasePrice };
    const unitOptions = getProductOrderUnitOptions(productSource, variant, settings?.enableMultiUnit ?? true);
    const primaryOption = pickDefaultUnitOption(unitOptions, row?.defaultPurchaseUnit);
    updateRow(idx, {
      variantId: variant.id || null,
      spec: variant.specName,
      skuCode: variant.skuCode || '',
      barcode: primaryOption?.barcode || variant.barcode || '',
      taxCode: variant.taxCode || row?.productTaxCode || '',
      unit: primaryOption?.unit || row?.primaryUnit || '件',
      unitRate: primaryOption?.rate || 1,
      unitOptions,
      basePurchasePrice,
      unitPrice: String(getPurchaseUnitPrice(primaryOption, basePurchasePrice)),
    });
  }

  function updateRow(idx: number, patch: Partial<PurchaseGridRow>) {
    setRows((prev) => ensureBlankRowImmediatelyBelow(
      prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
      idx,
      isBlankPurchaseGridRow,
      makeBlankRow,
    ));
    const blankRowsBefore = rows.slice(0, idx).filter(isBlankPurchaseGridRow).length;
    setMobileBlankRows((visible) => Math.max(visible, blankRowsBefore + 1));
  }

  function addBlankRowBelowFocusedRow(fallbackIndex = -1): number {
    const focusedIndex = rows.findIndex((row) => row.rowKey === focusedRowKey);
    const insertionAfter = focusedIndex >= 0 ? focusedIndex : fallbackIndex;
    const insertionIndex = insertionAfter >= 0 && insertionAfter < rows.length ? insertionAfter + 1 : rows.length;
    const newRow = makeBlankRow(insertionIndex);
    setRows((prev) => insertBlankRowImmediatelyBelow(prev, insertionAfter, newRow));
    setFocusedRowKey(newRow.rowKey);
    const blankRowsBefore = rows.slice(0, insertionIndex).filter(isBlankPurchaseGridRow).length;
    setMobileBlankRows((visible) => Math.max(visible, blankRowsBefore + 1));
    window.requestAnimationFrame(() => {
      const input = Array.from(document.querySelectorAll<HTMLInputElement>('[data-purchase-row-product]'))
        .find((candidate) => candidate.dataset.purchaseRowProduct === newRow.rowKey && candidate.getClientRects().length > 0);
      input?.focus();
    });
    return insertionIndex;
  }

  // 行号列悬停的 + 按钮：在该行正下方插入一个空行，并把焦点移到新行商品名称
  function insertBlankRowBelow(idx: number): number {
    const insertionIndex = Math.min(Math.max(idx + 1, 0), rows.length);
    const newRow = makeBlankRow(insertionIndex);
    // 行下标会变化：清掉旧行残留的失焦关闭定时器，避免关掉新行刚打开的下拉
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    setRows((prev) => insertBlankRowImmediatelyBelow(prev, idx, newRow));
    setFocusedRowKey(newRow.rowKey);
    const blankRowsBefore = rows.slice(0, insertionIndex).filter(isBlankPurchaseGridRow).length;
    setMobileBlankRows((visible) => Math.max(visible, blankRowsBefore + 1));
    window.requestAnimationFrame(() => {
      const input = Array.from(document.querySelectorAll<HTMLInputElement>('[data-purchase-row-product]'))
        .find((candidate) => candidate.dataset.purchaseRowProduct === newRow.rowKey && candidate.getClientRects().length > 0);
      input?.focus();
    });
    return insertionIndex;
  }

  // 行号列悬停的 - 按钮：删除该行；只剩 1 行时由按钮 disabled 拦住（非空行时允许点它清空该行）
  function removeRow(idx: number) {
    setActiveRowIdx(null);
    setVariantPicker(null);
    setSuggestions([]);
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    const removedKey = rows[idx]?.rowKey;
    if (removedKey && removedKey === focusedRowKey) setFocusedRowKey(null);
    setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : [makeBlankRow(0)]));
  }

  const totals = useMemo(() => {
    let totalQty = 0;
    let totalAmount = 0;
    for (const r of rows) {
      if (!r.productName.trim()) continue;
      const q = Number(r.qty) || 0;
      const p = Number(r.unitPrice) || 0;
      totalQty += q;
      totalAmount = round2(totalAmount + round2(round2(q) * round2(p)));
    }
    return {
      totalQty: round2(totalQty),
      totalAmount: round2(totalAmount),
    };
  }, [rows]);

  function applyPurchaseToForm(target: PurchaseRow) {
    setSupplierId(target.supplierId);
    setOrderDate(formatBusinessDate(target.orderDate));
    setPaidInput(Number(target.paidAmount) > 0 ? String(target.paidAmount) : '');
    setAccountId(target.accountId || '');
    setRemark(target.remark || '');
    const loadedRows: PurchaseGridRow[] = (target.items || []).map((it, idx) => ({
      rowKey: `latest_${it.id}_${idx}`,
      productId: it.productId,
      variantId: it.variantId || null,
      hasMultiSpec: Boolean(it.product?.hasMultiSpec),
      variantOptions: it.product?.variants || [],
      productName: it.productName,
      spec: it.spec || '',
      skuCode: it.skuCode || '',
      barcode: it.product?.variants?.find((v) => v.id === it.variantId)?.barcode || it.product?.barcode || '',
      brand: it.product?.brand || '',
      category: it.product?.category || '',
      supplierName: it.product?.supplierName || '',
      weight: it.product?.weight || '',
      origin: it.product?.origin || '',
      taxCode: resolveLineTaxCode(it),
      productTaxCode: it.product?.taxCode || '',
      customAttrs: (it.product?.customAttrs as Record<string, string>) || {},
      primaryUnit: it.product?.primaryUnit || it.unit || '件',
      multiUnits: it.product?.multiUnits || null,
      unit: it.unit || '件',
      unitRate: Number(it.unitRate || 1),
      unitOptions: buildPurchaseRowUnitOptions(it.product, it.variantId, it.unit || '件', Number(it.unitRate || 1), settings?.enableMultiUnit ?? true),
      basePurchasePrice: Number(it.product?.variants?.find((v) => v.id === it.variantId)?.purchasePrice ?? it.product?.purchasePrice ?? 0),
      qty: String(it.qty),
      // v2.1.93：无 sensitive.purchasePrice 时接口不下发 unitPrice（undefined）→ 判空，不留 "undefined" / 假 0
      unitPrice: String(it.unitPrice ?? ''),
      remark: it.remark || '',
    }));
    setRows(ensureAtLeastSixRows(loadedRows));
  }

  function restoreMyPurchaseSnapshot() {
    if (!myPurchaseSnapshot) return;
    setSupplierId(myPurchaseSnapshot.supplierId);
    setOrderDate(myPurchaseSnapshot.orderDate);
    setPaidInput(myPurchaseSnapshot.paidInput);
    setAccountId(myPurchaseSnapshot.accountId);
    setRemark(myPurchaseSnapshot.remark);
    setRows(myPurchaseSnapshot.rows.map((r) => ({ ...r, customAttrs: { ...(r.customAttrs || {}) } })));
    setComparePhase('restored_mine');
  }

  const handleSavePurchase = useCallback(async (forceOverwrite = false) => {
    // v2.1.93：同步防重入——Alt+S 不看按钮的 disabled，请求返回前再按一次会再发一次 POST（重复入库）
    if (savingRef.current) return;
    if (!supplierId) {
      setToast({ type: 'err', text: '请先选择或新建供应商' });
      return;
    }
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const hasAnyInput = Boolean(r.productId || r.productName.trim() || String(r.qty || '').trim() || String(r.unitPrice || '').trim());
      if (!hasAnyInput) continue;
      if (!r.productId) {
        setToast({ type: 'err', text: `第 ${i + 1} 行未从商品下拉中选择有效商品，请重新选择或清空该行` });
        return;
      }
      const qVal = Number(r.qty);
      if (!Number.isFinite(qVal) || qVal <= 0) {
        setToast({ type: 'err', text: `第 ${i + 1} 行进货数量必须大于 0` });
        return;
      }
      const priceStr = String(r.unitPrice ?? '').trim();
      const pVal = priceStr === '' ? 0 : Number(priceStr);
      if (!Number.isFinite(pVal) || pVal < 0) {
        setToast({ type: 'err', text: `第 ${i + 1} 行进货单价无效（不能为负数或非数字）` });
        return;
      }
    }
    const validItems = rows
      .filter((r) => r.productId && Number(r.qty) > 0)
      .map((r) => ({
        productId: r.productId as string,
        variantId: r.variantId,
        productName: r.productName.trim(),
        spec: r.spec || null,
        skuCode: r.skuCode || null,
        unit: r.unit || '件',
        unitRate: Number(r.unitRate || 1),
        qty: Number(r.qty),
        unitPrice: String(r.unitPrice ?? '').trim() === '' ? 0 : Number(r.unitPrice),
        remark: r.remark || null,
      }));

    const missingVariantRow = rows.findIndex((r) => r.productId && Number(r.qty) > 0 && r.hasMultiSpec && !r.variantId);
    if (missingVariantRow >= 0) {
      setToast({ type: 'err', text: `第 ${missingVariantRow + 1} 行是多规格商品，请先选择具体规格/型号` });
      return;
    }

    if (validItems.length === 0) {
      setToast({ type: 'err', text: '请至少从商品下拉中选择一行有效商品并填写进货数量' });
      return;
    }

    savingRef.current = true;
    setSaving(true);
    setToast(null);
    try {
      const isEdit = mode === 'edit' && Boolean(editingOrderId);
      const res = await fetch(isEdit ? `/api/purchases/${editingOrderId}` : '/api/purchases', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supplierId,
          orderDate,
          paidAmount: paidInput.trim() === '' ? 0 : Number(paidInput) || 0,
          accountId: accountId || null,
          remark: remark.trim() || null,
          items: validItems,
          ...(isEdit ? { expectedUpdatedAt: editingBaseUpdatedAt || undefined, forceOverwrite } : {}),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.status === 409 && d.conflict) {
        setMyPurchaseSnapshot({
          supplierId,
          orderDate,
          paidInput,
          accountId,
          remark,
          rows: rows.map((r) => ({ ...r, customAttrs: { ...(r.customAttrs || {}) } })),
        });
        setLatestPurchaseCache(d.latestOrder || null);
        setConflictState({
          open: true,
          message: d.error || '该进货单已被其他设备修改',
          latestUpdatedAt: d.latestUpdatedAt || '',
          latestOrder: d.latestOrder || null,
        });
        return;
      }
      if (!res.ok) {
        setToast({ type: 'err', text: d.error || `进货入库单保存失败（HTTP ${res.status}）` });
        return;
      }
      const savedOrder = d.order as PurchaseRow | undefined;
      if (!savedOrder?.id) {
        setToast({ type: 'err', text: '保存响应未返回单据编号，当前表单已保留' });
        return;
      }
      setConflictState(null);
      setComparePhase(null);
      setSubTab('orders');
      setEditingOrderId(null);
      void loadOrders();
      if (isEdit) {
        setMode('list');
      } else {
        const detail = canViewPurchases
          ? await loadDocumentDetailById('/api/purchases', savedOrder.id, savedOrder)
          : savedOrder;
        setViewingOrder(detail);
        setMode('view');
      }
    } catch {
      setToast({ type: 'err', text: '进货入库单保存失败，请检查服务器连接' });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [supplierId, rows, orderDate, paidInput, accountId, remark, mode, editingOrderId, editingBaseUpdatedAt, loadOrders, canViewPurchases]);

  useEffect(() => {
    if (mode !== 'create' && mode !== 'edit') return;
    function onKey(e: KeyboardEvent) {
      if (!containerRef.current || containerRef.current.closest('[hidden]')) return;
      if (e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSavePurchase();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, handleSavePurchase]);

  async function handleSaveSupplier(e: React.FormEvent) {
    e.preventDefault();
    // v2.1.96：`savingSupplier` 是 state，同一 tick 的两次提交拦不住——双击「保存」会 POST 出两个同名供应商。
    if (!supModal || supplierBusyRef.current) return;
    supplierBusyRef.current = true;
    setSavingSupplier(true);
    try {
      const isEdit = supModal.mode === 'edit' && supModal.id;
      const res = await fetch('/api/suppliers', {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(isEdit ? { id: supModal.id } : {}),
          name: supModal.name.trim(),
          contact: supModal.contact.trim() || null,
          phone: supModal.phone.trim() || null,
          address: supModal.address.trim() || null,
          remark: supModal.remark.trim() || null,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '保存供应商失败');
        return;
      }
      const createdId = d.supplier?.id;
      setSupModal(null);
      if (mode === 'create' || mode === 'edit') {
        // v2.2.00：基础数据重拉也要带上当前单据的 signal 与序号；已离开编辑页（句柄已中止/置空）就不再写回
        const detailController = orderDetailAbortRef.current;
        if (detailController && !detailController.signal.aborted) {
          await loadEditorBaseData(detailController.signal, orderDetailSeq.current, createdId, accountId);
        }
      }
      if (subTab === 'suppliers') {
        await loadSuppliers();
      }
    } catch {
      appAlert('保存供应商失败，请检查服务器连接');
    } finally {
      supplierBusyRef.current = false;
      setSavingSupplier(false);
    }
  }

  async function handleDeleteSupplier(s: SupplierItem) {
    // v2.1.96：确认框之前就上锁。旧代码先 `await appConfirm` 再 setDeletingSupplierId，
    // 确认框开着时能弹出第二个框，两个都确认就是两次 DELETE。
    if (supplierBusyRef.current) return;
    supplierBusyRef.current = true;
    try {
      if (!(await appConfirm(`确定要删除供应商「${s.name}」吗？`))) return;
      setDeletingSupplierId(s.id);
      const res = await fetch(`/api/suppliers?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '删除失败');
        return;
      }
      loadSuppliers();
    } catch {
      appAlert('删除供应商失败，请检查服务器连接');
    } finally {
      supplierBusyRef.current = false;
      setDeletingSupplierId(null);
    }
  }

  function renderViewCell(col: SalesGridColumnPref, it: PurchaseOrderItemRow) {
    const p = it.product;
    const matchedVariant = it.variantId ? p?.variants?.find((v) => v.id === it.variantId) : undefined;
    const variantImage = matchedVariant?.image ?? null;
    const lineBarcode = matchedVariant?.barcode || it.barcode || p?.barcode || '';
    if (col.key === 'productName') {
      return (
        <div className="flex items-center gap-2 min-w-0">
          <ProductThumb src={variantImage || p?.images?.[0]} alt={it.productName} size="sm" />
          <div className="min-w-0">
            <div className="font-medium text-slate-900 truncate">{it.productName}</div>
            {lineBarcode && <div className="text-[11px] leading-tight text-slate-400 font-mono truncate">{lineBarcode}</div>}
          </div>
        </div>
      );
    }
    if (col.key === 'spec') return <span className="text-slate-600">{it.spec || '--'}</span>;
    if (col.key === 'skuCode') return <span className="font-mono text-slate-600">{it.skuCode || '--'}</span>;
    if (col.key === 'barcode') return <span className="font-mono text-slate-600">{lineBarcode || '--'}</span>;
    if (col.key === 'brand') return <span className="text-slate-600">{p?.brand || '--'}</span>;
    if (col.key === 'category') return <span className="text-slate-600">{p?.category || '--'}</span>;
    if (col.key === 'supplierName') return <span className="text-slate-600">{p?.supplierName || '--'}</span>;
    if (col.key === 'weight') return <span className="text-slate-600">{p?.weight || '--'}</span>;
    if (col.key === 'origin') return <span className="text-slate-600">{p?.origin || '--'}</span>;
    if (col.key === 'taxCode') return <span className="font-mono text-slate-600">{resolveLineTaxCode(it) || '--'}</span>;
    if (col.key === 'unit') return <span>{it.unit}</span>;
    if (col.key === 'qty') return <span className="font-mono">{it.qty}</span>;
    if (col.key === 'unitPrice') return <span className="font-mono">{fmtMaskedMoney(it.unitPrice)}</span>;
    if (col.key === 'amount') return <span className="font-mono font-semibold text-slate-900">{fmtMaskedMoney(it.amount)}</span>;
    if (col.key === 'remark') return <span className="text-slate-500">{it.remark || ''}</span>;
    if (col.key.startsWith('attr:')) {
      const attrName = col.key.slice(5);
      return <span className="text-slate-600">{p?.customAttrs?.[attrName] || '--'}</span>;
    }
    return '--';
  }

  /** 商品名称搜索框 + 候选下拉（电脑表格单元格与 v2.1.17 手机明细卡共用） */
  function renderPurchaseNameField(row: PurchaseGridRow, idx: number) {
    return (
      <>
          <input
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={activeRowIdx === idx && suggestions.length > 0}
            aria-controls={`purchase-product-listbox-${idx}`}
            aria-activedescendant={activeRowIdx === idx && activeSuggestionIdx >= 0 ? `purchase-product-option-${idx}-${activeSuggestionIdx}` : undefined}
            value={row.productName}
            data-purchase-row-product={row.rowKey}
            placeholder={idx === 0 ? '输入商品名 / 简拼 / 条码搜索...' : ''}
            onFocus={() => searchProductsForRow(idx, row.productName)}
            onBlur={() => {
              if (blurCloseTimerRef.current) clearTimeout(blurCloseTimerRef.current);
              blurCloseTimerRef.current = setTimeout(() => {
                blurCloseTimerRef.current = null;
                setActiveRowIdx((cur) => (cur === idx ? null : cur));
              }, 180);
            }}
            onChange={(e) => {
              const val = e.target.value;
              updateRow(idx, {
                productName: val,
                productId: null,
                variantId: null,
                hasMultiSpec: false,
                variantOptions: [],
                primaryUnit: '',
                multiUnits: null,
                unit: '',
                unitRate: 1,
                unitOptions: [],
                basePurchasePrice: 0,
                ...(val.trim() === '' ? { qty: '', unitPrice: '', spec: '', skuCode: '', barcode: '', brand: '', category: '', supplierName: '', weight: '', origin: '', taxCode: '', customAttrs: {}, remark: '' } : {}),
              });
              searchProductsForRow(idx, val);
            }}
            onKeyDown={(e) => handlePurchaseSuggestionKeyDown(e, idx)}
            className="w-full h-9 px-2 bg-transparent focus:bg-brand-50/30 focus:outline-hidden"
          />
          <MobileScanButton compact label={`第 ${idx + 1} 行扫码选商品`} onScan={(code) => { searchProductsForRow(idx, code); }} />
          {activeRowIdx === idx && suggestions.length > 0 && (
            <div id={`purchase-product-listbox-${idx}`} role="listbox" className="absolute left-0 top-9 z-40 w-[440px] max-w-[calc(100vw-2rem)] max-h-60 overflow-auto bg-white border border-slate-200 rounded-sm shadow-xl divide-y divide-slate-100">
              {suggestions.map((prod, suggestionIdx) => {
                const activeVariants = prod.hasMultiSpec && prod.variants ? prod.variants.filter((v) => !v.isDisabled) : [];
                const isActiveSuggestion = activeSuggestionIdx === suggestionIdx;
                if (prod.hasMultiSpec) {
                  if (variantPicker?.rowIdx === idx && variantPicker.product.id === prod.id) {
                    return (
                      <div key={`${prod.id}_purchase_variants`}>
                        <div className="px-3 py-2 bg-slate-50 flex items-center justify-between">
                          <div className="font-medium text-slate-700 truncate">{prod.name}<span className="ml-1.5 text-xs text-slate-500">{prod.specLabel || '规格'}</span></div>
                          <button type="button" onMouseDown={(e) => { e.preventDefault(); setVariantPicker(null); }} className="text-xs text-brand-600 hover:underline shrink-0">返回商品</button>
                        </div>
                        {activeVariants.length === 0 ? (
                          <div className="px-3 py-2 text-xs text-slate-400">该商品没有可入库的启用规格</div>
                        ) : activeVariants.map((v, vIdx) => (
                          <button
                            key={`${prod.id}_${v.id || vIdx}`}
                            type="button"
                            onMouseDown={(e) => { e.preventDefault(); applyProductToRow(idx, prod, v); }}
                            className="w-full px-3 py-2 text-left hover:bg-brand-50 border-t border-slate-100 flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-slate-800 truncate">{v.specName}</div>
                              <div className="text-[11px] text-slate-400 truncate">型号:{v.skuCode || '-'} · 条码:{v.barcode || '-'} · 库存:{v.stockQty}{prod.primaryUnit}</div>
                            </div>
                            <div className="text-right font-mono shrink-0"><div className="text-brand-600 font-semibold">{canSeePurchasePrice ? `进价 ¥${fmtMoney(v.purchasePrice ?? prod.purchasePrice ?? 0)}` : '—'}</div></div>
                          </button>
                        ))}
                      </div>
                    );
                  }
                  return (
                    <button
                      key={prod.id}
                      id={`purchase-product-option-${idx}-${suggestionIdx}`}
                      type="button"
                      role="option"
                      aria-selected={isActiveSuggestion}
                      onMouseDown={(e) => { e.preventDefault(); setVariantPicker({ rowIdx: idx, product: prod }); }}
                      className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 ${isActiveSuggestion ? 'bg-brand-50' : 'hover:bg-brand-50'}`}
                    >
                      <div className="min-w-0"><div className="font-medium text-slate-800 truncate">{prod.name}</div><div className="text-[11px] text-slate-400">规格名称：{prod.specLabel || '规格'} · {activeVariants.length} 个可选规格</div></div>
                      <span className="text-xs text-brand-600 shrink-0">选择型号 ›</span>
                    </button>
                  );
                }
                return (
                  <button
                    key={prod.id}
                    id={`purchase-product-option-${idx}-${suggestionIdx}`}
                    type="button"
                    role="option"
                    aria-selected={isActiveSuggestion}
                    onMouseDown={(e) => { e.preventDefault(); applyProductToRow(idx, prod); }}
                    className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 ${isActiveSuggestion ? 'bg-brand-50' : 'hover:bg-brand-50'}`}
                  >
                    <div className="min-w-0"><div className="font-medium text-slate-800 truncate">{prod.name}</div><div className="text-[11px] text-slate-400">{prod.spec ? `规格: ${prod.spec}` : '默认规格'}{prod.barcode ? ` · 条码: ${prod.barcode}` : ''} · 库存: {prod.stockQty} {prod.primaryUnit}</div></div>
                    <div className="text-right shrink-0"><div className="font-mono font-semibold text-brand-600">{canSeePurchasePrice ? `进价 ¥${fmtMoney(prod.purchasePrice ?? 0)}` : '—'}</div></div>
                  </button>
                );
              })}
            </div>
          )}
      </>
    );
  }

  function renderEditorCell(col: SalesGridColumnPref, row: PurchaseGridRow, idx: number, lineAmt: number, lockAfterProduct: boolean) {
    const locked = lockAfterProduct;
    if (col.key === 'productName') {
      return (
        <td key={col.key} className="p-0 relative">
          {renderPurchaseNameField(row, idx)}
        </td>
      );
    }
    if (col.key === 'spec') {
      if (row.hasMultiSpec) {
        return (
          <td key={col.key} className="p-0">
            <select
              value={row.variantId || ''}
              disabled={locked}
              onChange={(e) => {
                const variant = row.variantOptions.find((v) => v.id === e.target.value);
                if (variant) applyVariantToRow(idx, variant);
                else {
                  const baseUnits = getProductOrderUnitOptions({ primaryUnit: row.primaryUnit || '件', multiUnits: row.multiUnits, purchasePrice: 0 }, null, settings?.enableMultiUnit ?? true);
                  updateRow(idx, { variantId: null, spec: '', skuCode: '', barcode: '', taxCode: row.productTaxCode || '', unit: row.primaryUnit || '件', unitRate: 1, unitOptions: baseUnits, basePurchasePrice: 0, unitPrice: '0' });
                }
              }}
              className="w-full h-9 px-1 bg-transparent focus:bg-brand-50/30 focus:outline-hidden text-slate-600"
            >
              <option value="">-- 选择具体规格 --</option>
              {row.variantOptions.map((variant) => (
                <option key={variant.id || variant.specName} value={variant.id || ''} disabled={Boolean(variant.isDisabled && variant.id !== row.variantId)}>
                  {variant.specName}{variant.skuCode ? ` · ${variant.skuCode}` : ''}{variant.isDisabled ? '（已停用）' : ''}
                </option>
              ))}
            </select>
          </td>
        );
      }
      return <td key={col.key} className="p-0"><input value={row.spec} disabled={locked} onChange={(e) => updateRow(idx, { spec: e.target.value })} className="w-full h-9 px-2 bg-transparent focus:bg-brand-50/30 focus:outline-hidden text-slate-600" /></td>;
    }
    if (col.key === 'skuCode') {
      return <td key={col.key} className="p-0"><input value={row.skuCode} disabled={locked} onChange={(e) => updateRow(idx, { skuCode: e.target.value })} className="w-full h-9 px-2 bg-transparent focus:bg-brand-50/30 focus:outline-hidden font-mono text-slate-600" /></td>;
    }
    if (col.key === 'unit') {
      if (!row.productId) return <td key={col.key} className="p-0"><input value={row.unit} readOnly placeholder="选择商品" className="w-full h-9 px-1 bg-transparent text-center text-slate-400" /></td>;
      return <td key={col.key} className="p-0">
        <select
          aria-label={`第 ${idx + 1} 行进货单位`}
          value={row.unit}
          disabled={locked}
          onChange={(e) => {
            const option = row.unitOptions.find((item) => item.unit === e.target.value);
            if (!option) return;
            updateRow(idx, { unit: option.unit, unitRate: option.rate, unitPrice: String(getPurchaseUnitPrice(option, row.basePurchasePrice)), barcode: option.barcode || '' });
          }}
          className="w-full h-9 px-1 bg-transparent focus:bg-brand-50/30 focus:outline-hidden text-center"
        >
          {row.unitOptions.map((option) => <option key={`${option.unit}_${option.rate}`} value={option.unit}>{option.unit}{option.rate !== 1 ? `（${option.rate} ${row.primaryUnit}）` : ''}</option>)}
        </select>
      </td>;
    }
    if (col.key === 'qty') {
      return <td key={col.key} className="p-0"><input type="number" step="any" value={row.qty} disabled={locked} onChange={(e) => updateRow(idx, { qty: e.target.value })} className="w-full h-9 px-2 bg-transparent focus:bg-brand-50/30 focus:outline-hidden text-right font-mono" /></td>;
    }
    if (col.key === 'unitPrice') {
      return <td key={col.key} className="p-0"><input type="number" step="any" value={row.unitPrice} disabled={locked} onChange={(e) => updateRow(idx, { unitPrice: e.target.value })} className="w-full h-9 px-2 bg-transparent focus:bg-brand-50/30 focus:outline-hidden text-right font-mono" /></td>;
    }
    if (col.key === 'amount') {
      return <td key={col.key} className="px-2 text-right font-mono font-medium text-slate-800">{row.productName.trim() ? fmtMoney(lineAmt) : ''}</td>;
    }
    if (col.key === 'remark') {
      return <td key={col.key} className="p-0"><input value={row.remark} disabled={locked} onChange={(e) => updateRow(idx, { remark: e.target.value })} className="w-full h-9 px-2 bg-transparent focus:bg-brand-50/30 focus:outline-hidden text-slate-500" /></td>;
    }
    // 只读商品扩展属性列
    let roVal = '';
    if (col.key === 'barcode') roVal = row.barcode;
    else if (col.key === 'brand') roVal = row.brand;
    else if (col.key === 'category') roVal = row.category;
    else if (col.key === 'supplierName') roVal = row.supplierName;
    else if (col.key === 'weight') roVal = row.weight;
    else if (col.key === 'origin') roVal = row.origin;
    else if (col.key === 'taxCode') roVal = row.taxCode;
    else if (col.key.startsWith('attr:')) roVal = row.customAttrs[col.key.slice(5)] || '';
    return <td key={col.key} className="px-2 text-slate-500 truncate">{roVal}</td>;
  }

  const colConfigModal = showColModal && (
    <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
        <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
          <span className="font-semibold text-sm">自定义显示列与顺序（开单与查看同步）</span>
          <button type="button" onClick={() => setShowColModal(false)}><X className="w-4 h-4" /></button>
        </div>
        <div className="p-4 space-y-2 max-h-[65vh] overflow-y-auto">
          {columns.map((col, idx) => (
            <div key={col.key} className="flex items-center justify-between py-1.5 px-2.5 rounded-sm border border-slate-100 hover:bg-slate-50">
              <label className="inline-flex items-center gap-2 cursor-pointer flex-1">
                <input
                  type="checkbox"
                  disabled={col.locked}
                  checked={col.visible}
                  onChange={(e) =>
                    updateColumns(columns.map((c) => (c.key === col.key ? { ...c, visible: e.target.checked } : c)))
                  }
                  className="accent-brand-500"
                />
                <span className={col.locked ? 'font-semibold text-slate-800' : 'text-slate-700'}>
                  {col.label}
                  {col.locked && <span className="ml-1 text-[10px] text-slate-400 font-normal">（必显）</span>}
                </span>
              </label>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => moveColumn(idx, -1)}
                  className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30"
                  title="上移"
                >
                  <ArrowUp className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  disabled={idx === columns.length - 1}
                  onClick={() => moveColumn(idx, 1)}
                  className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30"
                  title="下移"
                >
                  <ArrowDown className="w-3 h-3" />
                </button>
              </div>
            </div>
          ))}
        </div>
        <div className="px-4 py-3 border-t flex items-center justify-between bg-slate-50">
          <button
            type="button"
            onClick={() => updateColumns(buildDefaultPurchaseGridColumns(settings))}
            className="text-slate-600 hover:text-brand-600 flex items-center gap-1"
          >
            <RotateCcw className="w-3.5 h-3.5" /> 恢复默认列宽与顺序
          </button>
          <button
            type="button"
            onClick={() => setShowColModal(false)}
            className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );

  const selectedSupplier = allSuppliers.find((s) => s.id === supplierId) || null;

  // ============================================================================
  // 视图 A：查看进货单详情页（完整对标图 41：导出PDF / 分享 / 打印预览 / 齿轮自定义列 / 拖动列宽）
  // ============================================================================
  if (mode === 'view' && viewingOrder) {
    const isVoided = viewingOrder.status === 'VOIDED';
    return (
      <div className="flex flex-col h-full bg-white text-sm">
        <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-white">
          <div className="flex flex-wrap items-center gap-4 text-slate-700 text-xs">
            <button
              type="button"
              onClick={() => { invalidateOrderDetail(); setMode('list'); }}
              className="px-2.5 py-1 rounded-sm border border-slate-300 hover:border-brand-500 flex items-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> 返回列表
            </button>
            {!isVoided && canEditPurchaseOrder && (
              <button type="button" onClick={() => openEditOrder(viewingOrder)} className="flex items-center gap-1 hover:text-brand-600">
                <Edit2 className="w-4 h-4 text-brand-500" /> 修改
              </button>
            )}
            {!isVoided && canVoidPurchase && (
              <button type="button" disabled={voidingOrderId === viewingOrder.id} onClick={() => handleVoidOrder(viewingOrder)} className="flex items-center gap-1 hover:text-red-600 disabled:opacity-50">
                <Ban className="w-4 h-4 text-red-500" /> {voidingOrderId === viewingOrder.id ? '作废中...' : '作废'}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => { setPrintMode('share'); setPrintTarget(viewingOrder); }}
              className="px-3.5 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-slate-700 flex items-center gap-1.5"
            >
              <Share2 className="w-4 h-4" /> 分享
            </button>
            <button
              type="button"
              onClick={() => { setPrintMode('print'); setPrintTarget(viewingOrder); }}
              className="px-4 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1.5"
            >
              <Printer className="w-4 h-4" /> 打印/预览
            </button>
          </div>
        </div>

        <div className="flex-1 min-w-0 overflow-auto p-3 sm:p-6 space-y-5">
          <div className="relative flex items-center justify-center">
            <div className="text-center">
              <h1 className="text-xl font-bold text-slate-800">进货入库单</h1>
              <div className="mt-1.5">
                {isVoided ? (
                  <span className="px-2.5 py-0.5 text-xs rounded-sm border border-slate-300 bg-slate-100 text-slate-500">已作废</span>
                ) : viewingOrder.paymentStatus === 'PAID' ? (
                  <span className="px-2.5 py-0.5 text-xs rounded-sm border border-emerald-400 text-emerald-700 bg-emerald-50">已结清</span>
                ) : viewingOrder.paymentStatus === 'PARTIAL' ? (
                  <span className="px-2.5 py-0.5 text-xs rounded-sm border border-amber-400 text-amber-700 bg-amber-50">部分结清</span>
                ) : (
                  <span className="px-2.5 py-0.5 text-xs rounded-sm border border-red-300 text-red-600 bg-red-50">未结清</span>
                )}
              </div>
            </div>
            <div className="absolute right-0 top-1 text-xs text-slate-600 font-mono">
              单据编号：{viewingOrder.orderNo}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 text-xs text-slate-700 pt-2">
            <div>供应商：<span className="font-semibold text-slate-900">{viewingOrder.supplierName}</span></div>
            <div>进货日期：<span className="font-mono">{formatBusinessDate(viewingOrder.orderDate)}</span></div>
            <div>制单人：<span>{viewingOrder.creatorName || '-'}</span></div>
            <div>付款账户：<span>{viewingOrder.account?.name || '-'}</span></div>
          </div>

          <div className="border border-slate-200 rounded-sm overflow-x-auto overscroll-x-contain">
            <table className="min-w-[760px] sm:min-w-0 w-full text-left border-collapse text-xs table-fixed">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <tr className="divide-x divide-slate-300/80">
                  <th className="py-2.5 px-2 text-center w-12">
                    <button
                      type="button"
                      onClick={() => setShowColModal(true)}
                      title="自定义显示列与顺序（开单与查看同步）"
                      className="text-brand-600 hover:text-brand-700 inline-flex items-center justify-center"
                    >
                      <Settings className="w-3.5 h-3.5" />
                    </button>
                  </th>
                  {visibleColumns.map((col) => (
                    <CspStyled as="th"
                      key={col.key}
                      data-col-key={col.key}
                      cssStyle={{ width: `${col.widthPx}px` }}
                      className={`py-2.5 px-2.5 relative select-none ${
                        ['qty', 'unitPrice', 'amount'].includes(col.key)
                          ? 'text-right'
                          : col.key === 'unit'
                            ? 'text-center'
                            : 'text-left'
                      }`}
                    >
                      <span className="truncate block">{col.label}</span>
                      {visibleColumns[visibleColumns.length - 1]?.key !== col.key && (
                        <span
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            startColResize(col.key, e);
                          }}
                          title="左右拖动调整相邻两列宽度（其他列不动）"
                          className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-brand-500/60"
                        />
                      )}
                    </CspStyled>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(viewingOrder.items || []).map((it) => (
                  <tr key={it.id} className="divide-x divide-slate-100 hover:bg-slate-50/50">
                    <td className="py-1.5 px-2 text-center text-slate-400 font-mono">{it.lineNo}</td>
                    {visibleColumns.map((col) => (
                      <td
                        key={col.key}
                        className={`py-1.5 px-2.5 truncate ${
                          ['qty', 'unitPrice', 'amount'].includes(col.key)
                            ? 'text-right'
                            : col.key === 'unit'
                              ? 'text-center'
                              : 'text-left'
                        }`}
                      >
                        {renderViewCell(col, it)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-[#f7f9fb] border-t border-slate-200 font-semibold text-xs text-slate-800">
                <tr className="divide-x divide-slate-200">
                  <td className="py-2 px-2 text-center text-slate-600">合计</td>
                  {visibleColumns.map((col) => {
                    if (col.key === 'qty') {
                      return (
                        <td key={col.key} className="py-2 px-2.5 text-right font-mono text-slate-900">
                          {viewingOrder.totalQty}
                        </td>
                      );
                    }
                    if (col.key === 'amount') {
                      return (
                        <td key={col.key} className="py-2 px-2.5 text-right font-mono text-slate-900">
                          ¥{fmtMoney(viewingOrder.payableAmount)}
                        </td>
                      );
                    }
                    return <td key={col.key} className="py-2 px-2.5" />;
                  })}
                </tr>
              </tfoot>
            </table>
            <div className="bg-white px-4 py-2 border-t border-slate-200 flex items-center justify-between text-xs">
              <button
                type="button"
                onClick={() => setShowColModal(true)}
                className="text-slate-500 hover:text-brand-600 flex items-center gap-1"
              >
                <Settings className="w-3.5 h-3.5" /> 自定义列/顺序（与开单同步）
              </button>
            </div>
          </div>

          <div className="space-y-2 text-xs text-slate-700 pt-1">
            <div className="flex flex-wrap gap-6">
              <span>应付金额：<b className="text-base font-mono text-brand-600">¥{fmtMoney(viewingOrder.payableAmount)}</b></span>
              <span>本次实付：<b className="font-mono text-emerald-600">¥{fmtMoney(viewingOrder.paidAmount)}</b></span>
              <span>挂应付欠款：<b className="font-mono text-red-600">{canSeeUnpaidAmount && viewingOrder.unpaidAmount != null ? `¥${fmtMoney(viewingOrder.unpaidAmount)}` : '***'}</b></span>
            </div>
            <div>备注：<span className="text-slate-600">{viewingOrder.remark || '无'}</span></div>
          </div>
        </div>

        {colConfigModal}
        {printTarget && (
          <PrintOrderModal
            order={toPrintableOrder(printTarget)}
            settings={settings || null}
            initialMode={printMode}
            docTypeOverride="PURCHASE_ORDER"
            onClose={() => setPrintTarget(null)}
          />
        )}
      </div>
    );
  }

  // ============================================================================
  // 视图 B：类 Excel 新增 / 修改进货入库单（含自定义列/顺序与鼠标拖动列宽）
  // ============================================================================
  if (mode === 'create' || mode === 'edit') {
    const isEdit = mode === 'edit';
    return (
      // v2.2.09：`containerRef` 原先绑在视图 C（列表）根节点上，编辑态时那段 DOM 并不在树上，
      // `containerRef.current` 要么为 null 要么指向隐藏的列表容器，导致 Alt+S 被 `closest('[hidden]')`
      // 判定为不可见而失效。改绑到本视图（新增/修改）根容器，键盘守卫才能正确判定当前可见性。
      <div ref={containerRef} className="flex flex-col h-full bg-white text-xs">
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-white">
          <div className="flex flex-col sm:flex-row sm:flex-wrap items-start sm:items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => { invalidateOrderDetail(); setMode('list'); }}
              className="px-2.5 py-1 rounded-sm border border-slate-300 hover:border-brand-500 text-slate-600 flex items-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> 返回列表
            </button>
            <h2 className="text-base font-bold text-slate-800">
              {isEdit ? `修改进货入库单 (${editingOrderNo})` : '新增进货入库单'}
            </h2>
          </div>
          <span className="text-slate-400">
            单价自动带出商品「进货价」，保存后自动更新库存、最新进货价与移动加权成本
          </span>
        </div>

        <ConflictCompareBanner
          phase={comparePhase}
          latestUpdatedAt={conflictState?.latestUpdatedAt || editingBaseUpdatedAt}
          saving={saving}
          onRestoreMine={restoreMyPurchaseSnapshot}
          onViewLatestAgain={() => {
            if (latestPurchaseCache) {
              applyPurchaseToForm(latestPurchaseCache);
              if (conflictState?.latestUpdatedAt) setEditingBaseUpdatedAt(conflictState.latestUpdatedAt);
              setComparePhase('viewing_latest');
            }
          }}
          onForceOverwrite={() => handleSavePurchase(true)}
          onDismiss={() => setComparePhase(null)}
        />

        {toast && (
          <div
            className={`px-4 py-2 text-xs flex items-center gap-1.5 border-b ${
              toast.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{toast.text}</span>
          </div>
        )}

        <div className="flex-1 min-w-0 overflow-auto p-3 sm:p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 min-w-0">
              <span className="text-slate-600 font-medium">供应商</span>
              {canViewSuppliers && (
                <input
                  type="search"
                  value={editorSupplierQ}
                  onChange={(e) => {
                    const q = e.target.value;
                    setEditorSupplierQ(q);
                    void loadEditorSuppliers(q, 1);
                  }}
                  onKeyDown={onEnterKeyDown(() => void loadEditorSuppliers(editorSupplierQ, 1))}
                  placeholder="搜索全部供应商..."
                  aria-label="搜索供应商"
                  className="h-8 w-44 px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                />
              )}
              <select
                value={supplierId}
                onChange={(e) => setSupplierId(e.target.value)}
                required
                aria-label="选择供应商"
                className="h-8 min-w-[240px] px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
              >
                <option value="">-- 请选择供应商 --</option>
                {allSuppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {canViewSuppliers && (
                <>
                  <button type="button" disabled={editorSupplierPage <= 1} onClick={() => void loadEditorSuppliers(editorSupplierQ, editorSupplierPage - 1)} className="h-8 px-2 border border-slate-300 rounded-sm disabled:opacity-40">上一页</button>
                  <span className="text-xs text-slate-500">{editorSupplierPage}/{editorSupplierTotalPages}</span>
                  <button type="button" disabled={editorSupplierPage >= editorSupplierTotalPages} onClick={() => void loadEditorSuppliers(editorSupplierQ, editorSupplierPage + 1)} className="h-8 px-2 border border-slate-300 rounded-sm disabled:opacity-40">下一页</button>
                </>
              )}
              {canManageSuppliers && <button
                type="button"
                onClick={() =>
                  setSupModal({ mode: 'create', name: '', contact: '', phone: '', address: '', remark: '' })
                }
                className="h-8 px-2.5 border border-brand-500 text-brand-600 hover:bg-brand-50 rounded-sm font-medium flex items-center gap-0.5"
              >
                <Plus className="w-3.5 h-3.5" /> 新建
              </button>}
              {selectedSupplier && typeof selectedSupplier.payableBalance === 'number' && (
                canSeeSupplierDebt ? <span className="px-2 py-1 rounded-sm bg-slate-100 text-slate-600 font-mono">
                  当前应付欠款：¥{fmtMoney(selectedSupplier.payableBalance)}
                </span> : null
              )}
            </div>

            <label className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <span className="text-slate-600">单据日期</span>
              <input
                type="date"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
                className="h-8 px-2 border border-slate-300 rounded-sm"
              />
            </label>
          </div>

          {/* v2.1.17 手机网页（<768px）进货开单紧凑明细卡：商品名称 / 规格 / 单位 / 数量 / 进货价 / 金额 / 备注 */}
          <div className="md:hidden space-y-2.5" data-mobile-purchase-lines>
            {rows.map((row, idx) => {
              // 手机上只显示已填写的行 + 前 mobileBlankRows 个空行（电脑表格的预置空行不占屏）
              if (!row.productName.trim() && rows.slice(0, idx).filter((r) => !r.productName.trim()).length >= mobileBlankRows) return null;
              const lineAmt = round2(round2(Number(row.qty) || 0) * round2(Number(row.unitPrice) || 0));
              const fieldCls = 'w-full min-w-0 h-11 px-2 border border-slate-300 rounded-sm bg-white text-sm';
              const showRemark = visibleColumns.some((c) => c.key === 'remark');
              const mobileLocked = !row.productName.trim();
              return (
                <div key={row.rowKey} data-grid-row-key={row.rowKey} onFocusCapture={() => setFocusedRowKey(row.rowKey)} className={`min-w-0 border border-slate-200 rounded-lg p-3 bg-slate-50/50 space-y-1.5${mobileLocked ? ' jh-locked-fields' : ''}`}>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-slate-400 font-mono shrink-0">{idx + 1}</span>
                    <div className="relative min-w-0 flex-1 flex items-center bg-white border border-slate-300 rounded-sm">
                      {renderPurchaseNameField(row, idx)}
                    </div>
                    <button
                      type="button"
                      onClick={() => setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : [makeBlankRow(0)]))}
                      className="min-w-11 min-h-11 shrink-0 inline-flex items-center justify-center text-red-500"
                      aria-label={`删除第 ${idx + 1} 行商品`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-1.5">
                    <label className="min-w-0 block">
                      <span className="block text-[11px] leading-4 text-slate-400">规格</span>
                      {row.hasMultiSpec ? (
                        <select
                          aria-label={`第 ${idx + 1} 行规格`}
                          value={row.variantId || ''}
                          disabled={mobileLocked}
                          onChange={(e) => {
                            const variant = row.variantOptions.find((v) => v.id === e.target.value);
                            if (variant) applyVariantToRow(idx, variant);
                            else {
                              const baseUnits = getProductOrderUnitOptions({ primaryUnit: row.primaryUnit || '件', multiUnits: row.multiUnits, purchasePrice: 0 }, null, settings?.enableMultiUnit ?? true);
                              updateRow(idx, { variantId: null, spec: '', skuCode: '', barcode: '', taxCode: row.productTaxCode || '', unit: row.primaryUnit || '件', unitRate: 1, unitOptions: baseUnits, basePurchasePrice: 0, unitPrice: '0' });
                            }
                          }}
                          className={fieldCls}
                        >
                          <option value="">-- 选择规格 --</option>
                          {row.variantOptions.map((variant) => (
                            <option key={variant.id || variant.specName} value={variant.id || ''} disabled={Boolean(variant.isDisabled && variant.id !== row.variantId)}>
                              {variant.specName}{variant.isDisabled ? '（已停用）' : ''}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input aria-label={`第 ${idx + 1} 行规格`} value={row.spec} placeholder="—" disabled={mobileLocked} onChange={(e) => updateRow(idx, { spec: e.target.value })} className={`${fieldCls} truncate`} />
                      )}
                    </label>
                    <label className="min-w-0 block">
                      <span className="block text-[11px] leading-4 text-slate-400">单位</span>
                      {row.productId && row.unitOptions.length > 1 ? (
                        <select
                          aria-label={`第 ${idx + 1} 行进货单位`}
                          value={row.unit}
                          disabled={mobileLocked}
                          onChange={(e) => {
                            const option = row.unitOptions.find((item) => item.unit === e.target.value);
                            if (!option) return;
                            updateRow(idx, { unit: option.unit, unitRate: option.rate, unitPrice: String(getPurchaseUnitPrice(option, row.basePurchasePrice)), barcode: option.barcode || '' });
                          }}
                          className={`${fieldCls.replace('px-2', 'px-1')} text-center`}
                        >
                          {row.unitOptions.map((option) => <option key={`${option.unit}_${option.rate}`} value={option.unit}>{option.unit}{option.rate !== 1 ? `(×${option.rate})` : ''}</option>)}
                        </select>
                      ) : (
                        <input aria-label={`第 ${idx + 1} 行进货单位`} value={row.unit} readOnly placeholder="—" className={`${fieldCls} text-center bg-slate-50 text-slate-600`} />
                      )}
                    </label>
                  </div>
                  <div className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)_minmax(0,1.15fr)] gap-1.5">
                    <label className="min-w-0 block">
                      <span className="block text-[11px] leading-4 text-slate-400">数量</span>
                      <input type="number" step="any" inputMode="decimal" aria-label={`第 ${idx + 1} 行数量`} value={row.qty} disabled={mobileLocked} onChange={(e) => updateRow(idx, { qty: e.target.value })} className={`${fieldCls} font-mono text-right`} />
                    </label>
                    <label className="min-w-0 block">
                      <span className="block text-[11px] leading-4 text-slate-400">进货价</span>
                      <input type="number" step="any" inputMode="decimal" aria-label={`第 ${idx + 1} 行进货价`} value={row.unitPrice} disabled={mobileLocked} onChange={(e) => updateRow(idx, { unitPrice: e.target.value })} className={`${fieldCls} font-mono text-right`} />
                    </label>
                    <div className="min-w-0">
                      <span className="block text-[11px] leading-4 text-slate-400">金额</span>
                      <div data-mobile-line-amount className="h-11 px-2 flex items-center justify-end font-mono font-semibold text-brand-600 bg-white border border-slate-200 rounded-sm text-sm overflow-hidden whitespace-nowrap">
                        ¥{fmtMoney(lineAmt)}
                      </div>
                    </div>
                  </div>
                  {showRemark && (
                    <label className="min-w-0 block">
                      <span className="block text-[11px] leading-4 text-slate-400">备注</span>
                      <input aria-label={`第 ${idx + 1} 行备注`} value={row.remark} disabled={mobileLocked} onChange={(e) => updateRow(idx, { remark: e.target.value })} className={fieldCls} />
                    </label>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              onClick={() => {
                const visibleBlankIndices = rows.flatMap((row, idx) => isBlankPurchaseGridRow(row) && rows.slice(0, idx).filter(isBlankPurchaseGridRow).length < mobileBlankRows ? [idx] : []);
                const fallbackIndex = visibleBlankIndices[visibleBlankIndices.length - 1] ?? rows.length - 1;
                addBlankRowBelowFocusedRow(fallbackIndex);
              }}
              className="w-full py-2 border border-dashed border-brand-500 text-brand-600 rounded-sm text-xs font-medium"
            >
              + 添加一行商品
            </button>
          </div>

          <div className="hidden md:block border border-slate-200 rounded-sm overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs table-fixed jh-order-grid">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <tr className="divide-x divide-slate-300/80">
                  <th className="p-0 py-2 text-center w-[56px]">
                    <button
                      type="button"
                      onClick={() => setShowColModal(true)}
                      title="自定义显示列与顺序"
                      className="text-brand-600 hover:text-brand-700 inline-flex items-center justify-center"
                    >
                      <Settings className="w-3.5 h-3.5" />
                    </button>
                  </th>
                  {visibleColumns.map((col) => (
                    <CspStyled as="th"
                      key={col.key}
                      data-col-key={col.key}
                      cssStyle={{ width: `${col.widthPx}px` }}
                      className={`py-2 px-2 relative select-none ${
                        ['qty', 'unitPrice', 'amount'].includes(col.key)
                          ? 'text-right'
                          : col.key === 'unit'
                            ? 'text-center'
                            : 'text-left'
                      }`}
                    >
                      <span className="truncate block">
                        {col.label}
                        {col.key === 'productName' && (
                          <span className="ml-1 font-normal text-slate-400">拼音/规格/扫条码</span>
                        )}
                      </span>
                      {visibleColumns[visibleColumns.length - 1]?.key !== col.key && (
                        <span
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            startColResize(col.key, e);
                          }}
                          title="左右拖动调整相邻两列宽度（其他列不动）"
                          className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-brand-500/60"
                        />
                      )}
                    </CspStyled>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {rows.map((row, idx) => {
                  const lineAmt = round2(round2(Number(row.qty) || 0) * round2(Number(row.unitPrice) || 0));
                  return (
                    <tr key={row.rowKey} data-grid-row-key={row.rowKey} onFocusCapture={() => setFocusedRowKey(row.rowKey)} className="divide-x divide-slate-200 hover:bg-slate-50/40">
                      <td className="jh-row-num-cell relative p-0 text-center text-slate-400 font-mono">
                        <span className="jh-row-num">{idx + 1}</span>
                        <span className="jh-row-actions items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => insertBlankRowBelow(idx)}
                            className="jh-row-action-btn jh-row-action-add"
                            title="在此行下方插入一行"
                            aria-label={`在第 ${idx + 1} 行下方插入一行`}
                          >
                            <Plus className="w-3 h-3" strokeWidth={2.75} />
                          </button>
                          <button
                            type="button"
                            disabled={rows.length <= 1 && isBlankPurchaseGridRow(row)}
                            onClick={() => removeRow(idx)}
                            className="jh-row-action-btn jh-row-action-del"
                            title={rows.length > 1 ? '删除该行' : isBlankPurchaseGridRow(row) ? '至少保留一行' : '清空该行'}
                            aria-label={rows.length > 1 ? `删除第 ${idx + 1} 行` : isBlankPurchaseGridRow(row) ? '至少保留一行' : `清空第 ${idx + 1} 行`}
                          >
                            <Minus className="w-3 h-3" strokeWidth={2.75} />
                          </button>
                        </span>
                      </td>
                      {visibleColumns.map((col) => renderEditorCell(col, row, idx, lineAmt, !row.productName.trim() && col.key !== 'productName'))}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="bg-[#f7f9fb] border-t border-slate-200 font-semibold text-xs text-slate-800">
                <tr className="divide-x divide-slate-200">
                  <td className="py-2 px-2 text-center text-slate-600">合计</td>
                  {visibleColumns.map((col) => {
                    if (col.key === 'qty') {
                      return (
                        <td key={col.key} className="py-2 px-2 text-right font-mono text-slate-900">
                          {totals.totalQty}
                        </td>
                      );
                    }
                    if (col.key === 'amount') {
                      return (
                        <td key={col.key} className="py-2 px-2 text-right font-mono text-slate-900">
                          ¥{fmtMoney(totals.totalAmount)}
                        </td>
                      );
                    }
                    return <td key={col.key} className="py-2 px-2" />;
                  })}
                </tr>
              </tfoot>
            </table>
          </div>

          <div className="space-y-3 pt-1">
            <div className="flex items-center gap-3">
              <span className="w-16 text-slate-700 font-semibold">本单应付</span>
              <span className="text-xl font-bold text-brand-500 font-mono">
                {fmtMoney(totals.totalAmount)}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="w-16 text-slate-700 font-semibold">本次实付</span>
              <input
                type="number"
                step="any"
                placeholder="留空即 0（全额挂应付账款）"
                value={paidInput}
                onChange={(e) => setPaidInput(e.target.value)}
                className="w-48 h-8 px-2 border border-slate-300 rounded-sm font-mono focus:border-brand-500 focus:outline-hidden"
              />
              <select
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                className="h-8 px-2 border border-slate-300 rounded-sm bg-white"
              >
                <option value="">不指定付款账户</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setPaidInput(totals.totalAmount.toFixed(2))}
                className="text-brand-600 hover:underline"
              >
                填入全额
              </button>
            </div>

            <div className="flex items-start gap-3 max-w-2xl">
              <span className="w-16 text-slate-600 pt-1.5">备注</span>
              <input
                value={remark}
                onChange={(e) => setRemark(e.target.value)}
                placeholder="请输入进货备注（如批次号、物流信息等）"
                className="flex-1 h-8 px-2.5 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
              />
            </div>
          </div>
        </div>

        <div className="px-3 sm:px-4 py-2.5 border-t border-slate-200 bg-white flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={() => {
              setRows(makeDefaultRows());
              setPaidInput('');
              setRemark('');
            }}
            className="min-h-11 sm:min-h-0 px-4 py-1.5 border border-slate-300 rounded-sm text-slate-600 hover:bg-slate-50"
          >
            清空
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => handleSavePurchase(false)}
            className="min-h-11 sm:min-h-0 px-6 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
          >
            {saving ? '保存中...' : isEdit ? '保存修改 (Alt+S)' : '确认入库 (Alt+S)'}
          </button>
        </div>

        {colConfigModal}
        <ConflictResolutionModal
          open={Boolean(conflictState?.open)}
          latestUpdatedAt={conflictState?.latestUpdatedAt || ''}
          message={conflictState?.message || ''}
          saving={saving}
          onLoadLatest={() => {
            if (conflictState?.latestOrder) {
              applyPurchaseToForm(conflictState.latestOrder);
              if (conflictState.latestUpdatedAt) setEditingBaseUpdatedAt(conflictState.latestUpdatedAt);
              setComparePhase('viewing_latest');
            }
            setConflictState((prev) => (prev ? { ...prev, open: false } : null));
          }}
          onForceOverwrite={() => {
            setConflictState((prev) => (prev ? { ...prev, open: false } : null));
            handleSavePurchase(true);
          }}
          onCancel={() => setConflictState((prev) => (prev ? { ...prev, open: false } : null))}
        />
        {supModal && (
          <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
            <form onSubmit={handleSaveSupplier} className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
              <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
                <span className="font-semibold text-sm">新增供应商</span>
                <button type="button" onClick={() => setSupModal(null)}><X className="w-4 h-4" /></button>
              </div>
              <div className="p-5 space-y-3">
                <label className="block space-y-1">
                  <span className="text-slate-600">供应商名称 *</span>
                  <input required value={supModal.name} onChange={(e) => setSupModal({ ...supModal, name: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-slate-600">联系人</span>
                    <input value={supModal.contact} onChange={(e) => setSupModal({ ...supModal, contact: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-600">联系电话</span>
                    <input value={supModal.phone} onChange={(e) => setSupModal({ ...supModal, phone: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-slate-600">地址</span>
                  <input value={supModal.address} onChange={(e) => setSupModal({ ...supModal, address: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-600">备注</span>
                  <input value={supModal.remark} onChange={(e) => setSupModal({ ...supModal, remark: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <div className="flex justify-end gap-2 pt-2 border-t">
                  <button type="button" onClick={() => setSupModal(null)} className="px-4 py-1.5 border rounded-sm">取消</button>
                  <button type="submit" disabled={savingSupplier} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">{savingSupplier ? '保存中...' : '保存供应商'}</button>
                </div>
              </div>
            </form>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // 视图 C：进货管理主列表（顶部双标签：进货入库单 / 供应商管理）
  // ============================================================================
  return (
    <div className="flex flex-col h-full bg-white text-xs">
      <div className="px-3 sm:px-4 pt-2.5 border-b border-slate-200 flex flex-wrap items-center gap-x-5 gap-y-1 bg-white">
        {(canViewPurchases || canCreatePurchase) && (
        <button
          type="button"
          onClick={() => switchSubTab('orders')}
          className={`pb-2.5 text-sm font-medium flex items-center gap-1.5 border-b-2 transition ${
            subTab === 'orders'
              ? 'border-brand-500 text-brand-600'
              : 'border-transparent text-slate-500 hover:text-slate-700'
          }`}
        >
          <FileText className="w-4 h-4" /> 进货入库单
        </button>
        )}
        {canViewSuppliers && (
          <button
            type="button"
            onClick={() => switchSubTab('suppliers')}
            className={`pb-2.5 text-sm font-medium flex items-center gap-1.5 border-b-2 transition ${
              subTab === 'suppliers'
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <Building2 className="w-4 h-4" /> 供应商管理
          </button>
        )}
        {(canViewPurchases || canCreatePurchase) && (
        <button
          type="button"
          onClick={() => switchSubTab('returns')}
          className={`pb-2.5 text-sm font-medium flex items-center gap-1.5 border-b-2 transition ${
            subTab === 'returns'
              ? 'border-brand-500 text-brand-600'
              : 'border-transparent text-slate-500 hover:text-slate-700'
          }`}
        >
          <RotateCcw className="w-4 h-4" /> 采购退货
        </button>
        )}
      </div>
      {subTab === 'returns' ? <PurchaseReturnManager currentUser={currentUser} /> : subTab === 'orders' ? (
        <>
          <div className="p-3 border-b border-slate-200 space-y-2.5 min-w-0">
            {canViewPurchases && (<>
            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-600">单据日期</span>
                <input type="date" value={startDate} onChange={(e) => { const v = e.target.value; setStartDate(v); if (v && endDate && v > endDate) setEndDate(v); setPage(1); }} onKeyDown={onEnterKeyDown(submitOrderFilters)} className="h-8 px-2 border border-slate-300 rounded-sm" />
                <span className="text-slate-400">至</span>
                <input type="date" value={endDate} onChange={(e) => { const v = e.target.value; setEndDate(v); if (v && startDate && v < startDate) setStartDate(v); setPage(1); }} onKeyDown={onEnterKeyDown(submitOrderFilters)} className="h-8 px-2 border border-slate-300 rounded-sm" />
                <label className="inline-flex items-center gap-1.5 ml-2 cursor-pointer text-slate-700">
                  <input type="checkbox" checked={hideVoided} onChange={(e) => setHideVoided(e.target.checked)} className="accent-brand-500" />
                  <span>隐藏作废单据</span>
                </label>
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 min-w-0">
                <div className="flex w-full sm:w-auto min-w-0">
                  <div className="relative flex-1 sm:flex-none min-w-0">
                    <input
                      value={orderQ}
                      onChange={(e) => setOrderQ(e.target.value)}
                      onKeyDown={onEnterKeyDown(submitOrderFilters)}
                      placeholder="进货单号 / 供应商 / 商品"
                      className="w-full sm:w-60 min-w-0 h-11 sm:h-8 pl-2.5 pr-7 border border-slate-300 rounded-l focus:border-brand-500 focus:outline-hidden"
                    />
                    <SearchClearButton
                      visible={Boolean(orderQ)}
                      onClear={() => {
                        setOrderQ('');
                        setPage(1);
                        setSubmittedOrderFilters({ q: '', startDate, endDate, hideVoided, adv: { ...adv } });
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={submitOrderFilters}
                    title="按当前条件查询"
                    className="min-h-11 sm:min-h-0 px-3 bg-brand-500 text-white rounded-r flex items-center justify-center shrink-0"
                  >
                    <Search className="w-3.5 h-3.5" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="text-left text-slate-600 hover:text-brand-600 flex items-center gap-0.5 min-h-11 sm:min-h-0"
                >
                  高级查询
                  {showAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            {showAdvanced && (
              <div className="p-3 bg-slate-50/80 rounded-sm border border-slate-200 space-y-2.5 text-xs">
                {/* 采购单据/明细筛选：商品名称解析为商品 ID，规格 / 货号 / 单据备注 / 行备注为密文列，按同一行明细求交集；单据备注与行备注按权限渲染 */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
                  <label className="flex items-center gap-1.5">
                    <span className="w-14 text-right text-slate-600 shrink-0">商品名称</span>
                    <AdvancedSearchInput
                      placeholder="商品名称 / 简拼 / 条码"
                      value={adv.productName}
                      onChange={(e) => setAdv({ ...adv, productName: e.target.value })}
                      onClear={() => setAdv({ ...adv, productName: '' })}
                      clearLabel="清除商品名称"
                      onKeyDown={onEnterKeyDown(submitOrderFilters)}
                      inputClassName="h-11 sm:h-8"
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="w-14 text-right text-slate-600 shrink-0">规格</span>
                    <AdvancedSearchInput
                      placeholder="请输入规格搜索"
                      value={adv.spec}
                      onChange={(e) => setAdv({ ...adv, spec: e.target.value })}
                      onClear={() => setAdv({ ...adv, spec: '' })}
                      clearLabel="清除规格"
                      onKeyDown={onEnterKeyDown(submitOrderFilters)}
                      inputClassName="h-11 sm:h-8"
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="w-14 text-right text-slate-600 shrink-0">货号</span>
                    <AdvancedSearchInput
                      placeholder="请输入货号"
                      value={adv.skuCode}
                      onChange={(e) => setAdv({ ...adv, skuCode: e.target.value })}
                      onClear={() => setAdv({ ...adv, skuCode: '' })}
                      clearLabel="清除货号"
                      onKeyDown={onEnterKeyDown(submitOrderFilters)}
                      inputClassName="h-11 sm:h-8"
                    />
                  </label>
                  {canViewRemark && (
                    <label className="flex items-center gap-1.5">
                      <span className="w-14 text-right text-slate-600 shrink-0">单据备注</span>
                      <AdvancedSearchInput
                        placeholder="单据备注关键字"
                        value={adv.remark}
                        onChange={(e) => setAdv({ ...adv, remark: e.target.value })}
                        onClear={() => setAdv({ ...adv, remark: '' })}
                        clearLabel="清除单据备注"
                        onKeyDown={onEnterKeyDown(submitOrderFilters)}
                        inputClassName="h-11 sm:h-8"
                      />
                    </label>
                  )}
                  {canViewRemark && (
                    <label className="flex items-center gap-1.5">
                      <span className="w-14 text-right text-slate-600 shrink-0">行备注</span>
                      <AdvancedSearchInput
                        placeholder="明细行备注关键字"
                        value={adv.itemRemark}
                        onChange={(e) => setAdv({ ...adv, itemRemark: e.target.value })}
                        onClear={() => setAdv({ ...adv, itemRemark: '' })}
                        clearLabel="清除行备注"
                        onKeyDown={onEnterKeyDown(submitOrderFilters)}
                        inputClassName="h-11 sm:h-8"
                      />
                    </label>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={resetOrderFilters}
                    className="min-h-11 sm:min-h-0 px-4 h-11 sm:h-8 border border-slate-300 hover:border-brand-500 rounded-sm bg-white text-slate-700"
                  >
                    清空
                  </button>
                  <button
                    type="button"
                    onClick={submitOrderFilters}
                    className="min-h-11 sm:min-h-0 px-5 h-11 sm:h-8 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium"
                  >
                    查询
                  </button>
                </div>
              </div>
            )}
            </>)}

            <div data-mobile-toolbar className="flex flex-row flex-wrap items-stretch sm:items-center gap-2">
              {canCreatePurchase && <button
                type="button"
                onClick={openCreateOrder}
                className="min-h-11 sm:min-h-0 flex items-center justify-center gap-1 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
              >
                <Plus className="w-3.5 h-3.5" /> 新增进货入库单
              </button>}
              {canViewSuppliers && (
                <button
                  type="button"
                  onClick={() => switchSubTab('suppliers')}
                  className="min-h-11 sm:min-h-0 flex items-center justify-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-slate-700"
                >
                  <Building2 className="w-3.5 h-3.5" /> 管理供应商
                </button>
              )}
            </div>
          </div>

          {listError && (
            <div role="alert" className="flex items-center gap-2 px-3 py-2 border-b border-red-200 bg-red-50 text-xs text-red-700">
              <span className="flex-1 break-all">{listError}</span>
              <button type="button" onClick={() => void loadOrders()} className="shrink-0 underline hover:text-red-800">
                重试
              </button>
            </div>
          )}

          <div className="flex-1 min-w-0 overflow-auto">
            <div className="w-full overflow-x-auto overscroll-x-contain">
            <table className="erp-list-table min-w-[900px] w-full text-left border-collapse text-xs">
              <thead className="bg-[#f2f5f9] text-slate-600 sticky top-0 z-10 border-b border-slate-200">
                <tr className="divide-x divide-slate-300/80">
                  <th className="py-2 px-2 text-center w-10">#</th>
                  <th className="py-2 px-2">进货日期</th>
                  <th className="py-2 px-2">进货单号</th>
                  <th className="py-2 px-2">供应商</th>
                  <th className="py-2 px-2 text-right">总数量</th>
                  <th className="py-2 px-2 text-right">应付金额</th>
                  <th className="py-2 px-2 text-right">本次实付</th>
                  <th className="py-2 px-2 text-right">挂应付欠款</th>
                  <th className="py-2 px-2">付款状态</th>
                  <th className="py-2 px-2">备注</th>
                  <th className="py-2 px-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.length === 0 ? (
                  <tr><td colSpan={11} className="py-10 text-center text-slate-400">{canViewPurchases ? (listError ? '加载失败，请点上方的「重试」' : '暂无符合条件的进货入库单') : canCreatePurchase ? '当前账号无查看进货历史权限，可通过上方按钮新增进货入库单' : '当前账号无查看进货历史权限'}</td></tr>
                ) : (
                  items.map((r, idx) => {
                    const isVoided = r.status === 'VOIDED';
                    const isSelected = selectedOrder?.id === r.id;
                    return (
                      <tr
                        key={r.id}
                        onClick={() => {
                          setSelectedOrder(r);
                          setDrawerOpen(true);
                        }}
                        className={`cursor-pointer ${isSelected ? 'bg-brand-50/40' : 'hover:bg-slate-50'} ${isVoided ? 'opacity-50 line-through' : ''}`}
                      >
                        <td className="py-2 px-2 text-center text-slate-400">{(page - 1) * pageSize + idx + 1}</td>
                        <td className="py-2 px-2 whitespace-nowrap">{formatBusinessDate(r.orderDate)}</td>
                        <td className="py-2 px-2 font-mono text-brand-600 font-medium whitespace-nowrap">
                          <button type="button" onClick={(e) => { e.stopPropagation(); openViewOrder(r); }} className="hover:underline">
                            {r.orderNo}
                          </button>
                        </td>
                        <td className="py-2 px-2 font-medium text-slate-800">{r.supplierName}</td>
                        <td className="py-2 px-2 text-right font-mono">{r.totalQty}</td>
                        <td className="py-2 px-2 text-right font-mono">{fmtMoney(r.payableAmount)}</td>
                        <td className="py-2 px-2 text-right font-mono text-emerald-600">{fmtMoney(r.paidAmount)}</td>
                        <td className="py-2 px-2 text-right font-mono text-red-600 font-medium">{canSeeUnpaidAmount && r.unpaidAmount != null ? fmtMoney(r.unpaidAmount) : '***'}</td>
                        <td className="py-2 px-2">
                          {r.paymentStatus === 'PAID' ? (
                            <span className="text-emerald-600">已结清</span>
                          ) : r.paymentStatus === 'PARTIAL' ? (
                            <span className="text-amber-600">部分结清</span>
                          ) : (
                            <span className="text-red-500">未结清</span>
                          )}
                        </td>
                        <td className="py-2 px-2 max-w-[160px] truncate text-slate-500">{r.remark || ''}</td>
                        <td className="py-2 px-2 text-right text-brand-600" onClick={(e) => e.stopPropagation()}>
                          {/* v2.1.21：操作列固定右侧；「打印」移到查看详情里 */}
                          <span className="erp-op-actions">
                            <button type="button" onClick={() => openViewOrder(r)} className="hover:underline">查看</button>
                            {!isVoided && (
                              <>
                                {canEditPurchaseOrder && <button type="button" onClick={() => openEditOrder(r)} className="hover:underline">修改</button>}
                                <button type="button" onClick={() => { setPrintMode('share'); setPrintTarget(r); }} className="hover:underline">分享</button>
                                {canVoidPurchase && <button type="button" disabled={voidingOrderId === r.id} onClick={() => handleVoidOrder(r)} className="text-red-500 hover:underline disabled:opacity-50">{voidingOrderId === r.id ? '作废中...' : '作废'}</button>}
                              </>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {canViewPurchases && (
                <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold text-xs sticky bottom-0">
                  <tr>
                    <td colSpan={5} className="py-2 px-3">合计（当前筛选条件）</td>
                    <td className="py-2 px-2 text-right font-mono">{fmtMoney(summary.payableAmount)}</td>
                    <td className="py-2 px-2 text-right font-mono text-emerald-700">{fmtMoney(summary.paidAmount)}</td>
                    <td className="py-2 px-2 text-right font-mono text-red-600">{canSeeUnpaidAmount && summary.unpaidAmount != null ? fmtMoney(summary.unpaidAmount) : '***'}</td>
                    <td colSpan={2} />
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
            </div>
          </div>

          <PaginationBar
            page={page}
            pageSize={pageSize}
            total={total}
            totalPages={totalPages}
            onPageChange={setPage}
            onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
          />

          <div className="border-t border-slate-200 bg-slate-50">
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setDrawerOpen((v) => !v)}
                className="px-4 py-1 text-xs text-slate-600 hover:text-brand-600 flex items-center gap-1 bg-white border-x border-b border-slate-200 rounded-b shadow-xs"
              >
                <span>商品明细 {selectedOrder ? `(${selectedOrder.orderNo})` : ''}</span>
                {drawerOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
              </button>
            </div>
            {drawerOpen && (
              <div className="p-3 max-h-52 overflow-auto bg-white border-t border-slate-200">
                {!selectedOrder ? (
                  <div className="text-center text-xs text-slate-400 py-4">请点击上方列表中的任意一行进货单预览商品明细</div>
                ) : (
                  <table className="erp-list-table min-w-[720px] w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-100 text-slate-600">
                      <tr>
                        <th className="py-1.5 px-2">序号</th>
                        <th className="py-1.5 px-2">商品名称</th>
                        <th className="py-1.5 px-2">规格</th>
                        <th className="py-1.5 px-2">条形码</th>
                        <th className="py-1.5 px-2 text-right">数量</th>
                        <th className="py-1.5 px-2">单位</th>
                        <th className="py-1.5 px-2 text-right">进货价</th>
                        <th className="py-1.5 px-2 text-right">金额</th>
                        <th className="py-1.5 px-2">备注</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(selectedOrder.items || []).map((it) => (
                        <tr key={it.id}>
                          <td className="py-1.5 px-2">{it.lineNo}</td>
                          <td className="py-1.5 px-2 font-medium">{it.productName}</td>
                          <td className="py-1.5 px-2 text-slate-500">{it.spec || '-'}</td>
                          <td className="py-1.5 px-2 text-slate-500">{it.barcode || '-'}</td>
                          <td className="py-1.5 px-2 text-right font-mono">{it.qty}</td>
                          <td className="py-1.5 px-2">{it.unit}</td>
                          <td className="py-1.5 px-2 text-right font-mono">{canSeePurchasePrice && it.unitPrice != null ? `¥${fmtMoney(it.unitPrice)}` : '***'}</td>
                          <td className="py-1.5 px-2 text-right font-mono font-semibold">{canSeePurchasePrice && it.amount != null ? `¥${fmtMoney(it.amount)}` : '***'}</td>
                          <td className="py-1.5 px-2 text-slate-400">{it.remark || ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="p-3 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 min-w-0">
            <div className="flex flex-col sm:flex-row sm:flex-wrap items-start sm:items-center gap-2 sm:gap-3 min-w-0">
              {canManageSuppliers && <button
                type="button"
                onClick={() =>
                  setSupModal({ mode: 'create', name: '', contact: '', phone: '', address: '', remark: '' })
                }
                className="flex items-center gap-1 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
              >
                <Plus className="w-3.5 h-3.5" /> 新增供应商
              </button>}
              {canSeeSupplierDebt && <span className="px-2.5 py-1 rounded-sm bg-red-50 border border-red-200 text-red-700 font-medium">
                当前筛选累计应付欠款：¥{fmtMoney(totalPayable)}
              </span>}
            </div>

            <div className="flex w-full sm:w-auto min-w-0">
              <div className="relative flex-1 sm:flex-none min-w-0">
                <input
                  value={supQ}
                  onChange={(e) => setSupQ(e.target.value)}
                  onKeyDown={onEnterKeyDown(() => { setSupPage(1); setSubmittedSupQ(supQ); })}
                  placeholder="供应商名称 / 拼音简拼 / 联系人"
                  className="w-full sm:w-60 min-w-0 h-11 sm:h-8 pl-2.5 pr-7 border border-slate-300 rounded-l focus:border-brand-500 focus:outline-hidden"
                />
                <SearchClearButton
                  visible={Boolean(supQ)}
                  onClear={() => {
                    setSupQ('');
                    setSupPage(1);
                    setSubmittedSupQ('');
                  }}
                />
              </div>
              <button
                type="button"
                onClick={() => { setSupPage(1); setSubmittedSupQ(supQ); }}
                className="min-h-11 sm:min-h-0 px-3 bg-brand-500 text-white rounded-r flex items-center justify-center shrink-0"
              >
                <Search className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="flex-1 min-w-0 overflow-auto">
            <div className="w-full overflow-x-auto overscroll-x-contain">
            <table className="min-w-[720px] w-full text-left border-collapse text-xs">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <tr className="divide-x divide-slate-300/80">
                  <th className="py-2 px-3">供应商名称</th>
                  <th className="py-2 px-2">联系人</th>
                  <th className="py-2 px-2">联系电话</th>
                  <th className="py-2 px-2">地址</th>
                  <th className="py-2 px-2 text-right">当前应付欠款</th>
                  <th className="py-2 px-2">备注</th>
                  <th className="py-2 px-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {suppliers.length === 0 ? (
                  <tr><td colSpan={7} className="py-10 text-center text-slate-400">{canManageSuppliers ? '暂无供应商，请点击左上角「新增供应商」' : '暂无供应商'}</td></tr>
                ) : (
                  suppliers.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50">
                      <td className="py-2 px-3 font-medium text-slate-800">{s.name}</td>
                      <td className="py-2 px-2 text-slate-600">{s.contact || '-'}</td>
                      <td className="py-2 px-2 font-mono text-slate-600">{s.phone || '-'}</td>
                      <td className="py-2 px-2 text-slate-600">{s.address || '-'}</td>
                      <td className="py-2 px-2 text-right font-mono font-semibold text-red-600">
                        {canSeeSupplierDebt ? `¥${fmtMoney(s.payableBalance)}` : '—'}
                      </td>
                      <td className="py-2 px-2 text-slate-500">{s.remark || ''}</td>
                      <td className="py-2 px-2 text-right"><span className="erp-op-actions">
                        {canManageSuppliers ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                setSupModal({
                                  mode: 'edit',
                                  id: s.id,
                                  name: s.name,
                                  contact: s.contact || '',
                                  phone: s.phone || '',
                                  address: s.address || '',
                                  remark: s.remark || '',
                                })
                              }
                              className="text-brand-600 hover:underline"
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              disabled={deletingSupplierId === s.id}
                              onClick={() => handleDeleteSupplier(s)}
                              className="text-red-500 hover:underline disabled:opacity-50"
                            >
                              {deletingSupplierId === s.id ? '删除中...' : '删除'}
                            </button>
                          </>
                        ) : '—'}
                      </span></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            </div>
          </div>

          <PaginationBar
            page={supPage}
            pageSize={supPageSize}
            total={supTotal}
            totalPages={supTotalPages}
            onPageChange={setSupPage}
            onPageSizeChange={(s) => { setSupPageSize(s); setSupPage(1); }}
          />
        </>
      )}

      {printTarget && (
        <PrintOrderModal
          order={toPrintableOrder(printTarget)}
          settings={settings || null}
          initialMode={printMode}
          docTypeOverride="PURCHASE_ORDER"
          onClose={() => setPrintTarget(null)}
        />
      )}

      {supModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleSaveSupplier} className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">
                {supModal.mode === 'create' ? '新增供应商' : '编辑供应商'}
              </span>
              <button type="button" onClick={() => setSupModal(null)}><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-3">
              <label className="block space-y-1">
                <span className="text-slate-600">供应商名称 *</span>
                <input required value={supModal.name} onChange={(e) => setSupModal({ ...supModal, name: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-slate-600">联系人</span>
                  <input value={supModal.contact} onChange={(e) => setSupModal({ ...supModal, contact: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-600">联系电话</span>
                  <input value={supModal.phone} onChange={(e) => setSupModal({ ...supModal, phone: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
              </div>
              <label className="block space-y-1">
                <span className="text-slate-600">地址</span>
                <input value={supModal.address} onChange={(e) => setSupModal({ ...supModal, address: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
              <label className="block space-y-1">
                <span className="text-slate-600">备注</span>
                <input value={supModal.remark} onChange={(e) => setSupModal({ ...supModal, remark: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
              <div className="flex justify-end gap-2 pt-2 border-t">
                <button type="button" onClick={() => setSupModal(null)} className="px-4 py-1.5 border rounded-sm">取消</button>
                <button type="submit" disabled={savingSupplier} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">{savingSupplier ? '保存中...' : '保存供应商'}</button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
