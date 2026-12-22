import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');

test('v2.1.75：财务收付款、资金流水、未结单据和采购备注搜索不能形成无权侧信道', () => {
  for (const path of [
    'src/app/api/finance/orders/export/route.ts',
    'src/app/api/finance/orders/route.ts',
    'src/app/api/finance/route.ts',
    'src/app/api/finance/unpaid-orders/route.ts',
    'src/app/api/purchases/route.ts',
  ]) {
    const source = read(path);
    assert.match(source, /hasPermission\(auth\.user, 'sensitive\.customerAddress'\)/, path);
    assert.match(source, /canViewRemark/, path);
  }
  const unpaid = read('src/app/api/finance/unpaid-orders/route.ts');
  assert.equal((unpaid.match(/remark && canViewRemark/g) || []).length, 2);
  const financeExport = read('src/app/api/finance/orders/export/route.ts');
  assert.match(financeExport, /remark: canViewRemark \? r\.remark \|\| '' : ''/);
});

test('v2.1.75：销售订单备注与行备注筛选/导出均要求敏感权限', () => {
  const sales = read('src/app/api/sales/route.ts');
  // v2.1.77：备注 / 行备注的密文条件集中到唯一的回填函数，是否生效仍由 canViewRemark 兜底
  assert.match(sales, /buildSalesEncryptedWhereFallback\(\{[\s\S]{0,200}?canViewRemark/);
  const fallbackSource = read('src/lib/sales-encrypted-where.ts');
  assert.match(fallbackSource, /if \(remark && input\.canViewRemark\) order\.remark/);
  assert.match(fallbackSource, /if \(itemRemark && input\.canViewRemark\) item\.remark/);
  assert.match(sales, /const canExportRemark = canViewRemark/);

  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /c\.key !== 'itemRemark' \|\| canViewRemark/);
  assert.match(excel, /advRemark && canViewRemark/);
  assert.match(excel, /advItemRemark && canViewRemark/);
  assert.match(excel, /canViewRemark \? it\.remark \|\| '' : ''/);
  assert.match(excel, /canViewRemark \? \['sensitive\.customerAddress'\] : \[\]/);
});

test('v2.1.75：商品 Excel 无 sensitive.customerAddress 时不写备注表头或数据', () => {
  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /canViewRemark \? \[\{ header: '备注', key: 'remark'/);
  assert.match(excel, /\.\.\.\(canViewRemark \? \{ remark: p\.remark \|\| '' \} : \{\}\)/);
});

test('v2.1.75：商品、收付款、对账和销售 Web 导出入口按各自模块权限显示', () => {
  const products = read('src/components/modules/ProductsView.tsx');
  // v2.1.92：商品导出按钮改按 hasUserPermission('products.export') 判定（与接口权限键一致）
  assert.match(products, /canExportProducts = hasUserPermission\(currentUser, 'products\.export'\)/);
  assert.match(products, /canExportProducts && <button[\s\S]*?downloadExcelWithAlert\(/);
  assert.match(read('src/components/ErpWorkspace.tsx'), /<ProductsView[\s\S]*?currentUser=\{currentUser\}/);

  const financeOrders = read('src/components/modules/FinanceOrderManager.tsx');
  assert.match(financeOrders, /canExportFinance = currentUser\.role === 'ADMIN' \|\| currentUser\.permissions\?\.\['finance\.export'\] === true/);
  assert.match(financeOrders, /canExportFinance && <button/);
  const reconciliation = read('src/components/modules/ReconciliationView.tsx');
  assert.equal((reconciliation.match(/canExportFinance && <button/g) || []).length, 2);
  const financeView = read('src/components/modules/FinanceView.tsx');
  assert.equal((financeView.match(/<ReconciliationView/g) || []).length, 2);
  assert.equal((financeView.match(/currentUser=\{currentUser\}/g) || []).length, 4);

  const sales = read('src/components/modules/SalesOrderListView.tsx');
  assert.match(sales, /const canExportSales = hasUserPermission\(currentUser, 'sales\.export'\)/);
  assert.equal((sales.match(/canExportSales && <button/g) || []).length, 3);
  assert.match(read('src/components/ErpWorkspace.tsx'), /<SalesOrderListView[\s\S]*?currentUser=\{currentUser\}/);
});
