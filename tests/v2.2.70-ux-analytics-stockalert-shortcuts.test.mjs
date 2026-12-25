import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { getAuditActionLabel } from '../src/lib/audit-action-labels.ts';
import { AUDIT_CATEGORY_ACTIONS } from '../src/lib/audit-categories.ts';
import { chunkProductIds, executeBatchStockAlert } from '../src/lib/batch-stock-alert.ts';
import { isPlainEnterKey, onEnterKeyDown } from '../src/lib/keyboard-shortcuts.ts';
import { isEditableSelectAllTarget, shouldPreventGlobalSelectAll } from '../src/lib/select-all-guard.ts';
import {
  buildChineseMoneyExcelFormula,
  colIndexToExcelLetter,
  formatChineseMoneyForSummary,
  resolveSalesExportSummaryPlan,
  roundSummaryAmount,
} from '../src/lib/sales-export-summary.ts';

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

test('v2.2.70: custom sales export uses 单价, supports summary row with Chinese uppercase & lowercase totals, and batch menu closes on outside click', () => {
  const salesList = read('src/components/modules/SalesOrderListView.tsx');
  const excelRoute = read('src/app/api/export/excel/route.ts');

  assert.match(salesList, /\{\s*key:\s*'unitPrice',\s*label:\s*'单价',\s*group:\s*'item'\s*\}/);
  assert.doesNotMatch(salesList, /原价\/单价/);
  assert.match(excelRoute, /\{\s*key:\s*'unitPrice',\s*header:\s*'单价',\s*width:\s*12,\s*level:\s*'item'\s*\}/);
  assert.doesNotMatch(excelRoute, /原价\/单价/);

  assert.match(salesList, /includeExportSummary/);
  assert.match(salesList, /params\.set\('summary',\s*'1'\)/);
  assert.match(excelRoute, /const includeSummary = sp\.get\('summary'\) === '1'/);
  assert.match(excelRoute, /resolveSalesExportSummaryPlan\(/);

  // Batch menu outside-click & Escape close (preserves existing v2.2.12 container selector)
  assert.match(salesList, /\{canViewSales && hasBatchAction && <div className="relative">/);
  assert.match(salesList, /ref=\{batchMenuRef\}/);
  assert.match(salesList, /document\.addEventListener\('mousedown', handlePointerDown\)/);
  assert.match(salesList, /event\.key === 'Escape'/);

  // Summary layout & formula verification
  assert.equal(colIndexToExcelLetter(1), 'A');
  assert.equal(colIndexToExcelLetter(9), 'I');
  assert.equal(colIndexToExcelLetter(27), 'AA');
  assert.equal(formatChineseMoneyForSummary(0), '零元整');
  assert.equal(formatChineseMoneyForSummary(1234.56), '壹仟贰佰叁拾肆元伍角陆分');
  assert.equal(formatChineseMoneyForSummary(1000), '壹仟元整');
  assert.equal(formatChineseMoneyForSummary(-50.05), '负伍拾元零伍分');
  assert.equal(formatChineseMoneyForSummary(0.05), '零元零伍分');
  assert.equal(formatChineseMoneyForSummary(1000000000000), '壹万亿元整');
  assert.equal(formatChineseMoneyForSummary(1000000000000.01), '壹万亿元零壹分');
  assert.equal(formatChineseMoneyForSummary(1000000000001), '壹万亿零壹元整');
  assert.equal(formatChineseMoneyForSummary(1234567890123.45), '壹万贰仟叁佰肆拾伍亿陆仟柒佰捌拾玖万零壹佰贰拾叁元肆角伍分');
  assert.equal(formatChineseMoneyForSummary(9999999999999.99), '玖万玖仟玖佰玖拾玖亿玖仟玖佰玖拾玖万玖仟玖佰玖拾玖元玖角玖分');
  assert.equal(formatChineseMoneyForSummary(1.005), '壹元零壹分');
  assert.equal(formatChineseMoneyForSummary(2.675), '贰元陆角捌分');
  assert.equal(formatChineseMoneyForSummary(0.0049), '零元整');
  assert.equal(formatChineseMoneyForSummary(17000000000000), '壹拾柒万亿元整');
  assert.equal(formatChineseMoneyForSummary(20000000000000), '贰拾万亿元整');
  assert.equal(formatChineseMoneyForSummary(100000000000000), '壹佰万亿元整');
  assert.equal(formatChineseMoneyForSummary(-100000000000000), '负壹佰万亿元整');
  assert.equal(formatChineseMoneyForSummary(1000000000000000), '壹仟万亿元整');
  assert.equal(formatChineseMoneyForSummary(10000000000000000), '壹亿亿元整');
  assert.equal(formatChineseMoneyForSummary(90071992547409.91), '玖拾万零柒佰壹拾玖亿玖仟贰佰伍拾肆万柒仟肆佰零玖元玖角壹分');
  assert.equal(formatChineseMoneyForSummary(9007199254740991), '玖仟零柒万壹仟玖佰玖拾贰亿伍仟肆佰柒拾肆万零玖佰玖拾壹元整');
  assert.equal(formatChineseMoneyForSummary(Number.MAX_VALUE), '零元整');
  assert.equal(roundSummaryAmount(1.005), 1.01);
  assert.equal(roundSummaryAmount(2.675), 2.68);
  assert.equal(roundSummaryAmount(20000000000000), 20000000000000);
  assert.equal(roundSummaryAmount(100000000000000), 100000000000000);
  assert.equal(roundSummaryAmount(10000000000000000), 10000000000000000);
  assert.equal(roundSummaryAmount(90071992547409.91), 90071992547409.91);
  assert.match(buildChineseMoneyExcelFormula('I43'), /DBNum2/);

  const standardCols = ['seq', 'orderDate', 'orderNo', 'productName', 'spec', 'unit', 'qty', 'unitPrice', 'amount', 'itemRemark'].map((key) => ({ key }));
  const standardPlan = resolveSalesExportSummaryPlan(standardCols, 42, { itemAmount: 27468, receivableAmount: 27468, discountedAmount: 27468 });
  assert.equal(standardPlan.layout, 'standard');
  assert.equal(standardPlan.summaryRow, 43);
  assert.equal(standardPlan.amountCol, 9);
  assert.equal(standardPlan.amountCellRef, 'I43');
  assert.equal(standardPlan.amountFormula, 'SUM(I2:I42)');
  assert.ok(standardPlan.upperFormula && standardPlan.upperFormula.includes('I43'));
  assert.equal(standardPlan.chineseText, '贰万柒仟肆佰陆拾捌元整');

  const emptyPlan = resolveSalesExportSummaryPlan(standardCols, 1, { itemAmount: 0, receivableAmount: 0, discountedAmount: 0 });
  assert.equal(emptyPlan.amountFormula, null);
  assert.equal(emptyPlan.chineseText, '零元整');

  const singleColPlan = resolveSalesExportSummaryPlan([{ key: 'productName' }], 5, { itemAmount: 100, receivableAmount: 100, discountedAmount: 100 });
  assert.equal(singleColPlan.layout, 'single-col');

  const amountFirstPlan = resolveSalesExportSummaryPlan([{ key: 'amount' }, { key: 'productName' }, { key: 'itemRemark' }], 5, { itemAmount: 88.5, receivableAmount: 88.5, discountedAmount: 88.5 });
  assert.equal(amountFirstPlan.layout, 'amount-first');
  assert.equal(amountFirstPlan.amountCol, 1);
  assert.equal(amountFirstPlan.amountFormula, 'SUM(A2:A5)');
});


test('v2.2.70: search clear button, Explorer reveal on download, unlocked orderNo column, and single-row desktop title bar', () => {
  const clearBtn = read('src/components/SearchClearButton.tsx');
  assert.match(clearBtn, /aria-label="清空搜索"/);
  for (const file of [
    'src/components/modules/SalesOrderListView.tsx',
    'src/components/modules/ProductsView.tsx',
    'src/components/modules/CustomersView.tsx',
    'src/components/modules/PurchasesView.tsx',
    'src/components/modules/FinanceOrderManager.tsx',
    'src/components/modules/FinanceView.tsx',
    'src/components/modules/ReconciliationView.tsx',
    'src/components/modules/AuditLogsView.tsx',
    'src/components/modules/InventoryView.tsx',
    'src/components/QuickPriceModal.tsx',
  ]) {
    assert.match(read(file), /SearchClearButton/, `${file} should render SearchClearButton`);
  }

  // Unlocked orderNo + at-least-1 visible column guard
  const salesList = read('src/components/modules/SalesOrderListView.tsx');
  assert.match(salesList, /\{\s*key:\s*'orderNo',\s*label:\s*'单据编号',\s*visible:\s*true/);
  assert.doesNotMatch(salesList, /key:\s*'orderNo'[^}]*locked:\s*true/);
  assert.match(read('src/components/ColumnConfigModal.tsx'), /visibleCount <= 1/);

  // Desktop main.js: Explorer reveal + single-row hidden title bar + guarded IPCs
  const mainJs = read('desktop/main.js');
  assert.match(mainJs, /function revealSavedFileInFolder\(/);
  assert.match(mainJs, /shell\.showItemInFolder\(/);
  assert.match(mainJs, /will-download/);
  assert.match(mainJs, /titleBarStyle:\s*'hidden'/);
  assert.match(mainJs, /titleBarOverlay:\s*\{[\s\S]*color:\s*'#0d2247'[\s\S]*height:\s*44/);
  assert.match(mainJs, /autoHideMenuBar:\s*false/);
  assert.match(mainJs, /mainWindow\.setMenuBarVisibility\(false\)/);
  for (const ch of ['open-server-setup', 'reload-window', 'adjust-zoom']) {
    const idx = mainJs.indexOf(`ipcMain.handle('${ch}'`);
    assert.ok(idx !== -1, `desktop/main.js should handle ${ch}`);
    const body = mainJs.slice(idx, idx + 450);
    assert.match(body, /assertTrusted\(event\)/, `${ch} must call assertTrusted(event)`);
    assert.match(body, /assertClientUnlocked\(\)/, `${ch} must guard against idle lock`);
  }

  // Preload & CSS & UI integration
  const preloadJs = read('desktop/preload.js');
  assert.match(preloadJs, /hasCustomTitleBar:\s*true/);
  assert.match(preloadJs, /openServerSetup:/);
  assert.match(preloadJs, /reloadWindow:/);
  assert.match(preloadJs, /adjustZoom:/);

  const globalsCss = read('src/app/globals.css');
  assert.match(globalsCss, /\.desktop-drag-region\s*\{/);
  assert.match(globalsCss, /\.desktop-no-drag\s*\{/);

  const workspace = read('src/components/ErpWorkspace.tsx');
  assert.match(workspace, /hasCustomTitleBar/);
  assert.match(workspace, /desktop-drag-region desktop-titlebar-header/);
  assert.match(workspace, /切换服务器地址/);

  assert.match(read('src/components/SuperAdminWorkspace.tsx'), /desktop-drag-region desktop-titlebar-pad/);
  assert.match(globalsCss, /button\.jh-search-clear-btn\s*\{/);
  assert.match(globalsCss, /\.desktop-titlebar-header\s*\{/);
  assert.match(read('src/app/login/page.tsx'), /desktop-drag-region/);
  assert.match(read('desktop/setup.html'), /class="titlebar"/);
  assert.match(workspace, /fixed inset-0 md:static md:h-screen/);
  assert.match(globalsCss, /\.erp-op-actions button,[\s\S]*min-width:\s*0;/);
});

test('v2.2.71: mobile table-fixed op column shrink-to-fit, SuperAdmin desktop menu, iOS safe-area header, WCO lock/setup, and backup parser guards', () => {
  const css = read('src/app/globals.css');
  assert.match(css, /\.erp-list-table\.table-fixed\s*\{[\s\S]*table-layout:\s*auto\s*!important/);
  assert.match(css, /\.erp-list-table > thead > tr > th:last-child\s*\{[\s\S]*width:\s*1%\s*!important/);

  const superAdmin = read('src/components/SuperAdminWorkspace.tsx');
  assert.match(superAdmin, /aria-label="客户端菜单"/);
  assert.match(superAdmin, /openServerSetup/);
  assert.match(superAdmin, /reloadWindow/);
  assert.match(superAdmin, /adjustZoom/);

  const workspace = read('src/components/ErpWorkspace.tsx');
  assert.doesNotMatch(workspace, /className="fixed inset-0[^"]*pt-\[env\(safe-area-inset-top\)\]"/);
  assert.match(workspace, /<header className=\{`relative z-40 bg-\[#0d2247\][^`]*pt-\[env\(safe-area-inset-top\)\]/);

  const lockGate = read('src/components/DesktopIdleLockGate.tsx');
  assert.match(lockGate, /desktop-drag-region desktop-titlebar-header/);

  const setupHtml = read('desktop/setup.html');
  assert.match(setupHtml, /height:\s*max\(44px,\s*env\(titlebar-area-height,\s*44px\)\)/);
  assert.match(setupHtml, /clamp\(144px,/);

  const backupLib = read('src/lib/tenant-backup.ts');
  assert.match(backupLib, /备份文件元数据格式损坏/);
  assert.match(backupLib, /if \(sep < 0\) throw new Error\('备份文件数据行格式损坏'\)/);
});

test('v2.2.71-fix1: Excel summary exclusion/layouts, JHT sequence isolation, audit label completeness, QuickPrice Enter guard, and no-store guards', async () => {
  const { AUDIT_ACTION_LABELS } = await import('../src/lib/audit-action-labels.ts');
  const { AUDIT_CATEGORY_ACTIONS } = await import('../src/lib/audit-categories.ts');

  const noAmountColsPlan = resolveSalesExportSummaryPlan(
    [{ key: 'orderNo' }, { key: 'customerName' }, { key: 'unit' }],
    5,
    { itemAmount: 100, receivableAmount: 120, discountedAmount: 120 },
  );
  assert.equal(noAmountColsPlan.layout, 'merged-text');
  assert.equal(noAmountColsPlan.amountFormula, null);
  assert.equal(noAmountColsPlan.upperFormula, null);

  const secondColMultiPlan = resolveSalesExportSummaryPlan(
    [{ key: 'orderNo' }, { key: 'amount' }, { key: 'qty' }, { key: 'unit' }],
    5,
    { itemAmount: 300, receivableAmount: 300, discountedAmount: 300 },
  );
  assert.equal(secondColMultiPlan.layout, 'amount-second');
  assert.equal(secondColMultiPlan.amountFormula, 'SUM(B2:B5)');
  assert.ok(secondColMultiPlan.upperFormula && secondColMultiPlan.upperFormula.includes('B6'));

  const twoColOnlyPlan = resolveSalesExportSummaryPlan(
    [{ key: 'orderNo' }, { key: 'amount' }],
    5,
    { itemAmount: 300, receivableAmount: 300, discountedAmount: 300 },
  );
  assert.equal(twoColOnlyPlan.layout, 'two-col');

  const noSumFormulaPlan = resolveSalesExportSummaryPlan(
    [{ key: 'seq' }, { key: 'productName' }, { key: 'amount' }],
    5,
    { itemAmount: 100, receivableAmount: 100, discountedAmount: 100 },
    { allowSumFormula: false },
  );
  assert.equal(noSumFormulaPlan.amountFormula, null);
  assert.equal(noSumFormulaPlan.amountValue, 100);

  const excelRoute = read('src/app/api/export/excel/route.ts');
  assert.match(excelRoute, /hasVoidedOrExcluded/);
  assert.match(excelRoute, /allowSumFormula:\s*!hasVoidedOrExcluded && !hasMixedSignOrders/);
  assert.match(excelRoute, /plan\.layout === 'merged-text'/);
  assert.match(excelRoute, /plan\.layout === 'amount-second'/);

  const sequenceLib = read('src/lib/sequence.ts');
  assert.match(sequenceLib, /prefix === 'JHT'/);
  assert.match(sequenceLib, /UNION ALL/);
  assert.match(read('src/app/api/purchases/returns/route.ts'), /generateDocNo\(tx,\s*'JHT'/);

  for (const action of [
    'CUSTOMER_PRICE_UPDATE',
    'ORDER_STATUS_CHANGE',
    'NOTIFICATION_SETTINGS_UPDATE',
    'DEVICE_LIMIT_UPDATE',
    'DEVICE_SESSION_REVOKE',
    'DEVICE_RECOVERY_CHALLENGE_USED',
    'LOGIN_DEVICE_LIMIT_REACHED',
    'PLATFORM_RUNTIME_SETTINGS_UPDATE',
    'PLATFORM_NOTIFICATION_SETTINGS_UPDATE',
    'PURCHASE_RETURN_CREATE',
    'PURCHASE_RETURN_VOID',
  ]) {
    assert.ok(AUDIT_ACTION_LABELS[action], `${action} must have Chinese audit label`);
  }
  assert.ok(AUDIT_CATEGORY_ACTIONS.purchases.includes('PURCHASE_RETURN_CREATE'));
  assert.ok(AUDIT_CATEGORY_ACTIONS.purchases.includes('PURCHASE_RETURN_VOID'));
  assert.ok(AUDIT_CATEGORY_ACTIONS.security.includes('SUPERADMIN_UPDATE_2FA'));

  const quickPrice = read('src/components/QuickPriceModal.tsx');
  assert.match(quickPrice, /onEnterKeyDown\(/);

  assert.match(read('src/app/api/device-sessions/route.ts'), /withNoStore\(jsonBody\.response\)/);
  assert.match(read('src/app/api/import-jobs/[jobId]/route.ts'), /withNoStore\(auth\.error\)/);
});

test('v2.2.71-fix2: Excel summary excludes DRAFT orders, preserves zero net receivable without falling back to itemAmount, and order-list-summary reuses BigInt round2', () => {
  const zeroNetNoAmountCols = resolveSalesExportSummaryPlan(
    [{ key: 'orderNo' }, { key: 'customerName' }, { key: 'unit' }],
    5,
    { itemAmount: 100, receivableAmount: 0, discountedAmount: 0 },
  );
  assert.equal(zeroNetNoAmountCols.layout, 'merged-text');
  assert.equal(zeroNetNoAmountCols.amountValue, 0);
  assert.equal(zeroNetNoAmountCols.chineseText, '零元整');

  const excelRoute = read('src/app/api/export/excel/route.ts');
  assert.match(excelRoute, /o\.status !== OrderStatus\.COMPLETED/);

  const listSummary = read('src/lib/order-list-summary.ts');
  assert.match(listSummary, /import \{ round2 \} from '\.\/money';/);
  assert.doesNotMatch(listSummary, /Number\.EPSILON/);
});
