import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, SearchBar, Amount, ErrorBox, LoadMore, Loading, KV, Field, Sheet, usePagedList, ConfirmSheet } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { PriceInput } from '../components/LineItems.tsx';
import { describeError } from '../lib/api.ts';
import { orderStatusText, shanghaiDate } from '../lib/format.ts';

interface CustomerRow {
  id: string; name: string; phone?: string | null; contact?: string | null; address?: string | null; creditLimit?: number; debtBalance?: number;
  isDefaultWalkIn?: boolean; isDefaultWholesale?: boolean; paymentTerms?: string | null; remark?: string | null;
  /** v2.1.23：false = 已停用（开单不可选） */
  isEnabled?: boolean;
  /** v2.1.91：false = 已软删除（详情页不再给「开单」入口） */
  isActive?: boolean;
}
interface SupplierRow { id: string; name: string; phone?: string | null; contact?: string | null; address?: string | null; payableBalance?: number; remark?: string | null }

export function buildCustomerEditorPayload(form: { name: string; phone: string; contact: string; address: string; creditLimit: number; debtBalance: number; paymentTerms: string; remark: string }, canEditDebt: boolean, isNew: boolean) {
  const body: Record<string, unknown> = { name: form.name.trim(), phone: form.phone || null, contact: form.contact || null, address: form.address || null, paymentTerms: form.paymentTerms || null, remark: form.remark || null };
  if (canEditDebt) body.creditLimit = form.creditLimit;
  if (isNew && canEditDebt && form.debtBalance) body.debtBalance = form.debtBalance;
  return body;
}

export function buildSupplierEditorPayload(form: { name: string; phone: string; contact: string; address: string; payableBalance: number; remark: string }, canEditDebt: boolean, isNew: boolean) {
  const body: Record<string, unknown> = { name: form.name.trim(), phone: form.phone || null, contact: form.contact || null, address: form.address || null, remark: form.remark || null };
  if (isNew && canEditDebt) body.payableBalance = form.payableBalance;
  return body;
}

/** 客户价格类型标签：系统以默认零售/批发客户区分价格口径，其余显示账期。 */
function customerTag(row: CustomerRow) {
  if (row.isEnabled === false) return <span className="tag gray" data-customer-disabled>已停用</span>;
  if (row.isDefaultWalkIn) return <span className="tag">零售价</span>;
  if (row.isDefaultWholesale) return <span className="tag">批发价</span>;
  if (row.paymentTerms) return <span className="tag gray">{row.paymentTerms}</span>;
  return null;
}

