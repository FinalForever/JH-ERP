import { hasAtMostDecimalPlaces, optionalBusinessDateSchema } from '@/lib/input-bounds';
import { parseBusinessDate } from '@/lib/business-date';
import { purchaseSummaryWhere } from '@/lib/order-list-summary';
import { safeErrorMessage } from '@/lib/api-error';
import { decryptField, decryptResultDeep } from '@/lib/crypto-field';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { FundDirection, FundFlowType, InventoryBizType, OrderStatus, Prisma } from '@/generated/prisma/client';
import { buildPurchaseItemWhere, buildPurchaseRemarkWhere, buildPurchaseSearchWhere } from '@/lib/purchase-search.mjs';
import { intersectProductIdSets, isItemMasterFilterTermTooLong, resolveBarcodeProductIds } from '@/lib/item-master-filters';
import { resolveOrderIdsByProducts } from '@/lib/order-item-match.mjs';
import { limitIds, searchProducts, searchProductsByFilters, searchSuppliers } from '@/lib/search-cache';
import {
  buildPurchaseOrderMatchCriteria,
  filterPurchaseOrderIdsByStatus,
  ORDER_INDEX_INLINE_MAX_IDS,
  resolvePurchaseOrderMatch,
  sortPurchaseOrderIdsInIndexOrder,
  sumPurchaseOrderAmounts,
} from '@/lib/order-search-cache';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '@/lib/security';
import { calcPaymentStatus, parsePagination, round2 } from '@/lib/money';
import { calculateWeightedVariantCost4 } from '@/lib/product-cost';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { assertPurchasePostingWithinLimit, calculatePurchaseInventoryPosting } from '@/lib/purchase-inventory';
import { assertConfiguredOrderUnit } from '@/lib/order-units';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4, assertDocumentAmountWithinLimit, assertLineAmountWithinLimit, assertQtyWithinLimit, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { ORDER_DOC_REMARK_MAX, ORDER_ITEM_REMARK_MAX, ORDER_SHORT_TEXT_MAX, ORDER_TINY_TEXT_MAX } from '@/lib/order-text-limits';
import { dispatchTenantNotification } from '@/lib/notifications';
import { resolveItemSnapshot } from '@/lib/order-snapshot';
import { readJsonBody } from '@/lib/request-json';

