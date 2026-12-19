import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { registerSessionCacheReset } from '../lib/session-cache.ts';
import { readBoolPref } from '../lib/app-prefs.ts';
import { Page, SearchBar, Tabs, Amount, ErrorBox, LoadMore, Loading, Thumb, KV, Sheet, usePagedList } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { OptionSheet, thumbUrl } from '../components/pickers.tsx';
import { describeError } from '../lib/api.ts';
import { matchBarcode, normalizeScanText, upcAlternative } from '../lib/scan.ts';
import { INVENTORY_BIZ_LABELS, qty, shanghaiDate } from '../lib/format.ts';

export interface ProductRow {
  id: string; name: string; spec?: string | null; barcode?: string | null; skuCode?: string | null; category?: string | null; brand?: string | null;
  primaryUnit: string; retailPrice: number; wholesalePrice: number; purchasePrice?: number; stockQty: number; minStock?: number; stockAlertEnabled?: boolean;
  hasMultiSpec?: boolean; images?: string[]; remark?: string | null; multiUnits?: Array<{ unit: string; rate: number; barcode?: string | null }> | null;
  variants?: Array<{ id: string; specName: string; barcode?: string | null; skuCode?: string | null; retailPrice: number; wholesalePrice: number; purchasePrice?: number; stockQty: number; isDisabled?: boolean }>;
  isActive?: boolean; updatedAt?: string;
}

const SORTS = [
  { value: '', label: '最近更新' },
  { value: 'name:asc', label: '名称 A→Z' },
  { value: 'stockQty:desc', label: '库存从多到少' },
  { value: 'stockQty:asc', label: '库存从少到多' },
  { value: 'retailPrice:desc', label: '零售价从高到低' },
  { value: 'retailPrice:asc', label: '零售价从低到高' },
];

const memory = { q: '', category: '', sort: '', knownCategories: new Set<string>() };
/** 已见过的商品分类（列表与新增商品的分类选择共用） */
export const knownCategories = memory.knownCategories;
/**
 * v2.1.91：模块级筛选在登出/换账号时必须清空——否则新账号一进商品列表就套着上一个账号的
 * 搜索词、分类与「已见分类」，看起来像数据串了。
 */
registerSessionCacheReset(() => {
  memory.q = '';
  memory.category = '';
  memory.sort = '';
  memory.knownCategories.clear();
});

