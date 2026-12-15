/**
 * 业务日期（Asia/Shanghai / Asia/Taipei = UTC+8，无夏令时）的统一口径 —— v2.1.90
 *
 * 单据的 `order_date` / `biz_date` 落库是 UTC 时间戳（开单默认取北京时间中午 12:00，即 04:00Z）。
 * 直接 `date.toISOString().slice(0, 10)` 得到的是 **UTC 日期**：北京时间凌晨 00:00–07:59 的单据
 * （UTC 前一天 16:00–23:59）会被导出、打印、对账成「前一天」。对账单、收付款导出、销售 CSV、
 * 财务对账表与 Excel 导出过去各写各的，同一个凌晨单据在不同报表上能差一天。
 *
 * 这里把「换算成 UTC+8 再取日期」抽成一个函数，全库的业务日期展示与文件名统一走它；
 * `customer-statement.ts` 的 `statementBusinessDate` 保留为别名（既有调用与测试不动）。
 *
 * 注意：这个函数只用于**业务单据日期**。日志时间戳、上传文件的 mtime、IP 库构建日期这类
 * 本身就是 UTC 语义的值不要套用它。
 */
const BUSINESS_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 把 UTC 时间戳格式化成北京时间的 `YYYY-MM-DD`（凌晨单据不会被算成前一天） */
export function formatBusinessDate(date: Date | string | number): string {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return '';
  return new Date(value.getTime() + BUSINESS_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

/** 是否是「只有日期」的 `YYYY-MM-DD` 业务日期（与 `input-bounds.businessDateSchema` 一致） */
export function isBusinessDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * 解析请求里的业务日期（全库统一口径，v2.1.90）：
 *   - `YYYY-MM-DD` → 当天北京时间 **中午 12:00**（与销售/进货/财务单据的 `T12:00:00+08:00` 一致，
 *     不落在 UTC 日界附近，也不受服务器时区影响）；
 *   - 完整 ISO 时间戳 → 按原样解析（兼容调用方已经算好的时刻）；
 *   - 未传 → 当前时间。
 */
export function parseBusinessDate(value?: string | null): Date {
  if (!value) return new Date();
  return isBusinessDateOnly(value) ? new Date(`${value}T12:00:00+08:00`) : new Date(value);
}

/**
 * 浏览器**本地时区**的 `YYYY-MM-DD`（前端日期输入框默认值，v2.1.90）。
 *
 * 前端过去用 `new Date().toISOString().slice(0, 10)`：那是 UTC 日期，北京时间凌晨 00:00–07:59
 * 打开开单/进货/对账页面会默认成「昨天」；对账单还会因为「开始日期取当月 1 日、结束日期取 UTC 昨天」
 * 在月初出现 `stmtStart > stmtEnd` 的空区间。这里按本地年月日拼，跨月跨年都不会错。
 */
export function localDateInputValue(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
