function containsInsensitive(query) {
  return { contains: query, mode: 'insensitive' };
}

/**
 * Preserve the purchase-list search semantics while keeping the sensitive remark
 * branch out of queries from users who do not have that permission.
 */
export function buildPurchaseSearchWhere(query, canViewRemark) {
  const term = String(query ?? '').trim();
  const OR = [
    { orderNo: containsInsensitive(term) },
    { supplierName: containsInsensitive(term) },
    ...(canViewRemark ? [{ remark: containsInsensitive(term) }] : []),
    { items: { some: { productName: containsInsensitive(term) } } },
  ];
  return { OR };
}
