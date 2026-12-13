import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(`${process.cwd()}/mobile/app/src/pages/Parties.tsx`, 'utf8');
const helperStart = source.indexOf('export function buildCustomerEditorPayload');
const helperEnd = source.indexOf('/** 客户价格类型标签', helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, '移动端 party payload helpers must be present');
const helperSource = source.slice(helperStart, helperEnd).replace(/^export\s+/gm, '');
const helperJavaScript = ts.transpileModule(helperSource, {
  compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 },
}).outputText;
const { buildCustomerEditorPayload, buildSupplierEditorPayload } = new Function(
  `${helperJavaScript}\nreturn { buildCustomerEditorPayload, buildSupplierEditorPayload };`,
)() as {
  buildCustomerEditorPayload: (form: { name: string; phone: string; contact: string; address: string; creditLimit: number; debtBalance: number; paymentTerms: string; remark: string }, canEditDebt: boolean, isNew: boolean) => Record<string, unknown>;
  buildSupplierEditorPayload: (form: { name: string; phone: string; contact: string; address: string; payableBalance: number; remark: string }, canEditDebt: boolean, isNew: boolean) => Record<string, unknown>;
};

const customer = { name: ' 客户 ', phone: '', contact: '联系人', address: '', creditLimit: 123, debtBalance: 45, paymentTerms: '', remark: '' };
const supplier = { name: ' 供应商 ', phone: '', contact: '', address: '', payableBalance: 67, remark: '' };

test('客户敏感金额字段按 sensitive.customerDebt 显示并组装 payload', () => {
  assert.match(source, /can\('sensitive\.customerDebt'\) \? <Field label="信用额度"/);
  assert.match(source, /!id && can\('sensitive\.customerDebt'\).*期初欠款/s);
  assert.deepEqual(buildCustomerEditorPayload(customer, false, true), {
    name: '客户', phone: null, contact: '联系人', address: null, paymentTerms: null, remark: null,
  });
  assert.deepEqual(buildCustomerEditorPayload(customer, true, true), {
    name: '客户', phone: null, contact: '联系人', address: null, paymentTerms: null, remark: null, creditLimit: 123, debtBalance: 45,
  });
  assert.deepEqual(buildCustomerEditorPayload(customer, false, false), {
    name: '客户', phone: null, contact: '联系人', address: null, paymentTerms: null, remark: null,
  });
  assert.deepEqual(buildCustomerEditorPayload(customer, true, false), {
    name: '客户', phone: null, contact: '联系人', address: null, paymentTerms: null, remark: null, creditLimit: 123,
  });
});

test('供应商应付字段按 sensitive.supplierDebt 显示，普通资料提交不含余额', () => {
  assert.match(source, /can\('sensitive\.supplierDebt'\) \? \(id \? <Field label="应付欠款"/);
  assert.deepEqual(buildSupplierEditorPayload(supplier, false, false), {
    name: '供应商', phone: null, contact: null, address: null, remark: null,
  });
  assert.deepEqual(buildSupplierEditorPayload(supplier, true, false), {
    name: '供应商', phone: null, contact: null, address: null, remark: null,
  });
  assert.deepEqual(buildSupplierEditorPayload(supplier, false, true), {
    name: '供应商', phone: null, contact: null, address: null, remark: null,
  });
  assert.deepEqual(buildSupplierEditorPayload(supplier, true, true), {
    name: '供应商', phone: null, contact: null, address: null, remark: null, payableBalance: 67,
  });
});
