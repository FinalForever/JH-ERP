import { parseBusinessDate } from '@/lib/business-date';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { FundDirection, FundFlowType, InventoryBizType, OrderStatus, PaymentStatus, Prisma } from '@/generated/prisma/client';
import { prisma, enterTenantSchema } from '@/lib/prisma';
import { requireAuth, getClientIp } from '@/lib/auth';
import { requireAnyPermission, requirePermission } from '@/lib/permissions';
import { writeAuditLog } from '@/lib/audit';
import { generateDocNo } from '@/lib/sequence';
import { calcPaymentStatus, parsePagination, round2, sumMoney } from '@/lib/money';
import { hasAtMostDecimalPlaces } from '@/lib/input-bounds';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, assertDocumentAmountWithinLimit, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { hashPurchaseReturnIntent, isValidIdempotencyKey } from '@/lib/purchase-return-idempotency';
import { safeErrorMessage } from '@/lib/api-error';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '@/lib/security';
import { withReturnDisplayFields, type PurchaseReturnDisplaySource } from '@/lib/purchase-return-display';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { AllocationRetryError, withAllocationRetry } from '@/lib/payment-allocation';

const schema = z.object({
  sourcePurchaseOrderId: z.string().min(1),
  accountId: z.string().nullable().optional(),
  remark: z.string().trim().max(500).nullable().optional(),
  // v2.1.93：退货数量也要装得进 Decimal(12,2)，超限直接 400（旧代码只有 `.positive()`）
  items: z.array(z.object({ sourcePurchaseOrderItemId: z.string().min(1), qty: z.number().finite().positive().max(MAX_DECIMAL_12_2, '退货数量超出可处理范围') })).min(1).max(500, '单张退货单最多 500 行商品'),
}).superRefine((data, ctx) => {
  const seen = new Set<string>();
  data.items.forEach((item, index) => {
    if (seen.has(item.sourcePurchaseOrderItemId)) {
      ctx.addIssue({ code: 'custom', path: ['items', index, 'sourcePurchaseOrderItemId'], message: '同一来源商品不能重复填写，请合并退货数量' });
    }
    seen.add(item.sourcePurchaseOrderItemId);
    if (!hasAtMostDecimalPlaces(item.qty, 2)) {
      ctx.addIssue({ code: 'custom', path: ['items', index, 'qty'], message: '退货数量最多支持两位小数' });
    }
  });
});

class IdempotencyConflictError extends Error {}
class PermissionDeniedError extends Error {}

