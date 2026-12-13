import { optionalBusinessDateSchema } from '@/lib/input-bounds';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isValidAttachmentUploadReference } from '@/lib/upload-reference.mjs';
import { FundFlowType, OrderStatus, PaymentStatus, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { round2 } from '@/lib/money';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { lockAllocationOrderRows, lockAndValidateAllocations } from '@/lib/payment-allocation';
import { readJsonBody } from '@/lib/request-json';

interface AccountSplit {
  accountId: string;
  accountName?: string;
  amount: number;
}

function extractSplits(flow: { accountId: string; amount: Prisma.Decimal | number; accountSplits: unknown }): AccountSplit[] {
  if (Array.isArray(flow.accountSplits) && flow.accountSplits.length > 0) {
    return (flow.accountSplits as AccountSplit[]).map((s) => ({
      accountId: String(s.accountId),
      accountName: s.accountName,
      amount: round2(Number(s.amount || 0)),
    }));
  }
  return [{ accountId: flow.accountId, amount: round2(Number(flow.amount)) }];
}

async function rollbackFlowEffects(
  tx: Prisma.TransactionClient,
  existing: {
    id: string;
    flowType: FundFlowType;
    direction: 'IN' | 'OUT';
    accountId: string;
    amount: Prisma.Decimal;
    discountAmount: Prisma.Decimal;
    prepayDeduct: Prisma.Decimal;
    accountSplits: unknown;
    customerId: string | null;
    supplierId: string | null;
    allocations: Array<{ id: string; salesOrderId: string | null; purchaseOrderId: string | null; amount: Prisma.Decimal }>;
  }
) {
  const isReceipt = existing.flowType === FundFlowType.CUSTOMER_RECEIPT;
  const isSupplierPayment = existing.flowType === FundFlowType.SUPPLIER_PAYMENT;
  const isOtherIn = existing.flowType === FundFlowType.OTHER_IN;
  const isOtherOut = existing.flowType === FundFlowType.OTHER_OUT;
  if (!isReceipt && !isSupplierPayment && !isOtherIn && !isOtherOut) {
    throw new Error(`不支持作废该类型资金单据（${existing.flowType}），请先在关联业务单据中处理`);
  }
  if ((isReceipt && existing.direction !== 'IN') || (isSupplierPayment && existing.direction !== 'OUT') ||
      (isOtherIn && existing.direction !== 'IN') || (isOtherOut && existing.direction !== 'OUT')) {
    throw new Error('资金单据方向与类型不一致，已拒绝作废');
  }
  if ((isOtherIn || isOtherOut) && (existing.customerId || existing.supplierId || existing.allocations.length)) {
    throw new Error('其他收支存在异常往来或核销关联，已拒绝作废');
  }
  if ((isReceipt && existing.supplierId) || (isSupplierPayment && existing.customerId) ||
      (isReceipt && existing.allocations.some((a) => a.purchaseOrderId)) ||
      (isSupplierPayment && existing.allocations.some((a) => a.salesOrderId))) {
    throw new Error('收付款单关联对象类型异常，已拒绝作废');
  }
  const oldSplits = extractSplits(existing);
  const allocationOrderIds = existing.allocations
    .map((allocation) => allocation.salesOrderId || allocation.purchaseOrderId)
    .filter((orderId): orderId is string => Boolean(orderId));
  if (existing.customerId) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM customers WHERE id = ${existing.customerId} FOR UPDATE`;
    if (rows.length === 0) throw new Error('原收款客户不存在，无法回滚');
  }
  if (existing.supplierId) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM suppliers WHERE id = ${existing.supplierId} FOR UPDATE`;
    if (rows.length === 0) throw new Error('原付款供应商不存在，无法回滚');
  }
  await lockAllocationOrderRows(tx, isReceipt ? 'RECEIPT' : isSupplierPayment ? 'PAYMENT' : 'RECEIPT', allocationOrderIds);
  const lockedBalances = new Map<string, number>();
  for (const accountId of [...new Set(oldSplits.map((split) => split.accountId))].sort()) {
    const rows = await tx.$queryRaw<Array<{ id: string; balance: number }>>`SELECT id, balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId} FOR UPDATE`;
    if (rows.length === 0) throw new Error('原结算账户不存在，无法回滚');
    lockedBalances.set(accountId, Number(rows[0].balance));
  }

  // 1. 回滚各资金账户余额
  for (const sp of oldSplits) {
    if (sp.amount > 0) {
      if (existing.direction === 'IN') {
        const projected = round2((lockedBalances.get(sp.accountId) || 0) - sp.amount);
        if (projected < 0) throw new Error('账户现有余额不足以撤销该入账资金，未回滚任何账目');
        lockedBalances.set(sp.accountId, projected);
      }
      await tx.fundAccount.update({
        where: { id: sp.accountId },
        data: { balance: existing.direction === 'IN' ? { decrement: sp.amount } : { increment: sp.amount } },
      });
    }
  }

  // 2. 回滚客户欠款 / 供应商应付
  const oldTotalSettled = round2(
    Number(existing.amount) + Number(existing.discountAmount || 0) + Number(existing.prepayDeduct || 0)
  );
  if (isReceipt && existing.customerId) {
    await tx.customer.update({
      where: { id: existing.customerId },
      data: { debtBalance: { increment: oldTotalSettled } },
    });
  } else if (isSupplierPayment && existing.supplierId) {
    await tx.supplier.update({
      where: { id: existing.supplierId },
      data: { payableBalance: { increment: oldTotalSettled } },
    });
  }

  // 3. 回滚核销单据的已收/已付与未收/未付
  for (const alloc of existing.allocations) {
    const amt = round2(Number(alloc.amount));
    if (alloc.salesOrderId) {
      const so = await tx.salesOrder.findUnique({ where: { id: alloc.salesOrderId } });
      if (so) {
        const newReceived = round2(Math.max(0, Number(so.receivedAmount) - amt));
        const newUnpaid = round2(Math.max(0, Number(so.receivableAmount) - newReceived));
        const newStatus =
          newUnpaid <= 0.005 ? PaymentStatus.PAID : newReceived > 0 ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID;
        await tx.salesOrder.update({
          where: { id: so.id },
          data: { receivedAmount: newReceived, unpaidAmount: newUnpaid, paymentStatus: newStatus },
        });
      }
    } else if (alloc.purchaseOrderId) {
      const po = await tx.purchaseOrder.findUnique({ where: { id: alloc.purchaseOrderId } });
      if (po) {
        const newPaid = round2(Math.max(0, Number(po.paidAmount) - amt));
        const newUnpaid = round2(Math.max(0, Number(po.payableAmount) - newPaid));
        const newStatus =
          newUnpaid <= 0.005 ? PaymentStatus.PAID : newPaid > 0 ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID;
        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: { paidAmount: newPaid, unpaidAmount: newUnpaid, paymentStatus: newStatus },
        });
      }
    }
  }

  await tx.paymentAllocation.deleteMany({ where: { fundFlowId: existing.id } });
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'finance.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await params;
  enterTenantSchema(auth.user.tenantSchema);
  const order = await prisma.fundFlow.findUnique({
    where: { id },
    include: {
      account: { select: { id: true, name: true, type: true } },
      customer: { select: { id: true, name: true, debtBalance: true, phone: true } },
      supplier: { select: { id: true, name: true, payableBalance: true, phone: true } },
      allocations: {
        include: {
          salesOrder: {
            select: { id: true, orderNo: true, orderDate: true, receivableAmount: true, receivedAmount: true, unpaidAmount: true },
          },
          purchaseOrder: {
            select: { id: true, orderNo: true, orderDate: true, payableAmount: true, paidAmount: true, unpaidAmount: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!order) {
    return NextResponse.json({ error: '单据不存在' }, { status: 404 });
  }

  if (order.flowType === FundFlowType.TRANSFER) {
    if (!order.transferGroupNo) return NextResponse.json({ error: '转账配对异常，详情不可用' }, { status: 409 });
    const pair = await prisma.fundFlow.findMany({ where: { transferGroupNo: order.transferGroupNo } });
    const outs = pair.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'OUT' && f.status === OrderStatus.COMPLETED);
    const ins = pair.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'IN' && f.status === OrderStatus.COMPLETED);
    if (pair.length !== 2 || outs.length !== 1 || ins.length !== 1 || outs[0].accountId === ins[0].accountId || round2(Number(outs[0].amount)) !== round2(Number(ins[0].amount))) {
      return NextResponse.json({ error: '转账配对异常，详情不可用' }, { status: 409 });
    }
  }

  return NextResponse.json(serializeForRole({ order }, auth.user.role, auth.user.permissions));
}

const updateOrderSchema = z.object({
  customerId: z.string().optional().nullable(),
  supplierId: z.string().optional().nullable(),
  bizDate: optionalBusinessDateSchema,
  salespersonId: z.string().optional().nullable(),
  salespersonName: z.string().max(50).optional().nullable(),
  discountAmount: z.number().min(0).default(0),
  prepayDeduct: z.number().min(0).default(0),
  accountSplits: z.array(z.object({ accountId: z.string().min(1), amount: z.number().min(0) })).min(1),
  allocations: z.array(z.object({ orderId: z.string().min(1), amount: z.number().positive() })).optional().default([]),
  remark: z.string().max(500).optional().nullable(),
  attachments: z.array(z.string().refine(isValidAttachmentUploadReference, '附件必须使用本站上传的图片或 PDF 文件')).max(5).optional(),
  expectedUpdatedAt: z.string().optional().nullable(),
  forceOverwrite: z.boolean().optional(),
});

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await params;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '单据参数错误' }, { status: 400 });
  }
  const d = parsed.data;
  const existingFlow = await prisma.fundFlow.findUnique({ where: { id }, select: { flowType: true } });
  const permissionError = requirePermission(auth.user, existingFlow?.flowType === FundFlowType.SUPPLIER_PAYMENT ? 'finance.pay' : 'finance.collect');
  if (permissionError) return permissionError;
  const ip = getClientIp(req);

  const expectedUpdatedAt = (d.expectedUpdatedAt || '').trim();
  const forceOverwrite = d.forceOverwrite === true;
  if (!forceOverwrite && !expectedUpdatedAt) return NextResponse.json({ error: '改单必须提供有效的 expectedUpdatedAt；如需覆盖并发修改请明确设置 forceOverwrite' }, { status: 400 });
  if (!forceOverwrite && Number.isNaN(Date.parse(expectedUpdatedAt))) return NextResponse.json({ error: 'expectedUpdatedAt 无效' }, { status: 400 });

  try {
    const txResult = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM fund_flows WHERE id = ${id} FOR UPDATE`;
      const existing = await tx.fundFlow.findUnique({
        where: { id },
        include: {
          account: { select: { id: true, name: true, type: true } },
          customer: { select: { id: true, name: true, debtBalance: true, phone: true } },
          supplier: { select: { id: true, name: true, payableBalance: true, phone: true } },
          allocations: {
            include: {
              salesOrder: {
                select: { id: true, orderNo: true, orderDate: true, receivableAmount: true, receivedAmount: true, unpaidAmount: true },
              },
              purchaseOrder: {
                select: { id: true, orderNo: true, orderDate: true, payableAmount: true, paidAmount: true, unpaidAmount: true },
              },
            },
          },
        },
      });
      if (!existing) throw new Error('单据不存在');
      if (existing.status === OrderStatus.VOIDED) throw new Error('已作废单据不能修改');
      if (existing.flowType !== FundFlowType.CUSTOMER_RECEIPT && existing.flowType !== FundFlowType.SUPPLIER_PAYMENT) {
        throw new Error('仅支持修改收款单或付款单');
      }

      const actualUpdatedAt = existing.updatedAt.toISOString();
      if (!forceOverwrite && expectedUpdatedAt !== actualUpdatedAt) {
        return { conflict: true as const, latestUpdatedAt: actualUpdatedAt, latestOrder: existing };
      }

      const isReceipt = existing.flowType === FundFlowType.CUSTOMER_RECEIPT;
      const totalPayAmount = round2(d.accountSplits.reduce((s, sp) => s + Number(sp.amount || 0), 0));
      const discountAmount = round2(d.discountAmount || 0);
      const prepayDeduct = round2(d.prepayDeduct || 0);
      const totalSettled = round2(totalPayAmount + discountAmount + prepayDeduct);
      if (prepayDeduct > 0) throw new Error('预存抵扣暂无可校验的余额来源，不能抵扣');
      if (round2(totalPayAmount + discountAmount) !== totalSettled) throw new Error('结算金额拆分不一致');
      if (round2(d.accountSplits.reduce((sum, split) => sum + round2(Number(split.amount)), 0)) !== totalPayAmount) throw new Error('账户拆分合计与实收/实付金额不一致');
      if (totalSettled <= 0) throw new Error('结算金额必须大于 0');
      if (new Set(d.accountSplits.map((split) => split.accountId)).size !== d.accountSplits.length) {
        throw new Error('结算账户不能重复');
      }

      const targetCustomerId = isReceipt ? d.customerId || existing.customerId : null;
      const targetSupplierId = !isReceipt ? d.supplierId || existing.supplierId : null;
      const targetPartyId = targetCustomerId || targetSupplierId;
      if (!targetPartyId) throw new Error(isReceipt ? '请选择收款客户' : '请选择付款供应商');

      const newAllocations = (d.allocations || []).filter((allocation) => Number(allocation.amount) > 0);
      const partyIds = [...new Set([existing.customerId, existing.supplierId, targetPartyId].filter((value): value is string => Boolean(value)))].sort();
      for (const partyId of partyIds) {
        const rows = isReceipt
          ? await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM customers WHERE id = ${partyId} FOR UPDATE`
          : await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM suppliers WHERE id = ${partyId} FOR UPDATE`;
        if (rows.length === 0) throw new Error('往来单位不存在');
      }

      const oldOrderIds = existing.allocations
        .map((allocation) => allocation.salesOrderId || allocation.purchaseOrderId)
        .filter((orderId): orderId is string => Boolean(orderId));
      await lockAllocationOrderRows(tx, isReceipt ? 'RECEIPT' : 'PAYMENT', [
        ...oldOrderIds,
        ...newAllocations.map((allocation) => allocation.orderId),
      ]);

      const oldSplits = extractSplits(existing);
      const newAccountIds = new Set(d.accountSplits.map((split) => split.accountId));
      const accountIds = [...new Set([...oldSplits.map((split) => split.accountId), ...newAccountIds])].sort();
      const lockedBalance = new Map<string, number>();
      for (const accountId of accountIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; balance: number }>>`
          SELECT id, is_active, balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId} FOR UPDATE
        `;
        if (rows.length === 0) throw new Error('结算账户不存在');
        if (newAccountIds.has(accountId) && !rows[0].is_active) throw new Error('所选结算账户已停用');
        lockedBalance.set(accountId, Number(rows[0].balance));
      }

      // 先完整回滚旧单据的账务与核销影响
      await rollbackFlowEffects(tx, existing);

      const validAllocs = await lockAndValidateAllocations(
        tx,
        isReceipt ? 'RECEIPT' : 'PAYMENT',
        targetPartyId,
        newAllocations,
        totalSettled,
      );

      // 重新应用新账户收付款
      const enrichedSplits: Array<{ accountId: string; accountName: string; amount: number }> = [];
      for (const sp of d.accountSplits) {
        const amt = round2(sp.amount);
        const acc = await tx.fundAccount.findUnique({ where: { id: sp.accountId } });
        if (!acc || !acc.isActive) throw new Error('所选结算账户不存在或已停用');
        if (amt > 0) {
          if (!isReceipt) {
            const projected = round2((lockedBalance.get(acc.id) || 0) + (oldSplits.find((old) => old.accountId === acc.id)?.amount || 0) - amt);
            if (projected < 0) throw new Error('付款金额超过锁定后的账户可用余额');
          }
          await tx.fundAccount.update({
            where: { id: acc.id },
            data: { balance: isReceipt ? { increment: amt } : { decrement: amt } },
          });
        }
        enrichedSplits.push({ accountId: acc.id, accountName: acc.name, amount: amt });
      }
      const primaryAccId = enrichedSplits.find((s) => s.amount > 0)?.accountId || enrichedSplits[0].accountId;

      if (isReceipt && targetCustomerId) {
        await tx.customer.update({
          where: { id: targetCustomerId },
          data: { debtBalance: { decrement: totalSettled } },
        });
      } else if (!isReceipt && targetSupplierId) {
        await tx.supplier.update({
          where: { id: targetSupplierId },
          data: { payableBalance: { decrement: totalSettled } },
        });
      }

      const receiptMode = validAllocs.length > 0 ? 'BY_ORDER' : 'DIRECT';

      for (const alloc of validAllocs) {
        if (isReceipt) {
          const so = await tx.salesOrder.findUnique({ where: { id: alloc.orderId } });
          if (!so) throw new Error('核销销售单不存在');
          const allocAmt = alloc.amount;
          const newReceived = round2(Number(so.receivedAmount) + allocAmt);
          const newUnpaid = round2(Math.max(0, Number(so.receivableAmount) - newReceived));
          const newStatus =
            newUnpaid <= 0.005 ? PaymentStatus.PAID : newReceived > 0 ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID;
          await tx.salesOrder.update({
            where: { id: so.id },
            data: { receivedAmount: newReceived, unpaidAmount: newUnpaid, paymentStatus: newStatus },
          });
          await tx.paymentAllocation.create({
            data: { fundFlowId: existing.id, salesOrderId: so.id, amount: allocAmt },
          });
        } else {
          const po = await tx.purchaseOrder.findUnique({ where: { id: alloc.orderId } });
          if (!po) throw new Error('核销进货单不存在');
          const allocAmt = alloc.amount;
          const newPaid = round2(Number(po.paidAmount) + allocAmt);
          const newUnpaid = round2(Math.max(0, Number(po.payableAmount) - newPaid));
          const newStatus =
            newUnpaid <= 0.005 ? PaymentStatus.PAID : newPaid > 0 ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID;
          await tx.purchaseOrder.update({
            where: { id: po.id },
            data: { paidAmount: newPaid, unpaidAmount: newUnpaid, paymentStatus: newStatus },
          });
          await tx.paymentAllocation.create({
            data: { fundFlowId: existing.id, purchaseOrderId: po.id, amount: allocAmt },
          });
        }
      }

      const bizDate = d.bizDate ? new Date(`${d.bizDate}T12:00:00+08:00`) : existing.bizDate;
      const saved = await tx.fundFlow.update({
        where: { id: existing.id },
        data: {
          accountId: primaryAccId,
          accountSplits: enrichedSplits,
          amount: totalPayAmount,
          discountAmount,
          prepayDeduct,
          receiptMode,
          customerId: targetCustomerId,
          supplierId: targetSupplierId,
          salespersonId: d.salespersonId ?? existing.salespersonId,
          salespersonName: d.salespersonName?.trim() ?? existing.salespersonName,
          bizDate,
          remark: d.remark?.trim() ?? null,
          ...(d.attachments !== undefined ? { attachments: d.attachments } : {}),
        },
        include: {
          account: { select: { id: true, name: true, type: true } },
          customer: { select: { id: true, name: true, debtBalance: true, phone: true } },
          supplier: { select: { id: true, name: true, payableBalance: true, phone: true } },
          allocations: {
            include: {
              salesOrder: {
                select: { id: true, orderNo: true, orderDate: true, receivableAmount: true, receivedAmount: true, unpaidAmount: true },
              },
              purchaseOrder: {
                select: { id: true, orderNo: true, orderDate: true, payableAmount: true, paidAmount: true, unpaidAmount: true },
              },
            },
          },
        },
      });

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: isReceipt ? 'RECEIPT_UPDATE' : 'PAYMENT_UPDATE',
          entityType: 'FundFlow',
          entityId: existing.id,
          ipAddress: ip,
          summary: `修改${isReceipt ? '收款单' : '付款单'} ${existing.flowNo}，金额 ¥${totalPayAmount}，优惠 ¥${discountAmount}${forceOverwrite ? '（强制覆盖并发冲突版本）' : ''}`,
        },
        tx
      );

      return { conflict: false as const, order: saved };
    });

    if (txResult.conflict) {
      return NextResponse.json(
        {
          error: '该收付款单已被其他设备或人员修改，为防止覆盖对方修改已拦截本次保存',
          conflict: true,
          latestUpdatedAt: txResult.latestUpdatedAt,
          latestOrder: serializeForRole(txResult.latestOrder, auth.user.role, auth.user.permissions),
        },
        { status: 409 }
      );
    }

    return NextResponse.json(serializeForRole({ order: txResult.order }, auth.user.role, auth.user.permissions));
  } catch (err) {
    const message = safeErrorMessage(err, '修改单据失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

function getPatchPermission(flowType: FundFlowType | undefined): 'finance.record' | 'finance.collect' | 'finance.pay' {
  if (flowType === FundFlowType.CUSTOMER_RECEIPT) return 'finance.collect';
  if (flowType === FundFlowType.SUPPLIER_PAYMENT) return 'finance.pay';
  return 'finance.record';
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await params;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const existingFlow = await prisma.fundFlow.findUnique({ where: { id }, select: { flowType: true } });
  const permissionError = requirePermission(auth.user, getPatchPermission(existingFlow?.flowType));
  if (permissionError) return permissionError;
  const ip = getClientIp(req);

  if (body.action === 'VOID') {
    try {
      const voided = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM fund_flows WHERE id = ${id} FOR UPDATE`;
        const existing = await tx.fundFlow.findUnique({
          where: { id },
          include: { allocations: true },
        });
        if (!existing) throw new Error('单据不存在');
        if (existing.status === OrderStatus.VOIDED) throw new Error('该单据已作废');

        if (existing.flowType === FundFlowType.TRANSFER) {
          if (!existing.transferGroupNo) throw new Error('转账缺少配对编号，已拒绝单边作废');
          const pairRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM fund_flows WHERE transfer_group_no = ${existing.transferGroupNo} ORDER BY id FOR UPDATE`;
          const pair = await tx.fundFlow.findMany({ where: { transferGroupNo: existing.transferGroupNo } });
          const outs = pair.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'OUT' && f.status === OrderStatus.COMPLETED);
          const ins = pair.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'IN' && f.status === OrderStatus.COMPLETED);
          if (pairRows.length !== 2 || pair.length !== 2 || outs.length !== 1 || ins.length !== 1 || outs[0].accountId === ins[0].accountId || round2(Number(outs[0].amount)) !== round2(Number(ins[0].amount))) {
            throw new Error('转账配对异常（必须恰有一条已完成转出和转入，账户不同且金额一致），已拒绝作废');
          }
          const outFlow = outs[0], inFlow = ins[0];
          if (existing.id !== outFlow.id && existing.id !== inFlow.id) throw new Error('转账配对记录不一致');
          const balances = new Map<string, number>();
          for (const accountId of [outFlow.accountId, inFlow.accountId].sort()) {
            const rows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId} FOR UPDATE`;
            if (!rows.length) throw new Error('转账账户不存在，已拒绝作废');
            balances.set(accountId, Number(rows[0].balance));
          }
          const amount = round2(Number(outFlow.amount));
          if (round2(balances.get(inFlow.accountId)! - amount) < 0) throw new Error('转入账户余额不足以撤销转账，未作废任何一侧');
          await tx.fundAccount.update({ where: { id: outFlow.accountId }, data: { balance: { increment: amount } } });
          await tx.fundAccount.update({ where: { id: inFlow.accountId }, data: { balance: { decrement: amount } } });
          const now = new Date();
          const changed = await tx.fundFlow.updateMany({ where: { id: { in: [outFlow.id, inFlow.id] }, status: OrderStatus.COMPLETED }, data: { status: OrderStatus.VOIDED, voidedAt: now, updatedAt: now } });
          if (changed.count !== 2) throw new Error('转账配对状态发生变化，已回滚作废');
          await writeAuditLog({ userId: auth.user.userId, username: auth.user.username, action: 'FINANCE_ORDER_VOID', entityType: 'FundFlow', entityId: outFlow.id, ipAddress: ip, summary: `作废转账 ${existing.transferGroupNo}，已同时撤销转出与转入` }, tx);
          return { ...existing, status: OrderStatus.VOIDED, voidedAt: now, updatedAt: now };
        }

        await rollbackFlowEffects(tx, existing);

        const updated = await tx.fundFlow.update({
          where: { id: existing.id },
          data: { status: OrderStatus.VOIDED, voidedAt: new Date() },
        });

        await writeAuditLog(
          {
            userId: auth.user.userId,
            username: auth.user.username,
            action: 'FINANCE_ORDER_VOID',
            entityType: 'FundFlow',
            entityId: existing.id,
            ipAddress: ip,
            summary: `作废资金单据 ${existing.flowNo}，已自动回滚账户余额、往来欠款与关联单据核销状态`,
          },
          tx
        );

        return updated;
      });

      return NextResponse.json(serializeForRole({ order: voided }, auth.user.role, auth.user.permissions));
    } catch (err) {
      const message = safeErrorMessage(err, '作废失败');
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  // 行内修改备注或附件（对标详情页「备注：修改」与「上传附件」）
  const updateData: Prisma.FundFlowUpdateInput = {};
  if (typeof body.remark === 'string' || body.remark === null) {
    updateData.remark = body.remark ? String(body.remark).slice(0, 500) : null;
  }
  if (Array.isArray(body.attachments)) {
    if (body.attachments.length > 5 || !body.attachments.every(isValidAttachmentUploadReference)) {
      return NextResponse.json({ error: '附件必须是本站上传的图片或 PDF 文件，最多 5 个' }, { status: 400 });
    }
    updateData.attachments = body.attachments.slice(0, 5).map(String);
  }
  if (Object.keys(updateData).length === 0) {
    return NextResponse.json({ error: '没有可更新的备注或附件' }, { status: 400 });
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM fund_flows WHERE id = ${id} FOR UPDATE`;
    const existing = await tx.fundFlow.findUnique({ where: { id }, select: { status: true } });
    if (!existing) throw new Error('单据不存在');
    if (existing.status === OrderStatus.VOIDED) throw new Error('已作废单据不可修改');
    return tx.fundFlow.update({
      where: { id },
      data: updateData,
      include: {
        account: { select: { id: true, name: true, type: true } },
        customer: { select: { id: true, name: true, debtBalance: true, phone: true } },
        supplier: { select: { id: true, name: true, payableBalance: true, phone: true } },
        allocations: {
          include: {
            salesOrder: {
              select: { id: true, orderNo: true, orderDate: true, receivableAmount: true, receivedAmount: true, unpaidAmount: true },
            },
            purchaseOrder: {
              select: { id: true, orderNo: true, orderDate: true, payableAmount: true, paidAmount: true, unpaidAmount: true },
            },
          },
        },
      },
  });
  });

  return NextResponse.json(serializeForRole({ order: updated }, auth.user.role, auth.user.permissions));
}
