/**
 * v2.2.78（M4）：单据明细快照字段（商品名称/规格/货号/条码）防伪造。
 * 凡 productId 命中库内已有商品（或自动建档命中同名同规格复用的现有档案）的行，
 * 一律以数据库里的真实 product.name / product.skuCode / product.barcode 与 variant.specName/skuCode/barcode 覆盖，
 * 只有本次自动新建的商品才等价于客户端输入（落库值即输入值）。
 */
export interface ProductSnapshotSource {
  name: string;
  spec?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
}

export interface VariantSnapshotSource {
  specName?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
}

export interface OrderItemSnapshot {
  productName: string;
  spec: string | null;
  skuCode: string | null;
  barcode: string | null;
}

export function resolveItemSnapshot(
  product: ProductSnapshotSource,
  variant?: VariantSnapshotSource | null,
): OrderItemSnapshot {
  return {
    productName: product.name,
    spec: variant ? (variant.specName ?? '') : (product.spec ?? null),
    skuCode: variant?.skuCode ?? product.skuCode ?? null,
    barcode: variant?.barcode ?? product.barcode ?? null,
  };
}
