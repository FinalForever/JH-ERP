import { firstInvalidBusinessDateQueryParam, optionalBusinessDateSchema } from '@/lib/input-bounds';
import { parseBusinessDate } from '@/lib/business-date';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isValidAttachmentUploadReference } from '@/lib/upload-reference.mjs';
import { FundDirection, FundFlowType, OrderStatus, PaymentStatus, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination, round2 } from '@/lib/money';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { lockAndValidateAllocations } from '@/lib/payment-allocation';
import { lockFundAccounts } from '@/lib/row-locks';
import { readJsonBody } from '@/lib/request-json';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'finance.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const { page, pageSize, skip, take } = parsePagination(sp);
  const kind = sp.get('kind') === 'PAYMENT' ? 'PAYMENT' : 'RECEIPT';
  const dateFrom = (sp.get('dateFrom') || '').trim();
  const dateTo = (sp.get('dateTo') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['dateFrom', 'dateTo'])) return NextResponse.json({ error: '日期无效' }, { status: 400 });
  const q = (sp.get('q') || '').trim();
  const hideVoided = sp.get('hideVoided') !== 'false';
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');
  const accountId = sp.get('accountId') || '';
  const receiptMode = sp.get('receiptMode') || '';
  const sortBy = sp.get('sortBy') || 'bizDate';
  const sortDir: 'asc' | 'desc' = sp.get('sortDir') === 'asc' ? 'asc' : 'desc';

  const flowType = kind === 'RECEIPT' ? FundFlowType.CUSTOMER_RECEIPT : FundFlowType.SUPPLIER_PAYMENT;

  const where: Prisma.FundFlowWhereInput = {
    flowType,
    ...(hideVoided ? { status: { not: OrderStatus.VOIDED } } : {}),
    ...(accountId ? { accountId } : {}),
    ...(receiptMode && ['BY_ORDER', 'DIRECT'].includes(receiptMode) ? { receiptMode } : {}),
    ...(dateFrom || dateTo
      ? {
          bizDate: {
            ...(dateFrom ? { gte: new Date(`${dateFrom}T00:00:00+08:00`) } : {}),
            ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999+08:00`) } : {}),
          },
        }
      : {}),
    ...(q
      ? {
          OR: [
            { flowNo: { contains: q, mode: 'insensitive' } },
            ...(canViewRemark ? [{ remark: { contains: q, mode: 'insensitive' as const } }] : []),
            ...(kind === 'RECEIPT'
              ? [{ customer: { name: { contains: q, mode: 'insensitive' as const } } }]
              : [{ supplier: { name: { contains: q, mode: 'insensitive' as const } } }]),
          ],
        }
      : {}),
  };

  const orderBy: Prisma.FundFlowOrderByWithRelationInput[] =
    sortBy === 'flowNo'
      ? [{ flowNo: sortDir }]
      : sortBy === 'amount'
        ? [{ amount: sortDir }, { bizDate: 'desc' }]
        : [{ bizDate: sortDir }, { createdAt: sortDir }];

  const [items, total, agg] = await Promise.all([
    prisma.fundFlow.findMany({
      where,
      include: {
        account: { select: { id: true, name: true, type: true } },
        customer: { select: { id: true, name: true, debtBalance: true, phone: true } },
        supplier: { select: { id: true, name: true, payableBalance: true, phone: true } },
        allocations: {
          include: {
            salesOrder: {
              select: {
                id: true,
                orderNo: true,
                orderDate: true,
                receivableAmount: true,
                receivedAmount: true,
                unpaidAmount: true,
              },
            },
            purchaseOrder: {
              select: {
                id: true,
                orderNo: true,
                orderDate: true,
                payableAmount: true,
                paidAmount: true,
                unpaidAmount: true,
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy,
      skip,
      take,
    }),
    prisma.fundFlow.count({ where }),
    prisma.fundFlow.aggregate({
      where: { ...where, status: { not: OrderStatus.VOIDED } },
      _sum: { amount: true, discountAmount: true, prepayDeduct: true },
    }),
  ]);

  return NextResponse.json(
    serializeForRole(
      {
        items,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
        summary: {
          totalAmount: round2(Number(agg._sum.amount ?? 0)),
          totalDiscount: round2(Number(agg._sum.discountAmount ?? 0)),
          totalPrepay: round2(Number(agg._sum.prepayDeduct ?? 0)),
        },
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}

const splitSchema = z.object({
  accountId: z.string().min(1, '请选择结算账户'),
  amount: z.number().finite().min(0, '金额不能为负数').max(9_999_999_999.99, '金额超出可处理范围'),
});

const allocSchema = z.object({
  orderId: z.string().min(1),
  amount: z.number().finite().positive('核销金额必须大于 0').max(9_999_999_999.99, '核销金额超出可处理范围'),
});

const createOrderSchema = z.object({
  kind: z.enum(['RECEIPT', 'PAYMENT']),
  customerId: z.string().optional().nullable(),
  supplierId: z.string().optional().nullable(),
  bizDate: optionalBusinessDateSchema,
  salespersonId: z.string().optional().nullable(),
  salespersonName: z.string().max(50).optional().nullable(),
  discountAmount: z.number().finite().min(0).max(9_999_999_999.99, '优惠金额超出可处理范围').default(0),
  prepayDeduct: z.number().finite().min(0).max(9_999_999_999.99, '预存抵扣金额超出可处理范围').default(0),
  accountSplits: z.array(splitSchema).min(1, '请至少选择一个结算账户').max(20, '单张单据最多 20 个结算账户拆分'),
  allocations: z.array(allocSchema).max(500, '单张单据最多核销 500 笔单据').optional().default([]),
  remark: z.string().max(500).optional().nullable(),
  attachments: z.array(z.string().refine(isValidAttachmentUploadReference, '附件必须使用本站上传的图片或 PDF 文件')).max(5).optional().default([]),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '单据参数错误' }, { status: 400 });
  }

  const d = parsed.data;
  const permissionError = requirePermission(auth.user, d.kind === 'RECEIPT' ? 'finance.collect' : 'finance.pay');
  if (permissionError) return permissionError;
  const isReceipt = d.kind === 'RECEIPT';

  if (isReceipt && !d.customerId) {
    return NextResponse.json({ error: '请选择收款客户' }, { status: 400 });
  }
  if (!isReceipt && !d.supplierId) {
    return NextResponse.json({ error: '请选择付款供应商' }, { status: 400 });
  }

  const totalPayAmount = round2(d.accountSplits.reduce((s, sp) => s + Number(sp.amount || 0), 0));
  const discountAmount = round2(d.discountAmount || 0);
  const prepayDeduct = round2(d.prepayDeduct || 0);
  const totalSettled = round2(totalPayAmount + discountAmount + prepayDeduct);
  // v2.1.94：超限改为这里直接返回 400。旧代码在 `try` 外面 assert（抛 Error 而不是返回响应），
  // 员工填了超出 Decimal(12,2) 的金额时接口直接 500（事务都没开始，前端只看到「服务器内部错误」）。
  if (exceedsDecimalLimit(totalPayAmount, MAX_DECIMAL_12_2)) {
    return NextResponse.json({ error: `实收/实付金额超出可处理范围（单据合计上限 ¥${MAX_DECIMAL_12_2_TEXT}），请拆成多张单据` }, { status: 400 });
  }
  if (exceedsDecimalLimit(totalSettled, MAX_DECIMAL_12_2)) {
    return NextResponse.json({ error: `结算金额合计超出可处理范围（单据合计上限 ¥${MAX_DECIMAL_12_2_TEXT}），请拆成多张单据` }, { status: 400 });
  }
  if (prepayDeduct > 0) return NextResponse.json({ error: '预存抵扣暂无可校验的余额来源，不能抵扣' }, { status: 400 });
  if (round2(totalPayAmount + discountAmount) !== totalSettled) return NextResponse.json({ error: '结算金额拆分不一致' }, { status: 400 });
  if (round2(d.accountSplits.reduce((sum, split) => sum + round2(Number(split.amount)), 0)) !== totalPayAmount) return NextResponse.json({ error: '账户拆分合计与实收/实付金额不一致' }, { status: 400 });

  if (new Set(d.accountSplits.map((split) => split.accountId)).size !== d.accountSplits.length) {
    return NextResponse.json({ error: '结算账户不能重复' }, { status: 400 });
  }

  if (totalSettled <= 0) {
    return NextResponse.json({ error: isReceipt ? '收款金额与优惠金额不能同时为 0' : '付款金额与优惠金额不能同时为 0' }, { status: 400 });
  }

  const partyId = isReceipt ? d.customerId! : d.supplierId!;
  const ip = getClientIp(req);

  // v2.2.63 (M1): 业务员必须来自当前账套启用中的真实账号，姓名以数据库为准
  let resolvedSalespersonId = auth.user.userId;
  let resolvedSalespersonName = auth.user.name;
  if (d.salespersonId) {
    const sp = await prisma.user.findFirst({ where: { id: d.salespersonId, isActive: true }, select: { id: true, name: true } });
    if (!sp) return NextResponse.json({ error: '所选业务员不存在或已停用' }, { status: 400 });
    resolvedSalespersonId = sp.id;
    resolvedSalespersonName = sp.name;
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      // 统一锁序（v2.1.82）：核销单据（按 id 升序）→ 往来方 → 资金账户。
      const validAllocs = await lockAndValidateAllocations(
        tx,
        d.kind,
        partyId,
        d.allocations || [],
        totalSettled,
      );

      const lockedAccountIds = await lockFundAccounts(tx, d.accountSplits.map((split) => split.accountId));
      const lockedAccounts = new Map<string, { id: string; is_active: boolean; balance: number }>();
      for (const accountId of lockedAccountIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; balance: number }>>`
          SELECT id, is_active, balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}
        `;
        if (!rows[0]?.is_active) throw new Error('所选结算账户不存在或已停用');
        lockedAccounts.set(accountId, rows[0]);
      }

      const bizDate = parseBusinessDate(d.bizDate);
      const flowNo = await generateDocNo(tx, isReceipt ? 'SKD' : 'FKD', bizDate);

      // 校验并更新各结算账户余额（收款增加资金，付款减少资金）
      const enrichedSplits: Array<{ accountId: string; accountName: string; amount: number }> = [];
      for (const sp of d.accountSplits) {
        const amt = round2(sp.amount);
        const acc = await tx.fundAccount.findUnique({ where: { id: sp.accountId } });
        if (!acc || !lockedAccounts.has(sp.accountId) || !acc.isActive) throw new Error('所选结算账户不存在或已停用');
        if (amt > 0) {
          if (!isReceipt && round2(Number(lockedAccounts.get(sp.accountId)?.balance) - amt) < 0) throw new Error('付款金额超过锁定后的账户可用余额');
          if (isReceipt && exceedsDecimalLimit(round2(Number(lockedAccounts.get(sp.accountId)?.balance) + amt), MAX_DECIMAL_12_2)) {
            throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
          await tx.fundAccount.update({
            where: { id: acc.id },
            data: { balance: isReceipt ? { increment: amt } : { decrement: amt } },
          });
        }
        enrichedSplits.push({ accountId: acc.id, accountName: acc.name, amount: amt });
      }

      const primaryAccId = enrichedSplits.find((s) => s.amount > 0)?.accountId || enrichedSplits[0].accountId;

      // 扣减客户欠款 / 供应商应付欠款
      let partyName = '';
      if (isReceipt && d.customerId) {
        const cust = await tx.customer.update({
          where: { id: d.customerId },
          data: { debtBalance: { decrement: totalSettled } },
        });
        partyName = cust.name;
      } else if (!isReceipt && d.supplierId) {
        const sup = await tx.supplier.update({
          where: { id: d.supplierId },
          data: { payableBalance: { decrement: totalSettled } },
        });
        partyName = sup.name;
      }

      const receiptMode = validAllocs.length > 0 ? 'BY_ORDER' : 'DIRECT';

      const flow = await tx.fundFlow.create({
        data: {
          flowNo,
          flowType: isReceipt ? FundFlowType.CUSTOMER_RECEIPT : FundFlowType.SUPPLIER_PAYMENT,
          status: OrderStatus.COMPLETED,
          direction: isReceipt ? FundDirection.IN : FundDirection.OUT,
          accountId: primaryAccId,
          accountSplits: enrichedSplits,
          amount: totalPayAmount,
          discountAmount,
          prepayDeduct,
          receiptMode,
          customerId: isReceipt ? d.customerId! : null,
          supplierId: !isReceipt ? d.supplierId! : null,
          salespersonId: resolvedSalespersonId,
          salespersonName: resolvedSalespersonName,
          bizDate,
          operatorId: auth.user.userId,
          operatorName: auth.user.name,
          remark: d.remark?.trim() || null,
          attachments: d.attachments || [],
        },
      });

      // 按单核销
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
            data: { fundFlowId: flow.id, salesOrderId: so.id, amount: allocAmt },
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
            data: { fundFlowId: flow.id, purchaseOrderId: po.id, amount: allocAmt },
          });
        }
      }

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: isReceipt ? 'RECEIPT_CREATE' : 'PAYMENT_CREATE',
          entityType: 'FundFlow',
          entityId: flow.id,
          ipAddress: ip,
          summary: `新增${isReceipt ? '收款单' : '付款单'} ${flowNo}（${partyName}，实${isReceipt ? '收' : '付'} ¥${totalPayAmount}，优惠 ¥${discountAmount}）`,
        },
        tx
      );

      return tx.fundFlow.findUnique({
        where: { id: flow.id },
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

    return NextResponse.json(serializeForRole({ order: created }, auth.user.role, auth.user.permissions), { status: 201 });
  } catch (err) {
    const message = safeErrorMessage(err, '保存单据失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
