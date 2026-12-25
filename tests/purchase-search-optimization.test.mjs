import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildPurchaseItemWhere, buildPurchaseRemarkWhere, buildPurchaseSearchWhere } from '../src/lib/purchase-search.mjs';

const purchaseRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');
const salesRoute = readFileSync('src/app/api/sales/route.ts', 'utf8');

function fieldNames(where) {
  return where.OR.map((condition) => Object.keys(condition)[0]);
}

test('purchase search resolves encrypted supplier and product names to plaintext foreign-key filters', () => {
  const where = buildPurchaseSearchWhere('  needle  ', { supplierIds: ['sup-1', 'sup-2'], orderIds: ['po-1', 'po-2'] });
  assert.deepEqual(fieldNames(where), ['orderNo', 'supplierId', 'id']);
  assert.deepEqual(where.OR[0], { orderNo: { contains: 'needle', mode: 'insensitive' } });
  assert.deepEqual(where.OR[1], { supplierId: { in: ['sup-1', 'sup-2'] } });
  assert.deepEqual(where.OR[2], { id: { in: ['po-1', 'po-2'] } });
  const serialized = JSON.stringify(where);
  assert.equal(serialized.includes('supplierName'), false, '供应商名称是密文，不能参与 SQL LIKE');
  assert.equal(serialized.includes('productName'), false, '商品名称是密文，不能参与 SQL LIKE');
});

test('purchase search falls back to the items subquery only when the matched order list is unknown', () => {
  const fallback = buildPurchaseSearchWhere('needle', { supplierIds: ['sup-1'], productIds: ['prod-1'] });
  assert.deepEqual(fieldNames(fallback), ['orderNo', 'supplierId', 'items']);
  assert.deepEqual(fallback.OR[2], { items: { some: { productId: { in: ['prod-1'] } } } });
  // 已解析出单据 ID 时优先使用主键 IN，明细表不再被子查询
  const resolved = buildPurchaseSearchWhere('needle', { productIds: ['prod-1'], orderIds: ['po-9'] });
  assert.deepEqual(resolved.OR[1], { id: { in: ['po-9'] } });
  // 解析成功但确实没有命中单据：直接用空 IN，不再回退成一次多余的子查询
  const none = buildPurchaseSearchWhere('needle', { productIds: ['prod-1'], orderIds: [] });
  assert.deepEqual(none.OR[1], { id: { in: [] } });
  assert.equal(JSON.stringify(none).includes('items'), false);
});

test('purchase search omits empty id sets and returns nothing for a blank keyword', () => {
  assert.deepEqual(buildPurchaseSearchWhere('key'), { OR: [{ orderNo: { contains: 'key', mode: 'insensitive' } }] });
  assert.deepEqual(buildPurchaseSearchWhere('   '), {});
  assert.deepEqual(buildPurchaseSearchWhere(''), {});
});

test('purchase remark search stays an explicit, permission-gated filter', () => {
  assert.deepEqual(buildPurchaseRemarkWhere(' 加急 ', true), { remark: { contains: '加急', mode: 'insensitive' } });
  assert.deepEqual(buildPurchaseRemarkWhere('加急', false), {}, '无敏感备注权限时不生成备注条件');
  assert.deepEqual(buildPurchaseRemarkWhere('   ', true), {});
  assert.deepEqual(buildPurchaseSearchWhere('needle', { supplierIds: [], productIds: [] }), {
    OR: [{ orderNo: { contains: 'needle', mode: 'insensitive' } }],
  }, '综合关键字不再包含备注分支');
});

