import { FundFlowType, OrderStatus, OrderType, type PrismaClient } from '@/generated/prisma/client';
import { formatBusinessDate } from '@/lib/business-date';
import { round2 } from '@/lib/money';

/**
 * 客户对账单（欠款）口径 —— v2.1.89
 *
 * 修的是什么：`GET /api/customers/[id]/statement` 过去只取
 *   `flowType in (CUSTOMER_RECEIPT, SALE_RECEIPT) && direction = IN && amount > 0`
 * 的流水，于是三种真实收款在对账单上**整行消失**：
 *
 *   1. 全额抹零（`amount = 0, discount_amount = 50`）：钱没进账户，但客户欠款确实少了 50；
 *   2. 纯预收抵扣（`amount = 0, prepay_deduct = 100`）：同上，欠款少了 100；
 *   3. 销售退货的现金退款（`flowType = SALE_REFUND, direction = OUT`）：被 `direction = IN` 直接排除，
 *      退货单的应收冲减在账上出现、退出去的钱却没出现。
 *
 * 结果是对账单的「本期收款」比 `finance/reconciliation` 少算（抹零/预收/退款），
 * 也永远对不上 `customers.debt_balance`——客户拿对账单来问，账上就是差一截。
 *
 * 现在与 `src/app/api/finance/reconciliation/route.ts`、`rollbackFlowEffects` 同一套结算口径：
 *
 *   已结算金额 = `amount + discount_amount + prepay_deduct`（收款单、随单收款、随单退款一致）；
 *   收款（`CUSTOMER_RECEIPT` / `SALE_RECEIPT`）→ 欠款 −已结算；
 *   退货现金退款（`SALE_REFUND`）→ 欠款 +已结算，并在明细里单独一行标注「退货现金退款」；
 *   本期净变动 = 本期销售 − 本期退货 − 本期收款 + 本期现金退款（+ 本期期初欠款单）；
 *   期末 = 客户当前欠款 − 期末之后发生的一切变动，因此任意区间都恒等于 `customers.debt_balance`
 *   在区间末的值，期初 = 期末 − 本期，明细的逐行结余从期初一路滚到期末，一分不差。
 *
 * 明细里每种单据一行，金额字段分开写清楚（应收 / 实收现金 / 抹零 / 预收抵扣 / 现金退款 / 欠款增减 / 结余），
 * 不再把抹零和预收揉进「实收」里，客户能自己对上每一笔。
 */

/** 对账单会读的三类客户流水：收款、随单收款、随单退货退款 */
export const CUSTOMER_STATEMENT_FLOW_TYPES: FundFlowType[] = [
  FundFlowType.CUSTOMER_RECEIPT,
  FundFlowType.SALE_RECEIPT,
  FundFlowType.SALE_REFUND,
];

const NOT_VOIDED = { not: OrderStatus.VOIDED };

/** 已结算金额：金额 + 折让（抹零） + 预收抵扣。与 `supplier-reconciliation.settledPaymentAmount` 同口径。 */
export function statementSettledAmount(flow: { amount: unknown; discountAmount?: unknown; prepayDeduct?: unknown }): number {
  return round2(Number(flow.amount) + Number(flow.discountAmount || 0) + Number(flow.prepayDeduct || 0));
}

/**
 * 业务日期（Asia/Shanghai/Taipei = UTC+8，无夏令时）。
 * 单据的 `biz_date` / `order_date` 落库是 UTC 时间戳，直接 `toISOString().slice(0, 10)` 会把
 * 凌晨 0–8 点的单据记成前一天，对账单上的日期就会和单据本身差一天。
 * v2.1.90：实现抽到 `@/lib/business-date` 的 `formatBusinessDate`，全库业务日期与导出文件名共用；
 * 这里保留原名字给既有调用与测试。
 */
export function statementBusinessDate(date: Date): string {
  return formatBusinessDate(date);
}

export type CustomerStatementEntryKind = 'SALE' | 'RETURN' | 'RECEIPT' | 'CASH_REFUND' | 'OPENING';

export interface CustomerStatementEntry {
  id: string;
  seq: number;
  bizDate: string;
  docNo: string;
  /** 销售单 / 销售退货单 / 收款单 / 退货现金退款 / 期初欠款单 */
  docType: string;
  kind: CustomerStatementEntryKind;
  /** 销售 +应收、退货 −应收，其余行 0（与 `debtDelta` 的销售部分一致，只是符号不同） */
  receivableAmount: number;
  /** 收款单的实收现金 / 退货现金退款退回的钱 */
  receivedAmount: number;
  /** 抹零（折让） */
  discountAmount: number;
  /** 预收抵扣 */
  prepayDeduct: number;
  /** 本行对客户欠款的净影响：+ 增加欠款，− 减少欠款 */
  debtDelta: number;
  /** 含本行的结余 */
  cumulativeDebt: number;
  remark: string;
}

