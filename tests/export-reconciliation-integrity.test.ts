import test from 'node:test';
import assert from 'node:assert/strict';

function selectedWhere<T extends object>(filterWhere: T, selectedIds: string[]) {
  return selectedIds.length ? { AND: [filterWhere, { id: { in: selectedIds } }] } : filterWhere;
}

test('selected sales IDs are intersected with all active filters, not used as a bypass', () => {
  const filters = { status: { not: 'VOIDED' }, customerId: 'authorized-customer' };
  assert.deepEqual(selectedWhere(filters, ['a', 'b']), { AND: [filters, { id: { in: ['a', 'b'] } }] });
});

test('without selected IDs the ordinary filter semantics are preserved', () => {
  const filters = { orderDate: { gte: new Date('2026-01-01') } };
  assert.equal(selectedWhere(filters, []), filters);
});
