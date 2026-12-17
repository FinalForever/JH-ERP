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

test('采购列表把商品名称 / 规格 / 货号 / 单据备注 / 行备注作为查询参数下发给 GET /api/purchases', () => {
  const params = buildPurchaseListParams({
    page: 2,
    pageSize: 50,
    canViewRemark: true,
    filters: filters({
      q: ' 加急 ',
      startDate: '2026-12-01',
      endDate: '2026-12-15',
      hideVoided: false,
      adv: { productName: '不锈钢锅', spec: '32cm', skuCode: 'SKU-9', itemRemark: '划痕', remark: '对账口径' },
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
  assert.equal(params.get('remark'), '对账口径', '单据备注与列表 / CSV 导出共用同一条 ?remark= 参数');
  // 采购明细没有条码列：界面与参数都不应出现条码筛选
  assert.equal(params.get('barcode'), null);
});

test('空白条件不下发，翻页与重新查询不会带上无意义的空参数', () => {
  const params = buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: true, filters: filters({
    q: '   ',
    adv: { productName: '  ', spec: '', skuCode: '  ', itemRemark: ' ', remark: '   ' },
  }) });
  assert.deepEqual([...params.keys()].sort(), ['hideVoided', 'page', 'pageSize']);
  assert.equal(buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: true, filters: emptyPurchaseListFilterState() }).toString(), 'page=1&pageSize=20&hideVoided=1');
});

test('没有 sensitive.customerAddress 权限时不展示、也不下发单据备注与行备注条件', () => {
  const withRemarks = filters({ adv: { productName: '', spec: '', skuCode: '', itemRemark: '划痕', remark: '对账口径' } });
  const params = buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: false, filters: withRemarks });
  assert.equal(params.get('itemRemark'), null, '无权限时残留的输入状态不得继续发给服务端');
  assert.equal(params.get('remark'), null, '单据备注与行备注同一门控：无权限时一律不下发');
  // 其余明细条件不受影响
  const other = filters({ adv: { productName: '锅', spec: '', skuCode: '', itemRemark: '划痕', remark: '对账口径' } });
  const otherParams = buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: false, filters: other });
  assert.equal(otherParams.get('productName'), '锅');
  assert.equal(otherParams.get('remark'), null);
  assert.equal(otherParams.get('itemRemark'), null);
  // 有权限时两个备注条件都下发（服务端 canViewRemark 判定不变）
  const allowed = buildPurchaseListParams({ page: 1, pageSize: 20, canViewRemark: true, filters: other });
  assert.equal(allowed.get('remark'), '对账口径');
  assert.equal(allowed.get('itemRemark'), '划痕');
});

test('备注权限判定与服务端 hasPermission(sensitive.customerAddress) 一致', () => {
  assert.equal(canFilterPurchaseItemRemark({ role: 'ADMIN', permissions: {} }), true, '管理员全权');
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: { 'sensitive.customerAddress': true } }), true);
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: { 'sensitive.customerAddress': false } }), false);
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: {} }), false);
  assert.equal(canFilterPurchaseItemRemark({ role: 'STAFF', permissions: null }), false);
  assert.equal(canFilterPurchaseItemRemark({ role: 'ADMIN', isSuperAdmin: true }), false, '平台超管不是账套用户');
  assert.equal(canFilterPurchaseItemRemark(undefined), false, '拿不到用户时按无权限处理');
  assert.equal(canFilterPurchaseItemRemark(null), false);
});

test('清空把日期、关键字与五个条件（含单据备注）一起归零', () => {
  const cleared = emptyPurchaseListFilterState();
  assert.deepEqual(cleared, {
    q: '',
    startDate: '',
    endDate: '',
    hideVoided: true,
    adv: { productName: '', spec: '', skuCode: '', itemRemark: '', remark: '' },
  });
  // 每次返回新对象：清空后再输入不会改到共享常量
  cleared.adv.spec = 'x';
  cleared.adv.remark = 'y';
  assert.equal(EMPTY_PURCHASE_LIST_ADVANCED_FILTERS.spec, '');
  assert.equal(EMPTY_PURCHASE_LIST_ADVANCED_FILTERS.remark, '');
});

