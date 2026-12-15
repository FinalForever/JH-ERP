import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.82 单测：收付款核销链路锁序收口
 *
 *  1. 统一锁序 helper 新增 `sales_orders` / `purchase_orders` / `fund_flows` 三个白名单表；
 *  2. `payment-allocation` 取锁顺序固定为「核销单据 → 往来方」，且提供可重试的「读→锁」窗口处理；
 *  3. 收款单建单 / 改单 / 作废、客户快捷收款四条链路在源码里确实按
 *     「单据 → 往来方 → 资金账户 → 资金单据」加锁，且不再逐处写确定性 `FOR UPDATE`；
 *  4. 按日期 FIFO 的核销计划（顺序与金额不变性）与重试策略的纯函数算例。
 *
 * 这些断言防的是「以后有人把某处锁序改回去」：只测行为测不出 AB/BA，只能把顺序钉在源码上，
 * 再由 PGlite 真库集成测试证明这些语句在真实 PostgreSQL 上确实能按 id 升序锁行。
 */

const rowLocks = readFileSync('src/lib/row-locks.ts', 'utf8');
const allocation = readFileSync('src/lib/payment-allocation.ts', 'utf8');
const collectRoute = readFileSync('src/app/api/customers/[id]/collect/route.ts', 'utf8');
const financeCreate = readFileSync('src/app/api/finance/orders/route.ts', 'utf8');
const financeEdit = readFileSync('src/app/api/finance/orders/[id]/route.ts', 'utf8');

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

/** 只统计真正发出的 SQL 行锁，注释里提到的 `FOR UPDATE` 不算 */
function countSqlForUpdate(source: string): number {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .filter((line) => line.includes('FOR UPDATE'))
    .length;
}

// ---------------------------------------------------------------- 1. 白名单表锁 helper

