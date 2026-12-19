import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Amount, ErrorBox } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { orderStatusText, shanghaiDate, shanghaiTime, ORDER_TYPE_LABELS } from '../lib/format.ts';
import { canSeeEntry } from '../lib/entries.ts';

interface Dashboard {
  today: { orderCount: number; salesAmount: number; receivedAmount: number; unpaidAmount: number; grossProfit?: number };
  month: { orderCount: number; salesAmount: number; grossProfit?: number };
  lowStockProducts?: Array<{ id: string }>;
  recentOrders?: Array<{ id: string; orderNo: string; orderType: string; orderDate: string; customerName: string; receivableAmount: number; paymentStatus: string }>;
}

export interface HomeGridItem {
  label: string;
  icon: string;
  path: string;
  color: string;
  /** 必须拥有的权限（空字符串 = 不需要权限） */
  permission: string;
  /** v2.1.93：任一即可（如对账页要 `sensitive.customerDebt` 或 `sensitive.supplierDebt`） */
  requiresAny?: readonly string[];
}

export const HOME_GRID: readonly HomeGridItem[] = [
  { label: '销售', icon: 'receipt', path: '/sales', color: '#3f8cff', permission: 'sales.view' },
  { label: '商品', icon: 'box', path: '/products', color: '#00b4c8', permission: 'products.view' },
  { label: '客户', icon: 'users', path: '/customers', color: '#f59e0b', permission: 'customers.view' },
  { label: '进货', icon: 'truck', path: '/purchases', color: '#6366f1', permission: 'purchases.view' },
  { label: '收付款', icon: 'wallet', path: '/finance/orders', color: '#10b981', permission: 'finance.view' },
  // v2.1.93：对账页（/reconciliation）与后端 /api/finance/reconciliation 都要「欠款」敏感权限，
  // 旧代码只按 finance.view 放行，无欠款权限的员工点进去就是 403
  { label: '对账', icon: 'doc', path: '/reconciliation', color: '#ef6c57', permission: 'finance.view', requiresAny: ['sensitive.customerDebt', 'sensitive.supplierDebt'] },
  // v2.1.93：库存查询页实际读的是 GET /api/products（products.view），入口不能再按 inventory.view 放行
  { label: '库存查询', icon: 'stock', path: '/inventory', color: '#0ea5e9', permission: 'products.view' },
  { label: '日常收支', icon: 'money', path: '/finance/daily', color: '#f97316', permission: 'finance.view' },
  { label: '全部', icon: 'grid', path: '/functions', color: '#64748b', permission: '' },
];

