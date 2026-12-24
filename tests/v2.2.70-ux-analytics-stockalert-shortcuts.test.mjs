import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { getAuditActionLabel } from '../src/lib/audit-action-labels.ts';
import { AUDIT_CATEGORY_ACTIONS } from '../src/lib/audit-categories.ts';
import { chunkProductIds, executeBatchStockAlert } from '../src/lib/batch-stock-alert.ts';
import { isPlainEnterKey, onEnterKeyDown } from '../src/lib/keyboard-shortcuts.ts';
import { isEditableSelectAllTarget, shouldPreventGlobalSelectAll } from '../src/lib/select-all-guard.ts';

const read = (file) => readFileSync(file, 'utf8');

test('analytics topProducts normalizes multi-unit qty and displays real product primaryUnit on Web and Mobile', () => {
  const summary = read('src/lib/analytics-summary.ts');
  const route = read('src/app/api/analytics/route.ts');
  const mobileAnalytics = read('mobile/app/src/pages/Analytics.tsx');
  const webAnalytics = read('src/components/modules/AnalyticsView.tsx');

  assert.match(summary, /by:\s*\['productId',\s*'unitRate'\]/);
  assert.match(summary, /Number\(row\._sum\.qty \?\? 0\) \* safeRate/);
  assert.match(route, /select:\s*\{\s*id:\s*true,\s*name:\s*true,\s*primaryUnit:\s*true\s*\}/);
  assert.match(route, /primaryUnit:\s*prod\?\.primaryUnit \|\| '件'/);
  assert.match(mobileAnalytics, /\{item\.qty\} \{item\.primaryUnit \|\| '件'\}/);
  assert.doesNotMatch(mobileAnalytics, /\{item\.qty\}\s*件/);
  assert.match(webAnalytics, /\{p\.qty\}\{p\.primaryUnit \? ` \$\{p\.primaryUnit\}` : ''\}/);
});

