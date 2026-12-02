export interface CustomerSalesPriceRecord {
  lastSalePrice?: number | null;
  minSalePrice?: number | null;
  maxSalePrice?: number | null;
}

export interface SalesCustomerPriceHints {
  lastSalePrice: number | null;
  historyMinPrice: number | null;
  historyMaxPrice: number | null;
}

export function selectCustomerSalesPrice<T extends CustomerSalesPriceRecord>(
  product: {
    customerPrice?: T | null;
    variantCustomerPrices?: Record<string, T | null> | null;
  },
  variantId: string | null | undefined
): T | null {
  if (variantId) return product.variantCustomerPrices?.[variantId] ?? null;
  return product.customerPrice ?? null;
}

export function buildSalesCustomerPriceHints(
  price: CustomerSalesPriceRecord | null | undefined
): SalesCustomerPriceHints {
  return {
    lastSalePrice: price?.lastSalePrice ?? null,
    historyMinPrice: price?.minSalePrice ?? null,
    historyMaxPrice: price?.maxSalePrice ?? null,
  };
}

export function isCurrentSalesCustomerPriceRefreshTarget(
  currentCustomerId: string,
  requestedCustomerId: string,
  currentRow: { rowKey?: string; productId: string | null; variantId: string | null },
  requestedRow: { rowKey?: string; productId: string; variantId: string | null }
): boolean {
  return currentCustomerId === requestedCustomerId
    && (requestedRow.rowKey === undefined || currentRow.rowKey === requestedRow.rowKey)
    && currentRow.productId === requestedRow.productId
    && currentRow.variantId === requestedRow.variantId;
}

export interface AutoReceivedAmount {
  source: 'walkIn' | 'default';
  value: string;
}

export function shouldClearWalkInAutoReceivedAmount(
  currentValue: string,
  autoValue: AutoReceivedAmount | null
): boolean {
  return autoValue?.source === 'walkIn' && currentValue === autoValue.value;
}
