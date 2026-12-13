import assert from 'node:assert/strict';
import test from 'node:test';
import { GET } from '../src/app/api/finance/unpaid-orders/route';

const helpers = GET as unknown as {
  parseUnpaidOrderKind: (value: string | null) => 'PAYMENT' | 'RECEIPT' | null;
  unpaidOrderPermission: (kind: 'PAYMENT' | 'RECEIPT') => 'finance.pay' | 'finance.collect';
};

test('PAYMENT requires only finance.pay and RECEIPT requires only finance.collect', () => {
  const cases = [
    { kind: 'PAYMENT' as const, granted: ['finance.pay'], denied: ['finance.collect'] },
    { kind: 'RECEIPT' as const, granted: ['finance.collect'], denied: ['finance.pay'] },
  ];
  for (const { kind, granted, denied } of cases) {
    const required = helpers.unpaidOrderPermission(kind);
    assert.ok(granted.includes(required));
    assert.ok(!denied.includes(required));
  }
});

test('a user with both permissions is independently authorized for both kinds', () => {
  const permissions = new Set(['finance.pay', 'finance.collect']);
  assert.ok(permissions.has(helpers.unpaidOrderPermission('PAYMENT')));
  assert.ok(permissions.has(helpers.unpaidOrderPermission('RECEIPT')));
});

test('unknown and missing kind are rejected rather than defaulted to a query branch', () => {
  assert.equal(helpers.parseUnpaidOrderKind('OTHER'), null);
  assert.equal(helpers.parseUnpaidOrderKind(null), null);
});

test('kind authorization precedes tenant/query access and each kind selects its own order model', () => {
  const source = require('node:fs').readFileSync('src/app/api/finance/unpaid-orders/route.ts', 'utf8') as string;
  const handler = source.slice(source.indexOf('export async function GET'));
  assert.ok(handler.indexOf('if (!kind)') < handler.indexOf('requirePermission(auth.user, unpaidOrderPermission(kind))'));
  assert.ok(handler.indexOf('requirePermission(auth.user, unpaidOrderPermission(kind))') < handler.indexOf('enterTenantSchema'));
  assert.ok(handler.indexOf('requirePermission(auth.user, unpaidOrderPermission(kind))') < handler.indexOf('prisma.paymentAllocation.findMany'));
  const receiptBranch = handler.slice(handler.indexOf("if (kind === 'RECEIPT')"), handler.indexOf('} else {'));
  const paymentBranch = handler.slice(handler.indexOf('} else {', handler.indexOf("if (kind === 'RECEIPT')")));
  assert.match(receiptBranch, /prisma\.salesOrder\.findMany/);
  assert.match(paymentBranch, /prisma\.purchaseOrder\.findMany/);
  assert.match(receiptBranch, /receivableAmount/);
  assert.match(paymentBranch, /payableAmount/);
});
