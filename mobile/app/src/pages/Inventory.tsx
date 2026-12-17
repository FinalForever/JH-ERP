import { useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, ErrorBox, LoadMore, Fab, ScanButton, StickyBar, usePagedList, ConfirmSheet } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { PriceInput, useScanAdd } from '../components/LineItems.tsx';
import { ProductPicker } from '../components/pickers.tsx';
import { describeError } from '../lib/api.ts';
import { qty, shanghaiDate, shanghaiTime } from '../lib/format.ts';
import type { OrderLine } from '../lib/order-lines.ts';
import { stocktakeScanDelta } from '../lib/order-lines.ts';

interface StocktakeOrder {
  id: string; orderNo: string; orderDate: string; operatorName?: string; remark?: string | null;
  items: Array<{ id: string; productName: string; spec?: string | null; bookQty?: number; actualQty: number; diffQty: number }>;
}

export function StocktakeListPage() {
  const { api, navigate, can } = useApp();
  // v2.1.93：盘点列表读的是 GET /api/inventory?tab=stocktakes（要 `inventory.view`），而新建盘点
  // POST /api/inventory 只要 `inventory.stocktake`。只有盘点权限、没有库存查看权限的员工旧代码进页
  // 就是一串 403，现在不发请求、直接说明「只可新建盘点」。
  const canViewInventory = can('inventory.view');
  const canStocktake = can('inventory.stocktake');
  const list = usePagedList<StocktakeOrder>(async (page) => {
    if (!canViewInventory) return { items: [], total: 0, totalPages: 1 };
    const data = await api.get<{ items: StocktakeOrder[]; total: number; totalPages: number }>('/api/inventory', { tab: 'stocktakes', page, pageSize: 20 });
    return { items: data.items, total: data.total, totalPages: data.totalPages };
  }, [canViewInventory]);
  if (!canViewInventory && !canStocktake) {
    return <Page title="盘点" backFallback="/functions"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="盘点" backFallback="/functions">
      <ErrorBox error={list.error} onRetry={list.reload} />
      {!canViewInventory ? <div className="sub">没有「查看库存」权限，无法查看历史盘点单（仍可新建盘点）</div> : null}
      {list.items.map((order) => {
        const gain = order.items.filter((item) => Number(item.diffQty) > 0).length;
        const loss = order.items.filter((item) => Number(item.diffQty) < 0).length;
        return (
          <div key={order.id} className="list-card">
            <div className="row between"><span className="title">{order.orderNo}</span><span className="sub">{shanghaiDate(order.orderDate)} {shanghaiTime(order.orderDate)}</span></div>
            <div className="meta">盘点 {order.items.length} 个商品 · 盘盈 {gain} · 盘亏 {loss}{order.operatorName ? ` · ${order.operatorName}` : ''}</div>
            {order.items.slice(0, 3).map((item) => (
              <div key={item.id} className="row between sub" style={{ marginTop: 4 }}>
                <span className="ellipsis grow">{item.productName}{item.spec ? `（${item.spec}）` : ''}</span>
                <span className={Number(item.diffQty) < 0 ? 'danger' : 'ok'}>{Number(item.diffQty) > 0 ? '+' : ''}{qty(item.diffQty)}</span>
              </div>
            ))}
          </div>
        );
      })}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      <div style={{ height: 80 }} />
      {canStocktake && <Fab label="新建盘点" onClick={() => navigate('/stocktake/new')} />}
    </Page>
  );
}

interface CountLine { key: string; productId: string; variantId: string | null; name: string; spec: string; barcode: string; bookQty: number; actualQty: number; unit: string }

