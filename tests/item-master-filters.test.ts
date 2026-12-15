import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  intersectProductIdSets,
  isItemMasterFilterTermTooLong,
  MAX_ITEM_MASTER_FILTER_TERM_LENGTH,
  normalizeItemMasterFilterTerm,
  resolveBarcodeProductIds,
  resolveTaxCodeProductIds,
} from '../src/lib/item-master-filters';
import { filterProductSearchRows, type ProductSearchEntry } from '../src/lib/search-cache';
import { buildSalesOrderMatchCriteria, MAX_FILTER_TERM_LENGTH } from '../src/lib/order-search-cache';
import { buildSalesEncryptedWhereFallback } from '../src/lib/sales-encrypted-where';
import { buildPurchaseItemWhere } from '../src/lib/purchase-search.mjs';

const source = (path: string) => readFileSync(path, 'utf8');
const salesRoute = source('src/app/api/sales/route.ts');
const salesListView = source('src/components/modules/SalesOrderListView.tsx');
const exportRoute = source('src/app/api/export/excel/route.ts');
const purchaseRoute = source('src/app/api/purchases/route.ts');
const schema = source('prisma/schema.prisma');
const cryptoFields = source('src/lib/crypto-field.ts');

function product(id: string, taxCode: string | null, variants: Array<{ taxCode: string | null }> = []): ProductSearchEntry {
  return {
    id,
    name: `${id} 商品`,
    spec: '',
    pinyin: '',
    skuCode: '',
    barcode: '',
    isActive: true,
    updatedAt: new Date('2026-12-15T00:00:00Z'),
    variants: variants.map((v, index) => ({ specName: `规格${index}`, skuCode: '', barcode: '', taxCode: v.taxCode || '' })),
    haystack: '',
    sortKeys: { taxCode: taxCode || '' },
  };
}

test('税收编码筛选的关键字长度上限与密文检索层一致（200）', () => {
  assert.equal(MAX_ITEM_MASTER_FILTER_TERM_LENGTH, 200);
  assert.equal(MAX_ITEM_MASTER_FILTER_TERM_LENGTH, MAX_FILTER_TERM_LENGTH, '与 MAX_FILTER_TERM_LENGTH 同口径，避免两处漂移');
  assert.equal(isItemMasterFilterTermTooLong('1'.repeat(200)), false);
  assert.equal(isItemMasterFilterTermTooLong('1'.repeat(201)), true);
  assert.equal(isItemMasterFilterTermTooLong(''), false);
});

test('关键字归一化：去首尾空白，非字符串按空条件处理', () => {
  assert.equal(normalizeItemMasterFilterTerm('  109040101 '), '109040101');
  assert.equal(normalizeItemMasterFilterTerm('   '), '');
  assert.equal(normalizeItemMasterFilterTerm(undefined), '');
  assert.equal(normalizeItemMasterFilterTerm(null), '');
  assert.equal(normalizeItemMasterFilterTerm(109040101), '');
});

test('商品 ID 集合取交集：商品名称与税收编码是同一行明细的条件', () => {
  assert.deepEqual(intersectProductIdSets(null, ['p1', 'p2', 'p1']), ['p1', 'p2'], '还没有其它商品条件时保持顺序并去重');
  assert.deepEqual(intersectProductIdSets(['p1', 'p2', 'p3'], ['p3', 'p1']), ['p1', 'p3'], '保持左侧顺序');
  assert.deepEqual(intersectProductIdSets(['p1'], []), [], '一侧零命中 → 交集为空（零行，不得退化成不带条件）');
  assert.deepEqual(intersectProductIdSets([], ['p1']), []);
  assert.deepEqual(intersectProductIdSets(['p1'], ['p2']), []);
});

