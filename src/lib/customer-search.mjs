/**
 * Build the customer-list filter for a decrypted search-index result.
 * Keep the bounded ID fast path, but when it is incomplete, restore the exact
 * encrypted-field substring conditions so Prisma's decryption filter can scan
 * the full eligible tenant set rather than silently dropping matching IDs.
 */
export const CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT = 25_000;

export function buildCustomerSearchWhere(matched, query, canSearchPhoneAndContact) {
  if (!matched.truncated) {
    return { id: { in: matched.ids } };
  }

  const fields = ['name', 'pinyin'];
  if (canSearchPhoneAndContact) fields.push('phone', 'contact');
  return {
    OR: fields.map((field) => ({
      [field]: { contains: query, mode: 'insensitive' },
    })),
  };
}

/** Add a unique final key so OFFSET pagination cannot repeat tied rows. */
export function appendCustomerIdTieBreaker(orderBy) {
  orderBy.push({ id: 'asc' });
}
