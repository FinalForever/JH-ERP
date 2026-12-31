/**
 * v2.2.78（P3）：快速查价「进货价(仅老板)」开关关闭时的深度脱敏。
 * 顶层 purchasePrice、variants[].purchasePrice 之外，一并把 multiUnits[].purchasePrice、
 * variants[].subPrices[].purchasePrice 等任意嵌套层的 purchasePrice 置为 null，
 * 其他价格字段（retailPrice / wholesalePrice / customPrice 等）保持不变。
 */
export function maskQuickPricePurchasePricesDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => maskQuickPricePurchasePricesDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const masked: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      masked[key] = key === 'purchasePrice' ? null : maskQuickPricePurchasePricesDeep(child);
    }
    return masked as T;
  }
  return value;
}
