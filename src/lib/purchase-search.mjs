function containsInsensitive(query) {
  return { contains: query, mode: 'insensitive' };
}

/**
 * 采购单综合关键字（q）的 SQL 条件：单号（明文）+ 供应商 + 商品。
 *
 * 供应商名称、采购明细商品名称都是 AES-256-GCM 密文列：`contains` 既匹配不到明文，
 * 又会让查询退化成“读出全部采购单 + 逐行解密”。调用方先用已解密的内存索引
 * （searchSuppliers / searchProducts）把关键字解析成供应商 ID、商品 ID，
 * 这里只对明文外键列做 IN 过滤。
 *
 * 备注同为密文，且属于敏感信息，因此不进入综合关键字；见 buildPurchaseRemarkWhere。
 *
 * @param {unknown} query
 * @param {{ supplierIds?: string[]; productIds?: string[] }} [options]
 */
export function buildPurchaseSearchWhere(query, { supplierIds = [], productIds = [] } = {}) {
  const term = String(query ?? '').trim();
  if (!term) return {};
  const OR = [
    { orderNo: containsInsensitive(term) },
    ...(supplierIds.length ? [{ supplierId: { in: supplierIds } }] : []),
    ...(productIds.length ? [{ items: { some: { productId: { in: productIds } } } }] : []),
  ];
  return { OR };
}

/**
 * 备注高级筛选：仅对具备敏感备注查看权限的账号生效（与销售单一致）。
 * 备注是密文列，此条件由密文检索层解密后精确匹配，只在用户显式使用该筛选时执行。
 *
 * @param {unknown} remark
 * @param {boolean} canViewRemark
 */
export function buildPurchaseRemarkWhere(remark, canViewRemark) {
  const term = String(remark ?? '').trim();
  if (!term || !canViewRemark) return {};
  return { remark: containsInsensitive(term) };
}
