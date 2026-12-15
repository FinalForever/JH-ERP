import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(path, 'utf8');
const customers = source('src/components/modules/CustomersView.tsx');
const sales = source('src/components/modules/SalesOrderListView.tsx');
const purchases = source('src/components/modules/PurchasesView.tsx');
const reconciliation = source('src/components/modules/ReconciliationView.tsx');
const finance = source('src/components/modules/FinanceView.tsx');
const financeOrders = source('src/components/modules/FinanceOrderManager.tsx');
const analytics = source('src/components/modules/AnalyticsView.tsx');
const auditLogs = source('src/components/modules/AuditLogsView.tsx');
const quickPrice = source('src/components/QuickPriceModal.tsx');
const salesEditor = source('src/components/modules/SalesOrderEditor.tsx');

test('customer and sales list requests use submitted criteria, not draft input events', () => {
  assert.match(customers, /appliedFilters\.q\.trim\(\)/);
  assert.match(customers, /setAppliedFilters\(\{ q, onlyDebtors: effectiveOnlyDebtors, hideDisabled \}\)/);
  assert.match(customers, /const effectiveOnlyDebtors = canEditCustomerDebt && onlyDebtors/);
  assert.doesNotMatch(customers, /onKeyDown=.*loadCustomers/);

  assert.match(sales, /buildSalesOrderFilterParams\(appliedFilters, canViewRemark\)/);
  assert.match(sales, /const nextFilters = \{ startDate, endDate, hideVoided, q, adv: \{ \.\.\.adv \} \}/);
  assert.match(sales, /setAppliedFilters\(nextFilters\)/);
  assert.match(sales, /buildSalesOrderFilterParams\(nextFilters, canViewRemark\)/);
  assert.doesNotMatch(sales, /onKeyDown=.*fetchOrders/);
  assert.doesNotMatch(sales, /\/api\/customers\?page=1&pageSize=100.*q=/);
});

test('purchase, reconciliation, and finance list queries are submitted explicitly', () => {
  assert.match(purchases, /submittedOrderFilters/);
  assert.match(purchases, /setSubmittedOrderFilters\(\{ q: orderQ, startDate, endDate, hideVoided, adv: \{ \.\.\.adv \} \}\)/);
  assert.match(purchases, /onClick=\{submitOrderFilters\}/);
  assert.match(purchases, /submittedSupQ/);
  assert.doesNotMatch(purchases, /onKeyDown=.*loadOrders|onKeyDown=.*loadSuppliers/);

  assert.match(reconciliation, /appliedFilters\.dateFrom/);
  assert.match(reconciliation, /setAppliedFilters\(\{ dateFrom, dateTo, hideZero, q, category, sortBy, sortDir \}\)/);
  assert.match(reconciliation, /setAppliedDetailFilters\(\{ partyId: selectedPartyId, dateFrom, dateTo \}\)/);
  assert.match(reconciliation, /partyId: appliedDetailFilters\.partyId/);
  assert.match(reconciliation, /dateFrom: appliedFilters\.dateFrom/);
  assert.doesNotMatch(reconciliation, /onKeyDown=.*loadSummary/);

  assert.match(finance, /submittedFlowFilters/);
  assert.match(finance, /setSubmittedFlowFilters\(/);
  assert.doesNotMatch(finance, /onKeyDown=.*loadFlows/);
});

test('finance orders, analytics, and audit logs load from submitted filters', () => {
  assert.match(financeOrders, /submittedFilters\.dateFrom/);
  assert.match(financeOrders, /setSubmittedFilters\(/);
  assert.doesNotMatch(financeOrders, /onKeyDown=.*loadList/);

  assert.match(analytics, /submittedStartDate/);
  assert.match(analytics, /setSubmittedStartDate\(startDate\)/);
  assert.match(analytics, /统计查询/);

  assert.match(auditLogs, /submittedFilters\.category/);
  assert.match(auditLogs, /setSubmittedFilters\(\{ category, userId, startDate, endDate, q \}\)/);
  assert.match(auditLogs, /onClick=\{submitFilters\}/);
});

test('sales product suggestions reject stale query responses and hide prior candidates while loading', () => {
  assert.match(salesEditor, /const productSearchRequestId = useRef\(0\)/);
  assert.match(salesEditor, /const requestId = \+\+productSearchRequestId\.current/);
  assert.match(salesEditor, /if \(requestId !== productSearchRequestId\.current\) return;/);
  assert.match(salesEditor, /setSuggestions\(\[\]\);\s*setSearchingProducts\(true\)/);
  assert.match(salesEditor, /searchingProducts \? \(/);
});

test('quick price search waits for an explicit magnifier click; typing and customer choice do not request products', () => {
  assert.match(quickPrice, /async function submitQuickPriceSearch\(\)/);
  assert.match(quickPrice, /onClick=\{submitQuickPriceSearch\}/);
  assert.equal(quickPrice.includes('fetch(`/api/products/quick-price?'), true);
  assert.doesNotMatch(quickPrice, /\[open, q, customerId\]/);
});