import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const { page, pageSize, skip, take } = parsePagination(sp);
  const q = (sp.get('q') || '').trim();
  const remark = (sp.get('remark') || '').trim();
  // 高级查询：采购明细的规格 / 货号 / 行备注，以及商品名称（与它们构成「同一行明细」的 AND 条件）
  const spec = (sp.get('spec') || '').trim();
  const skuCode = (sp.get('skuCode') || '').trim();
  const itemRemark = (sp.get('itemRemark') || '').trim();
  const productName = (sp.get('productName') || '').trim();
  // v2.1.78：采购明细表没有条码列，`?barcode=` 先在已解密商品索引里解析成商品 ID
  // （Product.barcode 明文 + ProductVariant.barcode 密文），再按明细 productId 过滤（见 item-master-filters.ts）
  const barcode = (sp.get('barcode') || '').trim();
  if (isItemMasterFilterTermTooLong(barcode)) return NextResponse.json({ error: '查询条件过长' }, { status: 400 });
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');
  const hideVoided = sp.get('hideVoided') !== '0';
  const startDate = (sp.get('startDate') || '').trim();
  const endDate = (sp.get('endDate') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['startDate', 'endDate'])) return NextResponse.json({ error: '日期无效' }, { status: 400 });

  // 综合关键字：单号走明文 LIKE，供应商/商品先在已解密内存索引里解析成 ID，
  // 不再对整张采购单表做密文列 LIKE + 逐行解密（10 万单时是数秒级全表扫描）。
  let searchTruncated = false;
  let searchWhere: Prisma.PurchaseOrderWhereInput = {};
  if (q) {
    const [supplierMatches, productMatches] = await Promise.all([
      searchSuppliers(auth.user.tenantSchema, q, {
        fields: hasPermission(auth.user, 'sensitive.customerPhone') ? undefined : ['name', 'pinyin'],
      }),
      searchProducts(auth.user.tenantSchema, q),
    ]);
    const suppliers = limitIds(supplierMatches);
    const products = limitIds(productMatches);
    searchTruncated = suppliers.truncated || products.truncated;
    // 商品命中先用 (product_id, order_id) 索引解析成本次请求唯一的单据 ID 列表，
    // 让 count / aggregate / findMany 共用 id IN (...)，明细表只扫一次而不是三次。
    // 命中单据过多（truncated）时传 null，buildPurchaseSearchWhere 回退到 items.some 子查询（总数保持精确）。
    const matchedOrders = products.ids.length
      ? await resolveOrderIdsByProducts(prisma.purchaseOrderItem, products.ids)
      : null;
    searchWhere = buildPurchaseSearchWhere(q, {
      supplierIds: suppliers.ids,
      productIds: products.ids,
      orderIds: matchedOrders && !matchedOrders.truncated ? matchedOrders.ids : null,
    }) as Prisma.PurchaseOrderWhereInput;
  }

  // v2.1.77：备注筛选（密文列）交给进程内已解密索引解析成精确单据 ID 集合，不再整表逐行解密。
  // 没有权限时条件被彻底丢弃（与旧路径一致，不形成「搜得到/搜不到」的盲注侧信道）；
  // 索引不可用时 match* 返回 null，退回原有逐行解密路径。
  // 采购明细的规格 / 货号 / 行备注（及商品名称）也接入同一索引。
  let itemProductIds: string[] | null = null;
  if (productName) {
    // v2.2.62：高级查询的「商品名称」只匹配商品名称（含多规格名），不再误走全字段搜索把条形码/货号/规格含关键字的商品也带出来。
    const products = limitIds(await searchProductsByFilters(auth.user.tenantSchema, '', { name: productName }));
    searchTruncated = searchTruncated || products.truncated;
    itemProductIds = products.ids;
  }
  // v2.1.78：条码 → 商品 ID（商品自身条码或其任一规格条码命中即算）。
  // 与商品名称同属「同一行明细」的条件，两个一起给出时取交集；解析结果直接进入下面共用的
  // itemProductIds，密文索引路径与逐行解密降级路径因此拿到同一个商品 ID 集合。
  if (barcode) {
    const byBarcode = await resolveBarcodeProductIds(auth.user.tenantSchema, barcode);
    searchTruncated = searchTruncated || byBarcode.truncated;
    itemProductIds = intersectProductIdSets(itemProductIds, byBarcode.ids);
  }
  const criteriaResult = (productName || barcode) && itemProductIds?.length === 0
    ? null
    : buildPurchaseOrderMatchCriteria({ remark, itemRemark, spec, skuCode, productIds: itemProductIds, canViewRemark });
  if (criteriaResult && 'error' in criteriaResult) {
    return NextResponse.json({ error: '查询条件过长' }, { status: 400 });
  }
  const encryptedCriteria = criteriaResult?.criteria ?? null;
  const indexMatch = encryptedCriteria ? await resolvePurchaseOrderMatch(auth.user.tenantSchema, encryptedCriteria) : null;
  const matchedOrderIds = indexMatch ? indexMatch.ids : null;
  // 索引不可用（含商品名称零命中）：完整回填密文条件，交回原有逐行解密路径；
  // 索引可用时明细条件已按「同一行明细」在索引里求过交集，不再重复下传 SQL。
  const fallbackItemWhere = matchedOrderIds === null
    ? buildPurchaseItemWhere({ spec, skuCode, itemRemark, productIds: itemProductIds, canViewRemark }) as Prisma.PurchaseOrderItemWhereInput
    : null;

  const baseWhere: Prisma.PurchaseOrderWhereInput = {
    ...(hideVoided ? { status: { not: OrderStatus.VOIDED } } : {}),
    ...(startDate || endDate
      ? {
          orderDate: {
            ...(startDate ? { gte: new Date(`${startDate}T00:00:00+08:00`) } : {}),
            ...(endDate ? { lte: new Date(`${endDate}T23:59:59.999+08:00`) } : {}),
          },
        }
      : {}),
    ...searchWhere,
    // 降级路径保留原有密文备注条件（索引可用时备注已在 matchedOrderIds 里）
    ...(matchedOrderIds === null ? (buildPurchaseRemarkWhere(remark, canViewRemark) as Prisma.PurchaseOrderWhereInput) : {}),
    // 同上：明细密文条件（规格/货号/行备注/商品 ID）在索引不可用时必须完整保留，不能静默丢弃
    ...(fallbackItemWhere && Object.keys(fallbackItemWhere).length > 0 ? { items: { some: fallbackItemWhere } } : {}),
  };

  const orderInclude = { items: { orderBy: { lineNo: 'asc' as const }, include: { product: { select: { name: true, spec: true, skuCode: true, barcode: true, brand: true, category: true, supplierName: true, weight: true, origin: true, taxCode: true, images: true, customAttrs: true, hasMultiSpec: true, primaryUnit: true, multiUnits: true, purchasePrice: true, variants: { orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }] } } } } }, supplier: { select: { name: true } }, account: { select: { id: true, name: true } } };
  const orderBy: Prisma.PurchaseOrderOrderByWithRelationInput[] = [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];

  let items: PurchaseRowWithInclude[];
  let total: number;
  let summary: { payableAmount: number | Prisma.Decimal; paidAmount: number | Prisma.Decimal; unpaidAmount: number | Prisma.Decimal };
  const loadPurchasePage = (where: Prisma.PurchaseOrderWhereInput) =>
    prisma.purchaseOrder.findMany({ where, include: orderInclude, orderBy, skip, take });
  type PurchaseRowWithInclude = Awaited<ReturnType<typeof loadPurchasePage>>[number];
  if (matchedOrderIds === null || matchedOrderIds.length <= ORDER_INDEX_INLINE_MAX_IDS) {
    const where: Prisma.PurchaseOrderWhereInput = matchedOrderIds === null
      ? baseWhere
      : { AND: [baseWhere, { id: { in: matchedOrderIds } }] };
    const [pageRows, count, agg] = await Promise.all([
      loadPurchasePage(where),
      prisma.purchaseOrder.count({ where }),
      // v2.1.91：表尾金额永远排除已作废单据（取消「隐藏已作废」也不会把作废金额算进来）
      prisma.purchaseOrder.aggregate({
        where: purchaseSummaryWhere(where),
        _sum: { payableAmount: true, paidAmount: true, unpaidAmount: true },
      }),
    ]);
    items = pageRows;
    total = count;
    summary = {
      payableAmount: agg._sum.payableAmount ?? 0,
      paidAmount: agg._sum.paidAmount ?? 0,
      unpaidAmount: agg._sum.unpaidAmount ?? 0,
    };
  } else {
    // 大命中集合：状态以外的明文条件先在 SQL 里求一次 id 交集，排序/分页在内存索引上完成，
    // 汇总由一次参数化 SUM 完成（求和仍由 PostgreSQL 计算）。
    //
    // 只认本次请求 `resolvePurchaseOrderMatch` 交回的索引快照（与销售列表同一口径）：
    // 旧代码在 `indexMatch?.store` 之外又 `await getPurchaseOrderIndexStore()` 重取一份，
    // 拿不到时还用未排序的 ids 直接分页——分页顺序与数据库语义不一致、且两份额外的快照
    // 可能来自不同生命周期。快照缺失 / 已被清空或淘汰（invalidated）/ 排序结果条数对不上，
    // 一律 503 让客户端重试。
    const store = indexMatch?.store ?? null;
    if (!store || store.invalidated) {
      return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 });
    }
    let ids: string[];
    if (!q && !startDate && !endDate) {
      // 只剩状态条件（列表默认 hideVoided）：状态已在索引里，不必再扫一遍回 ID
      ids = filterPurchaseOrderIdsByStatus(store, matchedOrderIds, {
        notEquals: hideVoided ? 'VOIDED' : undefined,
      });
    } else {
      const plain = await prisma.purchaseOrder.findMany({ where: baseWhere, select: { id: true } });
      const allowed = new Set(plain.map((row) => row.id));
      ids = matchedOrderIds.filter((id) => allowed.has(id));
    }
    const ordered = sortPurchaseOrderIdsInIndexOrder(store, ids);
    if (!store || store.invalidated || ordered.length !== ids.length) {
      // 快照在本次请求中途被清空/淘汰：缺少排序键的命中会被默默丢掉，总数与金额因此与页对不上
      return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 });
    }
    const pageIds = ordered.slice(skip, skip + take);
    items = pageIds.length
      ? await prisma.purchaseOrder.findMany({ where: { id: { in: pageIds } }, include: orderInclude }).then((found) => {
          const byId = new Map(found.map((row) => [row.id, row]));
          return pageIds.map((id) => byId.get(id)).filter((row) => row !== undefined);
        }) as PurchaseRowWithInclude[]
      : [];
    total = ids.length;
    summary = await sumPurchaseOrderAmounts(auth.user.tenantSchema, ids);
  }

  const syncedItems = items.map((o) => ({
    ...o,
    supplierName: o.supplier?.name || o.supplierName,
    items: (o.items || []).map((it) => {
      const variant = it.product?.variants.find((v) => v.id === it.variantId);
      const barcode = variant?.barcode ?? it.product?.barcode ?? null;
      return {
        ...it,
        productName: it.product?.name || it.productName,
        skuCode: variant?.skuCode ?? (it.variantId ? it.skuCode : it.product?.skuCode ?? it.skuCode),
        spec: variant?.specName ?? (it.variantId ? it.spec : it.product?.spec ?? it.spec),
        barcode,
        product: it.product ? { ...it.product, barcode, skuCode: variant?.skuCode ?? it.product.skuCode } : null,
      };
    }),
  }));

  return NextResponse.json(
    serializeForRole(
      {
        items: syncedItems,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
        searchTruncated,
        summary,
      },
      auth.user.role,
      auth.user.permissions,
      PURCHASE_SERIALIZATION_OPTIONS
    )
  );
}

