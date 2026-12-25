import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { FundDirection, FundFlowType } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { generateDocNo } from '@/lib/sequence';
import { calcPaymentStatus, round2 } from '@/lib/money';
import { writeAuditLog } from '@/lib/audit';
import { serializeForRole } from '@/lib/security';
import { requirePermission } from '@/lib/permissions';
import {
  AllocationRetryError,
  assertSettlementWithinBalance,
  lockAllocationOrderRows,
  planFifoAllocations,
  withAllocationRetry,
} from '@/lib/payment-allocation';
import { lockCustomers, lockFundAccounts, sortedUniqueIds } from '@/lib/row-locks';
import { readJsonBody } from '@/lib/request-json';
import { optionalBusinessDateSchema } from '@/lib/input-bounds';
import { parseBusinessDate } from '@/lib/business-date';

const collectSchema = z.object({
  accountId: z.string().min(1, '请选择收款账户'),
  amount: z.number().finite().positive('收款金额必须大于 0').max(9_999_999_999.99, '收款金额超出可处理范围'),
  bizDate: optionalBusinessDateSchema,
  remark: z.string().max(300).optional(),
  // 可选指定核销单据；留空则按单据日期 FIFO 自动核销
  orderIds: z.array(z.string().min(1)).max(500, '单次最多指定核销 500 笔单据').optional().refine(
    (ids) => !ids || new Set(ids).size === ids.length,
    '核销单据不能重复'
  ),
});

