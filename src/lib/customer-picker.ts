export const CUSTOMER_PICKER_RESULT_LIMIT = 50;

export interface CustomerPickerSearchable {
  name: string;
  pinyin?: string | null;
}

export function searchCustomerPicker<T extends CustomerPickerSearchable>(
  customers: readonly T[],
  query: string,
  limit = CUSTOMER_PICKER_RESULT_LIMIT
): { matches: T[]; visible: T[]; truncated: boolean } {
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle
    ? customers.filter((customer) =>
        customer.name.toLocaleLowerCase().includes(needle) ||
        (customer.pinyin || '').toLocaleLowerCase().includes(needle)
      )
    : [...customers];
  const safeLimit = Math.max(1, Math.floor(limit));
  return {
    matches,
    visible: matches.slice(0, safeLimit),
    truncated: matches.length > safeLimit,
  };
}
