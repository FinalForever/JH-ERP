import { calculateWeightedVariantCost4 } from '@/lib/product-cost';
import { safeErrorMessage } from '@/lib/api-error';
import { hasAtMostDecimalPlaces } from '@/lib/input-bounds';
import { decryptResultDeep } from '@/lib/crypto-field';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { InventoryBizType, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination, round2 } from '@/lib/money';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { stocktakeProductBlockReason } from '@/lib/master-data-write-guards';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'inventory.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const tab = sp.get('tab') || 'logs'; // logs | stocktakes | alerts
  const { page, pageSize, skip, take } = parsePagination(sp);

  if (tab === 'alerts') {
    const rows = await prisma.$queryRaw<
      Array<{ id: string; name: string; barcode: string | null; sku_code: string | null; spec: string | null; primary_unit: string; stock_qty: number; min_stock: number }>
    >`
      SELECT id, name, barcode, sku_code, spec, primary_unit, stock_qty::float8 AS stock_qty, min_stock::float8 AS min_stock
      FROM products
      WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
      ORDER BY stock_qty ASC
      LIMIT ${take} OFFSET ${skip}
    `;
    const countRows = await prisma.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS cnt FROM products
      WHERE is_active = true AND stock_alert_enabled = true AND stock_qty <= min_stock
    `;
    const total = countRows[0]?.cnt ?? 0;
    return NextResponse.json(
      serializeForRole(
        {
          items: decryptResultDeep(rows),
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

  if (tab === 'stocktakes') {
    const [items, total] = await Promise.all([
      prisma.stocktakeOrder.findMany({
        include: { items: true },
        orderBy: { orderDate: 'desc' },
        skip,
        take,
      }),
      prisma.stocktakeOrder.count(),
    ]);
    return NextResponse.json(
      serializeForRole({ items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) }, auth.user.role, auth.user.permissions)
    );
  }

  // 默认：库存流水查询
  const productId = sp.get('productId') || undefined;
  const where = productId ? { productId } : {};
  const [items, total] = await Promise.all([
    prisma.inventoryLog.findMany({
      where,
      include: { product: { select: { name: true, skuCode: true, primaryUnit: true } } },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.inventoryLog.count({ where }),
  ]);

  return NextResponse.json(
    serializeForRole({ items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) }, auth.user.role, auth.user.permissions)
  );
}

const stocktakeSchema = z.object({
  remark: z.string().trim().max(500).optional().nullable(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        variantId: z.string().optional().nullable(),
        /**
         * v2.1.91：盘点数量必须是非负、最多两位小数、且不超过 Decimal(12,2) 上限的有限数字。
         * 旧写法只有 `min(0)`：`1e12` 这类值会越过数据库精度报错成 500，`0.005` 又被静默四舍五入。
         */
        actualQty: z
          .number()
          .min(0, '盘点库存不能为负数')
          .max(9_999_999_999.99, '盘点库存超出允许范围')
          .refine((value) => Number.isFinite(value) && hasAtMostDecimalPlaces(value, 2), '盘点库存最多支持两位小数'),
        remark: z.string().trim().max(500).optional().nullable(),
      })
    )
    .min(1, '请至少盘点一个商品')
    .max(500, '单次盘点最多 500 行商品')
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      items.forEach((item, index) => {
        const key = `${item.productId}::${item.variantId || 'parent'}`;
        if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'productId'], message: '盘点单中同一商品/规格不能重复' });
        seen.add(key);
      });
    }),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'inventory.stocktake');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = stocktakeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '盘点参数错误' }, { status: 400 });
  }

  const ip = getClientIp(req);
  let result: Prisma.StocktakeOrderGetPayload<{ include: { items: true } }> | null;
  try {
    result = await prisma.$transaction(async (tx) => {
    const now = new Date();
    let orderNo: string | null = null;
    const createdItems = [];

    // 先按确定性顺序（去重 + 排序）一次性取得行锁，再逐行处理：
    // 两张并发盘点单若按各自明细顺序加锁（商品 A→B 与 B→A）会互相等待成死锁。
    // 与 sales/route.ts、purchases/route.ts 的加锁顺序保持一致。
    type LockedProduct = { id: string; name: string; stock_qty: number; cost_price: number; has_multi_spec: boolean; is_active: boolean };
    type LockedVariant = { id: string; product_id: string; spec_name: string; stock_qty: number; initial_cost: number; purchase_price: number; is_disabled: boolean };
    const lockedProducts = new Map<string, LockedProduct>();
    for (const productId of [...new Set(parsed.data.items.map((row) => row.productId))].sort()) {
      // v2.1.89：一并读回 is_active——软删除（已删除）的商品不能盘点，否则盘盈盘亏会记在一份
      // 列表/开单/对账里都看不到的档案上（旧代码只看商品存不存在）。
      const locked = await tx.$queryRaw<LockedProduct[]>`
        SELECT id, name, stock_qty::float8 AS stock_qty, cost_price::float8 AS cost_price, has_multi_spec, is_active
        FROM products WHERE id = ${productId} FOR UPDATE
      `;
      if (locked.length === 0) throw new Error(`商品不存在：${productId}`);
      const lockedProduct = decryptResultDeep(locked)[0];
      const stocktakeBlockReason = stocktakeProductBlockReason({ name: lockedProduct.name, isActive: lockedProduct.is_active });
      if (stocktakeBlockReason) throw new Error(stocktakeBlockReason);
      lockedProducts.set(productId, lockedProduct);
    }
    const lockedVariants = new Map<string, LockedVariant>();
    for (const variantId of [...new Set(parsed.data.items.map((row) => row.variantId).filter((id): id is string => Boolean(id)))].sort()) {
      const variants = await tx.$queryRaw<LockedVariant[]>`
        SELECT id, product_id, spec_name, stock_qty::float8 AS stock_qty, initial_cost::float8 AS initial_cost, purchase_price::float8 AS purchase_price, is_disabled
        FROM product_variants WHERE id = ${variantId} FOR UPDATE
      `;
      const variant = decryptResultDeep(variants)[0];
      if (!variant) throw new Error(`商品规格不存在：${variantId}`);
      // 已停用规格不能盘点（与主商品已删除同口径），否则盈亏记在选择器里看不到的规格上
      if (variant.is_disabled) throw new Error(`商品规格“${variant.spec_name}”已停用，不能盘点；请先启用该规格后再盘点`);
      lockedVariants.set(variantId, variant);
    }

    for (const row of parsed.data.items) {
      const p = lockedProducts.get(row.productId) as LockedProduct;
      if (p.has_multi_spec && !row.variantId) throw new Error(`多规格商品“${p.name}”必须选择具体规格盘点`);
      if (!p.has_multi_spec && row.variantId) throw new Error(`单规格商品“${p.name}”不能关联规格盘点`);
      let variantSpec: string | null = null;
      let variantCost = p.cost_price;
      let bookQty = round2(p.stock_qty);
      if (row.variantId) {
        const variant = lockedVariants.get(row.variantId) as LockedVariant;
        if (!variant || variant.product_id !== p.id) throw new Error(`商品“${p.name}”与所选规格不匹配`);
        bookQty = round2(variant.stock_qty);
        variantSpec = variant.spec_name;
        variantCost = variant.initial_cost || variant.purchase_price;
      }
      const actualQty = round2(row.actualQty);
      const diffQty = round2(actualQty - bookQty);
      // v2.1.97：盘盈亏差值、实盘数量与多规格父档案汇总库存都是 Decimal(12,2) 列。
      // 前端只保证「非负」，`1e20` 能过校验；旧代码到 `product.update` / `inventoryLog.create`
      // 才由 PostgreSQL 抛 22003，整张盘点单回滚、接口 500，界面只说保存失败。写库前拦一道。
      if (exceedsDecimalLimit(diffQty, MAX_DECIMAL_12_2)) {
        throw new Error(`商品“${p.name}”的盘盈亏数量（${diffQty}）超出可处理范围（绝对值上限 ${MAX_DECIMAL_12_2_TEXT}），请分次盘点`);
      }
      if (exceedsDecimalLimit(actualQty, MAX_DECIMAL_12_2)) {
        throw new Error(`商品“${p.name}”的实盘数量超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请分次盘点`);
      }

      if (diffQty !== 0) {
        if (row.variantId) {
          await tx.productVariant.update({ where: { id: row.variantId }, data: { stockQty: actualQty } });
          const variants = await tx.productVariant.findMany({ where: { productId: p.id }, select: { stockQty: true, initialCost: true, purchasePrice: true } });
          const parentStockQty = round2(variants.reduce((sum, variant) => sum + Number(variant.stockQty), 0));
          // v2.1.97：多规格父档案库存是各规格之和，单个规格合规、合计仍可能溢出；
          // 旧代码直接 product.update 才 22003，整张盘点单白做。
          if (exceedsDecimalLimit(parentStockQty, MAX_DECIMAL_12_2)) {
            throw new Error(`多规格商品“${p.name}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小各规格库存后再盘点`);
          }
          const parentCostPrice = calculateWeightedVariantCost4(variants, Number(p.cost_price ?? 0));
          await tx.product.update({ where: { id: p.id }, data: { stockQty: parentStockQty, costPrice: parentCostPrice } });
        } else {
          await tx.product.update({ where: { id: p.id }, data: { stockQty: actualQty } });
        }
        if (!orderNo) orderNo = await generateDocNo(tx, 'PDD', now);
        await tx.inventoryLog.create({
          data: {
            productId: p.id,
            variantId: row.variantId || null,
            changeQty: diffQty,
            beforeQty: bookQty,
            afterQty: actualQty,
            unitCost: variantCost,
            bizType: InventoryBizType.STOCKTAKE,
            bizNo: orderNo,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: row.remark || `库存盘点盈亏调整 (${orderNo})`,
          },
        });
      }

      createdItems.push({
        productId: p.id,
        variantId: row.variantId || null,
        productName: variantSpec ? `${p.name} - ${variantSpec}` : p.name,
        bookQty,
        actualQty,
        diffQty,
        remark: row.remark || null,
      });
    }

    if (createdItems.length === 0 || createdItems.every((item) => item.diffQty === 0) || !orderNo) return null;

    const order = await tx.stocktakeOrder.create({
      data: {
        orderNo,
        orderDate: now,
        operatorId: auth.user.userId,
        operatorName: auth.user.name,
        remark: parsed.data.remark || null,
        items: { create: createdItems },
      },
      include: { items: true },
    });

    await writeAuditLog(
      {
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'STOCKTAKE',
        entityType: 'StocktakeOrder',
        entityId: order.id,
        ipAddress: ip,
        summary: `完成库存盘点 ${orderNo}，共盘点 ${createdItems.length} 个商品`,
      },
      tx
    );

    return order;
    });
  } catch (err) {
    return NextResponse.json(
      { error: safeErrorMessage(err, '库存盘点失败') },
      { status: 400 }
    );
  }

  if (!result) return NextResponse.json({ error: '盘点单没有库存变化，不能提交空盘点' }, { status: 400 });
  void dispatchTenantNotification(auth.user.tenantSchema, 'stocktake_completed', {
    docNo: result.orderNo, operator: auth.user.name, itemCount: result.items.length,
  });
  return NextResponse.json(serializeForRole({ stocktake: result }, auth.user.role, auth.user.permissions), { status: 201 });
}
