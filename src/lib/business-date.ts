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

/** 把 UTC 时间戳格式化成北京时间的 `YYYY-MM-DD HH:mm`（与 `formatBusinessDate` 同一时区口径）。 */
export function formatBusinessDateTime(date: Date | string | number): string {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return '';
  const shifted = new Date(value.getTime() + BUSINESS_TZ_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted.toISOString().slice(0, 10)} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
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
 * 当前「业务月」（北京时间 UTC+8）的区间 —— v2.1.91
 *
 * 对账、客户对账单的默认区间过去用容器本地时区（`new Date().getFullYear()/getMonth()`），
 * UTC 容器里月初 00:00–07:59 会被算成上个月；客户对账单的默认截止取「此刻」，当天已开的单据会被截掉。
 * 这里统一按 UTC+8 当前年月算好一个整月，调用方直接用：
 *   - `from` / `to`：`YYYY-MM-DD`（该月 1 日 / 该月最后一天），
 *   - `startDate` / `endDate`：对应的北京时间边界（`00:00:00+08:00` / `23:59:59.999+08:00`）。
 */
export function currentBusinessMonth(now: Date = new Date()): {
  year: number;
  month: number;
  from: string;
  to: string;
  startDate: Date;
  endDate: Date;
} {
  const [year, month] = formatBusinessDate(now).slice(0, 7).split('-').map(Number);
  // `Date.UTC(y, m, 0)` = 当月最后一天（m 是 1-based，传进去当 0-based 的下个月 0 号）
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, '0');
  const from = `${year}-${mm}-01`;
  const to = `${year}-${mm}-${String(lastDay).padStart(2, '0')}`;
  return { year, month, from, to, startDate: new Date(`${from}T00:00:00+08:00`), endDate: new Date(`${to}T23:59:59.999+08:00`) };
}

/**
 * 解析 `<input type="datetime-local">` 的值（`YYYY-MM-DDTHH:mm[:ss]`）为绝对时刻 —— v2.1.95
 *
 * 这个输入框给的是**没有时区**的墙上时间。`new Date('2026-12-20T18:00')` 按**浏览器本地时区**解释：
 * 海外电脑或被改成 UTC 的机器上，同一张邀请码的截止时间会差好几个小时（东八区 18:00 在 UTC
 * 浏览器里被当成 18:00Z，实际是北京时间的次日 02:00）。邀请码截止时间全库按东八区落库与展示，
 * 这里显式拼 `+08:00` 解析；格式非法或日期不成立时返回 `null`，让调用方拦住提交，
 * 而不是把 `Invalid Date` 的 `toISOString()` 迎面抛给用户。
 */
export function parseBusinessDateTimeLocal(value: string): Date | null {
  const text = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const parsed = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second ?? '00'}+08:00`);
  if (Number.isNaN(parsed.getTime())) return null;
  // 反查：2 月 30 日、25:00 这类值宁可当成非法，也不能静默进位成别的时刻
  return formatBusinessDateTime(parsed) === `${year}-${month}-${day} ${hour}:${minute}` ? parsed : null;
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
