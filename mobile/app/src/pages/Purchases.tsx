import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, SearchBar, Amount, ErrorBox, LoadMore, Loading, KV, Field, Fab, ConfirmSheet, usePagedList } from '../components/ui.tsx';
import { LineItemsEditor, PriceInput } from '../components/LineItems.tsx';
import { OptionSheet, PartyPicker, loadAccounts, type AccountOption, type PartyOption } from '../components/pickers.tsx';
import { DocumentActions } from '../components/DocumentActions.tsx';
import { Icon } from '../components/Icon.tsx';
import { purchaseToPrintable } from '../lib/documents.ts';
import { purchaseOrderTotal, toPurchaseItemPayload, validateLines, type OrderLine } from '../lib/order-lines.ts';
import { describeError } from '../lib/api.ts';
import { PAYMENT_STATUS_LABELS, dayHeading, groupByDay, qty, quickRange, shanghaiDate } from '../lib/format.ts';
import { useOrderEntryStyle, writeOrderEntryStyle } from '../lib/app-prefs.ts';
import { WebHeadRow, WebLineRows, WebNumberInput, WebPartyCombo } from '../components/WebEntry.tsx';

interface PurchaseRow {
  id: string; orderNo: string; status: string; orderDate: string; supplierId: string; supplierName: string;
  // v2.1.91：unpaidAmount 无 sensitive.unpaidAmount 时后端整段剔除（undefined），不能当 0 渲染
  payableAmount?: number; paidAmount?: number; unpaidAmount?: number; paymentStatus: string; totalQty: number; creatorName?: string; remark?: string | null; accountId?: string | null;
  account?: { id: string; name: string } | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  items: any[];
}

