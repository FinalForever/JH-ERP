import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Field, Loading, ErrorBox, Switch, ConfirmSheet, Amount } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { LineItemsEditor, PriceInput } from '../components/LineItems.tsx';
import { OptionSheet, PartyPicker, loadAccounts, loadUsers, type AccountOption, type PartyOption, type UserOption } from '../components/pickers.tsx';
import { getUnitOptions, newLineKey, resolveDiscountPercent, salesTotals, toSalesItemPayload, validateLines, type OrderLine, type UnitOption } from '../lib/order-lines.ts';
import { describeError } from '../lib/api.ts';
import { money, shanghaiDate } from '../lib/format.ts';
import { useOrderEntryStyle, writeOrderEntryStyle } from '../lib/app-prefs.ts';
import { WebHeadRow, WebLineRows, WebNumberInput, WebPartyCombo } from '../components/WebEntry.tsx';

type OrderType = 'SALE' | 'RETURN' | 'QUOTE';
const TYPE_TITLES: Record<OrderType, string> = { SALE: '销售单', RETURN: '销售退货单', QUOTE: '报价单' };
const TYPE_CREATE_PERMISSIONS: Record<OrderType, string> = { SALE: 'sales.create', RETURN: 'sales.return.create', QUOTE: 'sales.quote.create' };

interface ExistingOrder {
  id: string; orderNo: string; orderType: OrderType; status: string; orderDate: string; updatedAt: string;
  customerId: string; customerName: string; salespersonId: string | null; salespersonName: string;
  discountPercent: number; freightAmount: number; receivedAmount: number; accountId: string | null; remark: string | null;
  customer?: { isDefaultWalkIn?: boolean } | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  items: any[];
}

