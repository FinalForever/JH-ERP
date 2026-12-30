'use client';

import { appAlert, appConfirm } from '@/lib/app-dialog';
import { submitAsyncImport } from '@/lib/async-import-client';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { AdvancedSearchInput } from '@/components/AdvancedSearchInput';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Plus,
  Download,
  Upload,
  Printer,
  History,
  GripVertical,
  Settings,
  X,
} from 'lucide-react';
import { CurrentUser, SalesOrderRow, SystemSettings, fmtMoney } from '@/lib/types';
import { formatBusinessDate } from '@/lib/business-date';
import { CspStyled } from '@/lib/csp-nonce';
import { SortableColumnHeader } from '@/components/SortableColumnHeader';
import {
  ColumnConfigModal,
  TableColumnPref,
  loadTableColumns,
  saveTableColumns,
  startAdjacentColumnResize,
} from '@/components/ColumnConfigModal';
import { getDateRangeForLastDays, SortDirection } from '@/lib/list-sorting';
import { PaginationBar } from '@/components/PaginationBar';
import { PrintOrderModal } from '@/components/PrintOrderModal';
import { BatchPrintOrdersModal } from '@/components/BatchPrintOrdersModal';
import { ProductThumb } from '@/components/ProductThumb';
import { isPageFullySelected, togglePageSelection, toggleRowSelection } from '@/lib/list-selection';
import { openApiDownload } from '@/lib/mobile-bridge';
import { canFilterSensitiveRemark } from '@/lib/list-remark-permission';
import { buildSalesOrderFilterParams, type SalesListFilterState } from '@/lib/sales-list-filters';
import { hasUserPermission } from '@/lib/ui-permissions';

interface SalesOrderListViewProps {
  currentUser: CurrentUser;
  settings: SystemSettings;
  orderType?: 'SALE' | 'RETURN' | 'QUOTE';
  onNewOrder: (orderType: 'SALE' | 'RETURN' | 'QUOTE') => void;
  onViewOrder: (order: SalesOrderRow) => void;
  onEditOrder: (order: SalesOrderRow) => void;
}

const EXPORT_COL_OPTIONS: Array<{ key: string; label: string; group: 'order' | 'item' }> = [
  { key: 'seq', label: '序号', group: 'order' },
  { key: 'orderDate', label: '单据日期', group: 'order' },
  { key: 'orderNo', label: '单据编号', group: 'order' },
  { key: 'orderType', label: '单据类型', group: 'order' },
  { key: 'customerName', label: '客户名称', group: 'order' },
  { key: 'invoiceStatus', label: '开票状态', group: 'order' },
  { key: 'paymentStatus', label: '收款状态', group: 'order' },
  { key: 'orderDiscount', label: '整单折扣(%)', group: 'order' },
  { key: 'discountedAmount', label: '折后金额', group: 'order' },
  { key: 'freightAmount', label: '运费', group: 'order' },
  { key: 'receivableAmount', label: '本单应收', group: 'order' },
  { key: 'receivedAmount', label: '本单实收', group: 'order' },
  { key: 'unpaidAmount', label: '待收金额', group: 'order' },
  { key: 'accountName', label: '结算账户', group: 'order' },
  { key: 'salespersonName', label: '业务员', group: 'order' },
  { key: 'orderRemark', label: '单据备注', group: 'order' },
  { key: 'receiverName', label: '收货人', group: 'order' },
  { key: 'receiverPhone', label: '联系电话', group: 'order' },
  { key: 'deliveryAddress', label: '配送地址', group: 'order' },
  { key: 'productName', label: '商品名称', group: 'item' },
  { key: 'spec', label: '规格', group: 'item' },
  { key: 'skuCode', label: '型号/货号', group: 'item' },
  { key: 'barcode', label: '条形码', group: 'item' },
  { key: 'brand', label: '品牌', group: 'item' },
  { key: 'category', label: '商品类别', group: 'item' },
  { key: 'taxCode', label: '税收分类编码', group: 'item' },
  { key: 'unit', label: '单位', group: 'item' },
  { key: 'qty', label: '数量', group: 'item' },
  { key: 'unitPrice', label: '单价', group: 'item' },
  { key: 'lineDiscount', label: '单行折扣(%)', group: 'item' },
  { key: 'discountedPrice', label: '折后价', group: 'item' },
  { key: 'amount', label: '金额', group: 'item' },
  { key: 'itemRemark', label: '行备注', group: 'item' },
];

