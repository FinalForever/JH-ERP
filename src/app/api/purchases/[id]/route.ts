import { hasAtMostDecimalPlaces, optionalBusinessDateSchema } from '@/lib/input-bounds';
import { parseBusinessDate } from '@/lib/business-date';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { FundDirection, FundFlowType, InventoryBizType, OrderStatus, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '@/lib/security';
import { calcPaymentStatus, divideBigIntHalfUp, divideRound4, round2, round4, scaledBigIntToNumber, sumMoney, toScaledBigInt } from '@/lib/money';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { assertConfiguredOrderUnit } from '@/lib/order-units';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4, assertDocumentAmountWithinLimit, assertLineAmountWithinLimit, assertQtyWithinLimit, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { ORDER_DOC_REMARK_MAX, ORDER_ITEM_REMARK_MAX, ORDER_SHORT_TEXT_MAX, ORDER_TINY_TEXT_MAX } from '@/lib/order-text-limits';
import { hasForbiddenNegativeStock } from '@/lib/product-stock-validation';
import { assertPurchasePostingWithinLimit, calculatePurchaseInventoryPosting } from '@/lib/purchase-inventory';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { decryptField } from '@/lib/crypto-field';
import { lockFundAccounts, lockProductVariants, lockProducts, lockSuppliers, sortedUniqueIds } from '@/lib/row-locks';
import { editPartyBalanceBlockReason, purchaseSupplierSwitchBlockReason, voidPartyBlockReason } from '@/lib/party-document-guards';
import { hasActivePurchaseReturnOffset, PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE } from '@/lib/purchase-return-offset';
import { calculateWeightedVariantCost4 } from '@/lib/product-cost';
import { resolveItemSnapshot } from '@/lib/order-snapshot';

type PurchaseCostEntry = { qty: number; unitRate: number; unitPrice: number; orderDate: Date };
function calculatePurchaseCost(initialQty: number, initialCost: number, entries: PurchaseCostEntry[]) {
  const ordered = [...entries].sort((a, b) => a.orderDate.getTime() - b.orderDate.getTime());
  // 带符号 half-up 定点除法（分母为 4 位定点 BigInt，返回同口径商；负数保留符号）
  const signedDivHalfUp = (numerator: bigint, denominator: bigint): bigint => {
    if (denominator <= 0n || numerator === 0n) return 0n;
    const sign = numerator < 0n ? -1n : 1n;
    const abs = numerator < 0n ? -numerator : numerator;
    return sign * divideBigIntHalfUp(abs, denominator);
  };
  // v2.2.78 M-2：数量/单价均按 4 位小数（×10^4）定点，value 累加为 8 位定点（×10^8），
  // 与 purchase-inventory.ts 的 weightedAverageCost4 同口径（不再 round4(value / qty) 传浮点）。
  let qtyS = toScaledBigInt(Math.max(0, Number(initialQty) || 0), 4);
  let valueS = qtyS * toScaledBigInt(Number(initialCost) || 0, 4);
  for (const entry of ordered) {
    const qty4 = toScaledBigInt(Number(entry.qty) || 0, 4);
    const rate4 = toScaledBigInt(Number(entry.unitRate) || 0, 4);
    if (qty4 <= 0n || rate4 <= 0n) continue;
    // 入库数量 = qty × unitRate（4 位定点 half-up）；折算单价 = unitPrice / unitRate（4 位定点 half-up）
    const addedS = divideBigIntHalfUp(qty4 * rate4, 10000n);
    if (addedS <= 0n) continue;
    const price4 = toScaledBigInt(Number(entry.unitPrice) || 0, 4);
    const unitBaseS = signedDivHalfUp(price4 * 10000n, rate4);
    qtyS += addedS;
    valueS += addedS * unitBaseS;
  }
  const costS = qtyS > 0n ? signedDivHalfUp(valueS, qtyS) : 0n;
  return { costPrice: scaledBigIntToNumber(costS, 4), purchasePrice: ordered.length ? divideRound4(Number(ordered.at(-1)!.unitPrice), Number(ordered.at(-1)!.unitRate)) : round4(initialCost) };
}

class PurchaseInventoryHistoryConflict extends Error {}
class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

type PurchaseRollbackItem = {
  id: string;
  lineNo: number;
  productId: string;
  variantId: string | null;
  productName?: string;
  qty: unknown;
  unitRate: unknown;
  unitPrice: unknown;
  inventoryQtyBefore: unknown;
  stockCostBefore: unknown;
  purchasePriceBefore: unknown;
};

type PurchaseRollbackPlan = {
  productId: string;
  variantId: string | null;
  qtyBefore: number;
  costBefore: number;
  purchasePriceBefore: number | null;
};

const stockKey = (productId: string, variantId: string | null) => `${productId}\u0000${variantId || ''}`;
/**
 * v2.1.93：明细行身份（商品 + 规格 + 单位 + 换算率）。无 `sensitive.purchasePrice` 权限时
 * 用它把原单的单价按行沿用回来——前端拿不到单价，回传的是空值/0，直接写库会把隐藏的进货价静默清零。
 */
const purchaseLineKey = (row: { productId: string; variantId?: string | null; unit?: string | null; unitRate?: unknown }) =>
  `${row.productId}|${row.variantId ?? ''}|${String(row.unit ?? '件').trim()}|${Number(row.unitRate ?? 1).toFixed(4)}`;
const sameQty = (a: number, b: number) => Math.abs(a - b) < 0.005;
const sameCost = (a: number, b: number) => Math.abs(a - b) < 0.00011;

/**
 * 仅允许对库存估值链尾的采购单做编辑/作废。后续流水存在时不重放已确认销售、盘点等历史；
 * 新订单使用明细快照精确恢复入库前数量/成本。旧数据若入库前数量非零且没有成本快照则 fail closed。
 */
async function buildPurchaseRollbackPlans(
  tx: Prisma.TransactionClient,
  orderId: string,
  items: PurchaseRollbackItem[],
): Promise<Map<string, PurchaseRollbackPlan>> {
  const grouped = new Map<string, PurchaseRollbackItem[]>();
  for (const item of items) {
    const key = stockKey(item.productId, item.variantId);
    grouped.set(key, [...(grouped.get(key) || []), item]);
  }

  const plans = new Map<string, PurchaseRollbackPlan>();
  for (const [key, group] of grouped) {
    const orderedItems = [...group].sort((a, b) => a.lineNo - b.lineNo);
    const first = orderedItems[0];
    const sourceLogs = await tx.inventoryLog.findMany({
      where: { bizId: orderId, bizType: InventoryBizType.PURCHASE, productId: first.productId, variantId: first.variantId },
      select: { createdAt: true, beforeQty: true, afterQty: true, changeQty: true, unitCost: true },
    });
    if (sourceLogs.length === 0) {
      throw new PurchaseInventoryHistoryConflict(`进货单商品“${first.productName || first.productId}”缺少原始入库流水，无法安全修改或作废`);
    }

    const latestSourceAt = sourceLogs.reduce((latest, row) => row.createdAt > latest ? row.createdAt : latest, sourceLogs[0].createdAt);
    const laterLog = await tx.inventoryLog.findFirst({
      where: {
        productId: first.productId,
        variantId: first.variantId,
        createdAt: { gte: latestSourceAt },
        OR: [{ bizId: null }, { bizId: { not: orderId } }],
      },
      select: { bizType: true, bizNo: true },
    });
    if (laterLog) {
      const doc = laterLog.bizNo ? `（${laterLog.bizNo}）` : '';
      throw new PurchaseInventoryHistoryConflict(`进货单入库后，商品“${first.productName || first.productId}”已有后续库存流水${doc}。为保护移动加权成本和已确认单据，不能修改或作废；请通过当前期间的采购退货/库存调整处理`);
    }

    const hasSnapshots = orderedItems.every((item) => item.inventoryQtyBefore != null && item.stockCostBefore != null && item.purchasePriceBefore != null);
    const hasAnySnapshots = orderedItems.some((item) => item.inventoryQtyBefore != null || item.stockCostBefore != null || item.purchasePriceBefore != null);
    let qtyBefore = 0;
    let costBefore = 0;
    let expectedQty = 0;
    let expectedCost = 0;

    let purchasePriceBefore: number | null = null;
    if (hasSnapshots) {
      qtyBefore = Number(orderedItems[0].inventoryQtyBefore);
      costBefore = Number(orderedItems[0].stockCostBefore);
      purchasePriceBefore = Number(orderedItems[0].purchasePriceBefore);
      expectedQty = qtyBefore;
      expectedCost = costBefore;
      for (const item of orderedItems) {
        const lineQtyBefore = Number(item.inventoryQtyBefore);
        const lineCostBefore = Number(item.stockCostBefore);
        if (!Number.isFinite(lineQtyBefore) || !Number.isFinite(lineCostBefore) || !Number.isFinite(Number(item.purchasePriceBefore)) || !sameQty(lineQtyBefore, expectedQty) || !sameCost(lineCostBefore, expectedCost)) {
          throw new PurchaseInventoryHistoryConflict(`进货单商品“${item.productId}”入库前成本快照与明细顺序不一致，无法安全修改或作废`);
        }
        const posting = calculatePurchaseInventoryPosting({ beforeQty: expectedQty, currentCost: expectedCost, qty: Number(item.qty), unitRate: Number(item.unitRate), unitPrice: Number(item.unitPrice) });
        expectedQty = posting.afterQty;
        expectedCost = posting.weightedCost;
      }
    } else {
      if (hasAnySnapshots) {
        throw new PurchaseInventoryHistoryConflict(`旧进货单商品“${first.productId}”成本快照不完整，无法安全修改或作废`);
      }
      const priorVoid = await tx.inventoryLog.findFirst({
        where: { bizId: orderId, bizType: InventoryBizType.PURCHASE_VOID, productId: first.productId, variantId: first.variantId },
        select: { id: true },
      });
      if (priorVoid || sourceLogs.length !== orderedItems.length) {
        throw new PurchaseInventoryHistoryConflict(`旧进货单商品“${first.productId}”存在无法区分的历史冲回记录，不能安全修改或作废`);
      }

      const legacyLogs = [...sourceLogs].sort((a, b) => Number(a.beforeQty) - Number(b.beforeQty));
      qtyBefore = Number(legacyLogs[0].beforeQty);
      if (!sameQty(qtyBefore, 0)) {
        throw new PurchaseInventoryHistoryConflict(`旧进货单商品“${first.productId}”入库前库存不为零且没有成本快照，无法精确恢复移动加权成本；请使用采购退货单处理`);
      }
      expectedQty = qtyBefore;
      expectedCost = 0;
      for (let index = 0; index < orderedItems.length; index += 1) {
        const item = orderedItems[index];
        const log = legacyLogs[index];
        const posting = calculatePurchaseInventoryPosting({ beforeQty: expectedQty, currentCost: expectedCost, qty: Number(item.qty), unitRate: Number(item.unitRate), unitPrice: Number(item.unitPrice) });
        if (!sameQty(Number(log.beforeQty), expectedQty) || !sameQty(Number(log.afterQty), posting.afterQty) || !sameQty(Number(log.changeQty), posting.addQty) || !sameCost(Number(log.unitCost), posting.unitBasePrice)) {
          throw new PurchaseInventoryHistoryConflict(`旧进货单商品“${first.productId}”入库流水与采购明细不匹配，无法安全修改或作废`);
        }
        expectedQty = posting.afterQty;
        expectedCost = posting.weightedCost;
      }
      costBefore = 0;
    }

    const currentRow = first.variantId
      ? await tx.productVariant.findUnique({ where: { id: first.variantId }, select: { stockQty: true } })
      : await tx.product.findUnique({ where: { id: first.productId }, select: { stockQty: true } });
    if (!currentRow || !sameQty(Number(currentRow.stockQty), expectedQty)) {
      throw new PurchaseInventoryHistoryConflict(`商品“${first.productId}”当前库存与进货入库流水不一致，不能安全修改或作废`);
    }
    if (!sourceLogs.some((row) => row.createdAt.getTime() === latestSourceAt.getTime() && sameQty(Number(row.afterQty), expectedQty))) {
      throw new PurchaseInventoryHistoryConflict(`进货单商品“${first.productId}”最新入库流水与成本快照不一致，不能安全修改或作废`);
    }

    plans.set(key, { productId: first.productId, variantId: first.variantId, qtyBefore, costBefore, purchasePriceBefore });
  }
  return plans;
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const order = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: {
      items: { orderBy: { lineNo: 'asc' }, include: { product: { select: { name: true, spec: true, skuCode: true, barcode: true, brand: true, category: true, supplierName: true, weight: true, origin: true, taxCode: true, images: true, customAttrs: true, hasMultiSpec: true, primaryUnit: true, multiUnits: true, purchasePrice: true, variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } } } } },
      supplier: { select: { name: true } },
      account: { select: { id: true, name: true } },
    },
  });
  if (!order) return NextResponse.json({ error: '进货单不存在' }, { status: 404 });

  const syncedOrder = {
    ...order,
    supplierName: order.supplier?.name || order.supplierName,
    items: (order.items || []).map((it) => {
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
  };
  return NextResponse.json(serializeForRole({ order: syncedOrder }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
}

const updatePurchaseSchema = z.object({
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
  expectedUpdatedAt: z.string().optional().nullable(),
  forceOverwrite: z.boolean().optional(),
});

/**
 * 修改进货单（在单个数据库事务中精确回滚原单库存、供应商应付欠款与付款流水，再按新单重新入库）
 */
export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.edit');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  // v2.1.90：无 sensitive.customerAddress 权限时，备注一律保留数据库旧值（前端看到的是脱敏空值）
  const canWritePurchaseRemark = hasPermission(auth.user, 'sensitive.customerAddress');
  // v2.1.93：无 sensitive.purchasePrice 权限时接口返回里没有明细单价（`unitPrice` / `amount` 被剔除），
  // 前端改单回传的单价只会是空值或 0。旧代码照单全收 → 一张 ¥1,000 的进货单被改成 ¥0，应付与库存成本一起被清零。
  // 这里按行沿用原单单价：单价不是本次请求能改的字段，无法确定原价的行（新增行、改了单位/换算率）直接拒绝。
  const canWritePurchaseUnitPrice = hasPermission(auth.user, 'sensitive.purchasePrice');

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updatePurchaseSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '进货单参数错误' }, { status: 400 });
  }

  const d = parsed.data;
  const ip = getClientIp(req);

  const expectedUpdatedAt = (d.expectedUpdatedAt || '').trim();
  const forceOverwrite = d.forceOverwrite === true;
  if (!forceOverwrite && !expectedUpdatedAt) return NextResponse.json({ error: '改单必须提供有效的 expectedUpdatedAt；如需覆盖并发修改请明确设置 forceOverwrite' }, { status: 400 });
  if (!forceOverwrite && Number.isNaN(Date.parse(expectedUpdatedAt))) return NextResponse.json({ error: 'expectedUpdatedAt 无效' }, { status: 400 });

  try {
    const txResult = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`;
      const existing = await tx.purchaseOrder.findUnique({
        where: { id },
        include: {
          items: {
            orderBy: { lineNo: 'asc' },
            include: {
              product: {
                select: {
                  barcode: true,
                  brand: true,
                  category: true,
                  supplierName: true,
                  weight: true,
                  origin: true,
                  taxCode: true,
                  customAttrs: true,
                  hasMultiSpec: true,
                  primaryUnit: true,
                  multiUnits: true,
                  purchasePrice: true,
                  variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
                },
              },
            },
          },
          supplier: true,
          account: true,
        },
      });
      if (!existing) throw new NotFoundError('进货单不存在');
      if (existing.status === OrderStatus.VOIDED) throw new Error('已作废的进货单不可修改');
      if (await tx.purchaseReturn.count({ where: { sourcePurchaseOrderId: existing.id, status: { not: OrderStatus.VOIDED } } })) throw new Error('该进货单已有有效退货，不能修改');
      // v2.1.86：本单还可能是「别人退货单的 FIFO 冲抵对象」——对同供应商另一张进货单退货时，
      // 冲减的是供应商应付，按日期最早的未付单据逐张分摊（purchaseReturnDebtAllocation）。
      // 这些分摊已经把本单的 payableAmount/unpaidAmount 改小，本单再改单会按新明细重算应付，
      // 把分摊抹掉，而退货单作废时又会把 allocation.amount 加回来 —— 应付账款凭空多出一笔。
      // 上面那条只看 sourcePurchaseOrderId 的校验查不到这种「他单退货冲本单」的关系。
      if (await hasActivePurchaseReturnOffset(tx, existing.id)) throw new Error(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE);
      const existingAllocations = await tx.paymentAllocation.count({ where: { purchaseOrderId: existing.id } });
      if (existingAllocations > 0) throw new Error('该单已有按单付款核销，请先作废或调整相关付款单后再改单');

      const actualUpdatedAt = existing.updatedAt.toISOString();
      if (!forceOverwrite && expectedUpdatedAt !== actualUpdatedAt) {
        return { conflict: true as const, latestUpdatedAt: actualUpdatedAt, latestOrder: existing };
      }

      // 1. 按统一锁序锁定：主单据（上面已锁）→ suppliers → products → product_variants → fund_accounts
      await lockSuppliers(tx, [existing.supplierId, d.supplierId]);
      const newSup = await tx.supplier.findUnique({ where: { id: d.supplierId } });
      if (!newSup) throw new Error('所选供应商不存在');
      // v2.1.93：切供应商时要把原单未付应付从**原**供应商账上冲回（见下面 oldUnpaid 那段），
      // 原供应商已软删除时这一步就是把应付写回一份列表里看不见的档案——作废有 voidPartyBlockReason 闸门，
      // 改单不能成为绕过去的入口。旧代码只读新供应商的 isActive，于是换个供应商就能冲掉已删除档案的应付。
      const oldSup = existing.supplierId === d.supplierId
        ? newSup
        : await tx.supplier.findUnique({ where: { id: existing.supplierId }, select: { isActive: true } });
      // v2.1.88：已软删除（is_active = false）的供应商不能再成为任何单据的往来方——
      // 旧代码只校验存在性，改单可以把进货单换到一个已删除的供应商名下，应付又挂回一份已失效的档案。
      // 供应商不变时不拦（历史单据仍可编辑）。
      if (d.supplierId !== existing.supplierId) {
        const supplierSwitchBlockReason = purchaseSupplierSwitchBlockReason({ isActive: newSup.isActive });
        if (supplierSwitchBlockReason) throw new Error(supplierSwitchBlockReason);
        const oldUnpaidForSwitch = round2(Number(existing.unpaidAmount));
        const oldSupplierBlockReason = editPartyBalanceBlockReason('supplier', oldSup, round2(-oldUnpaidForSwitch));
        if (oldSupplierBlockReason) throw new Error(oldSupplierBlockReason);
      }

      const allProdIds = sortedUniqueIds([
        ...existing.items.map((i) => i.productId),
        ...d.items.map((i) => i.productId),
      ]);
      await lockProducts(tx, allProdIds);
      const productStates = new Map<string, boolean>();
      // v2.1.91：一并读 `is_active`，用于拦截「本次改单新增的已软删除商品」（历史行保持兼容）。
      const productActive = new Map<string, { isActive: boolean; name: string }>();
      for (const pid of allProdIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; name: string; has_multi_spec: boolean; is_active: boolean }>>`
          SELECT id, name, has_multi_spec, is_active FROM products WHERE id = ${pid}
        `;
        if (rows[0]) {
          productStates.set(pid, rows[0].has_multi_spec);
          productActive.set(pid, { isActive: rows[0].is_active, name: decryptField(rows[0].name) ?? pid });
        }
      }
      const originalProductIds = new Set(existing.items.map((item) => item.productId));
      for (const pid of allProdIds) {
        if (originalProductIds.has(pid)) continue;
        const state = productActive.get(pid);
        if (state && state.isActive === false) {
          throw new Error(`商品「${state.name}」已停用或删除，请先恢复档案后再加入单据`);
        }
      }
      const unitProducts = await tx.product.findMany({
        where: { id: { in: allProdIds } },
        select: {
          id: true, name: true, spec: true, skuCode: true, primaryUnit: true, multiUnits: true, barcode: true,
          purchasePrice: true, retailPrice: true, wholesalePrice: true,
          variants: { select: { id: true, skuCode: true, barcode: true, specName: true, image: true, taxCode: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, subPrices: true } },
        },
      });
      const unitProductMap = new Map(unitProducts.map((product) => [product.id, product]));
      const unitSettings = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { enableMultiUnit: true } });

      const variantIds = sortedUniqueIds([
        ...existing.items.map((item) => item.variantId),
        ...d.items.map((item) => item.variantId),
      ]);
      await lockProductVariants(tx, variantIds);
      const variantMap = new Map<string, { productId: string; specName: string; stockQty: number; purchasePrice: number; initialCost: number; isDisabled: boolean }>();
      for (const variantId of variantIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; product_id: string; spec_name: string; stock_qty: number; purchase_price: number; initial_cost: number; is_disabled: boolean }>>`
          SELECT id, product_id, spec_name, stock_qty::float8 AS stock_qty, purchase_price::float8 AS purchase_price, initial_cost::float8 AS initial_cost, is_disabled
          FROM product_variants WHERE id = ${variantId}
        `;
        if (rows[0]) variantMap.set(variantId, { productId: rows[0].product_id, specName: decryptField(rows[0].spec_name) ?? '', stockQty: rows[0].stock_qty, purchasePrice: rows[0].purchase_price, initialCost: rows[0].initial_cost, isDisabled: rows[0].is_disabled });
      }

      // v2.1.81：资金账户——旧流水涉及账户与新账户合并去重后按 id 升序一次锁齐（在 products/product_variants 之后）。
      // 旧代码先逐账户锁旧流水、后面才单独锁新账户，两单互相等待时会死锁。
      const oldFlows = await tx.fundFlow.findMany({
        where: { purchaseOrderId: existing.id, status: { not: OrderStatus.VOIDED } },
      });
      let accountId = d.accountId || null;
      if (round2(d.paidAmount) > 0 && !accountId) {
        const defaultAccount = await tx.fundAccount.findFirst({ where: { isDefault: true, isActive: true }, select: { id: true } });
        accountId = defaultAccount?.id ?? null;
      }
      const lockedAccountIds = await lockFundAccounts(tx, [...oldFlows.map((flow) => flow.accountId), accountId]);
      const lockedAccounts = lockedAccountIds.length
        ? await tx.fundAccount.findMany({ where: { id: { in: lockedAccountIds } }, select: { id: true, name: true, isActive: true, balance: true } })
        : [];
      const lockedAccountById = new Map(lockedAccounts.map((account) => [account.id, account]));
      if (accountId && !lockedAccountById.has(accountId)) {
        throw new Error('所选结算账户不存在');
      }
      const rollbackPlans = await buildPurchaseRollbackPlans(tx, existing.id, existing.items);
      // v2.1.93：原单每行单价（按 商品+规格+单位+换算率 定位），供无进货价权限的改单沿用。
      // 旧实现是 Map<string, number>，同一 key 在原单里出现多行且单价不同时只留第一行，并给后续所有
      // 对应行复用同一价格：无 sensitive.purchasePrice 权限的员工改单后，行金额与单据应付会被静默改写。
      // 这里按出现顺序把每行原单价整列存下来，逐行消费。
      const existingUnitPricesByLine = new Map<string, number[]>();
      for (const item of existing.items) {
        const key = purchaseLineKey(item);
        const queue = existingUnitPricesByLine.get(key) ?? [];
        queue.push(round2(Number(item.unitPrice)));
        existingUnitPricesByLine.set(key, queue);
      }
      // 同一 key 多行且单价不同时，新明细必须与原单行数一一对应，否则就是歧义，直接拒绝改单
      const plannedLineCountByKey = new Map<string, number>();
      for (const row of d.items) {
        const key = purchaseLineKey(row);
        plannedLineCountByKey.set(key, (plannedLineCountByKey.get(key) ?? 0) + 1);
      }
      if (!canWritePurchaseUnitPrice) {
        for (const [key, count] of plannedLineCountByKey) {
          const prices = existingUnitPricesByLine.get(key);
          if (!prices) continue; // 缺失的 key 由下面逐行校验给出更具体的提示
          if (new Set(prices).size > 1 && count !== prices.length) {
            throw new Error(`同一商品在同一单位下原单有 ${prices.length} 行不同单价，本次改单对应 ${count} 行，无法确定每行应沿用的进货单价，请联系管理员授予「查看进货价」权限后再改单`);
          }
        }
      }
      // 本次改单新增的规格不能是已停用规格（原单已有规格即使已停用也允许保留，不堵存量单据改单）
      const originalVariantIds = new Set(existing.items.map((item) => item.variantId).filter((id): id is string => Boolean(id)));
      for (const [idx, row] of d.items.entries()) {
        const multi = productStates.get(row.productId);
        if (multi === undefined) throw new Error(`第 ${idx + 1} 行商品不存在`);
        if (multi && !row.variantId) throw new Error(`第 ${idx + 1} 行是多规格商品，必须选择具体规格后入库`);
        if (!multi && row.variantId) throw new Error(`第 ${idx + 1} 行单规格商品不能关联多规格变体`);
        if (row.variantId && variantMap.get(row.variantId)?.productId !== row.productId) throw new Error(`第 ${idx + 1} 行商品与所选规格不匹配`);
        if (row.variantId && !originalVariantIds.has(row.variantId) && variantMap.get(row.variantId)?.isDisabled) {
          throw new Error(`第 ${idx + 1} 行商品规格「${variantMap.get(row.variantId)?.specName}」已停用，请先启用后再加入单据`);
        }
        const unitProduct = unitProductMap.get(row.productId);
        if (!unitProduct) throw new Error(`第 ${idx + 1} 行商品单位配置不存在`);
        const unitVariant = row.variantId ? unitProduct.variants.find((variant) => variant.id === row.variantId) : null;
        const oldUnitLine = existing.items.find((item) =>
          item.productId === row.productId && (item.variantId || null) === (row.variantId || null) &&
          item.unit === row.unit && Math.abs(Number(item.unitRate || 1) - Number(row.unitRate || 1)) < 0.0001
        );
        // v2.1.93：无权查看进货价时只能「原样带过」已有单价，新增行或改单位没有原价可沿用
        if (!canWritePurchaseUnitPrice && !existingUnitPricesByLine.has(purchaseLineKey(row))) {
          throw new Error(`第 ${idx + 1} 行没有可沿用的进货单价（新增明细或修改了单位），请联系管理员授予「查看进货价」权限后再改单`);
        }
        assertConfiguredOrderUnit(
          unitProduct,
          unitVariant,
          row.unit,
          row.unitRate,
          unitSettings?.enableMultiUnit ?? true,
          oldUnitLine ? { unit: oldUnitLine.unit, rate: Number(oldUnitLine.unitRate || 1) } : undefined
        );
      }

      // v2.2.73：禁止负库存时按「改单后净库存（当前库存 - 原单总入库 + 新单总入库）」判定，
      // 避免库存已部分售出但改单增加/保持足够入库量时被中间回冲步骤误拦。
      const stockSettings = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
      const allowNegativeStock = stockSettings?.allowNegativeStock ?? true;
      if (!allowNegativeStock) {
        const oldVariantSub = new Map<string, number>();
        const oldProductSub = new Map<string, { qty: number; name: string }>();
        for (const oldItem of existing.items) {
          const subQty = round2(Number(oldItem.qty) * Number(oldItem.unitRate));
          if (oldItem.variantId) {
            oldVariantSub.set(oldItem.variantId, round2((oldVariantSub.get(oldItem.variantId) ?? 0) + subQty));
          } else {
            const prev = oldProductSub.get(oldItem.productId);
            oldProductSub.set(oldItem.productId, { qty: round2((prev?.qty ?? 0) + subQty), name: oldItem.productName });
          }
        }
        const newVariantAdd = new Map<string, number>();
        const newProductAdd = new Map<string, number>();
        for (const row of d.items) {
          const addQty = round2(Number(row.qty) * Number(row.unitRate));
          if (row.variantId) {
            newVariantAdd.set(row.variantId, round2((newVariantAdd.get(row.variantId) ?? 0) + addQty));
          } else {
            newProductAdd.set(row.productId, round2((newProductAdd.get(row.productId) ?? 0) + addQty));
          }
        }
        for (const [variantId, subQty] of oldVariantSub) {
          const variant = variantMap.get(variantId);
          if (!variant) continue;
          const netAfter = round2(variant.stockQty - subQty + (newVariantAdd.get(variantId) ?? 0));
          if (hasForbiddenNegativeStock([netAfter], allowNegativeStock)) {
            throw new Error(`规格“${variant.specName}”库存不足，不能改单`);
          }
        }
        for (const [productId, { qty: subQty, name }] of oldProductSub) {
          const prod = await tx.product.findUnique({ where: { id: productId }, select: { stockQty: true } });
          if (!prod) continue;
          const netAfter = round2(Number(prod.stockQty) - subQty + (newProductAdd.get(productId) ?? 0));
          if (hasForbiddenNegativeStock([netAfter], allowNegativeStock)) {
            throw new Error(`商品“${name}”库存不足，不能改单`);
          }
        }
      }
      // 2. 精确回滚原单库存
      for (const oldItem of existing.items) {
        if (productStates.get(oldItem.productId) && !oldItem.variantId) throw new Error(`原单商品“${oldItem.productName}”已是多规格商品但历史明细无规格编号，无法安全回滚`);
        if (oldItem.variantId) {
          const variant = variantMap.get(oldItem.variantId);
          if (!variant) throw new Error(`原单商品规格不存在，无法安全回滚：${oldItem.variantId}`);
          const beforeQty = variant.stockQty;
          const subQty = round2(Number(oldItem.qty) * Number(oldItem.unitRate));
          const afterQty = round2(beforeQty - subQty);
          if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${variant.specName || oldItem.productName}”回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
          await tx.productVariant.update({ where: { id: oldItem.variantId }, data: { stockQty: afterQty } });
          variantMap.set(oldItem.variantId, { ...variant, stockQty: afterQty });
          await tx.inventoryLog.create({ data: { productId: oldItem.productId, variantId: oldItem.variantId, changeQty: -subQty, beforeQty, afterQty, unitCost: Number(variant.initialCost || variant.purchasePrice), bizType: InventoryBizType.PURCHASE_VOID, bizId: existing.id, bizNo: existing.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `改单回滚原规格入库 (${existing.orderNo})` } });
          const variants = await tx.productVariant.findMany({ where: { productId: oldItem.productId }, select: { stockQty: true } });
          const totalStock = sumMoney(variants.map((v) => v.stockQty));
          if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${oldItem.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
          await tx.product.update({ where: { id: oldItem.productId }, data: { stockQty: totalStock } });
          continue;
        }
        const prod = await tx.product.findUnique({ where: { id: oldItem.productId }, select: { stockQty: true, costPrice: true } });
        if (!prod) continue;
        const beforeQty = Number(prod.stockQty);
        const subQty = round2(Number(oldItem.qty) * Number(oldItem.unitRate));
        const afterQty = round2(beforeQty - subQty);
        if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`商品“${oldItem.productName}”回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
        await tx.product.update({
          where: { id: oldItem.productId },
          data: { stockQty: afterQty },
        });
        await tx.inventoryLog.create({
          data: {
            productId: oldItem.productId,
            changeQty: -subQty,
            beforeQty,
            afterQty,
            unitCost: Number(prod.costPrice),
            bizType: InventoryBizType.PURCHASE_VOID,
            bizId: existing.id,
            bizNo: existing.orderNo,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: `修改进货单 ${existing.orderNo} 回滚原入库`,
          },
        });
      }

      // 恢复原单入库前的移动加权成本与规格采购价；仅数量回减会让后续采购继续沿用错误成本。
      for (const plan of rollbackPlans.values()) {
        if (plan.variantId) {
          const variant = variantMap.get(plan.variantId);
          if (!variant) throw new Error(`原单商品规格不存在，无法恢复成本：${plan.variantId}`);
          const data = { stockQty: plan.qtyBefore, initialCost: plan.costBefore, ...(plan.purchasePriceBefore === null ? {} : { purchasePrice: plan.purchasePriceBefore }) };
          await tx.productVariant.update({ where: { id: plan.variantId }, data });
          variantMap.set(plan.variantId, { ...variant, ...data });
        } else {
          await tx.product.update({ where: { id: plan.productId }, data: { stockQty: plan.qtyBefore, costPrice: plan.costBefore, ...(plan.purchasePriceBefore === null ? {} : { purchasePrice: plan.purchasePriceBefore }) } });
        }
      }
      const variantProductIds = [...new Set([...rollbackPlans.values()].filter((plan) => plan.variantId).map((plan) => plan.productId))];
      for (const productId of variantProductIds) {
        const variants = await tx.productVariant.findMany({ where: { productId }, select: { stockQty: true, initialCost: true, purchasePrice: true } });
        const totalStock = sumMoney(variants.map((variant) => variant.stockQty));
        if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${productActive.get(productId)?.name || productId}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
        // v2.1.99：回滚后的父商品成本只对正库存规格加权（负库存规格会把分母拉小/拉负），
        // 全部规格均无正库存时回退为 0，与旧口径一致。
        await tx.product.update({ where: { id: productId }, data: { stockQty: totalStock, costPrice: calculateWeightedVariantCost4(variants, 0) } });
      }

      // 3. 回滚原供应商应付欠款与原随单付款流水
      const oldUnpaid = round2(Number(existing.unpaidAmount));
      if (oldUnpaid > 0) {
        const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${existing.supplierId}`;
        if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) - oldUnpaid), MAX_DECIMAL_12_2)) {
          throw new Error(`改单回滚后供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
        await tx.supplier.update({
          where: { id: existing.supplierId },
          data: { payableBalance: { decrement: oldUnpaid } },
        });
      }
      // 账户行已在统一锁序里锁齐（见上面的 lockFundAccounts），先校验回滚后余额上限再更新
      const rollbackAccBal = new Map<string, number>();
      for (const fl of oldFlows) {
        if (fl.direction === FundDirection.OUT) {
          const acc = lockedAccountById.get(fl.accountId);
          if (acc) {
            const cur = rollbackAccBal.get(fl.accountId) ?? Number(acc.balance);
            const next = round2(cur + Number(fl.amount));
            if (exceedsDecimalLimit(next, MAX_DECIMAL_12_2)) {
              throw new Error(`资金账户「${acc.name}」回滚后余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
            }
            rollbackAccBal.set(fl.accountId, next);
          }
        }
      }
      for (const fl of oldFlows) {
        await tx.fundAccount.update({
          where: { id: fl.accountId },
          data: {
            balance: fl.direction === FundDirection.OUT
              ? { increment: Number(fl.amount) }
              : { decrement: Number(fl.amount) },
          },
        });
        await tx.fundFlow.update({
          where: { id: fl.id },
          data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
        });
      }

      // 4. 写入新明细并重新计算入库、加权成本与应付账款
      // v2.1.90：无 sensitive.customerAddress 权限时，明细备注沿用原明细（按 商品+规格 依次匹配），新增行置 null。
      const preservedPurchaseRemarks = new Map<string, string[]>();
      for (const item of existing.items) {
        const key = `${item.productId}|${item.variantId ?? ''}`;
        const queue = preservedPurchaseRemarks.get(key) ?? [];
        if (item.remark) queue.push(item.remark);
        preservedPurchaseRemarks.set(key, queue);
      }
      const takePreservedPurchaseRemark = (row: { productId?: string | null; variantId?: string | null }) => {
        const queue = preservedPurchaseRemarks.get(`${row.productId ?? ''}|${row.variantId ?? ''}`);
        return queue && queue.length > 0 ? queue.shift()! : null;
      };
      // v2.1.93：行金额与单据合计的 Decimal(12,2) 上限校验（同 POST /api/purchases）
      // v2.1.93：无权限时按原单行序逐个取回原单价（同 key 单价一致则复用，不一致则一一对应）
      const consumedUnitPriceCount = new Map<string, number>();
      const takeExistingUnitPrice = (row: { productId: string; variantId?: string | null; unit?: string | null; unitRate?: unknown }, idx: number) => {
        const key = purchaseLineKey(row);
        const prices = existingUnitPricesByLine.get(key);
        if (!prices || prices.length === 0) {
          throw new Error(`第 ${idx + 1} 行没有可沿用的进货单价（新增明细或修改了单位），请联系管理员授予「查看进货价」权限后再改单`);
        }
        if (new Set(prices).size === 1) return prices[0];
        const seen = consumedUnitPriceCount.get(key) ?? 0;
        consumedUnitPriceCount.set(key, seen + 1);
        const price = prices[seen];
        if (price === undefined) {
          throw new Error(`第 ${idx + 1} 行原单没有对应的进货单价行，无法沿用，请联系管理员授予「查看进货价」权限后再改单`);
        }
        return price;
      };
      const itemsData = d.items.map((row, idx) => {
        // v2.2.16：先规整 qty，拦截四舍五入后入库数量为 0 的极小值并确保行金额与落库数量一致
        const qty = round2(row.qty);
        if (qty <= 0) throw new Error(`第 ${idx + 1} 行数量必须大于 0`);
        const baseQty = round2(qty * row.unitRate);
        if (baseQty <= 0) throw new Error(`第 ${idx + 1} 行换算后入库数量必须大于 0`);
        const unitPrice = canWritePurchaseUnitPrice ? round2(row.unitPrice) : round2(takeExistingUnitPrice(row, idx));
        const amount = round2(qty * unitPrice);
        assertLineAmountWithinLimit(amount, idx + 1);
        assertQtyWithinLimit(baseQty, `第 ${idx + 1} 行换算后入库数量`);
        // v2.2.78（M4）：进货明细一律以库内真实商品名称/规格/货号覆盖快照字段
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
          remark: canWritePurchaseRemark ? (row.remark || null) : takePreservedPurchaseRemark(row),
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
      // v2.1.91：供应商未切换时不拦历史单据，但本次改单会按「回滚原应付 + 新单挂账」重写该供应商的
      // payable_balance；供应商已软删除时这就是绕过作废闸门把余额写回已删除档案的入口。
      // 只在净变动超过 0.005 时拦（全现结、金额不变的单据照常改数量与备注）。
      if (newSup.id === existing.supplierId) {
        const partyBlockReason = editPartyBalanceBlockReason('supplier', { isActive: newSup.isActive }, round2(-oldUnpaid + unpaidAmount));
        if (partyBlockReason) throw new Error(partyBlockReason);
      }
      const orderDate = d.orderDate ? parseBusinessDate(d.orderDate) : existing.orderDate;

      if (round2(paidAmount) > 0) {
        if (!accountId) throw new Error('存在实付金额时必须选择有效的结算账户');
        const lockedAccount = lockedAccountById.get(accountId);
        if (!lockedAccount?.isActive) throw new Error('所选结算账户不存在或已停用');
        // 旧流水回滚已在上面写入同一事务：用锁定时的余额 + 回滚净额得到回滚后余额，再扣本次实付
        const rollbackDelta = sumMoney(
          oldFlows
            .filter((flow) => flow.accountId === accountId)
            .map((flow) => (flow.direction === FundDirection.OUT ? Number(flow.amount) : -Number(flow.amount)))
        );
        const balanceAfterRollback = round2(Number(lockedAccount.balance) + rollbackDelta);
        if (round2(balanceAfterRollback - paidAmount) < 0) throw new Error('实付金额超过锁定后的账户可用余额');
      }

      await tx.purchaseOrderItem.deleteMany({ where: { orderId: existing.id } });

      const saved = await tx.purchaseOrder.update({
        where: { id: existing.id },
        data: {
          orderDate,
          supplierId: newSup.id,
          supplierName: newSup.name,
          totalQty,
          payableAmount,
          paidAmount,
          unpaidAmount,
          paymentStatus,
          accountId,
          remark: canWritePurchaseRemark ? (d.remark || null) : (existing.remark || null),
          items: { create: itemsData },
        },
        include: { items: { orderBy: { lineNo: 'asc' }, include: { product: { select: { barcode: true, brand: true, category: true, supplierName: true, weight: true, origin: true, taxCode: true, images: true, customAttrs: true, hasMultiSpec: true, variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } } } } }, account: { select: { id: true, name: true } } },
      });

      for (const item of itemsData) {
        if (item.variantId) {
          const variant = variantMap.get(item.variantId);
          if (!variant) throw new Error(`商品规格不存在：${item.variantId}`);
          const beforeQty = variant.stockQty;
          const addQty = round2(item.qty * item.unitRate);
          const afterQty = round2(beforeQty + addQty);
          const currentCost = variant.initialCost || variant.purchasePrice;
          const posting = calculatePurchaseInventoryPosting({ beforeQty, currentCost, qty: item.qty, unitRate: item.unitRate, unitPrice: item.unitPrice });
          // v2.1.98：写入 product_variants / products / inventory_logs 前统一拦 afterQty、折算单价与加权成本上限
          assertPurchasePostingWithinLimit(item.productName, posting);
          await tx.purchaseOrderItem.update({ where: { id: saved.items[item.lineNo - 1].id }, data: { inventoryQtyBefore: beforeQty, stockCostBefore: currentCost, purchasePriceBefore: variant.purchasePrice } });
          await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty, purchasePrice: posting.unitBasePrice, initialCost: posting.weightedCost } });
          variantMap.set(item.variantId, { ...variant, stockQty: afterQty, purchasePrice: posting.unitBasePrice, initialCost: posting.weightedCost });
          const variants = await tx.productVariant.findMany({ where: { productId: item.productId }, select: { stockQty: true, initialCost: true, purchasePrice: true } });
          const totalStock = sumMoney(variants.map((v) => v.stockQty));
          if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${item.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
          // v2.1.99：只对正库存规格加权；全部无正库存时回退为本次移动加权成本 posting.weightedCost
          await tx.product.update({ where: { id: item.productId }, data: { stockQty: totalStock, costPrice: calculateWeightedVariantCost4(variants, posting.weightedCost), purchasePrice: posting.unitBasePrice } });
          // Former calculation used round2(item.unitPrice / item.unitRate); posting now retains 4-decimal unit cost.
          const unitBasePrice = posting.unitBasePrice;
          await tx.inventoryLog.create({ data: { productId: item.productId, variantId: item.variantId, changeQty: addQty, beforeQty, afterQty, unitCost: unitBasePrice, bizType: InventoryBizType.PURCHASE, bizId: saved.id, bizNo: saved.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `改单后规格入库 (${newSup.name})` } });
          continue;
        }
        const prod = await tx.product.findUnique({ where: { id: item.productId }, select: { stockQty: true, costPrice: true, purchasePrice: true } });
        if (!prod) continue;
        const beforeQty = Number(prod.stockQty);
        const addQty = round2(item.qty * item.unitRate);
        const afterQty = round2(beforeQty + addQty);
        const currentCost = Number(prod.costPrice || prod.purchasePrice);
        const posting = calculatePurchaseInventoryPosting({ beforeQty, currentCost, qty: item.qty, unitRate: item.unitRate, unitPrice: item.unitPrice });
        assertPurchasePostingWithinLimit(item.productName, posting);
        await tx.purchaseOrderItem.update({ where: { id: saved.items[item.lineNo - 1].id }, data: { inventoryQtyBefore: beforeQty, stockCostBefore: currentCost, purchasePriceBefore: Number(prod.purchasePrice) } });
        await tx.product.update({ where: { id: item.productId }, data: { stockQty: afterQty, costPrice: posting.weightedCost, purchasePrice: posting.unitBasePrice } });
        await tx.inventoryLog.create({
          data: { productId: item.productId, changeQty: addQty, beforeQty, afterQty, unitCost: posting.unitBasePrice,
            bizType: InventoryBizType.PURCHASE, bizId: saved.id, bizNo: saved.orderNo,
            operatorId: auth.user.userId, operatorName: auth.user.name, remark: `修改进货单重新入库 (${newSup.name})` },
        });
      }

      if (unpaidAmount > 0) {
        const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${newSup.id}`;
        if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) + unpaidAmount), MAX_DECIMAL_12_2)) {
          throw new Error(`改单后供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
        await tx.supplier.update({
          where: { id: newSup.id },
          data: { payableBalance: { increment: unpaidAmount } },
        });
      }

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
            supplierId: newSup.id,
            purchaseOrderId: saved.id,
            bizDate: orderDate,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: `进货单 ${saved.orderNo} 修改后付款`,
          },
        });
      }

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'PURCHASE_EDIT',
          entityType: 'PurchaseOrder',
          entityId: saved.id,
          ipAddress: ip,
          summary: `修改进货单 ${saved.orderNo}（供应商:${newSup.name}，应付:¥${payableAmount}，实付:¥${paidAmount}）${forceOverwrite ? '（强制覆盖并发冲突版本）' : ''}`,
        },
        tx
      );

      return { conflict: false as const, order: saved };
    });

    if (txResult.conflict) {
      return NextResponse.json(
        {
          error: '该进货单已被其他设备或人员修改，为防止覆盖对方修改已拦截本次保存',
          conflict: true,
          latestUpdatedAt: txResult.latestUpdatedAt,
          latestOrder: serializeForRole(txResult.latestOrder, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS),
        },
        { status: 409 }
      );
    }

    void dispatchTenantNotification(auth.user.tenantSchema, 'purchase_updated', {
      docNo: txResult.order.orderNo, amount: txResult.order.payableAmount, operator: auth.user.name,
    });
    return NextResponse.json(serializeForRole({ order: txResult.order }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
  } catch (err) {
    if (err instanceof NotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    return NextResponse.json({ error: safeErrorMessage(err, '修改进货单失败') }, { status: 400 });
  }
}

/**
 * 作废进货单（事务内回滚库存、供应商应付欠款与随单付款资金流水）
 */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.void');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  if (body.action !== 'void') {
    return NextResponse.json({ error: '不支持的操作' }, { status: 400 });
  }

  const ip = getClientIp(req);

  try {
    const voided = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`;
      const existing = await tx.purchaseOrder.findUnique({
        where: { id },
        include: { items: true },
      });
      if (!existing) throw new NotFoundError('进货单不存在');
      if (existing.status === OrderStatus.VOIDED) throw new Error('该进货单已作废');
      if (await tx.purchaseReturn.count({ where: { sourcePurchaseOrderId: existing.id, status: { not: OrderStatus.VOIDED } } })) throw new Error('该进货单已有有效退货，不能作废');
      // v2.1.86：同改单——本单若已被别的采购退货单 FIFO 冲抵过应付，作废会按「已被冲小的」
      // unpaidAmount 回减供应商应付，而退货单里仍留着指向本单的 allocation，日后作废退货单又会
      // 把 allocation.amount 加回本单与供应商——同一笔钱减一次、补一次，账就不平了。
      if (await hasActivePurchaseReturnOffset(tx, existing.id)) throw new Error(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE);
      const existingAllocations = await tx.paymentAllocation.count({ where: { purchaseOrderId: existing.id } });
      if (existingAllocations > 0) throw new Error('该单已有按单付款核销，请先作废相关付款单后再作废进货单');

      await lockSuppliers(tx, [existing.supplierId]);
      // v2.1.90：作废会按本单未付金额回减供应商应付；供应商已软删除且本次确实会改动余额时拒绝
      const lockedSupplier = await tx.supplier.findUnique({ where: { id: existing.supplierId }, select: { isActive: true } });
      const voidPartyBlock = voidPartyBlockReason('supplier', lockedSupplier, -round2(Number(existing.unpaidAmount)));
      if (voidPartyBlock) throw new Error(voidPartyBlock);
      const prodIds = sortedUniqueIds(existing.items.map((i) => i.productId));
      await lockProducts(tx, prodIds);
      const productStates = new Map<string, boolean>();
      for (const pid of prodIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; has_multi_spec: boolean }>>`
          SELECT id, has_multi_spec FROM products WHERE id = ${pid}
        `;
        if (rows[0]) productStates.set(pid, rows[0].has_multi_spec);
      }
      const voidVariantIds = sortedUniqueIds(existing.items.map((item) => item.variantId));
      await lockProductVariants(tx, voidVariantIds);
      const variantMap = new Map<string, { productId: string; stockQty: number; purchasePrice: number; initialCost: number }>();
      for (const variantId of voidVariantIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; product_id: string; stock_qty: number; purchase_price: number; initial_cost: number }>>`
          SELECT id, product_id, stock_qty::float8 AS stock_qty, purchase_price::float8 AS purchase_price, initial_cost::float8 AS initial_cost
          FROM product_variants WHERE id = ${variantId}
        `;
        if (rows[0]) variantMap.set(variantId, { productId: rows[0].product_id, stockQty: rows[0].stock_qty, purchasePrice: rows[0].purchase_price, initialCost: rows[0].initial_cost });
      }
      const rollbackPlans = await buildPurchaseRollbackPlans(tx, existing.id, existing.items);

      const stockSettings = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
      const allowNegativeStock = stockSettings?.allowNegativeStock ?? true;
      for (const item of existing.items) {
        if (productStates.get(item.productId) && !item.variantId) throw new Error(`原单商品“${item.productName}”已是多规格商品但历史明细无规格编号，无法安全回滚`);
        if (item.variantId) {
          const variant = variantMap.get(item.variantId);
          if (!variant || variant.productId !== item.productId) throw new Error(`进货单规格关联已失效，无法安全作废：${item.variantId}`);
          const beforeQty = variant.stockQty;
          const subQty = round2(Number(item.qty) * Number(item.unitRate));
          const afterQty = round2(beforeQty - subQty);
          if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${item.spec || item.productName}”作废回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
          if (hasForbiddenNegativeStock([afterQty], allowNegativeStock)) throw new Error(`规格库存不足，不能作废进货单`);
          await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });
          variantMap.set(item.variantId, { ...variant, stockQty: afterQty });
          const variants = await tx.productVariant.findMany({ where: { productId: item.productId }, select: { stockQty: true } });
          const totalStock = sumMoney(variants.map((v) => v.stockQty));
          if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${item.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
          await tx.product.update({ where: { id: item.productId }, data: { stockQty: totalStock } });
          await tx.inventoryLog.create({ data: { productId: item.productId, variantId: item.variantId, changeQty: -subQty, beforeQty, afterQty, unitCost: Number(variant.initialCost || variant.purchasePrice), bizType: InventoryBizType.PURCHASE_VOID, bizId: existing.id, bizNo: existing.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `作废进货单 ${existing.orderNo} 回滚规格库存` } });
          continue;
        }
        const prod = await tx.product.findUnique({ where: { id: item.productId }, select: { stockQty: true, costPrice: true } });
        if (!prod) continue;
        const beforeQty = Number(prod.stockQty);
        const subQty = round2(Number(item.qty) * Number(item.unitRate));
        const afterQty = round2(beforeQty - subQty);
        if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`商品“${item.productName}”作废回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
        if (hasForbiddenNegativeStock([afterQty], allowNegativeStock)) throw new Error(`商品库存不足，不能作废进货单`);
        await tx.product.update({
          where: { id: item.productId },
          data: { stockQty: afterQty },
        });
        await tx.inventoryLog.create({
          data: {
            productId: item.productId,
            changeQty: -subQty,
            beforeQty,
            afterQty,
            unitCost: Number(prod.costPrice),
            bizType: InventoryBizType.PURCHASE_VOID,
            bizId: existing.id,
            bizNo: existing.orderNo,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: `作废进货单 ${existing.orderNo} 回滚库存`,
          },
        });
      }

      for (const plan of rollbackPlans.values()) {
        if (plan.variantId) {
          const variant = variantMap.get(plan.variantId);
          if (!variant) throw new Error(`进货单规格不存在，无法恢复成本：${plan.variantId}`);
          await tx.productVariant.update({ where: { id: plan.variantId }, data: { stockQty: plan.qtyBefore, initialCost: plan.costBefore, ...(plan.purchasePriceBefore === null ? {} : { purchasePrice: plan.purchasePriceBefore }) } });
        } else {
          await tx.product.update({ where: { id: plan.productId }, data: { stockQty: plan.qtyBefore, costPrice: plan.costBefore, ...(plan.purchasePriceBefore === null ? {} : { purchasePrice: plan.purchasePriceBefore }) } });
        }
      }
      const variantProductIds = [...new Set([...rollbackPlans.values()].filter((plan) => plan.variantId).map((plan) => plan.productId))];
      for (const productId of variantProductIds) {
        const variants = await tx.productVariant.findMany({ where: { productId }, select: { stockQty: true, initialCost: true, purchasePrice: true } });
        const totalStock = sumMoney(variants.map((variant) => variant.stockQty));
        if (exceedsDecimalLimit(totalStock, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${existing.items.find((row) => row.productId === productId)?.productName || productId}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}）`);
        // v2.1.99：作废回滚后的父商品成本同样只对正库存规格加权，全部无正库存时回退 0。
        await tx.product.update({ where: { id: productId }, data: { stockQty: totalStock, costPrice: calculateWeightedVariantCost4(variants, 0) } });
      }

      const oldUnpaid = round2(Number(existing.unpaidAmount));
      if (oldUnpaid > 0) {
        const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${existing.supplierId}`;
        if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) - oldUnpaid), MAX_DECIMAL_12_2)) {
          throw new Error(`作废后供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
        await tx.supplier.update({
          where: { id: existing.supplierId },
          data: { payableBalance: { decrement: oldUnpaid } },
        });
      }

      const flows = await tx.fundFlow.findMany({
        where: { purchaseOrderId: existing.id, status: { not: OrderStatus.VOIDED } },
      });
      // 统一锁序最后一步：fund_accounts（去重、按 id 升序）
      const voidAccIds = await lockFundAccounts(tx, flows.map((flow) => flow.accountId));
      if (voidAccIds.length > 0) {
        const voidAccounts = await tx.fundAccount.findMany({ where: { id: { in: voidAccIds } }, select: { id: true, name: true, balance: true } });
        const voidAccMap = new Map(voidAccounts.map((a) => [a.id, { name: a.name, balance: Number(a.balance) }]));
        for (const fl of flows) {
          const entry = voidAccMap.get(fl.accountId);
          if (!entry) continue;
          const next = round2(entry.balance + (fl.direction === FundDirection.OUT ? Number(fl.amount) : -Number(fl.amount)));
          if (fl.direction === FundDirection.OUT && exceedsDecimalLimit(next, MAX_DECIMAL_12_2)) {
            throw new Error(`作废后资金账户「${entry.name}」余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
          entry.balance = next;
        }
      }
      for (const fl of flows) {
        await tx.fundAccount.update({
          where: { id: fl.accountId },
          data: {
            balance: fl.direction === FundDirection.OUT
              ? { increment: Number(fl.amount) }
              : { decrement: Number(fl.amount) },
          },
        });
        await tx.fundFlow.update({
          where: { id: fl.id },
          data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
        });
      }

      const res = await tx.purchaseOrder.update({
        where: { id: existing.id },
        data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
      });

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'PURCHASE_VOID',
          entityType: 'PurchaseOrder',
          entityId: existing.id,
          ipAddress: ip,
          summary: `作废进货单 ${existing.orderNo}（已回滚库存与供应商应付账款）`,
        },
        tx
      );

      return res;
    });

    void dispatchTenantNotification(auth.user.tenantSchema, 'purchase_voided', {
      docNo: voided.orderNo, operator: auth.user.name,
    });
    return NextResponse.json(serializeForRole({ order: voided }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
  } catch (err) {
    if (err instanceof NotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    return NextResponse.json({ error: safeErrorMessage(err, '作废进货单失败') }, { status: 400 });
  }
}


Object.assign(PATCH, { calculatePurchaseCost });