test('batch stock alert API and Settings/Products UI follow RBAC, no-store, locking, chunking, and audit labels', async () => {
  const route = read('src/app/api/products/stock-alert/route.ts');
  const settingsView = read('src/components/modules/SettingsView.tsx');
  const productsView = read('src/components/modules/ProductsView.tsx');
  const auditLogsView = read('src/components/modules/AuditLogsView.tsx');
  const workspace = read('src/components/ErpWorkspace.tsx');

  assert.match(route, /requireAuth\(\)/);
  assert.match(route, /requirePermission\(auth\.user,\s*'products\.edit'\)/);
  assert.match(route, /if \(permissionError\) return withNoStore\(permissionError\)/);
  assert.match(route, /enterTenantSchema\(auth\.user\.tenantSchema\)/);
  assert.match(route, /readJsonBody\(req\)/);
  assert.match(route, /await lockProducts\(tx,\s*targetIds\)/);
  assert.match(route, /action:\s*'PRODUCT_BATCH_STOCK_ALERT'/);
  assert.match(route, /writeAuditLog\(/);

  assert.equal(getAuditActionLabel('PRODUCT_BATCH_STOCK_ALERT'), '批量调整库存预警');
  assert.ok(AUDIT_CATEGORY_ACTIONS.products.includes('PRODUCT_BATCH_STOCK_ALERT'));
  assert.match(auditLogsView, /PRODUCT_BATCH_STOCK_ALERT:\s*\{/);

  assert.match(settingsView, /canBatchToggleStockAlert = isAdmin \|\| hasUserPermission\(user,\s*'products\.edit'\)/);
  assert.match(settingsView, /一键全部开启预警/);
  assert.match(settingsView, /一键全部关闭预警/);
  assert.match(settingsView, /fetch\('\/api\/products\/stock-alert'/);
  const handleBatchSection = settingsView.slice(
    settingsView.indexOf('async function handleBatchStockAlert'),
    settingsView.indexOf('async function handleToggle2fa'),
  );
  assert.match(handleBatchSection, /setMsg\(/);
  assert.doesNotMatch(handleBatchSection, /appAlert\(`已完成/);
  assert.match(workspace, /onProductsBatchUpdated=\{\(\) => setProductRefresh\(\(n\) => n \+ 1\)\}/);

  assert.match(productsView, /批量开启预警/);
  assert.match(productsView, /批量关闭预警/);
  assert.match(productsView, /executeBatchStockAlert\(checkedIds,\s*enabled\)/);

  const ids = Array.from({ length: 1200 }, (_, i) => `p-${i + 1}`);
  ids.push('p-1', ' ');
  const chunks = chunkProductIds(ids);
  assert.deepEqual(chunks.map((c) => c.length), [500, 500, 200]);

  const seenBodies = [];
  const okResult = await executeBatchStockAlert(ids, false, async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    seenBodies.push(body);
    return new Response(JSON.stringify({ ok: true, activeCount: body.productIds.length, updatedCount: Math.floor(body.productIds.length / 2) }), { status: 200 });
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.completedChunks, 3);
  assert.equal(okResult.activeCount, 1200);
  assert.equal(okResult.updatedCount, 600);
  assert.deepEqual(seenBodies.map((b) => b.productIds.length), [500, 500, 200]);

  let call = 0;
  const partialResult = await executeBatchStockAlert(ids, true, async (_url, init) => {
    call += 1;
    const body = JSON.parse(String(init?.body || '{}'));
    if (call === 2) {
      return new Response(JSON.stringify({ error: '权限不足' }), { status: 403 });
    }
    return new Response(JSON.stringify({ ok: true, activeCount: body.productIds.length, updatedCount: 123 }), { status: 200 });
  });
  assert.equal(partialResult.ok, false);
  assert.equal(partialResult.completedChunks, 1);
  assert.equal(partialResult.activeCount, 500);
  assert.equal(partialResult.updatedCount, 123);
  assert.equal(partialResult.error, '权限不足');

  let netCall = 0;
  const networkDropResult = await executeBatchStockAlert(ids, false, async (_url, init) => {
    netCall += 1;
    const body = JSON.parse(String(init?.body || '{}'));
    if (netCall === 2) {
      throw new Error('ECONNRESET');
    }
    return new Response(JSON.stringify({ ok: true, activeCount: body.productIds.length, updatedCount: 77 }), { status: 200 });
  });
  assert.equal(networkDropResult.ok, false);
  assert.equal(networkDropResult.completedChunks, 1);
  assert.equal(networkDropResult.activeCount, 500);
  assert.equal(networkDropResult.updatedCount, 77);
  assert.match(networkDropResult.error || '', /网络异常/);

  const androidBg = read('mobile/android/app/src/main/res/values/ic_launcher_background.xml');
  assert.match(androidBg, /#FDF4E8/);
  assert.doesNotMatch(androidBg, /#FFFFFF/i);
  // PNG IHDR byte 25 == 6 means RGBA (transparent channel present)
  for (const rgbaPng of [
    'public/icon-192.png',
    'public/icon-512.png',
    'mobile/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png',
    'mobile/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_round.png',
    'mobile/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png',
  ]) {
    const buf = readFileSync(rgbaPng);
    assert.equal(buf[25], 6, `${rgbaPng} must be RGBA PNG`);
  }
  assert.match(read('public/sw.js'), /jh-erp-static-v4/);
  const manifest = JSON.parse(read('public/manifest.json'));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    assert.equal(icon.purpose, 'any');
  }
});

test('Enter-to-search helper ignores IME composition and modifier keys', () => {
  let count = 0;
  let prevented = 0;
  const handler = onEnterKeyDown(() => { count += 1; });

  const makeEvent = (overrides = {}) => ({
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    keyCode: 13,
    nativeEvent: { isComposing: false, keyCode: 13 },
    preventDefault() { prevented += 1; },
    ...overrides,
  });

  assert.equal(isPlainEnterKey(makeEvent()), true);
  handler(makeEvent());
  assert.equal(count, 1);
  assert.equal(prevented, 1);

  handler(makeEvent({ nativeEvent: { isComposing: true, keyCode: 229 } }));
  handler(makeEvent({ keyCode: 229 }));
  handler(makeEvent({ shiftKey: true }));
  handler(makeEvent({ ctrlKey: true }));
  handler(makeEvent({ metaKey: true }));
  handler(makeEvent({ altKey: true }));
  handler(makeEvent({ key: 'Escape' }));
  assert.equal(count, 1);
});

test('all web search/filter modules and mobile search/filter inputs reuse shared Enter helpers', () => {
  for (const file of [
    'src/components/modules/ProductsView.tsx',
    'src/components/modules/CustomersView.tsx',
    'src/components/modules/SalesOrderListView.tsx',
    'src/components/modules/PurchasesView.tsx',
    'src/components/modules/ReconciliationView.tsx',
    'src/components/modules/FinanceView.tsx',
    'src/components/modules/FinanceOrderManager.tsx',
    'src/components/modules/AuditLogsView.tsx',
    'src/components/modules/AnalyticsView.tsx',
    'src/components/modules/InventoryView.tsx',
    'mobile/app/src/pages/SalesList.tsx',
  ]) {
    const content = read(file);
    assert.match(content, /onEnterKeyDown\(/, `${file} should bind onEnterKeyDown`);
  }

  const mobileUi = read('mobile/app/src/components/ui.tsx');
  assert.match(mobileUi, /isPlainEnterKey\(event\)/);
  assert.match(read('mobile/app/src/pages/SalesList.tsx'), /onKeyDown=\{onFilterEnter\}/);
});

test('Ctrl+A / Cmd+A guard blocks whole-app selection outside editable inputs while keeping input select-all', () => {
  assert.equal(isEditableSelectAllTarget({ tagName: 'INPUT', type: 'text', disabled: false }), true);
  assert.equal(isEditableSelectAllTarget({ tagName: 'INPUT', type: 'search', disabled: false }), true);
  assert.equal(isEditableSelectAllTarget({ tagName: 'INPUT', type: 'number', disabled: false }), true);
  assert.equal(isEditableSelectAllTarget({ tagName: 'TEXTAREA', disabled: false }), true);
  assert.equal(isEditableSelectAllTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableSelectAllTarget({ tagName: 'INPUT', type: 'checkbox', disabled: false }), false);
  assert.equal(isEditableSelectAllTarget({ tagName: 'INPUT', type: 'text', disabled: true }), false);
  assert.equal(isEditableSelectAllTarget({ tagName: 'TD' }), false);
  assert.equal(isEditableSelectAllTarget({ tagName: 'BODY' }), false);

  assert.equal(
    shouldPreventGlobalSelectAll({ key: 'a', code: 'KeyA', ctrlKey: true, target: { tagName: 'TD' } }, { tagName: 'BODY' }),
    true,
  );
  assert.equal(
    shouldPreventGlobalSelectAll({ key: 'a', code: 'KeyA', metaKey: true, target: { tagName: 'DIV' } }, { tagName: 'BODY' }),
    true,
  );
  assert.equal(
    shouldPreventGlobalSelectAll({ key: 'a', code: 'KeyA', ctrlKey: true, target: { tagName: 'INPUT', type: 'text' } }),
    false,
  );
  assert.equal(
    shouldPreventGlobalSelectAll({ key: 'a', code: 'KeyA', ctrlKey: true, target: { tagName: 'TEXTAREA' } }),
    false,
  );
  assert.equal(
    shouldPreventGlobalSelectAll({ key: 'c', code: 'KeyC', ctrlKey: true, target: { tagName: 'TD' } }),
    false,
  );
  assert.equal(
    shouldPreventGlobalSelectAll({ key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: true, target: { tagName: 'TD' } }),
    false,
  );

  assert.match(read('src/app/layout.tsx'), /<GlobalKeyboardGuard \/>/);
  assert.match(read('mobile/app/src/main.tsx'), /shouldPreventGlobalSelectAll/);
  assert.match(read('desktop/preload.js'), /isEditableSelectAllElement/);
});
