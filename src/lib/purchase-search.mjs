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
 * 商品命中有两种写法：
 * - `orderIds`（非 null）：路由用 (product_id, order_id) 索引把命中单据解析一次后传入，三个查询共用主键 IN，
 *   明细表只扫一次（首选）。空数组表示确定没有命中的单据，直接不命中。
 * - `orderIds` 为 null、`productIds` 非空：回退写法，命中单据过多时代替 orderIds，
 *   用 `items.some` 子查询保证总数精确。
 *
 * 备注同为密文，且属于敏感信息，因此不进入综合关键字；见 buildPurchaseRemarkWhere。
 *
 * @param {unknown} query
 * @param {{ supplierIds?: string[]; productIds?: string[]; orderIds?: string[] | null }} [options]
 */
export function buildPurchaseSearchWhere(query, { supplierIds = [], productIds = [], orderIds = null } = {}) {
  const term = String(query ?? '').trim();
  if (!term) return {};
  const productBranch = orderIds !== null
    ? { id: { in: orderIds } }
    : productIds.length
      ? { items: { some: { productId: { in: productIds } } } }
      : null;
  const OR = [
    { orderNo: containsInsensitive(term) },
    ...(supplierIds.length ? [{ supplierId: { in: supplierIds } }] : []),
    ...(productBranch ? [productBranch] : []),
  ];
  return { OR };
}

/**
 * 采购单明细条件（规格 / 货号 / 行备注 / 商品 ID）的旧路径回填。
 * 只有「已解密索引不可用」时才用得到：这些列都是密文，SQL 无法直接 LIKE，
 * 交给 Prisma 扩展逐行解密过滤（`items: { some: ... }` 保持「同一行明细」语义）。
 *
 * 商品 ID 用 `!== null` 判断：空数组是有意义的（商品名称没匹配到任何商品 → 零行）。
 * 采购明细表没有条码列，所以不接受 barcode（否则只会得到永远零命中的假结果）。
 *
 * @param {{ spec?: unknown; skuCode?: unknown; itemRemark?: unknown; productIds?: string[] | null; canViewRemark?: boolean }} input
 */
export function buildPurchaseItemWhere({ spec = '', skuCode = '', itemRemark = '', productIds = null, canViewRemark = false } = {}) {
  const item = {};
  if (productIds !== null && productIds !== undefined) item.productId = { in: [...productIds] };
  const specTerm = String(spec ?? '').trim();
  const skuTerm = String(skuCode ?? '').trim();
  const remarkTerm = String(itemRemark ?? '').trim();
  if (specTerm) item.spec = containsInsensitive(specTerm);
  if (skuTerm) item.skuCode = containsInsensitive(skuTerm);
  if (remarkTerm && canViewRemark) item.remark = containsInsensitive(remarkTerm);
  return item;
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
