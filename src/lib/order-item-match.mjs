/**
 * 「按商品反查单据」的命中单据 ID 解析。
 *
 * 综合关键字（q）与高级查询里的商品名称筛选，在 Prisma 里都写成
 * `items: { some: { productId: { in: [...] } } }`。Prisma 不会在多个查询之间复用这个相关子查询，
 * 所以列表接口的 count、aggregate、findMany 会各自对明细表执行一次 `EXISTS`：
 * 10 万单据 + 10 万行明细时等于三次全表级索引探查（真机实测 ~309ms）。
 *
 * 这里先用 (product_id, order_id) 复合索引把本次请求命中的单据 ID 解析一次（GROUP BY order_id LIMIT），
 * 再让三个查询共用同一个 `id: { in: [...] }` 主键条件，把明细表扫描从 3 次降到 1 次。
 *
 * 结果超过上限时不做截断使用（truncated=true，调用方回退到子查询写法），
 * 以免为了性能把用户看到的「总单数」静默截断成 5000。
 */
export const ORDER_MATCH_MAX_IDS = 5000;

/**
 * @param {{ groupBy: (args: any) => Promise<Array<{ orderId: string }>> }} items 明细表委托
 *   （prisma.purchaseOrderItem 或 prisma.salesOrderItem）
 * @param {string[]} productIds 已解密的商品 ID 集合
 * @param {{ max?: number }} [options]
 * @returns {Promise<{ ids: string[]; truncated: boolean }>}
 */
export async function resolveOrderIdsByProducts(items, productIds, { max = ORDER_MATCH_MAX_IDS } = {}) {
  const unique = Array.isArray(productIds)
    ? [...new Set(productIds.filter((id) => typeof id === 'string' && id.length > 0))]
    : [];
  if (unique.length === 0) return { ids: [], truncated: false };
  // 商品 ID 本身已经到上限：结果集必然过大，直接让调用方走子查询（保持总数精确）。
  if (unique.length > max) return { ids: [], truncated: true };
  const rows = await items.groupBy({
    by: ['orderId'],
    where: { productId: { in: unique } },
    orderBy: { orderId: 'asc' },
    take: max + 1,
  });
  const orderIds = rows.map((row) => row.orderId);
  if (orderIds.length <= max) return { ids: orderIds, truncated: false };
  return { ids: [], truncated: true };
}