function replayResponse(existing: unknown, requestHash: string) {
  const order = existing as { requestHash?: string | null } | null;
  if (!order) return null;
  if (order.requestHash !== requestHash) throw new IdempotencyConflictError('该幂等键已用于不同的退货请求，请重新确认当前内容');
  return existing;
}

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const params = req.nextUrl.searchParams;
  const isSourceOrders = params.get('sourceOrders') === '1';
  // v2.2.13：新建采购退货时需拉取来源采购单选项（sourceOrders=1），允许仅有 purchases.create 的录入员访问
  const permissionError = isSourceOrders
    ? requireAnyPermission(auth.user, ['purchases.view', 'purchases.create'])
    : requirePermission(auth.user, 'purchases.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  if (isSourceOrders) {
    const supplierId = params.get('supplierId');
    if (!supplierId) {
      // v2.1.93：没有 suppliers.view 的员工也要能建退货单（他可能只有 purchases.create）。
      // 旧代码这里直接返回空，前端只能无条件去拉 `/api/suppliers`（403）；
      // 现在按需从「有已完成采购单的供应商」聚合一份最小选项（只有 id 与名称）。
      if (params.get('supplierOptions') !== '1') return NextResponse.json({ sourceOrders: [], accounts: [] });
      const [supplierRows, accounts] = await Promise.all([
        prisma.purchaseOrder.findMany({ where: { status: OrderStatus.COMPLETED }, select: { supplierId: true }, distinct: ['supplierId'] }),
        prisma.fundAccount.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      ]);
      const supplierOptions = await prisma.supplier.findMany({
        where: { id: { in: supplierRows.map((row) => row.supplierId) }, isActive: true },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      });
      return NextResponse.json({ sourceOrders: [], accounts, supplierOptions });
    }
    const [orders, accounts] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where: { supplierId, status: OrderStatus.COMPLETED },
        include: {
          items: true,
          supplier: { select: { name: true, payableBalance: true } },
          purchaseReturns: { where: { status: { not: OrderStatus.VOIDED } }, include: { items: true } },
        },
        orderBy: { orderDate: 'desc' },
      }),
      prisma.fundAccount.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    ]);
    const sourceOrders = orders.map((order) => ({
      id: order.id,
      orderNo: order.orderNo,
      orderDate: order.orderDate,
      supplierId: order.supplierId,
      supplierName: order.supplier.name,
      supplierPayableBalance: Number(order.supplier.payableBalance),
      unpaidAmount: Number(order.unpaidAmount),
      items: order.items.map((item) => {
        const returned = sumMoney(
          order.purchaseReturns
            .flatMap((ret) => ret.items)
            .filter((line) => line.sourcePurchaseOrderItemId === item.id)
            .map((line) => line.qty)
        );
        return {
          id: item.id,
          productId: item.productId,
          variantId: item.variantId,
          productName: item.productName,
          spec: item.spec,
          unit: item.unit,
          unitRate: Number(item.unitRate),
          qty: Number(item.qty),
          unitPrice: Number(item.unitPrice),
          returnedQty: returned,
          remainingQty: round2(Number(item.qty) - returned),
        };
      }).filter((item) => item.remainingQty > 0),
    })).filter((order) => order.items.length > 0);
    return NextResponse.json(serializeForRole({ sourceOrders, accounts }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
  }

  const { page, pageSize, skip, take } = parsePagination(params);
  const where: Prisma.PurchaseReturnWhereInput = params.get('hideVoided') === '1'
    ? { status: { not: OrderStatus.VOIDED } }
    : {};
  const [items, total, aggregate] = await Promise.all([
    prisma.purchaseReturn.findMany({
      where,
      include: { supplier: { select: { name: true } }, sourcePurchaseOrder: { select: { orderNo: true } }, account: { select: { name: true } }, items: true },
      orderBy: { createdAt: 'desc' }, skip, take,
    }),
    prisma.purchaseReturn.count({ where }),
    // v2.1.91：顶部汇总永远排除已作废退货单（列表在 `hideVoided=1` 时才过滤，汇总不能跟着漏）
    prisma.purchaseReturn.aggregate({ where: { ...where, status: { not: OrderStatus.VOIDED } }, _sum: { totalAmount: true, debtOffsetAmount: true, cashRefundAmount: true } }),
  ]);
  return NextResponse.json(serializeForRole({
    items: items.map(withReturnDisplayFields),
    total,
    page,
    pageSize,
    summary: {
      totalAmount: aggregate._sum.totalAmount ?? 0,
      debtOffsetAmount: aggregate._sum.debtOffsetAmount ?? 0,
      cashRefundAmount: aggregate._sum.cashRefundAmount ?? 0,
    },
  }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.create');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = schema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || '退货参数错误' }, { status: 400 });
  const data = parsed.data;
  const idempotencyKey = req.headers.get('idempotency-key')?.trim() || '';
  if (!isValidIdempotencyKey(idempotencyKey)) {
    return NextResponse.json({ error: '缺少有效的 Idempotency-Key 请求头，请使用每次退货提交唯一且重试时保持不变的键' }, { status: 400 });
  }
  const requestHash = hashPurchaseReturnIntent(data);
  const ipAddress = getClientIp(req);

  try {
    const prior = await prisma.purchaseReturn.findUnique({
      where: { idempotencyKey },
      include: { items: true, allocations: true },
    });
    const replay = replayResponse(prior, requestHash);
    // v2.1.84：幂等快路径与正常返回、异常重放一样按角色脱敏（旧代码直接回传含应付/退款等
    // 敏感金额的原始记录，使无权限员工绕开 PURCHASE_SERIALIZATION_OPTIONS）。
    if (replay) {
      return NextResponse.json(serializeForRole({ order: replay, replayed: true }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
    }

    const result = await withAllocationRetry(() => prisma.$transaction(async (tx) => {
      // Match purchase edit/void routes: lock affected purchase orders in stable ID order before the supplier.
      const header = await tx.purchaseOrder.findUnique({ where: { id: data.sourcePurchaseOrderId }, select: { supplierId: true } });
      if (!header) throw new Error('来源进货单不存在');
      const candidateDebtOrders = await tx.purchaseOrder.findMany({
        where: { supplierId: header.supplierId, status: OrderStatus.COMPLETED, unpaidAmount: { gt: 0 } },
        select: { id: true },
      });
      const purchaseOrderIds = [...new Set([data.sourcePurchaseOrderId, ...candidateDebtOrders.map((order) => order.id)])].sort();
      for (const id of purchaseOrderIds) {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`;
      }
      const lockedOrderIds = new Set(purchaseOrderIds);
      const suppliers = await tx.$queryRaw<Array<{ id: string; payable_balance: number; is_active: boolean }>>`
        SELECT id, payable_balance::float8 AS payable_balance, is_active FROM suppliers WHERE id = ${header.supplierId} FOR UPDATE
      `;
      if (!suppliers.length) throw new Error('供应商不存在');
      // v2.1.90：供应商已软删除时不能退货——退回的钱与冲抵额都会写进一份列表里看不见的档案
      if (!suppliers[0].is_active) throw new Error('供应商已删除，请先恢复供应商档案后再退货');

      // v2.1.84：锁完单据与供应商后立刻重查 FIFO 候选集，而不是等到锁完商品/规格/账户再查。
      // 候选集变大（窗口里新增了未付进货单，或有单据被恢复成未付）时，那些行还没锁；
      // 继续往下就会「持供应商锁去取 purchase_orders 行锁」，与进货建单/改单的「先单据、后供应商」
      // 正好相反（40P01）。所以直接放弃本事务，由 withAllocationRetry 重跑一次干净的单向加锁。
      const debtOrders = await tx.purchaseOrder.findMany({
        where: { supplierId: header.supplierId, status: OrderStatus.COMPLETED, unpaidAmount: { gt: 0 } },
        orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      if (debtOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError();

      const duplicate = await tx.purchaseReturn.findUnique({ where: { idempotencyKey }, include: { items: true, allocations: true } });
      const duplicateReplay = replayResponse(duplicate, requestHash);
      if (duplicateReplay) return { order: duplicateReplay, replayed: true as const };

      const source = await tx.purchaseOrder.findUnique({ where: { id: data.sourcePurchaseOrderId }, include: { items: true } });
      if (!source || source.status !== OrderStatus.COMPLETED) throw new Error('仅可对有效的已完成进货单退货');
      if (source.supplierId !== header.supplierId) throw new Error('来源单供应商已变化，请重试');

      const sourceItemIds = data.items.map((item) => item.sourcePurchaseOrderItemId).sort();
      for (const id of sourceItemIds) {
        await tx.$queryRaw`SELECT id FROM purchase_order_items WHERE id = ${id} FOR UPDATE`;
      }
      const allReturns = await tx.purchaseReturn.findMany({
        where: { sourcePurchaseOrderId: source.id, status: { not: OrderStatus.VOIDED } },
        include: { items: true },
      });
      const returnedByItem = new Map<string, number>();
      for (const ret of allReturns) {
        for (const item of ret.items) {
          returnedByItem.set(item.sourcePurchaseOrderItemId, round2((returnedByItem.get(item.sourcePurchaseOrderItemId) || 0) + Number(item.qty)));
        }
      }
      const sourceItems = new Map(source.items.map((item) => [item.id, item]));
      const lines = data.items.map((input) => {
        const item = sourceItems.get(input.sourcePurchaseOrderItemId);
        if (!item) throw new Error('退货明细不属于来源进货单');
        const qty = round2(input.qty);
        if (qty > round2(Number(item.qty) - (returnedByItem.get(item.id) || 0))) {
          throw new Error(`商品“${item.productName}”退货数量超过可退数量`);
        }
        const basicQty = round2(qty * Number(item.unitRate));
        if (basicQty <= 0) {
          throw new Error(`商品“${item.productName}”换算后退货数量必须大于 0`);
        }
        return { source: item, qty, basicQty, amount: round2(Number(item.unitPrice) * qty) };
      });
      const total = round2(lines.reduce((sum, line) => sum + line.amount, 0));
      // v2.1.93：退货单合计也落 Decimal(12,2)，超限给 400 而不是写库时 22003 → 500
      assertDocumentAmountWithinLimit(total, '退货金额合计');
      const payable = Number(suppliers[0].payable_balance);
      const debtOffset = round2(Math.min(total, Math.max(0, payable)));
      const cashRefund = round2(total - debtOffset);
      if (cashRefund > 0 && !data.accountId) throw new Error('退款超过供应商应付余额，请选择退款资金账户');
      if (cashRefund > 0) {
        // v2.1.90：旧代码检查的是不存在的权限键 `finance.create`（`requirePermission` 对未知键一律拒绝），
        // 于是「退款超过供应商应付、需要走资金账户」的采购退货对所有人都 403。与 `POST /api/finance` 的
        // 付款口径一致，改用真实存在的 `finance.pay`。
        const financePermissionError = requirePermission(auth.user, 'finance.pay');
        if (financePermissionError) throw new PermissionDeniedError('无供应商退款权限（需要「供应商付款核销」权限）');
      }

      const productIds = [...new Set(lines.map((line) => line.source.productId))].sort();
      // v2.1.90：锁商品时一并读 is_active / has_multi_spec。旧代码只锁不看：
      // 已删除商品能被退回（库存写回空档案），单/多规格形态变化后的历史明细也能直接回滚库存，
      // 造成「父表-规格」库存关系错乱。两种都在写库前拒绝。
      const productStates = new Map<string, { isActive: boolean; hasMultiSpec: boolean }>();
      for (const id of productIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; has_multi_spec: boolean }>>`
          SELECT id, is_active, has_multi_spec FROM products WHERE id = ${id} FOR UPDATE
        `;
        if (rows[0]) productStates.set(id, { isActive: rows[0].is_active, hasMultiSpec: rows[0].has_multi_spec });
      }
      for (const line of lines) {
        const state = productStates.get(line.source.productId);
        if (!state) throw new Error(`商品“${line.source.productName}”不存在，无法退货`);
        if (!state.isActive) throw new Error(`商品“${line.source.productName}”已删除，请先恢复商品档案后再退货`);
        if (state.hasMultiSpec && !line.source.variantId) {
          throw new Error(`商品“${line.source.productName}”是多规格商品但原明细没有规格编号，无法安全退货`);
        }
        if (!state.hasMultiSpec && line.source.variantId) {
          throw new Error(`商品“${line.source.productName}”的规格关联已失效（商品已不是多规格），无法安全退货`);
        }
      }
      const variantIds = [...new Set(lines.map((line) => line.source.variantId).filter((id): id is string => Boolean(id)))].sort();
      for (const id of variantIds) await tx.$queryRaw`SELECT id FROM product_variants WHERE id = ${id} FOR UPDATE`;
      if (cashRefund > 0) {
        const accounts = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
          SELECT id, is_active FROM fund_accounts WHERE id = ${data.accountId} FOR UPDATE
        `;
        if (!accounts[0]?.is_active) throw new Error('退款账户不存在或已停用');
      }

      // v2.1.84：FIFO 候选集（`debtOrders`）已在锁完供应商之后重查并校验过「全部落在已锁集合内」，
      // 这里直接用它冲应付：这些 purchase_orders 行都已在手上，不会再反向去抢别人的锁。
      const orderDate = parseBusinessDate();
      const returnNo = await generateDocNo(tx, 'JHT', orderDate);
      const created = await tx.purchaseReturn.create({
        data: {
          returnNo,
          idempotencyKey,
          requestHash,
          sourcePurchaseOrderId: source.id,
          supplierId: source.supplierId,
          accountId: cashRefund > 0 ? data.accountId : null,
          orderDate,
          totalAmount: total,
          debtOffsetAmount: debtOffset,
          cashRefundAmount: cashRefund,
          status: OrderStatus.COMPLETED,
          remark: data.remark?.trim() || null,
          operatorId: auth.user.userId,
          operatorName: auth.user.name,
          ipAddress,
          items: {
            create: lines.map((line) => ({
              sourcePurchaseOrderItemId: line.source.id,
              productId: line.source.productId,
              variantId: line.source.variantId,
              productName: line.source.productName,
              spec: line.source.spec,
              unit: line.source.unit,
              unitRate: line.source.unitRate,
              qty: line.qty,
              unitPrice: line.source.unitPrice,
              amount: line.amount,
            })),
          },
        },
      });

      let remainingOffset = debtOffset;
      for (const debtOrder of debtOrders) {
        if (remainingOffset <= 0) break;
        const allocation = round2(Math.min(remainingOffset, Number(debtOrder.unpaidAmount)));
        if (allocation <= 0) continue;
        const unpaidAmount = round2(Number(debtOrder.unpaidAmount) - allocation);
        const payableAmount = round2(Number(debtOrder.payableAmount) - allocation);
        await tx.purchaseOrder.update({
          where: { id: debtOrder.id },
          data: { payableAmount, unpaidAmount, paymentStatus: calcPaymentStatus(payableAmount, Number(debtOrder.paidAmount)) },
        });
        await tx.purchaseReturnDebtAllocation.create({ data: { returnId: created.id, purchaseOrderId: debtOrder.id, amount: allocation } });
        remainingOffset = round2(remainingOffset - allocation);
      }
      // Any remaining supplier balance may be opening debt not associated with a purchase order.
      await tx.supplier.update({ where: { id: source.supplierId }, data: { payableBalance: { decrement: debtOffset } } });

      const settings = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { allowNegativeStock: true } });
      const allowNegativeStock = settings?.allowNegativeStock ?? true;
      for (const line of lines) {
        const basicQty = line.basicQty;
        if (line.source.variantId) {
          const rows = await tx.$queryRaw<Array<{ stock_qty: number; initial_cost: number }>>`
            SELECT stock_qty::float8 AS stock_qty, initial_cost::float8 AS initial_cost
            FROM product_variants WHERE id = ${line.source.variantId}
          `;
          const beforeQty = Number(rows[0]?.stock_qty || 0);
          const afterQty = round2(beforeQty - basicQty);
          if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${line.source.spec || line.source.productName}”退货后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小退货数量`);
          if (!allowNegativeStock && afterQty < 0) throw new Error(`规格“${line.source.spec || line.source.productName}”库存不足，无法退货`);
          await tx.productVariant.update({ where: { id: line.source.variantId }, data: { stockQty: afterQty } });
          const variants = await tx.productVariant.findMany({ where: { productId: line.source.productId }, select: { stockQty: true } });
          const parentQty = round2(variants.reduce((sum, variant) => sum + Number(variant.stockQty), 0));
          if (exceedsDecimalLimit(parentQty, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${line.source.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小退货数量`);
          await tx.product.update({ where: { id: line.source.productId }, data: { stockQty: parentQty } });
          await tx.inventoryLog.create({
            data: {
              productId: line.source.productId, variantId: line.source.variantId, changeQty: -basicQty,
              beforeQty, afterQty, unitCost: Number(rows[0]?.initial_cost || 0), bizType: InventoryBizType.PURCHASE_RETURN,
              bizId: created.id, bizNo: returnNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `采购退货 ${returnNo}`,
            },
          });
        } else {
          const rows = await tx.$queryRaw<Array<{ stock_qty: number; cost_price: number }>>`
            SELECT stock_qty::float8 AS stock_qty, cost_price::float8 AS cost_price FROM products WHERE id = ${line.source.productId}
          `;
          const beforeQty = Number(rows[0]?.stock_qty || 0);
          const afterQty = round2(beforeQty - basicQty);
          if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`商品“${line.source.productName}”退货后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小退货数量`);
          if (!allowNegativeStock && afterQty < 0) throw new Error(`商品“${line.source.productName}”库存不足，无法退货`);
          await tx.product.update({ where: { id: line.source.productId }, data: { stockQty: afterQty } });
          await tx.inventoryLog.create({
            data: {
              productId: line.source.productId, changeQty: -basicQty, beforeQty, afterQty,
              unitCost: Number(rows[0]?.cost_price || 0), bizType: InventoryBizType.PURCHASE_RETURN,
              bizId: created.id, bizNo: returnNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `采购退货 ${returnNo}`,
            },
          });
        }
      }

      if (cashRefund > 0) {
        const accRows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${data.accountId!}`;
        if (accRows.length && exceedsDecimalLimit(round2(Number(accRows[0].balance) + cashRefund), MAX_DECIMAL_12_2)) {
          throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
        await tx.fundAccount.update({ where: { id: data.accountId! }, data: { balance: { increment: cashRefund } } });
        await tx.fundFlow.create({
          data: {
            flowNo: await generateDocNo(tx, 'FKD', orderDate), flowType: FundFlowType.SUPPLIER_REFUND,
            status: OrderStatus.COMPLETED, direction: FundDirection.IN, accountId: data.accountId!, amount: cashRefund,
            supplierId: source.supplierId, purchaseOrderId: source.id, purchaseReturnId: created.id, bizDate: orderDate,
            operatorId: auth.user.userId, operatorName: auth.user.name, remark: `采购退货退款 ${returnNo}`,
          },
        });
      }
      await writeAuditLog({
        userId: auth.user.userId, username: auth.user.username, action: 'PURCHASE_RETURN_CREATE', entityType: 'PurchaseReturn',
        entityId: created.id, ipAddress, summary: `创建供应商退货 ${returnNo}，金额 ${total}`,
      }, tx);
      return { order: await tx.purchaseReturn.findUnique({ where: { id: created.id }, include: { items: true, allocations: true, supplier: { select: { name: true } }, sourcePurchaseOrder: { select: { orderNo: true } } } }), replayed: false as const };
    }));

    if (!result.replayed && result.order) {
      const order = result.order as { returnNo?: string; totalAmount?: unknown; debtOffsetAmount?: unknown; cashRefundAmount?: unknown };
      void dispatchTenantNotification(auth.user.tenantSchema, 'purchase_return_created', {
        docNo: order.returnNo, amount: order.totalAmount, debtOffset: order.debtOffsetAmount, refund: order.cashRefundAmount, operator: auth.user.name,
      });
    }
    const createdOrder = result.order ? withReturnDisplayFields(result.order as PurchaseReturnDisplaySource) : result.order;
    return NextResponse.json(serializeForRole({ order: createdOrder, replayed: result.replayed }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
  } catch (error) {
    if (error instanceof PermissionDeniedError) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof IdempotencyConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    const existing = await prisma.purchaseReturn.findUnique({ where: { idempotencyKey }, include: { items: true, allocations: true, supplier: { select: { name: true } }, sourcePurchaseOrder: { select: { orderNo: true } } } }).catch(() => null);
    if (existing) {
      try {
        const replay = replayResponse(existing, requestHash);
        if (replay) return NextResponse.json(serializeForRole({ order: withReturnDisplayFields(replay as PurchaseReturnDisplaySource), replayed: true }, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS));
      } catch (conflict) {
        if (conflict instanceof IdempotencyConflictError) return NextResponse.json({ error: conflict.message }, { status: 409 });
      }
    }
    return NextResponse.json({ error: safeErrorMessage(error, '创建采购退货失败') }, { status: 400 });
  }
}
