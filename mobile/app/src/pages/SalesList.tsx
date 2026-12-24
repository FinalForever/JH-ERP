import { useEffect, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { registerSessionCacheReset } from '../lib/session-cache.ts';
import { Page, SearchBar, Tabs, Sheet, Switch, Amount, ErrorBox, LoadMore, Fab, ScanButton, usePagedList } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { PartyPicker, type PartyOption } from '../components/pickers.tsx';
import { dayHeading, groupByDay, orderStatusText, quickRange, type QuickRange } from '../lib/format.ts';
import { onEnterKeyDown } from '../../../../src/lib/keyboard-shortcuts.ts';

type OrderType = 'SALE' | 'QUOTE' | 'RETURN';

export interface SalesFilters {
  startDate: string;
  endDate: string;
  customer: { id: string; name: string } | null;
  salespersonName: string;
  creatorName: string;
  paymentStatus: '' | 'UNPAID' | 'PARTIAL' | 'PAID';
  invoiceStatus: '' | 'UNINVOICED' | 'INVOICED';
  hideVoided: boolean;
  // v2.2.62：高级查询条件补全（与服务端 GET /api/sales 已有参数一致）
  status: '' | 'DRAFT' | 'COMPLETED';
  productName: string;
  barcode: string;
  spec: string;
  skuCode: string;
  remark: string;
  itemRemark: string;
  trackingNo: string;
}

export const EMPTY_SALES_FILTERS: SalesFilters = {
  startDate: '', endDate: '', customer: null, salespersonName: '', creatorName: '', paymentStatus: '', invoiceStatus: '', hideVoided: true,
  status: '', productName: '', barcode: '', spec: '', skuCode: '', remark: '', itemRemark: '', trackingNo: '',
};

/**
 * 列表筛选条件 → /api/sales 查询参数（与电脑版高级查询参数名一致）。
 * v2.2.62：单据备注 / 明细备注是服务端 `sensitive.customerAddress` 门控的密文列，
 * 无权限时前端不下发（即使筛选状态里有残留值）；与电脑版 buildSalesOrderFilterParams 同口径。
 */
export function salesQuery(tab: OrderType, q: string, filters: SalesFilters, page: number, canViewRemark = false) {
  return {
    orderType: tab,
    q: q.trim(),
    page,
    pageSize: 20,
    startDate: filters.startDate,
    endDate: filters.endDate,
    customerId: filters.customer?.id,
    salespersonName: filters.salespersonName,
    creatorName: filters.creatorName,
    paymentStatus: filters.paymentStatus,
    invoiceStatus: filters.invoiceStatus,
    status: filters.status || undefined,
    productName: filters.productName.trim(),
    barcode: filters.barcode.trim(),
    spec: filters.spec.trim(),
    skuCode: filters.skuCode.trim(),
    trackingNo: filters.trackingNo.trim(),
    remark: canViewRemark ? filters.remark.trim() : undefined,
    itemRemark: canViewRemark ? filters.itemRemark.trim() : undefined,
    hideVoided: filters.hideVoided ? undefined : '0',
  };
}

export function countActiveFilters(filters: SalesFilters, canViewRemark = false): number {
  return [
    filters.startDate || filters.endDate, filters.customer, filters.salespersonName, filters.creatorName,
    filters.paymentStatus, filters.invoiceStatus, !filters.hideVoided,
    filters.status, filters.productName.trim(), filters.barcode.trim(), filters.spec.trim(), filters.skuCode.trim(), filters.trackingNo.trim(),
    canViewRemark && filters.remark.trim(), canViewRemark && filters.itemRemark.trim(),
  ].filter(Boolean).length;
}

/** 权限裁剪：无 customers.view 丢弃客户，无 sensitive.customerAddress 丢弃备注条件。 */
export function sanitizeSalesFilters(filters: SalesFilters, permissions: { canViewCustomers: boolean; canViewRemark: boolean }): SalesFilters {
  return {
    ...filters,
    customer: permissions.canViewCustomers ? filters.customer : null,
    remark: permissions.canViewRemark ? filters.remark : '',
    itemRemark: permissions.canViewRemark ? filters.itemRemark : '',
  };
}

interface SalesRow {
  id: string; orderNo: string; orderType: OrderType; status: string; orderDate: string; customerName: string;
  receivableAmount: number; unpaidAmount?: number; paymentStatus: string; invoiceStatus: string; salespersonName?: string;
}

// 返回列表时保留筛选与搜索（内存态，不落盘）
const memory: { tab: OrderType; q: string; filters: SalesFilters } = { tab: 'SALE', q: '', filters: EMPTY_SALES_FILTERS };
// v2.1.91：登出/换账号时清空，避免把上一个账号的筛选条件带进新会话
registerSessionCacheReset(() => {
  memory.tab = 'SALE';
  memory.q = '';
  memory.filters = EMPTY_SALES_FILTERS;
});

export function SalesListPage() {
  const { api, navigate, route, hideAmounts, can } = useApp();
  const canViewSales = can('sales.view');
  const canViewRemark = can('sensitive.customerAddress');
  const initialTab = (route.query.get('tab') as OrderType | null) || memory.tab;
  const [tab, setTab] = useState<OrderType>(['SALE', 'QUOTE', 'RETURN'].includes(initialTab) ? initialTab : 'SALE');
  const [draft, setDraft] = useState(memory.q);
  const [q, setQ] = useState(memory.q);
  const [filters, setFilters] = useState<SalesFilters>(memory.filters);
  const [showFilter, setShowFilter] = useState(false);

  useEffect(() => { memory.tab = tab; memory.q = q; memory.filters = filters; }, [tab, q, filters]);

  const list = usePagedList<SalesRow>(async (page) => {
    if (!canViewSales) return { items: [], total: 0, totalPages: 1, extra: null };
    const data = await api.get<{ items: SalesRow[]; total: number; totalPages: number; summary: { receivableAmount: number } }>('/api/sales', salesQuery(tab, q, filters, page, canViewRemark));
    return { items: data.items, total: data.total, totalPages: data.totalPages, extra: data.summary };
  }, [tab, q, filters, canViewRemark, canViewSales]);
  const summary = list.extra as { receivableAmount: number } | null;
  const activeCount = countActiveFilters(filters, canViewRemark);

  if (!canViewSales) {
    return <Page title="销售单" backFallback="/"><div className="empty">权限不足</div></Page>;
  }

  return (
    <Page title="销售单" backFallback="/" header={(
      <>
        <Tabs value={tab} onChange={setTab} options={[{ value: 'SALE', label: '销售' }, { value: 'QUOTE', label: '报价' }, { value: 'RETURN', label: '退货' }]} />
        <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} onScan={(code) => { setDraft(code); setQ(code); }}
          placeholder="单号 / 客户 / 商品名称 / 条码"
          right={(
            <button type="button" className="icon-btn" aria-label="筛选" onClick={() => setShowFilter(true)} style={{ position: 'relative' }}>
              <Icon name="filter" />
              {activeCount ? <span className="tag red" style={{ position: 'absolute', top: 0, right: -4, height: 16, padding: '0 4px' }}>{activeCount}</span> : null}
            </button>
          )} />
        <div className="summary">
          <span>共 <b>{list.total}</b> 笔</span><span className="sep" />
          <span>合计 <b>{summary ? <Amount value={summary.receivableAmount} hide={hideAmounts} /> : '—'}</b></span>
        </div>
      </>
    )}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {groupByDay(list.items, (row) => row.orderDate).map((group) => (
        <div key={group.day}>
          <div className="day-head">{dayHeading(group.day)}</div>
          {group.rows.map((row) => (
            <button key={row.id} type="button" className="list-card" onClick={() => navigate(`/sales/${row.id}`)}>
              <div className="row between">
                <span className="title ellipsis grow">{row.customerName}</span>
                <span className="amount"><Amount value={row.receivableAmount} hide={hideAmounts} /></span>
              </div>
              <div className="row between meta">
                <span>{row.orderNo}{row.salespersonName ? ` · ${row.salespersonName}` : ''}</span>
                <StatusTag row={row} />
              </div>
            </button>
          ))}
        </div>
      ))}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
      <div style={{ height: 80 }} />
      {/* v2.2.11：三种单据都先要 `sales.create`（后端 POST /api/sales 同口径），再叠 RETURN/QUOTE 细分权限 */}
      {can('sales.create') && can(tab === 'RETURN' ? 'sales.return.create' : tab === 'QUOTE' ? 'sales.quote.create' : 'sales.create') && <Fab label="开单" onClick={() => navigate('/sales/new', { type: tab })} />}
      {showFilter ? <SalesFilterSheet value={filters} onClose={() => setShowFilter(false)} onApply={(next) => { setFilters(next); setShowFilter(false); }} /> : null}
    </Page>
  );
}

