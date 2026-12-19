import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isPageFullySelected, togglePageSelection, toggleRowSelection } from '../src/lib/list-selection';

const products = readFileSync('src/components/modules/ProductsView.tsx', 'utf8');
const customers = readFileSync('src/components/modules/CustomersView.tsx', 'utf8');
const sales = readFileSync('src/components/modules/SalesOrderListView.tsx', 'utf8');

test('跨页逐行勾选、取消勾选只更新对应 ID，并保留其他页选择', () => {
  let selected = toggleRowSelection([], 'page-1-a');
  selected = toggleRowSelection(selected, 'page-2-a');
  assert.deepEqual(selected, ['page-1-a', 'page-2-a']);
  selected = toggleRowSelection(selected, 'page-2-a');
  assert.deepEqual(selected, ['page-1-a']);
  assert.equal(isPageFullySelected(['page-1-a', 'page-1-b'], selected), false);
});

test('全选当前页和再次取消当前页只操作该页，不清除其他页已有选择', () => {
  const page1 = ['p1-a', 'p1-b'];
  const page2 = ['p2-a', 'p2-b'];
  const page1Selected = togglePageSelection([], page1);
  const bothPages = togglePageSelection(page1Selected, page2);
  assert.deepEqual(bothPages, [...page1, ...page2]);
  assert.equal(isPageFullySelected(page2, bothPages), true);
  assert.deepEqual(togglePageSelection(bothPages, page2), page1);
  assert.equal(isPageFullySelected(page1, togglePageSelection(bothPages, page2)), true);
});

test('商品列表的分页加载不改选择，只有实际变化的已提交筛选条件才清空选择', () => {
  const loadStart = products.indexOf('const loadProducts = useCallback');
  const loadEnd = products.indexOf('useEffect(() => {\n    loadProducts();', loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart);
  assert.doesNotMatch(products.slice(loadStart, loadEnd), /setCheckedIds\s*\(/);
  assert.match(products, /buildProductSearchParams\(searchDraft\)\.toString\(\) !== buildProductSearchParams\(appliedSearch\)\.toString\(\)/);
  assert.match(products, /if \(filtersChanged\) setCheckedIds\(\[\]\)/);
  assert.match(products, /checked=\{checkedIds\.includes\(p\.id\)\}/);
  assert.match(products, /onChange=\{\(\) => setCheckedIds\(\(previous\) => togglePageSelection\(previous, currentPageIds\)\)\}/);
  assert.match(products, /isPageFullySelected\(currentPageIds, checkedIds\)/);
});

test('客户列表的分页加载不改选择，规范化筛选实际变化才清空选择', () => {
  const loadStart = customers.indexOf('const loadCustomers = useCallback');
  const loadEnd = customers.indexOf('useEffect(() => {\n    loadCustomers();', loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart);
  assert.doesNotMatch(customers.slice(loadStart, loadEnd), /setCheckedIds\s*\(/);
  assert.match(customers, /q\.trim\(\) !== appliedFilters\.q\.trim\(\) \|\| effectiveOnlyDebtors !== appliedFilters\.onlyDebtors/);
  assert.match(customers, /if \(filtersChanged\) setCheckedIds\(\[\]\)/);
  assert.match(customers, /checked=\{checkedIds\.includes\(c\.id\)\}/);
  assert.match(customers, /onChange=\{\(\) => setCheckedIds\(\(previous\) => togglePageSelection\(previous, currentPageIds\)\)\}/);
  assert.match(customers, /isPageFullySelected\(currentPageIds, checkedIds\)/);
});

test('销售单、销售退货单与报价单共用跨页选择；当前页全选/取消不影响其他页，筛选变化清空旧范围', () => {
  const loadStart = sales.indexOf('const fetchOrders = useCallback');
  const loadEnd = sales.indexOf('useEffect(() => {\n    if (prevFixedOrderTypeRef.current !== fixedOrderType) return;\n    fetchOrders();', loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart);
  assert.doesNotMatch(sales.slice(loadStart, loadEnd), /setCheckedIds\s*\(/);
  assert.match(sales, /isPageFullySelected\(currentPageIds, checkedIds\)/);
  assert.match(sales, /setCheckedIds\(\(previous\) => togglePageSelection\(previous, currentPageIds\)\)/);
  assert.match(sales, /setCheckedIds\(\(previous\) => toggleRowSelection\(previous, id\)\)/);
  // v2.1.79：参数构造函数多带一个备注权限参数（无权限时不下发 remark / itemRemark）
  assert.match(sales, /buildSalesOrderFilterParams\(nextFilters, canViewRemark\)\.toString\(\) !==\s+buildSalesOrderFilterParams\(appliedFilters, canViewRemark\)\.toString\(\)/);
  assert.match(sales, /value="RETURN">销售退货单/);
  assert.match(sales, /value="QUOTE">报价单/);
  assert.match(sales, /checked=\{isChecked\}/);
});
