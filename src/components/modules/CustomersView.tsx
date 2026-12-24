'use client';
import { CspStyled } from '@/lib/csp-nonce';
import { formatBusinessDate, currentBusinessMonth } from '@/lib/business-date';


import { appAlert, appConfirm } from '@/lib/app-dialog';
import { downloadExcelWithAlert } from '@/lib/excel-download';
import { submitAsyncImport } from '@/lib/async-import-client';
import { fetchJson } from '@/lib/client-fetch';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search, Printer, Share2, Download, Upload, RefreshCw, X, Settings } from 'lucide-react';
import { exportOrShareHdPng } from '@/lib/share-image';
import { buildReportBrowserPrintHtml } from '@/lib/print-layout';
import { getDocumentCspNonceAttribute } from '@/lib/csp-policy';
import { getMobileBridge } from '@/lib/mobile-bridge';
import { requestPdfExport } from '@/lib/export-pdf';
import { serializeElementWithComputedStyles } from '@/lib/export-html';
import { inlineSameOriginUploadImages } from '@/lib/export-html-images';
import { CustomerItem, CurrentUser, SystemSettings, fmtMoney } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';
import { buildCustomerCreatePayload, buildCustomerEditPayload, type CustomerEditForm } from '@/lib/customer-form-payload';
import { PaginationBar } from '@/components/PaginationBar';
import { RowMoreMenu, type RowMoreMenuItem } from '@/components/RowMoreMenu';

import { SortableColumnHeader } from '@/components/SortableColumnHeader';
import { SortDirection } from '@/lib/list-sorting';
import { isPageFullySelected, togglePageSelection, toggleRowSelection } from '@/lib/list-selection';
import {
  ColumnConfigModal,
  TableColumnPref,
  loadTableColumns,
  saveTableColumns,
  startAdjacentColumnResize,
} from '@/components/ColumnConfigModal';

type CustomerDetailOrder = {
  id: string;
  orderNo: string;
  orderDate: string | Date;
  receivableAmount: number | string;
  receivedAmount: number | string;
  unpaidAmount: number | string;
  remark: string | null;
};
type CustomerDetail = CustomerItem & {
  isActive?: boolean;
  unpaidOrders?: CustomerDetailOrder[];
};

const CUSTOMERS_COL_STORAGE_KEY = 'jh_erp_customers_cols_v1';
const CUSTOMER_SORT_KEYS: Record<string, string> = { name: 'name', contact: 'contact', phone: 'phone', address: 'address', paymentTerms: 'paymentTerms', creditLimit: 'creditLimit', debtBalance: 'debtBalance' };



const DEFAULT_CUSTOMER_COLUMNS: TableColumnPref[] = [
  { key: 'name', label: '客户名称', visible: true, widthPx: 190, minWidthPx: 110, align: 'left', locked: true },
  { key: 'contact', label: '联系人', visible: true, widthPx: 105, minWidthPx: 70, align: 'left' },
  { key: 'phone', label: '电话', visible: true, widthPx: 130, minWidthPx: 90, align: 'left' },
  { key: 'address', label: '收货地址', visible: true, widthPx: 190, minWidthPx: 90, align: 'left' },
  { key: 'paymentTerms', label: '账期', visible: true, widthPx: 100, minWidthPx: 70, align: 'left' },
  { key: 'creditLimit', label: '授信额度', visible: true, widthPx: 110, minWidthPx: 80, align: 'right' },
  { key: 'debtBalance', label: '当前累计欠款', visible: true, widthPx: 130, minWidthPx: 95, align: 'right' },
  { key: 'remark', label: '备注', visible: false, widthPx: 160, minWidthPx: 80, align: 'left' },
];

