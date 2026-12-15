import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  buildProductSearchParams,
  buildProductSearchWhere,
  createEmptyProductSearchFilters,
  parseProductSearchFilters,
} from '../src/lib/product-search';

const productView = readFileSync('src/components/modules/ProductsView.tsx', 'utf8');
const productApi = readFileSync('src/app/api/products/route.ts', 'utf8');
const exportApi = readFileSync('src/app/api/export/excel/route.ts', 'utf8');

test('product search serializes only supplied filters and round-trips checkbox and variant criteria', () => {
  const filters = {
    ...createEmptyProductSearchFilters(),
    q: '保温杯',
    spec: '500ml',
    skuCode: 'M-500',
    includeInactive: true,
    inStockOnly: true,
    specKind: 'multi' as const,
  };
  const params = buildProductSearchParams(filters);
  assert.equal(params.get('q'), '保温杯');
  assert.equal(params.get('spec'), '500ml');
  assert.equal(params.get('skuCode'), 'M-500');
  assert.equal(params.get('includeInactive'), '1');
  assert.equal(params.get('inStock'), '1');
  assert.equal(params.get('specKind'), 'multi');
  assert.deepEqual(parseProductSearchFilters(params), filters);
});

test('product search builds AND-combined filters for product identity, variants, category, supplier, and stock/price ranges', () => {
  const filters = {
    ...createEmptyProductSearchFilters(),
    q: '保温杯',
    name: '杯',
    skuCode: 'M-500',
    barcode: '690001',
    spec: '500ml',
    category: '厨房',
    supplierName: '华南',
    brand: '恒昌',
    weight: '300g',
    origin: '广东',
    taxCode: '1090',
    unit: '个',
    stockMin: '2',
    stockMax: '20',
    retailMin: '10',
    retailMax: '50',
    wholesaleMin: '8',
    wholesaleMax: '40',
    specKind: 'multi' as const,
    inStockOnly: true,
    lowStockOnly: true,
  };
  const where = buildProductSearchWhere(filters);
  const and = where.AND as Array<Record<string, unknown>>;
  assert.ok(and.some((part) => 'isActive' in part));
  assert.ok(and.some((part) => 'name' in part));
  assert.ok(and.some((part) => 'category' in part));
  assert.ok(and.some((part) => 'supplierName' in part));
  assert.ok(and.some((part) => 'primaryUnit' in part));
  assert.ok(and.some((part) => 'hasMultiSpec' in part));
  assert.ok(and.some((part) => 'stockQty' in part));
  const variantSpec = and.find((part) => 'OR' in part && JSON.stringify(part).includes('specName'));
  assert.ok(variantSpec, 'variant specification should participate in search');
  assert.ok(and.some((part) => JSON.stringify(part).includes('retailPrice')));
  assert.ok(and.some((part) => JSON.stringify(part).includes('wholesalePrice')));
});

test('purchase-price search is disabled for staff and enabled only when caller grants sensitive access', () => {
  const params = new URLSearchParams({ purchaseMin: '12', purchaseMax: '30' });
  assert.equal(parseProductSearchFilters(params, false).purchaseMin, '');
  const staffWhere = buildProductSearchWhere(parseProductSearchFilters(params, false), false);
  assert.equal(JSON.stringify(staffWhere).includes('purchasePrice'), false);
  const adminWhere = buildProductSearchWhere(parseProductSearchFilters(params, true), true);
  assert.equal(JSON.stringify(adminWhere).includes('purchasePrice'), true);
});

test('numeric filters ignore negative, non-finite, and values outside Decimal(12,2) bounds', () => {
  const filters = {
    ...createEmptyProductSearchFilters(),
    stockMin: '-1',
    stockMax: 'Infinity',
    retailMin: '10000000000',
  };
  const where = buildProductSearchWhere(filters);
  assert.equal(JSON.stringify(where).includes('stockQty'), false);
  assert.equal(JSON.stringify(where).includes('retailPrice'), false);
});

test('product list input updates drafts only and search buttons submit applied filters without Enter-triggered queries', () => {
  assert.match(productView, /const \[searchDraft, setSearchDraft\]/);
  assert.match(productView, /const \[appliedSearch, setAppliedSearch\]/);
  assert.match(productView, /setAppliedSearch\(\{ \.\.\.searchDraft \}\)/);
  assert.match(productView, /onClick=\{submitProductSearch\}/);
  assert.match(productView, /\[page, pageSize, appliedSearch, sort, refreshKey\]/);
  assert.match(productView, /params.set\('sortBy', sort.key\)/);
  assert.doesNotMatch(productView, /onKeyDown=\{\(e\) => e\.key === 'Enter' && loadProducts\(\)\}/);
  assert.match(productApi, /buildProductSearchWhere\(filters, canSeePurchasePrice\)/);
  assert.match(exportApi, /buildProductSearchWhere\(filters, canSearchPurchasePrice\)/);
  assert.match(exportApi, /\{ header: '税收分类编码', key: 'taxCode'/);
  assert.match(exportApi, /taxCode: p\.taxCode \|\| ''/);
});
