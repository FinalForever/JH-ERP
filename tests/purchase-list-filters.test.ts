import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  buildPurchaseListParams,
  canFilterPurchaseItemRemark,
  emptyPurchaseListFilterState,
  EMPTY_PURCHASE_LIST_ADVANCED_FILTERS,
  type PurchaseListFilterState,
} from '../src/lib/purchase-list-filters';

const purchasesView = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');
const workspace = readFileSync('src/components/ErpWorkspace.tsx', 'utf8');
const purchaseRoute = readFileSync('src/app/api/purchases/route.ts', 'utf8');

function filters(overrides: Partial<PurchaseListFilterState> = {}): PurchaseListFilterState {
  return {
    ...emptyPurchaseListFilterState(),
    ...overrides,
    adv: { ...EMPTY_PURCHASE_LIST_ADVANCED_FILTERS, ...(overrides.adv ?? {}) },
  };
}

test('采购列表把商品名称 / 规格 / 货号 / 行备注作为查询参数下发给 GET /api/purchases', () => {
  const params = buildPurchaseListParams({
    page: 2,
    pageSize: 50,
    canViewRemark: true,
    filters: filters({
      q: ' 加急 ',
      startDate: '2026-12-01',
      endDate: '2026-12-15',
      hideVoided: false,
      adv: { productName: '不锈钢锅', spec: '32cm', skuCode: 'SKU-9', itemRemark: '划痕' },
    }),
  });

  assert.equal(params.get('page'), '2');
  assert.equal(params.get('pageSize'), '50');
  assert.equal(params.get('hideVoided'), '0');
  assert.equal(params.get('q'), '加急', '综合关键字去掉首尾空白');
  assert.equal(params.get('startDate'), '2026-12-01');
  assert.equal(params.get('endDate'), '2026-12-15');
  assert.equal(params.get('productName'), '不锈钢锅');
  assert.equal(params.get('spec'), '32cm');
  assert.equal(params.get('skuCode'), 'SKU-9');
  assert.equal(params.get('itemRemark'), '划痕');
  // 采购明细没有条码列：界面与参数都不应出现条码筛选
  assert.equal(params.get('barcode'), null);
});

test('空白条件不下发，翻页与重新查询不会带上无意义的空参数', () => {
  const params = buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: true, filters: filters({
    q: '   ',
    adv: { productName: '  ', spec: '', skuCode: '  ', itemRemark: ' ' },
  }) });
  assert.deepEqual([...params.keys()].sort(), ['hideVoided', 'page', 'pageSize']);
  assert.equal(buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: true, filters: emptyPurchaseListFilterState() }).toString(), 'page=1&pageSize=20&hideVoided=1');
});

test('没有 sensitive.customerAddress 权限时不展示、也不下发行备注条件', () => {
  const withRemark = filters({ adv: { productName: '', spec: '', skuCode: '', itemRemark: '划痕' } });
  const params = buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: false, filters: withRemark });
  assert.equal(params.get('itemRemark'), null, '无权限时残留的输入状态不得继续发给服务端');
  // 其余明细条件不受影响
  const other = filters({ adv: { productName: '锅', spec: '', skuCode: '', itemRemark: '划痕' } });
  assert.equal(buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: false, filters: other }).get('productName'), '锅');
});

test('行备注权限判定与服务端 hasPermission(sensitive.customerAddress) 一致', () => {
  assert.equal(canFilterPurchaseItemRemark({ role: 'ADMIN', permissions: {} }), true, '管理员全权');
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: { 'sensitive.customerAddress': true } }), true);
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: { 'sensitive.customerAddress': false } }), false);
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: {} }), false);
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: null }), false);
  assert.equal(canFilterPurchaseItemRemark({ role: 'ADMIN', isSuperAdmin: true }), false, '平台超管不是账套用户');
  assert.equal(canFilterPurchaseItemRemark(undefined), false, '拿不到用户时按无权限处理');
  assert.equal(canFilterPurchaseItemRemark(null), false);
});

test('清空把日期、关键字与四个明细条件一起归零', () => {
  const cleared = emptyPurchaseListFilterState();
  assert.deepEqual(cleared, { q: '', startDate: '', endDate: '', hideVoided: true, adv: { productName: '', spec: '', skuCode: '', itemRemark: '' } });
  // 每次返回新对象：清空后再输入不会改到共享常量
  cleared.adv.spec = 'x';
  assert.equal(EMPTY_PURCHASE_LIST_ADVANCED_FILTERS.spec, '');
});

test('采购列表界面使用统一的参数构造函数并保留提交式查询', () => {
  assert.match(purchasesView, /import \{\s*buildPurchaseListParams,/);
  assert.match(purchasesView, /const params = buildPurchaseListParams\(\{[\s\S]*?filters: submittedOrderFilters,[\s\S]*?canViewRemark: canFilterPurchaseItemRemark\(currentUser\),/);
  assert.match(purchasesView, /fetch\(`\/api\/purchases\?\$\{params\}`\)/);
  // 高级查询面板：四个输入框绑定 adv，行备注按权限渲染
  for (const key of ['productName', 'spec', 'skuCode', 'itemRemark'] as const) {
    assert.match(purchasesView, new RegExp(`value=\\{adv\\.${key}\\}`), `${key} 输入框必须绑定草稿状态`);
    assert.match(purchasesView, new RegExp(`setAdv\\(\\{ \\.\\.\\.adv, ${key}: e\\.target\\.value \\}\\)`), `${key} 修改只改草稿`);
  }
  assert.match(purchasesView, /<span className="w-14 text-right text-slate-600 shrink-0">商品名称<\/span>/);
  assert.match(purchasesView, /<span className="w-14 text-right text-slate-600 shrink-0">规格<\/span>/);
  assert.match(purchasesView, /<span className="w-14 text-right text-slate-600 shrink-0">货号<\/span>/);
  assert.match(purchasesView, /\{canViewRemark && \([\s\S]*?<span className="w-14 text-right text-slate-600 shrink-0">行备注<\/span>/);
  assert.doesNotMatch(purchasesView, /adv\.barcode/, '采购明细没有条码列，不得出现条码筛选');
  // 顶部搜索按钮与高级查询「查询」共用同一个提交函数，清空后立即重新加载
  assert.equal([...purchasesView.matchAll(/onClick=\{submitOrderFilters\}/g)].length, 2);
  assert.match(purchasesView, /const resetOrderFilters = useCallback\(\(\) => \{[\s\S]*?setAdv\(\{ \.\.\.EMPTY_PURCHASE_LIST_ADVANCED_FILTERS \}\);[\s\S]*?setSubmittedOrderFilters\(emptyPurchaseListFilterState\(\)\);/);
  // 输入即请求是禁止的：草稿状态不进入 loadOrders 的依赖
  assert.match(purchasesView, /\}, \[page, pageSize, submittedOrderFilters, currentUser\]\);/);
});

test('当前用户从工作区传入采购页，路由读取四个明细参数', () => {
  assert.match(workspace, /<PurchasesView currentUser=\{currentUser\} settings=\{settings\}/);
  for (const param of ['productName', 'spec', 'skuCode', 'itemRemark']) {
    assert.match(purchaseRoute, new RegExp(`const ${param} = \\(sp\\.get\\('${param}'\\) \\|\\| ''\\)\\.trim\\(\\)`), `路由必须读取 ${param}`);
  }
  assert.doesNotMatch(purchaseRoute, /sp\.get\('barcode'\)/, '采购路由不接受条码筛选');
});
