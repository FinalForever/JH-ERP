import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { calculatePurchaseInventoryPosting } from '../src/lib/purchase-inventory';
import { hasForbiddenNegativeStock } from '../src/lib/product-stock-validation';

test('purchase weighted costs retain four decimal places for divided-unit prices', () => {
  const post = calculatePurchaseInventoryPosting({ beforeQty: 3, currentCost: 1.3333, qty: 1, unitRate: 3, unitPrice: 1 });
  assert.equal(post.unitBasePrice, 0.3333);
  assert.equal(post.weightedCost, 0.8333);
});

test('purchase reversal/edit stock guard respects allow-negative setting', () => {
  assert.equal(hasForbiddenNegativeStock([-0.01], false), true);
  assert.equal(hasForbiddenNegativeStock([0], false), false);
  assert.equal(hasForbiddenNegativeStock([-5], true), false);
});

test('purchase supplier selection searches and pages through the API without choosing a default', () => {
  const source = readFileSync(new URL('../src/components/modules/PurchasesView.tsx', import.meta.url), 'utf8');
  // v2.2.00：供应商基础数据加载接入 AbortSignal，fetch 带 { signal }
  assert.match(source, /fetch\('\/api\/suppliers\?page=1&pageSize=100', \{ signal \}\)/);
  assert.match(source, /params\.set\('q', q\.trim\(\)\)/);
  assert.match(source, /loadEditorSuppliers\(editorSupplierQ, editorSupplierPage \+ 1\)/);
  assert.match(source, /loadEditorSuppliers\(editorSupplierQ, editorSupplierPage - 1\)/);
  assert.match(source, /<option value="">-- 请选择供应商 --<\/option>/);
  assert.match(source, /setSupplierId\(''\)/);
  assert.doesNotMatch(source, /setSupplierId\(supList\[0\]\.id\)/);
});
