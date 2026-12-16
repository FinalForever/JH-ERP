import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { canFilterSensitiveRemark, isSensitiveRemarkFilterKey } from '../src/lib/list-remark-permission';
import { canFilterPurchaseItemRemark } from '../src/lib/purchase-list-filters';
import { buildSalesOrderFilterParams } from '../src/lib/sales-list-filters';

/**
 * 销售列表（v2.1.79）
 *  1. 备注条件按 `sensitive.customerAddress` 显隐：无权限不渲染输入框、也不下发 `remark` / `itemRemark`；
 *  2. 列表加载的非 2xx 响应（503 检索索引已刷新 / 400 条件超长 / 403）必须如实提示且保留当前列表，
 *     不能把失败当成「没有符合条件的单据」而静默清空。
 */

const salesView = readFileSync('src/components/modules/SalesOrderListView.tsx', 'utf8');
const purchasesView = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');
const salesRoute = readFileSync('src/app/api/sales/route.ts', 'utf8');

function filters(adv: Record<string, string> = {}, overrides: Record<string, unknown> = {}) {
  return {
    startDate: '2026-12-01',
    endDate: '2026-12-15',
    hideVoided: true,
    q: '',
    adv: { productName: '', spec: '', skuCode: '', taxCode: '', barcode: '', customerId: '', customerName: '', salespersonName: '', creatorName: '', paymentStatus: '', invoiceStatus: '', orderType: '', trackingNo: '', remark: '', itemRemark: '', ...adv },
    ...overrides,
  };
}

test('有权限时单据备注 / 商品备注照常下发（与列表、CSV 导出共用同一条参数）', () => {
  const params = buildSalesOrderFilterParams(filters({ remark: ' 对账口径 ', itemRemark: '划痕', barcode: '6901' }), true);
  assert.equal(params.get('remark'), '对账口径', '首尾空白去掉后下发');
  assert.equal(params.get('itemRemark'), '划痕');
  assert.equal(params.get('barcode'), '6901', '条码不受备注权限影响');
  assert.equal(params.get('hideVoided'), '1');
  assert.equal(params.get('startDate'), '2026-12-01');
  assert.equal(params.get('endDate'), '2026-12-15');
});

test('没有 sensitive.customerAddress 权限时不下发备注条件（残留输入也不会发给服务端）', () => {
  const params = buildSalesOrderFilterParams(filters({ remark: '对账口径', itemRemark: '划痕', spec: '32cm' }), false);
  assert.equal(params.get('remark'), null, '无权限时单据备注一律不下发');
  assert.equal(params.get('itemRemark'), null, '无权限时商品备注一律不下发');
  assert.equal(params.get('spec'), '32cm', '其余密文条件不受影响（服务端另有索引路径）');
});

test('空白条件不下发，URL 保持稳定', () => {
  const params = buildSalesOrderFilterParams(filters({ productName: '   ', spec: '' }), true);
  assert.deepEqual([...params.keys()].sort(), ['endDate', 'hideVoided', 'startDate']);
});

test('备注权限判定与服务端 hasPermission(sensitive.customerAddress) 一致，销售/采购共用同一份', () => {
  assert.equal(canFilterSensitiveRemark({ role: 'ADMIN', permissions: {} }), true);
  assert.equal(canFilterSensitiveRemark({ role: 'STAFF', permissions: { 'sensitive.customerAddress': true } }), true);
  assert.equal(canFilterSensitiveRemark({ role: 'STAFF', permissions: { 'sensitive.customerAddress': false } }), false);
  assert.equal(canFilterSensitiveRemark({ role: 'STAFF', permissions: {} }), false);
  assert.equal(canFilterSensitiveRemark({ role: 'STAFF', permissions: null }), false);
  assert.equal(canFilterSensitiveRemark({ role: 'ADMIN', isSuperAdmin: true }), false, '平台超管不是账套用户');
  assert.equal(canFilterSensitiveRemark(undefined), false, '拿不到用户时按无权限处理（fail-closed）');
  assert.equal(canFilterSensitiveRemark(null), false);
  // 采购列表沿用同一个判定，避免两个列表各写一套
  const samples = [
    { role: 'ADMIN' as const, permissions: {} as Record<string, boolean> },
    { role: 'STAFF' as const, permissions: { 'sensitive.customerAddress': true } as Record<string, boolean> },
    { role: 'STAFF' as const, permissions: {} as Record<string, boolean> },
    { role: 'ADMIN' as const, permissions: {} as Record<string, boolean>, isSuperAdmin: true },
    { role: 'STAFF' as const, permissions: null },
  ];
  for (const user of samples) {
    assert.equal(canFilterPurchaseItemRemark(user), canFilterSensitiveRemark(user));
  }
  assert.deepEqual(['remark', 'itemRemark'].filter((key) => isSensitiveRemarkFilterKey(key)), ['remark', 'itemRemark']);
  assert.equal(isSensitiveRemarkFilterKey('remarkx'), false);
});

