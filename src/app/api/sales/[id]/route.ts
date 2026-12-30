import { hasAtMostDecimalPlaces, optionalBusinessDateSchema } from '@/lib/input-bounds';
import { parseBusinessDate } from '@/lib/business-date';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { recomputeCustomerSalePrices } from '@/lib/customer-price';
import { z } from 'zod';
import { isValidAttachmentUploadReference } from '@/lib/upload-reference.mjs';
import { FundDirection, FundFlowType, InventoryBizType, OrderStatus } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { applyRoundingRule, round2 } from '@/lib/money';
import { calculateSalesSettlement } from '@/lib/sales-settlement';
import { assertConfiguredOrderUnit, calculateOrderLineTotals } from '@/lib/order-units';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4, assertDocumentAmountWithinLimit, assertLineAmountWithinLimit, assertQtyWithinLimit, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { ORDER_DELIVERY_ADDRESS_MAX, ORDER_DOC_REMARK_MAX, ORDER_ITEM_REMARK_MAX, ORDER_SHORT_TEXT_MAX, ORDER_TINY_TEXT_MAX } from '@/lib/order-text-limits';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { acquireProductIdentityLock, hasNewProductRows, resolveSalesOrderProductIds } from '@/lib/sales-product-autocreate';
import { resolveItemSnapshot } from '@/lib/order-snapshot';
import { editPartyBalanceBlockReason, salesCustomerSwitchBlockReason, voidPartyBlockReason } from '@/lib/party-document-guards';
import { BELOW_PURCHASE_PERMISSION, BelowPurchasePriceError, firstBelowPurchaseLineNo } from '@/lib/below-purchase-guard';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { decryptField } from '@/lib/crypto-field';
import { lockCustomers, lockFundAccounts, lockProductVariants, lockProducts, sortedUniqueIds } from '@/lib/row-locks';
import { accumulateAccountDeltas, findInsufficientFundAccount, findNegativeFinalStock, rollbackAccountDelta, signedAccountDelta } from '@/lib/order-edit-guards';

class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const order = await prisma.salesOrder.findUnique({
    where: { id },
    include: {
      items: { orderBy: { lineNo: 'asc' }, include: { product: { select: { name: true, spec: true, skuCode: true, barcode: true, brand: true, category: true, supplierName: true, weight: true, origin: true, taxCode: true, images: true, customAttrs: true, primaryUnit: true, multiUnits: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, variants: { select: { id: true, barcode: true, skuCode: true, specName: true, image: true, taxCode: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, subPrices: true } } } } } },
      customer: { select: { id: true, name: true, phone: true, address: true, debtBalance: true } },
      account: { select: { id: true, name: true } },
    },
  });
  if (!order) return NextResponse.json({ error: '单据不存在' }, { status: 404 });
  // v2.2.38：只有退货/报价开单权限的员工可以查看对应类型的单据详情（列表入口已放开，详情同步放开）。
  const canViewThisOrder = hasPermission(auth.user, 'sales.view')
    || (order.orderType === 'RETURN' && hasPermission(auth.user, 'sales.return.create'))
    || (order.orderType === 'QUOTE' && hasPermission(auth.user, 'sales.quote.create'));
  if (!canViewThisOrder) {
    const permissionError = requirePermission(auth.user, 'sales.view');
    if (permissionError) return permissionError;
  }

  const syncedOrder = {
    ...order,
    customerName: order.customer?.name || order.customerName,
    items: (order.items || []).map((it) => ({
      ...it,
      productName: it.product?.name || it.productName,
      /**
       * v2.1.91：多规格明细优先取**该规格**的条码/货号/规格名。
       * 旧代码一律用主商品字段：子规格的条码与货号被主商品的覆盖（打印、扫码、对账都对不上），
       * 且 `product` 里带出的 `barcode` 也是主商品的，前端分辨不出是哪一件。
       */
      ...(() => {
        const variant = it.variantId ? it.product?.variants.find((v) => v.id === it.variantId) : undefined;
        const barcode = variant?.barcode ?? it.product?.barcode ?? it.barcode;
        return {
          barcode,
          skuCode: variant?.skuCode ?? (it.variantId ? it.skuCode : it.product?.skuCode ?? it.skuCode),
          spec: variant?.specName ?? (it.variantId ? it.spec : it.product?.spec ?? it.spec),
          product: it.product ? { ...it.product, barcode, skuCode: variant?.skuCode ?? it.product.skuCode } : null,
        };
      })(),
    })),
  };
  return NextResponse.json(serializeForRole({ order: syncedOrder }, auth.user.role, auth.user.permissions));
}