export function CustomersView({ currentUser, settings }: { currentUser: CurrentUser; settings?: SystemSettings }) {
  const canEditCustomerDebt = currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.customerDebt'] === true;
  const canExportCustomers = currentUser.role === 'ADMIN' || (currentUser.permissions?.['customers.export'] === true && currentUser.permissions?.['sensitive.customerDebt'] === true);
  // v2.1.93：与后端 `POST /api/customers/recalc-debt` 同口径——校准会读/写客户欠款金额，
  // 服务端除 `customers.recalcDebt` 外还要求 `sensitive.customerDebt`（见 recalc-debt/route.ts）。
  // 旧代码只判 `customers.recalcDebt`，只有校准权限的员工看得到入口、点进去直接 403。
  const canRecalcCustomerDebt = currentUser.role === 'ADMIN' || (currentUser.permissions?.['customers.recalcDebt'] === true && currentUser.permissions?.['sensitive.customerDebt'] === true);
  // v2.1.91：新增/导入/收款/对账/修改/删除按各自权限显示（旧代码对所有员工一律显示，点进去才 403）
  const canCreateCustomer = hasUserPermission(currentUser, 'customers.create');
  const canImportCustomers = hasUserPermission(currentUser, 'customers.import');
  const canCollectCustomer = hasUserPermission(currentUser, 'finance.collect');
  const canViewStatement = hasUserPermission(currentUser, 'customers.statement');
  const canModifyCustomer = hasUserPermission(currentUser, 'customers.edit');
  const canDeleteCustomer = hasUserPermission(currentUser, 'customers.delete');
  const canSeeCustomerDebt = hasUserPermission(currentUser, 'sensitive.customerDebt');
  // v2.1.91：待收金额按 sensitive.unpaidAmount（服务端已按同权限裁剪 unpaidOrders）
  const canSeeUnpaidAmount = hasUserPermission(currentUser, 'sensitive.unpaidAmount');
  const defaultTerms = settings?.defaultPaymentTerms || '月结30天';
  const [items, setItems] = useState<CustomerItem[]>([]);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [totalDebt, setTotalDebt] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [q, setQ] = useState('');
  const [onlyDebtors, setOnlyDebtors] = useState(false);
  // v2.1.23：隐藏停用客户（默认显示，已停用客户带「已停用」标签）
  const [hideDisabled, setHideDisabled] = useState(false);
  const [appliedFilters, setAppliedFilters] = useState({ q: '', onlyDebtors: false, hideDisabled: false });
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<{ key: string; direction: SortDirection }>({ key: 'debtBalance', direction: 'desc' });
  const currentPageIds = items.map((item) => item.id);
  const allChecked = isPageFullySelected(currentPageIds, checkedIds);

  // 自定义表格列显示、顺序与列宽
  const [columns, setColumns] = useState<TableColumnPref[]>(() => DEFAULT_CUSTOMER_COLUMNS.map((c) => ({ ...c })));
  const [showColModal, setShowColModal] = useState(false);

  useEffect(() => {
    setColumns(loadTableColumns(CUSTOMERS_COL_STORAGE_KEY, DEFAULT_CUSTOMER_COLUMNS));
  }, []);

  // v2.1.97：卸载时作废收款弹窗在途请求（切页/切模块后回来的响应不再写回已卸载的组件）
  // v2.1.98：客户详情弹窗的在途请求同样在卸载时作废
  // v2.1.99：对账单请求一并作废（序号 + abort）
  useEffect(() => () => {
    collectSeq.current += 1;
    collectAbortRef.current?.abort();
    collectAbortRef.current = null;
    viewSeq.current += 1;
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;
    stmtSeq.current += 1;
    stmtAbortRef.current?.abort();
    stmtAbortRef.current = null;
  }, []);

  const updateColumns = useCallback((next: TableColumnPref[], commit = true) => {
    setColumns(next);
    if (commit) saveTableColumns(CUSTOMERS_COL_STORAGE_KEY, next);
  }, []);

  const visibleColumns = useMemo(
    () => columns.filter((c) => c.locked || c.visible),
    [columns]
  );

  // 新建客户弹窗
  const [showNew, setShowNew] = useState(false);
  const [editCustomer, setEditCustomer] = useState<(CustomerEditForm & { id: string }) | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importMode, setImportMode] = useState<'skip' | 'update'>('skip');
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  /** v2.1.94：客户导入的同步防重入闩（`importing` 是异步 state，同一个 tick 里的第二次提交拦不住） */
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
  }, []);
  const importBusyRef = useRef(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [importResult, setImportResult] = useState<{ created: number; updated: number; skipped: number } | null>(null);
  const [newForm, setNewForm] = useState({ name: '', phone: '', contact: '', address: '', creditLimit: '0', debtBalance: '0', paymentTerms: '', remark: '' });

  // 独立只读客户详情：仅请求 GET，不复用编辑表单状态或提交逻辑
  const [viewCustomer, setViewCustomer] = useState<CustomerDetail | null>(null);
  const [viewCustomerLoading, setViewCustomerLoading] = useState(false);
  const [viewCustomerError, setViewCustomerError] = useState('');

  // 收款核销弹窗
  const [collectTarget, setCollectTarget] = useState<CustomerItem | null>(null);
  const [unpaidOrders, setUnpaidOrders] = useState<Array<{ id: string; orderNo: string; orderDate: string; unpaidAmount: number }>>([]);
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }>>([]);
  const [collectAccountId, setCollectAccountId] = useState('');
  const [collectAmount, setCollectAmount] = useState('');
  const [collectRemark, setCollectRemark] = useState('');
  const [collectSubmitting, setCollectSubmitting] = useState(false);
  /** v2.1.95：收款核销是写资金流的操作，`collectSubmitting` 是异步 state，同一 tick 内连点两次
   *  会重复核销（客户欠款被多冲一次、资金流水多一条）。同步 ref 作闩。 */
  const collectBusyRef = useRef(false);
  /** v2.1.95：列表 / 客户详情 / 对账单三路异步查询的序号守卫（丢过期响应） */
  const listSeq = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  /** v2.2.01：主列表的在途请求同样要在卸载时作废。旧代码只给收款弹窗/客户详情/对账单三路写了卸载 cleanup，
   *  列表请求一直跑到结束：切模块或登出后，迟到的响应还会写回已卸载组件的 items/total/loading。
   *  先递增序号再 abort 并置空句柄（与上面三路同一套规矩）。 */
  useEffect(() => () => {
    listSeq.current += 1;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
  }, []);
  const viewSeq = useRef(0);
  const viewAbortRef = useRef<AbortController | null>(null);
  const stmtSeq = useRef(0);
  /** v2.1.99：对账单请求的中止句柄。`loadStatement` 旧代码只有序号没有 abort：关弹窗或切客户后
   *  在途请求仍会跑完，慢响应占着连接、关闭后也不释放；`closeStatement` 统一作废序号 + abort + 清状态。 */
  const stmtAbortRef = useRef<AbortController | null>(null);
  /** v2.2.00：对账单「高清图片发微信」的同步防重入闩 */
  const statementShareBusyRef = useRef(false);
  /** v2.1.97：收款核销弹窗的打开序号 + 中止句柄。`openCollect` 先清空待核销列表与账户，再并发拉两个接口；
   *  旧代码没有序号：点 A 客户收款还没回来就关掉弹窗去点 B，A 的慢响应会把 B 的待核销单与账户列表写成 A 的，
   *  “按单核销”就可能把 B 的收款核销到 A 的单据上。关闭弹窗与卸载时同时 abort。 */
  const collectSeq = useRef(0);
  const collectAbortRef = useRef<AbortController | null>(null);
  const [recalcSubmitting, setRecalcSubmitting] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [deletingCustomerId, setDeletingCustomerId] = useState<string | null>(null);
  const [togglingCustomerId, setTogglingCustomerId] = useState<string | null>(null);
  // v2.1.96：客户建/改/删/停用与欠款重算的同步闩。这些入口旧代码只判 state（甚至先 await appConfirm 再上锁），
  // 同一 tick 的两次提交都能进去——双击保存会建出两家同名客户、确认框开着时能再弹一个框。
  const createCustomerBusyRef = useRef(false);
  const editCustomerBusyRef = useRef(false);
  const deleteCustomerBusyRef = useRef(false);
  const toggleCustomerBusyRef = useRef(false);
  const recalcDebtBusyRef = useRef(false);

  // 对账单弹窗
  const [statementCustomer, setStatementCustomer] = useState<CustomerItem | null>(null);
  // v2.1.93：对账单默认区间按 Asia/Shanghai 业务月（当月起 → 今天），不用浏览器本地时区
  const [stmtStart, setStmtStart] = useState(() => currentBusinessMonth().from);
  const [stmtEnd, setStmtEnd] = useState(() => formatBusinessDate(new Date()));
  // v2.2.38：对账单抬头「周期」显示实际查询的区间，不再跟着输入框当前值变
  const [stmtRange, setStmtRange] = useState<{ start: string; end: string }>({ start: '', end: '' });
  const stmtPrintRef = useRef<HTMLDivElement>(null);
  const statementPrintBusyRef = useRef(false);
  const [stmtData, setStmtData] = useState<{
    shop: { shopName: string; shopPhone: string; shopAddress: string };
    summary: {
      periodSales: number; periodReturns: number; periodReceived: number; currentDebtBalance: number;
      /** v2.1.89 新增（旧响应没有这些字段，前端已做兼容） */
      periodReceivedCash?: number; periodDiscount?: number; periodPrepayDeduct?: number;
      periodCashRefund?: number; periodOpeningDoc?: number; openingDebt?: number; periodDebt?: number; closingDebt?: number;
    };
    /** v2.1.89 新增：统一的流水账明细（销售/退货/收款/现金退款/期初欠款单） */
    entries?: Array<{
      id: string; seq: number; bizDate: string; docNo: string; docType: string;
      kind: 'SALE' | 'RETURN' | 'RECEIPT' | 'CASH_REFUND' | 'OPENING';
      receivableAmount: number; receivedAmount: number; discountAmount: number; prepayDeduct: number;
      debtDelta: number; cumulativeDebt: number; remark: string;
    }>;
    totals?: { receivableAmount: number; receivedAmount: number; discountAmount: number; prepayDeduct: number; cashRefund: number; debtDelta: number };
    orders: Array<{ id: string; orderNo: string; orderDate: string; orderType: string; receivableAmount: number; receivedAmount: number; unpaidAmount?: number }>;
    receipts: Array<{ id: string; flowNo: string; bizDate: string; amount: number; account: { name: string }; remark: string | null }>;
  } | null>(null);

  function handleSort(key: string) {
    setSort((previous) => ({ key, direction: previous.key === key && previous.direction === 'asc' ? 'desc' : 'asc' }));
    setPage(1);
  }

  const loadCustomers = useCallback(async () => {
    // v2.1.95：切页 / 改筛选 / 排序时旧慢响应可能后回来，把新条件的结果与合计覆盖成旧条件的。
    // 序号（只让最新一次写回）+ AbortController（直接把旧请求掐掉）。
    const seq = ++listSeq.current;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        sort: 'debt',
        sortBy: sort.key,
        sortDir: sort.direction,
        ...(canEditCustomerDebt && appliedFilters.onlyDebtors ? { onlyDebtors: '1' } : {}),
        ...(appliedFilters.hideDisabled ? {} : { includeDisabled: '1' }),
        ...(appliedFilters.q.trim() ? { q: appliedFilters.q.trim() } : {}),
      });
      const res = await fetchJson<{ items?: CustomerItem[]; total?: number; totalDebt?: number; totalPages?: number }>(`/api/customers?${params}`, { signal: controller.signal }, '加载客户列表失败');
      if (seq !== listSeq.current) return;
      if (!res.ok) {
        appAlert(res.error);
        return;
      }
      const data = res.data;
      setItems(data.items || []);
      setTotal(data.total || 0);
      setTotalDebt(data.totalDebt || 0);
      setTotalPages(data.totalPages || 1);
    } finally {
      if (seq === listSeq.current) setLoading(false);
    }
  }, [page, pageSize, appliedFilters, sort, canEditCustomerDebt]);

  useEffect(() => {
    loadCustomers();
  }, [loadCustomers]);

  useEffect(() => {
    if (canEditCustomerDebt) return;
    setOnlyDebtors(false);
    setAppliedFilters((prev) => prev.onlyDebtors ? { ...prev, onlyDebtors: false } : prev);
    setCheckedIds([]);
  }, [canEditCustomerDebt]);

  async function openCollect(c: CustomerItem) {
    const seq = ++collectSeq.current;
    collectAbortRef.current?.abort();
    const controller = new AbortController();
    collectAbortRef.current = controller;
    setCollectTarget(c);
    setCollectAmount(c.debtBalance > 0 ? String(c.debtBalance) : '');
    setCollectRemark('');
    setSelectedOrderIds([]);
    setUnpaidOrders([]);
    const [ordersRes, finRes] = await Promise.all([
      // v2.1.91：无 `sensitive.unpaidAmount` 时接口必 403，直接跳过请求；单个请求失败（403/网络抖动）
      // 只降级为空列表，不能拖垮收款账户列表的独立加载。
      canSeeUnpaidAmount
        ? fetch(`/api/finance/unpaid-orders?kind=RECEIPT&partyId=${encodeURIComponent(c.id)}`, { signal: controller.signal })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null),
      // v2.1.91：同一缺陷的收款入口——只有 `finance.collect` 没有 `finance.view` 的员工原来取不到账户
      fetch('/api/finance/accounts?options=1', { signal: controller.signal }).then((r) => (r.ok ? r.json() : { items: [] })).catch(() => ({ items: [] })),
    ]);
    // v2.1.97：请求回来时弹窗可能已经关了或已换成另一位客户——只有最新一次才能写回
    if (seq !== collectSeq.current) return;
    setUnpaidOrders(ordersRes?.items || []);
    const accs = finRes.items || [];
    setAccounts(accs);
    if (accs[0]) setCollectAccountId(accs[0].id);
  }

  /** v2.1.97：关闭收款弹窗（取消、右上角 ×、核销成功）都走这里：作废在途请求再清状态 */
  function closeCollect() {
    collectSeq.current += 1;
    collectAbortRef.current?.abort();
    collectAbortRef.current = null;
    setCollectTarget(null);
  }

  async function openCustomerView(c: CustomerItem) {
    // v2.1.95：连点两行客户时，先发的慢响应后回来会把后点的那张详情覆盖掉（标题是 A、内容是 B）。
    const seq = ++viewSeq.current;
    viewAbortRef.current?.abort();
    const controller = new AbortController();
    viewAbortRef.current = controller;
    setViewCustomer(null);
    setViewCustomerError('');
    setViewCustomerLoading(true);
    try {
      const res = await fetch(`/api/customers/${c.id}`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (seq !== viewSeq.current) return;
      if (!res.ok) throw new Error(data.error || '读取客户详情失败');
      setViewCustomer(data.customer ? { ...data.customer, unpaidOrders: data.unpaidOrders || [] } : null);
      if (!data.customer) setViewCustomerError('未获取到客户详情');
    } catch (error) {
      // 主动 abort 的那次不进错误分支：详情已被后一次请求接管
      if (seq !== viewSeq.current) return;
      setViewCustomerError(error instanceof Error ? error.message : '读取客户详情失败');
    } finally {
      if (seq === viewSeq.current) setViewCustomerLoading(false);
    }
  }

  /** v2.1.98：关闭客户详情弹窗（右上角 ×、底部关闭）统一走这里：作废在途请求再清状态 */
  function closeCustomerView() {
    viewSeq.current += 1;
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;
    setViewCustomerLoading(false);
    setViewCustomer(null);
    setViewCustomerError('');
  }

  async function submitCollect(e: React.FormEvent) {
    e.preventDefault();
    if (!collectTarget || collectBusyRef.current) return;
    collectBusyRef.current = true;
    setCollectSubmitting(true);
    try {
      const res = await fetch(`/api/customers/${collectTarget.id}/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: collectAccountId,
          amount: Number(collectAmount),
          remark: collectRemark || undefined,
          orderIds: selectedOrderIds.length > 0 ? selectedOrderIds : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(data.error || '收款核销失败');
        return;
      }
      closeCollect();
      loadCustomers();
    } catch {
      appAlert('收款核销失败，请检查服务器连接');
    } finally {
      collectBusyRef.current = false;
      setCollectSubmitting(false);
    }
  }

  async function loadStatement(c: CustomerItem, startArg?: string, endArg?: string) {
    /**
     * v2.1.91：先判状态再渲染。旧代码 `const data = await res.json(); setStmtData(data)` 不管 HTTP 状态，
     * 接口返回 400/403/404/500（或 HTML 错误页）时 `stmtData.shop.shopName` 直接抛异常，对账单弹窗白屏崩溃。
     * 失败时给出明确提示并清掉本次的客户与数据，弹窗回到「未打开」状态。
     */
    // v2.2.57：从客户列表打开对账单（未显式传起止日期）时重置为当月默认区间，避免沿用上一客户的自定义筛选
    const isInitialOpen = startArg === undefined && endArg === undefined;
    const s = isInitialOpen ? currentBusinessMonth().from : (startArg ?? stmtStart);
    const e = isInitialOpen ? formatBusinessDate(new Date()) : (endArg ?? stmtEnd);
    if (isInitialOpen) {
      setStmtStart(s);
      setStmtEnd(e);
    }
    if (statementCustomer?.id !== c.id) {
      setStmtData(null);
    }
    const seq = ++stmtSeq.current;
    stmtAbortRef.current?.abort();
    const controller = new AbortController();
    stmtAbortRef.current = controller;
    const res = await fetchJson<NonNullable<typeof stmtData>>(`/api/customers/${c.id}/statement?startDate=${s}&endDate=${e}`, { signal: controller.signal }, '加载对账单失败');
    // v2.1.95：连续改区间/换客户时，先发的慢响应后回来会盖掉后一次的对账单
    // v2.1.99：弹窗已关闭（closeStatement 递增了序号并 abort）时连错误提示都不弹
    if (seq !== stmtSeq.current) return;
    if (!res.ok || !res.data || !res.data.shop) {
      await appAlert(res.ok ? '对账单数据不完整，请稍后重试' : res.error);
      setStatementCustomer(null);
      setStmtData(null);
      return;
    }
    setStatementCustomer(c);
    setStmtRange({ start: s, end: e });
    setStmtData(res.data);
  }

  /** v2.1.99：关闭对账单弹窗（右上角 ×、接口失败）统一走这里：作废序号 + 中止在途请求 + 清状态 */
  function closeStatement() {
    stmtSeq.current += 1;
    stmtAbortRef.current?.abort();
    stmtAbortRef.current = null;
    setStatementCustomer(null);
    setStmtData(null);
  }

  /** v2.2.00：对账单「高清图片发微信」抽为独立处理函数：同步 useRef 闩防重入，失败时 appAlert 明示
   *  （旧代码是内联 async onClick，无锁、无 catch，失败只会变成未处理的 Promise 拒绝）。 */
  async function handleShareStatementImage() {
    if (statementShareBusyRef.current) return;
    if (!stmtPrintRef.current || !statementCustomer) return;
    statementShareBusyRef.current = true;
    try {
      await exportOrShareHdPng(
        stmtPrintRef.current,
        `对账单_${statementCustomer.name}_${stmtRange.start || stmtStart}_${stmtRange.end || stmtEnd}.png`,
        `客户对账单 ${statementCustomer.name}`
      );
    } catch (e) {
      await appAlert(e instanceof Error && e.message ? e.message : '导出对账单图片失败，请重试');
    } finally {
      statementShareBusyRef.current = false;
    }
  }

  /** v2.2.17：客户对账单打印改用计算样式序列化 + 隔离打印 iframe（移动端走 AirPrint），避免 #erp-print-area 的 position:fixed 截断多页 */
  async function handlePrintStatement() {
    if (statementPrintBusyRef.current) return;
    if (!stmtPrintRef.current || !statementCustomer) return;
    statementPrintBusyRef.current = true;
    try {
      const docTitle = `客户欠款对账单-${statementCustomer.name}`;
      const snapshot = serializeElementWithComputedStyles(stmtPrintRef.current);
      const bridge = getMobileBridge();
      if (bridge) {
        const pdf = await requestPdfExport({
          html: snapshot.html,
          styleCss: snapshot.styleCss,
          filename: `${docTitle}.pdf`,
          widthMm: 210,
          heightMm: 297,
        });
        const { blobToBase64 } = await import('@/lib/mobile-bridge');
        const result = await bridge.printPdf({ base64: await blobToBase64(pdf), jobName: docTitle });
        if (!result.ok && result.error !== 'cancelled') {
          await appAlert(`打印失败：${result.error || '未知错误'}`);
        }
        return;
      }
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
          landscape: false,
          silent: false,
          printFont: 'template',
          pageMarginMm: 8,
          fitToPageWidth: true,
        });
        if (!res.ok && res.error && res.error !== 'cancelled') {
          await appAlert(`打印失败：${res.error}`);
        }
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
            title: docTitle,
            styleCss: snapshot.styleCss,
            html: snapshot.html,
            nonceAttr: getDocumentCspNonceAttribute(),
            pageMarginMm: 8,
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
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) {
        await appAlert(e instanceof Error && e.message ? e.message : '打印对账单失败，请重试');
      }
    } finally {
      statementPrintBusyRef.current = false;
    }
  }

  async function handleImportCustomers(e: React.FormEvent) {
    e.preventDefault();
    if (!importFile) return;
    if (importBusyRef.current) return;
    importBusyRef.current = true;
    setImporting(true);
    setImportResult(null);
    setImportProgress('正在上传文件并创建导入任务…');
    try {
      const fd = new FormData();
      fd.append('file', importFile);
      fd.append('mode', importMode);
      const result = await submitAsyncImport('/api/customers/import', fd, {
        onProgress: (message) => setImportProgress(message),
      });
      const d = result.body as NonNullable<typeof importResult> & { error?: string; warnings?: string[] };
      if (result.status < 200 || result.status >= 300) { appAlert(d.error || `导入失败（HTTP ${result.status}）`); return; }
      setImportResult({ created: d.created, updated: d.updated, skipped: d.skipped });
      const notes = [d.error, ...((d.warnings as string[] | undefined) || []).slice(0, 10)].filter(Boolean);
      if (notes.length) appAlert(notes.join('\n'));
      setImportFile(null);
      if (importInputRef.current) importInputRef.current.value = '';
      loadCustomers();
    } catch {
      appAlert('导入失败，请检查服务器连接');
    } finally {
      importBusyRef.current = false;
      setImporting(false);
      setImportProgress('');
    }
  }

  async function handleSaveEditCustomer(e: React.FormEvent) {
    e.preventDefault();
    if (!editCustomer || editCustomerBusyRef.current) return;
    editCustomerBusyRef.current = true;
    setEditSubmitting(true);
    try {
      const res = await fetch(`/api/customers/${editCustomer.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCustomerEditPayload(editCustomer, canEditCustomerDebt)),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '保存客户修改失败');
        return;
      }
      setEditCustomer(null);
      await loadCustomers();
    } catch {
      appAlert('保存客户修改失败，请检查服务器连接');
    } finally {
      editCustomerBusyRef.current = false;
      setEditSubmitting(false);
    }
  }

  async function handleDeleteCustomer(c: CustomerItem) {
    // v2.1.96：锁在 `appConfirm` 之前拿（旧代码先 await 确认、回来才 setDeletingCustomerId）
    if (deleteCustomerBusyRef.current) return;
    deleteCustomerBusyRef.current = true;
    try {
      if (!(await appConfirm(`确定要删除客户「${c.name}」吗？`))) return;
      setDeletingCustomerId(c.id);
      const res = await fetch(`/api/customers/${c.id}`, { method: 'DELETE' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '删除客户失败');
        return;
      }
      loadCustomers();
    } catch {
      appAlert('删除客户失败，请检查服务器连接');
    } finally {
      deleteCustomerBusyRef.current = false;
      setDeletingCustomerId(null);
    }
  }

  // v2.1.23：停用 / 启用（停用后客户仍在列表显示，但开单时不能选择）
  async function handleToggleCustomerEnabled(c: CustomerItem) {
    // v2.1.96：同样在 `appConfirm` 之前上锁
    if (toggleCustomerBusyRef.current) return;
    toggleCustomerBusyRef.current = true;
    const enabling = c.isEnabled === false;
    try {
      if (!enabling && !(await appConfirm(`确定要停用客户「${c.name}」吗？停用后开单时不能再选择该客户，历史单据、欠款与收款不受影响，可随时启用。`))) return;
      setTogglingCustomerId(c.id);
      const res = await fetch(`/api/customers/${c.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isEnabled: enabling }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || (enabling ? '启用客户失败' : '停用客户失败'));
        return;
      }
      loadCustomers();
    } catch {
      appAlert(`${enabling ? '启用' : '停用'}客户失败，请检查服务器连接`);
    } finally {
      toggleCustomerBusyRef.current = false;
      setTogglingCustomerId(null);
    }
  }

  function openEditCustomer(c: CustomerItem) {
    setEditCustomer({
      id: c.id,
      name: c.name,
      contact: c.contact || '',
      phone: c.phone || '',
      address: c.address || '',
      ...(canEditCustomerDebt ? { creditLimit: String(c.creditLimit ?? 0) } : {}),
      paymentTerms: c.paymentTerms || '',
      remark: c.remark || '',
    });
  }

  /** 「更多」菜单：修改 / 删除 / 停用（启用）；系统默认零售客户、批发客户不能删除或停用 */
  function moreMenuItems(c: CustomerItem): RowMoreMenuItem[] {
    const isSystemDefault = Boolean(c.isDefaultWalkIn || c.isDefaultWholesale);
    const reason = '系统默认零售客户 / 批发客户不能删除或停用';
    return [
      ...(canModifyCustomer ? [{ key: 'edit', label: '修改', onSelect: () => openEditCustomer(c) }] : []),
      ...(canDeleteCustomer ? [{ key: 'delete', label: deletingCustomerId === c.id ? '删除中...' : '删除', danger: true, disabled: isSystemDefault || deletingCustomerId === c.id, disabledReason: deletingCustomerId === c.id ? '正在删除该客户' : reason, onSelect: () => handleDeleteCustomer(c) }] : []),
      ...(canModifyCustomer ? [{ key: 'toggle', label: togglingCustomerId === c.id ? '处理中...' : c.isEnabled === false ? '启用' : '停用', disabled: isSystemDefault || togglingCustomerId === c.id, disabledReason: togglingCustomerId === c.id ? '正在处理该客户' : reason, onSelect: () => handleToggleCustomerEnabled(c) }] : []),
    ];
  }

  async function handleRecalcDebt() {
    if (recalcDebtBusyRef.current) return;
    recalcDebtBusyRef.current = true;
    setRecalcSubmitting(true);
    try {
      // v1.37：先预览会被改动的客户，再确认执行
      const preview = await fetch('/api/customers/recalc-debt?dryRun=1', { method: 'POST' });
      const p = await preview.json().catch(() => ({}));
      if (!preview.ok) {
        appAlert(p.error || '预览校准结果失败');
        return;
      }
      if (!p.changedCount) {
        appAlert('所有客户的累计欠款都与单据一致，无需校准。');
        return;
      }
      const sample = (p.changes || [])
        .slice(0, 15)
        .map((c: { name: string; before: number; after: number }) => `${c.name || '（未命名）'}：¥${fmtMoney(c.before)} → ¥${fmtMoney(c.after)}`)
        .join('\n');
      const more = p.changedCount > 15 ? `\n……共 ${p.changedCount} 家` : '';
      if (!(await appConfirm(`将按「期初欠款单 + 有效销售/退货单 − 未核销收款」重算欠款，以下客户的欠款会被改动：\n\n${sample}${more}\n\n没有单据支撑的欠款（例如 v1.37 之前新建客户时直接填写、未生成期初欠款单的金额）会被清除。是否继续？`))) return;
      const res = await fetch('/api/customers/recalc-debt', { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '重算欠款失败');
        return;
      }
      appAlert(`校准完成！共调整 ${d.updatedCount} 家；当前有欠款客户 ${d.debtorCount} 家，实际累计应收欠款：¥${fmtMoney(d.totalDebt)}`);
      loadCustomers();
    } catch {
      appAlert('校准欠款失败，请检查服务器连接');
    } finally {
      recalcDebtBusyRef.current = false;
      setRecalcSubmitting(false);
    }
  }
  async function handleCreateCustomer(e: React.FormEvent) {
    e.preventDefault();
    if (createCustomerBusyRef.current) return;
    createCustomerBusyRef.current = true;
    setCreateSubmitting(true);
    try {
      const res = await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCustomerCreatePayload(newForm, canEditCustomerDebt)),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '新增客户失败');
        return;
      }
      setShowNew(false);
      setNewForm({ name: '', phone: '', contact: '', address: '', creditLimit: '0', debtBalance: '0', paymentTerms: '', remark: '' });
      await loadCustomers();
    } catch {
      appAlert('新增客户失败，请检查服务器连接');
    } finally {
      createCustomerBusyRef.current = false;
      setCreateSubmitting(false);
    }
  }

  /** 对账单汇总：新接口给全字段，旧响应（缓存/回滚版本）缺失时用默认值补齐，保证弹窗不空白 */
  function summarizeStatement(data: typeof stmtData) {
    const summary = data?.summary;
    const currentDebtBalance = Number(summary?.currentDebtBalance ?? 0);
    const periodSales = Number(summary?.periodSales ?? 0);
    const periodReturns = Number(summary?.periodReturns ?? 0);
    const periodReceived = Number(summary?.periodReceived ?? 0);
    const periodCashRefund = Number(summary?.periodCashRefund ?? 0);
    const periodOpeningDoc = Number(summary?.periodOpeningDoc ?? 0);
    const periodDebt = Number(summary?.periodDebt ?? (periodSales - periodReturns - periodReceived + periodCashRefund + periodOpeningDoc));
    return {
      periodSales,
      periodReturns,
      periodReceived,
      currentDebtBalance,
      periodReceivedCash: Number(summary?.periodReceivedCash ?? periodReceived),
      periodDiscount: Number(summary?.periodDiscount ?? 0),
      periodPrepayDeduct: Number(summary?.periodPrepayDeduct ?? 0),
      periodCashRefund,
      periodOpeningDoc,
      openingDebt: Number(summary?.openingDebt ?? (currentDebtBalance - periodDebt)),
      periodDebt,
      closingDebt: Number(summary?.closingDebt ?? currentDebtBalance),
    };
  }
  const stmtSummary = summarizeStatement(stmtData);
  // v2.1.93：期初/期末/结余这些欠款余额字段，服务端已按 `sensitive.customerDebt` 剔除（见 customers/[id]/statement）。
  // 旧代码直接 `fmtMoney(undefined)` → 印出假的 ¥0.00，还拼成「期初 ¥0.00 … ＝ 期末 ¥0.00」的自相矛盾公式。
  const stmtDebtText = (value: number | null | undefined) =>
    canSeeCustomerDebt && value !== null && value !== undefined && Number.isFinite(Number(value)) ? `¥${fmtMoney(value)}` : '—';

  return (
    <div className="flex flex-col h-full bg-white">
      <div className="p-3 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center justify-between gap-2 sm:gap-3 text-xs min-w-0">
        {/* v2.1.16：手机上工具按钮横向换行排列（短文字），不再每个按钮独占一整行 */}
        <div data-mobile-toolbar className="flex flex-row flex-wrap items-center gap-2 sm:gap-3 min-w-0">
          {canCreateCustomer && <button
            type="button"
            onClick={() => setShowNew(true)}
            className="flex min-h-11 sm:min-h-0 items-center justify-center gap-1 px-3.5 py-2 sm:py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
          >
            <Plus className="w-3.5 h-3.5" /> 新增客户
          </button>}
          {canImportCustomers && <button
            type="button"
            onClick={() => { setImportResult(null); setImportFile(null); setShowImport(true); }}
            className="flex min-h-11 sm:min-h-0 items-center justify-center gap-1 px-3 py-2 sm:py-1.5 rounded-sm border border-brand-500 text-brand-600 hover:bg-brand-50 font-medium"
          >
            <Upload className="w-3.5 h-3.5" /> 导入<span className="hidden sm:inline">客户 (.xlsx)</span>
          </button>}
          {canExportCustomers && <button
            type="button"
            onClick={() => void downloadExcelWithAlert(
              `/api/export/excel?type=customers${canEditCustomerDebt && appliedFilters.onlyDebtors ? '&onlyDebtors=1' : ''}&q=${encodeURIComponent(appliedFilters.q)}${checkedIds.length > 0 ? `&ids=${encodeURIComponent(checkedIds.join(','))}` : ''}`,
              '客户列表.xlsx',
            )}
            className="flex min-h-11 sm:min-h-0 items-center justify-center gap-1 px-3 py-2 sm:py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-slate-600"
          ><Download className="w-3.5 h-3.5" /> {checkedIds.length > 0 ? `导出勾选 (${checkedIds.length})` : <>导出<span className="hidden sm:inline"> Excel (.xlsx)</span></>}</button>}
          {canRecalcCustomerDebt && <button
            type="button"
            disabled={recalcSubmitting}
            onClick={handleRecalcDebt}
            title="按数据库实际销售单据重新计算所有客户累计欠款"
            className="flex min-h-11 sm:min-h-0 items-center justify-center gap-1 px-3 py-2 sm:py-1.5 rounded-sm border border-amber-400 text-amber-700 bg-amber-50 hover:bg-amber-100 font-medium"
          >
            <RefreshCw className="w-3.5 h-3.5" /> <span className="hidden sm:inline">按单据</span>校准欠款
          </button>}
          <button
            type="button"
            onClick={() => setShowColModal(true)}
            title="自定义客户列表显示列与顺序"
            className="flex min-h-11 sm:min-h-0 items-center justify-center gap-1 px-3 py-2 sm:py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-slate-600 hover:text-brand-600"
          >
            <Settings className="w-3.5 h-3.5" /> <span className="sm:hidden">列设置</span><span className="hidden sm:inline">自定义列/顺序</span>
          </button>
          {canEditCustomerDebt && <label className="inline-flex min-h-11 sm:min-h-0 items-center gap-2 cursor-pointer text-slate-700">
            <input
              type="checkbox"
              checked={onlyDebtors}
              onChange={(e) => setOnlyDebtors(e.target.checked)}
              className="w-5 h-5 accent-brand-500"
            />
            <span>仅看欠款客户</span>
          </label>}
          <label className="inline-flex min-h-11 sm:min-h-0 items-center gap-2 cursor-pointer text-slate-700">
            <input
              type="checkbox"
              checked={hideDisabled}
              data-filter="hide-disabled"
              onChange={(e) => {
                // 勾选即生效（与搜索框分开，不需要再点搜索）
                setHideDisabled(e.target.checked);
                setCheckedIds([]);
                setPage(1);
                setAppliedFilters((prev) => ({ ...prev, hideDisabled: e.target.checked }));
              }}
              className="w-5 h-5 accent-brand-500"
            />
            <span>隐藏停用客户</span>
          </label>
          {canSeeCustomerDebt && <span className="px-2.5 py-1 rounded-sm bg-red-50 text-red-600 font-semibold">
            当前筛选累计应收欠款：¥{fmtMoney(totalDebt)}
          </span>}
          {checkedIds.length > 0 && (
            <span className="inline-flex items-center gap-2 px-2 py-1 rounded-sm bg-brand-50 text-brand-700">
              已勾选 {checkedIds.length} 个客户
              <button type="button" onClick={() => setCheckedIds([])} className="underline">取消选择</button>
            </span>
          )}
        </div>

        <div className="flex w-full sm:w-auto min-w-0">
          <div className="relative flex-1 min-w-0 sm:flex-none">
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={onEnterKeyDown(() => {
                const effectiveOnlyDebtors = canEditCustomerDebt && onlyDebtors;
                const filtersChanged = q.trim() !== appliedFilters.q.trim() || effectiveOnlyDebtors !== appliedFilters.onlyDebtors;
                if (filtersChanged) setCheckedIds([]);
                setPage(1);
                setAppliedFilters({ q, onlyDebtors: effectiveOnlyDebtors, hideDisabled });
              })}
              placeholder="客户名称 / 拼音首字母 / 电话"
              className="w-full sm:w-56 h-11 sm:h-8 pl-2.5 pr-7 border border-slate-300 rounded-l focus:border-brand-500 focus:outline-hidden"
            />
            <SearchClearButton
              visible={Boolean(q)}
              onClear={() => {
                const effectiveOnlyDebtors = canEditCustomerDebt && onlyDebtors;
                const filtersChanged = appliedFilters.q.trim() !== '' || effectiveOnlyDebtors !== appliedFilters.onlyDebtors;
                if (filtersChanged) setCheckedIds([]);
                setQ('');
                setPage(1);
                setAppliedFilters({ q: '', onlyDebtors: effectiveOnlyDebtors, hideDisabled });
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => {
              const effectiveOnlyDebtors = canEditCustomerDebt && onlyDebtors;
              const filtersChanged = q.trim() !== appliedFilters.q.trim() || effectiveOnlyDebtors !== appliedFilters.onlyDebtors;
              if (filtersChanged) setCheckedIds([]);
              setPage(1);
              setAppliedFilters({ q, onlyDebtors: effectiveOnlyDebtors, hideDisabled });
            }}
            aria-label="搜索客户"
            className="min-w-12 h-11 sm:h-8 px-3 bg-brand-500 text-white rounded-r"
          >
            <Search className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 min-w-0 overflow-auto">
        <div className="sm:hidden p-3 space-y-3">
          {loading ? (
            <div className="py-10 text-center text-slate-400">正在加载客户档案...</div>
          ) : items.length === 0 ? (
            <div className="py-10 text-center text-slate-400">暂无客户数据</div>
          ) : items.map((c, rowIdx) => (
            <article key={c.id} className={`rounded-md border p-3 min-w-0 ${checkedIds.includes(c.id) ? 'border-brand-300 bg-brand-50/80' : 'border-slate-200 bg-white'}`}>
              <div className="flex items-start gap-2">
                <input type="checkbox" checked={checkedIds.includes(c.id)} onChange={() => setCheckedIds((previous) => toggleRowSelection(previous, c.id))} aria-label={`选择客户 ${c.name}`} className="mt-1 w-5 h-5 shrink-0 accent-brand-500" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className={`font-semibold text-sm break-words ${c.isEnabled === false ? 'text-slate-400' : 'text-slate-800'}`}>{c.name}{c.isDefaultWalkIn && <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-sm bg-slate-100 text-slate-500">默认散客</span>}{c.isEnabled === false && <span data-customer-disabled className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-sm bg-amber-50 text-amber-700 border border-amber-200">已停用</span>}</h3>
                    <span className="shrink-0 text-xs text-slate-400">{(page - 1) * pageSize + rowIdx + 1}</span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                    {visibleColumns.filter((col) => col.key !== 'name').map((col) => {
                      const values: Record<string, React.ReactNode> = {
                        contact: c.contact || '-', phone: c.phone || '-', address: c.address || '-',
                        paymentTerms: c.paymentTerms?.trim() || '未设置',
                        creditLimit: canSeeCustomerDebt && c.creditLimit != null ? (c.creditLimit > 0 ? `¥${fmtMoney(c.creditLimit)}` : '未设置') : '—',
                        debtBalance: canSeeCustomerDebt
                          ? <span className={c.debtBalance > 0 ? 'font-bold text-red-600' : 'font-bold text-emerald-600'}>¥{fmtMoney(c.debtBalance)}</span>
                          : <span>—</span>,
                        remark: c.remark || '-',
                      };
                      return <div key={col.key} className="min-w-0"><dt className="text-slate-500">{col.label}</dt><dd className="mt-0.5 text-slate-800 break-words">{values[col.key] ?? '-'}</dd></div>;
                    })}
                  </div>
                  <div className="mt-3 pt-2 border-t border-slate-100 grid grid-cols-4 gap-1 text-sm" data-customer-card-ops>
                    <button type="button" onClick={() => openCustomerView(c)} className="min-h-11 px-1 text-brand-600">查看</button>
                    {canCollectCustomer && <button type="button" onClick={() => openCollect(c)} className="min-h-11 px-1 text-brand-600">收款</button>}
                    {canViewStatement && <button type="button" onClick={() => loadStatement(c)} className="min-h-11 px-1 text-brand-600">对账</button>}
                    <RowMoreMenu items={moreMenuItems(c)} ariaLabel={`客户 ${c.name} 更多操作`} buttonClassName="min-h-11 px-1 text-brand-600" />
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
        <div className="hidden sm:block overflow-x-auto">
        <table className="erp-list-table w-full text-left border-collapse text-xs table-fixed min-w-full">
          <thead className="bg-[#f2f5f9] text-slate-600 sticky top-0 z-10 border-b border-slate-200">
            <tr className="divide-x divide-slate-300/80">
              <th className="py-2 px-1 w-16 text-center">
                <div className="inline-flex items-center justify-center gap-1">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={() => setCheckedIds((previous) => togglePageSelection(previous, currentPageIds))}
                    disabled={loading || items.length === 0}
                    aria-label="全选当前页客户"
                    title="全选/取消当前页客户"
                    className="accent-brand-500"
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
              {visibleColumns.map((col, idx) => {
                const nextCol = visibleColumns[idx + 1];
                const sortKey = CUSTOMER_SORT_KEYS[col.key];
                const style = { width: `${col.widthPx}px`, minWidth: `${col.minWidthPx ?? 60}px` };
                const alignClass = col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left';
                const resizeHandle = nextCol && (
                  <span role="separator" onMouseDown={(e) => { activeDragCleanupRef.current?.(); activeDragCleanupRef.current = startAdjacentColumnResize(e, col.key, nextCol.key, columns, updateColumns); }} title="拖动调整列宽" className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-brand-400/60" />
                );
                return sortKey ? (
                  <SortableColumnHeader key={col.key} label={col.label} sortKey={sortKey} activeSortKey={sort.key} direction={sort.direction} onSort={handleSort} align={col.align || 'left'} dataColKey={col.key} cssStyle={style} className={`py-2 px-2.5 ${alignClass}`}>
                    {resizeHandle}
                  </SortableColumnHeader>
                ) : (
                  <CspStyled as="th" key={col.key} data-col-key={col.key} cssStyle={style} className={`py-2 px-2.5 relative select-none truncate ${alignClass}`}>
                    <span>{col.label}</span>
                    {resizeHandle}
                  </CspStyled>
                );
              })}
              <th className="py-2 px-2 w-[168px] text-right" data-op-col>操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={visibleColumns.length + 2} className="py-10 text-center text-slate-400">
                  正在加载客户档案...
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={visibleColumns.length + 2} className="py-10 text-center text-slate-400">
                  暂无客户数据
                </td>
              </tr>
            ) : (
              items.map((c, rowIdx) => (
                <tr key={c.id} className={checkedIds.includes(c.id) ? 'bg-brand-50/80' : 'hover:bg-brand-50/40'}>
                  <td className="py-2.5 px-1 text-center text-slate-400 font-mono">
                    <div className="inline-flex items-center justify-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={checkedIds.includes(c.id)}
                        onChange={() => setCheckedIds((previous) => toggleRowSelection(previous, c.id))}
                        aria-label={`选择客户 ${c.name}`}
                        className="accent-brand-500"
                      />
                      {(page - 1) * pageSize + rowIdx + 1}
                    </div>
                  </td>
                  {visibleColumns.map((col) => {
                    switch (col.key) {
                      case 'name':
                        return (
                          <td key={col.key} className={`py-2.5 px-2.5 font-medium truncate ${c.isEnabled === false ? 'text-slate-400' : 'text-slate-800'}`} title={c.name}>
                            <span>{c.name}</span>
                            {c.isDefaultWalkIn && (
                              <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-sm bg-slate-100 text-slate-500">
                                默认散客
                              </span>
                            )}
                            {c.isEnabled === false && (
                              <span data-customer-disabled className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-sm bg-amber-50 text-amber-700 border border-amber-200">
                                已停用
                              </span>
                            )}
                          </td>
                        );
                      case 'contact':
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-slate-600 truncate" title={c.contact || ''}>
                            {c.contact || '-'}
                          </td>
                        );
                      case 'phone':
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-slate-600 font-mono truncate" title={c.phone || ''}>
                            {c.phone || '-'}
                          </td>
                        );
                      case 'address':
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-slate-500 truncate" title={c.address || ''}>
                            {c.address || '-'}
                          </td>
                        );
                      case 'paymentTerms':
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-slate-600 truncate">
                            {c.paymentTerms && c.paymentTerms.trim() ? (
                              <span>{c.paymentTerms}</span>
                            ) : (
                              <span className="text-slate-400">未设置</span>
                            )}
                          </td>
                        );
                      case 'creditLimit':
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-right font-mono text-slate-600 truncate">
                            {!canSeeCustomerDebt || c.creditLimit == null ? (
                              '—'
                            ) : c.creditLimit > 0 ? (
                              `¥${fmtMoney(c.creditLimit)}`
                            ) : (
                              <span className="text-slate-400">未设置</span>
                            )}
                          </td>
                        );
                      case 'debtBalance':
                        return (
                          <td
                            key={col.key}
                            className={`py-2.5 px-2.5 text-right font-mono font-bold truncate ${
                              c.debtBalance > 0 ? 'text-red-600' : 'text-emerald-600'
                            }`}
                          >
                            {canSeeCustomerDebt ? `¥${fmtMoney(c.debtBalance)}` : '—'}
                          </td>
                        );
                      case 'remark':
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-slate-500 truncate" title={c.remark || ''}>
                            {c.remark || '-'}
                          </td>
                        );
                      default:
                        return (
                          <td key={col.key} className="py-2.5 px-2.5 text-slate-400">
                            -
                          </td>
                        );
                    }
                  })}
                  <td className="py-2.5 px-2 text-right">
                    <span className="erp-op-actions erp-op-links" data-customer-ops>
                      <button type="button" onClick={() => openCustomerView(c)} className="text-brand-600 hover:underline" aria-label={`查看客户 ${c.name} 详情`}>查看</button>
                      {canCollectCustomer && <button type="button" onClick={() => openCollect(c)} className="text-brand-600 hover:underline" title="收款核销">收款</button>}
                      {canViewStatement && <button type="button" onClick={() => loadStatement(c)} className="text-brand-600 hover:underline" title="欠款对账单">对账</button>}
                      <RowMoreMenu items={moreMenuItems(c)} ariaLabel={`客户 ${c.name} 更多操作`} />
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        </div>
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

      {/* 新建客户弹窗 */}
      {showNew && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form onSubmit={handleCreateCustomer} className="bg-white rounded-lg shadow-xl w-full max-w-md p-4 space-y-3 text-xs">
            <h3 className="font-semibold text-sm">新增客户档案</h3>
            <input required placeholder="客户名称*" value={newForm.name} onChange={(e) => setNewForm({ ...newForm, name: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
            <div className="grid grid-cols-2 gap-2">
              <input placeholder="联系人" value={newForm.contact} onChange={(e) => setNewForm({ ...newForm, contact: e.target.value })} className="h-8 px-2.5 border rounded-sm" />
              <input placeholder="联系电话" value={newForm.phone} onChange={(e) => setNewForm({ ...newForm, phone: e.target.value })} className="h-8 px-2.5 border rounded-sm" />
            </div>
            <input placeholder="收货地址" value={newForm.address} onChange={(e) => setNewForm({ ...newForm, address: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
            {canEditCustomerDebt && (
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-slate-500">授信额度 (0=不限)</span>
                  <input type="number" value={newForm.creditLimit} onChange={(e) => setNewForm({ ...newForm, creditLimit: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-500">期初欠款（负数为预收，自动生成期初欠款单）</span>
                  <input type="number" value={newForm.debtBalance} onChange={(e) => setNewForm({ ...newForm, debtBalance: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm font-mono" />
                </label>
              </div>
            )}
            <label className="block space-y-1">
              <span className="text-slate-500">自定义账期（留空则使用默认账期：{defaultTerms}）</span>
              <input placeholder={`留空默认：${defaultTerms}`} value={newForm.paymentTerms} onChange={(e) => setNewForm({ ...newForm, paymentTerms: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowNew(false)} className="px-3 py-1.5 border rounded-sm">取消</button>
              <button type="submit" disabled={createSubmitting} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm disabled:opacity-50">{createSubmitting ? '保存中...' : '保存'}</button>
            </div>
          </form>
        </div>
      )}

      {/* 收款核销弹窗 */}
      {collectTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form onSubmit={submitCollect} className="bg-white rounded-lg shadow-xl w-full max-w-lg p-4 space-y-3 text-xs">
            <div className="flex justify-between items-center border-b pb-2">
              <h3 className="font-semibold text-sm">客户收款核销 · {collectTarget.name}</h3>
              <button type="button" onClick={closeCollect}><X className="w-4 h-4" /></button>
            </div>
            <div className="bg-red-50 text-red-700 px-3 py-2 rounded-sm">
              当前累计欠款：<b>{canSeeCustomerDebt ? `¥${fmtMoney(collectTarget.debtBalance)}` : '—'}</b>
            </div>
            {unpaidOrders.length > 0 && (
              <div className="space-y-1">
                <div className="text-slate-600 font-medium">勾选要优先核销的欠款单（不勾选则按日期先后自动核销）：</div>
                <div className="max-h-40 overflow-auto border rounded-sm divide-y">
                  {unpaidOrders.map((o) => (
                    <label key={o.id} className="flex items-center justify-between px-2.5 py-1.5 hover:bg-slate-50 cursor-pointer">
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={selectedOrderIds.includes(o.id)}
                          onChange={(e) =>
                            setSelectedOrderIds((prev) =>
                              e.target.checked ? [...prev, o.id] : prev.filter((id) => id !== o.id)
                            )
                          }
                          className="accent-brand-500"
                        />
                        <span className="font-mono text-brand-600">{o.orderNo}</span>
                        <span className="text-slate-400">{formatBusinessDate(o.orderDate)}</span>
                      </span>
                      <span className="font-mono text-red-600 font-semibold">{canSeeUnpaidAmount && o.unpaidAmount != null ? `待收 ¥${fmtMoney(o.unpaidAmount)}` : '待收 —'}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-slate-600">本次实收金额*</span>
                <input required type="number" step="any" value={collectAmount} onChange={(e) => setCollectAmount(e.target.value)} className="w-full h-8 px-2 border rounded-sm font-mono" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600">收款账户*</span>
                <select value={collectAccountId} onChange={(e) => setCollectAccountId(e.target.value)} className="w-full h-8 px-2 border rounded-sm bg-white">
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            </div>
            <input placeholder="收款备注（如微信转账截图核对）" value={collectRemark} onChange={(e) => setCollectRemark(e.target.value)} className="w-full h-8 px-2 border rounded-sm" />
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={closeCollect} className="px-3 py-1.5 border rounded-sm">取消</button>
              <button type="submit" disabled={collectSubmitting} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">{collectSubmitting ? '提交中...' : '确认收款并核销'}</button>
            </div>
          </form>
        </div>
      )}

      {/* 客户欠款对账单弹窗（支持打印） */}
      {statementCustomer && stmtData && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-5xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-800 text-white flex flex-wrap items-center justify-between gap-2 text-xs no-print">
              <span className="font-semibold">客户欠款对账单 · {statementCustomer.name}</span>
              <div className="flex items-center gap-2">
                <input type="date" value={stmtStart} onChange={(e) => { const v = e.target.value; setStmtStart(v); if (v && stmtEnd && v > stmtEnd) setStmtEnd(v); }} className="h-7 px-1.5 rounded-sm text-slate-900" />
                <span>至</span>
                <input type="date" value={stmtEnd} onChange={(e) => { const v = e.target.value; setStmtEnd(v); if (v && stmtStart && v < stmtStart) setStmtStart(v); }} className="h-7 px-1.5 rounded-sm text-slate-900" />
                <button type="button" onClick={() => loadStatement(statementCustomer, stmtStart, stmtEnd)} className="px-2.5 py-1 bg-brand-500 rounded-sm">查询</button>
                <button type="button" onClick={() => { void handleShareStatementImage(); }} className="px-2.5 py-1 bg-brand-500 rounded-sm flex items-center gap-1"><Share2 className="w-3.5 h-3.5" /> 高清图片发微信</button>
                <button type="button" onClick={() => { void handlePrintStatement(); }} className="px-2.5 py-1 bg-emerald-600 rounded-sm flex items-center gap-1">
                  <Printer className="w-3.5 h-3.5" /> 打印
                </button>
                <button type="button" onClick={closeStatement}><X className="w-4 h-4" /></button>
              </div>
            </div>
            <div className="flex-1 overflow-auto">
            <div ref={stmtPrintRef} className="p-6 space-y-4 text-xs bg-white">
              <div className="text-center border-b pb-3">
                <h2 className="text-lg font-bold">{stmtData.shop.shopName} · 客户往来对账单</h2>
                <div className="text-slate-500 mt-1">
                  对账客户：<b>{statementCustomer.name}</b> | 周期：{stmtRange.start || stmtStart} 至 {stmtRange.end || stmtEnd}
                </div>
              </div>
              {/* v2.1.89：期初 / 本期销售 / 本期退货 / 本期收款（含抹零、预收） / 本期现金退款 / 期末 */}
              <div className="grid grid-cols-4 gap-2 bg-slate-50 p-3 rounded-sm border text-center">
                <div><div className="text-slate-500">期初欠款</div><div className="font-mono font-bold text-sm">{stmtDebtText(stmtSummary.openingDebt)}</div></div>
                <div><div className="text-slate-500">本期销售</div><div className="font-mono font-bold text-sm">¥{fmtMoney(stmtSummary.periodSales)}</div></div>
                <div><div className="text-slate-500">本期退货</div><div className="font-mono font-bold text-sm">¥{fmtMoney(stmtSummary.periodReturns)}</div></div>
                <div><div className="text-slate-500">本期收款（含抹零/预收）</div><div className="font-mono font-bold text-sm text-emerald-600">¥{fmtMoney(stmtSummary.periodReceived)}</div></div>
                <div><div className="text-slate-500">其中：抹零</div><div className="font-mono text-xs">¥{fmtMoney(stmtSummary.periodDiscount)}</div></div>
                <div><div className="text-slate-500">其中：预收抵扣</div><div className="font-mono text-xs">¥{fmtMoney(stmtSummary.periodPrepayDeduct)}</div></div>
                <div><div className="text-slate-500">本期现金退款</div><div className="font-mono text-xs text-amber-700">¥{fmtMoney(stmtSummary.periodCashRefund)}</div></div>
                <div><div className="text-slate-500">期末欠款</div><div className="font-mono font-bold text-sm text-red-600">{stmtDebtText(stmtSummary.closingDebt)}</div></div>
              </div>
              <div className="text-slate-600 leading-5 bg-slate-50 border rounded-sm px-3 py-2">
                结算口径：期初 {stmtDebtText(stmtSummary.openingDebt)} ＋ 本期销售 ¥{fmtMoney(stmtSummary.periodSales)} － 本期退货 ¥{fmtMoney(stmtSummary.periodReturns)} － 本期收款 ¥{fmtMoney(stmtSummary.periodReceived)}（含抹零 ¥{fmtMoney(stmtSummary.periodDiscount)}、预收抵扣 ¥{fmtMoney(stmtSummary.periodPrepayDeduct)}）＋ 本期现金退款 ¥{fmtMoney(stmtSummary.periodCashRefund)}{canSeeCustomerDebt && stmtSummary.periodOpeningDoc ? ` ＋ 本期期初欠款单 ¥${fmtMoney(stmtSummary.periodOpeningDoc)}` : ''} ＝ 期末 {stmtDebtText(stmtSummary.closingDebt)}
                {!canSeeCustomerDebt && (
                  <span className="block text-slate-500">欠款余额字段（期初/期末/结余）需「查看客户欠款」权限</span>
                )}
                {canSeeCustomerDebt && Math.abs(stmtSummary.currentDebtBalance - stmtSummary.closingDebt) > 0.005 && (
                  <span className="block text-slate-500">客户当前累计欠款 ¥{fmtMoney(stmtSummary.currentDebtBalance)}（期末之后还有单据，故高于/低于期末）</span>
                )}
              </div>
              {stmtData.entries ? (
                <table className="w-full border-collapse border text-[11px]">
                  <thead className="bg-slate-100">
                    <tr>
                      <th className="border py-1.5 px-1">日期</th>
                      <th className="border py-1.5 px-1">单号</th>
                      <th className="border py-1.5 px-1">类型</th>
                      <th className="border py-1.5 px-1 text-right">应收</th>
                      <th className="border py-1.5 px-1 text-right">实收</th>
                      <th className="border py-1.5 px-1 text-right">抹零</th>
                      <th className="border py-1.5 px-1 text-right">预收抵扣</th>
                      <th className="border py-1.5 px-1 text-right">现金退款</th>
                      <th className="border py-1.5 px-1 text-right">欠款增减</th>
                      <th className="border py-1.5 px-1 text-right">结余</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stmtData.entries.map((entry) => (
                      <tr key={entry.id} className={entry.kind === 'CASH_REFUND' ? 'bg-amber-50' : entry.kind === 'OPENING' ? 'bg-slate-50' : undefined}>
                        <td className="border py-1 px-1 whitespace-nowrap">{entry.bizDate}</td>
                        <td className="border py-1 px-1 font-mono whitespace-nowrap">{entry.docNo}</td>
                        <td className="border py-1 px-1 whitespace-nowrap">{entry.docType}</td>
                        <td className="border py-1 px-1 text-right font-mono whitespace-nowrap">{entry.receivableAmount ? `¥${fmtMoney(entry.receivableAmount)}` : '—'}</td>
                        <td className="border py-1 px-1 text-right font-mono whitespace-nowrap">{entry.kind === 'RECEIPT' && entry.receivedAmount ? `¥${fmtMoney(entry.receivedAmount)}` : '—'}</td>
                        <td className="border py-1 px-1 text-right font-mono whitespace-nowrap">{entry.discountAmount ? `¥${fmtMoney(entry.discountAmount)}` : '—'}</td>
                        <td className="border py-1 px-1 text-right font-mono whitespace-nowrap">{entry.prepayDeduct ? `¥${fmtMoney(entry.prepayDeduct)}` : '—'}</td>
                        <td className="border py-1 px-1 text-right font-mono whitespace-nowrap">{entry.kind === 'CASH_REFUND' ? `¥${fmtMoney(entry.receivedAmount + entry.discountAmount + entry.prepayDeduct)}` : '—'}</td>
                        <td className={`border py-1 px-1 text-right font-mono whitespace-nowrap ${canSeeCustomerDebt && entry.debtDelta > 0 ? 'text-red-600' : canSeeCustomerDebt && entry.debtDelta < 0 ? 'text-emerald-600' : 'text-slate-400'}`}>{!canSeeCustomerDebt || entry.debtDelta === undefined ? '—' : entry.debtDelta > 0 ? `+¥${fmtMoney(entry.debtDelta)}` : entry.debtDelta < 0 ? `−¥${fmtMoney(Math.abs(entry.debtDelta))}` : '—'}</td>
                        <td className="border py-1 px-1 text-right font-mono whitespace-nowrap font-semibold">{canSeeCustomerDebt ? `¥${fmtMoney(entry.cumulativeDebt)}` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-100 font-semibold">
                    <tr>
                      <td className="border py-1.5 px-1" colSpan={3}>本期合计（{stmtData.entries.length} 笔）</td>
                      <td className="border py-1.5 px-1 text-right font-mono">¥{fmtMoney(stmtData.totals?.receivableAmount ?? 0)}</td>
                      <td className="border py-1.5 px-1 text-right font-mono">¥{fmtMoney(stmtData.totals?.receivedAmount ?? 0)}</td>
                      <td className="border py-1.5 px-1 text-right font-mono">¥{fmtMoney(stmtData.totals?.discountAmount ?? 0)}</td>
                      <td className="border py-1.5 px-1 text-right font-mono">¥{fmtMoney(stmtData.totals?.prepayDeduct ?? 0)}</td>
                      <td className="border py-1.5 px-1 text-right font-mono">¥{fmtMoney(stmtData.totals?.cashRefund ?? 0)}</td>
                      <td className="border py-1.5 px-1 text-right font-mono">{canSeeCustomerDebt ? fmtMoney(stmtSummary.periodDebt) : '—'}</td>
                      <td className="border py-1.5 px-1 text-right font-mono text-red-600">{stmtDebtText(stmtSummary.closingDebt)}</td>
                    </tr>
                  </tfoot>
                </table>
              ) : (
                <table className="w-full border-collapse border text-xs">
                  <thead className="bg-slate-100">
                    <tr>
                      <th className="border py-1.5 px-2">日期</th>
                      <th className="border py-1.5 px-2">单号</th>
                      <th className="border py-1.5 px-2">类型</th>
                      <th className="border py-1.5 px-2 text-right">应收</th>
                      <th className="border py-1.5 px-2 text-right">实收</th>
                      <th className="border py-1.5 px-2 text-right">待收</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stmtData.orders.map((o) => (
                      <tr key={o.id}>
                        <td className="border py-1 px-2">{formatBusinessDate(o.orderDate)}</td>
                        <td className="border py-1 px-2 font-mono">{o.orderNo}</td>
                        <td className="border py-1 px-2">{o.orderType === 'RETURN' ? '退货' : '销售'}</td>
                        <td className="border py-1 px-2 text-right font-mono">{fmtMoney(o.receivableAmount)}</td>
                        <td className="border py-1 px-2 text-right font-mono">{fmtMoney(o.receivedAmount)}</td>
                        <td className="border py-1 px-2 text-right font-mono text-red-600">{canSeeUnpaidAmount && o.unpaidAmount != null ? fmtMoney(o.unpaidAmount) : '***'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            </div>
          </div>
        </div>
      )}

      {showImport && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleImportCustomers} className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">批量导入客户 (.xlsx)</span>
              <button type="button" onClick={() => { if (!importing) setShowImport(false); }} disabled={importing} className="disabled:opacity-40"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-4">
              <div className="bg-brand-50 border border-brand-200 text-brand-800 rounded-sm p-3 leading-5">
                <div>请按标准模板填写（也兼容《客户导入模板-v1.6.xlsx》和本系统导出的客户表）。「期初欠款」只对新建客户生效，会生成一张期初欠款单；已存在客户的欠款不会改动。选「更新」时只改表里填了值的单元格。任何一行有错，整份表格都不导入，并提示出错行号。</div>
                <div className="mt-1">
                  {/* This API endpoint returns an XLSX workbook; keep native download navigation. */}
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a href="/api/customers/import?template=1" className="text-brand-600 font-semibold underline">下载标准客户导入模板 (.xlsx)</a>
                </div>
              </div>
              <input ref={importInputRef} type="file" accept=".xlsx" required onChange={(e) => setImportFile(e.target.files?.[0] || null)} className="w-full p-2 border border-dashed border-slate-300 rounded-sm bg-slate-50" />
              <div className="flex gap-4">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input type="radio" name="cImportMode" checked={importMode === 'skip'} onChange={() => setImportMode('skip')} className="accent-brand-500" />
                  <span>跳过已存在客户</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input type="radio" name="cImportMode" checked={importMode === 'update'} onChange={() => setImportMode('update')} className="accent-brand-500" />
                  <span>覆盖更新联系信息与地址</span>
                </label>
              </div>
              {importing && importProgress && (
                <div role="status" aria-live="polite" className="p-2.5 bg-brand-50 border border-brand-200 text-brand-800 rounded-sm">
                  {importProgress}
                </div>
              )}
              {importResult && (
                <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-sm font-medium">
                  导入完成！新增 {importResult.created} 家，更新 {importResult.updated} 家，跳过 {importResult.skipped} 家。
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2 border-t">
                <button type="button" onClick={() => { if (!importing) setShowImport(false); }} disabled={importing} className="px-4 py-1.5 border rounded-sm disabled:opacity-40">关闭</button>
                <button type="submit" disabled={!importFile || importing} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">
                  {importing ? '后台导入中…' : '开始导入'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {editCustomer && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleSaveEditCustomer} className="bg-white rounded-lg shadow-xl w-full max-w-md p-4 space-y-3 text-xs">
            <h3 className="font-semibold text-sm">编辑客户档案</h3>
            <label className="block space-y-1">
              <span className="text-slate-600">客户名称*</span>
              <input required value={editCustomer.name} onChange={(e) => setEditCustomer({ ...editCustomer, name: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-slate-600">联系人</span>
                <input value={editCustomer.contact} onChange={(e) => setEditCustomer({ ...editCustomer, contact: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600">联系电话</span>
                <input value={editCustomer.phone} onChange={(e) => setEditCustomer({ ...editCustomer, phone: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-600">收货地址</span>
              <input value={editCustomer.address} onChange={(e) => setEditCustomer({ ...editCustomer, address: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
            </label>
            <div className={canEditCustomerDebt ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-2'}>
              {canEditCustomerDebt && (
                <label className="space-y-1">
                  <span className="text-slate-600">授信额度 (0=不限)</span>
                  <input type="number" value={editCustomer.creditLimit} onChange={(e) => setEditCustomer({ ...editCustomer, creditLimit: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm font-mono" />
                </label>
              )}
              <label className="space-y-1">
                <span className="text-slate-600">自定义账期（留空用默认）</span>
                <input placeholder={`默认：${defaultTerms}`} value={editCustomer.paymentTerms} onChange={(e) => setEditCustomer({ ...editCustomer, paymentTerms: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-600">备注</span>
              <input value={editCustomer.remark} onChange={(e) => setEditCustomer({ ...editCustomer, remark: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" disabled={editSubmitting} onClick={() => setEditCustomer(null)} className="px-3 py-1.5 border rounded-sm disabled:opacity-50">取消</button>
              <button type="submit" disabled={editSubmitting} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">{editSubmitting ? '保存中...' : '保存修改'}</button>
            </div>
          </form>
        </div>
      )}

      {(viewCustomerLoading || viewCustomerError || viewCustomer) && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="customer-view-title">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden text-xs">
            <div className="px-4 py-3 border-b flex items-center justify-between">
              <h3 id="customer-view-title" className="font-semibold text-sm">客户详情{viewCustomer?.name ? ` · ${viewCustomer.name}` : ''}</h3>
              <button type="button" onClick={closeCustomerView} aria-label="关闭客户详情"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-4 overflow-auto space-y-4">
              {viewCustomerLoading ? <div className="py-8 text-center text-slate-400">正在加载客户详情...</div> : viewCustomerError ? <div role="alert" className="py-6 text-center text-red-600">{viewCustomerError}</div> : viewCustomer && <>
                <section>
                  <h4 className="font-semibold text-slate-700 mb-2">客户档案</h4>
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {([
                      ['客户名称', viewCustomer.name], ['联系人', viewCustomer.contact], ['联系电话', viewCustomer.phone], ['收货地址', viewCustomer.address],
                      ['账期', viewCustomer.paymentTerms], ['授信额度', canSeeCustomerDebt && viewCustomer.creditLimit != null ? (Number(viewCustomer.creditLimit) > 0 ? `¥${fmtMoney(viewCustomer.creditLimit)}` : '未设置（不限）') : '—'],
                      ['当前累计欠款', canSeeCustomerDebt ? `¥${fmtMoney(viewCustomer.debtBalance)}` : '—'], ['客户状态', viewCustomer.isActive === false ? '已删除' : viewCustomer.isEnabled === false ? '已停用' : '正常'],
                      ['客户类型', viewCustomer.isDefaultWalkIn ? '默认散客' : viewCustomer.isDefaultWholesale ? '默认批发客户' : '普通客户'], ['备注', viewCustomer.remark],
                    ] as Array<[string, unknown]>).map(([label, value]) => <div key={label} className="rounded-sm bg-slate-50 px-3 py-2"><dt className="text-slate-500 mb-1">{label}</dt><dd className="text-slate-800 whitespace-pre-wrap break-words">{value == null || value === '' ? '—' : String(value)}</dd></div>)}
                  </dl>
                </section>
                {settings?.showUnpaidSalesOrders === true && (
                <section>
                  <h4 className="font-semibold text-slate-700 mb-2">未结销售单（{viewCustomer.unpaidOrders?.length || 0}）</h4>
                  {viewCustomer.unpaidOrders?.length ? <div className="overflow-auto border rounded-sm"><table className="w-full text-left"><thead className="bg-slate-50 text-slate-500"><tr><th className="px-2 py-1.5">日期</th><th className="px-2 py-1.5">单号</th><th className="px-2 py-1.5 text-right">应收</th><th className="px-2 py-1.5 text-right">已收</th><th className="px-2 py-1.5 text-right">待收</th><th className="px-2 py-1.5">备注</th></tr></thead><tbody className="divide-y">{viewCustomer.unpaidOrders.map((order) => <tr key={order.id}><td className="px-2 py-1.5">{order.orderDate ? formatBusinessDate(order.orderDate) : '—'}</td><td className="px-2 py-1.5 font-mono">{order.orderNo}</td><td className="px-2 py-1.5 text-right">¥{fmtMoney(order.receivableAmount)}</td><td className="px-2 py-1.5 text-right">¥{fmtMoney(order.receivedAmount)}</td><td className="px-2 py-1.5 text-right text-red-600">{order.unpaidAmount != null && canSeeUnpaidAmount ? `¥${fmtMoney(order.unpaidAmount)}` : '***'}</td><td className="px-2 py-1.5">{order.remark || '—'}</td></tr>)}</tbody></table></div> : <p className="text-slate-400">暂无未结销售单</p>}
                </section>
                )}
              </>}
            </div>
            <div className="border-t px-4 py-2.5 flex justify-end"><button type="button" onClick={closeCustomerView} className="px-4 py-1.5 border rounded-sm hover:bg-slate-50">关闭</button></div>
          </div>
        </div>
      )}

      <ColumnConfigModal
        open={showColModal}
        title="自定义客户列表列显示与顺序"
        columns={columns}
        onChange={(next) => updateColumns(next, true)}
        onReset={() => updateColumns(DEFAULT_CUSTOMER_COLUMNS.map((c) => ({ ...c })), true)}
        onClose={() => setShowColModal(false)}
      />
    </div>
  );
}