const DEFAULT_EXPORT_COLS = [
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

const EXPORT_COLS_STORAGE_KEY = 'erp_sales_export_cols_v1';
const EXPORT_SUMMARY_STORAGE_KEY = 'erp_sales_export_summary_v1';

const SALES_COL_STORAGE_KEY_PREFIX = 'jh_erp_sales_orders_cols_v1';

function buildDefaultSalesColumns(): TableColumnPref[] {
  return [
    { key: 'orderDate', label: '业务日期', visible: true, widthPx: 105, minWidthPx: 85, align: 'left' },
    { key: 'orderNo', label: '单据编号', visible: true, widthPx: 195, minWidthPx: 120, align: 'left' },
    { key: 'customerName', label: '客户', visible: true, widthPx: 150, minWidthPx: 90, align: 'left' },
    { key: 'receivableAmount', label: '应收金额', visible: true, widthPx: 110, minWidthPx: 80, align: 'right' },
    { key: 'receivedAmount', label: '实收金额', visible: true, widthPx: 110, minWidthPx: 80, align: 'right' },
    { key: 'unpaidAmount', label: '待收金额', visible: true, widthPx: 110, minWidthPx: 80, align: 'right' },
    { key: 'paymentStatus', label: '收款状态', visible: true, widthPx: 90, minWidthPx: 75, align: 'left' },
    { key: 'invoiceStatus', label: '开票状态', visible: true, widthPx: 90, minWidthPx: 75, align: 'left' },
    { key: 'remark', label: '备注', visible: true, widthPx: 160, minWidthPx: 85, align: 'left' },
    { key: 'printStatus', label: '打印状态', visible: true, widthPx: 90, minWidthPx: 75, align: 'left' },
  ];
}

export function SalesOrderListView({
  currentUser,
  settings,
  orderType: fixedOrderType = 'SALE',
  onNewOrder,
  onViewOrder,
  onEditOrder,
}: SalesOrderListViewProps) {
  const canExportSales = hasUserPermission(currentUser, 'sales.export');
  // v2.2.11：列表数据全部来自 `GET /api/sales`（严格校验 sales.view）。没有这个权限的账号
  // （例如只有 sales.create / sales.import 的录入员）旧代码照样拉列表、拿 403 后把错误提示成
  // 「加载失败」并保留一个永远空的筛选区；现在干脆不发请求，隐藏筛选区并按空态给出引导。
  const canViewSales = hasUserPermission(currentUser, 'sales.view');
  // v2.2.08：工具栏「新增」按当前单据类型分别校验创建权限（与 POST /api/sales 的校验同口径）
  const canCreateCurrentType = hasUserPermission(currentUser, 'sales.create') && (
    fixedOrderType === 'RETURN'
      ? hasUserPermission(currentUser, 'sales.return.create')
      : fixedOrderType === 'QUOTE'
        ? hasUserPermission(currentUser, 'sales.quote.create')
        : true
  );
  const canEditSales = hasUserPermission(currentUser, 'sales.edit');
  const canVoidSales = hasUserPermission(currentUser, 'sales.void');
  // 批量开票走 PATCH /api/sales/[id] 的 invoiceStatus，后端校验的是 sales.invoice（与详情页一致）
  const canInvoiceSales = hasUserPermission(currentUser, 'sales.invoice');
  const canImportSales = hasUserPermission(currentUser, 'sales.import');
  const canPrintSales = hasUserPermission(currentUser, 'sales.print');
  const canShareSales = hasUserPermission(currentUser, 'sales.pdf');
  // 待收金额服务端按 sensitive.unpaidAmount 剥离：无权限时字段为 undefined，不能显示假 0.00
  const canSeeUnpaidAmount = hasUserPermission(currentUser, 'sensitive.unpaidAmount');
  const hasBatchAction = canExportSales || canPrintSales || canInvoiceSales || canVoidSales;
  // 备注是密文列，服务端按 sensitive.customerAddress 丢弃条件：无权限时不渲染输入框、也不下发参数
  const canViewRemark = canFilterSensitiveRemark(currentUser);
  // 高级查询的客户下拉走 GET /api/customers，后端校验 customers.view：无权限不拉取、不渲染客户筛选
  const canViewCustomers = hasUserPermission(currentUser, 'customers.view');
  const [items, setItems] = useState<SalesOrderRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [summary, setSummary] = useState({ receivableAmount: 0, receivedAmount: 0, unpaidAmount: 0 });
  const [loading, setLoading] = useState(false);
  // 列表加载失败（503 检索索引已刷新 / 400 条件超长 / 403 权限不足等）：保留当前列表并如实提示，
  // 不能把失败当成「没有符合条件的单据」而静默清空
  const [loadError, setLoadError] = useState<string | null>(null);
  const [initialDateRange] = useState(() => getDateRangeForLastDays(30));
  const [sort, setSort] = useState<{ key: string; direction: SortDirection }>({ key: 'orderDate', direction: 'desc' });
  const orderTypeLabel = fixedOrderType === 'RETURN' ? '销售退货单' : fixedOrderType === 'QUOTE' ? '报价单' : '销售单';
  const colStorageKey = `${SALES_COL_STORAGE_KEY_PREFIX}_${fixedOrderType}`;
  const defaultSalesCols = useMemo(() => buildDefaultSalesColumns(), []);
  const [columns, setColumns] = useState<TableColumnPref[]>(() => buildDefaultSalesColumns());
  const [showColModal, setShowColModal] = useState(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const prevFixedOrderTypeRef = useRef(fixedOrderType);

  useEffect(() => {
    setColumns(loadTableColumns(colStorageKey, defaultSalesCols));
  }, [colStorageKey, defaultSalesCols]);

  useEffect(() => () => {
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
  }, []);

  const updateColumns = useCallback((next: TableColumnPref[], commit = true) => {
    setColumns(next);
    if (commit) saveTableColumns(colStorageKey, next);
  }, [colStorageKey]);

  const visibleColumns = useMemo(
    () => columns.filter((c) => c.locked || c.visible),
    [columns]
  );

  // 多选复选框（图 26 & 27）
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [showBatchMenu, setShowBatchMenu] = useState(false);
  const batchMenuRef = useRef<HTMLDivElement | null>(null);

  // 基础筛选与快捷日期预设
  const [datePreset, setDatePreset] = useState<'all' | 'custom' | 'today' | 'yesterday' | 'last7' | 'last30' | 'thisMonth' | 'lastMonth' | 'thisYear'>('last30');
  const [startDate, setStartDate] = useState(initialDateRange.startDate);
  const [endDate, setEndDate] = useState(initialDateRange.endDate);
  const [hideVoided, setHideVoided] = useState(true);
  const [q, setQ] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [adv, setAdv] = useState({
    productName: '',
    spec: '',
    skuCode: '',
    taxCode: '',
    barcode: '',
    customerId: '',
    customerName: '',
    salespersonName: '',
    creatorName: '',
    paymentStatus: '',
    invoiceStatus: '',
    orderType: '',
    trackingNo: '',
    remark: '',
    itemRemark: '',
  });
  const [appliedFilters, setAppliedFilters] = useState<SalesListFilterState>({
    startDate: initialDateRange.startDate,
    endDate: initialDateRange.endDate,
    hideVoided: true,
    q: '',
    adv: { ...adv },
  });
  const [queryVersion, setQueryVersion] = useState(0);

  // 高级查询下拉选项（客户联想下拉 + 业务员/制单人列表，对标图 32/33）
  const [customerOptions, setCustomerOptions] = useState<Array<{ id: string; name: string; pinyin?: string }>>([]);
  const [customerDropdownOpen, setCustomerDropdownOpen] = useState(false);
  const [salespeopleOptions, setSalespeopleOptions] = useState<string[]>([]);
  const [creatorOptions, setCreatorOptions] = useState<string[]>([]);

  // 底部“商品明细”抽屉
  const [selectedOrder, setSelectedOrder] = useState<SalesOrderRow | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // 导入弹窗
  const [showImport, setShowImport] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [applyLedger, setApplyLedger] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  /** v2.1.95：销售单行的写操作全部要同步上锁——`importing` / 确认框状态都是异步 state，
   *  同一 tick 内连点（或回车连发）会在锁生效前再进一次，同一批单据被提交两遍。 */
  const importBusyRef = useRef(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const batchBusyRef = useRef(false);
  const rowBusyRef = useRef(false);
  /** v2.1.95：列表请求序号（只让最新一次请求写回列表与加载态） */
  const listSeq = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  /** v2.2.01：主列表补卸载 cleanup（先递增序号再 abort 并置空句柄）——
   *  切模块/登出后迟到的响应还会写回已卸载组件的 items/total/summary/loading。 */
  useEffect(() => () => {
    listSeq.current += 1;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
  }, []);
  const [importResult, setImportResult] = useState<{
    created: number;
    createdItems?: number;
    skipped: number;
    createdCustomers: number;
    createdProducts: number;
    partial?: boolean;
    committedBatches?: number;
    failedBatch?: { index: number; firstOrderNo: string; lastOrderNo: string; error: string };
    remainingOrders?: number;
    retryable?: boolean;
    retryHint?: string;
    error?: string;
    warnings?: string[];
  } | null>(null);

  // 导出设置弹窗 + 导出记录弹窗（图 28）
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportScope, setExportScope] = useState<'selected' | 'all'>('all');
  const [exportCols, setExportCols] = useState<string[]>(DEFAULT_EXPORT_COLS);
  const [includeExportSummary, setIncludeExportSummary] = useState(false);
  const [dragColIdx, setDragColIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [showExportHistory, setShowExportHistory] = useState(false);
  const [exportRecords, setExportRecords] = useState<Array<{ filename: string; exportedAt: string; size: number }>>([]);
  // v2.1.99：导出记录的加载态/错误态与请求序号——旧代码不判 res.ok，403/500 或 HTML 错误页
  // 被 catch 吞成「暂无导出记录」，看起来像「真的一条都没导出过」。
  const [exportHistoryLoading, setExportHistoryLoading] = useState(false);
  const [exportHistoryError, setExportHistoryError] = useState('');
  const exportHistorySeq = useRef(0);
  const exportHistoryAbortRef = useRef<AbortController | null>(null);
  /** v2.2.00：关闭导出记录弹窗统一走这里：作废序号 + 中止在途请求 + 复位加载态 + 关弹窗 */
  const closeExportHistory = useCallback(() => {
    exportHistorySeq.current += 1;
    exportHistoryAbortRef.current?.abort();
    exportHistoryAbortRef.current = null;
    setExportHistoryLoading(false);
    setShowExportHistory(false);
  }, []);
  useEffect(() => () => { closeExportHistory(); }, [closeExportHistory]);

  // 打印/分享弹窗
  const [printOrder, setPrintOrder] = useState<SalesOrderRow | null>(null);
  const [printModalMode, setPrintModalMode] = useState<'print' | 'share' | 'pdf'>('print');
  const [batchPrintIds, setBatchPrintIds] = useState<string[] | null>(null);

  function openBatchPrint() {
    setShowBatchMenu(false);
    if (checkedIds.length === 0) {
      void appAlert('请先勾选需要打印的单据');
      return;
    }
    if (checkedIds.length > 50) {
      void appAlert('单次最多批量打印 50 张单据，请分批勾选');
      return;
    }
    setBatchPrintIds([...checkedIds]);
  }

  useEffect(() => {
    try {
      const saved = localStorage.getItem(EXPORT_COLS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) setExportCols(parsed);
      }
      if (localStorage.getItem(EXPORT_SUMMARY_STORAGE_KEY) === '1') {
        setIncludeExportSummary(true);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!showBatchMenu) return;
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (batchMenuRef.current && target && batchMenuRef.current.contains(target)) return;
      setShowBatchMenu(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowBatchMenu(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown, { passive: true });
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showBatchMenu]);

  // 展开高级查询时加载客户列表、业务员与制单人选项
  useEffect(() => {
    // 无 sales.view 时不拉 facets（保留视图本身不出现筛选结果）
    if (!showAdvanced || !canViewSales) return;
    const controller = new AbortController();
    fetch('/api/sales?facets=1', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (controller.signal.aborted || !d) return;
        if (Array.isArray(d.salespeople)) setSalespeopleOptions(d.salespeople);
        if (Array.isArray(d.creators)) setCreatorOptions(d.creators);
      })
      .catch(() => {});
    if (canViewCustomers) {
      fetch('/api/customers?page=1&pageSize=100&includeDisabled=1', { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (controller.signal.aborted || !d) return;
          if (Array.isArray(d.items)) {
            setCustomerOptions(d.items.map((c: { id: string; name: string; pinyin?: string }) => ({ id: c.id, name: c.name, pinyin: c.pinyin })));
          }
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [showAdvanced, canViewCustomers, canViewSales]);

  function applyDatePreset(preset: typeof datePreset) {
    setDatePreset(preset);
    // v2.1.91：快捷区间按 Asia/Shanghai 业务日期算（formatBusinessDate），不用浏览器本地时区——
    // 海外/异地时区设备在北京时间凌晨选「今日」会差一天。日期加减在 YYYY-MM-DD 上用 UTC 算术，避免时区漂移。
    const today = formatBusinessDate(new Date());
    const [year, month, day] = today.split('-').map(Number);
    const fmtUtc = (d: Date) => d.toISOString().slice(0, 10);
    const shiftDays = (days: number) => fmtUtc(new Date(Date.UTC(year, month - 1, day + days)));
    if (preset === 'all') {
      setStartDate('');
      setEndDate('');
    } else if (preset === 'today') {
      setStartDate(today);
      setEndDate(today);
    } else if (preset === 'yesterday') {
      const s = shiftDays(-1);
      setStartDate(s);
      setEndDate(s);
    } else if (preset === 'last7') {
      setStartDate(shiftDays(-6));
      setEndDate(today);
    } else if (preset === 'last30') {
      setStartDate(shiftDays(-29));
      setEndDate(today);
    } else if (preset === 'thisMonth') {
      setStartDate(`${today.slice(0, 7)}-01`);
      setEndDate(today);
    } else if (preset === 'lastMonth') {
      setStartDate(fmtUtc(new Date(Date.UTC(year, month - 2, 1))));
      setEndDate(fmtUtc(new Date(Date.UTC(year, month - 1, 0))));
    } else if (preset === 'thisYear') {
      setStartDate(`${year}-01-01`);
      setEndDate(today);
    }
  }

  const buildParams = useCallback(
    (p = page, ps = pageSize) => {
      const params = buildSalesOrderFilterParams(appliedFilters, canViewRemark);
      params.set('orderType', fixedOrderType);
      params.set('sortBy', sort.key);
      params.set('sortDir', sort.direction);
      params.set('page', String(p));
      params.set('pageSize', String(ps));
      return params;
    },
    [page, pageSize, appliedFilters, fixedOrderType, sort, canViewRemark]
  );

  const fetchOrders = useCallback(async () => {
    // 无 sales.view：不发请求（后端必回 403），列表保持空态与引导提示
    if (!canViewSales) return;
    // v2.1.95：切页/改排序/改筛选时，先发的慢响应后回来会把新条件的列表、合计与汇总覆盖成旧条件的。
    const seq = ++listSeq.current;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    try {
      const res = await fetch(`/api/sales?${buildParams()}`, { signal: controller.signal });
      // 503（检索索引已刷新，请重试）/ 400（筛选条件超长）/ 403 等非 2xx 一律如实告知，
      // 并保留已加载的列表：清空成「暂无符合条件的单据」会让用户以为数据被删了
      const data = await res.json().catch(() => null);
      if (seq !== listSeq.current) return;
      if (!res.ok) {
        setLoadError(data?.error || '加载失败，请重试');
        return;
      }
      setLoadError(null);
      const nextItems: SalesOrderRow[] = data?.items || [];
      setItems(nextItems);
      // v2.2.07：底部「商品明细」抽屉的 selectedOrder 是点行时的快照——刷新、翻页、重新筛选之后
      // 它里面的商品明细 / 开票状态 / 单号都还是旧数据（点「打印此单」打的是旧内容）。
      // 每次列表落地都按 id 换成同一批里的新行；这页已经没有它（翻页 / 被筛掉）就关掉抽屉。
      setSelectedOrder((prev) => (prev ? nextItems.find((x) => x.id === prev.id) ?? null : null));
      setTotal(data?.total || 0);
      setTotalPages(data?.totalPages || 1);
      setSummary(data?.summary || { receivableAmount: 0, receivedAmount: 0, unpaidAmount: 0 });
    } catch {
      // 主动 abort 的那次已被后一次请求接管，不当成网络异常弹提示
      if (seq !== listSeq.current) return;
      setLoadError('网络异常，加载失败，请重试');
    } finally {
      if (seq === listSeq.current) setLoading(false);
    }
  }, [buildParams, canViewSales]);

  useEffect(() => {
    if (prevFixedOrderTypeRef.current !== fixedOrderType) return;
    fetchOrders();
  }, [fixedOrderType, fetchOrders, queryVersion]);

  // v2.2.59：置于拉取 effect 之后，切换单据类型时先跳过旧筛选拉取，再完整复位状态触发一次干净请求
  useEffect(() => {
    if (prevFixedOrderTypeRef.current === fixedOrderType) return;
    prevFixedOrderTypeRef.current = fixedOrderType;
    const emptyAdv = {
      productName: '',
      spec: '',
      skuCode: '',
      taxCode: '',
      barcode: '',
      customerId: '',
      customerName: '',
      salespersonName: '',
      creatorName: '',
      paymentStatus: '',
      invoiceStatus: '',
      orderType: '',
      trackingNo: '',
      remark: '',
      itemRemark: '',
    };
    setPage(1);
    setCheckedIds([]);
    setSelectedOrder(null);
    setSort({ key: 'orderDate', direction: 'desc' });
    setDatePreset('last30');
    setStartDate(initialDateRange.startDate);
    setEndDate(initialDateRange.endDate);
    setHideVoided(true);
    setQ('');
    setAdv(emptyAdv);
    setAppliedFilters({
      startDate: initialDateRange.startDate,
      endDate: initialDateRange.endDate,
      hideVoided: true,
      q: '',
      adv: { ...emptyAdv },
    });
  }, [fixedOrderType, initialDateRange.startDate, initialDateRange.endDate]);

  const currentPageIds = items.map((order) => order.id);
  const allChecked = isPageFullySelected(currentPageIds, checkedIds);
  const visibleCustomerOptions = customerOptions.filter((customer) => {
    const keyword = adv.customerName.trim().toLowerCase();
    return !keyword || customer.name.toLowerCase().includes(keyword) || (customer.pinyin || '').toLowerCase().includes(keyword);
  });

  function submitQuery() {
    const nextFilters = { startDate, endDate, hideVoided, q, adv: { ...adv } };
    if (
      buildSalesOrderFilterParams(nextFilters, canViewRemark).toString() !==
      buildSalesOrderFilterParams(appliedFilters, canViewRemark).toString()
    ) setCheckedIds([]);
    setAppliedFilters(nextFilters);
    setPage(1);
    setQueryVersion((version) => version + 1);
  }

  function clearSearchQuery() {
    setQ('');
    const nextFilters = { startDate, endDate, hideVoided, q: '', adv: { ...adv } };
    if (
      buildSalesOrderFilterParams(nextFilters, canViewRemark).toString() !==
      buildSalesOrderFilterParams(appliedFilters, canViewRemark).toString()
    ) setCheckedIds([]);
    setAppliedFilters(nextFilters);
    setPage(1);
    setQueryVersion((version) => version + 1);
  }

  function handleSort(key: string) {
    setSort((previous) => ({ key, direction: previous.key === key && previous.direction === 'asc' ? 'desc' : 'asc' }));
    setPage(1);
  }



  function toggleAllChecked() {
    setCheckedIds((previous) => togglePageSelection(previous, currentPageIds));
  }

  function toggleOneChecked(id: string) {
    setCheckedIds((previous) => toggleRowSelection(previous, id));
  }

  /** 批量结果的统一上报：成功数 + 失败明细（单号），并把成功的 ID 从勾选集合里拿掉。 */
  function reportBatchResult(action: string, failures: Array<{ id: string; message: string }>, succeededIds: string[]) {
    if (succeededIds.length > 0) {
      setCheckedIds((previous) => previous.filter((id) => !succeededIds.includes(id)));
    }
    if (failures.length > 0) {
      const orderNoOf = (id: string) => items.find((row) => row.id === id)?.orderNo || id;
      const detail = failures.slice(0, 8).map((item) => `${orderNoOf(item.id)}：${item.message}`).join('\n');
      const more = failures.length > 8 ? `\n……共 ${failures.length} 张失败` : '';
      appAlert(`批量${action}：成功 ${succeededIds.length} 张，失败 ${failures.length} 张\n${detail}${more}`);
    }
  }

  async function runBatchInvoice(status: 'INVOICED' | 'UNINVOICED') {
    setShowBatchMenu(false);
    if (checkedIds.length === 0) {
      appAlert('请先在左侧勾选要操作的单据');
      return;
    }
    if (batchBusyRef.current) return;
    batchBusyRef.current = true;
    try {
      const failures: Array<{ id: string; message: string }> = [];
      const succeededIds: string[] = [];
      for (const id of checkedIds) {
        try {
          const res = await fetch(`/api/sales/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ invoiceStatus: status }),
          });
          const d = await res.json().catch(() => ({}));
          // v2.1.91：旧代码不看 res.ok，已作废单/无权限/报价单全部默默失败，列表刷新后像是「没生效」
          if (res.ok) succeededIds.push(id);
          else failures.push({ id, message: (d as { error?: string })?.error || `HTTP ${res.status}` });
        } catch {
          failures.push({ id, message: '网络错误' });
        }
      }
      reportBatchResult(status === 'INVOICED' ? '开票' : '撤销开票', failures, succeededIds);
    } finally {
      batchBusyRef.current = false;
    }
    fetchOrders();
  }

  async function runBatchVoid() {
    setShowBatchMenu(false);
    if (checkedIds.length === 0) {
      appAlert('请先在左侧勾选要作废的单据');
      return;
    }
    // v2.1.95：锁必须在 appConfirm 之前拿——确认框是异步的，等它回来再上锁，
    // 期间重复触发会先弹出两个确认框，确认两次就是两轮批量作废。
    if (batchBusyRef.current) return;
    batchBusyRef.current = true;
    try {
      if (!(await appConfirm(`确定要批量作废选中的 ${checkedIds.length} 张单据吗？库存与客户欠款将在事务中自动回滚。`))) return;
      const failures: Array<{ id: string; message: string }> = [];
      const succeededIds: string[] = [];
      for (const id of checkedIds) {
        try {
          const res = await fetch(`/api/sales/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'void' }),
          });
          const d = await res.json().catch(() => ({}));
          if (res.ok) succeededIds.push(id);
          else failures.push({ id, message: (d as { error?: string })?.error || `HTTP ${res.status}` });
        } catch {
          failures.push({ id, message: '网络错误' });
        }
      }
      reportBatchResult('作废', failures, succeededIds);
    } finally {
      batchBusyRef.current = false;
    }
    fetchOrders();
  }

  function openExportModal(preferSelected = false) {
    setShowBatchMenu(false);
    setExportScope(preferSelected && checkedIds.length > 0 ? 'selected' : checkedIds.length > 0 ? 'selected' : 'all');
    setShowExportModal(true);
  }

  function saveExportCols(next: string[]) {
    setExportCols(next);
    try {
      localStorage.setItem(EXPORT_COLS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }

  function saveIncludeExportSummary(next: boolean) {
    setIncludeExportSummary(next);
    try {
      localStorage.setItem(EXPORT_SUMMARY_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // ignore
    }
  }

  function toggleExportCol(key: string) {
    const next = exportCols.includes(key)
      ? exportCols.filter((k) => k !== key)
      : [...exportCols, key];
    saveExportCols(next);
  }

  function moveExportCol(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= exportCols.length) return;
    const next = [...exportCols];
    [next[index], next[target]] = [next[target], next[index]];
    saveExportCols(next);
  }

  function reorderExportCol(fromIdx: number, toIdx: number) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= exportCols.length || toIdx >= exportCols.length) return;
    const next = [...exportCols];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    saveExportCols(next);
  }

  function executeExport() {
    if (exportCols.length === 0) {
      appAlert('请至少勾选一列导出字段');
      return;
    }
    const params = buildParams(1, 100);
    params.set('type', 'sales');
    params.set('cols', exportCols.join(','));
    if (includeExportSummary) {
      params.set('summary', '1');
    }
    if (exportScope === 'selected' && checkedIds.length > 0) {
      params.set('ids', checkedIds.join(','));
    }
    // 这是触发 Excel 文件下载的接口地址，不是页面跳转（iOS App 内改走原生分享）
    openApiDownload(`/api/export/excel?${params.toString()}`);
    setShowExportModal(false);
  }

  async function openExportHistory() {
    exportHistoryAbortRef.current?.abort();
    const controller = new AbortController();
    exportHistoryAbortRef.current = controller;
    const seq = ++exportHistorySeq.current;
    setShowExportHistory(true);
    setExportHistoryLoading(true);
    setExportHistoryError('');
    try {
      const res = await fetch(`/api/export/excel?history=1&_t=${Date.now()}`, { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({} as { items?: unknown; error?: string }));
      if (seq !== exportHistorySeq.current) return;
      if (!res.ok) {
        const message = d?.error || `加载导出记录失败（HTTP ${res.status}）`;
        setExportRecords([]);
        setExportHistoryError(message);
        appAlert(message);
        return;
      }
      setExportRecords(Array.isArray(d?.items) ? d.items : []);
    } catch (err) {
      if (seq !== exportHistorySeq.current) return;
      if (err instanceof Error && err.name === 'AbortError') return;
      setExportRecords([]);
      setExportHistoryError('加载导出记录失败，请检查服务器连接');
      appAlert('加载导出记录失败，请检查服务器连接');
    } finally {
      if (seq === exportHistorySeq.current) setExportHistoryLoading(false);
    }
  }

  async function handleImportSales(e: React.FormEvent) {
    e.preventDefault();
    // v2.1.93/v2.1.95：导入销售单是批量写操作，防重入（连点两次会把同一文件提交两遍）。
    // 旧写法只判 `importing`（异步 state），同一 tick 的第二次提交拦不住。
    if (!importFile || importBusyRef.current) return;
    importBusyRef.current = true;
    setImporting(true);
    setImportResult(null);
    setImportProgress('正在上传文件并创建导入任务…');
    try {
      const fd = new FormData();
      fd.append('file', importFile);
      fd.append('applyLedger', applyLedger ? '1' : '0');
      const result = await submitAsyncImport('/api/sales/import', fd, {
        onProgress: (message) => setImportProgress(message),
      });
      const d = result.body as NonNullable<typeof importResult>;
      if (result.status === 504) {
        appAlert('导入超时（HTTP 504）：若通过 HTTPS 反向代理访问，请调大代理超时时间（如 Nginx proxy_read_timeout 300s）。后台已提交的批次已保留，稍等片刻后重新上传同一文件会自动跳过已导入单据。');
        return;
      }
      if (result.status < 200 || result.status >= 300) {
        appAlert(d.error || `导入失败（HTTP ${result.status}）`);
        return;
      }
      setImportResult(d);
      if (!d.partial) {
        setImportFile(null);
        if (importInputRef.current) importInputRef.current.value = '';
      }
      fetchOrders();
    } catch {
      appAlert('导入失败，请检查服务器连接');
    } finally {
      importBusyRef.current = false;
      setImporting(false);
      setImportProgress('');
    }
  }

  async function toggleInvoice(order: SalesOrderRow) {
    // v2.2.06：入口先挡——无 sales.invoice 权限、已作废、报价单都不发请求。
    // 旧写法只靠按钮不渲染（而且按钮对作废单/报价单照样渲染），行内点击或键盘触发仍会打 PATCH，
    // 服务端 400/403 回来弹一句「修改开票状态失败」，看上去像系统出错。
    if (!canInvoiceSales || order.status === 'VOIDED' || order.orderType === 'QUOTE') return;
    if (rowBusyRef.current) return;
    rowBusyRef.current = true;
    const next = order.invoiceStatus === 'INVOICED' ? 'UNINVOICED' : 'INVOICED';
    try {
      const res = await fetch(`/api/sales/${order.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceStatus: next }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        appAlert(d.error || '修改开票状态失败');
        return;
      }
      setItems((prev) => prev.map((o) => (o.id === order.id ? { ...o, invoiceStatus: next } : o)));
      // v2.2.07：抽屉里那一行（selectedOrder）也要同步，否则表格显示「已开票」、底部明细还挂着未开票的旧值
      setSelectedOrder((prev) => (prev && prev.id === order.id ? { ...prev, invoiceStatus: next } : prev));
    } catch {
      appAlert('修改开票状态失败，请检查服务器连接');
    } finally {
      rowBusyRef.current = false;
    }
  }

  async function handleVoid(order: SalesOrderRow) {
    // v2.1.95：锁在 appConfirm 之前拿，确认框关掉前不会再弹第二个
    if (rowBusyRef.current) return;
    rowBusyRef.current = true;
    try {
      if (!(await appConfirm(`确定要作废单据 ${order.orderNo} 吗？系统将在事务中自动回滚库存与客户欠款。`))) return;
      const res = await fetch(`/api/sales/${order.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'void' }),
      });
      if (res.ok) {
        fetchOrders();
      } else {
        const d = await res.json().catch(() => ({}));
        appAlert(d.error || '作废失败');
      }
    } catch {
      appAlert('作废失败，请检查服务器连接');
    } finally {
      rowBusyRef.current = false;
    }
  }

  return (
    <div className="flex flex-col h-full bg-white">
      {/* 顶部工具栏容器：无 sales.view 时筛选条件不渲染，但新建/导入入口仍要给有写权限的账号保留 */}
      {(canViewSales || canCreateCurrentType || canImportSales) && (
      <div className="p-3 border-b border-slate-200 space-y-2.5 min-w-0">
        {/* 筛选栏（无 sales.view 时不渲染：筛选结果永远是空的，只会让人以为库里的单据丢了） */}
        {canViewSales && (
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 text-xs min-w-0">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-slate-600">单据日期</span>
            <select
              value={datePreset}
              onChange={(e) => applyDatePreset(e.target.value as typeof datePreset)}
              className="h-11 sm:h-8 max-w-full px-2 border border-slate-300 rounded-sm bg-white text-slate-700"
            >
              <option value="all">全部日期</option>
              <option value="custom">自定义</option>
              <option value="today">今天</option>
              <option value="yesterday">昨天</option>
              <option value="last7">近7天</option>
              <option value="last30">近30天</option>
              <option value="thisMonth">本月</option>
              <option value="lastMonth">上月</option>
              <option value="thisYear">本年</option>
            </select>
            <input type="date" value={startDate} onChange={(e) => { const v = e.target.value; setDatePreset('custom'); setStartDate(v); if (v && endDate && v > endDate) setEndDate(v); setPage(1); }} onKeyDown={onEnterKeyDown(submitQuery)} className="h-11 sm:h-8 min-w-0 max-w-full px-2 border border-slate-300 rounded-sm" />
            <span className="text-slate-400">至</span>
            <input type="date" value={endDate} onChange={(e) => { const v = e.target.value; setDatePreset('custom'); setEndDate(v); if (v && startDate && v < startDate) setStartDate(v); setPage(1); }} onKeyDown={onEnterKeyDown(submitQuery)} className="h-11 sm:h-8 min-w-0 max-w-full px-2 border border-slate-300 rounded-sm" />
            <label className="inline-flex items-center gap-1.5 ml-2 cursor-pointer text-slate-700">
              <input type="checkbox" checked={hideVoided} onChange={(e) => setHideVoided(e.target.checked)} className="accent-brand-500" />
              <span>隐藏作废单据</span>
            </label>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2 min-w-0">
            <div className="flex w-full sm:w-auto min-w-0">
              <div className="relative flex-1 sm:flex-none min-w-0">
                <input
                  type="text"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={onEnterKeyDown(submitQuery)}
                  placeholder="单据编号/客户/商品名称/条码/备注"
                  className="w-full sm:w-56 md:w-64 min-w-0 h-11 sm:h-8 pl-2.5 pr-7 border border-slate-300 rounded-l focus:border-brand-500 focus:outline-hidden"
                />
                <SearchClearButton visible={Boolean(q)} onClear={clearSearchQuery} />
              </div>
              <button type="button" onClick={submitQuery} className="min-w-11 h-11 sm:h-8 px-3 bg-brand-500 hover:bg-brand-600 text-white rounded-r flex items-center justify-center">
                <Search className="w-3.5 h-3.5" />
              </button>
            </div>
            <button type="button" onClick={() => setShowAdvanced((v) => !v)} className="min-h-11 sm:min-h-0 text-left text-slate-600 hover:text-brand-600 flex items-center gap-0.5">
              高级查询
              {showAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
        )}

        {canViewSales && showAdvanced && (
          <div className="p-3 bg-slate-50/80 rounded-sm border border-slate-200 space-y-2.5 text-xs">
            {/* 第 1 行：商品名称 / 规格 / 货号 / 税收编码 / 条形码 / 客户联想下拉 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
              <label className="flex items-center gap-1.5">
                <span className="w-14 text-right text-slate-600 shrink-0">商品名称</span>
                <AdvancedSearchInput
                  placeholder="商品名称 / 简拼 / 条码"
                  value={adv.productName}
                  onChange={(e) => setAdv({ ...adv, productName: e.target.value })}
                  onClear={() => setAdv({ ...adv, productName: '' })}
                  clearLabel="清除商品名称"
                  onKeyDown={onEnterKeyDown(submitQuery)}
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
                  onKeyDown={onEnterKeyDown(submitQuery)}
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
                  onKeyDown={onEnterKeyDown(submitQuery)}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-16 text-right text-slate-600 shrink-0">税收编码</span>
                <AdvancedSearchInput
                  placeholder="商品税收分类编码"
                  value={adv.taxCode}
                  onChange={(e) => setAdv({ ...adv, taxCode: e.target.value })}
                  onClear={() => setAdv({ ...adv, taxCode: '' })}
                  clearLabel="清除税收编码"
                  onKeyDown={onEnterKeyDown(submitQuery)}
                  maxLength={200}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-14 text-right text-slate-600 shrink-0">条形码</span>
                <AdvancedSearchInput
                  placeholder="请输入条形码"
                  value={adv.barcode}
                  onChange={(e) => setAdv({ ...adv, barcode: e.target.value })}
                  onClear={() => setAdv({ ...adv, barcode: '' })}
                  clearLabel="清除条形码"
                  onKeyDown={onEnterKeyDown(submitQuery)}
                />
              </label>
              {canViewCustomers && (
              <div className="flex items-center gap-1.5 relative">
                <span className="w-14 text-right text-slate-600 shrink-0">客户</span>
                <div className="flex-1 min-w-0 relative">
                  <AdvancedSearchInput
                    placeholder="全部（可输入客户名称）"
                    value={adv.customerName}
                    onFocus={() => setCustomerDropdownOpen(true)}
                    onBlur={() => setTimeout(() => setCustomerDropdownOpen(false), 180)}
                    onChange={(e) => {
                      setAdv({ ...adv, customerId: '', customerName: e.target.value });
                      setCustomerDropdownOpen(true);
                    }}
                    onClear={() => {
                      setAdv({ ...adv, customerId: '', customerName: '' });
                      setCustomerDropdownOpen(false);
                    }}
                    clearLabel="清除客户"
                    onKeyDown={onEnterKeyDown(() => {
                      setCustomerDropdownOpen(false);
                      submitQuery();
                    })}
                    inputClassName="h-11 sm:h-8"
                  />
                  {customerDropdownOpen && (
                    <div className="absolute left-0 right-0 top-9 z-40 max-h-56 overflow-y-auto bg-white border border-slate-200 rounded-sm shadow-lg py-1">
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setAdv({ ...adv, customerId: '', customerName: '' });
                          setCustomerDropdownOpen(false);
                        }}
                        className={`w-full px-3 py-1.5 text-left hover:bg-brand-50 ${!adv.customerId && !adv.customerName ? 'bg-brand-50 text-brand-700 font-medium' : 'text-slate-700'}`}
                      >
                        全部
                      </button>
                      {visibleCustomerOptions.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setAdv({ ...adv, customerId: c.id, customerName: c.name });
                            setCustomerDropdownOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-left truncate hover:bg-brand-50 ${adv.customerId === c.id ? 'bg-brand-50 text-brand-700 font-medium' : 'text-slate-700'}`}
                        >
                          {c.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              )}
            </div>

            {/* 第 2 行：业务员 / 制单人 / 收款状态 / 开票状态 / 商品备注 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
              <label className="flex items-center gap-1.5">
                <span className="w-14 text-right text-slate-600 shrink-0">业务员</span>
                <select
                  value={adv.salespersonName}
                  onChange={(e) => setAdv({ ...adv, salespersonName: e.target.value })}
                  className="flex-1 min-w-0 h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                >
                  <option value="">全部</option>
                  {salespeopleOptions.map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-14 text-right text-slate-600 shrink-0">制单人</span>
                <select
                  value={adv.creatorName}
                  onChange={(e) => setAdv({ ...adv, creatorName: e.target.value })}
                  className="flex-1 min-w-0 h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                >
                  <option value="">全部</option>
                  {creatorOptions.map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-16 text-right text-slate-600 shrink-0">收款状态</span>
                <select
                  value={adv.paymentStatus}
                  onChange={(e) => setAdv({ ...adv, paymentStatus: e.target.value })}
                  className="flex-1 min-w-0 h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                >
                  <option value="">全部</option>
                  <option value="UNPAID">未结清</option>
                  <option value="PARTIAL">部分结清</option>
                  <option value="PAID">已结清</option>
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-14 text-right text-slate-600 shrink-0">开票状态</span>
                <select
                  value={adv.invoiceStatus}
                  onChange={(e) => setAdv({ ...adv, invoiceStatus: e.target.value })}
                  className="flex-1 min-w-0 h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                >
                  <option value="">全部</option>
                  <option value="UNINVOICED">未开票</option>
                  <option value="INVOICED">已开票</option>
                </select>
              </label>
              {canViewRemark && (
                <label className="flex items-center gap-1.5">
                  <span className="w-14 text-right text-slate-600 shrink-0">商品备注</span>
                  <AdvancedSearchInput
                    placeholder="明细行备注关键字"
                    value={adv.itemRemark}
                    onChange={(e) => setAdv({ ...adv, itemRemark: e.target.value })}
                    onClear={() => setAdv({ ...adv, itemRemark: '' })}
                    clearLabel="清除商品备注"
                    onKeyDown={onEnterKeyDown(submitQuery)}
                  />
                </label>
              )}
            </div>

            {/* 第 3 行：单据备注 / 快递单号 / 单据类型 + 右侧 清空 / 查询 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 items-center">
              {canViewRemark && (
                <label className="flex items-center gap-1.5">
                  <span className="w-14 text-right text-slate-600 shrink-0">单据备注</span>
                  <AdvancedSearchInput
                    placeholder="单据备注关键字"
                    value={adv.remark}
                    onChange={(e) => setAdv({ ...adv, remark: e.target.value })}
                    onClear={() => setAdv({ ...adv, remark: '' })}
                    clearLabel="清除单据备注"
                    onKeyDown={onEnterKeyDown(submitQuery)}
                  />
                </label>
              )}
              <label className="flex items-center gap-1.5">
                <span className="w-14 text-right text-slate-600 shrink-0">快递单号</span>
                <AdvancedSearchInput
                  placeholder="请输入快递单号"
                  value={adv.trackingNo}
                  onChange={(e) => setAdv({ ...adv, trackingNo: e.target.value })}
                  onClear={() => setAdv({ ...adv, trackingNo: '' })}
                  clearLabel="清除快递单号"
                  onKeyDown={onEnterKeyDown(submitQuery)}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-16 text-right text-slate-600 shrink-0">单据类型</span>
                <select
                  value={fixedOrderType}
                  disabled
                  className="flex-1 min-w-0 h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                >
                  <option value="">全部</option>
                  <option value="SALE">销售单</option>
                  <option value="RETURN">销售退货单</option>
                  <option value="QUOTE">报价单</option>
                </select>
              </label>
              <div className="lg:col-span-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAdv({
                      productName: '',
                      spec: '',
                      skuCode: '',
                      taxCode: '',
                      barcode: '',
                      customerId: '',
                      customerName: '',
                      salespersonName: '',
                      creatorName: '',
                      paymentStatus: '',
                      invoiceStatus: '',
                      orderType: '',
                      trackingNo: '',
                      remark: '',
                      itemRemark: '',
                    });
                    setDatePreset('all');
                    setStartDate('');
                    setEndDate('');
                    setQ('');
                    setPage(1);
                  }}
                  className="min-h-11 sm:min-h-0 px-4 h-11 sm:h-8 border border-slate-300 hover:border-brand-500 rounded-sm bg-white text-slate-700"
                >
                  清空
                </button>
                <button
                  type="button"
                  onClick={submitQuery}
                  className="min-h-11 sm:min-h-0 px-5 h-11 sm:h-8 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium"
                >
                  查询
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 工具栏（严格对标图 26/27/28：新增、批量操作、导入、导出、导出记录） */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 relative">
            {canCreateCurrentType && (
              <button type="button" onClick={() => onNewOrder(fixedOrderType)} className="min-h-11 sm:min-h-0 flex items-center gap-1 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium">
                <Plus className="w-3.5 h-3.5" /> 新增{fixedOrderType === 'RETURN' ? '销售退货单' : fixedOrderType === 'QUOTE' ? '报价单' : '销售单'}
              </button>
            )}

            {canViewSales && hasBatchAction && <div className="relative">
              <div ref={batchMenuRef}>
                <button
                  type="button"
                  onClick={() => setShowBatchMenu((v) => !v)}
                  className="min-h-11 sm:min-h-0 flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-xs text-slate-700 bg-white"
                >
                  <span>批量操作{checkedIds.length > 0 ? ` (${checkedIds.length})` : ''}</span>
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
                {showBatchMenu && (
                  <div className="absolute left-0 top-9 z-30 w-40 bg-white border border-slate-200 rounded-sm shadow-lg py-1 text-xs">
                    {canPrintSales && <button type="button" onClick={openBatchPrint} className="w-full px-3 py-2 text-left hover:bg-brand-50">
                      批量打印单据
                    </button>}
                    {canExportSales && <button type="button" onClick={() => openExportModal(true)} className="w-full px-3 py-2 text-left hover:bg-brand-50">
                      导出选中单据 (.xlsx)
                    </button>}
                    {canInvoiceSales && <button type="button" onClick={() => runBatchInvoice('INVOICED')} className="w-full px-3 py-2 text-left hover:bg-brand-50">
                      批量标记已开票
                    </button>}
                    {canInvoiceSales && <button type="button" onClick={() => runBatchInvoice('UNINVOICED')} className="w-full px-3 py-2 text-left hover:bg-brand-50">
                      批量取消开票
                    </button>}
                    {canVoidSales && <button type="button" onClick={runBatchVoid} className="w-full px-3 py-2 text-left text-red-600 hover:bg-red-50">
                      批量作废单据
                    </button>}
                  </div>
                )}
              </div>
            </div>}

            {canViewSales && (
              <button
                type="button"
                onClick={() => setShowColModal(true)}
                title={`自定义${orderTypeLabel}列表显示列与顺序`}
                className="min-h-11 sm:min-h-0 flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-xs text-slate-600 hover:text-brand-600 bg-white"
              >
                <Settings className="w-3.5 h-3.5" /> 自定义列/顺序
              </button>
            )}

            {checkedIds.length > 0 && (
              <span className="text-xs text-brand-600 font-medium">
                已勾选 {checkedIds.length} 单
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canImportSales && <button
              type="button"
              onClick={() => { setImportResult(null); setImportFile(null); setShowImport(true); }}
              className="min-h-11 sm:min-h-0 flex items-center gap-1 px-3 py-1.5 rounded-sm border border-brand-500 text-brand-600 hover:bg-brand-50 text-xs font-medium"
            >
              <Upload className="w-3.5 h-3.5" /> 导入销售单 (.xlsx)
            </button>}
            {canViewSales && canExportSales && <button
              type="button"
              onClick={() => openExportModal(false)}
              className="min-h-11 sm:min-h-0 flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-xs text-slate-700"
            >
              <Download className="w-3.5 h-3.5" /> 导出明细 (.xlsx)
            </button>}
            {canViewSales && canExportSales && <button
              type="button"
              onClick={openExportHistory}
              className="min-h-11 sm:min-h-0 flex items-center gap-1 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-xs text-slate-600"
              title="查看近 7 天导出记录"
            >
              <History className="w-3.5 h-3.5" /> 导出记录
            </button>}
          </div>
        </div>
      </div>
      )}

      {/* 列表加载失败提示：503/400 等非 2xx 不再静默清空列表（保留上次成功的结果，提示可重试） */}
      {loadError && (
        <div role="alert" className="flex items-center gap-2 px-3 py-2 border-y border-red-200 bg-red-50 text-xs text-red-700">
          <span className="flex-1 break-all">{loadError}</span>
          <button type="button" onClick={() => void fetchOrders()} className="shrink-0 underline hover:text-red-800">
            重试
          </button>
        </div>
      )}

      {/* 列表主表格（含左侧复选框多选，对标图 26/27） */}
      <div className="flex-1 min-w-0 max-w-full overflow-auto overscroll-x-contain">
        <table className="erp-list-table w-full text-left border-collapse text-xs table-fixed min-w-full">
          <thead className="bg-[#f2f5f9] text-slate-600 sticky top-0 z-10 border-b border-slate-200">
            <tr className="divide-x divide-slate-300/80">
              <th className="py-2 px-1 text-center w-14">
                <div className="inline-flex items-center justify-center gap-1">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={toggleAllChecked}
                    className="w-4 h-4 accent-brand-500 cursor-pointer align-middle"
                  />
                  <button
                    type="button"
                    onClick={() => setShowColModal(true)}
                    title="自定义列显示与顺序"
                    className="inline-flex items-center justify-center p-1 rounded-sm text-slate-500 hover:text-brand-600 hover:bg-slate-200/70"
                  >
                    <Settings className="w-3.5 h-3.5" />
                  </button>
                </div>
              </th>
              <th className="py-2 px-2 text-center w-10">#</th>
              {visibleColumns.map((col, idx) => {
                const nextCol = visibleColumns[idx + 1];
                const style = { width: `${col.widthPx}px`, minWidth: `${col.minWidthPx ?? 60}px` };
                const alignClass = col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left';
                const resizeHandle = nextCol && (
                  <span
                    role="separator"
                    onMouseDown={(e) => {
                      activeDragCleanupRef.current?.();
                      activeDragCleanupRef.current = startAdjacentColumnResize(e, col.key, nextCol.key, columns, updateColumns);
                    }}
                    title="拖动调整列宽"
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-brand-400/60"
                  />
                );
                if (col.key === 'remark') {
                  return (
                    <CspStyled as="th" key={col.key} data-col-key={col.key} cssStyle={style} className={`py-2 px-2 relative select-none truncate ${alignClass}`}>
                      <span>{col.label}</span>
                      {resizeHandle}
                    </CspStyled>
                  );
                }
                return (
                  <SortableColumnHeader
                    key={col.key}
                    label={col.label}
                    sortKey={col.key}
                    activeSortKey={sort.key}
                    direction={sort.direction}
                    onSort={handleSort}
                    align={col.align || 'left'}
                    dataColKey={col.key}
                    cssStyle={style}
                    className={`py-2 px-2 ${alignClass}`}
                  >
                    {resizeHandle}
                  </SortableColumnHeader>
                );
              })}
              <th className="py-2 px-2 w-[150px] text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={visibleColumns.length + 3} className="py-10 text-center text-slate-400">正在加载销售单列表...</td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={visibleColumns.length + 3} className="py-10 text-center text-slate-400">{canViewSales ? (loadError ? '加载失败，请点上方的「重试」' : '暂无符合条件的销售单据') : (canCreateCurrentType || canImportSales) ? '当前账号无查看历史单据权限，可通过上方按钮新增单据' : '当前账号无查看历史单据权限'}</td>
              </tr>
            ) : (
              items.map((o, idx) => {
                const isSelected = selectedOrder?.id === o.id;
                const isChecked = checkedIds.includes(o.id);
                const isVoided = o.status === 'VOIDED';
                return (
                  <tr
                    key={o.id}
                    onClick={() => {
                      setSelectedOrder(o);
                      setDrawerOpen(true);
                    }}
                    className={`cursor-pointer ${
                      isChecked ? 'bg-brand-50/90' : isSelected ? 'bg-brand-50/40' : 'hover:bg-slate-50'
                    } ${isVoided ? 'opacity-50 line-through' : ''}`}
                  >
                    <td className="py-2 px-2 text-center" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleOneChecked(o.id)}
                        className="w-4 h-4 accent-brand-500 cursor-pointer align-middle"
                      />
                    </td>
                    <td className="py-2 px-2 text-center text-slate-400">{(page - 1) * pageSize + idx + 1}</td>
                    {visibleColumns.map((col) => {
                      switch (col.key) {
                        case 'orderDate':
                          return <td key={col.key} className="py-2 px-2 whitespace-nowrap truncate">{formatBusinessDate(o.orderDate)}</td>;
                        case 'orderNo':
                          return (
                            <td key={col.key} className="py-2.5 px-2 font-mono text-brand-600 font-medium whitespace-nowrap truncate">
                              <button type="button" onClick={(e) => { e.stopPropagation(); onViewOrder(o); }} className="hover:underline">
                                {o.orderNo}
                              </button>
                              {o.status === 'DRAFT' && (
                                <span className="ml-1 px-1 py-0.5 text-[10px] bg-amber-100 text-amber-700 rounded-sm">挂单</span>
                              )}
                            </td>
                          );
                        case 'customerName':
                          return <td key={col.key} className="py-2 px-2 font-medium text-slate-800 truncate" title={o.customerName}>{o.customerName}</td>;
                        case 'receivableAmount':
                          return <td key={col.key} className="py-2 px-2 text-right font-mono truncate">{fmtMoney(o.receivableAmount)}</td>;
                        case 'receivedAmount':
                          return <td key={col.key} className="py-2 px-2 text-right font-mono text-emerald-600 truncate">{o.orderType === 'QUOTE' ? '—' : fmtMoney(o.receivedAmount)}</td>;
                        case 'unpaidAmount':
                          return <td key={col.key} className="py-2 px-2 text-right font-mono font-medium text-red-600 truncate">{o.orderType === 'QUOTE' ? '—' : canSeeUnpaidAmount && o.unpaidAmount != null ? fmtMoney(o.unpaidAmount) : '***'}</td>;
                        case 'paymentStatus':
                          return (
                            <td key={col.key} className="py-2 px-2 truncate">
                              {o.orderType === 'QUOTE' ? (
                                <span className="text-sky-700">报价单</span>
                              ) : o.paymentStatus === 'PAID' ? (
                                <span className="text-emerald-600">已结清</span>
                              ) : o.paymentStatus === 'PARTIAL' ? (
                                <span className="text-amber-600">部分结清</span>
                              ) : (
                                <span className="text-red-500">未结清</span>
                              )}
                            </td>
                          );
                        case 'invoiceStatus':
                          /* v2.2.06：只有「有开票权限 + 未作废 + 非报价单」才是可点的切换按钮；
                             报价单没有开票概念，显示静态「—」；无权限或已作废显示静态文本，且不再 stopPropagation */
                          return canInvoiceSales && !isVoided && o.orderType !== 'QUOTE' ? (
                            <td key={col.key} className="py-2 px-2 truncate" onClick={(e) => { e.stopPropagation(); toggleInvoice(o); }}>
                              <button type="button" title="点击一键切换开票状态" className={`hover:underline ${o.invoiceStatus === 'INVOICED' ? 'text-emerald-600' : 'text-red-500'}`}>
                                {o.invoiceStatus === 'INVOICED' ? '已开票' : '未开票'}
                              </button>
                            </td>
                          ) : (
                            <td key={col.key} className="py-2 px-2 truncate">
                              {o.orderType === 'QUOTE' ? (
                                <span className="text-slate-400">—</span>
                              ) : (
                                <span className={o.invoiceStatus === 'INVOICED' ? 'text-emerald-600' : 'text-red-500'}>
                                  {o.invoiceStatus === 'INVOICED' ? '已开票' : '未开票'}
                                </span>
                              )}
                            </td>
                          );
                        case 'remark':
                          return <td key={col.key} className="py-2 px-2 truncate text-slate-500" title={o.remark || ''}>{o.remark || ''}</td>;
                        case 'printStatus':
                          return (
                            <td key={col.key} className="py-2 px-2 truncate">
                              <span className={o.printStatus === 'PRINTED' ? 'text-slate-500' : 'text-red-500'}>
                                {o.printStatus === 'PRINTED' ? '已打印' : '未打印'}
                              </span>
                            </td>
                          );
                        default:
                          return <td key={col.key} className="py-2 px-2" />;
                      }
                    })}
                    <td className="py-2 px-2 text-right text-brand-600" onClick={(e) => e.stopPropagation()}>
                      {/* v2.1.21：操作列固定在右侧（erp-list-table），去掉「打印」（在详情页打印），按钮间距收紧 */}
                      <span className="erp-op-actions">
                        <button type="button" onClick={() => onViewOrder(o)} className="hover:underline">查看</button>
                        {!isVoided && (
                          <>
                            {canEditSales && <button type="button" onClick={() => onEditOrder(o)} className="hover:underline">修改</button>}
                            {canShareSales && <button type="button" onClick={() => { setPrintModalMode('share'); setPrintOrder(o); }} className="hover:underline">分享</button>}
                            {canVoidSales && <button type="button" onClick={() => handleVoid(o)} className="text-red-500 hover:underline">作废</button>}
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          {canViewSales && (
            <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold text-xs sticky bottom-0">
              <tr>
                <td colSpan={2} className="py-2 px-2 whitespace-nowrap">合计</td>
                {visibleColumns.map((col) => {
                  if (col.key === 'receivableAmount') {
                    return <td key={col.key} className="py-2 px-2 text-right font-mono truncate">{fmtMoney(summary.receivableAmount)}</td>;
                  }
                  if (col.key === 'receivedAmount') {
                    return <td key={col.key} className="py-2 px-2 text-right font-mono text-emerald-700 truncate">{fmtMoney(summary.receivedAmount)}</td>;
                  }
                  if (col.key === 'unpaidAmount') {
                    return <td key={col.key} className="py-2 px-2 text-right font-mono text-red-600 truncate">{canSeeUnpaidAmount && summary.unpaidAmount != null ? fmtMoney(summary.unpaidAmount) : '***'}</td>;
                  }
                  return <td key={col.key} />;
                })}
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
        onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
      />

      {/* 底部“商品明细”抽屉 */}
      <div className="border-t border-slate-200 bg-slate-50">
        <div className="flex justify-center">
          <button type="button" onClick={() => setDrawerOpen((v) => !v)} className="px-4 py-1 text-xs text-slate-600 hover:text-brand-600 flex items-center gap-1 bg-white border-x border-b border-slate-200 rounded-b shadow-xs">
            <span>商品明细 {selectedOrder ? `(${selectedOrder.orderNo})` : ''}</span>
            {drawerOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>

        {drawerOpen && (
          <div className="p-3 max-h-52 overflow-auto bg-white border-t border-slate-200">
            {!selectedOrder ? (
              <div className="text-center text-xs text-slate-400 py-4">请点击上方列表中的任意一行单据预览商品明细</div>
            ) : (
              <div>
                <div className="flex items-center justify-between mb-2 text-xs">
                  <span className="font-semibold text-slate-700">
                    {selectedOrder.orderNo} · {selectedOrder.customerName}（共 {selectedOrder.items.length} 行）
                  </span>
                  {canPrintSales && <button type="button" onClick={() => { setPrintModalMode('print'); setPrintOrder(selectedOrder); }} className="text-brand-600 flex items-center gap-1 hover:underline">
                    <Printer className="w-3.5 h-3.5" /> 打印此单
                  </button>}
                </div>
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-100 text-slate-600">
                    <tr>
                      <th className="py-1.5 px-2">序号</th>
                      <th className="py-1.5 px-2">商品名称</th>
                      <th className="py-1.5 px-2">规格</th>
                      <th className="py-1.5 px-2">条形码</th>
                      <th className="py-1.5 px-2 text-right">数量</th>
                      <th className="py-1.5 px-2">单位</th>
                      <th className="py-1.5 px-2 text-right">单价</th>
                      <th className="py-1.5 px-2 text-right">金额</th>
                      <th className="py-1.5 px-2">行备注</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedOrder.items.map((it) => (
                      <tr key={it.id}>
                        <td className="py-1.5 px-2">{it.lineNo}</td>
                        <td className="py-1.5 px-2">
                          <div className="flex items-center gap-2">
                            <ProductThumb src={it.product?.images?.[0]} alt={it.productName} size="sm" />
                            <div>
                              <div className="font-medium text-slate-800">{it.productName}</div>
                              {it.barcode && <div className="text-[10px] text-slate-400 font-mono">{it.barcode}</div>}
                            </div>
                          </div>
                        </td>
                        <td className="py-1.5 px-2 text-slate-500">{it.spec || '-'}</td>
                        <td className="py-1.5 px-2 text-slate-500">{it.barcode || '-'}</td>
                        <td className="py-1.5 px-2 text-right font-mono">{it.qty}</td>
                        <td className="py-1.5 px-2">{it.unit}</td>
                        <td className="py-1.5 px-2 text-right font-mono">¥{fmtMoney(it.unitPrice)}</td>
                        <td className="py-1.5 px-2 text-right font-mono font-semibold">¥{fmtMoney(it.amount)}</td>
                        <td className="py-1.5 px-2 text-slate-400">{it.remark || ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 自定义导出销售单明细弹窗 */}
      {showExportModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between shrink-0">
              <span className="font-semibold text-sm">自定义导出销售单明细 (.xlsx)</span>
              <button type="button" onClick={() => setShowExportModal(false)}><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              <div className="flex flex-wrap items-center gap-6 bg-slate-50 p-3 rounded-sm border">
                <span className="font-semibold text-slate-700">导出范围：</span>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="exportScope"
                    disabled={checkedIds.length === 0}
                    checked={exportScope === 'selected'}
                    onChange={() => setExportScope('selected')}
                    className="accent-brand-500"
                  />
                  <span className={checkedIds.length === 0 ? 'text-slate-400' : 'font-medium text-brand-700'}>
                    仅导出已勾选的 {checkedIds.length} 张单据
                  </span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="exportScope"
                    checked={exportScope === 'all'}
                    onChange={() => setExportScope('all')}
                    className="accent-brand-500"
                  />
                  <span>导出当前筛选条件下的全部单据</span>
                </label>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700">1. 勾选需要导出的列（自动记忆本次选择）：</span>
                  <div className="space-x-3 text-brand-600">
                    <button type="button" onClick={() => saveExportCols(EXPORT_COL_OPTIONS.map((c) => c.key))} className="hover:underline">全选</button>
                    <button type="button" onClick={() => saveExportCols(DEFAULT_EXPORT_COLS)} className="hover:underline">推荐精简列</button>
                  </div>
                </div>

                <div>
                  <div className="text-[11px] text-slate-400 mb-1.5">单据主信息列（多商品单据导出时自动纵向合并单元格）</div>
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                    {EXPORT_COL_OPTIONS.filter((c) => c.group === 'order').map((c) => (
                      <label key={c.key} className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input type="checkbox" checked={exportCols.includes(c.key)} onChange={() => toggleExportCol(c.key)} className="accent-brand-500" />
                        <span>{c.label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="pt-2 border-t">
                  <div className="text-[11px] text-slate-400 mb-1.5">商品明细列（多商品单据自动按行展开）</div>
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                    {EXPORT_COL_OPTIONS.filter((c) => c.group === 'item').map((c) => (
                      <label key={c.key} className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input type="checkbox" checked={exportCols.includes(c.key)} onChange={() => toggleExportCol(c.key)} className="accent-brand-500" />
                        <span>{c.label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="pt-2 border-t">
                  <div className="text-[11px] text-slate-400 mb-1.5">附加导出项（自动记忆本次选择）</div>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeExportSummary}
                      onChange={(e) => saveIncludeExportSummary(e.target.checked)}
                      className="accent-brand-500"
                    />
                    <span>合计（在清单末尾增加合计行，包含中文大写与小写金额）</span>
                  </label>
                </div>
              </div>

              <div className="pt-3 border-t space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700">
                    2. 导出列前后顺序预览（共 {exportCols.length} 列，按从左到右排列，支持直接拖动或点箭头调整）：
                  </span>
                </div>
                {exportCols.length === 0 ? (
                  <div className="text-slate-400 py-2 bg-slate-50 rounded-sm border text-center">请先勾选至少一列</div>
                ) : (
                  <div className="flex flex-wrap gap-1.5 p-2.5 bg-slate-50 rounded-sm border max-h-44 overflow-y-auto">
                    {exportCols.map((key, idx) => {
                      const def = EXPORT_COL_OPTIONS.find((c) => c.key === key);
                      if (!def) return null;
                      const isDragging = dragColIdx === idx;
                      const isOver = dragOverIdx === idx && dragColIdx !== null && dragColIdx !== idx;
                      return (
                        <div
                          key={key}
                          draggable
                          onDragStart={(e) => {
                            setDragColIdx(idx);
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', String(idx));
                          }}
                          onDragOver={(e) => {
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                            if (dragOverIdx !== idx) setDragOverIdx(idx);
                          }}
                          onDragLeave={() => {
                            if (dragOverIdx === idx) setDragOverIdx(null);
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            const from = dragColIdx ?? Number(e.dataTransfer.getData('text/plain'));
                            if (Number.isFinite(from)) reorderExportCol(from, idx);
                            setDragColIdx(null);
                            setDragOverIdx(null);
                          }}
                          onDragEnd={() => {
                            setDragColIdx(null);
                            setDragOverIdx(null);
                          }}
                          title="按住直接拖动可调整列顺序"
                          className={`inline-flex items-center gap-1 bg-white border rounded-sm px-2 py-1 cursor-grab active:cursor-grabbing select-none transition ${
                            isDragging
                              ? 'opacity-40 border-brand-400'
                              : isOver
                                ? 'border-brand-500 ring-2 ring-brand-400/50 bg-brand-50'
                                : 'border-slate-300 hover:border-brand-400'
                          }`}
                        >
                          <GripVertical className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="text-[10px] text-slate-400 font-mono">{idx + 1}.</span>
                          <span className={def.group === 'order' ? 'text-slate-800 font-medium' : 'text-brand-700'}>
                            {def.label}
                          </span>
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveExportCol(idx, -1)}
                            title="左移一列"
                            className="p-0.5 text-slate-500 hover:text-brand-600 disabled:opacity-25"
                          >
                            <ChevronLeft className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === exportCols.length - 1}
                            onClick={() => moveExportCol(idx, 1)}
                            title="右移一列"
                            className="p-0.5 text-slate-500 hover:text-brand-600 disabled:opacity-25"
                          >
                            <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t">
                <button type="button" onClick={() => setShowExportModal(false)} className="px-4 py-1.5 border rounded-sm text-slate-600">取消</button>
                <button type="button" onClick={executeExport} className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium flex items-center gap-1">
                  <Download className="w-3.5 h-3.5" /> 立即导出 Excel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 导出记录弹窗（保留 7 天，一键重新下载） */}
      {showExportHistory && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-2xl overflow-hidden text-xs">
            <div className="px-5 py-3.5 border-b flex items-center justify-between">
              <div className="w-4" />
              <span className="font-semibold text-sm text-slate-800">导出记录</span>
              <button type="button" onClick={closeExportHistory} className="text-slate-400 hover:text-slate-700"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-4 space-y-2">
              <div className="text-[11px] text-slate-400">仅保存 7 天内导出的数据，支持随时重新下载</div>
              <div className="max-h-80 overflow-auto border rounded-sm">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-50 border-b text-slate-600">
                    <tr>
                      <th className="py-2 px-3">文件名</th>
                      <th className="py-2 px-3">导出时间</th>
                      <th className="py-2 px-3">状态</th>
                      <th className="py-2 px-3 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {exportHistoryError ? (
                      <tr><td colSpan={4} className="py-8 text-center text-red-600">{exportHistoryError}</td></tr>
                    ) : exportHistoryLoading ? (
                      <tr><td colSpan={4} className="py-8 text-center text-slate-400">加载中…</td></tr>
                    ) : exportRecords.length === 0 ? (
                      <tr><td colSpan={4} className="py-8 text-center text-slate-400">暂无导出记录</td></tr>
                    ) : (
                      exportRecords.map((rec) => (
                        <tr key={rec.filename} className="hover:bg-slate-50">
                          <td className="py-2 px-3 font-mono text-slate-700">{rec.filename}</td>
                          <td className="py-2 px-3 text-slate-500">{new Date(rec.exportedAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}</td>
                          <td className="py-2 px-3 text-emerald-600">导出成功</td>
                          <td className="py-2 px-3 text-right">
                            <a href={`/api/export/excel?download=${encodeURIComponent(rec.filename)}`} className="text-brand-600 hover:underline font-medium">
                              下载
                            </a>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 批量导入历史销售单弹窗 */}
      {showImport && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleImportSales} className="bg-white rounded-lg shadow-2xl w-full max-w-lg overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">批量导入历史销售单 (.xlsx)</span>
              <button type="button" onClick={() => { if (!importing) setShowImport(false); }} disabled={importing} className="disabled:opacity-40"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-4">
              <div className="bg-brand-50 border border-brand-200 text-brand-800 rounded-sm p-3 leading-5 space-y-1.5">
                <div>
                  按模板填写：同一张单多行商品填相同单号；单位留空 = 商品主单位，填写时必须是商品档案里的单位（系统按换算率扣库存）；金额按明细严格勾稽。写入前先整体检查，任何一行有错整份不导入并提示单号和行号；已存在的单号自动跳过。找不到的客户、商品会自动建档。
                </div>
                <div>
                  {/* This API endpoint returns an XLSX workbook; keep native download navigation. */}
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a href="/api/sales/import?template=1" className="text-brand-600 font-semibold underline">
                    下载销售单导入标准示例模板 (.xlsx)
                  </a>
                  <span className="ml-2 text-[11px] text-slate-500">（含多行商品单据示例与填写说明）</span>
                </div>
              </div>
              <input ref={importInputRef} type="file" accept=".xlsx" required onChange={(e) => setImportFile(e.target.files?.[0] || null)} className="w-full p-2 border border-dashed border-slate-300 rounded-sm bg-slate-50" />
              <label className="flex items-start gap-2 cursor-pointer p-2.5 bg-amber-50 border border-amber-200 rounded-sm text-amber-800">
                <input type="checkbox" checked={applyLedger} onChange={(e) => setApplyLedger(e.target.checked)} className="accent-brand-500 mt-0.5" />
                <div>
                  <div className="font-semibold">同步扣减商品库存并累加客户欠款（迁移历史单据建议不勾选）</div>
                  <div className="text-[11px] mt-0.5">若你已经通过商品表和客户表导入了最新库存与欠款，保持不勾选可避免重复扣减。</div>
                </div>
              </label>
              {importing && importProgress && (
                <div role="status" aria-live="polite" className="p-2.5 bg-brand-50 border border-brand-200 text-brand-800 rounded-sm">
                  {importProgress}
                </div>
              )}
              {importResult && (
                <div className={`p-3 rounded-sm space-y-1.5 ${importResult.partial ? 'bg-amber-50 border border-amber-300 text-amber-900' : 'bg-emerald-50 border border-emerald-200 text-emerald-800'}`}>
                  <div className="font-medium">
                    {importResult.partial ? '部分导入完成：' : '导入完成！'}成功导入 {importResult.created} 张销售单
                    {typeof importResult.createdItems === 'number' ? `（共 ${importResult.createdItems} 行商品明细）` : ''}
                    ，跳过重复 {importResult.skipped} 单（自动新建客户 {importResult.createdCustomers} 家、商品 {importResult.createdProducts} 个）。
                  </div>
                  {importResult.partial && (
                    <div role="alert" className="text-[11px] bg-white/70 border border-amber-200 rounded-sm p-2 space-y-1">
                      {importResult.error && <div className="font-medium">{importResult.error}</div>}
                      {typeof importResult.remainingOrders === 'number' && <div>失败批次及其后尚有约 {importResult.remainingOrders} 张单据待处理。</div>}
                      {importResult.retryHint && <div>{importResult.retryHint}</div>}
                      {importFile && <div>已保留当前 Excel 文件；处理失败原因后可再次点击“修复后重传”，已导入的单号会自动跳过。</div>}
                    </div>
                  )}
                  {importResult.warnings && importResult.warnings.length > 0 && (
                    <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-sm p-2 max-h-24 overflow-auto space-y-0.5">
                      <div className="font-semibold">金额核算提示：</div>
                      {importResult.warnings.map((w, i) => (
                        <div key={i}>• {w}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2 border-t">
                <button type="button" onClick={() => { if (!importing) setShowImport(false); }} disabled={importing} className="px-4 py-1.5 border rounded-sm disabled:opacity-40">关闭</button>
                <button type="submit" disabled={!importFile || importing} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">
                  {importing ? '后台导入中…' : importResult?.partial && importFile ? '修复后重传' : '开始导入'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {printOrder && (
        <PrintOrderModal
          key={printOrder.id}
          order={printOrder}
          initialMode={printModalMode}
          settings={settings}
          onClose={() => setPrintOrder(null)}
          onPrinted={(id) => {
            setItems((prev) => prev.map((o) => (o.id === id ? { ...o, printStatus: 'PRINTED' } : o)));
            setSelectedOrder((prev) => (prev && prev.id === id ? { ...prev, printStatus: 'PRINTED' } : prev));
          }}
        />
      )}

      {batchPrintIds && (
        <BatchPrintOrdersModal
          orderIds={batchPrintIds}
          initialOrders={items.filter((o) => batchPrintIds.includes(o.id))}
          orderType={fixedOrderType}
          settings={settings}
          onClose={() => setBatchPrintIds(null)}
          onPrinted={(id) => {
            setItems((prev) => prev.map((o) => (o.id === id ? { ...o, printStatus: 'PRINTED' } : o)));
            setSelectedOrder((prev) => (prev && prev.id === id ? { ...prev, printStatus: 'PRINTED' } : prev));
          }}
        />
      )}

      <ColumnConfigModal
        open={showColModal}
        title={`自定义${orderTypeLabel}列表列显示与顺序`}
        columns={columns}
        onChange={(next) => updateColumns(next, true)}
        onReset={() => updateColumns(buildDefaultSalesColumns(), true)}
        onClose={() => setShowColModal(false)}
      />
    </div>
  );
}
