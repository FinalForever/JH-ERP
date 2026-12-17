import { PaymentStatus, RoundingRule } from '@/generated/prisma/enums';

export function round2(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  const sign = n < 0 ? -1 : 1;
  const scaled = Math.abs(n) * 100;
  return (sign * Math.round(scaled * (1 + Number.EPSILON))) / 100 || 0;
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