test('purchase route resolves the keyword through the decrypted caches instead of scanning encrypted columns', () => {
  assert.match(purchaseRoute, /searchSuppliers\(auth\.user\.tenantSchema, q,\s*\{[\s\S]*?fields: hasPermission\(auth\.user, 'sensitive\.customerPhone'\) \? undefined : \['name', 'pinyin'\]/);
  assert.match(purchaseRoute, /searchProducts\(auth\.user\.tenantSchema, q\)/);
  assert.match(purchaseRoute, /buildPurchaseSearchWhere\(q, \{[\s\S]*?supplierIds: suppliers\.ids,[\s\S]*?productIds: products\.ids,[\s\S]*?orderIds: matchedOrders && !matchedOrders\.truncated \? matchedOrders\.ids : null,/);
  assert.match(purchaseRoute, /buildPurchaseRemarkWhere\(remark, canViewRemark\)/);
  assert.match(purchaseRoute, /searchTruncated = suppliers\.truncated \|\| products\.truncated/);
  assert.match(purchaseRoute, /searchTruncated,/);

  // 旧实现的整表读取 + 逐行解密路径必须消失
  assert.doesNotMatch(purchaseRoute, /stripEncryptedWhere\('PurchaseOrder', where\)/);
  assert.doesNotMatch(purchaseRoute, /matchesDecryptedWhere\('PurchaseOrder'/);
  assert.doesNotMatch(purchaseRoute, /let matchedTotal/);
  assert.doesNotMatch(purchaseRoute, /buildPurchaseSearchWhere\(q, canViewRemark\)/);

  // 计数、合计与本页数据必须使用同一个 where
  assert.match(purchaseRoute, /prisma\.purchaseOrder\.count\(\{ where \}\)/);
  // v2.1.91：汇总固定排除已作废（purchaseSummaryWhere 包装原 where）
  assert.match(purchaseRoute, /prisma\.purchaseOrder\.aggregate\(\{\s*where: purchaseSummaryWhere\(where\),/);
  // v2.1.77：排序条件抽成常量（大小命中集合路径共用），语义仍是 orderDate desc / createdAt desc / id asc
  assert.match(purchaseRoute, /const orderBy: Prisma\.PurchaseOrderOrderByWithRelationInput\[\] = \[\{ orderDate: 'desc' \}, \{ createdAt: 'desc' \}, \{ id: 'asc' \}\]/);
});

test('purchase and sales lists resolve matched order ids once instead of running items.some three times', () => {
  assert.match(purchaseRoute, /resolveOrderIdsByProducts\(prisma\.purchaseOrderItem, products\.ids\)/);
  assert.match(purchaseRoute, /orderIds: matchedOrders && !matchedOrders\.truncated \? matchedOrders\.ids : null,/);
  assert.equal((purchaseRoute.match(/items: \{ some: \{ productId/g) || []).length, 0, '采购路由不再直接写 items.some，仅在 lib 回退写法里保留');

  assert.match(salesRoute, /resolveOrderIdsByProducts\(prisma\.salesOrderItem, prod\.ids\)/);
  assert.match(salesRoute, /id: \{ in: matchedOrders\.ids \}/, '销售综合关键字解析后使用主键 IN');  assert.match(salesRoute, /resolveOrderIdsByProducts\(prisma\.salesOrderItem, itemProductIds\)/, '销售高级商品筛选同样只解析一次');
  assert.match(salesRoute, /items: \{ some: \{ productId: \{ in: prod\.ids \} \} \}/);
  assert.match(salesRoute, /if \(itemProductIds && !resolved\.truncated\) where\.id = \{ in: resolved\.ids \};/);
});

test('purchase item filters keep the legacy decrypt path intact when the index is unavailable', () => {
  assert.deepEqual(
    buildPurchaseItemWhere({ spec: ' 不锈钢 ', skuCode: 'SKU-1', itemRemark: '划痕', productIds: ['p1'], canViewRemark: true }),
    {
      productId: { in: ['p1'] },
      spec: { contains: '不锈钢', mode: 'insensitive' },
      skuCode: { contains: 'SKU-1', mode: 'insensitive' },
      remark: { contains: '划痕', mode: 'insensitive' },
    },
  );
  assert.deepEqual(buildPurchaseItemWhere({ itemRemark: '划痕', canViewRemark: false }), {}, '无敏感权限时不生成行备注条件');
  assert.deepEqual(buildPurchaseItemWhere({ productIds: [] }), { productId: { in: [] } }, '商品名称零命中必须保留空 IN');
  assert.deepEqual(buildPurchaseItemWhere({ spec: '   ', skuCode: '' }), {});
  // 采购明细表没有条码列：不接受 barcode，否则只会得到永远零命中的假结果
  assert.deepEqual(buildPurchaseItemWhere({ barcode: '6901' }), {});
});

test('purchase list resolves item-level encrypted filters through the index with a full fallback', () => {
  assert.match(purchaseRoute, /const spec = \(sp\.get\('spec'\) \|\| ''\)\.trim\(\)/);
  assert.match(purchaseRoute, /const skuCode = \(sp\.get\('skuCode'\) \|\| ''\)\.trim\(\)/);
  assert.match(purchaseRoute, /const itemRemark = \(sp\.get\('itemRemark'\) \|\| ''\)\.trim\(\)/);
  assert.match(purchaseRoute, /buildPurchaseOrderMatchCriteria\(\{ remark, itemRemark, spec, skuCode, productIds: itemProductIds, canViewRemark \}\)/);
  assert.match(purchaseRoute, /const fallbackItemWhere = matchedOrderIds === null/);
  assert.match(purchaseRoute, /items: \{ some: fallbackItemWhere \}/);
  // 商品名称 / 条码零命中时不走索引，让旧路径得到零行（v2.1.78 起 barcode 也参与商品解析）
  assert.match(purchaseRoute, /\(productName \|\| barcode\) && itemProductIds\?\.length === 0/);
});

test('purchase list placeholder no longer promises remark search', () => {
  const view = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');
  assert.match(view, /placeholder="进货单号 \/ 供应商 \/ 商品"/);
});
