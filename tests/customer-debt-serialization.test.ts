import assert from 'node:assert/strict';
import test from 'node:test';
import { UserRole } from '../src/generated/prisma/client';
import { serializeForRole } from '../src/lib/security';

const statement = {
  customer: { id: 'customer-1', name: '测试客户', debtBalance: 258, creditLimit: 500 },
  summary: { periodSales: 100, periodReturns: 0, periodReceived: 50, currentDebtBalance: 258 },
};

test('客户对账单欠款汇总与客户资料字段使用同一 customerDebt 权限', () => {
  const withoutDebtPermission = serializeForRole(statement, UserRole.STAFF, {
    'customers.view': true,
    'customers.statement': true,
  }) as typeof statement;

  assert.equal(withoutDebtPermission.customer.debtBalance, undefined);
  assert.equal(withoutDebtPermission.customer.creditLimit, undefined);
  assert.equal(withoutDebtPermission.summary.currentDebtBalance, undefined);
  assert.notEqual(withoutDebtPermission.summary.currentDebtBalance, 0, '隐藏值不得伪装成 0');

  const withDebtPermission = serializeForRole(statement, UserRole.STAFF, {
    'customers.view': true,
    'customers.statement': true,
    'sensitive.customerDebt': true,
  }) as typeof statement;
  assert.equal(withDebtPermission.customer.debtBalance, 258);
  assert.equal(withDebtPermission.customer.creditLimit, 500);
  assert.equal(withDebtPermission.summary.currentDebtBalance, 258);

  const admin = serializeForRole(statement, UserRole.ADMIN, null) as typeof statement;
  assert.equal(admin.customer.debtBalance, 258);
  assert.equal(admin.customer.creditLimit, 500);
  assert.equal(admin.summary.currentDebtBalance, 258);
});