/** 商品列表；也作为「库存查询」（mode=inventory，突出库存与低库存筛选）。 */
export function ProductsPage({ mode = 'products' }: { mode?: 'products' | 'inventory' }) {
  const { api, navigate, toast, hideAmounts, can } = useApp();
  // v2.1.93：库存查询与商品列表共用这一页，数据都来自 GET /api/products（products.view）。
  // 入口已按 products.view 门控，但深链/旧书签仍能直接进来——无权限时直接给提示，不发请求、不跳详情。
  const canViewProducts = can('products.view');
  const [draft, setDraft] = useState(memory.q);
  const [q, setQ] = useState(memory.q);
  const [category, setCategory] = useState(memory.category);
  const [sort, setSort] = useState(mode === 'inventory' ? 'stockQty:asc' : memory.sort);
  const [lowOnly, setLowOnly] = useState(false);
  const [sheet, setSheet] = useState<'' | 'category' | 'sort'>('');
  const [menuFor, setMenuFor] = useState<ProductRow | null>(null);
  const [categories, setCategories] = useState<string[]>(() => [...memory.knownCategories]);

  useEffect(() => { if (mode === 'products') { memory.q = q; memory.category = category; memory.sort = sort; } }, [mode, q, category, sort]);

  const list = usePagedList<ProductRow>(async (page) => {
    // v2.1.93：无 products.view 时连一次请求都不发（旧代码会拿 403 当列表错误），直接给空列表
    if (!canViewProducts) return { items: [], total: 0, totalPages: 1 };
    const [sortBy, sortDir] = sort.split(':');
    const data = await api.get<{ items: ProductRow[]; total: number; totalPages: number }>('/api/products', {
      q, category, sortBy, sortDir, lowStock: lowOnly ? '1' : undefined, page, pageSize: 50,
    });
    data.items.forEach((item) => { if (item.category) memory.knownCategories.add(item.category); });
    setCategories([...memory.knownCategories].sort());
    return { items: data.items, total: data.total, totalPages: data.totalPages };
  }, [q, category, sort, lowOnly, canViewProducts]);

  const loadedStock = useMemo(() => {
    let scaled = 0;
    for (const item of list.items) {
      const n = Number(item.stockQty || 0);
      if (!Number.isFinite(n) || n === 0) continue;
      scaled += (n < 0 ? -1 : 1) * Math.round(Math.abs(n) * 10000 * (1 + Number.EPSILON));
    }
    return scaled === 0 ? 0 : scaled / 10000;
  }, [list.items]);
  const allLoaded = !list.hasMore;

  function openProductDetail(productId: string) {
    if (!canViewProducts) {
      toast('没有「查看商品」权限，无法打开商品详情');
      return;
    }
    navigate(`/products/${productId}`);
  }

  async function handleScan(code: string) {
    const clean = normalizeScanText(code) || code;
    setDraft(clean);
    try {
      const data = await api.get<{ items: ProductRow[] }>('/api/products', { q: clean, page: 1, pageSize: 20 });
      let result = matchBarcode(data.items as never[], clean);
      const alt = upcAlternative(clean);
      if (result.kind === 'none' && alt) {
        const retry = await api.get<{ items: ProductRow[] }>('/api/products', { q: alt, page: 1, pageSize: 20 });
        result = matchBarcode(retry.items as never[], clean);
      }
      if (result.kind !== 'none') { openProductDetail((result.product as ProductRow).id); return; }
      toast(`未找到条码「${clean}」`);
    } catch (err) {
      toast(describeError(err));
    }
    setQ(clean);
  }

  if (!canViewProducts) {
    return (
      <Page title={mode === 'inventory' ? '库存查询' : '商品'} backFallback="/">
        <div className="empty">没有「查看商品」权限，请联系管理员开通后再查看{mode === 'inventory' ? '库存' : '商品'}。</div>
      </Page>
    );
  }

  return (
    <Page title={mode === 'inventory' ? '库存查询' : '商品'} backFallback="/"
      right={mode === 'products' && can('products.create') ? <button type="button" className="icon-btn" aria-label="新增商品" onClick={() => navigate('/products/new')}><Icon name="plus" /></button> : undefined}
      header={(
        <>
          {mode === 'products' ? <Tabs variant="underline" value="products" onChange={() => undefined} options={[{ value: 'products', label: '商品' }]} /> : null}
          <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} onScan={handleScan} placeholder="名称/规格/条形码/编号货号/简拼" />
          <div className="row" style={{ marginTop: 8, gap: 8 }}>
            <button type="button" className={`chip ${category ? 'active' : ''}`} onClick={() => setSheet('category')}>{category || '全部类别'} ▾</button>
            <button type="button" className={`chip ${sort ? 'active' : ''}`} onClick={() => setSheet('sort')}>{SORTS.find((s) => s.value === sort)?.label || '排序'} ▾</button>
            <button type="button" className={`chip ${lowOnly ? 'active' : ''}`} onClick={() => setLowOnly((v) => !v)}>只看低库存</button>
          </div>
          <div className="summary">
            <span>商品数量 <b>{list.total}</b></span><span className="sep" />
            <span>商品库存 <b>{allLoaded ? '' : '≥'}{qty(loadedStock)}</b></span>
          </div>
        </>
      )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {list.items.map((item) => (
        <div key={item.id} className="list-card row" style={{ alignItems: 'flex-start' }}>
          <button type="button" className="row grow" style={{ alignItems: 'flex-start', textAlign: 'left' }} onClick={() => openProductDetail(item.id)}>
            <Thumb src={thumbUrl(item.images?.[0])} />
            <div className="grow">
              <div className="title ellipsis">{item.name}</div>
              <div className="meta ellipsis">{[item.spec, item.barcode || item.skuCode].filter(Boolean).join(' · ') || ' '}</div>
              <div className="price-line">
                <span>零售价 <b><Amount value={item.retailPrice} hide={hideAmounts} /></b></span>
                <span>批发价 <b><Amount value={item.wholesalePrice} hide={hideAmounts} /></b></span>
              </div>
              <div className="price-line">
                <span className={item.stockAlertEnabled && Number(item.stockQty) <= Number(item.minStock ?? 0) ? 'danger' : ''}>库存 {qty(item.stockQty)} {item.primaryUnit}</span>
                {item.hasMultiSpec ? <span className="tag gray">多规格 {item.variants?.length || ''}</span> : null}
                {item.category ? <span className="tag">{item.category}</span> : null}
              </div>
            </div>
          </button>
          <button type="button" className="icon-btn" aria-label="更多操作" onClick={() => setMenuFor(item)}><Icon name="more" /></button>
        </div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      {sheet === 'category' ? (
        <OptionSheet title="商品类别" value={category} onClose={() => setSheet('')} onPick={setCategory}
          options={[{ value: '', label: '全部类别' }, ...categories.map((name) => ({ value: name, label: name }))]} />
      ) : null}
      {sheet === 'sort' ? <OptionSheet title="排序" value={sort} onClose={() => setSheet('')} onPick={setSort} options={SORTS} /> : null}
      {menuFor ? (
        <Sheet title={menuFor.name} onClose={() => setMenuFor(null)}>
          <button type="button" className="option" onClick={() => { setMenuFor(null); openProductDetail(menuFor.id); }}>查看详情</button>
          {can('products.edit') ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate(`/products/${menuFor.id}/edit`); }}>编辑商品</button> : null}
          {can('sales.quickPrice.view') ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate('/quick-price', { q: menuFor.barcode || menuFor.name }); }}>查价（客户历史价）</button> : null}
        </Sheet>
      ) : null}
    </Page>
  );
}

