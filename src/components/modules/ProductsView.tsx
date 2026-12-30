'use client';
import { CspStyled } from '@/lib/csp-nonce';


import { appAlert, appConfirm } from '@/lib/app-dialog';
import { downloadExcelWithAlert } from '@/lib/excel-download';
import { submitAsyncImport } from '@/lib/async-import-client';
import { fetchJson } from '@/lib/client-fetch';
import { executeBatchStockAlert } from '@/lib/batch-stock-alert';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search, Eye, Edit2, Trash2, Download, Upload, X, Settings, ChevronDown, ChevronUp, SlidersHorizontal } from 'lucide-react';
import {
  ColumnConfigModal,
  TableColumnPref,
  loadTableColumns,
  saveTableColumns,
  startAdjacentColumnResize,
} from '@/components/ColumnConfigModal';
import {
  CurrentUser,
  ProductItem,
  Role,
  SystemSettings,
  fmtMoney,
} from '@/lib/types';
import { PaginationBar } from '@/components/PaginationBar';
import { MobileScanButton } from '@/components/MobileScanButton';
import { ProductThumb } from '@/components/ProductThumb';
import { SortableColumnHeader } from '@/components/SortableColumnHeader';
import { SortDirection } from '@/lib/list-sorting';
import { buildProductSearchParams, createEmptyProductSearchFilters, ProductSearchFilters } from '@/lib/product-search';
import { AdvancedSearchInput } from '@/components/AdvancedSearchInput';
import { isPageFullySelected, togglePageSelection, toggleRowSelection } from '@/lib/list-selection';
import { hasUserPermission } from '@/lib/ui-permissions';

interface ProductsViewProps {
  currentUser: CurrentUser;
  settings: SystemSettings;
  onSettingsUpdated?: (next: SystemSettings) => void;
  /** v1.39：新增 / 查看 / 编辑均在工作区新标签页中打开 */
  onCreateProduct: () => void;
  onViewProduct: (product: ProductItem) => void;
  onEditProduct: (product: ProductItem) => void;
  /** 商品保存后由工作区递增，列表自动刷新 */
  refreshKey?: number;
}


const PRODUCTS_COL_STORAGE_KEY = 'jh_erp_products_cols_v1';
const PRODUCT_SORT_KEYS: Record<string, string> = { name: 'name', spec: 'spec', barcode: 'barcode', skuCode: 'skuCode', brand: 'brand', category: 'category', stockQty: 'stockQty', purchasePrice: 'purchasePrice', wholesalePrice: 'wholesalePrice', retailPrice: 'retailPrice', customPrice: 'customPrice', supplierName: 'supplierName', weight: 'weight', origin: 'origin', taxCode: 'taxCode' };



function buildDefaultProductColumns(role: Role, canSeePurchasePrice = role === 'ADMIN'): TableColumnPref[] {
  const cols: TableColumnPref[] = [
    { key: 'name', label: '商品名称', visible: true, widthPx: 230, minWidthPx: 140, align: 'left', locked: true },
    { key: 'spec', label: '规格', visible: true, widthPx: 110, minWidthPx: 70, align: 'left' },
    { key: 'barcode', label: '条形码', visible: true, widthPx: 130, minWidthPx: 90, align: 'left' },
    { key: 'brand', label: '品牌', visible: true, widthPx: 100, minWidthPx: 70, align: 'left' },
    { key: 'category', label: '商品类别', visible: true, widthPx: 100, minWidthPx: 70, align: 'left' },
    { key: 'stockQty', label: '当前库存', visible: true, widthPx: 100, minWidthPx: 80, align: 'right' },
  ];
  /**
   * v2.1.91：进货价的列、筛选与明细展示统一按 `sensitive.purchasePrice` 判定（管理员天然拥有），
   * 与 `GET /api/products` 的过滤/排序口径一致；不再硬编码为只有管理员能看到。
   */
  if (canSeePurchasePrice) {
    cols.push({ key: 'purchasePrice', label: '进货价', visible: true, widthPx: 95, minWidthPx: 75, align: 'right' });
  }
  cols.push(
    { key: 'wholesalePrice', label: '批发价', visible: true, widthPx: 95, minWidthPx: 75, align: 'right' },
    { key: 'retailPrice', label: '零售价', visible: true, widthPx: 95, minWidthPx: 75, align: 'right' },
    { key: 'supplierName', label: '供应商', visible: false, widthPx: 120, minWidthPx: 80, align: 'left' },
    { key: 'customPrice', label: '自定义价', visible: false, widthPx: 95, minWidthPx: 75, align: 'right' },
    { key: 'weight', label: '重量', visible: false, widthPx: 85, minWidthPx: 65, align: 'left' },
    { key: 'origin', label: '产地', visible: false, widthPx: 95, minWidthPx: 70, align: 'left' },
    { key: 'taxCode', label: '税收分类编码', visible: true, widthPx: 155, minWidthPx: 95, align: 'left' },
    { key: 'remark', label: '备注', visible: false, widthPx: 150, minWidthPx: 85, align: 'left' }
  );
  return cols;
}

