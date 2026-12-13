import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AccountType } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { round2 } from '@/lib/money';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { hasNameConflict } from '@/lib/name-identity';
import { readJsonBody } from '@/lib/request-json';
import { isDecimalValue } from '@/lib/decimal-validation';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'finance.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const accounts = await prisma.fundAccount.findMany({
    where: { isActive: true },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  const totalBalance = round2(accounts.reduce((s, a) => s + Number(a.balance), 0));

  return NextResponse.json(serializeForRole({ items: accounts, totalBalance }, auth.user.role, auth.user.permissions));
}

const createAccountSchema = z.object({
  name: z.string().trim().min(1, '账户名称不能为空').max(40),
  type: z.enum(['CASH', 'WECHAT', 'ALIPAY', 'BANK']).default('BANK'),
  balance: z.number().refine((value) => isDecimalValue(value, 12, 2), '余额超出 Decimal(12,2) 范围或精度').default(0),
  isDefault: z.boolean().optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'finance.account.manage');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createAccountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '账户参数错误' }, { status: 400 });
  }
  const d = parsed.data;
  const ip = getClientIp(req);
  let account: Awaited<ReturnType<typeof prisma.fundAccount.create>>;
  try {
    account = await prisma.$transaction(async (tx) => {
      const lockName = 'jh-erp:fund-account-name-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
      const names = await tx.fundAccount.findMany({ select: { name: true } });
      if (hasNameConflict(d.name, names.map((item) => item.name))) throw new Error('FUND_ACCOUNT_NAME_DUPLICATE');
      if (d.isDefault) await tx.fundAccount.updateMany({ data: { isDefault: false } });
      const created = await tx.fundAccount.create({
        data: {
          name: d.name,
          type: d.type as AccountType,
          balance: round2(d.balance),
          isDefault: Boolean(d.isDefault),
        },
      });
      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'ACCOUNT_CREATE',
          entityType: 'FundAccount',
          entityId: created.id,
          ipAddress: ip,
          summary: `新增资金账户 ${created.name}（期初余额 ¥${round2(d.balance)}）`,
        },
        tx
      );
      return created;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'FUND_ACCOUNT_NAME_DUPLICATE') {
      return NextResponse.json({ error: `资金账户「${d.name}」已存在，不能重复创建` }, { status: 409 });
    }
    throw err;
  }

  return NextResponse.json(serializeForRole({ account }, auth.user.role, auth.user.permissions), { status: 201 });
}

const updateAccountSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(40).optional(),
  type: z.enum(['CASH', 'WECHAT', 'ALIPAY', 'BANK']).optional(),
  isDefault: z.boolean().optional(),
});

export async function PUT(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError2 = requirePermission(auth.user, 'finance.account.manage');
  if (permissionError2) return permissionError2;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateAccountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '账户参数错误' }, { status: 400 });
  }
  const d = parsed.data;
  const ip = getClientIp(req);

  let account: Awaited<ReturnType<typeof prisma.fundAccount.update>>;
  try {
    account = await prisma.$transaction(async (tx) => {
      if (d.name) {
        const lockName = 'jh-erp:fund-account-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const names = await tx.fundAccount.findMany({ where: { id: { not: d.id } }, select: { name: true } });
        if (hasNameConflict(d.name, names.map((item) => item.name))) throw new Error('FUND_ACCOUNT_NAME_DUPLICATE');
      }
      if (d.isDefault) await tx.fundAccount.updateMany({ data: { isDefault: false } });
      const updated = await tx.fundAccount.update({
        where: { id: d.id },
        data: {
          ...(d.name ? { name: d.name } : {}),
          ...(d.type ? { type: d.type as AccountType } : {}),
          ...(d.isDefault !== undefined ? { isDefault: d.isDefault } : {}),
        },
      });
      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: 'ACCOUNT_UPDATE',
          entityType: 'FundAccount',
          entityId: updated.id,
          ipAddress: ip,
          summary: `更新资金账户 ${updated.name}`,
        },
        tx
      );
      return updated;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'FUND_ACCOUNT_NAME_DUPLICATE') {
      return NextResponse.json({ error: '该资金账户名称已被使用，不能重复保存' }, { status: 409 });
    }
    throw err;
  }

  return NextResponse.json(serializeForRole({ account }, auth.user.role, auth.user.permissions));
}
