import { safeErrorMessage } from '@/lib/api-error';
import { MAX_AUX_UNITS } from '@/lib/order-units';
import { findProductIdsByExactName } from '@/lib/search-cache';
import { assertBarcodesAvailable, BarcodeDataIntegrityError, BarcodeTakenError } from '@/lib/barcode-guard';
import { NextRequest, NextResponse } from 'next/server';
import { InventoryBizType, Prisma, UserRole } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { toPinyinInitials } from '@/lib/pinyin';
import { syncProductItemSnapshots } from '@/lib/product-item-snapshots';
import { mergeSubUnitPurchasePrices, providedUnitPriceNames, type UnitPriceLike } from '@/lib/product-purchase-prices';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { hasDuplicateProductIdentities, normalizeProductIdentityPart, productIdentityKey, productIdentityKeys, type ProductIdentityFields } from '@/lib/product-identity';
import { normalizeBarcode, normalizeBarcodeFields } from '@/lib/barcode-normalize';
import { calculateWeightedVariantCost } from '@/lib/product-cost';
import { hasForbiddenNegativeStock, toFiniteProductStockNumber } from '@/lib/product-stock-validation';
import { cleanupProductImageUploads, collectProductImageUrls } from '@/lib/product-image-orphan-cleanup';
import { readJsonBody } from '@/lib/request-json';
import { isNonNegativeDecimal, isDecimalValue } from '@/lib/decimal-validation';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_4, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { isValidImageUploadReference } from '@/lib/upload-reference.mjs';

function collectBarcodeValues(value: unknown, key = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => collectBarcodeValues(item));
  if (!value || typeof value !== 'object') return key.toLowerCase().includes('barcode') && typeof value === 'string' && value.trim() ? [value.trim()] : [];
  return Object.entries(value as Record<string, unknown>).flatMap(([childKey, child]) => collectBarcodeValues(child, childKey));
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'products.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const product = await prisma.product.findUnique({
    where: { id },
    include: { variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
  });
  if (!product) {
    return NextResponse.json({ error: '商品不存在' }, { status: 404 });
  }
  return NextResponse.json(serializeForRole({ product }, auth.user.role, auth.user.permissions));
}

/**
 * 规格辅单位进货价合并（v2.1.90）：
 *   - 请求带了 subPrices：按单位名合并，非管理员的 purchasePrice 读都不读；
 *   - 请求没带：保留既有 subPrices（旧代码写 JsonNull，等于「没改也被清空」）；
 *   - 两边都空：JsonNull。
 */
