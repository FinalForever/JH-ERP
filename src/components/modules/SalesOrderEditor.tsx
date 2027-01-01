'use client';
import { CspStyled } from '@/lib/csp-nonce';
import { formatBusinessDate } from '@/lib/business-date';
import { resolveDiscountPercent } from '@/lib/discount-percent';
import { belowPurchaseEffectiveUnitPrice } from '@/lib/below-purchase-guard';
import { resolveLineTaxCode } from '@/lib/line-tax-code';


import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Minus,
  Trash2,
  History,
  Info,
  AlertCircle,
  FileClock,
  Settings,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  CurrentUser,
  CustomerItem,
  ProductItem,
  ProductVariantItem,
  SalesOrderRow,
  SystemSettings,
  fmtMoney,
} from '@/lib/types';
import { AttachmentUploader } from '@/components/AttachmentUploader';
import { MobileScanButton } from '@/components/MobileScanButton';
import { PrintOrderModal } from '@/components/PrintOrderModal';
import { hasUserPermission } from '@/lib/ui-permissions';
import { ConflictCompareBanner, ConflictResolutionModal } from '@/components/ConflictResolutionModal';
import {
  SalesGridColumnPref,
  buildDefaultSalesGridColumns,
  loadSalesGridColumns,
  saveSalesGridColumns,
} from '@/lib/sales-grid-prefs';
import { findScannedDuplicateSalesRowIndex } from '@/lib/sales-product-selection';
import { stepVariantPickerIndex } from '@/lib/sales-variant-picker';
import { getProductOrderUnitOptions, getSalesUnitPrice, pickDefaultUnitOption, withHistoricalOrderUnit, type ProductOrderUnitOption } from '@/lib/order-units';
import { round2 } from '@/lib/money';
import { CUSTOMER_PICKER_RESULT_LIMIT, searchCustomerPicker } from '@/lib/customer-picker';
import { DEFAULT_SALES_PRICE_HINT_FIELDS } from '@/lib/sales-price-hint';
import { ensureBlankRowImmediatelyBelow, ensureMinimumRowsAndTrailingBlank, insertBlankRowImmediatelyBelow } from '@/lib/line-editor-rows';
import {
  buildSalesCustomerPriceHints,
  isCurrentSalesCustomerPriceRefreshTarget,
  selectCustomerSalesPrice,
  shouldClearWalkInAutoReceivedAmount,
  type AutoReceivedAmount,
} from '@/lib/sales-customer-price';

interface GridRow {
  rowKey: string;
  productId: string | null;
  variantId: string | null;
  productName: string;
  spec: string;
  skuCode: string;
  barcode: string;
  primaryUnit: string;
  unit: string;
  unitRate: number;
  unitOptions: ProductOrderUnitOption[];
  baseUnitPrice: number;
  /** v1.37：单价来自客户历史价/专属价（每基本单位），切换单位时按换算率折算 */
  priceFromCustomer?: boolean;
  qty: string;
  unitPrice: string;
  discountPercent: string;
  remark: string;
  purchasePrice?: number;
  lastSalePrice?: number | null;
  historyMinPrice?: number | null;
  historyMaxPrice?: number | null;
  wholesalePrice?: number;
  retailPrice?: number;
  brand?: string;
  category?: string;
  supplierName?: string;
  weight?: string;
  origin?: string;
  taxCode?: string;
  customAttrs?: Record<string, string>;
}

