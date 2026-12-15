import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  buildCustomerStatement,
  CUSTOMER_STATEMENT_FLOW_TYPES,
  statementBusinessDate,
  statementSettledAmount,
  type BuildCustomerStatementInput,
  type StatementFlowRow,
  type StatementOrderRow,
} from '../src/lib/customer-statement';
import { settledPaymentAmount } from '../src/lib/supplier-reconciliation';
import {
  ledgerCustomerBlockReason,
  ledgerProductBlockReason,
  stocktakeProductBlockReason,
} from '../src/lib/master-data-write-guards';
import { resolveSalesOrderProductIds } from '../src/lib/sales-product-autocreate';
import { serializeForRole } from '../src/lib/security';

/**
 * v2.1.89 单测：
 *
 *  1. 客户对账单口径——全额抹零 / 纯预收抵扣 / 退货现金退款三种流水不再从明细里消失，
 *     「期初 + 本期销售 − 本期退货 − 本期收款 + 本期现金退款 = 期末」恒等闭合，
 *     并与 `customers.debt_balance` 一致（真库行为钉在 `tests/v2.1.89-...-integration.test.ts`）。
 *  2. `resolveSalesOrderProductIds` 撞库命中已软删除商品时直接报错，不再静默复用。
 *  3. `sales/import`（applyLedger）与 `inventory` 盘点的软删除闸门。
 *
 * 路由源码契约也在这里钉住（路由带登录态与二次验证，跑不到 HTTP 层）。
 */

const statementRoute = readFileSync('src/app/api/customers/[id]/statement/route.ts', 'utf8');
const statementLib = readFileSync('src/lib/customer-statement.ts', 'utf8');
const salesImportRoute = readFileSync('src/app/api/sales/import/route.ts', 'utf8');
const inventoryRoute = readFileSync('src/app/api/inventory/route.ts', 'utf8');
const customersView = readFileSync('src/components/modules/CustomersView.tsx', 'utf8');
const autoCreateHelper = readFileSync('src/lib/sales-product-autocreate.ts', 'utf8');

const D = (iso: string) => new Date(iso);

function order(overrides: Partial<StatementOrderRow> & { orderType: string; receivableAmount: number; orderDate: Date }): StatementOrderRow {
  return {
    id: overrides.id ?? `order-${overrides.orderType}-${overrides.orderDate.toISOString()}`,
    orderNo: overrides.orderNo ?? `XSD-${overrides.orderDate.toISOString().slice(0, 10)}`,
    createdAt: overrides.createdAt ?? overrides.orderDate,
    remark: overrides.remark ?? null,
    ...overrides,
  };
}

function flow(overrides: Partial<StatementFlowRow> & { amount: number; bizDate: Date; flowType?: string }): StatementFlowRow {
  return {
    id: overrides.id ?? `flow-${overrides.bizDate.toISOString()}-${overrides.amount}`,
    flowNo: overrides.flowNo ?? `SKD-${overrides.bizDate.toISOString().slice(0, 10)}`,
    flowType: overrides.flowType ?? 'CUSTOMER_RECEIPT',
    discountAmount: 0,
    prepayDeduct: 0,
    createdAt: overrides.createdAt ?? overrides.bizDate,
    remark: overrides.remark ?? null,
    account: overrides.account ?? { name: '现金' },
    ...overrides,
  };
}

const START = D('2026-12-01T00:00:00.000Z');
const END = D('2026-12-31T15:59:59.000Z');