export function PurchasesPage() {
  const { api, navigate, hideAmounts, can } = useApp();
  const canViewPurchases = can('purchases.view');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const [range, setRange] = useState<'' | 'today' | 'thisMonth' | 'lastMonth'>('');
  const dates = range ? quickRange(range) : { startDate: '', endDate: '' };
  const list = usePagedList<PurchaseRow>(async (page) => {
    if (!canViewPurchases) return { items: [], total: 0, totalPages: 1, extra: null };
    const data = await api.get<{ items: PurchaseRow[]; total: number; totalPages: number; summary: { payableAmount: number } }>('/api/purchases', { q, page, pageSize: 20, ...dates });
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.summary };
  }, [q, range, canViewPurchases]);
  const summary = list.extra as { payableAmount?: number } | null;
  // v2.1.91：应付/已付按 sensitive.supplierDebt（查看供应商应付）、未付按 sensitive.unpaidAmount；
  // 无权限或字段被后端剔除（undefined）时显示 ***，不渲染假 ¥0.00（hideAmounts 另行脱敏）。
  const canSeePayable = can('sensitive.supplierDebt');

  if (!canViewPurchases) {
    return <Page title="进货单" backFallback="/"><div className="empty">权限不足</div></Page>;
  }

  return (
    <Page title="进货单" backFallback="/" header={(
      <>
        <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} onScan={(code) => { setDraft(code); setQ(code); }} placeholder="单号 / 供应商 / 商品名称" />
        <div className="row" style={{ marginTop: 8, gap: 8 }}>
          {([['', '全部'], ['today', '今日'], ['thisMonth', '本月'], ['lastMonth', '上月']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`chip ${range === key ? 'active' : ''}`} onClick={() => setRange(key)}>{label}</button>
          ))}
        </div>
        <div className="summary">
          <span>共 <b>{list.total}</b> 笔</span><span className="sep" />
          <span>合计 <b>{canSeePayable && summary?.payableAmount !== undefined ? <Amount value={summary.payableAmount} hide={hideAmounts} /> : '***'}</b></span>
        </div>
      </>
    )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {groupByDay(list.items, (row) => row.orderDate).map((group) => (
        <div key={group.day}>
          <div className="day-head">{dayHeading(group.day)}</div>
          {group.rows.map((row) => (
            <button key={row.id} type="button" className="list-card" onClick={() => navigate(`/purchases/${row.id}`)}>
              <div className="row between">
                <span className="title ellipsis grow">{row.supplierName}</span>
                <span className="amount">{canSeePayable && row.payableAmount !== undefined ? <Amount value={row.payableAmount} hide={hideAmounts} /> : '***'}</span>
              </div>
              <div className="row between meta">
                <span>{row.orderNo} · {qty(row.totalQty)} 件</span>
                <span className={`tag ${row.status === 'VOIDED' ? 'gray' : row.paymentStatus === 'PAID' ? 'green' : 'red'}`}>{row.status === 'VOIDED' ? '已作废' : PAYMENT_STATUS_LABELS[row.paymentStatus]}</span>
              </div>
            </button>
          ))}
        </div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      <div style={{ height: 80 }} />
      {can('purchases.create') && <Fab label="进货" onClick={() => navigate('/purchases/new')} />}
    </Page>
  );
}

export function PurchaseDetailPage() {
  const { api, route, toast, can, hideAmounts } = useApp();
  const canViewPurchases = can('purchases.view');
  const detailBackFallback = canViewPurchases ? '/purchases' : '/';
  const id = route.params.id;
  const [order, setOrder] = useState<PurchaseRow | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmVoid, setConfirmVoid] = useState(false);
  // v2.1.91：作废防重锁——ConfirmSheet 只禁用自身确认按钮，关框重开仍可重复提交，故页面层再锁
  const [voiding, setVoiding] = useState(false);
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (!canViewPurchases) return;
    setError(null);
    try {
      const data = await api.get<{ order: PurchaseRow }>(`/api/purchases/${id}`);
      if (seq === loadSeq.current) setOrder(data.order);
    } catch (err) {
      if (seq === loadSeq.current) setError(err);
    }
  }, [api, id, canViewPurchases]);
  useEffect(() => {
    void load();
    return () => { loadSeq.current += 1; };
  }, [load]);
  const printable = useMemo(
    () => (order
      ? purchaseToPrintable(order, {
        canSeeUnitPrice: can('sensitive.purchasePrice'),
        canSeePayable: can('sensitive.supplierDebt'),
        canSeeUnpaid: can('sensitive.unpaidAmount'),
      })
      : null),
    [order, can],
  );

  if (!canViewPurchases) return <Page title="进货单" backFallback={detailBackFallback}><div className="empty">权限不足</div></Page>;
  if (error) return <Page title="进货单" backFallback={detailBackFallback}><ErrorBox error={error} onRetry={load} /></Page>;
  if (!order || !printable) return <Page title="进货单" backFallback={detailBackFallback}><Loading /></Page>;
  const voided = order.status === 'VOIDED';
  // v2.1.91：打印/导出权限与服务端 POST /api/export/pdf 的放行清单对齐
  // （sales.pdf / sales.print / finance.export / finance.view / customers.statement / purchases.view）。
  const canExportPdf = can('sales.pdf') || can('sales.print') || can('purchases.view');
  const canSeePayable = can('sensitive.supplierDebt');
  const canSeeUnpaid = can('sensitive.unpaidAmount');
  const canSeePurchasePrice = can('sensitive.purchasePrice');

  return (
    <Page title="进货单" backFallback="/purchases"
      footer={!voided ? <div style={{ width: '100%' }}><DocumentActions order={printable} kind="PURCHASE_ORDER" canPrint={canExportPdf} canPdf={canExportPdf}
        canSeeUnitPrice={canSeePurchasePrice} canSeePayable={canSeePayable} canSeeUnpaid={canSeeUnpaid} /></div> : undefined}>
      <div className={`status-banner ${voided ? 'voided' : ''}`}>
        <div className="row between"><span>应付金额</span><span className="tag" style={{ background: 'rgba(255,255,255,.25)', color: '#fff' }}>{voided ? '已作废' : PAYMENT_STATUS_LABELS[order.paymentStatus]}</span></div>
        <div className="big">{canSeePayable && order.payableAmount !== undefined ? <Amount value={order.payableAmount} hide={hideAmounts} /> : '***'}</div>
        <div className="sub" style={{ color: 'rgba(255,255,255,.9)' }}>{order.orderNo}</div>
      </div>
      <section className="card">
        <KV k="供应商" v={order.supplierName} />
        <KV k="单据日期" v={shanghaiDate(order.orderDate)} />
        <KV k="制单人" v={order.creatorName || '—'} />
        {order.account ? <KV k="结算账户" v={order.account.name} /> : null}
        <KV k="已付" v={canSeePayable && order.paidAmount !== undefined ? <Amount value={order.paidAmount} hide={hideAmounts} /> : '***'} />
        <KV k="未付" v={canSeeUnpaid && order.unpaidAmount !== undefined ? <Amount value={order.unpaidAmount} hide={hideAmounts} /> : '***'} />
        {order.remark ? <KV k="备注" v={order.remark} /> : null}
      </section>
      <section className="card">
        <div className="card-title">商品明细 <small>{qty(order.totalQty)} 件</small></div>
        {order.items.map((item) => (
          <div key={item.id} className="option">
            <div className="grow">
              <div>{item.productName}</div>
              <div className="sub">{[item.spec, item.barcode].filter(Boolean).join(' · ')}</div>
              <div className="sub">
                {qty(item.qty)} {item.unit}
                {item.unitPrice !== undefined && item.unitPrice !== null
                  ? <> × <Amount value={item.unitPrice} hide={hideAmounts} /></>
                  : null}
              </div>
            </div>
            <span className="num">{item.amount !== undefined && item.amount !== null ? <Amount value={item.amount} hide={hideAmounts} /> : '—'}</span>
          </div>
        ))}
      </section>
      {!voided && can('purchases.void') ? <button type="button" className="btn danger block" style={{ marginTop: 14 }} disabled={voiding} onClick={() => setConfirmVoid(true)}>作废进货单</button> : null}
      <div style={{ height: 24 }} />
      {confirmVoid ? (
        <ConfirmSheet title="作废进货单" danger confirmText="确认作废" onClose={() => setConfirmVoid(false)}
          message={`作废后将回滚该单入库库存与应付，确定作废 ${order.orderNo} 吗？`}
          onConfirm={async () => {
            if (voiding) return;
            setVoiding(true);
            try { await api.patch(`/api/purchases/${order.id}`, { action: 'void' }); toast('已作废'); setConfirmVoid(false); void load(); }
            catch (err) { toast(describeError(err, '作废失败')); }
            finally { setVoiding(false); }
          }} />
      ) : null}
    </Page>
  );
}

