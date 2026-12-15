import type { Prisma } from '@/generated/prisma/client';

/**
 * 商品改档时对历史单据明细的级联同步 —— v2.1.90
 *
 * 修的是什么（`PATCH /api/products/[id]`）：
 *
 *   1. **采购明细规格被多规格行覆盖**：旧实现把 `spec` 塞进按 `{ productId }` 全量更新的
 *      `purchaseItemSync`，多规格采购明细行自己的规格名（例如「红色」）会被主档案规格覆盖。
 *      销售侧早已限定 `variantId: null`，两侧口径不一致。现在采购侧同样只同步无规格行。
 *   2. **盘点多规格名丢后缀**：盘点明细里多规格商品的名字是「商品名 - 规格名」
 *      （与 `POST /api/inventory` 建单一致），旧代码改名时把本商品**全部**盘点行改成新商品名，
 *      规格后缀被抹掉，盘点单上从此分不清是哪一支规格。现在只改无规格行，
 *      多规格行按各自关联规格重新拼 `${新商品名} - ${规格名}`。
 *
 * 抽成函数是为了让 PGlite 真库集成测试直接跑生产代码，而不是复制一份 updateMany。
 * 调用方负责：已在事务内、已锁住商品、已把新档案写库（`variantSpecNames` 取写库后的规格）。
 */

export interface ProductSnapshotSync {
  productId: string;
  /** 商品改名：`to` 会同步到销售/进货明细的 `productName` 与盘点明细 */
  rename?: { from: string; to: string };
  /** 主档案规格变化：只同步 `variantId = null` 的明细行，多规格子项保留专属规格名 */
  specChange?: { from: string | null; to: string | null };
  /** 条码变化：仅销售明细带条码快照 */
  barcodeChange?: { from: string | null; to: string | null };
  /** 货号变化：销售与进货明细都同步 */
  skuCodeChange?: { from: string | null; to: string | null };
  /** 改名后用来重拼盘点行名称的规格表（写库后的当前规格） */
  variantSpecNames: ReadonlyArray<{ id: string; specName: string }>;
}

export async function syncProductItemSnapshots(
  tx: Prisma.TransactionClient,
  change: ProductSnapshotSync,
): Promise<void> {
  const { productId } = change;
  const salesData: Prisma.SalesOrderItemUpdateManyMutationInput = {};
  const purchaseData: Prisma.PurchaseOrderItemUpdateManyMutationInput = {};

  if (change.rename) {
    salesData.productName = change.rename.to;
    purchaseData.productName = change.rename.to;
  }
  /**
   * v2.1.91：条码与货号是**主档案（无规格）**的属性，只回写 `variantId: null` 的明细行，
   * 与 `specChange` 同口径。旧代码把它们混进全量 `salesData` / `purchaseData`：
   * 改主档案条码/货号（或软删除主商品清空条码）时，会把**历史多规格明细**的条码/货号一起覆盖/清空，
   * 那些行本应保留各自规格当时的条码与货号。商品改名仍然覆盖全部明细行（名称属于主档案）。
   */
  const barcodeData: Prisma.SalesOrderItemUpdateManyMutationInput = change.barcodeChange ? { barcode: change.barcodeChange.to } : {};
  const skuCodeData: Prisma.SalesOrderItemUpdateManyMutationInput = change.skuCodeChange ? { skuCode: change.skuCodeChange.to } : {};

  if (Object.keys(salesData).length > 0) {
    await tx.salesOrderItem.updateMany({ where: { productId }, data: salesData });
  }
  if (Object.keys(purchaseData).length > 0) {
    await tx.purchaseOrderItem.updateMany({ where: { productId }, data: purchaseData });
  }
  if (Object.keys(barcodeData).length > 0) {
    await tx.salesOrderItem.updateMany({ where: { productId, variantId: null }, data: barcodeData });
  }
  if (Object.keys(skuCodeData).length > 0) {
    await tx.salesOrderItem.updateMany({ where: { productId, variantId: null }, data: skuCodeData });
    await tx.purchaseOrderItem.updateMany({ where: { productId, variantId: null }, data: skuCodeData });
  }

  if (change.rename) {
    // 盘点明细：无规格行只写新商品名；多规格行 = `${新商品名} - ${规格名}`（规格已不存在的旧行保留商品名）
    const renamed = change.rename.to;
    await tx.stocktakeItem.updateMany({
      where: { productId, variantId: null },
      data: { productName: renamed },
    });
    const stocktakeVariantRows = await tx.stocktakeItem.findMany({
      where: { productId, variantId: { not: null } },
      select: { variantId: true },
      distinct: ['variantId'],
    });
    const specNameByVariantId = new Map(change.variantSpecNames.map((variant) => [variant.id, variant.specName]));
    for (const row of stocktakeVariantRows) {
      if (!row.variantId) continue;
      const specName = specNameByVariantId.get(row.variantId);
      await tx.stocktakeItem.updateMany({
        where: { productId, variantId: row.variantId },
        data: { productName: specName ? `${renamed} - ${specName}` : renamed },
      });
    }
  }

  if (change.specChange) {
    const nextSpec = change.specChange.to;
    await tx.salesOrderItem.updateMany({
      where: { productId, variantId: null },
      data: { spec: nextSpec },
    });
    await tx.purchaseOrderItem.updateMany({
      where: { productId, variantId: null },
      data: { spec: nextSpec },
    });
  }
}
