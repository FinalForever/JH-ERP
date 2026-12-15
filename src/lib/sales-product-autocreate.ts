import { assertBarcodesAvailable } from './barcode-guard';
import { normalizeBarcode } from './barcode-normalize';
import { Prisma } from '@/generated/prisma/client';
import { toPinyinInitials } from './pinyin';
import { productIdentityKey } from './product-identity';
import { findProductIdsByExactName } from './search-cache';

/**
 * 销售单据（开单 `POST /api/sales` 与改单 `PUT /api/sales/[id]`）共用的「自动新建商品」口径。
 *
 * v2.1.88：改单过去自己写了一份「明细没有 productId 就直接 `tx.product.create`」的简版逻辑——
 * 不取 `jh-erp:product-identity-unique` 咨询锁、不查重名/多规格冲突、不看 `variantId`、同一张单里
 * 同一个新商品写两行就建两个商品档案。开单有这一整套保护，改单没有，于是同一个商品既能被改单
 * 建成重复档案，也能在并发里和商品建档/商品导入撞出两条相同身份的商品。现在两边调同一个函数，
 * 口径只写在这一处。
 *
 * 锁序（见 `row-locks.ts`）：本模块的咨询锁必须在事务的第一条语句、任何 `FOR UPDATE` 之前取——
 * 商品建档、商品导入、商品改档、销售开单都是「先咨询锁 → 再行锁」，反序就会 AB/BA 死锁。
 * 判断「要不要取锁」只看请求本身（`hasNewProductRows`），**不能**等到读完 `system_settings`
 * 才决定：设置是在主单据行锁之后才读的，那时再取锁就已经晚了。
 */

export const PRODUCT_IDENTITY_LOCK_NAME = 'jh-erp:product-identity-unique';

export interface AutoCreateOrderRow {
  productId?: string | null;
  variantId?: string | null;
  productName: string;
  spec?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
  unit?: string | null;
  unitPrice: number;
  /** 新商品只允许 1:1 单位换算（开单/改单同一口径） */
  unitRate?: number | null;
}

/** 自动建档或复用到的商品快照，供单位配置校验（`assertConfiguredOrderUnit`）与成本取值使用 */
export interface AutoCreatedProduct {
  productId: string;
  product: {
    id: string;
    primaryUnit: string;
    multiUnits: unknown;
    barcode?: string | null;
    purchasePrice?: unknown;
    retailPrice?: unknown;
    wholesalePrice?: unknown;
  };
  unitCost: number;
  /** true = 本次新建；false = 命中已有商品档案（同名同规格同型号/品牌）后复用 */
  created: boolean;
}

export interface AutoCreateResolution {
  /** 与输入同序的最终商品 ID（本来就有 productId 的行原样返回） */
  productIds: string[];
  /** 与输入同序：本行是新建/复用到的商品时给出快照，其余行（本来就带 productId）为 null */
  autoProducts: Array<AutoCreatedProduct | null>;
}

/** 明细里是否有需要自动建档（或复用已有档案）的行——只看请求，不看 settings */
export function hasNewProductRows(items: ReadonlyArray<{ productId?: string | null }>): boolean {
  return items.some((row) => !row.productId);
}

