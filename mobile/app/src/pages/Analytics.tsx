import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Amount, ErrorBox, Loading } from '../components/ui.tsx';
import { LineChart, type ChartPoint } from '../components/LineChart.tsx';
import { quickRange, type QuickRange } from '../lib/format.ts';
import { buildSalesTrendPlan, loadSalesTrend, TREND_MAX_DAYS } from '../lib/daily-sales.ts';

interface AnalyticsData {
  range: { startDate: string; endDate: string };
  isAdmin: boolean;
  overview: { orderCount: number; totalQty: number; salesAmount: number; receivedAmount: number; unpaidAmount?: number; costAmount?: number; grossProfit?: number; profitMargin?: number };
  topProducts: Array<{ productId: string; productName: string; primaryUnit?: string; qty: number; amount: number; grossProfit?: number }>;
}

// v2.1.91：逐日净销售额与缓存逻辑抽到 `lib/daily-sales.ts`（可单测、可在会话重置时清空）
export { clearAnalyticsDailyCache, loadDailySales } from '../lib/daily-sales.ts';

export function AnalyticsPage() {
  const { api, hideAmounts, can } = useApp();
  const [range, setRange] = useState<QuickRange | 'custom'>('thisMonth');
  const [custom, setCustom] = useState(() => quickRange('thisMonth'));
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [other, setOther] = useState<{ totalIn: number; totalOut: number } | null>(null);
  const [otherError, setOtherError] = useState<unknown>(null);
  const [purchase, setPurchase] = useState<{ count: number; amount: number } | null>(null);
  const [purchaseError, setPurchaseError] = useState<unknown>(null);
  const [purchaseLoading, setPurchaseLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [trend, setTrend] = useState<ChartPoint[] | null>(null);
  const [trendError, setTrendError] = useState<unknown>(null);
  const loadSeq = useRef(0);
  const trendSeq = useRef(0);
  const dates = range === 'custom' ? custom : quickRange(range);
  // v2.1.93：趋势图逐日读的是 GET /api/sales（要 sales.view）。无权限时旧代码仍会发 2×7/30 个请求，
  // 每个都是 403——既浪费流量又在审计日志里刷一串失败，直接不发。
  const canViewAnalytics = can('analytics.view');
  const canViewSales = can('sales.view');
  // v2.1.94：其他收支读 GET /api/finance（finance.view）、进货统计读 GET /api/purchases（purchases.view）。
  // 旧代码无条件发这两个请求，没权限的员工每次切区间都吃两个 403；进货金额还属供应商应付敏感项
  // （sensitive.supplierDebt），没有该权限时只显示笔数、金额一律 `***`。
  const canViewFinance = can('finance.view');
  const canViewPurchases = can('purchases.view');
  const canSeeSupplierDebt = can('sensitive.supplierDebt');

  const load = useCallback(async () => {
    if (!canViewAnalytics) return;
    // v2.1.93：切换时间范围、连续点日期时旧慢响应不能覆盖新状态（序号不一致的一律丢弃）
    const id = ++loadSeq.current;
    setError(null);
    setData(null);
    // v2.1.94：这里必须**同步**清空两路附加统计。旧代码只在请求失败时清，切区间后到新响应回来之前，
    // 利润卡会拿「新销售额 + 旧区间的其他收支」混算——数字看着像真的，但两个区间都不是。
    setOther(null);
    setOtherError(null);
    setPurchase(null);
    setPurchaseError(null);
    setPurchaseLoading(canViewPurchases);
    // v2.1.94：三路请求并行发出（旧代码财务路要等 analytics 回来才发，且 OTHER_OUT→OTHER_IN 串行），
    // 每路都在落状态前比对最新序号。
    const analytics = (async () => {
      try {
        const next = await api.get<AnalyticsData>('/api/analytics', { startDate: dates.startDate, endDate: dates.endDate });
        if (id === loadSeq.current) setData(next);
      } catch (err) {
        if (id === loadSeq.current) setError(err);
      }
    })();
    const finance = !canViewFinance ? Promise.resolve() : (async () => {
      try {
        const [out, inc] = await Promise.all([
          api.get<{ summary: { totalIn: number; totalOut: number } }>('/api/finance', { dateFrom: dates.startDate, dateTo: dates.endDate, page: 1, pageSize: 20, flowType: 'OTHER_OUT' }),
          api.get<{ summary: { totalIn: number; totalOut: number } }>('/api/finance', { dateFrom: dates.startDate, dateTo: dates.endDate, page: 1, pageSize: 20, flowType: 'OTHER_IN' }),
        ]);
        if (id === loadSeq.current) setOther({ totalIn: Number(inc.summary.totalIn || 0), totalOut: Number(out.summary.totalOut || 0) });
      } catch (err) {
        if (id === loadSeq.current) { setOther(null); setOtherError(err); }
      }
    })();
    const purchases = !canViewPurchases ? Promise.resolve() : api.get<{ total: number; summary: { payableAmount: number } }>('/api/purchases', { startDate: dates.startDate, endDate: dates.endDate, page: 1, pageSize: 20 })
      .then((res) => { if (id === loadSeq.current) setPurchase({ count: res.total, amount: Number(res.summary.payableAmount || 0) }); })
      .catch((err) => { if (id === loadSeq.current) { setPurchase(null); setPurchaseError(err); } })
      .finally(() => { if (id === loadSeq.current) setPurchaseLoading(false); });
    await Promise.all([analytics, finance, purchases]);
  }, [api, dates.startDate, dates.endDate, canViewAnalytics, canViewFinance, canViewPurchases]);
  useEffect(() => { void load(); }, [load]);

  // v2.2.62：销售统计直接跟随顶部选中的日期区间（不再固定「近7天 / 近30天」）。
  // 1–90 天按日拉取；>90 天按周聚合；>365 天只显示最近 365 天（buildSalesTrendPlan）。
  // 用递增序号防竞态：快速切换「今日 / 昨日 / 本月 / 上月」时旧慢响应不能覆盖新区间。
  useEffect(() => {
    const id = ++trendSeq.current;
    let alive = true;
    setTrend(null);
    setTrendError(null);
    if (!canViewAnalytics || !canViewSales) return () => { alive = false; };
    loadSalesTrend(api, dates.startDate, dates.endDate).then((result) => {
      if (alive && id === trendSeq.current) setTrend(result.points);
    }).catch((err) => {
      if (alive && id === trendSeq.current) setTrendError(err);
    });
    return () => { alive = false; };
  }, [api, dates.startDate, dates.endDate, canViewAnalytics, canViewSales]);

  const trendPlan = buildSalesTrendPlan(dates.startDate, dates.endDate);

  const overview = data?.overview;
  const otherIn = other?.totalIn ?? 0;
  const otherOut = other?.totalOut ?? 0;
  const toCents = (v: number) => (!Number.isFinite(v) || v === 0 ? 0 : (v < 0 ? -1 : 1) * Math.round(Math.abs(v) * 100 * (1 + Number.EPSILON)));
  const income = overview ? (toCents(Number(overview.salesAmount)) + toCents(otherIn)) / 100 : 0;
  const expense = overview?.costAmount !== undefined ? (toCents(Number(overview.costAmount)) + toCents(otherOut)) / 100 : undefined;
  const profit = overview?.grossProfit !== undefined ? (toCents(Number(overview.grossProfit)) + toCents(otherIn) - toCents(otherOut)) / 100 : undefined;
  const trendTotal = trend ? trend.reduce((sum, p) => sum + toCents(p.value), 0) / 100 : 0;

  if (!canViewAnalytics) {
    return <Page tabbar back={false} title="经营分析"><div className="empty">权限不足</div></Page>;
  }

  return (
    <Page tabbar back={false} title="经营分析" header={(
      <>
        <div className="chips">
          {([['today', '今日'], ['yesterday', '昨日'], ['thisMonth', '本月'], ['lastMonth', '上月'], ['custom', '自定义']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`chip ${range === key ? 'active' : ''}`} onClick={() => setRange(key)}>{label}</button>
          ))}
        </div>
        {range === 'custom' ? (
          <div className="date-pair">
            <input type="date" value={custom.startDate} onChange={(e) => setCustom((c) => ({ ...c, startDate: e.target.value }))} aria-label="开始日期" />
            <span className="muted">至</span>
            <input type="date" value={custom.endDate} onChange={(e) => setCustom((c) => ({ ...c, endDate: e.target.value }))} aria-label="结束日期" />
          </div>
        ) : <div className="sub" style={{ marginTop: 6 }}>{dates.startDate} 至 {dates.endDate}</div>}
      </>
    )}>
      <ErrorBox error={error} onRetry={load} />
      <section className="card">
        <div className="card-title">经营利润 <small>毛利 + 其他收入 − 其他支出</small></div>
        <ErrorBox error={otherError} onRetry={load} />
        {/* v2.1.93：接口失败（含 403）时不能再回退渲染一套 ¥0.00 的假 KPI——错误交给上面的 ErrorBox，
            这里只在没有数据时转圈、有数据时出真实数字 */}
        {!data ? (error ? null : <Loading />) : (
          <>
            <div className="kpi">
              <div><div className="label">利润</div><div className="value">{profit === undefined ? <span className="muted">—</span> : <Amount value={profit} hide={hideAmounts} />}</div>
                <div className="hint">{overview?.profitMargin !== undefined ? `毛利率 ${overview.profitMargin}%` : '仅管理员可见成本毛利'}</div></div>
              <div><div className="label">销售额</div><div className="value"><Amount value={overview?.salesAmount} hide={hideAmounts} /></div><div className="hint">{overview?.orderCount ?? 0} 笔（已扣退货）</div></div>
            </div>
            <div className="kpi" style={{ marginTop: 12 }}>
              <div><div className="label">总收入</div><div className="value" style={{ fontSize: 18 }}><Amount value={income} hide={hideAmounts} /></div><div className="hint">{!canViewFinance ? '销售额（无查看资金权限，未含其他收入）' : otherError ? '销售额（其他收入加载失败）' : '销售额 + 其他收入'}</div></div>
              <div><div className="label">总支出</div><div className="value" style={{ fontSize: 18 }}>{expense === undefined ? <span className="muted">***</span> : <Amount value={expense} hide={hideAmounts} />}</div><div className="hint">{!canViewFinance ? '销售成本（无查看资金权限，未含其他支出）' : otherError ? '销售成本（其他支出加载失败）' : '销售成本 + 其他支出'}</div></div>
            </div>
            <div className="kpi" style={{ marginTop: 12 }}>
              <div><div className="label">已收款</div><div className="value" style={{ fontSize: 18 }}><Amount value={overview?.receivedAmount} hide={hideAmounts} /></div></div>
              <div><div className="label">未收款</div><div className="value" style={{ fontSize: 18 }}>{overview?.unpaidAmount === undefined ? <span className="muted">***</span> : <Amount value={overview.unpaidAmount} hide={hideAmounts} />}</div></div>
            </div>
          </>
        )}
      </section>

      <section className="card">
        <div className="card-title">
          销售统计
          <small>{dates.startDate} 至 {dates.endDate}{trendPlan.aggregate === 'week' && trendPlan.buckets.length > 0 ? '（按周汇总）' : ''}</small>
        </div>
        {trendPlan.truncated ? <div className="sub" style={{ marginBottom: 6 }}>区间超过 {TREND_MAX_DAYS} 天，仅显示最近 {TREND_MAX_DAYS} 天（按周汇总）</div> : null}
        {trendPlan.buckets.length === 0 ? (
          <div className="sub">日期区间无效或开始日期晚于结束日期</div>
        ) : (
          <>
            <ErrorBox error={trendError} />
            {!canViewSales ? (
              <div className="sub">没有「查看销售」权限，无法显示销售趋势</div>
            ) : trend ? (
              <>
                <div className="sub">合计 <b className="num" style={{ color: 'var(--text)' }}><Amount value={trendTotal} hide={hideAmounts} /></b></div>
                <LineChart points={trend} hide={hideAmounts} />
              </>
            ) : !trendError ? <Loading /> : null}
          </>
        )}
      </section>

      <section className="card">
        <div className="card-title">进货统计</div>
        <ErrorBox error={purchaseError} onRetry={load} />
        {purchase ? (
          <div className="kpi">
            {/* v2.1.94：进货金额属供应商应付口径，无 sensitive.supplierDebt 时只展示单数、金额脱敏 */}
            <div><div className="label">进货金额</div><div className="value" style={{ fontSize: 20 }}>{canSeeSupplierDebt ? <Amount value={purchase.amount} hide={hideAmounts} /> : <span className="muted">***</span>}</div></div>
            <div><div className="label">进货单数</div><div className="value" style={{ fontSize: 20 }}>{purchase.count}</div></div>
          </div>
        ) : purchaseError ? null : purchaseLoading ? <Loading /> : <div className="sub">{canViewPurchases ? '暂无数据' : '没有「查看进货」权限，无法显示进货统计'}</div>}
      </section>

      <section className="card">
        <div className="card-title">商品热销 <small>按销售额</small></div>
        {!data ? (!error ? <Loading /> : null) : data.topProducts.length === 0 ? <div className="empty">暂无销售</div> : data.topProducts.slice(0, 10).map((item, index) => {
          const max = Math.max(...data.topProducts.map((p) => p.amount), 1);
          return (
            <div key={item.productId} style={{ padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
              <div className="row between">
                <span className="ellipsis grow"><b className={index < 3 ? 'accent' : 'muted'}>{index + 1}</b>&nbsp; {item.productName}</span>
                <span className="num"><Amount value={item.amount} hide={hideAmounts} /></span>
              </div>
              <div className="row" style={{ marginTop: 4 }}>
                <div style={{ flex: 1, height: 6, background: 'var(--track)', borderRadius: 3 }}>
                  <div style={{ width: `${Math.max(2, (item.amount / max) * 100)}%`, height: 6, borderRadius: 3, background: 'linear-gradient(90deg, var(--accent), var(--accent-2))' }} />
                </div>
                <span className="sub" style={{ minWidth: 70, textAlign: 'right', flexShrink: 0 }}>{item.qty} {item.primaryUnit || '件'}</span>
              </div>
            </div>
          );
        })}
      </section>
      <div style={{ height: 12 }} />
    </Page>
  );
}
