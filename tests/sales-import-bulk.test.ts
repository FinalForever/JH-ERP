import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { chunkArray } from '../src/lib/batch';
import {
  buildCustomerPriceImportUpserts,
  CUSTOMER_PRICE_IMPORT_SQL_CHUNK_SIZE,
  recordCustomerPriceImportWrite,
  type CustomerPriceImportWrite,
} from '../src/lib/sales-import-prices';

const route = readFileSync('src/app/api/sales/import/route.ts', 'utf8');
const salesList = readFileSync('src/components/modules/SalesOrderListView.tsx', 'utf8');
const priceSql = readFileSync('src/lib/sales-import-prices.ts', 'utf8');

test('20,000 张销售单按有界批次切分，不丢失、不重复且每批不超过配置上限', () => {
  const orders = Array.from({ length: 20_000 }, (_, index) => ({
    orderNo: `XSD-${index + 1}`,
    items: [{ lineNo: 1 }, { lineNo: 2 }],
  }));
  const batches = chunkArray(orders, 100);
  assert.equal(batches.length, 200);
  assert.ok(batches.every((batch) => batch.length > 0 && batch.length <= 100));
  assert.ok(batches.every((batch) => batch.reduce((sum, order) => sum + order.items.length, 0) === 200));
  assert.deepEqual(batches.flat().map((order) => order.orderNo), orders.map((order) => order.orderNo));
  assert.equal(batches.flat().reduce((sum, order) => sum + order.items.length, 0), 40_000);
});