export function HomePage() {
  const { api, navigate, settings, hideAmounts, setHideAmounts, can } = useApp();
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [scope, setScope] = useState<'today' | 'month'>('today');

  const canLoadDashboard = can('analytics.view') || can('sales.view') || can('inventory.view') || can('customers.view') || can('finance.view');
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    if (!canLoadDashboard) return;
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const res = await api.get<Dashboard>('/api/dashboard');
      if (seq !== loadSeq.current) return;
      setData(res);
      setUpdatedAt(new Date());
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err);
    }
  }, [api, canLoadDashboard]);

  useEffect(() => {
    void load();
    return () => { loadSeq.current += 1; };
  }, [load]);

  const block = data ? data[scope] : null;
  const lowStock = data?.lowStockProducts?.length || 0;
  // 数据卡片按所属模块权限显隐（与服务器 /api/dashboard 口径一致：经营分析或销售查看可见销售数据）
  const canViewKpi = can('analytics.view') || can('sales.view');
  const canCreateSale = can('sales.create');
  const canQuickPrice = can('sales.quickPrice.view');
  const gridItems = HOME_GRID.filter((item) => canSeeEntry(item, can));

  return (
    <Page tabbar back={false} header={(
      <div className="home-brand">
        <div className="logo">嘉</div>
        <div className="grow">
          <div className="name ellipsis">{settings?.shopName || '嘉恒进销存'}</div>
        </div>
        {canLoadDashboard ? (
          <button type="button" className="icon-btn" aria-label="消息中心" onClick={() => navigate('/messages')}>
            <Icon name="bell" />
          </button>
        ) : null}
      </div>
    )}>
      {canViewKpi ? (
      <section className="card">
        <div className="card-title">
          <span className="row">
            关键数据
            <button type="button" className="icon-btn" style={{ width: 30, height: 30 }} aria-label={hideAmounts ? '显示金额' : '隐藏金额'}
              onClick={() => setHideAmounts(!hideAmounts)}>
              <Icon name={hideAmounts ? 'eyeOff' : 'eye'} size={18} />
            </button>
          </span>
          <span className="row" style={{ gap: 6 }}>
            <button type="button" className={`chip ${scope === 'today' ? 'active' : ''}`} onClick={() => setScope('today')}>今日</button>
            <button type="button" className={`chip ${scope === 'month' ? 'active' : ''}`} onClick={() => setScope('month')}>本月</button>
          </span>
        </div>
        <div className="kpi" onClick={() => { if (can('analytics.view')) navigate('/analytics'); }} role="button">
          <div>
            <div className="label">销售额</div>
            <div className="value">{block === null ? <span className="muted">—</span> : <Amount value={block.salesAmount} hide={hideAmounts} />}</div>
            <div className="hint">{block ? `${block.orderCount} 笔销售单` : '—'}</div>
          </div>
          <div>
            <div className="label">毛利</div>
            <div className="value">{block?.grossProfit === undefined ? <span className="muted">—</span> : <Amount value={block.grossProfit} hide={hideAmounts} />}</div>
            <div className="hint">{scope === 'today' && data ? <>今日实收 <Amount value={data.today.receivedAmount} hide={hideAmounts} /></> : ' '}</div>
          </div>
        </div>
        <div className="row between sub" style={{ marginTop: 10 }}>
          <span>{updatedAt ? `更新于 ${shanghaiDate(updatedAt)} ${shanghaiTime(updatedAt)}` : error ? '加载失败' : '正在加载…'}</span>
          <button type="button" className="accent" onClick={() => void load()}>刷新</button>
        </div>
        <ErrorBox error={error} onRetry={load} />
      </section>
      ) : null}

      {canCreateSale || canQuickPrice ? (
      <div className="big-tiles">
        {canCreateSale ? (
        <button type="button" className="big-tile" onClick={() => navigate('/sales/new')}>
          <div><div className="t">销售开单</div><div className="s">扫码 / 选商品快速开单</div></div>
          <Icon name="receipt" size={34} />
        </button>
        ) : null}
        {canQuickPrice ? (
        <button type="button" className="big-tile teal" onClick={() => navigate('/quick-price')}>
          <div><div className="t">商品查价</div><div className="s">价格 · 库存 · 客户历史价</div></div>
          <Icon name="tag" size={34} />
        </button>
        ) : null}
      </div>
      ) : null}

      {gridItems.length > 0 ? (
      <section className="card">
        <div className="grid">
          {gridItems.map((item) => (
            <button key={item.path} type="button" className="grid-item" onClick={() => navigate(item.path)}>
              <span className="grid-icon" style={{ background: item.color }}><Icon name={item.icon} size={24} /></span>
              {item.label}
            </button>
          ))}
        </div>
      </section>
      ) : null}

      {can('inventory.view') && lowStock > 0 ? (
        <button type="button" className="list-card row" style={{ marginTop: 12 }} onClick={() => navigate('/stock-alerts')}>
          <Icon name="alert" className="danger" />
          <span className="grow">有 {lowStock}{lowStock >= 10 ? '+' : ''} 个商品库存低于预警值</span>
          <Icon name="chevron" size={16} className="muted" />
        </button>
      ) : null}

      {(can('sales.view') || can('analytics.view')) && data?.recentOrders && data.recentOrders.length > 0 ? (
        <section className="card">
          {/* v2.1.93：列表本身允许「经营分析」权限看（与 /api/dashboard 同口径），但销售单列表/详情页
              要 `sales.view`。旧代码一律渲染「全部 ›」并可点击，只有 analytics.view 的用户点进去就是 403。 */}
          <div className="card-title">最近单据{can('sales.view') ? <button type="button" className="sub" onClick={() => navigate('/sales')}>全部 ›</button> : null}</div>
          {data.recentOrders.slice(0, 5).map((order) => {
            const body = (
              <>
                <div className="grow">
                  <div className="ellipsis">{order.customerName}</div>
                  <div className="sub">{ORDER_TYPE_LABELS[order.orderType] || ''} · {order.orderNo}</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="num" style={{ fontWeight: 600 }}><Amount value={order.receivableAmount} hide={hideAmounts} /></div>
                  <div className="sub">{orderStatusText(order)}</div>
                </div>
              </>
            );
            return can('sales.view') ? (
              <button key={order.id} type="button" className="option" onClick={() => navigate(`/sales/${order.id}`)}>
                {body}
              </button>
            ) : (
              <div key={order.id} className="option">{body}</div>
            );
          })}
        </section>
      ) : null}
    </Page>
  );
}