const updateItemSchema = z.object({
  productId: z.string().optional().nullable(),
  variantId: z.string().optional().nullable(),
  productName: z.string().trim().min(1, '商品名称不能为空').max(120, '商品名称不能超过 120 个字符'),
  // v2.1.93：文本长度与数量/换算率上限与 `POST /api/sales` 同口径
  spec: z.string().max(ORDER_SHORT_TEXT_MAX, `规格不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  skuCode: z.string().max(ORDER_SHORT_TEXT_MAX, `货号不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  barcode: z.string().max(ORDER_SHORT_TEXT_MAX, `条码不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  unit: z.string().max(ORDER_TINY_TEXT_MAX, `单位不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional(),
  unitRate: z.number().finite().positive().max(MAX_DECIMAL_12_4, '单位换算率超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 4), '单位换算率最多支持 4 位小数').optional(),
  qty: z.number().finite().positive('数量必须大于 0').max(MAX_DECIMAL_12_2, '数量超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '数量最多支持 2 位小数'),
  unitPrice: z.number().finite().min(0, '单价不能为负').max(9_999_999_999.99, '单价超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '单价最多支持 2 位小数'),
  discountPercent: z.number().finite().min(0).max(100).refine((v) => hasAtMostDecimalPlaces(v, 2), '折扣比例最多支持 2 位小数').optional(),
  remark: z.string().max(ORDER_ITEM_REMARK_MAX, `明细备注不能超过 ${ORDER_ITEM_REMARK_MAX} 个字符`).optional().nullable(),
});

const updateOrderSchema = z.object({
  orderType: z.enum(['SALE', 'RETURN', 'QUOTE']).optional(),
  status: z.enum(['DRAFT', 'COMPLETED']).optional(),
  orderDate: optionalBusinessDateSchema,
  customerId: z.string().min(1).optional(),
  salespersonId: z.string().optional().nullable(),
  salespersonName: z.string().max(ORDER_TINY_TEXT_MAX, `业务员名称不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional(),
  discountPercent: z.number().finite().min(0).max(100).refine((v) => hasAtMostDecimalPlaces(v, 2), '整单折扣最多支持 2 位小数').optional(),
  freightAmount: z.number().finite().min(0).max(9_999_999_999.99, '运费超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '运费最多支持 2 位小数').optional(),
  receivedAmount: z.number().finite().min(0).max(9_999_999_999.99, '实收金额超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '实收金额最多支持 2 位小数').optional(),
  accountId: z.string().optional().nullable(),
  deliveryCompany: z.string().max(ORDER_SHORT_TEXT_MAX, `物流公司不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  trackingNo: z.string().max(ORDER_SHORT_TEXT_MAX, `运单号不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  deliveryAddress: z.string().max(ORDER_DELIVERY_ADDRESS_MAX, `收货地址不能超过 ${ORDER_DELIVERY_ADDRESS_MAX} 个字符`).optional().nullable(),
  receiverName: z.string().max(ORDER_TINY_TEXT_MAX, `收货人不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional().nullable(),
  receiverPhone: z.string().max(ORDER_TINY_TEXT_MAX, `收货电话不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional().nullable(),
  remark: z.string().max(ORDER_DOC_REMARK_MAX, `备注不能超过 ${ORDER_DOC_REMARK_MAX} 个字符`).optional().nullable(),
  attachments: z.array(z.string().refine(isValidAttachmentUploadReference, '附件必须使用本站上传的图片或 PDF 文件')).max(5).optional(),
  items: z.array(updateItemSchema).min(1, '请至少保留一行商品明细').max(500, '单张单据最多 500 行明细'),
  expectedUpdatedAt: z.string().optional(),
  forceOverwrite: z.boolean().optional(),
});

/**
 * 快捷状态更新：一键标记开票、标记已打印、或事务原子作废单据
 */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const ip = getClientIp(req);

  if (body.action === 'void') {
    const permissionError = requirePermission(auth.user, 'sales.void');
    if (permissionError) return permissionError;
    try {
      const voided = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${id} FOR UPDATE`;
        const order = await tx.salesOrder.findUnique({
          where: { id },
          include: { items: true },
        });
        if (!order) throw new NotFoundError('单据不存在');
        if (order.status === OrderStatus.VOIDED) throw new Error('单据已作废，请勿重复操作');
        const existingAllocations = await tx.paymentAllocation.count({ where: { salesOrderId: order.id } });
        if (existingAllocations > 0) throw new Error('该单已有按单收款核销，请先作废相关收款单后再作废销售单');

        // 仅已完成且非报价单需要回滚库存、欠款与资金账户
        if (order.status === OrderStatus.COMPLETED && order.orderType !== 'QUOTE' && order.ledgerApplied !== false) {
          const settings = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
          const allowNeg = settings?.allowNegativeStock ?? true;

          const reverseSign = order.orderType === 'RETURN' ? -1 : 1;
          // v2.1.81：统一锁序——主单据（上面已锁）→ customers → products → product_variants → fund_accounts，
          // 同一张表去重后按 id 升序一次锁齐（旧代码按明细行序逐条锁，与开单/改单相反时会死锁）。
          await lockCustomers(tx, [order.customerId]);
          // v2.1.90：作废会把这笔欠款写回客户档案；客户已软删除时先拒绝（不改动余额的单据照常放行）
          const voidDebtDelta = order.orderType === 'RETURN' ? round2(Number(order.unpaidAmount)) : -round2(Number(order.unpaidAmount));
          const lockedCustomer = await tx.customer.findUnique({ where: { id: order.customerId }, select: { isActive: true } });
          const voidPartyBlock = voidPartyBlockReason('customer', lockedCustomer, voidDebtDelta);
          if (voidPartyBlock) throw new Error(voidPartyBlock);
          const uniqueProdIds = sortedUniqueIds(order.items.map((i) => i.productId));
          await lockProducts(tx, uniqueProdIds);
          await lockProductVariants(tx, order.items.map((i) => i.variantId));

          // 回滚随单收款/退款流水会让账户余额反向变动：先把涉及的账户按 id 升序锁齐，
          // 再校验回滚后余额不会变成负数（同一账户多笔流水按净变动累加）。
          const voidFlows = await tx.fundFlow.findMany({
            where: { salesOrderId: order.id, status: { not: OrderStatus.VOIDED } },
          });
          const voidAccountIds = await lockFundAccounts(tx, voidFlows.map((flow) => flow.accountId));
          if (voidAccountIds.length > 0) {
            const accounts = await tx.fundAccount.findMany({
              where: { id: { in: voidAccountIds } },
              select: { id: true, name: true, balance: true },
            });
            const accountById = new Map(accounts.map((account) => [account.id, account]));
            const balances = new Map(accounts.map((account) => [account.id, Number(account.balance)]));
            const netDelta = accumulateAccountDeltas(voidFlows.map((flow) => ({
              accountId: flow.accountId,
              delta: rollbackAccountDelta(flow.direction === FundDirection.IN ? 'IN' : 'OUT', Number(flow.amount)),
            })));
            const insufficient = findInsufficientFundAccount(balances, netDelta);
            if (insufficient) {
              const accountName = accountById.get(insufficient.accountId)?.name || insufficient.accountId;
              throw new Error(`作废后资金账户「${accountName}」余额将为 ¥${insufficient.finalBalance.toFixed(2)}（该单收款已支出），请先补足账户余额再作废 ${order.orderNo}`);
            }
            for (const [accountId, delta] of netDelta.entries()) {
              if (delta > 0 && exceedsDecimalLimit(round2((balances.get(accountId) ?? 0) + delta), MAX_DECIMAL_12_2)) {
                const accountName = accountById.get(accountId)?.name || accountId;
                throw new Error(`作废后资金账户「${accountName}」余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
              }
            }
          }

          for (const pid of uniqueProdIds) {
            const rows = await tx.$queryRaw<Array<{ id: string; stock_qty: number; has_multi_spec: boolean }>>`
              SELECT id, stock_qty::float8 AS stock_qty, has_multi_spec FROM products WHERE id = ${pid}
            `;
            if (rows.length === 0) continue;
            let cur = rows[0].stock_qty;
            const hasMultiSpec = rows[0].has_multi_spec;
            for (const item of order.items.filter((i) => i.productId === pid)) {
              const delta = round2(Number(item.qty) * Number(item.unitRate) * reverseSign);
              if (hasMultiSpec && !item.variantId) throw new Error(`原销售单商品“${item.productName}”缺少规格 ID，无法安全作废`);
              if (!hasMultiSpec && item.variantId) throw new Error(`原销售单商品“${item.productName}”的规格关联已失效，无法安全作废`);
              if (item.variantId) {
                const variants = await tx.$queryRaw<Array<{ id: string; product_id: string; stock_qty: number }>>`
                  SELECT id, product_id, stock_qty::float8 AS stock_qty FROM product_variants WHERE id = ${item.variantId}
                `;
                if (!variants[0] || variants[0].product_id !== pid) throw new Error(`原销售单规格关联已失效：${item.variantId}`);
                const beforeQty = variants[0].stock_qty;
                const afterQty = round2(beforeQty + delta);
                if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${item.spec || item.productName}”作废回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），无法作废单据 ${order.orderNo}`);
                if (!allowNeg && afterQty < 0) throw new Error(`作废后规格库存将为负数，无法作废单据 ${order.orderNo}`);
                await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });
                await tx.inventoryLog.create({ data: { productId: pid, variantId: item.variantId, changeQty: delta, beforeQty, afterQty, unitCost: item.unitCost, bizType: InventoryBizType.SALE_VOID, bizId: order.id, bizNo: order.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `单据 ${order.orderNo} 作废自动回滚规格库存` } });
                continue;
              }
              const after = round2(cur + delta);
              if (exceedsDecimalLimit(after, MAX_DECIMAL_12_2)) throw new Error(`商品“${item.productName}”作废回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），无法作废单据 ${order.orderNo}`);
              if (!allowNeg && after < 0) throw new Error(`作废后商品库存将为负数，无法作废单据 ${order.orderNo}`);
              await tx.inventoryLog.create({
                data: {
                  productId: pid,
                  changeQty: delta,
                  beforeQty: cur,
                  afterQty: after,
                  unitCost: item.unitCost,
                  bizType: InventoryBizType.SALE_VOID,
                  bizId: order.id,
                  bizNo: order.orderNo,
                  operatorId: auth.user.userId,
                  operatorName: auth.user.name,
                  remark: `单据 ${order.orderNo} 作废自动回滚库存`,
                },
              });
              cur = after;
            }
            if (hasMultiSpec) {
              const variants = await tx.productVariant.findMany({ where: { productId: pid }, select: { stockQty: true } });
              cur = round2(variants.reduce((sum, variant) => sum + Number(variant.stockQty), 0));
              if (exceedsDecimalLimit(cur, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${order.items.find((i) => i.productId === pid)?.productName || pid}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），无法作废单据 ${order.orderNo}`);
            }
            await tx.product.update({ where: { id: pid }, data: { stockQty: cur } });
          }

          // 回滚客户欠款（客户已软删除且本次会改动余额时上面已拒绝）
          if (voidDebtDelta !== 0) {
            const debtRows = await tx.$queryRaw<Array<{ debt_balance: number }>>`SELECT debt_balance::float8 AS debt_balance FROM customers WHERE id = ${order.customerId}`;
            if (debtRows.length && exceedsDecimalLimit(round2(Number(debtRows[0].debt_balance) + voidDebtDelta), MAX_DECIMAL_12_2)) {
              throw new Error(`作废后客户累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
            }
            await tx.customer.update({
              where: { id: order.customerId },
              data: { debtBalance: { increment: voidDebtDelta } },
            });
          }

          // 回滚并保留随单收款/退款流水历史（账户行锁与余额校验已在上面完成）
          for (const flow of voidFlows) {
            await tx.fundAccount.update({
              where: { id: flow.accountId },
              data: {
                balance: flow.direction === FundDirection.IN
                  ? { decrement: Number(flow.amount) }
                  : { increment: Number(flow.amount) },
              },
            });
            await tx.fundFlow.update({
              where: { id: flow.id },
              data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
            });
          }
        }

        const updated = await tx.salesOrder.update({
          where: { id },
          data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
        });

        if (order.status === OrderStatus.COMPLETED && order.orderType === 'SALE') {
          await recomputeCustomerSalePrices(
            tx,
            order.customerId,
            order.items.map((item) => ({ productId: item.productId, variantId: item.variantId }))
          );
        }

        await writeAuditLog(
          {
            userId: auth.user.userId,
            username: auth.user.username,
            action: 'ORDER_VOID',
            entityType: 'SalesOrder',
            entityId: id,
            ipAddress: ip,
            summary: `作废单据 ${order.orderNo}（客户:${order.customerName}，原应收:¥${Number(order.receivableAmount).toFixed(2)}，已自动回滚库存与欠款）`,
          },
          tx
        );

        return updated;
      });

      void dispatchTenantNotification(auth.user.tenantSchema, 'sales_voided', {
        docNo: voided.orderNo, operator: auth.user.name,
      });
      return NextResponse.json(serializeForRole({ order: voided }, auth.user.role, auth.user.permissions));
    } catch (err) {
      if (err instanceof NotFoundError) {
        return NextResponse.json({ error: err.message }, { status: 404 });
      }
      return NextResponse.json({ error: safeErrorMessage(err, '作废失败') }, { status: 400 });
    }
  }

  if (body.invoiceStatus === 'INVOICED' || body.invoiceStatus === 'UNINVOICED') {
    const permissionError = requirePermission(auth.user, 'sales.invoice');
    if (permissionError) return permissionError;
  }
  if (body.printStatus === 'PRINTED' || body.printStatus === 'UNPRINTED') {
    const permissionError = requirePermission(auth.user, 'sales.print');
    if (permissionError) return permissionError;
  }
  if (!['INVOICED', 'UNINVOICED'].includes(body.invoiceStatus) && !['PRINTED', 'UNPRINTED'].includes(body.printStatus)) {
    return NextResponse.json({ error: '不支持的单据状态操作' }, { status: 400 });
  }

  /**
   * v2.1.91：开票/打印标记也要看单据状态与类型——
   *   · 已作废单据的标记不能再改（旧代码照样写库，作废单还能被标成「已开票」）；
   *   · 报价单没有开票概念，`invoiceStatus` 一律拒绝；
   *   · 标记确实变化时写审计日志（这两资本来就是财务/税务凭证的附属信息，必须留痕）。
   */
  // v2.1.93：开票/打印标记改在事务内「先 FOR UPDATE 重读、再只写状态字段」。
  // 旧代码在事务外读 `existing`（含 updatedAt），再把旧 `updatedAt` 回写：
  //   · 读与写之间单据被作废，标记照样写进一张已作废的单；
  //   · 回写的 updatedAt 可能在期间被别人的改单推进过，等于把并发时间戳改回旧值，改单冲突检测失效。
  // 现在锁定行是唯一依据：作废即拒绝，`updatedAt` 取锁定行自己的值（保持「标记不推进时间戳」的原意）。
  const statusPatch = await (async () => {
    const statusChange = { invoice: false, print: false, orderNo: '', fromInvoice: '', fromPrint: '' };
    try {
      const updated = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${id} FOR UPDATE`;
        const locked = await tx.salesOrder.findUnique({ where: { id }, select: { id: true, updatedAt: true, status: true, orderType: true, orderNo: true, invoiceStatus: true, printStatus: true } });
        if (!locked) throw new Error('SALES_ORDER_NOT_FOUND');
        if (locked.status === 'VOIDED') throw new Error('SALES_ORDER_VOIDED');
        const wantsInvoice = body.invoiceStatus === 'INVOICED' || body.invoiceStatus === 'UNINVOICED';
        if (wantsInvoice && locked.orderType === 'QUOTE') throw new Error('SALES_ORDER_QUOTE_INVOICE');
        statusChange.invoice = wantsInvoice && body.invoiceStatus !== locked.invoiceStatus;
        statusChange.print = (body.printStatus === 'PRINTED' || body.printStatus === 'UNPRINTED') && body.printStatus !== locked.printStatus;
        statusChange.orderNo = locked.orderNo;
        statusChange.fromInvoice = locked.invoiceStatus;
        statusChange.fromPrint = locked.printStatus;
        const updateData: Record<string, unknown> = {
          // 仅切换开票/打印标记不推进 updatedAt，避免单人打印/标记开票后误触发改单并发冲突
          updatedAt: locked.updatedAt,
          ...(wantsInvoice ? { invoiceStatus: body.invoiceStatus } : {}),
        };
        if (body.printStatus === 'PRINTED' || body.printStatus === 'UNPRINTED') {
          updateData.printStatus = body.printStatus;
        }
        return tx.salesOrder.update({ where: { id }, data: updateData });
      });
      return { ok: true as const, updated, statusChange };
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      const rejection = message === 'SALES_ORDER_NOT_FOUND' ? { error: '单据不存在', status: 404 }
        : message === 'SALES_ORDER_VOIDED' ? { error: '已作废单据不能再修改开票或打印状态', status: 400 }
          : message === 'SALES_ORDER_QUOTE_INVOICE' ? { error: '报价单没有开票状态，不能修改开票标记', status: 400 }
            : { error: safeErrorMessage(err, '修改单据状态失败'), status: 400 };
      return { ok: false as const, ...rejection };
    }
  })();
  if (!statusPatch.ok) return NextResponse.json({ error: statusPatch.error }, { status: statusPatch.status });
  const { updated, statusChange } = statusPatch;
  if (statusChange.invoice || statusChange.print) {
    const changes = [
      statusChange.invoice ? `开票状态 ${statusChange.fromInvoice} → ${body.invoiceStatus}` : '',
      statusChange.print ? `打印状态 ${statusChange.fromPrint} → ${body.printStatus}` : '',
    ].filter(Boolean).join('，');
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'ORDER_STATUS_CHANGE',
      entityType: 'SalesOrder',
      entityId: id,
      ipAddress: ip,
      summary: `修改单据 ${statusChange.orderNo} 的${changes}`,
    }).catch(() => {});
  }
  return NextResponse.json(serializeForRole({ order: updated }, auth.user.role, auth.user.permissions));
}

/**
 * 修改已保存销售单：在 PostgreSQL 事务中先精确差量回滚原库存、原欠款与原收款，再应用新数据并写审计日志
 */
export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'sales.edit');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  // v2.1.90：无权员工看到的备注/地址/电话是脱敏后的空值，保存时会把真实值清空。
  // 这些字段只允许有敏感字段权限的人改写；无权限时一律保留数据库旧值。
  const canWriteSensitiveText = hasPermission(auth.user, 'sensitive.customerAddress');
  const canWriteReceiverPhone = hasPermission(auth.user, 'sensitive.customerPhone');
  // v2.2.04：改单也要看 `sensitive.belowPurchase`——旧代码连开单都没拦（只靠前端红字预警），
  // 改单更等于把售价改到进货价以下的后门
  const canBelowPurchase = hasPermission(auth.user, BELOW_PURCHASE_PERMISSION);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  // v2.2.38：修改退货单/报价单除了 sales.edit 还必须分别具备 sales.return.create / sales.quote.create，
  // 与开单（POST /api/sales）同一口径；旧代码只有 sales.edit 就能改任意退货/报价单。
  // 单据类型不可通过改单变更（事务内会拒绝 orderType 不一致），因此这里预读的类型与事务内一致。
  const existingOrderMeta = await prisma.salesOrder.findUnique({ where: { id }, select: { orderType: true } });
  if (!existingOrderMeta) return NextResponse.json({ error: '原单据不存在' }, { status: 404 });
  const specializedEditPermissionError = existingOrderMeta.orderType === 'RETURN'
    ? requirePermission(auth.user, 'sales.return.create')
    : existingOrderMeta.orderType === 'QUOTE'
      ? requirePermission(auth.user, 'sales.quote.create')
      : null;
  if (specializedEditPermissionError) return specializedEditPermissionError;
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '改单数据校验失败' }, { status: 400 });
  }
  const d = parsed.data;
  const ip = getClientIp(req);
  // v2.2.38：业务员改动同样必须指向账套里真实存在且启用中的账号，姓名取库里的账号姓名（与开单同口径）。
  let resolvedSalesperson: { id: string; name: string } | null = null;
  if (d.salespersonId && d.salespersonId !== auth.user.userId) {
    const sp = await prisma.user.findFirst({ where: { id: d.salespersonId, isActive: true }, select: { id: true, name: true } });
    if (!sp) return NextResponse.json({ error: '所选业务员不存在或已停用' }, { status: 400 });
    resolvedSalesperson = { id: sp.id, name: sp.name };
  } else if (d.salespersonId === auth.user.userId) {
    resolvedSalesperson = { id: auth.user.userId, name: auth.user.name };
  }

  const expectedUpdatedAt = typeof d.expectedUpdatedAt === 'string' ? d.expectedUpdatedAt.trim() : '';
  const forceOverwrite = d.forceOverwrite === true;
  if (!forceOverwrite && !expectedUpdatedAt) return NextResponse.json({ error: '改单必须提供有效的 expectedUpdatedAt；如需覆盖并发修改请明确设置 forceOverwrite' }, { status: 400 });
  if (!forceOverwrite && Number.isNaN(Date.parse(expectedUpdatedAt))) return NextResponse.json({ error: 'expectedUpdatedAt 无效' }, { status: 400 });

  try {
    const txResult = await prisma.$transaction(async (tx) => {
      // v2.1.88：改单也会自动新建商品（明细里有 !productId 的行）。商品身份咨询锁必须在任何行锁之前取：
      // 旧代码把这个分支写在主单据行锁之后，于是「改单自动建品」是「行锁 → 咨询锁」，与商品建档/
      // 导入/开单的「咨询锁 → 行锁」方向相反，同一商品一边改单一边被引用时 AB/BA 死锁。
      // 判断只看请求本身，不看 settings——settings 要读到它得先把 sales_orders 行锁取掉，等到那时再取锁已经晚了。
      if (hasNewProductRows(d.items)) await acquireProductIdentityLock(tx);
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${id} FOR UPDATE`;
      const oldOrder = await tx.salesOrder.findUnique({
        where: { id },
        include: {
          items: {
            orderBy: { lineNo: 'asc' },
            include: {
              product: {
                select: {
                  brand: true,
                  category: true,
                  supplierName: true,
                  weight: true,
                  origin: true,
                  taxCode: true,
                  customAttrs: true,
                },
              },
            },
          },
          customer: true,
          account: true,
        },
      });
      if (!oldOrder) throw new NotFoundError('原单据不存在');
      if (oldOrder.status === OrderStatus.VOIDED) throw new Error('已作废单据不可修改');
      if (d.orderType && d.orderType !== oldOrder.orderType) throw new Error('改单不能变更单据类型');
      const existingAllocations = await tx.paymentAllocation.count({ where: { salesOrderId: oldOrder.id } });
      if (existingAllocations > 0) throw new Error('该单已有按单收款核销，请先作废或调整相关收款单后再改单');

      const actualUpdatedAt = oldOrder.updatedAt.toISOString();
      if (!forceOverwrite && expectedUpdatedAt !== actualUpdatedAt) {
        return { conflict: true as const, latestUpdatedAt: actualUpdatedAt, latestOrder: oldOrder };
      }

      const settings = await tx.systemSetting.findUnique({ where: { id: 1 } });
      const allowNeg = settings?.allowNegativeStock ?? true;
      const roundingRule = settings?.roundingRule ?? 'NONE';

      const newCustomerId = String(d.customerId || oldOrder.customerId);
      const newStatus: OrderStatus = d.status
        ? (d.status === 'DRAFT' ? OrderStatus.DRAFT : OrderStatus.COMPLETED)
        : oldOrder.status;
      if (oldOrder.status === OrderStatus.COMPLETED && newStatus === OrderStatus.DRAFT) {
        throw new Error('已完成单据不可直接改回草稿，请使用作废功能');
      }
      const oldLedgerApplied = oldOrder.ledgerApplied !== false;
      const targetLedgerApplied = oldOrder.status === OrderStatus.COMPLETED ? oldLedgerApplied : true;
      const newItemsRaw = d.items;
      if (newItemsRaw.length === 0) throw new Error('请至少保留一行商品明细');
      const autoCreate = settings?.autoCreateProduct ?? true;

      // 按 ID 排序加行级锁，避免死锁
      await lockCustomers(tx, [oldOrder.customerId, newCustomerId]);

      const newCust = await tx.customer.findUnique({ where: { id: newCustomerId } });
      if (!newCust) throw new Error('目标客户不存在');
      // v2.1.93：切客户时原单欠款会从**原**客户账上回滚（见下面的 rollbackDebt），
      // 原客户已软删除时这一步就是把欠款写回一份列表与对账都看不见的档案——作废有 voidPartyBlockReason 闸门，
      // 改单换客户不能成为绕过去的入口。旧代码只读新客户的 isActive，原客户的回滚完全没拦。
      const oldCust = newCustomerId === oldOrder.customerId
        ? newCust
        : await tx.customer.findUnique({ where: { id: oldOrder.customerId }, select: { isActive: true } });
      // v2.1.88：改单切客户时分两件事——已软删除的客户**任何单据类型**都不能改成（含退货单）；
      // 已停用客户保留 v2.1.23 的历史口径：只有原单本身是退货单才允许换到停用客户。
      // 客户不变时不拦，历史单据仍可继续编辑。
      if (newCustomerId !== oldOrder.customerId) {
        const customerSwitchBlockReason = salesCustomerSwitchBlockReason(oldOrder.orderType, {
          isActive: newCust.isActive,
          isEnabled: newCust.isEnabled,
        });
        if (customerSwitchBlockReason) throw new Error(customerSwitchBlockReason);
        // 回滚量：原单已生效（COMPLETED 且非 QUOTE）才有台账，退货单回滚方向相反
        const postsOldLedgerForSwitch = oldOrder.status === OrderStatus.COMPLETED && oldOrder.orderType !== 'QUOTE' && oldLedgerApplied;
        const switchRollbackDebt = postsOldLedgerForSwitch ? round2(Number(oldOrder.unpaidAmount)) : 0;
        const oldCustomerBlockReason = editPartyBalanceBlockReason(
          'customer',
          oldCust,
          round2(oldOrder.orderType === 'RETURN' ? switchRollbackDebt : -switchRollbackDebt),
        );
        if (oldCustomerBlockReason) throw new Error(oldCustomerBlockReason);
      }

      // v2.1.88：改单时录入的新商品（无 productId）走与开单同一套保护——variantId 守卫、同名同规格复用、
      // 多规格冲突拦截、同单去重、自动建档（`src/lib/sales-product-autocreate.ts`）。
      // 旧代码在这里直接 `tx.product.create`，同一张单里同一个新商品写两行就建两个档案，
      // 撞库同名同规格也会凭空多一份重复商品。位置与开单一致：锁完客户、再建/复用商品、最后锁商品。
      const productResolution = await resolveSalesOrderProductIds(tx, {
        schema: auth.user.tenantSchema,
        items: newItemsRaw,
        autoCreate,
      });

      const normalizedItems = newItemsRaw.map((row, idx) => {
        const productId = productResolution.productIds[idx] || row.productId;
        if (!productId) throw new Error(`第 ${idx + 1} 行商品缺少商品 ID`);
        return { ...row, productId };
      });

      const allProdIds = sortedUniqueIds([
        ...oldOrder.items.map((i) => i.productId),
        ...normalizedItems.map((i) => i.productId),
      ]);
      // v2.1.81：统一锁序——主单据（上面已锁）→ customers（上面已锁）→ products → product_variants → fund_accounts，
      // 每张表去重后按 id 升序一次锁齐，不再按明细行序逐条取锁。
      await lockProducts(tx, allProdIds);
      const variantIds = sortedUniqueIds([
        ...oldOrder.items.map((i) => i.variantId),
        ...normalizedItems.map((i) => i.variantId),
      ]);
      await lockProductVariants(tx, variantIds);

      const stockMap = new Map<string, { name: string; qty: number; cost: number; hasMultiSpec: boolean; isActive: boolean; spec: string | null; skuCode: string | null; barcode: string | null; unitConfig: { primaryUnit: string; multiUnits: unknown; barcode: string | null; purchasePrice: number; retailPrice: number; wholesalePrice: number } }>();
      for (const pid of allProdIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; name: string; spec: string | null; sku_code: string | null; stock_qty: number; cost_price: number; purchase_price: number; has_multi_spec: boolean; is_active: boolean; primary_unit: string; multi_units: unknown; barcode: string | null; retail_price: number; wholesale_price: number }>>`
          SELECT id, name, spec, sku_code, stock_qty::float8 AS stock_qty, cost_price::float8 AS cost_price, purchase_price::float8 AS purchase_price, has_multi_spec, is_active, primary_unit, multi_units, barcode, retail_price::float8 AS retail_price, wholesale_price::float8 AS wholesale_price
          FROM products WHERE id = ${pid}
        `;
        if (rows[0]) {
          stockMap.set(pid, {
            name: decryptField(rows[0].name) ?? pid,
            qty: rows[0].stock_qty,
            cost: rows[0].cost_price || rows[0].purchase_price || 0,
            hasMultiSpec: rows[0].has_multi_spec,
            isActive: rows[0].is_active,
            spec: decryptField(rows[0].spec) ?? null,
            skuCode: decryptField(rows[0].sku_code) ?? null,
            barcode: rows[0].barcode ?? null,
            unitConfig: { primaryUnit: rows[0].primary_unit, multiUnits: rows[0].multi_units, barcode: rows[0].barcode, purchasePrice: rows[0].purchase_price, retailPrice: rows[0].retail_price, wholesalePrice: rows[0].wholesale_price },
          });
        }
      }
      // v2.1.91：本次改单**新增**的商品（原单明细里没有的 productId）不能是已软删除的商品——否则库存与成本
      // 落在列表、选择器和对账单都看不到的档案上，与「自动建品撞库命中已删除商品」是同一类问题。
      // 原单本就有的历史商品行保持兼容（改数量/备注不拦），新旧按 productId 区分。
      const originalProductIds = new Set(oldOrder.items.map((item) => item.productId));
      for (const pid of allProdIds) {
        if (originalProductIds.has(pid)) continue;
        const state = stockMap.get(pid);
        if (state && state.isActive === false) {
          throw new Error(`商品「${state.name}」已停用或删除，请先恢复档案后再加入单据`);
        }
      }
      const variantMap = new Map<string, { productId: string; specName: string; qty: number; cost: number; skuCode: string | null; barcode: string | null; purchasePrice: number; retailPrice: number; wholesalePrice: number; subPrices: unknown; isDisabled: boolean }>();
      for (const variantId of variantIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; product_id: string; spec_name: string; sku_code: string | null; stock_qty: number; initial_cost: number; purchase_price: number; retail_price: number; wholesale_price: number; barcode: string | null; sub_prices: unknown; is_disabled: boolean }>>`
          SELECT id, product_id, spec_name, sku_code, stock_qty::float8 AS stock_qty, initial_cost::float8 AS initial_cost, purchase_price::float8 AS purchase_price, retail_price::float8 AS retail_price, wholesale_price::float8 AS wholesale_price, barcode, sub_prices, is_disabled
          FROM product_variants WHERE id = ${variantId}
        `;
        if (rows[0]) variantMap.set(variantId, { productId: rows[0].product_id, specName: decryptField(rows[0].spec_name) ?? '', qty: rows[0].stock_qty, cost: rows[0].initial_cost || rows[0].purchase_price || 0, skuCode: decryptField(rows[0].sku_code) ?? null, barcode: decryptField(rows[0].barcode) ?? null, purchasePrice: rows[0].purchase_price, retailPrice: rows[0].retail_price, wholesalePrice: rows[0].wholesale_price, subPrices: rows[0].sub_prices, isDisabled: rows[0].is_disabled });
      }

      // v2.1.81：资金账户——旧流水涉及账户 + 新账户合并去重后按 id 升序一次锁齐（在 products/product_variants 之后）。
      // 旧代码只锁新账户，旧流水账户完全未锁，作废旧流水时可能与其他收付款并发覆盖余额。
      const oldFlows = oldOrder.status === OrderStatus.COMPLETED && oldOrder.orderType !== 'QUOTE' && oldLedgerApplied
        ? await tx.fundFlow.findMany({ where: { salesOrderId: oldOrder.id, status: { not: OrderStatus.VOIDED } } })
        : [];
      // v2.2.52（#121/#122）：显式传入 null/'' 时允许清空结算账户；传入非空账户 ID 时校验其真实存在
      const newAccountId = oldOrder.orderType === 'QUOTE'
        ? null
        : (d.accountId !== undefined ? (d.accountId || null) : (oldOrder.accountId || null));
      const lockedAccountIds = await lockFundAccounts(tx, [...oldFlows.map((flow) => flow.accountId), newAccountId]);
      const lockedAccounts = lockedAccountIds.length
        ? await tx.fundAccount.findMany({ where: { id: { in: lockedAccountIds } }, select: { id: true, name: true, isActive: true, balance: true } })
        : [];
      const lockedAccountById = new Map(lockedAccounts.map((account) => [account.id, account]));
      if (newAccountId && !lockedAccountById.has(newAccountId)) {
        throw new Error('所选结算账户不存在');
      }
      // 本次改单新增的规格不能是已停用规格（原单已有规格即使已停用也允许保留，不堵存量单据改单；
      // 销售退货单 RETURN 豁免，与新建销售单口径一致）
      const originalVariantIds = new Set(oldOrder.items.map((item) => item.variantId).filter((id): id is string => Boolean(id)));
      for (const [idx, row] of normalizedItems.entries()) {
        const state = stockMap.get(row.productId);
        if (!state) throw new Error(`第 ${idx + 1} 行商品不存在`);
        if (state.hasMultiSpec && !row.variantId) throw new Error(`第 ${idx + 1} 行是多规格商品，必须选择具体规格`);
        if (!state.hasMultiSpec && row.variantId) throw new Error(`第 ${idx + 1} 行单规格商品不能关联多规格变体`);
        const variant = row.variantId ? variantMap.get(row.variantId) : null;
        if (row.variantId && variant?.productId !== row.productId) throw new Error(`第 ${idx + 1} 行商品与所选规格不匹配`);
        if (row.variantId && oldOrder.orderType !== 'RETURN' && !originalVariantIds.has(row.variantId) && variant?.isDisabled) {
          throw new Error(`第 ${idx + 1} 行商品规格「${variant.specName}」已停用，请先启用后再加入单据`);
        }
        const unit = row.unit?.trim() || state.unitConfig.primaryUnit || '件';
        const unitRate = Number(row.unitRate ?? 1);
        const oldLine = oldOrder.items.find((item) => item.productId === row.productId && (item.variantId || null) === (row.variantId || null) && item.unit === unit && Math.abs(Number(item.unitRate) - unitRate) < 0.0001);
        assertConfiguredOrderUnit(state.unitConfig, variant, unit, unitRate, settings?.enableMultiUnit ?? true, oldLine ? { unit: oldLine.unit, rate: Number(oldLine.unitRate) } : undefined);
        row.unit = unit;
        row.unitRate = unitRate;
      }

      // 第一步：若原单已生效（COMPLETED 且非 QUOTE），先精确回滚原库存、原欠款与原随单收款
      if (oldOrder.status === OrderStatus.COMPLETED && oldOrder.orderType !== 'QUOTE' && oldLedgerApplied) {
        const oldReverseSign = oldOrder.orderType === 'RETURN' ? -1 : 1;
        for (const oldItem of oldOrder.items) {
          const st = stockMap.get(oldItem.productId);
          if (!st) continue;
          const delta = round2(Number(oldItem.qty) * Number(oldItem.unitRate) * oldReverseSign);
          if (st.hasMultiSpec && !oldItem.variantId) throw new Error(`原销售单商品“${oldItem.productName}”缺少规格 ID，无法安全改单`);
          if (!st.hasMultiSpec && oldItem.variantId) throw new Error(`原销售单商品“${oldItem.productName}”的规格关联已失效，无法安全改单`);
          if (oldItem.variantId) {
            const variant = variantMap.get(oldItem.variantId);
            if (!variant || variant.productId !== oldItem.productId) throw new Error(`原销售单规格关联已失效：${oldItem.variantId}`);
            const beforeQty = variant.qty;
            const afterQty = round2(beforeQty + delta);
            if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${oldItem.spec || oldItem.productName}”改单回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），本次改单已取消`);
            // v2.1.81：回滚只是中间态，负库存统一留到第三步应用完新明细后按最终库存校验
            await tx.productVariant.update({ where: { id: oldItem.variantId }, data: { stockQty: afterQty } });
            variantMap.set(oldItem.variantId, { ...variant, qty: afterQty });
            await tx.inventoryLog.create({ data: { productId: oldItem.productId, variantId: oldItem.variantId, changeQty: delta, beforeQty, afterQty, unitCost: oldItem.unitCost, bizType: InventoryBizType.SALE_EDIT, bizId: oldOrder.id, bizNo: oldOrder.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `改单回滚原规格数量 (${oldOrder.orderNo})` } });
            continue;
          }
          const after = round2(st.qty + delta);
          if (exceedsDecimalLimit(after, MAX_DECIMAL_12_2)) throw new Error(`商品“${oldItem.productName}”改单回滚后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），本次改单已取消`);
          await tx.inventoryLog.create({
            data: {
              productId: oldItem.productId,
              changeQty: delta,
              beforeQty: st.qty,
              afterQty: after,
              unitCost: oldItem.unitCost,
              bizType: InventoryBizType.SALE_EDIT,
              bizId: oldOrder.id,
              bizNo: oldOrder.orderNo,
              operatorId: auth.user.userId,
              operatorName: auth.user.name,
              remark: `改单回滚原数量 (${oldOrder.orderNo})`,
            },
          });
          st.qty = after;
        }

        const oldUnpaid = round2(Number(oldOrder.unpaidAmount));
        if (oldUnpaid !== 0) {
          const rollbackDebt = oldOrder.orderType === 'RETURN' ? oldUnpaid : -oldUnpaid;
          const debtRows = await tx.$queryRaw<Array<{ debt_balance: number }>>`SELECT debt_balance::float8 AS debt_balance FROM customers WHERE id = ${oldOrder.customerId}`;
          if (debtRows.length && exceedsDecimalLimit(round2(Number(debtRows[0].debt_balance) + rollbackDebt), MAX_DECIMAL_12_2)) {
            throw new Error(`改单回滚后客户累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
          await tx.customer.update({
            where: { id: oldOrder.customerId },
            data: { debtBalance: { increment: rollbackDebt } },
          });
        }

        const rollbackAccBal = new Map<string, number>();
        for (const flow of oldFlows) {
          if (flow.direction !== FundDirection.IN) {
            const acc = lockedAccountById.get(flow.accountId);
            if (acc) {
              const cur = rollbackAccBal.get(flow.accountId) ?? Number(acc.balance);
              const next = round2(cur + Number(flow.amount));
              if (exceedsDecimalLimit(next, MAX_DECIMAL_12_2)) {
                throw new Error(`资金账户「${acc.name}」回滚后余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
              }
              rollbackAccBal.set(flow.accountId, next);
            }
          }
        }
        for (const flow of oldFlows) {
          await tx.fundAccount.update({
            where: { id: flow.accountId },
            data: {
              balance: flow.direction === FundDirection.IN
                ? { decrement: Number(flow.amount) }
                : { increment: Number(flow.amount) },
            },
          });
          await tx.fundFlow.update({
            where: { id: flow.id },
            data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
          });
        }
      }

      // 第二步：重算新单据明细与金额
      // 无 sensitive.customerAddress 权限时，明细行备注沿用原明细（按 商品+规格 依次匹配），新增行置 null。
      const preservedItemRemarks = new Map<string, string[]>();
      // v2.2.52（#120）：仅已入账的正式单改单时保留原明细 unitCost 快照；草稿/报价转正式单始终读取当前成本价
      const preserveHistoricalCost = oldOrder.status === OrderStatus.COMPLETED && oldOrder.ledgerApplied !== false;
      const preservedUnitCosts = new Map<string, number[]>();
      for (const item of oldOrder.items) {
        const key = `${item.productId}|${item.variantId ?? ''}`;
        const queue = preservedItemRemarks.get(key) ?? [];
        if (item.remark) queue.push(item.remark);
        preservedItemRemarks.set(key, queue);
        if (preserveHistoricalCost) {
          const costQueue = preservedUnitCosts.get(key) ?? [];
          costQueue.push(Number(item.unitCost ?? 0));
          preservedUnitCosts.set(key, costQueue);
        }
      }
      const takePreservedRemark = (row: { productId?: string | null; variantId?: string | null }) => {
        const queue = preservedItemRemarks.get(`${row.productId ?? ''}|${row.variantId ?? ''}`);
        return queue && queue.length > 0 ? queue.shift()! : null;
      };
      const takePreservedUnitCost = (row: { productId: string; variantId?: string | null }) => {
        const queue = preservedUnitCosts.get(`${row.productId}|${row.variantId ?? ''}`);
        return queue && queue.length > 0 ? queue.shift()! : undefined;
      };
      const resolvedItems = normalizedItems.map((row, idx) => {
          const disc = Number(row.discountPercent ?? 100);
          const lineTotals = calculateOrderLineTotals({ qty: Number(row.qty), unitRate: Number(row.unitRate ?? 1), unitPrice: Number(row.unitPrice), discountPercent: disc, lineNo: idx + 1 });
          const { unitRate, qty, unitPrice, amount } = lineTotals;
          const preservedCost = takePreservedUnitCost(row);
          const unitCost = preservedCost !== undefined
            ? preservedCost
            : (row.variantId ? variantMap.get(row.variantId)?.cost ?? 0 : stockMap.get(row.productId)?.cost ?? 0);
          const costAmount = round2(lineTotals.baseQty * unitCost);
          const grossProfit = round2(amount - costAmount);
          // v2.1.93：成本金额与毛利是 Decimal(12,2)，算出来就拦，别等写库 22003
          assertLineAmountWithinLimit(costAmount, idx + 1, '成本金额');
          assertLineAmountWithinLimit(grossProfit, idx + 1, '毛利');
          const stockForSnapshot = stockMap.get(row.productId);
          const variantForSnapshot = row.variantId ? variantMap.get(row.variantId) : null;
          const snapshot = stockForSnapshot
            ? resolveItemSnapshot(stockForSnapshot, variantForSnapshot ?? null)
            : {
                productName: row.productName,
                spec: row.variantId ? variantForSnapshot?.specName || row.spec || null : row.spec || null,
                skuCode: row.skuCode || null,
                barcode: row.barcode || null,
              };
          return {
            lineNo: idx + 1,
            productId: row.productId,
            variantId: row.variantId || null,
            productName: snapshot.productName,
            spec: snapshot.spec,
            skuCode: snapshot.skuCode,
            barcode: snapshot.barcode,
            unit: row.unit || '件',
            unitRate,
            qty,
            unitPrice,
            discountPercent: disc,
            amount,
            unitCost,
            costAmount,
            grossProfit,
            remark: canWriteSensitiveText ? (row.remark || null) : takePreservedRemark(row),
          };
        });

      const discountPercent = Number(d.discountPercent ?? Number(oldOrder.discountPercent));
      // v2.2.04：销售单任何一行折后基础单位成交价低于进货价，都要 `sensitive.belowPurchase`（退货单 / 报价单不拦）。
      // 进货价取明细行对应规格（有规格时）否则商品的 purchase_price，口径与开单一致。
      if (oldOrder.orderType === 'SALE' && !canBelowPurchase) {
        const belowLineNo = firstBelowPurchaseLineNo(
          resolvedItems.map((item) => ({
            lineNo: item.lineNo,
            unitPrice: item.unitPrice,
            unitRate: item.unitRate,
            discountPercent: item.discountPercent,
            purchasePrice: Number(
              (item.variantId ? variantMap.get(item.variantId)?.purchasePrice : null)
                ?? stockMap.get(item.productId)?.unitConfig.purchasePrice
                ?? 0,
            ),
          })),
          discountPercent,
        );
        if (belowLineNo !== null) throw new BelowPurchasePriceError(belowLineNo);
      }
      const freightAmount = round2(Number(d.freightAmount ?? Number(oldOrder.freightAmount)));
      const totalQty = round2(resolvedItems.reduce((s: number, r: { qty: number }) => s + r.qty, 0));
      assertQtyWithinLimit(totalQty, '销售单总数量');
      const goodsAmount = round2(resolvedItems.reduce((s: number, r: { amount: number }) => s + r.amount, 0));
      // v2.1.93：改单同样要拦单据级溢出（Decimal(12,2)），超限给 400 而不是写库时 500
      assertDocumentAmountWithinLimit(goodsAmount, '商品金额合计');
      const discountedAmount = round2(goodsAmount * (discountPercent / 100));
      assertDocumentAmountWithinLimit(discountedAmount, '折后金额');
      const rawReceivable = round2(discountedAmount + freightAmount);
      assertDocumentAmountWithinLimit(rawReceivable, '应收金额');
      const receivableAmount =
        oldOrder.orderType === 'SALE' ? applyRoundingRule(rawReceivable, roundingRule) : rawReceivable;
      // v2.1.97：取整规则会把应收再挪一次（`ROUND_YUAN` 进位可超过原值），拦完原值仍可能溢出 Decimal(12,2)；
      // 改单也必须一样拦，否则到 `salesOrder.update` 才由 PostgreSQL 抛 22003 → 整单 500。
      assertDocumentAmountWithinLimit(receivableAmount, '应收金额');
      const settlement = calculateSalesSettlement({
        orderType: oldOrder.orderType,
        status: newStatus,
        isDefaultWalkIn: Boolean(newCust.isDefaultWalkIn),
        receivableAmount,
        requestedReceivedAmount: Number(d.receivedAmount ?? Number(oldOrder.receivedAmount)),
      });
      const { receivedAmount, unpaidAmount, paymentStatus } = settlement;
      // v2.1.91：客户未切换时不拦历史单据（v2.1.88 的口径），但如果本次改单会让该客户的欠款净变动——
      // 草稿单转正挂账（unpaidAmount !== 0）、或金额变化导致未收余额变化——余额就被写回一份已删除档案。
      // 作废有 `voidPartyBlockReason` 闸门，改金额不能成为绕过它的入口。净变动 = 回滚原单欠款 + 新单挂账。
      if (newCustomerId === oldOrder.customerId) {
        const postsOldLedger = oldOrder.status === OrderStatus.COMPLETED && oldOrder.orderType !== 'QUOTE' && oldLedgerApplied;
        const oldUnpaidForGuard = postsOldLedger ? round2(Number(oldOrder.unpaidAmount)) : 0;
        const rollbackDebtDelta = oldUnpaidForGuard === 0 ? 0 : (oldOrder.orderType === 'RETURN' ? oldUnpaidForGuard : -oldUnpaidForGuard);
        const postsNewLedgerForGuard = newStatus === OrderStatus.COMPLETED && oldOrder.orderType !== 'QUOTE' && targetLedgerApplied;
        const applyDebtDelta = postsNewLedgerForGuard && unpaidAmount !== 0
          ? (oldOrder.orderType === 'RETURN' ? -unpaidAmount : unpaidAmount)
          : 0;
        const partyBlockReason = editPartyBalanceBlockReason('customer', { isActive: newCust.isActive }, round2(rollbackDebtDelta + applyDebtDelta));
        if (partyBlockReason) throw new Error(partyBlockReason);
      }
      const totalCost = round2(resolvedItems.reduce((s: number, r: { costAmount: number }) => s + r.costAmount, 0));
      const totalProfit = round2(receivableAmount - freightAmount - totalCost);
      assertDocumentAmountWithinLimit(totalCost, '成本金额合计');
      assertDocumentAmountWithinLimit(totalProfit, '毛利合计');
      // v2.1.81：按「旧流水回滚 + 新流水入账/出账」的净变动校验每个受影响账户最终余额 >= 0
      const postsNewLedger = newStatus === OrderStatus.COMPLETED && oldOrder.orderType !== 'QUOTE' && targetLedgerApplied;
      const balancesAfterLock = new Map(lockedAccounts.map((account) => [account.id, Number(account.balance)]));
      const accountDeltas = accumulateAccountDeltas([
        ...oldFlows.map((flow) => ({
          accountId: flow.accountId,
          delta: rollbackAccountDelta(flow.direction === FundDirection.IN ? 'IN' : 'OUT', Number(flow.amount)),
        })),
        ...(postsNewLedger && receivedAmount > 0
          ? [{ accountId: newAccountId, delta: signedAccountDelta(oldOrder.orderType === 'RETURN' ? 'OUT' : 'IN', receivedAmount) }]
          : []),
      ]);
      if (postsNewLedger && receivedAmount > 0) {
        if (!newAccountId) throw new Error('存在实收/退款金额时必须选择有效的结算账户');
        const newAccount = lockedAccountById.get(newAccountId);
        if (!newAccount?.isActive) throw new Error('所选结算账户不存在或已停用');
      }
      const insufficientFund = findInsufficientFundAccount(balancesAfterLock, accountDeltas);
      if (insufficientFund) {
        const accountName = lockedAccountById.get(insufficientFund.accountId)?.name || insufficientFund.accountId;
        throw new Error(oldOrder.orderType === 'RETURN'
          ? `改单后资金账户「${accountName}」余额将为 ¥${insufficientFund.finalBalance.toFixed(2)}（退款金额超过账户可用余额），本次改单已取消`
          : `改单后资金账户「${accountName}」余额将为 ¥${insufficientFund.finalBalance.toFixed(2)}（原单收款已支出），请先补足账户余额再改单`);
      }

      // 第三步：若新状态为 COMPLETED 且非 QUOTE，应用新库存、新欠款与新资金流水
      if (postsNewLedger) {
        const applySign = oldOrder.orderType === 'RETURN' ? 1 : -1;
        for (const item of resolvedItems) {
          const st = stockMap.get(item.productId);
          if (!st) continue;
          const delta = round2(item.qty * item.unitRate * applySign);
          if (st.hasMultiSpec && !item.variantId) throw new Error(`多规格商品“${item.productName}”缺少规格 ID，不能提交改单`);
          if (item.variantId) {
            const variant = variantMap.get(item.variantId);
            if (!variant || variant.productId !== item.productId) throw new Error(`商品“${item.productName}”与所选规格不匹配`);
            const beforeQty = variant.qty;
            const afterQty = round2(beforeQty + delta);
            if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${item.spec || item.productName}”改单后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），本次改单已取消`);
            await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });
            variantMap.set(item.variantId, { ...variant, qty: afterQty });
            await tx.inventoryLog.create({ data: { productId: item.productId, variantId: item.variantId, changeQty: delta, beforeQty, afterQty, unitCost: item.unitCost, bizType: InventoryBizType.SALE_EDIT, bizId: oldOrder.id, bizNo: oldOrder.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `改单应用新规格数量 (${oldOrder.orderNo})` } });
            continue;
          }
          const after = round2(st.qty + delta);
          if (exceedsDecimalLimit(after, MAX_DECIMAL_12_2)) throw new Error(`商品“${item.productName}”改单后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），本次改单已取消`);
          await tx.inventoryLog.create({
            data: {
              productId: item.productId,
              changeQty: delta,
              beforeQty: st.qty,
              afterQty: after,
              unitCost: item.unitCost,
              bizType: InventoryBizType.SALE_EDIT,
              bizId: oldOrder.id,
              bizNo: oldOrder.orderNo,
              operatorId: auth.user.userId,
              operatorName: auth.user.name,
              remark: `改单应用新数量 (${oldOrder.orderNo})`,
            },
          });
          st.qty = after;
        }

        if (unpaidAmount !== 0) {
          const newDebtDelta = oldOrder.orderType === 'RETURN' ? -unpaidAmount : unpaidAmount;
          const debtRows = await tx.$queryRaw<Array<{ debt_balance: number }>>`SELECT debt_balance::float8 AS debt_balance FROM customers WHERE id = ${newCustomerId}`;
          if (debtRows.length && exceedsDecimalLimit(round2(Number(debtRows[0].debt_balance) + newDebtDelta), MAX_DECIMAL_12_2)) {
            throw new Error(`改单后客户累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
          await tx.customer.update({
            where: { id: newCustomerId },
            data: { debtBalance: { increment: newDebtDelta } },
          });
        }

        if (receivedAmount > 0 && newAccountId) {
          const isReturn = oldOrder.orderType === 'RETURN';
          if (!isReturn) {
            const accRows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${newAccountId}`;
            if (accRows.length && exceedsDecimalLimit(round2(Number(accRows[0].balance) + receivedAmount), MAX_DECIMAL_12_2)) {
              throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
            }
          }
          await tx.fundAccount.update({
            where: { id: newAccountId },
            data: { balance: isReturn ? { decrement: receivedAmount } : { increment: receivedAmount } },
          });
          const flowDate = d.orderDate ? parseBusinessDate(d.orderDate) : oldOrder.orderDate;
          const flowNo = await generateDocNo(tx, isReturn ? 'FKD' : 'SKD', flowDate);
          await tx.fundFlow.create({
            data: {
              flowNo,
              flowType: isReturn ? FundFlowType.SALE_REFUND : FundFlowType.SALE_RECEIPT,
              direction: isReturn ? FundDirection.OUT : FundDirection.IN,
              status: OrderStatus.COMPLETED,
              accountId: newAccountId,
              amount: receivedAmount,
              customerId: newCustomerId,
              salesOrderId: oldOrder.id,
              bizDate: flowDate,
              operatorId: auth.user.userId,
              operatorName: auth.user.name,
              remark: `改单重算随单收款 (${oldOrder.orderNo})`,
            },
          });
        }
      }

      // 将所有受影响商品的最终库存落库。
      // v2.1.81：中间态（回滚旧单 / 逐行应用新单）不再判负，这里按**最终库存**统一校验：
      //  - 多规格：逐规格最终库存 + 商品合计；
      //  - 单规格：直接看回滚/应用后的最终数量（补上「原退货单改草稿/删掉单规格商品」的终态拦截）。
      for (const [pid, st] of stockMap.entries()) {
        if (st.hasMultiSpec) {
          const variants = await tx.productVariant.findMany({ where: { productId: pid }, select: { stockQty: true, specName: true } });
          const finalQty = round2(variants.reduce((sum, variant) => sum + Number(variant.stockQty), 0));
          if (exceedsDecimalLimit(finalQty, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${st.name}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），本次改单已取消`);
          if (!allowNeg) {
            const negative = findNegativeFinalStock([
              ...variants.map((variant) => ({ label: `规格“${variant.specName || st.name}”`, qty: Number(variant.stockQty) })),
              { label: `商品“${st.name}”`, qty: finalQty },
            ]);
            if (negative) throw new Error(`改单后${negative.label}最终库存为 ${negative.qty}，不允许负库存，本次改单已取消`);
          }
          await tx.product.update({ where: { id: pid }, data: { stockQty: finalQty } });
          continue;
        }
        if (!allowNeg) {
          const negative = findNegativeFinalStock([{ label: `商品“${st.name}”`, qty: st.qty }]);
          if (negative) throw new Error(`改单后${negative.label}最终库存为 ${negative.qty}，不允许负库存，本次改单已取消`);
        }
        await tx.product.update({ where: { id: pid }, data: { stockQty: st.qty } });
      }

      // 替换明细行并更新主单
      await tx.salesOrderItem.deleteMany({ where: { orderId: id } });
      const saved = await tx.salesOrder.update({
        where: { id },
        data: {
          status: newStatus,
          orderDate: d.orderDate ? parseBusinessDate(d.orderDate) : oldOrder.orderDate,
          customerId: newCust.id,
          customerName: newCust.name,
          salespersonId: resolvedSalesperson?.id || oldOrder.salespersonId,
          salespersonName: resolvedSalesperson?.name || oldOrder.salespersonName,
          totalQty,
          goodsAmount,
          discountPercent,
          discountedAmount,
          freightAmount,
          receivableAmount,
          receivedAmount,
          unpaidAmount,
          costAmount: totalCost,
          grossProfit: totalProfit,
          paymentStatus,
          accountId: newAccountId,
          deliveryCompany: d.deliveryCompany ?? oldOrder.deliveryCompany,
          trackingNo: d.trackingNo ?? oldOrder.trackingNo,
          deliveryAddress: canWriteSensitiveText ? (d.deliveryAddress ?? oldOrder.deliveryAddress) : oldOrder.deliveryAddress,
          receiverName: d.receiverName ?? oldOrder.receiverName,
          receiverPhone: canWriteReceiverPhone ? (d.receiverPhone ?? oldOrder.receiverPhone) : oldOrder.receiverPhone,
          remark: canWriteSensitiveText ? (d.remark ?? oldOrder.remark) : oldOrder.remark,
          attachments: d.attachments ?? oldOrder.attachments,
          items: { create: resolvedItems },
        },
        include: { items: true },
      });

      // Rebuild affected price summaries from the now-effective order history.
      // This removes this order's old contribution (including for a former
      // customer/product/variant) and preserves the latest remaining sale.
      if (oldOrder.orderType === 'SALE') {
        const affectedItems = [...oldOrder.items, ...resolvedItems].map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
        }));
        for (const cid of [...new Set([oldOrder.customerId, newCustomerId])].sort()) {
          await recomputeCustomerSalePrices(tx, cid, affectedItems);
        }
      }

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'ORDER_UPDATE',
          entityType: 'SalesOrder',
          entityId: id,
          ipAddress: ip,
          summary: `修改销售单 ${oldOrder.orderNo}：应收 ¥${Number(oldOrder.receivableAmount).toFixed(2)} -> ¥${receivableAmount.toFixed(2)}，实收 ¥${Number(oldOrder.receivedAmount).toFixed(2)} -> ¥${receivedAmount.toFixed(2)}，已事务回滚并重算库存/欠款${forceOverwrite ? '（强制覆盖并发冲突版本）' : ''}`,
        },
        tx
      );

      // v2.1.91：改单后打印要的是重算后的实时欠款与结算账户名（与 POST /api/sales 同一口径）
      const freshCustomer = await tx.customer.findUnique({
        where: { id: newCust.id },
        select: { id: true, name: true, debtBalance: true },
      });
      const freshAccount = newAccountId
        ? await tx.fundAccount.findUnique({ where: { id: newAccountId }, select: { id: true, name: true } })
        : null;

      return { conflict: false as const, order: { ...saved, customer: freshCustomer, account: freshAccount } };
    });

    if (txResult.conflict) {
      return NextResponse.json(
        {
          error: '该单据已被其他设备或人员修改，为防止覆盖对方修改已拦截本次保存',
          conflict: true,
          latestUpdatedAt: txResult.latestUpdatedAt,
          latestOrder: serializeForRole(txResult.latestOrder, auth.user.role, auth.user.permissions),
        },
        { status: 409 }
      );
    }

    void dispatchTenantNotification(auth.user.tenantSchema, 'sales_updated', {
      docNo: txResult.order.orderNo, amount: txResult.order.receivableAmount, operator: auth.user.name,
    });
    return NextResponse.json(serializeForRole({ order: txResult.order }, auth.user.role, auth.user.permissions));
  } catch (err) {
    if (err instanceof NotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof BelowPurchasePriceError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    return NextResponse.json({ error: safeErrorMessage(err, '修改单据失败') }, { status: 400 });
  }
}