test('税收编码匹配商品自身编码与全部规格编码：大小写不敏感的子串匹配', () => {
  const rows = [
    product('a', '109040101'),
    product('b', null, [{ taxCode: '1080424000000000000' }]),
    product('c', null, [{ taxCode: '109040101' }, { taxCode: '999' }]),
    product('d', null, [{ taxCode: null }]),
    product('e', 'ABC-x'),
  ];

  const byCode = (taxCode: string) => filterProductSearchRows(rows, '', { taxCode }).map((row) => row.id);

  assert.deepEqual(byCode('1090401'), ['a', 'c'], '商品本级与规格编码都命中；同商品另一个规格编码不同也不影响');
  assert.deepEqual(byCode('1080424'), ['b'], '规格编码命中');
  assert.deepEqual(byCode('abc'), ['e'], '大小写不敏感');
  assert.deepEqual(byCode('  1090  '), ['a', 'c'], '首尾空白不影响');
  assert.deepEqual(byCode('不存在的编码'), [], '无命中就是空集合（调用方据此得到零行）');
  assert.equal(byCode('').length, 5, '空条件不生效');
});

test('NEW/OLD 路径一致：税收编码解析出的商品 ID 同时进入密文索引条件与逐行解密回填', () => {
  const productIds = ['p1', 'p2'];
  const criteriaResult = buildSalesOrderMatchCriteria({
    remark: '',
    itemRemark: '',
    trackingNo: '',
    spec: '32cm',
    skuCode: '',
    barcode: '',
    productIds,
    canViewRemark: true,
  });
  assert.ok(criteriaResult && 'criteria' in criteriaResult);
  const fallback = buildSalesEncryptedWhereFallback({
    remark: '',
    itemRemark: '',
    trackingNo: '',
    spec: '32cm',
    skuCode: '',
    barcode: '',
    productIds,
    canViewRemark: true,
  });
  // 索引条件里的商品 ID 集合与回填条件里的 productId IN (...) 必须是同一组
  const fallbackProductId = fallback.item.productId as { in?: string[] };
  assert.deepEqual(criteriaResult.criteria.item?.productIds, [...(fallbackProductId.in ?? [])]);
  assert.deepEqual(criteriaResult.criteria.item?.spec, '32cm');
  assert.deepEqual(fallback.item.spec, { contains: '32cm', mode: 'insensitive' });

  // 零命中：两边都必须保留「空集合」而不是丢掉条件
  const emptyCriteria = buildSalesOrderMatchCriteria({
    remark: '', itemRemark: '', trackingNo: '', spec: '32cm', skuCode: '', barcode: '', productIds: [], canViewRemark: true,
  });
  const emptyFallback = buildSalesEncryptedWhereFallback({
    remark: '', itemRemark: '', trackingNo: '', spec: '32cm', skuCode: '', barcode: '', productIds: [], canViewRemark: true,
  });
  assert.ok(emptyCriteria && 'criteria' in emptyCriteria);
  // 索引条件不带空 productIds（由路由提前拦下改走回填），回填则必须写 productId IN ()
  assert.equal(emptyCriteria.criteria.item?.productIds, undefined);
  assert.deepEqual(emptyFallback.item.productId, { in: [] });

  // 只有税收编码（没有密文条件）时索引条件为 null，回填仍然带着商品 ID —— 路由据此走明文 SQL 路径
  const taxOnlyCriteria = buildSalesOrderMatchCriteria({
    remark: '', itemRemark: '', trackingNo: '', spec: '', skuCode: '', barcode: '', productIds, canViewRemark: true,
  });
  assert.equal(taxOnlyCriteria, null, '没有密文条件时不用索引（税收编码已经是明文商品 ID）');
});

