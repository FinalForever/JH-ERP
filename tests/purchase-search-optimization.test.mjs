import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildPurchaseRemarkWhere, buildPurchaseSearchWhere } from '../src/lib/purchase-search.mjs';

const purchaseRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');

function fieldNames(where) {
  return where.OR.map((condition) => Object.keys(condition)[0]);
}

test('purchase search resolves encrypted supplier and product names to plaintext foreign-key filters', () => {
  const where = buildPurchaseSearchWhere('  needle  ', { supplierIds: ['sup-1', 'sup-2'], productIds: ['prod-1'] });
  assert.deepEqual(fieldNames(where), ['orderNo', 'supplierId', 'items']);
  assert.deepEqual(where.OR[0], { orderNo: { contains: 'needle', mode: 'insensitive' } });
  assert.deepEqual(where.OR[1], { supplierId: { in: ['sup-1', 'sup-2'] } });
  assert.deepEqual(where.OR[2], { items: { some: { productId: { in: ['prod-1'] } } } });
  const serialized = JSON.stringify(where);
  assert.equal(serialized.includes('supplierName'), false, '供应商名称是密文，不能参与 SQL LIKE');
  assert.equal(serialized.includes('productName'), false, '商品名称是密文，不能参与 SQL LIKE');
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
  assert.match(purchaseRoute, /searchSuppliers\(auth\.user\.tenantSchema, q\)/);
  assert.match(purchaseRoute, /searchProducts\(auth\.user\.tenantSchema, q\)/);
  assert.match(purchaseRoute, /buildPurchaseSearchWhere\(q, \{ supplierIds: suppliers\.ids, productIds: products\.ids \}\)/);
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
  assert.match(purchaseRoute, /prisma\.purchaseOrder\.aggregate\(\{\s*where,/);
  assert.match(purchaseRoute, /orderBy: \[\{ orderDate: 'desc' \}, \{ createdAt: 'desc' \}, \{ id: 'asc' \}\]/);
});

test('purchase list placeholder no longer promises remark search', () => {
  const view = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');
  assert.match(view, /placeholder="进货单号 \/ 供应商 \/ 商品"/);
});
