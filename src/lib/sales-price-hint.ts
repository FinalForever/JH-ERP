export const SALES_PRICE_HINT_OPTIONS = [
  { key: 'wholesalePrice', label: '批发价' },
  { key: 'retailPrice', label: '零售价' },
  { key: 'lastSalePrice', label: '客户上次价' },
  { key: 'historyRange', label: '客户历史价区间' },
  { key: 'purchasePrice', label: '进货价（仅管理员可见）' },
] as const;

export type SalesPriceHintField = (typeof SALES_PRICE_HINT_OPTIONS)[number]['key'];

/** Default to the complete set currently shown in the sales-order price hint. */
export const DEFAULT_SALES_PRICE_HINT_FIELDS: SalesPriceHintField[] = SALES_PRICE_HINT_OPTIONS.map(({ key }) => key);
const ALLOWED_FIELDS = new Set<string>(SALES_PRICE_HINT_OPTIONS.map(({ key }) => key));

/** Returns a unique, allowlisted list, or null for malformed/unsupported input. */
export function normalizeSalesPriceHintFields(value: unknown): SalesPriceHintField[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !ALLOWED_FIELDS.has(item))) return null;
  return [...new Set(value)] as SalesPriceHintField[];
}