test('采购列表界面使用统一的参数构造函数并保留提交式查询', () => {
  assert.match(purchasesView, /import \{\s*buildPurchaseListParams,/);
  assert.match(purchasesView, /const params = buildPurchaseListParams\(\{[\s\S]*?filters: submittedOrderFilters,[\s\S]*?canViewRemark: canFilterPurchaseItemRemark\(currentUser\),/);
  // v2.1.95：请求带 AbortController 的 signal（切页/改筛选时掐掉旧请求），参数构造仍是统一函数
  assert.match(purchasesView, /fetch\(`\/api\/purchases\?\$\{params\}`, \{ signal: controller\.signal \}\)/);
  // 高级查询面板：五个输入框绑定 adv，单据备注与行备注按权限渲染
  for (const key of ['productName', 'spec', 'skuCode', 'itemRemark', 'remark'] as const) {
    assert.match(purchasesView, new RegExp(`value=\\{adv\\.${key}\\}`), `${key} 输入框必须绑定草稿状态`);
    assert.match(purchasesView, new RegExp(`setAdv\\(\\{ \\.\\.\\.adv, ${key}: e\\.target\\.value \\}\\)`), `${key} 修改只改草稿`);
  }
  assert.match(purchasesView, /<span className="w-14 text-right text-slate-600 shrink-0">商品名称<\/span>/);
  assert.match(purchasesView, /<span className="w-14 text-right text-slate-600 shrink-0">规格<\/span>/);
  assert.match(purchasesView, /<span className="w-14 text-right text-slate-600 shrink-0">货号<\/span>/);
  assert.match(purchasesView, /\{canViewRemark && \([\s\S]*?<span className="w-14 text-right text-slate-600 shrink-0">单据备注<\/span>[\s\S]*?value=\{adv\.remark\}/);
  assert.match(purchasesView, /\{canViewRemark && \([\s\S]*?<span className="w-14 text-right text-slate-600 shrink-0">行备注<\/span>/);
  assert.doesNotMatch(purchasesView, /adv\.barcode/, '采购明细没有条码列，不得出现条码筛选');
  // 顶部搜索按钮与高级查询「查询」共用同一个提交函数，清空后立即重新加载
  assert.equal([...purchasesView.matchAll(/onClick=\{submitOrderFilters\}/g)].length, 2);
  assert.match(purchasesView, /const resetOrderFilters = useCallback\(\(\) => \{[\s\S]*?setAdv\(\{ \.\.\.EMPTY_PURCHASE_LIST_ADVANCED_FILTERS \}\);[\s\S]*?setSubmittedOrderFilters\(emptyPurchaseListFilterState\(\)\);/);
  // 输入即请求是禁止的：草稿状态不进入 loadOrders 的依赖
  // v2.2.12：loadOrders 增加 purchases.view 闸门，依赖里一并带上
  assert.match(purchasesView, /\}, \[page, pageSize, submittedOrderFilters, currentUser, canViewPurchases\]\);/);
});

test('当前用户从工作区传入采购页，路由读取六个筛选参数（含 remark 与 barcode）', () => {
  assert.match(workspace, /<PurchasesView currentUser=\{currentUser\} settings=\{settings\}/);
  for (const param of ['productName', 'spec', 'skuCode', 'itemRemark', 'remark', 'barcode']) {
    assert.match(purchaseRoute, new RegExp(`const ${param} = \\(sp\\.get\\('${param}'\\) \\|\\| ''\\)\\.trim\\(\\)`), `路由必须读取 ${param}`);
  }
  // 采购明细表没有条码列：网页高级查询仍不渲染条码输入框（条码只在接口层按商品主数据解析），
  // 界面绑定 adv.barcode 才是缺陷
  assert.doesNotMatch(purchasesView, /adv\.barcode/);
});

test('服务端 ?remark= 只走既有备注条件构造，且受 canViewRemark 门控', () => {
  // 备注条件由 buildPurchaseRemarkWhere(remark, canViewRemark) 构造（与单据备注字段完全一致）
  assert.match(purchaseRoute, /buildPurchaseRemarkWhere\(remark, canViewRemark\)/);
  // 索引路径：备注随 buildPurchaseOrderMatchCriteria 进入进程内已解密索引
  assert.match(purchaseRoute, /buildPurchaseOrderMatchCriteria\(\{ remark, itemRemark, spec, skuCode, productIds: itemProductIds, canViewRemark \}\)/);
  assert.match(purchaseRoute, /const remark = \(sp\.get\('remark'\) \|\| ''\)\.trim\(\)/);
});
