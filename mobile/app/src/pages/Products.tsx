import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, SearchBar, Tabs, Amount, ErrorBox, LoadMore, Loading, Thumb, KV, Field, Switch, ScanButton, Sheet, usePagedList } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { OptionSheet, thumbUrl } from '../components/pickers.tsx';
import { PriceInput } from '../components/LineItems.tsx';
import { describeError } from '../lib/api.ts';
import { matchBarcode, normalizeScanText } from '../lib/scan.ts';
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

/** 商品列表；也作为「库存查询」（mode=inventory，突出库存与低库存筛选）。 */
export function ProductsPage({ mode = 'products' }: { mode?: 'products' | 'inventory' }) {
  const { api, navigate, toast, hideAmounts, can } = useApp();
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
    const [sortBy, sortDir] = sort.split(':');
    const data = await api.get<{ items: ProductRow[]; total: number; totalPages: number }>('/api/products', {
      q, category, sortBy, sortDir, lowStock: lowOnly ? '1' : undefined, page, pageSize: 50,
    });
    data.items.forEach((item) => { if (item.category) memory.knownCategories.add(item.category); });
    setCategories([...memory.knownCategories].sort());
    return { items: data.items, total: data.total, totalPages: data.totalPages };
  }, [q, category, sort, lowOnly]);

  const loadedStock = useMemo(() => list.items.reduce((sum, item) => sum + Number(item.stockQty || 0), 0), [list.items]);
  const allLoaded = !list.hasMore;

  async function handleScan(code: string) {
    const clean = normalizeScanText(code) || code;
    setDraft(clean);
    try {
      const data = await api.get<{ items: ProductRow[] }>('/api/products', { q: clean, page: 1, pageSize: 20 });
      const result = matchBarcode(data.items as never[], clean);
      if (result.kind !== 'none') { navigate(`/products/${(result.product as ProductRow).id}`); return; }
      toast(`未找到条码「${clean}」`);
    } catch (err) {
      toast(describeError(err));
    }
    setQ(clean);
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
          <button type="button" className="row grow" style={{ alignItems: 'flex-start', textAlign: 'left' }} onClick={() => navigate(`/products/${item.id}`)}>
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
          <button type="button" className="option" onClick={() => { setMenuFor(null); navigate(`/products/${menuFor.id}`); }}>查看详情与库存流水</button>
          {can('products.edit') ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate(`/products/${menuFor.id}/edit`); }}>编辑商品</button> : null}
          <button type="button" className="option" onClick={() => { setMenuFor(null); navigate('/quick-price', { q: menuFor.barcode || menuFor.name }); }}>查价（客户历史价）</button>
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

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await api.get<{ product: ProductRow }>(`/api/products/${id}`);
      setProduct(data.product);
      api.get<{ items: InventoryLog[] }>('/api/inventory', { tab: 'logs', productId: id, page: 1, pageSize: 20 })
        .then((res) => setLogs(res.items || [])).catch(() => setLogs([]));
    } catch (err) {
      setError(err);
    }
  }, [api, id]);
  useEffect(() => { void load(); }, [load]);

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
      <section className="card">
        <div className="card-title">库存流水 <small>最近 20 条</small></div>
        {logs === null ? <Loading /> : logs.length === 0 ? <div className="empty">暂无库存流水或无查看权限</div> : logs.map((log) => (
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
      <div style={{ height: 24 }} />
    </Page>
  );
}

/** 新增 / 编辑商品（单规格完整字段；多规格商品只改基础资料，规格请在电脑版维护）。 */
export function ProductEditorPage() {
  const { api, route, navigate, toast, user, settings } = useApp();
  const id = route.params.id || null;
  const [loaded, setLoaded] = useState(!id);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [hasMultiSpec, setHasMultiSpec] = useState(false);
  const [form, setForm] = useState({
    name: route.query.get('name') || '', barcode: route.query.get('barcode') || '', skuCode: '', spec: '', category: '', brand: '',
    primaryUnit: settings?.defaultUnit || '件', retailPrice: 0, wholesalePrice: 0, purchasePrice: 0, initialStock: 0, minStock: 10,
    stockAlertEnabled: Boolean(settings?.defaultLowStockAlert ?? true), remark: '',
  });
  const set = (patch: Partial<typeof form>) => setForm((prev) => ({ ...prev, ...patch }));
  const canSeePurchase = user?.role === 'ADMIN';

  useEffect(() => {
    if (!id) return;
    void api.get<{ product: ProductRow }>(`/api/products/${id}`).then(({ product }) => {
      setHasMultiSpec(Boolean(product.hasMultiSpec));
      setForm((prev) => ({
        ...prev, name: product.name, barcode: product.barcode || '', skuCode: product.skuCode || '', spec: product.spec || '', category: product.category || '',
        brand: product.brand || '', primaryUnit: product.primaryUnit, retailPrice: Number(product.retailPrice), wholesalePrice: Number(product.wholesalePrice),
        purchasePrice: Number(product.purchasePrice ?? 0), minStock: Number(product.minStock ?? 0), stockAlertEnabled: Boolean(product.stockAlertEnabled), remark: product.remark || '',
      }));
      setLoaded(true);
    }).catch(setError);
  }, [api, id]);

  async function save() {
    if (!form.name.trim()) { toast('请输入商品名称'); return; }
    if (!form.primaryUnit.trim()) { toast('请输入主单位'); return; }
    setSaving(true);
    try {
      const base = {
        name: form.name.trim(), category: form.category || null, brand: form.brand || null, remark: form.remark || null,
        minStock: form.minStock, stockAlertEnabled: form.stockAlertEnabled,
      };
      const single = {
        barcode: form.barcode.trim() || null, skuCode: form.skuCode.trim() || null, spec: form.spec.trim() || null, primaryUnit: form.primaryUnit.trim(),
        retailPrice: form.retailPrice, wholesalePrice: form.wholesalePrice, ...(canSeePurchase ? { purchasePrice: form.purchasePrice } : {}),
      };
      if (id) {
        await api.patch(`/api/products/${id}`, hasMultiSpec ? base : { ...base, ...single });
        toast('商品已保存');
        navigate(`/products/${id}`, undefined, { replace: true });
      } else {
        const data = await api.post<{ product: { id: string } }>('/api/products', {
          ...base, ...single, hasMultiSpec: false, images: [], initialStock: form.initialStock, initialCost: canSeePurchase ? form.purchasePrice : 0,
        });
        toast('商品已新增');
        navigate(`/products/${data.product.id}`, undefined, { replace: true });
      }
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      setSaving(false);
    }
  }

  if (error) return <Page title="编辑商品"><ErrorBox error={error} /></Page>;
  if (!loaded) return <Page title="编辑商品"><Loading /></Page>;

  return (
    <Page title={id ? '编辑商品' : '新增商品'} plain backFallback="/products"
      footer={<button type="button" className="btn primary block" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>}>
      {hasMultiSpec ? <div className="error-box" style={{ background: '#fff8e6', color: '#b45309' }}>多规格商品的规格、条码与价格请在电脑版维护，这里只修改基础资料。</div> : null}
      <div className="form">
        <Field label="商品名称" required><input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="必填" /></Field>
        {!hasMultiSpec ? (
          <>
            <Field label="条形码">
              <input value={form.barcode} onChange={(e) => set({ barcode: e.target.value })} placeholder="扫码或输入" inputMode="numeric" />
              <ScanButton onScan={(code) => set({ barcode: normalizeScanText(code) || code })} label="扫描条码填入" prompt="扫描商品条码" />
            </Field>
            <Field label="编号货号"><input value={form.skuCode} onChange={(e) => set({ skuCode: e.target.value })} placeholder="选填" /></Field>
            <Field label="规格型号"><input value={form.spec} onChange={(e) => set({ spec: e.target.value })} placeholder="选填" /></Field>
            <Field label="主单位" required><input value={form.primaryUnit} onChange={(e) => set({ primaryUnit: e.target.value })} /></Field>
          </>
        ) : null}
        <Field label="商品类别"><input value={form.category} onChange={(e) => set({ category: e.target.value })} placeholder="选填" /></Field>
        <Field label="品牌"><input value={form.brand} onChange={(e) => set({ brand: e.target.value })} placeholder="选填" /></Field>
      </div>
      {!hasMultiSpec ? (
        <div className="form">
          <Field label="零售价"><PriceInput value={form.retailPrice} onChange={(v) => set({ retailPrice: v })} /></Field>
          <Field label="批发价"><PriceInput value={form.wholesalePrice} onChange={(v) => set({ wholesalePrice: v })} /></Field>
          {canSeePurchase ? <Field label="进货价"><PriceInput value={form.purchasePrice} onChange={(v) => set({ purchasePrice: v })} /></Field> : null}
          {!id ? <Field label="期初库存"><PriceInput value={form.initialStock} onChange={(v) => set({ initialStock: v })} /></Field> : null}
        </div>
      ) : null}
      <div className="form">
        <Field label="库存预警"><span className="grow" /><Switch on={form.stockAlertEnabled} onChange={(on) => set({ stockAlertEnabled: on })} label="库存预警" /></Field>
        {form.stockAlertEnabled ? <Field label="预警数量"><PriceInput value={form.minStock} onChange={(v) => set({ minStock: v })} /></Field> : null}
        <Field label="备注"><input value={form.remark} onChange={(e) => set({ remark: e.target.value })} placeholder="选填" /></Field>
      </div>
      <p className="sub center" style={{ marginTop: 12 }}>商品图片、多单位与多规格请在电脑版编辑</p>
    </Page>
  );
}