test('真实 schema：税收编码只在商品主数据上，销售明细表没有 taxCode 列', () => {
  const salesOrderItem = schema.slice(schema.indexOf('model SalesOrderItem'), schema.indexOf('model PurchaseOrder '));
  assert.doesNotMatch(salesOrderItem, /taxCode/, 'SalesOrderItem 没有 taxCode 列：只能按 productId 过滤');
  assert.match(schema, /model Product \{[\s\S]*?taxCode\s+String\?\s+@map\("tax_code"\)/);
  assert.match(schema, /model ProductVariant \{[\s\S]*?taxCode\s+String\?\s+@map\("tax_code"\)/);
  // Product.taxCode 是密文列（SQL 无法 LIKE），因此必须在已解密商品索引里解析
  assert.match(cryptoFields, /Product: \[[\s\S]*?'taxCode'/);
});

test('销售路由：读取 ?taxCode=、超长 400、解析成商品 ID 后与商品名称取交集', () => {
  assert.match(salesRoute, /const taxCode = \(sp\.get\('taxCode'\) \|\| ''\)\.trim\(\)/);
  assert.match(salesRoute, /if \(isItemMasterFilterTermTooLong\(taxCode\)\) return NextResponse\.json\(\{ error: '查询条件过长' \}, \{ status: 400 \}\)/);
  assert.match(salesRoute, /const byTaxCode = await resolveTaxCodeProductIds\(searchSchema, taxCode\)/);
  assert.match(salesRoute, /itemProductIds = intersectProductIdSets\(itemProductIds, byTaxCode\.ids\)/);
  // 同一份商品 ID 同时喂给密文索引条件与降级回填（新旧路径不可能分叉）
  assert.match(salesRoute, /buildSalesOrderMatchCriteria\(\{[\s\S]*?productIds: itemProductIds,[\s\S]*?\}\)/);
  assert.match(salesRoute, /buildSalesEncryptedWhereFallback\(\{[\s\S]*?productIds: itemProductIds,[\s\S]*?\}\)/);
  // 商品名称为空但税收编码零命中时也必须走回填，得到零行
  assert.match(salesRoute, /const criteriaResult = \(productName \|\| taxCode\) && itemProductIds\?\.length === 0/);
  // 单一商品条件（商品名称 / 税收编码）走 (product_id, order_id) 复合索引回查单据
  assert.match(salesRoute, /const resolved = itemProductIds && Object\.keys\(itemConditions\)\.length === 1/);
});

test('销售列表界面：税收编码输入框绑定 taxCode，货号输入框仍在', () => {
  // 税收编码：原先误绑在 skuCode 上的输入框改为真正的 taxCode
  assert.match(salesListView, /<span className="w-16 text-right text-slate-600 shrink-0">税收编码<\/span>[\s\S]*?value=\{adv\.taxCode\}[\s\S]*?setAdv\(\{ \.\.\.adv, taxCode: e\.target\.value \}\)/);
  assert.doesNotMatch(salesListView, /<span className="w-16 text-right text-slate-600 shrink-0">税收编码<\/span>[\s\S]{0,200}?value=\{adv\.skuCode\}/);
  assert.match(salesListView, /maxLength=\{200\}/, '输入框与服务端同口径限制长度');
  // 货号筛选必须仍有入口（不能因为改绑丢掉原有 skuCode 功能）
  assert.match(salesListView, /<span className="w-14 text-right text-slate-600 shrink-0">货号<\/span>[\s\S]*?value=\{adv\.skuCode\}[\s\S]*?setAdv\(\{ \.\.\.adv, skuCode: e\.target\.value \}\)/);
  // 草稿状态与「清空」都包含 taxCode
  assert.match(salesListView, /const \[adv, setAdv\] = useState\(\{[\s\S]*?skuCode: '',[\s\S]*?taxCode: '',/);
  assert.match(salesListView, /setAdv\(\{[\s\S]*?skuCode: '',[\s\S]*?taxCode: '',/);
});

test('销售导出与列表同一条件：Excel 导出也按税收编码过滤', () => {
  assert.match(exportRoute, /const advTaxCode = \(sp\.get\('taxCode'\) \|\| ''\)\.trim\(\)/);
  assert.match(exportRoute, /if \(isItemMasterFilterTermTooLong\(advTaxCode\)\) return NextResponse\.json\(\{ error: '查询条件过长' \}, \{ status: 400 \}\)/);
  assert.match(exportRoute, /const taxCodeProductIds = await resolveTaxCodeProductIds\(auth\.user\.tenantSchema, advTaxCode\)/);
  assert.match(exportRoute, /advItemWhere\.productId = \{ in: taxCodeProductIds\.ids \}/);
});

test('条码匹配商品自身条码与全部规格条码：大小写不敏感的子串匹配', () => {
  const rows = [
    { ...product('a', null), barcode: '6901234567890' },
    { ...product('b', null, [{ taxCode: null }]), variants: [{ specName: '规格0', skuCode: '', barcode: '6901234567891', taxCode: '' }] },
    { ...product('c', null), barcode: 'ABC-777' },
    { ...product('d', null), barcode: '' },
  ];
  const byBarcode = (term: string) => filterProductSearchRows(rows, '', { barcode: term }).map((row) => row.id);
  assert.deepEqual(byBarcode('690123456789'), ['a', 'b'], '商品条码与规格条码都参与匹配');
  assert.deepEqual(byBarcode('4567891'), ['b'], '规格条码命中');
  assert.deepEqual(byBarcode('abc'), ['c'], '大小写不敏感');
  assert.deepEqual(byBarcode('不存在的条码'), [], '零命中就是空集合（调用方据此得到零张单据）');
});

test('真实 schema：采购明细没有条码列，条码只在商品主数据上（商品级明文、规格级密文）', () => {
  const purchaseOrderItem = schema.slice(schema.indexOf('model PurchaseOrderItem'), schema.indexOf('model InventoryLog'));
  assert.doesNotMatch(purchaseOrderItem, /barcode/, 'PurchaseOrderItem 没有条码列：只能按 productId 过滤');
  assert.doesNotMatch(purchaseOrderItem, /taxCode/);
  assert.match(schema, /model Product \{[\s\S]*?barcode\s+String\?\s+@unique/);
  // Product.barcode 是明文（不在加密清单里），ProductVariant.barcode 是密文 → 统一走已解密商品索引
  const productEncrypted = cryptoFields.slice(cryptoFields.indexOf('Product: ['), cryptoFields.indexOf('ProductVariant: ['));
  assert.doesNotMatch(productEncrypted, /'barcode'/, 'Product.barcode 是明文列');
  assert.match(cryptoFields, /ProductVariant: \[[\s\S]*?'barcode'/);
});

test('采购路由：?barcode= 解析成商品 ID，零命中给出零张单据（不得静默忽略）', () => {
  assert.match(purchaseRoute, /const barcode = \(sp\.get\('barcode'\) \|\| ''\)\.trim\(\)/);
  assert.match(purchaseRoute, /if \(isItemMasterFilterTermTooLong\(barcode\)\) return NextResponse\.json\(\{ error: '查询条件过长' \}, \{ status: 400 \}\)/);
  assert.match(purchaseRoute, /const byBarcode = await resolveBarcodeProductIds\(auth\.user\.tenantSchema, barcode\)/);
  assert.match(purchaseRoute, /itemProductIds = intersectProductIdSets\(itemProductIds, byBarcode\.ids\)/);
  // 同一份商品 ID 同时进入密文索引条件与逐行解密回填
  assert.match(purchaseRoute, /buildPurchaseOrderMatchCriteria\(\{ remark, itemRemark, spec, skuCode, productIds: itemProductIds, canViewRemark \}\)/);
  assert.match(purchaseRoute, /buildPurchaseItemWhere\(\{ spec, skuCode, itemRemark, productIds: itemProductIds, canViewRemark \}\)/);
  // 条码零命中时不能用索引（索引条件会丢掉空集合），必须走回填得到 productId IN () → 零行
  assert.match(purchaseRoute, /const criteriaResult = \(productName \|\| barcode\) && itemProductIds\?\.length === 0/);
  // 只有条码（没有密文条件）时索引条件为 null，baseWhere 带 items.some productId IN (...) 走明文 SQL
  assert.match(purchaseRoute, /fallbackItemWhere && Object\.keys\(fallbackItemWhere\)\.length > 0 \? \{ items: \{ some: fallbackItemWhere \} \}/);
});

test('条码零命中的回填条件就是 productId IN ()（零行），不是空条件', () => {
  const empty = buildPurchaseItemWhere({ spec: '', skuCode: '', itemRemark: '', productIds: [], canViewRemark: true });
  assert.deepEqual(empty, { productId: { in: [] } });
  const hit = buildPurchaseItemWhere({ spec: '', skuCode: '', itemRemark: '', productIds: ['p1', 'p2'], canViewRemark: true });
  assert.deepEqual(hit, { productId: { in: ['p1', 'p2'] } });
});
