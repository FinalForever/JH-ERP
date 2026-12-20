import type { ApiClient } from './api';
import { shanghaiDate } from './format';
import { registerSessionCacheReset } from './session-cache';
import {
  buildSalesTrendPlan,
  clearSalesTrendCache,
  loadSalesTrendWith,
  TREND_DAILY_MAX_DAYS,
  TREND_MAX_DAYS,
  WEEKLY_CACHE_LIMIT,
  dateRangeDays,
  type SalesTrendBucket,
  type SalesTrendPlan,
  type SalesTrendResult,
} from './sales-trend';

export { buildSalesTrendPlan, dateRangeDays, TREND_DAILY_MAX_DAYS, TREND_MAX_DAYS, WEEKLY_CACHE_LIMIT };
export type { SalesTrendBucket, SalesTrendPlan, SalesTrendResult };

export interface DailySalesPoint {
  label: string;
  value: number;
}

/**
 * 已结束的日期汇总不会再变化，按「日期」缓存，切换区间不重复请求。
 *
 * v2.1.91：缓存只在一个会话内有效——
 *   · 登出 / 换账号 / 切换服务器时由 `session-cache` 清空（否则新账号会看到上一个账号的销售额）；
 *   · 只缓存**今天之前**的日期（今天的数会一直涨）；上限 400 条，超过就整体丢弃重算，
 *     不会被长期使用无限撑大。
 */
const DAILY_CACHE_LIMIT = 400;
const dailyCache = new Map<string, number>();

/** 清空逐日销售额缓存（会话重置、下拉刷新都可以调用） */
export function clearAnalyticsDailyCache(): void {
  dailyCache.clear();
  clearSalesTrendCache();
}
registerSessionCacheReset(clearAnalyticsDailyCache);

/**
 * 按天汇总**净销售额**：`SALE − RETURN`（逐日调用 /api/sales 列表汇总，限制并发，避免一次拉取全部明细）。
 * 旧实现只取 `orderType: 'SALE'`：当天开单 ¥1,000 再退货 ¥300，趋势图仍显示 ¥1,000。
 */
export async function loadDailySales(api: ApiClient, days: string[], today = shanghaiDate()): Promise<DailySalesPoint[]> {
  const values = new Map<string, number>();
  const pending = days.filter((day) => {
    if (day !== today && dailyCache.has(day)) { values.set(day, dailyCache.get(day)!); return false; }
    return true;
  });
  let cursor = 0;
  async function summaryOf(day: string, orderType: 'SALE' | 'RETURN'): Promise<number> {
    const data = await api.get<{ summary?: { receivableAmount?: number } }>('/api/sales', { orderType, status: 'COMPLETED', startDate: day, endDate: day, page: 1, pageSize: 20 });
    return Number(data.summary?.receivableAmount || 0);
  }
  async function worker() {
    while (cursor < pending.length) {
      const day = pending[cursor++];
      const [sale, returned] = await Promise.all([summaryOf(day, 'SALE'), summaryOf(day, 'RETURN')]);
      const net = sale - returned;
      const value = !Number.isFinite(net) || net === 0 ? 0 : ((net < 0 ? -1 : 1) * Math.round(Math.abs(net) * 100 * (1 + Number.EPSILON))) / 100 || 0;
      values.set(day, value);
      if (day !== today) {
        if (dailyCache.size >= DAILY_CACHE_LIMIT) dailyCache.clear();
        dailyCache.set(day, value);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, worker));
  return days.map((day) => ({ label: day.slice(5).replace('-', '/'), value: values.get(day) || 0 }));
}

/**
 * v2.2.62：按顶部日期区间拉取销售趋势（替代固定近 7/30 天）。
 * 按日复用 loadDailySales 的逐日缓存；>90 天按周聚合；>365 天只显示最近 365 天。
 */
export function loadSalesTrend(
  api: ApiClient,
  startDate: string,
  endDate: string,
  today = shanghaiDate(),
): Promise<SalesTrendResult> {
  return loadSalesTrendWith(api, startDate, endDate, today, (days) => loadDailySales(api, days, today));
}
