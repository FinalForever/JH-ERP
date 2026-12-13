import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildCustomerCreatePayload, buildCustomerEditPayload } from '../src/lib/customer-form-payload';

const read = (path: string) => readFileSync(`${process.cwd()}/${path}`, 'utf8');

test('无 sensitive.customerDebt 权限的普通资料编辑不携带授信额度字段', () => {
  const payload = buildCustomerEditPayload({
    name: '  合成客户 A  ',
    contact: '王测试',
    phone: '13800000001',
    address: '合成地址',
    paymentTerms: '月结15天',
    remark: '普通资料更新',
  }, false);

  assert.deepEqual(payload, {
    name: '合成客户 A',
    contact: '王测试',
    phone: '13800000001',
    address: '合成地址',
    paymentTerms: '月结15天',
    remark: '普通资料更新',
  });
  assert.equal(Object.hasOwn(payload, 'creditLimit'), false);
});

test('有 sensitive.customerDebt 权限时编辑 payload 可更新授信额度', () => {
  const payload = buildCustomerEditPayload({
    name: '合成客户 A', contact: '', phone: '', address: '', creditLimit: '88.50', paymentTerms: '', remark: '',
  }, true);
  assert.equal(payload.creditLimit, 88.5);
});

test('无 sensitive.customerDebt 权限时新增 payload 不携带授信或期初欠款', () => {
  const payload = buildCustomerCreatePayload({
    name: '合成客户 B', phone: '', contact: '', address: '', creditLimit: '700', debtBalance: '250', paymentTerms: '', remark: '',
  }, false);
  assert.deepEqual(payload, {
    name: '合成客户 B', phone: '', contact: '', address: '', paymentTerms: '', remark: '',
  });
  assert.equal(Object.hasOwn(payload, 'creditLimit'), false);
  assert.equal(Object.hasOwn(payload, 'debtBalance'), false);
});

test('有 sensitive.customerDebt 权限时新增 payload 保留授权金额，服务端创建权限不变', () => {
  const payload = buildCustomerCreatePayload({
    name: '合成客户 C', phone: '', contact: '', address: '', creditLimit: '500.25', debtBalance: '-25.50', paymentTerms: '', remark: '',
  }, true);
  assert.equal(payload.creditLimit, 500.25);
  assert.equal(payload.debtBalance, -25.5);

  const createRoute = read('src/app/api/customers/route.ts');
  assert.match(createRoute, /d\.creditLimit !== 0 && !hasPermission\(auth\.user, 'sensitive\.customerDebt'\)/);
  assert.match(createRoute, /d\.debtBalance !== 0 && auth\.user\.role !== UserRole\.ADMIN && auth\.user\.permissions\?\.\['sensitive\.customerDebt'\] !== true/);
});

test('客户界面按权限隐藏敏感输入，PATCH 使用权限安全的 payload helper', () => {
  const customersView = read('src/components/modules/CustomersView.tsx');
  const workspace = read('src/components/ErpWorkspace.tsx');
  assert.match(customersView, /currentUser\.permissions\?\.\['sensitive\.customerDebt'\] === true/);
  assert.match(customersView, /\{canEditCustomerDebt && \([\s\S]*授信额度 \(0=不限\)[\s\S]*期初欠款/);
  assert.match(customersView, /buildCustomerEditPayload\(editCustomer, canEditCustomerDebt\)/);
  assert.match(customersView, /buildCustomerCreatePayload\(newForm, canEditCustomerDebt\)/);
  assert.match(workspace, /<CustomersView currentUser=\{currentUser\} settings=\{settings\} \/>/);
});

test('客户 PATCH 无权额度不进入数据库更新对象，仍独立校验其他 PATCH 字段', () => {
  const customerPatch = read('src/app/api/customers/[id]/route.ts');
  assert.match(customerPatch, /if \(creditLimitValidation\.creditLimit !== undefined\) data\.creditLimit = creditLimitValidation\.creditLimit/);
  assert.match(customerPatch, /Object\.assign\(data, buildCustomerSensitiveTextPatch/);
  assert.match(customerPatch, /body\.paymentTerms !== undefined/);
});
