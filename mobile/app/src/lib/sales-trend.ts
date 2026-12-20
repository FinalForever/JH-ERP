/**
 * v2.2.62：经营分析「销售统计」跟随顶部日期区间的纯逻辑与拉取函数。
 * 本文件不依赖其他运行时模块（日期加减/东八区日期自行实现，与 format.ts 同口径），
 * 既可被 daily-sales.ts 复用，也可在 Node 单测中直接导入。
 */
export const TREND_DAILY_MAX_DAYS = 90;
export const TREND_MAX_DAYS = 365;
export const WEEKLY_CACHE_LIMIT = 200;

export interface TrendPoint {
  label: string;
  value: number;
}

export interface SalesTrendBucket {
  label: string;
  startDate: string;
  endDate: string;
}

export interface SalesTrendPlan {
  startDate: string;
  endDate: string;
  totalDays: number;
  truncated: boolean;
  aggregate: 'day' | 'week';
  buckets: SalesTrendBucket[];
}

export interface SalesTrendResult {
  points: TrendPoint[];
  aggregate: 'day' | 'week';
  truncated: boolean;
  startDate: string;
  endDate: string;
}

export type TrendQueryValue = string | number | boolean | null | undefined;

export interface TrendApi {
  get: <T>(path: string, query?: Record<string, TrendQueryValue>) => Promise<T>;
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function addDays(day: string, delta: number): string {
  const base = new Date(`${day}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + delta);
  return base.toISOString().slice(0, 10);
}

function shanghaiToday(input: Date = new Date()): string {
  return new Date(input.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function keyOf(day: string): string {
  return day.slice(5).replace('-', '/');
}

/** 区间天数（含首尾）；非法或倒置区间返回 0。 */
export function dateRangeDays(startDate: string, endDate: string): number {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.floor((end - start) / 86400000) + 1;
}

/**
 * 把顶部日期区间解析为趋势桶：
 * - 1–90 天：按日；
 * - >90 天：按周聚合（每 7 天一个桶，最后一个桶截到 endDate）；
 * - >365 天：只展示最近 365 天（truncated=true），避免 365×2 个请求把手机卡死或触发限流。
 */
export function buildSalesTrendPlan(startDate: string, endDate: string): SalesTrendPlan {
  const originalDays = dateRangeDays(startDate, endDate);
  if (originalDays <= 0) {
    return { startDate, endDate, totalDays: 0, truncated: false, aggregate: 'day', buckets: [] };
  }
  let from = startDate;
  const to = endDate;
  let truncated = false;
  if (originalDays > TREND_MAX_DAYS) {
    from = addDays(to, -(TREND_MAX_DAYS - 1));
    truncated = true;
  }
  const totalDays = dateRangeDays(from, to);
  const aggregate: 'day' | 'week' = totalDays > TREND_DAILY_MAX_DAYS ? 'week' : 'day';
  const buckets: SalesTrendBucket[] = [];
  if (aggregate === 'day') {
    for (let cursor = from; cursor <= to; cursor = addDays(cursor, 1)) {
      buckets.push({ label: keyOf(cursor), startDate: cursor, endDate: cursor });
    }
  } else {
    for (let cursor = from; cursor <= to; cursor = addDays(cursor, 7)) {
      const weekEnd = addDays(cursor, 6);
      const bucketEnd = weekEnd <= to ? weekEnd : to;
      buckets.push({ label: keyOf(cursor), startDate: cursor, endDate: bucketEnd });
    }
  }
  return { startDate: from, endDate: to, totalDays, truncated, aggregate, buckets };
}

function roundNet(sale: number, returned: number): number {
  const net = sale - returned;
  return !Number.isFinite(net) || net === 0 ? 0 : ((net < 0 ? -1 : 1) * Math.round(Math.abs(net) * 100 * (1 + Number.EPSILON))) / 100 || 0;
}

// 按周聚合的已结束区间缓存（会话重置时清空）
const weeklyCache = new Map<string, number>();

export function clearSalesTrendCache(): void {
  weeklyCache.clear();
}

/**
 * 按顶部日期区间拉取销售趋势（替代固定近 7/30 天）。
 * - 按日：交给 loadDaily（daily-sales.ts 传 loadDailySales，复用逐日缓存）；
 * - 按周：每个桶发 1 次 SALE + 1 次 RETURN 汇总请求，最多 53 个桶（365 天），限制 6 路并发。
 */
export async function loadSalesTrendWith(
  api: TrendApi,
  startDate: string,
  endDate: string,
  today: string = shanghaiToday(),
  loadDaily?: (days: string[]) => Promise<TrendPoint[]>,
): Promise<SalesTrendResult> {
  const plan = buildSalesTrendPlan(startDate, endDate);
  if (plan.buckets.length === 0) {
    return { points: [], aggregate: plan.aggregate, truncated: plan.truncated, startDate: plan.startDate, endDate: plan.endDate };
  }
  if (plan.aggregate === 'day') {
    const days = plan.buckets.map((bucket) => bucket.startDate);
    const points = loadDaily ? await loadDaily(days) : await loadWeeklyOrDailyFallback(api, plan, today);
    return { points, aggregate: plan.aggregate, truncated: plan.truncated, startDate: plan.startDate, endDate: plan.endDate };
  }
  const points = await loadWeeklyOrDailyFallback(api, plan, today);
  return { points, aggregate: plan.aggregate, truncated: plan.truncated, startDate: plan.startDate, endDate: plan.endDate };
}

async function loadWeeklyOrDailyFallback(api: TrendApi, plan: SalesTrendPlan, today: string): Promise<TrendPoint[]> {
  const values = new Map<number, number>();
  const pending: number[] = [];
  plan.buckets.forEach((bucket, index) => {
    const cacheKey = `${bucket.startDate}~${bucket.endDate}`;
    const closed = bucket.endDate < today;
    if (closed && weeklyCache.has(cacheKey)) values.set(index, weeklyCache.get(cacheKey)!);
    else pending.push(index);
  });
  let cursor = 0;
  async function summaryOf(start: string, end: string, orderType: 'SALE' | 'RETURN'): Promise<number> {
    const data = await api.get<{ summary?: { receivableAmount?: number } }>('/api/sales', { orderType, status: 'COMPLETED', startDate: start, endDate: end, page: 1, pageSize: 20 });
    return Number(data.summary?.receivableAmount || 0);
  }
  async function worker() {
    while (cursor < pending.length) {
      const index = pending[cursor++];
      const bucket = plan.buckets[index];
      const [sale, returned] = await Promise.all([summaryOf(bucket.startDate, bucket.endDate, 'SALE'), summaryOf(bucket.startDate, bucket.endDate, 'RETURN')]);
      const value = roundNet(sale, returned);
      values.set(index, value);
      if (bucket.endDate < today) {
        if (weeklyCache.size >= WEEKLY_CACHE_LIMIT) weeklyCache.clear();
        weeklyCache.set(`${bucket.startDate}~${bucket.endDate}`, value);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, worker));
  return plan.buckets.map((bucket, index) => ({ label: bucket.label, value: values.get(index) || 0 }));
}
