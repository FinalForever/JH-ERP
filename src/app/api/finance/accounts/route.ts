import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AccountType } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { round2 } from '@/lib/money';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requireAnyPermission, requirePermission } from '@/lib/permissions';
import { hasNameConflict } from '@/lib/name-identity';
import { readJsonBody } from '@/lib/request-json';
import { isDecimalValue } from '@/lib/decimal-validation';
import { lockFundAccounts } from '@/lib/row-locks';

/**
 * v2.1.91：结算账户下拉框的读权限。
 * 旧代码只认 `finance.view`，内置的销售员/仓管没有这个权限，Web 与移动端开单页都拉不到账户，
 * 有实收的单据直接卡在「请选择结算账户」。现在任何会用到账户的单据权限都能读列表，
 * 但**没有 `finance.view` 时不返回余额**（只给 id/name/type/isDefault）。
 */
const ACCOUNT_USAGE_PERMISSIONS = [
  'finance.collect', 'finance.pay', 'finance.record',
  'sales.create', 'sales.edit', 'purchases.create', 'purchases.edit', 'purchases.return.create',
];

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const canViewFinance = hasPermission(auth.user, 'finance.view');
  if (!canViewFinance) {
    const permissionError = requireAnyPermission(auth.user, ACCOUNT_USAGE_PERMISSIONS);
    if (permissionError) return permissionError;
  }
  enterTenantSchema(auth.user.tenantSchema);

  if (!canViewFinance) {
    const options = await prisma.fundAccount.findMany({
      where: { isActive: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: { id: true, name: true, type: true, isDefault: true },
    });
    return NextResponse.json({ items: options });
  }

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
      // v2.1.90：切换默认账户前按 id 升序锁齐全部资金账户，再取消旧默认。
      // 旧写法直接整表 `updateMany`，与开单/收付款按 id 升序锁 `fund_accounts` 的链路方向相反，并发时会互相等待成死锁。
      if (d.isDefault) {
        const accountIds = (await tx.fundAccount.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map((row) => row.id);
        await lockFundAccounts(tx, accountIds);
        await tx.fundAccount.updateMany({ data: { isDefault: false } });
      }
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
      // 行锁提前到读 target 之前：旧写法先无锁读 isActive/isDefault 再校验、仅设默认时才加锁，
      // 并发下校验看到的是过期快照（目标刚被停用/刚成为默认，校验仍按旧值放行）。
      // 改名 advisory lock 仍在最前（与 POST 同序：咨询锁 → 行锁），不引入反向等待；
      // 涉及默认账户（isDefault 有传）按 id 升序锁全表，否则只锁目标行，持锁后再读再校验。
      if (d.isDefault !== undefined) {
        const accountIds = (await tx.fundAccount.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map((row) => row.id);
        await lockFundAccounts(tx, accountIds);
      } else {
        await lockFundAccounts(tx, [d.id]);
      }
      // 确认目标账户存在（旧代码直接 update，账户不存在时抛 Prisma P2025 → 500，前端只看到「服务器错误」）
      const target = await tx.fundAccount.findUnique({ where: { id: d.id }, select: { id: true, isActive: true, isDefault: true } });
      if (!target) throw new Error('FUND_ACCOUNT_NOT_FOUND');
      /**
       * v2.1.91：默认账户的两条边界。
       *   · 停用账户不能设为默认（收付款默认账户会指向一个不能用的账户）；
       *   · 不能直接把唯一/当前的默认账户取消成「非默认」——那样全店没有任何默认账户。
       *     切换默认账户请把另一个启用账户设为默认（本路由与 POST 都会在锁内取消旧默认）。
       */
      if (d.isDefault === true && target.isActive === false) throw new Error('FUND_ACCOUNT_DEFAULT_INACTIVE');
      if (d.isDefault === false && target.isDefault) throw new Error('FUND_ACCOUNT_DEFAULT_KEEP');
      // 切换默认账户：全表行锁已在读 target 前按 id 升序取齐，这里直接取消旧默认，不再重复加锁
      if (d.isDefault) {
        await tx.fundAccount.updateMany({ data: { isDefault: false } });
      }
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
    if (err instanceof Error && err.message === 'FUND_ACCOUNT_NOT_FOUND') {
      return NextResponse.json({ error: '资金账户不存在' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'FUND_ACCOUNT_DEFAULT_INACTIVE') {
      return NextResponse.json({ error: '已停用的资金账户不能设为默认账户，请先启用' }, { status: 400 });
    }
    if (err instanceof Error && err.message === 'FUND_ACCOUNT_DEFAULT_KEEP') {
      return NextResponse.json({ error: '不能直接取消默认账户；请把其他启用中的账户设为默认来切换' }, { status: 400 });
    }
    throw err;
  }

  return NextResponse.json(serializeForRole({ account }, auth.user.role, auth.user.permissions));
}
