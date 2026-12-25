import { calcPaymentStatus } from '@/lib/money';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { InventoryBizType, OrderStatus, PaymentStatus } from '@/generated/prisma/client';
import { prisma, enterTenantSchema } from '@/lib/prisma';
import { requireAuth, getClientIp } from '@/lib/auth';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { writeAuditLog } from '@/lib/audit';
import { safeErrorMessage } from '@/lib/api-error';
import { round2 } from '@/lib/money';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '@/lib/security';
import { withReturnDisplayFields } from '@/lib/purchase-return-display';
import { voidPartyBlockReason } from '@/lib/party-document-guards';

const bodySchema = z.object({ action: z.literal('void') });

class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionDeniedError';
  }
}

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, ctx: RouteContext) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);
  const { id } = await ctx.params;
  const order = await prisma.purchaseReturn.findUnique({
    where: { id },
    include: {
      items: true,
      allocations: { include: { purchaseOrder: { select: { id: true, orderNo: true } } } },
      supplier: { select: { name: true } },
      sourcePurchaseOrder: { select: { id: true, orderNo: true } },
      account: { select: { id: true, name: true } },
    },
  });
  if (!order) return NextResponse.json({ error: '采购退货单不存在' }, { status: 404 });
  return NextResponse.json({
    order: serializeForRole(withReturnDisplayFields(order), auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS),
  });
}