const purchaseSchema = z.object({
  supplierId: z.string().min(1, '请选择供应商'),
  orderDate: optionalBusinessDateSchema,
  paidAmount: z.number().finite().min(0).max(9_999_999_999.99, '实付金额超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '实付金额最多支持 2 位小数').default(0),
  accountId: z.string().optional().nullable(),
  // v2.1.93：主表备注上限与销售单对齐（`.max(1000)`）
  remark: z.string().max(ORDER_DOC_REMARK_MAX, `备注不能超过 ${ORDER_DOC_REMARK_MAX} 个字符`).optional().nullable(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        variantId: z.string().optional().nullable(),
        productName: z.string().min(1).max(200, '商品名称不能超过 200 个字符'),
        // v2.1.93：文本长度与数量/换算率上限（详见 src/lib/order-text-limits.ts、order-amount-limits.ts）
        spec: z.string().max(ORDER_SHORT_TEXT_MAX, `规格不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
        skuCode: z.string().max(ORDER_SHORT_TEXT_MAX, `货号不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
        unit: z.string().max(ORDER_TINY_TEXT_MAX, `单位不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).default('件'),
        unitRate: z.number().finite().positive().max(MAX_DECIMAL_12_4, '单位换算率超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 4), '单位换算率最多支持 4 位小数').default(1),
        qty: z.number().finite().positive('数量必须大于 0').max(MAX_DECIMAL_12_2, '数量超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '数量最多支持 2 位小数'),
        unitPrice: z.number().finite().min(0).max(9_999_999_999.99, '单价超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '单价最多支持 2 位小数'),
        remark: z.string().max(ORDER_ITEM_REMARK_MAX, `明细备注不能超过 ${ORDER_ITEM_REMARK_MAX} 个字符`).optional().nullable(),
      })
    )
    .min(1, '请至少录入一行进货商品')
    .max(500, '单张进货单最多 500 行商品'),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.create');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = purchaseSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '进货单参数错误' }, { status: 400 });
  }

  const d = parsed.data;
  const ip = getClientIp(req);

  try {
    const order = await prisma.$transaction(async (tx) => {
      const settings = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { enableMultiUnit: true } });
      const sups = await tx.$queryRaw<Array<{ id: string; name: string; is_active: boolean }>>`
        SELECT id, name, is_active FROM suppliers WHERE id = ${d.supplierId} FOR UPDATE
      `;
      if (sups.length === 0) throw new Error('供应商不存在');
      if (!sups[0].is_active) throw new Error('所选供应商已停用，不能新建进货单');
      const sup = decryptResultDeep(sups)[0];

      const productStates = new Map<string, { hasMultiSpec: boolean }>();
      const productIds = [...new Set(d.items.map((item) => item.productId))].sort();
      for (const productId of productIds) {
        const products = await tx.$queryRaw<Array<{ id: string; has_multi_spec: boolean; is_active: boolean }>>`
          SELECT id, has_multi_spec, is_active FROM products WHERE id = ${productId} FOR UPDATE
        `;
        if (products.length === 0) throw new Error(`商品不存在：${productId}`);
        if (!products[0].is_active) throw new Error(`商品已停用，不能新建进货单：${productId}`);
        productStates.set(productId, { hasMultiSpec: products[0].has_multi_spec });
      }
      const unitProducts = await tx.product.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true, name: true, spec: true, skuCode: true, primaryUnit: true, multiUnits: true, barcode: true,
          purchasePrice: true, retailPrice: true, wholesalePrice: true,
          variants: { select: { id: true, skuCode: true, barcode: true, specName: true, image: true, taxCode: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, subPrices: true } },
        },
      });
      const unitProductMap = new Map(unitProducts.map((product) => [product.id, product]));

      const variants = new Map<string, { productId: string; specName: string; stockQty: number; purchasePrice: number; initialCost: number }>();
      for (const variantId of [...new Set(d.items.map((item) => item.variantId).filter((v): v is string => Boolean(v)))].sort()) {
        const rows = await tx.$queryRaw<Array<{ id: string; product_id: string; spec_name: string; stock_qty: number; purchase_price: number; initial_cost: number; is_disabled: boolean }>>`
          SELECT id, product_id, spec_name, stock_qty::float8 AS stock_qty, purchase_price::float8 AS purchase_price, initial_cost::float8 AS initial_cost, is_disabled
          FROM product_variants WHERE id = ${variantId} FOR UPDATE
        `;
        if (rows.length === 0) throw new Error(`商品规格不存在：${variantId}`);
        // 原生 SQL 读回的 spec_name 是密文，先解密再报错/落明细 spec，否则密文会被当明文再加密一层写回
        const specName = decryptField(rows[0].spec_name) ?? '';
        if (rows[0].is_disabled) throw new Error(`商品规格已停用，不能新建进货单：${specName}`);
        variants.set(variantId, { productId: rows[0].product_id, specName, stockQty: rows[0].stock_qty, purchasePrice: rows[0].purchase_price, initialCost: rows[0].initial_cost });
      }
      for (const [idx, row] of d.items.entries()) {
        const product = productStates.get(row.productId);
        if (!product) throw new Error(`第 ${idx + 1} 行商品不存在`);
        if (product.hasMultiSpec && !row.variantId) throw new Error(`第 ${idx + 1} 行是多规格商品，必须选择具体规格后入库`);
        if (!product.hasMultiSpec && row.variantId) throw new Error(`第 ${idx + 1} 行单规格商品不能关联多规格变体`);
        if (row.variantId && variants.get(row.variantId)?.productId !== row.productId) throw new Error(`第 ${idx + 1} 行商品与所选规格不匹配`);
        const unitProduct = unitProductMap.get(row.productId);
        if (!unitProduct) throw new Error(`第 ${idx + 1} 行商品单位配置不存在`);
        const unitVariant = row.variantId ? unitProduct.variants.find((variant) => variant.id === row.variantId) : null;
        assertConfiguredOrderUnit(unitProduct, unitVariant, row.unit, row.unitRate, settings?.enableMultiUnit ?? true);
      }

      // v2.1.93：行金额与单据合计都要装得进 Decimal(12,2)（行 amount、单 payableAmount），
      // 否则 `.positive()` 之类的校验放行后，到写库才由 PostgreSQL 抛 22003 → 500。
      const itemsData = d.items.map((row, idx) => {
        // v2.2.16：先规整 qty 与 unitPrice，拦截四舍五入后入库数量为 0 的极小值并确保行金额与落库数量单价一致
        const qty = round2(row.qty);
        const unitPrice = round2(row.unitPrice);
        if (qty <= 0) throw new Error(`第 ${idx + 1} 行数量必须大于 0`);
        const baseQty = round2(qty * row.unitRate);
        if (baseQty <= 0) throw new Error(`第 ${idx + 1} 行换算后入库数量必须大于 0`);
        const amount = round2(qty * unitPrice);
        assertLineAmountWithinLimit(amount, idx + 1);
        // v2.1.93：入库的基础数量 = qty × unitRate（Decimal(12,2)），单行合规也可能换算后溢出
        assertQtyWithinLimit(baseQty, `第 ${idx + 1} 行换算后入库数量`);
        // v2.2.78（M4）：进货明细全部对应库内已有商品，名称/规格/货号一律以库内真实值为准
        const unitProductForSnapshot = unitProductMap.get(row.productId)!;
        const unitVariantForSnapshot = row.variantId
          ? unitProductForSnapshot.variants.find((variant) => variant.id === row.variantId) ?? null
          : null;
        const snapshot = resolveItemSnapshot(unitProductForSnapshot, unitVariantForSnapshot);
        return {
          lineNo: idx + 1,
          productId: row.productId,
          variantId: row.variantId || null,
          productName: snapshot.productName,
          spec: snapshot.spec,
          skuCode: snapshot.skuCode,
          unit: row.unit,
          unitRate: row.unitRate,
          qty,
          unitPrice,
          amount,
          remark: row.remark || null,
        };
      });

      const totalQty = round2(itemsData.reduce((s, r) => s + r.qty, 0));
      assertDocumentAmountWithinLimit(totalQty, '进货单总数量');
      const payableAmount = round2(itemsData.reduce((s, r) => s + r.amount, 0));
      assertDocumentAmountWithinLimit(payableAmount, '进货单应付金额');
      const paidAmount = round2(d.paidAmount);
      if (paidAmount > payableAmount + 0.005) throw new Error('实付金额不能超过进货单应付金额');
      const unpaidAmount = round2(Math.max(0, payableAmount - paidAmount));
      const paymentStatus = calcPaymentStatus(payableAmount, paidAmount);
      const orderDate = parseBusinessDate(d.orderDate);
      const orderNo = await generateDocNo(tx, 'JHD', orderDate);

      let accountId = d.accountId || null;
      if (paidAmount > 0 && !accountId) {
        const defAcc = await tx.fundAccount.findFirst({ where: { isDefault: true, isActive: true } });
        accountId = defAcc?.id ?? null;
      }
      if (accountId && paidAmount <= 0) {
        const existingAcc = await tx.fundAccount.findUnique({ where: { id: accountId }, select: { id: true } });
        if (!existingAcc) throw new Error('所选结算账户不存在');
      }
      if (paidAmount > 0) {
        if (!accountId) throw new Error('存在实付金额时必须选择有效的结算账户');
        const accounts = await tx.$queryRaw<Array<{ id: string; is_active: boolean; balance: number }>>`
          SELECT id, is_active, balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId} FOR UPDATE
        `;
        if (!accounts[0]?.is_active) throw new Error('所选结算账户不存在或已停用');
        if (round2(Number(accounts[0].balance) - paidAmount) < 0) throw new Error('实付金额超过锁定后的账户可用余额');
      }

      const created = await tx.purchaseOrder.create({
        data: {
          orderNo,
          orderDate,
          supplierId: sup.id,
          supplierName: sup.name,
          creatorId: auth.user.userId,
          creatorName: auth.user.name,
          totalQty,
          payableAmount,
          paidAmount,
          unpaidAmount,
          paymentStatus,
          accountId,
          remark: d.remark || null,
          items: { create: itemsData },
        },
        include: { items: true },
      });

      // 行级锁增加商品/规格库存，并同步父商品汇总与移动加权成本
      for (const item of itemsData) {
        const createdItem = created.items.find((row) => row.lineNo === item.lineNo);
        if (!createdItem) throw new Error(`采购单明细创建不完整（行 ${item.lineNo}）`);
        const rows = await tx.$queryRaw<Array<{ id: string; stock_qty: number; cost_price: number; purchase_price: number; has_multi_spec: boolean }>>`
          SELECT id, stock_qty::float8 AS stock_qty, cost_price::float8 AS cost_price, purchase_price::float8 AS purchase_price, has_multi_spec
          FROM products WHERE id = ${item.productId} FOR UPDATE
        `;
        if (rows.length === 0) throw new Error(`商品不存在：${item.productId}`);
        let beforeQty: number;
        let afterQty: number;
        let addQty: number;
        let unitBasePrice: number;
        if (item.variantId) {
          const variant = variants.get(item.variantId);
          if (!variant) throw new Error(`商品规格不存在：${item.variantId}`);
          // v2.2.57：持锁后重读规格库存与成本，避免并发进货复用锁前快照
          const lockedVariants = await tx.$queryRaw<Array<{ id: string; stock_qty: number; initial_cost: number; purchase_price: number }>>`
            SELECT id, stock_qty::float8 AS stock_qty, initial_cost::float8 AS initial_cost, purchase_price::float8 AS purchase_price
            FROM product_variants WHERE id = ${item.variantId} FOR UPDATE
          `;
          if (lockedVariants.length === 0) throw new Error(`商品规格不存在：${item.variantId}`);
          const lockedVariant = lockedVariants[0];
          const oldCost = lockedVariant.initial_cost || lockedVariant.purchase_price;
          const posting = calculatePurchaseInventoryPosting({ beforeQty: lockedVariant.stock_qty, currentCost: oldCost, qty: item.qty, unitRate: item.unitRate, unitPrice: item.unitPrice });
          ({ beforeQty, afterQty, addQty, unitBasePrice } = posting);
          // v2.1.98：换算后的入库数量、折算单价与移动加权成本可能超过 Decimal(12,2)（换算率可小至 0.0001）
          assertPurchasePostingWithinLimit(item.productName, posting);
          await tx.purchaseOrderItem.update({ where: { id: createdItem.id }, data: { inventoryQtyBefore: beforeQty, stockCostBefore: oldCost, purchasePriceBefore: lockedVariant.purchase_price } });
          await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty, purchasePrice: unitBasePrice, initialCost: posting.weightedCost } });
          variants.set(item.variantId, { ...variant, stockQty: afterQty, purchasePrice: unitBasePrice, initialCost: posting.weightedCost });
          const aggregate = await tx.productVariant.findMany({ where: { productId: item.productId }, select: { stockQty: true, initialCost: true, purchasePrice: true } });
          const totalStock = round2(aggregate.reduce((sum, v) => sum + Number(v.stockQty), 0));
          if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${item.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
          // v2.1.99：父商品成本只对正库存规格加权（负库存规格会把分母拉小甚至拉成负数），
          // 全部规格都没有正库存时沿用本次折算单价 unitBasePrice；父商品库存仍按全部规格合计。
          await tx.product.update({ where: { id: item.productId }, data: { stockQty: totalStock, purchasePrice: unitBasePrice, costPrice: calculateWeightedVariantCost4(aggregate, unitBasePrice) } });
        } else {
          const oldCost = rows[0].cost_price || rows[0].purchase_price;
          const posting = calculatePurchaseInventoryPosting({ beforeQty: rows[0].stock_qty, currentCost: oldCost, qty: item.qty, unitRate: item.unitRate, unitPrice: item.unitPrice });
          ({ beforeQty, afterQty, addQty, unitBasePrice } = posting);
          assertPurchasePostingWithinLimit(item.productName, posting);
          await tx.purchaseOrderItem.update({ where: { id: createdItem.id }, data: { inventoryQtyBefore: beforeQty, stockCostBefore: oldCost, purchasePriceBefore: rows[0].purchase_price } });
          await tx.product.update({ where: { id: item.productId }, data: { stockQty: afterQty, purchasePrice: unitBasePrice, costPrice: posting.weightedCost } });
        }

        await tx.inventoryLog.create({
          data: {
            productId: item.productId,
            variantId: item.variantId,
            changeQty: addQty,
            beforeQty,
            afterQty,
            unitCost: unitBasePrice,
            bizType: InventoryBizType.PURCHASE,
            bizId: created.id,
            bizNo: orderNo,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: `进货入库 (${sup.name})`,
          },
        });
      }

      // 未付部分挂供应商应付账款（v2.2.30：持锁后校验 Decimal(12,2) 上限）
      if (unpaidAmount > 0) {
        const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${sup.id}`;
        if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) + unpaidAmount), MAX_DECIMAL_12_2)) {
          throw new Error(`供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
        await tx.supplier.update({
          where: { id: sup.id },
          data: { payableBalance: { increment: unpaidAmount } },
        });
      }

      // 随单付款扣减资金账户并写资金流水
      if (paidAmount > 0 && accountId) {
        const flowNo = await generateDocNo(tx, 'FKD', orderDate);
        await tx.fundAccount.update({
          where: { id: accountId },
          data: { balance: { decrement: paidAmount } },
        });
        await tx.fundFlow.create({
          data: {
            flowNo,
            flowType: FundFlowType.PURCHASE_PAYMENT,
            direction: FundDirection.OUT,
            accountId,
            amount: paidAmount,
            supplierId: sup.id,
            purchaseOrderId: created.id,
            bizDate: orderDate,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: `进货单 ${orderNo} 随单付款`,
          },
        });
      }

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'PURCHASE_CREATE',
          entityType: 'PurchaseOrder',
          entityId: created.id,
          ipAddress: ip,
          summary: `录入进货单 ${orderNo}（供应商:${sup.name}，应付:¥${payableAmount}，实付:¥${paidAmount}，挂应付:¥${unpaidAmount}）`,
        },
        tx
      );

      return created;
    });

    void dispatchTenantNotification(auth.user.tenantSchema, 'purchase_created', {
      docNo: order.orderNo, amount: order.payableAmount, operator: auth.user.name,
    });
    return NextResponse.json(serializeForRole({ order }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS), { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: safeErrorMessage(err, '进货入库失败') }, { status: 400 });
  }
}