function build(overrides: Partial<BuildCustomerStatementInput>): BuildCustomerStatementInput {
  return {
    startDt: START,
    endDt: END,
    currentDebtBalance: 0,
    orders: [],
    flows: [],
    opening: null,
    afterOrders: [],
    afterFlows: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------- 1. 结算口径与流水类型

test('对账单口径：抹零 + 预收抵扣 + 随单收款 + 退货现金退款三类流水都在取数范围内', () => {
  assert.deepEqual(
    [...CUSTOMER_STATEMENT_FLOW_TYPES].sort(),
    ['CUSTOMER_RECEIPT', 'SALE_RECEIPT', 'SALE_REFUND'],
    '收款、随单收款、随单退货退款三种流水缺一不可（旧代码只有前两种）',
  );
  assert.equal(statementSettledAmount({ amount: 0, discountAmount: 50, prepayDeduct: 0 }), 50, '全额抹零：已结算 50');
  assert.equal(statementSettledAmount({ amount: 0, discountAmount: 0, prepayDeduct: 100 }), 100, '纯预收抵扣：已结算 100');
  assert.equal(statementSettledAmount({ amount: 300 }), 300);
  // 与「付款/折让/预抵」的共享口径逐项对齐（两处实现必须给同一个数）
  for (const sample of [
    { amount: 0, discountAmount: 50, prepayDeduct: 0 },
    { amount: 0, discountAmount: 0, prepayDeduct: 100 },
    { amount: 120.5, discountAmount: 0.5, prepayDeduct: 9 },
    { amount: 300 },
  ]) {
    assert.equal(statementSettledAmount(sample), settledPaymentAmount(sample), '与 supplier-reconciliation 的已结算口径一致');
  }
});

test('对账单口径：业务日期按 UTC+8 取，凌晨单据不会被算成前一天', () => {
  assert.equal(statementBusinessDate(D('2026-12-15T04:00:00.000Z')), '2026-12-15', '12:00+08 是当天');
  assert.equal(statementBusinessDate(D('2026-12-15T15:30:00.000Z')), '2026-12-15', '23:30+08 仍是当天');
  assert.equal(statementBusinessDate(D('2026-12-15T17:30:00.000Z')), '2026-12-16', '次日 01:30+08 是次日（旧的 toISOString().slice(0,10) 会给 12-15）');
});

// ---------------------------------------------------------------- 2. 三个具体场景

test('全额抹零（amount=0, discountAmount=50）：收款行留在对账单上，本期收款含抹零', () => {
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 950,
    orders: [order({ orderType: 'SALE', receivableAmount: 1000, orderDate: D('2026-12-05T04:00:00.000Z') })],
    flows: [flow({ amount: 0, discountAmount: 50, bizDate: D('2026-12-10T04:00:00.000Z') })],
  }));

  assert.equal(statement.entries.length, 2, '销售单 + 收款单，收款单不能消失');
  const receipt = statement.entries[1];
  assert.equal(receipt.kind, 'RECEIPT');
  assert.equal(receipt.docType, '收款单');
  assert.equal(receipt.receivedAmount, 0, '实收现金 0');
  assert.equal(receipt.discountAmount, 50, '抹零单独列出 50');
  assert.equal(receipt.debtDelta, -50, '欠款减少 50（不是 0）');
  assert.equal(receipt.cumulativeDebt, 950);

  assert.equal(statement.summary.periodReceived, 50);
  assert.equal(statement.summary.periodReceivedCash, 0);
  assert.equal(statement.summary.periodDiscount, 50);
  assert.equal(statement.summary.openingDebt, 0);
  assert.equal(statement.summary.closingDebt, 950);
  assert.equal(statement.summary.currentDebtBalance, 950);
});

test('纯预收抵扣（amount=0, prepayDeduct=100）：同样不消失，且计入本期收款', () => {
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 900,
    orders: [order({ orderType: 'SALE', receivableAmount: 1000, orderDate: D('2026-12-05T04:00:00.000Z') })],
    flows: [flow({ amount: 0, prepayDeduct: 100, bizDate: D('2026-12-10T04:00:00.000Z') })],
  }));

  const receipt = statement.entries.find((entry) => entry.kind === 'RECEIPT');
  assert.ok(receipt, '纯预收抵扣的收款行必须留在明细里');
  assert.equal(receipt!.prepayDeduct, 100);
  assert.equal(receipt!.receivedAmount, 0);
  assert.equal(receipt!.debtDelta, -100);
  assert.equal(statement.summary.periodPrepayDeduct, 100);
  assert.equal(statement.summary.periodReceived, 100);
  assert.equal(statement.summary.closingDebt, 900);
  assert.equal(statement.entries.at(-1)!.cumulativeDebt, 900, '逐行结余滚到期末');
});

