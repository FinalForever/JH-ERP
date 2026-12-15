import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hashPurchaseReturnIntent, isValidIdempotencyKey, normalizePurchaseReturnIntent } from '../src/lib/purchase-return-idempotency';

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
function compute(lines: { qty: number; unitPrice: number }[], payable: number, debt: { orderId: string; unpaid: number }[]) {
  const total = round2(lines.reduce((sum, line) => sum + round2(line.qty * line.unitPrice), 0));
  const offset = round2(Math.min(total, Math.max(0, payable)));
  let remaining = offset;
  const allocations: { orderId: string; amount: number }[] = [];
  for (const order of debt) {
    const amount = round2(Math.min(remaining, order.unpaid));
    if (amount > 0) allocations.push({ orderId: order.orderId, amount });
    remaining = round2(remaining - amount);
    if (!remaining) break;
  }
  return { total, offset, cashRefundAmount: round2(total - offset), allocations };
}

test('calculates source-price return total and allocates debt FIFO while refunding excess', () => {
  assert.deepEqual(
    compute([{ qty: 2, unitPrice: 10.25 }, { qty: 1, unitPrice: 5 }], 19, [{ orderId: 'old', unpaid: 8 }, { orderId: 'new', unpaid: 4 }]),
    { total: 25.5, offset: 19, cashRefundAmount: 6.5, allocations: [{ orderId: 'old', amount: 8 }, { orderId: 'new', amount: 4 }] },
  );
});

test('opening-debt offset is retained without over-allocating purchase orders', () => {
  assert.deepEqual(
    compute([{ qty: 3, unitPrice: 10 }], 25, [{ orderId: 'po', unpaid: 15 }]),
    { total: 30, offset: 25, cashRefundAmount: 5, allocations: [{ orderId: 'po', amount: 15 }] },
  );
});

test('normalizes item order and hashes the semantic request payload', () => {
  const first = {
    sourcePurchaseOrderId: 'source-1', accountId: 'account-1', remark: '  damaged goods  ',
    items: [{ sourcePurchaseOrderItemId: 'line-b', qty: 2 }, { sourcePurchaseOrderItemId: 'line-a', qty: 1.25 }],
  };
  const reordered = { ...first, items: [...first.items].reverse(), remark: 'damaged goods' };
  assert.deepEqual(normalizePurchaseReturnIntent(first), normalizePurchaseReturnIntent(reordered));
  assert.equal(hashPurchaseReturnIntent(first), hashPurchaseReturnIntent(reordered));
  assert.notEqual(hashPurchaseReturnIntent(first), hashPurchaseReturnIntent({ ...first, items: [{ ...first.items[0], qty: 3 }, first.items[1]] }));
});

test('validates retry-safe idempotency keys', () => {
  assert.equal(isValidIdempotencyKey('a3b1c5d7-e9f1-4a22-8b44-0123456789ab'), true);
  assert.equal(isValidIdempotencyKey('short'), false);
  assert.equal(isValidIdempotencyKey('contains spaces 1234567890123456'), false);
});

test('source purchase order edits and voids remain guarded while valid returns exist', () => {
  const source = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');
  assert.match(source, /purchaseReturn\.count\(\{ where: \{ sourcePurchaseOrderId: existing\.id, status: \{ not: OrderStatus\.VOIDED \} \} \}\)/);
  assert.equal((source.match(/已有有效退货/g) || []).length, 2);
});

test('returns reject duplicate lines and excess quantity and store a unique idempotency key', () => {
  const api = readFileSync('src/app/api/purchases/returns/route.ts', 'utf8');
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  assert.match(api, /同一来源商品不能重复填写/);
  assert.match(api, /退货数量最多支持两位小数/);
  assert.match(api, /退货数量超过可退数量/);
  assert.match(api, /Idempotency-Key/);
  assert.match(api, /idempotencyKey/);
  assert.match(api, /requestHash/);
  assert.match(schema, /idempotencyKey\s+String\?\s+@unique\s+@map\("idempotency_key"\)/);
});

test('purchase return locks purchase orders before supplier and uses stable ID ordering', () => {
  const api = readFileSync('src/app/api/purchases/returns/route.ts', 'utf8');
  const lockOrderIndex = api.indexOf('const purchaseOrderIds = [...new Set([data.sourcePurchaseOrderId');
  const poLockIndex = api.indexOf('SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE');
  // v2.1.90：锁供应商时一并读 is_active（软删除供应商不能退货）
  const supplierLockIndex = api.indexOf('SELECT id, payable_balance::float8 AS payable_balance, is_active FROM suppliers');
  assert.ok(lockOrderIndex >= 0 && poLockIndex > lockOrderIndex && supplierLockIndex > poLockIndex);
  assert.match(api, /\.sort\(\)/);
});

test('refund flow is linked to the return and void locates it by the foreign key', () => {
  const createApi = readFileSync('src/app/api/purchases/returns/route.ts', 'utf8');
  const voidApi = readFileSync('src/app/api/purchases/returns/[id]/route.ts', 'utf8');
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  assert.match(createApi, /purchaseReturnId: created\.id/);
  assert.match(voidApi, /findUnique\(\{ where: \{ purchaseReturnId: order\.id \}/);
  assert.doesNotMatch(voidApi, /remark:\s*\{\s*contains:/);
  assert.match(schema, /purchaseReturnId String\?\s+@unique @map\("purchase_return_id"\)/);
});

test('purchase return detail and both void response paths apply role serialization', () => {
  const route = readFileSync('src/app/api/purchases/returns/[id]/route.ts', 'utf8');
  assert.match(route, /import \{ PURCHASE_SERIALIZATION_OPTIONS, serializeForRole \} from '\@\/lib\/security'/);
  const getRoute = route.slice(route.indexOf('export async function GET'), route.indexOf('export async function PATCH'));
  // v2.1.91：详情同时补展示字段（returnAmount / supplierName / sourceOrderNo / totalQty）
  assert.match(getRoute, /serializeForRole\(withReturnDisplayFields\(order\), auth\.user\.role, auth\.user\.permissions, PURCHASE_SERIALIZATION_OPTIONS\)/);
  const patchRoute = route.slice(route.indexOf('export async function PATCH'));
  assert.match(patchRoute, /serializeForRole\(result\.order, auth\.user\.role, auth\.user\.permissions, PURCHASE_SERIALIZATION_OPTIONS\)/);
  assert.match(patchRoute, /if \(order\.status === OrderStatus\.VOIDED\) return \{ order, replayed: true as const \}/);
});
