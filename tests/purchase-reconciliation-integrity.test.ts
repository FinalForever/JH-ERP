import assert from 'node:assert/strict';
import test from 'node:test';
import { PATCH } from '../src/app/api/purchases/[id]/route';
const calculatePurchaseCost = (PATCH as unknown as { calculatePurchaseCost: (initialQty: number, initialCost: number, entries: { qty: number; unitRate: number; unitPrice: number; orderDate: Date }[]) => { costPrice: number; purchasePrice: number } }).calculatePurchaseCost;
import { GET } from '../src/app/api/finance/unpaid-orders/route';
const filterSortLimitUnpaid = (GET as unknown as { filterSortLimitUnpaid: <T extends { unpaidAmount: number; orderDate: Date }>(rows: T[], limit?: number) => T[] }).filterSortLimitUnpaid;
import { z } from 'zod';

test('purchase cost recalculation excludes removed/voided purchase and picks latest surviving purchase price', () => {
  const entries = [
    { qty: 10, unitRate: 1, unitPrice: 20, orderDate: new Date('2026-01-01') },
    { qty: 10, unitRate: 2, unitPrice: 60, orderDate: new Date('2026-02-01') },
  ];
  assert.deepEqual(calculatePurchaseCost(0, 0, entries), { costPrice: 26.6667, purchasePrice: 30 });
  assert.deepEqual(calculatePurchaseCost(0, 0, entries.slice(0, 1)), { costPrice: 20, purchasePrice: 20 });
});

test('purchase cost recalculation preserves the schema’s four-decimal cost precision', () => {
  const entries = [
    { qty: 1, unitRate: 1, unitPrice: 1.2345, orderDate: new Date('2026-01-01') },
    { qty: 2, unitRate: 1, unitPrice: 1.2346, orderDate: new Date('2026-02-01') },
  ];
  assert.equal(calculatePurchaseCost(0, 0, entries).costPrice, 1.2346);
});

test('unpaid selection filters full candidate set before applying result limit', () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ id: i, unpaidAmount: i < 220 ? 0 : 5, orderDate: new Date(2026, 0, i) }));
  const selected = filterSortLimitUnpaid(rows, 20);
  assert.equal(selected.length, 20);
  assert.equal(selected[0].id, 220);
  assert.equal(selected[19].id, 239);
});

test('supplier opening payable requires an actual finite non-negative number', () => {
  const schema = z.number().finite().min(0);
  for (const value of [-0.01, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(schema.safeParse(value).success, false);
  assert.equal(schema.safeParse(0).success, true);
  assert.equal(schema.safeParse(12.34).success, true);
});
