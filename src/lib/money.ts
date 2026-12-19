import { PaymentStatus, RoundingRule } from '@/generated/prisma/enums';

export function round2(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  const sign = n < 0 ? -1 : 1;
  const scaled = Math.abs(n) * 100;
  return (sign * Math.round(scaled * (1 + Number.EPSILON))) / 100 || 0;
}

/**
 * v2.2.55（#83–#105）：按整数分（×100 四舍五入）累加金额/数量后再除 100，
 * 避免普通二进制浮点累加产生的 0.1 + 0.2 = 0.30000000000000004 尾差。
 */
export function sumMoney(values: Iterable<unknown>): number {
  let cents = 0;
  for (const raw of values) {
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n) || n === 0) continue;
    const sign = n < 0 ? -1 : 1;
    cents += sign * Math.round(Math.abs(n) * 100 * (1 + Number.EPSILON));
  }
  return cents === 0 ? 0 : cents / 100;
}

/**
 * v2.2.59：按 4 位小数定点数（×10000 四舍五入）累加，供加密表 aggregate(_sum / _avg) 与多规格库存汇总使用，
 * 保留 Decimal(14,4) / Decimal(12,4) 成本、单价与库存精度，同时消除二进制浮点尾差。
 */
export function sumDecimal4(values: Iterable<unknown>): number {
  let scaled = 0n;
  for (const raw of values) {
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n) || n === 0) continue;
    const sign = n < 0 ? -1n : 1n;
    scaled += sign * BigInt(Math.round(Math.abs(n) * 10000 * (1 + Number.EPSILON)));
  }
  return scaled === 0n ? 0 : Number(scaled) / 10000;
}

/**
 * v2.1.85：往来方余额「已结清」容差——`Math.abs(余额) <= 0.005` 视为结清（即分位精度上没有尾差）。
 * 客户欠款、供应商应付（含负数的预付/多付）软删除闸门与收付款清算判断共用这一个常量。
 */
export const BALANCE_SETTLED_EPSILON = 0.005;

export function applyRoundingRule(amount: number, rule: RoundingRule): number {
  const safe = round2(amount);
  switch (rule) {
    case 'DROP_FEN':
      return Math.floor(safe * 10) / 10;
    case 'DROP_JIAO':
      return Math.floor(safe);
    case 'ROUND_YUAN':
      return Math.round(safe);
    case 'NONE':
    default:
      return safe;
  }
}

export function calcPaymentStatus(receivable: number, received: number): PaymentStatus {
  const rec = round2(receivable);
  const rcv = round2(received);
  if (rec <= 0 || rcv >= rec) return PaymentStatus.PAID;
  if (rcv > 0) return PaymentStatus.PARTIAL;
  return PaymentStatus.UNPAID;
}

export function parsePagination(searchParams: URLSearchParams) {
  const rawPage = parseInt(searchParams.get('page') || '1', 10);
  const rawSize = parseInt(searchParams.get('pageSize') || '20', 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  // 仅允许 20 / 50 / 100，严禁全表加载
  const pageSize = rawSize === 100 ? 100 : rawSize === 50 ? 50 : 20;
  return {
    page,
    pageSize,
    skip: (page - 1) * pageSize,
    take: pageSize,
  };
}
