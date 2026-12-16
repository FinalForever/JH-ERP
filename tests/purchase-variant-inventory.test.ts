import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { calculatePurchaseInventoryPosting } from '../src/lib/purchase-inventory';

const purchaseEditor = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');
const purchaseCreateRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');
const purchaseDetailRoute = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');
const salesEditor = readFileSync('src/components/modules/SalesOrderEditor.tsx', 'utf8');

test('multi-spec purchase selection submits the exact variant and restores it when editing', () => {
  assert.match(purchaseEditor, /variantId: r\.variantId/);
  assert.match(purchaseEditor, /variantId: it\.variantId \|\| null/);
  assert.match(purchaseEditor, /hasMultiSpec: Boolean\(it\.product\?\.hasMultiSpec\)/);
  assert.match(purchaseEditor, /variantPicker\?\.rowIdx === idx && variantPicker\.product\.id === prod\.id/);
  assert.match(purchaseEditor, /applyProductToRow\(idx, prod, v\)/);
  assert.match(purchaseEditor, /-- 选择具体规格 --/);
  assert.match(purchaseEditor, /多规格商品，请先选择具体规格\/型号/);
});

test('purchase API validates variant ownership and writes variant-scoped stock logs', () => {
  assert.match(purchaseCreateRoute, /product\.hasMultiSpec && !row\.variantId/);
  assert.match(purchaseCreateRoute, /variants\.get\(row\.variantId\)\?\.productId !== row\.productId/);
  assert.match(purchaseCreateRoute, /variantId: row\.variantId \|\| null/);
  assert.match(purchaseCreateRoute, /tx\.productVariant\.update\(\{ where: \{ id: item\.variantId \}/);
  assert.match(purchaseCreateRoute, /variantId: item\.variantId,[\s\S]*?changeQty: addQty/);
  assert.match(purchaseCreateRoute, /calculatePurchaseInventoryPosting\(/);
  assert.match(purchaseDetailRoute, /variantId: row\.variantId \|\| null/);
  assert.match(purchaseDetailRoute, /multi && !row\.variantId/);
  assert.match(purchaseDetailRoute, /spec: variant\?\.specName/);
  assert.match(purchaseDetailRoute, /variants: \{ orderBy: \[\{ sortOrder: 'asc' \}/);
});

test('purchase unit dropdown restores saved conversions, submits unitRate, and validates configured units on create/edit', () => {
  assert.match(purchaseEditor, /getProductOrderUnitOptions\(prod, variant, settings\?\.enableMultiUnit/);
  assert.match(purchaseEditor, /buildPurchaseRowUnitOptions\(it\.product, it\.variantId, it\.unit \|\| '件', Number\(it\.unitRate \|\| 1\)/);
  assert.match(purchaseEditor, /unitRate: Number\(r\.unitRate \|\| 1\)/);
  assert.match(purchaseEditor, /aria-label=\{`第 \$\{idx \+ 1\} 行进货单位`\}/);
  assert.match(purchaseEditor, /unit: option\.unit, unitRate: option\.rate/);
  assert.match(purchaseCreateRoute, /assertConfiguredOrderUnit\(unitProduct, unitVariant, row\.unit, row\.unitRate/);
  assert.match(purchaseDetailRoute, /assertConfiguredOrderUnit\([\s\S]*?oldUnitLine \? \{ unit: oldUnitLine\.unit, rate: Number\(oldUnitLine\.unitRate \|\| 1\) \}/);
  // v2.1.93：行金额先算成局部变量再过 Decimal(12,2) 上限断言（见 tests/v2.1.93-*.test.ts）
  assert.match(purchaseCreateRoute, /const amount = round2\(row\.qty \* row\.unitPrice\);\s*\n\s*assertLineAmountWithinLimit\(amount, idx \+ 1\);/);
  assert.match(purchaseCreateRoute, /calculatePurchaseInventoryPosting\(\{ beforeQty:[\s\S]*?unitRate: item\.unitRate, unitPrice: item\.unitPrice \}/);
  assert.match(purchaseDetailRoute, /const addQty = round2\(item\.qty \* item\.unitRate\)/);
  assert.match(purchaseDetailRoute, /calculatePurchaseInventoryPosting\(/);
});

test('sales, return and quote keep the shared repeated multi-spec selection flow', () => {
  assert.match(salesEditor, /useState<'SALE' \| 'RETURN' \| 'QUOTE'>/);
  assert.match(salesEditor, /\['SALE', 'RETURN', 'QUOTE'\] as const/);
  assert.match(salesEditor, /function applyProductToRow\(/);
  assert.match(salesEditor, /productId: prod\.id/);
  assert.match(salesEditor, /findScannedDuplicateSalesRowIndex\(prev, idx, prod, searchInput, settings\.mergeSameProductOnScan\)/);
});

test('one variant receives sequential weighted-cost postings with purchase-unit conversion', () => {
  const first = calculatePurchaseInventoryPosting({
    beforeQty: 10,
    currentCost: 20,
    qty: 10,
    unitRate: 1,
    unitPrice: 40,
  });
  assert.deepEqual(first, {
    beforeQty: 10,
    addQty: 10,
    afterQty: 20,
    unitBasePrice: 40,
    weightedCost: 30,
  });

  const second = calculatePurchaseInventoryPosting({
    beforeQty: first.afterQty,
    currentCost: first.weightedCost,
    qty: 2,
    unitRate: 6,
    unitPrice: 144,
  });
  assert.deepEqual(second, {
    beforeQty: 20,
    addQty: 12,
    afterQty: 32,
    unitBasePrice: 24,
    weightedCost: 27.75,
  });
});

test('different variants keep independent stock and costs, with first-stock cost initialized from the receipt', () => {
  const blueVariant = calculatePurchaseInventoryPosting({
    beforeQty: 5,
    currentCost: 8,
    qty: 2,
    unitRate: 1,
    unitPrice: 20,
  });
  const newVariant = calculatePurchaseInventoryPosting({
    beforeQty: 0,
    currentCost: 0,
    qty: 1,
    unitRate: 12,
    unitPrice: 120,
  });

  assert.deepEqual(blueVariant, {
    beforeQty: 5,
    addQty: 2,
    afterQty: 7,
    unitBasePrice: 20,
    weightedCost: 11.4286,
  });
  assert.deepEqual(newVariant, {
    beforeQty: 0,
    addQty: 12,
    afterQty: 12,
    unitBasePrice: 10,
    weightedCost: 10,
  });
  assert.match(purchaseCreateRoute, /const totalStock = round2\(aggregate\.reduce\(\(sum, v\) => sum \+ Number\(v\.stockQty\), 0\)\)/);
  // v2.1.99：父商品成本只对正库存规格加权（负库存规格会把分母拉小/拉负），零正库存回退本次折算单价
  assert.match(purchaseCreateRoute, /costPrice: calculateWeightedVariantCost\(aggregate, unitBasePrice\)/);
  assert.doesNotMatch(purchaseCreateRoute, /totalValue \/ totalStock/);
});
