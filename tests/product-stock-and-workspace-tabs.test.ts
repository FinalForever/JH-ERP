import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hasForbiddenNegativeStock, toFiniteProductStockNumber, toProductStockNumber } from '../src/lib/product-stock-validation';
import { insertWorkspaceTab } from '../src/lib/workspace-tabs';

const project = process.cwd();
const createProductRoute = readFileSync(join(project, 'src/app/api/products/route.ts'), 'utf8');
const updateProductRoute = readFileSync(join(project, 'src/app/api/products/[id]/route.ts'), 'utf8');
const productEditor = readFileSync(join(project, 'src/components/modules/ProductEditor.tsx'), 'utf8');
const settingsView = readFileSync(join(project, 'src/components/modules/SettingsView.tsx'), 'utf8');
const workspaceSource = readFileSync(join(project, 'src/components/ErpWorkspace.tsx'), 'utf8');
const fullE2eSource = readFileSync(join(project, 'scripts/e2e/e2e-full.mjs'), 'utf8');
const productImportRoute = readFileSync(join(project, 'src/app/api/products/import/route.ts'), 'utf8');

test('商品库存仅在关闭允许负库存时拒绝负数，开启时新建与编辑均可保留负数', () => {
  assert.match(settingsView, /<div>允许负库存<\/div>/);
  assert.doesNotMatch(settingsView, /允许负库存（默认开）/);
  assert.equal(hasForbiddenNegativeStock([-2], true), false);
  assert.equal(hasForbiddenNegativeStock([-2], false), true);
  assert.equal(hasForbiddenNegativeStock([0, 2], false), false);
  assert.equal(hasForbiddenNegativeStock(['-1.25'], true), false);
  assert.equal(hasForbiddenNegativeStock(['-1.25'], false), true);
  assert.equal(toProductStockNumber('-3.5'), -3.5);
  assert.equal(toProductStockNumber('not a number'), 0);
  assert.equal(toFiniteProductStockNumber('-3.5'), -3.5);
  assert.equal(toFiniteProductStockNumber(' 2 '), 2);
  assert.equal(toFiniteProductStockNumber(''), null);
  assert.equal(toFiniteProductStockNumber(null), null);
  assert.equal(toFiniteProductStockNumber('Infinity'), null);

  assert.match(createProductRoute, /allowNegativeStock/);
  assert.match(createProductRoute, /hasForbiddenNegativeStock\(/);
  assert.match(updateProductRoute, /allowNegativeStock/);
  assert.match(updateProductRoute, /hasForbiddenNegativeStock\(/);
  assert.match(updateProductRoute, /toFiniteProductStockNumber\(body\.stockQty\)/);
  assert.match(updateProductRoute, /toFiniteProductStockNumber\(variant\.stockQty\)/);
  assert.match(productImportRoute, /hasForbiddenNegativeStock\(/);
  assert.match(productImportRoute, /const stockQty = num\(row, 'stockQty', '库存', r, Number\.NEGATIVE_INFINITY\)/);
  assert.match(productImportRoute, /hasForbiddenNegativeStock\(\[stockQty\], allowNegativeStock\)/);
  assert.match(productImportRoute, /multiStockLogs/);
  assert.match(productEditor, /toProductStockNumber/);
  assert.match(productEditor, /allowNegativeStock/);
  assert.match(fullE2eSource, /允许负库存开启时新建商品可保存负库存/);
  assert.match(fullE2eSource, /允许负库存开启时编辑规格可保存负库存/);
});

test('从某个标签打开的子标签紧跟来源标签，首页始终固定最前', () => {
  const tabs = [
    { key: 'home' },
    { key: 'sales-list' },
    { key: 'products' },
  ];
  const withSalesDetail = insertWorkspaceTab(tabs, { key: 'sales-view-1' }, 'sales-list');
  const withProductDetail = insertWorkspaceTab(withSalesDetail, { key: 'product-view-2' }, 'products');

  assert.deepEqual(withProductDetail.map((tab) => tab.key), [
    'home', 'sales-list', 'sales-view-1', 'products', 'product-view-2',
  ]);
  assert.deepEqual(insertWorkspaceTab(withProductDetail, { key: 'sales-edit-1' }, 'sales-view-1').map((tab) => tab.key), [
    'home', 'sales-list', 'sales-view-1', 'sales-edit-1', 'products', 'product-view-2',
  ]);
  assert.deepEqual(insertWorkspaceTab(withProductDetail, { key: 'analytics' }).map((tab) => tab.key), [
    'home', 'sales-list', 'sales-view-1', 'products', 'product-view-2', 'analytics',
  ]);
  assert.deepEqual(insertWorkspaceTab(withProductDetail, { key: 'settings' }, 'missing-parent').map((tab) => tab.key).slice(-1), ['settings']);
  assert.equal(insertWorkspaceTab(withProductDetail, { key: 'products' }, 'sales-list').length, withProductDetail.length);
  assert.deepEqual(insertWorkspaceTab(withProductDetail, { key: 'sales-view-1' }, 'products').map((tab) => tab.key), [
    'home', 'sales-list', 'products', 'sales-view-1', 'product-view-2',
  ]);
  assert.deepEqual(insertWorkspaceTab([...withProductDetail, { key: 'sales-view-1' }], { key: 'sales-view-1' }, 'products').map((tab) => tab.key), [
    'home', 'sales-list', 'products', 'sales-view-1', 'product-view-2',
  ]);
  assert.deepEqual(insertWorkspaceTab([{ key: 'products' }, { key: 'home' }], { key: 'home-child' }, 'home').map((tab) => tab.key), [
    'home', 'home-child', 'products',
  ]);

  assert.match(workspaceSource, /insertWorkspaceTab/);
  assert.match(workspaceSource, /openTab\(`sales-view-\$\{order\.id\}`,[^\n]*tab\.key/);
  assert.match(workspaceSource, /openTab\(`product-view-\$\{product\.id\}`,[^\n]*parentKey/);
});