export interface CustomerStatementSummary {
  /** 本期销售（正数） */
  periodSales: number;
  /** 本期退货（正数） */
  periodReturns: number;
  /** 本期收款合计 = 实收现金 + 抹零 + 预收抵扣 */
  periodReceived: number;
  /** 本期收款里的实收现金部分 */
  periodReceivedCash: number;
  /** 本期抹零 */
  periodDiscount: number;
  /** 本期预收抵扣 */
  periodPrepayDeduct: number;
  /** 本期退货现金退款（正数，作为单独一项加回欠款） */
  periodCashRefund: number;
  /** 本期内的期初欠款单（通常为 0：期初欠款单一般落在对账区间之前） */
  periodOpeningDoc: number;
  /** 期初欠款（对账区间起点） */
  openingDebt: number;
  /** 本期净变动（带符号） */
  periodDebt: number;
  /** 期末欠款（对账区间终点） */
  closingDebt: number;
  /** 客户当前累计欠款（可能与期末不同：期末之后还有单据） */
  currentDebtBalance: number;
}

export interface CustomerStatementTotals {
  receivableAmount: number;
  receivedAmount: number;
  discountAmount: number;
  prepayDeduct: number;
  cashRefund: number;
  debtDelta: number;
}

export interface CustomerStatement {
  summary: CustomerStatementSummary;
  entries: CustomerStatementEntry[];
  totals: CustomerStatementTotals;
}

export interface StatementOrderRow {
  id: string;
  orderNo: string;
  orderType: string;
  orderDate: Date;
  createdAt: Date;
  receivableAmount: unknown;
  remark?: string | null;
}

export interface StatementFlowRow {
  id: string;
  flowNo: string;
  flowType: string;
  amount: unknown;
  discountAmount?: unknown;
  prepayDeduct?: unknown;
  bizDate: Date;
  createdAt: Date;
  remark?: string | null;
  account?: { name: string } | null;
}

export interface StatementOpeningRow {
  id: string;
  docNo: string;
  amount: unknown;
  bizDate: Date;
  createdAt: Date;
  remark?: string | null;
}

export interface BuildCustomerStatementInput {
  startDt: Date;
  endDt: Date;
  /** `customers.debt_balance` 现值 */
  currentDebtBalance: unknown;
  /** 区间内的已完成销售单 / 退货单 */
  orders: ReadonlyArray<StatementOrderRow>;
  /** 区间内的收款 / 随单收款 / 随单退款流水（未作废） */
  flows: ReadonlyArray<StatementFlowRow>;
  /** 区间内的期初欠款单（只有日期落在区间内才进明细） */
  opening?: StatementOpeningRow | null;
  /** 区间之后（endDt 之后）的单据与流水，用来从当前欠款反推期末 */
  afterOrders: ReadonlyArray<{ orderType: string; receivableAmount: unknown }>;
  afterFlows: ReadonlyArray<{ flowType: string; amount: unknown; discountAmount?: unknown; prepayDeduct?: unknown }>;
}

/**
 * 纯计算：把已查出的单据/流水排成一张流水账，并算出期初/本期/期末。
 * 路由只负责查数据，这里不碰数据库，单测可以逐项钉住数字。
 */
