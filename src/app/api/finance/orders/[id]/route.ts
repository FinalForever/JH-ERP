import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { parseBusinessDate } from '@/lib/business-date';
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
import { assertDocumentAmountWithinLimit } from '@/lib/order-amount-limits';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requireAnyPermission, requirePermission } from '@/lib/permissions';
import {
  AllocationRetryError,
  type AllocationKind,
  applyRolledBackSplits,
  assertLockedBalancesCoverPayments,
  lockAllocationOrderRows,
  lockAllocationParty,
  normalizeAllocations,
  validateLockedAllocations,
  withAllocationRetry,
} from '@/lib/payment-allocation';
import { lockFundAccounts, lockFundFlows } from '@/lib/row-locks';
import { voidPartyBlockReason } from '@/lib/party-document-guards';
import { readJsonBody } from '@/lib/request-json';

class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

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

/**
 * 一张资金单据在「锁序」上占用哪些行：往来方、关联核销单据、结算账户。
 * 改单/作废都是「先按快照算出锁集 → 按全库顺序锁齐 → 锁资金单据本身 → 复查快照」，
 * 复查不一致说明并发改了这张单（换客户、换账户、换核销单据），抛可重试错误重跑一次。
 */
function lockTargetsOf(flow: {
  customerId: string | null;
  supplierId: string | null;
  accountId: string;
  amount: Prisma.Decimal | number;
  accountSplits: unknown;
  allocations: Array<{ salesOrderId: string | null; purchaseOrderId: string | null }>;
}): { party: string; orders: string; accounts: string } {
  const orderIds = [...new Set(
    flow.allocations
      .map((allocation) => allocation.salesOrderId || allocation.purchaseOrderId)
      .filter((orderId): orderId is string => Boolean(orderId))
  )].sort();
  const accountIds = [...new Set(extractSplits(flow).map((split) => split.accountId))].sort();
  return {
    party: flow.customerId || flow.supplierId || '',
    orders: orderIds.join(','),
    accounts: accountIds.join(','),
  };
}

function assertSameLockTargets(
  snapshot: ReturnType<typeof lockTargetsOf>,
  locked: ReturnType<typeof lockTargetsOf>,
): void {
  if (snapshot.party !== locked.party || snapshot.orders !== locked.orders || snapshot.accounts !== locked.accounts) {
    throw new AllocationRetryError('单据在加锁过程中被并发修改，请重试');
  }
}

