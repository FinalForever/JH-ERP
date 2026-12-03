import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Field, Loading, ErrorBox, Switch, ConfirmSheet } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { LineItemsEditor, PriceInput } from '../components/LineItems.tsx';
import { OptionSheet, PartyPicker, loadAccounts, loadUsers, type AccountOption, type PartyOption, type UserOption } from '../components/pickers.tsx';
import { getUnitOptions, newLineKey, salesTotals, toSalesItemPayload, validateLines, type OrderLine, type UnitOption } from '../lib/order-lines.ts';
import { describeError } from '../lib/api.ts';
import { money, shanghaiDate } from '../lib/format.ts';

type OrderType = 'SALE' | 'RETURN' | 'QUOTE';
const TYPE_TITLES: Record<OrderType, string> = { SALE: '销售单', RETURN: '销售退货单', QUOTE: '报价单' };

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
  const { api, route, navigate, back, user, settings, toast } = useApp();
  const editId = route.params.id || null;
  const initialType = (route.query.get('type') as OrderType) || 'SALE';
  const [orderType, setOrderType] = useState<OrderType>(['SALE', 'RETURN', 'QUOTE'].includes(initialType) ? initialType : 'SALE');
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
  const [sheet, setSheet] = useState<'' | 'type' | 'customer' | 'salesperson' | 'account' | 'leave'>('');
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [users, setUsers] = useState<UserOption[]>([]);
  const [dirty, setDirty] = useState(false);
  const setLines = (updater: (prev: OrderLine[]) => OrderLine[]) => { setDirty(true); setLinesState(updater); };

  useEffect(() => {
    void loadAccounts(api).then((list) => {
      setAccounts(list);
      setAccountId((current) => current || list.find((item) => item.isDefault)?.id || list[0]?.id || null);
    });
    void loadUsers(api).then(setUsers);
  }, [api]);

  // 新单：从客户页进入时带出该客户；否则默认零售客户（零售散客）
  useEffect(() => {
    if (editId) return;
    const presetId = route.query.get('customerId');
    if (presetId) {
      setCustomer({ id: presetId, name: route.query.get('customerName') || '' });
      return;
    }
    void api.get<{ items: PartyOption[] }>('/api/customers', { page: 1, pageSize: 20, sort: 'picker' }).then((data) => {
      const walkIn = (data.items || []).find((item) => item.isDefaultWalkIn);
      if (walkIn) setCustomer((current) => current || walkIn);
    }).catch(() => undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, editId]);

  useEffect(() => {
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
        setDiscountPercent(Number(order.discountPercent) || 100);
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
  }, [api, editId, settings?.enableMultiUnit]);

  const showDiscount = settings?.enableLineDiscount !== false;
  const totals = useMemo(() => salesTotals(lines, { orderType, discountPercent, freightAmount: freight, enableLineDiscount: showDiscount, roundingRule: settings?.roundingRule }),
    [lines, orderType, discountPercent, freight, showDiscount, settings?.roundingRule]);
  const walkInSale = Boolean(customer?.isDefaultWalkIn) && orderType === 'SALE';
  const autoReceived = orderType === 'QUOTE' ? 0 : walkInSale || settings?.defaultFullPayment ? totals.receivable : 0;
  const receivedAmount = orderType === 'QUOTE' ? 0 : walkInSale ? totals.receivable : received ?? autoReceived;
  const receivedLabel = orderType === 'RETURN' ? '本单退款' : '本单实收';

  async function save(status: 'COMPLETED' | 'DRAFT') {
    if (saving) return;
    if (!customer) { toast('请选择客户'); return; }
    const invalid = validateLines(lines);
    if (invalid) { toast(invalid); return; }
    if (receivedAmount > totals.receivable + 0.005) { toast(orderType === 'RETURN' ? '退款金额不能超过应退金额' : '实收金额不能超过应收金额'); return; }
    if (status === 'COMPLETED' && orderType !== 'QUOTE' && receivedAmount > 0 && !accountId) { toast('请选择结算账户'); return; }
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
      navigate(`/sales/${data.order.id}`, undefined, { replace: true });
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      setSaving(false);
    }
  }

  const title = (
    <button type="button" className="row" style={{ justifyContent: 'center', width: '100%' }} onClick={() => !editId && setSheet('type')}>
      {editId ? `编辑${TYPE_TITLES[orderType]}` : TYPE_TITLES[orderType]}{!editId ? <Icon name="down" size={16} /> : null}
    </button>
  );

  if (loading) return <Page title="编辑单据"><Loading /></Page>;
  if (loadError) return <Page title="编辑单据"><ErrorBox error={loadError} /></Page>;

  return (
    <Page title={title} plain
      right={dirty ? <button type="button" className="sub" onClick={() => setSheet('leave')}>放弃</button> : undefined}
      footer={(
        <>
          <div className="grow">
            <div className="sub">共 {lines.length} 种 · {money(totals.totalQty, 0)} 件</div>
            <div className="totals"><span className="sum num">¥{money(totals.receivable)}</span></div>
          </div>
          {!editId || existing?.status === 'DRAFT' ? (
            <button type="button" className="btn gray" disabled={saving} onClick={() => save('DRAFT')}>存草稿</button>
          ) : null}
          <button type="button" className="btn primary" disabled={saving} onClick={() => save('COMPLETED')}>{saving ? '保存中…' : '保存'}</button>
        </>
      )}>
      <div className="form">
        <Field label="客户" required onClick={() => setSheet('customer')}>
          <span className="value ellipsis">{customer?.name || <span className="muted">请选择客户</span>}</span>
        </Field>
        <Field label="单据日期">
          <input type="date" value={orderDate} onChange={(e) => { setOrderDate(e.target.value); setDirty(true); }} />
        </Field>
        <Field label="业务员" onClick={() => setSheet('salesperson')}>
          <span className="value">{salesperson?.name || <span className="muted">默认为制单人</span>}</span>
        </Field>
      </div>

      <LineItemsEditor lines={lines} setLines={setLines} mode="sale" source="sale" customerId={customer?.id} showDiscount={showDiscount} />

      <div className="form">
        <Field label="商品金额"><span className="value num">¥{money(totals.goodsAmount)}</span></Field>
        <Field label="整单折扣率%"><PriceInput value={discountPercent} onChange={(v) => { setDiscountPercent(Math.min(100, v)); setDirty(true); }} /></Field>
        {totals.goodsAmount - totals.discountedAmount > 0.004 ? <Field label="整单优惠"><span className="value num danger">-¥{money(totals.goodsAmount - totals.discountedAmount)}</span></Field> : null}
        <Field label="运费"><PriceInput value={freight} onChange={(v) => { setFreight(v); setDirty(true); }} /></Field>
        <Field label={orderType === 'RETURN' ? '应退金额' : '应收金额'}><span className="value num danger" style={{ fontWeight: 700 }}>¥{money(totals.receivable)}</span></Field>
        {orderType !== 'QUOTE' ? (
          <>
            <Field label={receivedLabel}>
              {walkInSale ? <span className="value num">¥{money(receivedAmount)}（零售客户全额收款）</span> : (
                <>
                  <PriceInput value={receivedAmount} onChange={(v) => { setReceived(v); setDirty(true); }} />
                  <span className="row sub" style={{ flex: 'none' }}>全额<Switch on={Math.abs(receivedAmount - totals.receivable) < 0.005 && totals.receivable > 0} onChange={(on) => setReceived(on ? totals.receivable : 0)} label="全额收款" /></span>
                </>
              )}
            </Field>
            {receivedAmount > 0 ? (
              <Field label="结算账户" onClick={() => setSheet('account')}>
                <span className="value">{accounts.find((item) => item.id === accountId)?.name || <span className="muted">请选择</span>}</span>
              </Field>
            ) : null}
            <Field label="本单欠款"><span className="value num">¥{money(Math.max(0, totals.receivable - receivedAmount))}</span></Field>
          </>
        ) : null}
        <Field label="备注"><input value={remark} placeholder="选填" onChange={(e) => { setRemark(e.target.value); setDirty(true); }} /></Field>
      </div>
      <div style={{ height: 20 }} />

      {sheet === 'type' ? (
        <OptionSheet title="切换单据类型" value={orderType} onClose={() => setSheet('')} onPick={(value) => setOrderType(value)}
          options={[{ value: 'SALE', label: '销售单' }, { value: 'RETURN', label: '销售退货单' }, { value: 'QUOTE', label: '报价单', sub: '不扣库存、不产生欠款' }]} />
      ) : null}
      {sheet === 'customer' ? (
        <PartyPicker kind="customer" selectedId={customer?.id} onClose={() => setSheet('')}
          onPick={(party) => { setCustomer(party); setReceived(null); setDirty(true); setSheet(''); }} />
      ) : null}
      {sheet === 'salesperson' ? (
        <OptionSheet title="选择业务员" value={salesperson?.id} onClose={() => setSheet('')}
          options={users.map((item) => ({ value: item.id, label: item.name }))}
          onPick={(id) => { const found = users.find((item) => item.id === id); if (found) setSalesperson({ id: found.id, name: found.name }); }} />
      ) : null}
      {sheet === 'account' ? (
        <OptionSheet title="选择结算账户" value={accountId} onClose={() => setSheet('')}
          options={accounts.map((item) => ({ value: item.id, label: item.name }))} onPick={setAccountId} />
      ) : null}
      {sheet === 'leave' ? (
        <ConfirmSheet title="放弃编辑" message="当前单据尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setSheet('')}
          onConfirm={() => { setSheet(''); back('/sales'); }} />
      ) : null}
    </Page>
  );
}
