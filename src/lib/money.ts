import { PaymentStatus, RoundingRule } from '@/generated/prisma/enums';

export function toAbsScaledBigInt(amount: number, decimals: number): bigint {
  const abs = Math.abs(amount);
  if (!Number.isFinite(abs) || abs === 0) return 0n;
  if (!Number.isFinite(abs * 10 ** decimals)) return 0n;
  const str = abs >= 1e12 && abs < 1e21 ? abs.toFixed(decimals) : abs.toString();
  const [mantissa, expPart] = str.split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  const digits = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  const shift = exp - fracLen + decimals;
  if (shift >= 0) {
    return BigInt(digits + '0'.repeat(shift));
  }
  const cut = digits.length + shift;
  if (cut < 0) return 0n;
  const intPart = cut === 0 ? 0n : BigInt(digits.slice(0, cut));
  const roundDigit = digits.charCodeAt(cut) - 48;
  return roundDigit >= 5 ? intPart + 1n : intPart;
}

/** v2.2.78：带符号的十进制定点 BigInt（四舍五入到 decimals 位小数）。 */
export function toScaledBigInt(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount === 0) return 0n;
  const abs = toAbsScaledBigInt(amount, decimals);
  return amount < 0 ? -abs : abs;
}

/**
 * v2.2.78：把十进制字符串（如 PG numeric 的文本输出）按 half-up 四舍五入到 decimals 位小数。
 * 用于历史成交价等由 SQL numeric 精确计算后再定点的场合，避免 float8 在半分边界偏差。
 */
export function decimalTextToScaledBigInt(text: string, decimals: number): bigint {
  const trimmed = String(text ?? '').trim();
  const match = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(trimmed);
  if (!match) return 0n;
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2];
  const frac = match[3] || '';
  const padded = frac.length >= decimals ? frac.slice(0, decimals) : frac.padEnd(decimals, '0');
  let scaled = BigInt(intPart + padded);
  if (frac.length > decimals && Number(frac.charCodeAt(decimals) - 48) >= 5) scaled += 1n;
  return sign * scaled;
}

/** v2.2.78：十进制字符串按 decimals 位 half-up 四舍五入后转 Number。 */
export function decimalTextToNumber(text: string, decimals: number): number {
  return scaledBigIntToNumber(decimalTextToScaledBigInt(text, decimals), decimals);
}

/** v2.2.78：两个非负定点 BigInt 的 half-up 除法（round(numerator / denominator)）。 */
export function divideBigIntHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('除数必须大于 0');
  if (numerator <= 0n) return 0n;
  return (numerator * 2n + denominator) / (denominator * 2n);
}

export function scaledBigIntToNumber(scaled: bigint, decimals: number): number {
  if (scaled === 0n) return 0;
  const sign = scaled < 0n ? '-' : '';
  const abs = scaled < 0n ? -scaled : scaled;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const rem = abs % divisor;
  if (rem === 0n) return Number(`${sign}${whole}`);
  return Number(`${sign}${whole}.${rem.toString().padStart(decimals, '0')}`);
}

export function round2(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  if (Math.abs(n) >= 9007199254740992) return n;
  const cents = toAbsScaledBigInt(n, 2);
  if (cents === 0n) return 0;
  return scaledBigIntToNumber(n < 0 ? -cents : cents, 2);
}

/** v2.2.78：十进制 BigInt 4 位小数 half-up 舍入（取代浮点 Math.round(x*10000)/10000）。 */
export function round4(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  if (Math.abs(n) >= 9007199254740992) return n;
  const scaled = toAbsScaledBigInt(n, 4);
  if (scaled === 0n) return 0;
  return scaledBigIntToNumber(n < 0 ? -scaled : scaled, 4);
}

/**
 * v2.2.78：十进制精确除法并 half-up 舍入到 4 位小数。
 * 例如 120 / 12 = 10；100 / 12 = 8.3333。用定点 BigInt 计算避免半边界浮点误差。
 */
export function divideRound4(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return 0;
  const sign = (numerator < 0 ? -1n : 1n) * (denominator < 0 ? -1n : 1n);
  const num = toAbsScaledBigInt(numerator, 4);
  const den = toAbsScaledBigInt(denominator, 4);
  if (den === 0n) return 0;
  const scaled4 = divideBigIntHalfUp(num * 10n ** 4n, den);
  return scaledBigIntToNumber(sign * scaled4, 4);
}

/**
 * v2.2.55（#83–#105）：按整数分（×100 四舍五入）累加金额/数量后再除 100，
 * 避免普通二进制浮点累加产生的 0.1 + 0.2 = 0.30000000000000004 尾差；
 * v2.2.70-fix2：改为十进制字符串 + BigInt 整数分累加，消除大额（>= 1.7e13）EPSILON 虚增与 > 2^53 分精度丢失。
 */
export function sumMoney(values: Iterable<unknown>): number {
  let cents = 0n;
  for (const raw of values) {
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n) || n === 0) continue;
    const sign = n < 0 ? -1n : 1n;
    cents += sign * toAbsScaledBigInt(n, 2);
  }
  return scaledBigIntToNumber(cents, 2);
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
    scaled += sign * toAbsScaledBigInt(n, 4);
  }
  return scaledBigIntToNumber(scaled, 4);
}

/**
 * v2.1.85：往来方余额「已结清」容差——`Math.abs(余额) <= 0.005` 视为结清（即分位精度上没有尾差）。
 * 客户欠款、供应商应付（含负数的预付/多付）软删除闸门与收付款清算判断共用这一个常量。
 */
export const BALANCE_SETTLED_EPSILON = 0.005;

export function applyRoundingRule(amount: number, rule: RoundingRule): number {
  const safe = round2(amount);
  switch (rule) {
    case 'DROP_FEN': {
      const cents = Math.round(safe * 100);
      return Math.trunc(cents / 10) / 10 || 0;
    }
    case 'DROP_JIAO':
      return Math.trunc(safe) || 0;
    case 'ROUND_YUAN':
      return Math.round(safe) || 0;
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

export const MAX_PAGINATION_PAGE = 10_000;

export function parsePagination(searchParams: URLSearchParams) {
  const rawPage = parseInt(searchParams.get('page') || '1', 10);
  const rawSize = parseInt(searchParams.get('pageSize') || '20', 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, MAX_PAGINATION_PAGE) : 1;
  // 仅允许 20 / 50 / 100，严禁全表加载
  const pageSize = rawSize === 100 ? 100 : rawSize === 50 ? 50 : 20;
  return {
    page,
    pageSize,
    skip: (page - 1) * pageSize,
    take: pageSize,
  };
}