function StatusTag({ row }: { row: SalesRow }) {
  const text = orderStatusText(row);
  const cls = row.status === 'VOIDED' ? 'gray' : row.status === 'DRAFT' ? 'orange' : row.orderType === 'QUOTE' ? '' : row.paymentStatus === 'PAID' ? 'green' : 'red';
  return <span className={`tag ${cls}`}>{text}{row.invoiceStatus === 'INVOICED' ? ' · 已开票' : ''}</span>;
}

export function SalesFilterSheet({ value, onApply, onClose }: { value: SalesFilters; onApply: (filters: SalesFilters) => void; onClose: () => void }) {
  const { api, can } = useApp();
  // v2.1.91：无 customers.view 不渲染「客户」筛选项（PartyPicker 会拉客户列表）
  const canViewCustomers = can('customers.view');
  // v2.2.62：单据备注 / 明细备注按服务端同口径 `sensitive.customerAddress` 门控，无权限不渲染也不下发
  const canViewRemark = can('sensitive.customerAddress');
  const [draft, setDraft] = useState<SalesFilters>(value);
  const [facets, setFacets] = useState<{ salespeople: string[]; creators: string[] }>({ salespeople: [], creators: [] });
  const [pickCustomer, setPickCustomer] = useState(false);
  const set = (patch: Partial<SalesFilters>) => setDraft((prev) => ({ ...prev, ...patch }));

  useEffect(() => {
    void api.get<{ salespeople: string[]; creators: string[] }>('/api/sales', { facets: 1 }).then(setFacets).catch(() => undefined);
  }, [api]);

  const ranges: Array<{ key: QuickRange; label: string }> = [
    { key: 'yesterday', label: '昨日' }, { key: 'today', label: '今日' }, { key: 'lastMonth', label: '上月' }, { key: 'thisMonth', label: '本月' },
  ];
  const isRange = (key: QuickRange) => {
    const r = quickRange(key);
    return draft.startDate === r.startDate && draft.endDate === r.endDate;
  };

  const applyFilters = () => onApply(sanitizeSalesFilters(draft, { canViewCustomers, canViewRemark }));
  const onFilterEnter = onEnterKeyDown(applyFilters);

  return (
    <Sheet title="筛选" onClose={onClose} full footer={(
      <>
        <button type="button" className="btn gray" onClick={() => setDraft(EMPTY_SALES_FILTERS)}>清空条件</button>
        <button type="button" className="btn primary" onClick={applyFilters}>确定</button>
      </>
    )}>
      <div className="filter-label">单据日期</div>
      <div className="chips">
        {ranges.map((range) => (
          <button key={range.key} type="button" className={`chip ${isRange(range.key) ? 'active' : ''}`} onClick={() => set(quickRange(range.key))}>{range.label}</button>
        ))}
      </div>
      <div className="date-pair">
        <input type="date" value={draft.startDate} onChange={(e) => set({ startDate: e.target.value })} aria-label="开始日期" />
        <span className="muted">至</span>
        <input type="date" value={draft.endDate} onChange={(e) => set({ endDate: e.target.value })} aria-label="结束日期" />
      </div>

      <div className="filter-label">单据状态</div>
      <div className="chips">
        {([['', '全部'], ['DRAFT', '草稿'], ['COMPLETED', '已确认']] as const).map(([key, label]) => (
          <button key={key} type="button" className={`chip ${draft.status === key ? 'active' : ''}`} onClick={() => set({ status: key })}>{label}</button>
        ))}
      </div>

      <div className="filter-label">商品信息</div>
      <div className="filter-field">
        <span className="filter-field-label">商品名称</span>
        <input className="input" value={draft.productName} onChange={(e) => set({ productName: e.target.value })} onKeyDown={onFilterEnter} placeholder="商品名称" aria-label="商品名称" />
      </div>
      <div className="filter-field">
        <span className="filter-field-label">条形码</span>
        <div className="row" style={{ gap: 6 }}>
          <input className="input grow" value={draft.barcode} onChange={(e) => set({ barcode: e.target.value })} onKeyDown={onFilterEnter} placeholder="请输入条形码" aria-label="条形码" inputMode="numeric" autoCapitalize="off" autoCorrect="off" />
          <ScanButton onScan={(code) => set({ barcode: code })} label="扫描条形码" />
        </div>
      </div>
      <div className="filter-grid">
        <div className="filter-field">
          <span className="filter-field-label">规格</span>
          <input className="input" value={draft.spec} onChange={(e) => set({ spec: e.target.value })} onKeyDown={onFilterEnter} placeholder="请输入规格" aria-label="规格" />
        </div>
        <div className="filter-field">
          <span className="filter-field-label">货号</span>
          <input className="input" value={draft.skuCode} onChange={(e) => set({ skuCode: e.target.value })} onKeyDown={onFilterEnter} placeholder="请输入货号" aria-label="货号" />
        </div>
      </div>
      {canViewRemark ? (
        <div className="filter-grid">
          <div className="filter-field">
            <span className="filter-field-label">单据备注</span>
            <input className="input" value={draft.remark} onChange={(e) => set({ remark: e.target.value })} onKeyDown={onFilterEnter} placeholder="备注关键字" aria-label="单据备注" />
          </div>
          <div className="filter-field">
            <span className="filter-field-label">明细备注</span>
            <input className="input" value={draft.itemRemark} onChange={(e) => set({ itemRemark: e.target.value })} onKeyDown={onFilterEnter} placeholder="行备注关键字" aria-label="明细备注" />
          </div>
        </div>
      ) : null}
      <div className="filter-field">
        <span className="filter-field-label">快递单号</span>
        <input className="input" value={draft.trackingNo} onChange={(e) => set({ trackingNo: e.target.value })} onKeyDown={onFilterEnter} placeholder="请输入快递单号" aria-label="快递单号" autoCapitalize="off" autoCorrect="off" />
      </div>

      {canViewCustomers ? (
        <>
          <div className="filter-label">客户</div>
          <button type="button" className="input row between" onClick={() => setPickCustomer(true)}>
            <span className={draft.customer ? '' : 'muted'}>{draft.customer?.name || '全部客户'}</span>
            {draft.customer ? <span className="accent" onClick={(e) => { e.stopPropagation(); set({ customer: null }); }}>清除</span> : <Icon name="chevron" size={16} className="muted" />}
          </button>
        </>
      ) : null}

      <div className="filter-label">业务员</div>
      <div className="chips">
        <button type="button" className={`chip ${!draft.salespersonName ? 'active' : ''}`} onClick={() => set({ salespersonName: '' })}>全部</button>
        {facets.salespeople.map((name) => (
          <button key={name} type="button" className={`chip ${draft.salespersonName === name ? 'active' : ''}`} onClick={() => set({ salespersonName: name })}>{name}</button>
        ))}
      </div>

      <div className="filter-label">制单人</div>
      <div className="chips">
        <button type="button" className={`chip ${!draft.creatorName ? 'active' : ''}`} onClick={() => set({ creatorName: '' })}>全部</button>
        {facets.creators.map((name) => (
          <button key={name} type="button" className={`chip ${draft.creatorName === name ? 'active' : ''}`} onClick={() => set({ creatorName: name })}>{name}</button>
        ))}
      </div>

      <div className="filter-label">收款状态</div>
      <div className="chips">
        {([['', '全部'], ['UNPAID', '未收款'], ['PARTIAL', '部分收款'], ['PAID', '已结清']] as const).map(([key, label]) => (
          <button key={key} type="button" className={`chip ${draft.paymentStatus === key ? 'active' : ''}`} onClick={() => set({ paymentStatus: key })}>{label}</button>
        ))}
      </div>

      <div className="filter-label">开票状态</div>
      <div className="chips">
        {([['', '全部'], ['UNINVOICED', '未开票'], ['INVOICED', '已开票']] as const).map(([key, label]) => (
          <button key={key} type="button" className={`chip ${draft.invoiceStatus === key ? 'active' : ''}`} onClick={() => set({ invoiceStatus: key })}>{label}</button>
        ))}
      </div>

      <div className="row between" style={{ marginTop: 18 }}>
        <span className="filter-label" style={{ margin: 0 }}>隐藏作废单据</span>
        <Switch on={draft.hideVoided} onChange={(on) => set({ hideVoided: on })} label="隐藏作废单据" />
      </div>
      {canViewCustomers && pickCustomer ? (
        <PartyPicker kind="customer" selectedId={draft.customer?.id} onClose={() => setPickCustomer(false)}
          onPick={(party: PartyOption) => { set({ customer: { id: party.id, name: party.name } }); setPickCustomer(false); }} />
      ) : null}
    </Sheet>
  );
}
