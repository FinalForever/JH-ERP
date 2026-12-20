import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Field, Loading, ErrorBox, Switch, ScanButton, Sheet, ConfirmSheet } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { PriceInput } from '../components/LineItems.tsx';
import { ImageUploader } from '../components/ImageUploader.tsx';
import { PartyPicker } from '../components/pickers.tsx';
import { bridge } from '../lib/bridge.ts';
import { describeError } from '../lib/api.ts';
import { normalizeScanText } from '../lib/scan.ts';
import { qty } from '../lib/format.ts';
import {
  COMMON_UNITS, REMARK_MAX, buildProductPayload, emptyProductForm, findProductByBarcode, generateBarcode,
  productFormFromProduct, remarkCounter, validateProductForm, type ProductForm,
} from '../lib/product-form.ts';
import { knownCategories } from './Products.tsx';

type SheetKind = '' | 'category' | 'unit' | 'alert' | 'supplier' | 'multiSpecHelp' | 'leave';

/**
 * 新增 / 编辑商品：顶栏 ✕ / 标题 / 保存；扫码录入；分组白卡片（基础信息、单位条码、规格、价格、库存、备注、更多信息）。
 * 多规格商品的规格、条码与价格不在 App 内编辑（开关置灰，提示请在电脑端设置）。
 */
