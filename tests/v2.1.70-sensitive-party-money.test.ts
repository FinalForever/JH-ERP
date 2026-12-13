import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildCustomerSensitiveTextPatch,
  validateCustomerCreditLimitPatch,
} from '../src/lib/customer-patch';
import { isNonNegativeDecimal } from '../src/lib/decimal-validation';

const read = (path: string) => readFileSync(`${process.cwd()}/${path}`, 'utf8');

test('客户 PATCH 无敏感权限时忽略电话和地址字段，有权限时仍可明确清空', () => {
  const body = { phone: '', contact: null, address: '  ', remark: '' };
  assert.deepEqual(buildCustomerSensitiveTextPatch(body, { customerPhone: false, customerAddress: false }), {});
  assert.deepEqual(buildCustomerSensitiveTextPatch(body, { customerPhone: true, customerAddress: false }), {
    phone: null,
    contact: null,
  });
  assert.deepEqual(buildCustomerSensitiveTextPatch(body, { customerPhone: false, customerAddress: true }), {
    address: null,
    remark: null,
  });
  assert.deepEqual(buildCustomerSensitiveTextPatch({ phone: '  123  ', address: ' A ' }, {
    customerPhone: true,
    customerAddress: true,
  }), { phone: '123', address: 'A' });
  assert.deepEqual(buildCustomerSensitiveTextPatch({}, { customerPhone: true, customerAddress: true }), {});
});

test('客户 PATCH 无客户欠款权限时忽略额度字段；有权限用户仍受 Decimal(12,2) 校验', () => {
  assert.deepEqual(validateCustomerCreditLimitPatch(undefined, 20, false), { ok: true });
  assert.deepEqual(validateCustomerCreditLimitPatch(20, 20, false), { ok: true });
  assert.deepEqual(validateCustomerCreditLimitPatch(0, 20, false), { ok: true });
  assert.deepEqual(validateCustomerCreditLimitPatch(999, 20, false), { ok: true });
  assert.deepEqual(validateCustomerCreditLimitPatch(-0.01, 20, false), { ok: true });
  assert.deepEqual(validateCustomerCreditLimitPatch(0, 20, true), { ok: true, creditLimit: 0 });
  assert.deepEqual(validateCustomerCreditLimitPatch(55.25, 20, true), { ok: true, creditLimit: 55.25 });
  assert.deepEqual(validateCustomerCreditLimitPatch(9_999_999_999.99, 0, true), {
    ok: true,
    creditLimit: 9_999_999_999.99,
  });
  for (const value of [-0.01, 10_000_000_000, 1.001, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = validateCustomerCreditLimitPatch(value, 0, true);
    assert.equal(result.ok, false, String(value));
    if (!result.ok) assert.equal(result.status, 400, String(value));
  }
});

test('客户新建信用额度和供应商期初应付复用 Decimal(12,2) 非负校验', () => {
  assert.equal(isNonNegativeDecimal(0, 12, 2), true);
  assert.equal(isNonNegativeDecimal(9_999_999_999.99, 12, 2), true);
  assert.equal(isNonNegativeDecimal(-0.01, 12, 2), false);
  assert.equal(isNonNegativeDecimal(10_000_000_000, 12, 2), false);
  assert.equal(isNonNegativeDecimal(1.001, 12, 2), false);

  const customerCreate = read('src/app/api/customers/route.ts');
  assert.match(customerCreate, /creditLimit: z\.number\(\)\.refine\(\(value\) => isNonNegativeDecimal\(value, 12, 2\)/);
  assert.match(customerCreate, /d\.creditLimit !== 0 && !hasPermission\(auth\.user, 'sensitive\.customerDebt'\)/);

  const supplierRoute = read('src/app/api/suppliers/route.ts');
  assert.match(supplierRoute, /payableBalance: z\.number\(\)\.refine\(\(value\) => isNonNegativeDecimal\(value, 12, 2\)/);
  assert.match(supplierRoute, /payableBalance !== 0 && !hasPermission\(auth\.user, 'sensitive\.supplierDebt'\)/);
});

test('客户 PATCH 路由使用独立 phone/address 权限，并在写入前处理额度失败', () => {
  const customerPatch = read('src/app/api/customers/[id]/route.ts');
  assert.match(customerPatch, /buildCustomerSensitiveTextPatch\(body,\s*\{\s*customerPhone: hasPermission\(auth\.user, 'sensitive\.customerPhone'\),\s*customerAddress: hasPermission\(auth\.user, 'sensitive\.customerAddress'\),\s*\}\)/);
  assert.match(customerPatch, /validateCustomerCreditLimitPatch\([\s\S]*?hasPermission\(auth\.user, 'sensitive\.customerDebt'\)\s*\)/);
  assert.match(customerPatch, /if \(!creditLimitValidation\.ok\)[\s\S]*?status: creditLimitValidation\.status/);
  assert.match(customerPatch, /if \(creditLimitValidation\.creditLimit !== undefined\) data\.creditLimit = creditLimitValidation\.creditLimit/);
});
