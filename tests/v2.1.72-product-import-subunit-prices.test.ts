import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const route = readFileSync('src/app/api/products/import/route.ts', 'utf8');
const helperStart = route.indexOf('const mergeSubUnitPurchasePrices');
const helperEnd = route.indexOf('\n    for (let r = dataStartRow;', helperStart);
const helperSource = route.slice(helperStart, helperEnd);
const helperJavaScript = ts.transpileModule(helperSource, { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 } }).outputText;
const { mergeSubUnitPurchasePrices, mergeSubUnitPricesByIndex } = new Function(`${helperJavaScript}\nreturn { mergeSubUnitPurchasePrices, mergeSubUnitPricesByIndex };`)() as {
  mergeSubUnitPurchasePrices: <T extends { unit?: unknown; purchasePrice?: unknown }>(incoming: T[], existing: unknown, providedUnits: Set<string>, admin: boolean) => T[];
  mergeSubUnitPricesByIndex: (existing: unknown, values: Record<string, number>, providedFields: Set<string>, admin: boolean) => unknown[];
};

test('按辅单位名称保留非管理员旧进货价、保留管理员缺省值并允许显式归零', () => {
  const existing = [{ unit: '箱', rate: 12, purchasePrice: 7.5 }];
  assert.deepEqual(mergeSubUnitPurchasePrices([{ unit: '箱', rate: 12 }], existing, new Set(), false), [
    { unit: '箱', rate: 12, purchasePrice: 7.5 },
  ]);
  assert.deepEqual(mergeSubUnitPurchasePrices([{ unit: '箱', rate: 12, purchasePrice: 0 }], existing, new Set(), true), [
    { unit: '箱', rate: 12, purchasePrice: 7.5 },
  ]);
  assert.deepEqual(mergeSubUnitPurchasePrices([{ unit: '箱', rate: 12, purchasePrice: 0 }], existing, new Set(['箱']), true), [
    { unit: '箱', rate: 12, purchasePrice: 0 },
  ]);
});

test('未提供单位映射时按现有辅单位索引更新其它价格，并保留非管理员不可写的进货价', () => {
  const existing = [
    { unit: '箱', rate: 12, purchasePrice: 7.5, wholesalePrice: 30, retailPrice: 40 },
    { unit: '托', rate: 120, purchasePrice: 60, wholesalePrice: 250, retailPrice: 300 },
  ];
  const values = { purchasePriceSub: 0, wholesalePriceSub: 0, retailPriceSub: 45, purchasePriceSub2: 0, wholesalePriceSub2: 260, retailPriceSub2: 0 };
  assert.deepEqual(mergeSubUnitPricesByIndex(existing, values, new Set(['retailPriceSub', 'wholesalePriceSub2']), false), [
    { ...existing[0], retailPrice: 45 },
    { ...existing[1], wholesalePrice: 260 },
  ]);
  assert.deepEqual(mergeSubUnitPricesByIndex(existing, values, new Set(['purchasePriceSub']), true), [
    { ...existing[0], purchasePrice: 0 },
    existing[1],
  ]);
});

test('单规格覆盖更新按辅单位名合并旧进货价；非管理员及管理员缺省值保留，显式 0 可写入', () => {
  assert.match(route, /const mergeSubUnitPurchasePrices = <T extends \{ unit\?: unknown; purchasePrice\?: unknown \}>/);
  assert.match(route, /oldList\.find\(\(item\) => String\(item\.unit \?\? ''\)\.trim\(\) === name\)/);
  assert.match(route, /const explicitlyProvided = canWritePurchasePrice && providedUnits\.has\(name\)/);
  assert.match(route, /const purchasePrice = explicitlyProvided\s*\? unit\.purchasePrice\s*:\s*old\?\.purchasePrice/);
  assert.match(route, /mergeSubUnitPurchasePrices\(incomingSubUnits, oldProduct\?\.multiUnits, providedSubUnitPrices, canWritePurchasePrice\)/);
  assert.match(route, /if \(hasValue\(row, 'purchasePriceSub'\) && subUnit\) providedSubUnitPrices\.add\(subUnit\)/);
  assert.match(route, /purchasePrice: canWritePurchasePrice \? x\.purchasePriceSub : undefined/);
});

test('多规格覆盖更新将旧 subPrices 进货价合并，辅单位价列为空时也保留旧 JSON 价格', () => {
  assert.match(route, /mergeSubUnitPurchasePrices\(incomingSubPrices, old\.subPrices, providedSubUnitPrices, canWritePurchasePrice\)/);
  assert.match(route, /subUnitMappingProvided\s*\?\s*mergeSubUnitPurchasePrices\([\s\S]*?:\s*mergeSubUnitPricesByIndex\(old\.subPrices, row, providedSubUnitPriceFields, canWritePurchasePrice\)/);
  assert.match(route, /const shouldUpdateSubPrices = subUnitMappingProvided \|\| \(providedSubUnitPriceFields\.size > 0 && Array\.isArray\(old\.subPrices\) && old\.subPrices\.length > 0\)/);
  assert.match(route, /providedSubUnitPriceFields\.has\('purchasePriceSub'\) && row\.subUnit/);
  assert.match(route, /providedSubUnitPriceFields\.has\('purchasePriceSub2'\) && row\.subUnit2/);
  assert.match(route, /\{ subPrices: preservedSubPrices\.length \? \(preservedSubPrices as Prisma\.InputJsonValue\) : Prisma\.JsonNull \}/);
  assert.match(route, /purchasePriceSub2/);
});

test('新建非管理员商品不写辅单位进货价，宽价和零售价构造逻辑保持原状', () => {
  assert.match(route, /purchasePrice: canWritePurchasePrice \? x\.purchasePriceSub : undefined/);
  assert.match(route, /wholesalePrice: x\.wholesalePriceSub \|\| undefined/);
  assert.match(route, /retailPrice: x\.retailPriceSub \|\| undefined/);
  assert.match(route, /purchasePrice: canWritePurchasePrice \? x\.purchasePriceSub2 : undefined/);
});