test('有界事务逐批提交，明确采用成功批次保留、失败批次回滚并允许重传跳过已成功单号', () => {
  assert.match(route, /for \(const \[batchIndex, batch\] of chunkArray\(groups, SALES_IMPORT_BATCH_SIZE\)\.entries\(\)/);
  assert.match(route, /timeout:\s*SALES_IMPORT_TRANSACTION_TIMEOUT_MS/);
  assert.match(route, /maxWait:\s*SALES_IMPORT_TRANSACTION_MAX_WAIT_MS/);
  assert.match(route, /已成功批次保留/);
  assert.match(route, /重复单据编号会自动跳过/);
  assert.match(route, /status:\s*partial \? 207 : 400/);
});

test('transaction-scoped counters are added only after a batch commits', () => {
  assert.match(route, /const batchResult = await prisma\.\$transaction/);
  assert.match(route, /createdOrders \+= batchResult\.createdOrders/);
  assert.match(route, /existingOrderNos\.add\(group\.orderNo\)/);
  assert.match(route, /getCustomerSearchRows\(auth\.user\.tenantSchema, tx\)/);
  assert.doesNotMatch(route, /tx\.customer\.findMany\(\{\s*where:\s*\{\s*name:/);
  assert.doesNotMatch(route, /const currentCustomers = await tx\.customer\.findMany\(\{\s*select:/);
  assert.doesNotMatch(route, /const currentProducts = await tx\.product\.findMany\(/);
});

test('100 单导入的每条成交价 upsert SQL 都有 8 列和 8 个 VALUES 表达式，并正确切分不同组数与 500 行边界', () => {
  const counts = [0, 1, 2, 499, 500, 501, 1_000, 1_001];
  for (const count of counts) {
    const writes: CustomerPriceImportWrite[] = Array.from({ length: count }, (_, index) => ({
      customerId: `customer-${index}`,
      productId: `product-${index}`,
      variantKey: index % 3 === 0 ? `variant-${index}` : '',
      lastSalePrice: index + 1,
      lastDiscount: 100,
      minSalePrice: index + 1,
      maxSalePrice: index + 1,
    }));
    const statements = buildCustomerPriceImportUpserts(writes);
    assert.equal(statements.length, Math.ceil(count / CUSTOMER_PRICE_IMPORT_SQL_CHUNK_SIZE), `count=${count}`);

    let rowsAcrossStatements = 0;
    for (const statement of statements) {
      const targetColumns = statement.sql.match(/INSERT INTO customer_prices\s*\(([^)]*)\)\s*VALUES/);
      assert.ok(targetColumns, statement.sql);
      assert.deepEqual(targetColumns[1].split(',').map((column) => column.trim()), [
        'id', 'customer_id', 'product_id', 'variant_key', 'last_sale_price', 'last_discount', 'min_sale_price', 'max_sale_price', 'updated_at',
      ]);
      const valueRows = statement.sql.match(/\(\s*\?,\s*\?,\s*\?,\s*\?,\s*\?,\s*\?,\s*\?,\s*\?,\s*NOW\(\)\s*\)/g) || [];
      assert.ok(valueRows.length > 0);
      assert.ok(valueRows.length <= CUSTOMER_PRICE_IMPORT_SQL_CHUNK_SIZE);
      assert.equal((statement.sql.match(/\?/g) || []).length, valueRows.length * 8);
      assert.equal(statement.values.length, valueRows.length * 8);
      rowsAcrossStatements += valueRows.length;
    }
    assert.equal(rowsAcrossStatements, count);
  }
});

test('重复客户/商品历史价在同一批聚合成一个冲突键，最新价和折扣更新且最低/最高价保留', () => {
  const writes = new Map<string, CustomerPriceImportWrite>();
  const record = (customerId: string, productId: string, price: number, discount: number, variantKey = '') => recordCustomerPriceImportWrite(writes, {
    customerId,
    productId,
    variantKey,
    lastSalePrice: price,
    lastDiscount: discount,
    minSalePrice: price,
    maxSalePrice: price,
  });
  record('c1', 'p1', 12, 100);
  record('c1', 'p1', 8, 90);
  record('c1', 'p1', 15, 80);
  record('c2', 'p1', 10, 100);
  // v1.37：同一客户同一商品的不同规格分别记录
  record('c1', 'p1', 50, 100, 'v-box');

  assert.equal(writes.size, 3);
  assert.deepEqual(writes.get('c1\u0000p1\u0000'), {
    customerId: 'c1', productId: 'p1', variantKey: '', lastSalePrice: 15, lastDiscount: 80, minSalePrice: 8, maxSalePrice: 15,
  });
  assert.equal(writes.get('c1\u0000p1\u0000v-box')?.lastSalePrice, 50);
  assert.equal(buildCustomerPriceImportUpserts(Array.from(writes.values()))[0].sql.match(/NOW\(\)/g)?.length, 4);
  assert.match(priceSql, /ON CONFLICT \(customer_id, product_id, variant_key\) DO UPDATE SET/);
  assert.match(priceSql, /min_sale_price = LEAST\(COALESCE\(customer_prices\.min_sale_price, EXCLUDED\.min_sale_price\), EXCLUDED\.min_sale_price\)/);
  assert.match(priceSql, /max_sale_price = GREATEST\(COALESCE\(customer_prices\.max_sale_price, EXCLUDED\.max_sale_price\), EXCLUDED\.max_sale_price\)/);
  assert.match(priceSql, /last_sale_price = EXCLUDED\.last_sale_price/);
  assert.match(priceSql, /last_discount = EXCLUDED\.last_discount/);
});

test('成交价 upsert 在批次事务回调内执行；执行失败会从回调抛出，计数仅在事务成功返回后更新', () => {
  const transactionStart = route.indexOf('const batchResult = await prisma.$transaction(async (tx) => {');
  const transactionEnd = route.indexOf('}, {', transactionStart);
  assert.ok(transactionStart >= 0 && transactionEnd > transactionStart);
  const callback = route.slice(transactionStart, transactionEnd);
  const flushIndex = callback.indexOf('await flushCustomerPriceBatch(tx, Array.from(customerPriceWrites.values()))');
  const returnIndex = callback.indexOf('return {', flushIndex);
  assert.ok(flushIndex >= 0 && returnIndex > flushIndex);
  assert.doesNotMatch(callback.slice(flushIndex), /catch\s*\(/);
  assert.match(route.slice(transactionEnd), /createdOrders \+= batchResult\.createdOrders/);
  // v2.2.05：批次 catch 先放行「低于进货价」的权限错误（rethrow → 外层 403），再记 failedBatch。
  // v2.2.11：只有「一张单都没提交」时才整份 403；已有批次落库时改记 failedBatch（207 + 审计日志），
  // 不能把已提交的批次连同审计日志一起藏掉。
  assert.match(
    route,
    /\} catch \(err\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(err instanceof BelowPurchasePriceError && committedBatches === 0\) throw err;\s*failedBatch =/,
  );
});

test('partial import response is shown as partial and keeps the selected file available for retry', () => {
  assert.match(salesList, /partial\?: boolean/);
  assert.match(salesList, /if \(!d\.partial\) \{\s*setImportFile\(null\);\s*if \(importInputRef\.current\) importInputRef\.current\.value = '';\s*\}/);
  assert.match(salesList, /importResult\.partial \? '部分导入完成：' : '导入完成！'/);
  assert.match(salesList, /importResult\.retryHint/);
  assert.match(salesList, /importResult\?\.partial && importFile \? '修复后重传'/);
});

test('invalid chunk sizes are rejected instead of creating a non-terminating loop', () => {
  assert.throws(() => chunkArray(['x'], 0), /正整数/);
  assert.throws(() => chunkArray(['x'], 1.5), /正整数/);
  assert.deepEqual(chunkArray([], 10), []);
});
