import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const purchaseApi = readFileSync('src/app/api/purchases/route.ts', 'utf8');
const purchaseDetailApi = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');
const productImportApi = readFileSync('src/app/api/products/import/route.ts', 'utf8');
const schema = readFileSync('prisma/schema.prisma', 'utf8');

test('purchase lines persist pre-receipt quantity and cost/price snapshots on create and edit', () => {
  for (const source of [purchaseApi, purchaseDetailApi]) {
    assert.match(source, /inventoryQtyBefore:\s*beforeQty/);
    assert.match(source, /stockCostBefore:\s*oldCost|stockCostBefore:\s*currentCost/);
    assert.match(source, /purchasePriceBefore:/);
  }
  assert.match(schema, /inventoryQtyBefore\s+Decimal\?\s+@map\("inventory_qty_before"\)/);
  assert.match(schema, /stockCostBefore\s+Decimal\?\s+@map\("stock_cost_before"\)/);
  assert.match(schema, /purchasePriceBefore\s+Decimal\?\s+@map\("purchase_price_before"\)/);
});

test('purchase edits and voids validate the inventory-log tail and restore the pre-receipt cost', () => {
  assert.equal((purchaseDetailApi.match(/buildPurchaseRollbackPlans\(tx, existing\.id, existing\.items\)/g) || []).length, 2);
  assert.match(purchaseDetailApi, /createdAt:\s*\{\s*gte:\s*latestSourceAt\s*\}/);
  assert.match(purchaseDetailApi, /bizId:\s*\{\s*not:\s*orderId\s*\}/);
  assert.match(purchaseDetailApi, /已有后续库存流水/);
  assert.match(purchaseDetailApi, /入库前库存不为零且没有成本快照/);
  assert.match(purchaseDetailApi, /initialCost:\s*plan\.costBefore/);
  assert.match(purchaseDetailApi, /costPrice:\s*plan\.costBefore/);
});

test('product import serializes stock overwrite with business inventory writes', () => {
  // v2.1.81：改为一次按 id 升序批量锁 products，再批量锁 product_variants（不再逐行 FOR UPDATE）
  assert.match(productImportApi, /const lockedProductIds = await lockProducts\(tx, \[\.\.\.toUpdateList\.map\(\(item\) => item\.id\), \.\.\.multiExistingIds\.values\(\)\]\)/);
  assert.match(productImportApi, /await lockProductVariants\(tx, existingVariants\.map\(\(variant\) => variant\.id\)\)/);
});
