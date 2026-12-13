import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const routeSource = readFileSync(path.join(process.cwd(), 'src/app/api/customers/import/route.ts'), 'utf8');
const helperSource = routeSource.slice(routeSource.indexOf('type ImportSensitivePermissions'), routeSource.indexOf('function cellText'));
const helperJs = ts.transpileModule(helperSource, { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 } }).outputText
  .replace(/^Object\.defineProperty\(exports,.*\n/gm, '')
  .replace(/^exports\.[^\n]+\n/gm, '');
const { buildCustomerImportUpdatePatch, customerImportPermissionErrors } = new Function(`${helperJs}\nreturn { buildCustomerImportUpdatePatch, customerImportPermissionErrors };`)() as {
  buildCustomerImportUpdatePatch: (values: Record<string, string>, creditLimit: number, provided: boolean, permissions: { customerDebt: boolean; customerPhone: boolean; customerAddress: boolean }) => Record<string, string | number>;
  customerImportPermissionErrors: (rowNo: number, openingDebt: number, creditLimitProvided: boolean, permissions: { customerDebt: boolean; customerPhone: boolean; customerAddress: boolean }) => string[];
};

test('非零欠款在 PENDING/重复 update 分支前检查权限，错误会整批提前返回', () => {
  assert.deepEqual(customerImportPermissionErrors(4, 12.5, false, {
    customerDebt: false, customerPhone: false, customerAddress: false,
  }), ['第 4 行填写了期初欠款，但当前账号没有「客户欠款」权限']);
  assert.deepEqual(customerImportPermissionErrors(4, 0, false, {
    customerDebt: false, customerPhone: false, customerAddress: false,
  }), []);
  assert.deepEqual(customerImportPermissionErrors(4, 0, true, {
    customerDebt: false, customerPhone: false, customerAddress: false,
  }), ['第 4 行填写了授信额度，但当前账号没有「客户欠款」权限'], '显式授信 0 也不能清空既有额度或绕过整表授权');
  const checkAt = routeSource.indexOf('rowErrors.push(...customerImportPermissionErrors(r, openingDebt, creditLimitProvided, importPermissions))');
  const pendingAt = routeSource.indexOf("if (existingId === 'PENDING')");
  assert.ok(checkAt >= 0 && checkAt < pendingAt, '欠款权限检查必须早于重复 PENDING 分支');
  assert.ok(routeSource.indexOf('if (rowErrors.length)') > pendingAt, '全部 rowErrors 必须在事务写入前统一阻断');
});

test('授信额度无 customerDebt 权限时不写入，包括显式 0；授权时保留更新行为', () => {
  const values = { contact: '', phone: '', address: '', remark: '', paymentTerms: '' };
  const permissions = { customerDebt: false, customerPhone: false, customerAddress: false };
  assert.deepEqual(buildCustomerImportUpdatePatch(values, 0, true, permissions), {});
  assert.deepEqual(buildCustomerImportUpdatePatch(values, 88, true, {
    ...permissions, customerDebt: true,
  }), { creditLimit: 88 });
});

test('更新文本字段分别按 customerPhone/customerAddress 隔离，授权值写入且空值不清空', () => {
  const values = { contact: '联系人', phone: '123', address: '街道', remark: '备注', paymentTerms: '月结' };
  assert.deepEqual(buildCustomerImportUpdatePatch(values, 0, false, {
    customerDebt: false, customerPhone: false, customerAddress: false,
  }), { paymentTerms: '月结' });
  assert.deepEqual(buildCustomerImportUpdatePatch(values, 0, false, {
    customerDebt: false, customerPhone: true, customerAddress: false,
  }), { contact: '联系人', phone: '123', paymentTerms: '月结' });
  assert.deepEqual(buildCustomerImportUpdatePatch(values, 0, false, {
    customerDebt: false, customerPhone: false, customerAddress: true,
  }), { address: '街道', remark: '备注', paymentTerms: '月结' });
  assert.deepEqual(buildCustomerImportUpdatePatch(values, 0, false, {
    customerDebt: false, customerPhone: true, customerAddress: true,
  }), { contact: '联系人', phone: '123', address: '街道', remark: '备注', paymentTerms: '月结' });
  assert.deepEqual(buildCustomerImportUpdatePatch({ contact: '', phone: '', address: '', remark: '', paymentTerms: '' }, 5, false, {
    customerDebt: true, customerPhone: true, customerAddress: true,
  }), {}, '未提供文本/授信值时继续保留已有值');
});

test('skip 模式仍跳过重复客户；已存在客户的期初欠款仅告警、不应用到更新补丁', () => {
  const pendingStart = routeSource.indexOf("if (existingId === 'PENDING')");
  const existingStart = routeSource.indexOf('if (existingId) {', pendingStart);
  const existingBlock = routeSource.slice(existingStart, routeSource.indexOf("if (openingDebt !== 0) {", existingStart));
  assert.match(existingBlock, /if \(duplicateMode === 'update'\)[\s\S]*?toUpdateMap\.set\(existingId/);
  assert.match(existingBlock, /else\s*\{\s*skipped\+\+;\s*\}/);
  assert.match(routeSource, /openingDebt !== 0\) warnings\.push\([^\n]*本次未改动其欠款/);
  assert.match(routeSource, /debtBalance: 0,/);
  assert.match(routeSource, /if \(openingDebt !== 0\) \{\s*openingDebtByName\.set/);
});
