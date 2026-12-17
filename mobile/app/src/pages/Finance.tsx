import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Tabs, SearchBar, Amount, ErrorBox, LoadMore, Loading, Field, Fab, KV, ConfirmSheet, usePagedList } from '../components/ui.tsx';
import { PriceInput } from '../components/LineItems.tsx';
import { OptionSheet, PartyPicker, loadAccounts, type AccountOption, type PartyOption } from '../components/pickers.tsx';
import { describeError } from '../lib/api.ts';
import { downloadApiFile } from '../lib/bridge.ts';
import { autoAllocate, type UnpaidOrder } from '../lib/allocation.ts';
import { ACCOUNT_TYPE_LABELS, FLOW_TYPE_LABELS, dayHeading, groupByDay, money, quickRange, round2, shanghaiDate } from '../lib/format.ts';

interface FlowRow {
  id: string; flowNo: string; flowType: string; status: string; direction: 'IN' | 'OUT'; amount: number; discountAmount?: number; bizDate: string;
  category?: string | null; remark?: string | null; operatorName?: string; receiptMode?: string;
  account?: { id: string; name: string } | null; customer?: { id: string; name: string } | null; supplier?: { id: string; name: string } | null;
  allocations?: Array<{ amount: number; salesOrder?: { orderNo: string } | null; purchaseOrder?: { orderNo: string } | null }>;
}

function FlowCard({ row, hide }: { row: FlowRow; hide: boolean }) {
  const party = row.customer?.name || row.supplier?.name || row.category || FLOW_TYPE_LABELS[row.flowType] || '';
  const voided = row.status === 'VOIDED';
  return (
    <div className="list-card">
      <div className="row between">
        <span className="title ellipsis grow">{party}</span>
        <span className={`amount ${voided ? 'muted' : row.direction === 'IN' ? 'ok' : 'danger'}`}>{row.direction === 'IN' ? '+' : '-'}<Amount value={row.amount} hide={hide} /></span>
      </div>
      <div className="row between meta">
        <span className="ellipsis">{FLOW_TYPE_LABELS[row.flowType] || row.flowType} · {row.flowNo}{row.account ? ` · ${row.account.name}` : ''}</span>
        {voided ? <span className="tag gray">已作废</span> : null}
      </div>
      {row.allocations && row.allocations.length ? (
        <div className="sub" style={{ marginTop: 4 }}>核销：{row.allocations.map((a) => a.salesOrder?.orderNo || a.purchaseOrder?.orderNo).filter(Boolean).join('、')}</div>
      ) : null}
      {row.remark ? <div className="sub" style={{ marginTop: 2 }}>{row.remark}</div> : null}
    </div>
  );
}