test('退货 ¥300 现金退 ¥300：退货单 −300 与「退货现金退款」+300 各一行，期末不虚减', () => {
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 1000,
    orders: [
      order({ orderType: 'SALE', receivableAmount: 1000, orderDate: D('2026-12-03T04:00:00.000Z'), id: 'sale-1', orderNo: 'XSD-1' }),
      order({ orderType: 'RETURN', receivableAmount: 300, orderDate: D('2026-12-08T04:00:00.000Z'), id: 'return-1', orderNo: 'XST-1' }),
    ],
    flows: [flow({
      id: 'refund-1', flowNo: 'FKD-1', flowType: 'SALE_REFUND', amount: 300,
      bizDate: D('2026-12-08T04:00:00.000Z'),
    })],
  }));

  assert.deepEqual(statement.entries.map((entry) => entry.kind), ['SALE', 'RETURN', 'CASH_REFUND']);
  const refund = statement.entries[2];
  assert.equal(refund.docType, '退货现金退款');
  assert.equal(refund.receivedAmount, 300);
  assert.equal(refund.debtDelta, 300, '退出去的钱让欠款加回来（旧代码 direction=IN 把它整行排除）');
  assert.deepEqual(statement.entries.map((entry) => entry.cumulativeDebt), [1000, 700, 1000]);

  assert.equal(statement.summary.periodSales, 1000);
  assert.equal(statement.summary.periodReturns, 300);
  assert.equal(statement.summary.periodCashRefund, 300);
  assert.equal(statement.summary.periodReceived, 0, '现金退款不是收款，不能算进本期收款');
  assert.equal(statement.summary.closingDebt, 1000, '真实欠款：1000 − 300 + 300');
  assert.equal(
    statement.summary.openingDebt
      + statement.summary.periodSales
      - statement.summary.periodReturns
      - statement.summary.periodReceived
      + statement.summary.periodCashRefund
      + statement.summary.periodOpeningDoc,
    statement.summary.closingDebt,
    '期初 + 本期销售 − 本期退货 − 本期收款 + 本期现金退款 = 期末（恒等）',
  );
  assert.equal(statement.totals.cashRefund, 300, '合计里的现金退款单列，不混进实收');
  assert.equal(statement.totals.receivedAmount, 0, '实收合计不含现金退款');
});

// ---------------------------------------------------------------- 3. 组合场景 + 恒等闭合

