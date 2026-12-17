/**
 * v2.1.91：打印单据上的「此前欠款 / 累计欠款 / 抹零 / 结算账户」统一口径（电脑端与移动端共用）。
 *
 * 旧代码在 `PrintOrderModal.tsx` 与 `mobile/app/src/lib/documents.ts` 各写了一遍：
 *   `prevDebt = Math.max(0, (customerDebt ?? order.unpaidAmount) - order.unpaidAmount)`
 *   `totalDebt = customerDebt ?? order.unpaidAmount`
 * 问题有三：
 *  1. 退货单与草稿/报价单都按「本单欠款」硬算，退货单把客户欠款算成增加、草稿单也能印出欠款；
 *  2. `Math.max(0, ...)` 把预收款客户的负数累计欠款抹成 0（预存 ¥500 的客户永远显示欠款 0）；
 *  3. `rounding_amount` 与 `account_name` 直接写死 `'0.00'` / `''`，打印出来永远是空的。
 * 现在：有实时客户欠款就用实时值（保留负数）；没有时只在已完成单据上按本单欠款反推，
 * 抹零按「应收 − 折后金额 − 运费」还原，结算账户取单据账户名。
 */

export interface PrintDebtOrderLike {
  orderType: string;
  status: string;
  /**
   * 金额字段一律收 `unknown`：Prisma 的 `Decimal` 不一定会先被序列化成 number
   * （真库直读、或没走 `serializeForRole` 时），函数内部统一换算。
   */
  unpaidAmount?: unknown;
  receivableAmount?: unknown;
  discountedAmount?: unknown;
  freightAmount?: unknown;
  roundingAmount?: unknown;
  accountName?: unknown;
  account?: { name?: unknown } | null;
  customer?: { debtBalance?: unknown } | null;
}

export interface PrintDebtFigures {
  /** 本单之前的累计欠款 */
  prevDebt: number;
  /** 本单之后的累计欠款（可为负数＝预收款） */
  totalDebt: number;
  accountName: string;
  /** 抹零金额（负数为抹掉的分角） */
  roundingAmount: number;
}

/** Prisma Decimal / number / 数字字符串 → number；空值与非法值给 NaN（由调用方决定怎么回落）。 */
function parseNumber(value: unknown): number {
  if (value === null || value === undefined || value === '') return Number.NaN;
  if (typeof value === 'object') {
    const decimal = value as { toNumber?: unknown };
    if (typeof decimal.toNumber === 'function') {
      const num = Number((decimal.toNumber as () => number)());
      return Number.isFinite(num) ? num : Number.NaN;
    }
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : Number.NaN;
}

const toNumber = (value: unknown): number => {
  const num = parseNumber(value);
  return Number.isFinite(num) ? num : 0;
};

const round2 = (value: number): number => {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 100;
  return (sign * Math.round(scaled * (1 + Number.EPSILON))) / 100 || 0;
};

/**
 * @param order 单据（销售单 / 退货单 / 报价单）
 * @param customerDebt 已冻结的客户实时欠款（保存后打印时用接口返回的最新值）
 */
export function resolvePrintDebt(order: PrintDebtOrderLike, customerDebt?: unknown): PrintDebtFigures {
  const unpaid = toNumber(order.unpaidAmount);
  const completed = order.status === 'COMPLETED';
  const known = parseNumber(customerDebt ?? order.customer?.debtBalance);
  const hasKnown = Number.isFinite(known);

  // 有实时欠款就照实显示（负数＝预收款，不能抹成 0）；没有时只在已完成单据上反推本单影响。
  const totalDebt = hasKnown
    ? round2(known)
    : completed
      ? round2(order.orderType === 'RETURN' ? -unpaid : unpaid)
      : 0;

  // 已完成单据才谈得上「此前欠款」：退货单把欠款减了回去，单据本身没有实时值时此前＝0。
  const prevDebt = completed
    ? round2(order.orderType === 'RETURN' ? totalDebt + unpaid : totalDebt - unpaid)
    : totalDebt;

  const accountName = String((order.account?.name ?? order.accountName) || '');

  const explicitRounding = parseNumber(order.roundingAmount);
  const roundingAmount = Number.isFinite(explicitRounding)
    ? round2(explicitRounding)
    : round2(toNumber(order.receivableAmount) - toNumber(order.discountedAmount) - toNumber(order.freightAmount));

  return { prevDebt, totalDebt, accountName, roundingAmount };
}
