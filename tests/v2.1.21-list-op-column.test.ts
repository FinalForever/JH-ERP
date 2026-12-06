import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync('src/app/globals.css', 'utf8');
const read = (p: string) => readFileSync(p, 'utf8');
const LIST_FILES = [
  'src/components/modules/SalesOrderListView.tsx',
  'src/components/modules/ProductsView.tsx',
  'src/components/modules/CustomersView.tsx',
  'src/components/modules/PurchasesView.tsx',
  'src/components/modules/FinanceOrderManager.tsx',
  'src/components/modules/ReconciliationView.tsx',
  'src/components/modules/RolePermissionsManager.tsx',
  'src/components/modules/TenantManager.tsx',
  'src/components/superadmin/InviteCodePanel.tsx',
  'src/components/superadmin/TenantBackupPanel.tsx',
  'src/components/SuperAdminWorkspace.tsx',
];

test('v2.1.21 列表「操作」列固定右侧：共享 CSS（表头/明细/合计、实色背景、左阴影、层级、悬停/选中）', () => {
  assert.match(css, /\.erp-list-table > thead > tr > th:last-child,\s*\.erp-list-table > tbody > tr > td:last-child:not\(\[colspan\]\),\s*\.erp-list-table > tfoot > tr > td:last-child:not\(\[colspan\]\) \{\s*position: sticky;\s*right: 0;/);
  assert.match(css, /box-shadow: inset 1px 0 0 #e2e8f0, -6px 0 8px -6px/);
  assert.match(css, /\.erp-list-table > thead > tr > th:last-child \{\s*z-index: 12;/);
  assert.match(css, /tfoot > tr > td:last-child:not\(\[colspan\]\) \{\s*z-index: 3;/);
  assert.match(css, /tr:hover > td:last-child:not\(\[colspan\]\) \{ background-color: #f8fafc; \}/);
  assert.match(css, /tr\[class\*=" bg-brand-50"\] > td:last-child/);
  assert.doesNotMatch(css, /tr\[class\*="bg-brand-50"\]/, '不能匹配 hover:bg-brand-50');
  assert.match(css, /\.erp-op-actions \{ display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px; white-space: nowrap; \}/);
  assert.match(css, /\.erp-list-table:not\(\.table-fixed\) > thead > tr > th:last-child \{ width: 1%; \}/);
});

test('v2.1.21 所有带「操作」列的列表都使用 erp-list-table + erp-op-actions，且操作列是最后一列', () => {
  for (const p of LIST_FILES) {
    const src = read(p);
    assert.match(src, /<table className="erp-list-table /, `${p} 缺少 erp-list-table`);
    assert.match(src, /className="erp-op-actions[" ]/, `${p} 缺少 erp-op-actions`);
  }
});

test('v2.1.21 销售单 / 进货单列表行内去掉「打印」（在详情页打印），合计行最后一格单独成格', () => {
  const sales = read('src/components/modules/SalesOrderListView.tsx');
  const purchases = read('src/components/modules/PurchasesView.tsx');
  assert.doesNotMatch(sales, /setPrintModalMode\('print'\); setPrintOrder\(o\); \}\} className="hover:underline">打印</);
  assert.doesNotMatch(purchases, /setPrintMode\('print'\); setPrintTarget\(r\); \}\} className="hover:underline">打印</);
  // 详情里仍可打印
  assert.match(sales, /打印此单/);
  assert.match(purchases, /setPrintMode\('print'\); setPrintTarget\(viewingOrder\)/);
  assert.match(sales, /<td colSpan=\{4\} \/>\s*<td \/>/);
  assert.match(purchases, /<td colSpan=\{2\} \/>\s*<td \/>/);
  for (const src of [sales, purchases]) assert.doesNotMatch(src, /text-right whitespace-nowrap space-x-2 text-brand-600/);
});
