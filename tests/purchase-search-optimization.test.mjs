import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildPurchaseSearchWhere } from '../src/lib/purchase-search.mjs';

const purchaseRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');

function fieldNames(where) {
  return where.OR.map((condition) => Object.keys(condition)[0]);
}

test('purchase search preserves order, supplier snapshot, item snapshot, and authorized remark branches', () => {
  const where = buildPurchaseSearchWhere('  needle  ', true);
  assert.deepEqual(fieldNames(where), ['orderNo', 'supplierName', 'remark', 'items']);
  assert.deepEqual(where.OR[0], { orderNo: { contains: 'needle', mode: 'insensitive' } });
  assert.deepEqual(where.OR[1], { supplierName: { contains: 'needle', mode: 'insensitive' } });
  assert.deepEqual(where.OR[2], { remark: { contains: 'needle', mode: 'insensitive' } });
  assert.deepEqual(where.OR[3], { items: { some: { productName: { contains: 'needle', mode: 'insensitive' } } } });
});

test('purchase remark is excluded from search when sensitive remark permission is absent', () => {
  const where = buildPurchaseSearchWhere('needle', false);
  assert.deepEqual(fieldNames(where), ['orderNo', 'supplierName', 'items']);
  assert.equal(JSON.stringify(where).includes('remark'), false);
});

test('purchase route materializes encrypted matches once and reuses exact IDs for count, aggregate, and page', () => {
  assert.match(purchaseRoute, /stripEncryptedWhere\('PurchaseOrder', where\)/);
  assert.match(purchaseRoute, /collectWhereSelect\('PurchaseOrder', where\)/);
  assert.match(purchaseRoute, /matchesDecryptedWhere\('PurchaseOrder', row as unknown as Record<string, unknown>, where\)/);
  assert.match(purchaseRoute, /matchedTotal = matchedIds\.length/);
  assert.match(purchaseRoute, /matchedTotal === undefined \? prisma\.purchaseOrder\.count\(\{ where: queryWhere \}\)/);
  assert.match(purchaseRoute, /prisma\.purchaseOrder\.aggregate\(\{\s*where: queryWhere/);
  assert.match(purchaseRoute, /orderBy: \[\{ orderDate: 'desc' \}, \{ createdAt: 'desc' \}, \{ id: 'asc' \}\]/);
});