export function CustomersPage() {
  const { api, navigate, hideAmounts, can, toast } = useApp();
  const canViewCustomers = can('customers.view');
  const canViewCustomerDebt = can('sensitive.customerDebt');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const [onlyDebtors, setOnlyDebtors] = useState(false);
  const [menuFor, setMenuFor] = useState<CustomerRow | null>(null);
  // v2.1.98：启用/停用客户是写操作，用同步闩防重并在失败时提示原因
  const togglingRef = useRef(false);
  async function toggleCustomerEnabled(target: CustomerRow) {
    if (togglingRef.current) return;
    togglingRef.current = true;
    setMenuFor(null);
    try {
      await api.patch(`/api/customers/${target.id}`, { isEnabled: target.isEnabled === false });
      list.reload();
    } catch (err) {
      toast(describeError(err, '操作失败'));
      list.reload();
    } finally {
      togglingRef.current = false;
    }
  }
  useEffect(() => {
    if (!canViewCustomerDebt) setOnlyDebtors(false);
  }, [canViewCustomerDebt]);
  const list = usePagedList<CustomerRow>(async (page) => {
    if (!canViewCustomers) return { items: [], total: 0, totalPages: 1, extra: undefined };
    const data = await api.get<{ items: CustomerRow[]; total: number; totalPages: number; totalDebt?: number }>('/api/customers', { q, page, pageSize: 50, includeDisabled: '1', onlyDebtors: canViewCustomerDebt && onlyDebtors ? '1' : undefined });
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.totalDebt };
  }, [q, onlyDebtors, canViewCustomerDebt, canViewCustomers]);
  const totalDebt = list.extra as number | null | undefined;

  if (!canViewCustomers) {
    return <Page title="客户" backFallback="/"><div className="empty">权限不足</div></Page>;
  }

  return (
    <Page title="客户" backFallback="/"
      right={can('customers.create') ? <button type="button" className="icon-btn" aria-label="新增客户" onClick={() => navigate('/customers/new')}><Icon name="plus" /></button> : undefined}
      header={(
        <>
          <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} placeholder="客户名称 / 简拼 / 电话 / 联系人" />
          {canViewCustomerDebt ? <div className="row" style={{ marginTop: 8 }}>
            <button type="button" className={`chip ${onlyDebtors ? 'active' : ''}`} onClick={() => setOnlyDebtors((v) => !v)}>只看欠款客户</button>
          </div> : null}
          <div className="summary">
            <span>客户数量 <b>{list.total}</b></span><span className="sep" />
            <span>客户欠款 <b className="danger">{totalDebt == null ? '—' : <Amount value={totalDebt} hide={hideAmounts} />}</b></span>
          </div>
        </>
      )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {list.items.map((row) => (
        <div key={row.id} className="list-card row">
          <button type="button" className="grow" style={{ textAlign: 'left' }} onClick={() => navigate(`/customers/${row.id}`)}>
            <div className="row"><span className="title ellipsis">{row.name}</span>{customerTag(row)}</div>
            <div className="row between meta">
              <span>{row.phone || row.contact || ' '}</span>
              {row.debtBalance !== undefined ? <span>应收欠款 <b className={Number(row.debtBalance) > 0 ? 'danger' : ''}><Amount value={row.debtBalance} hide={hideAmounts} /></b></span> : null}
            </div>
          </button>
          <button type="button" className="icon-btn" aria-label="更多操作" onClick={() => setMenuFor(row)}><Icon name="more" /></button>
        </div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      {menuFor ? (
        <Sheet title={menuFor.name} onClose={() => setMenuFor(null)}>
          {can('sales.create') && menuFor.isEnabled !== false ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate('/sales/new', { customerId: menuFor.id, customerName: menuFor.name, ...(menuFor.isDefaultWalkIn ? { walkIn: '1' } : {}) }); }}>给该客户开单</button> : null}
          {can('finance.collect') ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate('/finance/orders/new', { kind: 'RECEIPT', partyId: menuFor.id, partyName: menuFor.name }); }}>收款</button> : null}
          {can('finance.view') && can('sensitive.customerDebt') ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate(`/reconciliation/customer/${menuFor.id}`); }}>对账单</button> : null}
          {can('customers.edit') ? <button type="button" className="option" onClick={() => { setMenuFor(null); navigate(`/customers/${menuFor.id}/edit`); }}>编辑资料</button> : null}
          {can('customers.edit') && !menuFor.isDefaultWalkIn && !menuFor.isDefaultWholesale ? (
            <button type="button" className="option" data-customer-toggle onClick={() => {
              const target = menuFor;
              void toggleCustomerEnabled(target);
            }}>{menuFor.isEnabled === false ? '启用客户' : '停用客户'}</button>
          ) : null}
        </Sheet>
      ) : null}
    </Page>
  );
}