function makeBlankRow(idx: number): GridRow {
  return {
    rowKey: `row_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    productId: null,
    variantId: null,
    productName: '',
    spec: '',
    skuCode: '',
    barcode: '',
    primaryUnit: '',
    unit: '',
    unitRate: 1,
    unitOptions: [],
    baseUnitPrice: 0,
    qty: '',
    unitPrice: '',
    discountPercent: '100',
    remark: '',
  };
}

function makeDefaultRows(): GridRow[] {
  return Array.from({ length: 8 }, (_, i) => makeBlankRow(i));
}

function isBlankSalesGridRow(row: GridRow): boolean {
  return !row.productId && !row.variantId && !row.productName.trim() && !row.spec.trim()
    && !row.skuCode.trim() && !row.barcode.trim() && !row.primaryUnit.trim() && !row.unit.trim()
    && !row.brand?.trim() && !row.category?.trim() && !row.supplierName?.trim()
    && !row.weight?.trim() && !row.origin?.trim() && !row.taxCode?.trim()
    && !Object.values(row.customAttrs || {}).some((value) => value.trim()) && !row.qty.trim()
    && !row.unitPrice.trim() && (row.discountPercent === '' || row.discountPercent === '100') && !row.remark.trim();
}

function ensureAtLeastEightRows(rows: GridRow[]): GridRow[] {
  return ensureMinimumRowsAndTrailingBlank(rows, 8, isBlankSalesGridRow, makeBlankRow);
}

function buildSalesRowUnitOptions(
  product: SalesOrderRow['items'][number]['product'],
  variantId: string | null | undefined,
  unit: string,
  unitRate: number,
  enableMultiUnit = true
) {
  const source = product || { primaryUnit: unit || '件', multiUnits: null };
  const variant = product?.variants?.find((item) => item.id === variantId) as ProductVariantItem | undefined;
  return withHistoricalOrderUnit(
    getProductOrderUnitOptions(source, variant, enableMultiUnit),
    unit,
    unitRate
  );
}

interface SalesOrderEditorProps {
  user: CurrentUser;
  settings: SystemSettings;
  initialOrderType?: 'SALE' | 'RETURN' | 'QUOTE';
  editingOrder?: SalesOrderRow | null;
  onSaved?: (order: SalesOrderRow) => void;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  onOpenHistory?: () => void;
}

export function SalesOrderEditor({
  user,
  settings,
  initialOrderType = 'SALE',
  editingOrder,
  onSaved,
  onUnsavedChangesChange,
  onOpenHistory,
}: SalesOrderEditorProps) {
  // 新建时单据类型按细分权限过滤（与后端 sales.create / sales.return.create / sales.quote.create 对齐）；
  // 编辑已有单据时类型锁定，仍展示全部类型（disabled），不因缺少新建权限隐藏当前类型。
  // v2.2.09：后端 POST /api/sales 对三种类型都先校验 `sales.create`，再叠 RETURN/QUOTE 的细分权限；
  // 旧代码这里只校验细分权限，只有 `sales.return.create` 的账号能选到退货单、填完保存才 403。
  const canCreateAny = hasUserPermission(user, 'sales.create');
  const createPermissionByType = { SALE: 'sales.create', RETURN: 'sales.return.create', QUOTE: 'sales.quote.create' } as const;
  const allowedOrderTypes = (['SALE', 'RETURN', 'QUOTE'] as const).filter((t) => canCreateAny && hasUserPermission(user, createPermissionByType[t]));
  const effectiveInitialOrderType = allowedOrderTypes.includes(initialOrderType) ? initialOrderType : (allowedOrderTypes[0] ?? initialOrderType);
  const [orderType, setOrderType] = useState<'SALE' | 'RETURN' | 'QUOTE'>(editingOrder?.orderType || effectiveInitialOrderType);
  const [orderDate, setOrderDate] = useState(() =>
    // v2.1.93：默认开单日期用业务日（UTC+8），不随设备时区漂移
    editingOrder ? formatBusinessDate(editingOrder.orderDate) : formatBusinessDate(new Date())
  );
  // v2.2.08：PersistentTabPanes 下后台标签页用 hidden 保留挂载，全局快捷键必须只看当前可见实例
  const containerRef = useRef<HTMLDivElement>(null);
  const initialNewOrderDate = useRef(orderDate);
  const initialNewAccountId = useRef('');
  const initialNewCustomerId = useRef('');
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [customerId, setCustomerId] = useState(editingOrder?.customerId || '');
  const customerIdRef = useRef(customerId);
  customerIdRef.current = customerId;
  const previousPaymentCustomerIdRef = useRef(customerId);
  const suppressDefaultAfterWalkInClearRef = useRef<{ customerId: string; receivable: number } | null>(null);
  const changeCustomerId = useCallback((nextCustomerId: string) => {
    const previousCustomerId = customerIdRef.current;
    customerIdRef.current = nextCustomerId;
    if (previousCustomerId !== nextCustomerId) {
      productSearchRequestId.current += 1;
      if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
      productSearchTimer.current = null;
      productSearchAbort.current?.abort();
      productSearchAbort.current = null;
      customerPriceRefreshRequestId.current += 1;
      customerPriceRefreshAbort.current?.abort();
      customerPriceRefreshAbort.current = null;
      setSuggestions([]);
      setSearchingProducts(false);
      setActiveRowIdx(null);
      setVariantPicker(null);
    }
    setCustomerId(nextCustomerId);
  }, []);
  /**
   * v2.2.09：挂单客户常不在首屏客户列表里，取单只能先补一个占位对象——它没有真实的欠款与授信。
   * 占位时把 `debtBalance` 留空（旧代码写 0，界面会对着一个其实有欠款的客户显示「累计欠款 ¥0.00」，
   * 打印也跟着印 0），然后用 `/api/customers/[id]` 回填真实 `debtBalance` / `creditLimit`。
   * 请求序号 + 卸载标记：连续取两单时后返回的旧响应不能把新客户的数字盖掉。
   * v2.2.10：序号改成按客户维度记（`Map<customerId, seq>`）——旧代码是全局一个计数器，
   * 先取 A 单（客户甲，请求在途）、再取 B 单（客户乙）会把甲的计数也一起顶上去，
   * 甲那次回填回来时因「序号已不是最新」被静默丢弃，界面就永久停在「未知」。
   * 现在只对同一 `customerId` 的并发回填做最新覆盖，不同客户互不影响。
   */
  const customerDetailSeq = useRef<Map<string, number>>(new Map());
  const customerDetailMounted = useRef(true);
  const draftsSeqRef = useRef(0);
  const draftsAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    customerDetailMounted.current = true;
    return () => {
      customerDetailMounted.current = false;
      draftsSeqRef.current += 1;
      draftsAbortRef.current?.abort();
      draftsAbortRef.current = null;
    };
  }, []);
  const backfillCustomerDetail = useCallback((customerId: string) => {
    if (!customerId) return;
    const seq = (customerDetailSeq.current.get(customerId) ?? 0) + 1;
    customerDetailSeq.current.set(customerId, seq);
    fetch(`/api/customers/${encodeURIComponent(customerId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((data: unknown) => {
        if (!customerDetailMounted.current || customerDetailSeq.current.get(customerId) !== seq) return;
        // 接口返回 `{ customer, unpaidOrders }`；无 `sensitive.customerDebt` 时这两个字段被整体剔除，
        // 此时保持 undefined（界面显示「未知」而不是假 0）。
        const detail = (data as { customer?: { debtBalance?: unknown; creditLimit?: unknown } | null } | null)?.customer;
        if (!detail) return;
        const debt = typeof detail.debtBalance === 'number' ? detail.debtBalance : undefined;
        const limit = typeof detail.creditLimit === 'number' ? detail.creditLimit : undefined;
        if (debt === undefined && limit === undefined) return;
        setCustomers((prev) => prev.map((c) => (c.id === customerId
          ? {
              ...c,
              ...(debt !== undefined ? { debtBalance: debt } : {}),
              ...(limit !== undefined ? { creditLimit: limit } : {}),
            }
          : c)));
      });
  }, []);
  const [customerSearchQuery, setCustomerSearchQuery] = useState('');
  const [customerPickerOpen, setCustomerPickerOpen] = useState(false);
  const [activeCustomerIndex, setActiveCustomerIndex] = useState(-1);
  const [salespeople, setSalespeople] = useState<Array<{ id: string; name: string }>>([]);
  const [salespersonId, setSalespersonId] = useState(editingOrder?.salespersonId || user.id);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; isDefault: boolean }>>([]);
  const [accountId, setAccountId] = useState(editingOrder?.accountId || '');

  // 自定义表格列显示、顺序与列宽（与查看销售单实时同步）
  const [columns, setColumns] = useState<SalesGridColumnPref[]>(() => buildDefaultSalesGridColumns(settings));
  const [showColModal, setShowColModal] = useState(false);

  useEffect(() => {
    const sync = () => setColumns(loadSalesGridColumns(settings));
    sync();
    window.addEventListener('erp-sales-grid-prefs-changed', sync);
    return () => window.removeEventListener('erp-sales-grid-prefs-changed', sync);
  }, [settings]);

  function saveColumns(next: SalesGridColumnPref[]) {
    setColumns(next);
    saveSalesGridColumns(next);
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
      saveSalesGridColumns(latestCols);
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
    activeDragCleanupRef.current = cleanup;
  }

  function moveColumn(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= columns.length) return;
    const next = [...columns];
    [next[idx], next[target]] = [next[target], next[idx]];
    saveColumns(next);
  }

  const visibleColumns = useMemo(
    () =>
      columns.filter((c) => {
        if (c.key === 'discountPercent') return Boolean(settings.enableLineDiscount) && c.visible;
        return c.visible;
      }),
    [columns, settings.enableLineDiscount]
  );

  const [rows, setRows] = useState<GridRow[]>(() => {
    if (editingOrder && editingOrder.items.length > 0) {
      const mapped: GridRow[] = editingOrder.items.map((it, idx) => {
        const matchedVariant = it.variantId ? it.product?.variants?.find((v) => v.id === it.variantId) : undefined;
        return {
        rowKey: `edit_${idx}_${it.id}`,
        productId: it.productId,
        variantId: it.variantId || null,
        productName: it.productName,
        spec: it.spec || '',
        skuCode: it.skuCode || '',
        barcode: it.barcode || '',
        primaryUnit: it.product?.primaryUnit || it.unit || '件',
        unit: it.unit,
        unitRate: Number(it.unitRate || 1),
        unitOptions: buildSalesRowUnitOptions(it.product, it.variantId, it.unit, Number(it.unitRate || 1), settings.enableMultiUnit),
        baseUnitPrice: Number(matchedVariant?.wholesalePrice ?? it.product?.wholesalePrice ?? (Number(it.unitPrice) / Number(it.unitRate || 1))),
        purchasePrice: matchedVariant?.purchasePrice ?? it.product?.purchasePrice,
        wholesalePrice: matchedVariant?.wholesalePrice ?? it.product?.wholesalePrice,
        retailPrice: matchedVariant?.retailPrice ?? it.product?.retailPrice,
        qty: String(it.qty),
        unitPrice: String(it.unitPrice),
        discountPercent: String(resolveDiscountPercent(it.discountPercent)),
        remark: it.remark || '',
        brand: it.product?.brand || '',
        category: it.product?.category || '',
        supplierName: it.product?.supplierName || '',
        weight: it.product?.weight || '',
        origin: it.product?.origin || '',
        taxCode: resolveLineTaxCode(it),
        customAttrs: (it.product?.customAttrs as Record<string, string>) || {},
      };
      });
      return ensureAtLeastEightRows(mapped);
    }
    return makeDefaultRows();
  });
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [mobileVisibleRows, setMobileVisibleRows] = useState(() => editingOrder?.items.length ? rows.length : 1);

  const [discountPercent, setDiscountPercent] = useState(String(editingOrder?.discountPercent ?? 100));
  const [freightAmount, setFreightAmount] = useState(String(editingOrder?.freightAmount ?? ''));
  const [receivedInput, setReceivedInput] = useState(
    editingOrder && editingOrder.receivedAmount > 0 ? String(editingOrder.receivedAmount) : ''
  );
  const receivedInputRef = useRef(receivedInput);
  receivedInputRef.current = receivedInput;
  const autoReceivedAmountRef = useRef<AutoReceivedAmount | null>(null);
  const setReceivedInputUntracked = useCallback((value: string) => {
    autoReceivedAmountRef.current = null;
    receivedInputRef.current = value;
    setReceivedInput(value);
  }, []);
  const setReceivedInputManually = useCallback((value: string) => {
    autoReceivedAmountRef.current = null;
    receivedInputRef.current = value;
    setReceivedInput(value);
  }, []);
  const setReceivedInputAutomatically = useCallback((value: string, source: AutoReceivedAmount['source']) => {
    autoReceivedAmountRef.current = { source, value };
    receivedInputRef.current = value;
    setReceivedInput(value);
  }, []);
  const [showDelivery, setShowDelivery] = useState(Boolean(editingOrder?.deliveryCompany || editingOrder?.trackingNo));
  const [deliveryCompany, setDeliveryCompany] = useState(editingOrder?.deliveryCompany || '');
  const [trackingNo, setTrackingNo] = useState(editingOrder?.trackingNo || '');
  const [deliveryAddress, setDeliveryAddress] = useState(editingOrder?.deliveryAddress || '');
  const [receiverName, setReceiverName] = useState(editingOrder?.receiverName || '');
  const [receiverPhone, setReceiverPhone] = useState(editingOrder?.receiverPhone || '');
  const [remark, setRemark] = useState(editingOrder?.remark || '');
  const [attachments, setAttachments] = useState<string[]>(editingOrder?.attachments || []);
  const [continueAfterSave, setContinueAfterSave] = useState(false);

  const [activeRowIdx, setActiveRowIdx] = useState<number | null>(null);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<ProductItem[]>([]);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(-1);
  const [variantPicker, setVariantPicker] = useState<{ rowIdx: number; product: ProductItem } | null>(null);
  const [activeVariantIdx, setActiveVariantIdx] = useState(0);
  const variantOptionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const productSearchRequestId = useRef(0);
  const productSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 商品名称输入框失焦后延迟关闭下拉的定时器；新行获得焦点/增删行时必须清掉旧定时器
  const blurCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const productSearchAbort = useRef<AbortController | null>(null);
  useEffect(() => () => {
    productSearchRequestId.current += 1;
    if (productSearchTimer.current) {
      clearTimeout(productSearchTimer.current);
      productSearchTimer.current = null;
    }
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    productSearchAbort.current?.abort();
    productSearchAbort.current = null;
  }, []);
  const customerPriceRefreshRequestId = useRef(0);
  const customerPriceRefreshAbort = useRef<AbortController | null>(null);
  const [searchingProducts, setSearchingProducts] = useState(false);
  const [priceHintIdx, setPriceHintIdx] = useState<number | null>(null);
  const salesPriceHintFields = settings.salesPriceHintFields ?? DEFAULT_SALES_PRICE_HINT_FIELDS;
  // v2.1.91：进货价参考与“低于进货价”预警统一按 sensitive.purchasePrice（旧代码只看 role === 'ADMIN'）
  const canSeePurchasePrice = hasUserPermission(user, 'sensitive.purchasePrice');
  const canSeeCustomerDebt = hasUserPermission(user, 'sensitive.customerDebt');
  const canQuickCreateCustomer = hasUserPermission(user, 'customers.create');
  /** v2.2.09：回填占位客户真实欠款需要 GET /api/customers/[id]（`customers.view`），没权限就不发请求。 */
  const canViewCustomers = hasUserPermission(user, 'customers.view');
  const canViewQuickPrice = hasUserPermission(user, 'sales.quickPrice.view');
  // v2.2.10：「取挂单」拉 GET /api/sales?status=DRAFT、「查看历史单据」打开已有单据，两者都走后端
  // `requirePermission('sales.view')`（销售类 GET 只在「新建」场景放宽到 sales.create）。
  // 旧代码不判权限就显示，没有 sales.view 的员工点了只会拿到 403 提示。
  const canViewSales = hasUserPermission(user, 'sales.view');
  const canPrintSalesOrder = hasUserPermission(user, 'sales.print');
  useEffect(() => {
    if (!editingOrder && allowedOrderTypes.length > 0 && !allowedOrderTypes.includes(orderType)) {
      setOrderType(allowedOrderTypes[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingOrder, orderType, user]);
  const visiblePriceHintFields = salesPriceHintFields.filter((field) => field !== 'purchasePrice' || canSeePurchasePrice);

  useEffect(() => {
    if (!variantPicker) return;
    const activeVariants = variantPicker.product.variants?.filter((variant) => !variant.isDisabled) || [];
    if (activeVariants.length === 0) return;
    const selectedIdx = Math.min(Math.max(activeVariantIdx, 0), activeVariants.length - 1);
    for (const layout of ['desktop', 'mobile']) {
      const optionId = `sales-variant-option-${layout}-${variantPicker.rowIdx}-${variantPicker.product.id}-${selectedIdx}`;
      variantOptionRefs.current.get(optionId)?.scrollIntoView({ block: 'nearest' });
    }
  }, [variantPicker, activeVariantIdx]);

  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [quickCustomerSubmitting, setQuickCustomerSubmitting] = useState(false);
  // v2.1.96：快速建客户也要同步闩，否则回车连发能 POST 出两个同名客户（state 判定挡不住同一 tick）
  const quickCustomerBusyRef = useRef(false);
  const [quickCustomerError, setQuickCustomerError] = useState('');
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [drafts, setDrafts] = useState<SalesOrderRow[]>([]);
  const [showDraftsModal, setShowDraftsModal] = useState(false);

  const [saving, setSaving] = useState(false);
  const savingLock = useRef(false);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [printOrder, setPrintOrder] = useState<SalesOrderRow | null>(null);
  /**
   * v2.1.91：保存后打印用的客户实时欠款快照。
   * 旧写法直接读 `selectedCustomer?.debtBalance`，但紧接着 `resetForm()` 会把客户换回零售客户，
   * 打印出来的「此前欠款/累计欠款」变成新客户的值（甚至 0）。这里冻结接口返回的本单后欠款，
   * 且刻意**不在 `resetForm()` 里清空**——重置表单不能影响已经冻结好的打印数据。
   */
  const [printCustomerDebt, setPrintCustomerDebt] = useState<number | undefined>(undefined);
  const [loadedDraftOrder, setLoadedDraftOrder] = useState<SalesOrderRow | null>(null);
  const activeEditOrder = editingOrder ?? loadedDraftOrder;
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string>(editingOrder?.updatedAt || '');
  const [conflictState, setConflictState] = useState<{
    open: boolean;
    message: string;
    latestUpdatedAt: string;
    latestOrder: SalesOrderRow | null;
    pendingMode: 'COMPLETED' | 'DRAFT';
    pendingPrint: boolean;
  } | null>(null);
  const [comparePhase, setComparePhase] = useState<'viewing_latest' | 'restored_mine' | null>(null);
  const [myLocalSnapshot, setMyLocalSnapshot] = useState<{
    orderType: 'SALE' | 'RETURN' | 'QUOTE';
    orderDate: string;
    customerId: string;
    salespersonId: string;
    accountId: string;
    rows: GridRow[];
    discountPercent: string;
    freightAmount: string;
    receivedInput: string;
    deliveryCompany: string;
    trackingNo: string;
    deliveryAddress: string;
    receiverName: string;
    receiverPhone: string;
    remark: string;
    attachments: string[];
  } | null>(null);
  const [latestOrderCache, setLatestOrderCache] = useState<SalesOrderRow | null>(null);

  const captureLocalSnapshot = useCallback(() => {
    return {
      orderType,
      orderDate,
      customerId,
      salespersonId,
      accountId,
      rows: rows.map((r) => ({ ...r, customAttrs: { ...(r.customAttrs || {}) } })),
      discountPercent,
      freightAmount,
      receivedInput,
      deliveryCompany,
      trackingNo,
      deliveryAddress,
      receiverName,
      receiverPhone,
      remark,
      attachments: [...attachments],
    };
  }, [
    orderType,
    orderDate,
    customerId,
    salespersonId,
    accountId,
    rows,
    discountPercent,
    freightAmount,
    receivedInput,
    deliveryCompany,
    trackingNo,
    deliveryAddress,
    receiverName,
    receiverPhone,
    remark,
    attachments,
  ]);

  const applyOrderToForm = useCallback((ord: SalesOrderRow) => {
    setFocusedRowKey(null);
    setOrderType(ord.orderType);
    setOrderDate(formatBusinessDate(ord.orderDate));
    changeCustomerId(ord.customerId);
    if (ord.salespersonId) setSalespersonId(ord.salespersonId);
    setAccountId(ord.accountId || '');
    const mapped: GridRow[] = (ord.items || []).map((it, idx) => {
      const matchedVariant = it.variantId ? it.product?.variants?.find((v) => v.id === it.variantId) : undefined;
      return {
      rowKey: `latest_${idx}_${it.id}`,
      productId: it.productId,
      variantId: it.variantId || null,
      productName: it.productName,
      spec: it.spec || '',
      skuCode: it.skuCode || '',
      barcode: it.barcode || '',
      primaryUnit: it.product?.primaryUnit || it.unit || '件',
      unit: it.unit,
      unitRate: Number(it.unitRate || 1),
      unitOptions: buildSalesRowUnitOptions(it.product, it.variantId, it.unit, Number(it.unitRate || 1), settings.enableMultiUnit),
      baseUnitPrice: Number(matchedVariant?.wholesalePrice ?? it.product?.wholesalePrice ?? (Number(it.unitPrice) / Number(it.unitRate || 1))),
      purchasePrice: matchedVariant?.purchasePrice ?? it.product?.purchasePrice,
      wholesalePrice: matchedVariant?.wholesalePrice ?? it.product?.wholesalePrice,
      retailPrice: matchedVariant?.retailPrice ?? it.product?.retailPrice,
      qty: String(it.qty),
      unitPrice: String(it.unitPrice),
      discountPercent: String(resolveDiscountPercent(it.discountPercent)),
      remark: it.remark || '',
      brand: it.product?.brand || '',
      category: it.product?.category || '',
      supplierName: it.product?.supplierName || '',
      weight: it.product?.weight || '',
      origin: it.product?.origin || '',
      taxCode: resolveLineTaxCode(it),
      customAttrs: (it.product?.customAttrs as Record<string, string>) || {},
    };
    });
    const nextRows = ensureAtLeastEightRows(mapped);
    setRows(nextRows);
    setMobileVisibleRows(nextRows.length);
    setDiscountPercent(String(resolveDiscountPercent(ord.discountPercent)));
    setFreightAmount(String(ord.freightAmount ?? ''));
    setReceivedInputUntracked(Number(ord.receivedAmount) > 0 ? String(ord.receivedAmount) : '');
    setDeliveryCompany(ord.deliveryCompany || '');
    setTrackingNo(ord.trackingNo || '');
    setDeliveryAddress(ord.deliveryAddress || '');
    setReceiverName(ord.receiverName || '');
    setReceiverPhone(ord.receiverPhone || '');
    setRemark(ord.remark || '');
    setAttachments(ord.attachments || []);
  }, [settings.enableMultiUnit, changeCustomerId, setReceivedInputUntracked]);

  function restoreMySnapshot() {
    if (!myLocalSnapshot) return;
    setOrderType(myLocalSnapshot.orderType);
    setOrderDate(myLocalSnapshot.orderDate);
    changeCustomerId(myLocalSnapshot.customerId);
    setSalespersonId(myLocalSnapshot.salespersonId);
    setAccountId(myLocalSnapshot.accountId);
    setRows(myLocalSnapshot.rows.map((r) => ({ ...r, customAttrs: { ...(r.customAttrs || {}) } })));
    setDiscountPercent(myLocalSnapshot.discountPercent);
    setFreightAmount(myLocalSnapshot.freightAmount);
    setReceivedInputUntracked(myLocalSnapshot.receivedInput);
    setDeliveryCompany(myLocalSnapshot.deliveryCompany);
    setTrackingNo(myLocalSnapshot.trackingNo);
    setDeliveryAddress(myLocalSnapshot.deliveryAddress);
    setReceiverName(myLocalSnapshot.receiverName);
    setReceiverPhone(myLocalSnapshot.receiverPhone);
    setRemark(myLocalSnapshot.remark);
    setAttachments([...myLocalSnapshot.attachments]);
    setComparePhase('restored_mine');
  }

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === customerId) || null,
    [customers, customerId]
  );
  useEffect(() => {
    const requestedCustomerId = customerId;
    const requestId = ++customerPriceRefreshRequestId.current;
    customerPriceRefreshAbort.current?.abort();
    const targets = rowsRef.current
      .filter((row) => Boolean(row.productId))
      .map((row) => ({ rowKey: row.rowKey, productId: row.productId!, variantId: row.variantId }));
    setRows((previous) => previous.map((row) => row.productId
      ? { ...row, lastSalePrice: null, historyMinPrice: null, historyMaxPrice: null }
      : row));
    if (!canViewQuickPrice || !requestedCustomerId || targets.length === 0) {
      customerPriceRefreshAbort.current = null;
      return () => {
        if (customerPriceRefreshRequestId.current === requestId) customerPriceRefreshRequestId.current += 1;
      };
    }

    const controller = new AbortController();
    customerPriceRefreshAbort.current = controller;
    const params = new URLSearchParams({ customerId: requestedCustomerId, productIds: targets.map((target) => target.productId).join(','), mode: 'refresh' });
    void fetch(`/api/products/quick-price?${params}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('customer price refresh failed');
        return response.json();
      })
      .then((data) => {
        if (requestId !== customerPriceRefreshRequestId.current || customerIdRef.current !== requestedCustomerId) return;
        const byId = new Map<string, ProductItem>((data.items || []).map((product: ProductItem) => [product.id, product]));
        setRows((previous) => previous.map((row) => {
          const requestedRow = targets.find((target) => target.rowKey === row.rowKey);
          if (!requestedRow || !isCurrentSalesCustomerPriceRefreshTarget(
            customerIdRef.current,
            requestedCustomerId,
            row,
            requestedRow
          )) return row;
          const product = byId.get(requestedRow.productId);
          const customerPrice = product ? selectCustomerSalesPrice(product, requestedRow.variantId) : null;
          return { ...row, ...buildSalesCustomerPriceHints(customerPrice) };
        }));
      })
      .catch(() => {
        // 切客或行内容变化时，旧请求会被取消/丢弃；当前失败时保留已清空的提示，避免显示旧客户价格。
      });
    return () => {
      controller.abort();
      if (customerPriceRefreshRequestId.current === requestId) customerPriceRefreshRequestId.current += 1;
    };
  }, [customerId, canViewQuickPrice]);

  // v1.50：客户下拉改为服务端关键词搜索（防抖 + 取消旧请求）；结果回来前先用已缓存的客户即时过滤
  const [remoteCustomerResults, setRemoteCustomerResults] = useState<{ query: string; items: CustomerItem[]; total: number } | null>(null);
  const customerSearchAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    const query = customerSearchQuery.trim();
    customerSearchAbort.current?.abort();
    if (!canViewCustomers || !query) {
      setRemoteCustomerResults(null);
      return;
    }
    const controller = new AbortController();
    customerSearchAbort.current = controller;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/customers?q=${encodeURIComponent(query)}&sort=picker&page=1&pageSize=${CUSTOMER_PICKER_RESULT_LIMIT}`, { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json();
        const items: CustomerItem[] = data.items || [];
        setRemoteCustomerResults({ query, items, total: Number(data.total) || items.length });
        setCustomers((prev) => {
          const known = new Set(prev.map((c) => c.id));
          const added = items.filter((c) => !known.has(c.id));
          return added.length ? [...prev, ...added] : prev;
        });
      } catch {
        // 被新输入取消或网络异常：保留本地过滤结果
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [customerSearchQuery, canViewCustomers]);
  const customerPickerResults = useMemo(() => {
    const query = customerSearchQuery.trim();
    if (query && remoteCustomerResults?.query === query) {
      return {
        visible: remoteCustomerResults.items.slice(0, CUSTOMER_PICKER_RESULT_LIMIT),
        total: remoteCustomerResults.total,
        truncated: remoteCustomerResults.total > Math.min(remoteCustomerResults.items.length, CUSTOMER_PICKER_RESULT_LIMIT),
      };
    }
    const local = searchCustomerPicker(customers, customerSearchQuery);
    return { visible: local.visible, total: local.matches.length, truncated: local.truncated };
  }, [customers, customerSearchQuery, remoteCustomerResults]);

  const hasUnsavedCreateContent = !editingOrder && (
    rows.some((row) =>
      Boolean(row.productId) || Boolean(row.productName.trim()) || Boolean(row.spec.trim()) ||
      Boolean(row.qty.trim()) || Boolean(row.unitPrice.trim()) || Boolean(row.remark.trim()) ||
      row.discountPercent !== '100'
    ) ||
    Boolean(customerId && initialNewCustomerId.current && customerId !== initialNewCustomerId.current) ||
    Boolean(salespersonId && salespersonId !== user.id) ||
    Boolean(accountId && initialNewAccountId.current && accountId !== initialNewAccountId.current) ||
    orderType !== effectiveInitialOrderType || orderDate !== initialNewOrderDate.current ||
    discountPercent !== '100' || Boolean(freightAmount.trim()) || Boolean(receivedInput.trim()) ||
    Boolean(deliveryCompany.trim()) || Boolean(trackingNo.trim()) || Boolean(deliveryAddress.trim()) ||
    Boolean(receiverName.trim()) || Boolean(receiverPhone.trim()) || Boolean(remark.trim()) ||
    attachments.length > 0 || Boolean(newCustName.trim()) || Boolean(newCustPhone.trim())
  );

  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedCreateContent);
  }, [hasUnsavedCreateContent, onUnsavedChangesChange]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([
      // v1.50：不再一次拉取全部客户（最多 5000），首屏只取默认客户 + 前 50 位，其余按关键词到服务端搜索
      // v2.1.91：客户/业务员任一请求失败（403/5xx/非 JSON）只兜底为空列表，不拖垮整组初始化（账户/原单据照常加载）
      canViewCustomers
        ? fetch(`/api/customers?sort=picker&page=1&pageSize=${CUSTOMER_PICKER_RESULT_LIMIT}`, { signal }).then((r) => (r.ok ? r.json() : { items: [] })).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      fetch('/api/users?options=1', { signal }).then((r) => (r.ok ? r.json() : { items: [] })).catch(() => ({ items: [] })),
      // v2.1.91：结算账户下拉框改用账户接口（销售员/仓管没有 `finance.view`，旧接口 403 导致拉不到账户）
      fetch('/api/finance/accounts?options=1', { signal }).then((r) => (r.ok ? r.json() : { items: [] })).catch(() => ({ items: [] })),
      editingOrder?.id && canViewSales
        ? fetch(`/api/sales/${editingOrder.id}`, { signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
        : Promise.resolve(null),
    ]).then(([custData, userData, finData, freshOrderRes]) => {
      if (cancelled) return;
      const freshOrd: SalesOrderRow | null = freshOrderRes?.order || null;
      const rawCustList: CustomerItem[] = custData.items || [];

      // 确保「零售客户」与「批发客户」始终排在最前面两位
      const custList = [...rawCustList].sort((a, b) => {
        const rank = (c: CustomerItem) => (c.isDefaultWalkIn ? 0 : c.isDefaultWholesale ? 1 : 2);
        return rank(a) - rank(b);
      });

      const targetOrder = freshOrd || editingOrder || null;
      if (targetOrder && targetOrder.customerId && !custList.some((c) => c.id === targetOrder.customerId)) {
        custList.push({
          id: targetOrder.customerId,
          name: targetOrder.customerName || '原单据客户',
          pinyin: '',
          phone: null,
          contact: null,
          address: null,
          // v2.2.09：与挂单取单同一口径——占位客户没有真实欠款/授信，不能填 0（会显示假「¥0.00」），
          // 留空后由 backfillCustomerDetail 回填。
          creditLimit: undefined as unknown as number,
          debtBalance: undefined as unknown as number,
          isDefaultWalkIn: false,
          isDefaultWholesale: false,
          paymentTerms: null,
          remark: null,
        });
        if (canViewCustomers) backfillCustomerDetail(targetOrder.customerId);
      }

      setCustomers(custList);
      if (!editingOrder) {
        const walkIn =
          custList.find((c) => c.isDefaultWalkIn) ||
          custList.find((c) => c.name === '零售客户') ||
          custList[0];
        if (walkIn) {
          changeCustomerId(walkIn.id);
          initialNewCustomerId.current = walkIn.id;
        }
      } else if (freshOrd) {
        // 打开修改单据时自动拉取数据库最新版本与最新 updatedAt，杜绝单人改单误报并发冲突
        setBaseUpdatedAt(freshOrd.updatedAt || '');
        applyOrderToForm(freshOrd);
      }
      setSalespeople(userData.items || []);
      const accs = finData.items || [];
      setAccounts(accs);
      if (!editingOrder) {
        const defAcc = accs.find((a: { isDefault: boolean }) => a.isDefault) || accs[0];
        if (defAcc) {
          setAccountId(defAcc.id);
          initialNewAccountId.current = defAcc.id;
        }
      }
    });
    return () => {
      cancelled = true; controller.abort();
    };
  }, [editingOrder, applyOrderToForm, changeCustomerId, backfillCustomerDetail, canViewCustomers, canViewSales]);

  const totals = useMemo(() => {
    let totalQty = 0;
    let goodsAmount = 0;
    for (const r of rows) {
      if (!r.productName.trim()) continue;
      const q = Number(r.qty) || 0;
      const p = Number(r.unitPrice) || 0;
      const d = settings.enableLineDiscount ? resolveDiscountPercent(r.discountPercent) / 100 : 1;
      const lineAmt = round2(round2(q) * round2(p) * d);
      totalQty += q;
      goodsAmount = round2(goodsAmount + lineAmt);
    }
    // v2.1.91：0% 是合法整单折扣（免单），`Number(discountPercent) || 100` 会把它吞回全价
    const orderDisc = Math.min(100, Math.max(0, resolveDiscountPercent(discountPercent))) / 100;
    const discountedAmount = round2(goodsAmount * orderDisc);
    const freight = round2(Number(freightAmount) || 0);
    let receivable = round2(discountedAmount + freight);
    if (orderType === 'SALE') {
      if (settings.roundingRule === 'DROP_FEN') receivable = Math.floor(receivable * 10) / 10;
      if (settings.roundingRule === 'DROP_JIAO') receivable = Math.floor(receivable);
      if (settings.roundingRule === 'ROUND_YUAN') receivable = Math.round(receivable);
    }
    return {
      totalQty: round2(totalQty),
      goodsAmount: round2(goodsAmount),
      discountedAmount,
      receivable,
    };
  }, [rows, discountPercent, freightAmount, settings.enableLineDiscount, settings.roundingRule, orderType]);

  // v1.36：输入防抖 150ms + 取消上一次未完成的请求，避免每个按键都打一次后端
  function searchProductsForRow(idx: number, keyword: string, immediate = false) {
    const requestId = ++productSearchRequestId.current;
    setActiveRowIdx(idx);
    setActiveSuggestionIdx(-1);
    setSuggestions([]);
    setSearchingProducts(true);
    setVariantPicker(null);
    setActiveVariantIdx(0);
    if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    productSearchTimer.current = setTimeout(() => {
      productSearchTimer.current = null;
      void runProductSearch(requestId, keyword);
    }, immediate ? 0 : 150);
  }

  async function runProductSearch(requestId: number, keyword: string) {
    if (requestId !== productSearchRequestId.current) return;
    const requestedCustomerId = customerIdRef.current;
    productSearchAbort.current?.abort();
    const controller = new AbortController();
    productSearchAbort.current = controller;
    const params = new URLSearchParams({ q: keyword, limit: '12', mode: 'suggest' });
    if (requestedCustomerId) params.set('customerId', requestedCustomerId);
    try {
      const res = await fetch(`/api/products/quick-price?${params}`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (requestId !== productSearchRequestId.current || customerIdRef.current !== requestedCustomerId) return;
      setSuggestions(res.ok ? data.items || [] : []);
      setActiveSuggestionIdx(-1);
    } catch {
      if (requestId !== productSearchRequestId.current || customerIdRef.current !== requestedCustomerId) return;
      setSuggestions([]);
      setActiveSuggestionIdx(-1);
    } finally {
      if (requestId === productSearchRequestId.current && customerIdRef.current === requestedCustomerId) setSearchingProducts(false);
    }
  }

  function applyProductToRow(idx: number, prod: ProductItem, searchInput: string, selectedVariantId: string | null = null) {
    productSearchRequestId.current += 1;
    setSearchingProducts(false);
    const selectedVariant = prod.variants?.find((variant) => variant.id === selectedVariantId);
    // v1.37：客户历史价按规格分别记录（每基本单位）；多规格只取所选规格自己的记录，不再串用其他规格的价格
    const customerPrice = selectedVariantId ? prod.variantCustomerPrices?.[selectedVariantId] ?? null : prod.customerPrice ?? null;
    const useHistory = settings.autoFillCustomerPrice && customerPrice?.lastSalePrice != null;
    const autoPrice =
      useHistory
        ? customerPrice!.lastSalePrice!
        : customerPrice?.customPrice != null
        ? customerPrice.customPrice
        : selectedVariant?.wholesalePrice || selectedVariant?.retailPrice || prod.wholesalePrice || prod.retailPrice || 0;
    const unitOptions = getProductOrderUnitOptions(prod, selectedVariant, settings.enableMultiUnit);
    // v1.39：按商品档案的「开单默认销售单位」带出单位与价格
    const defaultOption = pickDefaultUnitOption(unitOptions, prod.defaultSalesUnit);
    const fromCustomer = useHistory || customerPrice?.customPrice != null;
    const startUnit = defaultOption?.unit || prod.primaryUnit || '件';
    const startRate = defaultOption?.rate || 1;
    const startPrice = startRate === 1
      ? round2(Number(autoPrice))
      : fromCustomer
      ? round2(Number(autoPrice) * startRate)
      : getSalesUnitPrice(defaultOption, Number(autoPrice));

    setRows((prev) => {
      const dupIdx = findScannedDuplicateSalesRowIndex(prev, idx, prod, searchInput, settings.mergeSameProductOnScan);
      if (dupIdx >= 0) {
        const next = [...prev];
        const oldQty = Number(next[dupIdx].qty) || 0;
        next[dupIdx] = { ...next[dupIdx], qty: String(oldQty + 1) };
        next[idx] = makeBlankRow(idx);
        return next;
      }
      const next = [...prev];
      next[idx] = {
        ...next[idx],
        productId: prod.id,
        variantId: selectedVariantId,
        productName: prod.name,
        spec: prod.spec || '',
        skuCode: prod.skuCode || '',
        barcode: defaultOption?.barcode || prod.barcode || '',
        primaryUnit: prod.primaryUnit || '件',
        unit: startUnit,
        unitRate: startRate,
        unitOptions,
        baseUnitPrice: Number(autoPrice),
        priceFromCustomer: fromCustomer,
        qty: next[idx].qty || '1',
        unitPrice: String(startPrice),
        discountPercent: String(resolveDiscountPercent(customerPrice?.lastDiscount)),
        purchasePrice: prod.purchasePrice,
        lastSalePrice: customerPrice?.lastSalePrice ?? null,
        historyMinPrice: customerPrice?.minSalePrice ?? null,
        historyMaxPrice: customerPrice?.maxSalePrice ?? null,
        wholesalePrice: prod.wholesalePrice,
        retailPrice: prod.retailPrice,
        brand: prod.brand || '',
        category: prod.category || '',
        supplierName: prod.supplierName || '',
        weight: prod.weight || '',
        origin: prod.origin || '',
        taxCode: prod.taxCode || '',
        customAttrs: (prod.customAttrs as Record<string, string>) || {},
      };
      return ensureBlankRowImmediatelyBelow(next, idx, isBlankSalesGridRow, makeBlankRow);
    });
    setActiveRowIdx(null);
    setSuggestions([]);
    setActiveSuggestionIdx(-1);
    setVariantPicker(null);
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLInputElement>(`[data-sales-qty="${idx}"]`)?.focus();
    });
  }

  function chooseSalesSuggestion(idx: number, prod: ProductItem, searchInput: string) {
    const activeVariants = prod.hasMultiSpec && prod.variants ? prod.variants.filter((v) => !v.isDisabled) : [];
    if (activeVariants.length > 0) {
      setVariantPicker({ rowIdx: idx, product: prod });
      setActiveVariantIdx(0);
      return;
    }
    applyProductToRow(idx, prod, searchInput);
  }

  function chooseSalesVariant(idx: number, prod: ProductItem, variant: ProductVariantItem, searchInput: string) {
    applyProductToRow(idx, {
      ...prod,
      spec: variant.specName,
      skuCode: variant.skuCode || prod.skuCode,
      barcode: variant.barcode || prod.barcode,
      taxCode: variant.taxCode || prod.taxCode,
      purchasePrice: variant.purchasePrice ?? prod.purchasePrice,
      wholesalePrice: variant.wholesalePrice,
      retailPrice: variant.retailPrice,
      stockQty: variant.stockQty,
    }, searchInput, variant.id || null);
  }

  async function resolveScannedBarcode(idx: number, barcode: string) {
    // 扫码枪 Enter 可能早于 150ms 搜索防抖；独立即时查询，避免把有效条码误判为未知。
    const requestId = ++productSearchRequestId.current;
    const requestedCustomerId = customerIdRef.current;
    if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
    productSearchAbort.current?.abort();
    const controller = new AbortController();
    productSearchAbort.current = controller;
    setSearchingProducts(true);
    const params = new URLSearchParams({ q: barcode, limit: '12', mode: 'suggest' });
    if (requestedCustomerId) params.set('customerId', requestedCustomerId);
    try {
      const response = await fetch(`/api/products/quick-price?${params}`, { signal: controller.signal });
      if (!response.ok) throw new Error('barcode lookup failed');
      const data = await response.json();
      if (requestId !== productSearchRequestId.current || customerIdRef.current !== requestedCustomerId) return;
      const products: ProductItem[] = data.items || [];
      const exactVariant = products.flatMap((product) =>
        (product.variants || []).filter((variant) => !variant.isDisabled && variant.barcode === barcode)
          .map((variant) => ({ product, variant }))
      )[0];
      const exactProduct = products.find((product) => product.barcode === barcode);
      if (exactVariant) {
        chooseSalesVariant(idx, exactVariant.product, exactVariant.variant, barcode);
      } else if (exactProduct && !(exactProduct.hasMultiSpec && exactProduct.variants?.some((variant) => !variant.isDisabled))) {
        applyProductToRow(idx, exactProduct, barcode);
      } else {
        updateRow(idx, { productName: '', productId: null, variantId: null, spec: '', skuCode: '', barcode: '', qty: '', unit: '', unitPrice: '', baseUnitPrice: 0, priceFromCustomer: false, purchasePrice: undefined, wholesalePrice: undefined, retailPrice: undefined, lastSalePrice: null, historyMinPrice: null, historyMaxPrice: null, taxCode: '' });
        setToast({ type: 'err', text: `未找到条码「${barcode}」，未创建商品` });
        setSuggestions([]);
        setActiveRowIdx(null);
      }
    } catch {
      if (requestId !== productSearchRequestId.current || customerIdRef.current !== requestedCustomerId) return;
      updateRow(idx, { productName: '', productId: null, variantId: null, spec: '', skuCode: '', barcode: '', qty: '', unit: '', unitPrice: '', baseUnitPrice: 0, priceFromCustomer: false, purchasePrice: undefined, wholesalePrice: undefined, retailPrice: undefined, lastSalePrice: null, historyMinPrice: null, historyMaxPrice: null, taxCode: '' });
      setToast({ type: 'err', text: `条码「${barcode}」查询失败，未创建商品` });
    } finally {
      if (requestId === productSearchRequestId.current && customerIdRef.current === requestedCustomerId) setSearchingProducts(false);
    }
  }

  function getProductPickerActiveDescendant(idx: number, layout: 'desktop' | 'mobile') {
    if (activeRowIdx !== idx) return undefined;
    if (variantPicker?.rowIdx === idx) {
      const activeVariants = variantPicker.product.variants?.filter((variant) => !variant.isDisabled) || [];
      if (activeVariants.length === 0) return undefined;
      const selectedIdx = Math.min(Math.max(activeVariantIdx, 0), activeVariants.length - 1);
      return `sales-variant-option-${layout}-${idx}-${variantPicker.product.id}-${selectedIdx}`;
    }
    return activeSuggestionIdx >= 0 ? `sales-product-option-${idx}-${activeSuggestionIdx}` : undefined;
  }

  function handleProductSuggestionKeyDown(event: React.KeyboardEvent<HTMLInputElement>, idx: number) {
    if (variantPicker?.rowIdx === idx) {
      const activeVariants = variantPicker.product.variants?.filter((variant) => !variant.isDisabled) || [];
      if (activeVariants.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setActiveVariantIdx((current) => stepVariantPickerIndex(current, 1, activeVariants.length));
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          setActiveVariantIdx((current) => stepVariantPickerIndex(current, -1, activeVariants.length));
        } else if (event.key === 'Enter') {
          event.preventDefault();
          const selectedVariant = activeVariants[Math.min(Math.max(activeVariantIdx, 0), activeVariants.length - 1)];
          if (selectedVariant) chooseSalesVariant(idx, variantPicker.product, selectedVariant, rows[idx]?.productName ?? '');
        } else if (event.key === 'Escape') {
          event.preventDefault();
          setVariantPicker(null);
          setActiveVariantIdx(0);
        }
        return;
      }
    }
    if (event.key === 'Enter' && /^\d{8,}$/.test(event.currentTarget.value.trim())) {
      const query = event.currentTarget.value.trim();
      event.preventDefault();
      void resolveScannedBarcode(idx, query);
      return;
    }
    if (suggestions.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveSuggestionIdx((current) => Math.min(current + 1, suggestions.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveSuggestionIdx((current) => Math.max(0, current - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const selectedIdx = activeSuggestionIdx >= 0 ? activeSuggestionIdx : 0;
      const selected = suggestions[selectedIdx];
      setActiveSuggestionIdx(selectedIdx);
      if (selected) chooseSalesSuggestion(idx, selected, rows[idx]?.productName ?? '');
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setActiveRowIdx(null);
      setSuggestions([]);
      setActiveSuggestionIdx(-1);
      setVariantPicker(null);
      setActiveVariantIdx(0);
    }
  }

  function updateRow(idx: number, patch: Partial<GridRow>) {
    setRows((prev) => ensureBlankRowImmediatelyBelow(
      prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
      idx,
      isBlankSalesGridRow,
      makeBlankRow,
    ));
    setMobileVisibleRows((visible) => Math.max(visible, idx + 2));
  }

  function addBlankRowBelowFocusedRow(fallbackIndex = -1): number {
    const focusedIndex = rows.findIndex((row) => row.rowKey === focusedRowKey);
    const insertionAfter = focusedIndex >= 0 ? focusedIndex : fallbackIndex;
    const insertionIndex = insertionAfter >= 0 && insertionAfter < rows.length ? insertionAfter + 1 : rows.length;
    const newRow = makeBlankRow(insertionIndex);
    setRows((prev) => insertBlankRowImmediatelyBelow(prev, insertionAfter, newRow));
    setFocusedRowKey(newRow.rowKey);
    window.requestAnimationFrame(() => {
      const input = Array.from(document.querySelectorAll<HTMLInputElement>('[data-sales-row-product]'))
        .find((candidate) => candidate.dataset.salesRowProduct === newRow.rowKey && candidate.getClientRects().length > 0);
      input?.focus();
    });
    return insertionIndex;
  }

  // 行号列悬停的 + 按钮：在该行正下方插入一个空行，并把焦点移到新行商品名称
  function insertBlankRowBelow(idx: number): number {
    const insertionIndex = Math.min(Math.max(idx + 1, 0), rows.length);
    const newRow = makeBlankRow(insertionIndex);
    // 行下标会变化：清掉旧行残留的历史价浮层与失焦关闭定时器
    setPriceHintIdx(null);
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    setRows((prev) => insertBlankRowImmediatelyBelow(prev, idx, newRow));
    setFocusedRowKey(newRow.rowKey);
    setMobileVisibleRows((visible) => Math.max(visible, insertionIndex + 1));
    window.requestAnimationFrame(() => {
      const input = Array.from(document.querySelectorAll<HTMLInputElement>('[data-sales-row-product]'))
        .find((candidate) => candidate.dataset.salesRowProduct === newRow.rowKey && candidate.getClientRects().length > 0);
      input?.focus();
    });
    return insertionIndex;
  }

  // 行号列悬停的 - 按钮：删除该行；只剩 1 行时由按钮 disabled 拦住（非空行时允许点它清空该行）
  function removeRow(idx: number) {
    setActiveRowIdx(null);
    setVariantPicker(null);
    setSuggestions([]);
    setPriceHintIdx(null);
    if (blurCloseTimerRef.current) {
      clearTimeout(blurCloseTimerRef.current);
      blurCloseTimerRef.current = null;
    }
    const removedKey = rows[idx]?.rowKey;
    if (removedKey && removedKey === focusedRowKey) setFocusedRowKey(null);
    setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : [makeBlankRow(0)]));
  }

  const isQuoteOrder = orderType === 'QUOTE';
  const isWalkInFullPay = Boolean(selectedCustomer?.isDefaultWalkIn) && orderType === 'SALE';

  // 标记系统自动实收来源：离开零售客户时只清除仍等于自动值的金额，手工输入一律保留。
  useEffect(() => {
    let clearedWalkInAutoAmount = false;
    const previousCustomerId = previousPaymentCustomerIdRef.current;
    if (previousCustomerId !== customerId) {
      const previousCustomer = customers.find((customer) => customer.id === previousCustomerId);
      if (previousCustomer?.isDefaultWalkIn && !selectedCustomer?.isDefaultWalkIn
        && shouldClearWalkInAutoReceivedAmount(receivedInputRef.current, autoReceivedAmountRef.current)) {
        setReceivedInputUntracked('');
        suppressDefaultAfterWalkInClearRef.current = { customerId, receivable: totals.receivable };
        clearedWalkInAutoAmount = true;
      }
      previousPaymentCustomerIdRef.current = customerId;
    }
    if (clearedWalkInAutoAmount) return;

    const suppression = suppressDefaultAfterWalkInClearRef.current;
    if (suppression) {
      if (suppression.customerId === customerId && suppression.receivable === totals.receivable) return;
      suppressDefaultAfterWalkInClearRef.current = null;
    }
    if (isWalkInFullPay) {
      setReceivedInputAutomatically(
        totals.receivable > 0 ? totals.receivable.toFixed(2) : '0',
        'walkIn'
      );
      return;
    }
    if (!editingOrder && settings.defaultFullPayment && totals.receivable > 0) {
      const previousAuto = autoReceivedAmountRef.current;
      if (previousAuto?.source === 'default' || receivedInputRef.current.trim() === '') {
        setReceivedInputAutomatically(totals.receivable.toFixed(2), 'default');
      }
      return;
    }
    const previousAuto = autoReceivedAmountRef.current;
    if (previousAuto?.source === 'default' && previousAuto.value === receivedInputRef.current) {
      setReceivedInputUntracked('');
    }
  }, [
    customerId,
    customers,
    selectedCustomer,
    isWalkInFullPay,
    totals.receivable,
    settings.defaultFullPayment,
    editingOrder,
    setReceivedInputUntracked,
    setReceivedInputAutomatically,
  ]);

  const resetForm = useCallback(() => {
    const walkIn =
      customers.find((c) => c.isDefaultWalkIn) ||
      customers.find((c) => c.name === '零售客户') ||
      customers[0];
    if (walkIn) changeCustomerId(walkIn.id);
    setFocusedRowKey(null);
    setRows(makeDefaultRows());
    setMobileVisibleRows(1);
    setDiscountPercent('100');
    setFreightAmount('');
    setReceivedInputUntracked('');
    setRemark('');
    setAttachments([]);
    setDeliveryCompany('');
    setTrackingNo('');
    setDeliveryAddress('');
    setReceiverName('');
    setReceiverPhone('');
    setShowDelivery(false);
    setOrderDate(initialNewOrderDate.current);
    setSalespersonId(user.id || '');
    setAccountId(initialNewAccountId.current || accounts[0]?.id || '');
    setOrderType(effectiveInitialOrderType);
    setCustomerSearchQuery('');
    setLoadedDraftOrder(null);
    setBaseUpdatedAt('');
  }, [customers, accounts, user.id, effectiveInitialOrderType, changeCustomerId, setReceivedInputUntracked]);

  const handleSave = useCallback(
    async (mode: 'COMPLETED' | 'DRAFT', openPrintAfter = false, forceOverwrite = false) => {
      // 同步锁早于任何异步边界，覆盖快捷键、按钮及冲突重试等所有入口。
      if (savingLock.current) return;
      const validItems = rows
        .filter((r) => r.productName.trim() && Number(r.qty) > 0)
        .map((r) => ({
          productId: r.productId,
          variantId: r.variantId || null,
          productName: r.productName.trim(),
          spec: r.spec || null,
          skuCode: r.skuCode || null,
          barcode: r.barcode || null,
          unit: r.unit || '件',
          unitRate: r.unitRate || 1,
          qty: round2(Number(r.qty)),
          unitPrice: Number(r.unitPrice) || 0,
          discountPercent: settings.enableLineDiscount ? resolveDiscountPercent(r.discountPercent) : 100,
          remark: r.remark || null,
        }));

      if (!customerId) {
        setToast({ type: 'err', text: '请先选择客户' });
        return;
      }
      if (validItems.length === 0) {
        setToast({ type: 'err', text: '请至少录入一行有效商品及数量' });
        return;
      }

      savingLock.current = true;
      setSaving(true);
      setToast(null);
      try {
        const salespersonName = salespeople.find((s) => s.id === salespersonId)?.name || user.name;
        const payload = {
          orderType,
          status: mode,
          orderDate,
          customerId,
          salespersonId,
          salespersonName,
          discountPercent: resolveDiscountPercent(discountPercent),
          freightAmount: round2(Number(freightAmount) || 0),
          receivedAmount: isQuoteOrder ? 0 : isWalkInFullPay ? totals.receivable : (receivedInput.trim() === '' ? 0 : Number(receivedInput) || 0),
          accountId: isQuoteOrder ? null : accountId || null,
          deliveryCompany: deliveryCompany || null,
          trackingNo: trackingNo || null,
          deliveryAddress: deliveryAddress || null,
          receiverName: receiverName || null,
          receiverPhone: receiverPhone || null,
          remark: remark || null,
          attachments,
          items: validItems,
          ...(activeEditOrder ? { expectedUpdatedAt: baseUpdatedAt || undefined, forceOverwrite } : {}),
        };

        const url = activeEditOrder ? `/api/sales/${activeEditOrder.id}` : '/api/sales';
        const method = activeEditOrder ? 'PUT' : 'POST';

        const res = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.conflict) {
          setMyLocalSnapshot(captureLocalSnapshot());
          setLatestOrderCache(data.latestOrder || null);
          setConflictState({
            open: true,
            message: data.error || '该单据已被其他设备修改',
            latestUpdatedAt: data.latestUpdatedAt || '',
            latestOrder: data.latestOrder || null,
            pendingMode: mode,
            pendingPrint: openPrintAfter,
          });
          return;
        }
        if (!res.ok) {
          setToast({ type: 'err', text: data.error || `保存失败（HTTP ${res.status}）` });
          return;
        }
        if (data.order?.updatedAt) {
          setBaseUpdatedAt(data.order.updatedAt);
        }
        setConflictState(null);
        setComparePhase(null);

        setToast({
          type: 'ok',
          text:
            mode === 'DRAFT'
              ? `挂单成功：${data.order.orderNo}`
              : activeEditOrder
              ? `修改成功：${data.order.orderNo}（库存与欠款已事务重算）`
              : `开单成功：${data.order.orderNo}`,
        });

        if (openPrintAfter) {
          const debt = (data.order as { customer?: { debtBalance?: unknown } | null } | null)?.customer?.debtBalance;
          const debtNumber = debt === null || debt === undefined || debt === '' ? NaN : Number(debt);
          setPrintCustomerDebt(Number.isFinite(debtNumber) ? debtNumber : undefined);
          setPrintOrder(data.order);
        }

        if (!editingOrder) {
          // 成功开单/挂单后清空当前标签草稿，避免切回保活标签时重复提交旧明细。
          resetForm();
          if (continueAfterSave) {
            setReceiverName('');
            setReceiverPhone('');
            setDeliveryAddress('');
          }
          if (!continueAfterSave && mode !== 'DRAFT' && !openPrintAfter) onSaved?.(data.order);
        } else if (!openPrintAfter) {
          onSaved?.(data.order);
        }
      } catch {
        setToast({ type: 'err', text: '网络请求失败，请检查服务器连接' });
      } finally {
        savingLock.current = false;
        setSaving(false);
      }
    },
    [
      rows,
      customerId,
      salespeople,
      salespersonId,
      user.name,
      orderType,
      orderDate,
      discountPercent,
      freightAmount,
      receivedInput,
      accountId,
      deliveryCompany,
      trackingNo,
      deliveryAddress,
      receiverName,
      receiverPhone,
      remark,
      attachments,
      captureLocalSnapshot,
      editingOrder,
      activeEditOrder,
      continueAfterSave,
      isQuoteOrder,
      isWalkInFullPay,
      totals.receivable,
      settings.enableLineDiscount,
      onSaved,
      baseUpdatedAt,
      resetForm,
    ]
  );

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!containerRef.current || containerRef.current.closest('[hidden]')) return;
      if (e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        handleSave('COMPLETED', false);
      } else if (e.altKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        // 无 sales.print 时按钮已隐藏，快捷键同样不触发（不降级为普通保存，避免误存）
        if (canPrintSalesOrder) handleSave('COMPLETED', true);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, canPrintSalesOrder]);

  async function handleQuickCreateCustomer(e: React.FormEvent) {
    e.preventDefault();
    if (!newCustName.trim() || quickCustomerBusyRef.current) return;
    quickCustomerBusyRef.current = true;
    setQuickCustomerSubmitting(true);
    setQuickCustomerError('');
    try {
      const res = await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newCustName.trim(), phone: newCustPhone.trim() || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.customer) {
        setQuickCustomerError(data.error || '新建客户失败');
        return;
      }
      setCustomers((prev) => [data.customer, ...prev]);
      changeCustomerId(data.customer.id);
      setNewCustName('');
      setNewCustPhone('');
      setShowNewCustomer(false);
    } catch {
      setQuickCustomerError('新建客户失败，请检查服务器连接');
    } finally {
      quickCustomerBusyRef.current = false;
      setQuickCustomerSubmitting(false);
    }
  }

  async function loadDrafts() {
    const seq = ++draftsSeqRef.current;
    draftsAbortRef.current?.abort();
    const controller = new AbortController();
    draftsAbortRef.current = controller;
    try {
      const res = await fetch('/api/sales?status=DRAFT&page=1&pageSize=20', { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== draftsSeqRef.current) return;
      if (!res.ok) {
        // 失败不覆盖已有挂单列表、不打开弹窗，避免把失败误报成「暂无挂单」
        setToast({ type: 'err', text: data.error || '加载挂单失败，请重试' });
        return;
      }
      setDrafts(data.items || []);
      setShowDraftsModal(true);
    } catch {
      if (controller.signal.aborted || seq !== draftsSeqRef.current) return;
      setToast({ type: 'err', text: '加载挂单失败，请检查服务器连接' });
    }
  }

  function renderHeaderCell(col: SalesGridColumnPref) {
    const isRight = ['qty', 'unitPrice', 'discountPercent', 'amount'].includes(col.key);
    const isCenter = col.key === 'unit';
    return (
      <CspStyled as="th"
        key={col.key}
        data-col-key={col.key}
        cssStyle={{ width: `${col.widthPx}px` }}
        className={`py-2 px-2 border-r border-slate-200 last:border-r-0 relative select-none truncate ${
          isRight ? 'text-right' : isCenter ? 'text-center' : 'text-left'
        }`}
      >
        {col.key === 'productName' ? (
          <>
            商品名称 <span className="text-[11px] text-slate-400 font-normal">拼音/规格/扫条码</span>
          </>
        ) : (
          col.label
        )}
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
  }

  function renderBodyCell(col: SalesGridColumnPref, row: GridRow, idx: number, lineAmt: number, belowPurchase: boolean, lockAfterProduct: boolean) {
    const isNewProduct = row.productName.trim().length > 0 && !row.productId;
    const locked = lockAfterProduct;

    switch (col.key) {
      case 'productName':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 relative p-0">
            <div className="flex items-center pl-1.5">
              {isNewProduct && (
                <span
                  title={
                    settings.autoCreateProduct
                      ? '新商品：保存单据时将自动新增入商品库'
                      : '未在商品库中（当前未开启“开单自动新增商品”）'
                  }
                  className="px-1 py-0.2 mr-1 rounded-sm border border-red-400 bg-red-50 text-red-500 text-[11px] leading-4 font-semibold shrink-0"
                >
                  新
                </span>
              )}
              <input
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-haspopup="listbox"
                aria-expanded={activeRowIdx === idx && suggestions.length > 0}
                aria-controls={`sales-product-listbox-${idx}`}
                aria-activedescendant={getProductPickerActiveDescendant(idx, 'desktop')}
                value={row.productName}
                data-sales-row-product={row.rowKey}
                onFocus={() => searchProductsForRow(idx, row.productName, true)}
                onBlur={() => {
                  if (blurCloseTimerRef.current) clearTimeout(blurCloseTimerRef.current);
                  blurCloseTimerRef.current = setTimeout(() => {
                    blurCloseTimerRef.current = null;
                    setActiveRowIdx((cur) => (cur === idx ? null : cur));
                  }, 180);
                  if (row.productName.trim() && !row.qty) {
                    updateRow(idx, { qty: '1' });
                  }
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  updateRow(idx, { productName: val, productId: null, variantId: null, primaryUnit: '', unitRate: 1, unitOptions: [], baseUnitPrice: 0, purchasePrice: undefined, wholesalePrice: undefined, retailPrice: undefined, lastSalePrice: null, historyMinPrice: null, historyMaxPrice: null, priceFromCustomer: false, ...(val.trim() ? { qty: row.qty || '1' } : { qty: '', unit: '', spec: '', skuCode: '', barcode: '', brand: '', category: '', supplierName: '', weight: '', origin: '', taxCode: '', customAttrs: {}, discountPercent: '100', remark: '' }) });
                  searchProductsForRow(idx, val);
                }}
                onKeyDown={(e) => handleProductSuggestionKeyDown(e, idx)}
                placeholder={idx === 0 ? '输入商品名/拼音/扫码...' : ''}
                className="grid-input pl-0.5"
              />
            </div>

            {activeRowIdx === idx && (suggestions.length > 0 || row.productName.trim().length > 0) && (
              <div id={`sales-product-listbox-${idx}`} role="listbox" className="absolute left-0 top-8 z-30 w-[440px] max-h-60 overflow-auto bg-white border border-slate-300 shadow-xl rounded-sm">
                {searchingProducts ? (
                  <div className="px-3 py-2.5 text-xs text-slate-500">正在搜索商品...</div>
                ) : suggestions.length === 0 ? (
                  <div className="px-3 py-2.5 text-xs text-slate-600 flex items-center justify-between bg-red-50/40">
                    <span className="flex items-center gap-1.5">
                      <span className="px-1 rounded-sm border border-red-400 bg-red-50 text-red-500 text-[11px] font-semibold">新</span>
                      <span>
                        库中未找到「<b>{row.productName.trim()}</b>」
                        {settings.autoCreateProduct ? '，保存时将自动新增到商品库' : '（未开启自动新增商品）'}
                      </span>
                    </span>
                  </div>
                ) : (
                  suggestions.flatMap((prod, suggestionIdx) => {
                    const activeVariants = prod.hasMultiSpec && prod.variants ? prod.variants.filter((v) => !v.isDisabled) : [];
                    const isActiveSuggestion = activeSuggestionIdx === suggestionIdx;
                    if (activeVariants.length > 0) {
                      if (variantPicker?.rowIdx === idx && variantPicker.product.id === prod.id) {
                        return [
                          <div key={`${prod.id}_variant_picker`} className="border-b border-slate-200">
                            <div className="px-3 py-2 bg-slate-50 flex items-center justify-between">
                              <div className="font-medium text-slate-700 truncate">
                                {prod.name}<span className="ml-1.5 text-xs text-slate-500">{prod.specLabel || '规格'}</span>
                              </div>
                              <button type="button" onMouseDown={(e) => { e.preventDefault(); setVariantPicker(null); setActiveVariantIdx(0); }} className="text-xs text-brand-600 hover:underline shrink-0">返回商品</button>
                            </div>
                            {activeVariants.map((v, vIdx) => (
                              <button
                                key={`${prod.id}_${v.id || vIdx}`}
                                id={`sales-variant-option-desktop-${idx}-${prod.id}-${vIdx}`}
                                type="button"
                                role="option"
                                aria-selected={activeVariantIdx === vIdx}
                                ref={(element) => {
                                  const optionId = `sales-variant-option-desktop-${idx}-${prod.id}-${vIdx}`;
                                  if (element) variantOptionRefs.current.set(optionId, element);
                                  else variantOptionRefs.current.delete(optionId);
                                }}
                                onMouseEnter={() => setActiveVariantIdx(vIdx)}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  chooseSalesVariant(idx, prod, v, row.productName);
                                }}
                                className={`w-full px-3 py-2 text-left border-t border-slate-100 flex items-center justify-between ${activeVariantIdx === vIdx ? 'bg-brand-50' : 'hover:bg-brand-50'}`}
                              >
                                <div>
                                  <div className="font-medium text-slate-800">{v.specName}</div>
                                  <div className="text-[11px] text-slate-400">型号:{v.skuCode || '-'} · 条码:{v.barcode || '-'} · 库存:{v.stockQty}{prod.primaryUnit}</div>
                                </div>
                                <div className="text-right font-mono">
                                  <div className="text-brand-600 font-semibold">¥{fmtMoney(v.wholesalePrice || v.retailPrice)}</div>
                                  <div className="text-[10px] text-slate-400">零售 ¥{fmtMoney(v.retailPrice)}</div>
                                </div>
                              </button>
                            ))}
                          </div>,
                        ];
                      }
                      return [(
                        <button
                          key={prod.id}
                          id={`sales-product-option-${idx}-${suggestionIdx}`}
                          type="button"
                          role="option"
                          aria-selected={isActiveSuggestion}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setActiveSuggestionIdx(suggestionIdx);
                            setActiveVariantIdx(0);
                            setVariantPicker({ rowIdx: idx, product: prod });
                          }}
                          className={`w-full px-3 py-2 text-left border-b border-slate-100 flex items-center justify-between ${isActiveSuggestion ? 'bg-brand-50' : 'hover:bg-brand-50'}`}
                        >
                          <div>
                            <div className="font-medium text-slate-800">{prod.name}</div>
                            <div className="text-[11px] text-slate-400">规格名称：{prod.specLabel || '规格'}</div>
                          </div>
                          <span className="text-xs text-brand-600 shrink-0">选择型号 ›</span>
                        </button>
                      )];
                    }
                    return [(
                      <button
                        key={prod.id}
                        id={`sales-product-option-${idx}-${suggestionIdx}`}
                        type="button"
                        role="option"
                        aria-selected={isActiveSuggestion}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyProductToRow(idx, prod, row.productName);
                        }}
                        className={`w-full px-3 py-2 text-left border-b border-slate-100 flex items-center justify-between ${isActiveSuggestion ? 'bg-brand-50' : 'hover:bg-brand-50'}`}
                      >
                        <div>
                          <div className="font-medium text-slate-800">{prod.name}</div>
                          <div className="text-[11px] text-slate-400">
                            {prod.spec || '-'} · 条码:{prod.barcode || '-'} · 库存:{prod.stockQty}
                            {prod.primaryUnit}
                          </div>
                        </div>
                        <div className="text-right font-mono">
                          <div className="text-brand-600 font-semibold">
                            ¥{fmtMoney(prod.customerPrice?.lastSalePrice ?? prod.wholesalePrice)}
                          </div>
                          {prod.customerPrice?.lastSalePrice != null && (
                            <div className="text-[10px] text-emerald-600">上次成交价</div>
                          )}
                        </div>
                      </button>
                    )];
                  })
                )}
              </div>
            )}
          </td>
        );
      case 'spec':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            <input
              type="text"
              value={row.spec}
              placeholder={isNewProduct ? '输入商品规格' : ''}
              disabled={locked}
              onChange={(e) => updateRow(idx, { spec: e.target.value })}
              className="grid-input"
            />
          </td>
        );
      case 'skuCode':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            <input
              type="text"
              value={row.skuCode}
              disabled={locked}
              onChange={(e) => updateRow(idx, { skuCode: e.target.value })}
              className="grid-input"
            />
          </td>
        );
      case 'barcode':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            <div className="flex items-center">
              <input type="text" value={row.barcode} disabled={locked} onChange={(e) => updateRow(idx, { barcode: e.target.value })} className="grid-input min-w-0" />
              <MobileScanButton compact disabled={locked} label={`第 ${idx + 1} 行扫码`} onScan={(code) => resolveScannedBarcode(idx, code)} />
            </div>
          </td>
        );
      case 'unit':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            {row.productId ? (
              <select
                aria-label={`第 ${idx + 1} 行单位`}
                value={row.unit}
                disabled={locked}
                onChange={(e) => {
                  const option = row.unitOptions.find((candidate) => candidate.unit === e.target.value);
                  if (!option) return;
                  updateRow(idx, {
                    unit: option.unit,
                    unitRate: option.rate,
                    // v1.37：价格来自客户历史/专属价时按「每基本单位价 × 换算率」，不被单位档案价覆盖
                    unitPrice: String(row.priceFromCustomer ? round2(Number(row.baseUnitPrice) * option.rate) : getSalesUnitPrice(option, row.baseUnitPrice)),
                    barcode: option.barcode || '',
                  });
                }}
                className="grid-input text-center"
              >
                {row.unitOptions.map((option) => (
                  <option key={`${option.unit}:${option.rate}`} value={option.unit}>{option.unit}{option.rate !== 1 ? `（${option.rate} ${row.primaryUnit}）` : ''}</option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={row.unit}
                disabled={locked}
                onChange={(e) => updateRow(idx, { unit: e.target.value, unitRate: 1 })}
                className="grid-input text-center"
              />
            )}
          </td>
        );
      case 'qty':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            <input
              type="number"
              data-sales-qty={idx}
              step="any"
              value={row.qty}
              disabled={locked}
              onChange={(e) => updateRow(idx, { qty: e.target.value })}
              className="grid-input text-right font-mono"
            />
          </td>
        );
      case 'unitPrice':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0 relative">
            <div className="flex items-center">
              <input
                type="number"
                step="any"
                value={row.unitPrice}
                disabled={locked}
                onFocus={() => {
                  if (row.productId && visiblePriceHintFields.length > 0) setPriceHintIdx(idx);
                }}
                onBlur={() => setTimeout(() => setPriceHintIdx((cur) => (cur === idx ? null : cur)), 200)}
                onChange={(e) => updateRow(idx, { unitPrice: e.target.value })}
                className={`grid-input text-right font-mono ${belowPurchase ? 'text-red-600 font-bold' : ''}`}
              />
              {row.productId && visiblePriceHintFields.length > 0 && (
                <button
                  type="button"
                  onClick={() => setPriceHintIdx(priceHintIdx === idx ? null : idx)}
                  className="pr-1.5 text-slate-400 hover:text-brand-500"
                  title="查看历史报价参考"
                >
                  <Info className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            {priceHintIdx === idx && row.productId && visiblePriceHintFields.length > 0 && (
              <div className="absolute right-0 top-8 z-30 w-52 rounded-md border border-sky-100 bg-sky-50 p-2.5 text-[11px] text-slate-700 shadow-md space-y-1">
                {salesPriceHintFields.includes('wholesalePrice') && <div>批发价：¥{fmtMoney(row.wholesalePrice)}</div>}
                {salesPriceHintFields.includes('retailPrice') && <div>零售价：¥{fmtMoney(row.retailPrice)}</div>}
                {salesPriceHintFields.includes('lastSalePrice') && (
                  <div>客户上次价：{row.lastSalePrice != null ? `¥${fmtMoney(row.lastSalePrice)}/${row.primaryUnit || '基本单位'}` : '无记录'}</div>
                )}
                {salesPriceHintFields.includes('historyRange') && (
                  <div>
                    客户历史价区间：
                    {row.historyMinPrice != null
                      ? `¥${fmtMoney(row.historyMinPrice)} ~ ¥${fmtMoney(row.historyMaxPrice)}`
                      : '无记录'}
                  </div>
                )}
                {salesPriceHintFields.includes('purchasePrice') && canSeePurchasePrice && row.purchasePrice != null && (
                  <div className="text-amber-700">进货价：¥{fmtMoney(row.purchasePrice)}</div>
                )}
              </div>
            )}
            {belowPurchase && (
              <div className="absolute -bottom-3 right-1 text-[10px] text-red-500 flex items-center gap-0.5">
                <AlertCircle className="w-2.5 h-2.5" /> 低于进货价
              </div>
            )}
          </td>
        );
      case 'discountPercent':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            <input
              type="number"
              value={row.discountPercent}
              disabled={locked}
              onChange={(e) => updateRow(idx, { discountPercent: e.target.value })}
              className="grid-input text-right font-mono"
            />
          </td>
        );
      case 'amount':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 px-2 text-right font-mono font-medium text-slate-800">
            {lineAmt > 0 ? fmtMoney(lineAmt, settings.priceDecimals) : ''}
          </td>
        );
      case 'remark':
        return (
          <td key={col.key} className="border-r border-slate-200 last:border-r-0 p-0">
            <input
              type="text"
              value={row.remark}
              disabled={locked}
              onChange={(e) => updateRow(idx, { remark: e.target.value })}
              className="grid-input"
            />
          </td>
        );
      case 'brand':
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 truncate">{row.brand || ''}</td>;
      case 'category':
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 truncate">{row.category || ''}</td>;
      case 'supplierName':
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 truncate">{row.supplierName || ''}</td>;
      case 'weight':
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 truncate">{row.weight || ''}</td>;
      case 'origin':
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 truncate">{row.origin || ''}</td>;
      case 'taxCode':
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 font-mono truncate">{row.taxCode || ''}</td>;
      default: {
        const attrVal = col.key.startsWith('attr:') ? (row.customAttrs?.[col.key.slice(5)] || '') : '';
        return <td key={col.key} className="border-r border-slate-200 px-2 text-slate-600 truncate">{attrVal}</td>;
      }
    }
  }

  return (
    <div ref={containerRef} className="flex min-w-0 min-h-0 flex-col h-full bg-white">
      {/* 顶部标题区 */}
      <div className="px-3 sm:px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(editingOrder ? (['SALE', 'RETURN', 'QUOTE'] as const) : allowedOrderTypes).map((t) => (
            <button
              key={t}
              type="button"
              disabled={Boolean(editingOrder)}
              onClick={() => setOrderType(t)}
              className={`px-3 py-1 rounded-sm text-xs font-medium transition ${
                orderType === t
                  ? 'bg-brand-500 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {t === 'SALE' ? '销售单' : t === 'RETURN' ? '销售退货单' : '报价单'}
            </button>
          ))}
        </div>

        <h1 className="text-base font-semibold text-slate-800">
          {editingOrder
            ? `修改单据 (${editingOrder.orderNo})`
            : orderType === 'SALE'
            ? '新增销售单'
            : orderType === 'RETURN'
            ? '新增销售退货单'
            : '新增报价单'}
        </h1>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs">
          {canViewSales && (
            <button
              type="button"
              onClick={loadDrafts}
              className="text-slate-600 hover:text-brand-600 flex items-center gap-1"
            >
              <FileClock className="w-3.5 h-3.5" />
              取挂单
            </button>
          )}
          {onOpenHistory && canViewSales && (
            <button
              type="button"
              onClick={onOpenHistory}
              className="text-brand-600 hover:underline flex items-center gap-1"
            >
              <History className="w-3.5 h-3.5" />
              查看历史单据
            </button>
          )}
        </div>
      </div>

      <ConflictCompareBanner
        phase={comparePhase}
        latestUpdatedAt={conflictState?.latestUpdatedAt || baseUpdatedAt}
        saving={saving}
        onRestoreMine={restoreMySnapshot}
        onViewLatestAgain={() => {
          if (latestOrderCache) {
            applyOrderToForm(latestOrderCache);
            if (conflictState?.latestUpdatedAt) setBaseUpdatedAt(conflictState.latestUpdatedAt);
            setComparePhase('viewing_latest');
          }
        }}
        onForceOverwrite={() => handleSave(conflictState?.pendingMode || 'COMPLETED', conflictState?.pendingPrint || false, true)}
        onDismiss={() => setComparePhase(null)}
      />

      {toast && (
        <div
          className={`mx-4 mt-2 px-3 py-2 rounded-sm text-xs flex items-center justify-between ${
            toast.type === 'ok'
              ? 'bg-emerald-50 border border-emerald-200 text-emerald-700'
              : 'bg-red-50 border border-red-200 text-red-700'
          }`}
        >
          <span>{toast.text}</span>
          <button type="button" onClick={() => setToast(null)} className="text-[11px] underline">
            关闭
          </button>
        </div>
      )}

      {/* 头部字段：客户、业务员、单据日期 */}
      <div className="px-3 sm:px-4 py-3 grid grid-cols-1 sm:flex sm:flex-wrap sm:items-center sm:justify-between gap-3 border-b border-slate-100">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span id="sales-customer-label" className="text-xs text-slate-600">客户</span>
          <div className="relative w-full sm:w-auto">
            <input
              type="text"
              role="combobox"
              aria-labelledby="sales-customer-label"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={customerPickerOpen}
              aria-controls="sales-customer-listbox"
              aria-activedescendant={customerPickerOpen && activeCustomerIndex >= 0 && customerPickerResults.visible[activeCustomerIndex] ? `sales-customer-option-${activeCustomerIndex}` : undefined}
              value={customerPickerOpen ? customerSearchQuery : selectedCustomer?.name || ''}
              onFocus={() => {
                setCustomerSearchQuery('');
                setActiveCustomerIndex(-1);
                setCustomerPickerOpen(true);
              }}
              onChange={(event) => {
                setCustomerSearchQuery(event.target.value);
                setActiveCustomerIndex(-1);
                setCustomerPickerOpen(true);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setCustomerPickerOpen(true);
                  setActiveCustomerIndex((current) => Math.min(current + 1, Math.max(0, customerPickerResults.visible.length - 1)));
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActiveCustomerIndex((current) => Math.max(0, current - 1));
                } else if (event.key === 'Enter' && customerPickerOpen) {
                  event.preventDefault();
                  const customer = customerPickerResults.visible[activeCustomerIndex] || customerPickerResults.visible[0];
                  if (customer) {
                    changeCustomerId(customer.id);
                    setCustomerSearchQuery('');
                    setCustomerPickerOpen(false);
                  }
                } else if (event.key === 'Escape') {
                  setCustomerSearchQuery('');
                  setCustomerPickerOpen(false);
                }
              }}
              onBlur={() => window.setTimeout(() => setCustomerPickerOpen(false), 100)}
              placeholder="搜索名称或拼音首字母"
              autoComplete="off"
              className="h-11 w-full sm:h-8 sm:w-[220px] max-w-full sm:max-w-[65vw] px-2 border border-slate-300 rounded-sm text-xs bg-white focus:border-brand-500 focus:outline-hidden"
            />
            {customerPickerOpen && (
              <div id="sales-customer-listbox" role="listbox" aria-labelledby="sales-customer-label" className="absolute left-0 top-full z-50 mt-1 w-[min(20rem,calc(100vw-1.5rem))] overflow-hidden rounded-sm border border-slate-200 bg-white shadow-lg">
                <div className="max-h-56 overflow-auto">
                  {customerPickerResults.visible.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-slate-500">没有匹配客户</div>
                  ) : customerPickerResults.visible.map((customer, index) => (
                    <button
                      key={customer.id}
                      id={`sales-customer-option-${index}`}
                      type="button"
                      role="option"
                      aria-selected={customerId === customer.id}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        changeCustomerId(customer.id);
                        setCustomerSearchQuery('');
                        setCustomerPickerOpen(false);
                      }}
                      className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-brand-50 ${activeCustomerIndex === index ? 'bg-brand-50' : ''}`}
                    >
                      <span className="truncate">{customer.name}</span>
                      {canSeeCustomerDebt && customer.debtBalance !== undefined && customer.debtBalance !== null && customer.debtBalance > 0 && <span className="ml-2 shrink-0 text-red-600">欠 ¥{fmtMoney(customer.debtBalance)}</span>}
                    </button>
                  ))}
                </div>
                <div className="border-t border-slate-100 px-3 py-1.5 text-[10px] text-slate-400">
                  {customerPickerResults.truncated
                    ? `显示前 ${CUSTOMER_PICKER_RESULT_LIMIT} 位 / 共 ${customerPickerResults.total} 位；继续输入名称或拼音缩小范围`
                    : customerSearchQuery.trim() ? `匹配 ${customerPickerResults.total} 位客户` : '输入名称、拼音或电话搜索全部客户'}
                </div>
              </div>
            )}
          </div>
          {canQuickCreateCustomer && <button
            type="button"
            onClick={() => { setQuickCustomerError(''); setShowNewCustomer(true); }}
            className="h-11 sm:h-8 px-2 rounded-sm border border-slate-300 text-xs text-brand-600 hover:border-brand-500 flex items-center gap-0.5"
          >
            <Plus className="w-3.5 h-3.5" />
            新建
          </button>}
          {selectedCustomer && canSeeCustomerDebt && selectedCustomer.debtBalance !== undefined && selectedCustomer.debtBalance !== null && (
            <span
              className={`text-xs px-2 py-0.5 rounded-sm ${
                selectedCustomer.debtBalance > 0
                  ? 'bg-red-50 text-red-600 font-medium'
                  : 'bg-slate-100 text-slate-500'
              }`}
            >
              累计欠款：¥{fmtMoney(selectedCustomer.debtBalance)}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2 sm:gap-3 text-xs">
          <label className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-center gap-1.5 sm:flex sm:w-auto">
            <span className="text-slate-600">业务员</span>
            <select
              value={salespersonId}
              onChange={(e) => setSalespersonId(e.target.value)}
              className="h-11 w-full sm:w-auto sm:h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
            >
              {salespeople.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-center gap-1.5 sm:flex sm:w-auto">
            <span className="text-slate-600">单据日期</span>
            <input
              type="date"
              value={orderDate}
              onChange={(e) => setOrderDate(e.target.value)}
              className="h-11 w-full sm:w-auto sm:h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
            />
          </label>
        </div>
      </div>

      {/* 主体可滚动区域：PC 类 Excel 表格 / 移动端卡片行 + 结算区 */}
      <div className="flex-1 min-h-0 overflow-auto px-3 sm:px-4 py-3 space-y-4">
        {/* PC 端类 Excel 表格（左上角齿轮支持自定义显示列与调整前后顺序） */}
        <div className="hidden md:block border border-slate-200 rounded-sm overflow-x-auto">
          <table className="w-full border-collapse text-xs table-fixed jh-order-grid">
            <thead>
              <tr className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <th className="w-[56px] py-2 p-0 text-center border-r border-slate-200">
                  <button
                    type="button"
                    onClick={() => setShowColModal(true)}
                    title="自定义显示列与调整列顺序"
                    className="inline-flex items-center justify-center p-1 rounded-sm text-brand-600 hover:bg-brand-100 transition"
                  >
                    <Settings className="w-4 h-4" />
                  </button>
                </th>
                {visibleColumns.map((col) => renderHeaderCell(col))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {rows.map((row, idx) => {
                const q = Number(row.qty) || 0;
                const p = Number(row.unitPrice) || 0;
                const d = settings.enableLineDiscount ? resolveDiscountPercent(row.discountPercent) / 100 : 1;
                const lineAmt = round2(round2(q) * round2(p) * d);
                const effectiveUnitPrice = belowPurchaseEffectiveUnitPrice(
                  {
                    unitPrice: p,
                    unitRate: row.unitRate || 1,
                    discountPercent: settings.enableLineDiscount ? resolveDiscountPercent(row.discountPercent) : 100,
                  },
                  resolveDiscountPercent(discountPercent),
                );
                const belowPurchase =
                  settings.warnBelowPurchasePrice &&
                  canSeePurchasePrice &&
                  Boolean(row.productId) &&
                  row.purchasePrice != null &&
                  row.purchasePrice > 0 &&
                  p > 0 &&
                  effectiveUnitPrice < row.purchasePrice - 1e-4;

                return (
                  <tr key={row.rowKey} data-grid-row-key={row.rowKey} onFocusCapture={() => setFocusedRowKey(row.rowKey)} className="hover:bg-brand-50/30">
                    <td className="jh-row-num-cell relative p-0 text-center text-slate-400 border-r border-slate-200">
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
                          disabled={rows.length <= 1 && isBlankSalesGridRow(row)}
                          onClick={() => removeRow(idx)}
                          className="jh-row-action-btn jh-row-action-del"
                          title={rows.length > 1 ? '删除该行' : isBlankSalesGridRow(row) ? '至少保留一行' : '清空该行'}
                          aria-label={rows.length > 1 ? `删除第 ${idx + 1} 行` : isBlankSalesGridRow(row) ? '至少保留一行' : `清空第 ${idx + 1} 行`}
                        >
                          <Minus className="w-3 h-3" strokeWidth={2.75} />
                        </button>
                      </span>
                    </td>
                    {visibleColumns.map((col) => renderBodyCell(col, row, idx, lineAmt, belowPurchase, !row.productName.trim() && col.key !== 'productName'))}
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
                        ¥{fmtMoney(totals.goodsAmount, settings.priceDecimals)}
                      </td>
                    );
                  }
                  return <td key={col.key} className="py-2 px-2" />;
                })}
              </tr>
            </tfoot>
          </table>
        </div>

        {/* 移动端自适应卡片行 */}
        <div className="md:hidden space-y-2.5">
          {rows.map((row, idx) => {
              if (idx >= mobileVisibleRows && !row.productName.trim()) return null;
              const isNew = row.productName.trim().length > 0 && !row.productId;
              return (
                <div key={row.rowKey} data-grid-row-key={row.rowKey} onFocusCapture={() => setFocusedRowKey(row.rowKey)} className="min-w-0 border border-slate-200 rounded-lg p-3 bg-slate-50/50 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 flex items-center gap-1 bg-white border border-slate-300 rounded-sm px-2">
                      {isNew && (
                        <span className="px-1 rounded-sm border border-red-400 bg-red-50 text-red-500 text-[10px] font-semibold shrink-0">
                          新
                        </span>
                      )}
                      <input
                        type="text"
                        role="combobox"
                        aria-autocomplete="list"
                        aria-haspopup="listbox"
                        aria-expanded={activeRowIdx === idx && suggestions.length > 0}
                        aria-controls={`sales-product-listbox-${idx}`}
                        aria-activedescendant={getProductPickerActiveDescendant(idx, 'mobile')}
                        value={row.productName}
                        data-sales-row-product={row.rowKey}
                        onFocus={() => searchProductsForRow(idx, row.productName, true)}
                        onChange={(e) => {
                          const value = e.target.value;
                          updateRow(idx, { productName: value, productId: null, variantId: null, primaryUnit: '', unitRate: 1, unitOptions: [], baseUnitPrice: 0, purchasePrice: undefined, wholesalePrice: undefined, retailPrice: undefined, lastSalePrice: null, historyMinPrice: null, historyMaxPrice: null, priceFromCustomer: false, ...(value.trim() ? { qty: row.qty || '1' } : { qty: '', unit: '', spec: '', skuCode: '', barcode: '', brand: '', category: '', supplierName: '', weight: '', origin: '', taxCode: '', customAttrs: {}, discountPercent: '100', remark: '' }) });
                          searchProductsForRow(idx, value);
                        }}
                        onKeyDown={(e) => handleProductSuggestionKeyDown(e, idx)}
                        placeholder="搜索商品名称 / 拼音 / 条码..."
                        className="flex-1 min-w-0 h-11 text-xs focus:outline-hidden"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveRowIdx(null);
                        setVariantPicker(null);
                        setSuggestions([]);
                        setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : [makeBlankRow(0)]));
                      }}
                      className="min-w-11 min-h-11 shrink-0 inline-flex items-center justify-center text-red-500"
                      aria-label={`删除第 ${idx + 1} 行商品`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  {activeRowIdx === idx && suggestions.length > 0 && (
                    <div id={`sales-product-listbox-${idx}`} role="listbox" className="bg-white border border-slate-200 rounded-sm max-h-44 overflow-auto divide-y">
                      {suggestions.map((prod, suggestionIdx) => {
                        const activeVariants = prod.hasMultiSpec && prod.variants ? prod.variants.filter((v) => !v.isDisabled) : [];
                        const isActiveSuggestion = activeSuggestionIdx === suggestionIdx;
                        if (activeVariants.length > 0) {
                          if (variantPicker?.rowIdx === idx && variantPicker.product.id === prod.id) {
                            return (
                              <div key={`${prod.id}_mobile_variants`}>
                                <div className="px-2.5 py-1.5 bg-slate-50 flex items-center justify-between text-xs">
                                  <span className="font-medium text-slate-700 truncate">{prod.name} · {prod.specLabel || '规格'}</span>
                                  <button type="button" onClick={() => { setVariantPicker(null); setActiveVariantIdx(0); }} className="text-brand-600 shrink-0 ml-2">返回</button>
                                </div>
                                {activeVariants.map((v, vIdx) => (
                                  <button
                                    key={`${prod.id}_${v.id || vIdx}`}
                                    id={`sales-variant-option-mobile-${idx}-${prod.id}-${vIdx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={activeVariantIdx === vIdx}
                                    ref={(element) => {
                                      const optionId = `sales-variant-option-mobile-${idx}-${prod.id}-${vIdx}`;
                                      if (element) variantOptionRefs.current.set(optionId, element);
                                      else variantOptionRefs.current.delete(optionId);
                                    }}
                                    onMouseEnter={() => setActiveVariantIdx(vIdx)}
                                    onClick={() => chooseSalesVariant(idx, prod, v, row.productName)}
                                    className={`w-full px-2.5 py-1.5 text-left text-xs flex justify-between items-center ${activeVariantIdx === vIdx ? 'bg-brand-50' : 'hover:bg-brand-50'}`}
                                  >
                                    <span><b>{v.specName}</b><span className="block text-[10px] text-slate-400">型号:{v.skuCode || '-'} · 库存:{v.stockQty}{prod.primaryUnit}</span></span>
                                    <span className="font-mono text-brand-600">¥{fmtMoney(v.wholesalePrice || v.retailPrice)}</span>
                                  </button>
                                ))}
                              </div>
                            );
                          }
                          return (
                            <button
                              key={prod.id}
                              id={`sales-product-option-${idx}-${suggestionIdx}`}
                              type="button"
                              role="option"
                              aria-selected={isActiveSuggestion}
                              onClick={() => {
                                setActiveSuggestionIdx(suggestionIdx);
                                setActiveVariantIdx(0);
                                setVariantPicker({ rowIdx: idx, product: prod });
                              }}
                              className={`w-full px-2.5 py-1.5 text-left text-xs flex justify-between items-center ${isActiveSuggestion ? 'bg-brand-50' : ''}`}
                            >
                              <span><b>{prod.name}</b><span className="block text-[10px] text-slate-400">规格名称：{prod.specLabel || '规格'}</span></span>
                              <span className="text-brand-600 shrink-0">选择型号 ›</span>
                            </button>
                          );
                        }
                        return (
                          <button
                            key={prod.id}
                            id={`sales-product-option-${idx}-${suggestionIdx}`}
                            type="button"
                            role="option"
                            aria-selected={isActiveSuggestion}
                            onClick={() => applyProductToRow(idx, prod, row.productName)}
                            className={`w-full px-2.5 py-1.5 text-left text-xs flex justify-between ${isActiveSuggestion ? 'bg-brand-50' : ''}`}
                          >
                            <span>{prod.name} ({prod.spec || prod.primaryUnit})</span>
                            <span className="font-mono text-brand-600">¥{fmtMoney(prod.customerPrice?.lastSalePrice ?? prod.wholesalePrice)}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {/* v2.1.17：紧凑明细卡 — 规格 / 单位 / 数量 / 单价 / 金额（+ 折扣% / 备注），360–430px 不重叠 */}
                  {(() => {
                    const q = Number(row.qty) || 0;
                    const p = Number(row.unitPrice) || 0;
                    const d = settings.enableLineDiscount ? resolveDiscountPercent(row.discountPercent) / 100 : 1;
                    const lineAmt = round2(round2(q) * round2(p) * d);
                    const effectiveUnitPrice = belowPurchaseEffectiveUnitPrice(
                      {
                        unitPrice: p,
                        unitRate: row.unitRate || 1,
                        discountPercent: settings.enableLineDiscount ? resolveDiscountPercent(row.discountPercent) : 100,
                      },
                      resolveDiscountPercent(discountPercent),
                    );
                    const belowPurchase = settings.warnBelowPurchasePrice && canSeePurchasePrice && Boolean(row.productId) && row.purchasePrice != null && row.purchasePrice > 0 && p > 0 && effectiveUnitPrice < row.purchasePrice - 1e-4;
                    const showRemark = visibleColumns.some((c) => c.key === 'remark');
                    const showDiscount = Boolean(settings.enableLineDiscount);
                    const fieldCls = 'w-full min-w-0 h-11 px-2 border border-slate-300 rounded-sm bg-white text-sm';
                    const mobileLocked = !row.productName.trim();
                    return (
                      <div data-mobile-line-fields className={`space-y-1.5${mobileLocked ? ' jh-locked-fields' : ''}`}>
                        <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-1.5">
                          <label className="min-w-0 block">
                            <span className="block text-[11px] leading-4 text-slate-400">规格</span>
                            <input
                              type="text"
                              value={row.spec}
                              aria-label={`第 ${idx + 1} 行规格`}
                              placeholder={isNew ? '输入规格' : '—'}
                              disabled={mobileLocked}
                              onChange={(e) => updateRow(idx, { spec: e.target.value })}
                              className={`${fieldCls} truncate`}
                            />
                          </label>
                          <label className="min-w-0 block">
                            <span className="block text-[11px] leading-4 text-slate-400">单位</span>
                            {row.productId && row.unitOptions.length > 1 ? (
                              <select
                                aria-label={`第 ${idx + 1} 行单位`}
                                data-mobile-unit-select={idx}
                                value={row.unit}
                                disabled={mobileLocked}
                                onChange={(e) => {
                                  const option = row.unitOptions.find((candidate) => candidate.unit === e.target.value);
                                  if (!option) return;
                                  updateRow(idx, {
                                    unit: option.unit,
                                    unitRate: option.rate,
                                    unitPrice: String(row.priceFromCustomer ? round2(Number(row.baseUnitPrice) * option.rate) : getSalesUnitPrice(option, row.baseUnitPrice)),
                                    barcode: option.barcode || '',
                                  });
                                }}
                                className={`${fieldCls.replace('px-2', 'px-1')} text-center`}
                              >
                                {row.unitOptions.map((option) => (
                                  <option key={`${option.unit}:${option.rate}`} value={option.unit}>{option.unit}{option.rate !== 1 ? `(×${option.rate})` : ''}</option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                aria-label={`第 ${idx + 1} 行单位`}
                                value={row.unit}
                                readOnly={Boolean(row.productId)}
                                disabled={mobileLocked}
                                placeholder="单位"
                                onChange={(e) => updateRow(idx, { unit: e.target.value, unitRate: 1 })}
                                className={`${fieldCls} text-center ${row.productId ? 'bg-slate-50 text-slate-600' : ''}`}
                              />
                            )}
                          </label>
                        </div>
                        <div className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)_minmax(0,1.15fr)] gap-1.5">
                          <label className="min-w-0 block">
                            <span className="block text-[11px] leading-4 text-slate-400">数量</span>
                            <input
                              type="number"
                              data-sales-qty={idx}
                              step="any"
                              inputMode="decimal"
                              aria-label={`第 ${idx + 1} 行数量`}
                              value={row.qty}
                              disabled={mobileLocked}
                              onChange={(e) => updateRow(idx, { qty: e.target.value })}
                              className={`${fieldCls} font-mono text-right`}
                            />
                          </label>
                          <label className="min-w-0 block">
                            <span className="block text-[11px] leading-4 text-slate-400">单价</span>
                            <input
                              type="number"
                              step="any"
                              inputMode="decimal"
                              aria-label={`第 ${idx + 1} 行单价`}
                              value={row.unitPrice}
                              disabled={mobileLocked}
                              onChange={(e) => updateRow(idx, { unitPrice: e.target.value })}
                              className={`${fieldCls} font-mono text-right ${belowPurchase ? 'text-red-600 font-bold border-red-300' : ''}`}
                            />
                          </label>
                          <div className="min-w-0">
                            <span className="block text-[11px] leading-4 text-slate-400">金额</span>
                            <div data-mobile-line-amount className="h-11 px-2 flex items-center justify-end font-mono font-semibold text-brand-600 bg-white border border-slate-200 rounded-sm text-sm overflow-hidden whitespace-nowrap">
                              ¥{fmtMoney(lineAmt, settings.priceDecimals)}
                            </div>
                          </div>
                        </div>
                        {belowPurchase && <div className="text-[11px] text-red-500 flex items-center gap-1"><AlertCircle className="w-3 h-3" />低于进货价</div>}
                        {(showDiscount || showRemark) && (
                          <div className={`grid gap-1.5 ${showDiscount && showRemark ? 'grid-cols-[5.5rem_minmax(0,1fr)]' : 'grid-cols-1'}`}>
                            {showDiscount && (
                              <label className="min-w-0 block">
                                <span className="block text-[11px] leading-4 text-slate-400">折扣%</span>
                                <input
                                  type="number"
                                  inputMode="decimal"
                                  aria-label={`第 ${idx + 1} 行折扣`}
                                  value={row.discountPercent}
                                  disabled={mobileLocked}
                                  onChange={(e) => updateRow(idx, { discountPercent: e.target.value })}
                                  className={`${fieldCls} font-mono text-right`}
                                />
                              </label>
                            )}
                            {showRemark && (
                              <label className="min-w-0 block">
                                <span className="block text-[11px] leading-4 text-slate-400">备注</span>
                                <input
                                  type="text"
                                  aria-label={`第 ${idx + 1} 行备注`}
                                  value={row.remark}
                                  disabled={mobileLocked}
                                  onChange={(e) => updateRow(idx, { remark: e.target.value })}
                                  className={fieldCls}
                                />
                              </label>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          <button
            type="button"
            onClick={() => {
              const insertionIndex = addBlankRowBelowFocusedRow(Math.min(mobileVisibleRows - 1, rows.length - 1));
              setMobileVisibleRows((visible) => Math.max(visible, insertionIndex + 1));
            }}
            className="w-full py-2 border border-dashed border-brand-500 text-brand-600 rounded-sm text-xs font-medium"
          >
            + 添加一行商品
          </button>
        </div>

        {/* 底部结算区 */}
        <div className="space-y-3 pt-1 text-xs">
          <div className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-center gap-3 sm:gap-4">
            <label className="flex items-center justify-between sm:justify-start gap-2">
              <span className="w-16 text-slate-600">整单折扣</span>
              <div className="relative">
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={discountPercent}
                  onChange={(e) => setDiscountPercent(e.target.value)}
                  className="w-28 h-11 sm:w-24 sm:h-8 px-2 pr-6 border border-slate-300 rounded-sm font-mono focus:border-brand-500 focus:outline-hidden"
                />
                <span className="absolute right-2 top-2 text-slate-400">%</span>
              </div>
            </label>
            <div className="flex items-center justify-between sm:justify-start gap-2">
              <span className="text-slate-600">折后金额</span>
              <input
                type="text"
                readOnly
                value={fmtMoney(totals.discountedAmount, settings.priceDecimals)}
                className="w-32 h-11 sm:w-28 sm:h-8 px-2 border border-slate-200 rounded-sm bg-slate-50 font-mono text-slate-600"
              />
            </div>
            <label className="flex items-center justify-between sm:justify-start gap-2">
              <span className="text-slate-600">运费</span>
              <input
                type="number"
                step="any"
                placeholder="0.00"
                value={freightAmount}
                onChange={(e) => setFreightAmount(e.target.value)}
                className="w-32 h-11 sm:w-28 sm:h-8 px-2 border border-slate-300 rounded-sm font-mono focus:border-brand-500 focus:outline-hidden"
              />
            </label>
          </div>

          <div className="flex items-center gap-3">
            <span className="w-16 text-slate-700 font-semibold">本单应收</span>
            <span className="text-xl font-bold text-brand-500 font-mono">
              {fmtMoney(totals.receivable, settings.priceDecimals)}
            </span>
            {settings.roundingRule !== 'NONE' && (
              <span className="text-[11px] text-slate-400">(已应用抹零规则)</span>
            )}
          </div>

          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 sm:gap-3">
            <span className="col-span-2 sm:col-span-auto w-16 text-slate-700 font-semibold">{isQuoteOrder ? '报价结算' : '本次实收'}</span>
            <input
              type="number"
              step="any"
              readOnly={isWalkInFullPay || isQuoteOrder}
              placeholder={isQuoteOrder ? '报价单不收款' : isWalkInFullPay ? '零售客户货款全收' : '留空即 0 (全额赊销挂账)'}
              value={isQuoteOrder ? '0' : isWalkInFullPay ? totals.receivable.toFixed(2) : receivedInput}
              onChange={(e) => !isWalkInFullPay && !isQuoteOrder && setReceivedInputManually(e.target.value)}
              className={`col-span-2 sm:col-span-auto w-full sm:w-44 h-11 sm:h-8 px-2 border rounded-sm font-mono focus:outline-hidden ${
                isQuoteOrder
                  ? 'border-slate-200 bg-slate-50 text-slate-500 cursor-not-allowed'
                  : isWalkInFullPay
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-700 font-semibold cursor-not-allowed'
                  : 'border-slate-300 focus:border-brand-500'
              }`}
            />
            {!isQuoteOrder && (
              <select
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                className="col-span-2 sm:col-span-auto h-11 sm:h-8 px-2 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}
            {isQuoteOrder ? (
              <span className="text-xs text-slate-500">报价单不产生收款、欠款或资金流水</span>
            ) : isWalkInFullPay ? (
              <span className="text-xs text-emerald-600 font-medium">
                零售客户默认货款全收（不可欠账）
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setReceivedInputManually(totals.receivable.toFixed(2))}
                className="text-brand-600 hover:underline text-xs"
              >
                填入全额
              </button>
            )}
          </div>

          {/* 配送信息折叠项 */}
          <div>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700">
              <input
                type="checkbox"
                checked={showDelivery}
                onChange={(e) => setShowDelivery(e.target.checked)}
                className="accent-brand-500"
              />
              <span>配送信息</span>
            </label>
            {showDelivery && (
              <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-2 p-3 bg-slate-50 rounded-sm border border-slate-200 max-w-3xl">
                <input placeholder="物流/快递公司" value={deliveryCompany} onChange={(e) => setDeliveryCompany(e.target.value)} className="h-8 px-2 border border-slate-300 rounded-sm bg-white" />
                <input placeholder="快递/物流单号" value={trackingNo} onChange={(e) => setTrackingNo(e.target.value)} className="h-8 px-2 border border-slate-300 rounded-sm bg-white" />
                <input placeholder="收货人" value={receiverName} onChange={(e) => setReceiverName(e.target.value)} className="h-8 px-2 border border-slate-300 rounded-sm bg-white" />
                <input placeholder="收货人电话" value={receiverPhone} onChange={(e) => setReceiverPhone(e.target.value)} className="h-8 px-2 border border-slate-300 rounded-sm bg-white" />
                <input placeholder="收货地址" value={deliveryAddress} onChange={(e) => setDeliveryAddress(e.target.value)} className="md:col-span-2 h-8 px-2 border border-slate-300 rounded-sm bg-white" />
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-start gap-2 max-w-3xl">
            <span className="sm:w-16 sm:pt-1.5 text-slate-600">备注</span>
            <textarea
              rows={2}
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
              placeholder="请输入单据备注（如账期约定、装车要求等）"
              className="flex-1 p-2 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
            />
          </div>

          <div className="flex items-start gap-2">
            <span className="w-16 pt-1.5 text-slate-600">附件</span>
            <AttachmentUploader urls={attachments} onChange={setAttachments} label="上传附件" maxCount={5} />
          </div>
        </div>
      </div>

      {/* 底部吸底操作条（v2.1.16：手机上为单行紧凑吸底条，按钮用短文字） */}
      <div data-mobile-actionbar className="erp-mobile-actionbar px-3 sm:px-4 py-2 sm:py-2.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:pb-[max(0.625rem,env(safe-area-inset-bottom))] border-t border-slate-200 bg-white flex flex-row flex-nowrap sm:flex-wrap items-center justify-between gap-1.5 sm:gap-2">
        <label className="min-h-11 inline-flex shrink-0 items-center gap-1 sm:gap-1.5 text-[11px] sm:text-xs text-slate-600 cursor-pointer">
          <input
            type="checkbox"
            checked={continueAfterSave}
            onChange={(e) => setContinueAfterSave(e.target.checked)}
            className="accent-brand-500"
          />
          <span className="sm:hidden">连续开单</span>
          <span className="hidden sm:inline">保存后继续开单</span>
        </label>

        <div className="grid min-w-0 flex-1 grid-cols-[1fr_1fr_1.35fr_1.35fr] gap-1.5 sm:flex sm:flex-none sm:w-auto sm:flex-wrap sm:items-center sm:gap-2">
          <button type="button" onClick={resetForm} className="min-h-11 min-w-0 px-1 sm:px-3.5 py-1.5 rounded-sm border border-slate-300 text-slate-600 hover:bg-slate-50 text-xs whitespace-nowrap">
            清空
          </button>
          <button type="button" disabled={saving} onClick={() => handleSave('DRAFT', false)} className="min-h-11 min-w-0 px-1 sm:px-3.5 py-1.5 rounded-sm border border-slate-300 text-slate-700 hover:border-brand-500 text-xs whitespace-nowrap">
            挂单
          </button>
          {canPrintSalesOrder && <button type="button" disabled={saving} onClick={() => handleSave('COMPLETED', true)} title="保存并打印(Alt+D)" className="min-h-11 min-w-0 px-1 sm:px-3 py-1.5 rounded-sm border border-brand-500 text-brand-600 hover:bg-brand-50 text-xs font-medium whitespace-nowrap">
            <span className="sm:hidden">存并打印</span>
            <span className="hidden sm:inline">保存并打印(Alt+D)</span>
          </button>}
          <button type="button" disabled={saving} onClick={() => handleSave('COMPLETED', false)} title="保存(Alt+S)" className="min-h-11 min-w-0 px-1 sm:px-5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium shadow-xs disabled:opacity-60 whitespace-nowrap">
            {saving ? '保存中...' : <><span className="sm:hidden">保存</span><span className="hidden sm:inline">保存(Alt+S)</span></>}
          </button>
        </div>
      </div>

      {/* 自定义开单表格列显示与顺序弹窗 */}
      {showColModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">自定义开单列显示与顺序</span>
              <button type="button" onClick={() => setShowColModal(false)}><X className="w-4 h-4" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div className="text-[11px] text-slate-500">
                勾选要显示的列，点击右侧上下箭头可调整列的前后顺序（自动保存在本机，开单/改单即时生效）。
              </div>
              <div className="divide-y border rounded-sm max-h-80 overflow-auto">
                {columns.map((col, idx) => (
                  <div key={col.key} className="px-3 py-2 flex items-center justify-between hover:bg-slate-50">
                    <label className="inline-flex items-center gap-2 cursor-pointer flex-1">
                      <input
                        type="checkbox"
                        disabled={Boolean(col.locked)}
                        checked={col.locked ? true : col.visible}
                        onChange={(e) => {
                          const next = columns.map((c) =>
                            c.key === col.key ? { ...c, visible: e.target.checked } : c
                          );
                          saveColumns(next);
                        }}
                        className="accent-brand-500"
                      />
                      <span className={col.locked ? 'font-semibold text-slate-800' : 'text-slate-700'}>
                        {col.label}
                        {col.locked && <span className="ml-1 text-[10px] text-slate-400">(必显)</span>}
                        {col.key === 'discountPercent' && !settings.enableLineDiscount && (
                          <span className="ml-1 text-[10px] text-amber-600">(需先在单据设置开启单行折扣)</span>
                        )}
                      </span>
                    </label>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveColumn(idx, -1)}
                        className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30"
                        title="上移（靠前显示）"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === columns.length - 1}
                        onClick={() => moveColumn(idx, 1)}
                        className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30"
                        title="下移（靠后显示）"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => saveColumns(buildDefaultSalesGridColumns(settings))}
                  className="text-slate-500 hover:text-brand-600 flex items-center gap-1"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> 恢复默认顺序
                </button>
                <button
                  type="button"
                  onClick={() => setShowColModal(false)}
                  className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium"
                >
                  完 成
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 快速新建客户弹窗 */}
      {showNewCustomer && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form onSubmit={handleQuickCreateCustomer} className="bg-white rounded-lg shadow-xl w-full max-w-sm p-4 space-y-3">
            <h3 className="font-semibold text-sm">快速新建客户</h3>
            {quickCustomerError && <div role="alert" className="px-3 py-2 rounded-sm border border-red-200 bg-red-50 text-red-700 text-xs">{quickCustomerError}</div>}
            <input required autoFocus placeholder="客户名称*" value={newCustName} onChange={(e) => setNewCustName(e.target.value)} className="w-full h-9 px-3 border border-slate-300 rounded-sm text-xs" />
            <input placeholder="联系电话" value={newCustPhone} onChange={(e) => setNewCustPhone(e.target.value)} className="w-full h-9 px-3 border border-slate-300 rounded-sm text-xs" />
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => { setShowNewCustomer(false); setNewCustName(''); setNewCustPhone(''); setQuickCustomerError(''); }} className="px-3 py-1.5 border rounded-sm text-xs">取消</button>
              <button type="submit" disabled={quickCustomerSubmitting} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm text-xs disabled:opacity-50">{quickCustomerSubmitting ? '保存中...' : '保存并选用'}</button>
            </div>
          </form>
        </div>
      )}

      {/* 挂单取单弹窗 */}
      {showDraftsModal && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl overflow-hidden">
            <div className="px-4 py-3 bg-slate-800 text-white flex justify-between text-xs font-semibold">
              <span>暂存挂单列表</span>
              <button type="button" onClick={() => setShowDraftsModal(false)}>关闭</button>
            </div>
            <div className="max-h-80 overflow-auto divide-y">
              {drafts.length === 0 ? (
                <div className="p-8 text-center text-slate-400 text-xs">暂无挂单草稿</div>
              ) : (
                drafts.map((dr) => (
                  <div key={dr.id} className="px-4 py-2.5 flex items-center justify-between text-xs hover:bg-slate-50">
                    <div>
                      <div className="font-medium text-brand-600">{dr.orderNo} · {dr.customerName}</div>
                      <div className="text-[11px] text-slate-400">
                        {formatBusinessDate(dr.orderDate)} · 共 {dr.items.length} 行商品 · ¥{fmtMoney(dr.receivableAmount)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        // v2.2.08：挂单客户可能不在首屏客户列表里，先补录再切换，避免下拉框只显示空白/找不到当前客户
                        // v2.2.09：占位对象不再把 debtBalance / creditLimit 写成 0（那是假数字，员工会以为这个客户不欠款、
                        // 打印也印 0），改为留空并异步拉真实客户详情回填。
                        if (dr.customerId && !customers.some((c) => c.id === dr.customerId)) {
                          setCustomers((prev) => prev.some((c) => c.id === dr.customerId) ? prev : [...prev, {
                            id: dr.customerId,
                            name: dr.customerName || '挂单客户',
                            pinyin: '',
                            phone: null,
                            contact: null,
                            address: null,
                            // `CustomerItem` 把这两个字段声明为必填 number；占位对象确实没有真实值，
                            // 所以这里显式给 undefined（界面的 `!== undefined` 守卫与打印的「未知印 —」都依赖它）。
                            creditLimit: undefined as unknown as number,
                            debtBalance: undefined as unknown as number,
                            isDefaultWalkIn: false,
                            isDefaultWholesale: false,
                            paymentTerms: null,
                            remark: null,
                          }]);
                          if (canViewCustomers) backfillCustomerDetail(dr.customerId);
                        }
                        if (!dr.salespersonId) setSalespersonId(user.id || '');
                        setLoadedDraftOrder(dr);
                        setBaseUpdatedAt(dr.updatedAt || '');
                        applyOrderToForm(dr);
                        setShowDelivery(Boolean(dr.deliveryCompany || dr.trackingNo || dr.deliveryAddress || dr.receiverName || dr.receiverPhone));
                        setShowDraftsModal(false);
                      }}
                      className="px-3 py-1 bg-brand-500 text-white rounded-sm text-xs"
                    >
                      载入开单
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      <ConflictResolutionModal
        open={Boolean(conflictState?.open)}
        latestUpdatedAt={conflictState?.latestUpdatedAt || ''}
        message={conflictState?.message || ''}
        saving={saving}
        onLoadLatest={() => {
          if (conflictState?.latestOrder) {
            applyOrderToForm(conflictState.latestOrder);
            if (conflictState.latestUpdatedAt) setBaseUpdatedAt(conflictState.latestUpdatedAt);
            setComparePhase('viewing_latest');
          }
          setConflictState((prev) => (prev ? { ...prev, open: false } : null));
        }}
        onForceOverwrite={() => {
          const m = conflictState?.pendingMode || 'COMPLETED';
          const p = conflictState?.pendingPrint || false;
          setConflictState((prev) => (prev ? { ...prev, open: false } : null));
          handleSave(m, p, true);
        }}
        onCancel={() => setConflictState((prev) => (prev ? { ...prev, open: false } : null))}
      />

      {printOrder && (
        <PrintOrderModal
          key={printOrder.id}
          order={printOrder}
          settings={settings}
          customerDebt={printCustomerDebt ?? selectedCustomer?.debtBalance}
          onClose={() => {
            setPrintOrder(null);
            setPrintCustomerDebt(undefined);
            if (!continueAfterSave && printOrder) onSaved?.(printOrder);
          }}
        />
      )}
    </div>
  );
}
