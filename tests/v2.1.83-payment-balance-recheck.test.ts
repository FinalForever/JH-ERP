import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.83 单测：付款改单的余额判定与「指定核销单据」加锁后复查
 *
 *  1. `applyRolledBackSplits`（回滚旧拆分进锁定余额）只加一次：OUT 加回旧付款、IN 先判「退得起」；
 *  2. `assertLockedBalancesCoverPayments` 只按回滚后的现值判定，余额 100 + 原付款 80 的真实可用是 180：
 *     改到 180 放行、180.0001 / 250 一律拒绝（v2.1.82 把旧金额叠了两次，250 会被放行成 -70）；
 *  3. 两条路由的源码契约：改单把「回滚已加回旧金额」的算法收在 `applyRolledBackSplits`、
 *     出账判定走 `assertLockedBalancesCoverPayments`，不得再叠加 `snapshotSplits`；
 *     快捷收款在锁完单据、重查 `targetOrders` 之后复查「指定单据仍然可核销」。
 */

const financeEdit = readFileSync('src/app/api/finance/orders/[id]/route.ts', 'utf8');
const collectRoute = readFileSync('src/app/api/customers/[id]/collect/route.ts', 'utf8');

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

// ---------------------------------------------------------------- 1. 回滚旧拆分

test('applyRolledBackSplits：OUT 把旧付款加回余额，IN 从余额里扣回并先判「退得起」', async () => {
  const { applyRolledBackSplits } = await import('../src/lib/payment-allocation');

  const outBalances = new Map([['acc-1', 100]]);
  applyRolledBackSplits(outBalances, [{ accountId: 'acc-1', amount: 80 }], 'OUT');
  assert.equal(outBalances.get('acc-1'), 180, '付款（OUT）回滚后余额 = 100 + 80');

  const inBalances = new Map([['acc-1', 500]]);
  applyRolledBackSplits(inBalances, [{ accountId: 'acc-1', amount: 120 }], 'IN');
  assert.equal(inBalances.get('acc-1'), 380, '收款（IN）回滚后余额 = 500 - 120');

  // 同一账户多笔拆分累加
  const multi = new Map([['acc-1', 100]]);
  applyRolledBackSplits(multi, [
    { accountId: 'acc-1', amount: 30 },
    { accountId: 'acc-1', amount: 50 },
  ], 'OUT');
  assert.equal(multi.get('acc-1'), 180);
});

test('applyRolledBackSplits：IN 退不起就拒绝且一个账户都不改，没锁到的账户直接报错', async () => {
  const { applyRolledBackSplits } = await import('../src/lib/payment-allocation');

  const balances = new Map([['acc-1', 50], ['acc-2', 500]]);
  assert.throws(
    () => applyRolledBackSplits(balances, [
      { accountId: 'acc-2', amount: 100 },
      { accountId: 'acc-1', amount: 60 },
    ], 'IN'),
    /账户现有余额不足以撤销该入账资金/,
  );
  assert.deepEqual([...balances.entries()], [['acc-1', 50], ['acc-2', 500]], '拒绝时余额表原样不动');

  assert.throws(
    () => applyRolledBackSplits(new Map(), [{ accountId: 'missing', amount: 10 }], 'OUT'),
    /原结算账户不存在，无法回滚/,
  );

  const zero = new Map([['acc-1', 10]]);
  applyRolledBackSplits(zero, [{ accountId: 'acc-1', amount: 0 }, { accountId: 'acc-1', amount: -5 }], 'OUT');
  assert.equal(zero.get('acc-1'), 10, '零头与负数拆分不参与回滚');
});

// ---------------------------------------------------------------- 2. 出账判定（本次修复的核心算例）

test('assertLockedBalancesCoverPayments：余额 100 + 原付款 80，改到 180 放行、180.01 与 250 拒绝', async () => {
  const { applyRolledBackSplits, assertLockedBalancesCoverPayments } = await import('../src/lib/payment-allocation');

  /** 复现 `PUT /api/finance/orders/[id]` 的两步：先回滚旧付款 80，再判定新付款 */
  const projected = (newAmount: number) => {
    const balances = new Map([['acc-1', 100]]);
    applyRolledBackSplits(balances, [{ accountId: 'acc-1', amount: 80 }], 'OUT');
    assertLockedBalancesCoverPayments([{ accountId: 'acc-1', amount: newAmount }], balances);
    return balances.get('acc-1')! - newAmount;
  };

  assert.equal(projected(180), 0, '正好把真实可用 180 花光，放行且落库后余额为 0');
  assert.equal(projected(120), 60, '改小到 120 放行，落库后余额 60');
  assert.throws(() => projected(180.01), /付款金额超过锁定后的账户可用余额/, '差一分就拒');
  assert.throws(
    () => projected(250),
    /付款金额超过锁定后的账户可用余额/,
    'v2.1.82 把旧付款叠了两次（180 + 80 - 250 = 10 ≥ 0）误放行，落库后余额 -70',
  );
  // 旧写法（叠加一次旧拆分）算出来的可用额，正是本次要钉死的错误口径
  assert.equal(180 + 80 - 250, 10, '旧的重复加回口径会得到 10 ≥ 0');
});