export function buildCustomerStatement(input: BuildCustomerStatementInput): CustomerStatement {
  const { startDt, endDt } = input;
  const currentDebtBalance = round2(Number(input.currentDebtBalance));

  // ---------------------------------------------------------------- 期末：当前欠款 − 期末之后的一切变动
  let afterDelta = 0;
  if (input.opening && input.opening.bizDate > endDt) afterDelta = round2(afterDelta + round2(Number(input.opening.amount)));
  for (const order of input.afterOrders) {
    if (order.orderType === OrderType.QUOTE) continue;
    const amount = round2(Number(order.receivableAmount));
    afterDelta = round2(afterDelta + (order.orderType === OrderType.RETURN ? -amount : amount));
  }
  for (const flow of input.afterFlows) {
    const settled = statementSettledAmount(flow);
    if (settled <= 0) continue;
    afterDelta = round2(afterDelta + (flow.flowType === FundFlowType.SALE_REFUND ? settled : -settled));
  }
  const closingDebt = round2(currentDebtBalance - afterDelta);

  // ---------------------------------------------------------------- 明细行
  type PendingEntry = Omit<CustomerStatementEntry, 'seq' | 'cumulativeDebt'> & { sortKey: string };
  const pending: PendingEntry[] = [];

  let periodSales = 0;
  let periodReturns = 0;
  let periodReceivedCash = 0;
  let periodDiscount = 0;
  let periodPrepayDeduct = 0;
  let periodCashRefund = 0;
  let periodOpeningDoc = 0;

  for (const order of input.orders) {
    if (order.orderType === OrderType.QUOTE) continue;
    const isReturn = order.orderType === OrderType.RETURN;
    const amount = round2(Number(order.receivableAmount));
    const signed = isReturn ? -amount : amount;
    if (isReturn) periodReturns = round2(periodReturns + amount);
    else periodSales = round2(periodSales + amount);
    pending.push({
      id: order.id,
      sortKey: `${order.orderDate.toISOString()}_${order.createdAt.toISOString()}`,
      bizDate: statementBusinessDate(order.orderDate),
      docNo: order.orderNo,
      docType: isReturn ? '销售退货单' : '销售单',
      kind: isReturn ? 'RETURN' : 'SALE',
      receivableAmount: signed,
      receivedAmount: 0,
      discountAmount: 0,
      prepayDeduct: 0,
      debtDelta: signed,
      remark: order.remark || '',
    });
  }

  for (const flow of input.flows) {
    const settled = statementSettledAmount(flow);
    // 金额 + 抹零 + 预收抵扣 三者都为 0 的流水没有任何账务影响；只要有一项为正就要留在对账单上
    if (settled <= 0) continue;
    const isRefund = flow.flowType === FundFlowType.SALE_REFUND;
    const cash = round2(Number(flow.amount));
    const discount = round2(Number(flow.discountAmount || 0));
    const prepay = round2(Number(flow.prepayDeduct || 0));
    if (isRefund) {
      periodCashRefund = round2(periodCashRefund + settled);
    } else {
      periodReceivedCash = round2(periodReceivedCash + cash);
      periodDiscount = round2(periodDiscount + discount);
      periodPrepayDeduct = round2(periodPrepayDeduct + prepay);
    }
    pending.push({
      id: flow.id,
      sortKey: `${flow.bizDate.toISOString()}_${flow.createdAt.toISOString()}`,
      bizDate: statementBusinessDate(flow.bizDate),
      docNo: flow.flowNo,
      docType: isRefund ? '退货现金退款' : '收款单',
      kind: isRefund ? 'CASH_REFUND' : 'RECEIPT',
      receivableAmount: 0,
      receivedAmount: cash,
      discountAmount: discount,
      prepayDeduct: prepay,
      debtDelta: isRefund ? settled : -settled,
      remark: flow.remark || (flow.account ? `结算账户：${flow.account.name}` : ''),
    });
  }

  if (input.opening && input.opening.bizDate >= startDt && input.opening.bizDate <= endDt) {
    const amount = round2(Number(input.opening.amount));
    periodOpeningDoc = round2(periodOpeningDoc + amount);
    pending.push({
      id: input.opening.id,
      sortKey: `${input.opening.bizDate.toISOString()}_${input.opening.createdAt.toISOString()}`,
      bizDate: statementBusinessDate(input.opening.bizDate),
      docNo: input.opening.docNo,
      docType: '期初欠款单',
      kind: 'OPENING',
      receivableAmount: amount,
      receivedAmount: 0,
      discountAmount: 0,
      prepayDeduct: 0,
      debtDelta: amount,
      remark: input.opening.remark || '',
    });
  }

  pending.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  const periodDebt = round2(pending.reduce((sum, entry) => sum + entry.debtDelta, 0));
  const openingDebt = round2(closingDebt - periodDebt);

  let running = openingDebt;
  const entries: CustomerStatementEntry[] = pending.map((entry, index) => {
    running = round2(running + entry.debtDelta);
    return {
      id: entry.id,
      bizDate: entry.bizDate,
      docNo: entry.docNo,
      docType: entry.docType,
      kind: entry.kind,
      receivableAmount: entry.receivableAmount,
      receivedAmount: entry.receivedAmount,
      discountAmount: entry.discountAmount,
      prepayDeduct: entry.prepayDeduct,
      debtDelta: entry.debtDelta,
      remark: entry.remark,
      seq: index + 1,
      cumulativeDebt: running,
    };
  });

  const totals = entries.reduce<CustomerStatementTotals>(
    (acc, entry) => ({
      receivableAmount: round2(acc.receivableAmount + entry.receivableAmount),
      receivedAmount: round2(acc.receivedAmount + (entry.kind === 'CASH_REFUND' ? 0 : entry.receivedAmount)),
      discountAmount: round2(acc.discountAmount + (entry.kind === 'CASH_REFUND' ? 0 : entry.discountAmount)),
      prepayDeduct: round2(acc.prepayDeduct + (entry.kind === 'CASH_REFUND' ? 0 : entry.prepayDeduct)),
      cashRefund: round2(acc.cashRefund + (entry.kind === 'CASH_REFUND' ? entry.receivedAmount : 0)),
      debtDelta: round2(acc.debtDelta + entry.debtDelta),
    }),
    { receivableAmount: 0, receivedAmount: 0, discountAmount: 0, prepayDeduct: 0, cashRefund: 0, debtDelta: 0 },
  );

  const periodReceived = round2(periodReceivedCash + periodDiscount + periodPrepayDeduct);

  return {
    summary: {
      periodSales,
      periodReturns,
      periodReceived,
      periodReceivedCash,
      periodDiscount,
      periodPrepayDeduct,
      periodCashRefund,
      periodOpeningDoc,
      openingDebt,
      periodDebt,
      closingDebt,
      currentDebtBalance,
    },
    entries,
    totals,
  };
}

