import { limitIds, searchProductsByFilters } from '@/lib/search-cache';

/**
 * 单据列表按「商品主数据字段」筛选（税收编码、条码）—— v2.1.78
 *
 * 真实 schema 决定了这类条件只能挂在商品主数据上：
 *  - `SalesOrderItem` 有 skuCode / barcode 列（密文），但**没有** taxCode 列；
 *  - `PurchaseOrderItem` 既没有 barcode 也没有 taxCode 列，明细只记 `productId` / `variantId`；
 *  - 税收编码在 `Product.taxCode`（AES-256-GCM 密文，SQL 无法 LIKE）与 `ProductVariant.taxCode`（明文）；
 *  - 条码在 `Product.barcode`（明文、唯一索引）与 `ProductVariant.barcode`（密文），
 *    而销售/采购明细与规格表之间没有 Prisma 关联，只有 `variantId` 字符串。
 *
 * 因此「按税收编码 / 条码筛选单据」= 先用已解密的商品索引把关键字解析成**商品 ID 集合**
 * （商品自身字段或它任一规格的同名字段命中即算），再按明细行的 `productId` 过滤——
 * 与「商品名称」筛选完全同一条路径（`searchProducts` → `itemProductIds` → `items: { some: { productId } }`）。
 *
 * 这样做的两个刻意结果：
 *  1. 条件在进入 SQL / 密文索引之前就已经是明文商品 ID。进程内密文检索索引
 *     （`order-search-cache.ts`）与它不可用时的逐行解密降级路径（`sales-encrypted-where.ts` /
 *     `purchase-search.mjs`）拿到的是同一个集合，因此新旧路径不可能分叉——不需要也不应该在索引里
 *     再加一个密文条件项；
 *  2. 语义是「商品级」的：某商品的税收编码 / 条码（含其规格的）命中时，该商品的所有明细行都算命中，
 *     即使这一行用的是同商品下的另一个规格。单据明细不保存这些快照，无法做得更细。
 */

/**
 * 筛选关键字长度上限：与密文检索层单条件上限（`MAX_FILTER_TERM_LENGTH = 200`）一致，
 * 超长直接 400，避免超长输入放大内存索引的匹配成本。
 */
export const MAX_ITEM_MASTER_FILTER_TERM_LENGTH = 200;

/** 归一化：去首尾空白；非字符串按空条件处理（空串 = 该条件不生效） */
export function normalizeItemMasterFilterTerm(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 是否超过长度上限（由路由返回 400「查询条件过长」） */
export function isItemMasterFilterTermTooLong(term: string): boolean {
  return term.length > MAX_ITEM_MASTER_FILTER_TERM_LENGTH;
}

/**
 * 两个「命中商品 ID」集合取交集（商品名称 / 税收编码 / 条码都是同一行明细的条件）。
 *  - `base === null`：还没有其它商品条件，直接采用 `other`（保持 `other` 的顺序）；
 *  - 保持 `base` 的顺序并按 `other` 去重，避免生成重复的 IN 参数。
 */
export function intersectProductIdSets(
  base: readonly string[] | null,
  other: readonly string[],
): string[] {
  if (base === null) return [...new Set(other)];
  const allowed = new Set(other);
  return [...new Set(base)].filter((id) => allowed.has(id));
}

/**
 * 税收编码 → 商品 ID（含规格编码命中）。
 *
 * 走已解密商品索引（`filterProductSearchRows` 的 taxCode 字段：`Product.taxCode` +
 * 全部规格的 `ProductVariant.taxCode`，大小写不敏感的子串匹配），不查数据库、不解密整表。
 * 命中商品超过 5000 个时按最近更新截断并置 `truncated`（与商品名称筛选同一口径，由调用方
 * 置响应里的 `searchTruncated`），绝不静默丢条件。
 */
export async function resolveTaxCodeProductIds(
  schema: string,
  taxCode: string,
): Promise<{ ids: string[]; truncated: boolean }> {
  const term = normalizeItemMasterFilterTerm(taxCode);
  if (!term) return { ids: [], truncated: false };
  return limitIds(await searchProductsByFilters(schema, '', { taxCode: term }));
}

/**
 * 条码 → 商品 ID（含规格条码命中）。
 *
 * 采购明细表没有条码列，所以 `GET /api/purchases?barcode=` 必须先在商品主数据里解析
 * （`Product.barcode` 明文 + `ProductVariant.barcode` 密文，同样在已解密商品索引里）。
 * 零命中返回空集合：调用方必须据此得到**零张单据**，不得退化成「不带该条件」。
 */
export async function resolveBarcodeProductIds(
  schema: string,
  barcode: string,
): Promise<{ ids: string[]; truncated: boolean }> {
  const term = normalizeItemMasterFilterTerm(barcode);
  if (!term) return { ids: [], truncated: false };
  return limitIds(await searchProductsByFilters(schema, '', { barcode: term }));
}