/** 商品身份全局咨询锁：事务级，随事务结束释放；必须在任何行锁之前调用 */
export async function acquireProductIdentityLock(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${PRODUCT_IDENTITY_LOCK_NAME})) IS NULL AS locked`;
}

/**
 * 把明细里没有 `productId` 的行解析成商品 ID：
 *
 *  1. `variantId` 守卫——新商品不能指定已有规格 ID（否则会把规格挂到刚建的单规格商品上）；
 *  2. 未开启「自动新增商品」直接报错；
 *  3. 同一张单内按 `productIdentityKey`（名称+规格+货号+品牌）去重，同一个新商品只建一个档案；
 *  4. 撞库：同名同规格的单规格商品直接复用；同名且命中多规格商品的某个规格时报错，要求先选规格；
 *     v2.1.89：命中已软删除（`is_active = false`）的档案不复用，直接报错要求先恢复——
 *     商品名索引里含已删除档案，静默复用会把新单据挂到一份列表里看不到的商品上；
 *  5. 其余才 `tx.product.create`。
 *
 * 必须在持有 `jh-erp:product-identity-unique` 的事务内调用（`acquireProductIdentityLock`），
 * 否则第 4 步的查重与第 5 步的建档之间会与并发的商品建档/导入互相穿插。
 */
export async function resolveSalesOrderProductIds(
  tx: Prisma.TransactionClient,
  options: { schema: string; items: ReadonlyArray<AutoCreateOrderRow>; autoCreate: boolean },
): Promise<AutoCreateResolution> {
  const { schema, items, autoCreate } = options;
  const resolvedByIdentity = new Map<string, AutoCreatedProduct>();
  const productIds: string[] = [];
  const autoProducts: Array<AutoCreatedProduct | null> = [];
  /**
   * v2.1.91：自动建档前先把本单内会被写入的条码归一化，并校验：
   *   · 同一张单里两行自动建档用同一个条码 → 直接报错（旧代码会建出两个同条码商品，扫码从此分不清）；
   *   · 条码已被其他在用商品/辅单位/规格占用 → 报错（在已持有的商品身份咨询锁内查，避免并发建档写重）。
   */
  const newBarcodes: string[] = [];
  const barcodeOwners = new Map<string, number>();
  for (let idx = 0; idx < items.length; idx++) {
    const row = items[idx];
    if (row.productId) continue;
    const code = row.barcode ? normalizeBarcode(row.barcode) : '';
    if (!code) continue;
    const previous = barcodeOwners.get(code);
    if (previous !== undefined) throw new Error(`第 ${idx + 1} 行条码与第 ${previous} 行重复，不能为两个新商品使用同一条码`);
    barcodeOwners.set(code, idx + 1);
    newBarcodes.push(code);
  }
  if (newBarcodes.length > 0) await assertBarcodesAvailable(tx, newBarcodes);

  for (let idx = 0; idx < items.length; idx++) {
    const row = items[idx];
    const line = idx + 1;
    if (row.productId) {
      productIds.push(row.productId);
      autoProducts.push(null);
      continue;
    }
    if (row.variantId) throw new Error(`第 ${line} 行新商品不能指定已有规格 ID`);
    if (!autoCreate) {
      throw new Error(`第 ${line} 行商品“${row.productName}”未在商品库中，且未开启“自动新增商品”`);
    }
    if (Number(row.unitRate ?? 1) !== 1) throw new Error(`第 ${line} 行新商品只能使用 1:1 单位换算`);

    const identityKey = productIdentityKey({ name: row.productName, spec: row.spec, skuCode: row.skuCode, brand: null });
    const alreadyResolved = resolvedByIdentity.get(identityKey);
    if (alreadyResolved) {
      productIds.push(alreadyResolved.productId);
      autoProducts.push(alreadyResolved);
      continue;
    }

    const sameNameProducts = await tx.product.findMany({
      where: { id: { in: await findProductIdsByExactName(schema, row.productName, tx) } },
      select: {
        id: true, name: true, spec: true, skuCode: true, brand: true, hasMultiSpec: true, isActive: true,
        costPrice: true, purchasePrice: true, primaryUnit: true, multiUnits: true, barcode: true,
        retailPrice: true, wholesalePrice: true,
        variants: { select: { id: true, specName: true, skuCode: true } },
      },
    });
    const singleMatch = sameNameProducts.find((product) => !product.hasMultiSpec
      && productIdentityKey({ name: product.name, spec: product.spec, skuCode: product.skuCode, brand: product.brand }) === identityKey);
    if (singleMatch) {
      // v2.1.89：商品名索引里也含已软删除（is_active = false）的档案，命中后不能静默复用，
      // 否则新单据会把明细挂到一份已删除的商品上（商品列表里看不到，库存/成本全挂在空档案上）。
      if (!singleMatch.isActive) throw new Error(`第 ${line} 行商品“${row.productName}”已停用或删除，请先在商品档案中恢复后再使用`);
      const entry: AutoCreatedProduct = {
        productId: singleMatch.id,
        product: singleMatch,
        unitCost: Number(singleMatch.costPrice || singleMatch.purchasePrice || 0),
        created: false,
      };
      resolvedByIdentity.set(identityKey, entry);
      productIds.push(entry.productId);
      autoProducts.push(entry);
      continue;
    }
    const variantMatchProduct = sameNameProducts.find((product) => product.hasMultiSpec && product.variants.some((variant) =>
      productIdentityKey({ name: product.name, spec: variant.specName, skuCode: variant.skuCode ?? product.skuCode, brand: product.brand }) === identityKey
    ));
    if (variantMatchProduct) {
      if (!variantMatchProduct.isActive) throw new Error(`第 ${line} 行商品“${row.productName}”已停用或删除，请先在商品档案中恢复后再使用`);
      throw new Error(`第 ${line} 行商品“${row.productName}”已存在于多规格商品档案，请先选择商品并指定具体规格/型号`);
    }

    const newProduct = await tx.product.create({
      data: {
        name: row.productName,
        pinyin: toPinyinInitials(row.productName),
        spec: row.spec || null,
        skuCode: row.skuCode || null,
        barcode: row.barcode ? normalizeBarcode(row.barcode) || null : null,
        primaryUnit: row.unit || '件',
        wholesalePrice: Number(row.unitPrice) || 0,
        retailPrice: Number(row.unitPrice) || 0,
        stockQty: 0,
      },
    });
    const entry: AutoCreatedProduct = {
      productId: newProduct.id,
      product: newProduct,
      unitCost: 0,
      created: true,
    };
    resolvedByIdentity.set(identityKey, entry);
    productIds.push(entry.productId);
    autoProducts.push(entry);
  }

  return { productIds, autoProducts };
}
