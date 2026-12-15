import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const route = readFileSync('src/app/api/products/import/route.ts', 'utf8');
const createRoute = readFileSync('src/app/api/products/route.ts', 'utf8');
const productEditor = readFileSync('src/components/modules/ProductEditor.tsx', 'utf8');

test('商品导入更新：缺省数值列不写回，显式 0 仍被识别为已提供值', () => {
  assert.match(route, /const hasValue = \(row: ExcelJS\.Row, key: string\): boolean => Boolean\(colIdx\[key\] && cellText\(row\.getCell\(colIdx\[key\]\)\.value\) !== ''\)/);
  for (const key of ['wholesalePrice', 'retailPrice', 'customPrice', 'stockQty']) {
    assert.ok(route.includes(`hasValue(row, '${key}')`), `${key} 应只在有非空输入时加入更新 payload`);
  }
  // v2.1.92：覆盖更新进货价/成本价额外受 sensitive.purchasePrice / sensitive.costPrice 门控（清单 2.2）
  assert.match(route, /if \(canWritePurchasePrice && hasValue\(row, 'purchasePrice'\)\) upd\.purchasePrice = purchasePrice/);
  assert.match(route, /if \(canWriteCostPrice && hasValue\(row, 'costPrice'\)\) upd\.costPrice = rawCost/);
});

test('商品导入更新：未提供主单位或辅单位映射时保留原档案', () => {
  assert.match(route, /hasValue\(row, 'unit'\) \? \{ primaryUnit \} : \{\}/);
  assert.match(route, /hasValue\(row, 'subUnit'\).*multiUnits:/s);
  assert.match(route, /rows\.some\(\(x\) => hasValue\(ws\.getRow\(x\.rowNo\), 'unit'\)\)/);
});

test('商品 Excel 导入创建仍保留缺省主单位“件”和数值 0 默认行为', () => {
  assert.match(route, /let primaryUnit = rawUnit \|\| '件'/);
  // v2.1.92：创建时写价改由 sensitive.purchasePrice 判定，不再是 role === 'ADMIN'
  assert.match(route, /purchasePrice: canWritePurchasePrice \? purchasePrice : 0/);
  assert.match(route, /stockQty,\n        initialStock: stockQty/);
});

test('新增商品默认主单位为空时保持空白并要求填写，不再静默变成“件”', () => {
  assert.match(productEditor, /useState\(settings\.defaultUnit \?\? ''\)/);
  assert.match(productEditor, /if \(mode === 'new' && !primaryUnitTouchedRef\.current\) setPrimaryUnit\(settings\.defaultUnit \?\? ''\)/);
  assert.match(productEditor, /if \(!primaryUnit\.trim\(\)\) return '请填写主单位'/);
  assert.match(productEditor, /primaryUnit: primaryUnit\.trim\(\),/);
  assert.match(createRoute, /primaryUnit: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(20\),/);
  assert.doesNotMatch(createRoute, /primaryUnit: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(20\)\.default\('件'\)/);
});

test('多规格更新：父商品价格库存与变体字段均按有值列条件写入', () => {
  assert.match(route, /rows\.some\(\(x\) => hasValue\(ws\.getRow\(x\.rowNo\), 'stockQty'\)\) \? \{ stockQty: totalStock \} : \{\}/);
  assert.match(route, /hasValue\(ws\.getRow\(row\.rowNo\), 'purchasePrice'\) \? \{ purchasePrice: v\.purchasePrice \}/);
  assert.match(route, /hasValue\(ws\.getRow\(row\.rowNo\), 'retailPrice'\) \? \{ retailPrice: v\.retailPrice \}/);
  assert.match(route, /const shouldUpdateSubPrices = subUnitMappingProvided \|\| \(providedSubUnitPriceFields\.size > 0 && Array\.isArray\(old\.subPrices\) && old\.subPrices\.length > 0\)/);
  assert.match(route, /\.\.\.\(shouldUpdateSubPrices \? \{ subPrices: preservedSubPrices/);
});

test('多规格更新：导入库存覆盖变体数量并记录实际调整量，新增变体记期初流水', () => {
  assert.match(route, /hasValue\(ws\.getRow\(row\.rowNo\), 'stockQty'\) \? \{ stockQty: v\.stockQty \} : \{\}/);
  assert.match(route, /changeQty: Math\.round\(\(afterQty - beforeQty\) \* 100\) \/ 100, beforeQty, afterQty/);
  assert.match(route, /variantId: old\.id[\s\S]*?bizType: InventoryBizType\.STOCKTAKE/);
  assert.match(route, /openingStock = hasImportedStock \? v\.stockQty : 0/);
  assert.match(route, /bizType: InventoryBizType\.INIT/);
});