test('assertLockedBalancesCoverPayments：多账户逐户判定，任一户不够就整笔拒', async () => {
  const { assertLockedBalancesCoverPayments } = await import('../src/lib/payment-allocation');
  const balances = new Map([['acc-1', 500], ['acc-2', 50]]);

  assert.doesNotThrow(() => assertLockedBalancesCoverPayments([
    { accountId: 'acc-1', amount: 300 },
    { accountId: 'acc-2', amount: 50 },
  ], balances));

  assert.throws(
    () => assertLockedBalancesCoverPayments([
      { accountId: 'acc-1', amount: 300 },
      { accountId: 'acc-2', amount: 50.01 },
    ], balances),
    /付款金额超过锁定后的账户可用余额/,
    '第二户只差一分也要拒',
  );

  assert.doesNotThrow(() => assertLockedBalancesCoverPayments([{ accountId: 'acc-1', amount: 0 }], balances), '零额拆分不判定');
});

// ---------------------------------------------------------------- 3. 路由源码契约

test('收付款单改单：回滚走 applyRolledBackSplits，出账判定走 assertLockedBalancesCoverPayments，不再叠加旧拆分', () => {
  const body = financeEdit.slice(
    financeEdit.indexOf('export async function PUT'),
    financeEdit.indexOf('function getPatchPermission'),
  );

  const rollback = indexOfOrFail(body, 'await rollbackFlowEffects(tx, existing, { accountBalances: lockedBalance })', '回滚旧账');
  const coverage = indexOfOrFail(
    body,
    'if (!isReceipt) assertLockedBalancesCoverPayments(d.accountSplits, lockedBalance);',
    '出账余额判定',
  );
  const apply = indexOfOrFail(body, '重新应用新账户收付款', '应用新拆分');
  assert.ok(rollback < coverage, '必须先回滚旧流水，再判定新付款');
  assert.ok(coverage < apply, '判定要落在真正扣账户余额之前');

  assert.doesNotMatch(
    body,
    /snapshotSplits\.find\(/,
    '判定里不得再按旧拆分明细给同一个账户加一次（v2.1.82 的重复加回就在这里）',
  );
  assert.doesNotMatch(body, /付款金额超过锁定后的账户可用余额/, '余额文案只留在 payment-allocation 里，路由不另写一套');
  assert.equal(countSqlForUpdate(financeEdit), 0, '整个文件仍然没有手写行锁');
});

test('回滚函数用共享算法：IN/OUT 的余额变动只在 payment-allocation 里实现一次', () => {
  const body = financeEdit.slice(
    financeEdit.indexOf('async function rollbackFlowEffects'),
    financeEdit.indexOf('const flowDetailInclude'),
  );
  assert.match(
    body,
    /applyRolledBackSplits\(locked\.accountBalances, oldSplits, existing\.direction\)/,
    '回滚函数必须调用共享的余额回滚算法',
  );
  assert.match(body, /locked\.accountBalances/, '余额仍来自调用方按统一锁序锁好的那一张表');
  assert.doesNotMatch(body, /balance\.get\(|accountBalances\.set\(/, '回滚函数不再自己算与写余额表');
  assert.doesNotMatch(body, /FOR UPDATE/, '回滚阶段不能取锁');
});

test('客户快捷收款：锁完单据、重查 targetOrders 之后复查「指定单据仍可核销」，且早于锁客户', () => {
  const candidateLock = indexOfOrFail(
    collectRoute,
    'await lockAllocationOrderRows(tx, \'RECEIPT\', candidates.map((order) => order.id))',
    '候选单据批量锁',
  );
  const recheck = indexOfOrFail(collectRoute, 'if (targetOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError()', '候选集变大复查');
  const selectedRecheck = indexOfOrFail(
    collectRoute,
    'if (selectedOrderIds.some((orderId) => !targetIds.has(orderId))) {',
    '指定单据复查',
  );
  const selectedMessage = selectedRecheck + indexOfOrFail(
    collectRoute.slice(selectedRecheck),
    "throw new Error('所选销售单不属于该客户、未完成或已结清');",
    '指定单据复查文案',
  );
  const customerLock = indexOfOrFail(collectRoute, 'await lockCustomers(tx, [customerId])', '客户锁');

  assert.ok(candidateLock < recheck && recheck < selectedRecheck, '复查必须在加锁之后、且排在「变大」检查之后');
  assert.ok(selectedRecheck < selectedMessage && selectedMessage < customerLock, '发现失效单据时要立刻抛错，不能继续锁客户再核销其他单');
  assert.ok(
    collectRoute.slice(0, customerLock).includes('所选销售单不属于该客户、未完成或已结清'),
    '第一步与加锁后复查必须用同一条文案（同一个业务含义）',
  );
  assert.equal(
    collectRoute.split('所选销售单不属于该客户、未完成或已结清').length - 1,
    2,
    '「第一步读候选」与「加锁后复查」各一处成员校验',
  );
});

test('客户快捷收款：指定单据的复查用「锁后重查的 targetOrders」而不是锁前快照', () => {
  const block = collectRoute.slice(
    collectRoute.indexOf('第三步 B：加锁后复查'),
    collectRoute.indexOf('第四步：锁客户'),
  );
  assert.match(block, /const targetIds = new Set\(targetOrders\.map\(\(order\) => order\.id\)\)/, '成员集合必须来自加锁后的 targetOrders');
  assert.match(block, /if \(selectedOrderIds\.length > 0\) \{/, '只在用户指定了单据时才复查');
  assert.doesNotMatch(block, /candidates/, '不能拿加锁前的候选集当答案');
});
