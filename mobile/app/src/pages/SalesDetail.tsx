import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Loading, ErrorBox, KV, Amount, ConfirmSheet } from '../components/ui.tsx';
import { DocumentActions } from '../components/DocumentActions.tsx';
import { describeError } from '../lib/api.ts';
import { formatDiscountRate, orderDiscountInfo } from '../lib/order-summary.ts';
import { INVOICE_STATUS_LABELS, ORDER_TYPE_LABELS, orderStatusText, qty, shanghaiDate } from '../lib/format.ts';
import type { SalesOrderRow } from '../../../../src/lib/types.ts';

type DetailOrder = SalesOrderRow & {
  customer?: { id: string; name: string; phone?: string | null; debtBalance?: number } | null;
  account?: { id: string; name: string } | null;
};

export function SalesDetailPage() {
  const { api, route, navigate, toast, can, hideAmounts } = useApp();
  const canViewSales = can('sales.view');
  const salesBackFallback = canViewSales ? '/sales' : '/';
  const id = route.params.id;
  const [order, setOrder] = useState<DetailOrder | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmVoid, setConfirmVoid] = useState(false);
  // v2.1.91：开票标记/作废防重锁——连点或关掉确认框重开都不能重复提交
  const [actionLoading, setActionLoading] = useState(false);
  // v2.1.97：`actionLoading` 是 state，同一 tick 内的连点在 setState 生效前会同时进入两个分支
  // （开票标记发两次 PATCH，或确认作废与开票交叉发出）；开票与作废共用同一个同步闩。
  const actionBusyRef = useRef(false);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (!canViewSales) return;
    setError(null);
    try {
      const data = await api.get<{ order: DetailOrder }>(`/api/sales/${id}`);
      if (seq === loadSeq.current) setOrder(data.order);
    } catch (err) {
      if (seq === loadSeq.current) setError(err);
    }
  }, [api, id, canViewSales]);
  useEffect(() => {
    void load();
    return () => { loadSeq.current += 1; };
  }, [load]);

  async function toggleInvoice() {
    if (!order) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionLoading(true);
    try {
      const next = order.invoiceStatus === 'INVOICED' ? 'UNINVOICED' : 'INVOICED';
      await api.patch(`/api/sales/${order.id}`, { invoiceStatus: next });
      toast(next === 'INVOICED' ? '已标记开票' : '已取消开票标记');
      void load();
    } catch (err) {
      toast(describeError(err));
    } finally {
      actionBusyRef.current = false;
      setActionLoading(false);
    }
  }

  async function voidOrder() {
    if (!order) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionLoading(true);
    try {
      await api.patch(`/api/sales/${order.id}`, { action: 'void' });
      toast('单据已作废');
      setConfirmVoid(false);
      void load();
    } catch (err) {
      toast(describeError(err, '作废失败'));
    } finally {
      actionBusyRef.current = false;
      setActionLoading(false);
    }
  }

  if (!canViewSales) return <Page title="单据详情" backFallback={salesBackFallback}><div className="empty">权限不足</div></Page>;
  if (error) return <Page title="单据详情" backFallback={salesBackFallback}><ErrorBox error={error} onRetry={load} /></Page>;
  if (!order) return <Page title="单据详情" backFallback={salesBackFallback}><Loading /></Page>;

  const voided = order.status === 'VOIDED';
  const discount = orderDiscountInfo(order);
  const kind = order.orderType === 'QUOTE' ? 'QUOTE' : 'SALES_ORDER';
  const typeLabel = order.status === 'DRAFT' ? `${ORDER_TYPE_LABELS[order.orderType]}（草稿）` : ORDER_TYPE_LABELS[order.orderType];

  return (
    <Page title={typeLabel} backFallback={salesBackFallback}
      right={!voided && can('sales.edit') ? <button type="button" className="sub accent" onClick={() => navigate(`/sales/${order.id}/edit`)}>编辑</button> : undefined}
      footer={!voided ? (
        <div style={{ width: '100%' }}>
          <DocumentActions order={order} kind={kind} customerDebt={order.customer?.debtBalance !== undefined ? Number(order.customer.debtBalance) : undefined}
            canPrint={can('sales.print')} canPdf={can('sales.pdf')} onPrinted={load} autoPrint={route.query.get('print') === '1'}
            canSeeUnpaid={can('sensitive.unpaidAmount')} />
        </div>
      ) : undefined}>
      <div className={`status-banner ${voided ? 'voided' : ''}`}>
        <div className="row between">
          <span>{order.orderType === 'RETURN' ? '应退金额' : '应收金额'}</span>
          <span className="tag" style={{ background: 'rgba(255,255,255,.25)', color: '#fff' }}>{orderStatusText(order)}</span>
        </div>
        <div className="big num"><Amount value={order.receivableAmount} hide={hideAmounts} /></div>
        <div className="sub" style={{ color: 'rgba(255,255,255,.9)' }}>{order.orderNo}</div>
      </div>

      <section className="card">
        {/* v2.1.93：客户详情（/customers/:id）要 customers.view；旧代码无条件跳，只有销售权限的员工点进去就是 403 */}
        <KV k="客户" v={can('customers.view')
          ? <button type="button" className="accent" onClick={() => navigate(`/customers/${order.customerId}`)}>{order.customerName}</button>
          : <span>{order.customerName}</span>} />
        <KV k="单据日期" v={shanghaiDate(order.orderDate)} />
        <KV k="业务员" v={order.salespersonName || '—'} />
        <KV k="制单人" v={order.creatorName || '—'} />
        {order.account ? <KV k="结算账户" v={order.account.name} /> : null}
        <KV k="开票状态" v={INVOICE_STATUS_LABELS[order.invoiceStatus] || '—'} />
        <KV k="打印状态" v={order.printStatus === 'PRINTED' ? '已打印' : '未打印'} />
        {order.remark ? <KV k="备注" v={order.remark} /> : null}
      </section>

      <section className="card">
        <div className="card-title">商品明细 <small>共 {order.items.length} 种 · {qty(order.totalQty)} 件</small></div>
        {order.items.map((item) => (
          <div key={item.id} className="option" style={{ alignItems: 'flex-start' }}>
            <div className="grow">
              <div>{item.productName}</div>
              <div className="sub">{[item.spec, item.barcode].filter(Boolean).join(' · ')}</div>
              <div className="sub">
                {qty(item.qty)} {item.unit}
                {/* v2.1.91：无 sensitive.purchasePrice 时接口会整段剔除明细单价/金额，不能再显示假 ¥0.00 */}
                {item.unitPrice !== undefined && item.unitPrice !== null
                  ? <> × <Amount value={item.unitPrice} hide={hideAmounts} /></>
                  : null}
                {Number(item.discountPercent) !== 100 ? ` × ${item.discountPercent}%` : ''}
              </div>
              {item.remark ? <div className="sub">备注：{item.remark}</div> : null}
            </div>
            <span className="num" style={{ fontWeight: 600 }}>{item.amount !== undefined && item.amount !== null ? <Amount value={item.amount} hide={hideAmounts} /> : '—'}</span>
          </div>
        ))}
      </section>

      <section className="card">
        <KV k="商品金额" v={<Amount value={order.goodsAmount} hide={hideAmounts} />} />
        <KV k="整单折扣率" v={formatDiscountRate(discount.rate)} />
        {discount.discountAmount > 0 ? <KV k="整单优惠" v={<span className="danger">-<Amount value={discount.discountAmount} hide={hideAmounts} /></span>} /> : null}
        {discount.hasDiscount ? <KV k="折后金额" v={<Amount value={order.discountedAmount} hide={hideAmounts} />} /> : null}
        {Number(order.freightAmount) ? <KV k="运费" v={<Amount value={order.freightAmount} hide={hideAmounts} />} /> : null}
        {discount.roundingAmount ? <KV k="抹零" v={<Amount value={discount.roundingAmount} hide={hideAmounts} />} /> : null}
        <KV k={order.orderType === 'RETURN' ? '应退' : '应收'} v={<b className="danger"><Amount value={order.receivableAmount} hide={hideAmounts} /></b>} />
        {order.orderType !== 'QUOTE' ? <KV k={order.orderType === 'RETURN' ? '已退' : '实收'} v={<Amount value={order.receivedAmount} hide={hideAmounts} />} /> : null}
        {order.orderType !== 'QUOTE' && order.unpaidAmount !== undefined ? <KV k="未结金额" v={<Amount value={order.unpaidAmount} hide={hideAmounts} />} /> : null}
        {order.grossProfit !== undefined ? <KV k="毛利" v={<Amount value={order.grossProfit} hide={hideAmounts} />} /> : null}
      </section>

      {!voided ? (
        <div className="btn-row" style={{ marginTop: 14 }}>
          {can('sales.invoice') && order.orderType !== 'QUOTE' ? (
            <button type="button" className="btn gray" disabled={actionLoading} onClick={toggleInvoice}>{order.invoiceStatus === 'INVOICED' ? '取消开票标记' : '标记已开票'}</button>
          ) : null}
          {can('sales.void') ? <button type="button" className="btn danger" disabled={actionLoading} onClick={() => setConfirmVoid(true)}>作废</button> : null}
        </div>
      ) : null}
      <div style={{ height: 24 }} />
      {confirmVoid ? (
        <ConfirmSheet title="作废单据" danger confirmText="确认作废" onClose={() => setConfirmVoid(false)} onConfirm={voidOrder}
          message={<>作废后将回滚该单的库存、客户欠款与随单收款，且不可恢复。<br />确定作废 {order.orderNo} 吗？</>} />
      ) : null}
    </Page>
  );
}