/** 新建盘点：扫码 / 选商品逐个录入实盘数量，提交后服务器按差异生成盘盈盘亏流水。 */
export function StocktakeEditorPage() {
  const { api, navigate, back, toast, can } = useApp();
  // v2.1.93：选品（ProductPicker source="products"）与扫码解析（resolveBarcode source="products"）都读
  // GET /api/products，要 `products.view`；没有这个权限时藏起来，不留点了就 403 的入口。
  const canViewProducts = can('products.view');
  const [lines, setLines] = useState<CountLine[]>([]);
  const [remark, setRemark] = useState('');
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  /** v2.1.95：提交盘点的同步防重入闩。`saving` 是异步 state，同一 tick 内连点「确认提交」
   *  会发两次 POST，同一批差异被调两遍（库存先加后加倍）。 */
  const submitRef = useRef(false);

  function addFromLine(line: OrderLine, fromScan = false) {
    // v2.1.91：扫码命中辅单位条码时按 `unitRate` 换算成主单位累加（1 箱 = 24 瓶则 +24），
    // 手动从「选择商品」加入仍按 +1 主单位。
    setDirty(true);
    const delta = fromScan ? stocktakeScanDelta(line.unitRate) : 1;
    setLines((prev) => {
      const index = prev.findIndex((item) => item.productId === line.productId && (item.variantId || '') === (line.variantId || ''));
      if (index >= 0) {
        const next = [...prev];
        next[index] = { ...next[index], actualQty: Math.round((next[index].actualQty + delta) * 100) / 100 };
        toast(`${line.productName} 实盘 +${qty(delta)} ${next[index].unit}`);
        return next;
      }
      return [{ key: line.key, productId: line.productId, variantId: line.variantId, name: line.productName, spec: line.spec, barcode: line.barcode, bookQty: Number(line.stockQty ?? 0), actualQty: delta, unit: line.unitOptions[0]?.unit || line.unit }, ...prev];
    });
  }
  const scan = useScanAdd({ source: 'products', mode: 'purchase', onAdd: (line) => addFromLine(line, true) });

  async function submit() {
    if (submitRef.current) return;
    submitRef.current = true;
    setSaving(true);
    try {
      await api.post('/api/inventory', { remark: remark || null, items: lines.map((line) => ({ productId: line.productId, variantId: line.variantId, actualQty: Math.round(line.actualQty * 100) / 100 })) });
      toast('盘点完成，库存已调整');
      navigate('/stocktake', undefined, { replace: true });
    } catch (err) {
      toast(describeError(err, '提交失败'));
    } finally {
      submitRef.current = false;
      setSaving(false);
      setConfirm(false);
    }
  }

  const diffCount = lines.filter((line) => Math.abs(line.actualQty - line.bookQty) > 0.0001).length;
  // v2.1.91：编辑页入口门禁（与列表页 Fab 同口径）；hooks 已全部执行、无数据加载 effect，
  // 无权限直接渲染提示，不渲染表单/扫码/提交入口
  const stocktakeFallback = can('inventory.view') ? '/stocktake' : '/';
  if (!can('inventory.stocktake')) {
    return <Page title="新建盘点" plain backFallback={stocktakeFallback}><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="新建盘点" plain backFallback={stocktakeFallback}
      onBack={() => (dirty ? setConfirmLeave(true) : back(stocktakeFallback))}
      footer={(
        <>
          <div className="grow sub">已录 {lines.length} 个商品，差异 {diffCount} 个</div>
          <button type="button" className="btn primary" disabled={!lines.length || saving} onClick={() => setConfirm(true)}>提交盘点</button>
        </>
      )}>
      <StickyBar>
        {canViewProducts ? (
          <>
            <button type="button" className="btn blue" onClick={() => setPicking(true)}><Icon name="plus" size={18} />选择商品</button>
            <ScanButton className="btn primary" label="扫码盘点" onScan={scan.handleCode} prompt="扫描商品条码，每扫一次实盘 +1" />
          </>
        ) : (
          <span className="sub">没有「查看商品」权限，无法选品或扫码添加商品</span>
        )}
      </StickyBar>
      <p className="sub" style={{ margin: '8px 4px' }}>扫主单位条码每扫一次实盘 +1，扫辅单位条码按换算率折算成主单位累加；也可直接修改实盘数量。</p>
      {lines.map((line) => {
        const diff = Math.round((line.actualQty - line.bookQty) * 100) / 100;
        return (
          <div key={line.key} className="line-item">
            <div className="row">
              <div className="grow">
                <div className="name ellipsis">{line.name}</div>
                <div className="sub">{[line.spec, line.barcode].filter(Boolean).join(' · ') || ' '}</div>
              </div>
              <button type="button" className="icon-btn" aria-label="删除" onClick={() => { setDirty(true); setLines((prev) => prev.filter((item) => item.key !== line.key)); }}><Icon name="trash" size={18} className="muted" /></button>
            </div>
            <div className="line-grid">
              <div><label>账面库存</label><input value={`${qty(line.bookQty)} ${line.unit}`} readOnly /></div>
              <div><label>实盘数量</label><PriceInput value={line.actualQty} onChange={(value) => { setDirty(true); setLines((prev) => prev.map((item) => (item.key === line.key ? { ...item, actualQty: value } : item))); }} /></div>
              <div><label>盈亏</label><input value={`${diff > 0 ? '+' : ''}${qty(diff)}`} readOnly className={diff < 0 ? 'danger' : diff > 0 ? 'ok' : ''} /></div>
            </div>
          </div>
        );
      })}
      {lines.length === 0 ? <div className="empty">扫码或选择商品开始盘点</div> : null}
      <div className="form"><div className="field"><span className="label">备注</span><input value={remark} onChange={(e) => { setRemark(e.target.value); setDirty(true); }} placeholder="选填" /></div></div>
      {picking && canViewProducts ? <ProductPicker source="products" title="选择盘点商品" onClose={() => setPicking(false)} onPick={(product, variant, code, unit) => addFromLine(scan.make(product, variant, unit), Boolean(code))} /> : null}
      {scan.variantSheet}
      {confirm ? <ConfirmSheet title="提交盘点" confirmText="确认提交" onClose={() => setConfirm(false)} onConfirm={submit}
        message={`共 ${lines.length} 个商品，其中 ${diffCount} 个有差异。提交后将按实盘数量直接调整库存，确定提交吗？`} /> : null}
      {confirmLeave ? <ConfirmSheet title="放弃盘点" danger confirmText="放弃" message="当前盘点尚未提交，确定放弃吗？" onClose={() => setConfirmLeave(false)} onConfirm={() => { setConfirmLeave(false); back(stocktakeFallback); }} /> : null}
    </Page>
  );
}