/**
 * 客户单笔/批量收款核销（PostgreSQL 事务 + 行级锁原子更新客户累计欠款、单据待收与账户余额）
 *
 * v2.1.82 锁序收口：老代码是「先锁客户 → 再查/锁销售单 → 最后锁账户」，与销售改单/作废的
 * 「先锁销售单 → 再锁客户」相反，同一客户一边收款核销、一边改单作废会 AB/BA 死锁。
 * 现在的顺序是「销售单（按 id 升序）→ 客户 → 收款账户」，与全库统一锁序一致；
 * 「按日期 FIFO 选单」的读→锁窗口用「加锁后复查候选集 + 整笔重试」消除倒序取锁的可能。
 */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'finance.collect');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const { id: customerId } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = collectSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '收款参数错误' }, { status: 400 });
  }

  const { accountId, amount, bizDate, remark, orderIds } = parsed.data;
  const payAmount = round2(amount);
  // v2.2.15：拦截四舍五入后为 0 的极小金额，避免写入 ¥0.00 资金流水并消耗 SKD 单号
  if (payAmount <= 0) {
    return NextResponse.json({ error: '收款金额必须大于 0' }, { status: 400 });
  }
  const ip = getClientIp(req);
  const selectedOrderIds = sortedUniqueIds(orderIds ?? []);

  try {
    const result = await withAllocationRetry(() =>
      prisma.$transaction(async (tx) => {
        const unpaidOrderWhere = {
          customerId,
          status: 'COMPLETED' as const,
          orderType: 'SALE' as const,
          ledgerApplied: true,
          unpaidAmount: { gt: 0 },
        };

        // 第一步：先读候选（不加锁），拿到要锁的单据 id
        const candidates = await tx.salesOrder.findMany({
          where: unpaidOrderWhere,
          orderBy: [{ orderDate: 'asc' }, { id: 'asc' }],
          select: { id: true },
        });
        if (selectedOrderIds.length > 0) {
          const candidateIds = new Set(candidates.map((order) => order.id));
          if (selectedOrderIds.some((orderId) => !candidateIds.has(orderId))) {
            throw new Error('所选销售单不属于该客户、未完成或已结清');
          }
        }

        // 第二步：按 id 升序一次锁齐所有候选单据（全库锁序第 1 级：主单据）
        await lockAllocationOrderRows(tx, 'RECEIPT', candidates.map((order) => order.id));

        // 第三步：加锁后复查候选集合。集合变大说明并发新增/恢复了欠款单，
        // 继续锁会变成「先锁大 id、再锁小 id」的倒序取锁 → 放弃本事务，由外层重跑一次干净的单向加锁。
        const targetOrders = await tx.salesOrder.findMany({
          where: unpaidOrderWhere,
          orderBy: [{ orderDate: 'asc' }, { id: 'asc' }],
        });
        const lockedOrderIds = new Set(candidates.map((order) => order.id));
        if (targetOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError();

        // 第三步 B：加锁后复查「指定核销单据」是否仍然可核销。集合变小（单据在「读候选 → 加锁」之间
        // 被并发结清、作废或转出该客户）时上面的「变大」检查看不出来，若不复查，指定的那单会从
        // allocationOrder 里静默消失，本次收款改成核销其余单据，与用户点选的单据不一致。
        if (selectedOrderIds.length > 0) {
          const targetIds = new Set(targetOrders.map((order) => order.id));
          if (selectedOrderIds.some((orderId) => !targetIds.has(orderId))) {
            throw new Error('所选销售单不属于该客户、未完成或已结清');
          }
        }

        // 第四步：锁客户（全库锁序第 2 级：往来方）——必须在单据之后
        await lockCustomers(tx, [customerId]);
        const customer = await tx.customer.findUnique({
          where: { id: customerId },
          select: { id: true, name: true, debtBalance: true, isActive: true },
        });
        if (!customer) throw new Error('客户不存在');
        // v2.1.91：软删除客户不接受快捷收款（写回的欠款挂在已删除档案上，恢复后凭空多出一笔）。
        if (customer.isActive === false) throw new Error('客户已删除，请先恢复客户档案后再收款');
        assertSettlementWithinBalance('RECEIPT', payAmount, Number(customer.debtBalance));

        // 第五步：锁收款账户（全库锁序第 3 级：资金账户）
        const lockedAccountIds = await lockFundAccounts(tx, [accountId]);
        const account = lockedAccountIds.length > 0
          ? await tx.fundAccount.findUnique({ where: { id: accountId }, select: { id: true, name: true, isActive: true } })
          : null;
        if (!account?.isActive) throw new Error('收款账户不存在或已停用');

        // 第六步：已持锁，按单据日期 FIFO 生成核销计划（金额与顺序都在这里定死）。
        // 指定了单据时先吃指定单，余额再按日期滚到该客户其余欠款单（v1.36 的「余额不落空」规则）。
        const selectedSet = new Set(selectedOrderIds);
        const allocationOrder = selectedOrderIds.length > 0
          ? [
              ...targetOrders.filter((order) => selectedSet.has(order.id)),
              ...targetOrders.filter((order) => !selectedSet.has(order.id)),
            ]
          : targetOrders;
        const plan = planFifoAllocations(
          allocationOrder.map((order) => ({ id: order.id, orderNo: order.orderNo, unpaidAmount: order.unpaidAmount })),
          payAmount
        );

        // v2.1.90：业务日期全库统一为北京时间中午口径。旧写法 `new Date('2026-12-15')` 按 UTC 零点落库，
        // 与销售/进货/财务单据的 `T12:00:00+08:00` 不同，单号前缀与「当日」口径在日界附近会错位。
        const dateObj = parseBusinessDate(bizDate);
        const flowNo = await generateDocNo(tx, 'SKD', dateObj);

        const fundFlow = await tx.fundFlow.create({
          data: {
            flowNo,
            flowType: FundFlowType.CUSTOMER_RECEIPT,
            status: 'COMPLETED',
            direction: FundDirection.IN,
            accountId,
            amount: payAmount,
            receiptMode: plan.items.length > 0 ? 'BY_ORDER' : 'DIRECT',
            customerId,
            bizDate: dateObj,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: remark || `客户 ${customer.name} 欠款核销收款`,
          },
        });

        const allocatedNos: string[] = [];
        for (const item of plan.items) {
          const order = targetOrders.find((row) => row.id === item.orderId);
          if (!order) throw new AllocationRetryError();

          const newReceived = round2(Number(order.receivedAmount) + item.amount);
          const newUnpaid = round2(Math.max(0, Number(order.receivableAmount) - newReceived));
          const newStatus = calcPaymentStatus(Number(order.receivableAmount), newReceived);

          await tx.salesOrder.update({
            where: { id: order.id },
            data: {
              receivedAmount: newReceived,
              unpaidAmount: Math.max(0, newUnpaid),
              paymentStatus: newStatus,
            },
          });

          await tx.paymentAllocation.create({
            data: {
              fundFlowId: fundFlow.id,
              salesOrderId: order.id,
              amount: item.amount,
            },
          });

          allocatedNos.push(`${order.orderNo}(¥${item.amount})`);
        }

        // 原子扣减客户累计欠款 + 增加资金账户余额
        const updatedCustomer = await tx.customer.update({
          where: { id: customerId },
          data: { debtBalance: { decrement: payAmount } },
        });

        const accRows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}`;
        if (accRows.length && exceedsDecimalLimit(round2(Number(accRows[0].balance) + payAmount), MAX_DECIMAL_12_2)) {
          throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
        }
        await tx.fundAccount.update({
          where: { id: accountId },
          data: { balance: { increment: payAmount } },
        });

        await writeAuditLog(
          {
            userId: auth.user.userId,
            username: auth.user.username,
            action: 'PAYMENT_CREATE',
            entityType: 'FundFlow',
            entityId: fundFlow.id,
            ipAddress: ip,
            summary: `客户 ${customer.name} 收款核销 ¥${payAmount}（单号 ${flowNo}），核销明细: ${allocatedNos.join(', ') || '冲抵往来欠款'}`,
          },
          tx
        );

        return { fundFlow, customer: updatedCustomer, allocatedNos };
      })
    );

    return NextResponse.json(serializeForRole(result, auth.user.role, auth.user.permissions), { status: 201 });
  } catch (err) {
    const message = safeErrorMessage(err, '收款核销失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