export function PurchaseEditorPage() {
  const { api, route, navigate, back, toast, hideAmounts, can } = useApp();
  // v2.1.91：移动端只有 /purchases/new（新建）走本页、无编辑已有采购单的路由，
  // 故入口按 purchases.create 门控（与后端 POST /api/purchases 一致），不涉及 purchases.edit。
  const canCreate = can('purchases.create');
  // v2.1.93：保存成功后跳单据详情（GET /api/purchases/:id）要 purchases.view；只有建单权限的员工
  // 旧代码会被直接送进 403 页面。无权限时保存后回首页，紧凑样式的「返回列表」也不显示。
  const canViewPurchases = can('purchases.view');
  const canViewSuppliers = can('suppliers.view');
  const [supplier, setSupplier] = useState<PartyOption | null>(() => {
    const id = route.query.get('supplierId');
    return id ? { id, name: route.query.get('supplierName') || '' } : null;
  });
  const [orderDate, setOrderDate] = useState(shanghaiDate());
  const [lines, setLines] = useState<OrderLine[]>([]);
  const [paid, setPaid] = useState(0);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [remark, setRemark] = useState('');
  const [sheet, setSheet] = useState<'' | 'supplier' | 'account' | 'leave' | 'leave-list'>('');
  const [dirty, setDirty] = useState(false);
  const updateLines: typeof setLines = (updater) => { setDirty(true); setLines(updater); };
  const [saving, setSaving] = useState(false);
  // v2.1.96：保存的同步闩（同一 tick 连点两下会建出两张进货单，库存入库两次）
  const savingRef = useRef(false);
  const [formSeq, setFormSeq] = useState(0);
  const entryStyle = useOrderEntryStyle();
  // v2.1.93：逐行 round2 后累加（purchaseOrderTotal），与后端 payableAmount 同口径，消除 ±0.01 尾差
  const total = useMemo(() => purchaseOrderTotal(lines), [lines]);

  useEffect(() => {
    if (!canCreate) return;
    void loadAccounts(api).then((list) => { setAccounts(list); setAccountId(list.find((item) => item.isDefault)?.id || list[0]?.id || null); });
  }, [api, canCreate]);

  async function save() {
    if (savingRef.current) return;
    if (!canCreate) { toast('权限不足'); return; }
    if (!supplier) { toast('请选择供应商'); return; }
    const invalid = validateLines(lines);
    if (invalid) { toast(invalid); return; }
    if (paid > total + 0.005) { toast('实付金额不能超过应付金额'); return; }
    if (paid > 0 && !accountId) { toast('请选择结算账户'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const data = await api.post<{ order: { id: string } }>('/api/purchases', {
        supplierId: supplier.id, orderDate, paidAmount: paid, accountId: paid > 0 ? accountId : null, remark: remark || null,
        items: lines.map(toPurchaseItemPayload),
      });
      toast('进货单已保存，库存已入库');
      // v2.1.93：无 purchases.view 时不能跳详情（会 403），回首页
      if (!canViewPurchases) { navigate('/', undefined, { replace: true }); return; }
      navigate(`/purchases/${data.order.id}`, undefined, { replace: true });
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const purchaseBackFallback = canViewPurchases ? '/purchases' : '/';

  if (!canCreate) {
    return <Page title="进货单" plain backFallback={purchaseBackFallback}><div className="empty">权限不足</div></Page>;
  }

  if (entryStyle === 'compact') {
    // v2.1.20：紧凑 = 整页复刻服务器手机网页「新增进货入库单」（PurchasesView ≤767px）
    return (
      <Page title="新增进货入库单" plain backFallback={purchaseBackFallback} className="web-entry"
        onBack={() => (dirty ? setSheet('leave') : back(purchaseBackFallback))}
        footer={(
          <div className="we-actionbar" data-mobile-actionbar>
            <div className="we-actions two">
              <button type="button" className="we-btn" onClick={() => { setLines(() => []); setPaid(0); setRemark(''); setDirty(false); setFormSeq((n) => n + 1); }}>清空</button>
              <button type="button" className="we-btn solid" disabled={saving} onClick={save}>{saving ? '保存中...' : '确认入库'}</button>
            </div>
          </div>
        )}>
        <div className="we-top">
          <div className="we-hint">单价自动带出商品「进货价」，保存后自动更新库存、最新进货价与移动加权成本</div>
          <div className="we-links">
            {canViewPurchases ? <button type="button" onClick={() => (dirty ? setSheet('leave-list') : navigate('/purchases'))}><Icon name="doc" size={14} />返回列表</button> : null}
            <button type="button" onClick={() => writeOrderEntryStyle('classic')}>切换经典样式</button>
          </div>
        </div>
        <div className="we-head">
          <WebHeadRow label="供应商" required stack>
            {canViewSuppliers ? (
              <WebPartyCombo kind="supplier" value={supplier} placeholder="搜索全部供应商..." onPick={(p) => { setSupplier(p); setDirty(true); }} />
            ) : (
              <span className="we-input ro">{supplier?.name || '无供应商档案权限'}</span>
            )}
          </WebHeadRow>
          {supplier && supplier.payableBalance !== undefined ? (
            <div className="we-head-tag"><span className="we-tag">当前应付欠款：<Amount value={supplier.payableBalance} hide={hideAmounts} /></span></div>
          ) : null}
          <WebHeadRow label="单据日期">
            <input type="date" className="we-input" aria-label="单据日期" value={orderDate} onChange={(e) => { setOrderDate(e.target.value); setDirty(true); }} />
          </WebHeadRow>
        </div>
        <WebLineRows key={formSeq} lines={lines} setLines={updateLines} mode="purchase" source="purchase" priceLabel="进货价" showIndex />
        <div className="we-settle">
          {/* v2.1.93：宽屏/网页风格录入分支也要走 <Amount>，与紧凑分支（第 262、272 行）同口径，
              否则隐藏金额后这里仍印出真实金额。 */}
          <div className="we-receivable"><span>本单应付</span><b className="num"><Amount value={total} hide={hideAmounts} /></b></div>
          <div className="we-pay">
            <span className="we-pay-label">本次实付</span>
            <WebNumberInput className="we-input num" ariaLabel="本次实付" placeholder="留空即 0（全额挂应付账款）" value={paid || null} onChange={(v) => { setPaid(v ?? 0); setDirty(true); }} />
            <select className="we-input" aria-label="结算账户" value={accountId || ''} onChange={(e) => { setAccountId(e.target.value || null); setDirty(true); }}>
              {accounts.length === 0 ? <option value="">无结算账户</option> : null}
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            <button type="button" className="we-link" onClick={() => { setPaid(total); setDirty(true); }}>填入全额</button>
          </div>
          <div className="we-remark"><span>备注</span>
            <input className="we-input" value={remark} placeholder="请输入进货备注（如批次号、物流信息等）" onChange={(e) => { setRemark(e.target.value); setDirty(true); }} />
          </div>
        </div>
        <div style={{ height: 12 }} />
        {sheet === 'leave' || sheet === 'leave-list' ? (
          <ConfirmSheet title="放弃编辑" message="当前进货单尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setSheet('')}
            onConfirm={() => { const goList = sheet === 'leave-list'; setSheet(''); if (goList) navigate('/purchases'); else back(purchaseBackFallback); }} />
        ) : null}
      </Page>
    );
  }

  return (
    <Page title="进货单" plain backFallback={purchaseBackFallback}
      onBack={() => (dirty ? setSheet('leave') : back(purchaseBackFallback))}
      footer={(
        <>
          <div className="grow"><div className="sub">共 {lines.length} 种</div><div className="totals"><span className="sum num"><Amount value={total} hide={hideAmounts} /></span></div></div>
          <button type="button" className="btn primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存入库'}</button>
        </>
      )}>
      <div className="form">
        <Field label="供应商" required onClick={canViewSuppliers ? () => setSheet('supplier') : undefined}><span className="value ellipsis">{supplier?.name || <span className="muted">{canViewSuppliers ? '请选择供应商' : '无供应商档案权限'}</span>}</span></Field>
        <Field label="单据日期"><input type="date" value={orderDate} onChange={(e) => { setOrderDate(e.target.value); setDirty(true); }} /></Field>
      </div>
      <LineItemsEditor lines={lines} setLines={updateLines} mode="purchase" source="purchase" priceLabel="进货价" />
      <div className="form">
        <Field label="应付金额"><span className="value num danger" style={{ fontWeight: 700 }}><Amount value={total} hide={hideAmounts} /></span></Field>
        <Field label="本单实付"><PriceInput value={paid} onChange={(v) => { setPaid(v); setDirty(true); }} /><button type="button" className="chip" style={{ flex: 'none' }} onClick={() => { setPaid(total); setDirty(true); }}>全额</button></Field>
        {paid > 0 ? <Field label="结算账户" onClick={() => setSheet('account')}><span className="value">{accounts.find((a) => a.id === accountId)?.name || <span className="muted">请选择</span>}</span></Field> : null}
        <Field label="备注"><input value={remark} onChange={(e) => { setRemark(e.target.value); setDirty(true); }} placeholder="选填" /></Field>
      </div>
      <div style={{ height: 20 }} />
      {sheet === 'supplier' && canViewSuppliers ? <PartyPicker kind="supplier" selectedId={supplier?.id} onClose={() => setSheet('')} onPick={(party) => { setSupplier(party); setDirty(true); setSheet(''); }} /> : null}
      {sheet === 'account' ? <OptionSheet title="选择结算账户" value={accountId} onClose={() => setSheet('')} options={accounts.map((a) => ({ value: a.id, label: a.name }))} onPick={(v) => { setAccountId(v); setDirty(true); }} /> : null}
      {sheet === 'leave' ? (
        <ConfirmSheet title="放弃编辑" message="当前进货单尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setSheet('')}
          onConfirm={() => { setSheet(''); back(purchaseBackFallback); }} />
      ) : null}
    </Page>
  );
}
