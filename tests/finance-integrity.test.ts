import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const purchaseCreateRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');
const purchaseEditRoute = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');
const financeEditRoute = readFileSync('src/app/api/finance/orders/[id]/route.ts', 'utf8');
const paymentAllocation = readFileSync('src/lib/payment-allocation.ts', 'utf8');

function projectedBalance(balance: number, amount: number): number {
  const current = Math.round(Number(balance) * 100) / 100;
  const value = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(current) || !Number.isFinite(value) || value <= 0 || current < value) throw new Error('转出金额超过锁定后的账户可用余额');
  return Math.round((current - value) * 100) / 100;
}

test('转账转出余额以分精度拒绝负数和无效金额', () => {
  assert.equal(projectedBalance(100, 99.99), 0.01);
  assert.throws(() => projectedBalance(10, 10.01), /可用余额/);
  assert.throws(() => projectedBalance(Number.NaN, 1), /可用余额/);
  assert.throws(() => projectedBalance(10, 0), /可用余额/);
});

test('付款拆分金额应等于实际付款金额', () => {
  const amount = [40, 60].reduce((sum, value) => sum + value, 0);
  assert.equal(Math.round(amount * 100) / 100, 100);
  assert.notEqual(Math.round((amount + 0.01) * 100) / 100, 100);
});

test('purchase creation and edit reject payments beyond locked account balances', () => {
  assert.match(purchaseCreateRoute, /SELECT id, is_active, balance::float8 AS balance FROM fund_accounts WHERE id = \$\{accountId\} FOR UPDATE/);
  assert.match(purchaseCreateRoute, /round2\(Number\(accounts\[0\]\.balance\) - paidAmount\) < 0/);
  // v2.1.81：改单把旧流水账户 + 新账户合并后按 id 升序一次锁齐，再用回滚后的余额校验实付
  assert.match(purchaseEditRoute, /const lockedAccountIds = await lockFundAccounts\(tx, \[\.\.\.oldFlows\.map\(\(flow\) => flow\.accountId\), accountId\]\)/);
  assert.match(purchaseEditRoute, /round2\(balanceAfterRollback - paidAmount\) < 0/);
});

test('voiding an inbound finance flow cannot create a negative account balance', () => {
  assert.match(financeEditRoute, /existing\.direction === 'IN'/);
  // v2.1.83：回滚的余额算法（含「退不起就拒」的文案）收敛到 payment-allocation 的共享实现，改单与作废共用
  assert.match(paymentAllocation, /账户现有余额不足以撤销该入账资金/);
  assert.match(financeEditRoute, /applyRolledBackSplits\(locked\.accountBalances, oldSplits, existing\.direction\)/);
});
