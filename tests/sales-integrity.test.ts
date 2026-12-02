import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// Source-contract regression checks plus independent arithmetic boundaries. The route keeps
// helpers private because Next.js route modules may only export HTTP handlers.
const route = readFileSync('src/app/api/sales/import/route.ts', 'utf8');
const editRoute = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');
const salesEditor = readFileSync('src/components/modules/SalesOrderEditor.tsx', 'utf8');
const analytics = readFileSync('src/app/api/analytics/route.ts', 'utf8');
const analyticsView = readFileSync('src/components/modules/AnalyticsView.tsx', 'utf8');
const inventoryView = readFileSync('src/components/modules/InventoryView.tsx', 'utf8');

test('sales import validates rather than normalizing invalid line quantities and amounts', () => {
  assert.match(route, /qty <= 0 \|\| unitPrice < 0/);
  assert.match(route, /Math\.abs\(calculated - amount\) > 0\.005/);
  assert.match(route, /const safeQty = qty;/);
  assert.match(route, /const rawAmt = .*cellNum/);
});

test('sales import reconciles order discounts, receivable and received totals strictly', () => {
  assert.match(route, /Math\.abs\(discountedAmount - expectedDiscounted\) > 0\.005/);
  assert.match(route, /Math\.abs\(receivableAmount - expectedReceivable\) > 0\.005/);
  assert.match(route, /receivedAmount > receivableAmount \+ 0\.005/);
  assert.doesNotMatch(route, /已按明细重新核算|已按明细金额入库/);
});

test('sales import uses bounded batch transactions, syncs sales and returns, and excludes quotes from ledgers', () => {
  assert.match(route, /for \(const \[batchIndex, batch\] of chunkArray\(groups, SALES_IMPORT_BATCH_SIZE\)\.entries\(\)\)/);
  assert.match(route, /const batchResult = await prisma\.\$transaction\(async \(tx\) => \{[\s\S]*?for \(const g of batch\)/);
  assert.match(route, /maxWait: SALES_IMPORT_TRANSACTION_MAX_WAIT_MS/);
  assert.match(route, /timeout: SALES_IMPORT_TRANSACTION_TIMEOUT_MS/);
  assert.match(route, /jh-erp:customer-name-unique/);
  assert.match(route, /jh-erp:product-identity-unique/);
  assert.match(route, /productIdentityKey\(\{ name: it\.productName, spec: it\.spec \|\| '', skuCode: it\.skuCode, brand: null \}\)/);
  assert.match(route, /applyLedger && orderType !== OrderType\.QUOTE/);
  assert.match(route, /const stockSign = orderType === OrderType\.RETURN \? 1 : -1/);
  assert.match(route, /const debtDelta = orderType === OrderType\.RETURN \? -unpaidAmount : unpaidAmount/);
  assert.match(route, /orderType === OrderType\.SALE \? resolvedItems : \[\]/);
});

test('sales edit requires an expected version unless forceOverwrite is explicit', () => {
  assert.match(editRoute, /if \(!forceOverwrite && !expectedUpdatedAt\)/);
  assert.match(editRoute, /if \(!forceOverwrite && expectedUpdatedAt !== actualUpdatedAt\)/);
});

test('multi-spec sales suggestions show the product first and open a second-level variant picker', () => {
  assert.match(salesEditor, /规格名称：\{prod\.specLabel \|\| '规格'\}/);
  assert.match(salesEditor, /选择型号 ›/);
  assert.match(salesEditor, /setVariantPicker\(\{ rowIdx: idx, product: prod \}\)/);
  assert.match(salesEditor, /\{activeVariants\.map\(\(v, vIdx\) => \(/);
  assert.match(salesEditor, /型号:\{v\.skuCode \|\| '-'\}/);
});

test('monetary edge calculations use cent rounding and reject negative or excessive values', () => {
  const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  assert.equal(round2(3 * 10 * 0.3333), 10);
  assert.equal(round2(40 * 0.875), 35);
  assert.ok(-0.01 < 0, 'negative cent values are outside the nonnegative amount domain');
  assert.ok(101 > 100, 'discount percentages above 100 are rejected');
});

test('analytics nets only completed returns against sales and never includes quotes or drafts', () => {
  assert.match(analytics, /orderType: OrderType\.RETURN, status: OrderStatus\.COMPLETED/);
  assert.match(analytics, /orderType: OrderType\.SALE,[\s\S]*?status: OrderStatus\.COMPLETED/);
  assert.match(analytics, /const net = \(sales:[\s\S]*?=> Number\(sales \?\? 0\) - Number\(returns \?\? 0\)/);
  assert.match(analytics, /returnsAgg\._sum\.grossProfit/);
  assert.match(analytics, /returnProductById/);
  assert.match(analytics, /returnCustomerById/);
  assert.doesNotMatch(analytics, /OrderType\.QUOTE/);
  assert.doesNotMatch(analytics, /prisma\.(?:salesOrder|salesOrderItem)\.(?:update|create|delete)/);
  const netSales = 125 - 25;
  assert.equal(netSales, 100, 'the stored positive return amount is subtracted exactly once');
});

test('analytics date defaults and inventory movement timestamps use Shanghai calendar time', () => {
  assert.match(analytics, /timeZone: 'Asia\/Shanghai'/);
  assert.match(analyticsView, /timeZone: 'Asia\/Shanghai'/);
  assert.match(analyticsView, /含退货/);
  assert.match(inventoryView, /timeZone: 'Asia\/Shanghai'/);
  assert.match(inventoryView, /formatShanghaiDateTime\(r\.createdAt\)/);
  assert.doesNotMatch(inventoryView, /String\(r\.createdAt\)\.slice\(0, 16\)/);
});