test('组合场景：期初欠款单在区间前、本期销售/退货/收款/抹零/预收/退款全部计入并闭合到 debt_balance', () => {
  const opening = { id: 'opening-1', docNo: 'QC-1', amount: 400, bizDate: D('2026-11-20T04:00:00.000Z'), createdAt: D('2026-11-20T04:00:00.000Z'), remark: null };
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 1450,
    opening,
    orders: [
      order({ orderType: 'SALE', receivableAmount: 2000, orderDate: D('2026-12-03T04:00:00.000Z'), id: 'sale-1', orderNo: 'XSD-1' }),
      order({ orderType: 'RETURN', receivableAmount: 300, orderDate: D('2026-12-08T04:00:00.000Z'), id: 'return-1', orderNo: 'XST-1' }),
    ],
    flows: [
      flow({ id: 'r1', flowNo: 'SKD-1', amount: 800, bizDate: D('2026-12-06T04:00:00.000Z') }),
      flow({ id: 'r2', flowNo: 'SKD-2', amount: 0, discountAmount: 50, bizDate: D('2026-12-09T04:00:00.000Z') }),
      flow({ id: 'r3', flowNo: 'SKD-3', amount: 0, prepayDeduct: 100, bizDate: D('2026-12-10T04:00:00.000Z') }),
      flow({ id: 'f1', flowNo: 'FKD-1', flowType: 'SALE_REFUND', amount: 300, bizDate: D('2026-12-08T04:00:00.000Z') }),
    ],
  }));

  const s = statement.summary;
  assert.equal(s.openingDebt, 400, '期初欠款单在对账区间之前 → 计入期初');
  assert.equal(s.periodSales, 2000);
  assert.equal(s.periodReturns, 300);
  assert.equal(s.periodReceived, 950, '本期收款 = 800 现金 + 50 抹零 + 100 预收');
  assert.equal(s.periodReceivedCash, 800);
  assert.equal(s.periodDiscount, 50);
  assert.equal(s.periodPrepayDeduct, 100);
  assert.equal(s.periodCashRefund, 300);
  assert.equal(s.periodOpeningDoc, 0, '期初欠款单不在区间内，不进本期');
  assert.equal(s.periodDebt, 1050);
  assert.equal(s.closingDebt, 1450, '期末 = 当前欠款（区间之后没有单据）');
  assert.equal(s.currentDebtBalance, 1450, '客户欠款 = 期初 400 + 本期净变动 1050');

  // 期初 + 本期销售 − 本期退货 − 本期收款 + 本期现金退款 = 期末
  assert.equal(s.openingDebt + s.periodSales - s.periodReturns - s.periodReceived + s.periodCashRefund + s.periodOpeningDoc, s.closingDebt);
  // 明细逐行结余必须从期初滚到期末
  assert.equal(statement.entries[0].cumulativeDebt, 400 + 2000);
  assert.equal(statement.entries.at(-1)!.cumulativeDebt, s.closingDebt, '最后一行结余 = 期末');
  assert.equal(statement.totals.debtDelta, s.periodDebt, '合计行 = 本期净变动');

  // 反向对照：旧口径（direction = IN && amount > 0，且不含 SALE_REFUND）会把这批流水漏掉多少
  const legacyFlows = [flow({ id: 'r1', flowNo: 'SKD-1', amount: 800, bizDate: D('2026-12-06T04:00:00.000Z') })];
  const legacyPeriodReceived = legacyFlows.reduce((sum, item) => sum + Number(item.amount), 0);
  assert.equal(legacyPeriodReceived, 800, '旧口径只认「真金白银进账户」的 800');
  assert.equal(legacyPeriodReceived - s.periodReceived, -150, '旧口径本期收款少算 150（抹零 50 + 预收 100）');
  assert.notEqual(
    s.openingDebt + s.periodSales - s.periodReturns - legacyPeriodReceived,
    s.closingDebt,
    '旧口径下「期初 + 销售 − 退货 − 收款」永远对不上下一个月的期初——这正是客户对不上账的原因',
  );
});

test('区间之后还有单据：期末按「当前欠款 − 区间之后变动」反推，期初/本期/期末一样闭合', () => {
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 1500,
    orders: [order({ orderType: 'SALE', receivableAmount: 1000, orderDate: D('2026-12-05T04:00:00.000Z'), id: 'sale-1' })],
    afterOrders: [{ orderType: 'SALE', receivableAmount: 500 }],
    afterFlows: [{ flowType: 'CUSTOMER_RECEIPT', amount: 0, discountAmount: 50 }],
  }));

  assert.equal(statement.summary.closingDebt, 1050, '期末 = 1500 − 之后新增 500 + 之后抹零 50');
  assert.equal(statement.summary.currentDebtBalance, 1500);
  assert.equal(statement.summary.periodDebt, 1000);
  assert.equal(statement.summary.openingDebt, 50);
  assert.equal(statement.entries.at(-1)!.cumulativeDebt, 1050, '明细结余滚到期末（不是当前欠款）');
});

