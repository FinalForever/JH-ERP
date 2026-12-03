import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, Amount, ErrorBox, Loading, Tabs } from '../components/ui.tsx';
import { LineChart, type ChartPoint } from '../components/LineChart.tsx';
import { addDays, daysBetween, quickRange, shanghaiDate, type QuickRange } from '../lib/format.ts';
import type { ApiClient } from '../lib/api.ts';

interface AnalyticsData {
  range: { startDate: string; endDate: string };
  isAdmin: boolean;
  overview: { orderCount: number; totalQty: number; salesAmount: number; receivedAmount: number; unpaidAmount: number; costAmount?: number; grossProfit?: number; profitMargin?: number };
  topProducts: Array<{ productId: string; productName: string; qty: number; amount: number; grossProfit?: number }>;
}

// 已结束的日期汇总不会再变化，按「日期」缓存，切换 7/30 天不重复请求
const dailyCache = new Map<string, number>();

/** 按天汇总销售额（逐日调用 /api/sales 列表汇总，限制并发，避免一次拉取全部明细）。 */
export async function loadDailySales(api: ApiClient, days: string[], today = shanghaiDate()): Promise<ChartPoint[]> {
  const values = new Map<string, number>();
  const pending = days.filter((day) => {
    if (day !== today && dailyCache.has(day)) { values.set(day, dailyCache.get(day)!); return false; }
    return true;
  });
  let cursor = 0;
  async function worker() {
    while (cursor < pending.length) {
      const day = pending[cursor++];
      const data = await api.get<{ summary?: { receivableAmount?: number } }>('/api/sales', { orderType: 'SALE', status: 'COMPLETED', startDate: day, endDate: day, page: 1, pageSize: 20 });
      const value = Number(data.summary?.receivableAmount || 0);
      values.set(day, value);
      if (day !== today) dailyCache.set(day, value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, worker));
  return days.map((day) => ({ label: day.slice(5).replace('-', '/'), value: values.get(day) || 0 }));
}

export function AnalyticsPage() {
  const { api, hideAmounts } = useApp();
  const [range, setRange] = useState<QuickRange | 'custom'>('thisMonth');
  const [custom, setCustom] = useState(() => quickRange('thisMonth'));
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [other, setOther] = useState<{ totalIn: number; totalOut: number } | null>(null);
  const [purchase, setPurchase] = useState<{ count: number; amount: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [trendDays, setTrendDays] = useState<'7' | '30'>('7');
  const [trend, setTrend] = useState<ChartPoint[] | null>(null);
  const [trendError, setTrendError] = useState<unknown>(null);
  const dates = range === 'custom' ? custom : quickRange(range);

  const load = useCallback(async () => {
    setError(null);
    setData(null);
    try {
      setData(await api.get<AnalyticsData>('/api/analytics', { startDate: dates.startDate, endDate: dates.endDate }));
    } catch (err) {
      setError(err);
    }
    api.get<{ summary: { totalIn: number; totalOut: number } }>('/api/finance', { dateFrom: dates.startDate, dateTo: dates.endDate, page: 1, pageSize: 20, flowType: 'OTHER_OUT' })
      .then(async (out) => {
        const inc = await api.get<{ summary: { totalIn: number } }>('/api/finance', { dateFrom: dates.startDate, dateTo: dates.endDate, page: 1, pageSize: 20, flowType: 'OTHER_IN' });
        setOther({ totalIn: Number(inc.summary.totalIn || 0), totalOut: Number(out.summary.totalOut || 0) });
      }).catch(() => setOther(null));
    api.get<{ total: number; summary: { payableAmount: number } }>('/api/purchases', { startDate: dates.startDate, endDate: dates.endDate, page: 1, pageSize: 20 })
      .then((res) => setPurchase({ count: res.total, amount: Number(res.summary.payableAmount || 0) })).catch(() => setPurchase(null));
  }, [api, dates.startDate, dates.endDate]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    let alive = true;
    setTrend(null);
    setTrendError(null);
    const today = shanghaiDate();
    const days = daysBetween(addDays(today, trendDays === '7' ? -6 : -29), today);
    loadDailySales(api, days, today).then((points) => { if (alive) setTrend(points); }).catch((err) => { if (alive) setTrendError(err); });
    return () => { alive = false; };
  }, [api, trendDays]);

  const overview = data?.overview;
  const otherIn = other?.totalIn ?? 0;
  const otherOut = other?.totalOut ?? 0;
  const income = overview ? Number(overview.salesAmount) + otherIn : 0;
  const expense = overview ? Number(overview.costAmount ?? 0) + otherOut : 0;
  const profit = overview?.grossProfit !== undefined ? Number(overview.grossProfit) + otherIn - otherOut : undefined;
  const trendTotal = trend?.reduce((sum, p) => sum + p.value, 0) ?? 0;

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
        {!data && !error ? <Loading /> : (
          <>
            <div className="kpi">
              <div><div className="label">利润</div><div className="value">{profit === undefined ? <span className="muted">—</span> : <Amount value={profit} hide={hideAmounts} />}</div>
                <div className="hint">{overview?.profitMargin !== undefined ? `毛利率 ${overview.profitMargin}%` : '仅管理员可见成本毛利'}</div></div>
              <div><div className="label">销售额</div><div className="value"><Amount value={overview?.salesAmount} hide={hideAmounts} /></div><div className="hint">{overview?.orderCount ?? 0} 笔（已扣退货）</div></div>
            </div>
            <div className="kpi" style={{ marginTop: 12 }}>
              <div><div className="label">总收入</div><div className="value" style={{ fontSize: 18 }}><Amount value={income} hide={hideAmounts} /></div><div className="hint">销售额 + 其他收入</div></div>
              <div><div className="label">总支出</div><div className="value" style={{ fontSize: 18 }}>{overview?.costAmount === undefined && !other ? <span className="muted">—</span> : <Amount value={expense} hide={hideAmounts} />}</div><div className="hint">销售成本 + 其他支出</div></div>
            </div>
            <div className="kpi" style={{ marginTop: 12 }}>
              <div><div className="label">已收款</div><div className="value" style={{ fontSize: 18 }}><Amount value={overview?.receivedAmount} hide={hideAmounts} /></div></div>
              <div><div className="label">未收款</div><div className="value" style={{ fontSize: 18 }}><Amount value={overview?.unpaidAmount} hide={hideAmounts} /></div></div>
            </div>
          </>
        )}
      </section>

      <section className="card">
        <div className="card-title">
          销售统计
          <Tabs value={trendDays} onChange={setTrendDays} options={[{ value: '7', label: '近7天' }, { value: '30', label: '近30天' }]} />
        </div>
        <ErrorBox error={trendError} />
        {trend ? (
          <>
            <div className="sub">合计 <b className="num" style={{ color: 'var(--text)' }}><Amount value={trendTotal} hide={hideAmounts} /></b></div>
            <LineChart points={trend} hide={hideAmounts} />
          </>
        ) : !trendError ? <Loading /> : null}
      </section>

      <section className="card">
        <div className="card-title">进货统计</div>
        {purchase ? (
          <div className="kpi">
            <div><div className="label">进货金额</div><div className="value" style={{ fontSize: 20 }}><Amount value={purchase.amount} hide={hideAmounts} /></div></div>
            <div><div className="label">进货单数</div><div className="value" style={{ fontSize: 20 }}>{purchase.count}</div></div>
          </div>
        ) : <div className="sub">暂无数据或无进货查看权限</div>}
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
                <div style={{ flex: 1, height: 6, background: '#f1f4f8', borderRadius: 3 }}>
                  <div style={{ width: `${Math.max(2, (item.amount / max) * 100)}%`, height: 6, borderRadius: 3, background: 'linear-gradient(90deg, var(--accent), var(--accent-2))' }} />
                </div>
                <span className="sub" style={{ width: 70, textAlign: 'right' }}>{item.qty} 件</span>
              </div>
            </div>
          );
        })}
      </section>
      <div style={{ height: 12 }} />
    </Page>
  );
}
