import { PaymentStatus, RoundingRule } from '@/generated/prisma/enums';

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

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