export function ProductsView({ currentUser, onCreateProduct, onViewProduct, onEditProduct, refreshKey = 0 }: ProductsViewProps) {
  const role = currentUser.role;
  const canExportProducts = hasUserPermission(currentUser, 'products.export');
  const canCreateProduct = hasUserPermission(currentUser, 'products.create');
  const canImportProducts = hasUserPermission(currentUser, 'products.import');
  const canEditProduct = hasUserPermission(currentUser, 'products.edit');
  const canDeleteProduct = hasUserPermission(currentUser, 'products.delete');
  // 与后端 `GET /api/products` 同一判定：管理员天然可见，其余看 `sensitive.purchasePrice`
  const canSeePurchasePrice = currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.purchasePrice'] === true;
  const [items, setItems] = useState<ProductItem[]>([]);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [searchDraft, setSearchDraft] = useState<ProductSearchFilters>(() => createEmptyProductSearchFilters());
  const [appliedSearch, setAppliedSearch] = useState<ProductSearchFilters>(() => createEmptyProductSearchFilters());
  const [showAdvancedSearch, setShowAdvancedSearch] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<{ key: string; direction: SortDirection }>({ key: '', direction: 'asc' });
  const currentPageIds = items.map((item) => item.id);
  const allChecked = isPageFullySelected(currentPageIds, checkedIds);

  // 自定义商品列表列显示、顺序与列宽
  const defaultProductCols = useMemo(() => buildDefaultProductColumns(role, canSeePurchasePrice), [role, canSeePurchasePrice]);
  const [columns, setColumns] = useState<TableColumnPref[]>(() => buildDefaultProductColumns(role, canSeePurchasePrice));
  const [showColModal, setShowColModal] = useState(false);

  useEffect(() => {
    setColumns(loadTableColumns(PRODUCTS_COL_STORAGE_KEY, defaultProductCols));
  }, [defaultProductCols]);

  const updateColumns = useCallback((next: TableColumnPref[], commit = true) => {
    setColumns(next);
    if (commit) saveTableColumns(PRODUCTS_COL_STORAGE_KEY, next);
  }, []);

  const visibleColumns = useMemo(
    () => columns.filter((c) => (c.locked || c.visible) && (canSeePurchasePrice || c.key !== 'purchasePrice')),
    [columns, canSeePurchasePrice]
  );

  // Excel 导入弹窗
  const [showImport, setShowImport] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importMode, setImportMode] = useState<'skip' | 'update'>('skip');
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  /** v2.1.94：导入的同步防重入闩（`importing` 是异步 state，拦不住同一个 tick 里的第二次提交） */
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
  }, []);
  const importBusyRef = useRef(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  // v2.1.96：删除商品的同步闩（见 handleDeleteProduct）
  const deletingRef = useRef(false);
  const stockAlertBusyRef = useRef(false);
  const [stockAlertBusy, setStockAlertBusy] = useState<'enable' | 'disable' | null>(null);
  /** v2.1.95：商品列表的请求序号 + AbortController（只让最新一次请求写回列表与加载态） */
  const productListSeq = useRef(0);
  const productListAbortRef = useRef<AbortController | null>(null);
  /** v2.2.01：商品列表的在途请求补卸载 cleanup（之前一个 cleanup 都没有）。
   *  切模块/登出后迟到的响应还会写回已卸载组件的 items/total/loading；先递增序号再 abort 并置空句柄。 */
  useEffect(() => () => {
    productListSeq.current += 1;
    productListAbortRef.current?.abort();
    productListAbortRef.current = null;
  }, []);
  const [importResult, setImportResult] = useState<{ created: number; createdMultiProducts?: number; createdVariants?: number; updated: number; skipped: number; warnings: string[] } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  function updateSearchDraft<K extends keyof ProductSearchFilters>(key: K, value: ProductSearchFilters[K]) {
    setSearchDraft((previous) => ({ ...previous, [key]: value }));
  }

  function handleSort(key: string) {
    setSort((previous) => ({ key, direction: previous.key === key && previous.direction === 'asc' ? 'desc' : 'asc' }));
    setPage(1);
  }

  function submitProductSearch() {
    const filtersChanged = buildProductSearchParams(searchDraft).toString() !== buildProductSearchParams(appliedSearch).toString();
    if (filtersChanged) setCheckedIds([]);
    setPage(1);
    setAppliedSearch({ ...searchDraft });
  }

  function clearQuickSearch() {
    const nextDraft = { ...searchDraft, q: '' };
    const filtersChanged = buildProductSearchParams(nextDraft).toString() !== buildProductSearchParams(appliedSearch).toString();
    if (filtersChanged) setCheckedIds([]);
    setSearchDraft(nextDraft);
    setPage(1);
    setAppliedSearch(nextDraft);
  }

  function applyScannedProductCode(code: string) {
    setSearchDraft((previous) => ({ ...previous, q: code }));
    setAppliedSearch((previous) => ({ ...previous, q: code }));
    setCheckedIds([]);
    setPage(1);
  }

  function clearProductSearchDraft() {
    // v2.1.91：「清空」旧代码只清草稿，列表仍按旧条件显示、勾选也留着，看起来像没清掉。
    // 现在同步重置已应用条件、回到第 1 页、丢弃勾选，并立即重查全量列表。
    const empty = createEmptyProductSearchFilters();
    setSearchDraft(empty);
    setAppliedSearch({ ...empty });
    setCheckedIds([]);
    setPage(1);
  }

  const loadProducts = useCallback(async () => {
    // v2.1.95：改页/改筛选/改排序时，先发的慢响应后回来会把新条件的列表与总数覆盖成旧条件的
    const seq = ++productListSeq.current;
    productListAbortRef.current?.abort();
    const controller = new AbortController();
    productListAbortRef.current = controller;
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      buildProductSearchParams(appliedSearch).forEach((value, key) => params.set(key, value));
      if (sort.key) { params.set('sortBy', sort.key); params.set('sortDir', sort.direction); }
      const res = await fetchJson<{ items?: ProductItem[]; total?: number; totalPages?: number }>(`/api/products?${params}`, { signal: controller.signal }, '加载商品列表失败');
      if (seq !== productListSeq.current) return;
      if (!res.ok) {
        appAlert(res.error);
        return;
      }
      const data = res.data;
      setItems(data.items || []);
      setTotal(data.total || 0);
      setTotalPages(data.totalPages || 1);
    } finally {
      if (seq === productListSeq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, appliedSearch, sort, refreshKey]);

  useEffect(() => {
    loadProducts();
  }, [loadProducts]);

  async function handleImportExcel(e: React.FormEvent) {
    e.preventDefault();
    if (!importFile) return;
    // v2.1.94：`importing` 是 state，setState 要等到下一次渲染才生效，回车键连发/双击能在同一个 tick
    // 里再进来一次，同一个文件被导入两遍（商品重复建档）。用 ref 做同步闩。
    if (importBusyRef.current) return;
    importBusyRef.current = true;
    setImporting(true);
    setImportResult(null);
    setImportProgress('正在上传文件并创建导入任务…');
    try {
      const fd = new FormData();
      fd.append('file', importFile);
      fd.append('mode', importMode);
      const result = await submitAsyncImport('/api/products/import', fd, {
        onProgress: (message) => setImportProgress(message),
      });
      const d = result.body as NonNullable<typeof importResult> & { error?: string };
      if (result.status < 200 || result.status >= 300) {
        appAlert(d.error || `导入失败（HTTP ${result.status}）`);
        return;
      }
      setImportResult(d);
      setImportFile(null);
      if (importInputRef.current) importInputRef.current.value = '';
      await loadProducts();
    } catch {
      appAlert('导入失败，请检查服务器连接');
    } finally {
      importBusyRef.current = false;
      setImporting(false);
      setImportProgress('');
    }
  }

  async function handleDeleteProduct(p: ProductItem) {
    // v2.1.96：`deletingId` 是 state，同一 tick 连点两次都能过——改判同步 ref，且锁在 appConfirm 之前拿。
    if (deletingRef.current) return;
    deletingRef.current = true;
    try {
      if (!(await appConfirm(`确定要删除商品「${p.name}」吗？删除后历史销售单仍会保留记录，不会影响旧账目。`))) return;
      setDeletingId(p.id);
      const res = await fetch(`/api/products/${p.id}`, { method: 'DELETE' });
      if (res.ok) {
        // v2.2.38：删掉当前页最后一件商品时回退一页，不再停在空页上
        if (items.length <= 1 && page > 1) setPage(page - 1);
        else loadProducts();
      } else {
        const d = await res.json().catch(() => ({}));
        appAlert(d.error || '删除商品失败');
      }
    } catch {
      appAlert('删除商品失败，请检查服务器连接');
    } finally {
      deletingRef.current = false;
      setDeletingId(null);
    }
  }

  async function handleBatchStockAlert(enabled: boolean) {
    if (!canEditProduct || checkedIds.length === 0 || stockAlertBusyRef.current) return;
    const actionLabel = enabled ? '开启' : '关闭';
    if (!(await appConfirm(`确定为已勾选的 ${checkedIds.length} 个商品批量${actionLabel}库存预警吗？`))) return;
    stockAlertBusyRef.current = true;
    setStockAlertBusy(enabled ? 'enable' : 'disable');
    try {
      const result = await executeBatchStockAlert(checkedIds, enabled);
      if (result.completedChunks > 0) await loadProducts();
      if (!result.ok) {
        const partialHint = result.completedChunks > 0
          ? `（已完成前 ${result.completedChunks} 批共 ${result.activeCount} 个商品，本次变更 ${result.updatedCount} 个）`
          : '';
        await appAlert(`${result.error || `批量${actionLabel}库存预警失败`}${partialHint}`);
        return;
      }
      await appAlert(`已为所选 ${result.activeCount} 个在售商品${actionLabel}库存预警（本次变更 ${result.updatedCount} 个）。`);
    } catch {
      await appAlert(`网络异常，批量${actionLabel}库存预警失败`);
    } finally {
      stockAlertBusyRef.current = false;
      setStockAlertBusy(null);
    }
  }

  return (
    <div className="flex flex-col h-full bg-white">
      <div className="p-3 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {canCreateProduct && <button
            type="button"
            onClick={onCreateProduct}
            className="flex items-center justify-center gap-1 min-h-11 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium sm:min-h-0"
          >
            <Plus className="w-3.5 h-3.5" /> 新增商品
          </button>}
          {canImportProducts && <button
            type="button"
            onClick={() => {
              setImportResult(null);
              setImportFile(null);
              setShowImport(true);
            }}
            className="flex items-center justify-center gap-1 min-h-11 px-3 py-1.5 rounded-sm border border-brand-500 text-brand-600 hover:bg-brand-50 text-xs font-medium sm:min-h-0"
          >
            <Upload className="w-3.5 h-3.5" /> 导入商品 (.xlsx)
          </button>}
          {canExportProducts && <button
            type="button"
            onClick={() => void downloadExcelWithAlert(
              `/api/export/excel?type=products&${buildProductSearchParams(appliedSearch).toString()}${checkedIds.length > 0 ? `&ids=${encodeURIComponent(checkedIds.join(','))}` : ''}`,
              '商品列表.xlsx',
            )}
            className="flex items-center justify-center gap-1 min-h-11 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-xs text-slate-600 sm:min-h-0"
          >
            <Download className="w-3.5 h-3.5" /> 导出 Excel (.xlsx){checkedIds.length > 0 ? `（已勾选 ${checkedIds.length} 个）` : ''}
          </button>}
          <button
            type="button"
            onClick={() => setShowColModal(true)}
            title="自定义商品列表显示列与顺序"
            className="flex items-center justify-center gap-1 min-h-11 px-3 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 text-xs text-slate-600 hover:text-brand-600 sm:min-h-0"
          >
            <Settings className="w-3.5 h-3.5" /> 自定义列/顺序
          </button>
          {checkedIds.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-2 px-2 py-1 rounded-sm bg-brand-50 text-brand-700">
              已勾选 {checkedIds.length} 个商品
              {canEditProduct && (
                <>
                  <button
                    type="button"
                    disabled={stockAlertBusy !== null}
                    onClick={() => void handleBatchStockAlert(true)}
                    className="px-1.5 py-0.5 rounded-sm bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] disabled:opacity-50"
                  >
                    {stockAlertBusy === 'enable' ? '开启中…' : '批量开启预警'}
                  </button>
                  <button
                    type="button"
                    disabled={stockAlertBusy !== null}
                    onClick={() => void handleBatchStockAlert(false)}
                    className="px-1.5 py-0.5 rounded-sm border border-rose-300 bg-white hover:bg-rose-50 text-rose-600 text-[11px] disabled:opacity-50"
                  >
                    {stockAlertBusy === 'disable' ? '关闭中…' : '批量关闭预警'}
                  </button>
                </>
              )}
              <button type="button" onClick={() => setCheckedIds([])} className="underline">取消选择</button>
            </span>
          )}
        </div>

        <div className="flex items-center min-w-0 w-full sm:w-auto">
          <div className="relative flex-1 min-w-0 sm:flex-none">
            <input
              type="text"
              value={searchDraft.q}
              onChange={(e) => updateSearchDraft('q', e.target.value)}
              onKeyDown={onEnterKeyDown(submitProductSearch)}
              placeholder="名称 / 简拼 / 型号 / 条码 / 规格 / 税收编码"
              className="w-full sm:w-60 h-11 sm:h-8 pl-2.5 pr-7 border border-slate-300 rounded-l text-xs focus:border-brand-500 focus:outline-hidden"
            />
            <SearchClearButton visible={Boolean(searchDraft.q)} onClear={clearQuickSearch} />
          </div>
          <button
            type="button"
            onClick={submitProductSearch}
            title="查询商品"
            aria-label="查询商品"
            className="h-11 sm:h-8 px-4 sm:px-3 bg-brand-500 text-white shrink-0"
          >
            <Search className="w-3.5 h-3.5" />
          </button>
          <MobileScanButton
            onScan={applyScannedProductCode}
            prompt="扫描商品条码或二维码以查询商品"
            className="h-11 sm:h-8 px-3 border border-slate-300 border-l-0 text-slate-700 bg-white shrink-0"
          />
          <button
            type="button"
            onClick={() => setShowAdvancedSearch((shown) => !shown)}
            aria-expanded={showAdvancedSearch}
            className="min-h-11 sm:h-8 ml-1 sm:ml-2 px-2 text-xs text-slate-600 hover:text-brand-600 flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" /> 高级查询
            {showAdvancedSearch ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {showAdvancedSearch && (
        <div className="px-3 py-3 border-b border-slate-200 bg-slate-50 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5 text-xs min-w-0">
            {([
              ['name', '商品名称'], ['skuCode', '型号'], ['barcode', '条形码'], ['spec', '规格'],
              ['category', '商品类别'], ['supplierName', '供应商'], ['brand', '品牌'], ['weight', '重量'],
              ['origin', '产地'], ['taxCode', '税收分类编码'], ['unit', '主单位'],
            ] as Array<[keyof ProductSearchFilters, string]>).map(([key, label]) => (
              <label key={key} className="flex items-center gap-2 min-w-0">
                <span className="w-24 text-right text-slate-600 shrink-0">{label}</span>
                <AdvancedSearchInput
                  value={searchDraft[key] as string}
                  onChange={(e) => updateSearchDraft(key, e.target.value as ProductSearchFilters[typeof key])}
                  onClear={() => updateSearchDraft(key, createEmptyProductSearchFilters()[key])}
                  clearLabel={`清除${label}`}
                  onKeyDown={onEnterKeyDown(submitProductSearch)}
                  placeholder={`请输入${label}`}
                />
              </label>
            ))}
            {([
              ['stockMin', '库存下限'], ['stockMax', '库存上限'],
              ['retailMin', '零售价下限'], ['retailMax', '零售价上限'],
              ['wholesaleMin', '批发价下限'], ['wholesaleMax', '批发价上限'],
              ...(canSeePurchasePrice ? [['purchaseMin', '进货价下限'], ['purchaseMax', '进货价上限']] : []),
            ] as Array<[keyof ProductSearchFilters, string]>).map(([key, label]) => (
              <label key={key} className="flex items-center gap-2 min-w-0">
                <span className="w-24 text-right text-slate-600 shrink-0">{label}</span>
                <AdvancedSearchInput
                  type="number"
                  step="any"
                  value={searchDraft[key] as string}
                  onChange={(e) => updateSearchDraft(key, e.target.value as ProductSearchFilters[typeof key])}
                  onClear={() => updateSearchDraft(key, createEmptyProductSearchFilters()[key])}
                  clearLabel={`清除${label}`}
                  onKeyDown={onEnterKeyDown(submitProductSearch)}
                  placeholder="不限"
                  inputClassName="h-8 font-mono"
                />
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-700">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={searchDraft.inStockOnly} onChange={(e) => updateSearchDraft('inStockOnly', e.target.checked)} className="accent-brand-500" />
              仅看有库存
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={searchDraft.lowStockOnly} onChange={(e) => updateSearchDraft('lowStockOnly', e.target.checked)} className="accent-brand-500" />
              仅看低库存
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={searchDraft.includeInactive} onChange={(e) => updateSearchDraft('includeInactive', e.target.checked)} className="accent-brand-500" />
              包含停用商品
            </label>
            <label className="inline-flex items-center gap-2">
              规格类型
              <select value={searchDraft.specKind} onChange={(e) => updateSearchDraft('specKind', e.target.value as ProductSearchFilters['specKind'])} className="h-8 px-2 border border-slate-300 rounded-sm bg-white">
                <option value="">全部</option>
                <option value="single">单规格</option>
                <option value="multi">多规格</option>
              </select>
            </label>
            <div className="ml-auto flex items-center gap-2">
              <button type="button" onClick={clearProductSearchDraft} className="h-11 sm:h-8 px-3 border border-slate-300 rounded-sm bg-white hover:bg-slate-100 text-slate-600">清空</button>
              <button type="button" onClick={submitProductSearch} className="h-11 sm:h-8 px-4 rounded-sm bg-brand-500 hover:bg-brand-600 text-white flex items-center gap-1.5">
                <Search className="w-3.5 h-3.5" /> 查询
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="hidden sm:block flex-1 overflow-auto min-w-0">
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
                    aria-label="全选当前页商品"
                    title="全选/取消当前页商品"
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
                const sortKey = PRODUCT_SORT_KEYS[col.key];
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
              <th className="py-2 px-2 w-[166px] text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={visibleColumns.length + 2} className="py-10 text-center text-slate-400">
                  正在加载商品...
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={visibleColumns.length + 2} className="py-10 text-center text-slate-400">
                  暂无商品数据
                </td>
              </tr>
            ) : (
              items.map((p, rowIdx) => (
                <tr key={p.id} className={checkedIds.includes(p.id) ? 'bg-brand-50/80' : 'hover:bg-brand-50/40'}>
                  <td className="py-2 px-1 text-center text-slate-400 font-mono">
                    <div className="inline-flex items-center justify-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={checkedIds.includes(p.id)}
                        onChange={() => setCheckedIds((previous) => toggleRowSelection(previous, p.id))}
                        aria-label={`选择商品 ${p.name}`}
                        className="accent-brand-500"
                      />
                      {(page - 1) * pageSize + rowIdx + 1}
                    </div>
                  </td>
                  {visibleColumns.map((col) => {
                    switch (col.key) {
                      case 'name':
                        return (
                          <td key={col.key} className="py-2 px-2.5">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <ProductThumb src={p.images?.[0]} alt={p.name} showPlaceholder />
                              <div className="min-w-0">
                                <div className="font-medium text-slate-800 truncate flex items-center gap-1.5" title={p.name}><span className="truncate">{p.name}</span>{p.hasMultiSpec && p.variants && p.variants.length > 0 && <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded-sm bg-brand-50 text-brand-700 border border-brand-200">多规格({p.variants.length})</span>}</div>
                                <div className="text-[11px] text-slate-400 truncate">主单位：{p.primaryUnit}</div>
                              </div>
                            </div>
                          </td>
                        );
                      case 'spec':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 truncate" title={p.spec || ''}>
                            {p.spec || '-'}
                          </td>
                        );
                      case 'skuCode':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 font-mono truncate" title={p.skuCode || ''}>
                            {p.skuCode || '-'}
                          </td>
                        );
                      case 'barcode':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-500 font-mono truncate" title={p.barcode || ''}>
                            {p.barcode || '-'}
                          </td>
                        );
                      case 'brand':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 truncate" title={p.brand || ''}>
                            {p.brand || '-'}
                          </td>
                        );
                      case 'category':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 truncate" title={p.category || ''}>
                            {p.category || '-'}
                          </td>
                        );
                      case 'stockQty':
                        return (
                          <td
                            key={col.key}
                            className={`py-2 px-2.5 text-right font-mono font-semibold truncate ${
                              p.stockQty <= p.minStock ? 'text-red-600' : 'text-slate-800'
                            }`}
                          >
                            {p.stockQty} {p.primaryUnit}
                          </td>
                        );
                      case 'purchasePrice':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-right font-mono text-amber-700 truncate">
                            ¥{fmtMoney(p.purchasePrice)}
                          </td>
                        );
                      case 'wholesalePrice':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-right font-mono font-semibold text-brand-600 truncate">
                            ¥{fmtMoney(p.wholesalePrice)}
                          </td>
                        );
                      case 'retailPrice':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-right font-mono truncate">
                            ¥{fmtMoney(p.retailPrice)}
                          </td>
                        );
                      case 'supplierName':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 truncate" title={p.supplierName || ''}>
                            {p.supplierName || '-'}
                          </td>
                        );
                      case 'customPrice':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-right font-mono text-slate-600 truncate">
                            ¥{fmtMoney(p.customPrice)}
                          </td>
                        );
                      case 'weight':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 truncate" title={p.weight || ''}>
                            {p.weight || '-'}
                          </td>
                        );
                      case 'origin':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-600 truncate" title={p.origin || ''}>
                            {p.origin || '-'}
                          </td>
                        );
                      case 'taxCode':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-500 font-mono truncate" title={p.taxCode || ''}>
                            {p.taxCode || '-'}
                          </td>
                        );
                      case 'remark':
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-500 truncate" title={p.remark || ''}>
                            {p.remark || '-'}
                          </td>
                        );
                      default:
                        return (
                          <td key={col.key} className="py-2 px-2.5 text-slate-400">
                            -
                          </td>
                        );
                    }
                  })}
                  <td className="py-2 px-2 text-right">
                    <span className="erp-op-actions">
                    <button
                      type="button"
                      onClick={() => onViewProduct(p)}
                      className="text-slate-600 hover:text-brand-600 hover:underline inline-flex items-center gap-0.5"
                      aria-label={`查看商品 ${p.name}`}
                    >
                      <Eye className="w-3.5 h-3.5" /> 查看
                    </button>
                    {canEditProduct && <button
                      type="button"
                      onClick={() => onEditProduct(p)}
                      className="text-brand-600 hover:underline inline-flex items-center gap-0.5"
                    >
                      <Edit2 className="w-3.5 h-3.5" /> 编辑
                    </button>}
                    {canDeleteProduct && <button
                      type="button"
                      disabled={deletingId === p.id}
                      onClick={() => handleDeleteProduct(p)}
                      className="text-red-500 hover:underline inline-flex items-center gap-0.5 disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> 删除
                    </button>}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="sm:hidden flex-1 overflow-y-auto min-w-0 p-3 space-y-3">
        {loading ? (
          <div className="py-10 text-center text-sm text-slate-400">正在加载商品...</div>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-400">暂无商品数据</div>
        ) : items.map((p, rowIdx) => (
          <article key={p.id} className={`rounded-md border p-3 space-y-3 ${checkedIds.includes(p.id) ? 'border-brand-300 bg-brand-50/80' : 'border-slate-200 bg-white'}`}>
            <div className="flex items-start gap-2 min-w-0">
              <input
                type="checkbox"
                checked={checkedIds.includes(p.id)}
                onChange={() => setCheckedIds((previous) => toggleRowSelection(previous, p.id))}
                aria-label={`选择商品 ${p.name}`}
                className="mt-1 h-5 w-5 shrink-0 accent-brand-500"
              />
              <ProductThumb src={p.images?.[0]} alt={p.name} showPlaceholder />
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-sm leading-5 text-slate-800 break-words">{p.name}</div>
                <div className="mt-0.5 text-xs text-slate-500">{p.spec || '未填写规格'} · 主单位：{p.primaryUnit}</div>
                {p.hasMultiSpec && p.variants && p.variants.length > 0 && <span className="mt-1 inline-block text-[10px] px-1.5 py-0.5 rounded-sm bg-brand-50 text-brand-700 border border-brand-200">多规格({p.variants.length})</span>}
              </div>
              <span className="shrink-0 text-xs text-slate-400 font-mono">{(page - 1) * pageSize + rowIdx + 1}</span>
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-2 border-t border-slate-100 pt-2 text-xs">
              <div className="min-w-0"><span className="text-slate-400">库存</span><div className={`mt-0.5 font-semibold ${p.stockQty <= p.minStock ? 'text-red-600' : 'text-slate-800'}`}>{p.stockQty} {p.primaryUnit}</div></div>
              {canSeePurchasePrice && <div className="min-w-0"><span className="text-slate-400">进货价</span><div className="mt-0.5 font-mono text-amber-700">¥{fmtMoney(p.purchasePrice)}</div></div>}
              <div className="min-w-0"><span className="text-slate-400">批发价</span><div className="mt-0.5 font-mono font-semibold text-brand-600">¥{fmtMoney(p.wholesalePrice)}</div></div>
              <div className="min-w-0"><span className="text-slate-400">零售价</span><div className="mt-0.5 font-mono text-slate-800">¥{fmtMoney(p.retailPrice)}</div></div>
              {p.brand && <div className="min-w-0"><span className="text-slate-400">品牌</span><div className="mt-0.5 text-slate-700 break-words">{p.brand}</div></div>}
              {p.category && <div className="min-w-0"><span className="text-slate-400">商品类别</span><div className="mt-0.5 text-slate-700 break-words">{p.category}</div></div>}
              {p.barcode && <div className="col-span-2 min-w-0"><span className="text-slate-400">条形码</span><div className="mt-0.5 font-mono text-slate-600 break-all">{p.barcode}</div></div>}
            </div>
            <div className="flex gap-2 border-t border-slate-100 pt-2">
              <button type="button" onClick={() => onViewProduct(p)} aria-label={`查看商品 ${p.name}`} className="flex-1 min-h-11 rounded-sm border border-slate-300 text-slate-700 inline-flex items-center justify-center gap-1"><Eye className="w-4 h-4" />查看</button>
              {canEditProduct && <button type="button" onClick={() => onEditProduct(p)} className="flex-1 min-h-11 rounded-sm border border-brand-200 text-brand-700 inline-flex items-center justify-center gap-1"><Edit2 className="w-4 h-4" />编辑</button>}
              {canDeleteProduct && <button type="button" disabled={deletingId === p.id} onClick={() => handleDeleteProduct(p)} className="flex-1 min-h-11 rounded-sm border border-red-200 text-red-600 inline-flex items-center justify-center gap-1 disabled:opacity-50"><Trash2 className="w-4 h-4" />删除</button>}
            </div>
          </article>
        ))}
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

      {showImport && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleImportExcel} className="bg-white rounded-lg shadow-2xl w-full max-w-lg overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">批量导入商品（支持原版导入模板与全量导出表）</span>
              <button type="button" onClick={() => { if (!importing) setShowImport(false); }} disabled={importing} className="disabled:opacity-40"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-4">
              <div className="bg-brand-50 border border-brand-200 text-brand-800 rounded-sm p-3 leading-5">
                <div>请按标准模板填写（也兼容 3 行合并表头的旧版导出表）：支持多规格、最多 2 个辅单位、开单默认单位、价格、库存与预警下限。任何一行有错（数字格式、缺换算率、单位重名、条码重复），整份表格都不导入，并提示出错行号。</div>
                <div className="mt-1">
                  {/* This API endpoint returns an XLSX workbook; keep native download navigation. */}
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a href="/api/products/import?template=1" className="text-brand-600 font-semibold underline">
                    下载标准导入模板 (.xlsx)
                  </a>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="font-semibold text-slate-700 block">选择 Excel 文件 (.xlsx，最大 20MB)</label>
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".xlsx"
                  required
                  onChange={(e) => setImportFile(e.target.files?.[0] || null)}
                  className="w-full p-2 border border-dashed border-slate-300 rounded-sm bg-slate-50"
                />
              </div>

              <div className="space-y-1.5">
                <div className="font-semibold text-slate-700">遇到同名同规格商品时的处理方式：</div>
                <div className="flex gap-4">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input type="radio" name="importMode" checked={importMode === 'skip'} onChange={() => setImportMode('skip')} className="accent-brand-500" />
                    <span>跳过已存在商品（安全推荐）</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input type="radio" name="importMode" checked={importMode === 'update'} onChange={() => setImportMode('update')} className="accent-brand-500" />
                    <span>覆盖更新价格与库存</span>
                  </label>
                </div>
              </div>

              {importing && importProgress && (
                <div role="status" aria-live="polite" className="p-2.5 bg-brand-50 border border-brand-200 text-brand-800 rounded-sm">
                  {importProgress}
                </div>
              )}
              {importResult && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-sm space-y-1">
                  <div className="font-semibold">
                    导入完成！新增 {importResult.created} 条，更新 {importResult.updated} 条，跳过 {importResult.skipped} 条。
                  </div>
                  {importResult.warnings.length > 0 && (
                    <div className="text-[11px] text-amber-700 max-h-24 overflow-auto">
                      {importResult.warnings.map((w, i) => <div key={i}>• {w}</div>)}
                    </div>
                  )}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t">
                <button type="button" onClick={() => { if (!importing) setShowImport(false); }} disabled={importing} className="px-4 py-1.5 border rounded-sm text-slate-600 disabled:opacity-40">
                  关闭
                </button>
                <button
                  type="submit"
                  disabled={!importFile || importing}
                  className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {importing ? '后台导入中…' : '开始导入'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      <ColumnConfigModal
        open={showColModal}
        title="自定义商品列表列显示与顺序"
        columns={columns}
        onChange={(next) => updateColumns(next, true)}
        onReset={() => updateColumns(buildDefaultProductColumns(role, canSeePurchasePrice), true)}
        onClose={() => setShowColModal(false)}
      />
    </div>
  );
}
