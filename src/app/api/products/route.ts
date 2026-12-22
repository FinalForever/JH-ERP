import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { InventoryBizType, Prisma, UserRole } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { toPinyinInitials } from '@/lib/pinyin';
import { parsePagination, sumMoney } from '@/lib/money';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { hasDuplicateProductIdentities, productIdentityKey, productIdentityKeys } from '@/lib/product-identity';
import { buildProductSearchWhere, parseProductSearchFilters } from '@/lib/product-search';
import { findProductIdsByExactName, limitIds, PRODUCT_STRUCTURED_FILTER_FIELDS, searchProductsByFilters } from '@/lib/search-cache';
import { pageIdsBySortKey, PRODUCT_CACHED_SORT_FIELDS } from '@/lib/search-cache';
import { assertBarcodesAvailable, BarcodeDataIntegrityError, BarcodeTakenError } from '@/lib/barcode-guard';
import { normalizeBarcode } from '@/lib/barcode-normalize';
import { calculateWeightedVariantCost } from '@/lib/product-cost';
import { stripPurchasePrice } from '@/lib/product-purchase-prices';
import { MAX_AUX_UNITS } from '@/lib/order-units';
import { hasForbiddenNegativeStock } from '@/lib/product-stock-validation';
import { readJsonBody } from '@/lib/request-json';
import { isNonNegativeDecimal, isDecimalValue } from '@/lib/decimal-validation';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { isValidImageUploadReference } from '@/lib/upload-reference.mjs';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'products.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const { page, pageSize, skip, take } = parsePagination(sp);
  const isAdmin = auth.user.role === UserRole.ADMIN;
  // v2.1.91：进货价与备注的可见性统一按权限判定（与列/排序口径一致），不再硬编码管理员——
  // 有 `sensitive.purchasePrice` 的员工也应该能用进货价区间筛选。
  const canSeePurchasePrice = isAdmin || hasPermission(auth.user, 'sensitive.purchasePrice');
  const canSeeRemark = isAdmin || hasPermission(auth.user, 'sensitive.customerAddress');
  const filters = parseProductSearchFilters(sp, canSeePurchasePrice);
  // Keep the legacy brand parameter accepted for existing callers.
  if (!filters.brand) filters.brand = (sp.get('brand') || '').trim();
  // 加密文本条件先在进程内解密索引匹配，再把结果 ID 交给 SQL；避免分页和计数各自全表解密扫描。
  const keyword = filters.q.trim();
  filters.q = '';
  const structuredFilters: Partial<Record<(typeof PRODUCT_STRUCTURED_FILTER_FIELDS)[number], string>> = {};
  for (const field of PRODUCT_STRUCTURED_FILTER_FIELDS) {
    const value = filters[field].trim();
    if (value) {
      structuredFilters[field] = value;
      filters[field] = '';
    }
  }
  const hasStructuredFilters = Object.keys(structuredFilters).length > 0;
  let cachedIds: string[] | null = null;
  if (keyword || hasStructuredFilters) {
    const matched = limitIds(
      await searchProductsByFilters(auth.user.tenantSchema, keyword, structuredFilters),
      20000,
    );
    if (matched.truncated) {
      // 超过 ID 列表上限时恢复全部密文条件，走原兼容筛选路径，避免 q 或结构化条件结果被截断。
      for (const field of PRODUCT_STRUCTURED_FILTER_FIELDS) filters[field] = structuredFilters[field] || '';
      filters.q = keyword;
    } else {
      cachedIds = matched.ids;
    }
  }
  // v2.1.91：与 parseProductSearchFilters 同口径传 canSeePurchasePrice，旧写法误传 isAdmin，
  // 有 sensitive.purchasePrice 的非管理员员工的进货价区间条件会在这里被静默丢弃。
  const where = buildProductSearchWhere(filters, canSeePurchasePrice) as Prisma.ProductWhereInput;
  const requestedSortBy = sp.get('sortBy') || '';
  const sortDirection = sp.get('sortDir') === 'desc' ? 'desc' : 'asc';
  const sortableFields = new Set(['name', 'spec', 'barcode', 'skuCode', 'brand', 'category', 'stockQty', 'purchasePrice', 'wholesalePrice', 'retailPrice', 'customPrice', 'supplierName', 'weight', 'origin', 'taxCode', 'updatedAt', 'createdAt']);
  let sortBy = sortableFields.has(requestedSortBy) ? requestedSortBy : '';
  const canSortPurchasePrice = canSeePurchasePrice;
  if (sortBy === 'purchasePrice' && !canSortPurchasePrice) sortBy = '';

  // v2.2.65：已有 cachedIds 时直接在 SQL 层求交集，避免无序 LIMIT 30000 漏掉命中项；无 cachedIds 时按 updated_at DESC 有序截断
  let finalIdFilter: string[] | null = cachedIds;
  if (filters.lowStockOnly) {
    if (finalIdFilter) {
      if (finalIdFilter.length > 0) {
        const lowIds = await prisma.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM products
          WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
            AND id = ANY(${finalIdFilter}::text[])
        `;
        const lowSet = new Set(lowIds.map((r) => r.id));
        finalIdFilter = finalIdFilter.filter((id) => lowSet.has(id));
      }
    } else {
      const lowIds = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM products
        WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
        ORDER BY updated_at DESC, id ASC
        LIMIT 30000
      `;
      finalIdFilter = lowIds.map((r) => r.id);
    }
  }
  if (finalIdFilter) {
    const existingAnd = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
    where.AND = [...existingAnd, { id: { in: finalIdFilter } }];
  }

  // v1.37：按明文列排序直接 SQL ORDER BY + 分页；按加密列排序只取 ID，用内存已解密排序键排好本页后再取整行
  const include = { variants: { orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }] } };
  const cachedSort = sortBy && (PRODUCT_CACHED_SORT_FIELDS as readonly string[]).includes(sortBy);
  let items;
  let total: number;
  if (cachedSort) {
    const idRows = await prisma.product.findMany({ where, select: { id: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
    total = idRows.length;
    const pageIds = await pageIdsBySortKey('product', auth.user.tenantSchema, idRows.map((r) => r.id), sortBy, sortDirection, skip, take);
    const pageRows = pageIds.length ? await prisma.product.findMany({ where: { id: { in: pageIds } }, include }) : [];
    const byId = new Map(pageRows.map((r) => [r.id, r]));
    items = pageIds.map((id) => byId.get(id)).filter((r) => r !== undefined);
  } else {
    const orderBy: Prisma.ProductOrderByWithRelationInput[] = sortBy
      ? [
          (sortBy === 'barcode' ? { barcode: { sort: sortDirection, nulls: 'last' } } : { [sortBy]: sortDirection }) as Prisma.ProductOrderByWithRelationInput,
          { updatedAt: 'desc' },
          { id: 'asc' },
        ]
      : [{ updatedAt: 'desc' }, { id: 'asc' }];
    const [rows, count] = await Promise.all([
      prisma.product.findMany({ where, include, orderBy, skip, take }),
      prisma.product.count({ where }),
    ]);
    items = rows;
    total = count;
  }

  return NextResponse.json(
    serializeForRole(
      {
        items,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}

/** v1.39：开单默认单位只能是已配置的辅单位；主单位或无效值存 null */
function normalizeDefaultUnit(value: string | null | undefined, primaryUnit: string, multiUnits: Array<{ unit: string }> | null | undefined): string | null {
  const unit = String(value || '').trim();
  if (!unit || unit === primaryUnit) return null;
  return (multiUnits || []).some((u) => String(u.unit || '').trim() === unit) ? unit : null;
}

const createProductSchema = z.object({
  name: z.string().trim().min(1, '商品名称不能为空').max(120),
  barcode: z.string().trim().max(64).optional().nullable(),
  skuCode: z.string().trim().max(64).optional().nullable(),
  category: z.string().trim().max(80).optional().nullable(),
  supplierName: z.string().trim().max(100).optional().nullable(),
  brand: z.string().trim().max(64).optional().nullable(),
  weight: z.string().trim().max(40).optional().nullable(),
  origin: z.string().trim().max(80).optional().nullable(),
  taxCode: z.string().trim().max(64).optional().nullable(),
  customAttrs: z.record(z.string(), z.string()).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  primaryUnit: z.string().trim().min(1).max(20),
  multiUnits: z
    .array(
      z.object({
        unit: z.string().min(1),
        rate: z.number().finite().positive().max(MAX_DECIMAL_12_4, '辅助单位换算率超出可处理范围'),
        barcode: z.string().optional(),
        purchasePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '辅助单位进货价须符合 Decimal(12,2) 精度').optional(),
        retailPrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '辅助单位零售价须符合 Decimal(12,2) 精度').optional(),
        wholesalePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '辅助单位批发价须符合 Decimal(12,2) 精度').optional(),
      })
    )
    .max(MAX_AUX_UNITS, `辅助单位最多 ${MAX_AUX_UNITS} 个`)
    .optional()
    .nullable(),
  defaultSalesUnit: z.string().trim().max(20).optional().nullable(),
  defaultPurchaseUnit: z.string().trim().max(20).optional().nullable(),
  spec: z.string().trim().max(120).optional().nullable(),
  specLabel: z.string().trim().max(40).optional().nullable(),
  hasMultiSpec: z.boolean().default(false),
  images: z.array(z.string().refine(isValidImageUploadReference, '商品图片必须使用本站上传的 JPG、PNG 或 WebP 图片')).max(5, '商品图片最多 5 张').default([]),
  purchasePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '进货价须非负且符合 Decimal(12,2) 精度').default(0),
  retailPrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '零售价须非负且符合 Decimal(12,2) 精度').default(0),
  wholesalePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '批发价须非负且符合 Decimal(12,2) 精度').default(0),
  customPrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '专属价须非负且符合 Decimal(12,2) 精度').default(0),
  stockAlertEnabled: z.boolean().default(true),
  minStock: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '最低库存须非负且符合 Decimal(12,2) 精度').default(10),
  initialStock: z.number().refine((v) => isDecimalValue(v, 12, 2), '期初库存须符合 Decimal(12,2) 精度范围').default(0),
  initialCost: z.number().refine((v) => isNonNegativeDecimal(v, 14, 4), '期初成本须非负且符合 Decimal(14,4) 精度').default(0),
  variants: z
    .array(
      z.object({
        id: z.string().optional(),
        specName: z.string().trim().min(1).max(120),
        skuCode: z.string().trim().max(64).optional().nullable(),
        taxCode: z.string().trim().max(64).optional().nullable(),
        barcode: z.string().trim().max(64).optional().nullable(),
        image: z.string().refine((value) => value === '' || isValidImageUploadReference(value), '规格图片必须使用本站上传的 JPG、PNG 或 WebP 图片').optional().nullable(),
        purchasePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '规格进货价须符合 Decimal(12,2) 精度范围').default(0),
        retailPrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '规格零售价须符合 Decimal(12,2) 精度范围').default(0),
        wholesalePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '规格批发价须符合 Decimal(12,2) 精度范围').default(0),
        subPrices: z.array(z.object({
          unit: z.string().min(1),
          rate: z.number().finite().positive().max(MAX_DECIMAL_12_4, '辅助单位换算率超出可处理范围'),
          barcode: z.string().optional(),
          purchasePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '规格辅助单位进货价须符合 Decimal(12,2) 精度').optional(),
          retailPrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '规格辅助单位零售价须符合 Decimal(12,2) 精度').optional(),
          wholesalePrice: z.number().refine((v) => isNonNegativeDecimal(v, 12, 2), '规格辅助单位批发价须符合 Decimal(12,2) 精度').optional(),
        })).max(MAX_AUX_UNITS, `规格辅助单位最多 ${MAX_AUX_UNITS} 个`).optional().nullable(),
        // v2.1.91：不要 .default(0)——`initialStock` / `initialCost` 也是「没填就回落到 stockQty / purchasePrice」的候选，
        // 默认值会把 `v.initialStock ?? v.stockQty ?? 0` 与 `v.initialCost ?? v.purchasePrice ?? 0` 永远短路成 0。
        initialStock: z.number().refine((v) => isDecimalValue(v, 12, 2), '规格期初库存须符合 Decimal(12,2) 精度范围').optional(),
        initialCost: z.number().refine((v) => isNonNegativeDecimal(v, 14, 4), '规格期初成本须符合 Decimal(14,4) 精度范围').optional(),
        // v2.1.90：不要 .default(0)——否则 `v.stockQty ?? v.initialStock ?? 0` 永远拿到 0，只填「期初库存」的规格库存被吞成 0
        stockQty: z.number().refine((v) => isDecimalValue(v, 12, 2), '规格库存须符合 Decimal(12,2) 精度范围').optional(),
        isDisabled: z.boolean().default(false),
        sortOrder: z.number().int().default(0),
      })
    )
    .max(200, '商品规格最多 200 个')
    .optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'products.create');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createProductSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '商品参数错误' }, { status: 400 });
  }

  const input = parsed.data;
  const stockSettings = await prisma.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
  const allowNegativeStock = stockSettings?.allowNegativeStock ?? true;
  const initialStockValues = [
    input.initialStock,
    ...(input.variants || []).flatMap((variant) => [variant.initialStock, variant.stockQty]),
  ];
  if (hasForbiddenNegativeStock(initialStockValues, allowNegativeStock)) {
    return NextResponse.json({ error: input.hasMultiSpec ? '规格库存不能为负数' : '商品库存不能为负数' }, { status: 400 });
  }
  const isAdmin = auth.user.role === UserRole.ADMIN;
  // v2.1.91：进货价与成本价拆成两个敏感权限，不再一律只看管理员
  // （有 sensitive.purchasePrice 的采购员可以维护进货价，但没有 sensitive.costPrice 时成本仍写 0）
  const canManagePurchasePrice = isAdmin || hasPermission(auth.user, 'sensitive.purchasePrice');
  const canManageCostPrice = isAdmin || hasPermission(auth.user, 'sensitive.costPrice');
  const d = {
    ...input,
    barcode: normalizeBarcode(input.barcode),
    multiUnits: input.multiUnits?.map((unit) => {
      const normalized = { ...unit, barcode: normalizeBarcode(unit.barcode) || undefined };
      // v2.1.90：非管理员提交的辅单位进货价一律剔除（改由管理员维护，见 src/lib/product-purchase-prices.ts）
      return canManagePurchasePrice ? normalized : (stripPurchasePrice(normalized) as typeof normalized);
    }),
    variants: input.variants?.map((variant) => ({
      ...variant,
      barcode: normalizeBarcode(variant.barcode),
      subPrices: variant.subPrices?.map((unit) => {
        const normalized = { ...unit, barcode: normalizeBarcode(unit.barcode) || undefined };
        return canManagePurchasePrice ? normalized : (stripPurchasePrice(normalized) as typeof normalized);
      }),
    })),
  };
  const barcode = d.barcode && d.barcode.length > 0 ? d.barcode : null;
  const firstVariant = d.hasMultiSpec ? d.variants?.[0] : undefined;
  /**
   * v2.1.94：多规格商品的父级期初/库存是各规格汇总，汇总后同样是 Decimal(12,2)；
   * 旧代码只校验单行金额，汇总值溢出时 PostgreSQL 招 22003、整个事务回滚成 500。
   * 汇总也改成 `??`：旧写法 `v.initialStock || v.stockQty || 0` 把「显式填 0」当成缺失，
   * 静默用规格的现存量顶上去，父级库存与用户填的不一致。
   */
  const aggregatedInitialStock = d.hasMultiSpec && d.variants && d.variants.length > 0
    ? sumMoney(d.variants.map((v) => v.initialStock ?? v.stockQty ?? 0))
    : d.initialStock;
  const aggregatedStockQty = d.hasMultiSpec && d.variants && d.variants.length > 0
    ? sumMoney(d.variants.map((v) => v.stockQty ?? v.initialStock ?? 0))
    : d.initialStock;
  if (exceedsDecimalLimit(aggregatedInitialStock, MAX_DECIMAL_12_2) || exceedsDecimalLimit(aggregatedStockQty, MAX_DECIMAL_12_2)) {
    return NextResponse.json({ error: `规格期初库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请精简规格或调小数量` }, { status: 400 });
  }
  const parentCostPrice = canManageCostPrice
    ? firstVariant
      ? calculateWeightedVariantCost(
          (d.variants || []).map((variant) => ({
            stockQty: Number(variant.stockQty ?? variant.initialStock ?? 0),
            initialCost: Number(variant.initialCost ?? variant.purchasePrice ?? 0),
            purchasePrice: Number(variant.purchasePrice ?? 0),
          })),
          Number(firstVariant.initialCost) || Number(firstVariant.purchasePrice) || 0
        )
      : Number(d.initialCost || d.purchasePrice)
    : 0;

  const candidateIdentities = d.hasMultiSpec && d.variants?.length
    ? d.variants.map((variant) => ({ name: d.name, spec: variant.specName, skuCode: variant.skuCode ?? d.skuCode, brand: d.brand }))
    : [{ name: d.name, spec: d.spec, skuCode: d.skuCode, brand: d.brand }];
  if (hasDuplicateProductIdentities(candidateIdentities)) {
    return NextResponse.json({ error: '商品内存在相同的名称、规格、型号和品牌，不能重复建立' }, { status: 409 });
  }
  const sameNameProducts = await prisma.product.findMany({
    where: { id: { in: await findProductIdsByExactName(auth.user.tenantSchema, d.name) } },
    select: { id: true, name: true, spec: true, skuCode: true, brand: true, hasMultiSpec: true, variants: { select: { specName: true, skuCode: true } } },
  });
  const existingIdentityKeys = new Set(sameNameProducts.flatMap(productIdentityKeys));
  const duplicateIdentity = candidateIdentities.find((identity) => existingIdentityKeys.has(productIdentityKey(identity)));
  if (duplicateIdentity) {
    return NextResponse.json({ error: '已存在名称、规格、型号和品牌完全相同的商品，不能重复建立' }, { status: 409 });
  }

  const submittedBarcodes = [barcode, ...(d.multiUnits || []).map((u) => u.barcode?.trim() || null), ...(d.hasMultiSpec ? (d.variants || []).flatMap((v) => [v.barcode?.trim() || null, ...(v.subPrices || []).map((u) => u.barcode?.trim() || null)]) : [])].filter((x): x is string => Boolean(x));
  const barcodeConflict = submittedBarcodes.some((v, i) => submittedBarcodes.indexOf(v) !== i);
  if (barcodeConflict) return NextResponse.json({ error: '商品及规格条码不能重复' }, { status: 409 });
  let created: Awaited<ReturnType<typeof prisma.product.create>>;
  try {
    created = await prisma.$transaction(async (tx) => {
    const identityLockName = 'jh-erp:product-identity-unique';
    await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${identityLockName})) IS NULL AS locked`;
    const concurrentSameName = await tx.product.findMany({
      where: { id: { in: await findProductIdsByExactName(auth.user.tenantSchema, d.name, tx) } },
      select: { id: true, name: true, spec: true, skuCode: true, brand: true, hasMultiSpec: true, variants: { select: { specName: true, skuCode: true } } },
    });
    const concurrentKeys = new Set(concurrentSameName.flatMap(productIdentityKeys));
    if (candidateIdentities.some((identity) => concurrentKeys.has(productIdentityKey(identity)))) {
      throw new Error('PRODUCT_IDENTITY_DUPLICATE');
    }
    // v1.38：条码查重移入身份锁内（原先在事务外，并发建档可能写入相同的规格/单位条码）
    await assertBarcodesAvailable(tx, submittedBarcodes);
    const product = await tx.product.create({
      data: {
        name: d.name,
        pinyin: toPinyinInitials(d.name),
        barcode,
        skuCode: d.skuCode || null,
        category: d.category || null,
        supplierName: d.supplierName || null,
        brand: d.brand || null,
        weight: d.weight || null,
        origin: d.origin || null,
        taxCode: d.taxCode || null,
        customAttrs: d.customAttrs ? (d.customAttrs as Prisma.InputJsonValue) : Prisma.JsonNull,
        remark: d.remark || null,
        primaryUnit: d.primaryUnit,
        multiUnits: d.multiUnits ? (d.multiUnits as Prisma.InputJsonValue) : Prisma.JsonNull,
        defaultSalesUnit: normalizeDefaultUnit(d.defaultSalesUnit, d.primaryUnit, d.multiUnits),
        defaultPurchaseUnit: normalizeDefaultUnit(d.defaultPurchaseUnit, d.primaryUnit, d.multiUnits),
        spec: d.hasMultiSpec && d.variants && d.variants.length > 0
          ? d.variants.map((v) => v.specName).join(' / ').slice(0, 120)
          : (d.spec || null),
        specLabel: d.hasMultiSpec ? (d.specLabel || '规格') : null,
        hasMultiSpec: d.hasMultiSpec,
        images: d.images.slice(0, 5),
        purchasePrice: canManagePurchasePrice
          ? (d.hasMultiSpec && d.variants?.[0] ? d.variants[0].purchasePrice : d.purchasePrice)
          : 0,
        costPrice: parentCostPrice,
        retailPrice: d.hasMultiSpec && d.variants?.[0] ? d.variants[0].retailPrice : d.retailPrice,
        wholesalePrice: d.hasMultiSpec && d.variants?.[0] ? d.variants[0].wholesalePrice : d.wholesalePrice,
        customPrice: d.customPrice,
        stockAlertEnabled: d.stockAlertEnabled,
        minStock: d.minStock,
        initialStock: aggregatedInitialStock,
        initialCost: canManageCostPrice ? (firstVariant ? parentCostPrice : d.initialCost) : 0,
        stockQty: aggregatedStockQty,
        variants:
          d.hasMultiSpec && d.variants && d.variants.length > 0
            ? {
                create: d.variants.map((v, idx) => ({
                  specName: v.specName,
                  skuCode: v.skuCode?.trim() || null,
                  taxCode: v.taxCode || d.taxCode || null,
                  barcode: v.barcode || null,
                  image: v.image || null,
                  purchasePrice: canManagePurchasePrice ? v.purchasePrice : 0,
                  retailPrice: v.retailPrice,
                  wholesalePrice: v.wholesalePrice,
                  subPrices: v.subPrices ? (v.subPrices as Prisma.InputJsonValue) : Prisma.JsonNull,
                  initialStock: v.initialStock ?? v.stockQty ?? 0,
                  initialCost: canManageCostPrice ? (v.initialCost ?? v.purchasePrice ?? 0) : 0,
                  stockQty: v.stockQty ?? v.initialStock ?? 0,
                  isDisabled: Boolean(v.isDisabled),
                  sortOrder: idx,
                })),
              }
            : undefined,
      },
      include: { variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });

    if (d.hasMultiSpec && product.variants.length > 0) {
      for (const variant of product.variants) {
        const qty = Number(variant.stockQty);
        if (qty !== 0) await tx.inventoryLog.create({ data: { productId: product.id, variantId: variant.id, changeQty: qty, beforeQty: 0, afterQty: qty, unitCost: canManageCostPrice ? Number(variant.initialCost || variant.purchasePrice || 0) : 0, bizType: InventoryBizType.INIT, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `多规格期初库存：${variant.specName}` } });
      }
    } else if (d.initialStock !== 0) {
      await tx.inventoryLog.create({
        data: {
          productId: product.id,
          changeQty: d.initialStock,
          beforeQty: 0,
          afterQty: d.initialStock,
          unitCost: canManageCostPrice ? (d.initialCost || d.purchasePrice) : 0,
          bizType: InventoryBizType.INIT,
          operatorId: auth.user.userId,
          operatorName: auth.user.name,
          remark: '新建商品期初库存',
        },
      });
    }

    await writeAuditLog(
      {
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PRODUCT_CREATE',
        entityType: 'Product',
        entityId: product.id,
        ipAddress: getClientIp(req),
        summary: `新增商品：${product.name}（条码:${barcode || '-'}，初始库存:${d.initialStock}）`,
      },
      tx
    );

    return product;
    }, { maxWait: 15_000, timeout: 30_000 });
  } catch (err) {
    if (err instanceof BarcodeTakenError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof BarcodeDataIntegrityError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof Error && err.message === 'PRODUCT_IDENTITY_DUPLICATE') {
      return NextResponse.json({ error: '已存在名称、规格、型号和品牌完全相同的商品，不能重复建立' }, { status: 409 });
    }
    throw err;
  }

  return NextResponse.json(serializeForRole({ product: created }, auth.user.role, auth.user.permissions), { status: 201 });
}
