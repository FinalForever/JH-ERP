import type { Prisma } from '@/generated/prisma/client';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { divideRound4 } from '@/lib/money';

/**
 * v1.37：客户历史成交价按「商品 + 规格」分别记录，价格统一折算为「每基本单位」。
 * - variantKey：多规格明细为 variantId，单规格商品为空串；
 * - lastSalePrice/min/max：成交单价 ÷ 单位换算率（例如 1 箱=12 个、箱价 120 → 记 10/个），开单换单位时再乘回去。
 */
export function customerPriceVariantKey(variantId: string | null | undefined): string {
  return variantId ? String(variantId) : '';
}

export function toBaseUnitPrice(unitPrice: number, unitRate: number | null | undefined): number {
  const rate = Number(unitRate) > 0 ? Number(unitRate) : 1;
  // v2.2.78：统一改用 money.ts 的 BigInt 十进制定点除法（half-up 到 4 位小数），
  // 消除 `Math.round((unitPrice / rate) * 10000) / 10000` 在半分边界的浮点误差。
  const basePrice = divideRound4(Number(unitPrice), rate);
  // v2.1.98：成交单价 ÷ 换算率后写入 CustomerPrice（每基本单位价格，Decimal(14,4)）——
  // 换算率可以是 0.0001，单价合规、折算后仍可能溢出。在写入前拦下并给出中文原因。
  if (exceedsDecimalLimit(basePrice, MAX_DECIMAL_12_2)) {
    throw new Error(`按单位换算率折算后的基准成交价（${basePrice}）超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小成交单价或换算率`);
  }
  return basePrice;
}

export interface CustomerSalePriceInput {
  customerId: string;
  productId: string;
  variantId?: string | null;
  unitPrice: number;
  unitRate?: number | null;
  discountPercent: number;
}

/** 正式销售单（新开单与改单）写入客户历史成交价；必须在调用方事务内执行 */
export async function recordCustomerSalePrice(tx: Prisma.TransactionClient, input: CustomerSalePriceInput): Promise<void> {
  const variantKey = customerPriceVariantKey(input.variantId);
  const base = toBaseUnitPrice(input.unitPrice, input.unitRate);
  const key = { customerId_productId_variantKey: { customerId: input.customerId, productId: input.productId, variantKey } };
  const prev = await tx.customerPrice.findUnique({ where: key });
  const minP = prev?.minSalePrice != null ? Math.min(Number(prev.minSalePrice), base) : base;
  const maxP = prev?.maxSalePrice != null ? Math.max(Number(prev.maxSalePrice), base) : base;
  await tx.customerPrice.upsert({
    where: key,
    update: { lastSalePrice: base, lastDiscount: input.discountPercent, minSalePrice: minP, maxSalePrice: maxP },
    create: {
      customerId: input.customerId,
      productId: input.productId,
      variantKey,
      lastSalePrice: base,
      lastDiscount: input.discountPercent,
      minSalePrice: minP,
      maxSalePrice: maxP,
    },
  });
}

export interface CustomerSalePriceTarget {
  productId: string;
  variantId?: string | null;
}

interface CustomerSaleHistoryRow {
  product_id: string;
  variant_id: string | null;
  unit_price: number;
  unit_rate: number;
  discount_percent: number;
}

/** Rebuild the affected customer's sale-price summaries from non-voided sale lines. */
export async function recomputeCustomerSalePrices(
  tx: Prisma.TransactionClient,
  customerId: string,
  affectedItems: readonly CustomerSalePriceTarget[]
): Promise<void> {
  const targets = Array.from(
    new Map(
      affectedItems.map((item) => {
        const target = { productId: item.productId, variantId: item.variantId || null };
        return [`${target.productId}\u0000${customerPriceVariantKey(target.variantId)}`, target] as const;
      })
    ).values()
  );
  if (targets.length === 0) return;

  const productIds = targets.map((target) => target.productId);
  const variantKeys = targets.map((target) => customerPriceVariantKey(target.variantId));
  const sales = await tx.$queryRaw<CustomerSaleHistoryRow[]>`
    SELECT i.product_id,
           i.variant_id,
           i.unit_price::float8 AS unit_price,
           i.unit_rate::float8 AS unit_rate,
           i.discount_percent::float8 AS discount_percent
    FROM sales_order_items i
    JOIN sales_orders o ON o.id = i.order_id
    WHERE o.customer_id = ${customerId}
      AND o.status = 'COMPLETED'
      AND o.order_type = 'SALE'
      AND EXISTS (
        SELECT 1
        FROM UNNEST(${productIds}::text[], ${variantKeys}::text[]) AS target(product_id, variant_key)
        WHERE target.product_id = i.product_id
          AND target.variant_key = COALESCE(i.variant_id, '')
      )
    ORDER BY o.created_at DESC, o.id DESC, i.line_no DESC, i.id DESC
  `;

  const historyByTarget = new Map<string, CustomerSaleHistoryRow[]>();
  for (const sale of sales) {
    const targetKey = `${sale.product_id}\u0000${customerPriceVariantKey(sale.variant_id)}`;
    const history = historyByTarget.get(targetKey) || [];
    history.push(sale);
    historyByTarget.set(targetKey, history);
  }

  for (const target of targets) {
    const variantKey = customerPriceVariantKey(target.variantId);
    const where = { customerId_productId_variantKey: { customerId, productId: target.productId, variantKey } };
    const previous = await tx.customerPrice.findUnique({ where, select: { id: true, customPrice: true } });
    const history = historyByTarget.get(`${target.productId}\u0000${variantKey}`) || [];

    if (history.length === 0) {
      if (previous?.customPrice != null) {
        await tx.customerPrice.update({
          where,
          data: { lastSalePrice: null, lastDiscount: 100, minSalePrice: null, maxSalePrice: null },
        });
      } else if (previous) {
        await tx.customerPrice.delete({ where });
      }
      continue;
    }

    const basePrices = history.map((sale) => toBaseUnitPrice(sale.unit_price, sale.unit_rate));
    const latest = history[0];
    const lastSalePrice = toBaseUnitPrice(latest.unit_price, latest.unit_rate);
    const minSalePrice = Math.min(...basePrices);
    const maxSalePrice = Math.max(...basePrices);
    await tx.customerPrice.upsert({
      where,
      update: { lastSalePrice, lastDiscount: latest.discount_percent, minSalePrice, maxSalePrice },
      create: {
        customerId,
        productId: target.productId,
        variantKey,
        lastSalePrice,
        lastDiscount: latest.discount_percent,
        minSalePrice,
        maxSalePrice,
      },
    });
  }
}
