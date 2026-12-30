/**
 * Only settings intentionally consumed by the ERP UI may leave the server.
 * Notification credentials, delivery targets, event policy, device limits,
 * database identifiers, and future model fields stay server-side by default.
 */
import { DEFAULT_SALES_PRICE_HINT_FIELDS, normalizeSalesPriceHintFields } from './sales-price-hint';

export const SYSTEM_SETTINGS_PUBLIC_SELECT = {
  orgAccount: true,
  orgEmail: true,
  shopName: true,
  shopAddress: true,
  shopPhone: true,
  shopLogoUrl: true,
  shopStampUrl: true,
  defaultUnit: true,
  barcodePrefix: true,
  enableMultiUnit: true,
  enableMultiSpec: true,
  defaultLowStockAlert: true,
  productFieldConfig: true,
  defaultCustomerName: true,
  defaultWholesaleCustomerName: true,
  showUnpaidSalesOrders: true,
  enableCreditLimitWarn: true,
  defaultPaymentTerms: true,
  priceRefMode: true,
  autoFillCustomerPrice: true,
  allowNegativeStock: true,
  enableLineDiscount: true,
  warnBelowPurchasePrice: true,
  mergeSameProductOnScan: true,
  defaultFullPayment: true,
  showProfitOnSalesOrder: true,
  salesPriceHintFields: true,
  enableMultiSpecBatch: true,
  roundingRule: true,
  autoCreateProduct: true,
  priceIncludesTax: true,
  showPurchasePriceInQuickPrice: true,
  priceDecimals: true,
  qtyDecimals: true,
} as const;

export function serializeSystemSettingsForClient(settings: object): Record<string, unknown> {
  const source = settings as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of Object.keys(SYSTEM_SETTINGS_PUBLIC_SELECT)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    safe[key] = key === 'salesPriceHintFields'
      ? normalizeSalesPriceHintFields(source[key]) ?? [...DEFAULT_SALES_PRICE_HINT_FIELDS]
      : source[key];
  }
  return safe;
}
