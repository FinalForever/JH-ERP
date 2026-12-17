import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { findScannedDuplicateSalesRowIndex } from '../src/lib/sales-product-selection';
import { stepVariantPickerIndex } from '../src/lib/sales-variant-picker';

const salesEditor = readFileSync('src/components/modules/SalesOrderEditor.tsx', 'utf8');
const salesCreateApi = readFileSync('src/app/api/sales/route.ts', 'utf8');
const salesUpdateApi = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');

test('manual selection allows the same ordinary product on another sales row', () => {
  const rows = [
    { productId: 'p1', spec: '500ml', skuCode: 'W-500', barcode: '6900001' },
    { productId: null, spec: '', skuCode: '', barcode: '' },
  ];

  assert.equal(
    findScannedDuplicateSalesRowIndex(rows, 1, {
      id: 'p1',
      spec: '500ml',
      skuCode: 'W-500',
      barcode: '6900001',
    }, '矿泉水', true),
    -1
  );
  assert.match(salesEditor, /productId: prod\.id/);
});

test('manual multi-spec selection allows the same product and same concrete variant on multiple rows', () => {
  const rows = [
    { productId: 'p-multi', spec: '红色', skuCode: 'M-RED', barcode: '6900002' },
    { productId: null, spec: '', skuCode: '', barcode: '' },
  ];

  assert.equal(
    findScannedDuplicateSalesRowIndex(rows, 1, {
      id: 'p-multi',
      spec: '红色',
      skuCode: 'M-RED',
      barcode: '6900002',
    }, '保温杯', true),
    -1
  );
});

test('multi-spec scan merge matches the concrete variant, not every row sharing the parent product', () => {
  const rows = [
    { productId: 'p-multi', spec: '红色', skuCode: 'M-RED', barcode: '6900002' },
    { productId: 'p-multi', spec: '蓝色', skuCode: 'M-BLUE', barcode: '6900003' },
  ];

  assert.equal(
    findScannedDuplicateSalesRowIndex(rows, 2, {
      id: 'p-multi',
      spec: '蓝色',
      skuCode: 'M-BLUE',
      barcode: '6900003',
    }, '6900003', true),
    1
  );
  assert.equal(
    findScannedDuplicateSalesRowIndex(rows, 2, {
      id: 'p-multi',
      spec: '蓝色',
      skuCode: 'M-BLUE',
      barcode: '6900003',
    }, '6900002', true),
    -1
  );
});

test('barcode merge remains opt-in and exact; ordinary repeated scans can merge the matching product', () => {
  const rows = [
    { productId: 'p1', spec: '500ml', skuCode: 'W-500', barcode: '6900001' },
    { productId: null, spec: '', skuCode: '', barcode: '' },
  ];
  const selected = { id: 'p1', spec: '500ml', skuCode: 'W-500', barcode: '6900001' };

  assert.equal(findScannedDuplicateSalesRowIndex(rows, 1, selected, '6900001', true), 0);
  assert.equal(findScannedDuplicateSalesRowIndex(rows, 1, selected, '6900001', false), -1);
  assert.equal(findScannedDuplicateSalesRowIndex(rows, 1, selected, '水', true), -1);
});