test('期初欠款单落在区间内：单独一行「期初欠款单」，公式多出这一项也照样闭合', () => {
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 700,
    opening: { id: 'opening-1', docNo: 'QC-1', amount: 200, bizDate: D('2026-12-02T04:00:00.000Z'), createdAt: D('2026-12-02T04:00:00.000Z'), remark: '期初欠款' },
    orders: [order({ orderType: 'SALE', receivableAmount: 500, orderDate: D('2026-12-05T04:00:00.000Z'), id: 'sale-1' })],
  }));

  assert.deepEqual(statement.entries.map((entry) => entry.kind), ['OPENING', 'SALE']);
  assert.equal(statement.summary.periodOpeningDoc, 200);
  assert.equal(statement.summary.openingDebt, 0);
  assert.equal(statement.summary.periodDebt, 700);
  assert.equal(statement.summary.closingDebt, 700);
  assert.equal(
    statement.summary.openingDebt + statement.summary.periodSales - statement.summary.periodReturns
      - statement.summary.periodReceived + statement.summary.periodCashRefund + statement.summary.periodOpeningDoc,
    statement.summary.closingDebt,
  );
});

test('作废/零额流水不进明细：settled 为 0 的流水没有任何账务影响', () => {
  const statement = buildCustomerStatement(build({
    currentDebtBalance: 100,
    orders: [order({ orderType: 'SALE', receivableAmount: 100, orderDate: D('2026-12-05T04:00:00.000Z'), id: 'sale-1' })],
    flows: [flow({ id: 'zero', amount: 0, discountAmount: 0, prepayDeduct: 0, bizDate: D('2026-12-06T04:00:00.000Z') })],
  }));
  assert.equal(statement.entries.length, 1);
  assert.equal(statement.summary.periodReceived, 0);
});

// ---------------------------------------------------------------- 4. 路由源码契约

