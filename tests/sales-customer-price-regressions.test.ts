import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildSalesCustomerPriceHints,
  isCurrentSalesCustomerPriceRefreshTarget,
  selectCustomerSalesPrice,
  shouldClearWalkInAutoReceivedAmount,
} from '../src/lib/sales-customer-price';

const editRoute = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');
const priceHelper = readFileSync('src/lib/customer-price.ts', 'utf8');
const quickPriceRoute = readFileSync('src/app/api/products/quick-price/route.ts', 'utf8');

test('改单在同一行锁事务内重建旧/新客户及商品规格的有效历史价', () => {
  assert.match(editRoute, /await tx\.\$queryRaw`SELECT id FROM sales_orders WHERE id = \$\{id\} FOR UPDATE`/);
  // v2.1.81：客户行锁改为统一 helper（去重 + id 升序），仍在同一事务内先锁
  assert.match(editRoute, /await lockCustomers\(tx, \[oldOrder\.customerId, newCustomerId\]\)/);
  assert.match(editRoute, /const affectedItems = \[\.\.\.oldOrder\.items, \.\.\.resolvedItems\]/);
  assert.match(editRoute, /\[\.\.\.new Set\(\[oldOrder\.customerId, newCustomerId\]\)\]\.sort\(\)/);
  assert.match(editRoute, /await recomputeCustomerSalePrices\(tx, cid, affectedItems\)/);
  assert.ok(editRoute.lastIndexOf('await recomputeCustomerSalePrices') > editRoute.indexOf('const saved = await tx.salesOrder.update'));
  assert.match(priceHelper, /o\.status = 'COMPLETED'[\s\S]*?o\.order_type = 'SALE'/);
  assert.match(priceHelper, /ORDER BY o\.created_at DESC, o\.id DESC/);
});

test('客户历史价提示按单规格或指定规格读取，不会跨规格串价', () => {
  const product = {
    customerPrice: { lastSalePrice: 12, minSalePrice: 10, maxSalePrice: 14 },
    variantCustomerPrices: {
      variantA: { lastSalePrice: 21, minSalePrice: 20, maxSalePrice: 22 },
      variantB: { lastSalePrice: 31, minSalePrice: 30, maxSalePrice: 32 },
    },
  };
  assert.deepEqual(selectCustomerSalesPrice(product, null), product.customerPrice);
  assert.deepEqual(selectCustomerSalesPrice(product, 'variantB'), product.variantCustomerPrices.variantB);
  assert.deepEqual(buildSalesCustomerPriceHints(selectCustomerSalesPrice(product, 'variantA')), {
    lastSalePrice: 21,
    historyMinPrice: 20,
    historyMaxPrice: 22,
  });
});

test('过期客户/商品/规格或替换行的刷新响应被拒绝', () => {
  const requested = { rowKey: 'row-original', productId: 'product-1', variantId: 'variant-1' };
  assert.equal(isCurrentSalesCustomerPriceRefreshTarget('customer-new', 'customer-new', requested, requested), true);
  assert.equal(isCurrentSalesCustomerPriceRefreshTarget('customer-old', 'customer-new', requested, requested), false);
  assert.equal(isCurrentSalesCustomerPriceRefreshTarget('customer-new', 'customer-new', { ...requested, productId: 'product-2' }, requested), false);
  assert.equal(isCurrentSalesCustomerPriceRefreshTarget('customer-new', 'customer-new', { ...requested, variantId: 'variant-2' }, requested), false);
  assert.equal(isCurrentSalesCustomerPriceRefreshTarget('customer-new', 'customer-new', { ...requested, rowKey: 'row-replaced' }, requested), false);
});

test('历史价刷新接口支持按商品 ID 精确查询并仍按客户筛选价格', () => {
  assert.match(quickPriceRoute, /const productIds =/);
  assert.match(quickPriceRoute, /prisma\.product\.findMany\(\{ where: \{ id: \{ in: productIds \} \}, select \}\)/);
  assert.match(quickPriceRoute, /customerPrices: \{ where: \{ customerId: customerId \|\| '__no_customer__' \} \}/);
});

test('离开零售客户只清理来源仍为系统自动的全收金额，保留人工输入', () => {
  assert.equal(shouldClearWalkInAutoReceivedAmount('125.00', { source: 'walkIn', value: '125.00' }), true);
  assert.equal(shouldClearWalkInAutoReceivedAmount('80.00', { source: 'walkIn', value: '125.00' }), false);
  assert.equal(shouldClearWalkInAutoReceivedAmount('125.00', null), false);
  assert.equal(shouldClearWalkInAutoReceivedAmount('125.00', { source: 'default', value: '125.00' }), false);
});
