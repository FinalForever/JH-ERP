import { Prisma } from '@/generated/prisma/client';
import { decryptField, isDecryptionErrorValue } from './crypto-field';
import { normalizeBarcode } from './barcode-normalize';

/**
 * v1.38：商品条码（主条码、多单位条码、规格条码、规格的多单位条码）跨商品唯一性校验。
 * 必须在持有商品身份咨询锁（jh-erp:product-identity-unique）的事务内调用，避免两个并发建档写入同一条码。
 * - 主条码 products.barcode 与 JSON 中的单位条码是明文，SQL 比对时先清除旧数据首尾空白；
 * - 规格条码 product_variants.barcode 是密文，只读取非空的规格条码列（不再把全部商品连同规格读进内存）。
 */
export class BarcodeTakenError extends Error {
  constructor(public readonly code: string, public readonly ownerName: string) {
    super(`条形码 ${code} 已被商品“${ownerName}”占用`);
  }
}

export class BarcodeDataIntegrityError extends Error {
  constructor() {
    super('已有商品条码数据无法安全解密，无法确认条码唯一性；本次保存已拒绝。');
  }
}

export function assertBarcodeValuesReadable(values: readonly unknown[]): void {
  if (values.some(isDecryptionErrorValue)) throw new BarcodeDataIntegrityError();
}

export async function assertBarcodesAvailable(
  tx: Prisma.TransactionClient,
  candidates: readonly string[],
  excludeProductId?: string | null,
): Promise<void> {
  const codes = [...new Set(candidates.map(normalizeBarcode).filter((code): code is string => Boolean(code)))];
  if (codes.length === 0) return;
  const exclude = excludeProductId || '';

  const plainHits = await tx.$queryRaw<Array<{ id: string; code: string }>>`
    -- v2.1.91：条码唯一性只算「在用商品」。软删除（is_active = false）时主条码会被清空、允许复用，
    -- 但辅单位/规格条码仍留在档案里；旧 SQL 不筛 is_active，回收站里的旧条码会把新商品永久挡住
    -- （新品建档、导入、恢复商品都被误判「已被商品 X 占用」，而那份档案在列表里根本看不到）。
    SELECT p.id, p.barcode AS code FROM products p
    WHERE REGEXP_REPLACE(p.barcode, '^[[:space:]]+|[[:space:]]+$', '', 'g') = ANY(${codes}::text[]) AND p.is_active = true AND p.id <> ${exclude}
    UNION ALL
    SELECT p.id, e->>'barcode' AS code FROM products p,
      jsonb_array_elements(CASE WHEN jsonb_typeof(p.multi_units) = 'array' THEN p.multi_units ELSE '[]'::jsonb END) e
    WHERE REGEXP_REPLACE(e->>'barcode', '^[[:space:]]+|[[:space:]]+$', '', 'g') = ANY(${codes}::text[]) AND p.is_active = true AND p.id <> ${exclude}
    UNION ALL
    SELECT v.product_id AS id, e->>'barcode' AS code FROM product_variants v
      JOIN products p ON p.id = v.product_id AND p.is_active = true,
      jsonb_array_elements(CASE WHEN jsonb_typeof(v.sub_prices) = 'array' THEN v.sub_prices ELSE '[]'::jsonb END) e
    WHERE REGEXP_REPLACE(e->>'barcode', '^[[:space:]]+|[[:space:]]+$', '', 'g') = ANY(${codes}::text[]) AND v.product_id <> ${exclude}
    LIMIT 1
  `;
  let hit: { id: string; code: string } | undefined = plainHits[0];

  if (!hit) {
    const wanted = new Set(codes);
    // 注意：不能对密文字段写 Prisma where（拦截器会改用连接池另取连接做全表解密，持锁事务内会耗尽连接池），这里用原生 SQL 只取非空列再解密
    const variants = await tx.$queryRaw<Array<{ product_id: string; barcode: string }>>`
      SELECT v.product_id, v.barcode FROM product_variants v
        JOIN products p ON p.id = v.product_id AND p.is_active = true
      WHERE v.barcode IS NOT NULL AND v.barcode <> '' AND v.product_id <> ${exclude}
    `;
    let v: { productId: string; barcode: string } | undefined;
    for (const row of variants) {
      try {
        const plain = normalizeBarcode(decryptField(row.barcode));
        if (plain && wanted.has(plain)) {
          v = { productId: row.product_id, barcode: plain };
          break;
        }
      } catch {
        // 若无法解密，就无法证明候选条码未被占用；必须拒绝写入，而非跳过该记录。
        throw new BarcodeDataIntegrityError();
      }
    }
    if (v) hit = { id: v.productId, code: v.barcode!.trim() };
  }

  if (hit) {
    const owner = await tx.product.findUnique({ where: { id: hit.id }, select: { name: true } });
    throw new BarcodeTakenError(hit.code, owner?.name || '其他商品');
  }
}
