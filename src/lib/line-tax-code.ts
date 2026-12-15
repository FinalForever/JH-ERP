/**
 * 单据明细行的税收分类编码（v2.1.78）
 *
 * 销售明细表（`sales_order_items`）没有 `taxCode` 列，编码只存在于商品主数据：
 * `ProductVariant.taxCode` 是明文、`Product.taxCode` 是 AES-256-GCM 密文，而明细与规格之间
 * 只有 `variantId` 字符串（没有 Prisma 关联）。税控开票的编码是按规格维护的（同一商品的不同规格
 * 可以属于不同税收分类），所以导出/展示时必须**优先取这一行规格的编码**，只有「无规格」或
 * 「规格没有填编码」时才回退到商品自身编码——只看商品级编码会让按规格维护编码的账套整列空白，
 * 只给规格编码不看商品又会丢掉单规格商品的编码。
 *
 * 传入的是已经随行读出的商品对象（`select` 需包含 `taxCode` 与 `variants: { id, taxCode }`），
 * 本函数不做任何 IO、不缓存，也不改变权限裁剪：调用方负责只把它放进已授权的导出/响应。
 */
export interface LineTaxCodeProduct {
  taxCode?: string | null;
  // `id` 允许为空：前端 `ProductVariantItem` 的 id 是可选字段（新建中的规格还没有 id）
  variants?: ReadonlyArray<{ id?: string | null; taxCode?: string | null }> | null;
}

export interface LineTaxCodeSource {
  /** 明细行引用的规格 ID（单规格商品为 null） */
  variantId?: string | null;
  product?: LineTaxCodeProduct | null;
}

/** 明细行的税收编码：规格编码优先，无规格或规格未填时回退商品编码；都没有返回空串 */
export function resolveLineTaxCode(source: LineTaxCodeSource): string {
  const product = source.product;
  if (!product) return '';
  const variant = source.variantId
    ? product.variants?.find((candidate) => candidate.id === source.variantId)
    : undefined;
  return variant?.taxCode || product.taxCode || '';
}
