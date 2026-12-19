import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { filterProductSearchRows, type ProductSearchEntry } from '../src/lib/search-cache';

const read = (p: string) => readFileSync(p, 'utf8');

function product(id: string, name: string, barcode: string, skuCode = '', spec = ''): ProductSearchEntry {
  const haystack = [name, spec, skuCode, barcode, 'pin'].join(' ').toLowerCase();
  return {
    id,
    name,
    spec,
    pinyin: 'pin',
    skuCode,
    barcode,
    isActive: true,
    updatedAt: new Date('2026-12-19T00:00:00Z'),
    variants: [],
    haystack,
    sortKeys: { category: '', supplierName: '', brand: '', weight: '', origin: '', taxCode: '' },
  };
}

test('v2.2.62：高级查询 productName 仅匹配商品名称，不把条码/货号/规格含关键字的商品带出来', () => {
  // 「不锈钢锅」名称不含 99，但条形码与货号含 99；「99号商品」名称命中 99。
  const rows = [
    product('p-barcode', '不锈钢锅', '6909912345678', 'SKU-9901', '32CM'),
    product('p-name', '99号商品', '1234567890123', 'SKU-1001', '标准'),
  ];

  // productName=99：只命中名称含 99 的商品
  assert.deepEqual(
    filterProductSearchRows(rows, '', { name: '99' }).map((row) => row.id),
    ['p-name'],
    '商品名称不含 99 但条形码含 99 的商品不应被 productName 命中',
  );

  // 通用关键字 q=99：仍按全字段搜索，两条都应命中
  assert.deepEqual(
    filterProductSearchRows(rows, '99', {}).map((row) => row.id).sort(),
    ['p-barcode', 'p-name'],
    '通用 q 搜索仍应命中条码含 99 的商品',
  );

  // barcode=99：命中条码含 99 的商品
  assert.deepEqual(
    filterProductSearchRows(rows, '', { barcode: '99' }).map((row) => row.id),
    ['p-barcode'],
    'barcode=99 仍应命中条码含 99 的商品',
  );

  // productName 与 barcode 同时给时取交集：名称不含 99 的 p-barcode 被排除
  assert.deepEqual(filterProductSearchRows(rows, '', { name: '99', barcode: '99' }), []);
});

test('v2.2.62：销售单与进货单高级查询的 productName 都改走 searchProductsByFilters(仅名称)', () => {
  const sales = read('src/app/api/sales/route.ts');
  assert.match(sales, /searchProductsByFilters\(searchSchema, '', \{ name: productName \}\)/);
  assert.doesNotMatch(sales, /searchProducts\(searchSchema, productName\)/, '销售单不应再用全字段 searchProducts 查 productName');

  const purchases = read('src/app/api/purchases/route.ts');
  assert.match(purchases, /searchProductsByFilters\(auth\.user\.tenantSchema, '', \{ name: productName \}\)/);
  assert.doesNotMatch(purchases, /searchProducts\(auth\.user\.tenantSchema, productName\)/, '进货单不应再用全字段 searchProducts 查 productName');

  // 通用关键字 q 仍保留全字段搜索（单号/客户/商品名/条码等），不受本次修复影响
  assert.match(sales, /searchProducts\(searchSchema, q\)/);
  assert.match(purchases, /searchProducts\(auth\.user\.tenantSchema, q\)/);
});
