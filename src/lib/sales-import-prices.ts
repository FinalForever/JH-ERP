import { randomUUID } from 'crypto';
import { Prisma } from '@/generated/prisma/client';

export interface CustomerPriceImportWrite {
  customerId: string;
  productId: string;
  /** v1.37：多规格为 variantId，单规格为空串 */
  variantKey: string;
  /** v1.37：每基本单位价格 */
  lastSalePrice: number;
  lastDiscount: number;
  minSalePrice: number;
  maxSalePrice: number;
}

export const CUSTOMER_PRICE_IMPORT_SQL_CHUNK_SIZE = 500;

/** Aggregate repeated customer/product pairs before emitting one INSERT row per conflict key. */
export function recordCustomerPriceImportWrite(
  writes: Map<string, CustomerPriceImportWrite>,
  next: CustomerPriceImportWrite,
): void {
  const key = `${next.customerId}\u0000${next.productId}\u0000${next.variantKey}`;
  const previous = writes.get(key);
  if (previous) {
    previous.lastSalePrice = next.lastSalePrice;
    previous.lastDiscount = next.lastDiscount;
    previous.minSalePrice = Math.min(previous.minSalePrice, next.lastSalePrice);
    previous.maxSalePrice = Math.max(previous.maxSalePrice, next.lastSalePrice);
    return;
  }
  writes.set(key, { ...next });
}

/** Build bounded parameterized PostgreSQL upserts; NOW() is the ninth VALUES expression. */
export function buildCustomerPriceImportUpserts(writes: readonly CustomerPriceImportWrite[]): Prisma.Sql[] {
  const statements: Prisma.Sql[] = [];
  for (let start = 0; start < writes.length; start += CUSTOMER_PRICE_IMPORT_SQL_CHUNK_SIZE) {
    const batch = writes.slice(start, start + CUSTOMER_PRICE_IMPORT_SQL_CHUNK_SIZE);
    const values = batch.map((item) => Prisma.sql`(
      ${randomUUID()}, ${item.customerId}, ${item.productId}, ${item.variantKey}, ${item.lastSalePrice},
      ${item.lastDiscount}, ${item.minSalePrice}, ${item.maxSalePrice}, NOW()
    )`);
    statements.push(Prisma.sql`
      INSERT INTO customer_prices
        (id, customer_id, product_id, variant_key, last_sale_price, last_discount, min_sale_price, max_sale_price, updated_at)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (customer_id, product_id, variant_key) DO UPDATE SET
        last_sale_price = EXCLUDED.last_sale_price,
        last_discount = EXCLUDED.last_discount,
        min_sale_price = LEAST(COALESCE(customer_prices.min_sale_price, EXCLUDED.min_sale_price), EXCLUDED.min_sale_price),
        max_sale_price = GREATEST(COALESCE(customer_prices.max_sale_price, EXCLUDED.max_sale_price), EXCLUDED.max_sale_price),
        updated_at = NOW()
    `);
  }
  return statements;
}
