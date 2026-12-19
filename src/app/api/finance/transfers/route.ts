import { NextRequest, NextResponse } from 'next/server';
import { parseBusinessDate } from '@/lib/business-date';
import { z } from 'zod';
import { FundDirection, FundFlowType, OrderStatus } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination, round2 } from '@/lib/money';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { readJsonBody } from '@/lib/request-json';
import { optionalBusinessDateSchema } from '@/lib/input-bounds';

function assertTransferBalance(balance: number, amount: number): number {
  const current = Math.round(Number(balance) * 100) / 100;
  const value = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(current) || !Number.isFinite(value) || value <= 0 || current < value) throw new TransferValidationError('转出金额超过锁定后的账户可用余额');
  return Math.round((current - value) * 100) / 100;
}

class TransferValidationError extends Error {}

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'finance.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const { page, pageSize, skip, take } = parsePagination(sp);

  const where = {
    flowType: FundFlowType.TRANSFER,
    direction: FundDirection.OUT,
    status: OrderStatus.COMPLETED,
    transferGroupNo: { not: null },
  };

  const [outFlows, total] = await Promise.all([
    prisma.fundFlow.findMany({
      where,
      include: { account: { select: { id: true, name: true } } },
      orderBy: [{ bizDate: 'desc' }, { createdAt: 'desc' }],
      skip,
      take,
    }),
    prisma.fundFlow.count({ where }),
  ]);

  const groupNos = outFlows.map((f) => f.transferGroupNo).filter(Boolean) as string[];
  const pairFlows = groupNos.length
    ? await prisma.fundFlow.findMany({
        where: { transferGroupNo: { in: groupNos } },
        include: { account: { select: { id: true, name: true } } },
      })
    : [];
  const pairs = new Map<string, typeof pairFlows>();
  for (const flow of pairFlows) {
    if (!flow.transferGroupNo) continue;
    pairs.set(flow.transferGroupNo, [...(pairs.get(flow.transferGroupNo) || []), flow]);
  }

  const items = outFlows.flatMap((outF) => {
    const group = outF.transferGroupNo ? pairs.get(outF.transferGroupNo) || [] : [];
    const outs = group.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === FundDirection.OUT && f.status === OrderStatus.COMPLETED);
    const ins = group.filter((f) => f.flowType === FundFlowType.TRANSFER && f.direction === FundDirection.IN && f.status === OrderStatus.COMPLETED);
    if (group.length !== 2 || outs.length !== 1 || ins.length !== 1 || outs[0].accountId === ins[0].accountId || Number(outs[0].amount) !== Number(ins[0].amount)) return [];
    const inF = ins[0];
    return {
      id: outF.id,
      transferNo: outF.transferGroupNo || outF.flowNo,
      bizDate: outF.bizDate,
      fromAccount: outF.account,
      toAccount: inF?.account || null,
      amount: outF.amount,
      operatorName: outF.operatorName,
      remark: outF.remark,
    };
  });

  return NextResponse.json(
    serializeForRole(
      { items, total: items.length < outFlows.length ? Math.max(0, total - (outFlows.length - items.length)) : total, page, pageSize, totalPages: Math.max(1, Math.ceil(Math.max(0, total - (outFlows.length - items.length)) / pageSize)) },
      auth.user.role,
      auth.user.permissions
    )
  );
}

const transferSchema = z.object({
  fromAccountId: z.string().min(1, '请选择转出账户'),
  toAccountId: z.string().min(1, '请选择转入账户'),
  amount: z.number().finite().positive('转账金额必须大于 0').max(9_999_999_999.99, '转账金额超出可处理范围'),
  bizDate: optionalBusinessDateSchema,
  remark: z.string().max(300).optional().nullable(),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'finance.record');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = transferSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '转账参数错误' }, { status: 400 });
  }
  const d = parsed.data;
  if (d.fromAccountId === d.toAccountId) {
    return NextResponse.json({ error: '转出账户与转入账户不能相同' }, { status: 400 });
  }

  const amount = round2(d.amount);
  if (!Number.isFinite(amount) || amount <= 0) return NextResponse.json({ error: '转账金额必须是有效的正数' }, { status: 400 });
  const ip = getClientIp(req);

  try {
    const result = await prisma.$transaction(async (tx) => {
    const ids = [d.fromAccountId, d.toAccountId].sort();
    const locked = new Map<string, { id: string; name: string; balance: number; is_active: boolean }>();
    for (const accountId of ids) {
      const rows = await tx.$queryRaw<Array<{ id: string; name: string; balance: number; is_active: boolean }>>`SELECT id, name, balance::float8 AS balance, is_active FROM fund_accounts WHERE id = ${accountId} FOR UPDATE`;
      if (!rows[0]?.is_active) throw new TransferValidationError('转账账户不存在或已停用');
      locked.set(accountId, rows[0]);
    }
    const fromLocked = locked.get(d.fromAccountId)!;
    const toLocked = locked.get(d.toAccountId)!;
    assertTransferBalance(fromLocked.balance, amount);
    if (round2(toLocked.balance + amount) > 9_999_999_999.99) {
      throw new TransferValidationError('转入账户余额超出可处理范围');
    }
    const bizDate = parseBusinessDate(d.bizDate);
    const transferNo = await generateDocNo(tx, 'ZZD', bizDate);

    const fromAcc = await tx.fundAccount.update({
      where: { id: d.fromAccountId },
      data: { balance: { decrement: amount } },
    });
    const toAcc = await tx.fundAccount.update({
      where: { id: d.toAccountId },
      data: { balance: { increment: amount } },
    });

    const outFlow = await tx.fundFlow.create({
      data: {
        flowNo: `${transferNo}-OUT`,
        flowType: FundFlowType.TRANSFER,
        status: OrderStatus.COMPLETED,
        direction: FundDirection.OUT,
        accountId: fromAcc.id,
        amount,
        bizDate,
        transferGroupNo: transferNo,
        operatorId: auth.user.userId,
        operatorName: auth.user.name,
        remark: d.remark || `转账至 ${toAcc.name}`,
      },
    });

    await tx.fundFlow.create({
      data: {
        flowNo: `${transferNo}-IN`,
        flowType: FundFlowType.TRANSFER,
        status: OrderStatus.COMPLETED,
        direction: FundDirection.IN,
        accountId: toAcc.id,
        amount,
        bizDate,
        transferGroupNo: transferNo,
        operatorId: auth.user.userId,
        operatorName: auth.user.name,
        remark: d.remark || `从 ${fromAcc.name} 转入`,
      },
    });

    await writeAuditLog(
      {
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'ACCOUNT_TRANSFER',
        entityType: 'FundFlow',
        entityId: outFlow.id,
        ipAddress: ip,
        summary: `账户转账 ${transferNo}：${fromAcc.name} -> ${toAcc.name} ¥${amount}`,
      },
      tx
    );

    return { transferNo, fromAccount: fromAcc.name, toAccount: toAcc.name, amount };
    });

    return NextResponse.json(serializeForRole(result, auth.user.role, auth.user.permissions), { status: 201 });
  } catch (err) {
    if (err instanceof TransferValidationError) return NextResponse.json({ error: err.message }, { status: 400 });
    throw err;
  }
}
