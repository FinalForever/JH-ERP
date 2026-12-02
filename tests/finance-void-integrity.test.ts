import test from 'node:test';
import assert from 'node:assert/strict';

type FlowType = 'CUSTOMER_RECEIPT' | 'SUPPLIER_PAYMENT' | 'OTHER_IN' | 'OTHER_OUT' | 'SALE_RECEIPT' | 'SALE_REFUND' | 'PURCHASE_PAYMENT' | 'TRANSFER';
type Direction = 'IN' | 'OUT';
function reverseBalance(type: FlowType, direction: Direction, balance: number, amount: number): number {
  const expected: Partial<Record<FlowType, Direction>> = { CUSTOMER_RECEIPT: 'IN', SUPPLIER_PAYMENT: 'OUT', OTHER_IN: 'IN', OTHER_OUT: 'OUT' };
  if (!(type in expected)) throw new Error('unsupported');
  if (expected[type] !== direction) throw new Error('direction mismatch');
  const result = Math.round((balance + (direction === 'OUT' ? amount : -amount)) * 100) / 100;
  if (!Number.isFinite(result) || result < 0) throw new Error('negative balance');
  return result;
}
type PairFlow = { type: FlowType; direction: Direction; status: 'COMPLETED' | 'VOIDED'; account: string; amount: number };
function validPair(flows: PairFlow[]): boolean {
  const out = flows.filter((f) => f.type === 'TRANSFER' && f.direction === 'OUT' && f.status === 'COMPLETED');
  const incoming = flows.filter((f) => f.type === 'TRANSFER' && f.direction === 'IN' && f.status === 'COMPLETED');
  return flows.length === 2 && out.length === 1 && incoming.length === 1 && out[0].account !== incoming[0].account && Math.round(out[0].amount * 100) === Math.round(incoming[0].amount * 100);
}

test('supported void direction table reverses cash impacts correctly', () => {
  assert.equal(reverseBalance('CUSTOMER_RECEIPT', 'IN', 30, 12), 18);
  assert.equal(reverseBalance('OTHER_IN', 'IN', 30, 12), 18);
  assert.equal(reverseBalance('SUPPLIER_PAYMENT', 'OUT', 30, 12), 42);
  assert.equal(reverseBalance('OTHER_OUT', 'OUT', 30, 12), 42);
  assert.throws(() => reverseBalance('OTHER_OUT', 'IN', 30, 12), /direction mismatch/);
  for (const type of ['SALE_RECEIPT', 'SALE_REFUND', 'PURCHASE_PAYMENT', 'TRANSFER'] as const) assert.throws(() => reverseBalance(type, 'OUT', 30, 12), /unsupported/);
});

test('transfer pair invariant requires exactly one completed OUT and IN, distinct accounts and equal cents', () => {
  const out: PairFlow = { type: 'TRANSFER', direction: 'OUT', status: 'COMPLETED', account: 'a', amount: 10.25 };
  const incoming: PairFlow = { type: 'TRANSFER', direction: 'IN', status: 'COMPLETED', account: 'b', amount: 10.25 };
  assert.equal(validPair([out, incoming]), true);
  assert.equal(validPair([out]), false);
  assert.equal(validPair([out, incoming, incoming]), false);
  assert.equal(validPair([out, { ...incoming, amount: 10.24 }]), false);
  assert.equal(validPair([out, { ...incoming, account: 'a' }]), false);
  assert.equal(validPair([out, { ...incoming, status: 'VOIDED' }]), false);
});

test('reversing an inbound flow is refused if the balance would become negative', () => {
  assert.equal(reverseBalance('OTHER_IN', 'IN', 12, 12), 0);
  assert.throws(() => reverseBalance('OTHER_IN', 'IN', 11.99, 12), /negative balance/);
});
