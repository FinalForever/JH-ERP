import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { round2, sumMoney } from '@/lib/money';
import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';
import { currentBusinessMonth } from '@/lib/business-date';
import { loadCustomerStatement } from '@/lib/customer-statement';

/**
 * 欠款余额类字段需 `sensitive.customerDebt`（与 `serializeForRole` 对 `currentDebtBalance`
 * 的处理同口径）：`customers.statement` 可以只给「看单据流水」的人，期初/期末/每行结余
 * 属于客户欠款余额，未授权时同样剔除，不能因为新增字段把旧边界放宽。
 */
const STATEMENT_DEBT_FIELD_PERMISSIONS = {
  openingDebt: 'sensitive.customerDebt',
  periodDebt: 'sensitive.customerDebt',
  closingDebt: 'sensitive.customerDebt',
  cumulativeDebt: 'sensitive.customerDebt',
  periodOpeningDoc: 'sensitive.customerDebt',
  debtDelta: 'sensitive.customerDebt',
} as const;

/**
 * 按日期区间生成客户欠款对账单
 *
 * v2.1.89：口径统一到 `src/lib/customer-statement.ts`（与 `finance/reconciliation` 同一套结算规则）。
 * 旧实现只取 `direction = IN && amount > 0` 的收款流水，全额抹零（`amount = 0, discount_amount > 0`）、
 * 纯预收抵扣（`amount = 0, prepay_deduct > 0`）与退货现金退款（`SALE_REFUND`，`direction = OUT`）
 * 三种流水在对账单上整行消失，本期收款与客户欠款余额永远差一截。
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'customers.statement');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const sp = req.nextUrl.searchParams;
  const startDateValue = (sp.get('startDate') || '').trim();
  const endDateValue = (sp.get('endDate') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['startDate', 'endDate'])) return NextResponse.json({ error: '日期无效' }, { status: 400 });
  if (startDateValue && endDateValue && startDateValue > endDateValue) return NextResponse.json({ error: '开始日期不能晚于结束日期' }, { status: 400 });
  // v2.1.91：默认区间 = 北京时间（UTC+8）当月的 1 日 00:00 ～ 该月最后一天 23:59:59（`currentBusinessMonth`）。
  // 旧写法用容器本地时区（UTC 容器里月初 00:00–07:59 会算成上个月），且默认截止取「此刻」，
  // 当天已开的单据会被截掉；口径与对账、报表统一。
  const defaultRange = currentBusinessMonth();
  const startDate = startDateValue ? new Date(`${startDateValue}T00:00:00+08:00`) : defaultRange.startDate;
  const endDate = endDateValue ? new Date(`${endDateValue}T23:59:59.999+08:00`) : defaultRange.endDate;

  const [customer, settings] = await Promise.all([
    prisma.customer.findUnique({ where: { id } }),
    prisma.systemSetting.findUnique({ where: { id: 1 } }),
  ]);
  if (!customer) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

  const loaded = await loadCustomerStatement(prisma, {
    customerId: customer.id,
    startDt: startDate,
    endDt: endDate,
    currentDebtBalance: customer.debtBalance,
  });
  if (!loaded) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

  const { statement, orders, flows } = loaded;
  const { summary, entries, totals } = statement;
  // v2.2.33：无 sensitive.customerDebt 权限时，除通过 STATEMENT_DEBT_FIELD_PERMISSIONS
  // 剔除 periodOpeningDoc / debtDelta 等余额字段外，同步过滤掉期初欠款单（kind === 'OPENING'）
  // 行并从 totals.receivableAmount 扣除其金额，避免期初欠款通过 entries[0].receivableAmount 泄露。
  const canSeeCustomerDebt = hasPermission(auth.user, 'sensitive.customerDebt');
  let filteredEntries = entries;
  let filteredTotals = totals;
  if (!canSeeCustomerDebt) {
    const openingReceivable = sumMoney(
      entries.filter((entry) => entry.kind === 'OPENING').map((entry) => entry.receivableAmount)
    );
    filteredEntries = entries.filter((entry) => entry.kind !== 'OPENING');
    filteredTotals = {
      ...totals,
      receivableAmount: round2(totals.receivableAmount - openingReceivable),
    };
  }

  return NextResponse.json(
    serializeForRole(
      {
        shop: {
          shopName: settings?.shopName || '嘉恒进销存',
          shopAddress: settings?.shopAddress || '',
          shopPhone: settings?.shopPhone || '',
          shopStampUrl: settings?.shopStampUrl || null,
        },
        customer,
        range: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
        // 字段保持向后兼容（periodSales / periodReturns / periodReceived / currentDebtBalance 仍在），
        // 新增期初、期末、抹零、预收抵扣与现金退款，前端可以按新口径排一张闭合的流水账。
        summary,
        entries: filteredEntries,
        totals: filteredTotals,
        orders,
        // 旧字段：收款流水列表（现在也包含退货现金退款，带 flowType 供调用方区分）
        receipts: flows,
      },
      auth.user.role,
      auth.user.permissions,
      { fieldPermissions: STATEMENT_DEBT_FIELD_PERMISSIONS }
    )
  );
}
