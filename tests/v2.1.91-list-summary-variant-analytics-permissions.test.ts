import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  netSalesSummary,
  purchaseSummaryWhere,
  resolveSalesListSummaryMode,
  salesSummaryWhere,
} from '../src/lib/order-list-summary';
import { settingsPatchPermissionGap, settingsPatchPermissionMessage } from '../src/lib/settings-patch-permissions';

/**
 * v2.1.91 单测（第 50–54 项）：列表汇总口径、销售明细按规格回填、经营分析权限、
 * 校准欠款与设置页权限、开票/打印标记拦截与审计
 */

const read = (p: string) => readFileSync(p, 'utf8');
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
}

// ================================================================ 50. 列表汇总口径

test('v2.1.91 销售列表汇总：只算已完成、混合视图排除报价单并抵扣退货', () => {
  assert.equal(resolveSalesListSummaryMode(null), 'mixed');
  assert.equal(resolveSalesListSummaryMode('QUOTE'), 'quote');
  assert.equal(resolveSalesListSummaryMode('RETURN'), 'return');
  assert.equal(resolveSalesListSummaryMode('SALE'), 'sale-only');

  const mixed = salesSummaryWhere({ customerId: 'c1' }, 'mixed') as { AND: unknown[] };
  assert.equal(mixed.AND.length, 3);
  assert.deepEqual(mixed.AND[1], { status: 'COMPLETED', ledgerApplied: true });
  assert.deepEqual(mixed.AND[2], { orderType: { not: 'QUOTE' } });

  const quote = salesSummaryWhere({}, 'quote') as { AND: Array<Record<string, unknown>> };
  assert.deepEqual(quote.AND[2], { orderType: 'QUOTE' });
  const ret = salesSummaryWhere({}, 'return') as { AND: Array<Record<string, unknown>> };
  assert.deepEqual(ret.AND[2], { orderType: 'RETURN' });

  // 净额：退货取负
  const positive = { receivableAmount: 1000, receivedAmount: 600, unpaidAmount: 400, grossProfit: 300 };
  const returns = { receivableAmount: 300, receivedAmount: 100, unpaidAmount: 200, grossProfit: 90 };
  assert.deepEqual(netSalesSummary(positive, returns, 'mixed'), {
    receivableAmount: 700, receivedAmount: 500, unpaidAmount: 200, grossProfit: 210,
  });
  // 单类型视图不抵扣
  assert.deepEqual(netSalesSummary(positive, returns, 'return'), positive);

  const route = read('src/app/api/sales/route.ts');
  assert.match(route, /const summaryMode = resolveSalesListSummaryMode\(orderType\);/);
  assert.match(route, /summary = netSalesSummary\(/);
  assert.match(route, /summary = await sumSalesOrderAmounts\(searchSchema, ids, summaryMode\);/);
  const cache = read('src/lib/order-search-cache.ts');
  assert.match(cache, /CASE WHEN order_type = 'RETURN' THEN -\$\{column\} ELSE \$\{column\} END/);
  assert.match(cache, /AND status = 'COMPLETED' AND ledger_applied = true \$\{typeFilter\}/);
  assert.match(cache, /mode: 'mixed' \| 'quote' \| 'return' \| 'sale-only' = 'mixed'/);
});

test('v2.1.91 进货列表汇总：永远排除已作废单据', () => {
  assert.deepEqual(purchaseSummaryWhere({ supplierId: 's1' }) as { AND: unknown[] }, {
    AND: [{ supplierId: 's1' }, { status: { not: 'VOIDED' } }],
  });
  const route = read('src/app/api/purchases/route.ts');
  assert.match(route, /where: purchaseSummaryWhere\(where\),/);
  const cache = read('src/lib/order-search-cache.ts');
  assert.match(cache, /FROM purchase_orders\s+WHERE id = ANY\(\$\{\[\.\.\.ids\]\}::text\[\]\) AND status <> 'VOIDED'/);
});

// ================================================================ 51. 销售明细按规格回填

test('v2.1.91 销售列表与详情：多规格行优先取该规格的条码/货号/规格名', () => {
  for (const file of ['src/app/api/sales/route.ts', 'src/app/api/sales/[id]/route.ts']) {
    const source = read(file);
    assert.match(source, /variants: \{ select: \{ id: true, barcode: true, skuCode: true, specName: true,/, `${file} 的 variants 需要 skuCode / specName`);
    assert.match(source, /const variant = it\.variantId \? it\.product\?\.variants\.find\(\(v\) => v\.id === it\.variantId\) : undefined;/);
    assert.match(source, /const barcode = variant\?\.barcode \?\? it\.product\?\.barcode \?\? it\.barcode;/);
    assert.match(source, /skuCode: variant\?\.skuCode \?\? \(it\.variantId \? it\.skuCode : it\.product\?\.skuCode \?\? it\.skuCode\)/);
    assert.match(source, /spec: variant\?\.specName \?\? \(it\.variantId \? it\.spec : it\.product\?\.spec \?\? it\.spec\)/);
    assert.match(source, /product: it\.product \? \{ \.\.\.it\.product, barcode, skuCode: variant\?\.skuCode \?\? it\.product\.skuCode \} : null/);
  }
});

// ================================================================ 52. 经营分析权限

test('v2.1.91 经营分析：毛利/毛利率与成本分别按 sensitive.grossProfit / sensitive.costPrice', () => {
  const route = read('src/app/api/analytics/route.ts');
  assert.match(route, /const canViewGrossProfit = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.grossProfit'\);/);
  assert.match(route, /const canViewCost = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.costPrice'\);/);
  assert.match(route, /\.\.\.\(canViewCost \? \{ costAmount: totals\.costAmount \} : \{\}\),/);
  assert.match(route, /\.\.\.\(canViewGrossProfit\s*\? \{[\s\S]{0,200}grossProfit: profitTotal/);
  assert.match(route, /canViewGrossProfit,\s*canViewCost,/);
  assert.match(route, /\.\.\.\(canViewGrossProfit \? \{ grossProfit: row\.grossProfit \} : \{\}\),/);
  assert.doesNotMatch(codeOnly(route), /isAdmin\s*\n?\s*\? \{\s*costAmount/);

  const view = read('src/components/modules/AnalyticsView.tsx');
  assert.match(view, /const canViewGrossProfit = data \? \(data\.canViewGrossProfit \?\? role === 'ADMIN'\) : role === 'ADMIN';/);
  assert.match(view, /\{canViewGrossProfit && <th className="py-2 px-3 text-right">毛利<\/th>\}/);
  assert.doesNotMatch(codeOnly(view), /role === 'ADMIN' && <th/);
});

// ================================================================ 53. 校准欠款与设置权限

test('v2.1.91 校准欠款：customers.recalcDebt 权限即可，前端同步放开', () => {
  const route = read('src/app/api/customers/recalc-debt/route.ts');
  assert.match(route, /const auth = await requireAuth\(\);/);
  assert.match(route, /const permissionError = requirePermission\(auth\.user, 'customers\.recalcDebt'\);/);
  assert.doesNotMatch(codeOnly(route), /requireAdmin\(\)/);
  const view = read('src/components/modules/CustomersView.tsx');
  // v2.1.93：前端口径再收一次——后端除了 customers.recalcDebt 还要求 sensitive.customerDebt，
  // 只有校准权限的员工不再看到入口（详见 tests/v2.1.93-*.test.ts）
  assert.match(view, /const canRecalcCustomerDebt = currentUser\.role === 'ADMIN' \|\| \(currentUser\.permissions\?\.\['customers\.recalcDebt'\] === true && currentUser\.permissions\?\.\['sensitive\.customerDebt'\] === true\);/);
});

test('v2.1.91 设置：字段级权限（settings.edit / products.settings.edit，主账号类仅管理员）', () => {
  assert.deepEqual(
    settingsPatchPermissionGap(['shopName'], { isAdmin: false, settingsEdit: false, productsSettingsEdit: false }),
    { required: 'settings.edit', field: 'shopName' },
  );
  assert.equal(settingsPatchPermissionGap(['shopName'], { isAdmin: false, settingsEdit: true, productsSettingsEdit: false }), null);
  assert.deepEqual(
    settingsPatchPermissionGap(['productFieldConfig'], { isAdmin: false, settingsEdit: true, productsSettingsEdit: false }),
    { required: 'products.settings.edit', field: 'productFieldConfig' },
  );
  assert.equal(settingsPatchPermissionGap(['productFieldConfig'], { isAdmin: false, settingsEdit: false, productsSettingsEdit: true }), null);
  assert.deepEqual(
    settingsPatchPermissionGap(['orgAccount'], { isAdmin: false, settingsEdit: true, productsSettingsEdit: true }),
    { required: 'admin', field: 'orgAccount' },
  );
  assert.equal(settingsPatchPermissionGap(['orgAccount'], { isAdmin: true, settingsEdit: false, productsSettingsEdit: false }), null);
  assert.match(settingsPatchPermissionMessage({ required: 'settings.edit', field: 'shopName' }), /修改系统参数/);
  assert.match(settingsPatchPermissionMessage({ required: 'products.settings.edit', field: 'x' }), /自定义属性/);
  assert.match(settingsPatchPermissionMessage({ required: 'admin', field: 'orgAccount' }), /只能由管理员修改/);

  const route = read('src/app/api/settings/route.ts');
  const patch = route.slice(route.indexOf('export async function PATCH'));
  assert.match(patch, /const auth = await requireAuth\(\);/);
  assert.match(patch, /const permissionGap = settingsPatchPermissionGap\(Object\.keys\(data\), \{/);
  assert.match(patch, /status: 403/);
  const view = read('src/components/modules/SettingsView.tsx');
  assert.match(view, /const canEditSettings = isAdmin \|\| Boolean\(user\.permissions\?\.\['settings\.edit'\]\);/);
  assert.match(view, /const canEditProductSettings = isAdmin \|\| Boolean\(user\.permissions\?\.\['products\.settings\.edit'\]\);/);
  assert.match(view, /disabled=\{!isAdmin\} value=\{form\.orgAccount/);
});

// ================================================================ 54. 开票/打印标记

test('v2.1.91 销售开票/打印标记：作废单 400、报价单禁改开票、变更写审计', () => {
  const source = read('src/app/api/sales/[id]/route.ts');
  const block = source.slice(source.indexOf('if (body.invoiceStatus === \'INVOICED\''), source.indexOf('/**\n * 修改已保存销售单'));
  assert.match(block, /select: \{ id: true, updatedAt: true, status: true, orderType: true, orderNo: true, invoiceStatus: true, printStatus: true \}/);
  // v2.1.93：判定改为事务内 FOR UPDATE 重读后的锁定行（locked），出口把错误码映射成 400
  assert.match(block, /await tx\.\$queryRaw`SELECT id FROM sales_orders WHERE id = \$\{id\} FOR UPDATE`;/);
  assert.match(block, /if \(locked\.status === 'VOIDED'\) throw new Error\('SALES_ORDER_VOIDED'\)/);
  assert.match(block, /message === 'SALES_ORDER_VOIDED'[\s\S]{0,80}\{ error: '已作废单据不能再修改开票或打印状态', status: 400 \}/);
  assert.match(block, /if \(wantsInvoice && locked\.orderType === 'QUOTE'\) throw new Error\('SALES_ORDER_QUOTE_INVOICE'\)/);
  assert.match(block, /message === 'SALES_ORDER_QUOTE_INVOICE'[\s\S]{0,120}\{ error: '报价单没有开票状态，不能修改开票标记', status: 400 \}/);
  assert.match(block, /statusChange\.invoice =/);
  assert.match(block, /action: 'ORDER_STATUS_CHANGE'/);
  assert.match(block, /修改单据 \$\{statusChange\.orderNo\} 的\$\{changes\}/);
  const guard = block.indexOf("if (locked.status === 'VOIDED')");
  const update = block.indexOf('return tx.salesOrder.update({ where: { id }, data: updateData });');
  const audit = block.indexOf("action: 'ORDER_STATUS_CHANGE'");
  assert.ok(guard > 0 && update > guard && audit > update, '拦截 → 写入 → 审计');
});
