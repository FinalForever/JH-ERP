/**
 * 折扣率解析（Web 端与移动端同一口径）—— v2.1.91
 *
 * 折扣率 0% 是合法值（整单/整行免单），但「没有折扣数据」不是 0%：
 *   · `Number(value) || 100` 会把合法的 0 吞回 100（旧写法，整单免单在电脑端失效）；
 *   · `Number.isFinite(Number(value))` 又把 `null` / `''` / `'   '` 判成有限数 0（移动端 v2.1.90 的回归）。
 *
 * 这里只在确实没有数据（null / undefined / 空串 / 非有限数）时回退 100，其余原样返回。
 */
export function resolveDiscountPercent(value: unknown): number {
  if (value === null || value === undefined) return 100;
  if (typeof value === 'string' && value.trim() === '') return 100;
  const num = Number(value);
  return Number.isFinite(num) ? num : 100;
}