/** 已保存单据明细 → 可编辑明细行（保留历史单位，按当前商品档案提供可选单位）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lineFromOrderItem(item: any, enableMultiUnit = true): OrderLine {
  const product = item.product || {};
  const variant = (product.variants || []).find((v: { id?: string }) => v.id === item.variantId) || null;
  let unitOptions: UnitOption[] = getUnitOptions({ id: item.productId, name: item.productName, ...product }, variant, enableMultiUnit);
  const rate = Number(item.unitRate) || 1;
  if (!unitOptions.some((option) => option.unit === item.unit && Math.abs(option.rate - rate) < 0.0001)) unitOptions = [...unitOptions, { unit: item.unit, rate }];
  return {
    key: newLineKey(), productId: item.productId, variantId: item.variantId || null, productName: item.productName, spec: item.spec || '',
    skuCode: item.skuCode || '', barcode: item.barcode || '', unit: item.unit, unitRate: rate, unitOptions,
    basePrice: Number(item.unitPrice) / rate, priceFromCustomer: true, qty: Number(item.qty), unitPrice: Number(item.unitPrice),
    discountPercent: Number(item.discountPercent ?? 100), stockQty: null, remark: item.remark || '', image: product.images?.[0] || null,
  };
}

export function SalesEditorPage() {
  const { api, route, navigate, back, user, settings, toast, can, hideAmounts } = useApp();
  const editId = route.params.id || null;
  const initialType = (route.query.get('type') as OrderType) || 'SALE';
  const requestedType: OrderType = ['SALE', 'RETURN', 'QUOTE'].includes(initialType) ? initialType : 'SALE';
  // v2.2.11：后端 POST /api/sales 对三种单据类型都先校验 `sales.create`，再叠 RETURN/QUOTE 的细分权限；
  // 旧代码只按细分权限过滤，只有 `sales.return.create` / `sales.quote.create` 的账号能打开开单页、
  // 填完一整个单子保存时才 403。与 lib 端 SalesOrderEditor 保持同一口径。
  const canCreateAny = can('sales.create');
  const allowedTypes = canCreateAny ? (['SALE', 'RETURN', 'QUOTE'] as const).filter((t) => can(TYPE_CREATE_PERMISSIONS[t])) : [];
  const [orderType, setOrderType] = useState<OrderType>(editId || allowedTypes.includes(requestedType) ? requestedType : allowedTypes[0] || requestedType);
  const [customer, setCustomer] = useState<PartyOption | null>(null);
  const [orderDate, setOrderDate] = useState(shanghaiDate());
  const [salesperson, setSalesperson] = useState<{ id: string; name: string } | null>(user ? { id: user.id, name: user.name } : null);
  const [lines, setLinesState] = useState<OrderLine[]>([]);
  const [discountPercent, setDiscountPercent] = useState(100);
  const [freight, setFreight] = useState(0);
  const [received, setReceived] = useState<number | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [remark, setRemark] = useState('');
  const [existing, setExisting] = useState<ExistingOrder | null>(null);
  const [loading, setLoading] = useState(Boolean(editId));
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  // v2.1.96：保存的同步闩。`saving` 是 state，setState 要等下一次渲染——双击/回车连发能在同一个 tick
  // 里进两次 save()，同一张单会 POST 两遍（库存与欠款各扣/加一次）。
  const savingRef = useRef(false);
  const [sheet, setSheet] = useState<'' | 'type' | 'customer' | 'salesperson' | 'account' | 'leave' | 'leave-sales'>('');
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [users, setUsers] = useState<UserOption[]>([]);
  const [dirty, setDirty] = useState(false);
  const [continueAfterSave, setContinueAfterSave] = useState(false);
  const [formSeq, setFormSeq] = useState(0);
  const entryStyle = useOrderEntryStyle();
  const setLines = (updater: (prev: OrderLine[]) => OrderLine[]) => { setDirty(true); setLinesState(updater); };

  // v2.2.06：三个拉取 effect 统一的前置校验——没权限就不发请求。
  // 改单页要同时有 sales.edit 与 sales.view（GET /api/sales/[id] 与 PUT 各要一个），
  // 新单页要有任一开单权限（sales.create + 对应类型细分权限）
  const canAccessEditor = editId ? can('sales.edit') && can('sales.view') : allowedTypes.length > 0;
  const canViewCustomers = can('customers.view');
  const canViewQuickPrice = can('sales.quickPrice.view');

  useEffect(() => {
    if (!canAccessEditor) return;
    void loadAccounts(api).then((list) => {
      setAccounts(list);
      setAccountId((current) => current || list.find((item) => item.isDefault)?.id || list[0]?.id || null);
    });
    void loadUsers(api).then(setUsers);
  }, [api, canAccessEditor]);

  // 新单：从客户页进入时带出该客户；否则默认零售客户（零售散客）
  useEffect(() => {
    if (!canAccessEditor) return;
    if (editId) return;
    const presetId = route.query.get('customerId');
    if (presetId) {
      setCustomer({
        id: presetId,
        name: route.query.get('customerName') || '',
        isDefaultWalkIn: route.query.get('walkIn') === '1',
      });
      return;
    }
    // v2.2.06：默认零售客户是 GET /api/customers（要 customers.view）；
    // 只有开单权限、没有客户查看权限的员工一进开单页就是一个 403。
    if (!canViewCustomers) return;
    void api.get<{ items: PartyOption[] }>('/api/customers', { page: 1, pageSize: 20, sort: 'picker' }).then((data) => {
      const walkIn = (data.items || []).find((item) => item.isDefaultWalkIn);
      if (walkIn) setCustomer((current) => current || walkIn);
    }).catch(() => undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, editId, canAccessEditor, canViewCustomers]);

  useEffect(() => {
    if (!canAccessEditor) return;
    if (!editId) return;
    let alive = true;
    void (async () => {
      try {
        const data = await api.get<{ order: ExistingOrder }>(`/api/sales/${editId}`);
        if (!alive) return;
        const order = data.order;
        setExisting(order);
        setOrderType(order.orderType);
        setCustomer({ id: order.customerId, name: order.customerName, isDefaultWalkIn: order.customer?.isDefaultWalkIn });
        setOrderDate(shanghaiDate(order.orderDate));
        setSalesperson(order.salespersonId ? { id: order.salespersonId, name: order.salespersonName } : null);
        setLinesState(order.items.map((item) => lineFromOrderItem(item, settings?.enableMultiUnit !== false)));
        // v2.1.90：0% 是合法折扣（整单免单），不能被 `|| 100` 改回 100%；
        // v2.1.91：`Number.isFinite(Number(null))` 为 true，旧字段缺失时会被读成 0%（整单免单），改走统一解析
        setDiscountPercent(resolveDiscountPercent(order.discountPercent));
        setFreight(Number(order.freightAmount) || 0);
        setReceived(Number(order.receivedAmount) || 0);
        setAccountId(order.accountId);
        setRemark(order.remark || '');
      } catch (err) {
        if (alive) setLoadError(err);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [api, editId, canAccessEditor, settings?.enableMultiUnit]);

  const showDiscount = settings?.enableLineDiscount !== false;
  const totals = useMemo(() => salesTotals(lines, { orderType, discountPercent, freightAmount: freight, enableLineDiscount: showDiscount, roundingRule: settings?.roundingRule }),
    [lines, orderType, discountPercent, freight, showDiscount, settings?.roundingRule]);
  const walkInSale = Boolean(customer?.isDefaultWalkIn) && orderType === 'SALE';
  // v2.1.93：保存后跳 /sales/:id 要 sales.view；无权限时不能把人送进 403 页面
  const canViewSales = can('sales.view');
  const autoReceived = orderType === 'QUOTE' ? 0 : walkInSale || settings?.defaultFullPayment ? totals.receivable : 0;
  const receivedAmount = orderType === 'QUOTE' ? 0 : walkInSale ? totals.receivable : received ?? autoReceived;
  const receivedLabel = orderType === 'RETURN' ? '本单退款' : '本单实收';

  /** 网页同款「清空」/ 连续开单：保留客户与业务员，清空明细与结算。 */
  function resetForm() {
    setLinesState([]);
    setDiscountPercent(100);
    setFreight(0);
    setReceived(null);
    setRemark('');
    setDirty(false);
    setFormSeq((n) => n + 1);
  }

  async function save(status: 'COMPLETED' | 'DRAFT', print = false) {
    if (savingRef.current) return;
    if (!customer) { toast('请选择客户'); return; }
    const invalid = validateLines(lines);
    if (invalid) { toast(invalid); return; }
    if (receivedAmount > totals.receivable + 0.005) { toast(orderType === 'RETURN' ? '退款金额不能超过应退金额' : '实收金额不能超过应收金额'); return; }
    if (status === 'COMPLETED' && orderType !== 'QUOTE' && receivedAmount > 0 && !accountId) { toast('请选择结算账户'); return; }
    savingRef.current = true;
    setSaving(true);
    const payload = {
      orderType, status, orderDate, customerId: customer.id,
      salespersonId: salesperson?.id || null, salespersonName: salesperson?.name || undefined,
      discountPercent, freightAmount: freight, receivedAmount: Math.round(receivedAmount * 100) / 100,
      accountId: orderType === 'QUOTE' ? null : accountId, remark: remark || null,
      items: lines.map((line) => toSalesItemPayload(line, showDiscount)),
    };
    try {
      const data = editId
        ? await api.put<{ order: { id: string } }>(`/api/sales/${editId}`, { ...payload, expectedUpdatedAt: existing?.updatedAt })
        : await api.post<{ order: { id: string } }>('/api/sales', payload);
      setDirty(false);
      toast(editId ? '单据已保存' : status === 'DRAFT' ? '已存为草稿' : '开单成功');
      if (!editId && continueAfterSave && !print && status === 'COMPLETED') { resetForm(); return; }
      // v2.1.93：只有建单权限、没有 sales.view 的员工，存完不能跳详情（403）；新单清空表单、改单回首页
      if (!canViewSales) {
        if (!editId) resetForm();
        else back('/');
        return;
      }
      navigate(`/sales/${data.order.id}`, print && status === 'COMPLETED' ? { print: 1 } : undefined, { replace: true });
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const title = (
    <button type="button" className="row" style={{ justifyContent: 'center', width: '100%' }} onClick={() => !editId && setSheet('type')}>
      {editId ? `编辑${TYPE_TITLES[orderType]}` : TYPE_TITLES[orderType]}{!editId ? <Icon name="down" size={16} /> : null}
    </button>
  );

  const typeOptions: Array<{ value: OrderType; label: string; sub?: string }> = ([
    { value: 'SALE', label: '销售单' }, { value: 'RETURN', label: '销售退货单' }, { value: 'QUOTE', label: '报价单', sub: '不扣库存、不产生欠款' },
  ] as Array<{ value: OrderType; label: string; sub?: string }>).filter((option) => allowedTypes.includes(option.value));
  const salesFallback = can('sales.view') ? '/sales' : '/';
  const handleBack = () => {
    if (dirty) {
      setSheet('leave');
    } else {
      back(salesFallback);
    }
  };
  if (editId ? !(can('sales.edit') && can('sales.view')) : allowedTypes.length === 0) {
    return <Page title={editId ? '编辑单据' : TYPE_TITLES[orderType]} backFallback={salesFallback}><div className="empty">权限不足</div></Page>;
  }
  if (loading) return <Page title="编辑单据" backFallback={salesFallback}><Loading /></Page>;
  if (loadError) return <Page title="编辑单据" backFallback={salesFallback}><ErrorBox error={loadError} /></Page>;

  if (entryStyle === 'compact') {
    // v2.1.20：紧凑 = 整页复刻服务器手机网页开单（SalesOrderEditor ≤767px）
    const isQuote = orderType === 'QUOTE';
    const pageTitle = editId ? `修改单据 (${existing?.orderNo || ''})` : orderType === 'SALE' ? '新增销售单' : orderType === 'RETURN' ? '新增销售退货单' : '新增报价单';
    return (
      <Page title={pageTitle} plain className="web-entry" backFallback={salesFallback} onBack={handleBack}
        right={dirty ? <button type="button" className="sub" onClick={() => setSheet('leave')}>放弃</button> : undefined}
        footer={(
          <div className="we-actionbar" data-mobile-actionbar>
            {!editId ? (
              <label className="we-continue"><input type="checkbox" checked={continueAfterSave} onChange={(e) => setContinueAfterSave(e.target.checked)} /><span>连续开单</span></label>
            ) : null}
            <div className="we-actions">
              <button type="button" className="we-btn" onClick={resetForm} disabled={Boolean(editId)}>清空</button>
              {!editId || existing?.status === 'DRAFT' ? <button type="button" className="we-btn" disabled={saving} onClick={() => save('DRAFT')}>挂单</button> : null}
              {/* v2.1.94：存并打印保存后要跳 /sales/:id?print=1（要 sales.view），没有销售查看权限时只打印不了单据、
                  还会跳到 403 页，所以同时要求 sales.print 与 sales.view */}
              {can('sales.print') && canViewSales ? <button type="button" className="we-btn outline" disabled={saving} onClick={() => save('COMPLETED', true)}>存并打印</button> : null}
              <button type="button" className="we-btn solid" disabled={saving} onClick={() => save('COMPLETED')}>{saving ? '保存中...' : '保存'}</button>
            </div>
          </div>
        )}>
        <div className="we-top">
          <div className="we-types">
            {(editId ? [orderType] : allowedTypes).map((t) => (
              <button key={t} type="button" disabled={Boolean(editId)} className={orderType === t ? 'on' : ''} onClick={() => setOrderType(t)}>{TYPE_TITLES[t]}</button>
            ))}
          </div>
          <div className="we-links">
            {canViewSales ? <button type="button" onClick={() => (dirty ? setSheet('leave-sales') : navigate('/sales'))}><Icon name="doc" size={14} />查看历史单据</button> : null}
            <button type="button" onClick={() => writeOrderEntryStyle('classic')}>切换经典样式</button>
          </div>
        </div>
        <div className="we-head">
          <WebHeadRow label="客户" required stack>
            {canViewCustomers ? (
              <WebPartyCombo kind="customer" value={customer} placeholder="搜索名称或拼音首字母"
                onPick={(party) => { setCustomer(party); setReceived(null); setDirty(true); }} />
            ) : (
              <span className="we-input ro">{customer?.name || '无客户档案权限'}</span>
            )}
          </WebHeadRow>
          {customer && customer.debtBalance !== undefined ? (
            <div className="we-head-tag"><span className={Number(customer.debtBalance) > 0 ? 'we-tag red' : 'we-tag'}>累计欠款：<Amount value={customer.debtBalance} hide={hideAmounts} /></span></div>
          ) : null}
          <WebHeadRow label="业务员">
            <select className="we-input" aria-label="业务员" value={salesperson?.id || ''} onChange={(e) => { const found = users.find((item) => item.id === e.target.value); if (found) { setSalesperson({ id: found.id, name: found.name }); setDirty(true); } }}>
              {salesperson && !users.some((item) => item.id === salesperson.id) ? <option value={salesperson.id}>{salesperson.name}</option> : null}
              {!salesperson ? <option value="">默认为制单人</option> : null}
              {users.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </WebHeadRow>
          <WebHeadRow label="单据日期">
            <input type="date" className="we-input" aria-label="单据日期" value={orderDate} onChange={(e) => { setOrderDate(e.target.value); setDirty(true); }} />
          </WebHeadRow>
        </div>

        <WebLineRows key={formSeq} lines={lines} setLines={setLines} mode="sale" source="sale" customerId={canViewQuickPrice ? customer?.id : undefined} showDiscount={showDiscount} />

        <div className="we-settle">
          <label className="we-settle-row"><span className="we-settle-label">整单折扣</span>
            <span className="we-suffix"><WebNumberInput className="we-input num" ariaLabel="整单折扣" value={discountPercent} onChange={(v) => { setDiscountPercent(Math.min(100, v ?? 100)); setDirty(true); }} /><i>%</i></span>
          </label>
          <div className="we-settle-row"><span className="we-settle-label">折后金额</span><span className="we-input num ro" aria-label="折后金额"><Amount value={totals.discountedAmount} hide={hideAmounts} /></span></div>
          <label className="we-settle-row"><span className="we-settle-label">运费</span>
            <WebNumberInput className="we-input num" ariaLabel="运费" placeholder="0.00" value={freight || null} onChange={(v) => { setFreight(v ?? 0); setDirty(true); }} />
          </label>
          <div className="we-receivable"><span>本单应收</span><b className="num"><Amount value={totals.receivable} hide={hideAmounts} /></b>
            {settings?.roundingRule && settings.roundingRule !== 'NONE' ? <small>(已应用抹零规则)</small> : null}</div>
          <div className="we-pay">
            <span className="we-pay-label">{isQuote ? '报价结算' : '本次实收'}</span>
            <WebNumberInput ariaLabel={isQuote ? '报价结算' : '本次实收'} readOnly={isQuote || walkInSale}
              className={`we-input num ${isQuote ? 'ro' : walkInSale ? 'paid' : ''}`}
              placeholder={isQuote ? '报价单不收款' : walkInSale ? '零售客户货款全收' : '留空即 0 (全额赊销挂账)'}
              value={isQuote ? 0 : walkInSale ? totals.receivable : received ?? (autoReceived || null)}
              onChange={(v) => { setReceived(v ?? 0); setDirty(true); }} />
            {!isQuote ? (
              <select className="we-input" aria-label="结算账户" value={accountId || ''} onChange={(e) => { setAccountId(e.target.value || null); setDirty(true); }}>
                {accounts.length === 0 ? <option value="">无结算账户</option> : null}
                {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            ) : null}
            {isQuote ? <span className="we-note">报价单不产生收款、欠款或资金流水</span>
              : walkInSale ? <span className="we-note ok">零售客户默认货款全收（不可欠账）</span>
              : <button type="button" className="we-link" onClick={() => { setReceived(totals.receivable); setDirty(true); }}>填入全额</button>}
          </div>
          <div className="we-remark"><span>备注</span>
            <textarea rows={2} value={remark} placeholder="请输入单据备注（如账期约定、装车要求等）" onChange={(e) => { setRemark(e.target.value); setDirty(true); }} />
          </div>
        </div>
        <div style={{ height: 12 }} />
        {sheet === 'leave' || sheet === 'leave-sales' ? (
          <ConfirmSheet title="放弃编辑" message="当前单据尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setSheet('')}
            onConfirm={() => { const goSales = sheet === 'leave-sales'; setSheet(''); if (goSales) navigate('/sales'); else back(salesFallback); }} />
        ) : null}
      </Page>
    );
  }

  return (
    <Page title={title} plain backFallback={salesFallback} onBack={handleBack}
      right={dirty ? <button type="button" className="sub" onClick={() => setSheet('leave')}>放弃</button> : undefined}
      footer={(
        <>
          <div className="grow">
            <div className="sub">共 {lines.length} 种 · {money(totals.totalQty, 0)} 件</div>
            <div className="totals"><span className="sum num"><Amount value={totals.receivable} hide={hideAmounts} /></span></div>
          </div>
          {!editId || existing?.status === 'DRAFT' ? (
            <button type="button" className="btn gray" disabled={saving} onClick={() => save('DRAFT')}>存草稿</button>
          ) : null}
          <button type="button" className="btn primary" disabled={saving} onClick={() => save('COMPLETED')}>{saving ? '保存中…' : '保存'}</button>
        </>
      )}>
      <div className="form">
        <Field label="客户" required onClick={canViewCustomers ? () => setSheet('customer') : undefined}>
          <span className="value ellipsis">{customer?.name || <span className="muted">{canViewCustomers ? '请选择客户' : '无客户档案权限'}</span>}</span>
        </Field>
        <Field label="单据日期">
          <input type="date" value={orderDate} onChange={(e) => { setOrderDate(e.target.value); setDirty(true); }} />
        </Field>
        <Field label="业务员" onClick={() => setSheet('salesperson')}>
          <span className="value">{salesperson?.name || <span className="muted">默认为制单人</span>}</span>
        </Field>
      </div>

      <LineItemsEditor lines={lines} setLines={setLines} mode="sale" source="sale" customerId={canViewQuickPrice ? customer?.id : undefined} showDiscount={showDiscount} />

      <div className="form">
        <Field label="商品金额"><span className="value num"><Amount value={totals.goodsAmount} hide={hideAmounts} /></span></Field>
        <Field label="整单折扣率%"><PriceInput value={discountPercent} onChange={(v) => { setDiscountPercent(Math.min(100, v)); setDirty(true); }} /></Field>
        {totals.goodsAmount - totals.discountedAmount > 0.004 ? <Field label="整单优惠"><span className="value num danger">-<Amount value={totals.goodsAmount - totals.discountedAmount} hide={hideAmounts} /></span></Field> : null}
        <Field label="运费"><PriceInput value={freight} onChange={(v) => { setFreight(v); setDirty(true); }} /></Field>
        <Field label={orderType === 'RETURN' ? '应退金额' : '应收金额'}><span className="value num danger" style={{ fontWeight: 700 }}><Amount value={totals.receivable} hide={hideAmounts} /></span></Field>
        {orderType !== 'QUOTE' ? (
          <>
            <Field label={receivedLabel}>
              {walkInSale ? <span className="value num"><Amount value={receivedAmount} hide={hideAmounts} />（零售客户全额收款）</span> : (
                <>
                  <PriceInput value={receivedAmount} onChange={(v) => { setReceived(v); setDirty(true); }} />
                  <span className="row sub" style={{ flex: 'none' }}>全额<Switch on={Math.abs(receivedAmount - totals.receivable) < 0.005 && totals.receivable > 0} onChange={(on) => { setReceived(on ? totals.receivable : 0); setDirty(true); }} label="全额收款" /></span>
                </>
              )}
            </Field>
            {receivedAmount > 0 ? (
              <Field label="结算账户" onClick={() => setSheet('account')}>
                <span className="value">{accounts.find((item) => item.id === accountId)?.name || <span className="muted">请选择</span>}</span>
              </Field>
            ) : null}
            <Field label="本单欠款"><span className="value num"><Amount value={Math.max(0, totals.receivable - receivedAmount)} hide={hideAmounts} /></span></Field>
          </>
        ) : null}
        <Field label="备注"><input value={remark} placeholder="选填" onChange={(e) => { setRemark(e.target.value); setDirty(true); }} /></Field>
      </div>
      <div style={{ height: 20 }} />

      {sheet === 'type' ? (
        <OptionSheet title="切换单据类型" value={orderType} onClose={() => setSheet('')} onPick={(value) => setOrderType(value)}
          options={typeOptions} />
      ) : null}
      {sheet === 'customer' && canViewCustomers ? (
        <PartyPicker kind="customer" selectedId={customer?.id} onClose={() => setSheet('')}
          onPick={(party) => { setCustomer(party); setReceived(null); setDirty(true); setSheet(''); }} />
      ) : null}
      {sheet === 'salesperson' ? (
        <OptionSheet title="选择业务员" value={salesperson?.id} onClose={() => setSheet('')}
          options={users.map((item) => ({ value: item.id, label: item.name }))}
          onPick={(id) => { const found = users.find((item) => item.id === id); if (found) { setSalesperson({ id: found.id, name: found.name }); setDirty(true); } }} />
      ) : null}
      {sheet === 'account' ? (
        <OptionSheet title="选择结算账户" value={accountId} onClose={() => setSheet('')}
          options={accounts.map((item) => ({ value: item.id, label: item.name }))} onPick={(value) => { setAccountId(value); setDirty(true); }} />
      ) : null}
      {sheet === 'leave' || sheet === 'leave-sales' ? (
        <ConfirmSheet title="放弃编辑" message="当前单据尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setSheet('')}
          onConfirm={() => { const goSales = sheet === 'leave-sales'; setSheet(''); if (goSales) navigate('/sales'); else back(salesFallback); }} />
      ) : null}
    </Page>
  );
}