test('对账单路由：不再按 direction/amount 过滤，改走共享口径，前端按 entries 渲染', () => {
  assert.doesNotMatch(statementRoute, /direction:\s*FundDirection\.IN/, '不能再按流入方向过滤（会把 SALE_REFUND 整类排除）');
  assert.doesNotMatch(statementRoute, /amount:\s*\{\s*gt:\s*0\s*\}/, '不能再按 amount > 0 过滤（抹零/预收的 amount 就是 0）');
  assert.doesNotMatch(statementRoute, /periodReceived = receipts\.reduce\(\(acc, r\) => acc \+ Number\(r\.amount\)/, '本期收款不能只累加金额，必须含折让与预抵');
  assert.match(statementRoute, /loadCustomerStatement\(prisma/, '路由调共享口径（与 finance/reconciliation 同一套规则）');

  assert.match(statementLib, /Number\(flow\.amount\) \+ Number\(flow\.discountAmount \|\| 0\) \+ Number\(flow\.prepayDeduct \|\| 0\)/, '已结算 = 金额 + 折让 + 预抵');
  assert.match(statementLib, /flow\.flowType === FundFlowType\.SALE_REFUND \? settled : -settled/, '现金退款加回欠款，其余收款冲减欠款');
  assert.match(statementLib, /if \(settled <= 0\) continue;/, '只保留「金额 + 抹零 + 预收抵扣」为正的流水');
  assert.match(statementLib, /const closingDebt = round2\(currentDebtBalance - afterDelta\)/, '期末由「当前欠款 − 期末之后变动」反推');
  assert.match(statementLib, /const openingDebt = round2\(closingDebt - periodDebt\)/, '期初 = 期末 − 本期');

  // 前端：弹窗按 entries 展示巾账，并保留旧 orders 兼容分支
  assert.match(customersView, /stmtData\.entries \? \(/, '对账单弹窗优先渲染统一流水账');
  assert.match(customersView, /期初欠款/, '弹窗顶部给出期初欠款');
  assert.match(customersView, /本期收款（含抹零\/预收）/, '本期收款明确包含抹零/预收');
  assert.match(customersView, /本期现金退款/, '现金退款单独一块');
  assert.match(customersView, /结余/, '明细带逐行结余');
  assert.match(customersView, /entry\.kind === 'CASH_REFUND'/, '现金退款行单独标识');
});

test('对账单新增的余额字段仍要 sensitive.customerDebt：不能因为多加字段放宽旧边界', () => {
  // 路由里声明的映射（不导出常量，改钉源码）
  for (const key of ['openingDebt', 'periodDebt', 'closingDebt', 'cumulativeDebt']) {
    assert.match(statementRoute, new RegExp(`${key}: 'sensitive\\.customerDebt'`), `${key} 必须受 sensitive.customerDebt 约束`);
  }
  assert.match(statementRoute, /fieldPermissions: STATEMENT_DEBT_FIELD_PERMISSIONS/, '序列化时应用这份映射');

  const payload = {
    summary: {
      periodSales: 2000, periodReturns: 0, periodReceived: 0, currentDebtBalance: 1450,
      openingDebt: 400, periodDebt: 1050, closingDebt: 1450, periodCashRefund: 0,
    },
    entries: [{ id: 'e1', kind: 'SALE', receivableAmount: 2000, debtDelta: 2000, cumulativeDebt: 2400 }],
  };
  const options = {
    fieldPermissions: {
      openingDebt: 'sensitive.customerDebt',
      periodDebt: 'sensitive.customerDebt',
      closingDebt: 'sensitive.customerDebt',
      cumulativeDebt: 'sensitive.customerDebt',
    },
  } as const;

  const denied = serializeForRole(payload, 'STAFF' as never, { 'customers.statement': true }, options) as unknown as typeof payload;
  assert.equal(Object.hasOwn(denied.summary, 'openingDebt'), false, '无 sensitive.customerDebt 的 STAFF 看不到期初欠款');
  assert.equal(Object.hasOwn(denied.summary, 'periodDebt'), false);
  assert.equal(Object.hasOwn(denied.summary, 'closingDebt'), false);
  assert.equal(Object.hasOwn(denied.summary, 'currentDebtBalance'), false, '旧字段的旧边界不变');
  assert.equal(Object.hasOwn(denied.entries[0], 'cumulativeDebt'), false, '每行结余同样剔除');
  assert.equal(denied.summary.periodSales, 2000, '单据金额不属欠款余额，照旧可见');
  assert.equal(denied.entries[0].receivableAmount, 2000);

  const allowed = serializeForRole(payload, 'ADMIN' as never, null, options) as unknown as typeof payload;
  assert.equal(allowed.summary.openingDebt, 400);
  assert.equal(allowed.summary.closingDebt, 1450);
  assert.equal(allowed.entries[0].cumulativeDebt, 2400);
});

// ---------------------------------------------------------------- 5. 撞库软删除

type FakeProduct = {
  id: string; name: string; spec: string | null; pinyin: string; skuCode: string | null; barcode: string | null;
  brand: string | null; isActive: boolean; updatedAt: Date; hasMultiSpec: boolean; costPrice: number;
  purchasePrice: number; retailPrice: number; wholesalePrice: number; primaryUnit: string; multiUnits: unknown;
  variants: Array<{ id: string; specName: string; skuCode: string | null }>;
};

function fakeProduct(overrides: Partial<FakeProduct> & { name: string }): FakeProduct {
  return {
    id: overrides.id ?? `seed-${overrides.name}`,
    spec: null, pinyin: '', skuCode: null, barcode: null, brand: null, isActive: true,
    updatedAt: new Date('2026-12-15T00:00:00Z'), hasMultiSpec: false, costPrice: 0, purchasePrice: 0,
    retailPrice: 0, wholesalePrice: 0, primaryUnit: '件', multiUnits: null, variants: [],
    ...overrides,
  };
}

function makeFakeTx(seed: FakeProduct[]) {
  const products = [...seed];
  const created: FakeProduct[] = [];
  const tx = {
    $queryRawUnsafe: async () => [{ m: null, c: products.length }],
    product: {
      // 只实现 helper 需要的两种查法：全量（名称索引刷新）与 id in（撞库候选）
      findMany: async (args?: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in;
        return (ids ? products.filter((p) => ids.includes(p.id)) : products).map((p) => ({ ...p }));
      },
      create: async (args: { data: Record<string, unknown> }) => {
        const data = args.data;
        const row = fakeProduct({
          id: `new-${created.length + 1}`,
          name: String(data.name),
          spec: (data.spec as string | null) ?? null,
          skuCode: (data.skuCode as string | null) ?? null,
          primaryUnit: String(data.primaryUnit),
        });
        products.push(row);
        created.push(row);
        return { ...row };
      },
    },
  };
  return { tx, created };
}

let schemaSeq = 0;
const freshSchema = (label: string) => `v2189-unit-${label}-${++schemaSeq}`;

test('撞库命中已软删除的单规格商品：直接报错，不静默复用也不新建', async () => {
  const deletedName = '验收已删除商品A';
  const { tx, created } = makeFakeTx([fakeProduct({ id: 'deleted-1', name: deletedName, spec: '500g', isActive: false })]);

  await assert.rejects(
    resolveSalesOrderProductIds(tx as never, {
      schema: freshSchema('deleted-single'),
      autoCreate: true,
      items: [{ productName: deletedName, spec: '500g', unit: '件', unitPrice: 10, unitRate: 1 }],
    }),
    /第 1 行商品“验收已删除商品A”已停用或删除，请先在商品档案中恢复后再使用/,
    '软删除档案不能被复用（旧代码命中即复用，单据挂到已删除商品上）',
  );
  assert.deepEqual(created, [], '既不报错也不该顺手新建一份重复档案');
});

test('撞库命中已软删除的多规格商品规格：同样报错（而不是「请先选择规格」）', async () => {
  const name = '验收已删除多规格商品';
  const { tx } = makeFakeTx([fakeProduct({
    id: 'deleted-multi', name, hasMultiSpec: true, isActive: false,
    variants: [{ id: 'v1', specName: '红色', skuCode: null }],
  })]);

  await assert.rejects(
    resolveSalesOrderProductIds(tx as never, {
      schema: freshSchema('deleted-multi'),
      autoCreate: true,
      items: [{ productName: name, spec: '红色', unit: '件', unitPrice: 20, unitRate: 1 }],
    }),
    /已停用或删除，请先在商品档案中恢复后再使用/,
  );
});

test('启用中的同名商品照常复用（闸门不误拦），成本取已有档案', async () => {
  const name = '验收在用商品';
  const { tx, created } = makeFakeTx([fakeProduct({ id: 'active-1', name, spec: '500g', costPrice: 6, purchasePrice: 6 })]);

  const result = await resolveSalesOrderProductIds(tx as never, {
    schema: freshSchema('active'),
    autoCreate: true,
    items: [{ productName: name, spec: '500g', unit: '件', unitPrice: 9, unitRate: 1 }],
  });
  assert.equal(result.productIds[0], 'active-1');
  assert.equal(result.autoProducts[0]!.created, false);
  assert.equal(result.autoProducts[0]!.unitCost, 6);
  assert.deepEqual(created, []);
});

test('helper 源码：候选商品查回 isActive，并在复用前分别拦单规格与多规格', () => {
  assert.match(autoCreateHelper, /isActive: true,/, '撞库候选必须查回 is_active');
  assert.match(autoCreateHelper, /if \(!singleMatch\.isActive\) throw new Error\(/, '单规格命中软删除先报错');
  assert.match(autoCreateHelper, /const variantMatchProduct = sameNameProducts\.find\(/, '多规格命中要先定位到具体商品再判 is_active');
  assert.match(autoCreateHelper, /if \(!variantMatchProduct\.isActive\) throw new Error\(/, '多规格命中软删除先报错');
  assert.equal(autoCreateHelper.split('已停用或删除，请先在商品档案中恢复后再使用').length - 1, 2, '两条命中路径同一文案');
});

// ---------------------------------------------------------------- 6. 导入 / 盘点软删除闸门

test('主数据写入闸门：已删除客户/商品一律给出「先恢复档案」的明确文案', () => {
  assert.equal(ledgerCustomerBlockReason({ name: '老张', isActive: true }), null);
  assert.equal(ledgerCustomerBlockReason({ name: '老张', isActive: false }), '客户“老张”已删除，不能导入并同步欠款；请先在客户档案中恢复后再导入');
  assert.equal(ledgerProductBlockReason({ name: '煎锅', isActive: true }), null);
  assert.equal(ledgerProductBlockReason({ name: '煎锅', isActive: false }), '商品“煎锅”已删除，不能导入并同步库存；请先在商品档案中恢复后再导入');
  assert.equal(stocktakeProductBlockReason({ name: '煎锅', isActive: true }), null);
  assert.equal(stocktakeProductBlockReason({ name: '煎锅', isActive: false }), '商品“煎锅”已删除，不能盘点；请先在商品档案中恢复后再盘点');
});

test('销售导入：只有 applyLedger 时才检查软删除，且检查在锁客户/锁商品之后', () => {
  assert.match(salesImportRoute, /if \(applyLedger\) \{\s*const lockedCustomers = prepared\.length > 0/, 'applyLedger 时才读客户档案状态');
  assert.match(salesImportRoute, /ledgerCustomerBlockReason\(customer\)/, '客户闸门');
  assert.match(salesImportRoute, /ledgerProductBlockReason\(product\)/, '商品闸门');

  const customerLock = salesImportRoute.indexOf('await lockCustomers(tx, prepared.map((entry) => entry.customerId));');
  const productLock = salesImportRoute.indexOf('await lockProducts(tx, batchProductIds);');
  const guard = salesImportRoute.indexOf('if (applyLedger) {\n            const lockedCustomers');
  assert.ok(customerLock > 0 && productLock > customerLock, '锁序：customers → products');
  assert.ok(guard > productLock, '闸门必须在持锁之后（只看持锁后的 is_active，不吃过期快照）');
  // 纯历史归档（applyLedger = false）保持兼容：闸门整段被 applyLedger 包住
  const guardBlock = salesImportRoute.slice(guard, salesImportRoute.indexOf('// 锁后一次性读出库存与账户余额'));
  assert.match(guardBlock, /^if \(applyLedger\) \{/, '整段闸门只在 applyLedger = true 时执行');
  assert.doesNotMatch(salesImportRoute, /if \(!applyLedger\) throw/, '纯历史归档不得被拦');
});

test('盘点：FOR UPDATE 一并读 is_active，已删除商品直接拦下', () => {
  assert.match(inventoryRoute, /SELECT id, name, stock_qty::float8 AS stock_qty, cost_price::float8 AS cost_price, has_multi_spec, is_active\s*\n\s*FROM products WHERE id = \$\{productId\} FOR UPDATE/, '锁行时一并读 is_active');
  assert.match(inventoryRoute, /stocktakeProductBlockReason\(\{ name: lockedProduct\.name, isActive: lockedProduct\.is_active \}\)/, '按持锁读到的 is_active 判定');
  const lockIndex = inventoryRoute.indexOf('FROM products WHERE id = ${productId} FOR UPDATE');
  const guardIndex = inventoryRoute.indexOf('stocktakeProductBlockReason({');
  assert.ok(lockIndex > 0 && guardIndex > lockIndex, '先锁行再判定');
});
