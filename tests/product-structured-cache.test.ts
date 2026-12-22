import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  filterProductSearchRows,
  type ProductSearchEntry,
} from '../src/lib/search-cache';

const productApi = readFileSync('src/app/api/products/route.ts', 'utf8');

function syntheticProduct(index: number): ProductSearchEntry {
  const number = String(index).padStart(5, '0');
  const category = index === 19_999 || index % 2 === 0 ? '厨房用品' : '五金工具';
  const brand = index === 19_999 || index % 3 === 0 ? '恒昌' : '嘉禾';
  const name = index === 19_999 ? '目标保温杯' : `合成商品-${number}`;
  const skuCode = `SKU-${number}`;
  const barcode = `690${number}`;
  const variantSku = `VAR-SKU-${number}`;
  const variantBarcode = `VAR-BC-${number}`;
  const variantTaxCode = `VAR-TAX-${number}`;
  const updatedAt = new Date(1_700_000_000_000 + index);
  return {
    id: `product-${number}`,
    name,
    spec: `规格-${number}`,
    pinyin: `hcspp-${number}`,
    skuCode,
    barcode,
    isActive: index % 13 !== 0,
    updatedAt,
    variants: [{ specName: `规格项-${number}`, skuCode: variantSku, barcode: variantBarcode, taxCode: variantTaxCode }],
    haystack: [name, `规格-${number}`, `hcspp-${number}`, skuCode, barcode, `规格项-${number}`, variantSku, variantBarcode].join('\u0001').toLowerCase(),
    sortKeys: {
      name,
      spec: `规格-${number}`,
      skuCode,
      category,
      supplierName: '合成供应商',
      brand,
      weight: `${index % 10 + 1}kg`,
      origin: '广东',
      taxCode: `TAX-${number}`,
      remark: '',
    },
  };
}

test('structured filters match 20,000 synthetic products and include variant SKU/barcode/tax-code fields', () => {
  const rows = Array.from({ length: 20_000 }, (_, index) => syntheticProduct(index));
  const result = filterProductSearchRows(rows, '', {
    skuCode: 'var-sku-19999',
    barcode: 'VAR-BC-19999',
    taxCode: 'var-tax-19999',
    category: '厨房',
  });
  assert.deepEqual(result.map((row) => row.id), ['product-19999']);
});

test('name/category/brand structured filters keep case-insensitive substring and AND semantics', () => {
  const rows = [syntheticProduct(42), syntheticProduct(43), syntheticProduct(19_999)];
  const result = filterProductSearchRows(rows, '', { name: '目标', category: '厨房', brand: '恒昌' });
  assert.deepEqual(result.map((row) => row.id), ['product-19999']);
  assert.deepEqual(filterProductSearchRows(rows, '', { name: '不存在' }), []);
});

test('q and structured filters are combined in one cache matcher, while inactive filtering remains selectable', () => {
  const rows = [syntheticProduct(19_999), { ...syntheticProduct(18), isActive: false }];
  assert.deepEqual(filterProductSearchRows(rows, '目标', { category: '厨房' }).map((row) => row.id), ['product-19999']);
  assert.deepEqual(filterProductSearchRows(rows, '', { category: '厨房' }, { activeOnly: true }).map((row) => row.id), ['product-19999']);
});

test('products API clears cache-backed encrypted text predicates before building SQL and bounds broad-filter fallback', () => {
  const cacheSearch = productApi.indexOf('searchProductsByFilters(');
  const clearFilter = productApi.indexOf("filters[field] = '';");
  // v2.1.92：与 parseProductSearchFilters 同口径传 canSeePurchasePrice（旧写法误传 isAdmin）
  const buildWhere = productApi.indexOf('buildProductSearchWhere(filters, canSeePurchasePrice)');
  assert.ok(cacheSearch >= 0);
  assert.ok(cacheSearch > clearFilter);
  assert.ok(buildWhere > clearFilter);
  assert.match(productApi, /if \(matched\.truncated\)/);
  assert.match(productApi, /filters\.q = keyword;/);
  assert.match(productApi, /filters\[field\] = structuredFilters\[field\] \|\| '';/);
  assert.match(productApi, /id: \{ in: finalIdFilter \}/);
});
