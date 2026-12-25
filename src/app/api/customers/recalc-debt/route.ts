import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { requirePermission } from '@/lib/permissions';
import { writeAuditLog } from '@/lib/audit';
import { round2 } from '@/lib/money';
import { MAX_DECIMAL_12_2, exceedsDecimalLimit } from '@/lib/order-amount-limits';

/**
 * POST /api/customers/recalc-debt
 * 按期初欠款单 + 有效销售单/退货单 − 未核销收款重新精确校准所有客户的累计欠款（清除没有单据支撑的欠款）
 */
export async function POST(req: NextRequest) {
  // v2.1.91：校准欠款是「权限项」而不是管理员特权——`customers.recalcDebt` 与权限面板同名同义。
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'customers.recalcDebt');
  if (permissionError) return permissionError;
  // dryRun 预览会返回每家客户改动前/后的欠款金额、正式执行返回欠款总额，
  // 与对账/欠款导出同口径：还必须有 sensitive.customerDebt，校准权限本身不含查看欠款。
  const sensitivePermissionError = requirePermission(auth.user, 'sensitive.customerDebt');
  if (sensitivePermissionError) return sensitivePermissionError;
  enterTenantSchema(auth.user.tenantSchema);
  // v1.37：?dryRun=1 只预览会被改动的客户（含改动前后金额），不写库
  const dryRun = req.nextUrl.searchParams.get('dryRun') === '1';

  const result = await prisma.$transaction(async (tx) => {
    // v2.1.84：预览分支是纯只读查询，绝不能带 `FOR UPDATE`——它会把整张 customers 表行锁按住，
    // 期间所有开单、收款、客户改档都排在后面等锁（一次全表重算越长，线上越像「卡死」）。
    // v2.2.22：正式执行分支拆为两条先后语句——先按 `id` 升序锁齐全部 customers 行，
    // 再用新语句在 READ COMMITTED 下获取全新快照重算关联单据与流水，避免 PostgreSQL EPQ 只刷新
    // customers 行却复用旧快照读取 sales_orders / fund_flows 导致静默回滚并发开单/收款欠款。
    if (!dryRun) {
      await tx.$queryRaw`SELECT id FROM customers ORDER BY id FOR UPDATE`;
    }
    // v1.37：先算出每个客户的「单据口径」欠款 = 期初欠款单 + 有效销售/退货未收 − 未核销到单据的客户收款
    const computed = await tx.$queryRaw<Array<{ id: string; current_debt: number; target_debt: number }>>(Prisma.sql`
      SELECT c.id, c.debt_balance::float8 AS current_debt, (
        COALESCE((SELECT o.amount FROM customer_opening_debts o WHERE o.customer_id = c.id), 0)
        + COALESCE((
          SELECT ROUND(SUM(
            CASE
              WHEN s.order_type = 'SALE' THEN s.unpaid_amount
              WHEN s.order_type = 'RETURN' THEN -s.unpaid_amount
              ELSE 0
            END
          )::numeric, 2)
          FROM sales_orders s
          WHERE s.customer_id = c.id
            AND s.status = 'COMPLETED'
            AND s.ledger_applied = true
            AND s.order_type IN ('SALE', 'RETURN')
        ), 0)
        - COALESCE((
          SELECT ROUND(SUM(GREATEST(0, f.amount + COALESCE(f.discount_amount, 0) + COALESCE(f.prepay_deduct, 0) - COALESCE((
            SELECT SUM(a.amount) FROM payment_allocations a WHERE a.fund_flow_id = f.id
          ), 0)))::numeric, 2)
          FROM fund_flows f
          WHERE f.customer_id = c.id
            AND f.flow_type = 'CUSTOMER_RECEIPT'
            AND f.status <> 'VOIDED'
        ), 0)
      )::float8 AS target_debt
      FROM customers c
      ORDER BY c.id
    `);
    const changes = computed
      .map((row) => ({ id: row.id, before: round2(Number(row.current_debt)), after: round2(Number(row.target_debt)) }))
      .filter((row) => Math.abs(row.before - row.after) > 0.004);

    if (dryRun) {
      return { dryRun: true as const, changes };
    }

    if (changes.some((row) => exceedsDecimalLimit(row.after, MAX_DECIMAL_12_2))) {
      return { overflow: true as const };
    }

    if (changes.length > 0) {
      await tx.$executeRaw`
        UPDATE customers c SET debt_balance = v.after
        FROM unnest(${changes.map((c) => c.id)}::text[], ${changes.map((c) => c.after)}::numeric[]) AS v(id, after)
        WHERE c.id = v.id
      `;
    }
    const updatedRows = changes.length;

    const totalAgg = await tx.customer.aggregate({
      where: { isActive: true, debtBalance: { gt: 0 } },
      _sum: { debtBalance: true },
      _count: { id: true },
    });

    await writeAuditLog(
      {
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'CUSTOMER_DEBT_RECALC',
        entityType: 'Customer',
        ipAddress: getClientIp(req),
        summary: `按数据库实际有效单据重算全部客户累计欠款（更新 ${updatedRows} 家，当前有效欠款总额 ¥${Number(totalAgg._sum.debtBalance ?? 0).toFixed(2)}）`,
      },
      tx
    );

    return {
      dryRun: false as const,
      changes,
      updatedCount: Number(updatedRows),
      totalDebt: Number(totalAgg._sum.debtBalance ?? 0),
      debtorCount: totalAgg._count.id,
    };
  });

  if ('overflow' in result && result.overflow) {
    return NextResponse.json({ error: '重算后的客户欠款超出系统金额上限' }, { status: 400 });
  }

  if (result.dryRun) {
    const names = await prisma.customer.findMany({ where: { id: { in: result.changes.slice(0, 200).map((c) => c.id) } }, select: { id: true, name: true } });
    const nameMap = new Map(names.map((n) => [n.id, n.name]));
    return NextResponse.json({
      dryRun: true,
      changedCount: result.changes.length,
      changes: result.changes.slice(0, 200).map((c) => ({ ...c, name: nameMap.get(c.id) || '', delta: round2(c.after - c.before) })),
    });
  }
  const { changes: _changes, ...rest } = result;
  void _changes;
  return NextResponse.json(rest);
}
