import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { parseBusinessDate } from '@/lib/business-date';
import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { invalidEnumQuery } from '@/lib/query-enum';
import { withNoStore } from '@/lib/api-cache';
import { z } from 'zod';
import { isValidAttachmentUploadReference } from '@/lib/upload-reference.mjs';
import { FundDirection, FundFlowType, OrderStatus, Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination, round2 } from '@/lib/money';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { assertSettlementWithinBalance } from '@/lib/payment-allocation';
import { readJsonBody } from '@/lib/request-json';
import { optionalBusinessDateSchema } from '@/lib/input-bounds';
import { flowPartyMismatchReason, normalizeFlowParty } from '@/lib/fund-flow-party';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'finance.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const { page, pageSize, skip, take } = parsePagination(sp);
  const accountId = sp.get('accountId') || undefined;
  const direction = sp.get('direction') as FundDirection | null;
  const flowType = sp.get('flowType') as FundFlowType | null;
  const badEnum = invalidEnumQuery(sp, { direction: FundDirection, flowType: FundFlowType });
  if (badEnum) return withNoStore(badEnum);
  const dateFrom = sp.get('dateFrom') || undefined;
  const dateTo = sp.get('dateTo') || undefined;
  for (const date of [dateFrom, dateTo]) { if (date && !optionalBusinessDateSchema.safeParse(date).success) return NextResponse.json({ error: '日期无效' }, { status: 400 }); }
  const q = (sp.get('q') || '').trim();
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');
  const hideVoided = sp.get('hideVoided') !== 'false';

  const where: Prisma.FundFlowWhereInput = {
    ...(accountId ? { accountId } : {}),
    ...(direction && ['IN', 'OUT'].includes(direction) ? { direction } : {}),
    ...(flowType ? { flowType } : {}),
    ...(hideVoided ? { status: { not: OrderStatus.VOIDED } } : {}),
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
            { category: { contains: q, mode: 'insensitive' } },
            { customer: { name: { contains: q, mode: 'insensitive' } } },
            { supplier: { name: { contains: q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };

  const [accounts, flows, total, inAgg, outAgg] = await Promise.all([
    prisma.fundAccount.findMany({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }),
    prisma.fundFlow.findMany({
      where,
      include: {
        account: { select: { id: true, name: true, type: true } },
        customer: { select: { id: true, name: true } },
        supplier: { select: { id: true, name: true } },
        salesOrder: { select: { id: true, orderNo: true } },
        purchaseOrder: { select: { id: true, orderNo: true } },
      },
      orderBy: [{ bizDate: 'desc' }, { createdAt: 'desc' }],
      skip,
      take,
    }),
    prisma.fundFlow.count({ where }),
    prisma.fundFlow.aggregate({
      where: {
        ...where,
        ...(!accountId && !flowType ? { flowType: { not: FundFlowType.TRANSFER } } : {}),
        direction: FundDirection.IN,
        status: { not: OrderStatus.VOIDED },
      },
      _sum: { amount: true },
    }),
    prisma.fundFlow.aggregate({
      where: {
        ...where,
        ...(!accountId && !flowType ? { flowType: { not: FundFlowType.TRANSFER } } : {}),
        direction: FundDirection.OUT,
        status: { not: OrderStatus.VOIDED },
      },
      _sum: { amount: true },
    }),
  ]);

  const totalIn = round2(Number(inAgg._sum.amount ?? 0));
  const totalOut = round2(Number(outAgg._sum.amount ?? 0));
  const totalBalance = round2(accounts.reduce((s, a) => s + Number(a.balance), 0));

  return NextResponse.json(
    serializeForRole(
      {
        accounts,
        items: flows,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
        summary: {
          totalIn,
          totalOut,
          netAmount: round2(totalIn - totalOut),
          totalBalance,
        },
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}

const createFlowSchema = z.object({
  flowType: z.enum(['CUSTOMER_RECEIPT', 'SUPPLIER_PAYMENT', 'OTHER_IN', 'OTHER_OUT']),
  accountId: z.string().min(1, '请选择资金账户'),
  amount: z.number().finite().positive('金额必须大于 0').max(9_999_999_999.99, '金额超出可处理范围'),
  customerId: z.string().optional().nullable(),
  supplierId: z.string().optional().nullable(),
  category: z.string().max(60).optional().nullable(),
  bizDate: optionalBusinessDateSchema,
  remark: z.string().max(300).optional().nullable(),
  attachments: z.array(z.string().refine(isValidAttachmentUploadReference, '附件必须使用本站上传的图片或 PDF 文件')).max(5).optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  // v2.1.94：旧代码先克隆请求体只为拿 flowType 做鉴权，再 `readJsonBody(req)` 读一次——同一份请求体
  // 被读了两遍（大请求体多占一份内存），而且克隆分支不遵 readJsonBody 的大小/格式限制。
  // 现在先走同一条读取通道 + schema 校验，再按 flowType 鉴权；鉴权仍在任何事务/写库之前。
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = createFlowSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '资金单据参数错误' }, { status: 400 });
  }

  const d = parsed.data;
  const requiredPermission = d.flowType === 'CUSTOMER_RECEIPT' ? 'finance.collect' : d.flowType === 'SUPPLIER_PAYMENT' ? 'finance.pay' : 'finance.record';
  const permissionError1 = requirePermission(auth.user, requiredPermission);
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);
  const amount = round2(d.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json({ error: '金额必须是有效的正数' }, { status: 400 });
  }
  if (d.flowType === 'CUSTOMER_RECEIPT' && !d.customerId) {
    return NextResponse.json({ error: '收款单必须选择客户' }, { status: 400 });
  }
  if (d.flowType === 'SUPPLIER_PAYMENT' && !d.supplierId) {
    return NextResponse.json({ error: '付款单必须选择供应商' }, { status: 400 });
  }
  /**
   * v2.1.85：按 flowType 严格校验往来方，不接受错配的 customerId / supplierId（规则见 `flowPartyMismatchReason`）。
   *
   * `PATCH /api/finance/orders/[id]`（作废）的 `rollbackFlowEffects` 会明确拒绝三类流水：
   *   其他收支带客户/供应商、收款单带供应商、付款单带客户。旧代码却允许 POST 写进这种组合，结果这条流水一旦落库就
   * 永久作废不了——账户余额、欠款都退不回来，只能改数据库。所以在写入前就拒掉，不让脏数据进库。
   */
  const mismatchedParty = flowPartyMismatchReason(d.flowType as FundFlowType, { customerId: d.customerId, supplierId: d.supplierId });
  if (mismatchedParty) {
    return NextResponse.json({ error: mismatchedParty }, { status: 400 });
  }
  const isIn = d.flowType === 'CUSTOMER_RECEIPT' || d.flowType === 'OTHER_IN';
  const ip = getClientIp(req);

  try {
    const created = await prisma.$transaction(async (tx) => {
    // 统一锁序（v2.1.82）：本路由不做按单核销，只有「往来方 → 资金账户」两级，
    // 仍严格落全库顺序（见 src/lib/row-locks.ts）：往来方先、账户后。
    if (d.flowType === 'CUSTOMER_RECEIPT' && d.customerId) {
      const rows = await tx.$queryRaw<Array<{ id: string; debt_balance: number; is_active: boolean }>>`
        SELECT id, is_active, debt_balance::float8 AS debt_balance FROM customers WHERE id = ${d.customerId} FOR UPDATE
      `;
      if (rows.length === 0) throw new Error('客户不存在');
      // v2.1.91：软删除客户不再接受收款——写回的欠款挂在看不到的档案上，恢复后凭空多出一笔。
      if (rows[0].is_active === false) throw new Error('客户已删除，请先恢复客户档案后再收款');
      assertSettlementWithinBalance('RECEIPT', amount, rows[0].debt_balance);
    }
    if (d.flowType === 'SUPPLIER_PAYMENT' && d.supplierId) {
      const rows = await tx.$queryRaw<Array<{ id: string; payable_balance: number; is_active: boolean }>>`
        SELECT id, is_active, payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${d.supplierId} FOR UPDATE
      `;
      if (rows.length === 0) throw new Error('供应商不存在');
      if (rows[0].is_active === false) throw new Error('供应商已删除，请先恢复供应商档案后再付款');
      assertSettlementWithinBalance('PAYMENT', amount, rows[0].payable_balance);
    }

    const accountRows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; balance: number }>>`
      SELECT id, is_active, balance::float8 AS balance FROM fund_accounts WHERE id = ${d.accountId} FOR UPDATE
    `;
    if (!accountRows[0]?.is_active) throw new Error('资金账户不存在或已停用');
    if (!isIn && Number(accountRows[0].balance) < amount) throw new Error('支出金额超过锁定后的账户可用余额');
    if (isIn && exceedsDecimalLimit(round2(Number(accountRows[0].balance) + amount), MAX_DECIMAL_12_2)) {
      throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
    }

    const bizDate = parseBusinessDate(d.bizDate);
    const prefix =
      d.flowType === 'OTHER_IN'
        ? 'QTS'
        : d.flowType === 'OTHER_OUT'
          ? 'QTZ'
          : isIn
            ? 'SKD'
            : 'FKD';
    const flowNo = await generateDocNo(tx, prefix, bizDate);

    const acc = await tx.fundAccount.update({
      where: { id: d.accountId },
      data: { balance: isIn ? { increment: amount } : { decrement: amount } },
    });

    if (d.flowType === 'CUSTOMER_RECEIPT' && d.customerId) {
      await tx.customer.update({
        where: { id: d.customerId },
        data: { debtBalance: { decrement: amount } },
      });
    }
    if (d.flowType === 'SUPPLIER_PAYMENT' && d.supplierId) {
      await tx.supplier.update({
        where: { id: d.supplierId },
        data: { payableBalance: { decrement: amount } },
      });
    }

    const flow = await tx.fundFlow.create({
      data: {
        flowNo,
        flowType: d.flowType as FundFlowType,
        status: OrderStatus.COMPLETED,
        direction: isIn ? FundDirection.IN : FundDirection.OUT,
        accountId: d.accountId,
        accountSplits: [{ accountId: acc.id, accountName: acc.name, amount }],
        amount,
        // v2.1.85：落库时按类型再归零一次，保证任何写法都不可能写出「作废不了」的错配流水。
        ...normalizeFlowParty(d.flowType as FundFlowType, { customerId: d.customerId, supplierId: d.supplierId }),
        category: d.category || null,
        bizDate,
        operatorId: auth.user.userId,
        operatorName: auth.user.name,
        salespersonId: auth.user.userId,
        salespersonName: auth.user.name,
        remark: d.remark || null,
        attachments: d.attachments || [],
      },
      include: {
        account: { select: { id: true, name: true, type: true } },
      },
    });

    await writeAuditLog(
      {
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PAYMENT_CREATE',
        entityType: 'FundFlow',
        entityId: flow.id,
        ipAddress: ip,
        summary: `新增${d.flowType === 'OTHER_IN' ? '其他收入' : d.flowType === 'OTHER_OUT' ? '其他支出' : isIn ? '收款' : '付款'}单 ${flowNo}，金额 ¥${amount}`,
      },
      tx
    );

    return flow;
    });

    return NextResponse.json(serializeForRole({ flow: created }, auth.user.role, auth.user.permissions), { status: 201 });
  } catch (err) {
    const message = safeErrorMessage(err, '保存资金单据失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
