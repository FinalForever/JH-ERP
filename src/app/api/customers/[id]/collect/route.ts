import { safeErrorMessage } from '@/lib/api-error';
import { decryptResultDeep } from '@/lib/crypto-field';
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
import { assertSettlementWithinBalance, lockAllocationOrderRows } from '@/lib/payment-allocation';
import { readJsonBody } from '@/lib/request-json';
import { optionalBusinessDateSchema } from '@/lib/input-bounds';

const collectSchema = z.object({
  accountId: z.string().min(1, '请选择收款账户'),
  amount: z.number().finite().positive('收款金额必须大于 0').max(9_999_999_999.99, '收款金额超出可处理范围'),
  bizDate: optionalBusinessDateSchema,
  remark: z.string().max(300).optional(),
  // 可选指定核销单据；留空则按单据日期 FIFO 自动核销
  orderIds: z.array(z.string().min(1)).optional().refine(
    (ids) => !ids || new Set(ids).size === ids.length,
    '核销单据不能重复'
  ),
});

/**
 * 客户单笔/批量收款核销（PostgreSQL 事务 + 行级锁原子更新客户累计欠款、单据待收与账户余额）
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
  const ip = getClientIp(req);

  try {
    const result = await prisma.$transaction(async (tx) => {
      // 行级锁锁定客户与收款账户
      const lockedCustomers = await tx.$queryRaw<Array<{ id: string; name: string; debt_balance: number }>>`
        SELECT id, name, debt_balance::float8 AS debt_balance
        FROM customers WHERE id = ${customerId} FOR UPDATE
      `;
      if (lockedCustomers.length === 0) throw new Error('客户不存在');
      const cust = decryptResultDeep(lockedCustomers)[0];
      assertSettlementWithinBalance('RECEIPT', payAmount, Number(cust.debt_balance));

      const selectedOrderIds = orderIds && orderIds.length > 0 ? orderIds : [];
      await lockAllocationOrderRows(tx, 'RECEIPT', selectedOrderIds);

      // 查询待核销销售单并按日期先后顺序核销
      const targetOrders = await tx.salesOrder.findMany({
        where: {
          customerId,
          status: 'COMPLETED',
          orderType: 'SALE',
          unpaidAmount: { gt: 0 },
          ...(selectedOrderIds.length > 0 ? { id: { in: selectedOrderIds } } : {}),
        },
        orderBy: { orderDate: 'asc' },
      });
      if (selectedOrderIds.length > 0 && targetOrders.length !== selectedOrderIds.length) {
        throw new Error('所选销售单不属于该客户、未完成或已结清');
      }

      // v1.36：指定单据核销后仍有余额时，余额继续按日期 FIFO 核销该客户其余欠款单，
      // 避免「客户累计欠款」与「单据待收合计」长期不一致（旧版余额不落到任何单据）。
      if (selectedOrderIds.length > 0) {
        const selectedUnpaid = round2(targetOrders.reduce((sum, o) => sum + Number(o.unpaidAmount), 0));
        if (payAmount > selectedUnpaid) {
          const others = await tx.salesOrder.findMany({
            where: { customerId, status: 'COMPLETED', orderType: 'SALE', unpaidAmount: { gt: 0 }, id: { notIn: selectedOrderIds } },
            orderBy: { orderDate: 'asc' },
            select: { id: true },
          });
          if (others.length > 0) {
            await lockAllocationOrderRows(tx, 'RECEIPT', others.map((o) => o.id));
            const lockedOthers = await tx.salesOrder.findMany({
              where: { id: { in: others.map((o) => o.id) }, unpaidAmount: { gt: 0 } },
              orderBy: { orderDate: 'asc' },
            });
            targetOrders.push(...lockedOthers);
          }
        }
      }
      const lockedAccounts = await tx.$queryRaw<Array<{ id: string; name: string; is_active: boolean }>>`
        SELECT id, name, is_active FROM fund_accounts WHERE id = ${accountId} FOR UPDATE
      `;
      if (!lockedAccounts[0]?.is_active) throw new Error('收款账户不存在或已停用');

      const dateObj = bizDate ? new Date(bizDate) : new Date();
      const flowNo = await generateDocNo(tx, 'SKD', dateObj);

      const fundFlow = await tx.fundFlow.create({
        data: {
          flowNo,
          flowType: FundFlowType.CUSTOMER_RECEIPT,
          status: 'COMPLETED',
          direction: FundDirection.IN,
          accountId,
          amount: payAmount,
          receiptMode: targetOrders.length > 0 ? 'BY_ORDER' : 'DIRECT',
          customerId,
          bizDate: dateObj,
          operatorId: auth.user.userId,
          operatorName: auth.user.name,
          remark: remark || `客户 ${cust.name} 欠款核销收款`,
        },
      });

      let remaining = payAmount;
      const allocatedNos: string[] = [];

      for (const order of targetOrders) {
        if (remaining <= 0) break;
        const unpaid = round2(Number(order.unpaidAmount));
        const apply = round2(Math.min(remaining, unpaid));
        if (apply <= 0) continue;

        const newReceived = round2(Number(order.receivedAmount) + apply);
        const newUnpaid = round2(Number(order.receivableAmount) - newReceived);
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
            amount: apply,
          },
        });

        allocatedNos.push(`${order.orderNo}(¥${apply})`);
        remaining = round2(remaining - apply);
      }

      // 原子扣减客户累计欠款 + 增加资金账户余额
      const updatedCustomer = await tx.customer.update({
        where: { id: customerId },
        data: { debtBalance: { decrement: payAmount } },
      });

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
          summary: `客户 ${cust.name} 收款核销 ¥${payAmount}（单号 ${flowNo}），核销明细: ${allocatedNos.join(', ') || '冲抵往来欠款'}`,
        },
        tx
      );

      return { fundFlow, customer: updatedCustomer, allocatedNos };
    });

    return NextResponse.json(serializeForRole(result, auth.user.role, auth.user.permissions), { status: 201 });
  } catch (err) {
    const message = safeErrorMessage(err, '收款核销失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