/**
 * 回滚一张资金单据的账务影响。
 * v2.1.82：行锁由调用方按统一锁序取齐（单据 → 往来方 → 账户 → 资金单据），
 * 这里只用已锁定的余额做事，不再自己取锁，避免在持锁后又去锁更低级的表。
 */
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
  },
  locked: { accountBalances: Map<string, number> }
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

  // 1. 回滚各资金账户余额（余额已在调用方按 id 升序锁齐）
  //    IN 先判「退得起」、OUT 把旧付款加回，都写在 applyRolledBackSplits 里（改单/作废共用同一套算法）。
  applyRolledBackSplits(locked.accountBalances, oldSplits, existing.direction);
  for (const sp of oldSplits) {
    if (sp.amount > 0) {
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
    const custRows = await tx.$queryRaw<Array<{ debt_balance: number }>>`SELECT debt_balance::float8 AS debt_balance FROM customers WHERE id = ${existing.customerId}`;
    if (custRows.length && exceedsDecimalLimit(round2(Number(custRows[0].debt_balance) + oldTotalSettled), MAX_DECIMAL_12_2)) {
      throw new Error(`回滚后客户累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
    }
    await tx.customer.update({
      where: { id: existing.customerId },
      data: { debtBalance: { increment: oldTotalSettled } },
    });
  } else if (isSupplierPayment && existing.supplierId) {
    const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${existing.supplierId}`;
    if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) + oldTotalSettled), MAX_DECIMAL_12_2)) {
      throw new Error(`回滚后供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
    }
    await tx.supplier.update({
      where: { id: existing.supplierId },
      data: { payableBalance: { increment: oldTotalSettled } },
    });
  }

  // 3. 回滚核销单据的已收/已付与未收/未付（单据行已在调用方锁齐）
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

const flowDetailInclude = {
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
} satisfies Prisma.FundFlowInclude;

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
  discountAmount: z.number().finite().min(0).max(9_999_999_999.99, '优惠金额超出可处理范围').default(0),
  prepayDeduct: z.number().finite().min(0).max(9_999_999_999.99, '预存抵扣金额超出可处理范围').default(0),
  accountSplits: z.array(z.object({ accountId: z.string().min(1), amount: z.number().finite().min(0).max(9_999_999_999.99, '金额超出可处理范围') })).min(1).max(20, '单张单据最多 20 个结算账户拆分'),
  allocations: z.array(z.object({ orderId: z.string().min(1), amount: z.number().finite().positive().max(9_999_999_999.99, '核销金额超出可处理范围') })).max(500, '单张单据最多核销 500 笔单据').optional().default([]),
  remark: z.string().max(500).optional().nullable(),
  attachments: z.array(z.string().refine(isValidAttachmentUploadReference, '附件必须使用本站上传的图片或 PDF 文件')).max(5).optional(),
  expectedUpdatedAt: z.string().optional().nullable(),
  forceOverwrite: z.boolean().optional(),
});

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  // v2.1.90：无 sensitive.customerAddress 权限时，备注保留数据库旧值（前端拿到的是脱敏空值）
  const canWriteFlowRemark = hasPermission(auth.user, 'sensitive.customerAddress');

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
  const prePermErr = requireAnyPermission(auth.user, ['finance.collect', 'finance.pay']);
  if (prePermErr) return prePermErr;
  const existingFlow = await prisma.fundFlow.findUnique({ where: { id }, select: { flowType: true } });
  if (!existingFlow) return NextResponse.json({ error: '单据不存在' }, { status: 404 });
  const permissionError = requirePermission(auth.user, existingFlow.flowType === FundFlowType.SUPPLIER_PAYMENT ? 'finance.pay' : 'finance.collect');
  if (permissionError) return permissionError;
  const ip = getClientIp(req);

  const expectedUpdatedAt = (d.expectedUpdatedAt || '').trim();
  const forceOverwrite = d.forceOverwrite === true;
  if (!forceOverwrite && !expectedUpdatedAt) return NextResponse.json({ error: '改单必须提供有效的 expectedUpdatedAt；如需覆盖并发修改请明确设置 forceOverwrite' }, { status: 400 });
  if (!forceOverwrite && Number.isNaN(Date.parse(expectedUpdatedAt))) return NextResponse.json({ error: 'expectedUpdatedAt 无效' }, { status: 400 });

  // v2.2.63 (M1): 改单传入业务员时校验其为当前账套启用账号，姓名以数据库为准
  let resolvedSalesperson: { id: string; name: string } | null = null;
  if (d.salespersonId) {
    const sp = await prisma.user.findFirst({ where: { id: d.salespersonId, isActive: true }, select: { id: true, name: true } });
    if (!sp) return NextResponse.json({ error: '所选业务员不存在或已停用' }, { status: 400 });
    resolvedSalesperson = sp;
  }

  try {
    /**
     * 统一锁序（v2.1.82）：
     *   ① 不加锁读快照，算出这次会碰到哪些行；
     *   ② 核销单据（旧 + 新，按 id 升序）→ ③ 往来方（旧 + 新）→ ④ 结算账户（旧 + 新）→ ⑤ 资金单据本身；
     *   ⑥ 锁到资金单据后复查快照，若并发改过单就重跑（`withAllocationRetry`）。
     * 老代码是「先锁资金单据 → 往来方 → 核销单据 → 账户」，与销售/进货作废会 AB/BA 死锁。
     */
    const txResult = await withAllocationRetry(() =>
      prisma.$transaction(async (tx) => {
        const snapshot = await tx.fundFlow.findUnique({ where: { id }, include: { allocations: true } });
        if (!snapshot) throw new NotFoundError('单据不存在');
        if (snapshot.status === OrderStatus.VOIDED) throw new Error('已作废单据不能修改');
        if (snapshot.flowType !== FundFlowType.CUSTOMER_RECEIPT && snapshot.flowType !== FundFlowType.SUPPLIER_PAYMENT) {
          throw new Error('仅支持修改收款单或付款单');
        }

        const isReceipt = snapshot.flowType === FundFlowType.CUSTOMER_RECEIPT;
        const kind: AllocationKind = isReceipt ? 'RECEIPT' : 'PAYMENT';
        const targetCustomerId = isReceipt ? d.customerId || snapshot.customerId : null;
        const targetSupplierId = !isReceipt ? d.supplierId || snapshot.supplierId : null;
        const targetPartyId = targetCustomerId || targetSupplierId;
        if (!targetPartyId) throw new Error(isReceipt ? '请选择收款客户' : '请选择付款供应商');

        const newAllocations = (d.allocations || []).filter((allocation) => Number(allocation.amount) > 0);
        const snapshotSplits = extractSplits(snapshot);
        const snapshotTargets = lockTargetsOf(snapshot);

        // ② 核销单据：旧核销单据 + 本次要核销的单据，去重按 id 升序
        await lockAllocationOrderRows(tx, kind, [
          ...snapshot.allocations.map((allocation) => allocation.salesOrderId || allocation.purchaseOrderId),
          ...newAllocations.map((allocation) => allocation.orderId),
        ]);

        // ③ 往来方：原往来方 + 本次目标往来方，按 id 升序
        await lockAllocationParty(tx, kind, [snapshot.customerId, snapshot.supplierId, targetPartyId]);
        const partyRow = isReceipt
          ? await tx.customer.findUnique({ where: { id: targetPartyId }, select: { id: true, isActive: true } })
          : await tx.supplier.findUnique({ where: { id: targetPartyId }, select: { id: true, isActive: true } });
        if (!partyRow) throw new Error('往来单位不存在');
        // v2.1.91：目标往来方已软删除时拒绝改单——收款/付款写回的欠款、应付会挂在列表里看不到的档案上。
        if (partyRow.isActive === false) {
          throw new Error(isReceipt ? '客户已删除，请先恢复客户档案后再修改收款单' : '供应商已删除，请先恢复供应商档案后再修改付款单');
        }
        // v2.1.91：原往来方已软删除且本次改单会把它名下的欠款/应付退回（换客户/换供应商或金额变化）时同样拒绝。
        // 否则改单成为绕过作废闸门（`voidPartyBlockReason`）的入口：把余额写回已删除档案，复活「幽灵余额」。
        // 判定沿用作废闸门同一口径（|变动| <= 0.005 视为没变），锁已握在手里。
        const originalPartyId = isReceipt ? snapshot.customerId : snapshot.supplierId;
        if (originalPartyId && originalPartyId !== targetPartyId) {
          const originalParty = isReceipt
            ? await tx.customer.findUnique({ where: { id: originalPartyId }, select: { isActive: true } })
            : await tx.supplier.findUnique({ where: { id: originalPartyId }, select: { isActive: true } });
          const oldTotalSettled = round2(
            Number(snapshot.amount) + Number(snapshot.discountAmount || 0) + Number(snapshot.prepayDeduct || 0),
          );
          if (voidPartyBlockReason(isReceipt ? 'customer' : 'supplier', originalParty, oldTotalSettled)) {
            throw new Error(isReceipt
              ? '原收款客户已删除，请先恢复客户档案后再改单（本次改单会把金额退回该客户的欠款）'
              : '原付款供应商已删除，请先恢复供应商档案后再改单（本次改单会把金额退回该供应商的应付）');
          }
        }

        // ④ 结算账户：旧账户 + 新账户，按 id 升序一次锁齐
        const newAccountIds = new Set(d.accountSplits.map((split) => split.accountId));
        const accountIds = await lockFundAccounts(tx, [...snapshotSplits.map((split) => split.accountId), ...newAccountIds]);
        const lockedBalance = new Map<string, number>();
        for (const accountId of accountIds) {
          const rows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; balance: number }>>`
            SELECT id, is_active, balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}
          `;
          if (rows.length === 0) throw new Error('结算账户不存在');
          if (newAccountIds.has(accountId) && !rows[0].is_active) throw new Error('所选结算账户已停用');
          lockedBalance.set(accountId, Number(rows[0].balance));
        }

        // ⑤ 资金单据本身最后锁
        await lockFundFlows(tx, [id]);
        const existing = await tx.fundFlow.findUnique({ where: { id }, include: flowDetailInclude });
        if (!existing) throw new NotFoundError('单据不存在');
        if (existing.status === OrderStatus.VOIDED) throw new Error('已作废单据不能修改');
        // ⑥ 复查：并发换过客户/账户/核销单据时快照作废，整笔重跑
        assertSameLockTargets(lockTargetsOf(existing), snapshotTargets);

        const actualUpdatedAt = existing.updatedAt.toISOString();
        if (!forceOverwrite && expectedUpdatedAt !== actualUpdatedAt) {
          return { conflict: true as const, latestUpdatedAt: actualUpdatedAt, latestOrder: existing };
        }

        const totalPayAmount = round2(d.accountSplits.reduce((s, sp) => s + Number(sp.amount || 0), 0));
        const discountAmount = round2(d.discountAmount || 0);
        const prepayDeduct = round2(d.prepayDeduct || 0);
        const totalSettled = round2(totalPayAmount + discountAmount + prepayDeduct);
        assertDocumentAmountWithinLimit(totalPayAmount, '实收/实付金额');
        assertDocumentAmountWithinLimit(totalSettled, '结算金额合计');
        if (prepayDeduct > 0) throw new Error('预存抵扣暂无可校验的余额来源，不能抵扣');
        if (round2(totalPayAmount + discountAmount) !== totalSettled) throw new Error('结算金额拆分不一致');
        if (round2(d.accountSplits.reduce((sum, split) => sum + round2(Number(split.amount)), 0)) !== totalPayAmount) throw new Error('账户拆分合计与实收/实付金额不一致');
        if (totalSettled <= 0) throw new Error('结算金额必须大于 0');
        if (new Set(d.accountSplits.map((split) => split.accountId)).size !== d.accountSplits.length) {
          throw new Error('结算账户不能重复');
        }

        const normalized = normalizeAllocations(newAllocations, totalSettled);

        // 先完整回滚旧单据的账务与核销影响（全部行锁已按统一顺序握在手里）
        await rollbackFlowEffects(tx, existing, { accountBalances: lockedBalance });

        const validAllocs = await validateLockedAllocations(tx, kind, targetPartyId, normalized, totalSettled);

        // 付款（OUT）余额判定：`rollbackFlowEffects` 回滚旧流水时已把旧付款金额加回 `lockedBalance`，
        // 这里只按回滚后的现值扣本次金额，不再叠加旧拆分明细（v2.1.82 重复加过：余额 100 + 原付款 80
        // 的真实可用 180 被算成 260，改大到 250 误放行，落库后余额 -70）。
        // 收款（IN）只入账不出账，没有余额下限，不需要这层判定。
        if (!isReceipt) assertLockedBalancesCoverPayments(d.accountSplits, lockedBalance);

        // 重新应用新账户收付款
        const enrichedSplits: Array<{ accountId: string; accountName: string; amount: number }> = [];
        for (const sp of d.accountSplits) {
          const amt = round2(sp.amount);
          const acc = await tx.fundAccount.findUnique({ where: { id: sp.accountId } });
          if (!acc || !acc.isActive) throw new Error('所选结算账户不存在或已停用');
          if (amt > 0) {
            if (isReceipt && exceedsDecimalLimit(round2(Number(lockedBalance.get(acc.id) ?? acc.balance) + amt), MAX_DECIMAL_12_2)) {
              throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
            }
            await tx.fundAccount.update({
              where: { id: acc.id },
              data: { balance: isReceipt ? { increment: amt } : { decrement: amt } },
            });
            if (isReceipt) lockedBalance.set(acc.id, round2(Number(lockedBalance.get(acc.id) ?? acc.balance) + amt));
          }
          enrichedSplits.push({ accountId: acc.id, accountName: acc.name, amount: amt });
        }
        const primaryAccId = enrichedSplits.find((s) => s.amount > 0)?.accountId || enrichedSplits[0].accountId;

        if (isReceipt && targetCustomerId) {
          const custRows = await tx.$queryRaw<Array<{ debt_balance: number }>>`SELECT debt_balance::float8 AS debt_balance FROM customers WHERE id = ${targetCustomerId}`;
          if (custRows.length && exceedsDecimalLimit(round2(Number(custRows[0].debt_balance) - totalSettled), MAX_DECIMAL_12_2)) {
            throw new Error(`修改后客户累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
          await tx.customer.update({
            where: { id: targetCustomerId },
            data: { debtBalance: { decrement: totalSettled } },
          });
        } else if (!isReceipt && targetSupplierId) {
          const supRows = await tx.$queryRaw<Array<{ payable_balance: number }>>`SELECT payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${targetSupplierId}`;
          if (supRows.length && exceedsDecimalLimit(round2(Number(supRows[0].payable_balance) - totalSettled), MAX_DECIMAL_12_2)) {
            throw new Error(`修改后供应商应付欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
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

        const bizDate = d.bizDate ? parseBusinessDate(d.bizDate) : existing.bizDate;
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
            salespersonId: resolvedSalesperson?.id ?? existing.salespersonId,
            salespersonName: resolvedSalesperson?.name ?? existing.salespersonName,
            bizDate,
            remark: canWriteFlowRemark && d.remark !== undefined ? (d.remark?.trim() || null) : (existing.remark ?? null),
            ...(d.attachments !== undefined ? { attachments: d.attachments } : {}),
          },
          include: flowDetailInclude,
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
      })
    );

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
    if (err instanceof NotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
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
  const prePermErr = requireAnyPermission(auth.user, ['finance.collect', 'finance.pay', 'finance.record']);
  if (prePermErr) return prePermErr;
  const existingFlow = await prisma.fundFlow.findUnique({ where: { id }, select: { flowType: true } });
  if (!existingFlow) return NextResponse.json({ error: '单据不存在' }, { status: 404 });
  const permissionError = requirePermission(auth.user, getPatchPermission(existingFlow?.flowType));
  if (permissionError) return permissionError;
  const ip = getClientIp(req);

  if (body.action === 'VOID') {
    try {
      const voided = await withAllocationRetry(() =>
        prisma.$transaction(async (tx) => {
          // 统一锁序（v2.1.82）：核销单据 → 往来方 → 资金账户 → 资金单据本身。
          const snapshot = await tx.fundFlow.findUnique({ where: { id }, include: { allocations: true } });
          if (!snapshot) throw new NotFoundError('单据不存在');
          if (snapshot.status === OrderStatus.VOIDED) throw new Error('该单据已作废');

          if (snapshot.flowType === FundFlowType.TRANSFER) {
            if (!snapshot.transferGroupNo) throw new Error('转账缺少配对编号，已拒绝单边作废');
            const pairSnapshot = await tx.fundFlow.findMany({ where: { transferGroupNo: snapshot.transferGroupNo } });
            const outSnapshot = pairSnapshot.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'OUT' && f.status === OrderStatus.COMPLETED);
            const inSnapshot = pairSnapshot.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'IN' && f.status === OrderStatus.COMPLETED);
            if (pairSnapshot.length !== 2 || outSnapshot.length !== 1 || inSnapshot.length !== 1 || outSnapshot[0].accountId === inSnapshot[0].accountId || round2(Number(outSnapshot[0].amount)) !== round2(Number(inSnapshot[0].amount))) {
              throw new Error('转账配对异常（必须恰有一条已完成转出和转入，账户不同且金额一致），已拒绝作废');
            }
            if (snapshot.id !== outSnapshot[0].id && snapshot.id !== inSnapshot[0].id) throw new Error('转账配对记录不一致');

            // 账户（按 id 升序）先于资金单据
            await lockFundAccounts(tx, [outSnapshot[0].accountId, inSnapshot[0].accountId]);
            await lockFundFlows(tx, [outSnapshot[0].id, inSnapshot[0].id]);
            const pair = await tx.fundFlow.findMany({ where: { transferGroupNo: snapshot.transferGroupNo } });
            const outs = pair.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'OUT' && f.status === OrderStatus.COMPLETED);
            const ins = pair.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === 'IN' && f.status === OrderStatus.COMPLETED);
            if (pair.length !== 2 || outs.length !== 1 || ins.length !== 1) throw new AllocationRetryError('转账配对在加锁过程中发生变化，请重试');
            const outFlow = outs[0], inFlow = ins[0];
            if (outFlow.accountId === inFlow.accountId || round2(Number(outFlow.amount)) !== round2(Number(inFlow.amount))) {
              throw new Error('转账配对异常（必须恰有一条已完成转出和转入，账户不同且金额一致），已拒绝作废');
            }
            if (outFlow.id !== outSnapshot[0].id || inFlow.id !== inSnapshot[0].id) throw new AllocationRetryError('转账配对在加锁过程中发生变化，请重试');

            const balances = new Map<string, number>();
            for (const accountId of [outFlow.accountId, inFlow.accountId].sort()) {
              const rows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}`;
              if (!rows.length) throw new Error('转账账户不存在，已拒绝作废');
              balances.set(accountId, Number(rows[0].balance));
            }
            const amount = round2(Number(outFlow.amount));
            if (round2(balances.get(inFlow.accountId)! - amount) < 0) throw new Error('转入账户余额不足以撤销转账，未作废任何一侧');
            if (exceedsDecimalLimit(round2(balances.get(outFlow.accountId)! + amount), MAX_DECIMAL_12_2)) {
              throw new Error(`转出账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
            }
            await tx.fundAccount.update({ where: { id: outFlow.accountId }, data: { balance: { increment: amount } } });
            await tx.fundAccount.update({ where: { id: inFlow.accountId }, data: { balance: { decrement: amount } } });
            const now = new Date();
            const changed = await tx.fundFlow.updateMany({ where: { id: { in: [outFlow.id, inFlow.id] }, status: OrderStatus.COMPLETED }, data: { status: OrderStatus.VOIDED, voidedAt: now, updatedAt: now } });
            if (changed.count !== 2) throw new Error('转账配对状态发生变化，已回滚作废');
            await writeAuditLog({ userId: auth.user.userId, username: auth.user.username, action: 'FINANCE_ORDER_VOID', entityType: 'FundFlow', entityId: outFlow.id, ipAddress: ip, summary: `作废转账 ${snapshot.transferGroupNo}，已同时撤销转出与转入` }, tx);
            return { ...snapshot, status: OrderStatus.VOIDED, voidedAt: now, updatedAt: now };
          }

          const kind: AllocationKind = snapshot.flowType === FundFlowType.SUPPLIER_PAYMENT ? 'PAYMENT' : 'RECEIPT';
          const snapshotTargets = lockTargetsOf(snapshot);

          await lockAllocationOrderRows(tx, kind, snapshot.allocations.map((allocation) => allocation.salesOrderId || allocation.purchaseOrderId));
          await lockAllocationParty(tx, kind, [snapshot.customerId, snapshot.supplierId]);
          const accountIds = await lockFundAccounts(tx, extractSplits(snapshot).map((split) => split.accountId));
          const accountBalances = new Map<string, number>();
          for (const accountId of accountIds) {
            const rows = await tx.$queryRaw<Array<{ id: string; balance: number }>>`SELECT id, balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}`;
            if (rows.length === 0) throw new Error('原结算账户不存在，无法回滚');
            accountBalances.set(accountId, Number(rows[0].balance));
          }

          await lockFundFlows(tx, [id]);
          const existing = await tx.fundFlow.findUnique({ where: { id }, include: { allocations: true } });
          if (!existing) throw new NotFoundError('单据不存在');
          if (existing.status === OrderStatus.VOIDED) throw new Error('该单据已作废');
          assertSameLockTargets(lockTargetsOf(existing), snapshotTargets);

          // v2.1.90：作废收付款单会把已结算金额加回客户欠款 / 供应商应付；
          // 往来方已软删除且本次确实会改动余额时拒绝（不改动余额的单据不受影响）。
          // 往来方行已在上面经 `lockAllocationParty` 按统一锁序锁住，这里读到的是锁后的 `is_active`。
          const voidSettledAmount = round2(
            Number(existing.amount) + Number(existing.discountAmount || 0) + Number(existing.prepayDeduct || 0)
          );
          if (existing.flowType === FundFlowType.CUSTOMER_RECEIPT && existing.customerId) {
            const lockedCustomer = await tx.customer.findUnique({ where: { id: existing.customerId }, select: { isActive: true } });
            const voidPartyBlock = voidPartyBlockReason('customer', lockedCustomer, voidSettledAmount);
            if (voidPartyBlock) throw new Error(voidPartyBlock);
          } else if (existing.flowType === FundFlowType.SUPPLIER_PAYMENT && existing.supplierId) {
            const lockedSupplier = await tx.supplier.findUnique({ where: { id: existing.supplierId }, select: { isActive: true } });
            const voidPartyBlock = voidPartyBlockReason('supplier', lockedSupplier, voidSettledAmount);
            if (voidPartyBlock) throw new Error(voidPartyBlock);
          }

          await rollbackFlowEffects(tx, existing, { accountBalances });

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
        })
      );

      return NextResponse.json(serializeForRole({ order: voided }, auth.user.role, auth.user.permissions));
    } catch (err) {
      if (err instanceof NotFoundError) {
        return NextResponse.json({ error: err.message }, { status: 404 });
      }
      const message = safeErrorMessage(err, '作废失败');
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  // 行内修改备注或附件（对标详情页「备注：修改」与「上传附件」）
  /**
   * v2.1.91：备注与其他单据备注同属 `sensitive.customerAddress` 门禁的字段（`PUT` 早已这样处理）。
   * 旧写法对行内修改完全不判权限：无该权限的员工可以把资金单据的备注清空/改写，
   * 而他在界面上看到的备注本来就是脱敏后的空值——保存一次就把真实备注抹掉了。
   * 只改附件、没碰备注的请求照常放行（不覆盖原 remark）。
   */
  const wantsRemark = typeof body.remark === 'string' || body.remark === null;
  if (wantsRemark && !hasPermission(auth.user, 'sensitive.customerAddress')) {
    return NextResponse.json({ error: '没有修改单据备注的权限；如需上传附件请只提交附件' }, { status: 403 });
  }
  const updateData: Prisma.FundFlowUpdateInput = {};
  if (wantsRemark) {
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

  /**
   * v2.1.91：事务补 try/catch —— 旧代码把「单据不存在」「已作废不可修改」直接抛出，
   * 前端只看到 Next 默认的 500「服务器错误」。现在分别映射 404 / 400，其他异常用 safeErrorMessage 兜底。
   */
  let updated: Awaited<ReturnType<typeof prisma.fundFlow.update>>;
  try {
    updated = await prisma.$transaction(async (tx) => {
      await lockFundFlows(tx, [id]);
      const existing = await tx.fundFlow.findUnique({ where: { id }, select: { status: true } });
      if (!existing) throw new Error('FINANCE_ORDER_NOT_FOUND');
      if (existing.status === OrderStatus.VOIDED) throw new Error('FINANCE_ORDER_VOIDED');
      return tx.fundFlow.update({
        where: { id },
        data: updateData,
        include: flowDetailInclude,
      });
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'FINANCE_ORDER_NOT_FOUND') {
      return NextResponse.json({ error: '单据不存在' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'FINANCE_ORDER_VOIDED') {
      return NextResponse.json({ error: '已作废单据不可修改' }, { status: 400 });
    }
    return NextResponse.json({ error: safeErrorMessage(err, '更新单据失败') }, { status: 400 });
  }

  return NextResponse.json(serializeForRole({ order: updated }, auth.user.role, auth.user.permissions));
}