interface AlertRow { id: string; name: string; sku_code?: string | null; spec?: string | null; primary_unit: string; stock_qty: number; min_stock: number }

export function StockAlertsPage() {
  const { api, navigate, toast, can } = useApp();
  // v2.1.93：预警页本身只要 inventory.view，但商品详情要 products.view；旧代码无条件跳 /products/:id，
  // 只有库存权限的员工点进去就是 403
  const canViewInventory = can('inventory.view');
  const canViewProducts = can('products.view');
  function openProductDetail(productId: string) {
    if (!canViewProducts) {
      toast('没有「查看商品」权限，无法打开商品详情');
      return;
    }
    navigate(`/products/${productId}`);
  }
  const list = usePagedList<AlertRow>(async (page) => {
    if (!canViewInventory) return { items: [], total: 0, totalPages: 1 };
    const data = await api.get<{ items: AlertRow[]; total: number; totalPages: number }>('/api/inventory', { tab: 'alerts', page, pageSize: 50 });
    return { items: data.items, total: data.total, totalPages: data.totalPages };
  }, [canViewInventory]);
  if (!canViewInventory) {
    return <Page title="库存预警" backFallback="/functions"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="库存预警" backFallback="/functions" header={<div className="summary"><span>低于预警值的商品 <b className="danger">{list.total}</b> 个</span></div>}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {list.items.map((row) => (
        <button key={row.id} type="button" className="list-card" onClick={() => openProductDetail(row.id)}>
          <div className="row between"><span className="title ellipsis grow">{row.name}</span><span className="danger" style={{ fontWeight: 700 }}>{qty(row.stock_qty)} {row.primary_unit}</span></div>
          <div className="row between meta"><span>{[row.spec, row.sku_code].filter(Boolean).join(' · ') || ' '}</span><span>预警值 {qty(row.min_stock)}</span></div>
        </button>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      <div style={{ height: 70 }} />
      {can('purchases.create') && <Fab label="去进货" icon="truck" onClick={() => navigate('/purchases/new')} />}
    </Page>
  );
}