export function ProductEditorPage() {
  const { api, route, navigate, back, toast, settings, can } = useApp();
  const id = route.params.id || null;
  const canWritePurchasePrice = can('sensitive.purchasePrice');
  const canWriteCostPrice = can('sensitive.costPrice');
  // v2.1.93：供应商选择器读 GET /api/suppliers（要 suppliers.view）；无权限时只展示已填写的供应商名称，
  // 不再弹一个必定 403 的选择器
  const canViewSuppliers = can('suppliers.view');
  // v2.1.94：详情接口读 GET /api/products/:id（要 products.view），保存后跳转的详情/列表页同样要它。
  // 只有建/改商品权限、没有查看权限的员工（深链、旧书签、功能入口变更）旧代码会发一个 403 请求，
  // 保存成功后再跳到一个 403 的页面。现在先判权限：不请求、不跳转。
  const canViewProducts = can('products.view');
  const [loaded, setLoaded] = useState(!id);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  // v2.1.96：保存的同步闩（同一 tick 连点两下「保存」会建出两个同名商品或多个规格）
  const savingRef = useRef(false);
  const [hasMultiSpec, setHasMultiSpec] = useState(false);
  const [variantCount, setVariantCount] = useState(0);
  const [stockQty, setStockQty] = useState<number | null>(null);
  const [form, setForm] = useState<ProductForm>(() => emptyProductForm({
    name: route.query.get('name'), barcode: route.query.get('barcode'), defaultUnit: settings?.defaultUnit || '',
    defaultLowStockAlert: settings?.defaultLowStockAlert === undefined ? true : Boolean(settings.defaultLowStockAlert),
  }));
  const [dirty, setDirty] = useState(false);
  const [sheet, setSheet] = useState<SheetKind>('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [duplicate, setDuplicate] = useState<{ id: string; name: string; specName?: string; code: string } | null>(null);
  const set = (patch: Partial<ProductForm>) => { setDirty(true); setForm((prev) => ({ ...prev, ...patch })); };

  useEffect(() => {
    if (!id || !canViewProducts) return;
    let alive = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api.get<{ product: any }>(`/api/products/${id}`).then(({ product }) => {
      if (!alive) return;
      setHasMultiSpec(Boolean(product.hasMultiSpec));
      setVariantCount(Array.isArray(product.variants) ? product.variants.length : 0);
      setStockQty(Number(product.stockQty ?? 0));
      const next = productFormFromProduct(product);
      setForm(next);
      if (next.supplierName || next.brand || next.weight || next.origin || next.taxCode) setMoreOpen(true);
      setLoaded(true);
    }).catch((err) => { if (alive) setError(err); });
    return () => { alive = false; };
  }, [api, id, canViewProducts]);

  /** 扫码 / 输入条码：已有商品使用该条码时提示并可打开它；否则填入条码。 */
  async function applyBarcode(raw: string, source: 'scan' | 'row') {
    const code = normalizeScanText(raw) || raw.trim();
    if (!code) return;
    try {
      // v2.1.94：查重读 GET /api/products（要 products.view）；无权限时跳过查重，直接录入条码，
      // 不再让每次扫码弹一个「条码查询失败」
      const existing = canViewProducts ? await findProductByBarcode(api, code, id) : null;
      if (existing) { setDuplicate({ ...existing, code }); return; }
    } catch (err) {
      toast(`条码查询失败：${describeError(err)}`);
    }
    set({ barcode: code });
    toast(source === 'scan' ? `已录入条码 ${code}` : `已填入条码 ${code}`);
  }

  async function save() {
    if (savingRef.current) return;
    const invalid = validateProductForm(form);
    if (invalid) { toast(invalid); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const payload = buildProductPayload(form, { canWritePurchasePrice, canWriteCostPrice, editing: Boolean(id), hasMultiSpec });
      if (id) {
        await api.patch(`/api/products/${id}`, payload);
        setDirty(false);
        toast('商品已保存');
        // v2.1.94：无 products.view 时留在当前页（旧代码无条件跳 /products/:id 换 403）
        if (canViewProducts) navigate(`/products/${id}`, undefined, { replace: true });
      } else {
        const data = await api.post<{ product: { id: string } }>('/api/products', payload);
        setDirty(false);
        toast('商品已新增');
        // v2.1.94：无 products.view 时不跳详情/列表（两者都要该权限，跳过去就是 403），留在当前页
        if (canViewProducts) navigate(`/products/${data.product.id}`, undefined, { replace: true });
        else back('/');
      }
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const productBackFallback = canViewProducts ? '/products' : '/';
  const close = () => (dirty ? setSheet('leave') : back(productBackFallback));
  const title = id ? '编辑商品' : '新增商品';
  const units = useMemo(() => {
    const list = [...COMMON_UNITS];
    for (const extra of [settings?.defaultUnit, form.primaryUnit]) if (extra && !list.includes(extra)) list.unshift(extra);
    return list;
  }, [settings?.defaultUnit, form.primaryUnit]);
  const canScan = bridge() !== null;
  const singleSpec = !hasMultiSpec;

  // v2.1.94：编辑已有商品要求「改商品」与「看商品」两个权限都在（详情接口是 GET /api/products/:id，要 products.view）。
  // 只有 products.edit 时旧代码会跳过详情请求、loaded 永远是 false，但页面已经越过 <Loading />，于是渲染一张全空表单；
  // 用户点保存就把原商品的名称/价格/库存全部覆盖成空值。改为先判权限、再等详情，加载未完成绝不渲染表单。
  if (id ? (!can('products.edit') || !canViewProducts) : !can('products.create')) {
    return <Page title={title} backIcon="close" backFallback={productBackFallback}><div className="empty">权限不足</div></Page>;
  }
  if (error) return <Page title={title} backIcon="close" backFallback={productBackFallback}><ErrorBox error={error} /></Page>;
  if (!loaded) return <Page title={title} backIcon="close" backFallback={productBackFallback}><Loading /></Page>;

  return (
    <Page title={title} plain backIcon="close" onBack={close}
      right={<button type="button" className="header-text-btn" disabled={saving} onClick={save}>{saving ? '保存中' : '保存'}</button>}>
      {canScan && singleSpec ? (
        <ScanButton className="pe-scan" label="扫码录入" prompt="扫描商品条码" onScan={(code) => applyBarcode(code, 'scan')} />
      ) : null}

      <div className="form">
        <Field label="商品名称" required>
          <input value={form.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} placeholder="输入商品名称" />
        </Field>
        <Field label="编号/货号">
          <input value={form.skuCode} maxLength={64} onChange={(e) => set({ skuCode: e.target.value })} placeholder="便于内部管理" />
        </Field>
        <Field label="商品分类" onClick={() => setSheet('category')}>
          <span className="value">{form.category || <span style={{ fontWeight: 600 }}>未分类</span>}</span>
        </Field>
        <div className="field stack">
          <span className="label">图片</span>
          <ImageUploader urls={form.images} onChange={(images) => set({ images })} max={5} />
        </div>
      </div>

      {singleSpec ? (
        <div className="form">
          <Field label="单位" onClick={() => setSheet('unit')}>
            <span className="value">{form.primaryUnit || <span className="muted">请选择单位</span>}</span>
          </Field>
          <Field label="条形码">
            <input value={form.barcode} maxLength={64} inputMode="numeric" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              onChange={(e) => set({ barcode: e.target.value })} placeholder="请输入条码" />
            <button type="button" className="act" onClick={() => { set({ barcode: generateBarcode(settings?.barcodePrefix as string | undefined) }); toast('已自动生成条码'); }}>自动生成</button>
            {canScan ? <ScanButton label="扫描条码" prompt="扫描商品条码" onScan={(code) => applyBarcode(code, 'row')} /> : null}
          </Field>
        </div>
      ) : (
        <div className="form">
          <Field label="单位"><span className="value">{form.primaryUnit}</span></Field>
        </div>
      )}

      <div className="form">
        <div className="field disabled">
          <span className="label help" style={{ width: 'auto' }}>多规格<button type="button" aria-label="多规格说明" onClick={() => setSheet('multiSpecHelp')}><Icon name="alert" size={16} className="muted" /></button></span>
          <span className="grow hint" style={{ textAlign: 'right' }}>{hasMultiSpec ? `共 ${variantCount} 个规格 · ` : ''}请在电脑端设置</span>
          <Switch on={hasMultiSpec} onChange={() => setSheet('multiSpecHelp')} label="多规格" />
        </div>
        {singleSpec ? (
          <Field label="规格">
            <input value={form.spec} maxLength={120} onChange={(e) => set({ spec: e.target.value })} placeholder="规格或型号，如：300ml" />
          </Field>
        ) : null}
      </div>

      {singleSpec ? (
        <>
          <div className="section-title">价格（¥）</div>
          <div className="form">
            {canWritePurchasePrice ? <Field label="进货价"><PriceInput value={form.purchasePrice} placeholder="0.00" onChange={(v) => set({ purchasePrice: v })} /></Field> : null}
            <Field label="零售价"><PriceInput value={form.retailPrice} placeholder="0.00" onChange={(v) => set({ retailPrice: v })} /></Field>
            <Field label="批发价"><PriceInput value={form.wholesalePrice} placeholder="0.00" onChange={(v) => set({ wholesalePrice: v })} /></Field>
          </div>
        </>
      ) : (
        <div className="error-box" style={{ background: 'var(--warn-bg)', color: 'var(--warn-text)' }}>多规格商品的规格、条码与价格请在电脑端维护，这里只修改基础资料。</div>
      )}

      <div className="section-title">库存</div>
      <div className="form">
        {!id && singleSpec ? (
          <>
            <Field label="初始库存"><PriceInput value={form.initialStock} placeholder="0" onChange={(v) => set({ initialStock: v })} /></Field>
            {canWriteCostPrice ? <Field label="初始成本"><PriceInput value={form.initialCost} placeholder="0.00" onChange={(v) => set({ initialCost: v })} /></Field> : null}
          </>
        ) : stockQty !== null ? (
          <Field label="当前库存"><span className="value">{qty(stockQty)} {form.primaryUnit}</span></Field>
        ) : null}
        <Field label="库存预警" onClick={() => setSheet('alert')}>
          <span className="value">{form.stockAlertEnabled ? `低于 ${qty(form.minStock)} 提醒` : <span className="muted">去设置</span>}</span>
        </Field>
      </div>
      {!id && canWriteCostPrice && singleSpec ? <p className="sub" style={{ margin: '6px 6px 0' }}>初始成本不填时按进货价计算</p> : null}

      <div className="form">
        <div className="field stack">
          <div className="row between"><span className="label">备注</span><span className="hint">{remarkCounter(form.remark)}</span></div>
          <textarea className="remark-box" value={form.remark} maxLength={REMARK_MAX} placeholder="在这里输入关于商品的详细信息…"
            onChange={(e) => set({ remark: e.target.value.slice(0, REMARK_MAX) })} />
        </div>
      </div>

      <button type="button" className={`more-toggle ${moreOpen ? 'open' : ''}`} onClick={() => setMoreOpen((v) => !v)} aria-expanded={moreOpen}>
        <span style={{ width: 20 }} />
        <span className="t"><b>更多信息</b><span>录入供应商、品牌等信息</span></span>
        <Icon name="down" size={18} className="chev-up" />
      </button>
      {moreOpen ? (
        <>
          <div className="form">
            <Field label="供应商" onClick={canViewSuppliers ? () => setSheet('supplier') : undefined}>
              <span className="value ellipsis">{form.supplierName || <span className="muted">{canViewSuppliers ? '请选择供应商' : '无查看供应商权限'}</span>}</span>
            </Field>
          </div>
          <div className="section-title">属性</div>
          <div className="form">
            <Field label="品牌"><input value={form.brand} maxLength={64} onChange={(e) => set({ brand: e.target.value })} placeholder="请输入" /></Field>
            <Field label="重量"><input value={form.weight} maxLength={40} onChange={(e) => set({ weight: e.target.value })} placeholder="请输入" /></Field>
            <Field label="产地"><input value={form.origin} maxLength={80} onChange={(e) => set({ origin: e.target.value })} placeholder="请输入" /></Field>
            <Field label="税收分类编码"><input value={form.taxCode} maxLength={64} inputMode="numeric" onChange={(e) => set({ taxCode: e.target.value })} placeholder="请输入" /></Field>
          </div>
        </>
      ) : null}
      <div style={{ height: 40 }} />

      {sheet === 'category' ? <CategorySheet value={form.category} onClose={() => setSheet('')} onPick={(category) => set({ category })} /> : null}
      {sheet === 'unit' ? (
        <UnitSheet units={units} value={form.primaryUnit} onClose={() => setSheet('')} onPick={(primaryUnit) => set({ primaryUnit })} />
      ) : null}
      {sheet === 'alert' ? (
        <AlertSheet enabled={form.stockAlertEnabled} minStock={form.minStock} unit={form.primaryUnit} onClose={() => setSheet('')}
          onSave={(stockAlertEnabled, minStock) => set({ stockAlertEnabled, minStock })} />
      ) : null}
      {sheet === 'supplier' && canViewSuppliers ? (
        <PartyPicker kind="supplier" onClose={() => setSheet('')} onPick={(party) => { set({ supplierName: party.name }); setSheet(''); }} />
      ) : null}
      {sheet === 'multiSpecHelp' ? (
        <Sheet title="多规格" onClose={() => setSheet('')}>
          <div style={{ padding: '12px 2px', lineHeight: 1.8 }}>
            同一商品有多个颜色、尺码、型号时可开启多规格，每个规格单独设置条码、价格和库存。<br />
            <b>请在电脑端设置</b>多规格（商品 → 编辑 → 商品价格）；App 中可正常销售、进货和盘点多规格商品。
          </div>
        </Sheet>
      ) : null}
      {sheet === 'leave' ? (
        <ConfirmSheet title="放弃编辑" message="商品信息尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setSheet('')}
          onConfirm={() => { setSheet(''); back(canViewProducts ? '/products' : '/'); }} />
      ) : null}
      {duplicate ? (
        <ConfirmSheet title="条码已存在" confirmText={canViewProducts ? '打开该商品' : '知道了'}
          onClose={() => setDuplicate(null)}
          onConfirm={() => {
            const target = duplicate.id;
            setDuplicate(null);
            // v2.1.94：没有 products.view 时不能跳商品详情（跳过去就是 403），只关闭提示
            if (canViewProducts) navigate(`/products/${target}`, undefined, { replace: !dirty });
          }}
          message={<>条码 <b>{duplicate.code}</b> 已被商品「{duplicate.name}{duplicate.specName ? ` · ${duplicate.specName}` : ''}」使用，同一条码不能重复建档。<br />{canViewProducts ? '是否打开该商品？' : '换一个条码后再保存。'}</>} />
      ) : null}
    </Page>
  );
}

function CategorySheet({ value, onPick, onClose }: { value: string; onPick: (value: string) => void; onClose: () => void }) {
  const { api, can } = useApp();
  // v2.1.95：分类列表是从 GET /api/products 汇总出来的，要 `products.view`。
  // 旧代码不看权限直接发请求——只有 products.edit/create 的员工一打开分类弹窗就是一个 403。
  const canViewProducts = can('products.view');
  const [text, setText] = useState('');
  const [list, setList] = useState<string[]>(() => [...knownCategories].sort());
  useEffect(() => {
    if (!canViewProducts) return undefined;
    let alive = true;
    // 服务器没有独立的分类接口：按分类排序取一页商品汇总已有分类
    api.get<{ items: Array<{ category?: string | null }> }>('/api/products', { sortBy: 'category', sortDir: 'desc', page: 1, pageSize: 100 })
      .then((data) => {
        if (!alive) return;
        (data.items || []).forEach((item) => { if (item.category) knownCategories.add(item.category); });
        setList([...knownCategories].sort());
      }).catch(() => undefined);
    return () => { alive = false; };
  }, [api, canViewProducts]);
  const keyword = text.trim();
  const shown = keyword ? list.filter((item) => item.includes(keyword)) : list;
  const pick = (next: string) => { onPick(next); onClose(); };
  return (
    <Sheet title="商品分类" onClose={onClose}>
      <div className="row" style={{ margin: '6px 0 8px' }}>
        <input className="input" value={text} maxLength={80} placeholder="搜索或输入新分类" onChange={(e) => setText(e.target.value)} />
        {keyword && !list.includes(keyword) ? <button type="button" className="chip active" onClick={() => pick(keyword)}>使用「{keyword}」</button> : null}
      </div>
      <button type="button" className={`option ${!value ? 'selected' : ''}`} onClick={() => pick('')}><span className="grow">未分类</span>{!value ? <Icon name="check" size={18} /> : null}</button>
      {shown.map((item) => (
        <button key={item} type="button" className={`option ${value === item ? 'selected' : ''}`} onClick={() => pick(item)}>
          <span className="grow">{item}</span>{value === item ? <Icon name="check" size={18} /> : null}
        </button>
      ))}
    </Sheet>
  );
}

function UnitSheet({ units, value, onPick, onClose }: { units: string[]; value: string; onPick: (value: string) => void; onClose: () => void }) {
  const [custom, setCustom] = useState('');
  const pick = (unit: string) => { if (unit.trim()) { onPick(unit.trim()); onClose(); } };
  return (
    <Sheet title="选择单位" onClose={onClose}>
      <div className="unit-chips" style={{ marginTop: 8 }}>
        {units.map((unit) => <button key={unit} type="button" className={`chip ${unit === value ? 'active' : ''}`} onClick={() => pick(unit)}>{unit}</button>)}
      </div>
      <div className="row" style={{ marginTop: 14 }}>
        <input className="input" value={custom} maxLength={20} placeholder="其他单位，如：提" onChange={(e) => setCustom(e.target.value)} />
        <button type="button" className="chip active" disabled={!custom.trim()} onClick={() => pick(custom)}>确定</button>
      </div>
      <p className="sub" style={{ marginTop: 10 }}>多单位（如 1 箱 = 12 瓶）请在电脑端设置</p>
    </Sheet>
  );
}

function AlertSheet({ enabled, minStock, unit, onSave, onClose }: { enabled: boolean; minStock: number; unit: string; onSave: (enabled: boolean, minStock: number) => void; onClose: () => void }) {
  const [on, setOn] = useState(enabled);
  const [value, setValue] = useState(minStock);
  return (
    <Sheet title="库存预警" onClose={onClose} footer={<button type="button" className="btn primary" onClick={() => { onSave(on, value); onClose(); }}>确定</button>}>
      <div className="form" style={{ marginTop: 4, boxShadow: 'none' }}>
        <div className="field"><span className="label" style={{ width: 'auto' }}>开启库存预警</span><span className="grow" /><Switch on={on} onChange={setOn} label="开启库存预警" /></div>
        {on ? <Field label="预警数量"><PriceInput value={value} onChange={setValue} /><span className="sub" style={{ flex: 'none' }}>{unit}</span></Field> : null}
      </div>
      <p className="sub" style={{ margin: '8px 2px' }}>库存低于或等于预警数量时，在首页与「库存预警」中提醒。</p>
    </Sheet>
  );
}
