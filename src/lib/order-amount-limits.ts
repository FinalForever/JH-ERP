/**
 * v2.1.93：单据金额/数量的落库上限（与 prisma/schema.prisma 的列定义一一对应）
 *
 * 开单、改单、进货、进货退货里的数量与价格都走 zod 的 `.positive()` / `.min(0)`，
 * 这类校验只保证「正数/非负」，不保证「装得下」：`qty = 1e20` 或 `unitPrice = 9e15 * 9e15`
 * 能过校验，算出来的行金额一路带到 `prisma.salesOrderItem.create`，PostgreSQL 才抛
 * `22003 numeric field overflow`——整个事务回滚、接口 500，前端只看到「保存失败」，
 * 用户手里的单子也白填了。
 *
 * 这里把上限写成常量并在**算钱的地方**（不只在 schema 里）拦一道，超限时抛中文提示，
 * 路由的 `catch` 会把它变成 400 + 具体原因（`safeErrorMessage` 原样透出中文）。
 *
 * 列对应关系：
 *   · `qty` / `amount` / `unitPrice` / `goodsAmount` / `receivableAmount` / `payableAmount` … → Decimal(12,2)
 *   · `unitRate`（单位换算率）→ Decimal(12,4)
 */

/** Decimal(12,2) 的最大值：10 位整数 + 2 位小数 */
export const MAX_DECIMAL_12_2 = 9_999_999_999.99;
/** Decimal(12,4) 的最大值：8 位整数 + 4 位小数 */
export const MAX_DECIMAL_12_4 = 99_999_999.9999;

const MAX_DECIMAL_12_2_TEXT = '9,999,999,999.99';
const MAX_DECIMAL_12_4_TEXT = '99,999,999.9999';
export { MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4_TEXT };

/** 数值是否超出该列能精确落库的范围（NaN / Infinity 也算超） */
export function exceedsDecimalLimit(value: number, max: number): boolean {
  return !Number.isFinite(value) || Math.abs(value) > max;
}

/** 单行金额（`OrderItem.amount`）上限校验；`lineNo` 从 1 开始，用于指明哪一行 */
export function assertLineAmountWithinLimit(amount: number, lineNo: number, label = '金额'): void {
  if (exceedsDecimalLimit(amount, MAX_DECIMAL_12_2)) {
    throw new Error(`第 ${lineNo} 行${label}超出可处理范围（单行金额上限 ¥${MAX_DECIMAL_12_2_TEXT}），请拆单或调小数量/单价`);
  }
}

/** 单据级合计（应收/应付/折后金额等）上限校验；`label` 是给人看的字段名 */
export function assertDocumentAmountWithinLimit(amount: number, label: string): void {
  if (exceedsDecimalLimit(amount, MAX_DECIMAL_12_2)) {
    throw new Error(`${label}超出可处理范围（单据合计上限 ¥${MAX_DECIMAL_12_2_TEXT}），请拆成多张单据`);
  }
}

/** 数量（`qty`）与「数量 × 单位换算率」这类 Decimal(12,2) 数量列的上限校验 */
export function assertQtyWithinLimit(value: number, label = '数量'): void {
  if (exceedsDecimalLimit(value, MAX_DECIMAL_12_2)) {
    throw new Error(`${label}超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
  }
}

/** 单位换算率（`unitRate`，Decimal(12,4)）上限校验 */
export function assertUnitRateWithinLimit(value: number): void {
  if (exceedsDecimalLimit(value, MAX_DECIMAL_12_4)) {
    throw new Error(`单位换算率超出可处理范围（上限 ${MAX_DECIMAL_12_4_TEXT}）`);
  }
}