interface InventoryLog { id: string; changeQty: number; afterQty: number; bizType: string; bizNo?: string | null; createdAt: string; operatorName?: string; remark?: string | null }

export function ProductDetailPage() {
  const { api, route, navigate, can, hideAmounts } = useApp();
  const id = route.params.id;
  const [product, setProduct] = useState<ProductRow | null>(null);
  const [logs, setLogs] = useState<InventoryLog[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  // v2.2.02：库存流水单独的错误态（旧代码 catch 里 setLogs([]) → 显示「暂无库存流水」，
  // 库存对不上时员工会以为真的没有变动记录）；同时补 loadSeq：id 变了/重试时旧响应不能盖新商品。
  const [logsError, setLogsError] = useState<unknown>(null);
  const loadSeq = useRef(0);
  // 设置 → 显示设置「商品详情显示库存流水」（本机偏好，默认关闭）
  const [showStockLog] = useState(() => readBoolPref('showProductStockLog'));
  // v2.1.91：本机偏好不能替代权限——无 inventory.view 时不请求 /api/inventory、也不渲染流水区
  const canViewInventory = can('inventory.view');
  const showStockLogSection = showStockLog && canViewInventory;
  // v2.1.93：详情接口要 products.view；无权限时深链直接给提示，不发 /api/products/:id 换 403
  const canViewProductDetail = can('products.view');

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    setLogsError(null);
    if (!canViewProductDetail) return;
    try {
      const data = await api.get<{ product: ProductRow }>(`/api/products/${id}`);
      if (seq !== loadSeq.current) return;
      setProduct(data.product);
      if (showStockLog && canViewInventory) {
        setLogs(null);
        api.get<{ items: InventoryLog[] }>('/api/inventory', { tab: 'logs', productId: id, page: 1, pageSize: 20 })
          .then((res) => { if (seq === loadSeq.current) setLogs(res.items || []); })
          .catch((err) => {
            if (seq !== loadSeq.current) return;
            setLogs([]);
            setLogsError(err);
          });
      }
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err);
    }
  }, [api, id, showStockLog, canViewInventory, canViewProductDetail]);
  useEffect(() => { void load(); }, [load]);

  if (!canViewProductDetail) {
    return <Page title="商品详情" backFallback="/"><div className="empty">没有「查看商品」权限，请联系管理员开通后重试。</div></Page>;
  }
  if (error) return <Page title="商品详情" backFallback="/products"><ErrorBox error={error} onRetry={load} /></Page>;
  if (!product) return <Page title="商品详情" backFallback="/products"><Loading /></Page>;

  return (
    <Page title="商品详情" backFallback="/products"
      right={can('products.edit') ? <button type="button" className="sub accent" onClick={() => navigate(`/products/${product.id}/edit`)}>编辑</button> : undefined}>
      <section className="card row" style={{ alignItems: 'flex-start' }}>
        <Thumb src={thumbUrl(product.images?.[0], 240)} size={88} />
        <div className="grow">
          <div style={{ fontWeight: 700, fontSize: 17 }}>{product.name}</div>
          <div className="sub">{[product.spec, product.brand, product.category].filter(Boolean).join(' · ')}</div>
          <div className="price-line" style={{ marginTop: 8 }}>
            <span>零售价 <b><Amount value={product.retailPrice} hide={hideAmounts} /></b></span>
            <span>批发价 <b><Amount value={product.wholesalePrice} hide={hideAmounts} /></b></span>
          </div>
          {product.purchasePrice !== undefined ? <div className="price-line"><span>进货价 <Amount value={product.purchasePrice} hide={hideAmounts} /></span></div> : null}
        </div>
      </section>
      <section className="card">
        <KV k="条形码" v={product.barcode || '—'} />
        <KV k="编号货号" v={product.skuCode || '—'} />
        <KV k="主单位" v={product.primaryUnit} />
        {product.multiUnits?.length ? <KV k="辅助单位" v={product.multiUnits.map((u) => `${u.unit}=${u.rate}${product.primaryUnit}`).join('，')} /> : null}
        <KV k="当前库存" v={<b>{qty(product.stockQty)} {product.primaryUnit}</b>} />
        <KV k="库存预警" v={product.stockAlertEnabled ? `低于 ${qty(product.minStock)} 提醒` : '未开启'} />
        {product.remark ? <KV k="备注" v={product.remark} /> : null}
      </section>
      {product.hasMultiSpec && product.variants?.length ? (
        <section className="card">
          <div className="card-title">规格（{product.variants.length}）</div>
          {product.variants.map((variant) => (
            <div key={variant.id} className="option">
              <div className="grow">
                <div>{variant.specName}{variant.isDisabled ? <span className="tag gray" style={{ marginLeft: 6 }}>停用</span> : null}</div>
                <div className="sub">{[variant.barcode, variant.skuCode].filter(Boolean).join(' · ')}</div>
              </div>
              <div style={{ textAlign: 'right', fontSize: 13 }}>
                <div>零售 <Amount value={variant.retailPrice} hide={hideAmounts} /> · 批发 <Amount value={variant.wholesalePrice} hide={hideAmounts} /></div>
                <div className="muted">库存 {qty(variant.stockQty)}</div>
              </div>
            </div>
          ))}
        </section>
      ) : null}
      {showStockLogSection ? (
      <section className="card">
        <div className="card-title">库存流水 <small>最近 20 条</small></div>
        <ErrorBox error={logsError} onRetry={load} />
        {logs === null ? <Loading /> : logs.length === 0 ? (logsError ? null : <div className="empty">暂无库存流水或无查看权限</div>) : logs.map((log) => (
          <div key={log.id} className="option">
            <div className="grow">
              <div>{INVENTORY_BIZ_LABELS[log.bizType] || log.bizType}{log.bizNo ? ` · ${log.bizNo}` : ''}</div>
              <div className="sub">{shanghaiDate(log.createdAt)} {log.operatorName || ''}</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div className={Number(log.changeQty) < 0 ? 'danger' : 'ok'}>{Number(log.changeQty) > 0 ? '+' : ''}{qty(log.changeQty)}</div>
              <div className="sub">结余 {qty(log.afterQty)}</div>
            </div>
          </div>
        ))}
      </section>
      ) : null}
      <div style={{ height: 24 }} />
    </Page>
  );
}