export async function PATCH(req: NextRequest, ctx: RouteContext) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'purchases.void');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = bodySchema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: '无效操作' }, { status: 400 });
  const { id } = await ctx.params;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const header = await tx.purchaseReturn.findUnique({
        where: { id },
        select: { supplierId: true, sourcePurchaseOrderId: true, accountId: true },
      });
      if (!header) throw new NotFoundError('采购退货单不存在');
      const allocationHeaders = await tx.purchaseReturnDebtAllocation.findMany({ where: { returnId: id }, select: { purchaseOrderId: true } });
      const purchaseOrderIds = [...new Set([header.sourcePurchaseOrderId, ...allocationHeaders.map((row) => row.purchaseOrderId)])].sort();
      // Same stable lock order as creation and purchase document edits: purchase rows before supplier.
      for (const purchaseOrderId of purchaseOrderIds) {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${purchaseOrderId} FOR UPDATE`;
      }
      const suppliers = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
        SELECT id, is_active FROM suppliers WHERE id = ${header.supplierId} FOR UPDATE
      `;
      if (!suppliers.length) throw new Error('供应商不存在');
      await tx.$queryRaw`SELECT id FROM purchase_returns WHERE id = ${id} FOR UPDATE`;
      const order = await tx.purchaseReturn.findUnique({ where: { id }, include: { items: true, allocations: true } });
      if (!order) throw new NotFoundError('采购退货单不存在');
      if (order.status === OrderStatus.VOIDED) return { order, replayed: true as const };
      // v2.1.90：作废会把 `debt_offset_amount` 加回供应商应付；供应商已软删除且本次确实会改动余额时拒绝。
      // 供应商行已在上面以 `FOR UPDATE` 锁住，这里读到的是锁后的 `is_active`。
      const voidPartyBlock = voidPartyBlockReason('supplier', { isActive: suppliers[0].is_active }, round2(Number(order.debtOffsetAmount)));
      if (voidPartyBlock) throw new Error(voidPartyBlock);

      const productIds = [...new Set(order.items.map((item) => item.productId))].sort();
      for (const productId of productIds) await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
      // v2.1.93：锁后把商品形态与规格归属一起读出来。旧代码只锁行、不验形态：商品之后被改成多规格
      // （或规格被挪到别的商品下）时，作废退货会把基础数量直接加回商品级库存，多规格商品的规格库存
      // 与商品库存从此对不上，且流水记在错误的对象上。参照作废进货单的同一组校验。
      const productStates = new Map<string, boolean>();
      for (const productId of productIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; has_multi_spec: boolean }>>`
          SELECT id, has_multi_spec FROM products WHERE id = ${productId}
        `;
        if (rows[0]) productStates.set(productId, rows[0].has_multi_spec);
      }
      const variantIds = [...new Set(order.items.map((item) => item.variantId).filter((value): value is string => Boolean(value)))].sort();
      for (const variantId of variantIds) await tx.$queryRaw`SELECT id FROM product_variants WHERE id = ${variantId} FOR UPDATE`;
      const variantOwners = new Map<string, string>();
      for (const variantId of variantIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; product_id: string }>>`
          SELECT id, product_id FROM product_variants WHERE id = ${variantId}
        `;
        if (rows[0]) variantOwners.set(variantId, rows[0].product_id);
      }
      if (order.cashRefundAmount.gt(0)) {
        if (!hasPermission(auth.user, 'finance.pay')) {
          throw new PermissionDeniedError('作废涉及资金退款的采购退货单需要「付款」权限');
        }
        if (!order.accountId) throw new Error('原退款账户缺失');
        const accountRows = await tx.$queryRaw<Array<{ balance: number }>>`
          SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${order.accountId} FOR UPDATE
        `;
        if (!accountRows[0] || round2(Number(accountRows[0].balance) - Number(order.cashRefundAmount)) < 0) {
          throw new Error('退款账户余额不足，不能作废退货');
        }
      }

      for (const item of order.items) {
        // v2.1.93：作废前先校验单据形态与当前商品/规格是否一致，不一致就拒绝（而不是把库存记错地方）
        if (productStates.get(item.productId) === true && !item.variantId) {
          throw new Error(`退货单商品“${item.productName}”已是多规格商品但历史明细无规格编号，无法安全作废`);
        }
        if (item.variantId && variantOwners.get(item.variantId) !== item.productId) {
          throw new Error(`退货单规格关联已失效，无法安全作废：${item.productName}`);
        }
        const basicQty = round2(Number(item.qty) * Number(item.unitRate));
        if (item.variantId) {
          const rows = await tx.$queryRaw<Array<{ stock_qty: number; initial_cost: number }>>`
            SELECT stock_qty::float8 AS stock_qty, initial_cost::float8 AS initial_cost
            FROM product_variants WHERE id = ${item.variantId}
          `;
          const beforeQty = Number(rows[0]?.stock_qty || 0);
          const afterQty = round2(beforeQty + basicQty);
          if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${item.spec || item.productName}”作废恢复后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），无法安全作废`);
          await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });
          const variants = await tx.productVariant.findMany({ where: { productId: item.productId }, select: { stockQty: true } });
          const parentQty = round2(variants.reduce((sum, variant) => sum + Number(variant.stockQty), 0));
          if (exceedsDecimalLimit(parentQty, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${item.productName}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），无法安全作废`);
          await tx.product.update({ where: { id: item.productId }, data: { stockQty: parentQty } });
          await tx.inventoryLog.create({
            data: {
              productId: item.productId, variantId: item.variantId, changeQty: basicQty, beforeQty, afterQty,
              unitCost: Number(rows[0]?.initial_cost || 0), bizType: InventoryBizType.PURCHASE_RETURN_VOID,
              bizId: order.id, bizNo: order.returnNo, operatorId: auth.user.userId, operatorName: auth.user.name,
              remark: `作废退货恢复库存 ${order.returnNo}`,
            },
          });
        } else {
          const rows = await tx.$queryRaw<Array<{ stock_qty: number; cost_price: number }>>`
            SELECT stock_qty::float8 AS stock_qty, cost_price::float8 AS cost_price FROM products WHERE id = ${item.productId}
          `;
          const beforeQty = Number(rows[0]?.stock_qty || 0);
          const afterQty = round2(beforeQty + basicQty);
          if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`商品“${item.productName}”作废恢复后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），无法安全作废`);
          await tx.product.update({ where: { id: item.productId }, data: { stockQty: afterQty } });
          await tx.inventoryLog.create({
            data: {
              productId: item.productId, changeQty: basicQty, beforeQty, afterQty,
              unitCost: Number(rows[0]?.cost_price || 0), bizType: InventoryBizType.PURCHASE_RETURN_VOID,
              bizId: order.id, bizNo: order.returnNo, operatorId: auth.user.userId, operatorName: auth.user.name,
              remark: `作废退货恢复库存 ${order.returnNo}`,
            },
          });
        }
      }

      for (const allocation of order.allocations) {
        const purchaseOrder = await tx.purchaseOrder.findUnique({
          where: { id: allocation.purchaseOrderId },
          select: { payableAmount: true, paidAmount: true, unpaidAmount: true },
        });
        if (!purchaseOrder) throw new Error('退货欠款分摊对应的采购单不存在，已拒绝部分回滚');
        const payableAmount = round2(Number(purchaseOrder.payableAmount) + Number(allocation.amount));
        const unpaidAmount = round2(Number(purchaseOrder.unpaidAmount) + Number(allocation.amount));
        await tx.purchaseOrder.update({
          where: { id: allocation.purchaseOrderId },
          data: { payableAmount, unpaidAmount, paymentStatus: calcPaymentStatus(payableAmount, Number(purchaseOrder.paidAmount)) },
        });
      }
      const debtOffset = round2(Number(order.debtOffsetAmount));
      if (debtOffset !== 0) {
        const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${order.supplierId}`;
        if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) + debtOffset), MAX_DECIMAL_12_2)) {
          throw new Error(`作废后供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
      }
      await tx.supplier.update({ where: { id: order.supplierId }, data: { payableBalance: { increment: order.debtOffsetAmount } } });

      if (order.cashRefundAmount.gt(0) && order.accountId) {
        await tx.fundAccount.update({ where: { id: order.accountId }, data: { balance: { decrement: order.cashRefundAmount } } });
        const flow = await tx.fundFlow.findUnique({ where: { purchaseReturnId: order.id }, select: { id: true, status: true } });
        if (!flow || flow.status !== OrderStatus.COMPLETED) throw new Error('采购退款资金流水不存在或状态异常，已拒绝作废');
        await tx.fundFlow.update({ where: { id: flow.id }, data: { status: OrderStatus.VOIDED, voidedAt: new Date() } });
      }

      const saved = await tx.purchaseReturn.update({ where: { id }, data: { status: OrderStatus.VOIDED, voidedAt: new Date() } });
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PURCHASE_RETURN_VOID',
        entityType: 'PurchaseReturn',
        entityId: id,
        ipAddress: getClientIp(req),
        summary: `作废供应商退货 ${order.returnNo}`,
      }, tx);
      return { order: saved, replayed: false as const };
    });

    if (!result.replayed) {
      void dispatchTenantNotification(auth.user.tenantSchema, 'purchase_return_voided', {
        docNo: result.order.returnNo, amount: result.order.totalAmount, operator: auth.user.name,
      });
    }
    return NextResponse.json({
      order: serializeForRole(result.order, auth.user.role, auth.user.permissions, PURCHASE_SERIALIZATION_OPTIONS),
      replayed: result.replayed,
    });
  } catch (error) {
    if (error instanceof PermissionDeniedError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof NotFoundError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    return NextResponse.json({ error: safeErrorMessage(error, '作废采购退货失败') }, { status: 400 });
  }
}