export function CustomerDetailPage() {
  const { api, route, navigate, can, hideAmounts } = useApp();
  const id = route.params.id;
  const [customer, setCustomer] = useState<CustomerRow | null>(null);
  const [orders, setOrders] = useState<Array<{ id: string; orderNo: string; orderType: string; status: string; orderDate: string; receivableAmount: number; paymentStatus: string }> | null>(null);
  const [error, setError] = useState<unknown>(null);
  // v2.2.02：「最近单据」单独的错误态。旧代码 catch 里 setOrders([])，接口失败就显示「暂无单据」，
  // 员工会以为这个客户确实没开过单（而不是没读到），进而重新开单或把欠款当成 0。
  const [ordersError, setOrdersError] = useState<unknown>(null);

  const canViewCustomers = can('customers.view');
  const customerBackFallback = canViewCustomers ? '/customers' : '/';
  // v2.1.91：无 sales.view 时不请求销售单、也不渲染「最近单据」区块（避免无谓 403 与空区块）
  const canViewSales = can('sales.view');
  /** v2.1.95：详情与「最近单据」是两路异步请求，先发的慢响应后回来会把另一个客户的资料与单据盖过来 */
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!canViewCustomers) return;
    const seq = ++loadSeq.current;
    setError(null);
    setOrdersError(null);
    try {
      const data = await api.get<{ customer: CustomerRow }>(`/api/customers/${id}`);
      if (seq !== loadSeq.current) return;
      setCustomer(data.customer);
      if (canViewSales) {
        api.get<{ items: typeof orders }>('/api/sales', { customerId: id, page: 1, pageSize: 20 }).then((res) => {
          if (seq !== loadSeq.current) return;
          setOrders(res.items || []);
        }).catch((err) => {
          if (seq !== loadSeq.current) return;
          setOrders([]);
          setOrdersError(err);
        });
      }
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err);
    }
  }, [api, id, canViewSales, canViewCustomers]);
  useEffect(() => { void load(); }, [load]);

  if (!canViewCustomers) return <Page title="客户详情" backFallback={customerBackFallback}><div className="empty">权限不足</div></Page>;
  if (error) return <Page title="客户详情" backFallback={customerBackFallback}><ErrorBox error={error} onRetry={load} /></Page>;
  if (!customer) return <Page title="客户详情" backFallback={customerBackFallback}><Loading /></Page>;

  return (
    <Page title="客户详情" backFallback="/customers"
      right={can('customers.edit') ? <button type="button" className="sub accent" onClick={() => navigate(`/customers/${id}/edit`)}>编辑</button> : undefined}>
      <div className="status-banner">
        <div className="row between"><span style={{ fontSize: 18, fontWeight: 700 }}>{customer.name}</span>{customerTag(customer)}</div>
        <div className="sub" style={{ color: 'rgba(255,255,255,.9)', marginTop: 6 }}>应收欠款</div>
        <div className="big">{customer.debtBalance === undefined ? '—' : <Amount value={customer.debtBalance} hide={hideAmounts} />}</div>
      </div>
      <div className="btn-row" style={{ marginTop: 12 }}>
        {/* v2.1.91：已停用 / 已删除的客户不显示「开单」——服务端 `salesCreateCustomerBlockReason` 会直接拒绝，
            列表页的「更多操作」也早已按 `isEnabled !== false` 隐藏，详情页漏了这一处。 */}
        {can('sales.create') && customer.isEnabled !== false && customer.isActive !== false ? (
          <button type="button" className="btn blue" onClick={() => navigate('/sales/new', { customerId: customer.id, customerName: customer.name, ...(customer.isDefaultWalkIn ? { walkIn: '1' } : {}) })}>开单</button>
        ) : null}
        {can('finance.collect') ? <button type="button" className="btn primary" onClick={() => navigate('/finance/orders/new', { kind: 'RECEIPT', partyId: customer.id, partyName: customer.name })}>收款</button> : null}
        {can('finance.view') && can('sensitive.customerDebt') ? <button type="button" className="btn ghost" onClick={() => navigate(`/reconciliation/customer/${customer.id}`)}>对账</button> : null}
      </div>
      <section className="card">
        <KV k="联系人" v={customer.contact || '—'} />
        <KV k="电话" v={customer.phone ? <a className="accent" href={`tel:${customer.phone}`}>{customer.phone}</a> : '—'} />
        <KV k="地址" v={customer.address || '—'} />
        {customer.creditLimit !== undefined ? <KV k="信用额度" v={<Amount value={customer.creditLimit} hide={hideAmounts} />} /> : null}
        <KV k="账期" v={customer.paymentTerms || '—'} />
        {customer.remark ? <KV k="备注" v={customer.remark} /> : null}
      </section>
      {canViewSales ? (
        <section className="card">
          <div className="card-title">最近单据</div>
          <ErrorBox error={ordersError} onRetry={load} />
          {orders === null ? <Loading /> : orders.length === 0 ? (ordersError ? null : <div className="empty">暂无单据</div>) : orders.map((order) => (
            <button key={order.id} type="button" className="option" onClick={() => navigate(`/sales/${order.id}`)}>
              <div className="grow"><div>{order.orderNo}</div><div className="sub">{shanghaiDate(order.orderDate)}</div></div>
              <div style={{ textAlign: 'right' }}><div className="num"><Amount value={order.receivableAmount} hide={hideAmounts} /></div><div className="sub">{orderStatusText(order)}</div></div>
            </button>
          ))}
        </section>
      ) : null}
      <div style={{ height: 24 }} />
    </Page>
  );
}

