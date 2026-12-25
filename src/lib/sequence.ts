import { Prisma } from '@/generated/prisma/client';

/**
 * 获取 Asia/Shanghai 时区的 YYYYMMDD 日期字符串
 */
export function getShanghaiDateStr(date: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}${m}${d}`;
}

/**
 * 在 PostgreSQL 事务中原子递增生成单号（防并发冲突，同时自动避让已导入或初始化的历史单号）
 */
export async function generateDocNo(
  tx: Prisma.TransactionClient,
  prefix: 'XSD' | 'XST' | 'BJD' | 'JHD' | 'JHT' | 'SKD' | 'FKD' | 'PDD' | 'ZZD' | 'QTS' | 'QTZ' | 'QCQ',
  date: Date = new Date()
): Promise<string> {
  const dateStr = getShanghaiDateStr(date);
  const likePattern = `${prefix}${dateStr}%`;
  const startPos = prefix.length + dateStr.length + 1;

  // 注意：Prisma 传递 JS number 参数可能被 PostgreSQL 解析为 bigint，必须显式 ::int 强转给 SUBSTRING
  let existingMax = 0;
  if (prefix === 'SKD' || prefix === 'FKD' || prefix === 'ZZD' || prefix === 'QTS' || prefix === 'QTZ') {
    const res = await tx.$queryRaw<Array<{ max_seq: number }>>`
      SELECT COALESCE(MAX(CASE WHEN length(digits) < 10 OR (length(digits) = 10 AND digits <= '2147483647') THEN NULLIF(digits, '')::int END), 0)::int AS max_seq
      FROM (SELECT regexp_replace(SUBSTRING(flow_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM fund_flows WHERE flow_no LIKE ${likePattern}) tails
    `;
    existingMax = Number(res[0]?.max_seq ?? 0);
  } else if (prefix === 'XSD' || prefix === 'XST' || prefix === 'BJD') {
    const res = await tx.$queryRaw<Array<{ max_seq: number }>>`
      SELECT COALESCE(MAX(CASE WHEN length(digits) < 10 OR (length(digits) = 10 AND digits <= '2147483647') THEN NULLIF(digits, '')::int END), 0)::int AS max_seq
      FROM (SELECT regexp_replace(SUBSTRING(order_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM sales_orders WHERE order_no LIKE ${likePattern}) tails
    `;
    existingMax = Number(res[0]?.max_seq ?? 0);
  } else if (prefix === 'JHD') {
    const res = await tx.$queryRaw<Array<{ max_seq: number }>>`
      SELECT COALESCE(MAX(CASE WHEN length(digits) < 10 OR (length(digits) = 10 AND digits <= '2147483647') THEN NULLIF(digits, '')::int END), 0)::int AS max_seq
      FROM (SELECT regexp_replace(SUBSTRING(order_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM purchase_orders WHERE order_no LIKE ${likePattern}) tails
    `;
    existingMax = Number(res[0]?.max_seq ?? 0);
  } else if (prefix === 'JHT') {
    const res = await tx.$queryRaw<Array<{ max_seq: number }>>`
      SELECT COALESCE(MAX(CASE WHEN length(digits) < 10 OR (length(digits) = 10 AND digits <= '2147483647') THEN NULLIF(digits, '')::int END), 0)::int AS max_seq
      FROM (SELECT regexp_replace(SUBSTRING(return_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM purchase_returns WHERE return_no LIKE ${likePattern}) tails
    `;
    existingMax = Number(res[0]?.max_seq ?? 0);
  } else if (prefix === 'PDD') {
    const res = await tx.$queryRaw<Array<{ max_seq: number }>>`
      SELECT COALESCE(MAX(CASE WHEN length(digits) < 10 OR (length(digits) = 10 AND digits <= '2147483647') THEN NULLIF(digits, '')::int END), 0)::int AS max_seq
      FROM (
        SELECT regexp_replace(SUBSTRING(order_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM stocktake_orders WHERE order_no LIKE ${likePattern}
        UNION ALL
        SELECT regexp_replace(SUBSTRING(return_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM purchase_returns WHERE return_no LIKE ${likePattern}
      ) tails
    `;
    existingMax = Number(res[0]?.max_seq ?? 0);
  } else if (prefix === 'QCQ') {
    // v1.37：期初欠款单
    const res = await tx.$queryRaw<Array<{ max_seq: number }>>`
      SELECT COALESCE(MAX(CASE WHEN length(digits) < 10 OR (length(digits) = 10 AND digits <= '2147483647') THEN NULLIF(digits, '')::int END), 0)::int AS max_seq
      FROM (SELECT regexp_replace(SUBSTRING(doc_no FROM ${startPos}::int), '[^0-9]', '', 'g') AS digits FROM customer_opening_debts WHERE doc_no LIKE ${likePattern}) tails
    `;
    existingMax = Number(res[0]?.max_seq ?? 0);
  }

  const nextBase = existingMax + 1;

  const rows = await tx.$queryRaw<Array<{ last_seq: number }>>`
    INSERT INTO doc_sequences (prefix, date_str, last_seq)
    VALUES (${prefix}, ${dateStr}, ${nextBase}::int)
    ON CONFLICT (prefix, date_str)
    DO UPDATE SET last_seq = GREATEST(doc_sequences.last_seq, ${existingMax}::int) + 1
    RETURNING last_seq
  `;

  const seq = Number(rows[0]?.last_seq ?? nextBase);
  return `${prefix}${dateStr}${String(seq).padStart(4, '0')}`;
}