test('销售列表按权限渲染「商品备注 / 单据备注」，并用统一的参数构造函数', () => {
  assert.match(salesView, /import \{ canFilterSensitiveRemark \} from '@\/lib\/list-remark-permission';/);
  assert.match(salesView, /import \{ buildSalesOrderFilterParams, type SalesListFilterState \} from '@\/lib\/sales-list-filters';/);
  assert.match(salesView, /const canViewRemark = canFilterSensitiveRemark\(currentUser\);/);
  // 列表加载、条件比较、导出都带同一个权限判定
  assert.match(salesView, /buildSalesOrderFilterParams\(appliedFilters, canViewRemark\)/);
  assert.match(salesView, /buildSalesOrderFilterParams\(nextFilters, canViewRemark\)/);
  assert.match(salesView, /\[page, pageSize, appliedFilters, fixedOrderType, sort, canViewRemark\]/);
  // 两个备注输入框都在权限内渲染
  assert.match(
    salesView,
    /\{canViewRemark && \(\s*<label className="flex items-center gap-1\.5">\s*<span className="w-14 text-right text-slate-600 shrink-0">商品备注<\/span>/,
  );
  assert.match(
    salesView,
    /\{canViewRemark && \(\s*<label className="flex items-center gap-1\.5">\s*<span className="w-14 text-right text-slate-600 shrink-0">单据备注<\/span>/,
  );
  // 输入框只改草稿状态，点「查询」才提交
  assert.match(salesView, /value=\{adv\.itemRemark\}/);
  assert.match(salesView, /value=\{adv\.remark\}/);
  // 服务端仍按同一权限丢弃条件（前端隐藏只是体验层）
  for (const param of ['remark', 'itemRemark']) {
    assert.match(salesRoute, new RegExp(`const ${param} = \\(sp\\.get\\('${param}'\\) \\|\\| ''\\)\\.trim\\(\\)`));
  }
  assert.match(salesRoute, /const canViewRemark = hasPermission\(auth\.user, 'sensitive\.customerAddress'\);/);
});

test('销售与采购列表的加载函数都判断 res.ok，失败时提示并保留当前列表', () => {
  for (const [name, source] of [['SalesOrderListView', salesView], ['PurchasesView', purchasesView]] as const) {
    // 失败分支：设置错误提示后直接返回，绝不落到 setItems([]) / setTotal(0)
    assert.match(
      source,
      /if \(!res\.ok\) \{\s*\n\s*set(?:LoadError|ListError)\([^\n]*\);\s*\n\s*return;/,
      `${name} 必须在非 2xx 时提示并保留列表`,
    );
    // 成功路径才更新列表（v2.2.07：成功路径多了 selectedOrder 同步与抽屉说明，窗口从 300 放宽到 700）
    const okBlock = source.match(/if \(!res\.ok\) \{[\s\S]{0,160}?return;\s*\}([\s\S]{0,700}?)\}\);/);
    assert.ok(okBlock, `${name} 的失败分支后面必须是成功路径`);
    assert.match(okBlock![1], /setItems\(/, `${name} 成功路径才写列表`);
    assert.doesNotMatch(source, /setItems\(\[\]\)/, `${name} 不得在失败时清空列表`);
    // 列表顶部有可重试的错误提示（保留上次成功的结果，用户能判断是真的没数据还是请求失败）
    assert.match(source, /role="alert"/, `${name} 要有可读的错误提示区`);
    assert.match(source, /<button type="button" onClick=\{\(\) => void (?:fetchOrders|loadOrders)\(\)\} className="shrink-0 underline/, `${name} 的错误提示要能重试`);
    // 空表提示不能与「加载失败」互相矛盾
    assert.match(source, /(?:loadError|listError) \? '加载失败，请点上方的「重试」'/);
  }
  // 解析响应体失败（HTML 502 页面等）不能抛进未处理异常
  assert.match(salesView, /const data = await res\.json\(\)\.catch\(\(\) => null\);/);
  assert.match(purchasesView, /const d = await res\.json\(\)\.catch\(\(\) => null\);/);
});
