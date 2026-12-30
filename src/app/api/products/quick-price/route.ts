import { Prisma } from '@/generated/prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { hasPermission, requireAnyPermission, requirePermission } from '@/lib/permissions';
import { sortProductsByRelevance } from '@/lib/product-relevance';
import { searchProducts } from '@/lib/search-cache';
import { decimalTextToNumber } from '@/lib/money';

/**
 * 顶部“快速查价”弹窗及开单行自动查价接口：
 * 支持按名称、拼音首字母、条码、货号和规格检索，并返回指定客户的上次成交价、历史最高/最低价。
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const sp = req.nextUrl.searchParams;
  // v1.50：采购开单也用这个轻量联想接口（for=purchase）；按进货权限放行，不返回客户历史价与全局历史价
  // v2.2.13：销售开单/改单的选品联想（mode=suggest）允许仅具备开单/改单权限的员工使用，
  // 无 sales.quickPrice.view 时不返回客户历史成交价与全局历史价（与 for=purchase 同一脱敏口径）。
  const purchaseScope = sp.get('for') === 'purchase';
  const rawMode = sp.get('mode');
  const canViewQuickPrice = !purchaseScope && hasPermission(auth.user, 'sales.quickPrice.view');
  const permissionError0 = purchaseScope
    ? requireAnyPermission(auth.user, ['purchases.create', 'purchases.edit'])
    : canViewQuickPrice
      ? null
      : rawMode === 'suggest'
        ? requireAnyPermission(auth.user, ['sales.create', 'sales.edit', 'sales.return.create', 'sales.quote.create'])
        : requirePermission(auth.user, 'sales.quickPrice.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const q = (sp.get('q') || '').trim();
  const customerId = (purchaseScope || !canViewQuickPrice) ? '' : (sp.get('customerId') || '').trim();
  const productIds = (purchaseScope || !canViewQuickPrice)
    ? []
    : [...new Set((sp.get('productIds') || '').split(',').map((id) => id.trim()).filter(Boolean))].slice(0, 30);
  // 先判有限数再钳位——`parseInt('abc')` 是 NaN，`Math.max(5, NaN)` 仍是 NaN，
  // 旧写法会把 NaN 直接交给 Prisma 的 `take`（500）。未传/空白/非数字一律回退默认 15
  // （注意 Number('') 是 0 而非 NaN，未传时不能让它钳到下限 5）。
  const rawLimit = sp.get('limit')?.trim();
  const parsedLimit = rawLimit ? Number(rawLimit) : NaN;
  const limit = Number.isFinite(parsedLimit) ? Math.min(30, Math.max(5, Math.trunc(parsedLimit))) : 15;
  const suggestionMode = purchaseScope || sp.get('mode') === 'suggest';
  // 开单联想不聚合全局历史价，也不返回历史价弹窗才用到的库存警戒值；弹窗仍使用默认完整模式。
  const select = {
    id: true, name: true, spec: true, specLabel: true, skuCode: true, barcode: true, brand: true, category: true,
    supplierName: true, weight: true, origin: true, taxCode: true, customAttrs: true, primaryUnit: true, multiUnits: true, defaultSalesUnit: true, defaultPurchaseUnit: true,
    hasMultiSpec: true, purchasePrice: true, wholesalePrice: true, retailPrice: true, customPrice: true, stockQty: true,
    ...(!suggestionMode ? { minStock: true } : {}),
    variants: {
      select: { id: true, specName: true, skuCode: true, barcode: true, taxCode: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, subPrices: true, stockQty: true, isDisabled: true, sortOrder: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    },
    // 未指定客户时用不可能匹配的 ID，保持返回结构一致
    customerPrices: { where: { customerId: customerId || '__no_customer__' } },
  } satisfies Prisma.ProductSelect;

  async function loadFullProducts(ids: string[]) {
    if (ids.length === 0) return [];
    return prisma.product.findMany({
      where: { id: { in: ids } },
      select,
    });
  }

  const products = productIds.length > 0
    ? await prisma.product.findMany({ where: { id: { in: productIds } }, select })
    : q
    ? await (async () => {
        // v1.36：在进程内已解密检索索引上过滤 + 相关度排序（避免每次按键全表读取并解密）
        const candidates = await searchProducts(auth.user.tenantSchema, q, { activeOnly: true });
        const ids = sortProductsByRelevance(candidates, q).slice(0, limit).map((product) => product.id);
        const fullProducts = await loadFullProducts(ids);
        const byId = new Map(fullProducts.map((product) => [product.id, product]));
        return ids.map((id) => byId.get(id)).filter((product) => product !== undefined);
      })()
    : await prisma.product.findMany({
        where: { isActive: true },
        select,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: limit,
      });

  const loadedProductIds = products.map((p) => p.id);
  // v1.37：全体客户历史最低/最高价同样折算为每基本单位，避免箱价与个价混在一起比较
  // v2.2.78：SQL 端保留 numeric 精确结果并按文本返回，再由 decimalTextToNumber 用 BigInt 十进制 half-up
  // 舍入到 4 位小数，避免 `Math.round(x * 10000) / 10000` 的半分边界浮点误差。
  const historyStats =
    !suggestionMode && loadedProductIds.length > 0
      ? await prisma.$queryRaw<Array<{ product_id: string; min_price: string | null; max_price: string | null }>>`
          SELECT i.product_id,
                 MIN(i.unit_price / NULLIF(i.unit_rate, 0))::text AS min_price,
                 MAX(i.unit_price / NULLIF(i.unit_rate, 0))::text AS max_price
          FROM sales_order_items i
          JOIN sales_orders o ON o.id = i.order_id
          WHERE i.product_id = ANY(${loadedProductIds}::text[])
            AND o.status = 'COMPLETED' AND o.order_type = 'SALE'
          GROUP BY i.product_id
        `
      : [];

  const statMap = new Map(historyStats.map((s) => [s.product_id, s]));
  // v2.2.78：设置项「快速查价显示进货价（仅老板）」——关闭后即使老板本人在快速查价也不再下发进货价；
  // 进货单/开单联想的 for=purchase / mode=suggest 不属于快速查价弹窗，保持原有权限口径不受影响。
  const quickPriceSetting = await prisma.systemSetting.findUnique({
    where: { id: 1 },
    select: { showPurchasePriceInQuickPrice: true },
  });
  const hidePurchasePriceInQuickPrice = quickPriceSetting?.showPurchasePriceInQuickPrice === false;
  const maskPurchasePrice = hidePurchasePriceInQuickPrice && !purchaseScope && !suggestionMode;
  const pickPrice = (cp: { customPrice: unknown; lastSalePrice: unknown; lastDiscount: unknown; minSalePrice: unknown; maxSalePrice: unknown } | undefined) =>
    cp
      ? {
          customPrice: cp.customPrice,
          lastSalePrice: cp.lastSalePrice,
          lastDiscount: cp.lastDiscount,
          minSalePrice: cp.minSalePrice,
          maxSalePrice: cp.maxSalePrice,
        }
      : null;
  const items = products.map((p) => {
    // v1.37：历史价按规格分别记录，且为「每基本单位」价格；单规格商品取 variantKey=''，多规格按 variantId 返回映射
    const prices = Array.isArray(p.customerPrices) ? p.customerPrices : [];
    const cp = prices.find((row) => (row as { variantKey?: string }).variantKey === '');
    const variantCustomerPrices: Record<string, ReturnType<typeof pickPrice>> = {};
    for (const row of prices) {
      const key = (row as { variantKey?: string }).variantKey;
      if (key) variantCustomerPrices[key] = pickPrice(row);
    }
    const st = statMap.get(p.id);
    const { customerPrices: _omit, ...rest } = p as typeof p & { customerPrices?: unknown };
    void _omit;
    const maskedRest = maskPurchasePrice
      ? {
          ...rest,
          purchasePrice: null,
          variants: Array.isArray(rest.variants)
            ? rest.variants.map((variant) => ({ ...variant, purchasePrice: null }))
            : rest.variants,
        }
      : rest;
    return {
      ...maskedRest,
      customerPrice: p.hasMultiSpec ? null : pickPrice(cp),
      variantCustomerPrices,
      ...(!suggestionMode ? {
        historyMinPrice: st?.min_price != null ? decimalTextToNumber(st.min_price, 4) : null,
        historyMaxPrice: st?.max_price != null ? decimalTextToNumber(st.max_price, 4) : null,
      } : {}),
    };
  });

  return NextResponse.json(serializeForRole({ items, hidePurchasePriceInQuickPrice }, auth.user.role, auth.user.permissions));
}