function mergeVariantSubPrices(incoming: unknown, existing: unknown, isAdmin: boolean): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  const incomingList = Array.isArray(incoming) ? (incoming as UnitPriceLike[]) : null;
  const sourceList = incomingList ?? (Array.isArray(existing) ? (existing as UnitPriceLike[]) : []);
  const merged = mergeSubUnitPurchasePrices(sourceList, existing, providedUnitPriceNames(incomingList), isAdmin);
  return merged.length ? (merged as Prisma.InputJsonValue) : Prisma.JsonNull;
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'products.edit');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const isAdmin = auth.user.role === UserRole.ADMIN;
  // v2.1.91：进货价与成本价分开授权（有 sensitive.purchasePrice 就能改进货价，成本仍要 sensitive.costPrice）
  const canManagePurchasePrice = isAdmin || hasPermission(auth.user, 'sensitive.purchasePrice');
  const canManageCostPrice = isAdmin || hasPermission(auth.user, 'sensitive.costPrice');

  try {
    const jsonBody = await readJsonBody(req);
    if (!jsonBody.ok) return jsonBody.response;
    const body = jsonBody.body;
    enterTenantSchema(auth.user.tenantSchema);
    // v2.1.58：readJsonBody 已保证 body 是 JSON 对象
    {
      if (body.barcode !== undefined) body.barcode = normalizeBarcode(body.barcode);
      if (body.multiUnits !== undefined) body.multiUnits = normalizeBarcodeFields(body.multiUnits);
      if (Array.isArray(body.variants)) body.variants = normalizeBarcodeFields(body.variants);
    }
    const existing = await prisma.product.findUnique({ where: { id }, include: { variants: true } });
    if (!existing) {
      return NextResponse.json({ error: '商品不存在' }, { status: 404 });
    }
    // v2.1.25（同 N3）：isActive 是商品软删除标记，PATCH 改它必须与 DELETE 一样具备 products.delete 权限；类型错误返回 400
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
      return NextResponse.json({ error: 'isActive 必须是布尔值 true 或 false' }, { status: 400 });
    }
    // v2.1.93：只有「本次请求确实在切换软删除状态」且通过了 products.delete 校验，才记下删除/恢复意图。
    // 旧写法只据事务外快照决定要不要校验权限，事务内却按 `body.isActive === true` 放行恢复：
    // 档案在快照之后被并发删除时，没有 products.delete 权限的员工提交任意保存（isActive 保持 true）
    // 就能把已软删除的商品复活，并继续往上看不见的档案里写库存、价格与规格。
    let softDeleteChange: 'delete' | 'restore' | null = null;
    if (typeof body.isActive === 'boolean' && body.isActive !== existing.isActive) {
      const deletePermissionError = requirePermission(auth.user, 'products.delete');
      if (deletePermissionError) return deletePermissionError;
      softDeleteChange = body.isActive ? 'restore' : 'delete';
    }
    const isRestoreIntent = softDeleteChange === 'restore';

    const nextBarcode =
      body.barcode !== undefined ? (body.barcode ? String(body.barcode).trim() : null) : undefined;

    const incomingVariants = Array.isArray(body.variants) ? body.variants : null;
    if (body.images !== undefined && (!Array.isArray(body.images) || body.images.length > 5 || !body.images.every(isValidImageUploadReference))) {
      return NextResponse.json({ error: '商品图片必须使用本站上传的 JPG、PNG 或 WebP 图片，最多 5 张' }, { status: 400 });
    }
    if (incomingVariants && incomingVariants.some((variant: Record<string, unknown>) =>
      variant?.image !== undefined && variant.image !== null && variant.image !== '' && !isValidImageUploadReference(variant.image))) {
      return NextResponse.json({ error: '规格图片必须使用本站上传的 JPG、PNG 或 WebP 图片' }, { status: 400 });
    }
    const nestedPriceFields = ['purchasePrice', 'retailPrice', 'wholesalePrice'] as const;
    const nestedPriceSets: Array<[string, unknown]> = [['辅助单位', body.multiUnits]];
    if (incomingVariants) {
      for (const [index, variant] of incomingVariants.entries()) {
        if (variant && typeof variant === 'object' && Array.isArray(variant.subPrices)) {
          nestedPriceSets.push([`第 ${index + 1} 个规格的辅助单位`, variant.subPrices]);
        }
      }
    }
    for (const [label, values] of nestedPriceSets) {
      if (!Array.isArray(values)) continue;
      for (const [index, value] of values.entries()) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const record = value as Record<string, unknown>;
        // v2.1.93：辅助单位的换算率只校验了价格，`rate` 完全不管（可传 "abc"、0、Infinity 进多单位 JSON，
        // 之后开单按它换算库存与金额）。与 `POST /api/products` 的 `rate` 上限同口径。
        if (record.rate !== undefined && !(typeof record.rate === 'number' && Number.isFinite(record.rate) && record.rate > 0 && record.rate <= MAX_DECIMAL_12_4)) {
          return NextResponse.json({ error: `${label}第 ${index + 1} 项 rate 须为大于 0 且不超过 ${MAX_DECIMAL_12_4} 的数值` }, { status: 400 });
        }
        for (const field of nestedPriceFields) {
          if (record[field] !== undefined && !isNonNegativeDecimal(record[field], 12, 2)) {
            return NextResponse.json({ error: `${label}第 ${index + 1} 项 ${field} 须为非负 Decimal(12,2) 数值` }, { status: 400 });
          }
        }
      }
    }
    const productMoneyFields: Array<[string, number, number]> = [
      ['retailPrice', 12, 2], ['wholesalePrice', 12, 2], ['customPrice', 12, 2],
      ['purchasePrice', 12, 2], ['costPrice', 14, 4], ['initialCost', 14, 4], ['minStock', 12, 2],
    ];
    for (const [field, precision, scale] of productMoneyFields) {
      if (body[field] === undefined) continue;
      const ok = isNonNegativeDecimal(body[field], precision, scale);
      if (!ok) return NextResponse.json({ error: `${field} 必须非负且符合 Decimal(${precision},${scale}) 精度范围` }, { status: 400 });
    }
    for (const field of ['stockQty'] as const) {
      if (body[field] !== undefined && !isDecimalValue(body[field], 12, 2)) return NextResponse.json({ error: '商品库存必须符合 Decimal(12,2) 精度范围' }, { status: 400 });
    }
    const productTextLimits: Array<[string, number, string]> = [
      ['name', 120, '商品名称'],
      ['barcode', 64, '商品条码'],
      ['skuCode', 64, '货号'],
      ['category', 80, '分类'],
      ['supplierName', 100, '供应商'],
      ['brand', 64, '品牌'],
      ['weight', 40, '重量'],
      ['origin', 80, '产地'],
      ['taxCode', 64, '税收分类编码'],
      ['remark', 500, '备注'],
      ['primaryUnit', 20, '主单位'],
      ['defaultSalesUnit', 20, '默认销售单位'],
      ['defaultPurchaseUnit', 20, '默认进货单位'],
      ['spec', 120, '规格'],
      ['specLabel', 40, '规格标题'],
    ];
    for (const [field, maxLen, label] of productTextLimits) {
      if (body[field] === undefined || body[field] === null) continue;
      if (String(body[field]).trim().length > maxLen) {
        return NextResponse.json({ error: `${label}不能超过 ${maxLen} 个字符` }, { status: 400 });
      }
    }
    if (incomingVariants) {
      if (incomingVariants.length > 200) {
        return NextResponse.json({ error: '商品规格最多 200 个' }, { status: 400 });
      }
      for (const [index, variant] of incomingVariants.entries()) {
        if (!variant || typeof variant !== 'object' || Array.isArray(variant)) continue;
        const record = variant as Record<string, unknown>;
        for (const [field, maxLen, label] of [['specName', 120, '规格名称'], ['skuCode', 64, '规格货号'], ['taxCode', 64, '规格税收分类编码'], ['barcode', 64, '规格条码']] as const) {
          if (record[field] === undefined || record[field] === null) continue;
          if (String(record[field]).trim().length > maxLen) {
            return NextResponse.json({ error: `第 ${index + 1} 个规格的${label}不能超过 ${maxLen} 个字符` }, { status: 400 });
          }
        }
        for (const [field, precision, scale] of [['retailPrice', 12, 2], ['wholesalePrice', 12, 2], ['purchasePrice', 12, 2], ['initialStock', 12, 2], ['stockQty', 12, 2], ['initialCost', 14, 4]] as const) {
          if (record[field] === undefined) continue;
          const valid = field === 'stockQty' || field === 'initialStock' ? isDecimalValue(record[field], precision, scale) : isNonNegativeDecimal(record[field], precision, scale);
          if (!valid) return NextResponse.json({ error: `第 ${index + 1} 个规格的 ${field} 不符合 Decimal(${precision},${scale}) 精度范围` }, { status: 400 });
        }
      }
    }
    const stockSettings = await prisma.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
    const allowNegativeStock = stockSettings?.allowNegativeStock ?? true;
    if (body.stockQty !== undefined) {
      const stockQty = toFiniteProductStockNumber(body.stockQty);
      if (stockQty === null) return NextResponse.json({ error: '商品库存参数 stockQty 必须是有限数字' }, { status: 400 });
      body.stockQty = stockQty;
    }
    if (incomingVariants) {
      for (const variant of incomingVariants) {
        if (!variant || typeof variant !== 'object' || Array.isArray(variant) || variant.stockQty === undefined) continue;
        const stockQty = toFiniteProductStockNumber(variant.stockQty);
        if (stockQty === null) return NextResponse.json({ error: '规格库存参数 stockQty 必须是有限数字' }, { status: 400 });
        variant.stockQty = stockQty;
      }
    }
    if (body.stockQty !== undefined && hasForbiddenNegativeStock([body.stockQty], allowNegativeStock)) {
      return NextResponse.json({ error: '商品库存不能为负数' }, { status: 400 });
    }
    if (
      incomingVariants &&
      incomingVariants.some(
        (variant: { stockQty?: unknown; initialStock?: unknown }) =>
          (variant?.stockQty !== undefined && hasForbiddenNegativeStock([variant.stockQty], allowNegativeStock)) ||
          (variant?.initialStock !== undefined && hasForbiddenNegativeStock([variant.initialStock], allowNegativeStock)),
      )
    ) {
      return NextResponse.json({ error: '规格库存不能为负数' }, { status: 400 });
    }
    const candidateBarcodes = [
      nextBarcode === undefined ? existing.barcode : nextBarcode,
      ...collectBarcodeValues(body.multiUnits === undefined ? existing.multiUnits : body.multiUnits),
      ...collectBarcodeValues(incomingVariants === null ? existing.variants : incomingVariants),
    ].map((code) => String(code || '').trim()).filter(Boolean);
    if (new Set(candidateBarcodes).size !== candidateBarcodes.length) return NextResponse.json({ error: '商品主条码、多单位条码或规格条码重复' }, { status: 409 });

    const updateData: Prisma.ProductUpdateInput = {};
    if (typeof body.name === 'string' && body.name.trim()) {
      updateData.name = body.name.trim();
      updateData.pinyin = toPinyinInitials(body.name.trim());
    }
    if (nextBarcode !== undefined) updateData.barcode = nextBarcode;
    if (body.skuCode !== undefined) updateData.skuCode = body.skuCode ? String(body.skuCode).trim() : null;
    if (body.category !== undefined) updateData.category = body.category ? String(body.category).trim() : null;
    if (body.supplierName !== undefined) updateData.supplierName = body.supplierName ? String(body.supplierName).trim() : null;
    if (body.brand !== undefined) updateData.brand = body.brand ? String(body.brand).trim() : null;
    if (body.weight !== undefined) updateData.weight = body.weight ? String(body.weight).trim() : null;
    if (body.origin !== undefined) updateData.origin = body.origin ? String(body.origin).trim() : null;
    if (body.customAttrs !== undefined) updateData.customAttrs = body.customAttrs ? (body.customAttrs as Prisma.InputJsonValue) : Prisma.JsonNull;
    if (body.taxCode !== undefined) updateData.taxCode = body.taxCode ? String(body.taxCode).trim() : null;
    // v2.1.90：无 sensitive.customerAddress 权限时备注保留旧值（脱敏后前端提交的是空值，不能当成「清空」）
    if (body.remark !== undefined && hasPermission(auth.user, 'sensitive.customerAddress')) updateData.remark = body.remark ? String(body.remark).trim() : null;
    if (body.primaryUnit !== undefined) updateData.primaryUnit = String(body.primaryUnit).trim() || '件';
    if (Array.isArray(body.multiUnits) && body.multiUnits.length > MAX_AUX_UNITS) {
      return NextResponse.json({ error: `辅助单位最多 ${MAX_AUX_UNITS} 个` }, { status: 400 });
    }
    if (Array.isArray(body.variants) && body.variants.some((v: { subPrices?: unknown }) => Array.isArray(v?.subPrices) && v.subPrices.length > MAX_AUX_UNITS)) {
      return NextResponse.json({ error: `规格辅助单位最多 ${MAX_AUX_UNITS} 个` }, { status: 400 });
    }
    if (body.multiUnits !== undefined) {
      // v2.1.90：辅单位进货价按单位名合并——非管理员一律保留既有值（前端拿到的是脱敏后的空值），
      // 管理员只在请求里显式给了数字时才覆盖。旧代码整组写库，非管理员一保存就把辅单位进货价清空。
      const incomingUnits = Array.isArray(body.multiUnits) ? (body.multiUnits as UnitPriceLike[]) : null;
      const mergedUnits = incomingUnits
        ? mergeSubUnitPurchasePrices(incomingUnits, existing.multiUnits, providedUnitPriceNames(incomingUnits), canManagePurchasePrice)
        : incomingUnits;
      updateData.multiUnits = mergedUnits ? (mergedUnits as Prisma.InputJsonValue) : Prisma.JsonNull;
    }
    // v1.39：开单默认单位——只能是最终配置里的辅单位；主单位/无效值存 null
    if (body.defaultSalesUnit !== undefined || body.defaultPurchaseUnit !== undefined || body.multiUnits !== undefined || body.primaryUnit !== undefined) {
      const finalPrimary = String(body.primaryUnit ?? existing.primaryUnit ?? '件').trim() || '件';
      const finalUnits = (Array.isArray(body.multiUnits) ? body.multiUnits : body.multiUnits === null ? [] : Array.isArray(existing.multiUnits) ? existing.multiUnits : []) as Array<{ unit?: unknown }>;
      const allowed = new Set(finalUnits.map((u) => String(u?.unit || '').trim()).filter(Boolean));
      const pick = (value: unknown, current: string | null) => {
        const unit = String(value === undefined ? current || '' : value || '').trim();
        return unit && unit !== finalPrimary && allowed.has(unit) ? unit : null;
      };
      updateData.defaultSalesUnit = pick(body.defaultSalesUnit, existing.defaultSalesUnit);
      updateData.defaultPurchaseUnit = pick(body.defaultPurchaseUnit, existing.defaultPurchaseUnit);
    }
    if (body.spec !== undefined) updateData.spec = body.spec ? String(body.spec).trim() : null;
    if (body.specLabel !== undefined) updateData.specLabel = body.specLabel ? String(body.specLabel).trim() : null;
    if (typeof body.hasMultiSpec === 'boolean') updateData.hasMultiSpec = body.hasMultiSpec;

    const syncedVariants = body.hasMultiSpec && incomingVariants && incomingVariants.length > 0 ? incomingVariants : null;
    const syncedFromMultiSpec = syncedVariants !== null;
    if (syncedVariants) {
      updateData.spec = syncedVariants
        .map((v: { specName?: string }) => String(v.specName || '').trim())
        .filter(Boolean)
        .join(' / ')
        .slice(0, 120);
      const firstV = syncedVariants[0];
      if (firstV) {
        updateData.retailPrice = Number(firstV.retailPrice) || 0;
        updateData.wholesalePrice = Number(firstV.wholesalePrice) || 0;
        if (canManagePurchasePrice) {
          updateData.purchasePrice = Number(firstV.purchasePrice) || 0;
        }
      }
      const sumStock = Math.round(
        syncedVariants.reduce((s: number, v: { stockQty?: number }) => s + (Number(v.stockQty) || 0), 0) * 100
      ) / 100;
      // v2.1.96：多规格汇总库存也是 Decimal(12,2) 列。单规格各自合规、合计却可以溢出
      // （几十个规格都填接近上限的值），旧代码到 `product.update` 才由 PostgreSQL 抛 22003 → 500。
      if (exceedsDecimalLimit(sumStock, MAX_DECIMAL_12_2)) {
        return NextResponse.json({ error: `多规格汇总库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小各规格库存` }, { status: 400 });
      }
      updateData.stockQty = sumStock;
    }
    if (Array.isArray(body.images)) updateData.images = body.images.slice(0, 5);
    if (!syncedFromMultiSpec && typeof body.retailPrice === 'number' && Number.isFinite(body.retailPrice)) updateData.retailPrice = body.retailPrice;
    if (!syncedFromMultiSpec && typeof body.wholesalePrice === 'number' && Number.isFinite(body.wholesalePrice)) updateData.wholesalePrice = body.wholesalePrice;
    if (typeof body.customPrice === 'number' && Number.isFinite(body.customPrice)) updateData.customPrice = body.customPrice;
    if (typeof body.stockAlertEnabled === 'boolean') updateData.stockAlertEnabled = body.stockAlertEnabled;
    if (typeof body.minStock === 'number' && Number.isFinite(body.minStock)) updateData.minStock = body.minStock;
    if (softDeleteChange) updateData.isActive = softDeleteChange === 'restore';
    // 与 DELETE 一致：软删除时释放主条码，允许后续复用
    if (softDeleteChange === 'delete') updateData.barcode = null;

    if (!syncedFromMultiSpec && canManagePurchasePrice && typeof body.purchasePrice === 'number' && Number.isFinite(body.purchasePrice)) {
      updateData.purchasePrice = body.purchasePrice;
    }
    if (canManageCostPrice) {
      if (typeof body.costPrice === 'number' && Number.isFinite(body.costPrice)) updateData.costPrice = body.costPrice;
      if (typeof body.initialCost === 'number' && Number.isFinite(body.initialCost)) {
        updateData.initialCost = body.initialCost;
        if (body.costPrice === undefined) updateData.costPrice = body.initialCost;
      }
    }

    const nextName = String(updateData.name ?? existing.name);
    const nextBrand = updateData.brand === undefined ? existing.brand : String(updateData.brand ?? '');
    const nextSkuCode = updateData.skuCode === undefined ? existing.skuCode : String(updateData.skuCode ?? '');
    const nextHasMultiSpec = updateData.hasMultiSpec === undefined ? existing.hasMultiSpec : Boolean(updateData.hasMultiSpec);
    const nextVariants = incomingVariants ?? existing.variants;
    const candidateIdentities: ProductIdentityFields[] = nextHasMultiSpec && nextVariants.length > 0
      ? nextVariants.map((variant: { id?: string; specName?: string; skuCode?: string | null }) => {
          const oldVariant = existing.variants.find((item) => item.id === variant.id) || existing.variants.find((item) => normalizeProductIdentityPart(item.specName) === normalizeProductIdentityPart(variant.specName));
          return { name: nextName, spec: variant.specName, skuCode: variant.skuCode ?? oldVariant?.skuCode ?? nextSkuCode, brand: nextBrand };
        })
      : [{ name: nextName, spec: updateData.spec === undefined ? existing.spec : String(updateData.spec ?? ''), skuCode: nextSkuCode, brand: nextBrand }];
    if (hasDuplicateProductIdentities(candidateIdentities)) {
      return NextResponse.json({ error: '商品内存在相同的名称、规格、型号和品牌，不能重复建立' }, { status: 409 });
    }
    // v2.1.91：事务外这一段 `where: { name: nextName }` 是密文条件——拦截器会改用连接池另取连接做**全表解密**
    // （商品名每个都不同，SQL 里根本没有可比的值），既慢又白做一遍；紧随其后的事务内
    // `findProductIdsByExactName`（走内存检索索引）已经做了同一件事，并基于持锁后的最新数据。
    // 这里删掉重复的预检，重名统一交给事务内的身份锁 + 精确名匹配（错误码 PRODUCT_IDENTITY_DUPLICATE）。

    const oldImages = collectProductImageUrls(existing.images, existing.variants);
    const updated = await prisma.$transaction(async (tx) => {
      // v2.1.84：全局咨询锁一律先于行锁。销售开单自动建品、商品建档、商品导入都在事务开头取
      // `jh-erp:product-identity-unique`，本路由旧代码却是「先 products FOR UPDATE、再取咨询锁」——
      // 两个事务就会一边持商品行锁等咨询锁、另一边持咨询锁等同一行，形成 AB/BA 死锁（40P01）。
      const identityLockName = 'jh-erp:product-identity-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${identityLockName})) IS NULL AS locked`;
      // 库存单据同样锁商品行；确保库存比较基于当前提交值而非打开表单时的快照。
      const [lockedProduct] = await tx.$queryRaw<Array<{ stockQty: number; isActive: boolean }>>`SELECT stock_qty::float8 AS "stockQty", is_active AS "isActive" FROM products WHERE id = ${id} FOR UPDATE`;
      // v2.1.93：持有行锁后按锁定行判定软删除。旧代码只看事务外的 `existing.isActive`，
      // 并发删除（另一个标签页/另一位员工刚删掉）之后，这次保存仍会改库存、改价格、加规格并写库存流水，
      // 全落在一个列表里看不见的档案上。只有「本次请求就是在恢复档案」——即事务外确认过状态切换、
      // 并且通过了 products.delete 校验的 `isActive: true`——才放行；带个 `isActive: true` 但快照里本就
      // 是启用的请求（没走权限校验）不能当作恢复意图。
      if (lockedProduct && lockedProduct.isActive !== true && !isRestoreIntent) {
        throw new Error('PRODUCT_INACTIVE');
      }
      const oldStock = Number(lockedProduct?.stockQty ?? existing.stockQty);
      const hasStockChange = body.stockQty !== undefined &&
        (body.stockQtyAtOpen === undefined || Math.abs(Number(body.stockQty) - Number(body.stockQtyAtOpen)) > 0.0001) &&
        Math.abs(Number(body.stockQty) - oldStock) > 0.0001;
      if (hasStockChange && !(body.hasMultiSpec === true && incomingVariants?.length)) {
        if (!hasPermission(auth.user, 'inventory.stocktake')) throw new Error('FORBIDDEN_STOCKTAKE');
        updateData.stockQty = body.stockQty;
      }
      // v1.38：名称是密文，改为经内存检索索引精确匹配出 ID（原 where name= 会触发全表解密扫描）
      const sameNameIds = (await findProductIdsByExactName(auth.user.tenantSchema, nextName, tx)).filter((pid) => pid !== id);
      const concurrentSameName = await tx.product.findMany({
        where: { id: { in: sameNameIds } },
        select: { name: true, spec: true, skuCode: true, brand: true, hasMultiSpec: true, variants: { select: { specName: true, skuCode: true } } },
      });
      const concurrentKeys = new Set(concurrentSameName.flatMap(productIdentityKeys));
      if (candidateIdentities.some((identity) => concurrentKeys.has(productIdentityKey(identity)))) {
        throw new Error('PRODUCT_IDENTITY_DUPLICATE');
      }
      // v1.38：条码查重移入身份锁内，并改为精确查询。
      // v2.1.91：从回收站恢复商品（`isActive: true`、原 `false`）也走这一句——查重现在只看在用商品，
      // 主条码在软删除时已清空，但辅单位/规格条码还在档案里，恢复时必须确认它们没有被别的在用商品接手。
      await assertBarcodesAvailable(tx, candidateBarcodes, id);
      const currentVariants = await tx.productVariant.findMany({ where: { productId: id }, select: { id: true, stockQty: true } });
      const retainedVariantIds = new Set<string>((incomingVariants || []).map((v: { id?: string }) => v.id).filter((value: string | undefined): value is string => Boolean(value)));
      const variantsToRemove = body.hasMultiSpec === false ? currentVariants : incomingVariants ? currentVariants.filter((v) => !retainedVariantIds.has(v.id)) : [];
      for (const variant of variantsToRemove) {
        if (Number(variant.stockQty) !== 0) throw new Error('规格仍有库存，必须先将库存盘点为 0 后才能删除或改为单规格');
        // 同一交互式事务内顺序执行计数，避免 pg 单连接并发 client.query 触发 DeprecationWarning
        const salesRefs = await tx.salesOrderItem.count({ where: { productId: id, variantId: variant.id } });
        const purchaseRefs = salesRefs > 0 ? 0 : await tx.purchaseOrderItem.count({ where: { productId: id, variantId: variant.id } });
        const logRefs = salesRefs + purchaseRefs > 0 ? 0 : await tx.inventoryLog.count({ where: { productId: id, variantId: variant.id } });
        const stocktakeRefs = salesRefs + purchaseRefs + logRefs > 0 ? 0 : await tx.stocktakeItem.count({ where: { productId: id, variantId: variant.id } });
        if (salesRefs + purchaseRefs + logRefs + stocktakeRefs > 0) throw new Error(`规格“${variant.id}”已有历史单据或库存流水，不能删除；请保留并停用该规格`);
      }
      if (body.hasMultiSpec === false) {
        await tx.productVariant.deleteMany({ where: { productId: id } });
      } else if (body.hasMultiSpec === true && incomingVariants) {
        const keepIds: string[] = [];
        for (let idx = 0; idx < incomingVariants.length; idx++) {
          const v = incomingVariants[idx] as {
            id?: string;
            specName?: string;
            skuCode?: string | null;
            taxCode?: string | null;
            barcode?: string | null;
            image?: string | null;
            purchasePrice?: number;
            retailPrice?: number;
            wholesalePrice?: number;
            subPrices?: unknown;
            initialStock?: number;
            initialCost?: number;
            stockQty?: number;
            stockQtyAtOpen?: number;
            isDisabled?: boolean;
          };
          const specName = String(v.specName || '').trim();
          if (!specName) continue;
          const originalVariant = existing.variants.find((item) => item.id === v.id) || existing.variants.find((item) => normalizeProductIdentityPart(item.specName) === normalizeProductIdentityPart(specName));
          const vData = {
            specName,
            skuCode: v.skuCode !== undefined ? (v.skuCode ? String(v.skuCode).trim() : null) : originalVariant?.skuCode ?? null,
            taxCode: v.taxCode ? String(v.taxCode).trim() : null,
            barcode: v.barcode ? String(v.barcode).trim() : null,
            image: v.image ? String(v.image).trim() : null,
            retailPrice: Number(v.retailPrice) || 0,
            wholesalePrice: Number(v.wholesalePrice) || 0,
            // v2.1.90：规格辅单位进货价同样按单位名合并（非管理员保留既有值，管理员只接受显式给值）
            subPrices: mergeVariantSubPrices(v.subPrices, originalVariant?.subPrices, canManagePurchasePrice),
            initialStock: Number(v.initialStock ?? v.stockQty) || 0,
            stockQty: Number(v.stockQty ?? originalVariant?.stockQty ?? 0),
            isDisabled: Boolean(v.isDisabled),
            sortOrder: idx,
            ...(canManagePurchasePrice ? { purchasePrice: Number(v.purchasePrice) || 0 } : {}),
            ...(canManageCostPrice ? { initialCost: Number(v.initialCost ?? v.purchasePrice) || 0 } : {}),
          };
          if (v.id) {
            const existsV = await tx.productVariant.findFirst({ where: { id: v.id, productId: id }, select: { id: true, stockQty: true } });
            if (existsV) {
              const beforeQty = Number(existsV.stockQty);
              const stockWasExplicitlyChanged = v.stockQty !== undefined &&
                (v.stockQtyAtOpen === undefined || Math.abs(Number(v.stockQty) - Number(v.stockQtyAtOpen)) > 0.0001);
              if (!stockWasExplicitlyChanged) vData.stockQty = beforeQty;
              await tx.productVariant.update({ where: { id: v.id }, data: vData });
              const afterQty = Number(vData.stockQty);
              if (stockWasExplicitlyChanged && Math.abs(afterQty - beforeQty) > 0.0001) {
                if (!hasPermission(auth.user, 'inventory.stocktake')) throw new Error('FORBIDDEN_STOCKTAKE');
                const diffQty = Math.round((afterQty - beforeQty) * 100) / 100;
                // v2.1.97：多规格的调整量同样写进 `InventoryLog.changeQty`（Decimal(12,2)）。
                // 单规格分支（见下方 `hasStockChange` 处）已经拦了，多规格分支漏了：
                // 前后库存各自在列上限内、差值仍可溢出（+9.9e9 调到 -9.9e9），到 create 才 22003 → 整次保存 500。
                if (exceedsDecimalLimit(diffQty, MAX_DECIMAL_12_2)) {
                  throw new Error(`规格「${specName}」的库存调整量（${diffQty}）超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}），请分批盘点`);
                }
                // v2.1.90：非管理员的 vData 没有成本字段（脱敏后不可见），旧代码 `|| 0` 把规格盘点的流水成本记成 0；
                // 成本回退到该规格既有成本，只有历史数据本身也没有成本时才落到 0。
                await tx.inventoryLog.create({ data: { productId: id, variantId: v.id, changeQty: diffQty, beforeQty, afterQty, unitCost: Number(vData.initialCost || vData.purchasePrice || originalVariant?.initialCost || originalVariant?.purchasePrice || 0), bizType: InventoryBizType.STOCKTAKE, operatorId: auth.user.userId, operatorName: auth.user.name, remark: '编辑商品档案调整规格库存' } });
              }
              keepIds.push(v.id);
              continue;
            }
          }
          // v2.1.97：新建规格的期初库存也写 `changeQty`（Decimal(12,2)），写库前先拦上限。
          if (Number(vData.stockQty) !== 0 && !hasPermission(auth.user, 'inventory.stocktake')) {
            throw new Error('FORBIDDEN_STOCKTAKE');
          }
          if (Number(vData.stockQty) !== 0 && exceedsDecimalLimit(Number(vData.stockQty), MAX_DECIMAL_12_2)) {
            throw new Error(`规格「${specName}」的库存超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}），请分批录入`);
          }
          const createdV = await tx.productVariant.create({
            data: { ...vData, productId: id },
          });
          if (Number(vData.stockQty) !== 0) {
            await tx.inventoryLog.create({ data: { productId: id, variantId: createdV.id, changeQty: Number(vData.stockQty), beforeQty: 0, afterQty: Number(vData.stockQty), unitCost: Number(vData.initialCost || vData.purchasePrice || 0), bizType: InventoryBizType.INIT, operatorId: auth.user.userId, operatorName: auth.user.name, remark: '新增商品规格期初库存' } });
          }
          keepIds.push(createdV.id);
        }
        await tx.productVariant.deleteMany({
          where: { productId: id, ...(keepIds.length > 0 ? { id: { notIn: keepIds } } : {}) },
        });
      }

      if (body.hasMultiSpec === true && nextHasMultiSpec && incomingVariants !== null) {
        const parentVariants = await tx.productVariant.findMany({
          where: { productId: id },
          select: { stockQty: true, initialCost: true, purchasePrice: true },
        });
        const totalVariantStock = parentVariants.reduce((sum, variant) => sum + Number(variant.stockQty), 0);
        // v2.1.96：持锁重算出来的汇总库存同样要拦上限（并发写入后各规格库存之和可能已超限）
        if (exceedsDecimalLimit(totalVariantStock, MAX_DECIMAL_12_2)) {
          throw new Error(`多规格汇总库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小各规格库存`);
        }
        updateData.stockQty = Math.round(totalVariantStock * 100) / 100;
        if (canManageCostPrice) {
          const firstIncomingVariant = incomingVariants[0] as { initialCost?: number; purchasePrice?: number } | undefined;
          const zeroStockFallback = Number(firstIncomingVariant?.initialCost) ||
            Number(firstIncomingVariant?.purchasePrice) || Number(existing.purchasePrice) || 0;
          updateData.costPrice = calculateWeightedVariantCost(
            parentVariants.map((variant) => ({
              stockQty: Number(variant.stockQty),
              initialCost: Number(variant.initialCost),
              purchasePrice: Number(variant.purchasePrice),
            })),
            zeroStockFallback
          );
        }
      }

      const saved = await tx.product.update({
        where: { id },
        data: updateData,
        include: { variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
      });

      // 级联同步历史单据明细里的商品快照（名称 / 条码 / 货号 / 规格），保持全库一致。
      // v2.1.90：逻辑抽到 `syncProductItemSnapshots`，由 PGlite 真库集成测试直接跑生产代码；
      // 规格只同步 `variantId = null` 的明细行，盘点多规格行按各自规格重拼名称。
      const renamed = typeof updateData.name === 'string' && updateData.name !== existing.name
        ? { from: String(existing.name), to: updateData.name }
        : undefined;
      const specChanged = updateData.spec !== undefined && updateData.spec !== existing.spec
        ? { from: existing.spec ?? null, to: (updateData.spec as string | null) ?? null }
        : undefined;
      const barcodeChanged = nextBarcode !== undefined && nextBarcode !== existing.barcode
        ? { from: existing.barcode ?? null, to: nextBarcode ?? null }
        : undefined;
      const skuCodeChanged = updateData.skuCode !== undefined && updateData.skuCode !== existing.skuCode
        ? { from: existing.skuCode ?? null, to: (updateData.skuCode as string | null) ?? null }
        : undefined;
      if (renamed || specChanged || barcodeChanged || skuCodeChanged) {
        await syncProductItemSnapshots(tx, {
          productId: id,
          ...(renamed ? { rename: renamed } : {}),
          ...(specChanged ? { specChange: specChanged } : {}),
          ...(barcodeChanged ? { barcodeChange: barcodeChanged } : {}),
          ...(skuCodeChanged ? { skuCodeChange: skuCodeChanged } : {}),
          variantSpecNames: saved.variants.map((variant) => ({ id: variant.id, specName: variant.specName })),
        });
      }

      if (hasStockChange && !(body.hasMultiSpec === true && incomingVariants?.length)) {
        const diff = Math.round((body.stockQty - oldStock) * 100) / 100;
        // v2.1.96：调账差值写进 `InventoryLog.changeQty`（Decimal(12,2)）。超限时 PostgreSQL 抛 22003，
        // 事务整体回滚、接口 500，前端只看到「保存失败」；提前拦下才能给出「请分批盘点」这类可行动提示。
        if (exceedsDecimalLimit(Math.abs(diff), MAX_DECIMAL_12_2) || exceedsDecimalLimit(body.stockQty, MAX_DECIMAL_12_2)) {
          throw new Error(`库存调整量超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请分批盘点`);
        }
        await tx.inventoryLog.create({
          data: {
            productId: id,
            changeQty: diff,
            beforeQty: oldStock,
            afterQty: body.stockQty,
            unitCost: Number(saved.costPrice || saved.purchasePrice || 0),
            bizType: InventoryBizType.STOCKTAKE,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: '编辑商品档案直接调整库存',
          },
        });
      }

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'PRODUCT_UPDATE',
          entityType: 'Product',
          entityId: saved.id,
          ipAddress: getClientIp(req),
          summary: `更新商品档案：${saved.name}${hasStockChange ? `（库存 ${oldStock} -> ${body.stockQty}）` : ''}`,
        },
        tx
      );

      return saved;
    }, { maxWait: 15_000, timeout: 30_000 });

    if (Array.isArray(body.images) || incomingVariants !== null || body.hasMultiSpec === false) {
      const currentImages = collectProductImageUrls(updated.images, updated.variants);
      await cleanupProductImageUploads(oldImages, currentImages, auth.user.tenantSchema).catch((cleanupError) => {
        console.error('[PRODUCT_IMAGE_CLEANUP] 商品更新已成功，但图片清理失败', cleanupError);
      });
    }

    return NextResponse.json(serializeForRole({ product: updated }, auth.user.role, auth.user.permissions));
  } catch (err) {
    if (err instanceof BarcodeTakenError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof BarcodeDataIntegrityError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof Error && err.message === 'PRODUCT_IDENTITY_DUPLICATE') {
      return NextResponse.json({ error: '已存在名称、规格、型号和品牌完全相同的商品，不能保存重复档案' }, { status: 409 });
    }
    if (err instanceof Error && err.message === 'FORBIDDEN_STOCKTAKE') {
      return NextResponse.json({ error: '修改商品库存需要「库存盘点」权限' }, { status: 403 });
    }
    if (err instanceof Error && err.message === 'PRODUCT_INACTIVE') {
      return NextResponse.json({ error: '该商品已被删除，请先在商品档案中恢复后再修改' }, { status: 400 });
    }
    return NextResponse.json(
      { error: safeErrorMessage(err, '保存商品失败') },
      { status: 400 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError2 = requirePermission(auth.user, 'products.delete');
  if (permissionError2) return permissionError2;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const existing = await prisma.product.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ error: '商品不存在' }, { status: 404 });
  }

  // 软删除并释放条形码，防止历史单据外键报错且允许后续复用条码
  try {
    await prisma.product.update({
      where: { id },
      data: { isActive: false, barcode: null },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      return NextResponse.json({ error: '商品不存在' }, { status: 404 });
    }
    throw err;
  }

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'PRODUCT_DELETE',
    entityType: 'Product',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `删除商品档案：${existing.name}`,
  });

  return NextResponse.json({ ok: true });
}