export function CustomerEditorPage() {
  const { api, route, navigate, back, toast, can, hideAmounts } = useApp();
  const id = route.params.id || null;
  // v2.1.91：对齐 SupplierEditorPage 的 readOnly 模式——编辑需 customers.edit、新建需 customers.create，
  // 无权限时输入只读、隐藏保存按钮（删除按钮仍按 customers.delete 独立门控）
  const readOnly = id ? !can('customers.edit') : !can('customers.create');
  const [form, setForm] = useState({ name: '', phone: '', contact: '', address: '', creditLimit: 0, debtBalance: 0, paymentTerms: '', remark: '' });
  const [loaded, setLoaded] = useState(!id);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  // v2.1.93：旧代码在加载失败时只 toast 一下、`loaded` 永远不置 true——页面永久卡在 <Loading />，
  // 还不容易发现是失败了。现在单独记 loadError，渲染可重试的 ErrorBox。
  const [loadError, setLoadError] = useState<unknown>(null);
  // v2.1.91：删除防重锁（删除按钮已按 customers.delete 门控）；关确认框重开也不能重复提交
  const [deleting, setDeleting] = useState(false);
  const [isDefaultCustomer, setIsDefaultCustomer] = useState(false);
  // v2.1.96：保存的同步闩（`saving` 是 state，同一 tick 连点两下「保存」会 PATCH 两次）
  const savingRef = useRef(false);
  // v2.1.96：加载序号。旧代码卸载后异步回来照样 setState，`id` 变了也不作废旧请求——
  // A 的档案晚回来会盖掉 B 的表单，保存一次就把 A 的字段写到 B 上。
  const loadSeq = useRef(0);
  const set = (patch: Partial<typeof form>) => { setDirty(true); setForm((prev) => ({ ...prev, ...patch })); };

  useEffect(() => () => { loadSeq.current += 1; }, []);

  const canViewCustomers = can('customers.view');
  const editorBackFallback = canViewCustomers ? '/customers' : '/';

  /** 读取客户档案：成功填表，失败记 loadError（页面给可重试的 ErrorBox），无论成败都结束 loading。 */
  const load = useCallback(async () => {
    if (!id || !canViewCustomers) { setLoaded(true); return; }
    const seq = ++loadSeq.current;
    setLoaded(false);
    setLoadError(null);
    try {
      const { customer } = await api.get<{ customer: CustomerRow }>(`/api/customers/${id}`);
      if (seq !== loadSeq.current) return;
      setForm({ name: customer.name, phone: customer.phone || '', contact: customer.contact || '', address: customer.address || '', creditLimit: Number(customer.creditLimit ?? 0), debtBalance: 0, paymentTerms: customer.paymentTerms || '', remark: customer.remark || '' });
      setIsDefaultCustomer(Boolean(customer.isDefaultWalkIn || customer.isDefaultWholesale));
      setDirty(false);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(err);
    } finally {
      if (seq === loadSeq.current) setLoaded(true);
    }
  }, [api, id, canViewCustomers]);

  useEffect(() => {
    if (!id) return;
    void load();
  }, [id, load]);

  async function save() {
    if (savingRef.current) return;
    if (readOnly) return;
    if (!form.name.trim()) { toast('请输入客户名称'); return; }
    savingRef.current = true;
    setSaving(true);
    const body = buildCustomerEditorPayload(form, can('sensitive.customerDebt'), !id);
    // v2.1.96：保存走的是 customers.create / customers.edit，而保存后跳的详情页要读 GET /api/customers/:id
    // （要 customers.view）。只看不到详情页的员工旧代码被送到 403，看起来像「没保存上」。
    const canViewCustomers = can('customers.view');
    try {
      if (id) {
        await api.patch(`/api/customers/${id}`, body);
        toast('客户已保存');
        if (canViewCustomers) navigate(`/customers/${id}`, undefined, { replace: true });
        else back('/');
      } else {
        const data = await api.post<{ customer: { id: string } }>('/api/customers', body);
        toast('客户已新增');
        if (canViewCustomers) navigate(`/customers/${data.customer.id}`, undefined, { replace: true });
        else back('/');
      }
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function remove() {
    if (!id || deleting || !can('customers.delete')) return;
    setDeleting(true);
    try {
      await api.del(`/api/customers/${id}`);
      toast('客户已删除');
      if (canViewCustomers) navigate('/customers', undefined, { replace: true });
      else back('/');
    } catch (err) {
      toast(describeError(err, '删除失败'));
    } finally {
      setDeleting(false);
    }
  }

  if (id && !canViewCustomers) return <Page title="编辑客户" backFallback={editorBackFallback}><div className="empty">权限不足</div></Page>;
  if (!loaded) return <Page title="编辑客户" backFallback={editorBackFallback}><Loading /></Page>;
  if (loadError) return <Page title={id ? '编辑客户' : '新增客户'} backFallback={editorBackFallback}><ErrorBox error={loadError} onRetry={load} /></Page>;
  return (
    <Page title={id ? '编辑客户' : '新增客户'} plain backFallback={editorBackFallback}
      onBack={() => (!readOnly && dirty ? setConfirmLeave(true) : back(editorBackFallback))}
      footer={readOnly ? undefined : <button type="button" className="btn primary block" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>}>
      <div className="form">
        <Field label="客户名称" required><input value={form.name} readOnly={readOnly} onChange={(e) => set({ name: e.target.value })} placeholder="必填" /></Field>
        <Field label="联系人"><input value={form.contact} readOnly={readOnly} onChange={(e) => set({ contact: e.target.value })} placeholder="选填" /></Field>
        <Field label="电话"><input value={form.phone} readOnly={readOnly} onChange={(e) => set({ phone: e.target.value })} placeholder="选填" inputMode="tel" /></Field>
        <Field label="地址"><input value={form.address} readOnly={readOnly} onChange={(e) => set({ address: e.target.value })} placeholder="选填" /></Field>
      </div>
      <div className="form">
        {can('sensitive.customerDebt') ? <Field label="信用额度">{readOnly ? <span className="value num"><Amount value={form.creditLimit} hide={hideAmounts} /></span> : <PriceInput value={form.creditLimit} onChange={(v) => set({ creditLimit: v })} />}</Field> : null}
        {!id && can('sensitive.customerDebt') ? <Field label="期初欠款">{readOnly ? <span className="value num"><Amount value={form.debtBalance} hide={hideAmounts} /></span> : <PriceInput value={form.debtBalance} onChange={(v) => set({ debtBalance: v })} />}</Field> : null}
        <Field label="账期"><input value={form.paymentTerms} readOnly={readOnly} onChange={(e) => set({ paymentTerms: e.target.value })} placeholder="如 月结" /></Field>
        <Field label="备注"><input value={form.remark} readOnly={readOnly} onChange={(e) => set({ remark: e.target.value })} placeholder="选填" /></Field>
      </div>
      {id && can('customers.delete') && !isDefaultCustomer ? <button type="button" className="btn danger block" style={{ marginTop: 16 }} disabled={deleting} onClick={() => setConfirmDelete(true)}>删除客户</button> : null}
      {confirmDelete && can('customers.delete') ? <ConfirmSheet title="删除客户" danger confirmText="删除" message={`确定删除客户「${form.name}」吗？有欠款或单据的客户服务器会拒绝删除。`} onClose={() => setConfirmDelete(false)} onConfirm={remove} /> : null}
      {confirmLeave ? <ConfirmSheet title="放弃编辑" danger confirmText="放弃" message="客户资料尚未保存，确定放弃吗？" onClose={() => setConfirmLeave(false)} onConfirm={() => { setConfirmLeave(false); back(editorBackFallback); }} /> : null}
    </Page>
  );
}

export function SuppliersPage() {
  const { api, navigate, hideAmounts, can } = useApp();
  const canViewSuppliers = can('suppliers.view');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const list = usePagedList<SupplierRow>(async (page) => {
    if (!canViewSuppliers) return { items: [], total: 0, totalPages: 1, extra: undefined };
    const data = await api.get<{ items: SupplierRow[]; total: number; totalPages: number; totalPayable?: number }>('/api/suppliers', { q, page, pageSize: 50 });
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.totalPayable };
  }, [q, canViewSuppliers]);
  const totalPayable = list.extra as number | null | undefined;
  if (!canViewSuppliers) {
    return <Page title="供应商" backFallback="/"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="供应商" backFallback="/"
      right={can('suppliers.manage') ? <button type="button" className="icon-btn" aria-label="新增供应商" onClick={() => navigate('/suppliers/new')}><Icon name="plus" /></button> : undefined}
      header={(
        <>
          <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} placeholder="供应商名称 / 简拼 / 联系人" />
          <div className="summary">
            <span>供应商数量 <b>{list.total}</b></span><span className="sep" />
            <span>应付欠款 <b className="danger">{totalPayable == null ? '—' : <Amount value={totalPayable} hide={hideAmounts} />}</b></span>
          </div>
        </>
      )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {list.items.map((row) => (
        <button key={row.id} type="button" className="list-card" onClick={() => navigate(`/suppliers/${row.id}/edit`)}>
          <div className="title ellipsis">{row.name}</div>
          <div className="row between meta">
            <span>{[row.contact, row.phone].filter(Boolean).join(' · ') || ' '}</span>
            {row.payableBalance !== undefined ? <span>应付 <b className={Number(row.payableBalance) > 0 ? 'danger' : ''}><Amount value={row.payableBalance} hide={hideAmounts} /></b></span> : null}
          </div>
        </button>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
    </Page>
  );
}

export function SupplierEditorPage() {
  const { api, route, navigate, back, toast, can, hideAmounts } = useApp();
  const id = route.params.id || null;
  const [form, setForm] = useState({ name: '', phone: '', contact: '', address: '', payableBalance: 0, remark: '' });
  const [loaded, setLoaded] = useState(!id);
  const [saving, setSaving] = useState(false);
  // v2.1.94：对齐 CustomerEditorPage——加载失败或记录不存在时用 loadError 阻断表单渲染，
  // 旧代码只 toast 一下（网络失败）或什么都不说（记录不存在），页面依旧渲染一张空白表单，
  // 保存一次就把空白值写成供应商名称。
  const [loadError, setLoadError] = useState<unknown>(null);
  const [dirty, setDirty] = useState(false);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);
  // v2.1.96：保存的同步闩（state 判定挡不住同一 tick 的连点）
  const savingRef = useRef(false);
  const set = (patch: Partial<typeof form>) => { setDirty(true); setForm((prev) => ({ ...prev, ...patch })); };

  const canViewSuppliers = can('suppliers.view');
  const supplierBackFallback = canViewSuppliers ? '/suppliers' : '/';

  useEffect(() => {
    if (!id || !canViewSuppliers) {
      setLoaded(true);
      return undefined;
    }
    // v2.1.95：id 变了（同一组件被复用到另一个供应商）要重新进 loading 并清掉旧错误——
    // 旧代码不重置 loaded 也不取消，旧档案的表单一直挂着，保存一次就把 A 的字段写到 B 上；
    // 组件卸载后异步回来的 setState 也会落在已卸载的组件上。
    let alive = true;
    setLoaded(false);
    setLoadError(null);
    // 供应商接口没有单条查询，按列表检索后取匹配 ID
    void (async () => {
      try {
        let found = false;
        for (let page = 1; page <= 20; page += 1) {
          const data = await api.get<{ items: SupplierRow[]; totalPages: number }>('/api/suppliers', { page, pageSize: 100 });
          if (!alive) return;
          const hit = data.items.find((item) => item.id === id);
          if (hit) {
            setForm({ name: hit.name, phone: hit.phone || '', contact: hit.contact || '', address: hit.address || '', payableBalance: Number(hit.payableBalance ?? 0), remark: hit.remark || '' });
            setDirty(false);
            found = true;
            break;
          }
          if (page >= data.totalPages) break;
        }
        if (!alive) return;
        if (!found) setLoadError(new Error('该供应商不存在或已被删除'));
      } catch (err) {
        if (!alive) return;
        setLoadError(err);
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => { alive = false; };
  }, [api, id, canViewSuppliers]);

  async function save() {
    if (savingRef.current) return;
    const readOnly = !can('suppliers.manage');
    if (readOnly) return;
    if (!form.name.trim()) { toast('请输入供应商名称'); return; }
    savingRef.current = true;
    setSaving(true);
    const canEditDebt = can('sensitive.supplierDebt');
    const body = buildSupplierEditorPayload(form, canEditDebt, !id);
    try {
      if (id) await api.patch('/api/suppliers', { id, ...body });
      else await api.post('/api/suppliers', body);
      toast('供应商已保存');
      // v2.1.96：保存用 suppliers.manage，列表页读 GET /api/suppliers（要 suppliers.view）。
      // 只管理不查看的员工旧代码一律被跳到列表页，落地就是一片 403。
      if (can('suppliers.view')) navigate('/suppliers', undefined, { replace: true });
      else back('/');
    } catch (err) {
      toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (id && !canViewSuppliers) return <Page title="供应商资料" backFallback={supplierBackFallback}><div className="empty">权限不足</div></Page>;
  if (!loaded) return <Page title="供应商" backFallback={supplierBackFallback}><Loading /></Page>;
  if (loadError) return <Page title={id ? '供应商资料' : '新增供应商'} backFallback={supplierBackFallback}><ErrorBox error={loadError} /></Page>;
  const readOnly = !can('suppliers.manage');
  const guardNav = (action: () => void) => {
    if (!readOnly && dirty) setPendingNav(() => action);
    else action();
  };
  return (
    <Page title={id ? '供应商资料' : '新增供应商'} plain backFallback={supplierBackFallback}
      onBack={() => guardNav(() => back(supplierBackFallback))}
      footer={readOnly ? undefined : <button type="button" className="btn primary block" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>}>
      <div className="form">
        <Field label="供应商名称" required><input value={form.name} readOnly={readOnly} onChange={(e) => set({ name: e.target.value })} placeholder="必填" /></Field>
        <Field label="联系人"><input value={form.contact} readOnly={readOnly} onChange={(e) => set({ contact: e.target.value })} placeholder="选填" /></Field>
        <Field label="电话"><input value={form.phone} readOnly={readOnly} onChange={(e) => set({ phone: e.target.value })} placeholder="选填" inputMode="tel" /></Field>
        <Field label="地址"><input value={form.address} readOnly={readOnly} onChange={(e) => set({ address: e.target.value })} placeholder="选填" /></Field>
        {can('sensitive.supplierDebt') ? (id ? <Field label="应付欠款"><span className="value danger num"><Amount value={form.payableBalance} hide={hideAmounts} /></span></Field>
          : <Field label="期初应付">{readOnly ? <span className="value num"><Amount value={form.payableBalance} hide={hideAmounts} /></span> : <PriceInput value={form.payableBalance} onChange={(v) => set({ payableBalance: v })} />}</Field>) : null}
        <Field label="备注"><input value={form.remark} readOnly={readOnly} onChange={(e) => set({ remark: e.target.value })} placeholder="选填" /></Field>
      </div>
      {id ? (
        <div className="btn-row" style={{ marginTop: 14 }}>
          {can('purchases.create') ? <button type="button" className="btn blue" onClick={() => guardNav(() => navigate('/purchases/new', { supplierId: id, supplierName: form.name }))}>进货</button> : null}
          {can('finance.pay') ? <button type="button" className="btn primary" onClick={() => guardNav(() => navigate('/finance/orders/new', { kind: 'PAYMENT', partyId: id, partyName: form.name }))}>付款</button> : null}
          {can('finance.view') && can('sensitive.supplierDebt') ? <button type="button" className="btn ghost" onClick={() => guardNav(() => navigate(`/reconciliation/supplier/${id}`))}>对账</button> : null}
        </div>
      ) : null}
      {pendingNav ? <ConfirmSheet title="放弃编辑" danger confirmText="放弃" message="供应商资料尚未保存，确定放弃吗？" onClose={() => setPendingNav(null)} onConfirm={() => { const fn = pendingNav; setPendingNav(null); fn(); }} /> : null}
    </Page>
  );
}
