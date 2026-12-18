import { useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, SearchBar, Amount, ErrorBox, Loading, Empty, Thumb } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { PartyPicker, thumbUrl, type PartyOption } from '../components/pickers.tsx';
import { matchBarcode, normalizeScanText, upcAlternative } from '../lib/scan.ts';
import { qty } from '../lib/format.ts';
import type { LineProduct, PriceRecord } from '../lib/order-lines.ts';

type PriceProduct = LineProduct & { historyMinPrice?: number | null; historyMaxPrice?: number | null; brand?: string | null; customPrice?: number };

/** 商品查价：名称/条码检索（含扫码），显示零售/批发/进货价、库存、指定客户的上次成交价与历史区间。 */
export function QuickPricePage() {
  const { api, route, navigate, toast, hideAmounts, can } = useApp();
  // v2.1.91：入口门禁与功能页/Home 入口同口径；客户历史价还要能看客户才给选客户入口。
  const canView = can('sales.quickPrice.view');
  const canViewCustomers = can('customers.view');
  // v2.1.93：查价结果行跳商品详情（/products/:id 读 /api/products）要 products.view；没有时只展示、不跳转
  const canViewProducts = can('products.view');
  const [draft, setDraft] = useState(route.query.get('q') || '');
  const [q, setQ] = useState(route.query.get('q') || '');
  const [customer, setCustomer] = useState<PartyOption | null>(null);
  const [picking, setPicking] = useState(false);
  const [items, setItems] = useState<PriceProduct[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (!canView) return;
    const id = ++seq.current;
    setLoading(true);
    setError(null);
    // v2.2.08：新请求发出前先清掉上一客户的结果，避免在途/失败期间残留上一客户的价格
    setItems([]);
    setHighlight(null);
    void api.get<{ items: PriceProduct[] }>('/api/products/quick-price', { q, limit: 20, customerId: canViewCustomers ? customer?.id : undefined }).then(async (data) => {
      if (id !== seq.current) return;
      let list = data.items || [];
      // 条码精确命中的商品置顶（规则与扫码枪回车一致，兼容 UPC-A 前置 0）
      let match = q ? matchBarcode(list, q) : { kind: 'none' as const };
      const alt = q ? upcAlternative(q) : null;
      if (match.kind === 'none' && alt) {
        const retry = await api.get<{ items: PriceProduct[] }>('/api/products/quick-price', { q: alt, limit: 20, customerId: canViewCustomers ? customer?.id : undefined });
        if (id !== seq.current) return;
        const more = retry.items || [];
        match = matchBarcode(more, q);
        if (match.kind !== 'none' || list.length === 0) list = more;
      }
      if (match.kind !== 'none') {
        const hit = (match as { product: PriceProduct }).product;
        setHighlight(hit.id);
        setItems([hit, ...list.filter((item) => item.id !== hit.id)]);
      } else {
        setHighlight(null);
        setItems(list);
      }
    }).catch((err) => {
      if (id === seq.current) {
        setItems([]);
        setHighlight(null);
        setError(err);
      }
    }).finally(() => { if (id === seq.current) setLoading(false); });
  }, [api, q, customer, canView, canViewCustomers]);

  const priceRows = (product: PriceProduct) => {
    const records: Array<{ label: string; record: PriceRecord | null | undefined }> = product.hasMultiSpec
      ? (product.variants || []).filter((v) => !v.isDisabled).map((variant) => ({ label: variant.specName, record: product.variantCustomerPrices?.[variant.id || ''] }))
      : [{ label: '', record: product.customerPrice }];
    return records.filter((item) => item.record && (item.record.lastSalePrice != null || item.record.customPrice != null));
  };

  // hooks 已全部执行；无权限直接渲染提示，不渲染检索/选客户入口（与 Inventory/ProductEditor 同写法）
  if (!canView) {
    return <Page title="商品查价" plain backFallback="/"><div className="empty">权限不足</div></Page>;
  }

  /** v2.1.93：查价结果行进商品详情要 products.view（同 Products.tsx 的 openProductDetail 口径） */
  function openProduct(productId: string) {
    if (!canViewProducts) {
      toast('没有「查看商品」权限，无法打开商品详情');
      return;
    }
    navigate(`/products/${productId}`);
  }

  return (
    <Page title="商品查价" backFallback="/" header={(
      <>
        <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} onScan={(code) => { const c = normalizeScanText(code) || code; setDraft(c); setQ(c); }} placeholder="名称 / 规格 / 条码 / 货号 / 简拼" />
        {canViewCustomers ? (
          <button type="button" className="chip" style={{ marginTop: 8 }} onClick={() => setPicking(true)}>
            <Icon name="users" size={16} />&nbsp;{customer ? `客户：${customer.name}` : '选择客户查看历史成交价'}
          </button>
        ) : null}
      </>
    )}>
      <ErrorBox error={error} />
      {loading && items.length === 0 ? <Loading /> : null}
      {!loading && items.length === 0 && !error ? <Empty text="没有匹配的商品" /> : null}
      {items.map((product) => (
        <div key={product.id} className="list-card" style={highlight === product.id ? { boxShadow: 'inset 0 0 0 2px var(--accent-2)' } : undefined}>
          <button type="button" className="row" style={{ width: '100%', textAlign: 'left', alignItems: 'flex-start' }} onClick={() => openProduct(product.id)}>
            <Thumb src={thumbUrl(product.images?.[0])} />
            <div className="grow">
              <div className="title ellipsis">{product.name}{highlight === product.id ? <span className="tag" style={{ marginLeft: 6 }}>条码命中</span> : null}</div>
              <div className="meta ellipsis">{[product.spec, product.barcode, product.skuCode].filter(Boolean).join(' · ') || ' '}</div>
              <div className="price-line">
                <span>零售 <b><Amount value={product.retailPrice} hide={hideAmounts} /></b></span>
                <span>批发 <b><Amount value={product.wholesalePrice} hide={hideAmounts} /></b></span>
                {product.purchasePrice !== undefined ? <span>进货 <Amount value={product.purchasePrice} hide={hideAmounts} /></span> : null}
              </div>
              <div className="price-line"><span>库存 {qty(product.stockQty)} {product.primaryUnit}</span>
                {product.historyMinPrice != null ? <span>历史成交 <Amount value={product.historyMinPrice} hide={hideAmounts} /> ~ <Amount value={product.historyMaxPrice ?? product.historyMinPrice} hide={hideAmounts} /></span> : null}
              </div>
            </div>
          </button>
          {canViewCustomers && customer ? (
            <div style={{ marginTop: 8, borderTop: '1px dashed var(--line)', paddingTop: 8 }}>
              {priceRows(product).length === 0 ? <div className="sub">该客户暂无成交记录</div> : priceRows(product).map((row, index) => (
                <div key={index} className="row between sub">
                  <span>{row.label || '客户价'}</span>
                  <span>
                    {row.record?.lastSalePrice != null ? <>上次 <b className="danger"><Amount value={row.record.lastSalePrice} hide={hideAmounts} /></b></> : null}
                    {row.record?.customPrice != null ? <> · 专属价 <Amount value={row.record.customPrice} hide={hideAmounts} /></> : null}
                    {row.record?.minSalePrice != null ? <> · 区间 <Amount value={row.record.minSalePrice} hide={hideAmounts} />~<Amount value={row.record.maxSalePrice ?? row.record.minSalePrice} hide={hideAmounts} /></> : null}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ))}
      {canViewCustomers && picking ? <PartyPicker kind="customer" selectedId={customer?.id} onClose={() => setPicking(false)} onPick={(party) => { setCustomer(party); setPicking(false); }} /> : null}
    </Page>
  );
}
