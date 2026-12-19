'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, RotateCcw, Ban } from 'lucide-react';
import { PaginationBar } from '@/components/PaginationBar';
import { appAlert, appConfirm } from '@/lib/app-dialog';
import { formatBusinessDate } from '@/lib/business-date';
import { round2, sumMoney } from '@/lib/money';
import type { CurrentUser } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';

 type Account = { id: string; name: string };
type ReturnItem = { productName: string; spec: string | null; unit: string; unitRate: number; qty: number; unitPrice?: number; amount?: number };
// v2.1.91：接口同时给新老两套字段名（totalAmount/returnAmount、supplier.name/supplierName、sourcePurchaseOrder.orderNo/sourceOrderNo），
// 且无 sensitive.purchasePrice 时明细 unitPrice/amount 会被脱敏掉（undefined），展示层都要能兜住。
type PurchaseReturn = {
  id: string; returnNo: string; orderDate: string; status: string; totalQty?: number; returnAmount?: number; totalAmount?: number;
  debtOffsetAmount: number; cashRefundAmount: number; remark: string | null;
  sourceOrderNo?: string; supplierName?: string;
  supplier?: { name?: string | null } | null; sourcePurchaseOrder?: { orderNo?: string | null } | null;
  items: ReturnItem[]; account: Account | null;
};
type SourceItem = { id: string; productId: string; variantId: string | null; productName: string; spec: string | null; unit: string; unitRate: number; qty: number; unitPrice?: number; returnedQty: number; remainingQty: number };
type SourceOrder = { id: string; orderNo: string; orderDate: string; supplierId: string; supplierName: string; supplierPayableBalance?: number; unpaidAmount?: number; items: SourceItem[] };
type Supplier = { id: string; name: string };
const money = (value: number | undefined | null) => (Number(value) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** 明细单价/金额：无 sensitive.purchasePrice 时服务端不下发（undefined），显示 *** 而不是 ¥0.00 / NaN */
const maskedMoney = (value: number | undefined | null) => (value === undefined || value === null ? '***' : money(value));
const displayAmount = (record: PurchaseReturn) => record.returnAmount ?? record.totalAmount;
const displaySupplier = (record: PurchaseReturn) => record.supplierName || record.supplier?.name || '—';
const displaySourceNo = (record: PurchaseReturn) => record.sourceOrderNo || record.sourcePurchaseOrder?.orderNo || '—';
const displayTotalQty = (record: PurchaseReturn) => record.totalQty ?? (record.items || []).reduce((sum, item) => round2(sum + (Number(item.qty) || 0)), 0);

export function PurchaseReturnManager({ currentUser }: { currentUser?: CurrentUser }) {
  // v2.2.12：采购退货列表属于进货单据，后端按 `purchases.view` 拦截；无该权限时不发请求，
  // 否则进来的第一步就是一次必然 403 的拉取，页面把错误顶在列表上，看着像系统坏了。
  const canViewPurchases = hasUserPermission(currentUser, 'purchases.view');
  const canCreateReturn = hasUserPermission(currentUser, 'purchases.create');
  const canVoidReturn = hasUserPermission(currentUser, 'purchases.void');
  // v2.1.93：只有 suppliers.view 才去拉 `/api/suppliers`；否则退回接口的「有已完成采购单的供应商」最小选项，
  // 旧代码无条件下发这次请求，没有该权限的员工每次点「新建退货」都在控制台留一个 403。
  const canViewSuppliers = hasUserPermission(currentUser, 'suppliers.view');
  const idempotencyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const [records, setRecords] = useState<PurchaseReturn[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(canViewPurchases);
  // v2.2.01：列表错误态与新建表单错误态拆开。旧代码共用 `error`：新建表单里加载来源数据失败后，
  // 切回列表会看到一句与列表无关的错误；反过来列表的加载失败也会顶在新建表单顶部。
  const [error, setError] = useState('');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState('');
  const [sources, setSources] = useState<SourceOrder[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState('');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  // v2.1.91：确认弹窗（appConfirm）期间的防重入状态，与 saving 分开——saving 要等确认后才置位
  const [confirming, setConfirming] = useState(false);
  const confirmingRef = useRef(false);
  // v2.1.96：作废的同步闩（见 voidReturn）
  const voidingRef = useRef(false);
  const [voidingId, setVoidingId] = useState<string | null>(null);

  // v2.1.93：列表加载加中止/序号守卫。快速翻页、作法后刷新与切页同时发生时，先发出的旧请求可能
  // 后到并把新一页的数据覆盖掉（页码显示第 2 页、表格却是第 1 页的内容）。
  const listRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const listSequenceRef = useRef(0);
  // v2.2.01：新建表单的来源数据（供应商 + 可退采购单 + 账户）补 AbortController 与请求序号。
  // 旧代码既没有信号也没有序号：连点「新增采购退货」，或加载途中直接「返回列表」再进来，
  // 上一轮的慢响应仍会写回，把用户刚选好的供应商、刚填的退货数量覆盖掉。
  const createRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const createSeqRef = useRef(0);
  // v2.2.01：卸载时先递增序号再 abort 并置空句柄（新建表单那一路一并作废）——
  // 旧代码只 abort 不递增序号也不置空，abort 后迟到的 catch/finally 仍按「序号未变」写回已卸载的组件。
  useEffect(() => () => {
    listSequenceRef.current += 1;
    createSeqRef.current += 1;
    listRequestRef.current?.controller.abort();
    listRequestRef.current = null;
    createRequestRef.current?.controller.abort();
    createRequestRef.current = null;
  }, []);
  const loadList = useCallback(async () => {
    if (!canViewPurchases) { setLoading(false); return; }
    listRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = ++listSequenceRef.current;
    listRequestRef.current = { controller, sequence };
    setLoading(true); setError('');
    try {
      const res = await fetch(`/api/purchases/returns?page=${page}&pageSize=${pageSize}&hideVoided=1`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (sequence !== listSequenceRef.current) return;
      if (!res.ok) throw new Error(data.error || '采购退货列表加载失败');
      setRecords(data.items || []); setTotal(Number(data.total || 0)); setTotalPages(Number(data.totalPages || Math.max(1, Math.ceil((data.total || 0) / pageSize))));
    } catch (e) {
      if (controller.signal.aborted || sequence !== listSequenceRef.current) return;
      setError(e instanceof Error ? e.message : '采购退货列表加载失败');
    } finally {
      if (sequence === listSequenceRef.current) setLoading(false);
    }
  }, [page, pageSize, canViewPurchases]);
  useEffect(() => { void loadList(); }, [loadList]);

  // v2.2.01：startCreate 复用上面同一声明区的 createRequestRef / createSeqRef
  async function startCreate() {
    createRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = ++createSeqRef.current;
    createRequestRef.current = { controller, sequence };
    // v2.1.93：进入新建表单时把上一张单选的退款账户一并清空（旧代码漏了这一项），
    // 否则下一次退货会带着上一单的账户直接提交，退款记到一个用户根本没选的账户上。
    setCreating(true); setSupplierId(''); setSourceId(''); setSources([]); setQuantities({}); setRemark(''); setCreateError(''); setAccountId('');
    try {
      const sourceUrl = canViewSuppliers ? '/api/purchases/returns?sourceOrders=1' : '/api/purchases/returns?sourceOrders=1&supplierOptions=1';
      const [supplierRes, sourceRes] = await Promise.all([
        canViewSuppliers ? fetch('/api/suppliers?page=1&pageSize=100', { signal: controller.signal }) : Promise.resolve(null),
        fetch(sourceUrl, { signal: controller.signal }),
      ]);
      const sourceData = await sourceRes.json().catch(() => ({}));
      if (sequence !== createSeqRef.current) return;
      if (!sourceRes.ok) throw new Error(sourceData.error || '来源采购单加载失败');
      if (supplierRes) {
        const supplierData = await supplierRes.json().catch(() => ({}));
        if (sequence !== createSeqRef.current) return;
        if (!supplierRes.ok) throw new Error(supplierData.error || '供应商加载失败');
        setSuppliers(supplierData.items || []);
      } else {
        // 无 suppliers.view：用接口聚合的最小供应商选项（id + 名称）
        setSuppliers(sourceData.supplierOptions || []);
      }
      setAccounts(sourceData.accounts || []);
    } catch (e) {
      // 主动作废（返回列表 / 卸载 / 再点一次新增）的那次静默退出，不写错误态
      if (controller.signal.aborted || sequence !== createSeqRef.current) return;
      setCreateError(e instanceof Error ? e.message : '来源数据加载失败');
    }
  }
  // v2.1.93：快速换供应商时旧请求可能后到，把新供应商的可退单覆盖成上一家的；
  // 同时用 AbortController 取消在途请求，并用序号丢弃过期的响应。
  const supplierRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const supplierSequenceRef = useRef(0);
  // v2.2.01：卸载时先递增序号再 abort 并置空句柄
  useEffect(() => () => {
    supplierSequenceRef.current += 1;
    supplierRequestRef.current?.controller.abort();
    supplierRequestRef.current = null;
  }, []);
  /**
   * v2.2.01：「返回列表」统一走这里——先递增新建表单与供应商两路序号（让在途响应一律作废），
   * 再 abort 并置空句柄，最后清掉新建表单错误态并退出表单。
   * 旧代码点击返回只 `setCreating(false)`：加载来源数据的请求还在跑，回来后仍会写供应商/账户/错误态，
   * 用户下次进来看到的是上一轮残留的错误提示与半份数据。
   */
  const closeCreate = useCallback(() => {
    createSeqRef.current += 1;
    createRequestRef.current?.controller.abort();
    createRequestRef.current = null;
    supplierSequenceRef.current += 1;
    supplierRequestRef.current?.controller.abort();
    supplierRequestRef.current = null;
    setCreateError('');
    setCreating(false);
  }, []);
  async function chooseSupplier(id: string) {
    setSupplierId(id); setSourceId(''); setSources([]); setQuantities({});
    supplierRequestRef.current?.controller.abort();
    const sequence = ++supplierSequenceRef.current;
    if (!id) return;
    const controller = new AbortController();
    supplierRequestRef.current = { controller, sequence };
    try {
      const res = await fetch(`/api/purchases/returns?sourceOrders=1&supplierId=${encodeURIComponent(id)}`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (sequence !== supplierSequenceRef.current) return;
      if (!res.ok) throw new Error(data.error || '可退采购单加载失败');
      setSources(data.sourceOrders || []); setAccounts(data.accounts || []);
      setCreateError('');
    } catch (e) {
      if (controller.signal.aborted || sequence !== supplierSequenceRef.current) return;
      setCreateError(e instanceof Error ? e.message : '可退采购单加载失败');
    }
  }
  const source = sources.find((item) => item.id === sourceId);
  const selectedItems = useMemo(() => (source?.items || []).filter((item) => Number(quantities[item.id]) > 0), [source, quantities]);
  // 无 sensitive.purchasePrice / sensitive.supplierDebt 时单价与应付余额被脱敏（undefined）：
  // 预估金额/抵扣/退款随之未知，展示 *** 而不是假 ¥0.00，提交时以服务端计算为准
  const estimateUnknown = selectedItems.some((item) => item.unitPrice === undefined || item.unitPrice === null);
  const estimate = sumMoney(selectedItems.map((item) => round2(round2(Number(quantities[item.id])) * Number(item.unitPrice || 0))));
  const payableUnknown = !source || source.supplierPayableBalance === undefined || source.supplierPayableBalance === null;
  const supplierPayableBalance = Math.max(0, Number(source?.supplierPayableBalance || 0));
  const debtOffset = round2(Math.min(estimate, supplierPayableBalance));
  const cashRefund = round2(Math.max(0, estimate - debtOffset));
  const offsetUnknown = estimateUnknown || payableUnknown;

  async function submitReturn() {
    if (saving || confirming || confirmingRef.current) return;
    confirmingRef.current = true;
    setConfirming(true);
    try {
      if (!source || selectedItems.length === 0) return;
      if (selectedItems.some((item) => Number(quantities[item.id]) > Number(item.remainingQty))) { await appAlert('退货数量不能超过剩余可退数'); return; }
      if (!offsetUnknown && cashRefund > 0 && !accountId) { await appAlert('本次预计有超额退款，请先选择资金账户'); return; }
      if (!(await appConfirm(`确认创建采购退货？预估金额 ¥${maskedMoney(estimateUnknown ? undefined : estimate)}，预计抵扣欠款 ¥${maskedMoney(offsetUnknown ? undefined : debtOffset)}，需退款 ¥${maskedMoney(offsetUnknown ? undefined : cashRefund)}。最终金额以服务器返回为准。`))) return;
      setSaving(true);
      try {
        const payload = { sourcePurchaseOrderId: source.id, accountId: (cashRefund > 0 || offsetUnknown) && accountId ? accountId : null, remark: remark.trim() || null, items: selectedItems.map((item) => ({ sourcePurchaseOrderItemId: item.id, qty: Number(quantities[item.id]) })) };
        const fingerprint = JSON.stringify(payload);
        if (!idempotencyRef.current || idempotencyRef.current.fingerprint !== fingerprint) {
          idempotencyRef.current = { fingerprint, key: crypto.randomUUID() };
        }
        const res = await fetch('/api/purchases/returns', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyRef.current.key }, body: JSON.stringify(payload) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { await appAlert(data.error || '创建采购退货失败'); return; }
        const order = data.order;
        if (order) await appAlert(`退货单已创建：${order.returnNo || ''}，服务端确认金额 ¥${money(Number(order.returnAmount ?? order.totalAmount ?? 0))}，抵扣欠款 ¥${money(Number(order.debtOffsetAmount || 0))}，退款 ¥${money(Number(order.cashRefundAmount || 0))}`);
        idempotencyRef.current = null;
        closeCreate();
        // v2.1.93：第 1 页直接重拉；不在第 1 页时只切页，由 effect 触发一次加载
        // （旧代码无条件 setPage(1) + loadList()，会并发发两次请求，且后到的那次可能覆盖到旧页码的数据）
        if (page === 1) await loadList();
        else setPage(1);
      } catch { await appAlert('创建采购退货失败，请检查服务器连接'); }
      finally { setSaving(false); }
    } finally { confirmingRef.current = false; setConfirming(false); }
  }
  async function voidReturn(record: PurchaseReturn) {
    // v2.1.96：`voidingId` 是 state，setState 要等下一次渲染——双击「作废」或确认框开着时再点一次，
    // 同一个 tick 里两次都能过 `if (voidingId) return`，作废请求会发两轮（库存与欠款回滚两遍）。
    if (voidingRef.current) return;
    voidingRef.current = true;
    setVoidingId(record.id);
    try {
      if (!(await appConfirm(`确定作废退货单 ${record.returnNo}？此操作将回滚该单对应的退货库存、欠款抵扣及退款资金影响。`, { danger: true }))) return;
      const res = await fetch(`/api/purchases/returns/${record.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'void' }) }); const data = await res.json().catch(() => ({}));
      if (!res.ok) { await appAlert(data.error || '作废采购退货失败'); return; }
      await loadList();
    } catch { await appAlert('作废采购退货失败，请检查服务器连接'); }
    finally { voidingRef.current = false; setVoidingId(null); }
  }
  const inputClass = 'h-9 rounded-sm border border-slate-300 bg-white px-2.5 text-sm focus:border-brand-500 focus:outline-hidden';

  if (creating) return <section className="flex-1 min-h-0 overflow-auto p-3 sm:p-5 space-y-4 text-sm" aria-label="新增采购退货">
    <div className="flex items-center justify-between gap-2"><h2 className="text-base font-semibold">新增采购退货</h2><button type="button" onClick={closeCreate} className="h-9 px-3 border rounded-sm">返回列表</button></div>
    {createError && <div role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-red-700">{createError}</div>}
    <div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1">供应商<select className={inputClass} value={supplierId} onChange={(e) => void chooseSupplier(e.target.value)}><option value="">请选择供应商</option>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label><label className="grid gap-1">来源采购单<select className={inputClass} value={sourceId} onChange={(e) => { setSourceId(e.target.value); setQuantities({}); }} disabled={!supplierId}><option value="">请选择已完成采购单</option>{sources.map((s) => <option key={s.id} value={s.id}>{s.orderNo} · {formatBusinessDate(s.orderDate)}</option>)}</select></label></div>
    {source && <><p className="text-slate-600">供应商当前应付余额：<strong>¥{maskedMoney(source.supplierPayableBalance)}</strong>　来源单：{source.orderNo}</p><div className="overflow-x-auto rounded border border-slate-200"><table className="w-full min-w-[760px] text-left"><thead className="bg-slate-50 text-slate-600"><tr>{['选择','商品','规格/单位','原价','来源数量','已退','剩余可退','退货数量','预估金额'].map((h) => <th key={h} className="px-3 py-2">{h}</th>)}</tr></thead><tbody>{source.items.map((item) => { const qty = Number(quantities[item.id] || 0); return <tr key={item.id} className="border-t"><td className="px-3 py-2"><input aria-label={`选择${item.productName}`} type="checkbox" checked={qty > 0} onChange={(e) => setQuantities((old) => ({ ...old, [item.id]: e.target.checked ? '1' : '' }))} /></td><td className="px-3 py-2 font-medium">{item.productName}</td><td className="px-3 py-2">{item.spec || '--'} / {item.unit}</td><td className="px-3 py-2">¥{maskedMoney(item.unitPrice)}</td><td className="px-3 py-2">{item.qty}</td><td className="px-3 py-2">{item.returnedQty}</td><td className="px-3 py-2">{item.remainingQty}</td><td className="px-3 py-2"><input className={`${inputClass} w-24`} type="number" min="0" max={item.remainingQty} step="any" aria-label={`${item.productName}退货数量`} value={quantities[item.id] || ''} onChange={(e) => setQuantities((old) => ({ ...old, [item.id]: e.target.value }))} /></td><td className="px-3 py-2">¥{maskedMoney(qty === 0 ? 0 : item.unitPrice === undefined || item.unitPrice === null ? undefined : qty * Number(item.unitPrice))}</td></tr>; })}</tbody></table></div>
      <div className="grid gap-3 rounded border bg-slate-50 p-3 sm:grid-cols-2"><div>预估退货金额：<strong>¥{maskedMoney(estimateUnknown ? undefined : estimate)}</strong><p className="mt-1 text-slate-600">预计抵扣供应商欠款：¥{maskedMoney(offsetUnknown ? undefined : debtOffset)}　需退款：¥{maskedMoney(offsetUnknown ? undefined : cashRefund)}</p><p className="mt-1 text-slate-500">抵扣将按供应商未付采购单 FIFO 顺序分摊；未关联采购单的期初欠款也计入供应商应付余额。</p></div>{(cashRefund > 0 || offsetUnknown) && <label className="grid gap-1">退款资金账户{offsetUnknown ? '（如有超额退款）' : ''}<select className={inputClass} value={accountId} onChange={(e) => setAccountId(e.target.value)}><option value="">请选择账户</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>}<label className="grid gap-1 sm:col-span-2">备注<textarea className="min-h-20 rounded-sm border border-slate-300 p-2" value={remark} onChange={(e) => setRemark(e.target.value)} /></label></div>
    </>}
    <div className="flex justify-end"><button type="button" disabled={!source || selectedItems.length === 0 || saving || confirming} onClick={() => void submitReturn()} className="h-10 rounded-sm bg-brand-500 px-5 font-medium text-white disabled:opacity-50">{saving ? '提交中…' : '确认创建退货单'}</button></div>
  </section>;

  return <section className="flex min-h-0 flex-1 flex-col overflow-auto text-sm" aria-label="采购退货管理">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3"><div><h2 className="font-semibold">采购退货</h2><p className="mt-1 text-xs text-slate-500">退货金额、欠款抵扣及资金变动以服务端确认结果为准。</p></div>{canCreateReturn && <button type="button" onClick={() => void startCreate()} className="inline-flex h-9 items-center gap-1.5 rounded-sm bg-brand-500 px-3 text-white"><Plus className="h-4 w-4" />新增采购退货</button>}</div>
    {loading ? <div className="p-8 text-center text-slate-500" role="status">加载采购退货…</div> : error ? <div role="alert" className="m-4 rounded border border-red-200 bg-red-50 p-4 text-red-700">{error}<button type="button" onClick={() => void loadList()} className="ml-3 underline">重试</button></div> : records.length === 0 ? <div className="p-10 text-center text-slate-500">{canViewPurchases ? '暂无采购退货记录' : canCreateReturn ? '当前账号无查看采购退货历史权限，可通过上方按钮新增采购退货' : '当前账号无查看采购退货历史权限'}</div> : <><div className="grid gap-3 p-3 md:grid-cols-2">{records.map((record) => <article key={record.id} className="rounded border border-slate-200 p-3 shadow-sm"><div className="flex flex-wrap items-start justify-between gap-2"><div><strong>{record.returnNo}</strong><span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${record.status === 'VOIDED' ? 'bg-slate-100 text-slate-500' : 'bg-emerald-50 text-emerald-700'}`}>{record.status === 'VOIDED' ? '已作废' : '有效'}</span><p className="mt-1 text-slate-600">{displaySupplier(record)} · 来源 {displaySourceNo(record)}</p><p className="text-xs text-slate-500">{formatBusinessDate(record.orderDate)} · 共 {displayTotalQty(record)} 件</p></div>{canVoidReturn && record.status !== 'VOIDED' && <button type="button" disabled={voidingId !== null} onClick={() => void voidReturn(record)} className="inline-flex h-8 items-center gap-1 rounded border border-red-200 px-2 text-red-600 disabled:opacity-50"><Ban className="h-3.5 w-3.5" />{voidingId === record.id ? '作废中…' : '作废'}</button>}</div><div className="mt-3 grid grid-cols-2 gap-2 rounded bg-slate-50 p-2 text-xs sm:grid-cols-4"><span>退货金额 <b>¥{money(displayAmount(record))}</b></span><span>欠款抵扣 ¥{money(record.debtOffsetAmount)}</span><span>现金退款 ¥{money(record.cashRefundAmount)}</span><span>账户 {record.account?.name || '—'}</span></div><details className="mt-2"><summary className="cursor-pointer text-xs text-brand-600">查看明细（{record.items?.length || 0}）</summary><div className="mt-2 space-y-1">{record.items?.map((item, i) => <p key={`${record.id}-${i}`} className="text-xs text-slate-600">{item.productName} {item.spec || ''} · {item.qty} {item.unit} × ¥{maskedMoney(item.unitPrice)} = ¥{maskedMoney(item.amount)}</p>)}</div></details>{record.remark && <p className="mt-2 text-xs text-slate-500">备注：{record.remark}</p>}</article>)}</div><PaginationBar page={page} pageSize={pageSize} total={total} totalPages={totalPages} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} /></>}
    <div className="px-3 py-2 text-xs text-slate-400"><RotateCcw className="mr-1 inline h-3.5 w-3.5" />作废操作由服务器处理库存与账务回滚。</div>
  </section>;
}
