'use client';

import { appAlert, appConfirm } from '@/lib/app-dialog';
import { fetchJson } from '@/lib/client-fetch';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { CurrentUser, ProductItem } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';
import { PaginationBar } from '@/components/PaginationBar';
import { MobileScanButton } from '@/components/MobileScanButton';

function formatShanghaiDateTime(value: unknown) {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date).replaceAll('/', '-');
}

export function InventoryView({
  currentUser,
  onUnsavedChangesChange,
}: {
  /** v2.1.91：按 inventory.stocktake 决定是否显示「库存盘点调账」与提交表单 */
  currentUser: CurrentUser;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
}) {
  const canStocktake = hasUserPermission(currentUser, 'inventory.stocktake');
  // v2.1.93：盘点表单的商品下拉读的是 /api/products，需要 products.view。只有 inventory.stocktake 的账号
  // 过去每次进盘点页都发一次注定 403 的请求，弹一个错又只剩下空下拉；现在先判权限，直接给明确提示。
  const canViewProducts = hasUserPermission(currentUser, 'products.view');
  const [tab, setTab] = useState<'logs' | 'alerts' | 'stocktake' | 'stocktake-detail'>('logs');
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);

  // 盘点表单
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [productSearch, setProductSearch] = useState('');
  const [productSearchDraft, setProductSearchDraft] = useState('');
  const [stProdId, setStProdId] = useState('');
  const [stVariantId, setStVariantId] = useState('');
  const [stActual, setStActual] = useState('');
  const [stRemark, setStRemark] = useState('');
  const [submittingStocktake, setSubmittingStocktake] = useState(false);
  /** v2.1.95：盘点提交是写库存的操作，必须在 appConfirm 之前同步上锁——
   *  `submittingStocktake` 是异步 state，确认框还开着时再点一次会弹第二个框，两次确认就是两次调账。 */
  const submitStocktakeRef = useRef(false);
  const initialStocktakeProduct = useRef<{ id: string; variantId: string; quantity: number } | null>(null);
  const selectedProduct = products.find((product) => product.id === stProdId);
  const selectedVariant = selectedProduct?.hasMultiSpec
    ? selectedProduct.variants?.find((variant) => variant.id === stVariantId)
    : undefined;
  const bookQuantity = selectedProduct?.hasMultiSpec
    ? Number(selectedVariant?.stockQty ?? 0)
    : Number(selectedProduct?.stockQty ?? 0);
  const [stocktakeDetail, setStocktakeDetail] = useState<{
    id: string;
    orderNo: string;
    orderDate: string;
    operatorName: string;
    remark: string | null;
    items: Array<{ productId: string; productName: string; bookQty: number; actualQty: number; diffQty: number; remark: string | null }>;
  } | null>(null);

  // v2.1.93：列表与商品搜索都加中止/序号守卫。切标签、翻页、连续搜索时先发的请求后到会把
  // 新结果覆盖掉（流水表显示上一页、盘点下拉被上一次搜索的结果替换）。
  const listRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const listSequenceRef = useRef(0);
  // v2.2.00：卸载时先作废序号，再中止并置空句柄，迟到的响应/错误不会再写回
  useEffect(() => () => {
    listSequenceRef.current += 1;
    listRequestRef.current?.controller.abort();
    listRequestRef.current = null;
  }, []);

  const loadData = useCallback(async () => {
    listRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = ++listSequenceRef.current;
    listRequestRef.current = { controller, sequence };
    const isCurrent = () => sequence === listSequenceRef.current;
    if (tab === 'stocktake' && canStocktake) {
      if (!canViewProducts) return;
      const params = new URLSearchParams({ page: '1', pageSize: '100' });
      if (productSearch.trim()) params.set('q', productSearch.trim());
      const res = await fetchJson<{ items?: ProductItem[] }>(`/api/products?${params.toString()}`, { signal: controller.signal }, '加载商品列表失败');
      if (!isCurrent()) return;
      if (!res.ok) {
        appAlert(res.error);
        return;
      }
      const d = res.data;
      const listedProducts: ProductItem[] = Array.isArray(d.items) ? d.items as ProductItem[] : [];
      setProducts(listedProducts);
      const scanned = productSearch.trim();
      if (scanned) {
        const exactProduct = listedProducts.find((product) => product.barcode === scanned || product.variants?.some((variant) => variant.barcode === scanned));
        if (exactProduct) {
          // v2.2.38：扫到已停用的规格/条码时不得自动换成第一个可用规格去盘点（会把库存调到别的规格上）。
          const matchedVariant = exactProduct.variants?.find((variant) => variant.barcode === scanned);
          if (matchedVariant?.isDisabled) {
            setStProdId(exactProduct.id);
            setStVariantId('');
            setStActual('');
            initialStocktakeProduct.current = null;
            appAlert('所扫条码对应的商品规格已停用，不能对该规格盘点');
            return;
          }
          const exactVariant = matchedVariant || undefined;
          const firstVariant = exactVariant || (exactProduct.hasMultiSpec ? exactProduct.variants?.find((variant) => variant.id && !variant.isDisabled) : undefined);
          const quantity = exactProduct.hasMultiSpec ? Number(firstVariant?.stockQty ?? 0) : Number(exactProduct.stockQty ?? 0);
          setStProdId(exactProduct.id);
          setStVariantId(firstVariant?.id || '');
          setStActual(String(quantity));
          initialStocktakeProduct.current = { id: exactProduct.id, variantId: firstVariant?.id || '', quantity };
        }
      }
      return;
    }
    if (tab === 'stocktake-detail') return;
    // v2.2.03：切换标签（logs/alerts）或翻页发起新请求前先清空上一份列表，加载期间不再把
    // 上一标签的字段当另一套列渲染，也不残留旧总数/分页
    setItems([]);
    setTotal(0);
    setTotalPages(1);
    const res = await fetchJson<{ items?: Array<Record<string, unknown>>; total?: number; totalPages?: number }>(`/api/inventory?tab=${tab}&page=${page}&pageSize=${pageSize}`, { signal: controller.signal }, '加载库存流水失败');
    if (!isCurrent()) return;
    if (!res.ok) {
      appAlert(res.error);
      return;
    }
    const d = res.data;
    setItems(d.items || []);
    setTotal(d.total || 0);
    setTotalPages(d.totalPages || 1);
  }, [tab, page, pageSize, productSearch, canStocktake, canViewProducts]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const hasUnsavedStocktakeContent = Boolean(
    stRemark.trim() ||
    (stProdId && initialStocktakeProduct.current && (stProdId !== initialStocktakeProduct.current.id || stVariantId !== initialStocktakeProduct.current.variantId)) ||
    (stActual.trim() && initialStocktakeProduct.current && Number(stActual) !== initialStocktakeProduct.current.quantity)
  );

  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedStocktakeContent);
  }, [hasUnsavedStocktakeContent, onUnsavedChangesChange]);

  async function submitStocktake(e: React.FormEvent) {
    e.preventDefault();
    if (submitStocktakeRef.current) return;
    if (!selectedProduct) {
      appAlert('请先搜索并选择盘点商品');
      return;
    }
    const variantLabel = selectedVariant ? ` / ${selectedVariant.specName}` : '';
    submitStocktakeRef.current = true;
    try {
      if (!(await appConfirm(`确认提交库存盘点？\n商品：${selectedProduct.name}${variantLabel}\n账面库存：${bookQuantity}\n实盘库存：${stActual}\n提交后将立即调整库存并记录盘点流水。`))) return;
      setSubmittingStocktake(true);
      try {
        const res = await fetch('/api/inventory', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            remark: stRemark || '日常库存盘点',
            items: [{ productId: stProdId, ...(selectedProduct?.hasMultiSpec ? { variantId: stVariantId } : {}), actualQty: Number(stActual), remark: stRemark }],
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.stocktake?.id) {
          setStocktakeDetail(data.stocktake);
          initialStocktakeProduct.current = { id: stProdId, variantId: stVariantId, quantity: Number(stActual) };
          setStRemark('');
          setTab('stocktake-detail');
        } else {
          appAlert(data.error || '盘点保存失败，当前表单已保留');
        }
      } catch {
        appAlert('盘点保存失败，请检查服务器连接；当前表单已保留');
      } finally {
        setSubmittingStocktake(false);
      }
    } finally {
      submitStocktakeRef.current = false;
    }
  }

  return (
    <div className="flex flex-col h-full bg-white">
      <div className="px-3 sm:px-4 py-2.5 border-b border-slate-200 flex items-center gap-2 text-xs overflow-x-auto">
        {([
          ['logs', '库存变动流水'],
          ['alerts', '低库存预警'],
          ...(canStocktake ? [['stocktake', '库存盘点调账'] as const] : []),
        ] as const).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => {
              if (k !== tab) {
                setItems([]);
                setTotal(0);
                setTotalPages(1);
              }
              setTab(k);
              setPage(1);
            }}
            className={`shrink-0 min-h-11 sm:min-h-0 px-3 py-1.5 rounded-sm font-medium ${
              tab === k ? 'bg-brand-500 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
        {stocktakeDetail && (
          <button
            type="button"
            onClick={() => setTab('stocktake-detail')}
            className={`shrink-0 min-h-11 sm:min-h-0 px-3 py-1.5 rounded-sm font-medium ${tab === 'stocktake-detail' ? 'bg-brand-500 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
          >
            查看盘点单 {stocktakeDetail.orderNo}
          </button>
        )}
      </div>

      {tab === 'stocktake-detail' && stocktakeDetail ? (
        <div className="flex-1 overflow-auto p-3 sm:p-6 space-y-5 text-sm">
          <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
            <div>
              <h2 className="text-lg font-bold text-slate-800">库存盘点单</h2>
              <div className="mt-1 font-mono text-brand-600">单据编号：{stocktakeDetail.orderNo}</div>
            </div>
            <button type="button" onClick={() => { setItems([]); setTotal(0); setTotalPages(1); setTab('logs'); setPage(1); }} className="min-h-11 sm:min-h-0 shrink-0 px-3 py-1.5 rounded-sm border border-slate-300 text-slate-600 hover:border-brand-500">
              返回库存流水
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3 text-slate-700">
            <div>盘点时间：<span className="font-mono">{formatShanghaiDateTime(stocktakeDetail.orderDate)}</span></div>
            <div>盘点人：{stocktakeDetail.operatorName || '-'}</div>
            <div>备注：{stocktakeDetail.remark || '无'}</div>
          </div>
          <div className="border border-slate-200 rounded-sm overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="py-2.5 px-3">商品 / 规格</th>
                  <th className="py-2.5 px-3 text-right">账面数量</th>
                  <th className="py-2.5 px-3 text-right">实盘数量</th>
                  <th className="py-2.5 px-3 text-right">盈亏数量</th>
                  <th className="py-2.5 px-3">明细备注</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {stocktakeDetail.items.map((item) => (
                  <tr key={`${stocktakeDetail.id}-${item.productId}`}>
                    <td className="py-2.5 px-3 font-medium">{item.productName}</td>
                    <td className="py-2.5 px-3 text-right font-mono">{item.bookQty}</td>
                    <td className="py-2.5 px-3 text-right font-mono">{item.actualQty}</td>
                    <td className={`py-2.5 px-3 text-right font-mono ${item.diffQty < 0 ? 'text-red-600' : item.diffQty > 0 ? 'text-emerald-600' : 'text-slate-500'}`}>{item.diffQty > 0 ? `+${item.diffQty}` : item.diffQty}</td>
                    <td className="py-2.5 px-3 text-slate-500">{item.remark || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : tab === 'stocktake' && canStocktake && !canViewProducts ? (
        <div className="p-3 sm:p-6 text-slate-600 text-xs">
          盘点需要先能查看商品：当前账号没有「查看商品」权限，无法选择盘点商品。请联系管理员在角色权限里勾选「查看商品」。
        </div>
      ) : tab === 'stocktake' && canStocktake ? (
        <div className="p-3 sm:p-6 max-w-lg w-full">
          <form onSubmit={submitStocktake} className="space-y-4 text-xs bg-slate-50 p-4 rounded-sm border">
            <h3 className="font-semibold text-sm flex items-center gap-1.5">
              <ClipboardCheck className="w-4 h-4 text-brand-500" /> 快速库存盘点
            </h3>
            <div className="space-y-1">
              <span className="block">搜索/扫码商品（条码、名称、拼音或货号）</span>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative min-w-0 flex-1">
                  <input
                    value={productSearchDraft}
                    onChange={(e) => setProductSearchDraft(e.target.value)}
                    onKeyDown={onEnterKeyDown(() => {
                      setProductSearch(productSearchDraft.trim());
                      setStProdId('');
                      setStVariantId('');
                    })}
                    placeholder="输入关键字或扫描条码后回车"
                    className="w-full h-11 sm:h-8 pl-2 pr-7 border rounded-sm bg-white"
                  />
                  <SearchClearButton
                    visible={Boolean(productSearchDraft)}
                    onClear={() => {
                      setProductSearchDraft('');
                      setProductSearch('');
                      setStProdId('');
                      setStVariantId('');
                    }}
                  />
                </div>
                <button type="button" onClick={() => { setProductSearch(productSearchDraft.trim()); setStProdId(''); setStVariantId(''); }} className="px-3 h-11 sm:h-8 border rounded-sm bg-white">搜索</button>
                <MobileScanButton onScan={(code) => { setProductSearchDraft(code); setProductSearch(code); setStProdId(''); setStVariantId(''); }} />
              </div>
            </div>
            <label className="block space-y-1">
              <span>选择盘点商品</span>
              <select
                value={stProdId}
                onChange={(e) => {
                  const product = products.find((x) => x.id === e.target.value);
                  const firstVariant = product?.hasMultiSpec ? product.variants?.find((variant) => variant.id && !variant.isDisabled) : undefined;
                  const quantity = product?.hasMultiSpec ? Number(firstVariant?.stockQty ?? 0) : Number(product?.stockQty ?? 0);
                  setStProdId(e.target.value);
                  setStVariantId(firstVariant?.id || '');
                  setStActual(String(quantity));
                  initialStocktakeProduct.current = e.target.value ? { id: e.target.value, variantId: firstVariant?.id || '', quantity } : null;
                }}
                className="w-full h-11 sm:h-8 px-2 border rounded-sm bg-white"
              >
                <option value="">请选择商品</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}{p.hasMultiSpec ? '（多规格）' : `（账面库存：${p.stockQty} ${p.primaryUnit}）`}
                  </option>
                ))}
              </select>
            </label>
            {selectedProduct?.hasMultiSpec && (
              <label className="block space-y-1">
                <span>选择盘点规格</span>
                <select
                  required
                  value={stVariantId}
                  onChange={(e) => {
                    const variantId = e.target.value;
                    const variant = selectedProduct.variants?.find((item) => item.id === variantId);
                    const vQty = Number(variant?.stockQty ?? 0);
                    setStVariantId(variantId);
                    setStActual(String(vQty));
                    initialStocktakeProduct.current = { id: stProdId, variantId, quantity: vQty };
                  }}
                  className="w-full h-11 sm:h-8 px-2 border rounded-sm bg-white"
                >
                  <option value="" disabled>请选择具体规格</option>
                  {(selectedProduct.variants || []).filter((variant) => variant.id && !variant.isDisabled).map((variant) => (
                    <option key={variant.id} value={variant.id}>
                      {variant.specName}（账面库存：{variant.stockQty} {selectedProduct.primaryUnit}）
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block space-y-1">
              <span>实盘库存数量{selectedProduct?.hasMultiSpec && selectedVariant ? `（${selectedVariant.specName}账面库存：${bookQuantity} ${selectedProduct.primaryUnit}）` : ''}</span>
              <input
                required
                type="number"
                step="any"
                value={stActual}
                onChange={(e) => setStActual(e.target.value)}
                className="w-full h-11 sm:h-8 px-2 border rounded-sm bg-white font-mono"
              />
            </label>
            <input
              placeholder="盘点原因/备注（如仓库抽盘报损）"
              value={stRemark}
              onChange={(e) => setStRemark(e.target.value)}
              className="w-full h-11 sm:h-8 px-2 border rounded-sm bg-white"
            />
            <button type="submit" disabled={submittingStocktake} className="w-full sm:w-auto min-h-11 px-5 py-2 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">
              {submittingStocktake ? '提交中...' : '确认提交盘点并更新库存'}
            </button>
          </form>
        </div>
      ) : (
        <>
          <div className="min-w-0 flex-1 overflow-auto">
            {tab === 'alerts' ? (
              <table className="min-w-[600px] md:min-w-0 w-full text-left border-collapse text-xs">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b">
                  <tr>
                    <th className="py-2 px-3">商品名称</th>
                    <th className="py-2 px-2">条码 / 货号</th>
                    <th className="py-2 px-2">规格</th>
                    <th className="py-2 px-2 text-right">当前库存</th>
                    <th className="py-2 px-3 text-right">预警下限</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((r) => (
                    <tr key={String(r.id)} className="hover:bg-red-50/40">
                      <td className="py-2 px-3 font-medium">{String(r.name)}</td>
                      <td className="py-2 px-2 font-mono text-slate-500">{String(r.barcode || r.sku_code || '-')}</td>
                      <td className="py-2 px-2 text-slate-500">{String(r.spec || '-')}</td>
                      <td className="py-2 px-2 text-right font-mono font-bold text-red-600">
                        {String(r.stock_qty)} {String(r.primary_unit)}
                      </td>
                      <td className="py-2 px-3 text-right font-mono text-slate-600">
                        {String(r.min_stock)} {String(r.primary_unit)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <table className="min-w-[900px] md:min-w-0 w-full text-left border-collapse text-xs">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b">
                  <tr>
                    <th className="py-2 px-3">时间</th>
                    <th className="py-2 px-2">商品</th>
                    <th className="py-2 px-2">业务类型</th>
                    <th className="py-2 px-2">关联单号</th>
                    <th className="py-2 px-2 text-right">变动数量</th>
                    <th className="py-2 px-2 text-right">变动前 → 变动后</th>
                    <th className="py-2 px-2">操作人</th>
                    <th className="py-2 px-3">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((r) => {
                    const change = Number(r.changeQty);
                    const prod = r.product as { name?: string; primaryUnit?: string } | undefined;
                    return (
                      <tr key={String(r.id)} className="hover:bg-slate-50">
                        <td className="py-2 px-3 whitespace-nowrap">{formatShanghaiDateTime(r.createdAt)}</td>
                        <td className="py-2 px-2 font-medium">{prod?.name || '-'}</td>
                        <td className="py-2 px-2">{String(r.bizType)}</td>
                        <td className="py-2 px-2 font-mono text-brand-600">{String(r.bizNo || '-')}</td>
                        <td className={`py-2 px-2 text-right font-mono font-semibold ${change >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                          {change > 0 ? `+${change}` : change}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-500">
                          {String(r.beforeQty)} → {String(r.afterQty)}
                        </td>
                        <td className="py-2 px-2">{String(r.operatorName)}</td>
                        <td className="py-2 px-3 text-slate-500">{String(r.remark || '')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
          <PaginationBar page={page} pageSize={pageSize} total={total} totalPages={totalPages} onPageChange={setPage} onPageSizeChange={(s) => { setPageSize(s); setPage(1); }} />
        </>
      )}
    </div>
  );
}