/** 收付款单（客户收款 / 供应商付款）。 */
export function FinanceOrdersPage() {
  const { api, navigate, route, hideAmounts, can } = useApp();
  const canViewFinance = can('finance.view');
  const [kind, setKind] = useState<'RECEIPT' | 'PAYMENT'>(route.query.get('kind') === 'PAYMENT' ? 'PAYMENT' : 'RECEIPT');
  // v2.1.91：没有收/付款权限的员工不再看到能点进去却 403 的入口
  const canCreateOrder = kind === 'RECEIPT' ? can('finance.collect') : can('finance.pay');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const list = usePagedList<FlowRow>(async (page) => {
    if (!canViewFinance) return { items: [], total: 0, totalPages: 1, extra: null };
    const data = await api.get<{ items: FlowRow[]; total: number; totalPages: number; summary: { totalAmount: number } }>('/api/finance/orders', { kind, q, page, pageSize: 20 });
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.summary };
  }, [kind, q, canViewFinance]);
  const summary = list.extra as { totalAmount: number } | null;
  if (!canViewFinance) {
    return <Page title="收付款" backFallback="/"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="收付款" backFallback="/" header={(
      <>
        <Tabs value={kind} onChange={setKind} options={[{ value: 'RECEIPT', label: '收款单' }, { value: 'PAYMENT', label: '付款单' }]} />
        <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} placeholder={kind === 'RECEIPT' ? '单号 / 客户 / 备注' : '单号 / 供应商 / 备注'} />
        <div className="summary"><span>共 <b>{list.total}</b> 笔</span><span className="sep" /><span>合计 <b>{summary ? <Amount value={summary.totalAmount} hide={hideAmounts} /> : '—'}</b></span></div>
      </>
    )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {groupByDay(list.items, (row) => row.bizDate).map((group) => (
        <div key={group.day}>
          <div className="day-head">{dayHeading(group.day)}</div>
          {group.rows.map((row) => <FlowCard key={row.id} row={row} hide={hideAmounts} />)}
        </div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      <div style={{ height: 80 }} />
      {canCreateOrder && <Fab label={kind === 'RECEIPT' ? '收款' : '付款'} onClick={() => navigate('/finance/orders/new', { kind })} />}
    </Page>
  );
}

export function FinanceOrderEditorPage() {
  const { api, route, navigate, toast, hideAmounts, can, back } = useApp();
  const kind: 'RECEIPT' | 'PAYMENT' = route.query.get('kind') === 'PAYMENT' ? 'PAYMENT' : 'RECEIPT';
  // v2.1.91：入口按 finance.collect / finance.pay 门控；待核销单据（未结金额）仅
  // sensitive.unpaidAmount 才拉取（与后端 /api/finance/unpaid-orders 一致）。
  const canCreate = can(kind === 'RECEIPT' ? 'finance.collect' : 'finance.pay');
  const canSeeUnpaid = can('sensitive.unpaidAmount');
  const canViewParty = can(kind === 'RECEIPT' ? 'customers.view' : 'suppliers.view');
  const backFallback = can('finance.view') ? '/finance/orders' : '/';
  const presetId = route.query.get('partyId');
  const [party, setParty] = useState<PartyOption | null>(presetId ? { id: presetId, name: route.query.get('partyName') || '' } : null);
  const [amount, setAmount] = useState(0);
  const [discount, setDiscount] = useState(0);
  const [bizDate, setBizDate] = useState(shanghaiDate());
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [remark, setRemark] = useState('');
  const [orders, setOrders] = useState<UnpaidOrder[] | null>(null);
  // v2.2.02：待核销单据的加载错误单独存（旧代码 catch 里 `setOrders([])`，界面就变成
  // 「没有未结清的单据」——员工会以为这个客户真的没欠款，不勾单直接冲总欠款，按单核销被静默绕过）
  const [unpaidError, setUnpaidError] = useState<unknown>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sheet, setSheet] = useState<'' | 'party' | 'account' | 'leave'>('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  // v2.1.96：收付款保存的同步闩（state 判定挡不住同一 tick 的连点，会建出两张收/付款单、核销两遍）
  const savingRef = useRef(false);
  const label = kind === 'RECEIPT' ? '收款' : '付款';
  // v2.1.93：收付款页来回换客户/供应商时，旧的未结单据响应不能盖到新客户头上
  const unpaidSeq = useRef(0);

  useEffect(() => {
    if (!canCreate) return;
    void loadAccounts(api).then((list) => { setAccounts(list); setAccountId(list.find((a) => a.isDefault)?.id || list[0]?.id || null); });
  }, [api, canCreate]);
  const loadUnpaid = useCallback(async () => {
    const id = ++unpaidSeq.current;
    if (!canCreate || !canSeeUnpaid || !party) {
      setOrders(null);
      setSelected(new Set());
      setUnpaidError(null);
      return;
    }
    setOrders(null);
    setSelected(new Set());
    setUnpaidError(null);
    try {
      const data = await api.get<{ items: UnpaidOrder[] }>('/api/finance/unpaid-orders', { kind, partyId: party.id });
      if (id === unpaidSeq.current) setOrders(data.items || []);
    } catch (err) {
      if (id !== unpaidSeq.current) return;
      setUnpaidError(err);
      setOrders([]);
    }
  }, [api, kind, party, canCreate, canSeeUnpaid]);
  useEffect(() => { void loadUnpaid(); }, [loadUnpaid]);

  const settled = round2(amount + discount);
  const allocations = useMemo(() => (orders ? autoAllocate(orders, selected, settled) : []), [orders, selected, settled]);
  const allocatedTotal = round2(allocations.reduce((sum, item) => sum + item.amount, 0));
  const selectedUnpaid = round2((orders || []).filter((o) => selected.has(o.id)).reduce((sum, o) => sum + Number(o.unpaidAmount), 0));

  async function save() {
    if (savingRef.current) return;
    if (!canCreate) { toast('权限不足'); return; }
    if (!party) { toast(`请选择${kind === 'RECEIPT' ? '客户' : '供应商'}`); return; }
    if (!accountId) { toast('请选择结算账户'); return; }
    if (settled <= 0) { toast(`${label}金额与优惠金额不能同时为 0`); return; }
    if (selected.size > 0 && allocatedTotal !== settled) {
      // v2.1.94：「隐藏金额」打开时不能再把未结金额拼进提示（否则一 toast 就把真实金额露了）
      toast(hideAmounts
        ? `按单核销时，勾选单据的未结金额需不少于${label}+优惠合计`
        : `按单核销时，勾选单据的未结金额（¥${money(selectedUnpaid)}）需不少于${label}+优惠合计`);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await api.post('/api/finance/orders', {
        kind, ...(kind === 'RECEIPT' ? { customerId: party.id } : { supplierId: party.id }), bizDate, discountAmount: discount,
        accountSplits: [{ accountId, amount }], allocations: selected.size > 0 ? allocations : [], remark: remark || null,
      });
      toast(`${label}单已保存`);
      // v2.1.95：保存走的是 finance.collect / finance.pay，而列表页要读 GET /api/finance/orders（要 finance.view）。
      // 只有收付款权限、没有资金查看权限的员工被跳过去就是一片 403，看起来像「单没保存上」。
      if (can('finance.view')) navigate('/finance/orders', { kind }, { replace: true });
      else back('/');
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (!canCreate) {
    return <Page title={`新建${label}单`} plain backFallback={backFallback}><div className="empty">权限不足</div></Page>;
  }

  return (
    <Page title={`新建${label}单`} plain backFallback={backFallback}
      onBack={() => (dirty ? setSheet('leave') : back(backFallback))}
      footer={<button type="button" className="btn primary block" disabled={saving} onClick={save}>{saving ? '保存中…' : `确认${label}`}</button>}>
      <div className="form">
        <Field label={kind === 'RECEIPT' ? '客户' : '供应商'} required onClick={canViewParty ? () => setSheet('party') : undefined}><span className="value ellipsis">{party?.name || <span className="muted">{canViewParty ? '请选择' : (kind === 'RECEIPT' ? '无客户档案权限' : '无供应商档案权限')}</span>}</span></Field>
        {party && party.debtBalance !== undefined ? <Field label="当前欠款"><span className="value danger"><Amount value={party.debtBalance} hide={hideAmounts} /></span></Field> : null}
        {party && party.payableBalance !== undefined ? <Field label="当前应付"><span className="value danger"><Amount value={party.payableBalance} hide={hideAmounts} /></span></Field> : null}
        <Field label={`${label}金额`} required><PriceInput value={amount} onChange={(v) => { setAmount(v); setDirty(true); }} /></Field>
        <Field label="优惠金额"><PriceInput value={discount} onChange={(v) => { setDiscount(v); setDirty(true); }} /></Field>
        <Field label="结算账户" required onClick={() => setSheet('account')}><span className="value">{accounts.find((a) => a.id === accountId)?.name || <span className="muted">请选择</span>}</span></Field>
        <Field label="日期"><input type="date" value={bizDate} onChange={(e) => { setBizDate(e.target.value); setDirty(true); }} /></Field>
        <Field label="备注"><input value={remark} onChange={(e) => { setRemark(e.target.value); setDirty(true); }} placeholder="选填" /></Field>
      </div>
      {party && canSeeUnpaid ? (
        <section className="card">
          <div className="card-title">按单核销 <small>不勾选则直接冲减总欠款</small></div>
          <ErrorBox error={unpaidError} onRetry={loadUnpaid} />
          {orders === null ? <Loading /> : orders.length === 0 ? (unpaidError ? null : <div className="empty">没有未结清的单据</div>) : orders.map((order) => {
            const alloc = allocations.find((a) => a.orderId === order.id);
            return (
              <button key={order.id} type="button" className={`option ${selected.has(order.id) ? 'selected' : ''}`}
                onClick={() => { setDirty(true); setSelected((prev) => { const next = new Set(prev); if (next.has(order.id)) next.delete(order.id); else next.add(order.id); return next; }); }}>
                <div className="grow"><div>{order.orderNo}</div><div className="sub">{shanghaiDate(order.orderDate)} · 单据 <Amount value={order.totalAmount} hide={hideAmounts} /></div></div>
                <div style={{ textAlign: 'right' }}><div className="danger">未结 <Amount value={order.unpaidAmount} hide={hideAmounts} /></div>{alloc ? <div className="sub accent">本次核销 <Amount value={alloc.amount} hide={hideAmounts} /></div> : null}</div>
              </button>
            );
          })}
          {orders && orders.length > 0 ? (
            <div className="row between" style={{ marginTop: 10 }}>
              <button type="button" className="chip" onClick={() => { setDirty(true); setSelected(new Set(orders.map((o) => o.id))); if (!amount) setAmount(round2(orders.reduce((s, o) => s + Number(o.unpaidAmount), 0))); }}>全选并带出金额</button>
              <span className="sub">已勾选未结 <Amount value={selectedUnpaid} hide={hideAmounts} /></span>
            </div>
          ) : null}
        </section>
      ) : null}
      {sheet === 'party' && canViewParty ? <PartyPicker kind={kind === 'RECEIPT' ? 'customer' : 'supplier'} selectedId={party?.id} onClose={() => setSheet('')} onPick={(p) => { setParty(p); setDirty(true); setSheet(''); }} /> : null}
      {sheet === 'account' ? <OptionSheet title="选择结算账户" value={accountId} onClose={() => setSheet('')} options={accounts.map((a) => ({ value: a.id, label: a.name }))} onPick={(v) => { setAccountId(v); setDirty(true); }} /> : null}
      {sheet === 'leave' ? <ConfirmSheet title="放弃编辑" danger confirmText="放弃" message={`当前${label}单尚未保存，确定放弃吗？`} onClose={() => setSheet('')} onConfirm={() => { setSheet(''); back(backFallback); }} /> : null}
    </Page>
  );
}

/** 日常收支（其他收入 / 其他支出）。 */
export function DailyFinancePage() {
  const { api, navigate, hideAmounts, can } = useApp();
  const canViewFinance = can('finance.view');
  const [type, setType] = useState<'OTHER_OUT' | 'OTHER_IN'>('OTHER_OUT');
  const [range, setRange] = useState<'thisMonth' | 'lastMonth' | 'today'>('thisMonth');
  const list = usePagedList<FlowRow>(async (page) => {
    if (!canViewFinance) return { items: [], total: 0, totalPages: 1, extra: null };
    const r = quickRange(range);
    const data = await api.get<{ items: FlowRow[]; total: number; totalPages: number; summary: { totalIn: number; totalOut: number } }>('/api/finance', { flowType: type, dateFrom: r.startDate, dateTo: r.endDate, page, pageSize: 20 });
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.summary };
  }, [type, range, canViewFinance]);
  const summary = list.extra as { totalIn: number; totalOut: number } | null;
  if (!canViewFinance) {
    return <Page title="日常收支" backFallback="/"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="日常收支" backFallback="/" header={(
      <>
        <Tabs value={type} onChange={setType} options={[{ value: 'OTHER_OUT', label: '支出' }, { value: 'OTHER_IN', label: '收入' }]} />
        <div className="row" style={{ marginTop: 8, gap: 8 }}>
          {([['today', '今日'], ['thisMonth', '本月'], ['lastMonth', '上月']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`chip ${range === key ? 'active' : ''}`} onClick={() => setRange(key)}>{label}</button>
          ))}
        </div>
        <div className="summary"><span>共 <b>{list.total}</b> 笔</span><span className="sep" /><span>合计 <b>{summary ? <Amount value={type === 'OTHER_IN' ? summary.totalIn : summary.totalOut} hide={hideAmounts} /> : '—'}</b></span></div>
      </>
    )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {groupByDay(list.items, (row) => row.bizDate).map((group) => (
        <div key={group.day}><div className="day-head">{dayHeading(group.day)}</div>{group.rows.map((row) => <FlowCard key={row.id} row={row} hide={hideAmounts} />)}</div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      <div style={{ height: 80 }} />
      {can('finance.record') && <Fab label="记一笔" onClick={() => navigate('/finance/daily/new', { type })} />}
    </Page>
  );
}

const CATEGORY_PRESETS: Record<'OTHER_IN' | 'OTHER_OUT', string[]> = {
  OTHER_OUT: ['房租', '水电', '工资', '运费', '餐费', '办公用品', '其他支出'],
  OTHER_IN: ['利息', '废品', '补贴', '其他收入'],
};

export function DailyFinanceEditorPage() {
  const { api, route, navigate, toast, can, back } = useApp();
  // v2.1.91：入口按 finance.record 门控（与日常收支列表「记一笔」入口一致）。
  const canRecord = can('finance.record');
  const [type, setType] = useState<'OTHER_OUT' | 'OTHER_IN'>(route.query.get('type') === 'OTHER_IN' ? 'OTHER_IN' : 'OTHER_OUT');
  const [amount, setAmount] = useState(0);
  const [category, setCategory] = useState('');
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [bizDate, setBizDate] = useState(shanghaiDate());
  const [remark, setRemark] = useState('');
  const [sheet, setSheet] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [saving, setSaving] = useState(false);
  // v2.1.96：记一笔的同步闩（同一 tick 连点两下会多记一笔收支）
  const savingRef = useRef(false);
  useEffect(() => {
    if (!canRecord) return;
    void loadAccounts(api).then((list) => { setAccounts(list); setAccountId(list.find((a) => a.isDefault)?.id || list[0]?.id || null); });
  }, [api, canRecord]);

  async function save() {
    if (savingRef.current) return;
    if (!canRecord) { toast('权限不足'); return; }
    if (!(amount > 0)) { toast('金额必须大于 0'); return; }
    if (!accountId) { toast('请选择资金账户'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      await api.post('/api/finance', { flowType: type, accountId, amount, category: category || null, bizDate, remark: remark || null });
      toast('已记录');
      // v2.1.95：日常收支列表读 GET /api/finance（要 finance.view）；没有该权限时不能跳过去吃 403
      if (can('finance.view')) navigate('/finance/daily', undefined, { replace: true });
      else back('/');
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const dailyBackFallback = can('finance.view') ? '/finance/daily' : '/';

  if (!canRecord) {
    return <Page title="记一笔" plain backFallback={dailyBackFallback}><div className="empty">权限不足</div></Page>;
  }

  return (
    <Page title="记一笔" plain backFallback={dailyBackFallback} onBack={() => (dirty ? setConfirmLeave(true) : back(dailyBackFallback))} header={<Tabs value={type} onChange={(v) => { setType(v); setDirty(true); }} options={[{ value: 'OTHER_OUT', label: '支出' }, { value: 'OTHER_IN', label: '收入' }]} />}
      footer={<button type="button" className="btn primary block" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>}>
      <div className="form">
        <Field label="金额" required><PriceInput value={amount} onChange={(v) => { setAmount(v); setDirty(true); }} placeholder="0.00" /></Field>
        <Field label="资金账户" required onClick={() => setSheet(true)}><span className="value">{accounts.find((a) => a.id === accountId)?.name || <span className="muted">请选择</span>}</span></Field>
        <Field label="日期"><input type="date" value={bizDate} onChange={(e) => { setBizDate(e.target.value); setDirty(true); }} /></Field>
        <Field label="类别"><input value={category} onChange={(e) => { setCategory(e.target.value); setDirty(true); }} placeholder="如 房租、水电" /></Field>
        <Field label="备注"><input value={remark} onChange={(e) => { setRemark(e.target.value); setDirty(true); }} placeholder="选填" /></Field>
      </div>
      <div className="chips" style={{ marginTop: 12 }}>
        {CATEGORY_PRESETS[type].map((name) => <button key={name} type="button" className={`chip ${category === name ? 'active' : ''}`} onClick={() => { setCategory(name); setDirty(true); }}>{name}</button>)}
      </div>
      {sheet ? <OptionSheet title="选择资金账户" value={accountId} onClose={() => setSheet(false)} options={accounts.map((a) => ({ value: a.id, label: a.name }))} onPick={(v) => { setAccountId(v); setDirty(true); }} /> : null}
      {confirmLeave ? <ConfirmSheet title="放弃编辑" danger confirmText="放弃" message="当前收支记录尚未保存，确定放弃吗？" onClose={() => setConfirmLeave(false)} onConfirm={() => { setConfirmLeave(false); back(dailyBackFallback); }} /> : null}
    </Page>
  );
}

export function FundFlowsPage() {
  const { api, hideAmounts, can } = useApp();
  const canViewFinance = can('finance.view');
  const [accountId, setAccountId] = useState('');
  const [range, setRange] = useState<'today' | 'thisMonth' | 'lastMonth'>('thisMonth');
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const list = usePagedList<FlowRow>(async (page) => {
    if (!canViewFinance) return { items: [], total: 0, totalPages: 1, extra: null };
    const r = quickRange(range);
    const data = await api.get<{ items: FlowRow[]; total: number; totalPages: number; accounts: AccountOption[]; summary: { totalIn: number; totalOut: number; netAmount: number } }>('/api/finance', { accountId, dateFrom: r.startDate, dateTo: r.endDate, page, pageSize: 20 });
    if (page === 1) setAccounts(data.accounts || []);
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.summary };
  }, [accountId, range, canViewFinance]);
  const summary = list.extra as { totalIn: number; totalOut: number; netAmount: number } | null;
  if (!canViewFinance) {
    return <Page title="资金流水" backFallback="/functions"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="资金流水" backFallback="/functions" header={(
      <>
        <div className="chips" style={{ marginTop: 4 }}>
          {([['today', '今日'], ['thisMonth', '本月'], ['lastMonth', '上月']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`chip ${range === key ? 'active' : ''}`} onClick={() => setRange(key)}>{label}</button>
          ))}
        </div>
        <div className="chips" style={{ marginTop: 8 }}>
          <button type="button" className={`chip ${!accountId ? 'active' : ''}`} onClick={() => setAccountId('')}>全部账户</button>
          {accounts.map((a) => <button key={a.id} type="button" className={`chip ${accountId === a.id ? 'active' : ''}`} onClick={() => setAccountId(a.id)}>{a.name}</button>)}
        </div>
        <div className="summary">
          <span>收入 <b className="ok">{summary ? <Amount value={summary.totalIn} hide={hideAmounts} /> : '—'}</b></span><span className="sep" />
          <span>支出 <b className="danger">{summary ? <Amount value={summary.totalOut} hide={hideAmounts} /> : '—'}</b></span>
        </div>
      </>
    )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {groupByDay(list.items, (row) => row.bizDate).map((group) => (
        <div key={group.day}><div className="day-head">{dayHeading(group.day)}</div>{group.rows.map((row) => <FlowCard key={row.id} row={row} hide={hideAmounts} />)}</div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
    </Page>
  );
}

export function AccountsPage() {
  const { api, hideAmounts, can } = useApp();
  const canViewAccounts = can('finance.view') || can('finance.account.manage');
  const [data, setData] = useState<{ items: AccountOption[]; totalBalance?: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    if (!canViewAccounts) return;
    setError(null);
    try { setData(await api.get('/api/finance/accounts')); } catch (err) { setError(err); }
  }, [api, canViewAccounts]);
  useEffect(() => { void load(); }, [load]);
  if (!canViewAccounts) {
    return <Page title="账户" backFallback="/functions"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="账户" backFallback="/functions">
      <ErrorBox error={error} onRetry={load} />
      {!data && !error ? <Loading /> : null}
      {data ? (
        <>
          <div className="status-banner"><div>账户总余额</div><div className="big">{data.totalBalance === undefined ? '—' : <Amount value={data.totalBalance} hide={hideAmounts} />}</div></div>
          {data.items.map((account) => (
            <div key={account.id} className="list-card row between">
              <div><div className="title">{account.name}{account.isDefault ? <span className="tag" style={{ marginLeft: 6 }}>默认</span> : null}</div><div className="meta">{ACCOUNT_TYPE_LABELS[account.type || ''] || account.type}</div></div>
              <span className="amount">{account.balance === undefined ? '—' : <Amount value={account.balance} hide={hideAmounts} />}</span>
            </div>
          ))}
        </>
      ) : null}
    </Page>
  );
}

interface ReconRow { id: string; name: string; phone?: string; openingDebt: number; periodDebt: number; cumulativeDebt: number }

export function ReconciliationPage() {
  const { api, navigate, hideAmounts, can } = useApp();
  // v2.1.91：客户/供应商对账 Tab 按 sensitive.customerDebt / sensitive.supplierDebt 动态构建
  // （与后端 /api/finance/reconciliation 的敏感权限一致），初始取首个有权类型。
  // v2.2.02：列表接口同时要 finance.view。旧代码只看敏感权限，只有 sensitive.* 而没有 finance.view 的
  // 员工进来能看到 Tab，点下去每个都是 403——两个门控必须同时成立。
  const canViewFinance = can('finance.view');
  const tabOptions = ([
    canViewFinance && can('sensitive.customerDebt') ? { value: 'CUSTOMER', label: '客户对账' } : null,
    canViewFinance && can('sensitive.supplierDebt') ? { value: 'SUPPLIER', label: '供应商对账' } : null,
  ] as const).filter((option): option is { value: 'CUSTOMER' | 'SUPPLIER'; label: string } => option !== null);
  const [kind, setKind] = useState<'CUSTOMER' | 'SUPPLIER'>(tabOptions[0]?.value ?? 'CUSTOMER');
  const [range, setRange] = useState<'thisMonth' | 'lastMonth'>('thisMonth');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const list = usePagedList<ReconRow>(async (page) => {
    if (tabOptions.length === 0) return { items: [], total: 0, totalPages: 1, extra: null };
    const r = quickRange(range);
    const data = await api.get<{ items: ReconRow[]; total: number; totalPages: number; summary: { cumulativeDebt: number; periodDebt: number } }>('/api/finance/reconciliation', { kind, dateFrom: r.startDate, dateTo: r.endDate, q, page, pageSize: 20 });
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.summary };
  }, [kind, range, q, tabOptions.length]);
  const summary = list.extra as { cumulativeDebt: number; periodDebt: number } | null;
  return (
    <Page title="对账" backFallback="/" header={(
      <>
        {tabOptions.length > 0 ? <Tabs value={kind} onChange={setKind} options={tabOptions} /> : null}
        <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} placeholder="名称 / 电话" />
        <div className="row" style={{ marginTop: 8, gap: 8 }}>
          <button type="button" className={`chip ${range === 'thisMonth' ? 'active' : ''}`} onClick={() => setRange('thisMonth')}>本月</button>
          <button type="button" className={`chip ${range === 'lastMonth' ? 'active' : ''}`} onClick={() => setRange('lastMonth')}>上月</button>
        </div>
        {tabOptions.length > 0 ? <div className="summary"><span>本期新增 <b>{summary ? <Amount value={summary.periodDebt} hide={hideAmounts} /> : '—'}</b></span><span className="sep" /><span>累计欠款 <b className="danger">{summary ? <Amount value={summary.cumulativeDebt} hide={hideAmounts} /> : '—'}</b></span></div> : null}
      </>
    )}>
      {tabOptions.length === 0 ? <div className="empty">权限不足</div> : null}
      <ErrorBox error={list.error} onRetry={list.reload} />
      {list.items.map((row) => (
        <button key={row.id} type="button" className="list-card" onClick={() => navigate(`/reconciliation/${kind === 'CUSTOMER' ? 'customer' : 'supplier'}/${row.id}`, { range })}>
          <div className="row between"><span className="title ellipsis grow">{row.name}</span><span className="amount danger"><Amount value={row.cumulativeDebt} hide={hideAmounts} /></span></div>
          <div className="row between meta"><span>期初 <Amount value={row.openingDebt} hide={hideAmounts} /></span><span>本期 <Amount value={row.periodDebt} hide={hideAmounts} /></span></div>
        </button>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
    </Page>
  );
}

interface LedgerEntry { id: string; seq: number; bizDate: string; docNo: string; docType: string; receivableAmount: number; receivedAmount: number; debtDelta: number; cumulativeDebt: number; remark?: string; items: Array<{ productName?: string; qty: number; amount: number }> }

export function ReconciliationDetailPage() {
  const { api, route, toast, hideAmounts, can } = useApp();
  const kind = route.params.kind === 'supplier' ? 'SUPPLIER' : 'CUSTOMER';
  const id = route.params.id;
  const [range, setRange] = useState<'thisMonth' | 'lastMonth'>(route.query.get('range') === 'lastMonth' ? 'lastMonth' : 'thisMonth');
  const [data, setData] = useState<{ party: { name: string; phone?: string; openingDebt: number; periodDebt: number; cumulativeDebt: number }; entries: LedgerEntry[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const r = quickRange(range);
  // v2.1.93：对账单切「本月/上月」时，旧的慢响应不能覆盖当前月份的流水
  const loadSeq = useRef(0);
  // v2.1.99：导出是写文件的异步操作，连点右上角「导出」会同时起两次下载/两次分享面板。
  // 同步 ref 作闩，`exporting` 只管按钮置灰。
  const exportingRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  // v2.2.02：对账单详情接口要 finance.view + 对应 sensitive.customerDebt / sensitive.supplierDebt。
  // 旧代码只按导出按钮门控，缺权限时直接进来就是一片 403 错误框（深链/旧书签能绕到）。
  const canViewFinance = can('finance.view');
  const canSeeDebt = can(kind === 'CUSTOMER' ? 'sensitive.customerDebt' : 'sensitive.supplierDebt');
  const canViewReconciliationList = canViewFinance && (can('sensitive.customerDebt') || can('sensitive.supplierDebt'));
  const allowed = canViewFinance && canSeeDebt;
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    setData(null);
    if (!allowed) return;
    try {
      const next = await api.get<{ party: { name: string; phone?: string; openingDebt: number; periodDebt: number; cumulativeDebt: number }; entries: LedgerEntry[] }>('/api/finance/reconciliation', { kind, partyId: id, dateFrom: r.startDate, dateTo: r.endDate });
      if (seq === loadSeq.current) setData(next);
    } catch (err) {
      if (seq === loadSeq.current) setError(err);
    }
  }, [api, kind, id, r.startDate, r.endDate, allowed]);
  useEffect(() => { void load(); }, [load]);

  async function exportExcel() {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const query = new URLSearchParams({ kind, partyId: id, dateFrom: r.startDate, dateTo: r.endDate, showItems: 'true' });
      const result = await downloadApiFile(`/api/finance/reconciliation/export?${query}`, `对账单-${data?.party.name || ''}.xlsx`);
      if (!result.ok && result.error && result.error !== 'cancelled') toast(`导出失败：${result.error}`);
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }

  return (
    <Page title="对账单" backFallback={canViewReconciliationList ? '/reconciliation' : '/'}
      right={allowed && data && can('finance.export') ? <button type="button" className="sub accent" disabled={exporting} onClick={exportExcel}>{exporting ? '导出中…' : '导出'}</button> : undefined}
      header={(
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className={`chip ${range === 'thisMonth' ? 'active' : ''}`} onClick={() => setRange('thisMonth')}>本月</button>
          <button type="button" className={`chip ${range === 'lastMonth' ? 'active' : ''}`} onClick={() => setRange('lastMonth')}>上月</button>
          <span className="sub">{r.startDate} 至 {r.endDate}</span>
        </div>
      )}>
      <ErrorBox error={error} onRetry={load} />
      {!allowed ? <div className="empty">权限不足</div> : null}
      {!data && !error && allowed ? <Loading /> : null}
      {data ? (
        <>
          <div className="status-banner">
            <div style={{ fontSize: 17, fontWeight: 700 }}>{data.party.name}</div>
            <div className="row between" style={{ marginTop: 8 }}>
              <span>期初 <Amount value={data.party.openingDebt} hide={hideAmounts} /></span>
              <span>本期 <Amount value={data.party.periodDebt} hide={hideAmounts} /></span>
            </div>
            <div className="big"><Amount value={data.party.cumulativeDebt} hide={hideAmounts} /></div>
            <div className="sub" style={{ color: 'rgba(255,255,255,.9)' }}>{kind === 'CUSTOMER' ? '累计应收欠款' : '累计应付欠款'}</div>
          </div>
          <section className="card">
            {data.entries.length === 0 ? <div className="empty">本期没有往来记录</div> : data.entries.map((entry) => (
              <div key={entry.id} className="option" style={{ alignItems: 'flex-start' }}>
                <div className="grow">
                  <div>{entry.docType} · {entry.docNo}</div>
                  <div className="sub">{entry.bizDate}{entry.items?.length ? ` · ${entry.items.length} 种商品` : ''}</div>
                  {entry.remark ? <div className="sub">{entry.remark}</div> : null}
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className={entry.debtDelta > 0 ? 'danger' : 'ok'}>{entry.debtDelta > 0 ? '+' : ''}{hideAmounts ? '****' : money(entry.debtDelta)}</div>
                  <div className="sub">结余 {hideAmounts ? '****' : money(entry.cumulativeDebt)}</div>
                </div>
              </div>
            ))}
          </section>
          <KV k="" v={<span className="sub">导出 Excel 可通过系统分享发送给客户</span>} />
        </>
      ) : null}
    </Page>
  );
}