test('desktop and mobile product pickers pass the current input to the scan-only merge check', () => {
  assert.equal((salesEditor.match(/applyProductToRow\(idx,/g) || []).length, 5);
  assert.match(salesEditor, /findScannedDuplicateSalesRowIndex\(prev, idx, prod, searchInput, settings\.mergeSameProductOnScan\)/);
});

test('scan Enter selects exact product or variant barcodes and never silently creates an unknown barcode', () => {
  assert.match(salesEditor, /event\.key === 'Enter' && \/\^\\d\{8,\}\$\//);
  assert.match(salesEditor, /variant\.barcode === barcode/);
  assert.match(salesEditor, /product\.barcode === barcode/);
  assert.match(salesEditor, /未找到条码.*未创建商品/);
  assert.match(salesEditor, /event\.preventDefault\(\);[\s\S]*?resolveScannedBarcode\(idx, query\)/);
  assert.match(salesEditor, /async function resolveScannedBarcode[\s\S]*?mode: 'suggest'[\s\S]*?catch[\s\S]*?未创建商品/);
});

test('selecting a product moves focus to the selected row quantity input on desktop and mobile', () => {
  assert.equal((salesEditor.match(/data-sales-qty=\{idx\}/g) || []).length, 2);
  assert.match(salesEditor, /requestAnimationFrame\(\(\) => \{[\s\S]*?\[data-sales-qty="\$\{idx\}"\][\s\S]*?\.focus\(\)/);
});

test('desktop and mobile multi-spec selection persist variant IDs through save, edit, and draft reload', () => {
  assert.match(salesEditor, /variantId: string \| null;/);
  assert.equal((salesEditor.match(/chooseSalesVariant\(idx, prod, v, row\.productName\)/g) || []).length, 2);
  assert.match(salesEditor, /variantId: selectedVariantId/);
  assert.match(salesEditor, /variantId: r\.variantId \|\| null/);
  assert.equal((salesEditor.match(/variantId: it\.variantId \|\| null/g) || []).length, 2);
  assert.match(salesEditor, /applyOrderToForm\(dr\);/);
});

test('multi-spec picker supports bounded per-variant keyboard selection on desktop and mobile', () => {
  assert.equal(stepVariantPickerIndex(0, -1, 3), 0);
  assert.equal(stepVariantPickerIndex(0, 1, 3), 1);
  assert.equal(stepVariantPickerIndex(2, 1, 3), 2);
  assert.equal(stepVariantPickerIndex(2, -1, 3), 1);
  assert.equal(stepVariantPickerIndex(0, 1, 0), -1);
  assert.match(salesEditor, /if \(variantPicker\?\.rowIdx === idx\)[\s\S]*?event\.key === 'ArrowDown'[\s\S]*?event\.key === 'ArrowUp'[\s\S]*?event\.key === 'Enter'[\s\S]*?event\.key === 'Escape'/);
  assert.match(salesEditor, /sales-variant-option-desktop-/);
  assert.match(salesEditor, /sales-variant-option-mobile-/);
  assert.equal((salesEditor.match(/aria-selected=\{activeVariantIdx === vIdx\}/g) || []).length, 2);
  assert.equal((salesEditor.match(/scrollIntoView\(\{ block: 'nearest' \}\)/g) || []).length, 1);
  assert.match(salesEditor, /aria-activedescendant=\{getProductPickerActiveDescendant\(idx, 'desktop'\)\}/);
  assert.match(salesEditor, /aria-activedescendant=\{getProductPickerActiveDescendant\(idx, 'mobile'\)\}/);
  assert.match(salesEditor, /variantId: selectedVariantId/);
  assert.match(salesEditor, /selectedVariant\?\.wholesalePrice \|\| selectedVariant\?\.retailPrice/);
});

test('editing a product name clears the previous variant ID instead of leaking it to another product', () => {
  assert.match(salesEditor, /productName: val, productId: null, variantId: null/);
  assert.match(salesEditor, /productName: value, productId: null, variantId: null/);
});

test('sales, returns and quotes submit configured unit conversions and reset successful new-order forms', () => {
  assert.match(salesEditor, /unitOptions\.map\(\(option\)/);
  assert.match(salesEditor, /unitRate: option\.rate/);
  assert.match(salesEditor, /unitRate: r\.unitRate \|\| 1/);
  assert.match(salesEditor, /setRows\(makeDefaultRows\(\)\)/);
  assert.match(salesEditor, /if \(!editingOrder\) \{[\s\S]*?resetForm\(\)/);
  assert.match(salesCreateApi, /assertConfiguredOrderUnit\(unitProduct, unitVariant, row\.unit, row\.unitRate/);
  assert.match(salesCreateApi, /const lineTotals = calculateOrderLineTotals/);
  assert.match(salesCreateApi, /costAmount = round2\(lineTotals\.baseQty \* unitCost\)/);
  assert.match(salesUpdateApi, /calculateOrderLineTotals\(\{ qty: Number\(row\.qty\), unitRate: Number\(row\.unitRate \?\? 1\)/);
});

test('sales create and update APIs accept variant IDs, validate product ownership, and persist the association', () => {
  assert.match(salesCreateApi, /variantId: z\.string\(\)\.optional\(\)\.nullable\(\)/);
  assert.match(salesUpdateApi, /variantId: z\.string\(\)\.optional\(\)\.nullable\(\)/);
  assert.match(salesCreateApi, /if \(prod\.hasMultiSpec && !row\.variantId\)/);
  assert.match(salesCreateApi, /where: \{ id: row\.variantId, productId \}/);
  assert.match(salesCreateApi, /variantId: row\.variantId \|\| null/);
  assert.match(salesUpdateApi, /if \(state\.hasMultiSpec && !row\.variantId\)/);
  assert.match(salesUpdateApi, /variant\?\.productId !== row\.productId/);
  assert.match(salesUpdateApi, /variantId: row\.variantId \|\| null/);
});