test('row-locks 白名单包含单据表与资金单据表：sales_orders / purchase_orders / fund_flows', () => {
  assert.match(rowLocks, /type LockableTable =[\s\S]*'sales_orders'[\s\S]*'purchase_orders'[\s\S]*'customers'[\s\S]*'suppliers'[\s\S]*'products'[\s\S]*'product_variants'[\s\S]*'fund_accounts'[\s\S]*'fund_flows'/);
  assert.match(rowLocks, /export function lockSalesOrders\(/);
  assert.match(rowLocks, /export function lockPurchaseOrders\(/);
  assert.match(rowLocks, /export function lockFundFlows\(/);
});

test('全库锁序写在同一处文档里：单据 → 往来方 → 商品 → 规格 → 资金账户 → 资金单据', () => {
  const doc = rowLocks.slice(0, rowLocks.indexOf('const LOCK_CHUNK_SIZE'));
  const orders = doc.indexOf('主单据（sales_orders / purchase_orders / …）');
  const parties = doc.indexOf('customers / suppliers（单据往来方');
  const funds = doc.indexOf('fund_flows（资金单据本身，永远最后锁）');
  assert.ok(orders >= 0 && parties > orders, '往来方必须排在主单据之后');
  assert.ok(funds >= 0, 'fund_flows 必须写明排在最后');
});

test('新增的单据表锁走同一套「去重 + 按 id 升序 + 分块」实现', async () => {
  const { lockSalesOrders, lockPurchaseOrders, lockFundFlows } = await import('../src/lib/row-locks');
  const calls: Array<{ table: string; ids: unknown[] }> = [];
  const tx = {
    $queryRaw: async (sql: { strings: readonly string[]; values: unknown[] }) => {
      const text = sql.strings.join('');
      const table = /FROM (\w+)/.exec(text)?.[1] ?? '';
      calls.push({ table, ids: sql.values });
      return [];
    },
  } as unknown as Parameters<typeof lockSalesOrders>[0];

  assert.deepEqual(await lockSalesOrders(tx, ['so-b', 'so-a', 'so-b']), ['so-a', 'so-b']);
  assert.deepEqual(await lockPurchaseOrders(tx, ['po-a']), ['po-a']);
  assert.deepEqual(await lockFundFlows(tx, ['ff-b', 'ff-a']), ['ff-a', 'ff-b']);
  assert.deepEqual(calls.map((call) => call.table), ['sales_orders', 'purchase_orders', 'fund_flows']);
  assert.deepEqual(calls[0].ids, ['so-a', 'so-b'], '主单据锁必须是升序参数化列表');
  assert.deepEqual(calls[2].ids, ['ff-a', 'ff-b'], '资金单据锁同样升序');
});

// ---------------------------------------------------------------- 2. payment-allocation 锁序

test('payment-allocation：单据先于往来方，且不再自己拼 FOR UPDATE', () => {
  const targetsBody = allocation.slice(
    allocation.indexOf('export async function lockAllocationTargets'),
    allocation.indexOf('export async function validateLockedAllocations'),
  );
  const orderLock = indexOfOrFail(targetsBody, 'lockAllocationOrderRows(tx, kind, orderIds)', '单据锁');
  const partyLock = indexOfOrFail(targetsBody, 'lockAllocationParty(tx, kind, [partyId])', '往来方锁');
  assert.ok(orderLock < partyLock, '必须是「先锁核销单据、再锁往来方」');
  assert.equal(countSqlForUpdate(allocation), 0, '锁行全部走 row-locks helper，不留手写 FOR UPDATE');
});

test('lockAllocationOrderRows 按单据类型选表：收款锁 sales_orders、付款锁 purchase_orders', async () => {
  const { lockAllocationOrderRows } = await import('../src/lib/payment-allocation');
  const tables: string[] = [];
  const tx = {
    $queryRaw: async (sql: { strings: readonly string[]; values: unknown[] }) => {
      tables.push(/FROM (\w+)/.exec(sql.strings.join(''))?.[1] ?? '');
      return [];
    },
  } as unknown as Parameters<typeof lockAllocationOrderRows>[0];

  await lockAllocationOrderRows(tx, 'RECEIPT', ['so-1']);
  await lockAllocationOrderRows(tx, 'PAYMENT', ['po-1']);
  await lockAllocationOrderRows(tx, 'RECEIPT', []);
  assert.deepEqual(tables, ['sales_orders', 'purchase_orders'], '空集合不发语句');
});

test('lockAllocationParty 按单据类型选表：收款锁 customers、付款锁 suppliers', async () => {
  const { lockAllocationParty } = await import('../src/lib/payment-allocation');
  const tables: string[] = [];
  const tx = {
    $queryRaw: async (sql: { strings: readonly string[]; values: unknown[] }) => {
      tables.push(/FROM (\w+)/.exec(sql.strings.join(''))?.[1] ?? '');
      return [];
    },
  } as unknown as Parameters<typeof lockAllocationParty>[0];

  await lockAllocationParty(tx, 'RECEIPT', ['c-1', 'c-1']);
  await lockAllocationParty(tx, 'PAYMENT', ['s-1']);
  assert.deepEqual(tables, ['customers', 'suppliers']);
});

test('lockAndValidateAllocations：先纯校验参数，参数错了不去抢行锁', async () => {
  const { lockAndValidateAllocations } = await import('../src/lib/payment-allocation');
  let queried = false;
  const tx = {
    $queryRaw: async () => {
      queried = true;
      return [];
    },
  } as unknown as Parameters<typeof lockAndValidateAllocations>[0];

  await assert.rejects(
    lockAndValidateAllocations(tx, 'RECEIPT', 'party-1', [{ orderId: 'a', amount: 10 }, { orderId: 'a', amount: 10 }], 20),
    /核销单据不能重复/,
  );
  await assert.rejects(
    lockAndValidateAllocations(tx, 'RECEIPT', 'party-1', [{ orderId: 'a', amount: 10 }], 11),
    /核销合计必须等于本单结算总额/,
  );
  assert.equal(queried, false, '参数错误时一行都不锁');
});

test('normalizeAllocations：金额四舍五入到分，非正数直接拒绝', async () => {
  const { normalizeAllocations } = await import('../src/lib/payment-allocation');
  assert.deepEqual(normalizeAllocations([{ orderId: 'a', amount: 10.005 }], 10.01), [{ orderId: 'a', amount: 10.01 }]);
  assert.throws(() => normalizeAllocations([{ orderId: 'a', amount: 0 }], 0), /核销金额必须大于 0/);
  assert.throws(() => normalizeAllocations([{ orderId: 'a', amount: -1 }], -1), /核销金额必须大于 0/);
  assert.deepEqual(normalizeAllocations([], 88.88), [], '整单不按单核销时允许空列表');
});

// ---------------------------------------------------------------- 3. 重试策略

test('withAllocationRetry：候选集变化就重跑，最多 3 次后抛出最后一个错误', async () => {
  const { AllocationRetryError, withAllocationRetry } = await import('../src/lib/payment-allocation');

  let attempts = 0;
  const value = await withAllocationRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw new AllocationRetryError();
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(attempts, 3, '前两次变化后第三次拿到干净快照');

  attempts = 0;
  await assert.rejects(
    withAllocationRetry(async () => {
      attempts += 1;
      throw new AllocationRetryError('核销单据状态在加锁过程中发生变化，请重试');
    }),
    /发生变化/,
  );
  assert.equal(attempts, 3, '重试有上限，不会无限占用连接');
});

test('withAllocationRetry：业务错误与唯一约束不重跑，死锁/写冲突/序列化失败要重跑', async () => {
  const { withAllocationRetry, isRetryableAllocationError } = await import('../src/lib/payment-allocation');

  let businessAttempts = 0;
  await assert.rejects(
    withAllocationRetry(async () => {
      businessAttempts += 1;
      throw new Error('结算金额超过客户当前欠款余额');
    }),
    /超过客户当前欠款余额/,
  );
  assert.equal(businessAttempts, 1, '业务校验失败必须立刻返回，不能重复扣款重试');

  assert.equal(isRetryableAllocationError({ code: 'P2034' }), true, 'Prisma 写冲突/死锁');
  assert.equal(isRetryableAllocationError({ code: '40P01' }), true, 'PostgreSQL deadlock_detected');
  assert.equal(isRetryableAllocationError({ code: '40001' }), true, '序列化失败');
  assert.equal(isRetryableAllocationError({ code: '23505' }), false, '唯一约束不算并发快照变化');
  assert.equal(isRetryableAllocationError(new Error('x')), false);
});

// ---------------------------------------------------------------- 4. FIFO 核销计划

test('planFifoAllocations：按传入顺序逐单吃满，不超单笔未结额、不超本次收款', async () => {
  const { planFifoAllocations } = await import('../src/lib/payment-allocation');
  const orders = [
    { id: 'o2', orderNo: 'XSD-2', unpaidAmount: 100 },
    { id: 'o1', orderNo: 'XSD-1', unpaidAmount: 50 },
    { id: 'o3', orderNo: 'XSD-3', unpaidAmount: 30 },
  ];

  assert.deepEqual(planFifoAllocations(orders, 120), {
    items: [
      { orderId: 'o2', orderNo: 'XSD-2', amount: 100 },
      { orderId: 'o1', orderNo: 'XSD-1', amount: 20 },
    ],
    allocated: 120,
    remaining: 0,
  });
  assert.deepEqual(planFifoAllocations(orders, 40).items, [{ orderId: 'o2', orderNo: 'XSD-2', amount: 40 }]);
  assert.deepEqual(planFifoAllocations(orders, 1000), {
    items: [
      { orderId: 'o2', orderNo: 'XSD-2', amount: 100 },
      { orderId: 'o1', orderNo: 'XSD-1', amount: 50 },
      { orderId: 'o3', orderNo: 'XSD-3', amount: 30 },
    ],
    allocated: 180,
    remaining: 820,
  }, '欠款不够时余额留给往来账，不硬塞进单据');
});

test('planFifoAllocations：跳过错单与零头，分精度不漂移', async () => {
  const { planFifoAllocations } = await import('../src/lib/payment-allocation');
  const orders = [
    { id: 'a', orderNo: 'A', unpaidAmount: 0 },
    { id: 'b', orderNo: 'B', unpaidAmount: 33.33 },
    { id: 'c', orderNo: 'C', unpaidAmount: 33.33 },
  ];
  const plan = planFifoAllocations(orders, 66.66);
  assert.deepEqual(plan.items, [
    { orderId: 'b', orderNo: 'B', amount: 33.33 },
    { orderId: 'c', orderNo: 'C', amount: 33.33 },
  ]);
  assert.equal(plan.allocated, 66.66);
  assert.equal(plan.remaining, 0);
  assert.throws(() => planFifoAllocations(orders, 0), /收款金额必须是有效的正数/);
});

// ---------------------------------------------------------------- 5. 路由源码锁序契约

test('客户快捷收款：销售单 → 客户 → 收款账户，FIFO 读→锁窗口用复查 + 重试消除倒序', () => {
  const orderLock = indexOfOrFail(collectRoute, 'await lockAllocationOrderRows(tx, \'RECEIPT\', candidates.map((order) => order.id))', '候选单据批量锁');
  const recheck = indexOfOrFail(collectRoute, 'if (targetOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError()', '加锁后复查');
  const customerLock = indexOfOrFail(collectRoute, 'await lockCustomers(tx, [customerId])', '客户锁');
  const accountLock = indexOfOrFail(collectRoute, 'await lockFundAccounts(tx, [accountId])', '收款账户锁');
  const plan = indexOfOrFail(collectRoute, 'planFifoAllocations(', '核销计划');
  assert.ok(orderLock < recheck && recheck < customerLock, '复查必须在锁客户之前');
  assert.ok(customerLock < accountLock && accountLock < plan, '锁序：单据 → 客户 → 账户 → 核销计算');
  assert.equal(countSqlForUpdate(collectRoute), 0, '不再手写 customers/fund_accounts 的 FOR UPDATE');
  assert.match(collectRoute, /withAllocationRetry\(/, '整笔收款包在可重试事务里');
});

test('收款单/付款单建单：核销校验（单据 → 往来方）之后才锁资金账户', () => {
  const allocations = indexOfOrFail(financeCreate, 'const validAllocs = await lockAndValidateAllocations(', '核销锁与校验');
  const accounts = indexOfOrFail(financeCreate, 'const lockedAccountIds = await lockFundAccounts(tx, d.accountSplits.map((split) => split.accountId))', '资金账户锁');
  assert.ok(allocations < accounts, '锁序必须是核销单据/往来方 → 资金账户');
  assert.equal(countSqlForUpdate(financeCreate), 0);
});

test('收付款单改单：单据 → 往来方 → 账户 → 资金单据，资金单据最后锁并复查快照', () => {
  const body = financeEdit.slice(
    financeEdit.indexOf('export async function PUT'),
    financeEdit.indexOf('function getPatchPermission'),
  );
  const orders = indexOfOrFail(body, 'await lockAllocationOrderRows(tx, kind, [', '核销单据锁');
  const parties = indexOfOrFail(body, 'await lockAllocationParty(tx, kind, [snapshot.customerId, snapshot.supplierId, targetPartyId])', '往来方锁');
  const accounts = indexOfOrFail(body, 'const accountIds = await lockFundAccounts(tx, [...snapshotSplits.map((split) => split.accountId), ...newAccountIds])', '资金账户锁');
  const flow = indexOfOrFail(body, 'await lockFundFlows(tx, [id])', '资金单据锁');
  const recheck = indexOfOrFail(body, 'assertSameLockTargets(lockTargetsOf(existing), snapshotTargets)', '快照复查');
  const rollback = indexOfOrFail(body, 'await rollbackFlowEffects(tx, existing, { accountBalances: lockedBalance })', '回滚');
  assert.ok(orders < parties && parties < accounts && accounts < flow, '锁序：单据 → 往来方 → 账户 → 资金单据');
  assert.ok(flow < recheck && recheck < rollback, '拿到资金单据锁后先复查快照，再回滚旧账');
  assert.match(body, /withAllocationRetry\(/, '改单整笔可重试');
});

test('收付款单作废：同一顺序，转账作废也先锁账户再锁两条配对流水', () => {
  const body = financeEdit.slice(
    financeEdit.indexOf("if (body.action === 'VOID')"),
    financeEdit.indexOf('// 行内修改备注或附件'),
  );
  const transferAccounts = indexOfOrFail(body, 'await lockFundAccounts(tx, [outSnapshot[0].accountId, inSnapshot[0].accountId])', '转账账户锁');
  const transferFlows = indexOfOrFail(body, 'await lockFundFlows(tx, [outSnapshot[0].id, inSnapshot[0].id])', '转账配对流水锁');
  assert.ok(transferAccounts < transferFlows, '转账：账户 → 两条资金单据');

  const orders = indexOfOrFail(body, 'await lockAllocationOrderRows(tx, kind, snapshot.allocations.map((allocation) => allocation.salesOrderId || allocation.purchaseOrderId))', '核销单据锁');
  const parties = indexOfOrFail(body, 'await lockAllocationParty(tx, kind, [snapshot.customerId, snapshot.supplierId])', '往来方锁');
  const accounts = indexOfOrFail(body, 'const accountIds = await lockFundAccounts(tx, extractSplits(snapshot).map((split) => split.accountId))', '结算账户锁');
  const flow = indexOfOrFail(body, 'await lockFundFlows(tx, [id])', '资金单据锁');
  const recheck = indexOfOrFail(body, 'assertSameLockTargets(lockTargetsOf(existing), snapshotTargets)', '快照复查');
  assert.ok(orders < parties && parties < accounts && accounts < flow && flow < recheck);
});

test('回滚函数不再自己取锁：行锁由调用方按统一顺序取齐', () => {
  const body = financeEdit.slice(
    financeEdit.indexOf('async function rollbackFlowEffects'),
    financeEdit.indexOf('const flowDetailInclude'),
  );
  assert.doesNotMatch(body, /FOR UPDATE/, '回滚阶段不能再出现行锁');
  assert.doesNotMatch(body, /lockAllocationOrderRows|lockCustomers|lockSuppliers|lockFundAccounts/, '回滚阶段不能再取锁');
  assert.match(body, /locked\.accountBalances/, '用调用方锁好的余额');
  assert.equal(countSqlForUpdate(financeEdit), 0, '整个文件只剩 helper 取锁');
});