/** 只用到这几张表的读操作，路由传 `prisma`，真库测试传同一个客户端 */
export type CustomerStatementDb = Pick<
  PrismaClient,
  'salesOrder' | 'fundFlow' | 'customerOpeningDebt' | 'customer'
>;

export interface LoadCustomerStatementOptions {
  customerId: string;
  startDt: Date;
  endDt: Date;
  /** `customers.debt_balance` 现值；不传则自己读一次（持锁场景由调用方传入） */
  currentDebtBalance?: unknown;
}

/** 对账单需要的原始行（明细随单返回给前端，兼容旧 `orders` 字段） */
export interface LoadedCustomerStatement {
  statement: CustomerStatement;
  orders: StatementOrderRow[];
  flows: StatementFlowRow[];
  opening: StatementOpeningRow | null;
}

/**
 * 查库 + 计算。`GET /api/customers/[id]/statement` 走这条；真库集成测试也直接跑这份生产代码。
 */
export async function loadCustomerStatement(
  db: CustomerStatementDb,
  options: LoadCustomerStatementOptions,
): Promise<LoadedCustomerStatement | null> {
  const { customerId, startDt, endDt } = options;
  const customer = options.currentDebtBalance === undefined
    ? await db.customer.findUnique({ where: { id: customerId }, select: { debtBalance: true } })
    : null;
  if (options.currentDebtBalance === undefined && !customer) return null;

  const [orders, flows, opening, afterOrders, afterFlows] = await Promise.all([
    db.salesOrder.findMany({
      where: {
        customerId,
        status: OrderStatus.COMPLETED,
        ledgerApplied: true,
        orderType: { in: [OrderType.SALE, OrderType.RETURN] },
        orderDate: { gte: startDt, lte: endDt },
      },
      include: { items: { orderBy: { lineNo: 'asc' } } },
      orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
    }),
    db.fundFlow.findMany({
      where: {
        customerId,
        status: NOT_VOIDED,
        flowType: { in: CUSTOMER_STATEMENT_FLOW_TYPES },
        bizDate: { gte: startDt, lte: endDt },
      },
      select: {
        id: true,
        flowNo: true,
        flowType: true,
        amount: true,
        discountAmount: true,
        prepayDeduct: true,
        bizDate: true,
        createdAt: true,
        remark: true,
        account: { select: { name: true } },
      },
      orderBy: [{ bizDate: 'asc' }, { createdAt: 'asc' }],
    }),
    db.customerOpeningDebt.findUnique({ where: { customerId } }),
    db.salesOrder.findMany({
      where: {
        customerId,
        status: OrderStatus.COMPLETED,
        ledgerApplied: true,
        orderType: { in: [OrderType.SALE, OrderType.RETURN] },
        orderDate: { gt: endDt },
      },
      select: { orderType: true, receivableAmount: true },
    }),
    db.fundFlow.findMany({
      where: {
        customerId,
        status: NOT_VOIDED,
        flowType: { in: CUSTOMER_STATEMENT_FLOW_TYPES },
        bizDate: { gt: endDt },
      },
      select: { flowType: true, amount: true, discountAmount: true, prepayDeduct: true },
    }),
  ]);

  const statement = buildCustomerStatement({
    startDt,
    endDt,
    currentDebtBalance: options.currentDebtBalance === undefined ? customer!.debtBalance : options.currentDebtBalance,
    orders,
    flows,
    opening,
    afterOrders,
    afterFlows,
  });

  return { statement, orders, flows, opening };
}
